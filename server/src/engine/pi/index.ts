import { proxyPending, waitProxyReady } from '../../proxy/runtime.js';
import { scheduler } from '../../scheduler/index.js';
import fs from 'node:fs';
import { Sessions } from '../../sessions.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  canonicalCosyeeToolName, filterDisabledToolsForEngine, isLockedTool,
  type CachePoint, type SessionConfig,
} from '@cosyee/shared';
import { ensurePiAgentDir, piAccountEnv } from '../../accounts/pi-env.js';
import { killTreeSync } from '../../claude/bin.js';
import { renderDecisions } from '../../claude/decisionStore.js';
import type { RunnerInit } from '../../claude/runner.js';
import type { StartInputSource } from '../../claude/startInputs.js';
import { stripInheritedIdentity } from '../../delegate/backend.js';
import { listAgents } from '../../delegate/agents.js';
import { piSpawnSpec, resolvePiInfo } from '../../delegate/pi.js';
import { PiRpcProcess } from '../../delegate/piRpc.js';
import { guidanceTemplate } from '../../delegate/texts.js';
import { PiUsageAdapter } from '../../delegate/usage/piUsage.js';
import { readGlobalInjection } from '../../hello/global.js';
import { baseClaudeHome, cosyeeHome } from '../../paths.js';
import { assembleMainPrompt, joinPromptSegments, visibleSkills, type SkillScope } from '../../systemPrompt/assemble.js';
import type { Json } from '../../transcript.js';
import { hostBridgeTools } from '../kit/catalog.js';
import { EngineCore, type Delivery } from '../kit/core.js';
import type { EngineEvent } from '../kit/events.js';
import { CcShaper } from '../kit/shaper.js';
import { TranscriptStore } from '../kit/transcript.js';
import type { EngineCaps, MainEngine } from '../types.js';
import { PiBridge } from './bridge.js';
import { PiEvents, stopInfo } from './events.js';

export interface PiExtra {
  piPath: string;
  accountDir: string;
  sessionFile: string;
  onNativeId: (sessionFile: string) => void;
  summaryInstructions?: () => string;
  onUsage?: (points: CachePoint[]) => void;
  onContext?: (used: number, window: number) => void;
}

function extensionPath() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = [path.join(here, 'cosyee-pi.mjs'), path.join(here, 'ext/cosyee-pi.mjs'),
    path.resolve(here, '../../../src/engine/pi/ext/cosyee-pi.mjs')].find(file => fs.existsSync(file));
  if (!file) throw new Error('缺少 cosyee-pi.mjs');
  return file;
}

function images(text: string, cwd: string) {
  return Array.from(text.matchAll(/@"([^"]+\.(png|jpe?g|gif|webp))"/gi), ([, file, ext]) => ({
    type: 'image', mimeType: 'image/' + ext.toLowerCase().replace(/^jpg$/, 'jpeg'),
    data: fs.readFileSync(path.resolve(cwd, file)).toString('base64'),
  }));
}

export const PI_NATIVE_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'powershell', 'ls'] as const;
export const PI_DEFAULT_ACTIVE_NATIVE = ['read', 'bash', 'edit', 'write'] as const;
const PI_NATIVE_TOOL_SET = new Set<string>(PI_NATIVE_TOOLS);

