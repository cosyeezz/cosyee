import { proxyPending, waitProxyReady } from '../../proxy/runtime.js';
import { randomUUID } from 'node:crypto';
import { scheduler } from '../../scheduler/index.js';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalCosyeeToolName,
  DELEGATE_EFFORTS,
  filterDisabledToolsForEngine,
  isDelegateEffort,
  type DelegateModelList,
  type CachePoint,
} from '@cosyee/shared';
import { sessionCallerOf } from '../../browser/caller.js';
import { renderDecisions } from '../../claude/decisionStore.js';
import { killTree, killTreeSync } from '../../claude/bin.js';
import { toolCallSummary } from '../../claude/runner.js';
import { type RunnerInit } from '../../claude/runnerTypes.js';
import type { StartInputSource } from '../../claude/startInputs.js';
import { resolveCodexInfo, probeCodexVersion } from '../../delegate/codex.js';
import { autoCompactConfigParam, CodexProc } from '../../delegate/codexAppServer.js';
import { CODEX_DELEGATE_DISABLED_FEATURES } from '../../delegate/parse/codex.js';
import { codexVersionTooOldMessage, MIN_CODEX_VERSION, type ModelListPage, N, SR, parseCodexVersion, parseModelPage, turnIdOf, versionLess } from '../../delegate/codexProtocol.js';
import { CodexUsageAdapter } from '../../delegate/usage/codexUsage.js';
import { baseClaudeHome } from '../../paths.js';
import { bridgePromptParts } from '../../systemPrompt/runtime.js';
import { joinPromptSegments, visibleSkills, type SkillScope } from '../../systemPrompt/assemble.js';
import type { Json } from '../../transcript.js';
import { staticEngineTools } from '../kit/catalog.js';
import { EngineCore, type Delivery } from '../kit/core.js';
import type { EngineEvent } from '../kit/events.js';
import { CcShaper } from '../kit/shaper.js';
import { ccTool, nativeToolName } from '../kit/toolNames.js';
import { TranscriptStore } from '../kit/transcript.js';
import type { EngineCaps, EngineModel, MainEngine } from '../types.js';
import { fileToolShape, parseChanges, parseCodexModels, unwrapShellCommand } from '../../delegate/codexEvents.js';
import { gate, registerBridge } from './bridge.js';
import { HttpError } from '../../workspaces.js';
import { historyPoint, revert } from './history.js';
import { CodexEvents } from './events.js';

export interface CodexExtra {
  codexPath: string;
  accountDir: string;
  baseDeny?: string[];
  nativeId?: string;
  onNativeId: (threadId: string) => void;
  onContext?: (used: number, window: number) => void;
  onUsage?: (points: CachePoint[]) => void;
  /**
   * 同步读取当前账号最新的缓存模型能力（Manager 优先取 CodexPool 刚刷新的账号缓存），
   * 不发起 RPC；返回 null/空表示尚无共享能力，由引擎自行读取一次。
   */
  cachedModels?: () => readonly EngineModel[] | null | undefined;
}

export const codexCaps = {
  steer: true, fork: true, rewind: 'native', compact: 'host',
  controlRequests: ['get_context_usage', 'rename_session'], images: true,
} as const;

const extraArgs = [
  'features.hooks', 'skills.include_instructions', 'skills.bundled.enabled',
  'tools.experimental_request_user_input.enabled', ...CODEX_DELEGATE_DISABLED_FEATURES.map(f => 'features.' + f),
].flatMap(key => ['-c', key + '=false']);

/** 主会话脚本包装器按 node 探测版本；普通 exe 走 probeCodexVersion。失败返回 null，由 CodexProc 握手后确认。 */
function probeScriptCodexVersion(execPath: string): string | null {
  try {
    const r = spawnSync(process.execPath, [execPath, '--version'], {
      env: process.env, encoding: 'utf8', timeout: 8000, windowsHide: true,
    });
    if (r.error || r.status !== 0) return null;
    return parseCodexVersion(String(r.stdout ?? ''));
  } catch {
    return null;
  }
}

const MCP_SERVER_ID_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** 解析外部 MCP 工具名（mcp__<server>__<tool>，排除 cosyee 宿主桥），非法格式返回 null */
function parseExternalMcpTool(name: string): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice(5);
  const idx = rest.indexOf('__');
  if (idx <= 0) return null;
  const server = rest.slice(0, idx);
  const tool = rest.slice(idx + 2);
  if (!server || server === 'cosyee' || !tool) return null;
  if (!MCP_SERVER_ID_RE.test(server) || CONTROL_CHAR_RE.test(tool)) return null;
  return { server, tool };
}

