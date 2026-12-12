import { agyModels } from '../validate.js';
import type { SessionConfig } from '@cosyee/shared';
import { randomUUID } from 'node:crypto';
import type { Json } from '../../transcript.js';
import type { RunnerInit, RunnerStopInfo } from '../../claude/runner.js';
import { gateReason } from '../../claude/notices.js';
import { agyAccountArgs, agyAccountEnv, agyGeminiDir, ensureAgyToolGuard } from '../../accounts/agy-env.js';
import { agyQuotaError, agyUpstreamError } from '../../delegate/agyAcp.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import type { MainEngine, EngineCaps } from '../types.js';
import { EngineCore, type Delivery } from '../kit/core.js';
import type { EngineEvent } from '../kit/events.js';
import { CcShaper } from '../kit/shaper.js';
import { ccTool } from '../kit/toolNames.js';
import { TranscriptStore } from '../kit/transcript.js';
import { Acp, elicit } from './acp.js';
import { bridge } from './bridge.js';
import { denyNative, MainHooks } from './hookCli.js';
import { promptBlocks, Turn, type UsageSink } from './turn.js';

export interface AgyExtra {
  agyPath: string;
  prefixArgs?: string[];
  accountDir: string | null;
  nativeId?: string;
  onNativeId: (id: string) => void | Promise<void>;
  apiUrl?: string;
  baseDeny?: string[];
  reminders?: () => { id: string; text: string }[];
  onUsage?: UsageSink;
  onContext?: (used: number, window: number) => void;
}

export const agyCaps: EngineCaps = {
  steer: true, rewind: false, fork: true, compact: 'host', controlRequests: [], images: true,
  models: async () => agyModels.map(id => ({
    id, name: id, efforts: ['low', 'medium', 'high', 'xhigh'],
  })),
};

export class AgyEngine extends EngineCore implements MainEngine {
  readonly engine = 'agy';
  readonly caps = agyCaps;
  readonly cwd: string;
  readonly accountId: string | null;
  readonly startPeerPrompt: string;
  profileId: string | null;
  private deny: string[];
  private readonly initialDeny: string[];
  private readonly history: TranscriptStore;
  private readonly shaper: CcShaper;
  private readonly jobs: DelegateJobs;
  private mcp?: ReturnType<typeof bridge>;
  private local?: MainHooks;
  private proc?: Acp;
  private sid?: string;
  private connected = false;
  private startup?: Promise<void>;
  private chain = Promise.resolve();
  private sent?: SessionConfig;
  private current?: Turn;
  private queuedNotes: string[] = [];
  private historyPending = Promise.resolve();
  private finishing = false;
  private cancelTimer?: NodeJS.Timeout;
  private backgroundTimer?: NodeJS.Timeout;
  private closing = false;
  private recovered = false;

  constructor(private opts: RunnerInit, private extra: AgyExtra) {
    super({ ...opts, engine: 'agy', driver: {
      deliver: (text, delivery) => this.submit(text, delivery),
      cancel: () => this.cancelTurn(),
      canSteer: () => this.connected && !!this.current && !this.current.compact && !this.current.error,
      setConfig: config => {
        if (this.startup) this.enqueue(() => this.configure(config));
      },
    } });
    this.cwd = opts.cwd;
    this.accountId = opts.account?.id ?? null;
    this.sid = extra.nativeId;
    if (!opts.isNew && !this.sid) throw Error('续接 agy 会话缺少 nativeId');
    this.profileId = opts.profileId?.() ?? null;
    this.startPeerPrompt = opts.peerPrompt?.() ?? '';
    this.initialDeny = this.deny = [...(extra.baseDeny ?? [])];
    this.history = new TranscriptStore(this.sessionId, this.cwd);
    this.shaper = new CcShaper({ source: 'agy', sessionId: this.sessionId, cwd: this.cwd, model: opts.config.model });
    this.jobs = opts.delegateJobs ?? new DelegateJobs({ onEvents: events => events.forEach(e => this.pushExternal(e)) });
  }

