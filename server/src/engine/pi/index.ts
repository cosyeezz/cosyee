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
import { ensurePiCustomCapabilities, readPiCapabilities } from '../../accounts/pi-status.js';
import { killTreeSync } from '../../claude/bin.js';
import { renderDecisions } from '../../claude/decisionStore.js';
import type { RunnerInit, RunnerStopInfo } from '../../claude/runnerTypes.js';
import type { StartInputSource } from '../../claude/startInputs.js';
import { stripInheritedIdentity } from '../../delegate/backend.js';
import { piSpawnSpec, resolvePiInfo } from '../../delegate/pi.js';
import {
  effortToPiLevel, mergePiCapabilities, normalizePiLevel, parsePiThinkingLevels, piLevelToEffort,
  piModelsRevision, piReloadModelsExtensionSource, PI_RELOAD_MODELS_COMMAND, supportedPiLevels,
} from '../../delegate/piLevels.js';
import { PiRpcProcess } from '../../delegate/piRpc.js';
import { PiUsageAdapter } from '../../delegate/usage/piUsage.js';
import { readGlobalInjection } from '../../hello/global.js';
import { baseClaudeHome, cosyeeHome } from '../../paths.js';
import { bridgePromptParts } from '../../systemPrompt/runtime.js';
import { discoveryPrompt } from '../../capabilities/bridge.js';
import { joinPromptSegments, visibleSkills, type SkillScope } from '../../systemPrompt/assemble.js';
import type { Json } from '../../transcript.js';
import { hostBridgeTools } from '../kit/catalog.js';
import { EngineCore, type Delivery } from '../kit/core.js';
import type { EngineEvent } from '../kit/events.js';
import { CcShaper } from '../kit/shaper.js';
import { TranscriptStore } from '../kit/transcript.js';
import type { EngineCaps, MainEngine } from '../types.js';
import { PiBridge } from './bridge.js';
import { PiEvents, stopInfo } from './events.js';

