// 会话绑定、配置、来源关系的唯一写入模块。
// 物理文件与字段格式保持不变（session-engines.json + state.json），不搬数据、不建新表。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { isMainEngineId, type PeerOrigin, type SessionConfig, type SessionEngineBinding, type SessionOrigin } from '@cosyee/shared';
import type { EngineId } from '../engine/types.js';
import { cosyeeHome } from '../paths.js';
import { isSafeId } from '../engine/shared/pathIds.js';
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
export const UNREADABLE_BINDING_ERROR = '会话绑定文件暂时无法读取，请稍后重试';
export const BACKUP_FAILED_ERROR = '会话绑定文件已损坏且无法保留副本，已拒绝覆盖原文件，请稍后重试';
/** 重建后的保留键标记（无 engine 字段，旧代码会忽略，不出现在任何会话列表中） */
export const REBUILT_META_KEY = '__rebuilt__';

const ACCOUNT_UNAVAILABLE = '会话账号不可用，请重新选择账号';
const DEFAULT_ENGINE: EngineId = 'claude';
const UNKNOWN_ENGINE = 'unknown';
const DEFAULT_READ_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 20;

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
  until?: number;
  cwd: string;
  src: string;
  at: number;
}

export interface SessionStoreFs {
  readFileSync(file: string): Buffer;
  lstatSync(file: string, opts: { throwIfNoEntry: false }): fs.Stats | undefined;
  copyFileSync(src: string, dest: string, mode?: number): void;
  writeJsonAtomicSync(file: string, data: unknown, tag: string): void;
}

export interface SessionStoreOptions {
  state: StateStore;
  enginesFile?: string;
  /** 引擎库（engine-v2.sqlite）路径：绑定文件损坏或暂不可读时只读查询与重建 */
  engineDbFile?: string;
  /** 校验目标 Claude 账号是否可用；不可用时 bind 抛 409 */
  checkClaudeAccount?: (accountId: string) => boolean;
  /** 损坏重建后确认已有会话是否存在 Claude 转录（仅查 Claude 目录，不含 engine-projects） */
  hasClaudeTranscript?: (sessionId: string, cwd?: string) => boolean;
  /** 绑定文件读取失败时的短暂重试次数（默认 3） */
  readRetries?: number;
  /** 绑定文件读取重试间隔毫秒数（默认 20） */
  retryDelayMs?: number;
  /** 测试可注入的文件操作（模拟占用、权限或副本失败） */
  fsOps?: Partial<SessionStoreFs>;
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

type EngineDbReadResult<T> =
  | { status: 'missing' }
  | { status: 'ok'; data: T }
  | { status: 'unreadable' };

interface RebuiltMeta {
  at: number;
  dbIncomplete?: boolean;
}

const DEFAULT_FS_OPS: SessionStoreFs = {
  readFileSync: (file) => fs.readFileSync(file),
  lstatSync: (file, opts) => fs.lstatSync(file, opts),
  copyFileSync: (src, dest, mode) => fs.copyFileSync(src, dest, mode),
  writeJsonAtomicSync: (file, data, tag) => writeJsonAtomicSync(file, data, tag),
};

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* 降级短等 */ }
  }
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

function readEngineDbRowsResult(dbFile?: string): EngineDbReadResult<Array<{ id: string; row: EngineDbRow }>> {
  if (!dbFile || !fs.existsSync(dbFile)) return { status: 'missing' };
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
        // 单行 JSON 损坏跳过，不阻断其他会话重建
      }
    }
    return { status: 'ok', data: out };
  } catch {
    return { status: 'unreadable' };
  } finally {
    db?.close();
  }
}

function readSingleEngineDbRowResult(dbFile: string | undefined, id: string): EngineDbReadResult<EngineDbRow | null> {
  if (!dbFile || !fs.existsSync(dbFile)) return { status: 'missing' };
  let db: DatabaseSync | undefined;
  try {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare('SELECT data FROM sessions WHERE id=?').get(id);
    if (!row) return { status: 'ok', data: null };
    const parsed = JSON.parse(String(row.data)) as EngineDbRow;
    return { status: 'ok', data: parsed && typeof parsed === 'object' ? parsed : null };
  } catch {
    return { status: 'unreadable' };
  } finally {
    db?.close();
  }
}

