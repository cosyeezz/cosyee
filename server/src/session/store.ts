// 会话绑定、配置、来源关系的唯一写入模块。
// 物理文件与字段格式保持不变（session-engines.json + state.json），不搬数据、不建新表。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { isMainEngineId, type PeerOrigin, type SessionConfig, type SessionEngineBinding, type SessionOrigin } from '@cosyee/shared';
import type { EngineId } from '../engine/types.js';
import { cosyeeHome, isSafeId } from '../paths.js';
import { writeJsonAtomicSync } from '../state.js';
import {
  HttpError,
  MAX_PLAN_SESSIONS,
  sanitizePeerOrigin,
  type PlanOrigin,
  type StateStore,
} from '../workspaces.js';

export type { SessionEngineBinding } from '@cosyee/shared';

export const MAX_SESSION_CONFIGS = 2000;
export const CORRUPT_BINDING_ERROR = '无法确认这个会话使用的引擎，绑定记录已损坏，原文件已保留';
/** 重建后的保留键标记（无 engine 字段，旧代码会忽略，不出现在任何会话列表中） */
export const REBUILT_META_KEY = '__rebuilt__';

const ACCOUNT_UNAVAILABLE = '会话账号不可用，请重新选择账号';
const DEFAULT_ENGINE: EngineId = 'claude';

export interface StoredBinding {
  engine: string;
  accountId?: string;
  /** Agy 会话 ID、Codex 线程 ID 或 Pi 会话文件路径。Claude 与 sessionId 相同，不记。 */
  nativeId?: string;
}

export interface SessionBindingInput {
  engine: EngineId;
  accountId?: string;
  nativeId?: string;
}

export type OriginKind = 'plan' | 'handoff' | 'send';

export interface ForkRecord {
  cwd: string;
  src: string;
  at: number;
}

export interface SessionStoreOptions {
  state: StateStore;
  enginesFile?: string;
  /** 引擎库（engine-v2.sqlite）路径：绑定文件损坏时只读重建 */
  engineDbFile?: string;
  /** 校验目标 Claude 账号是否可用；不可用时 bind 抛 409 */
  checkClaudeAccount?: (accountId: string) => boolean;
  /** 损坏重建后确认已有会话是否存在 Claude 转录（仅查 Claude 目录，不含 engine-projects） */
  hasClaudeTranscript?: (sessionId: string, cwd?: string) => boolean;
  now?: () => number;
  log?: (message: string) => void;
}

interface EngineDbRow {
  sessionId?: unknown;
  kind?: unknown;
  ephemeral?: unknown;
  account?: { type?: unknown; accountId?: unknown };
  native?: { id?: unknown };
}

export function unavailableEngineReason(engine: string): string {
  return `会话引擎不可用：${engine}`;
}

/** 只有当前版本支持的绑定才能交给执行路径。 */
export function requireKnownBinding(binding: StoredBinding): SessionEngineBinding {
  const { engine } = binding;
  if (!isMainEngineId(engine)) throw new Error(unavailableEngineReason(engine));
  return { ...binding, engine };
}

export function defaultSessionEnginesFile(): string {
  return path.join(cosyeeHome(), 'session-engines.json');
}

