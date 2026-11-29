// Pi 委派后端：每次委派起一个 `pi --mode rpc` 短进程（启动约 0.3 秒，不需要常驻池），跑完杀进程树。
// - 账号：每个账号一个独立的 PI_CODING_AGENT_DIR（auth.json / models.json / sessions），只用 Cosyee 里添加的账号；
// - 会话：--session-dir <账号目录>/sessions + --session-id <uuid>，续聊用同一个 id（同一个工作区）；
// - 只读：工具白名单只给 read / grep / find / ls；否则加 bash / edit / write（Windows 再加 powershell）；
// - 禁用扩展 / 技能 / 提示模板 / MCP / 项目本地配置（Pi 没有内置子代理，扩展是唯一来源）；保留 AGENTS.md / CLAUDE.md；
// - 系统提示词（角色说明 + 智能体正文）写进账号目录里的文件，用 --append-system-prompt <文件> 传，续聊时再传同一个文件；
// - 取消：发 abort，等 agent_settled，超时就杀进程。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { spawn as nodeSpawn } from 'node:child_process';
import { DELEGATE_EFFORTS, type DelegateEffort, type DelegateModel, type DelegateModelList, type SubagentAvailability } from '@cosyee/shared';
import type { Json } from '../transcript.js';
import { piAccountEnv, ensurePiAgentDir } from '../accounts/pi-env.js';
import { isPiAuthError } from '../accounts/pi-status.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { DELEGATE_ROLE_INSTRUCTIONS } from './codexAppServer.js';
import { PI_NOT_LOGGED_IN, piSpawnSpec, resolvePiInfo, type PiInfo } from './pi.js';
import { PiEventTranslator } from './piEvents.js';
import { PiRpcProcess } from './piRpc.js';
import { PiUsageAdapter, safePush } from './usage/index.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface PiAccountRef {
  id: string;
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
  /** 账号执行中的任务数 +1，返回 -1 的释放函数 */
  track?(id: string): () => void;
}

const NO_ACCOUNTS: PiAccountSource = { active: () => null, accountFor: () => null, loggedIn: () => null };

export function piNotLoggedInMessage(account: PiAccountRef | null): string {
  if (!account) return PI_NOT_LOGGED_IN;
  return `Pi 账号「${account.label || account.provider}」未登录或凭据已失效：请在设置里重新登录该账号`;
}

/** Pi 的思考强度档（--thinking） */
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/** Pi 档 ↔ Cosyee 档：off = none，其余同名；Cosyee 的 ultra 落到 max */
export function piLevelToEffort(l: PiThinkingLevel): DelegateEffort {
  return l === 'off' ? 'none' : l;
}

export function effortToPiLevel(e: DelegateEffort): PiThinkingLevel {
  if (e === 'none') return 'off';
  if (e === 'ultra') return 'max';
  return e;
}

/** 同 Pi 的 getSupportedThinkingLevels：不支持推理只有 off；map 里为 null 的档不支持；xhigh / max 要 map 里明确列出 */
export function supportedPiLevels(m: { reasoning?: unknown; thinkingLevelMap?: unknown }): PiThinkingLevel[] {
  if (m.reasoning !== true) return ['off'];
  const map = isObj(m.thinkingLevelMap) ? m.thinkingLevelMap : {};
  return PI_THINKING_LEVELS.filter((l) => {
    const v = map[l];
    if (v === null) return false;
    if (l === 'xhigh' || l === 'max') return v !== undefined;
    return true;
  });
}

export interface PiModelInfo {
  id: string;
  name: string;
  provider: string;
  levels: PiThinkingLevel[];
  contextWindow: number | null;
}