  get pid() { return this.proc?.pid; }
  get liveDisabled() { return this.deny.filter(t => !this.initialDeny.includes(t)); }
  runningSubagent() { return 'delegate' as const; }
  async liveApply(baseDeny: string[], profileId: string) {
    this.deny = [...baseDeny];
    this.profileId = profileId;
    this.markInputsChanged();
  }
  async rewind(_targetId: string): Promise<Json> { throw Error('agy 不支持回退'); }
  async request(_subtype: string, _extra?: Json, _timeoutMs?: number): Promise<Json> { throw Error('agy 不支持 control request'); }

  async loadSession() {
    this.start();
    await this.ensureStarted();
    if (!this.connected) throw Error('agy session/load 失败');
  }

  async fork(): Promise<string> {
    await this.loadSession();
    if (!this.connected || !this.canReset()) throw Error('请等待 agy 会话空闲');
    await this.historyPending;
    const result = await this.proc!.call('session/fork', { sessionId: this.sid, cwd: this.cwd, mcpServers: [] });
    if (!result.sessionId) throw Error('session/fork 没有返回 sessionId');
    return result.sessionId;
  }

  private gate(name: string, input: Json) {
    const tool = ccTool('agy', name, input);
    return denyNative(name) ?? this.stopForDrain() ?? gateReason(tool.name, tool.input, {
      mode: 'delegate', deny: this.deny, disabledAgents: [...(this.opts.disabledAgents?.('delegate') ?? [])],
      delegatePromptSent: true,
    }) ?? undefined;
  }

  private async incoming(method: string, p: Json) {
    if (!this.alive || (p.sessionId && p.sessionId !== this.sid)) throw Error('会话不可用');
    if (method === 'elicitation/create') return elicit(this, p);
    if (method !== 'session/request_permission') throw Error('Unknown method');
    const tool = p.toolCall ?? {};
    const allow = this.config.permissionMode !== 'plan' && !this.gate(tool.name ?? tool.title ?? '', tool.rawInput ?? tool.args ?? {});
    const option = p.options.find((o: Json) => o.kind === (allow ? 'allow_once' : 'reject_once'));
    return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
  }

  private reminders() {
    const notes = [...new Set([...this.queuedNotes, ...this.takePendingNotes()])].map(text => ({ id: randomUUID(), text }));
    this.queuedNotes = [];
    return [...notes, ...(this.extra.reminders?.() ?? [])];
  }

  override start() {
    super.start();
    this.ensureStarted();
  }

  private ensureStarted() {
    this.startup ??= this.connect().catch(e => this.fail(e));
    return this.startup;
  }