function readEngineDbRows(dbFile: string): Array<{ id: string; row: EngineDbRow }> {
  if (!fs.existsSync(dbFile)) return [];
  let db: DatabaseSync | undefined;
  try {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    const rows = db.prepare('SELECT id, data FROM sessions').all();
    const out: Array<{ id: string; row: EngineDbRow }> = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(String(r.data)) as EngineDbRow;
        if (parsed && typeof parsed === 'object') out.push({ id: String(r.id), row: parsed });
      } catch {
        // 单行损坏跳过，不阻断其他会话重建
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

function readSingleEngineDbRow(dbFile: string, id: string): EngineDbRow | null {
  if (!fs.existsSync(dbFile)) return null;
  let db: DatabaseSync | undefined;
  try {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare('SELECT data FROM sessions WHERE id=?').get(id);
    if (!row) return null;
    const parsed = JSON.parse(String(row.data)) as EngineDbRow;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export class SessionStore {
  private readonly state: StateStore;
  private readonly enginesFile: string;
  private readonly engineDbFile?: string;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private checkClaudeAccount?: (accountId: string) => boolean;
  private hasClaudeTranscript?: (sessionId: string, cwd?: string) => boolean;

  private readonly table = new Map<string, StoredBinding>();
  private readonly engineDbClaudeIds = new Set<string>();
  private rebuiltMeta: { at: number } | null = null;
  private seq = 0;

  constructor(opts: SessionStoreOptions) {
    this.state = opts.state;
    this.enginesFile = opts.enginesFile ?? defaultSessionEnginesFile();
    this.engineDbFile = opts.engineDbFile;
    this.checkClaudeAccount = opts.checkClaudeAccount;
    this.hasClaudeTranscript = opts.hasClaudeTranscript;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((msg) => console.warn(msg));
    this.loadEngines();
  }

  /** 延迟注入 Claude 账号可用性校验（server.ts 中 accounts 在 SessionStore 之后构造） */
  setClaudeAccountChecker(fn: (accountId: string) => boolean): void {
    this.checkClaudeAccount = fn;
  }

  /** 延迟注入 Claude 转录存在性检查 */
  setClaudeTranscriptChecker(fn: (sessionId: string, cwd?: string) => boolean): void {
    this.hasClaudeTranscript = fn;
  }

  private loadEngines(): void {
    let rawText: string;
    try {
      rawText = fs.readFileSync(this.enginesFile, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && !fs.lstatSync(this.enginesFile, { throwIfNoEntry: false })) {
        return; // 文件不存在：空表，不落盘
      }
      this.recoverCorruptEngines();
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch {
      this.recoverCorruptEngines();
      return;
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.recoverCorruptEngines();
      return;
    }

    const obj = raw as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(obj, REBUILT_META_KEY)) {
      const meta = obj[REBUILT_META_KEY];
      const at = meta && typeof meta === 'object' && typeof (meta as { at?: unknown }).at === 'number'
        ? (meta as { at: number }).at
        : this.now();
      this.rebuiltMeta = { at };
    }

    for (const [sid, v] of Object.entries(obj)) {
      if (sid === REBUILT_META_KEY) continue;
      if (!v || typeof v !== 'object') continue;
      const r = v as Record<string, unknown>;
      if (typeof r.engine !== 'string') continue;
      this.table.set(sid, {
        engine: r.engine,
        ...(typeof r.accountId === 'string' ? { accountId: r.accountId } : {}),
        ...(typeof r.nativeId === 'string' ? { nativeId: r.nativeId } : {}),
      });
    }
  }

  private recoverCorruptEngines(): void {
    // 1. 保留原文件副本，避免覆盖导致证据丢失
    const base = `${this.enginesFile}.corrupt-${this.now()}`;
    let copyTarget = base;
    for (let i = 1; i <= 10; i++) {
      try {
        fs.copyFileSync(this.enginesFile, copyTarget, fs.constants.COPYFILE_EXCL);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          copyTarget = `${base}-${i}`;
          continue;
        }
        break;
      }
    }

    // 2. 从引擎库已有主会话记录重建非 Claude 绑定，同时记下已知 Claude 会话编号
    let rebuiltCount = 0;
    if (this.engineDbFile) {
      for (const { id, row } of readEngineDbRows(this.engineDbFile)) {
        if (row.ephemeral === true) continue;
        if (typeof row.kind === 'string' && row.kind !== 'chat') continue;
        const type = row.account?.type;
        if (!isMainEngineId(type)) continue;
        if (type === DEFAULT_ENGINE) {
          this.engineDbClaudeIds.add(id);
          continue;
        }
        const accountId = typeof row.account?.accountId === 'string' && row.account.accountId ? row.account.accountId : undefined;
        const nativeId = typeof row.native?.id === 'string' && row.native.id ? row.native.id : undefined;
        this.table.set(id, {
          engine: type,
          ...(accountId ? { accountId } : {}),
          ...(nativeId ? { nativeId } : {}),
        });
        rebuiltCount++;
      }
    }

    // 3. 写入重建标记并落盘（不含隐私内容）
    this.rebuiltMeta = { at: this.now() };
    this.saveEngines();
    this.log(`[session-store] 绑定文件已损坏，已保留原文件副本并从引擎库重建 ${rebuiltCount} 条非 Claude 绑定`);
  }

  private saveEngines(): void {
    const out: Record<string, unknown> = {};
    if (this.rebuiltMeta) {
      out[REBUILT_META_KEY] = { at: this.rebuiltMeta.at };
    }
    for (const [sid, binding] of this.table) {
      out[sid] = binding;
    }
    writeJsonAtomicSync(this.enginesFile, out, String(++this.seq));
  }

  // ── 绑定 ──

  isRebuilt(): boolean {
    return this.rebuiltMeta !== null;
  }

  /** 读取会话绑定（引擎、账号、原生编号）；无非 Claude 记录时默认 claude 并附带 Claude 绑定账号 */
  binding(id: string): StoredBinding {
    if (id === REBUILT_META_KEY) return { engine: 'claude' };
    const b = this.table.get(id);
    if (b) return { ...b };
    const claudeAccount = this.state.state.accounts.sessions[id];
    return claudeAccount ? { engine: 'claude', accountId: claudeAccount } : { engine: 'claude' };
  }

  /** 列表协议只接收已知类型，未知绑定省略引擎字段。 */
  knownEngineId(id: string): EngineId | undefined {
    const { engine } = this.binding(id);
    return isMainEngineId(engine) ? engine : undefined;
  }

  /** session-engines.json 是否有显式记录（不含保留键） */
  hasEngineBinding(id: string): boolean {
    if (id === REBUILT_META_KEY) return false;
    return this.table.has(id);
  }

  /** 列举 session-engines.json 中的全部绑定（保留键不出现） */
  listEngineBindings(): Array<{ sessionId: string; binding: StoredBinding }> {
    const out: Array<{ sessionId: string; binding: StoredBinding }> = [];
    for (const [sessionId, b] of this.table) {
      if (sessionId === REBUILT_META_KEY) continue;
      out.push({ sessionId, binding: { ...b } });
    }
    return out;
  }

  /** 只读查询 Claude 账号绑定（供 AccountManager 注入使用） */
  boundClaudeAccount(id: string): string | null {
    return this.state.state.accounts.sessions[id] ?? null;
  }

  /** 只读查询全部已绑定的 Claude 账号 ID 集合（供 AccountManager 保留位检查） */
  boundClaudeAccountIds(): ReadonlySet<string> {
    return new Set(Object.values(this.state.state.accounts.sessions));
  }

  /**
   * 已有会话续跑前确认绑定：
   * - 正常模式下无记录即 Claude；
   * - 损坏重建标记存在时，文件和引擎库均无记录的已有会话，仅当找得到 Claude 转录才按 Claude 续跑，否则明确报错。
   */
  resolveExistingBinding(id: string, opts?: { cwd?: string; hasClaudeTranscript?: boolean }): SessionEngineBinding {
    if (id !== REBUILT_META_KEY && this.table.has(id)) {
      return requireKnownBinding(this.table.get(id)!);
    }
    const claudeAccount = this.state.state.accounts.sessions[id];
    if (!this.rebuiltMeta) {
      return claudeAccount ? { engine: 'claude', accountId: claudeAccount } : { engine: 'claude' };
    }
    if (this.engineDbClaudeIds.has(id)) {
      return claudeAccount ? { engine: 'claude', accountId: claudeAccount } : { engine: 'claude' };
    }
    if (this.engineDbFile) {
      const row = readSingleEngineDbRow(this.engineDbFile, id);
      if (row && row.ephemeral !== true && (typeof row.kind !== 'string' || row.kind === 'chat')) {
        const type = row.account?.type;
        if (isMainEngineId(type)) {
          if (type === DEFAULT_ENGINE) {
            this.engineDbClaudeIds.add(id);
            const acc = claudeAccount ?? (typeof row.account?.accountId === 'string' && row.account.accountId ? row.account.accountId : undefined);
            return acc ? { engine: DEFAULT_ENGINE, accountId: acc } : { engine: DEFAULT_ENGINE };
          }
          const acc = typeof row.account?.accountId === 'string' && row.account.accountId ? row.account.accountId : undefined;
          const nativeId = typeof row.native?.id === 'string' && row.native.id ? row.native.id : undefined;
          return {
            engine: type,
            ...(acc ? { accountId: acc } : {}),
            ...(nativeId ? { nativeId } : {}),
          };
        }
      }
    }
    const hasTranscript = opts?.hasClaudeTranscript ?? this.hasClaudeTranscript?.(id, opts?.cwd) ?? false;
    if (hasTranscript) {
      return claudeAccount ? { engine: 'claude', accountId: claudeAccount } : { engine: 'claude' };
    }
    throw new Error(CORRUPT_BINDING_ERROR);
  }

  /** 统一写入绑定；由 SessionStore 决定写 state.json 还是 session-engines.json，内容相同不写盘 */
  bind(id: string, input: SessionBindingInput): void {
    if (id === REBUILT_META_KEY) return;
    if (input.engine === DEFAULT_ENGINE) {
      if (input.accountId !== undefined) {
        if (this.checkClaudeAccount && !this.checkClaudeAccount(input.accountId)) {
          throw new HttpError(409, ACCOUNT_UNAVAILABLE);
        }
      }
      if (this.table.delete(id)) {
        this.saveEngines();
      }
      if (input.accountId !== undefined) {
        if (this.state.state.accounts.sessions[id] === input.accountId) return;
        this.state.state.accounts.sessions[id] = input.accountId;
        this.state.save();
      }
      return;
    }

    const next: SessionEngineBinding = {
      engine: input.engine,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.nativeId ? { nativeId: input.nativeId } : {}),
    };
    const old = this.table.get(id);
    if (!old || old.engine !== next.engine || old.nativeId !== next.nativeId || old.accountId !== next.accountId) {
      this.table.set(id, next);
      this.saveEngines();
    }
    if (id in this.state.state.accounts.sessions) {
      delete this.state.state.accounts.sessions[id];
      this.state.save();
    }
  }

  /** 解除绑定：默认同时清引擎绑定和 Claude 账号绑定；可按 scope 局部解除 */
  unbind(id: string, scope: 'all' | 'account' | 'engine' = 'all'): void {
    if (id === REBUILT_META_KEY) return;
    if (scope === 'all' || scope === 'engine') {
      if (this.table.delete(id)) {
        this.saveEngines();
      }
    }
    if (scope === 'all' || scope === 'account') {
      if (id in this.state.state.accounts.sessions) {
        delete this.state.state.accounts.sessions[id];
        this.state.save();
      }
    }
  }

  // ── 会话配置 ──

  configOf(id: string): SessionConfig | null {
    return this.state.state.sessionConfigs[id] ?? null;
  }

  setConfig(id: string, c: SessionConfig): void {
    const engine = this.knownEngineId(id);
    if (!engine) return;
    const configs = this.state.state.sessionConfigs;
    const cur = configs[id];
    if (
      cur &&
      (cur.engine ?? 'claude') === engine &&
      cur.model === c.model &&
      cur.effort === c.effort &&
      !!cur.ultracode === !!c.ultracode &&
      (cur.permissionMode ?? 'auto') === (c.permissionMode ?? 'auto')
    ) {
      return;
    }
    delete configs[id]; // 重新插入，保持「最近使用」在末尾
    configs[id] = {
      ...(engine === DEFAULT_ENGINE ? {} : { engine }),
      model: c.model,
      effort: c.effort,
      ...(c.ultracode ? { ultracode: true } : {}),
      ...(c.permissionMode === 'plan' ? { permissionMode: 'plan' as const } : {}), // auto 是缺省，不存
    };
    // 淘汰最旧的条目；带非默认权限模式的不淘汰，避免模式回落成 auto
    const keys = Object.keys(configs);
    let excess = keys.length - MAX_SESSION_CONFIGS;
    for (const k of keys) {
      if (excess <= 0) break;
      if (configs[k]?.permissionMode) continue;
      delete configs[k];
      excess--;
    }
    this.state.save();
  }

  deleteConfig(id: string): boolean {
    const st = this.state.state;
    let dirty = false;
    if (id in st.sessionConfigs) {
      delete st.sessionConfigs[id];
      dirty = true;
    }
    if (st.unknownSessionConfigs && id in st.unknownSessionConfigs) {
      delete st.unknownSessionConfigs[id];
      dirty = true;
    }
    if (dirty) this.state.save();
    return dirty;
  }

  // ── 分支来源 ──

  forkOf(id: string): ForkRecord | undefined {
    const f = this.state.state.forks[id];
    return f ? { ...f } : undefined;
  }

  setFork(id: string, cwd: string, src: string): void {
    this.state.state.forks[id] = { cwd, src, at: this.now() };
    this.state.save();
  }

  // ── 三种来源关系（plan / handoff / send） ──

  originOf(id: string): SessionOrigin | undefined {
    const st = this.state.state;
    if (st.planOrigins[id]) return { sessionId: st.planOrigins[id].sessionId, kind: 'plan' };
    if (st.handoffOrigins[id]) return { sessionId: st.handoffOrigins[id].sessionId, kind: 'handoff' };
    if (st.sendOrigins[id]) return { sessionId: st.sendOrigins[id].sessionId, kind: 'send' };
    return undefined;
  }

  planOriginOf(id: string): PlanOrigin | undefined {
    const p = this.state.state.planOrigins[id];
    return p ? { ...p } : undefined;
  }

  setOrigin(kind: 'plan', newId: string, origin: PlanOrigin): void;
  setOrigin(kind: 'handoff' | 'send', newId: string, fromId: string): void;
  setOrigin(kind: OriginKind, newId: string, value: PlanOrigin | string): void {
    const st = this.state.state;
    if (kind === 'plan') {
      const origin = value as PlanOrigin;
      delete st.planOrigins[newId];
      st.planOrigins[newId] = {
        sessionId: origin.sessionId,
        ...(origin.toolUseId ? { toolUseId: origin.toolUseId } : {}),
      };
      const keys = Object.keys(st.planOrigins);
      let excess = keys.length - MAX_PLAN_SESSIONS;
      for (const k of keys) {
        if (excess <= 0) break;
        delete st.planOrigins[k];
        excess--;
      }
      this.state.save();
      return;
    }

    const fromId = value as string;
    const origins = kind === 'handoff' ? st.handoffOrigins : st.sendOrigins;
    delete origins[newId];
    origins[newId] = { sessionId: fromId };
    for (const k of Object.keys(origins).slice(0, -MAX_PLAN_SESSIONS)) delete origins[k];
    this.state.save();
  }

  deleteOrigins(id: string): boolean {
    const st = this.state.state;
    let dirty = false;
    for (const origins of [st.handoffOrigins, st.sendOrigins]) {
      if (id in origins) {
        delete origins[id];
        dirty = true;
      }
    }
    if (id in st.planOrigins) {
      delete st.planOrigins[id];
      dirty = true;
    }
    if (dirty) this.state.save();
    return dirty;
  }

  // ── 跨机协同 peer / createdBy ──

  peer(id: string): PeerOrigin | undefined {
    const p = this.state.state.sessionPeers?.[id];
    return p ? { ...p } : undefined;
  }

  setPeer(id: string, peer: PeerOrigin): boolean {
    if (!isSafeId(id)) return false;
    const clean = sanitizePeerOrigin(peer);
    if (!clean) return false;
    const map = (this.state.state.sessionPeers ??= {});
    const cur = map[id];
    if (cur && cur.machine === clean.machine && cur.sessionId === clean.sessionId && cur.title === clean.title) {
      return false;
    }
    map[id] = clean;
    this.state.save();
    return true;
  }

  deletePeer(id: string): boolean {
    const map = this.state.state.sessionPeers;
    if (!map || !(id in map)) return false;
    delete map[id];
    this.state.save();
    return true;
  }

  createdBy(id: string): string | undefined {
    return this.state.state.sessionCreatedBy?.[id];
  }

  setCreatedBy(id: string, machine: string): boolean {
    if (!isSafeId(id)) return false;
    const m = machine.trim();
    if (!m || m.length > 120) return false;
    const map = (this.state.state.sessionCreatedBy ??= {});
    if (map[id] === m) return false;
    map[id] = m;
    this.state.save();
    return true;
  }

  deleteCreatedBy(id: string): boolean {
    const map = this.state.state.sessionCreatedBy;
    if (!map || !(id in map)) return false;
    delete map[id];
    this.state.save();
    return true;
  }

  // ── 汇总检查与一次性清理 ──

  has(id: string): boolean {
    if (id === REBUILT_META_KEY) return false;
    if (this.table.has(id)) return true;
    const st = this.state.state;
    const hasKey = (map: Record<string, unknown> | undefined): boolean =>
      !!map && Object.prototype.hasOwnProperty.call(map, id);
    return (
      hasKey(st.accounts.sessions) ||
      hasKey(st.sessionConfigs) ||
      hasKey(st.unknownSessionConfigs) ||
      hasKey(st.forks) ||
      hasKey(st.planOrigins) ||
      hasKey(st.handoffOrigins) ||
      hasKey(st.sendOrigins) ||
      hasKey(st.sessionPeers) ||
      hasKey(st.sessionCreatedBy)
    );
  }

  /** 一次清掉该会话在 SessionStore 管辖的全部绑定、配置、来源关系 */
  remove(id: string): boolean {
    if (id === REBUILT_META_KEY) return false;
    let enginesDirty = false;
    if (this.table.delete(id)) {
      enginesDirty = true;
      this.saveEngines();
    }
    const st = this.state.state;
    let stateDirty = false;
    const drop = (map: Record<string, unknown> | undefined): void => {
      if (map && Object.prototype.hasOwnProperty.call(map, id)) {
        delete map[id];
        stateDirty = true;
      }
    };
    drop(st.accounts.sessions);
    drop(st.sessionConfigs);
    drop(st.unknownSessionConfigs);
    drop(st.forks);
    drop(st.planOrigins);
    drop(st.handoffOrigins);
    drop(st.sendOrigins);
    drop(st.sessionPeers);
    drop(st.sessionCreatedBy);
    if (stateDirty) this.state.save();
    return enginesDirty || stateDirty;
  }

  idle(): Promise<void> {
    return this.state.idle();
  }
}