function extractDbBinding(row: EngineDbRow): { kind: 'default'; accountId?: string } | { kind: 'engine'; binding: SessionEngineBinding } | null {
  if (row.ephemeral === true) return null;
  if (typeof row.kind === 'string' && row.kind !== 'chat') return null;
  const type = row.account?.type;
  if (!isMainEngineId(type)) return null;
  const accountId = typeof row.account?.accountId === 'string' && row.account.accountId ? row.account.accountId : undefined;
  if (type === DEFAULT_ENGINE) {
    return { kind: 'default', ...(accountId ? { accountId } : {}) };
  }
  const nativeId = typeof row.native?.id === 'string' && row.native.id ? row.native.id : undefined;
  return {
    kind: 'engine',
    binding: {
      engine: type,
      ...(accountId ? { accountId } : {}),
      ...(nativeId ? { nativeId } : {}),
    },
  };
}

export class SessionStore {
  private readonly state: StateStore;
  private readonly enginesFile: string;
  private readonly engineDbFile?: string;
  private readonly readRetries: number;
  private readonly retryDelayMs: number;
  private readonly fsOps: SessionStoreFs;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private checkClaudeAccount?: (accountId: string) => boolean;
  private hasClaudeTranscript?: (sessionId: string, cwd?: string) => boolean;

  private readonly table = new Map<string, StoredBinding>();
  private readonly engineDbClaudeIds = new Set<string>();
  private readonly confirmedClaudeIds = new Set<string>();
  private rebuiltMeta: RebuiltMeta | null = null;
  private enginesFileState: 'ok' | 'unreadable' | 'backup_pending' = 'ok';
  private pendingBackupBytes: Buffer | null = null;
  private pendingEnginesPersist = false;
  private seq = 0;