const modelRevisions = new WeakMap<object, string>();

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
  get toolState() { return this.bridge.toolState; }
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
  private autoCompacting = false;
  private promptFile?: string;
  private reloadFile?: string;
  private reloadMarker?: string;
  private model?: Json;
  private level?: string;
  private mode?: string;
  private readonly backgroundKey = randomUUID();
  private backgroundJob?: string;
  private closing = false;
  private finished = false;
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
        // 开轮压缩时 prompt 仍占着串行队列。用户主动取消不能排在它后面等十分钟。
        cancel: () => this.autoCompacting && this.events && !this.drainingForHandoff
          ? this.rpc('abort').then(() => {})
          : this.serialize(async () => { if (this.events) await this.rpc('abort'); }),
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
    this.bridge = new PiBridge(this, options, extra.accountDir);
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

  async liveApply(deny: string[], profileId: string) {
    this.deny = [...deny];
    this.profileId = profileId;
    this.syncInputsChanged();
    await this.bridge.refreshTools();
  }

  override setConfig(config: SessionConfig) {
    const previous = this.config.permissionMode;
    super.setConfig(config);
    if (this.config.permissionMode !== previous) void this.bridge.refreshTools();
  }

  private startInputSources(): StartInputSource[] {
    return [
      { key: 'disabledTools', read: () => JSON.stringify([...this.effectiveDisabled()].sort()) },
      { key: 'disabledAgents', read: () => JSON.stringify([...(this.options.disabledAgents?.() ?? [])].sort()) },
      { key: 'prompt', read: () => this.buildPrompt(this.options.peerPrompt?.() ?? '') },
      { key: 'globalMain', read: () => readGlobalInjection('main') },
      { key: 'caveman', read: () => this.options.cavemanLevel?.() ?? '' },
      { key: 'peerPrompt', read: () => this.options.peerPrompt?.() ?? '' },
    ];
  }

  skills(): SkillScope {
    const capabilities = this.options.capabilities;
    const raw = this.options.flagSettings?.().skillOverrides as SkillScope['skillOverrides'];
    return { cwd: this.cwd, configDir: baseClaudeHome(), pluginDir: this.options.pluginDir?.() ?? undefined, capabilities,
      skillOverrides: capabilities?.effectiveSkills({ ...raw }) ?? raw };
  }

  private compactInstructions?: string;

  instructions() {
    if (this.compactInstructions) return this.compactInstructions;
    const store = this.options.decisionStore;
    const decisions = store?.list(this.sessionId) ?? [];
    return [this.extra.summaryInstructions?.() ||
      'Preserve user goals, constraints, decisions, paths, changes, verification and unfinished work.',
      store && decisions.length ? renderDecisions(decisions, store.archivePath(this.sessionId)) : ''].filter(Boolean).join('\n');
  }

  private buildPrompt(peerPrompt: string) {
    const segments = bridgePromptParts({
      ...this.skills(), engine: 'pi', peer: peerPrompt, caveman: this.options.cavemanLevel?.() ?? null,
      disabledTools: this.effectiveDisabled(), disabledAgents: this.options.disabledAgents?.() ?? [],
    });
    const files = [path.join(baseClaudeHome(), 'CLAUDE.md'), path.join(this.cwd, 'CLAUDE.md'), path.join(this.cwd, '.claude/CLAUDE.md')];
    const caps = this.options.capabilities;
    const search = caps && discoveryPrompt(caps, !this.effectiveDisabled().includes('mcp__cosyee__CapabilitySearch'));
    return [joinPromptSegments(segments), ...(search ? [search] : []),
      ...files.filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'utf8'))].join('\n\n');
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
    return this.startup ??= this.boot().catch(e => {
      if (this.proc) this.proc.dispose();
      else this.finishExit(this.closing ? undefined : String(e));
      throw e;
    }).finally(() => {
      if (this.closing && !this.proc) this.finishExit();
    });
  }

  private async boot() {
    if (proxyPending()) await waitProxyReady();
    if (this.closing) throw new Error('Pi 已关闭');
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
      disabledAgents: [...(this.options.disabledAgents?.() ?? [])],
    };
    const ws = await this.bridge.listen({ bootProfile, canonicalOrder });
    if (this.closing) throw new Error('Pi 已关闭');
    ensurePiAgentDir(accountDir);
    await ensurePiCustomCapabilities(accountDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.promptFile = path.join(dir, randomUUID() + '.md');
    fs.writeFileSync(this.promptFile, this.prompt(), { mode: 0o600 });
    this.reloadFile = path.join(dir, 'cosyee-reload-' + randomUUID() + '.mjs');
    fs.writeFileSync(this.reloadFile, piReloadModelsExtensionSource, { mode: 0o600 });
    this.reloadMarker = path.join(dir, 'reload-' + this.sessionId + '.json');
    modelRevisions.set(this, piModelsRevision(accountDir));
    // --no-extensions 也会关闭 Pi 自带的 tool_search，只显式加载同一安装包的搜索扩展。
    const search = info.pkgRoot && path.join(info.pkgRoot, 'dist', 'extensions', 'tool-search', 'index.js');
    const args = ['--mode', 'rpc', '--session-dir', dir, '--session', this.file,
      ...(search && fs.existsSync(search) ? ['-e', search] : []),
      '-e', extensionPath(), '-e', this.reloadFile, '--no-skills', '--no-extensions', '--no-mcp', '--no-approve',
      '--append-system-prompt', this.promptFile,
      ...(excludeNative.length ? ['--exclude-tools', excludeNative.join(',')] : [])];
    const spec = /\.[cm]?js$/i.test(piPath)
      ? { command: process.execPath, args: [piPath, ...args], verbatim: false } : piSpawnSpec(info, args);
    const env = {
      ...stripInheritedIdentity(piAccountEnv(accountDir)),
      ...this.options.extraEnv?.(),
      PI_CODING_AGENT_DIR: accountDir,
      COSYEE_PI_RELOAD_MARKER: this.reloadMarker,
      COSYEE_SESSION_ID: this.sessionId,
      COSYEE_PI_CANONICAL_TOOLS: JSON.stringify(canonicalOrder),
      COSYEE_PI_BOOT_ACTIVE_NATIVE: JSON.stringify(bootActiveNative),
      ...ws,
    };
    if (this.closing) throw new Error('Pi 已关闭');
    const proc = this.proc = new PiRpcProcess({ ...spec, env, cwd: this.cwd }, { onEvent: ev => this.receive(ev) });
    void proc.exited.then(async () => {
      await this.startup?.catch(() => {});
      this.finishExit(this.closing ? undefined : proc.exitMessage());
    });
    await this.state();
    if (this.closing || !proc.alive) throw new Error('Pi 已关闭');
    this.setBootTools(this.bridge.tools.map(canonicalCosyeeToolName));
    this.captureBootSnapshot();
    this.extra.onNativeId(this.file);
    this.ready();
  }

  private async state() {
    const state = await this.rpc('get_state');
    if (!this.bridge.tools.length) throw new Error('Pi 扩展未就绪');
    this.model = state.model;
    this.level = normalizePiLevel(state.thinkingLevel) ?? state.thinkingLevel;
    this.file = state.sessionFile ?? this.file;
    this.usage.setModel(this.model?.id, this.model?.contextWindow);
    return state;
  }

  private async rpc(type: string, params: Json = {}): Promise<Json> {
    if (!this.proc) throw new Error('Pi 未启动');
    // Pi 开轮前可能先自动压缩，直到压缩结束才确认 prompt。不能因普通 RPC 超时误放行下一轮。
    const res = await this.proc.request(type, params, type === 'compact' ? 0 : this.options.timings?.requestTimeoutMs,
      type === 'prompt' ? 600_000 : undefined);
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
    const modelChanged = provider !== this.model?.provider || modelId !== this.model?.id;
    const reload = await this.syncModelConfig();
    const syncModel = modelChanged || reload === 'reloaded';
    let nextModel: Json | undefined;
    if (syncModel) {
      try {
        nextModel = await this.rpc('set_model', { provider, modelId });
      } catch (e) {
        if (reload === 'reloaded') {
          const detail = e instanceof Error && e.message ? '（' + e.message + '）' : '';
          throw new Error('Pi 模型配置已更新，当前会话无法重新同步模型，请重新打开会话' + detail);
        }
        throw e;
      }
    }
    let baseLevels: string[] | null = null;
    try {
      baseLevels = parsePiThinkingLevels(await this.rpc('get_available_thinking_levels'));
    } catch { /* 旧版 Pi 没有该命令时用模型元数据兜底，不补固定列表 */ }
    if (baseLevels === null) {
      const meta = syncModel ? nextModel : this.model;
      baseLevels = supportedPiLevels(meta && typeof meta === 'object' && !Array.isArray(meta)
        ? meta as { reasoning?: unknown; thinkingLevelMap?: unknown } : {});
    }
    const merged = mergePiCapabilities(baseLevels, readPiCapabilities(this.extra.accountDir)[modelId]);
    const targetLevel = effortToPiLevel(effort);
    if (!targetLevel || !merged.levels.includes(targetLevel)) {
      if (reload === 'pending') {
        throw new Error('Pi 模型配置已更新，当前回合仍在进行，无法安全重载模型；请等待本轮结束后重试，或重新打开会话');
      }
      throw new Error('当前模型不支持该思考强度：' + effort);
    }
    const levelChanged = syncModel || this.level !== targetLevel;
    if (levelChanged) await this.rpc('set_thinking_level', { level: targetLevel });
    if (syncModel || levelChanged) {
      const actual = await this.rpc('get_state');
      const sm = actual.model && typeof actual.model === 'object' && !Array.isArray(actual.model) ? actual.model as Json : null;
      const actualProvider = typeof sm?.provider === 'string' ? sm.provider : undefined;
      const actualId = typeof sm?.id === 'string' ? sm.id : undefined;
      if (syncModel && ((provider !== undefined && actualProvider !== provider) || actualId !== modelId)) {
        throw new Error('Pi 没有采用指定模型');
      }
      const actualLevel = normalizePiLevel(actual.thinkingLevel);
      if (!actualLevel || actualLevel !== targetLevel) throw new Error('Pi 没有采用指定思考档位');
      if (sm && actualProvider && actualId) this.model = sm;
      else if (syncModel) this.model = { provider, id: modelId, ...nextModel };
      this.level = actualLevel;
      if (typeof actual.sessionFile === 'string') this.file = actual.sessionFile;
      if (actualId || typeof sm?.contextWindow === 'number') {
        const window = typeof sm?.contextWindow === 'number'
          ? sm.contextWindow : typeof nextModel?.contextWindow === 'number' ? nextModel.contextWindow : undefined;
        this.usage.setModel(actualId ?? modelId, window);
      }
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
    const actualModel = this.model && typeof this.model.provider === 'string' && typeof this.model.id === 'string'
      ? this.model.provider + '/' + this.model.id : model;
    const applied = piLevelToEffort(this.level ?? targetLevel);
    this.options.hooks.onSettings({ model: actualModel, effort: applied as SessionConfig['effort'] });
  }

  /** 空闲发送前发现 models.json 变化时，通过扩展命令让运行中的 Pi 重载模型；不中断在途回合 */
  private async syncModelConfig(): Promise<'none' | 'reloaded' | 'pending'> {
    const dir = this.extra.accountDir;
    const revision = piModelsRevision(dir);
    const previous = modelRevisions.get(this);
    if (previous === undefined) {
      modelRevisions.set(this, revision);
      return 'none';
    }
    if (previous === revision) return 'none';
    if (this.streaming) return 'pending';
    const reopen = 'Pi 模型配置已更新，但当前会话无法安全重载模型，请重新打开会话';
    const marker = this.reloadMarker;
    if (!marker) throw new Error(reopen);
    try {
      try { fs.rmSync(marker, { force: true }); } catch { /* ignore */ }
      const commandData = await this.rpc('get_commands');
      const commands = Array.isArray(commandData.commands) ? commandData.commands as Json[] : [];
      if (!commands.some((c) => c && c.name === PI_RELOAD_MODELS_COMMAND)) throw new Error(reopen);
      const result = await this.rpc('prompt', { message: '/' + PI_RELOAD_MODELS_COMMAND });
      if (!result || result.disposition !== 'handled') throw new Error(reopen);
      let markerResult: Json | null = null;
      try { markerResult = JSON.parse(fs.readFileSync(marker, 'utf8')) as Json; } catch { /* handled below */ }
      if (!markerResult || markerResult.ok !== true) {
        const detail = typeof markerResult?.error === 'string' && markerResult.error ? '：' + markerResult.error : '';
        throw new Error('Pi 模型配置已更新，但当前会话未能安全重载模型' + detail + '，请重新打开会话');
      }
      modelRevisions.set(this, piModelsRevision(dir));
      return 'reloaded';
    } catch (e) {
      if (e instanceof Error && e.message.includes('请重新打开会话')) throw e;
      const detail = e instanceof Error && e.message ? '（' + e.message + '）' : '';
      throw new Error(reopen + detail);
    }
  }

  async enterPlanMode() {
    this.setConfig({ ...this.config, permissionMode: 'plan' });
    await this.pendingOps;
  }

  override turnEnd(stopped?: RunnerStopInfo) {
    // 核心可能直接投递队列下一条，不经过会话级 onTurnEnd。先同步收回本轮点名。
    this.options.capabilities?.endTurn();
    super.turnEnd(stopped);
  }

  private submit(text: string, opts: Delivery) {
    return this.serialize(async () => {
      const caps = this.options.capabilities;
      // 新投递也不能继承残留授权，包括不走 expand 的注入和压缩；插话仍属于当前轮。
      if (caps && !opts.steer) {
        caps.endTurn();
        await this.bridge.settled();
      }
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
          const message = caps ? (opts.origin || opts.source
            ? text : caps.expand(text, opts.id, opts.steer)) : this.options.expandText?.(text) ?? text;
          if (caps) await this.bridge.settled();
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
      const store = this.options.decisionStore;
      const decisions = store?.list(this.sessionId);
      if (store && decisions?.length) this.addPendingNote(renderDecisions(decisions, store.archivePath(this.sessionId)));
    }
    if (event.type === 'toolEnd') this.toolUseEnd(event.id);
    for (const msg of this.shaper.push(event)) {
      this.pushExternal(msg);
      void this.store.append(msg).catch(e => this.options.hooks.onStatus(this.status, String(e)));
    }
  }

  private receive(ev: Json) {
    switch (ev.type) {
      case 'compaction_start':
        this.autoCompacting = ev.reason !== 'manual';
        break;
      case 'compaction_end':
        this.autoCompacting = !!ev.willRetry;
        break;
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
        this.autoCompacting = false;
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

  /** 交接不能等下一次轮询。仅刷新由委派产生的计数，保留其他后台任务。 */
  settleWaiting(): void {
    const waiting = this.waitingDetail(true);
    if (waiting?.delegates && !waiting.queued && !waiting.awaited) this.syncJobs();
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
      // 空闲压缩不经过 submit，也不产生核心回合结束事件。
      this.options.capabilities?.endTurn();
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
    this.options.capabilities?.endTurn();
    if (this.promptFile) fs.rmSync(this.promptFile, { force: true });
    if (this.reloadFile) fs.rmSync(this.reloadFile, { force: true });
    if (this.reloadMarker) fs.rmSync(this.reloadMarker, { force: true });
  }

  private finishExit(reason?: string) {
    if (this.finished) return;
    this.finished = true;
    try { this.cleanup(); } finally { this.exit(reason); }
  }

  override shutdown() {
    this.closing = true;
    super.shutdown();
    if (this.proc) this.proc.dispose();
    else if (!this.startup) this.finishExit();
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
