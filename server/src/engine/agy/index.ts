import { existsSync } from 'node:fs';
import path from 'node:path';
import { proxyPending, waitProxyReady } from '../../proxy/runtime.js';
import { scheduler } from '../../scheduler/index.js';
import { agyModels } from '../validate.js';
import { filterDisabledToolsForEngine, type SessionConfig } from '@cosyee/shared';
import { randomUUID } from 'node:crypto';
import type { Json } from '../../transcript.js';
import type { RunnerInit, RunnerStopInfo } from '../../claude/runner.js';
import { gateReason } from '../../claude/notices.js';
import { renderDecisions } from '../../claude/decisionStore.js';
import type { StartInputSource } from '../../claude/startInputs.js';
import { agyAccountArgs, agyAccountEnv, agyGeminiDir, ensureAgyToolGuard, registerAgyMainHook, unregisterAgyMainHook } from '../../accounts/agy-env.js';
import { TRANSIENT_RETRY_DELAYS_MS } from '../../delegate/failure.js';
import { agyModelNotReady, agyQuotaError, agyQuotaResetMs, agyUpstreamError } from '../../delegate/agyAcp.js';
import { DelegateJobs } from '../../delegate/jobs.js';
import type { MainEngine, EngineCaps } from '../types.js';
import { staticEngineTools } from '../kit/catalog.js';
import { EngineCore, type Delivery } from '../kit/core.js';
import type { EngineEvent } from '../kit/events.js';
import { CcShaper } from '../kit/shaper.js';
import { planReason } from '../kit/plan.js';
import { ccTool, nativeToolName } from '../kit/toolNames.js';
import { TranscriptStore } from '../kit/transcript.js';
import { Acp, elicit } from './acp.js';
import { bridge } from './bridge.js';
import { denyNative, MainHooks } from './hookCli.js';
import { takeImmediateResults } from '../../vault/mcp.js';
import { promptBlocks, Turn, type ContextSample, type UsageSink } from './turn.js';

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
  steer: true, rewind: false, fork: true, compact: 'host', controlRequests: ['rename_session'], images: true,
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
  private bootAppend = '';
  private bootModel: string;
  private readonly history: TranscriptStore;
  private readonly shaper: CcShaper;
  private readonly jobs: DelegateJobs;
  private mcp?: ReturnType<typeof bridge>;
  private local?: MainHooks;
  private proc?: Acp;
  private sid?: string;
  private connected = false;
  private startup?: Promise<void>;
  private connecting = false;
  private exitReason?: string;
  private finished = false;
  private chain = Promise.resolve();
  private sent?: Partial<SessionConfig>;
  private defaults: Partial<SessionConfig> = {};
  private unregister?: () => void;
  private current?: Turn;
  private lastContext?: ContextSample;
  private compactedContext?: ContextSample;
  private queuedNotes: string[] = [];
  private historyPending = Promise.resolve();
  private finishing = false;
  private finishingCompactCancel = false;
  private cancelTimer?: NodeJS.Timeout;
  private readonly backgroundKey = randomUUID();
  private backgroundJob?: string;
  private closing = false;
  private recovered = false;

  constructor(private opts: RunnerInit, private extra: AgyExtra) {
    super({ ...opts, engine: 'agy', inputSources: () => this.startInputSources(), driver: {
      deliver: (text, delivery) => this.submit(text, delivery),
      cancel: () => this.cancelTurn(),
      canSteer: () => this.connected && !!this.current && (!this.current.compact || this.current.resumedInTurn) && !this.current.error &&
        !this.current.compactCancel,
      setConfig: config => {
        if (!this.startup) return;
        this.enqueue(() => this.configure(config));
        return 'pending';
      },
    } });
    this.cwd = opts.cwd;
    this.accountId = opts.account?.id ?? null;
    this.bootModel = opts.config.model;
    this.sid = extra.nativeId;
    if (!opts.isNew && !this.sid) throw Error('续接 agy 会话缺少 nativeId');
    this.profileId = opts.profileId?.() ?? null;
    this.startPeerPrompt = opts.peerPrompt?.() ?? '';
    this.deny = [...(extra.baseDeny ?? [])];
    this.initialDeny = this.effectiveDeny(this.deny);
    this.history = new TranscriptStore(this.sessionId, this.cwd);
    this.shaper = new CcShaper({ source: 'agy', sessionId: this.sessionId, cwd: this.cwd, model: opts.config.model });
    this.jobs = opts.delegateJobs ?? new DelegateJobs({ onEvents: events => events.forEach(e => this.pushExternal(e)) });
  }

  /** 桥启动后切换权限不会替换已发送的系统提示。 */
  get promptPermissionMode() {
    return this.mcp?.promptPermissionMode ?? this.config.permissionMode;
  }

  private effectiveDeny(list: readonly string[] = this.deny): string[] {
    return filterDisabledToolsForEngine(list, 'agy');
  }

  private startInputSources(): StartInputSource[] {
    return [
      { key: 'disabledTools', read: () => JSON.stringify([...this.effectiveDeny()].sort()) },
      { key: 'disabledAgents', read: () => JSON.stringify([...(this.opts.disabledAgents?.() ?? [])].sort()) },
      { key: 'systemPrompt', read: () => this.mcp?.currentAppend() ?? this.bootAppend },
      { key: 'account', read: () => this.accountId ?? '' },
      { key: 'model', read: () => this.bootModel },
    ];
  }

  get pid() { return this.proc?.pid; }
  get liveDisabled() { return this.effectiveDeny().filter(t => !this.initialDeny.includes(t)); }
  override get runningTools(): string[] {
    return [...new Set([...super.runningTools, ...(this.mcp?.runningTools() ?? [])])];
  }
  async liveApply(baseDeny: string[], profileId: string) {
    this.deny = [...baseDeny];
    this.profileId = profileId;
    this.syncInputsChanged();
  }
  async rewind(_targetId: string): Promise<Json> { throw Error('agy 不支持回退'); }
  async request(subtype: string, extra?: Json, _timeoutMs?: number): Promise<Json> {
    if (subtype === 'rename_session') {
      const clean = String(extra?.title ?? '').replace(/[\r\n]+/g, ' ').trim();
      if (clean) await this.history.title(clean);
      return { ok: true };
    }
    throw Error('agy 不支持 control request');
  }
  async initInfo() {
    if (!this.mcp) return null;
    const tools = this.bootTools ?? [...new Set([...staticEngineTools('agy'), ...(await this.mcp.tools())])];
    return { model: this.config.model, tools, skills: this.mcp.names };
  }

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

  private compactGate() {
    return this.current?.compactCancel === 'pending' ? '正在暂停本轮以压缩上下文' : undefined;
  }

  private gate(name: string, input: Json) {
    const tool = ccTool('agy', name, input);
    return denyNative(name) ?? this.stopForDrain() ?? this.compactGate() ?? planReason(this.config.permissionMode, tool) ?? gateReason(tool.name, tool.input, {
      deny: this.effectiveDeny(), disabledAgents: [...(this.opts.disabledAgents?.() ?? [])],
    }) ?? undefined;
  }

  private async incoming(method: string, p: Json) {
    if (!this.alive || (p.sessionId && p.sessionId !== this.sid)) throw Error('会话不可用');
    if (method === 'elicitation/create') return this.compactGate() ? { action: 'decline' } : elicit(this, p);
    if (method !== 'session/request_permission') throw Error('Unknown method');
    const tool = p.toolCall ?? {};
    const allow = !this.gate(tool.name ?? tool.title ?? '', tool.rawInput ?? tool.args ?? {});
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
    if (!this.startup && !this.closing) {
      this.connecting = true;
      this.startup = this.connect().catch(e => this.fail(e)).finally(() => {
        this.connecting = false;
        if (this.closing) this.finishExit();
      });
    }
    return this.startup;
  }

  private async connect() {
    if (proxyPending()) await waitProxyReady();
    if (this.closing) return;
    const dir = this.extra.accountDir;
    const env = this.opts.extraEnv?.() ?? {};
    const api = new URL(this.extra.apiUrl ?? env.COSYEE_API_URL);
    if (api.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname)) throw Error('MCP 桥必须使用本机 HTTP 地址');
    ensureAgyToolGuard(agyGeminiDir(dir));
    this.mcp = bridge(this, this.opts, this.jobs, () => this.deny, this.startPeerPrompt, () => this.compactGate());
    this.bootAppend = this.mcp.append;
    this.bootModel = this.config.model;
    const bridgeTools = await this.mcp.tools();
    if (this.closing) return;
    this.setBootTools([...new Set([...staticEngineTools('agy'), ...bridgeTools])]);
    this.captureBootSnapshot();
    this.local = new MainHooks(this.mcp.token, () => this.reminders(), (n, i) => this.gate(n, i),
      text => this.persistMessage(this.history.inject(text)), () => this.setGateAlert(undefined));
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
    if (this.closing || proc.closed) return;
    const version = info.agentInfo?.version;
    if (version && version !== '1.5.30') this.opts.hooks.onStatus(this.status, 'agy ' + version + ' 尚未验证，已验证版本为 1.5.30');
    const result = await proc.call(this.sid ? 'session/load' : 'session/new', {
      sessionId: this.sid, cwd: this.cwd,
      mcpServers: [{ name: 'cosyee', type: 'http', url: api.origin + '/mcp/engine/' + this.mcp.token, headers: [] }],
      _meta: { antigravity: { systemPrompt: { append: this.mcp.append } } },
    });
    if (this.closing || proc.closed) return;
    if (!this.sid) {
      if (typeof result.sessionId !== 'string' || !result.sessionId) throw Error('session/new 没有返回 sessionId');
      this.sid = result.sessionId;
      await this.extra.onNativeId(result.sessionId);
    }
    if (this.closing || proc.closed) return;
    const geminiDir = agyGeminiDir(dir);
    const sid = this.sid;
    registerAgyMainHook(geminiDir, sid, { url: hook, sessionId: this.sessionId });
    this.unregister = () => unregisterAgyMainHook(geminiDir, sid, hook);
    const hookConfigDir = path.join(geminiDir, 'config');
    const hooksReady = existsSync(path.join(hookConfigDir, 'hooks.json')) &&
      existsSync(path.join(hookConfigDir, 'cosyee-main.mjs')) &&
      existsSync(path.join(hookConfigDir, 'cosyee-main-hooks', sid + '.json'));
    this.setGateAlert(hooksReady ? undefined : 'Antigravity PreToolUse Hook 未就绪，工具实时权限闸门可能无法生效');
    this.defaults = {
      model: result.models?.currentModelId,
      effort: result.configOptions?.find((o: Json) => o.id === 'thought_level')?.currentValue,
      permissionMode: result.modes?.currentModeId === 'plan' ? 'plan' : 'auto',
    };
    // 首轮已排队时由 submit 下发，避免不可用的默认模型连续报错两次。
    if (!this.current) await this.configure(this.config);
    if (this.closing || proc.closed) return;
    this.connected = true;
    this.ready();
  }

  private async configure(c: SessionConfig) {
    const proc = this.proc!;
    const sent = this.sent ??= {};
    let failed = false;
    const apply = async (method: string, params: Json) => {
      try {
        await proc.call('session/' + method, { sessionId: this.sid, ...params });
        return true;
      } catch (e) {
        if (proc.closed) throw e;
        failed = true;
        this.opts.hooks.onStatus(this.status, '切换模型失败: ' + (e instanceof Error ? e.message : String(e)));
        return false;
      }
    };
    const mode = c.permissionMode ?? 'auto';
    if (sent.permissionMode !== mode) {
      if (await apply('set_mode', { modeId: mode })) sent.permissionMode = mode;
      else this.opts.hooks.onMode?.(sent.permissionMode ?? this.defaults.permissionMode ?? 'auto');
    }
    const changeModel = sent.model !== c.model;
    const changeEffort = changeModel || sent.effort !== c.effort;
    if (changeModel && await apply('set_model', { modelId: c.model })) sent.model = c.model;
    if (changeEffort && await apply('set_config_option', { configId: 'thought_level', value: c.effort })) {
      sent.effort = c.effort;
    }
    const model = sent.model ?? this.defaults.model;
    const effort = sent.effort ?? this.defaults.effort;
    this.applied = { ...c, model: model ?? c.model, effort: effort ?? c.effort,
      permissionMode: sent.permissionMode ?? this.defaults.permissionMode };
    if (changeEffort || failed) this.opts.hooks.onSettings({ model, effort });
  }

  // 只串行化配置与写入，不等待 prompt 的响应，否则第二条 prompt 永远无法 steer。
  private enqueue(fn: () => Promise<void>, turn?: Turn) {
    this.chain = this.chain.then(async () => {
      await this.ensureStarted();
      if (this.alive) await fn();
    }).catch(e => {
      if (this.proc?.closed) return this.fail(e);
      if (turn) {
        turn.error = String(e);
        this.settle(turn);
      } else this.opts.hooks.onStatus(this.status, String(e));
    });
  }

  private submit(text: string, d: Delivery) {
    const turn = this.current ??= new Turn(this.sessionId, d.config.model, /^\/compact(?:\s|$)/.test(text.trim()),
      e => this.emit(e), this.extra.onUsage, this.lastContext);
    // 退避期间的插话随原输入合并重发，避免先单独执行一次。
    const waiting = !!turn.retryTimer;
    turn.pending++;
    this.enqueue(async () => {
      if (turn.cancelled) return this.settle(turn);
      await this.configure(d.config);
      turn.setModel(this.config.model);
      const blocks = await promptBlocks(d.injected ? text : this.opts.expandText?.(text) ?? text, this.cwd);
      if (!this.alive || turn.cancelled) return this.settle(turn);
      if (!d.steer) {
        this.local!.streak.reset();
        const tools = this.bootTools ?? [...new Set([...staticEngineTools('agy'), ...(await this.mcp!.tools())])];
        if (!this.alive || turn.cancelled) return this.settle(turn);
        this.emit({ type: 'turnStart', model: this.config.model, tools, skills: this.mcp!.names });
        if (turn.compact) this.emit({ type: 'compactStart', trigger: 'manual' });
      }
      if (!d.steer && !d.injected && !turn.compact) {
        const results = takeImmediateResults(this.sessionId);
        if (results.length) blocks.unshift({ type: 'text', text: 'vault_request_secret 结果 ' + JSON.stringify(results) });
      }
      this.queuedNotes.push(...d.notes);
      this.persistMessage(d.injected ? this.history.inject(text) : this.history.user(text, d.id));
      turn.prompts.push(blocks);
      if (waiting) return this.settle(turn);
      this.prompt(turn, blocks);
    }, turn);
  }

  private prompt(turn: Turn, prompt: Json[]) {
    turn.inFlight++;
    void this.proc!.call('session/prompt', { sessionId: this.sid, prompt }, 0)
      .then(result => turn.result(result))
      .catch(e => { turn.error = String(e); })
      .finally(() => {
        turn.inFlight--;
        this.settle(turn);
      });
  }

  private retryModel(turn: Turn, delay: number) {
    turn.retries++;
    turn.answer = turn.held = '';
    turn.pending++;
    turn.retryTimer = setTimeout(() => {
      turn.retryTimer = undefined;
      this.enqueue(async () => {
        if (turn.cancelled || this.closing || turn.error) return this.settle(turn);
        this.sent = undefined;
        await this.configure(this.config);
        if (!this.alive || turn.cancelled || this.closing) return this.settle(turn);
        turn.setModel(this.config.model);
        const blocks = turn.prompts.flatMap((parts, i) => i ? [{ type: 'text', text: '\n\n' }, ...parts] : parts);
        this.prompt(turn, blocks);
      }, turn);
    }, delay);
    this.opts.hooks.onStatus(this.status, `Antigravity 模型配置未就绪，${delay / 1000}s 后重试（${turn.retries}/3）`);
  }

  private clearRetry(turn: Turn) {
    if (!turn.retryTimer) return;
    clearTimeout(turn.retryTimer);
    turn.retryTimer = undefined;
    this.settle(turn);
  }

  override inject(text: string, config: SessionConfig): void {
    // Manager 仅在注入成功后确认通知；暂停窗口内让它留在 Jobs 的持久化待投队列。
    if (this.current?.compactCancel === 'pending' || this.finishingCompactCancel) throw Error('正在暂停本轮以压缩上下文');
    super.inject(text, config);
  }

  private checkCompactBoundary(turn: Turn) {
    // ACP cancel 针对整个 session。所有未结束的插话必须已经写出，不能取消仍在组装的输入。
    const safe = () => this.current === turn && this.connected && !this.closing && !this.proc?.closed &&
      !turn.compact && !turn.compactCancel && !turn.cancelled && !turn.error && turn.hasContext && !this.compactedContext &&
      turn.inFlight > 0 && turn.pending === turn.inFlight && turn.toolCompleted && !turn.tools.size && this.phase === 'tool-boundary' &&
      this.opts.shouldPauseForCompact?.() && this.canPauseForCompact() && !this.mcp?.runningTools().length;
    if (!safe()) return;
    const history = this.historyPending;
    void history.then(() => {
      if (history !== this.historyPending || !safe() || this.activeJobs().some(j => !j.background)) return;
      turn.compactCancel = 'pending';
      // ACP cancel 是通知。超时只解除工具闸门并放弃续跑，消息仍等轮末再派发，不能强杀或并发开轮。
      turn.compactTimer = setTimeout(() => {
        turn.compactCancel = 'expired';
      }, this.opts.timings?.interruptKillMs ?? 5000);
      this.proc!.write({ method: 'session/cancel', params: { sessionId: this.sid } });
    });
  }

  private cancelTurn() {
    const turn = this.current;
    if (!turn) return;
    turn.cancelled = true;
    clearTimeout(turn.compactTimer);
    if (turn.retryTimer) return this.clearRetry(turn);
    if (this.connected && turn.compactCancel !== 'pending') {
      this.proc!.write({ method: 'session/cancel', params: { sessionId: this.sid } });
    }
    if (!this.drainingForHandoff) this.cancelTimer = setTimeout(() => this.kill(), this.opts.timings?.interruptKillMs ?? 5000);
    this.finishIfQuiet(turn);
  }

  private settle(turn: Turn) {
    turn.pending--;
    this.finishIfQuiet(turn);
  }

  /** 交接不能等下一次轮询。仅刷新由委派产生的计数，保留其他后台任务。 */
  settleWaiting(): void {
    const waiting = this.waitingDetail(true);
    if (waiting?.delegates && !waiting.queued && waiting.awaited === waiting.delegates) this.syncJobs();
  }

  private activeJobs() {
    return this.jobs.list().filter(j => ['running', 'resuming', 'paused'].includes(j.state));
  }

  private syncJobs() {
    const jobs = this.activeJobs();
    const active = jobs.filter(j => j.background);
    this.syncIndependentJobs(active.length);
    if (!active.length) {
      this.stopBackgroundPoll();
    } else if (!this.backgroundJob) {
      this.backgroundJob = scheduler.upsertKeyed({
        id: 'session.agy.background', owner: `session:${this.sessionId}`,
        title: '同步 agy 后台委派状态', group: 'session', lane: 'memory',
        schedule: { kind: 'interval', everyMs: 500 },
        run: () => { this.syncJobs(); },
      }, this.backgroundKey);
    }
    return jobs.length === active.length;
  }

  private stopBackgroundPoll() {
    if (this.backgroundJob) scheduler.unregister(this.backgroundJob);
    this.backgroundJob = undefined;
  }

  private publishCompact(after?: number) {
    this.markCompacted(after !== undefined);
    if (after !== undefined) this.compactSettled();
    else this.compactedContext = this.lastContext;
    const store = this.opts.decisionStore;
    const decisions = store?.list(this.sessionId);
    if (store && decisions?.length) this.addPendingNote(renderDecisions(decisions, store.archivePath(this.sessionId)));
    this.emit({ type: 'compactEnd', ...(after !== undefined && { resumedInTurn: { after } }) });
  }

  private checkCompactResume(turn: Turn) {
    if (!this.alive || this.closing || turn.cancelled || turn.error || turn.reason === 'cancelled' || turn.gotResult) return;
    const after = turn.resumedContext(this.config.model);
    if (after === undefined || agyModelNotReady(turn.answer) || agyUpstreamError(turn.answer) ||
        agyQuotaError(turn.answer, { id: this.accountId ?? 'default', dir: this.extra.accountDir })) return;
    turn.resumedInTurn = true;
    this.publishCompact(after);
    this.flushSteers();
  }

  private finishIfQuiet(turn: Turn) {
    if (this.current !== turn || turn.pending || !this.alive || this.finishing) return;
    if (turn.tools.size && !turn.cancelled && !turn.error && turn.reason !== 'cancelled') return;
    const notReady = agyModelNotReady(turn.answer);
    const delay = TRANSIENT_RETRY_DELAYS_MS[turn.retries];
    if (notReady && delay !== undefined && !turn.toolCount && !turn.thought && !turn.cancelled &&
        turn.reason !== 'cancelled' && !turn.error && !this.closing) {
      return this.retryModel(turn, this.opts.timings?.modelRetryMs?.[turn.retries] ?? delay);
    }
    clearTimeout(turn.compactTimer);
    const paused = turn.compactCancel === 'pending' && turn.compactConfirmed &&
      !turn.cancelled && !turn.tools.size && this.canPauseForCompact();
    this.current = undefined;
    this.finishing = true;
    this.finishingCompactCancel = turn.compactCancel === 'pending';
    turn.flushHeld();
    clearTimeout(this.cancelTimer);
    const account = { id: this.accountId ?? 'default', dir: this.extra.accountDir };
    const quota = agyQuotaError(turn.answer, account);
    const modelError = notReady
      ? `Antigravity 模型配置未就绪（拉取模型列表失败），已重试 ${turn.retries} 次：${turn.answer.trim().split(/\r?\n/)[0]}`
      : undefined;
    const expired = turn.compactCancel === 'expired' && turn.compactConfirmed && !turn.cancelled;
    const error = quota ?? turn.error ?? modelError ?? agyUpstreamError(turn.answer) ??
      (expired ? 'Antigravity 暂停确认超时，未自动压缩或继续执行' : undefined);
    let stopped: RunnerStopInfo | undefined;
    if (quota) {
      const span = agyQuotaResetMs(turn.answer);
      const reset = span === null ? {} : { resetsAt: Math.floor((Date.now() + span) / 1000) };
      this.emit({ type: 'rateLimit', text: turn.answer, ...reset });
      stopped = { kind: 'rate_limit', reason: quota, ...reset };
    } else if (error) stopped = { kind: 'fatal', reason: error };
    const compactOk = turn.compact && !error && !turn.cancelled && turn.gotResult &&
      turn.reason === 'end_turn' && turn.answer.trim().length > 0 && !turn.answer.trimStart().startsWith('⚠');
    if (compactOk && !turn.resumedInTurn) this.publishCompact();
    for (const id of turn.tools) this.emit({ type: 'toolEnd', id, output: error ?? 'cancelled', isError: true });
    this.emit({ type: 'turnEnd', stopReason: turn.cancelled ? 'cancelled' : turn.reason, error });
    void this.historyPending.then(() => {
      this.finishing = false;
      if (!this.alive) return;
      const onlyBackground = this.syncJobs();
      if (turn.compactCancel) this.holdOnCompactStop();
      this.finishingCompactCancel = false;
      this.turnEnd(stopped, paused && onlyBackground && this.connected && !this.closing && !this.mcp?.runningTools().length);
    });
  }

  private persistMessage(write: Promise<void>) {
    this.historyPending = write.catch(e => this.fail(e));
  }

  private emit(event: EngineEvent) {
    if (event.type === 'usage') {
      // ACP 续轮可能重复压缩前的 usage_update；保留账本事件，但不能用旧值重新置 due。
      const { contextUsed: used, contextWindow: window } = event;
      if (!used || this.compactedContext?.used !== used || this.compactedContext.window !== window) {
        if (this.current?.context) {
          this.compactedContext = undefined;
          this.lastContext = this.current.context;
        }
        this.extra.onContext?.(used, window);
      }
    }
    if ((event.type === 'usage' || event.type === 'toolStart') && this.current?.compact && !this.current.resumedInTurn) {
      this.checkCompactResume(this.current);
    }
    if (event.type === 'toolStart' && /(^|[_.:])delegate$/.test(event.name)) this.mcp?.delegateStart(event.id);
    if (event.type === 'toolEnd') this.mcp?.toolEnd(event.id);
    if (event.type === 'toolStart') this.toolUseStart(event.id, nativeToolName('agy', event.name));
    if (event.type === 'toolEnd') this.toolUseEnd(event.id);
    if (event.type === 'textDelta' || event.type === 'thinkingDelta') this.generating();
    for (const msg of this.shaper.push(event)) {
      this.pushExternal(msg);
      this.persistMessage(this.history.append(msg));
    }
    if ((event.type === 'toolEnd' || event.type === 'usage') && this.current && this.opts.shouldPauseForCompact) {
      this.checkCompactBoundary(this.current);
    }
  }

  private disconnected(reason: string) {
    const retry = this.connected && !this.closing && !this.current && !this.recovered;
    this.unregister?.();
    this.unregister = undefined;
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
    this.exitReason ??= reason;
    if (this.finished || this.connecting || (this.proc && !this.proc.closed)) return;
    this.finished = true;
    this.unregister?.();
    this.unregister = undefined;
    clearTimeout(this.current?.retryTimer);
    clearTimeout(this.current?.compactTimer);
    clearTimeout(this.cancelTimer);
    this.stopBackgroundPoll();
    this.local?.close();
    this.mcp?.dispose();
    for (const note of this.queuedNotes) this.addPendingNote(note);
    this.queuedNotes = [];
    if (!this.opts.delegateJobs) this.jobs.abortAll();
    this.exit(this.exitReason);
  }

  private fail(e: unknown) {
    if (this.closing) return;
    this.closing = true;
    this.exitReason = String(e);
    if (this.proc && !this.proc.closed) this.proc.stop();
    else this.finishExit();
  }

  override shutdown(graceMs = 1000) {
    this.closing = true;
    super.shutdown();
    if (this.current?.retryTimer) this.cancelTurn();
    if (this.proc && !this.proc.closed) this.proc.stop(graceMs);
    else this.finishExit();
  }
  killSync() { this.shutdown(0); }
  kill() { this.killSync(); }
}

export function createAgyEngine(init: RunnerInit, extra: AgyExtra): AgyEngine {
  return new AgyEngine(init, extra);
}