  constructor(opts: SessionStoreOptions) {
    this.state = opts.state;
    this.enginesFile = opts.enginesFile ?? defaultSessionEnginesFile();
    this.engineDbFile = opts.engineDbFile;
    this.readRetries = Math.max(0, opts.readRetries ?? DEFAULT_READ_RETRIES);
    this.retryDelayMs = Math.max(0, opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    this.fsOps = { ...DEFAULT_FS_OPS, ...opts.fsOps };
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

  private readEnginesFileWithRetry(): { status: 'missing' } | { status: 'ok'; bytes: Buffer } | { status: 'unreadable' } {
    for (let attempt = 0; attempt <= this.readRetries; attempt++) {
      try {
        const bytes = this.fsOps.readFileSync(this.enginesFile);
        return { status: 'ok', bytes };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' && !this.fsOps.lstatSync(this.enginesFile, { throwIfNoEntry: false })) {
          return { status: 'missing' };
        }
        if (attempt < this.readRetries) sleepSync(this.retryDelayMs);
      }
    }
    return { status: 'unreadable' };
  }

  private loadEngines(): void {
    const read = this.readEnginesFileWithRetry();
    if (read.status === 'missing') {
      this.enginesFileState = 'ok';
      this.rebuiltMeta = null;
      this.pendingBackupBytes = null;
      this.pendingEnginesPersist = false;
      return; // 文件不存在：空表，不落盘
    }
    if (read.status === 'unreadable') {
      this.enterUnreadableState();
      return;
    }
    this.parseLoadedEngines(read.bytes);
  }

  /** 暂不可读：保留原文件不动，仅在内存用引擎库提供只读查询 */
  private enterUnreadableState(): void {
    this.enginesFileState = 'unreadable';
    this.pendingBackupBytes = null;
    this.pendingEnginesPersist = false;
    this.table.clear();
    this.engineDbClaudeIds.clear();
    const dbRes = readEngineDbRowsResult(this.engineDbFile);
    let loaded = 0;
    if (dbRes.status === 'ok') {
      for (const { id, row } of dbRes.data) {
        const ext = extractDbBinding(row);
        if (!ext) continue;
        if (ext.kind === 'default') {
          this.engineDbClaudeIds.add(id);
        } else {
          this.table.set(id, ext.binding);
          loaded++;
        }
      }
    }
    this.log(`[session-store] 绑定文件暂时无法读取，已保持原文件不动，内存加载 ${loaded} 条引擎库记录`);
  }

  /** 尝试从暂不可读状态重读原文件；文件恢复可读时以文件内容为准（文件优先于引擎库） */
  private tryReloadEngines(): boolean {
    if (this.enginesFileState !== 'unreadable') return true;
    const read = this.readEnginesFileWithRetry();
    if (read.status === 'unreadable') return false;
    this.table.clear();
    this.engineDbClaudeIds.clear();
    this.rebuiltMeta = null;
    this.pendingBackupBytes = null;
    this.pendingEnginesPersist = false;
    if (read.status === 'missing') {
      this.enginesFileState = 'ok';
      return true;
    }
    this.parseLoadedEngines(read.bytes);
    return true;
  }

  private parseLoadedEngines(rawBytes: Buffer): void {
    let raw: unknown;
    try {
      raw = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      this.recoverCorruptEngines(rawBytes, null);
      return;
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.recoverCorruptEngines(rawBytes, null);
      return;
    }

    const obj = raw as Record<string, unknown>;
    let existingRebuiltMeta: RebuiltMeta | null = null;
    if (Object.prototype.hasOwnProperty.call(obj, REBUILT_META_KEY)) {
      const meta = obj[REBUILT_META_KEY];
      const at = meta && typeof meta === 'object' && typeof (meta as { at?: unknown }).at === 'number'
        ? (meta as { at: number }).at
        : this.now();
      const dbIncomplete = !!(meta && typeof meta === 'object' && (meta as { dbIncomplete?: unknown }).dbIncomplete === true);
      existingRebuiltMeta = dbIncomplete ? { at, dbIncomplete: true } : { at };
    }

    const goodEntries = new Map<string, StoredBinding>();
    const badIds: string[] = [];

    for (const [sid, v] of Object.entries(obj)) {
      if (sid === REBUILT_META_KEY) continue;
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        badIds.push(sid);
        continue;
      }
      const r = v as Record<string, unknown>;
      if (typeof r.engine !== 'string' || r.engine.length === 0) {
        badIds.push(sid);
        continue;
      }
      goodEntries.set(sid, {
        engine: r.engine,
        ...(typeof r.accountId === 'string' ? { accountId: r.accountId } : {}),
        ...(typeof r.nativeId === 'string' ? { nativeId: r.nativeId } : {}),
      });
    }

    if (badIds.length > 0) {
      this.recoverCorruptEngines(rawBytes, { goodEntries, badIds });
      return;
    }

    this.enginesFileState = 'ok';
    this.pendingBackupBytes = null;
    this.pendingEnginesPersist = false;
    this.rebuiltMeta = existingRebuiltMeta;
    this.table.clear();
    for (const [sid, binding] of goodEntries) {
      this.table.set(sid, binding);
    }
    if (this.rebuiltMeta) {
      // 重启后延续重建标记时，从引擎库加载已知 Claude 会话编号供列表识别；上次重建时引擎库读不出的，这次补齐缺的绑定
      const dbRes = readEngineDbRowsResult(this.engineDbFile);
      if (dbRes.status === 'ok') {
        const backfill = this.rebuiltMeta.dbIncomplete === true;
        for (const { id, row } of dbRes.data) {
          const ext = extractDbBinding(row);
          if (ext?.kind === 'default') this.engineDbClaudeIds.add(id);
          else if (ext && backfill && !this.table.has(id) && !this.state.state.accounts.sessions[id]) this.table.set(id, ext.binding);
        }
        if (backfill) {
          this.rebuiltMeta = { at: this.rebuiltMeta.at };
          this.saveEnginesOnLoad();
        }
      }
    }
  }

  /** 留副本并核对字节一致；任意一步失败返回 false，绝不覆盖原文件 */
  private backupCorruptFile(expectedBytes: Buffer): boolean {
    const base = `${this.enginesFile}.corrupt-${this.now()}`;
    for (let i = 0; i <= 10; i++) {
      const copyTarget = i === 0 ? base : `${base}-${i}`;
      try {
        this.fsOps.copyFileSync(this.enginesFile, copyTarget, fs.constants.COPYFILE_EXCL);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') continue;
        return false;
      }
      try {
        const copied = this.fsOps.readFileSync(copyTarget);
        if (copied.length === expectedBytes.length && copied.equals(expectedBytes)) {
          return true;
        }
      } catch {
        // 核对失败，视为未成功留副本
      }
      return false;
    }
    return false;
  }

