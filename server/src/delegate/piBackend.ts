// Pi 委派后端：每次委派起一个 `pi --mode rpc` 短进程（启动约 0.3 秒，不需要常驻池），跑完杀进程树。
// - 账号：每个账号一个独立的 PI_CODING_AGENT_DIR（auth.json / models.json / sessions），只用 Cosyee 里添加的账号；
// - 会话：--session-dir <账号目录>/sessions + --session-id <uuid>，续聊用同一个 id（同一个工作区）；
// - 只读：工具白名单只给 read / grep / find / ls；否则加 bash / edit / write（Windows 再加 powershell）；
// - 禁用扩展 / 技能 / 提示模板 / MCP / 项目本地配置（Pi 没有内置子代理，扩展是唯一来源）；保留 AGENTS.md / CLAUDE.md；
// - 自动压缩：按模型窗口写账号目录的 settings.json，让上下文用到统一触发点就压缩（见 ensurePiCompactionSettings）；
// - 系统提示词（角色说明 + 智能体正文）写进账号目录里的文件，用 --append-system-prompt <文件> 传，续聊时再传同一个文件；
// - 取消：发 abort，等 agent_settled，超时就杀进程。
import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { scheduler } from '../scheduler/index.js';
import type { spawn as nodeSpawn } from 'node:child_process';
import { DELEGATE_EFFORTS, type DelegateEffort, type DelegateModel, type DelegateModelList, type SubagentAvailability } from '@cosyee/shared';
import type { Json } from '../transcript.js';
import { browserCallerEnv } from '../browser/caller.js';
import { piAccountEnv, ensurePiAgentDir, ensurePiCompactionSettings } from '../accounts/pi-env.js';
import { piAccountsRoot } from '../paths.js';
import { ensurePiCustomCapabilities, isPiAuthError, plainPiAccountDir, readPiCapabilities } from '../accounts/pi-status.js';
import {
  effortToPiLevel, effortsForLevels, normalizePiLevel, normalizePiLevels, parsePiModelList,
  parsePiThinkingLevels, piLevelToEffort,
  type ParsePiModelOptions, type PiCapabilityMap, type PiThinkingLevel,
} from './piLevels.js';
import { BackendError, stripInheritedIdentity, taskIdentityEnv, type BackendCompactOptions, type BackendCompactResult, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { PI_NOT_LOGGED_IN, piSpawnSpec, resolvePiInfo, type PiInfo } from './pi.js';
import { PiEventTranslator, type PiCompactionEnd } from './piEvents.js';
import { delegateEnv, delegateMeta } from '../proxy/env.js';
import { PiRpcProcess } from './piRpc.js';
import { PiUsageAdapter, safePush } from './usage/index.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface PiAccountRef {
  id: string;
  generation?: number;
  /** PI_CODING_AGENT_DIR */
  dir: string;
  /** auth.json 里的提供方 id；运行时只用这个提供方的模型 */
  provider: string;
  label?: string;
}

/** 账号模块要实现的接口 */
export interface PiAccountSource {
  /** 当前账号；一个账号都没有为 null */
  active(): PiAccountRef | null;
  accountFor(id: string): PiAccountRef | null;
  /** 账号是否已登录（看凭据文件与最近的认证失败，不起进程不联网）；账号不存在为 null */
  loggedIn(id: string): boolean | null;
  /** 运行报认证失败：标记账号需要重新登录 */
  noteAuthError?(id: string, message: string): void;
  /** 运行成功（拿到过模型回复）：清除认证失败标记 */
  noteAuthOk?(id: string): void;
  /** 持有到进程真实关闭。模型查询只占用目录，不计入执行任务数。 */
  track?(id: string, generation?: number, purpose?: 'run' | 'models'): () => void;
  captureAccount?(id: string): () => boolean;
}

const NO_ACCOUNTS: PiAccountSource = { active: () => null, accountFor: () => null, loggedIn: () => null };

export function piNotLoggedInMessage(account: PiAccountRef | null): string {
  if (!account) return PI_NOT_LOGGED_IN;
  return `Pi 账号「${account.label || account.provider}」未登录或凭据已失效：请在设置里重新登录该账号`;
}

export { PI_THINKING_LEVELS, effortToPiLevel, piLevelToEffort, supportedPiLevels } from './piLevels.js';
export type { PiThinkingLevel } from './piLevels.js';

export interface PiModelInfo {
  id: string;
  name: string;
  provider: string;
  levels: PiThinkingLevel[];
  contextWindow: number | null;
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
  unsupportedEfforts?: string[];
}

/** get_available_models 的 data → 该提供方的模型 */
export function parsePiModels(
  data: unknown,
  provider: string,
  capabilitiesOrOptions?: PiCapabilityMap | ParsePiModelOptions,
  current?: { model: string; levels: readonly string[] } | null,
): PiModelInfo[] {
  const opts: ParsePiModelOptions = isObj(capabilitiesOrOptions)
    && ('capabilities' in capabilitiesOrOptions || 'current' in capabilitiesOrOptions)
    ? capabilitiesOrOptions as ParsePiModelOptions
    : { capabilities: capabilitiesOrOptions as PiCapabilityMap | undefined, current };
  return parsePiModelList(data, provider, opts);
}

/** 模型的可选强度（只有 off 时视为不支持选择强度） */
function effortsOf(m: PiModelInfo): DelegateEffort[] {
  return effortsForLevels(m.levels);
}