  private async connect() {
    const dir = this.extra.accountDir;
    const env = this.opts.extraEnv?.() ?? {};
    const api = new URL(this.extra.apiUrl ?? env.COSYEE_API_URL);
    if (api.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname)) throw Error('MCP 桥必须使用本机 HTTP 地址');
    ensureAgyToolGuard(agyGeminiDir(dir));
    this.mcp = bridge(this, this.opts, this.jobs, () => this.deny, this.startPeerPrompt);
    this.local = new MainHooks(this.mcp.token, () => this.reminders(), (n, i) => this.gate(n, i),
      text => this.persistMessage(this.history.inject(text)));
    const hook = await this.local.listen();
    if (this.closing) return this.local.close();
    const proc = this.proc = new Acp(this.extra.agyPath, [...(this.extra.prefixArgs ?? []), 'acp', ...agyAccountArgs(dir)],
      this.cwd, {
        ...agyAccountEnv(dir), ...env, COSYEE_SESSION_ID: this.sessionId, COSYEE_AGY_MAIN_HOOK: hook,
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '95%',
      }, p => {
        if (!this.connected || p.sessionId !== this.sid) return;
        const u = p.update;
        if (u.sessionUpdate === 'current_mode_update') {
          const mode = u.currentModeId === 'plan' ? 'plan' : 'auto';
          this.emit({ type: 'mode', mode });
          this.opts.hooks.onMode?.(mode);
        } else if (this.current) {
          this.current.update(u);
          this.finishIfQuiet(this.current);
        }
      }, (method, p) => this.incoming(method, p), reason => this.disconnected(reason));
    const info = await proc.call('initialize', { protocolVersion: 1, clientCapabilities: { elicitation: { form: true } } });
    const version = info.agentInfo?.version;
    if (version && version !== '1.5.29') this.opts.hooks.onStatus(this.status, 'agy ' + version + ' 尚未验证，已验证版本为 1.5.29');
    const result = await proc.call(this.sid ? 'session/load' : 'session/new', {
      sessionId: this.sid, cwd: this.cwd,
      mcpServers: [{ name: 'cosyee', type: 'http', url: api.origin + '/mcp/engine/' + this.mcp.token, headers: [] }],
      _meta: { antigravity: { systemPrompt: { append: this.mcp.append }, eagerMcpServers: ['cosyee'] } },
    });
    if (!this.sid) {
      if (typeof result.sessionId !== 'string' || !result.sessionId) throw Error('session/new 没有返回 sessionId');
      this.sid = result.sessionId;
      await this.extra.onNativeId(result.sessionId);
    }
    await this.configure(this.config);
    this.connected = true;
    this.ready();
  }

  private async configure(c: SessionConfig) {
    const sessionId = this.sid;
    const last = this.sent;
    if (!last || last.permissionMode !== c.permissionMode) {
      await this.proc!.call('session/set_mode', { sessionId, modeId: c.permissionMode ?? 'auto' });
    }
    if (last?.model !== c.model) await this.proc!.call('session/set_model', { sessionId, modelId: c.model });
    if (last?.model !== c.model || last.effort !== c.effort) {
      await this.proc!.call('session/set_config_option', { sessionId, configId: 'thought_level', value: c.effort });
    }
    this.sent = c;
    if (last?.model !== c.model || last.effort !== c.effort) {
      this.opts.hooks.onSettings({ model: c.model, effort: c.effort });
    }
  }

  // 只串行化配置与写入，不等待 prompt 的响应，否则第二条 prompt 永远无法 steer。
  private enqueue(fn: () => Promise<void>) {
    this.chain = this.chain.then(async () => {
      await this.ensureStarted();
      if (this.alive) await fn();
    }).catch(e => this.fail(e));
  }

  private submit(text: string, d: Delivery) {
    const turn = this.current ??= new Turn(this.sessionId, d.config.model, /^\/compact(?:\s|$)/.test(text.trim()),
      e => this.emit(e), this.extra.onUsage);
    turn.pending++;
    this.enqueue(async () => {
      if (turn.cancelled) return this.settle(turn);
      await this.configure(d.config);
      const blocks = await promptBlocks(d.injected ? text : this.opts.expandText?.(text) ?? text, this.cwd);
      if (!this.alive || turn.cancelled) return this.settle(turn);
      if (!d.steer) {
        this.local!.streak.reset();
        this.emit({ type: 'turnStart', model: d.config.model, skills: this.mcp!.names });
        if (turn.compact) this.emit({ type: 'compactStart', trigger: 'manual' });
      }
      this.queuedNotes.push(...d.notes);
      this.persistMessage(d.injected ? this.history.inject(text) : this.history.user(text, d.id));
      void this.proc!.call('session/prompt', { sessionId: this.sid, prompt: blocks }, 0)
        .then(result => turn.result(result))
        .catch(e => { turn.error = String(e); })
        .finally(() => this.settle(turn));
    });
  }

  private cancelTurn() {
    const turn = this.current;
    if (!turn) return;
    turn.cancelled = true;
    if (this.connected) this.proc!.write({ method: 'session/cancel', params: { sessionId: this.sid } });
    this.cancelTimer = setTimeout(() => this.kill(), this.opts.timings?.interruptKillMs ?? 5000);
    this.finishIfQuiet(turn);
  }

  private settle(turn: Turn) {
    turn.pending--;
    this.finishIfQuiet(turn);
  }

  private syncJobs() {
    const active = this.jobs.list().filter(j => ['running', 'resuming', 'paused'].includes(j.state) && j.background);
    this.setBackground(active.length, active.length);
    if (!active.length) clearInterval(this.backgroundTimer);
  }

  private finishIfQuiet(turn: Turn) {
    if (this.current !== turn || turn.pending || !this.alive || this.finishing) return;
    if (turn.tools.size && !turn.cancelled && !turn.error && turn.reason !== 'cancelled') return;
    this.current = undefined;
    this.finishing = true;
    clearTimeout(this.cancelTimer);
    const account = { id: this.accountId ?? 'default', dir: this.extra.accountDir };
    const quota = agyQuotaError(turn.answer, account);
    const error = quota ?? turn.error ?? agyUpstreamError(turn.answer) ?? undefined;
    let stopped: RunnerStopInfo | undefined;
    if (quota) {
      this.emit({ type: 'rateLimit', text: turn.answer });
      stopped = { kind: 'rate_limit', reason: quota };
    } else if (error) stopped = { kind: 'fatal', reason: error };
    if (turn.compact && !error && !turn.cancelled && turn.reason === 'end_turn') {
      this.emit({ type: 'compactEnd' });
      this.markCompacted();
    }
    for (const id of turn.tools) this.emit({ type: 'toolEnd', id, output: error ?? 'cancelled', isError: true });
    this.emit({ type: 'turnEnd', stopReason: turn.cancelled ? 'cancelled' : turn.reason, error });
    void this.historyPending.then(() => {
      this.finishing = false;
      if (!this.alive) return;
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = setInterval(() => this.syncJobs(), 500);
      this.syncJobs();
      this.turnEnd(stopped);
    });
  }

  private persistMessage(write: Promise<void>) {
    this.historyPending = write.catch(e => this.fail(e));
  }

  private emit(event: EngineEvent) {
    if (event.type === 'usage') this.extra.onContext?.(event.contextUsed, event.contextWindow);
    if (event.type === 'toolStart' && /(^|[_.:])delegate$/.test(event.name)) this.mcp?.delegateStart(event.id);
    if (event.type === 'toolEnd') this.mcp?.toolEnd(event.id);
    if (event.type === 'toolStart') this.toolStart(event.id);
    if (event.type === 'toolEnd') this.toolEnd(event.id);
    if (event.type === 'textDelta' || event.type === 'thinkingDelta') this.generating();
    for (const msg of this.shaper.push(event)) {
      this.pushExternal(msg);
      this.persistMessage(this.history.append(msg));
    }
  }

  private disconnected(reason: string) {
    const retry = this.connected && !this.closing && !this.current && !this.recovered;
    this.connected = false;
    this.local?.close();
    this.mcp?.dispose();
    if (retry) {
      this.recovered = true;
      this.sent = undefined;
      this.startup = undefined;
      this.ensureStarted();
    } else this.finishExit(reason);
  }

  private finishExit(reason?: string) {
    this.closing = true;
    clearTimeout(this.cancelTimer);
    clearInterval(this.backgroundTimer);
    this.local?.close();
    this.mcp?.dispose();
    for (const note of this.queuedNotes) this.addPendingNote(note);
    this.queuedNotes = [];
    if (!this.opts.delegateJobs) this.jobs.abortAll();
    this.exit(reason);
  }

  private fail(e: unknown) {
    if (this.closing) return;
    this.proc?.stop();
    this.finishExit(String(e));
  }

  override shutdown(graceMs = 1000) {
    this.closing = true;
    super.shutdown();
    if (this.proc && !this.proc.closed) this.proc.stop(graceMs);
    else this.finishExit();
  }
  killSync() { this.shutdown(0); }
  kill() { this.killSync(); }
}

export function createAgyEngine(init: RunnerInit, extra: AgyExtra): AgyEngine {
  return new AgyEngine(init, extra);
}