/** get_available_models 的 data → 该提供方的模型 */
export function parsePiModels(data: unknown, provider: string): PiModelInfo[] {
  const list = isObj(data) && Array.isArray(data.models) ? data.models : [];
  const out: PiModelInfo[] = [];
  const seen = new Set<string>();
  for (const m of list) {
    if (!isObj(m) || typeof m.id !== 'string' || !m.id || m.provider !== provider || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({
      id: m.id,
      name: typeof m.name === 'string' && m.name ? m.name : m.id,
      provider,
      levels: supportedPiLevels(m),
      contextWindow: typeof m.contextWindow === 'number' && m.contextWindow > 0 ? m.contextWindow : null,
    });
  }
  return out;
}

/** 模型的可选强度（只有 off 时视为不支持选择强度） */
function effortsOf(m: PiModelInfo): DelegateEffort[] {
  if (m.levels.length <= 1) return [];
  return m.levels.map(piLevelToEffort);
}

export function toPiModelList(models: PiModelInfo[], current: { model: string; level: string | null } | null, at: number): DelegateModelList {
  const out: DelegateModel[] = models.map((m) => ({ value: m.id, displayName: m.name, efforts: effortsOf(m) }));
  let cur: DelegateModelList['current'] = null;
  if (current) {
    const m = models.find((x) => x.id === current.model);
    const lvl = current.level && (PI_THINKING_LEVELS as readonly string[]).includes(current.level) ? (current.level as PiThinkingLevel) : null;
    cur = { model: current.model, effort: m && lvl && effortsOf(m).length ? piLevelToEffort(lvl) : null };
  }
  return { models: out, current: cur, at };
}

/** 想要的强度落到模型支持的最近一档；模型不支持选择强度返回 null（不传 --thinking） */
export function fitPiLevel(m: PiModelInfo | undefined, want: DelegateEffort | null | undefined): PiThinkingLevel | null {
  if (!want) return null;
  const lvl = effortToPiLevel(want);
  if (!m) return lvl;
  if (m.levels.length <= 1) return null;
  if (m.levels.includes(lvl)) return lvl;
  const idx = (l: PiThinkingLevel) => DELEGATE_EFFORTS.indexOf(piLevelToEffort(l));
  const target = DELEGATE_EFFORTS.indexOf(want);
  return m.levels.reduce((best, l) => (Math.abs(idx(l) - target) < Math.abs(idx(best) - target) ? l : best));
}

const READ_TOOLS = ['read', 'grep', 'find', 'ls'];
const WRITE_TOOLS = ['bash', 'edit', 'write'];

/** 运行参数（不含 node 与 cli.js） */
export function piRunArgs(o: {
  dir: string;
  sessionId: string;
  readOnly: boolean;
  provider: string;
  model: string | null;
  level: PiThinkingLevel | null;
  promptFile: string | null;
  offline: boolean;
  platform?: NodeJS.Platform;
}): string[] {
  const tools = o.readOnly ? READ_TOOLS : [...READ_TOOLS, ...WRITE_TOOLS, ...((o.platform ?? process.platform) === 'win32' ? ['powershell'] : [])];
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
  const text = systemPrompt ? `${DELEGATE_ROLE_INSTRUCTIONS}\n\n${systemPrompt}` : DELEGATE_ROLE_INSTRUCTIONS;
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

/** 会话的模型与强度：续聊时沿用（Pi 的会话文件也记了，这里再显式传一次，防止被账号默认模型盖掉） */
interface SessionChoice {
  model: string | null;
  level: PiThinkingLevel | null;
  readOnly: boolean;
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
  private readonly idleTimeoutMs: number;
  private readonly modelTtlMs: number;
  private readonly onChanged: (() => void) | undefined;
  private readonly modelCache = new Map<string, { list: DelegateModelList; models: PiModelInfo[]; at: number }>();
  private readonly modelInflight = new Map<string, Promise<{ list: DelegateModelList; models: PiModelInfo[] }>>();
  private readonly sessions = new Map<string, SessionChoice>();
  private readonly live = new Set<PiRpcProcess>();

  constructor(o: PiBackendOptions = {}) {
    this.resolveFn = o.resolve ?? (() => resolvePiInfo());
    this.accounts = o.accounts ?? NO_ACCOUNTS;
    this.spawnFn = o.spawn;
    this.killFn = o.kill;
    this.now = o.now ?? Date.now;
    this.abortGraceMs = o.abortGraceMs ?? 5000;
    this.idleTimeoutMs = o.idleTimeoutMs ?? 15 * 60_000;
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
    if (!acc) return { ok: false, reason: 'Pi 账号已移除' };
    if (this.accounts.loggedIn(acc.id) === false) return { ok: false, reason: 'Pi 账号未登录' };
    return { ok: true };
  }

  available(): boolean {
    return this.availability().ok;
  }

  private routeAccount(routeAccountId?: string): PiAccountRef {
    if (routeAccountId !== undefined) {
      const acc = this.accounts.accountFor(routeAccountId);
      if (!acc) throw new Error('子代理账号不存在，请在子代理设置里重新选择');
      return acc;
    }
    const acc = this.accounts.active();
    if (!acc) throw new Error(PI_NOT_LOGGED_IN);
    return acc;
  }

  /** 升级 / 账号变化后：丢掉模型缓存 */
  invalidate(accountId?: string): void {
    if (accountId === undefined) this.modelCache.clear();
    else this.modelCache.delete(accountId);
  }

  /** 杀掉所有在跑的 pi 进程（服务退出 / 升级时） */
  dispose(): void {
    for (const p of this.live) p.dispose();
    this.live.clear();
  }

  get processes(): number {
    return this.live.size;
  }

  private spawnRpc(info: PiInfo, account: PiAccountRef, cwd: string, args: string[], onEvent?: (ev: Obj) => void): PiRpcProcess {
    ensurePiAgentDir(account.dir);
    const spec = piSpawnSpec(info, args);
    const proc = new PiRpcProcess(
      { command: spec.command, args: spec.args, verbatim: spec.verbatim, cwd, env: piAccountEnv(account.dir) },
      { ...(this.spawnFn ? { spawn: this.spawnFn } : {}), ...(this.killFn ? { kill: this.killFn } : {}), onEvent },
    );
    this.live.add(proc);
    void proc.exited.then(() => this.live.delete(proc));
    return proc;
  }

  private async loadModels(info: PiInfo, account: PiAccountRef, cwd: string): Promise<{ list: DelegateModelList; models: PiModelInfo[] }> {
    const key = account.id;
    const inflight = this.modelInflight.get(key);
    if (inflight) return inflight;
    const p = (async () => {
      // 不加 --offline：让 Pi 顺便刷新它的在线模型目录（写进账号目录，之后离线运行也能用上新模型）
      const proc = this.spawnRpc(info, account, cwd, [
        '--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-mcp', '--no-approve', '--no-context-files',
      ]);
      try {
        const [models, state] = await Promise.all([proc.request('get_available_models', {}, 30_000), proc.request('get_state', {}, 30_000)]);
        if (!models.success) throw new Error(models.error || '读取 Pi 模型列表失败');
        const parsed = parsePiModels(models.data, account.provider);
        const st = state.success && isObj(state.data) ? state.data : {};
        const sm = isObj(st.model) ? st.model : null;
        const curModel = sm && sm.provider === account.provider && typeof sm.id === 'string' ? sm.id : parsed[0]?.id ?? null;
        const level = typeof st.thinkingLevel === 'string' ? st.thinkingLevel : null;
        if (!parsed.length) throw new Error('该账号的提供方没有可用模型');
        const list = toPiModelList(parsed, curModel ? { model: curModel, level } : null, this.now());
        this.modelCache.set(key, { list, models: parsed, at: this.now() });
        return { list, models: parsed };
      } finally {
        proc.dispose();
        this.modelInflight.delete(key);
      }
    })();
    this.modelInflight.set(key, p);
    return p;
  }

  async models(o: { cwd: string; refresh?: boolean; accountId?: string }): Promise<DelegateModelList> {
    const info = this.info();
    if (!info) throw new Error('没有安装 Pi');
    const account = this.routeAccount(o.accountId);
    if (this.accounts.loggedIn(account.id) === false) throw new Error(piNotLoggedInMessage(account));
    const hit = this.modelCache.get(account.id);
    if (hit && !o.refresh && this.now() - hit.at < this.modelTtlMs) return hit.list;
    return (await this.loadModels(info, account, o.cwd)).list;
  }

  private async cachedModels(info: PiInfo, account: PiAccountRef, cwd: string): Promise<PiModelInfo[] | null> {
    const hit = this.modelCache.get(account.id);
    if (hit && this.now() - hit.at < this.modelTtlMs) return hit.models;
    try {
      return (await this.loadModels(info, account, cwd)).models;
    } catch {
      return hit?.models ?? null;
    }
  }

  async run(o: BackendRunOptions): Promise<BackendResult> {
    const info = this.info();
    if (!info) throw new Error('没有安装 Pi');
    const resume = o.sessionId !== undefined;
    let account: PiAccountRef;
    if (o.accountId !== undefined) {
      const acc = this.accounts.accountFor(o.accountId);
      if (!acc) throw new Error('创建这个委派会话的账号已移除，请新建委派');
      account = acc;
    } else {
      account = this.routeAccount(o.routeAccountId);
    }
    if (resume && !SESSION_ID.test(o.sessionId!)) throw new Error('委派会话 id 无效，请新建委派');
    const sessionId = o.sessionId ?? randomUUID();
    if (this.accounts.loggedIn(account.id) === false) throw new BackendError(piNotLoggedInMessage(account), resume ? sessionId : undefined, account.id);
    if (o.signal.aborted) throw new BackendError('已取消', resume ? sessionId : undefined, account.id);

    const readOnly = o.readOnly === true || o.agentReadOnly === true;
    let choice = this.sessions.get(sessionId);
    if (!choice) {
      let model: string | null = null;
      let level: PiThinkingLevel | null = null;
      if (!resume) {
        const models = await this.cachedModels(info, account, o.cwd);
        const requested = o.defaults?.model ?? null;
        const found = requested && models ? models.find((m) => m.id === requested) : undefined;
        // 配置的模型不在这个账号的提供方下时，用提供方默认模型（不传 --model）
        if (requested && (!models || found)) model = requested;
        // 没配 / 配的不在这个提供方：用账号当前模型（Pi 设置里的），再不行用提供方第一个模型，保证模型属于这个账号的提供方
        const fallback = models && !found ? (models.find((m) => m.id === this.modelCache.get(account.id)?.list.current?.model) ?? models[0]) : undefined;
        if (!model && fallback) model = fallback.id;
        const target = found ?? fallback;
        level = fitPiLevel(target, o.defaults?.effort ?? o.effort ?? null);
      }
      choice = { model, level, readOnly };
    }
    choice = { ...choice, readOnly };
    this.sessions.set(sessionId, choice);

    let promptFile: string | null = null;
    try {
      ensurePiAgentDir(account.dir);
      promptFile = resume && fs.existsSync(promptFileOf(account.dir, sessionId)) ? promptFileOf(account.dir, sessionId) : writePromptFile(account.dir, sessionId, resume ? undefined : o.systemPrompt);
    } catch {
      promptFile = null;
    }

    const translator = new PiEventTranslator();
    const usage = new PiUsageAdapter({ sessionId, model: choice.model });
    let lastActivity = this.now();
    let settle: (() => void) | null = null;
    const settled = new Promise<void>((r) => (settle = r));
    const onEvent = (ev: Obj): void => {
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

    const args = piRunArgs({ dir: account.dir, sessionId, readOnly, provider: account.provider, model: choice.model, level: choice.level, promptFile, offline: true });
    const release = this.accounts.track?.(account.id) ?? (() => {});
    const proc = this.spawnRpc(info, account, o.cwd, args, onEvent);
    let aborting = false;
    let abortTimer: NodeJS.Timeout | null = null;
    const onAbort = (): void => {
      if (aborting) return;
      aborting = true;
      proc.write({ type: 'abort', id: randomUUID() });
      abortTimer = setTimeout(() => proc.dispose(), this.abortGraceMs);
      abortTimer.unref?.();
    };
    let idleTimer: NodeJS.Timeout | null = null;
    try {
      const st = await proc.request('get_state', {}, 30_000);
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
      try {
        o.onSession?.(sessionId, account.id);
      } catch { /* ignore */ }
      if (o.signal.aborted) throw new BackendError('已取消', sessionId, account.id);
      o.signal.addEventListener('abort', onAbort, { once: true });

      const res = await proc.request('prompt', { message: o.prompt }, 60_000);
      if (!res.success) {
        const msg = res.error || 'Pi 拒绝了请求';
        if (isPiAuthError(msg)) {
          this.accounts.noteAuthError?.(account.id, msg);
          this.onChanged?.();
          throw new BackendError(piNotLoggedInMessage(account), sessionId, account.id);
        }
        throw new BackendError(`Pi：${msg}`, sessionId, account.id);
      }

      if (this.idleTimeoutMs > 0) {
        idleTimer = setInterval(() => {
          if (this.now() - lastActivity > this.idleTimeoutMs) {
            proc.dispose();
          }
        }, Math.min(30_000, this.idleTimeoutMs));
        idleTimer.unref?.();
      }
      const exit = proc.exited.then(() => 'exit' as const);
      const which = await Promise.race([settled.then(() => 'settled' as const), exit]);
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
        if (isPiAuthError(msg)) {
          this.accounts.noteAuthError?.(account.id, msg);
          this.onChanged?.();
          throw new BackendError(`${piNotLoggedInMessage(account)}（${msg.slice(0, 200)}）`, sessionId, account.id);
        }
        throw new BackendError(`Pi：${msg.slice(0, 500)}`, sessionId, account.id);
      }
      if (last) this.accounts.noteAuthOk?.(account.id);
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
      if (o.signal.aborted || aborting) throw new BackendError('已取消', sessionId, account.id);
      throw new BackendError(e instanceof Error ? e.message : String(e), sessionId, account.id);
    } finally {
      o.signal.removeEventListener('abort', onAbort);
      if (abortTimer) clearTimeout(abortTimer);
      if (idleTimer) clearInterval(idleTimer);
      proc.dispose();
      release();
    }
  }
}