export function toPiModelList(models: PiModelInfo[], current: { model: string; level: string | null } | null, at: number): DelegateModelList {
  const out: DelegateModel[] = models.map((m) => ({
    value: m.id,
    displayName: m.name,
    efforts: effortsOf(m),
    ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
    ...(m.effortDescriptions ? { effortDescriptions: m.effortDescriptions } : {}),
    ...(m.unsupportedEfforts?.length ? { unsupportedEfforts: m.unsupportedEfforts } : {}),
  }));
  let cur: DelegateModelList['current'] = null;
  if (current) {
    const m = models.find((x) => x.id === current.model);
    const lvl = current.level ? normalizePiLevel(current.level) : null;
    const levels = m ? normalizePiLevels(m.levels) : [];
    const selectable = m ? effortsOf(m).length > 0 : false;
    cur = { model: current.model, effort: m && lvl && selectable && levels.includes(lvl) ? piLevelToEffort(lvl) : null };
  }
  return { models: out, current: cur, at };
}

/** 想要的强度落到模型支持的最近一档；模型不支持选择强度返回 null（不传 --thinking） */
const AUTO_FIT_UNSUPPORTED = new Set(['ultra', 'persistent']);
export function fitPiLevel(m: PiModelInfo | undefined, want: DelegateEffort | null | undefined): PiThinkingLevel | null {
  if (!want) return null;
  const lvl = effortToPiLevel(want);
  if (!lvl) return null;
  if (!m) return AUTO_FIT_UNSUPPORTED.has(String(want)) ? null : lvl;
  const levels = normalizePiLevels(m.levels);
  if (levels.includes(lvl)) return lvl;
  if (AUTO_FIT_UNSUPPORTED.has(String(want))) return null;
  if (!levels.some((l) => l !== 'off')) return null;
  const idx = (l: PiThinkingLevel) => DELEGATE_EFFORTS.indexOf(piLevelToEffort(l));
  const target = DELEGATE_EFFORTS.indexOf(want);
  return levels.reduce((best, l) => (Math.abs(idx(l) - target) < Math.abs(idx(best) - target) ? l : best));
}

const READ_TOOLS = ['read', 'grep', 'find', 'ls'];
const WRITE_TOOLS = ['bash', 'edit', 'write'];