export function piCanonicalToolOrder(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of [...PI_NATIVE_TOOLS, ...hostBridgeTools('pi')]) {
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

export const piCapabilities = {
  steer: true, rewind: 'fork', fork: true, compact: 'native', controlRequests: ['get_context_usage', 'rename_session'], images: true,
} as const;

export class PiEngine extends EngineCore implements MainEngine {
  readonly engine = 'pi';
  readonly caps: EngineCaps = {
    ...piCapabilities,
    models: async () => {
      await this.ensure();
      const { models } = await this.rpc('get_available_models');
      return models.map((m: Json) => ({ id: m.provider + '/' + m.id, name: m.name ?? m.id }));
    },
  };
  readonly cwd: string;
  readonly accountId: string | null;
  profileId: string | null;
  startPeerPrompt: string | null = null;
  private deny: string[];
  private bridge: PiBridge;
  get toolExposure() {
    return this.bridge.activeTools.length ? { active: this.bridge.activeTools } : {};
  }
  private proc?: PiRpcProcess;
  private startup?: Promise<void>;
  private pendingOps = Promise.resolve();
  private store: TranscriptStore;
  private shaper: CcShaper;
  private usage: PiUsageAdapter;
  private events?: PiEvents;
  private streaming = false;
  private promptFile?: string;
  private model?: Json;
  private level?: string;
  private mode?: string;
  private readonly backgroundKey = randomUUID();
  private backgroundJob?: string;
  private closing = false;
  private file: string;
  private lastUsed?: number;

  constructor(private options: RunnerInit, private extra: PiExtra) {
    super({
      ...options,
      engine: 'pi',
      inputSources: () => this.startInputSources(),
      driver: {
        deliver: (text, opts) => this.submit(text, opts),
        canSteer: () => this.streaming,
        cancel: () => this.serialize(async () => { if (this.events) await this.rpc('abort'); }),
        setConfig: config => {
          if (this.startup) void this.serialize(() => this.configure(config)).catch(e => options.hooks.onStatus(this.status, String(e)));
        },
      },
    });
    this.cwd = options.cwd;
    this.accountId = options.account?.id ?? null;
    this.file = path.resolve(extra.sessionFile);
    this.profileId = options.profileId?.() ?? null;
    const settings = options.flagSettings?.() as Json | undefined;
    this.deny = [...(settings?.permissions?.deny ?? [])];
    this.bridge = new PiBridge(this, options);
    this.store = new TranscriptStore(this.sessionId, this.cwd);
    this.shaper = new CcShaper({ sessionId: this.sessionId, cwd: this.cwd, source: 'pi', model: this.config.model });
    this.usage = new PiUsageAdapter({ sessionId: this.sessionId });
  }

  get pid() { return this.proc?.pid; }
  get isClosing() { return this.closing; }
  override get runningTools(): string[] {
    return [...new Set([...super.runningTools, ...this.bridge.runningTools()])];
  }

  /** 当前对 pi 生效的停用工具集（已归一化并过滤锁定与跨引擎无关项） */
  effectiveDisabled(): string[] {
    return filterDisabledToolsForEngine(this.deny, 'pi');
  }

  /** 启动时已加载、但当前处于实时停用集中的工具清单 */
  get liveDisabled(): string[] {
    const boot = this.bootTools;
    if (!boot) return [];
    const bootSet = new Set(boot.map(canonicalCosyeeToolName));
    return this.effectiveDisabled().filter(t => bootSet.has(canonicalCosyeeToolName(t)));
  }

  runningSubagent() { return 'delegate' as const; }
  async liveApply(deny: string[], profileId: string) {
    this.deny = [...deny];
    this.profileId = profileId;
    this.syncInputsChanged();
  }

  private startInputSources(): StartInputSource[] {
    return [
      { key: 'disabledTools', read: () => JSON.stringify([...this.effectiveDisabled()].sort()) },
      { key: 'disabledAgents', read: () => JSON.stringify([...(this.options.disabledAgents?.('delegate') ?? [])].sort()) },
      { key: 'prompt', read: () => this.buildPrompt(this.options.peerPrompt?.() ?? '') },
      { key: 'globalMain', read: () => readGlobalInjection('main') },
      { key: 'caveman', read: () => this.options.cavemanLevel?.() ?? '' },
      { key: 'peerPrompt', read: () => this.options.peerPrompt?.() ?? '' },
    ];
  }

  skills(): SkillScope {
    return { cwd: this.cwd, configDir: baseClaudeHome(), pluginDir: this.options.pluginDir?.() ?? undefined,
      skillOverrides: this.options.flagSettings?.().skillOverrides as SkillScope['skillOverrides'] };
  }

  private compactInstructions?: string;

  instructions() {
    if (this.compactInstructions) return this.compactInstructions;
    const decisions = this.options.decisionStore?.list(this.sessionId) ?? [];
    return [this.extra.summaryInstructions?.() ||
      'Preserve user goals, constraints, decisions, paths, changes, verification and unfinished work.',
      decisions.length ? renderDecisions(decisions) : ''].filter(Boolean).join('\n');
  }

  private buildPrompt(peerPrompt: string) {
    const scope = this.skills();
    const disabled = this.effectiveDisabled();
    const enabled = new Set(listAgents({ cwd: this.cwd, configDir: baseClaudeHome(),
      disabled: this.options.disabledAgents?.('delegate') ?? [] }).map(a => a.name));
    const segments = assembleMainPrompt({
      ...scope, engine: 'pi', planMode: !disabled.includes('EnterPlanMode'), intentTools: true,
      delegate: disabled.includes('mcp__cosyee__delegate') ? null : { enabled, template: guidanceTemplate() },
      global: readGlobalInjection('main'), peer: peerPrompt, report: '', caveman: this.options.cavemanLevel?.() ?? null,
    });
    const files = [path.join(baseClaudeHome(), 'CLAUDE.md'), path.join(this.cwd, 'CLAUDE.md'), path.join(this.cwd, '.claude/CLAUDE.md')];
    return [joinPromptSegments(segments), ...files.filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'utf8'))].join('\n\n');
  }

  private prompt() {
    this.startPeerPrompt = this.options.peerPrompt?.() ?? '';
    return this.buildPrompt(this.startPeerPrompt);
  }

  override start() {
    super.start();
    void this.ensure().catch(() => {});
  }

  private ensure() {
    if (!this.alive) super.start();
    return this.startup ??= this.boot().catch(async e => {
      if (this.proc) {
        this.proc.dispose();
        await this.proc.exited;
      } else {
        this.cleanup();
        this.exit(String(e));
      }
      throw e;
    });
  }

  private async boot() {
    if (proxyPending()) await waitProxyReady();
    const dir = path.join(cosyeeHome(), 'pi-sessions');
    const { accountDir, piPath } = this.extra;
    const info = resolvePiInfo({ ...process.env, COSYEE_PI: piPath });
    if (!info) throw new Error('找不到 pi');
    const bootDisabled = this.effectiveDisabled();
    const bootDisabledSet = new Set(bootDisabled);
    const excludeNative = bootDisabled.filter(t => PI_NATIVE_TOOL_SET.has(t) && !isLockedTool(t, 'pi'));
    const canonicalOrder = piCanonicalToolOrder();
    const bootActiveNative = PI_DEFAULT_ACTIVE_NATIVE.filter(t => !bootDisabledSet.has(t));
    const bootProfile = {
      disabledTools: [...bootDisabled],
      disabledAgents: { native: [], delegate: [...(this.options.disabledAgents?.('delegate') ?? [])] },
    };
    const ws = await this.bridge.listen({ bootProfile, canonicalOrder });
    if (this.closing) {
      this.bridge.close();
      return;
    }
    ensurePiAgentDir(accountDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.promptFile = path.join(dir, randomUUID() + '.md');
    fs.writeFileSync(this.promptFile, this.prompt(), { mode: 0o600 });
    // --no-extensions 也会关闭 Pi 自带的 tool_search，只显式加载同一安装包的搜索扩展。
    const search = info.pkgRoot && path.join(info.pkgRoot, 'dist', 'extensions', 'tool-search', 'index.js');
    const args = ['--mode', 'rpc', '--session-dir', dir, '--session', this.file,
      ...(search && fs.existsSync(search) ? ['-e', search] : []),
      '-e', extensionPath(), '--no-skills', '--no-extensions', '--no-mcp', '--no-approve',
      '--append-system-prompt', this.promptFile,
      ...(excludeNative.length ? ['--exclude-tools', excludeNative.join(',')] : [])];
    const spec = /\.[cm]?js$/i.test(piPath)
      ? { command: process.execPath, args: [piPath, ...args], verbatim: false } : piSpawnSpec(info, args);
    const env = {
      ...stripInheritedIdentity(piAccountEnv(accountDir)),
      ...this.options.extraEnv?.(),
      PI_CODING_AGENT_DIR: accountDir,
      COSYEE_SESSION_ID: this.sessionId,
      COSYEE_PI_CANONICAL_TOOLS: JSON.stringify(canonicalOrder),
      COSYEE_PI_BOOT_ACTIVE_NATIVE: JSON.stringify(bootActiveNative),
      ...ws,
    };
    const proc = this.proc = new PiRpcProcess({ ...spec, env, cwd: this.cwd }, { onEvent: ev => this.receive(ev) });
    void proc.exited.then(() => {
      this.cleanup();
      this.exit(this.closing ? undefined : proc.exitMessage());
    });
    await this.state();
    this.setBootTools(this.bridge.tools.map(canonicalCosyeeToolName));
    this.captureBootSnapshot();
    this.extra.onNativeId(this.file);
    this.ready();
  }

  private async state() {
    const state = await this.rpc('get_state');
    if (!this.bridge.tools.length) throw new Error('Pi 扩展未就绪');
    this.model = state.model;
    this.level = state.thinkingLevel;
    this.file = state.sessionFile ?? this.file;
    this.usage.setModel(this.model?.id, this.model?.contextWindow);
    return state;
  }

  private async rpc(type: string, params: Json = {}): Promise<Json> {
    if (!this.proc) throw new Error('Pi 未启动');
    const res = await this.proc.request(type, params, type === 'compact' ? 0 : this.options.timings?.requestTimeoutMs);
    if (!res.success) throw new Error(res.error || type + ' failed');
    return (res.data ?? {}) as Json;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.pendingOps.then(async () => {
      await this.ensure();
      return fn();
    });
    this.pendingOps = task.then(() => {}, () => {});
    return task;
  }

  private async configure(config: SessionConfig) {
    const { model, effort, permissionMode = 'auto' } = config;
    const slash = model.indexOf('/');
    const provider = slash < 0 ? this.model?.provider : model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    if (provider !== this.model?.provider || modelId !== this.model?.id) {
      const next = await this.rpc('set_model', { provider, modelId });
      this.model = { provider, id: modelId, ...next };
      this.usage.setModel(modelId, next.contextWindow);
    }
    if (this.level !== effort) {
      await this.rpc('set_thinking_level', { level: effort });
      this.level = effort;
    }
    if (this.mode !== permissionMode) {
      if (permissionMode === 'plan') {
        const note = 'Plan mode is active. Work read-only and submit the complete plan with ExitPlanMode for approval.';
        await this.store.inject(note);
        await this.bridge.inject(note, this.streaming);
      }
      this.mode = permissionMode;
      this.options.hooks.onMode?.(permissionMode);
      this.emit({ type: 'mode', mode: permissionMode });
    }
    this.options.hooks.onSettings({ model, effort });
  }

  async enterPlanMode() {
    this.setConfig({ ...this.config, permissionMode: 'plan' });
    await this.pendingOps;
  }

  private submit(text: string, opts: Delivery) {
    return this.serialize(async () => {
      await this.configure(opts.config);
      for (const note of opts.notes) {
        await this.store.inject(note);
        await this.bridge.inject(note, opts.steer);
      }
      if (!opts.steer) {
        this.bridge.search.reset();
        this.events = new PiEvents(e => this.emit(e));
      }
      try {
        if (!opts.steer && /^\/compact(?:\s|$)/.test(text.trim())) {
          const focus = text.trim().slice('/compact'.length).trim();
          try {
            await this.compactRpc([this.instructions(), focus].filter(Boolean).join('\n'));
          } finally {
            this.events = undefined;
          }
          this.turnEnd();
          return;
        }
        if (opts.injected) {
          await this.store.inject(text);
          await this.bridge.inject(text, opts.steer, !opts.steer);
        } else {
          const message = this.options.expandText?.(text) ?? text;
          const attachments = images(text, this.cwd);
          await this.store.user(text, opts.id);
          await this.rpc(opts.steer ? 'steer' : 'prompt', { message, images: attachments });
        }
      } catch (e) {
        if (opts.steer) throw e;
        this.events = undefined;
        const info = stopInfo(e instanceof Error ? e.message : String(e));
        if (info.kind !== 'rate_limit') throw e;
        this.emit({ type: 'rateLimit', text: info.reason });
        this.emit({ type: 'turnEnd', stopReason: 'error', error: info.reason });
        this.turnEnd(info);
      }
    });
  }

  private emit(event: EngineEvent) {
    if (event.type === 'usage') {
      this.lastUsed = event.contextUsed;
      this.extra.onContext?.(event.contextUsed, event.contextWindow);
    }
    if (event.type === 'compactEnd') {
      this.lastUsed = undefined;
      this.extra.onContext?.(0, this.usage.window() ?? 0);
      this.markCompacted();
      const decisions = this.options.decisionStore?.list(this.sessionId);
      if (decisions?.length) this.addPendingNote(renderDecisions(decisions));
    }
    if (event.type === 'toolEnd') this.toolUseEnd(event.id);
    for (const msg of this.shaper.push(event)) {
      this.pushExternal(msg);
      void this.store.append(msg).catch(e => this.options.hooks.onStatus(this.status, String(e)));
    }
  }

  private receive(ev: Json) {
    switch (ev.type) {
      case 'agent_start':
        if (!this.streaming) this.emit({ type: 'turnStart', model: this.config.model,
          tools: this.bridge.tools, skills: visibleSkills(this.skills()).map(s => s.name) });
        this.streaming = true;
        this.flushSteers();
        break;
      case 'tool_execution_start':
        this.toolUseStart(ev.toolCallId, canonicalCosyeeToolName(String(ev.toolName ?? '')));
        break;
      case 'tool_execution_update':
        this.pushExternal({ type: 'tool_progress', tool_use_id: ev.toolCallId, tool_name: ev.toolName,
          partial_result: ev.partialResult, session_id: this.sessionId });
        break;
      case 'message_start': if (ev.message?.role === 'assistant') this.generating(); break;
      case 'message_end': {
        const points = this.usage.push(ev);
        if (points.length) this.extra.onUsage?.(points);
        break;
      }
      case 'extension_error':
        this.options.hooks.onStatus(this.status, String(ev.error));
        break;
      case 'agent_settled': {
        this.streaming = false;
        const stopped = this.events?.finish(!!ev.aborted);
        this.events = undefined;
        this.syncJobs();
        this.turnEnd(stopped);
        return;
      }
    }
    this.events?.push(ev, this.usage.window() ?? 0);
  }

  private syncJobs() {
    const count = this.bridge.background();
    this.setBackground(count);
    if (!count) {
      this.stopBackgroundPoll();
    } else if (!this.backgroundJob) {
      this.backgroundJob = scheduler.upsertKeyed({
        id: 'session.pi.background', owner: `session:${this.sessionId}`,
        title: '同步 Pi 后台委派状态', group: 'session', lane: 'memory',
        schedule: { kind: 'interval', everyMs: 500 },
        run: () => this.syncJobs(),
      }, this.backgroundKey);
    }
  }

  private stopBackgroundPoll() {
    if (this.backgroundJob) scheduler.unregister(this.backgroundJob);
    this.backgroundJob = undefined;
  }

  private async compactRpc(customInstructions: string) {
    this.compactInstructions = customInstructions;
    try { return await this.rpc('compact', { customInstructions }); }
    finally { this.compactInstructions = undefined; }
  }

  compact(customInstructions = this.instructions()) {
    return this.serialize(async () => {
      if (!this.canReset()) throw new Error('会话忙');
      this.events = new PiEvents(e => this.emit(e));
      try { return await this.compactRpc(customInstructions); }
      finally { this.events = undefined; }
    });
  }

  async request(subtype: string, extra?: Json): Promise<Json> {
    if (subtype === 'rename_session') {
      const clean = String(extra?.title ?? '').replace(/[\r\n]+/g, ' ').trim();
      if (clean) await this.store.title(clean);
      return { ok: true };
    }
    if (subtype !== 'get_context_usage') throw new Error('Pi 不支持 ' + subtype);
    await this.ensure();
    const stats = await this.rpc('get_session_stats');
    const usage = stats.contextUsage && typeof stats.contextUsage === 'object' ? stats.contextUsage : null;
    const pos = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const totalTokens = usage ? pos(usage.tokens) : pos(this.lastUsed);
    const maxTokens = pos(usage?.contextWindow) || pos(this.usage.window());
    return { totalTokens, maxTokens };
  }

  async initInfo() {
    await this.ensure();
    return { model: this.config.model, tools: this.bridge.tools, skills: visibleSkills(this.skills()).map(s => s.name) };
  }

  private async branch(entryId?: string) {
    const result = entryId ? await this.rpc('fork', { entryId }) : await this.rpc('clone');
    if (result.cancelled) throw new Error('Pi 取消分叉');
    await this.state();
    return this.file;
  }

  private async switchTo(sessionPath: string) {
    const result = await this.rpc('switch_session', { sessionPath });
    if (result.cancelled) throw new Error('Pi 取消切换会话');
    this.lastUsed = undefined;
    this.extra.onContext?.(0, this.usage.window() ?? 0);
    await this.state();
  }

  async loadSession() { await this.ensure(); }

  private async forkPoint(targetId: string) {
    await this.store.append({});
    const rows = fs.readFileSync(this.store.file, 'utf8').split('\n').filter(Boolean);
    const users = rows.map(s => JSON.parse(s)).filter(r => r.type === 'user' && !r.isMeta && typeof r.message.content === 'string');
    const index = users.findIndex(r => r.uuid === targetId);
    const { messages } = await this.rpc('get_fork_messages');
    if (index < 0 || messages.length !== users.length) throw new Error('无法对齐 Pi 历史');
    const entryId = messages[index]?.entryId;
    if (!entryId) throw new Error('Pi 分支点缺少 entryId');
    return { rows, entryId, prefillText: users[index].message.content as string };
  }

  fork(targetId?: string) {
    return this.serialize(async () => {
      if (!this.canReset()) throw new Error('会话忙');
      const entryId = targetId ? (await this.forkPoint(targetId)).entryId : undefined;
      const sessionPath = this.file;
      try { return await this.branch(entryId); }
      finally { await this.switchTo(sessionPath); }
    });
  }

  rewind(targetId: string) {
    return this.serialize(async () => {
      if (!this.canReset()) throw new Error('会话忙');
      const { rows, entryId, prefillText } = await this.forkPoint(targetId);
      const cut = rows.findIndex(s => JSON.parse(s).uuid === targetId);
      // 只截掉回退点之后的对话，保留当前标题。
      const keep = rows.filter((s, i) => i < cut || JSON.parse(s).type === 'custom-title');
      const tmp = this.store.file + '.' + randomUUID();
      fs.writeFileSync(tmp, keep.map(s => s + '\n').join(''));
      const original = this.file;
      const backup = original + '.' + randomUUID();
      let replaced = false;
      try {
        const fork = await this.branch(entryId);
        if (path.resolve(fork) === path.resolve(original)) throw new Error('Pi 未切换分叉文件');
        // pi 在第一条用户消息之前分叉时可能尚未落盘。保留原文件直到两份历史都成功切换。
        fs.renameSync(original, backup);
        replaced = true;
        if (fs.existsSync(fork)) fs.copyFileSync(fork, original, fs.constants.COPYFILE_EXCL);
        await this.switchTo(original);
        this.extra.onNativeId(original);
        fs.renameSync(tmp, this.store.file);
        Sessions.invalidateHistory(this.store.file);
        this.store = new TranscriptStore(this.sessionId, this.cwd);
      } catch (e) {
        if (replaced) fs.renameSync(backup, original);
        fs.rmSync(tmp, { force: true });
        await this.switchTo(original);
        throw e;
      }
      fs.rmSync(backup, { force: true });
      return { rewound: true, sessionFile: original, prefillText };
    });
  }

  private cleanup() {
    this.stopBackgroundPoll();
    this.bridge.close();
    if (this.promptFile) fs.rmSync(this.promptFile, { force: true });
  }

  override shutdown() {
    this.closing = true;
    super.shutdown();
    if (this.proc) this.proc.dispose();
    else {
      this.cleanup();
      this.exit();
    }
  }

  kill() { this.shutdown(); }
  killSync() {
    if (this.pid && this.proc?.alive) killTreeSync(this.pid);
    this.shutdown();
  }
}

export function createPiEngine(init: RunnerInit, extra: PiExtra): PiEngine {
  return new PiEngine(init, extra);
}