/** 将外部 MCP 禁用工具按 server 聚合为 `-c mcp_servers.<server>.disabled_tools=[...]` 参数 */
export function externalMcpDisableArgs(disabledTools: readonly string[]): string[] {
  const byServer = new Map<string, Set<string>>();
  for (const name of disabledTools) {
    const parsed = parseExternalMcpTool(name);
    if (!parsed) continue;
    let set = byServer.get(parsed.server);
    if (!set) {
      set = new Set<string>();
      byServer.set(parsed.server, set);
    }
    set.add(parsed.tool);
  }
  const args: string[] = [];
  for (const server of [...byServer.keys()].sort()) {
    const tools = [...byServer.get(server)!].sort();
    args.push('-c', `mcp_servers.${server}.disabled_tools=[${tools.map(t => JSON.stringify(t)).join(',')}]`);
  }
  return args;
}

/** 从 `mcpServerStatus/list` 响应中提取外部 MCP 服务器名与展开后的 `mcp__<server>__<tool>` 清单 */
function extractExternalMcpTools(res: unknown): { servers: string[]; tools: string[] } {
  const obj = res && typeof res === 'object' ? (res as Json) : null;
  const list = Array.isArray(obj?.data) ? obj.data : Array.isArray(obj?.servers) ? obj.servers : [];
  const servers = new Set<string>();
  const tools = new Set<string>();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const server = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!server || server === 'cosyee') continue;
    servers.add(server);
    const rawTools = entry.tools;
    if (Array.isArray(rawTools)) {
      for (const t of rawTools) {
        const toolName = typeof t === 'string' ? t : (t && typeof t === 'object' && typeof t.name === 'string' ? t.name : '');
        if (toolName) tools.add(`mcp__${server}__${toolName}`);
      }
    } else if (rawTools && typeof rawTools === 'object') {
      for (const toolName of Object.keys(rawTools as Record<string, unknown>)) {
        if (toolName) tools.add(`mcp__${server}__${toolName}`);
      }
    }
  }
  return { servers: [...servers].sort(), tools: [...tools].sort() };
}

export class CodexEngine extends EngineCore implements MainEngine {
  readonly engine = 'codex';
  readonly caps: EngineCaps = {
    ...codexCaps,
    models: async () => {
      const shared = this.sharedModelList();
      if (shared) {
        return shared.models.map((m) => ({
          id: m.value,
          name: m.displayName,
          efforts: [...m.efforts],
          ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        }));
      }
      const proc = await this.ensure();
      const list = await this.fetchModelList(proc);
      return list.models.map((m) => ({
        id: m.value,
        name: m.displayName,
        efforts: [...m.efforts],
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
      }));
    },
  };
  readonly cwd: string;
  readonly accountId: string | null;
  profileId: string | null;
  startPeerPrompt: string | null = null;
  private rawDeny: string[];
  private bootDisabled: string[] = [];
  private externalMcpTools: string[] = [];
  private externalMcpServers = new Set<string>();
  private externalMcpDiscovered = false;
  private currentModel: string;
  /** 按账号缓存 model/list 能力（同一引擎实例只请求一次，后续轮次复用） */
  private modelListCache?: DelegateModelList;
  private modelListPromise?: Promise<DelegateModelList>;
  private readonly mcpExposure = new Map<string, 'deferred' | 'resident'>();
  get toolExposure() { return { codexMcp: this.mcpExposure.get(this.currentModel) }; }

  private async readToolModes() {
    this.mcpExposure.clear();
    try {
      const file = path.join(this.extra.accountDir, 'models_cache.json');
      const { models } = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      for (const model of models) {
        if (typeof model?.slug !== 'string') continue;
        if (model.tool_mode === 'code_mode_only' || model.supports_search_tool === true)
          this.mcpExposure.set(model.slug, 'deferred');
        else if (model.supports_search_tool === false && model.tool_mode === 'direct')
          this.mcpExposure.set(model.slug, 'resident');
      }
    } catch { /* 无可用模型元数据时不显示分类 */ }
  }
  private bridge?: ReturnType<typeof registerBridge>;
  private bridgeTools: string[] = [];
  private items = new Map<string, Json>();
  private proc?: CodexProc;
  private forkProc?: CodexProc;
  private startup?: Promise<CodexProc>;
  private readonly retiring = new Set<CodexProc>();
  private finishingExit = false;
  private store: TranscriptStore;
  private shaper: CcShaper;
  private threadId?: string;
  private legacy = false;
  private historyOp?: Promise<unknown>;
  private turnId?: string;
  private events?: CodexEvents;
  private usage?: CodexUsageAdapter;
  private context: Json = {};
  private submitted?: Promise<void>;
  private readonly watchdogId = `session.codex.watchdog:${randomUUID()}`;
  private watchdog?: NodeJS.Timeout;
  private compacting?: { failure?: string; cancelled?: boolean; cancelPending?: boolean };
  private progressed = false;
  private activeTools = new Set<string>();
  private interruptTimer?: NodeJS.Timeout;