/** 运行参数（不含 node 与 cli.js） */
export function piRunArgs(o: {
  dir: string;
  sessionId: string;
  provider: string;
  model: string | null;
  level: PiThinkingLevel | null;
  promptFile: string | null;
  offline: boolean;
  platform?: NodeJS.Platform;
}): string[] {
  // 子代理不做工具权限拦截：只读（计划模式 / Explore / Plan）也给全部工具，只靠提示词约束
  const tools = [...READ_TOOLS, ...WRITE_TOOLS, ...((o.platform ?? process.platform) === 'win32' ? ['powershell'] : [])];
  return [
    '--mode', 'rpc',
    ...(o.offline ? ['--offline'] : []),
    '--session-dir', path.join(o.dir, 'sessions'),
    '--session-id', o.sessionId,
    '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-mcp', '--no-approve',
    '--tools', tools.join(','),
    // Pi 要求 --provider 必须配 --model；没选模型时都不传，由 Pi 按账号目录里唯一的凭据挑默认模型（续聊时沿用会话里记的模型）
    ...(o.model ? ['--provider', o.provider, '--model', o.model] : []),
    ...(o.level ? ['--thinking', o.level] : []),
    ...(o.promptFile ? ['--append-system-prompt', o.promptFile] : []),
  ];
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function promptFileOf(dir: string, sessionId: string): string {
  return path.join(dir, 'prompts', `${sessionId}.md`);
}

function writePromptFile(dir: string, sessionId: string, systemPrompt: string | undefined): string {
  const file = promptFileOf(dir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, systemPrompt ?? '', { mode: 0o600 });
  return file;
}

/** 会话的模型与强度：续聊时沿用（Pi 的会话文件也记了，这里再显式传一次，防止被账号默认模型盖掉） */
interface SessionChoice {
  account: PiExecution;
  model: string | null;
  level: PiThinkingLevel | null;
}

interface LiveSession {
  proc: PiRpcProcess;
  closing: boolean;
}

interface PiExecution extends PiAccountRef {
  current(): boolean;
}

function sameAccount(a: PiAccountRef, b: PiAccountRef | null): boolean {
  return !!b && a.id === b.id && a.dir === b.dir && a.provider === b.provider && a.generation === b.generation;
}

export interface PiBackendOptions {
  resolve?: () => PiInfo | null;
  accounts?: PiAccountSource;
  spawn?: typeof nodeSpawn;
  kill?: (pid: number) => void;
  now?: () => number;
  /** 取消后等 agent_settled 的宽限（毫秒），超时直接杀进程 */
  abortGraceMs?: number;
  /** 发出 prompt 后多久没有任何输出就当卡死（毫秒）；0 = 不限 */
  idleTimeoutMs?: number;
  /** 按需压缩（compact）等待超时（毫秒）；0 = 不限 */
  compactTimeoutMs?: number;
  /** 模型列表缓存时间 */
  modelTtlMs?: number;
  /** 账号可用性可能变化（认证失败等）时通知上层刷新界面 */
  onChanged?: () => void;
}

const MODEL_TTL = 10 * 60_000;

export class PiBackend implements DelegateBackend {
  readonly id = 'pi';
  readonly label = 'Pi';
  private readonly resolveFn: () => PiInfo | null;
  private readonly accounts: PiAccountSource;
  private readonly spawnFn: typeof nodeSpawn | undefined;
  private readonly killFn: ((pid: number) => void) | undefined;
  private readonly now: () => number;
  private readonly abortGraceMs: number;
  private readonly activeAborters = new Map<string, Set<() => void>>();
  private readonly idleTimeoutMs: number;
  private readonly compactTimeoutMs: number;
  private readonly modelTtlMs: number;
  private readonly onChanged: (() => void) | undefined;
  private readonly modelCache = new Map<string, { account: PiExecution; list: DelegateModelList; models: PiModelInfo[]; at: number }>();
  private readonly modelInflight = new Map<string, {
    account: PiExecution;
    ticket: symbol;
    refresh: boolean;
    promise: Promise<{ list: DelegateModelList; models: PiModelInfo[] }>;
  }>();
  private readonly sessions = new Map<string, SessionChoice>();
  /** 会话 id → 还活着的 Pi 进程退出：同一会话不能有两个进程同时写记录 */
  private readonly liveProcs = new Map<string, LiveSession>();
  private readonly live = new Set<PiRpcProcess>();

  constructor(o: PiBackendOptions = {}) {
    this.resolveFn = o.resolve ?? (() => resolvePiInfo());
    this.accounts = o.accounts ?? NO_ACCOUNTS;
    this.spawnFn = o.spawn;
    this.killFn = o.kill;
    this.now = o.now ?? Date.now;
    this.abortGraceMs = o.abortGraceMs ?? 5000;
    this.idleTimeoutMs = o.idleTimeoutMs ?? 15 * 60_000;
    this.compactTimeoutMs = o.compactTimeoutMs ?? 5 * 60_000;
    this.modelTtlMs = o.modelTtlMs ?? MODEL_TTL;
    this.onChanged = o.onChanged;
  }

  private info(): PiInfo | null {
    return this.resolveFn();
  }

  availability(): SubagentAvailability {
    if (!this.info()) return { ok: false, reason: '未安装 Pi' };
    const acc = this.accounts.active();
    if (!acc) return { ok: false, reason: '没有 Pi 账号，请先在设置里添加' };
    if (this.accounts.loggedIn(acc.id) === false) return { ok: false, reason: 'Pi 账号未登录' };
    return { ok: true };
  }

  accountAvailability(accountId: string): SubagentAvailability {
    if (!this.info()) return { ok: false, reason: '未安装 Pi' };
    const acc = this.accounts.accountFor(accountId);
    if (!acc || acc.id !== accountId) return { ok: false, reason: 'Pi 账号已移除' };
    if (this.accounts.loggedIn(acc.id) === false) return { ok: false, reason: 'Pi 账号未登录' };
    return { ok: true };
  }

  available(): boolean {
    return this.availability().ok;
  }

  /** 强制中断指定账号正在执行的 Pi 委派任务（移除账号 force 时用） */
  stopAccount(accountId: string): void {
    const set = this.activeAborters.get(accountId);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn();
      } catch { /* ignore */ }
    }
  }

  private capture(ref: PiAccountRef): PiExecution {
    const saved = { ...ref };
    const check = this.accounts.captureAccount?.(saved.id);
    const current = () => {
      try {
        return check ? check() : sameAccount(saved, this.accounts.accountFor(saved.id));
      } catch { return false; }
    };
    if (check && !sameAccount(saved, this.accounts.accountFor(saved.id))) throw new Error('Pi 账号已失效');
    return { ...saved, current };
  }

  private requireCurrent(account: PiExecution): void {
    if (!account.current()) throw new Error('Pi 账号已失效，请重新选择');
    if (this.accounts.loggedIn(account.id) !== true) throw new Error(piNotLoggedInMessage(account));
  }

  private noteAuthFailure(account: PiExecution, message: string): void {
    if (!account.current()) return;
    this.accounts.noteAuthError?.(account.id, message);
    this.onChanged?.();
  }

  private cached(account: PiExecution) {
    const hit = this.modelCache.get(account.id);
    return hit && sameAccount(hit.account, account) && hit.account.current() ? hit : undefined;
  }

  private routeAccount(routeAccountId?: string): PiExecution {
    if (routeAccountId !== undefined) {
      const acc = this.accounts.accountFor(routeAccountId);
      if (!acc || acc.id !== routeAccountId) throw new Error('子代理账号不存在，请在子代理设置里重新选择');
      return this.capture(acc);
    }
    const acc = this.accounts.active();
    if (!acc) throw new Error(PI_NOT_LOGGED_IN);
    return this.capture(acc);
  }

  /** 升级 / 账号变化后：丢掉模型缓存 */
  invalidate(accountId?: string): void {
    if (accountId === undefined) {
      this.modelCache.clear();
      this.modelInflight.clear();
    } else {
      this.modelCache.delete(accountId);
      this.modelInflight.delete(accountId);
    }
  }

  /** 杀掉所有在跑的 pi 进程（服务退出 / 升级时） */
  dispose(): void {
    for (const p of this.live) p.dispose();
  }

  get processes(): number {
    return this.live.size;
  }

  // dispose 只发出结束请求。真正 close（或启动失败）前，其他连接也不能移除目录。
  private finishProc(proc: PiRpcProcess | undefined, release?: () => void): void {
    try { proc?.dispose(); }
    finally {
      if (release) {
        if (proc?.alive) void proc.exited.then(release);
        else release();
      }
    }
  }

  private spawnRpc(info: PiInfo, account: PiExecution, cwd: string, args: string[], onEvent?: (ev: Obj) => void, extraEnv?: Record<string, string>): PiRpcProcess {
    this.requireCurrent(account);
    ensurePiAgentDir(account.dir);
    const spec = piSpawnSpec(info, args);
    const proc = new PiRpcProcess(
      { command: spec.command, args: spec.args, verbatim: spec.verbatim, cwd, meta: delegateMeta('pi'),
        env: delegateEnv({ ...stripInheritedIdentity(piAccountEnv(account.dir)), ...extraEnv }, 'pi') },
      { ...(this.spawnFn ? { spawn: this.spawnFn } : {}), ...(this.killFn ? { kill: this.killFn } : {}), onEvent },
    );
    this.live.add(proc);
    void proc.exited.then(() => this.live.delete(proc));
    return proc;
  }

  /** 等该会话上一个还在退出的 Pi 进程收尾；迟迟不退返回提示，可继续返回 null */
  private async waitPrevProc(sessionId: string): Promise<string | null> {
    const prevProc = this.liveProcs.get(sessionId);
    if (!prevProc) return null;
    if (!prevProc.closing) return '这个会话仍在执行，请稍后再试';
    const waitExit = async (ms: number): Promise<void> => {
      let t: NodeJS.Timeout | null = null;
      await Promise.race([prevProc.proc.exited, new Promise<void>((r) => (t = setTimeout(r, ms)))]);
      if (t) clearTimeout(t);
    };
    await waitExit(10_000);
    if (this.liveProcs.get(sessionId) === prevProc) {
      // 再杀一次再等一会
      prevProc.proc.forceKill();
      await waitExit(3_000);
    }
    if (this.liveProcs.get(sessionId) === prevProc) {
      return '这个会话上一轮的 Pi 进程还没退出，请稍后再用 conversation_id 继续';
    }
    return null;
  }

  /** 启动绑定到指定会话的 RPC 进程（run 与 compact 共用，避免参数漂移） */
  private startSessionProc(o: {
    info: PiInfo;
    account: PiExecution;
    cwd: string;
    sessionId: string;
    model: string | null;
    level: PiThinkingLevel | null;
    promptFile: string | null;
    onEvent: (ev: Obj) => void;
    extraEnv?: Record<string, string>;
  }): LiveSession {
    const args = piRunArgs({
      dir: o.account.dir,
      sessionId: o.sessionId,
      provider: o.account.provider,
      model: o.model,
      level: o.level,
      promptFile: o.promptFile,
      offline: true,
    });
    // pi 启动时读 settings.json：起进程前按缓存的模型列表补写压缩设置（过期的缓存也用，不为此多起进程）
    const known = this.cached(o.account)?.models;
    if (known) ensurePiCompactionSettings(o.account.dir, known);
    const proc = this.spawnRpc(o.info, o.account, o.cwd, args, o.onEvent, o.extraEnv);
    const live = { proc, closing: false };
    this.liveProcs.set(o.sessionId, live);
    void proc.exited.then(() => {
      if (this.liveProcs.get(o.sessionId) === live) this.liveProcs.delete(o.sessionId);
    });
    return live;
  }

  private async loadModels(info: PiInfo, account: PiExecution, cwd: string, refresh?: boolean): Promise<{ list: DelegateModelList; models: PiModelInfo[] }> {
    const key = account.id;
    const inflight = this.modelInflight.get(key);
    const root = piAccountsRoot();
    // 强刷跨多个 RPC 等待点，账号代次不变并不意味着目录仍指向原位置。
    const checkPath = () => { if (refresh) plainPiAccountDir(account.dir, root, true); };
    checkPath();
    // 普通加载可与普通请求合并，但强刷不能复用普通加载的结果；同账号并发强刷共享同一个强刷任务。
    this.requireCurrent(account);
    if (inflight && sameAccount(inflight.account, account) && inflight.account.current()
        && (!refresh || inflight.refresh)) return inflight.promise;
    const ticket = Symbol();
    const release = this.accounts.track?.(key, account.generation, 'models');
    const p = (async () => {
      let proc: PiRpcProcess | undefined;
      try {
        this.requireCurrent(account);
        // 不加 --offline：让 Pi 顺便刷新它的在线模型目录（写进账号目录，之后离线运行也能用上新模型）
        if (proxyPending()) {
          this.requireCurrent(account);
          await waitProxyReady();
        }
        checkPath();
        this.requireCurrent(account);
        checkPath();
        ensurePiAgentDir(account.dir);
        await ensurePiCustomCapabilities(account.dir, !!refresh, root);
        checkPath();
        proc = this.spawnRpc(info, account, cwd, [
          '--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-mcp', '--no-approve', '--no-context-files',
        ]);
        checkPath();
        this.requireCurrent(account);
        const [models, state] = await Promise.all([
          proc.request('get_available_models', {}, 30_000),
          proc.request('get_state', {}, 30_000),
        ]);
        checkPath();
        this.requireCurrent(account);
        if (!models.success) throw new Error(models.error || '读取 Pi 模型列表失败');
        const rawList = isObj(models.data) && Array.isArray(models.data.models) ? models.data.models : [];
        const st = state.success && isObj(state.data) ? state.data : {};
        const sm = isObj(st.model) ? st.model : null;
        const smMatch = sm && sm.provider === account.provider && typeof sm.id === 'string' ? sm.id : null;
        const first = rawList.find((m) => isObj(m) && typeof m.id === 'string' && !!m.id && m.provider === account.provider);
        const curModel = smMatch ?? (first && typeof first.id === 'string' ? first.id : null);
        checkPath();
        const capabilities = readPiCapabilities(account.dir);
        // 当前模型档位在模型/状态返回后再问，旧版 Pi 不认该命令时短暂等待后退回元数据推导。
        let rpcLevels: PiThinkingLevel[] | null = null;
        try {
          const levels = await proc.request('get_available_thinking_levels', {}, 500);
          if (levels.success) rpcLevels = parsePiThinkingLevels(levels.data);
        } catch { /* 旧版 Pi / 假进程没有该命令 */ }
        checkPath();
        this.requireCurrent(account);
        const parsed = parsePiModels(models.data, account.provider, {
          capabilities,
          current: rpcLevels && curModel && (!sm || smMatch === curModel) ? { model: curModel, levels: rpcLevels } : null,
        });
        const level = typeof st.thinkingLevel === 'string' ? st.thinkingLevel : null;
        if (!parsed.length) throw new Error('该账号的提供方没有可用模型');
        const list = toPiModelList(parsed, curModel ? { model: curModel, level } : null, this.now());
        // 只有当前最新的加载（未被强刷/后续加载取代）才能写回缓存和压缩设置。
        if (this.modelInflight.get(key)?.ticket === ticket) {
          checkPath();
          ensurePiCompactionSettings(account.dir, parsed);
          this.modelCache.set(key, { account, list, models: parsed, at: this.now() });
        }
        return { list, models: parsed };
      } finally {
        this.finishProc(proc, release);
      }
    })();
    this.modelInflight.set(key, { account, ticket, refresh: !!refresh, promise: p });
    try { return await p; }
    finally { if (this.modelInflight.get(key)?.promise === p) this.modelInflight.delete(key); }
  }

  async models(o: { cwd: string; refresh?: boolean; accountId?: string }): Promise<DelegateModelList> {
    const info = this.info();
    if (!info) throw new Error('没有安装 Pi');
    const account = this.routeAccount(o.accountId);
    if (o.refresh) plainPiAccountDir(account.dir, piAccountsRoot(), true);
    this.requireCurrent(account);
    const hit = this.cached(account);
    if (hit && !o.refresh && this.now() - hit.at < this.modelTtlMs) return hit.list;
    const result = await this.loadModels(info, account, o.cwd, o.refresh);
    this.requireCurrent(account);
    return result.list;
  }

  cachedModels(accountId?: string): DelegateModelList | null {
    if (!this.modelCache.size || (accountId !== undefined && !this.modelCache.has(accountId))) return null;
    try {
      const account = this.routeAccount(accountId);
      this.requireCurrent(account);
      return this.cached(account)?.list ?? null;
    } catch {
      return null;
    }
  }

  private async ensureCachedModels(info: PiInfo, account: PiExecution, cwd: string): Promise<PiModelInfo[] | null> {
    this.requireCurrent(account);
    const hit = this.cached(account);
    if (hit && this.now() - hit.at < this.modelTtlMs) return hit.models;
    try {
      return (await this.loadModels(info, account, cwd)).models;
    } catch {
      this.requireCurrent(account);
      return this.cached(account)?.models ?? null;
    }
  }

  async run(o: BackendRunOptions): Promise<BackendResult> {
    const info = this.info();
    if (!info) throw new Error('没有安装 Pi');
    const resume = o.sessionId !== undefined;
    const bound = o.sessionId === undefined ? undefined : this.sessions.get(o.sessionId);
    // 续聊服从原会话绑定，路线只决定新会话。显式账号失效不能改用路线或默认账号。
    const id = o.accountId !== undefined ? o.accountId : bound?.account.id;
    if (resume && id === undefined) throw new Error('Pi 会话缺少账号绑定，请新建委派');
    let account: PiExecution;
    if (id !== undefined) {
      if (bound && bound.account.id !== id) throw new Error('Pi 会话账号已变化，请新建委派');
      const acc = this.accounts.accountFor(id);
      if (!acc || acc.id !== id) throw new Error('创建这个委派会话的账号已移除，请新建委派');
      if (!resume && o.routeAccountId !== undefined && o.routeAccountId !== id) throw new Error('Pi 账号选择冲突');
      if (bound && (!sameAccount(bound.account, acc) || !bound.account.current())) throw new Error('Pi 会话账号已变化，请新建委派');
      account = this.capture(acc);
    } else {
      account = this.routeAccount(o.routeAccountId);
    }
    if (resume && !SESSION_ID.test(o.sessionId!)) throw new Error('委派会话 id 无效，请新建委派');
    const sessionId = o.sessionId ?? randomUUID();
    if (this.accounts.loggedIn(account.id) === false) throw new BackendError(piNotLoggedInMessage(account), resume ? sessionId : undefined, account.id);
    if (o.signal.aborted) throw new BackendError('已取消', resume ? sessionId : undefined, account.id);
    // 上一轮被停止后进程还没退出（杀进程慢 / 没杀掉）：等一会儿，还在就别再起一个写同一个会话
    const busy = await this.waitPrevProc(sessionId);
    if (busy) throw new BackendError(busy, sessionId, account.id);
    if (o.signal.aborted) throw new BackendError('已取消', resume ? sessionId : undefined, account.id);

    this.requireCurrent(account);
    let choice = bound;
    if (!choice) {
      let model: string | null = null;
      let level: PiThinkingLevel | null = null;
      if (!resume) {
        const models = await this.ensureCachedModels(info, account, o.cwd);
        this.requireCurrent(account);
        if (o.signal.aborted) throw new BackendError('已取消', undefined, account.id);
        const requested = o.defaults?.model ?? null;
        const found = requested && models ? models.find((m) => m.id === requested) : undefined;
        // 配置的模型不在这个账号的提供方下时，用提供方默认模型（不传 --model）
        if (requested && (!models || found)) model = requested;
        // 没配 / 配的不在这个提供方：用账号当前模型（Pi 设置里的），再不行用提供方第一个模型，保证模型属于这个账号的提供方
        const currentModel = models && !found ? this.cached(account)?.list.current?.model : undefined;
        const fallback = models && !found ? (models.find((m) => m.id === currentModel) ?? models[0]) : undefined;
        if (!model && fallback) model = fallback.id;
        const target = found ?? fallback;
        level = fitPiLevel(target, o.defaults?.effort ?? o.effort ?? null);
      }
      choice = { account, model, level };
    }

    const translator = new PiEventTranslator();
    const usage = new PiUsageAdapter({ sessionId, model: choice.model });
    let lastActivity = this.now();
    let settle: (() => void) | null = null;
    const settled = new Promise<void>((r) => (settle = r));
    // 这次运行收尾后不再转发事件（被杀进程管道里剩下的输出不能落到下一轮）
    let finished = false;
    // 新会话只有报过 onSession 之后，出错时才带上会话 id（之前 Pi 还没写下这个会话，续聊会落空）
    let reported = resume;
    let wakeAbort: (() => void) | null = null;
    const abortGiveUp = new Promise<'abort'>((r) => (wakeAbort = () => r('abort')));
    const onEvent = (ev: Obj): void => {
      if (finished) return;
      lastActivity = this.now();
      const updates = translator.push(ev);
      for (const u of updates) {
        try {
          o.onUpdate?.(u);
        } catch { /* ignore */ }
      }
      if (ev.type === 'message_end') {
        for (const pt of safePush(usage, ev)) {
          try {
            const r = usage.reasoningOf(pt.id);
            o.onUsage?.(pt, usage.window(), r ? { reasoning: r } : undefined);
          } catch { /* ignore */ }
        }
      }
      if (translator.settled) settle?.();
    };

    let release: (() => void) | undefined;
    let proc: PiRpcProcess;
    let live: LiveSession;
    try {
      if (proxyPending()) await waitProxyReady();
      this.requireCurrent(account);
      release = this.accounts.track?.(account.id, account.generation, 'run');
      if (o.signal.aborted) throw new Error('已取消');
      this.requireCurrent(account);
      if (this.liveProcs.has(sessionId)) throw new Error('这个会话仍在执行，请稍后再试');
      let promptFile: string | null = null;
      try {
        ensurePiAgentDir(account.dir);
        // 续聊带了最新系统提示词时重写提示文件，使全局注入变更等立即生效；未传系统提示词时沿用已有文件
        promptFile =
          resume && o.systemPrompt === undefined && fs.existsSync(promptFileOf(account.dir, sessionId))
            ? promptFileOf(account.dir, sessionId)
            : writePromptFile(account.dir, sessionId, o.systemPrompt);
      } catch {
        promptFile = null;
      }
      live = this.startSessionProc({
        info,
        account,
        cwd: o.cwd,
        sessionId,
        model: choice.model,
        level: choice.level,
        promptFile,
        onEvent,
        extraEnv: { ...taskIdentityEnv(o), ...browserCallerEnv(o.taskId) },
      });
      proc = live.proc;
    } catch (e) {
      release?.();
      throw new BackendError(`无法启动 Pi：${e instanceof Error ? e.message : String(e)}`, resume ? sessionId : undefined, account.id);
    }
    if (proc.pid) {
      try {
        o.onPid?.(proc.pid);
      } catch { /* 回调出错不影响执行 */ }
    }
    let aborting = false;
    let abortTimer: NodeJS.Timeout | null = null;
    const onAbort = (): void => {
      if (aborting) return;
      aborting = true;
      proc.write({ type: 'abort', id: randomUUID() });
      abortTimer = setTimeout(() => {
        proc.dispose();
        // 杀了还不退（子进程没杀掉 / 杀失败）：不再等它，直接按取消结束，免得一直占着名额
        abortTimer = setTimeout(() => wakeAbort?.(), this.abortGraceMs);
        abortTimer.unref?.();
      }, this.abortGraceMs);
      abortTimer.unref?.();
    };
    let idleJob: string | null = null;
    // 发 prompt 之前被停止：不用等 get_state 超时
    let rejectEarly: ((e: Error) => void) | null = null;
    const earlyAbort = new Promise<never>((_, rej) => (rejectEarly = rej));
    earlyAbort.catch(() => {});
    const onEarlyAbort = (): void => rejectEarly?.(new Error('已取消'));
    const forceStop = (): void => {
      aborting = true;
      rejectEarly?.(new Error('账号已移除'));
      proc.dispose();
      wakeAbort?.();
    };
    let aborters = this.activeAborters.get(account.id);
    if (!aborters) {
      aborters = new Set();
      this.activeAborters.set(account.id, aborters);
    }
    aborters.add(forceStop);
    o.signal.addEventListener('abort', onEarlyAbort, { once: true });
    try {
      this.requireCurrent(account);
      const st = await Promise.race([proc.request('get_state', {}, 30_000), earlyAbort]);
      this.requireCurrent(account);
      o.signal.removeEventListener('abort', onEarlyAbort);
      if (st.success && isObj(st.data)) {
        const sm = isObj(st.data.model) ? st.data.model : null;
        const model = sm && typeof sm.id === 'string' ? sm.id : null;
        const cw = sm && typeof sm.contextWindow === 'number' ? sm.contextWindow : null;
        usage.setModel(model, cw);
        if (model) {
          const lvl = typeof st.data.thinkingLevel === 'string' ? st.data.thinkingLevel : null;
          try {
            o.onModel?.({ model, effort: lvl && lvl !== 'off' ? piLevelToEffort(lvl as PiThinkingLevel) : null });
          } catch { /* ignore */ }
        }
      }
      this.requireCurrent(account);
      this.sessions.set(sessionId, choice);
      reported = true;
      try {
        o.onSession?.(sessionId, account.id);
      } catch { /* ignore */ }
      if (o.signal.aborted) throw new BackendError('已取消', sessionId, account.id);
      o.signal.addEventListener('abort', onAbort, { once: true });

      this.requireCurrent(account);
      const res = await proc.request('prompt', { message: o.prompt }, 60_000);
      if (!res.success) {
        const msg = res.error || 'Pi 拒绝了请求';
        if (isPiAuthError(msg)) {
          this.noteAuthFailure(account, msg);
          throw new BackendError(piNotLoggedInMessage(account), sessionId, account.id);
        }
        throw new BackendError(`Pi：${msg}`, sessionId, account.id);
      }

      if (this.idleTimeoutMs > 0) {
        const period = Math.min(30_000, this.idleTimeoutMs);
        idleJob = scheduler.upsertKeyed({
          id: 'delegate.pi.idle-watchdog',
          owner: `session:${sessionId}`,
          title: 'Pi 委派运行看门狗',
          group: 'delegate',
          lane: 'memory',
          cost: 'low',
          critical: true,
          schedule: { kind: 'delay', delayMs: period },
          run: (ctx) => {
            if (this.now() - lastActivity > this.idleTimeoutMs) proc.dispose();
            ctx.setNextAt(ctx.now() + period);
          },
        }, `${sessionId}:${randomUUID()}`);
      }
      const exit = proc.exited.then(() => 'exit' as const);
      const which = await Promise.race([settled.then(() => 'settled' as const), exit, abortGiveUp]);
      for (const u of translator.closeOpen(aborting ? '已中断' : '未完成')) {
        try {
          o.onUpdate?.(u);
        } catch { /* ignore */ }
      }
      if (aborting || o.signal.aborted || translator.aborted) throw new BackendError('已取消', sessionId, account.id);
      if (which === 'exit' && !translator.settled) {
        const idle = this.idleTimeoutMs > 0 && this.now() - lastActivity > this.idleTimeoutMs;
        throw new BackendError(idle ? `Pi 超过 ${Math.round(this.idleTimeoutMs / 60_000)} 分钟没有输出，已停止` : proc.exitMessage(), sessionId, account.id);
      }
      const last = translator.lastAssistant;
      if (last?.stopReason === 'error' || last?.stopReason === 'aborted') {
        const msg = last.errorMessage || translator.lastRetryError || '模型请求失败';
        if (last.stopReason === 'aborted') throw new BackendError('已取消', sessionId, account.id);
        // 没跑工具、也没有正经回答（或回答就是这段报错）：属于没能开始，上层可以换默认重跑
        const seen = translator.response().trim();
        const replyIsError = translator.toolCalls === 0 && (!seen || seen === msg.trim());
        if (isPiAuthError(msg)) {
          this.noteAuthFailure(account, msg);
          throw new BackendError(`${piNotLoggedInMessage(account)}（${msg.slice(0, 200)}）`, sessionId, account.id, { replyIsError });
        }
        throw new BackendError(`Pi：${msg.slice(0, 500)}`, sessionId, account.id, { replyIsError });
      }
      if (!last && !translator.response() && translator.lastRetryError) {
        // 一条助手消息都没有、只有重试报错：是请求一直失败，不是空回答
        const msg = translator.lastRetryError;
        if (isPiAuthError(msg)) {
          this.noteAuthFailure(account, msg);
          throw new BackendError(`${piNotLoggedInMessage(account)}（${msg.slice(0, 200)}）`, sessionId, account.id, { replyIsError: true });
        }
        throw new BackendError(`Pi：${msg.slice(0, 500)}`, sessionId, account.id, { replyIsError: true });
      }
      if (last && account.current()) this.accounts.noteAuthOk?.(account.id);
      return {
        stopReason: last?.stopReason === 'length' ? 'max_tokens' : 'end_turn',
        response: translator.response(),
        sessionId,
        accountId: account.id,
        ...(last?.usage ? { usage: last.usage as Json } : {}),
        toolCalls: translator.toolCalls,
      };
    } catch (e) {
      if (e instanceof BackendError) throw e;
      const sid = reported ? sessionId : undefined;
      if (o.signal.aborted || aborting) throw new BackendError('已取消', sid, account.id);
      throw new BackendError(e instanceof Error ? e.message : String(e), sid, account.id);
    } finally {
      finished = true;
      live.closing = true;
      o.signal.removeEventListener('abort', onEarlyAbort);
      o.signal.removeEventListener('abort', onAbort);
      const set = this.activeAborters.get(account.id);
      if (set) {
        set.delete(forceStop);
        if (set.size === 0) this.activeAborters.delete(account.id);
      }
      if (abortTimer) clearTimeout(abortTimer);
      try { if (idleJob) scheduler.unregister(idleJob); }
      finally { this.finishProc(proc, release); }
    }
  }

  /** 对空闲会话做一次按需压缩：另起同会话 RPC 进程，发 compact 命令，等 compaction_end 完成后退出 */
  async compact(o: BackendCompactOptions): Promise<BackendCompactResult> {
    const info = this.info();
    if (!info) return { ok: false, detail: '没有安装 Pi' };
    const choice = this.sessions.get(o.sessionId);
    if (choice && choice.account.id !== o.accountId) return { ok: false, detail: 'Pi 会话账号已变化，请新建委派' };
    const ref = this.accounts.accountFor(o.accountId);
    if (!ref || ref.id !== o.accountId) return { ok: false, detail: '创建这个委派会话的账号已移除' };
    if (choice && (!sameAccount(choice.account, ref) || !choice.account.current())) {
      return { ok: false, detail: 'Pi 会话账号已变化，请新建委派' };
    }
    let account: PiExecution;
    try { account = this.capture(ref); }
    catch { return { ok: false, detail: 'Pi 账号已失效' }; }
    if (!SESSION_ID.test(o.sessionId)) return { ok: false, detail: '委派会话 id 无效' };
    if (this.accounts.loggedIn(account.id) === false) return { ok: false, detail: piNotLoggedInMessage(account) };
    if (o.signal.aborted) return { ok: false, detail: '已取消' };

    const busy = await this.waitPrevProc(o.sessionId);
    if (busy) return { ok: false, detail: busy };
    if (o.signal.aborted) return { ok: false, detail: '已取消' };

    if (!account.current()) return { ok: false, detail: 'Pi 账号已失效' };

    const translator = new PiEventTranslator();
    const usage = new PiUsageAdapter({ sessionId: o.sessionId, model: choice?.model });
    let finished = false;
    let reportedCompactionUsage = false;
    const reportUsageObj = (u: Obj | null): void => {
      if (!u || reportedCompactionUsage) return;
      for (const pt of safePush(usage, { type: 'message_end', message: { role: 'assistant', usage: u } })) {
        reportedCompactionUsage = true;
        try {
          o.onUsage?.(pt, usage.window());
        } catch { /* ignore */ }
      }
    };

    let resolveCompaction: ((end: PiCompactionEnd) => void) | null = null;
    const compactionDone = new Promise<PiCompactionEnd>((r) => (resolveCompaction = r));
    const onEvent = (ev: Obj): void => {
      if (finished) return;
      const updates = translator.push(ev);
      for (const u of updates) {
        try {
          o.onUpdate?.(u);
        } catch { /* ignore */ }
      }
      if (ev.type === 'message_end') {
        for (const pt of safePush(usage, ev)) {
          try {
            o.onUsage?.(pt, usage.window());
          } catch { /* ignore */ }
        }
      }
      if (ev.type === 'compaction_end' && translator.lastCompaction) {
        const end = translator.lastCompaction;
        if (end.usage) reportUsageObj(end.usage);
        if (!end.willRetry) resolveCompaction?.(end);
      }
    };

    let release: (() => void) | undefined;
    let proc: PiRpcProcess;
    let live: LiveSession;
    try {
      if (proxyPending()) await waitProxyReady();
      this.requireCurrent(account);
      release = this.accounts.track?.(account.id, account.generation, 'run');
      if (o.signal.aborted) throw new Error('已取消');
      this.requireCurrent(account);
      if (this.liveProcs.has(o.sessionId)) throw new Error('这个会话仍在执行，请稍后再试');
      const pf = promptFileOf(account.dir, o.sessionId);
      const promptFile = fs.existsSync(pf) ? pf : null;
      live = this.startSessionProc({
        info,
        account,
        cwd: o.cwd,
        sessionId: o.sessionId,
        model: choice?.model ?? null,
        level: choice?.level ?? null,
        promptFile,
        onEvent,
      });
      proc = live.proc;
    } catch (e) {
      release?.();
      return { ok: false, detail: `无法启动 Pi：${e instanceof Error ? e.message : String(e)}` };
    }

    let aborted = false;
    let wakeAbort: (() => void) | null = null;
    const abortPromise = new Promise<'abort'>((r) => (wakeAbort = () => r('abort')));
    const onAbort = (): void => {
      if (aborted) return;
      aborted = true;
      proc.write({ type: 'abort', id: randomUUID() });
      proc.dispose();
      wakeAbort?.();
    };
    o.signal.addEventListener('abort', onAbort, { once: true });

    let timedOut = false;
    let timeoutTimer: NodeJS.Timeout | null = null;
    const timeoutPromise = this.compactTimeoutMs > 0
      ? new Promise<'timeout'>((r) => {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            r('timeout');
            proc.dispose();
          }, this.compactTimeoutMs);
          timeoutTimer.unref?.();
        })
      : new Promise<never>(() => {});

    try {
      this.requireCurrent(account);
      // 先取一次会话状态，拿到模型与上下文窗口供用量上报使用
      const st = await Promise.race([
        proc.request('get_state', {}, 30_000).catch(() => null),
        abortPromise,
        timeoutPromise,
      ]);
      if (aborted || o.signal.aborted || st === 'abort') return { ok: false, detail: '已取消' };
      if (timedOut || st === 'timeout') return { ok: false, detail: `Pi 压缩超时（${Math.max(1, Math.round(this.compactTimeoutMs / 60_000))} 分钟）` };
      if (!proc.alive) return { ok: false, detail: proc.exitMessage() };
      if (st && typeof st === 'object' && st.success && isObj(st.data)) {
        const sm = isObj(st.data.model) ? st.data.model : null;
        const model = sm && typeof sm.id === 'string' ? sm.id : null;
        const cw = sm && typeof sm.contextWindow === 'number' ? sm.contextWindow : null;
        usage.setModel(model, cw);
      }

      const compactParams: Obj = o.instructions ? { customInstructions: o.instructions } : {};
      this.requireCurrent(account);
      const compactFail = proc.request('compact', compactParams, 0).then(
        (res) => {
          if (!res.success) return { t: 'rpc_error' as const, error: res.error || 'Pi 拒绝了压缩请求' };
          if (isObj(res.data) && isObj(res.data.usage)) reportUsageObj(res.data.usage);
          return null;
        },
        () => null,
      );
      const rpcError = new Promise<{ t: 'rpc_error'; error: string }>((resolve) => {
        void compactFail.then((v) => {
          if (v) resolve(v);
        });
      });
      const exit = proc.exited.then(() => ({ t: 'exit' as const }));
      const which = await Promise.race([
        compactionDone.then((end) => ({ t: 'end' as const, end })),
        rpcError,
        exit,
        abortPromise.then(() => ({ t: 'abort' as const })),
        timeoutPromise.then(() => ({ t: 'timeout' as const })),
      ]);

      if (which.t === 'abort' || aborted || o.signal.aborted) {
        return { ok: false, detail: '已取消' };
      }
      if (which.t === 'timeout' || timedOut) {
        return { ok: false, detail: `Pi 压缩超时（${Math.max(1, Math.round(this.compactTimeoutMs / 60_000))} 分钟）` };
      }
      if (which.t === 'exit') {
        return { ok: false, detail: proc.exitMessage() };
      }
      if (which.t === 'rpc_error') {
        if (isPiAuthError(which.error)) {
          this.noteAuthFailure(account, which.error);
        }
        return { ok: false, detail: which.error };
      }
      const end = which.end;
      if (end.aborted) {
        return { ok: false, detail: end.errorMessage || '压缩已取消' };
      }
      if (end.errorMessage) {
        if (isPiAuthError(end.errorMessage)) {
          this.noteAuthFailure(account, end.errorMessage);
        }
        return { ok: false, detail: end.errorMessage };
      }
      return {
        ok: true,
        ...(end.tokensBefore != null ? { before: end.tokensBefore } : {}),
        ...(end.estimatedTokensAfter != null ? { after: end.estimatedTokensAfter } : {}),
      };
    } catch (e) {
      if (aborted || o.signal.aborted) return { ok: false, detail: '已取消' };
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    } finally {
      finished = true;
      live.closing = true;
      o.signal.removeEventListener('abort', onAbort);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      this.finishProc(proc, release);
    }
  }
}