  /** 尝试为待留副本的损坏文件补留副本并落盘 */
  private tryFlushPendingBackup(): boolean {
    if (this.enginesFileState !== 'backup_pending') return true;
    let currentBytes: Buffer;
    try {
      currentBytes = this.fsOps.readFileSync(this.enginesFile);
    } catch {
      if (!this.pendingBackupBytes) return false;
      currentBytes = this.pendingBackupBytes;
    }
    if (!this.backupCorruptFile(currentBytes)) return false;
    this.enginesFileState = 'ok';
    this.pendingBackupBytes = null;
    try {
      this.writeEnginesTable(this.table, this.rebuiltMeta);
      this.pendingEnginesPersist = false;
    } catch (err) {
      this.pendingEnginesPersist = true;
      throw err;
    }
    return true;
  }

  private recoverCorruptEngines(
    rawBytes: Buffer,
    partial: { goodEntries: Map<string, StoredBinding>; badIds: string[] } | null,
  ): void {
    this.table.clear();
    this.engineDbClaudeIds.clear();

    if (partial) {
      for (const [sid, binding] of partial.goodEntries) {
        this.table.set(sid, binding);
      }
    }

    // 从引擎库重建（单条损坏时保留好条目，只补坏条目；整体损坏时重建全部非 Claude 主会话）
    const badSet = partial ? new Set(partial.badIds) : null;
    const dbRes = readEngineDbRowsResult(this.engineDbFile);
    let rebuiltCount = 0;
    if (dbRes.status === 'ok') {
      for (const { id, row } of dbRes.data) {
        const ext = extractDbBinding(row);
        if (!ext) continue;
        if (ext.kind === 'default') {
          this.engineDbClaudeIds.add(id);
          continue;
        }
        if (badSet && !badSet.has(id)) continue;
        this.table.set(id, ext.binding);
        rebuiltCount++;
      }
    }

    const dbIncomplete = dbRes.status === 'unreadable';
    this.rebuiltMeta = dbIncomplete ? { at: this.now(), dbIncomplete: true } : { at: this.now() };

    if (this.backupCorruptFile(rawBytes)) {
      this.enginesFileState = 'ok';
      this.pendingBackupBytes = null;
      this.saveEnginesOnLoad();
      const dbNote = dbIncomplete ? '（引擎库暂不可读，后续按需补查）' : '';
      this.log(`[session-store] 绑定文件已损坏，已保留原文件副本并从引擎库重建 ${rebuiltCount} 条非 Claude 绑定${dbNote}`);
    } else {
      // 副本未留成：绝不覆盖原文件，切为仅内存模式，后续写入前再试留副本
      this.enginesFileState = 'backup_pending';
      this.pendingBackupBytes = rawBytes;
      this.log(`[session-store] 绑定文件已损坏且未能保留副本，已保持原文件不动，内存加载 ${rebuiltCount} 条重建绑定`);
    }
  }

  private writeEnginesTable(table: ReadonlyMap<string, StoredBinding>, meta: RebuiltMeta | null): void {
    const out: Record<string, unknown> = {};
    if (meta) {
      out[REBUILT_META_KEY] = meta.dbIncomplete
        ? { at: meta.at, dbIncomplete: true }
        : { at: meta.at };
    }
    for (const [sid, binding] of table) {
      out[sid] = binding;
    }
    this.fsOps.writeJsonAtomicSync(this.enginesFile, out, String(++this.seq));
  }

  /**
   * 绑定表统一落盘入口：先算新表并写盘，写盘成功后再替换内存；
   * 写盘失败时抛错且内存保持原状，便于同内容重试再次写盘。
   * 若启动加载时有未落盘的重建/补齐结果（pendingEnginesPersist），即使本次内容相同也会先落盘。
   */
  private commitEnginesChange(mutate: (next: Map<string, StoredBinding>) => boolean): boolean {
    this.ensureEnginesWritable();
    const next = new Map(this.table);
    const changed = mutate(next);
    if (!changed && !this.pendingEnginesPersist) return false;
    this.writeEnginesTable(next, this.rebuiltMeta);
    this.pendingEnginesPersist = false;
    if (changed) {
      this.table.clear();
      for (const [k, v] of next) this.table.set(k, v);
    }
    return changed;
  }