  constructor(private options: RunnerInit, private extra: CodexExtra) {
    super({ ...options, engine: 'codex', inputSources: () => this.buildInputSources(), driver: {
      deliver: (text, opts) => {
        const sent = this.submitted = this.submit(text, opts);
        return sent.finally(() => {
          if (this.submitted === sent) {
            this.submitted = undefined;
            this.flushSteers();
          }
        });
      },
      canSteer: () => !!this.turnId && !this.compacting && !this.submitted,
      cancel: () => this.cancelTurn(),
      setConfig: ({ model, effort }) => {
        this.syncModel(model);
        options.hooks.onSettings({ model, effort });
      },
    } });
    this.cwd = options.cwd;
    this.accountId = options.account?.id ?? null;
    this.profileId = options.profileId?.() ?? null;
    this.currentModel = options.config.model;
    const settings = options.flagSettings?.() as Json | undefined;
    this.rawDeny = [...(extra.baseDeny ?? settings?.permissions?.deny ?? [])];
    this.threadId = extra.nativeId;
    this.store = new TranscriptStore(this.sessionId, this.cwd);
    this.shaper = new CcShaper({ sessionId: this.sessionId, cwd: this.cwd, source: 'codex', model: this.config.model });
  }

  get pid() { return this.proc?.pid; }
  currentDeny(): string[] { return [...this.rawDeny]; }