  /** 加载时补写：写不进只记日志，Cosyee 照常启动，内容留在内存并置待落盘标记，下次写入时一并落盘 */
  private saveEnginesOnLoad(): void {
    try {
      this.writeEnginesTable(this.table, this.rebuiltMeta);
      this.pendingEnginesPersist = false;
    } catch (err) {
      this.pendingEnginesPersist = true;
      this.log(`[session-store] 重建后的绑定暂时写不进文件（${(err as NodeJS.ErrnoException).code ?? '未知错误'}），已留在内存，下次写入时落盘`);
    }
  }

  /** 写入绑定文件前的闸门：暂不可读时先重读，待留副本时先留副本；失败则抛错绝不覆盖原文件 */
  private ensureEnginesWritable(): void {
    if (this.enginesFileState === 'unreadable') {
      if (!this.tryReloadEngines()) {
        throw new Error(UNREADABLE_BINDING_ERROR);
      }
    }
    if (this.enginesFileState === 'backup_pending') {
      if (!this.tryFlushPendingBackup()) {
        throw new Error(BACKUP_FAILED_ERROR);
      }
    }
  }

  /** 永久删除等不可逆操作前的预检：把当前绑定表原样写一次，确认真的写得进去；失败则抛错，内容不变 */
  assertEnginesWritable(): void {
    this.ensureEnginesWritable();
    if (!this.table.size && !this.pendingEnginesPersist) return;
    this.writeEnginesTable(this.table, this.rebuiltMeta);
    this.pendingEnginesPersist = false;
  }

  private isDegraded(): boolean {
    return this.rebuiltMeta !== null || this.enginesFileState !== 'ok';
  }

  private isConfirmedClaude(id: string): boolean {
    return this.engineDbClaudeIds.has(id) || this.confirmedClaudeIds.has(id);
  }

  // ── 绑定 ──

  isRebuilt(): boolean {
    return this.rebuiltMeta !== null;
  }

  isUnreadable(): boolean {
    return this.enginesFileState === 'unreadable';
  }

  /** 读取会话绑定（引擎、账号、原生编号）；正常状态下无非 Claude 记录即默认 claude，损坏重建/暂不可读且未确认时返回未知 */
  binding(id: string): StoredBinding {
    if (id === REBUILT_META_KEY) return { engine: DEFAULT_ENGINE };
    const b = this.table.get(id);
    if (b) return { ...b };
    const claudeAccount = this.state.state.accounts.sessions[id];
    if (!this.isDegraded() || this.isConfirmedClaude(id)) {
      return claudeAccount ? { engine: DEFAULT_ENGINE, accountId: claudeAccount } : { engine: DEFAULT_ENGINE };
    }
    return { engine: UNKNOWN_ENGINE };
  }

  /** 列表协议只接收已知类型，未知或重建后未确认的绑定省略引擎字段。 */
  knownEngineId(id: string): EngineId | undefined {
    const { engine } = this.binding(id);
    return isMainEngineId(engine) ? engine : undefined;
  }

  /** session-engines.json 是否有显式记录（不含保留键） */
  hasEngineBinding(id: string): boolean {
    if (id === REBUILT_META_KEY) return false;
    return this.table.has(id);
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
   * 已有会话续跑或执行前确认绑定：
   * - 绑定文件暂不可读时先重读；仍读不出则报明确错误，不当 Claude 续跑；
   * - 正常模式下无记录即 Claude；
   * - 损坏重建状态下，补查引擎库（查到非 Claude 立即写回绑定表并持久化），仍无则仅当找得到 Claude 转录才按 Claude 续跑，否则报错。
   */
  resolveExistingBinding(id: string, opts?: { cwd?: string; hasClaudeTranscript?: boolean }): SessionEngineBinding {
    if (this.enginesFileState === 'unreadable') {
      if (!this.tryReloadEngines()) {
        throw new Error(UNREADABLE_BINDING_ERROR);
      }
    }
    if (id !== REBUILT_META_KEY && this.table.has(id)) {
      return requireKnownBinding(this.table.get(id)!);
    }
    const claudeAccount = this.state.state.accounts.sessions[id];
    if (!this.rebuiltMeta) {
      return claudeAccount ? { engine: DEFAULT_ENGINE, accountId: claudeAccount } : { engine: DEFAULT_ENGINE };
    }
    if (this.isConfirmedClaude(id)) {
      return claudeAccount ? { engine: DEFAULT_ENGINE, accountId: claudeAccount } : { engine: DEFAULT_ENGINE };
    }
    const dbRow = readSingleEngineDbRowResult(this.engineDbFile, id);
    if (dbRow.status === 'ok' && dbRow.data) {
      const ext = extractDbBinding(dbRow.data);
      if (ext) {
        if (ext.kind === 'default') {
          this.engineDbClaudeIds.add(id);
          const acc = claudeAccount ?? ext.accountId;
          return acc ? { engine: DEFAULT_ENGINE, accountId: acc } : { engine: DEFAULT_ENGINE };
        }
        // 查到的非 Claude 绑定写回绑定表，确保后续 binding()/knownEngineId()/setConfig() 一致
        if (this.enginesFileState === 'ok') {
          this.commitEnginesChange((next) => {
            next.set(id, ext.binding);
            return true;
          });
        } else if (this.enginesFileState === 'backup_pending') {
          this.table.set(id, ext.binding);
          try {
            this.tryFlushPendingBackup();
          } catch {
            // 留副本成功但写盘失败时已置 pendingEnginesPersist，暂不阻断只读解析
          }
        }
        return { ...ext.binding };
      }
    }
    const hasTranscript = opts?.hasClaudeTranscript ?? this.hasClaudeTranscript?.(id, opts?.cwd) ?? false;
    if (hasTranscript) {
      this.confirmedClaudeIds.add(id);
      return claudeAccount ? { engine: DEFAULT_ENGINE, accountId: claudeAccount } : { engine: DEFAULT_ENGINE };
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
      if (this.enginesFileState === 'unreadable') {
        if (!this.tryReloadEngines()) {
          throw new Error(UNREADABLE_BINDING_ERROR);
        }
      }
      if (this.table.has(id) || this.pendingEnginesPersist) {
        this.commitEnginesChange((next) => next.delete(id));
      }
      if (this.isDegraded()) {
        this.confirmedClaudeIds.add(id);
      }
      if (input.accountId !== undefined) {
        if (this.state.state.accounts.sessions[id] === input.accountId) return;
        this.state.state.accounts.sessions[id] = input.accountId;
        this.state.save();
      }
      return;
    }

    const nextEntry: SessionEngineBinding = {
      engine: input.engine,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.nativeId ? { nativeId: input.nativeId } : {}),
    };
    this.commitEnginesChange((next) => {
      const old = next.get(id);
      if (old && old.engine === nextEntry.engine && old.nativeId === nextEntry.nativeId && old.accountId === nextEntry.accountId) {
        return false;
      }
      next.set(id, nextEntry);
      return true;
    });
    this.confirmedClaudeIds.delete(id);
    if (id in this.state.state.accounts.sessions) {
      delete this.state.state.accounts.sessions[id];
      this.state.save();
    }
  }

  /** 解除绑定：默认同时清引擎绑定和 Claude 账号绑定；可按 scope 局部解除 */
  unbind(id: string, scope: 'all' | 'account' | 'engine' = 'all'): void {
    if (id === REBUILT_META_KEY) return;
    if (scope === 'all' || scope === 'engine') {
      if (this.enginesFileState === 'unreadable') {
        if (!this.tryReloadEngines()) {
          throw new Error(UNREADABLE_BINDING_ERROR);
        }
      }
      if (this.table.has(id) || this.pendingEnginesPersist) {
        this.commitEnginesChange((next) => next.delete(id));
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
    const cfg = this.state.state.sessionConfigs[id];
    if (!cfg) return null;
    const boundEngine = this.knownEngineId(id);
    if (boundEngine && (cfg.engine ?? DEFAULT_ENGINE) !== boundEngine) {
      return null;
    }
    return { ...cfg };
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

  setFork(id: string, cwd: string, src: string, until?: number): void {
    const prior = this.forkOf(id);
    if (prior?.src === src) return;
    this.state.state.forks[id] = { cwd, src, at: this.now(), until };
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
    if (this.enginesFileState === 'unreadable') {
      if (!this.tryReloadEngines()) {
        throw new Error(UNREADABLE_BINDING_ERROR);
      }
    }
    let enginesDirty = false;
    if (this.table.has(id) || this.pendingEnginesPersist) {
      enginesDirty = this.commitEnginesChange((next) => next.delete(id));
    }
    this.confirmedClaudeIds.delete(id);
    this.engineDbClaudeIds.delete(id);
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