  private computeBootTools(model = this.currentModel): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const name of [...staticEngineTools('codex', model), ...this.bridgeTools, ...this.externalMcpTools]) {
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
    return out;
  }

  private knownToolsSet(model = this.currentModel): Set<string> | undefined {
    if (!this.externalMcpDiscovered) return undefined;
    const known = new Set<string>(this.computeBootTools(model));
    for (const name of this.bootDisabled) {
      const parsed = parseExternalMcpTool(name);
      if (parsed && this.externalMcpServers.has(parsed.server)) known.add(name);
    }
    return known;
  }

  effectiveDisabledTools(deny: readonly string[] = this.rawDeny): string[] {
    return filterDisabledToolsForEngine(deny, 'codex', this.knownToolsSet()).sort();
  }

  get liveDisabled(): string[] {
    const boot = this.bootTools;
    const effective = this.effectiveDisabledTools();
    if (!boot?.length) return effective;
    const bootSet = new Set(boot.map(canonicalCosyeeToolName));
    return effective.filter(t => bootSet.has(canonicalCosyeeToolName(t)));
  }

  override get runningTools(): string[] {
    const out = new Set(super.runningTools);
    for (const t of this.bridge?.runningTools() ?? []) out.add(t);
    return [...out];
  }

  private syncModel(model?: string) {
    if (!model || model === this.currentModel) return;
    this.currentModel = model;
    if (this.bootTools) this.setBootTools(this.computeBootTools(model));
  }

  async liveApply(deny: string[], profileId: string) {
    this.rawDeny = [...deny];
    this.profileId = profileId;
    this.syncInputsChanged();
  }

  skills(): SkillScope {
    return { cwd: this.cwd, configDir: baseClaudeHome(), pluginDir: this.options.pluginDir?.() ?? undefined,
      skillOverrides: this.options.flagSettings?.().skillOverrides as SkillScope['skillOverrides'] };
  }

  private sessionInfo(model = this.currentModel) {
    const liveSet = new Set(this.liveDisabled.map(canonicalCosyeeToolName));
    const tools = this.computeBootTools(model)
      .filter(name => !liveSet.has(canonicalCosyeeToolName(name)));
    return { model, tools, skills: visibleSkills(this.skills()).map(s => s.name) };
  }

  async initInfo() {
    await this.ensure();
    return this.sessionInfo(this.config.model);
  }

  private renderPrompt(disabled: readonly string[] = this.effectiveDisabledTools()) {
    const peerPrompt = this.options.peerPrompt?.() ?? '';
    const segments = bridgePromptParts({
      ...this.skills(), engine: 'codex', peer: peerPrompt, caveman: this.options.cavemanLevel?.() ?? null,
      disabledTools: disabled, disabledAgents: this.options.disabledAgents?.() ?? [],
    });
    const files = [path.join(baseClaudeHome(), 'CLAUDE.md'), path.join(this.cwd, 'CLAUDE.md'), path.join(this.cwd, '.claude/CLAUDE.md')];
    return [joinPromptSegments(segments), ...files.filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'utf8'))].join('\n\n');
  }

  private buildInputSources(): StartInputSource[] {
    return [
      { key: 'disabledTools', read: () => JSON.stringify(this.effectiveDisabledTools()) },
      { key: 'disabledAgents', read: () => JSON.stringify([...(this.options.disabledAgents?.() ?? [])].sort()) },
      { key: 'prompt', read: () => this.renderPrompt() },
      { key: 'model', read: () => this.currentModel },
    ];
  }

  override start() {
    super.start();
    void this.ensure().catch(() => {});
  }

  private ensure() {
    if (this.finishingExit) return Promise.reject(new Error('Codex 已关闭'));
    if (!this.alive) super.start();
    return this.startup ??= this.boot().catch(e => {
      this.proc?.shutdown(e);
      if (!this.proc) { this.bridge?.dispose(); this.finishExit(this.alive ? String(e) : undefined); }
      throw e;
    });
  }

  private async fetchModelList(proc: CodexProc): Promise<DelegateModelList> {
    const pages: ModelListPage[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const page = parseModelPage(await proc.request('model/list', { limit: 100, includeHidden: false, cursor }));
      pages.push(page);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return parseCodexModels(pages);
  }

  /** 把 Manager/CodexPool 的当前账号模型能力转成引擎内部列表；不发起 RPC */
  private sharedModelList(): DelegateModelList | null {
    let source: readonly EngineModel[] | null | undefined;
    try {
      source = this.extra.cachedModels?.();
    } catch {
      source = undefined;
    }
    if (!source?.length) return null;
    const models = source.map((m) => {
      const raw = m.efforts ?? [];
      const efforts = DELEGATE_EFFORTS.filter((e) => raw.includes(e));
      const defaultEffort = isDelegateEffort(m.defaultEffort) ? m.defaultEffort : null;
      return { value: m.id, displayName: m.name, efforts, ...(defaultEffort ? { defaultEffort } : {}) };
    });
    return { models, current: null, at: 0 };
  }

  private async cachedModelList(proc: CodexProc): Promise<DelegateModelList> {
    const shared = this.sharedModelList();
    if (shared) return shared;
    if (this.modelListCache) return this.modelListCache;
    if (!this.modelListPromise) {
      this.modelListPromise = this.fetchModelList(proc).then((list) => {
        const latest = this.sharedModelList();
        if (latest) return latest;
        this.modelListCache = list;
        return list;
      }).finally(() => {
        this.modelListPromise = undefined;
      });
    }
    return this.modelListPromise;
  }

  /** Codex 不下发 default 占位：按模型真实支持的档位校正，默认 / 不支持时用模型默认真实值（未知则省略） */
  private async resolveEffort(proc: CodexProc, model: string, effort: string): Promise<string | undefined> {
    let list: DelegateModelList | undefined;
    try {
      list = await this.cachedModelList(proc);
    } catch {
      list = undefined;
    }
    const entry = list?.models.find((m) => m.value === model);
    if (!entry) return effort === 'default' ? undefined : effort;
    if (effort === 'default') return entry.defaultEffort ?? undefined;
    if (entry.efforts.includes(effort as (typeof entry.efforts)[number])) return effort;
    return entry.defaultEffort ?? undefined;
  }

  private createProc(env: NodeJS.ProcessEnv, disabledTools: readonly string[] = []) {
    const { accountDir, codexPath } = this.extra;
    const info = resolveCodexInfo({ ...process.env, COSYEE_CODEX: codexPath });
    if (!info) throw new Error('找不到 Codex');
    const script = /\.[cm]?js$/i.test(info.execPath);
    const version = script ? probeScriptCodexVersion(info.execPath) : probeCodexVersion(info.execPath, process.env);
    if (version && versionLess(version, MIN_CODEX_VERSION)) throw new Error(codexVersionTooOldMessage(version));
    // 原生子代理禁用参数由 CodexProc 按版本加在最后，避免被这里的配置覆盖
    const procArgs = [...extraArgs, ...externalMcpDisableArgs(disabledTools)];
    return new CodexProc(this.sessionId, info, this.cwd,
      { id: this.accountId ?? 'default', dir: accountDir }, 0, {
        textOnly: false, skipDelegateArgs: true, extraArgs: procArgs, version,
        spawn, kill: killTree, killSync: killTreeSync, now: Date.now,
        requestTimeoutMs: this.options.timings?.requestTimeoutMs ?? 60_000,
        onServerRequest: (method, params) => this.incoming(method, params as Json),
        baseEnv: { ...process.env, ...env }, onGone: () => {},
      });
  }

  private async discoverExternalMcpTools(proc: CodexProc, threadId: string) {
    try {
      const res = await proc.request('mcpServerStatus/list', { threadId });
      const { servers, tools } = extractExternalMcpTools(res);
      this.externalMcpServers = new Set(servers);
      this.externalMcpTools = tools;
      this.externalMcpDiscovered = true;
    } catch {
      // 模拟进程或不支持 mcpServerStatus/list 的环境优雅回退
    }
  }

  private async boot() {
    if (proxyPending()) await waitProxyReady();
    if (!this.alive) throw new Error('Codex 已关闭');
    const env = this.options.extraEnv?.() ?? {};
    this.externalMcpTools = [];
    this.externalMcpServers.clear();
    this.externalMcpDiscovered = false;
    this.bootDisabled = this.effectiveDisabledTools();
    const bridge = this.bridge = registerBridge(this, this.options, env.COSYEE_API_URL ?? '', this.bootDisabled);
    this.bridgeTools = await bridge.tools();
    if (!this.alive) throw new Error('Codex 已关闭');
    const proc = this.proc = this.createProc(env, this.bootDisabled);
    let attached = false;
    proc.onUnavailable(error => {
      bridge.dispose();
      if (this.proc !== proc) return;
      const events = this.events;
      this.clearTurn();
      if (events) events.push(N.error, { error });
      const stopped = events?.finish(!this.alive);
      if (!this.alive || !attached) {
        this.finishExit(this.alive ? error.message : undefined);
        return;
      }
      // 已绑定的实例可重连，但最终退出时仍须等待旧进程的管道关闭。
      this.retiring.add(proc);
      void proc.whenClosed().then(() => this.retiring.delete(proc));
      this.proc = undefined;
      this.startup = undefined;
      if (events) {
        this.cancelCards(false);
        this.turnEnd(stopped);
      }
    });
    await proc.ready;
    if (!this.alive || proc.dead) throw new Error('Codex 已关闭');
    this.startPeerPrompt = this.options.peerPrompt?.() ?? '';
    const developerInstructions = this.renderPrompt(this.bootDisabled);
    const { thread } = await proc.request(this.threadId ? 'thread/resume' : 'thread/start', {
      threadId: this.threadId, cwd: this.cwd, model: this.config.model, developerInstructions,
      config: {
        ...autoCompactConfigParam(this.config.model).config,
        'mcp_servers.cosyee': bridge.config,
        'shell_environment_policy.set.COSYEE_SESSION_ID': this.sessionId,
        'shell_environment_policy.set.COSYEE_BROWSER_CALLER': sessionCallerOf(this.sessionId),
      },
    });
    if (!this.alive || proc.dead) throw new Error('Codex 已关闭');
    if (!thread?.id || (this.threadId && thread.id !== this.threadId)) throw new Error('Codex 线程 ID 不匹配');
    this.threadId = thread.id;
    this.legacy = thread.historyMode === 'legacy';
    proc.setThread(thread.id, { busy: false, lastUsed: Date.now(), lastTotal: null,
      sink: (method, params) => this.receive(method, params as Json) });
    await Promise.all([this.discoverExternalMcpTools(proc, thread.id), this.readToolModes()]);
    if (!this.alive || proc.dead) throw new Error('Codex 已关闭');
    this.setBootTools(this.computeBootTools(this.currentModel));
    this.captureBootSnapshot();
    attached = true;
    this.extra.onNativeId(thread.id);
    this.ready();
    return proc;
  }

  async enterPlanMode() {
    this.setConfig({ ...this.config, permissionMode: 'plan' });
    this.options.hooks.onMode?.('plan');
    this.emit({ type: 'mode', mode: 'plan' });
  }

  private async incoming(method: string, p: Json) {
    const active = this.alive && !!this.events && p.threadId === this.threadId && p.turnId === this.turnId;
    const blocked = (name: string, input: Json) => !active || !!gate(this, this.options, name, input);
    const item = this.items.get(p.itemId);
    switch (method) {
      case SR.commandApproval: {
        const command = p.command ?? item?.command;
        const deny = !command || blocked('commandExecution', { command: unwrapShellCommand(command).command });
        return { decision: deny ? 'decline' : 'accept' };
      }
      case SR.fileApproval: {
        // 审批只有 itemId，补丁来自先前的 item/started。
        const changes = parseChanges(item?.changes);
        const deny = !changes.length || changes.some(change => blocked('fileChange', fileToolShape([change]).input));
        return { decision: deny ? 'decline' : 'accept' };
      }
      case SR.permissionsApproval: {
        const access = p.permissions?.fileSystem;
        const write = access?.write?.length || access?.entries?.some((entry: Json) => entry.access === 'write');
        const deny = blocked('commandExecution', { command: item?.command ?? '' }) ||
          (write && (blocked('Edit', {}) || blocked('Write', {})));
        return { permissions: deny ? {} : p.permissions, scope: 'turn' };
      }
      case SR.userInput: {
        if (blocked('AskUserQuestion', p)) return { answers: {} };
        const questions = p.questions.map((q: Json) => ({ ...q, options: q.options ?? [], multiSelect: false }));
        this.watch(1_800_000);
        const reply = await this.openCard({ kind: 'question', toolUseId: p.itemId, input: { questions } });
        if (this.turnId === p.turnId) this.watch(600_000);
        const answers: Json = {};
        for (const q of questions) {
          const answer = 'behavior' in reply && reply.behavior === 'allow' ? (reply.updatedInput.answers as Record<string, string>)[q.question]
            : 'message' in reply ? reply.message : undefined;
          answers[q.id] = { answers: answer ? [answer] : [] };
        }
        return { answers };
      }
      case SR.elicitation: return { action: 'decline', content: null, _meta: null };
      case SR.legacyExecApproval:
      case SR.legacyPatchApproval: return { decision: 'denied' };
      default: return undefined;
    }
  }

  private async submit(text: string, opts: Delivery) {
    if (this.historyOp) await this.historyOp.catch(() => {});
    const clientUserMessageId = opts.injected ? 'cosyee-hidden:' + opts.id : opts.id;
    const proc = await this.ensure();
    if (!this.alive || proc.dead) throw new Error('Codex 已关闭');
    const threadId = this.threadId!;
    const { model, effort } = opts.config;
    this.syncModel(model);
    const trimmed = text.trim();
    if (!opts.steer && !opts.injected && /^\/compact(?:\s|$)/.test(trimmed)) {
      const focus = trimmed.slice('/compact'.length).trim();
      for (const note of opts.notes) this.addPendingNote(note);
      this.compacting = {};
      const events = this.events = new CodexEvents(this.sessionInfo(model), event => this.emit(event));
      this.usage = new CodexUsageAdapter({ threadId, model });
      this.watch(300_000);
      try {
        if (focus) {
          await proc.request('thread/inject_items', { threadId, items: [{
            type: 'message', role: 'developer',
            content: [{ type: 'input_text', text: `本次上下文压缩请重点保留以下内容：\n${focus}` }],
          }] });
          if (this.events !== events) return;
          if (this.compacting?.cancelled) {
            events.push(N.error, { error: { message: 'Codex 压缩已中断' } });
            this.clearTurn();
            this.turnEnd(events.finish(true));
            return;
          }
        }
        await proc.request('thread/compact/start', { threadId });
      } catch (error) {
        if (this.events !== events) return;
        const aborted = !!this.compacting?.cancelled;
        events.push(N.error, { error });
        this.clearTurn();
        this.turnEnd(events.finish(aborted));
      }
      return;
    }
    const resolvedEffort = opts.steer ? undefined : await this.resolveEffort(proc, model, effort);
    const expectedTurnId = opts.steer ? this.turnId : undefined;
    const notes = opts.injected ? [...opts.notes, text] : opts.notes;
    let message = opts.injected ? '' : this.options.expandText?.(text) ?? text;
    if (notes.length) {
      try {
        await proc.request('thread/inject_items', { threadId, items: notes.map(note => ({
          type: 'message', role: 'developer', content: [{ type: 'input_text', text: note }],
        })) });
      } catch (error) {
        if (proc.dead) throw error;
        message = [...notes, message].filter(Boolean).join('\n\n');
      }
    }
    const input: Json[] = [{ type: 'text', text: message, text_elements: [] }];
    if (!opts.injected) {
      for (const [, file] of text.matchAll(/@"([^"]+\.(?:png|jpe?g|gif|webp))"/gi)) {
        input.push({ type: 'localImage', path: path.resolve(this.cwd, file) });
      }
      await this.store.user(text, opts.id);
    }
    if (!this.alive || proc.dead) throw new Error('Codex 已关闭');
    if (opts.steer) {
      if (!expectedTurnId || expectedTurnId !== this.turnId) throw new Error('Codex 插话目标轮已结束');
      await proc.request('turn/steer', { threadId, expectedTurnId, input, clientUserMessageId });
      return;
    }
    const events = this.events = new CodexEvents(this.sessionInfo(model), event => this.emit(event));
    this.usage = new CodexUsageAdapter({ threadId, model });
    try {
      this.watch(120_000);
      const { turn } = await proc.request('turn/start', {
        threadId, input, clientUserMessageId,
        cwd: this.cwd, model, ...(resolvedEffort ? { effort: resolvedEffort } : {}), approvalPolicy: 'untrusted', approvalsReviewer: 'user',
        sandboxPolicy: { type: this.config.permissionMode === 'plan' ? 'readOnly' : 'dangerFullAccess' },
      });
      if (this.events === events) this.turnId = turn.id;
    } catch (error) {
      if (this.events !== events) return;
      events.push(N.error, { error });
      this.clearTurn();
      this.turnEnd(events.finish());
    }
  }

  private watch(ms: number) {
    clearTimeout(this.watchdog);
    const proc = this.proc;
    scheduler.observe({
      id: this.watchdogId, title: 'Codex 主会话事件看门狗', group: 'session', owner: `session:${this.sessionId}`,
      note: `等待事件超时 ${ms / 1000} 秒`,
    });
    this.watchdog = setTimeout(() => {
      scheduler.unobserve(this.watchdogId);
      proc?.shutdown(new Error('Codex 等待事件超时'));
    }, ms);
    this.watchdog.unref();
  }

  private clearTurn() {
    clearTimeout(this.watchdog);
    scheduler.unobserve(this.watchdogId);
    clearTimeout(this.interruptTimer);
    this.items.clear();
    this.compacting = undefined;
    this.progressed = false;
    this.activeTools.clear();
    this.turnId = undefined;
    this.events = undefined;
  }

  private emit(event: EngineEvent) {
    if (event.type === 'textDelta' || event.type === 'thinkingDelta' || event.type === 'toolStart') this.progressed = true;
    if (event.type === 'toolStart') {
      this.activeTools.add(event.id);
      if (event.name === 'mcp__cosyee__delegate') this.bridge?.delegateStart(event.id);
      this.toolUseStart(event.id, nativeToolName('codex', event.name, event.bridge));
      const tool = ccTool('codex', event.name, event.input);
      this.options.evolve?.monitor.start({ id: event.id, sessionId: this.sessionId, scope: 'main',
        backend: 'codex', tool: tool.name, summary: toolCallSummary(tool.name, tool.input), startedAt: Date.now() });
      this.usage?.push({ sessionUpdate: 'tool_call', toolCallId: event.id });
    }
    if (event.type === 'toolEnd') {
      this.activeTools.delete(event.id);
      this.bridge?.toolEnd(event.id);
      this.toolUseEnd(event.id);
      this.options.evolve?.monitor.end(event.id, event.isError ? 'error' : 'ok',
        event.isError ? String(event.output).slice(0, 500) : undefined, Date.now());
    }
    if (event.type === 'usage') this.extra.onContext?.(event.contextUsed, event.contextWindow);
    if (event.type === 'usage') this.context = event.contextWindow && event.contextUsed
      ? { totalTokens: event.contextUsed, maxTokens: event.contextWindow } : {};
    for (const msg of this.shaper.push(event)) {
      this.pushExternal(msg);
      void this.store.append(msg).catch(e => this.options.hooks.onStatus(this.status, String(e)));
    }
  }

  private receiveCompact(method: string, params: Json, events: CodexEvents) {
    const compact = this.compacting!;
    const id = turnIdOf(params);
    if (method === N.turnStarted && id && !this.turnId) {
      this.turnId = id;
      events.push(method, params);
      this.emit({ type: 'compactStart', trigger: 'manual' });
      if (compact.cancelPending || compact.cancelled) {
        compact.cancelPending = false;
        void this.sendTurnInterrupt(id).catch(() => {});
      }
      return;
    }
    if (method === N.error) compact.failure = params.error?.message || 'Codex 压缩出错';
    if (!id || id !== this.turnId) return;
    const failed = (item: Json) => item.type === 'contextCompaction' &&
      (item.status === 'failed' || item.status === 'declined' || item.error);
    if (method === N.itemCompleted && failed(params.item)) compact.failure = 'Codex 压缩未完成';
    if (method !== N.turnCompleted) return;
    const turn = params.turn;
    const cancelled = compact.cancelled || turn.status === 'interrupted';
    if (!cancelled && !compact.failure && turn.status === 'completed' && !turn.error && !turn.items?.some(failed)) {
      this.emit({ type: 'compactEnd' });
      this.markCompacted();
      this.context = {};
      const store = this.options.decisionStore;
      const decisions = store?.list(this.sessionId);
      if (store && decisions?.length) this.addPendingNote(renderDecisions(decisions, store.archivePath(this.sessionId)));
    } else {
      events.push(N.error, { error: turn.error ?? { message: compact.failure || 'Codex 压缩未完成' } });
    }
    this.clearTurn();
    this.turnEnd(events.finish(cancelled));
  }

  private receive(method: string, params: Json) {
    if (method === N.threadClosed) return this.proc?.shutdown(new Error('Codex 线程已关闭'));
    const id = turnIdOf(params);
    if (!this.events || (id && this.turnId && id !== this.turnId)) return;
    if (this.compacting) {
      const points = this.usage?.push({ method, params });
      if (points?.length) this.extra.onUsage?.(points);
      return this.receiveCompact(method, params, this.events);
    }
    if (method === N.turnStarted && id) this.turnId = id;
    if (method === N.itemStarted) this.items.set(params.item.id, params.item);
    if (method === N.itemCompleted) this.items.delete(params.item.id);
    const points = this.usage?.push({ method, params });
    if (points?.length) this.extra.onUsage?.(points);
    const stopped = this.events.push(method, params);
    if (method === N.turnCompleted) {
      this.clearTurn();
      this.turnEnd(stopped);
    } else {
      if (this.progressed) this.watch(this.activeTools.size ? 1_800_000 : 600_000);
      if (method === N.turnStarted) this.flushSteers();
    }
  }

  private async sendTurnInterrupt(turnId: string) {
    if (!this.proc || !this.threadId) return;
    const proc = this.proc;
    clearTimeout(this.interruptTimer);
    if (!this.drainingForHandoff) this.interruptTimer = setTimeout(() => proc.shutdown(new Error('Codex 中断超时')), 5000);
    await proc.request('turn/interrupt', { threadId: this.threadId, turnId });
  }

  private async cancelTurn() {
    if (this.compacting) this.compacting.cancelled = true;
    if (!this.turnId) await this.submitted;
    if (this.compacting && !this.turnId) {
      this.compacting.cancelPending = true;
      return;
    }
    if (!this.turnId || !this.proc) return;
    await this.sendTurnInterrupt(this.turnId);
  }

  async request(subtype: string, extra?: Json): Promise<Json> {
    if (subtype === 'rename_session') {
      const clean = String(extra?.title ?? '').replace(/[\r\n]+/g, ' ').trim();
      if (clean) await this.store.title(clean);
      return { ok: true };
    }
    if (subtype !== 'get_context_usage') throw new Error('Codex 不支持 ' + subtype);
    return { ...this.context };
  }

  async loadSession() { await this.ensure(); }
  private async withHistory<T>(fn: (proc: CodexProc, threadId: string) => Promise<T>): Promise<T> {
    if (this.historyOp) throw new HttpError(409, '会话忙');
    const task = this.ensure().then(async proc => {
      if (!this.canReset()) throw new HttpError(409, '会话忙');
      return fn(proc, this.threadId!);
    });
    this.historyOp = task;
    try { return await task; }
    finally { this.historyOp = undefined; }
  }

  fork(targetId?: string) {
    return this.withHistory(async (proc, threadId) => {
      const params: Json = { threadId };
      if (targetId !== undefined) {
        const point = await historyPoint(proc, threadId, this.store, targetId);
        if (!point.lastTurnId) throw new HttpError(400, '这已经是第一条消息，它之前没有可分支的内容');
        params.lastTurnId = point.lastTurnId;
      }
      // unsubscribe 有卸载宽限期。独立进程从磁盘分支，退出释放写锁后再让新会话恢复。
      if (proxyPending()) await waitProxyReady();
      if (!this.alive) throw new Error('Codex 已关闭');
      const worker = this.forkProc = this.createProc(this.options.extraEnv?.() ?? {});
      try {
        await worker.ready;
        const { thread } = await worker.request('thread/fork', params);
        if (!thread?.id || thread.id === threadId) throw new Error('Codex 没有返回新线程');
        return thread.id as string;
      } finally {
        worker.shutdown(new Error('Codex 分支操作结束'));
        await worker.whenClosed();
        this.forkProc = undefined;
      }
    });
  }

  rewind(targetId: string) {
    return this.withHistory(async (proc, threadId) => {
      const point = await historyPoint(proc, threadId, this.store, targetId);
      if (this.legacy) throw new HttpError(400, 'Codex 旧版线程不支持原生回退');
      await revert(proc, threadId, this.store.file, point.beforeTurnId, point.keep);
      this.store = new TranscriptStore(this.sessionId, this.cwd);
      this.context = {};
      return { rewound: true, prefillText: point.prefillText };
    });
  }

  private finishExit(reason?: string) {
    if (this.finishingExit) return;
    this.finishingExit = true;
    const pending: Promise<unknown>[] = [];
    if (this.startup) pending.push(this.startup);
    for (const proc of [this.proc, this.forkProc, ...this.retiring]) {
      if (proc) pending.push(proc.whenClosed());
    }
    if (pending.length) void Promise.allSettled(pending).then(() => this.exit(reason));
    else this.exit(reason);
  }

  private stopProcesses(sync: boolean) {
    super.shutdown();
    const error = new Error('Codex 已关闭');
    this.forkProc?.shutdown(error, { sync });
    this.proc?.shutdown(error, { sync });
    this.finishExit();
  }
  override shutdown() { this.stopProcesses(false); }
  kill() { this.shutdown(); }
  killSync() { this.stopProcesses(true); }
}

export function createCodexEngine(init: RunnerInit, extra: CodexExtra) {
  return new CodexEngine(init, extra);
}
