// 通用加密存储 vault 第二版（类型模型）本地 SQLite 存储层：
// node:sqlite + WAL 模式 + 全量内存缓存 + 两层加密（整行 AES-256-GCM + 敏感参数 vf1: 字段级密封）
import { pinyin } from 'pinyin-pro';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { VaultFileStatus, VaultHistoryItem, VaultTrashItem } from '@cosyee/shared';
import { generateTotp } from '../twofa/totp.js';
import type { VaultBlobMeta } from './attachments.js';
import {
  PIN_UI_PREFIX,
  isReservedPinOtpKey,
  parsePinOtpInput,
  parseStoredPinOtpConfig,
  pinIdFromReservedKey,
  pinOtpCustomKey,
  sanitizePinUiValue,
  type PinOtpConfig,
  type VaultPinOtpCode,
  type VaultPinOtpSummary,
} from './pinOtp.js';
import {
  ACCOUNT_UI_PREFIX,
  accountOtpCustomKey,
  accountPwCustomKey,
  accountRowIdFromReservedKey,
  isReservedAccountKey,
  isValidAccountRowId,
  parseAccountRowPatch,
  sanitizeAccountUiValue,
  type AccountRowUiView,
} from './accountGroup.js';
import {
  INTERNAL_TYPE_KEY,
  LOGIN_BIND_UI_PREFIX,
  LOGIN_LOCAL_KEY,
  isInternalVaultItem,
  isInternalVaultItemId,
  normalizeSiteId,
  pickFirstHttpUrl,
} from './loginSites.js';
import { computeNaturalKeyHmac, decryptDbBody, encryptDbBody } from './crypto.js';
import { isSealedValue, sealFieldValue, unsealFieldValue } from './fieldcrypt.js';
import { HlcClock, hlcMs, maxHlc } from './hlc.js';
import {
  canonicalJson,
  cloneWireItem,
  cloneWireTag,
  cloneWireType,
  extractActiveTags,
  extractActiveTypes,
  extractRawParams,
  isItemDeleted,
  isTagDeleted,
  isTypeDeleted,
  itemMaxHlc,
  itemMinHlc,
  mergeItems,
  mergeTags,
  mergeTypes,
  sumCounter,
  tagMaxHlc,
  typeMaxHlc,
  wireItemsEqual,
  wireTagsEqual,
  wireTypesEqual,
  type CustomFieldValue,
  type FieldEntry,
  type FlagEntry,
  type VaultWireItem,
  type VaultWireTag,
  type VaultWireType,
} from './merge.js';
import {
  BUILTIN_TYPES,
  BUILTIN_TYPE_MAP,
  DEFAULT_VAULT_SHARDS,
  computeItemNaturalKeys,
  computeItemShard,
  isParamKeySensitive,
  isSensitiveParam,
  isValidParamKey,
  isValidTypeKey,
  joinTagPath,
  normalizeOtpSeed,
  normalizeParamDef,
  normalizeParamKind,
  shardFileName,
  splitTagPath,
  type ItemNaturalKeys,
  type VaultParamDef,
  type VaultTypeDef,
} from './types.js';

export const VAULT_SCHEMA_VERSION = 2;
const MAX_HISTORY_PER_ITEM = 10;
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const SNAPSHOT_RETENTION_DAYS = 30;

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type SqliteModule = { DatabaseSync: new (file: string, opts?: { readOnly?: boolean }) => SqliteDb };

let sqliteMod: SqliteModule | null | undefined;
function loadSqlite(): SqliteModule {
  if (sqliteMod === undefined) {
    try {
      sqliteMod = createRequire(import.meta.url)('node:sqlite') as SqliteModule;
    } catch {
      sqliteMod = null;
    }
  }
  if (!sqliteMod) {
    throw new Error('当前 Node 运行时不支持 node:sqlite');
  }
  return sqliteMod;
}

/** 本地数据库 schema 不兼容错误（如存在第一版 vault.db） */
export class VaultSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultSchemaError';
  }
}

/** 乐观锁冲突错误 */
export class VaultConflictError extends Error {
  constructor(
    public readonly current: unknown,
    message = '记录版本已过期，请刷新后重试',
  ) {
    super(message);
    this.name = 'VaultConflictError';
  }
}

export interface VaultCustomFieldView {
  name: string;
  /** 非敏感自定义字段返回明文；敏感自定义字段不返回此键 */
  value?: string;
  sensitive: boolean;
  /** 敏感自定义字段仅返回是否有值 */
  has?: boolean;
}

/** 对外暴露的条目视图：敏感参数（🔒）一律返回 { has: boolean }，绝不返回明文或密封串 */
export interface VaultItemView {
  id: string;
  rev: number;
  title: string;
  note: string;
  types: string[];
  tags: string[];
  params: Record<string, unknown>;
  custom: Record<string, VaultCustomFieldView>;
  ui: Record<string, unknown>;
  uses: number;
  local: Record<string, unknown>;
  del: string | null;
  mergedInto: string | null;
  createdHlc: string;
  updatedHlc: string;
}

export interface VaultTypeView extends VaultTypeDef {
  builtin: boolean;
  rev: number;
  updated: string;
}

export interface VaultTagView {
  name: string;
  id: string;
  kind: 'tag' | 'group';
  label: string;
  parent: string | null;
  color: string | null;
  sort: number;
  rev: number;
  updated: string;
  del: string | null;
}

export interface VaultItemPatch {
  f?: { title?: string; note?: string };
  t?: Record<string, boolean | 0 | 1>;
  g?: Record<string, boolean | 0 | 1>;
  p?: Record<string, unknown>;
  x?: Record<string, { name: string; value?: string; sensitive?: boolean } | null>;
  u?: Record<string, unknown>;
}

export interface VaultPutItemOptions {
  expectedRev?: number;
  /** 敏感参数或敏感自定义字段的明文值（写入前立即用 vf1: 密封）；传 null 清空 */
  secrets?: Record<string, string | null>;
  /** 本机专属字段（不参与同步、不进远端） */
  local?: Record<string, unknown>;
  /** 迁移时覆盖 HLC（如 legacy HLC） */
  hlcOverride?: string;
  /** 新建条目时指定初始 rev（迁移沿用 2FA 原 version） */
  initialRev?: number;
  /** 仅更新使用统计等辅助字段时保持 rev 不变（避免破坏 2FA 乐观锁 version） */
  keepRev?: boolean;
  /** 仅限内部子系统（如 loginStore）使用：允许读写受保护内部条目及登录绑定字段 */
  internal?: boolean;
}

export interface VaultItemFilter {
  source?: 'session' | 'manual' | 'photo';
  pending?: boolean;
  type?: string;
  tag?: string;
  q?: string;
  includeDeleted?: boolean;
  /** 仅限内部子系统使用：是否包含受保护内部条目 */
  includeInternal?: boolean;
}

export interface VaultTagPatch {
  id?: string;
  kind?: 'tag' | 'group';
  label?: string;
  parent?: string | null;
  color?: string | null;
  sort?: number;
}

export interface VaultPutTagOptions {
  expectedRev?: number;
  hlcOverride?: string;
  initialRev?: number;
  forceBump?: boolean;
}

export interface VaultPatchTypeInput {
  label?: string;
  addParams?: VaultParamDef[];
  renameParams?: Record<string, string>;
  order?: string[];
}

export interface SyncFileRow {
  file: string;
  remoteSha: string | null;
  dirty: boolean;
  lastOkAt: string | null;
  lastError: string | null;
  failSince: string | null;
}

interface StoredItemBody {
  f: Record<string, FieldEntry>;
  t: Record<string, FlagEntry>;
  g: Record<string, FlagEntry>;
  p: Record<string, FieldEntry>;
  x?: Record<string, FieldEntry<CustomFieldValue | null>>;
  u?: Record<string, FieldEntry>;
  c?: Record<string, Record<string, number>>;
  l?: Record<string, unknown>;
  mergedInto?: string | null;
}

interface ItemInternal extends VaultWireItem {
  l?: Record<string, unknown>;
  nk: string | null;
  shard: number;
  rev: number;
  updated: string;
}

interface StoredTypeBody {
  label: FieldEntry<string>;
  params: Record<string, FieldEntry<VaultParamDef>>;
  order: FieldEntry<string[]>;
}

interface TypeInternal extends VaultWireType {
  builtin: boolean;
  rev: number;
  updated: string;
}

interface StoredTagBody {
  id: FieldEntry<string>;
  kind: FieldEntry<'tag' | 'group'>;
  label: FieldEntry<string>;
  parent: FieldEntry<string | null>;
  color: FieldEntry<string | null>;
  sort: FieldEntry<number>;
}

interface TagInternal extends VaultWireTag {
  rev: number;
  updated: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vault_types (
  key TEXT PRIMARY KEY,
  builtin INTEGER NOT NULL DEFAULT 0,
  body BLOB NOT NULL,
  del TEXT,
  rev INTEGER NOT NULL DEFAULT 1,
  updated TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS vault_items (
  id TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  del TEXT,
  nk TEXT,
  shard INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  updated TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_vault_items_shard ON vault_items(shard);

CREATE TABLE IF NOT EXISTS vault_tags (
  name TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  del TEXT,
  rev INTEGER NOT NULL DEFAULT 1,
  updated TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS history (
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  body BLOB NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (id, seq)
);

CREATE TABLE IF NOT EXISTS sync_files (
  file TEXT PRIMARY KEY,
  remote_sha TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  last_ok_at TEXT,
  last_error TEXT,
  fail_since TEXT
);

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_blobs (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  body BLOB NOT NULL,
  del TEXT,
  chunks INTEGER NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 0,
  remote_sha TEXT,
  remote_gone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_vault_blobs_item ON vault_blobs(item_id);

CREATE TABLE IF NOT EXISTS vault_blob_chunks (
  blob_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  data BLOB NOT NULL,
  pushed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (blob_id, idx)
);
`;

function formatUtcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function parseUtcDateMs(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

// 使用时间参与同步，但不影响最近修改排序和编辑版本。
function withoutUsage(item: VaultWireItem): VaultWireItem {
  const u = { ...item.u };
  delete u.lastUsedAt;
  return { ...item, u, c: undefined };
}

function toWireItem(rec: ItemInternal): VaultWireItem {
  const w: VaultWireItem = {
    id: rec.id,
    f: rec.f,
    t: rec.t,
    g: rec.g,
    p: rec.p,
  };
  if (rec.x && Object.keys(rec.x).length > 0) w.x = rec.x;
  if (rec.u && Object.keys(rec.u).length > 0) w.u = rec.u;
  if (rec.c && Object.keys(rec.c).length > 0) w.c = rec.c;
  if (rec.del) w.del = rec.del;
  if (rec.mergedInto) w.mergedInto = rec.mergedInto;
  return cloneWireItem(w);
}

function toStoredItemBody(rec: ItemInternal): StoredItemBody {
  const b: StoredItemBody = {
    f: rec.f,
    t: rec.t,
    g: rec.g,
    p: rec.p,
  };
  if (rec.x && Object.keys(rec.x).length > 0) b.x = rec.x;
  if (rec.u && Object.keys(rec.u).length > 0) b.u = rec.u;
  if (rec.c && Object.keys(rec.c).length > 0) b.c = rec.c;
  if (rec.l && Object.keys(rec.l).length > 0) b.l = rec.l;
  if (rec.mergedInto) b.mergedInto = rec.mergedInto;
  return b;
}

function toWireType(rec: TypeInternal): VaultWireType {
  return cloneWireType({
    key: rec.key,
    builtin: rec.builtin,
    label: rec.label,
    params: rec.params,
    order: rec.order,
    del: rec.del ?? null,
  });
}

function toStoredTypeBody(rec: TypeInternal): StoredTypeBody {
  return {
    label: rec.label,
    params: rec.params,
    order: rec.order,
  };
}

function toWireTag(rec: TagInternal): VaultWireTag {
  return cloneWireTag({
    name: rec.name,
    id: rec.id,
    kind: rec.kind,
    label: rec.label,
    parent: rec.parent,
    color: rec.color,
    sort: rec.sort,
    del: rec.del ?? null,
  });
}

function toStoredTagBody(rec: TagInternal): StoredTagBody {
  return {
    id: rec.id,
    kind: rec.kind,
    label: rec.label,
    parent: rec.parent,
    color: rec.color,
    sort: rec.sort,
  };
}

function toTypeView(rec: TypeInternal): VaultTypeView {
  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const k of rec.order[0] ?? []) {
    if (rec.params[k] && !seen.has(k)) {
      orderedKeys.push(k);
      seen.add(k);
    }
  }
  for (const k of Object.keys(rec.params).sort()) {
    if (!seen.has(k)) {
      orderedKeys.push(k);
      seen.add(k);
    }
  }
  const params: VaultParamDef[] = orderedKeys.map((k) => {
    const def = rec.params[k]![0];
    return normalizeParamDef(def);
  });
  const builtinDef = BUILTIN_TYPE_MAP.get(rec.key);
  const view: VaultTypeView = {
    key: rec.key,
    label: rec.label[0],
    params,
    builtin: rec.builtin,
    rev: rec.rev,
    updated: rec.updated,
  };
  if (builtinDef?.aliases && builtinDef.aliases.length > 0) {
    view.aliases = [...builtinDef.aliases];
  }
  return view;
}

function toTagView(rec: TagInternal): VaultTagView {
  return {
    name: rec.name,
    id: rec.id[0],
    kind: rec.kind[0],
    label: rec.label[0],
    parent: rec.parent[0],
    color: rec.color[0],
    sort: rec.sort[0],
    rev: rec.rev,
    updated: rec.updated,
    del: isTagDeleted(rec) ? (rec.del ?? null) : null,
  };
}

export class VaultDb {
  private readonly db: SqliteDb;
  private readonly key: Buffer;
  private readonly nowFn: () => Date;
  private readonly dbPath: string;
  clock: HlcClock;
  deviceId: string;

  private shards = DEFAULT_VAULT_SHARDS;
  private readonly typesCache = new Map<string, TypeInternal>();
  // 本地写入和远端合并都会替换记录对象，旧缓存随对象回收。
  private readonly phonetics = new WeakMap<ItemInternal, { fields: string[]; text: string }>();
  private readonly itemsCache = new Map<string, ItemInternal>();
  private readonly tagsCache = new Map<string, TagInternal>();
  private closed = false;

  constructor(opts: {
    dbPath: string;
    key: Buffer;
    now?: () => Date;
    deviceId?: string;
    shards?: number;
  }) {
    this.dbPath = opts.dbPath;
    this.key = Buffer.from(opts.key);
    this.nowFn = opts.now ?? (() => new Date());

    const dir = path.dirname(opts.dbPath);
    fs.mkdirSync(dir, { recursive: true });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // 忽略权限设置失败
      }
    }

    const { DatabaseSync } = loadSqlite();
    this.db = new DatabaseSync(opts.dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.checkSchemaVersionBeforeInit();
      this.db.exec(SCHEMA_SQL);

      if (!this.getMeta('schema')) {
        this.setMeta('schema', String(VAULT_SCHEMA_VERSION));
      }
      const storedShards = Number(this.getMeta('shards'));
      if (Number.isInteger(storedShards) && storedShards >= 1 && storedShards <= 256) {
        this.shards = storedShards;
      } else {
        this.shards = Math.max(1, Math.min(256, Math.floor(opts.shards ?? DEFAULT_VAULT_SHARDS)));
        this.setMeta('shards', String(this.shards));
      }

      let devId = this.getMeta('device_id');
      if (!devId) {
        devId = opts.deviceId ?? crypto.randomBytes(4).toString('hex');
        this.setMeta('device_id', devId);
      }
      this.deviceId = devId;

      const hlcHigh = this.getMeta('hlc_high');
      this.clock = new HlcClock(this.deviceId, {
        initial: hlcHigh,
        now: () => this.nowFn().getTime(),
      });

      this.db.prepare("INSERT OR IGNORE INTO sync_files (file, dirty) VALUES ('types', 0)").run();

      this.loadAllIntoCache();
      this.ensureBuiltinTypes();
    } catch (e) {
      this.closed = true;
      try {
        this.db.close();
      } catch {
        // 忽略关闭失败
      }
      throw e;
    }
  }

  /** 启动前校验 schema：若本地存在非 schema=2 的旧版 vault.db（含第一版 records 表），直接报错不做转换 */
  private checkSchemaVersionBeforeInit(): void {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tables.map((t) => t.name));

    if (tableNames.has('records') && !tableNames.has('vault_items')) {
      throw new VaultSchemaError('检测到第一版隐私数据库，当前版本不支持自动转换，请备份或移除旧 vault.db 后重新启用');
    }
    if (tableNames.has('meta')) {
      const row = this.db.prepare("SELECT v FROM meta WHERE k = 'schema'").get() as { v: string } | undefined;
      if (row && row.v !== String(VAULT_SCHEMA_VERSION)) {
        throw new VaultSchemaError(`不支持的隐私数据库版本（schema=${row.v}，期望 ${VAULT_SCHEMA_VERSION}）`);
      }
      // 存在旧 meta 但无 schema 且有旧表时同样拒绝
      if (!row && tableNames.has('records')) {
        throw new VaultSchemaError('检测到不兼容的旧版隐私数据库（缺少 schema=2 标记）');
      }
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  getShards(): number {
    return this.shards;
  }

  /** 按远端 manifest 更新分片数并重算所有条目的 shard 列 */
  setShards(nextShards: number): void {
    const n = Math.max(1, Math.min(256, Math.floor(nextShards)));
    if (n === this.shards) return;
    this.tx(() => {
      this.shards = n;
      this.setMeta('shards', String(n));
      const stmt = this.db.prepare('UPDATE vault_items SET shard = ? WHERE id = ?');
      for (const item of this.itemsCache.values()) {
        const s = computeItemShard(item.id, n);
        if (item.shard !== s) {
          item.shard = s;
          stmt.run(s, item.id);
          this.markFileDirtyTx(shardFileName(s));
        }
      }
    });
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  private txDepth = 0;

  private tx<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const res = fn();
      this.db.exec('COMMIT');
      this.txDepth--;
      return res;
    } catch (e) {
      this.txDepth--;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 忽略回滚失败
      }
      throw e;
    }
  }

  /** 在单个 SQLite 事务内执行多步写操作；失败时回滚并重载内存缓存，保证内存与磁盘一致 */
  runInTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const res = fn();
      this.db.exec('COMMIT');
      this.txDepth--;
      return res;
    } catch (e) {
      this.txDepth--;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 忽略回滚失败
      }
      this.loadAllIntoCache();
      throw e;
    }
  }

  /** 将当前数据库以 VACUUM INTO 生成独立一致性备份文件 */
  backupTo(targetPath: string): void {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { force: true });
    }
    const escaped = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  /** 重建同步游标（快照恢复后清除旧远端 SHA 与 dirty 状态，避免整库恢复自动覆盖远端） */
  clearSyncCursors(): void {
    this.tx(() => {
      this.db.prepare('UPDATE sync_files SET remote_sha = NULL, dirty = 0, last_error = NULL, fail_since = NULL').run();
      this.db.prepare('UPDATE vault_blobs SET remote_sha = NULL, dirty = 0, remote_gone = 0').run();
    });
  }

  /** 恢复后保留目标设备自身身份（不继承快照来源设备 ID） */
  overrideDeviceId(targetDeviceId: string): void {
    if (!targetDeviceId || targetDeviceId === this.deviceId) return;
    this.deviceId = targetDeviceId;
    this.setMeta('device_id', targetDeviceId);
    const hlcHigh = this.getMeta('hlc_high');
    this.clock = new HlcClock(this.deviceId, {
      initial: hlcHigh,
      now: () => this.nowFn().getTime(),
    });
  }

  /** 为选定条目推进 HLC 与修订号并标记分片脏（用于离线复核 promote_selected） */
  promoteItemRevision(id: string): { promoted: boolean; shard: number } {
    const existing = this.itemsCache.get(id);
    if (!existing || existing.mergedInto || isItemDeleted(existing)) {
      return { promoted: false, shard: existing?.shard ?? 0 };
    }
    const h = this.clock.tick();
    const nextRec: ItemInternal = structuredClone(existing);
    const bump = <T,>(m: Record<string, FieldEntry<T>>) => {
      for (const k of Object.keys(m)) {
        if (m[k]) m[k] = [m[k]![0], h];
      }
    };
    bump(nextRec.f);
    bump(nextRec.t);
    bump(nextRec.g);
    bump(nextRec.p);
    if (nextRec.x) bump(nextRec.x);
    if (nextRec.u) bump(nextRec.u);
    nextRec.rev = existing.rev + 1;
    nextRec.updated = h;
    this.tx(() => {
      this.persistItemTx(nextRec, structuredClone(existing));
      this.markFileDirtyTx(shardFileName(nextRec.shard));
    });
    this.itemsCache.set(id, nextRec);
    return { promoted: true, shard: nextRec.shard };
  }

  /** 失效所有本机身份映射与登录态检查结论（快照恢复或跨机切换后调用） */
  invalidateAllLocalLoginData(): void {
    this.tx(() => {
      this.deleteMeta('login_profile_map');
      this.deleteMeta('login_migration_state');
      for (const rec of this.itemsCache.values()) {
        if (!rec.l || !Object.prototype.hasOwnProperty.call(rec.l, LOGIN_LOCAL_KEY)) continue;
        const nextRec = structuredClone(rec);
        if (nextRec.l) {
          delete nextRec.l[LOGIN_LOCAL_KEY];
          if (Object.keys(nextRec.l).length === 0) delete nextRec.l;
        }
        this.persistItemTx(nextRec, null);
        this.itemsCache.set(rec.id, nextRec);
      }
    });
  }

  private loadAllIntoCache(): void {
    // 1. vault_types
    const typeRows = this.db
      .prepare('SELECT key, builtin, body, del, rev, updated FROM vault_types')
      .all() as Array<{
      key: string;
      builtin: number;
      body: Uint8Array;
      del: string | null;
      rev: number;
      updated: string;
    }>;
    for (const row of typeRows) {
      const buf = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
      const parsed = JSON.parse(decryptDbBody(this.key, 'type', row.key, buf)) as StoredTypeBody;
      const rec: TypeInternal = {
        key: row.key,
        builtin: row.builtin === 1 || BUILTIN_TYPE_MAP.has(row.key),
        label: parsed.label,
        params: parsed.params ?? {},
        order: parsed.order ?? [Object.keys(parsed.params ?? {}), ''],
        del: row.del ?? null,
        rev: Number(row.rev) || 1,
        updated: row.updated ?? '',
      };
      this.typesCache.set(row.key, rec);
      const m = typeMaxHlc(rec);
      if (m) this.clock.observe(m);
    }

    // 2. vault_tags
    const tagRows = this.db
      .prepare('SELECT name, body, del, rev, updated FROM vault_tags')
      .all() as Array<{
      name: string;
      body: Uint8Array;
      del: string | null;
      rev: number;
      updated: string;
    }>;
    for (const row of tagRows) {
      const buf = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
      const parsed = JSON.parse(decryptDbBody(this.key, 'tag', row.name, buf)) as StoredTagBody;
      const rec: TagInternal = {
        name: row.name,
        id: parsed.id,
        kind: parsed.kind,
        label: parsed.label,
        parent: parsed.parent,
        color: parsed.color,
        sort: parsed.sort,
        del: row.del ?? null,
        rev: Number(row.rev) || 1,
        updated: row.updated ?? '',
      };
      this.tagsCache.set(row.name, rec);
      const m = tagMaxHlc(rec);
      if (m) this.clock.observe(m);
    }

    // 3. vault_items
    const itemRows = this.db
      .prepare('SELECT id, body, del, nk, shard, rev, updated FROM vault_items')
      .all() as Array<{
      id: string;
      body: Uint8Array;
      del: string | null;
      nk: string | null;
      shard: number;
      rev: number;
      updated: string;
    }>;
    for (const row of itemRows) {
      const buf = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
      const parsed = JSON.parse(decryptDbBody(this.key, 'item', row.id, buf)) as StoredItemBody;
      const rec: ItemInternal = {
        id: row.id,
        f: parsed.f ?? {},
        t: parsed.t ?? {},
        g: parsed.g ?? {},
        p: parsed.p ?? {},
        ...(parsed.x ? { x: parsed.x } : {}),
        ...(parsed.u ? { u: parsed.u } : {}),
        ...(parsed.c ? { c: parsed.c } : {}),
        ...(parsed.l ? { l: parsed.l } : {}),
        del: row.del ?? null,
        mergedInto: parsed.mergedInto ?? null,
        nk: row.nk ?? null,
        shard: Number.isInteger(row.shard) ? row.shard : computeItemShard(row.id, this.shards),
        rev: Number(row.rev) || 1,
        updated: row.updated ?? '',
      };
      this.itemsCache.set(row.id, rec);
      const m = itemMaxHlc(rec);
      if (m) this.clock.observe(m);
    }
  }

  /** 启动时按参数并集写入或补齐全部内置类型（builtin=1），旧参数永不删除 */
  ensureBuiltinTypes(defs: readonly VaultTypeDef[] = BUILTIN_TYPES): void {
    const toPersist: TypeInternal[] = [];
    for (const def of defs) {
      const existing = this.typesCache.get(def.key);
      if (!existing) {
        const hlc = this.clock.tick();
        const params: Record<string, FieldEntry<VaultParamDef>> = {};
        const orderKeys: string[] = [];
        for (const p of def.params) {
          params[p.key] = [normalizeParamDef(p), hlc];
          orderKeys.push(p.key);
        }
        const rec: TypeInternal = {
          key: def.key,
          builtin: true,
          label: [def.label, hlc],
          params,
          order: [orderKeys, hlc],
          del: null,
          rev: 1,
          updated: hlc,
        };
        toPersist.push(rec);
      } else {
        let changed = !existing.builtin || Boolean(existing.del);
        const nextParams: Record<string, FieldEntry<VaultParamDef>> = structuredClone(existing.params);
        const nextOrder = [...(existing.order[0] ?? [])];
        let hlc: string | null = null;
        const getHlc = () => {
          if (!hlc) hlc = this.clock.tick();
          return hlc;
        };

        for (const p of def.params) {
          if (!nextParams[p.key]) {
            nextParams[p.key] = [normalizeParamDef(p), getHlc()];
            if (!nextOrder.includes(p.key)) nextOrder.push(p.key);
            changed = true;
          }
        }
        if (changed) {
          const h = getHlc();
          const rec: TypeInternal = {
            ...structuredClone(existing),
            builtin: true,
            params: nextParams,
            order: [nextOrder, h],
            del: null,
            rev: existing.rev + 1,
            updated: maxHlc(existing.updated, h) ?? h,
          };
          toPersist.push(rec);
        }
      }
    }

    if (toPersist.length === 0) return;
    this.tx(() => {
      for (const rec of toPersist) {
        this.persistTypeTx(rec);
        this.typesCache.set(rec.key, rec);
      }
    });
  }

  private typeDefMap(): Map<string, VaultTypeDef> {
    const out = new Map<string, VaultTypeDef>();
    for (const rec of this.typesCache.values()) {
      if (isTypeDeleted(rec)) continue;
      out.set(rec.key, toTypeView(rec));
    }
    return out;
  }

  private computeNaturalKeysForWire(item: VaultWireItem): ItemNaturalKeys {
    if (item.mergedInto || isItemDeleted(item)) return {};
    const types = extractActiveTypes(item);
    const title = typeof item.f.title?.[0] === 'string' ? item.f.title[0] : '';
    const rawParams = extractRawParams(item);
    return computeItemNaturalKeys({
      types,
      title,
      params: rawParams,
      revealOtpSeed: () => {
        const v = rawParams['otp.seed'];
        if (typeof v !== 'string' || !v) return null;
        if (isSealedValue(v)) {
          try {
            return unsealFieldValue(this.key, item.id, 'otp.seed', v);
          } catch {
            return null;
          }
        }
        return v;
      },
    });
  }

  private computeNkColumn(item: VaultWireItem): string | null {
    const nks = this.computeNaturalKeysForWire(item);
    const list = [nks.otp, nks.mail, nks.login].filter((x): x is string => Boolean(x));
    if (list.length === 0) return null;
    return list.map((nk) => computeNaturalKeyHmac(this.key, nk)).join(' ');
  }

  private resealForMerge = (
    fromItemId: string,
    toItemId: string,
    fieldKey: string,
    sealedValue: string,
  ): string => {
    const plain = unsealFieldValue(this.key, fromItemId, fieldKey, sealedValue);
    return sealFieldValue(this.key, toItemId, fieldKey, plain);
  };

  private toItemView(rec: ItemInternal): VaultItemView {
    const typeMap = this.typeDefMap();
    const types = extractActiveTypes(rec);
    const tags = extractActiveTags(rec);
    const title = typeof rec.f.title?.[0] === 'string' ? rec.f.title[0] : '';
    const note = typeof rec.f.note?.[0] === 'string' ? rec.f.note[0] : '';

    const params: Record<string, unknown> = {};
    for (const [pkey, entry] of Object.entries(rec.p)) {
      if (!entry) continue;
      const val = entry[0];
      if (isParamKeySensitive(pkey, typeMap) || isSealedValue(val)) {
        params[pkey] = { has: typeof val === 'string' && val.length > 0 };
      } else if (val !== undefined && val !== null) {
        params[pkey] = structuredClone(val);
      }
    }

    const custom: Record<string, VaultCustomFieldView> = {};
    if (rec.x) {
      for (const [xid, entry] of Object.entries(rec.x)) {
        if (isReservedPinOtpKey(xid) || isReservedAccountKey(xid)) continue;
        const val = entry?.[0];
        if (!val) continue;
        if (val.sensitive || isSealedValue(val.value)) {
          custom[xid] = {
            name: val.name,
            sensitive: true,
            has: typeof val.value === 'string' && val.value.length > 0,
          };
        } else {
          custom[xid] = {
            name: val.name,
            value: val.value,
            sensitive: false,
          };
        }
      }
    }

    const ui: Record<string, unknown> = {};
    if (rec.u) {
      let profileMap: Record<string, string> | null = null;
      for (const [k, entry] of Object.entries(rec.u)) {
        if (entry && entry[0] !== undefined) {
          if (k.startsWith(PIN_UI_PREFIX)) {
            ui[k] = sanitizePinUiValue(entry[0]);
          } else if (k.startsWith(ACCOUNT_UI_PREFIX)) {
            const sanitized = sanitizeAccountUiValue(entry[0]);
            if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
              const row = sanitized as AccountRowUiView;
              const lid = typeof row.logicalId === 'string' ? row.logicalId.trim() : '';
              if (lid) {
                if (!profileMap) profileMap = this.readLocalProfileMap();
                row.profile = profileMap[lid] ?? '';
              }
            }
            ui[k] = sanitized;
          } else {
            ui[k] = structuredClone(entry[0]);
          }
        }
      }
    }

    return {
      id: rec.id,
      rev: rec.rev,
      title,
      note,
      types,
      tags,
      params,
      custom,
      ui,
      uses: sumCounter(rec.c, 'uses'),
      local: rec.l ? structuredClone(rec.l) : {},
      del: isItemDeleted(rec) ? (rec.del ?? null) : null,
      mergedInto: rec.mergedInto ?? null,
      createdHlc: itemMinHlc(rec),
      updatedHlc: rec.updated,
    };
  }

  private persistTypeTx(rec: TypeInternal): void {
    const blob = encryptDbBody(this.key, 'type', rec.key, JSON.stringify(toStoredTypeBody(rec)));
    this.db
      .prepare(
        `INSERT INTO vault_types (key, builtin, body, del, rev, updated)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           builtin = excluded.builtin,
           body = excluded.body,
           del = excluded.del,
           rev = excluded.rev,
           updated = excluded.updated`,
      )
      .run(rec.key, rec.builtin ? 1 : 0, blob, rec.del ?? null, rec.rev, rec.updated);
    this.setMeta('hlc_high', this.clock.current());
  }

  private persistTagTx(rec: TagInternal): void {
    const blob = encryptDbBody(this.key, 'tag', rec.name, JSON.stringify(toStoredTagBody(rec)));
    this.db
      .prepare(
        `INSERT INTO vault_tags (name, body, del, rev, updated)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           body = excluded.body,
           del = excluded.del,
           rev = excluded.rev,
           updated = excluded.updated`,
      )
      .run(rec.name, blob, rec.del ?? null, rec.rev, rec.updated);
    this.setMeta('hlc_high', this.clock.current());
  }

  private persistItemTx(rec: ItemInternal, previousForHistory: ItemInternal | null): void {
    if (previousForHistory) {
      this.appendHistoryTx(previousForHistory);
    }
    const blob = encryptDbBody(this.key, 'item', rec.id, JSON.stringify(toStoredItemBody(rec)));
    this.db
      .prepare(
        `INSERT INTO vault_items (id, body, del, nk, shard, rev, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           body = excluded.body,
           del = excluded.del,
           nk = excluded.nk,
           shard = excluded.shard,
           rev = excluded.rev,
           updated = excluded.updated`,
      )
      .run(rec.id, blob, rec.del ?? null, rec.nk, rec.shard, rec.rev, rec.updated);
    this.setMeta('hlc_high', this.clock.current());
  }

  private appendHistoryTx(oldRec: ItemInternal): void {
    const maxRow = this.db
      .prepare('SELECT MAX(seq) AS m FROM history WHERE id = ?')
      .get(oldRec.id) as { m: number | null } | undefined;
    const nextSeq = (maxRow?.m ?? 0) + 1;
    const blob = encryptDbBody(this.key, 'item', oldRec.id, JSON.stringify(toStoredItemBody(oldRec)));
    this.db
      .prepare('INSERT INTO history (id, seq, body, at) VALUES (?, ?, ?, ?)')
      .run(oldRec.id, nextSeq, blob, this.nowIso());
    this.db
      .prepare(
        `DELETE FROM history
         WHERE id = ?
           AND seq NOT IN (
             SELECT seq FROM history WHERE id = ? ORDER BY seq DESC LIMIT ?
           )`,
      )
      .run(oldRec.id, oldRec.id, MAX_HISTORY_PER_ITEM);
  }

  private markFileDirtyTx(file: string): void {
    this.db
      .prepare(
        `INSERT INTO sync_files (file, dirty) VALUES (?, 1)
         ON CONFLICT(file) DO UPDATE SET dirty = 1`,
      )
      .run(file);
  }

  // ───────────── Meta 读写 ─────────────

  getMeta(k: string): string | null {
    const row = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined;
    return row ? row.v : null;
  }

  setMeta(k: string, v: string): void {
    this.db
      .prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, v);
  }

  deleteMeta(k: string): void {
    this.db.prepare('DELETE FROM meta WHERE k = ?').run(k);
  }

  // ───────────── 类型（vault_types）读写 ─────────────

  listTypes(): VaultTypeView[] {
    const out: VaultTypeView[] = [];
    for (const rec of this.typesCache.values()) {
      if (isTypeDeleted(rec)) continue;
      out.push(toTypeView(rec));
    }
    out.sort((a, b) => {
      if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
      return a.key.localeCompare(b.key);
    });
    return out;
  }

  getType(key: string): VaultTypeView | null {
    const rec = this.typesCache.get(key);
    if (!rec || isTypeDeleted(rec)) return null;
    return toTypeView(rec);
  }

  putType(def: { key: string; label: string; params?: VaultParamDef[] }): VaultTypeView {
    const key = def.key.trim();
    if (!isValidTypeKey(key)) {
      throw new Error(`类型 key 格式无效：${def.key}`);
    }
    const label = def.label.trim();
    if (!label) {
      throw new Error('类型名称不能为空');
    }
    if (this.typesCache.has(key) && !isTypeDeleted(this.typesCache.get(key)!)) {
      throw new VaultConflictError(toTypeView(this.typesCache.get(key)!), `类型 ${key} 已存在`);
    }

    const hlc = this.clock.tick();
    const params: Record<string, FieldEntry<VaultParamDef>> = {};
    const orderKeys: string[] = [];
    for (const raw of def.params ?? []) {
      if (!isValidParamKey(raw.key)) {
        throw new Error(`参数 key 格式无效：${raw.key}`);
      }
      if (params[raw.key]) {
        throw new Error(`参数 key 重复：${raw.key}`);
      }
      params[raw.key] = [normalizeParamDef(raw), hlc];
      orderKeys.push(raw.key);
    }

    const existing = this.typesCache.get(key);
    const rec: TypeInternal = {
      key,
      builtin: BUILTIN_TYPE_MAP.has(key),
      label: [label, hlc],
      params,
      order: [orderKeys, hlc],
      del: null,
      rev: (existing?.rev ?? 0) + 1,
      updated: hlc,
    };

    this.tx(() => {
      this.persistTypeTx(rec);
      this.markFileDirtyTx('types');
    });
    this.typesCache.set(key, rec);
    return toTypeView(rec);
  }

  /** 修改类型名称、新增参数、改参数显示名或顺序；不能删参数、不能改 key、不能改已有参数的 kind */
  patchType(key: string, patch: VaultPatchTypeInput): VaultTypeView {
    const existing = this.typesCache.get(key);
    if (!existing || isTypeDeleted(existing)) {
      throw new Error(`类型不存在：${key}`);
    }

    const next = structuredClone(existing);
    let changed = false;
    let hlc: string | null = null;
    const getHlc = () => {
      if (!hlc) hlc = this.clock.tick();
      return hlc;
    };

    if (patch.label !== undefined) {
      const label = patch.label.trim();
      if (!label) throw new Error('类型名称不能为空');
      if (label !== next.label[0]) {
        next.label = [label, getHlc()];
        changed = true;
      }
    }

    const nextOrder = [...(next.order[0] ?? [])];

    if (patch.addParams && patch.addParams.length > 0) {
      for (const raw of patch.addParams) {
        if (!isValidParamKey(raw.key)) {
          throw new Error(`参数 key 格式无效：${raw.key}`);
        }
        if (next.params[raw.key]) {
          throw new Error(`参数 ${raw.key} 已存在，不能修改其 key 或类型`);
        }
        next.params[raw.key] = [normalizeParamDef(raw), getHlc()];
        if (!nextOrder.includes(raw.key)) nextOrder.push(raw.key);
        changed = true;
      }
    }

    if (patch.renameParams) {
      for (const [pk, newLabelRaw] of Object.entries(patch.renameParams)) {
        const entry = next.params[pk];
        if (!entry) throw new Error(`参数不存在：${pk}`);
        const newLabel = newLabelRaw.trim();
        if (!newLabel) throw new Error(`参数 ${pk} 名称不能为空`);
        if (entry[0].label !== newLabel) {
          next.params[pk] = [{ ...entry[0], label: newLabel }, getHlc()];
          changed = true;
        }
      }
    }

    if (patch.order !== undefined) {
      const existingKeys = new Set(Object.keys(next.params));
      const given = new Set(patch.order);
      for (const k of existingKeys) {
        if (!given.has(k)) {
          throw new Error(`不能删除已有参数：${k}`);
        }
      }
      for (const k of patch.order) {
        if (!existingKeys.has(k)) {
          throw new Error(`排序包含未知参数：${k}`);
        }
      }
      if (canonicalJson(patch.order) !== canonicalJson(nextOrder)) {
        next.order = [[...patch.order], getHlc()];
        changed = true;
      }
    } else if (patch.addParams && patch.addParams.length > 0) {
      next.order = [nextOrder, getHlc()];
    }

    if (!changed) return toTypeView(existing);

    const h = getHlc();
    next.rev = existing.rev + 1;
    next.updated = maxHlc(existing.updated, h) ?? h;

    this.tx(() => {
      this.persistTypeTx(next);
      this.markFileDirtyTx('types');
    });
    this.typesCache.set(key, next);
    return toTypeView(next);
  }

  // ───────────── 标签/分组定义（vault_tags）读写 ─────────────

  listTags(opts: { kind?: 'tag' | 'group'; includeDeleted?: boolean } = {}): VaultTagView[] {
    const out: VaultTagView[] = [];
    for (const rec of this.tagsCache.values()) {
      if (!opts.includeDeleted && isTagDeleted(rec)) continue;
      if (opts.kind && rec.kind[0] !== opts.kind) continue;
      out.push(toTagView(rec));
    }
    out.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
    return out;
  }

  getTag(name: string, opts: { includeDeleted?: boolean } = {}): VaultTagView | null {
    const rec = this.tagsCache.get(name);
    if (!rec) return null;
    if (!opts.includeDeleted && isTagDeleted(rec)) return null;
    return toTagView(rec);
  }

  putTag(
    name: string,
    patch: VaultTagPatch,
    opts: VaultPutTagOptions = {},
  ): { tag: VaultTagView; changed: boolean } {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('标签名不能为空');
    const existing = this.tagsCache.get(trimmed) ?? null;

    if (opts.expectedRev !== undefined) {
      if (!existing || existing.rev !== opts.expectedRev) {
        throw new VaultConflictError(existing ? toTagView(existing) : null);
      }
    }

    let hlcUsed: string | null = null;
    const getHlc = () => {
      if (!hlcUsed) {
        hlcUsed = opts.hlcOverride ?? this.clock.tick();
        if (opts.hlcOverride) this.clock.observe(opts.hlcOverride);
      }
      return hlcUsed;
    };

    const segments = splitTagPath(trimmed);
    const defaultLabel = segments[segments.length - 1] || trimmed;
    const defaultParent = segments.length > 1 ? joinTagPath(segments.slice(0, -1)) : null;

    let changed = !existing || isTagDeleted(existing);
    const h0 = existing ? null : getHlc();

    const next: TagInternal = existing
      ? structuredClone(existing)
      : {
          name: trimmed,
          id: [patch.id ?? crypto.randomUUID(), h0!],
          kind: [patch.kind ?? 'tag', h0!],
          label: [patch.label ?? defaultLabel, h0!],
          parent: [patch.parent !== undefined ? patch.parent : (patch.kind === 'group' ? defaultParent : null), h0!],
          color: [patch.color ?? null, h0!],
          sort: [patch.sort ?? 0, h0!],
          del: null,
          rev: opts.initialRev ?? 1,
          updated: h0!,
        };

    if (existing) {
      if (patch.id !== undefined && patch.id !== next.id[0]) {
        next.id = [patch.id, getHlc()];
        changed = true;
      }
      if (patch.kind !== undefined && patch.kind !== next.kind[0]) {
        next.kind = [patch.kind, getHlc()];
        changed = true;
      }
      if (patch.label !== undefined && patch.label !== next.label[0]) {
        next.label = [patch.label, getHlc()];
        changed = true;
      }
      if (patch.parent !== undefined && patch.parent !== next.parent[0]) {
        next.parent = [patch.parent, getHlc()];
        changed = true;
      }
      if (patch.color !== undefined && patch.color !== next.color[0]) {
        next.color = [patch.color, getHlc()];
        changed = true;
      }
      if (patch.sort !== undefined && patch.sort !== next.sort[0]) {
        next.sort = [patch.sort, getHlc()];
        changed = true;
      }

      // 若之前已删除且本次有写入，推进所有字段 HLC 以复活
      if (isTagDeleted(existing) && changed) {
        const h = getHlc();
        next.id = [next.id[0], h];
        next.kind = [next.kind[0], h];
        next.label = [next.label[0], h];
        next.parent = [next.parent[0], h];
        next.color = [next.color[0], h];
        next.sort = [next.sort[0], h];
      }

      if (!changed && !opts.forceBump) {
        return { tag: toTagView(existing), changed: false };
      }

      if (!changed && opts.forceBump) {
        const h = getHlc();
        next.label = [next.label[0], h];
        changed = true;
      }

      next.rev = existing.rev + 1;
      next.updated = tagMaxHlc(next) ?? getHlc();
    }

    this.tx(() => {
      this.persistTagTx(next);
      this.markFileDirtyTx('types');
    });
    this.tagsCache.set(trimmed, next);
    return { tag: toTagView(next), changed: true };
  }

  deleteTag(name: string, opts: { expectedRev?: number; hlcOverride?: string } = {}): VaultTagView {
    const existing = this.tagsCache.get(name) ?? null;
    if (!existing || isTagDeleted(existing)) {
      if (opts.expectedRev !== undefined) {
        throw new VaultConflictError(existing ? toTagView(existing) : null);
      }
      throw new Error(`标签不存在：${name}`);
    }
    if (opts.expectedRev !== undefined && existing.rev !== opts.expectedRev) {
      throw new VaultConflictError(toTagView(existing));
    }

    const delHlc = opts.hlcOverride ?? this.clock.tick();
    if (opts.hlcOverride) this.clock.observe(opts.hlcOverride);
    const next: TagInternal = {
      ...structuredClone(existing),
      del: delHlc,
      rev: existing.rev + 1,
      updated: maxHlc(existing.updated, delHlc) ?? delHlc,
    };

    this.tx(() => {
      this.persistTagTx(next);
      this.markFileDirtyTx('types');
    });
    this.tagsCache.set(name, next);
    return toTagView(next);
  }

  /** 重命名标签（含更新所有携带旧标签的活跃条目，用于 2FA 分组/标签改名） */
  renameTag(
    oldName: string,
    newName: string,
    opts: { expectedRev?: number; label?: string; parent?: string | null; color?: string | null; sort?: number; keepRev?: boolean } = {},
  ): { tag: VaultTagView; updatedItemIds: string[]; affectedShards: number[] } {
    const trimmedNew = newName.trim();
    if (!trimmedNew) throw new Error('新标签名不能为空');
    const existing = this.tagsCache.get(oldName) ?? null;
    if (!existing || isTagDeleted(existing)) {
      throw new Error(`标签不存在：${oldName}`);
    }
    if (opts.expectedRev !== undefined && existing.rev !== opts.expectedRev) {
      throw new VaultConflictError(toTagView(existing));
    }
    if (oldName === trimmedNew) {
      return { tag: toTagView(existing), updatedItemIds: [], affectedShards: [] };
    }
    const collision = this.tagsCache.get(trimmedNew);
    if (collision && !isTagDeleted(collision)) {
      throw new VaultConflictError(toTagView(collision), `目标标签已存在：${trimmedNew}`);
    }

    const hlc = this.clock.tick();
    const segments = splitTagPath(trimmedNew);
    const nextLabel = opts.label ?? segments[segments.length - 1] ?? trimmedNew;
    const nextParent = opts.parent !== undefined
      ? opts.parent
      : existing.kind[0] === 'group'
        ? (segments.length > 1 ? joinTagPath(segments.slice(0, -1)) : null)
        : null;

    const deletedOld: TagInternal = {
      ...structuredClone(existing),
      del: hlc,
      rev: existing.rev + 1,
      updated: maxHlc(existing.updated, hlc) ?? hlc,
    };

    const createdNew: TagInternal = {
      name: trimmedNew,
      id: [existing.id[0], hlc],
      kind: [existing.kind[0], hlc],
      label: [nextLabel, hlc],
      parent: [nextParent, hlc],
      color: [opts.color !== undefined ? opts.color : existing.color[0], hlc],
      sort: [opts.sort !== undefined ? opts.sort : existing.sort[0], hlc],
      del: null,
      rev: opts.keepRev ? existing.rev : Math.max(existing.rev, collision?.rev ?? 0) + 1,
      updated: hlc,
    };

    const updatedItemIds: string[] = [];
    const affectedShardSet = new Set<number>();

    this.tx(() => {
      this.persistTagTx(deletedOld);
      this.persistTagTx(createdNew);
      this.markFileDirtyTx('types');

      for (const item of this.itemsCache.values()) {
        if (item.mergedInto || isItemDeleted(item)) continue;
        if (item.g[oldName]?.[0] !== 1) continue;
        const prevCopy = structuredClone(item);
        const nextItem = structuredClone(item);
        nextItem.g[oldName] = [0, hlc];
        nextItem.g[trimmedNew] = [1, hlc];
        nextItem.rev = item.rev + 1;
        nextItem.updated = maxHlc(item.updated, hlc) ?? hlc;
        this.persistItemTx(nextItem, prevCopy);
        this.markFileDirtyTx(shardFileName(nextItem.shard));
        this.itemsCache.set(nextItem.id, nextItem);
        updatedItemIds.push(nextItem.id);
        affectedShardSet.add(nextItem.shard);
      }
    });

    this.tagsCache.set(oldName, deletedOld);
    this.tagsCache.set(trimmedNew, createdNew);
    return {
      tag: toTagView(createdNew),
      updatedItemIds,
      affectedShards: [...affectedShardSet].sort((a, b) => a - b),
    };
  }

  // ───────────── 条目（vault_items）读写 ─────────────

  /** 列出条目（支持 type / tag / q 过滤；🔒 参数只返回 { has: boolean }） */
  listItems(filter: VaultItemFilter = {}): VaultItemView[] {
    const typeMap = this.typeDefMap();
    const qLower = filter.q?.trim().toLowerCase() ?? '';
    const out: VaultItemView[] = [];

    for (const rec of this.itemsCache.values()) {
      if (!filter.includeDeleted && (rec.mergedInto || isItemDeleted(rec))) continue;
      if (!filter.includeInternal && isInternalVaultItem(rec)) continue;
      const view = this.toItemView(rec);
      if (filter.type && !view.types.includes(filter.type)) continue;
      if (filter.tag && !view.tags.includes(filter.tag)) continue;
      if (filter.source && view.ui.source !== filter.source) continue;
      if (filter.pending !== undefined) {
        const keys = view.ui.pendingSecrets;
        if (filter.pending !== (Array.isArray(keys) && keys.length > 0)) continue;
      }
      if (qLower && !this.matchesQuery(rec, view, qLower, typeMap)) continue;
      out.push(view);
    }
    return out;
  }

  private matchesQuery(rec: ItemInternal, view: VaultItemView, qLower: string, typeMap: Map<string, VaultTypeDef>): boolean {
    if (view.title.toLowerCase().includes(qLower)) return true;
    if (view.note.toLowerCase().includes(qLower)) return true;
    for (const tag of view.tags) {
      if (tag.toLowerCase().includes(qLower)) return true;
    }
    for (const typeKey of view.types) {
      if (typeKey.toLowerCase().includes(qLower)) return true;
      const def = typeMap.get(typeKey);
      if (def?.label.toLowerCase().includes(qLower)) return true;
      if (def?.aliases) {
        for (const alias of def.aliases) {
          if (alias.toLowerCase().includes(qLower)) return true;
        }
      }
    }
    const fields = [view.title, view.note, ...view.tags];
    for (const [pkey, val] of Object.entries(view.params)) {
      if (isParamKeySensitive(pkey, typeMap)) continue;
      if (val && typeof val === 'object' && !Array.isArray(val)) continue;
      if (Array.isArray(val)) {
        for (const item of val) {
          fields.push(String(item ?? ''));
          if (String(item ?? '').toLowerCase().includes(qLower)) return true;
        }
      } else if (val !== undefined && val !== null) {
        fields.push(String(val));
        if (String(val).toLowerCase().includes(qLower)) return true;
      }
    }
    for (const cf of Object.values(view.custom)) {
      if (cf.name.toLowerCase().includes(qLower)) return true;
      if (!cf.sensitive && typeof cf.value === 'string' && cf.value.toLowerCase().includes(qLower)) {
        return true;
      }
    }
    if (!/[a-z]/.test(qLower)) return false;
    // 类型定义也可能改变参数的敏感性，复用前核对可搜索字段。
    let cached = this.phonetics.get(rec);
    if (!cached || cached.fields.length !== fields.length || fields.some((s, i) => s !== cached!.fields[i])) {
      const text = fields.flatMap(field => {
        const parts = pinyin(field, { toneType: 'none', type: 'array' }).filter(s => s.trim());
        return [parts.join(''), parts.map(s => s[0]).join('')];
      }).join('\n').toLowerCase();
      cached = { fields, text };
      this.phonetics.set(rec, cached);
    }
    return cached.text.includes(qLower);
  }

  getItem(id: string, opts: { includeDeleted?: boolean; includeInternal?: boolean } = {}): VaultItemView | null {
    const rec = this.itemsCache.get(id);
    if (!rec) return null;
    if (!opts.includeInternal && isInternalVaultItem(rec)) return null;
    if (!opts.includeDeleted && (rec.mergedInto || isItemDeleted(rec))) return null;
    return this.toItemView(rec);
  }

  getItemShard(id: string): number {
    return this.itemsCache.get(id)?.shard ?? computeItemShard(id, this.shards);
  }

  private readPinOtpConfig(
    itemId: string,
    xMap: Record<string, FieldEntry<CustomFieldValue | null>> | undefined,
    pinId: string,
  ): PinOtpConfig | null {
    const xid = pinOtpCustomKey(pinId);
    const cf = xMap?.[xid]?.[0];
    if (!cf || !cf.sensitive || typeof cf.value !== 'string' || !isSealedValue(cf.value)) {
      return null;
    }
    try {
      const plain = unsealFieldValue(this.key, itemId, xid, cf.value);
      return parseStoredPinOtpConfig(plain);
    } catch {
      return null;
    }
  }

  /** 计算指定条目下动态码固定项的当前 TOTP（不返回种子） */
  getPinOtpCode(itemId: string, pinId: string, nowMs: number = this.nowFn().getTime()): VaultPinOtpCode | null {
    if (!pinId) return null;
    const rec = this.itemsCache.get(itemId);
    if (!rec || rec.mergedInto || isItemDeleted(rec)) return null;
    const rawPin = rec.u?.[`${PIN_UI_PREFIX}${pinId}`]?.[0];
    if (!rawPin || typeof rawPin !== 'object' || Array.isArray(rawPin)) return null;
    const otp = (rawPin as Record<string, unknown>).otp;
    if (!otp || typeof otp !== 'object' || Array.isArray(otp)) return null;
    const config = this.readPinOtpConfig(itemId, rec.x, pinId);
    if (!config) return null;
    const { code, period } = generateTotp(config, nowMs);
    return { code, period };
  }

  private readAccountPassword(
    itemId: string,
    xMap: Record<string, FieldEntry<CustomFieldValue | null>> | undefined,
    rowId: string,
  ): string | null {
    const xid = accountPwCustomKey(rowId);
    const cf = xMap?.[xid]?.[0];
    if (!cf || !cf.sensitive || typeof cf.value !== 'string' || !isSealedValue(cf.value)) {
      return null;
    }
    try {
      return unsealFieldValue(this.key, itemId, xid, cf.value);
    } catch {
      return null;
    }
  }

  private readAccountOtpConfig(
    itemId: string,
    xMap: Record<string, FieldEntry<CustomFieldValue | null>> | undefined,
    rowId: string,
  ): PinOtpConfig | null {
    const xid = accountOtpCustomKey(rowId);
    const cf = xMap?.[xid]?.[0];
    if (!cf || !cf.sensitive || typeof cf.value !== 'string' || !isSealedValue(cf.value)) {
      return null;
    }
    try {
      const plain = unsealFieldValue(this.key, itemId, xid, cf.value);
      return parseStoredPinOtpConfig(plain);
    } catch {
      return null;
    }
  }

  private findPrimaryAccountRow(
    uMap: Record<string, FieldEntry>,
  ): { rowId: string; uiKey: string; value: AccountRowUiView } | null {
    let best: { rowId: string; uiKey: string; value: AccountRowUiView } | null = null;
    for (const [k, entry] of Object.entries(uMap)) {
      if (!k.startsWith(ACCOUNT_UI_PREFIX)) continue;
      const rowId = k.slice(ACCOUNT_UI_PREFIX.length);
      if (!rowId) continue;
      const raw = entry?.[0];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const value = sanitizeAccountUiValue(raw) as AccountRowUiView;
      if (
        !best ||
        value.order < best.value.order ||
        (value.order === best.value.order && rowId.localeCompare(best.rowId) < 0)
      ) {
        best = { rowId, uiKey: k, value };
      }
    }
    return best;
  }

  private readLocalProfileMap(): Record<string, string> {
    const raw = this.getMeta('login_profile_map');
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [lid, prof] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof lid === 'string' && lid.trim() && typeof prof === 'string' && prof.trim()) {
          out[lid.trim()] = prof.trim();
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeLocalProfileMap(map: Record<string, string>): void {
    const cleaned: Record<string, string> = {};
    const seenProfiles = new Set<string>();
    for (const [lid, prof] of Object.entries(map)) {
      const l = lid.trim();
      const p = prof.trim();
      if (!l || !p) continue;
      if (seenProfiles.has(p)) {
        throw new VaultConflictError(null, '本机映射不能让两个逻辑身份指向同一个本机实例');
      }
      seenProfiles.add(p);
      cleaned[l] = p;
    }
    this.setMeta('login_profile_map', JSON.stringify(cleaned));
  }

  private findLogicalIdForLocalProfile(map: Record<string, string>, profile: string): string | null {
    for (const [lid, prof] of Object.entries(map)) {
      if (prof === profile) return lid;
    }
    return null;
  }

  private extractAccountBindingKeys(rec: ItemInternal): Array<{ rowId: string; siteId: string; bindingKey: string }> {
    if (rec.mergedInto || isItemDeleted(rec) || isInternalVaultItem(rec)) return [];
    const groupUrl = pickFirstHttpUrl(rec.p['login.url']?.[0]);
    const out: Array<{ rowId: string; siteId: string; bindingKey: string }> = [];
    let hasAccountRow = false;
    for (const [k, entry] of Object.entries(rec.u ?? {})) {
      if (!k.startsWith(ACCOUNT_UI_PREFIX)) continue;
      const rowId = k.slice(ACCOUNT_UI_PREFIX.length);
      if (!rowId) continue;
      const raw = entry?.[0];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      hasAccountRow = true;
      const row = sanitizeAccountUiValue(raw) as AccountRowUiView;
      const url = (row.url || '').trim() || groupUrl;
      const siteId = normalizeSiteId(url);
      const account = (row.account || '').trim();
      const bindingKey = (row.logicalId || '').trim() || (row.profile || '').trim();
      if (siteId && account && bindingKey) {
        out.push({ rowId, siteId, bindingKey });
      }
    }
    if (!hasAccountRow && rec.t.login?.[0] === 1) {
      const siteId = normalizeSiteId(groupUrl);
      const account = typeof rec.p['login.username']?.[0] === 'string' ? rec.p['login.username'][0].trim() : '';
      const bindingKey = typeof rec.p['login.profile']?.[0] === 'string' ? rec.p['login.profile'][0].trim() : '';
      if (siteId && account && bindingKey) {
        out.push({ rowId: 'primary', siteId, bindingKey });
      }
    }
    return out;
  }

  private assertAccountBindingsUnique(candidate: ItemInternal): void {
    const candidateBindings = this.extractAccountBindingKeys(candidate);
    if (candidateBindings.length === 0) return;

    const seen = new Map<string, string>();
    for (const b of candidateBindings) {
      const composite = `${b.siteId}\0${b.bindingKey}`;
      if (seen.has(composite)) {
        throw new VaultConflictError(null, `同一网站（${b.siteId}）的同一浏览器身份只能绑定一个账号`);
      }
      seen.set(composite, `${candidate.id}:${b.rowId}`);
    }

    for (const other of this.itemsCache.values()) {
      if (other.id === candidate.id) continue;
      for (const b of this.extractAccountBindingKeys(other)) {
        const composite = `${b.siteId}\0${b.bindingKey}`;
        if (seen.has(composite)) {
          throw new VaultConflictError(null, `同一网站（${b.siteId}）的同一浏览器身份已绑定到其他账号`);
        }
      }
    }
  }

  /** 计算指定条目下账号分组单行的当前 TOTP（不返回种子） */
  getAccountOtpCode(itemId: string, rowId: string, nowMs: number = this.nowFn().getTime()): VaultPinOtpCode | null {
    if (!isValidAccountRowId(rowId)) return null;
    const rec = this.itemsCache.get(itemId);
    if (!rec || rec.mergedInto || isItemDeleted(rec)) return null;
    const rawRow = rec.u?.[`${ACCOUNT_UI_PREFIX}${rowId}`]?.[0];
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) return null;
    const config = this.readAccountOtpConfig(itemId, rec.x, rowId);
    if (!config) return null;
    const { code, period } = generateTotp(config, nowMs);
    return { code, period };
  }

  /** 仅限内部入口调用：解封指定账号分组单行的密码，旧单账号未迁移时回退解封 login.password */
  revealAccountPassword(itemId: string, rowId: string): string | null {
    if (!isValidAccountRowId(rowId)) return null;
    const rec = this.itemsCache.get(itemId);
    if (!rec || rec.mergedInto || isItemDeleted(rec)) return null;
    const rawRow = rec.u?.[`${ACCOUNT_UI_PREFIX}${rowId}`]?.[0];
    if (rawRow && typeof rawRow === 'object' && !Array.isArray(rawRow)) {
      return this.readAccountPassword(itemId, rec.x, rowId);
    }
    const hasAnyAccountRow = Object.entries(rec.u ?? {}).some(
      ([k, entry]) => k.startsWith(ACCOUNT_UI_PREFIX) && entry?.[0] && typeof entry[0] === 'object' && !Array.isArray(entry[0]),
    );
    if (!hasAnyAccountRow && rowId === 'primary') {
      return this.revealParam(itemId, 'login.password');
    }
    return null;
  }

  /** 列出所有有效未删除且 sync:true 的备忘固定项 OTP 摘要（不返回种子） */
  listSyncedPinOtps(): VaultPinOtpSummary[] {
    const out: Array<VaultPinOtpSummary & { at: number }> = [];
    for (const rec of this.itemsCache.values()) {
      if (rec.mergedInto || isItemDeleted(rec) || isInternalVaultItem(rec)) continue;
      if (!rec.u) continue;
      const title = typeof rec.f.title?.[0] === 'string' ? rec.f.title[0] : '';
      for (const [k, entry] of Object.entries(rec.u)) {
        if (!k.startsWith(PIN_UI_PREFIX)) continue;
        const pinId = k.slice(PIN_UI_PREFIX.length);
        if (!pinId) continue;
        const rawPin = entry?.[0];
        if (!rawPin || typeof rawPin !== 'object' || Array.isArray(rawPin)) continue;
        const pin = rawPin as Record<string, unknown>;
        const otp = pin.otp;
        if (!otp || typeof otp !== 'object' || Array.isArray(otp)) continue;
        if ((otp as Record<string, unknown>).sync !== true) continue;
        const config = this.readPinOtpConfig(rec.id, rec.x, pinId);
        if (!config) continue;
        out.push({
          itemId: rec.id,
          id: pinId,
          label: typeof pin.label === 'string' ? pin.label : '',
          period: config.period,
          title,
          at: typeof pin.at === 'number' && Number.isFinite(pin.at) ? pin.at : 0,
        });
      }
    }
    out.sort((a, b) =>
      a.itemId.localeCompare(b.itemId) || a.at - b.at || a.id.localeCompare(b.id),
    );
    return out.map(({ itemId, id, label, period, title }) => ({ itemId, id, label, period, title }));
  }

  /**
   * 仅限内部入口调用：解封某条目的单个敏感参数或敏感自定义字段，用完即弃。
   * 对非敏感参数也返回其字符串值（找不到返回 null）。
   */
  revealParam(id: string, key: string): string | null {
    if (isReservedPinOtpKey(key) || isReservedAccountKey(key)) return null;
    const rec = this.itemsCache.get(id);
    if (!rec || rec.mergedInto || isItemDeleted(rec)) return null;
    const pEntry = rec.p[key];
    if (pEntry !== undefined) {
      const val = pEntry[0];
      if (val === null || val === undefined) return null;
      if (typeof val === 'string' && isSealedValue(val)) {
        return unsealFieldValue(this.key, id, key, val);
      }
      return String(val);
    }
    const xEntry = rec.x?.[key];
    if (xEntry?.[0]) {
      const cf = xEntry[0];
      if (!cf.value) return null;
      if (cf.sensitive || isSealedValue(cf.value)) {
        return unsealFieldValue(this.key, id, key, cf.value);
      }
      return cf.value;
    }
    return null;
  }

  /**
   * 写入或更新一条条目：
   * - 敏感参数必须经 opts.secrets 传入，写入前立即用 vf1: 密封；
   * - 支持 expectedRev 乐观锁、hlcOverride、initialRev、local 本机字段。
   */
  putItem(
    id: string,
    patch: VaultItemPatch,
    opts: VaultPutItemOptions = {},
  ): { item: VaultItemView; syncedChanged: boolean; shard: number } {
    if (!id.trim()) throw new Error('条目 id 不能为空');
    const existing = this.itemsCache.get(id) ?? null;

    if (!opts.internal) {
      if (isInternalVaultItemId(id) || (existing && isInternalVaultItem(existing)) || patch.t?.[INTERNAL_TYPE_KEY]) {
        throw new Error('受保护的内部条目不允许直接编辑');
      }
      if (patch.u) {
        for (const k of Object.keys(patch.u)) {
          if (k.startsWith(LOGIN_BIND_UI_PREFIX)) {
            throw new Error(`保留字段 ${k} 不允许直接修改`);
          }
        }
      }
    }

    if (opts.expectedRev !== undefined) {
      if (!existing || existing.rev !== opts.expectedRev) {
        throw new VaultConflictError(existing ? this.toItemView(existing) : null);
      }
    }

    const typeMap = this.typeDefMap();
    const prevCopy: ItemInternal | null = existing ? structuredClone(existing) : null;
    const nextF: Record<string, FieldEntry> = existing ? structuredClone(existing.f) : {};
    const nextT: Record<string, FlagEntry> = existing ? structuredClone(existing.t) : {};
    const nextG: Record<string, FlagEntry> = existing ? structuredClone(existing.g) : {};
    const nextP: Record<string, FieldEntry> = existing ? structuredClone(existing.p) : {};
    const nextX: Record<string, FieldEntry<CustomFieldValue | null>> = existing?.x ? structuredClone(existing.x) : {};
    const nextU: Record<string, FieldEntry> = existing?.u ? structuredClone(existing.u) : {};
    const nextL: Record<string, unknown> = existing?.l ? structuredClone(existing.l) : {};

    let syncedChanged = !existing;
    let hlcUsed: string | null = null;
    const getHlc = () => {
      if (!hlcUsed) {
        hlcUsed = opts.hlcOverride ?? this.clock.tick();
        if (opts.hlcOverride) this.clock.observe(opts.hlcOverride);
      }
      return hlcUsed;
    };

    // 1. 基础字段 f（title / note）
    if (patch.f) {
      for (const [k, v] of Object.entries(patch.f)) {
        if (k !== 'title' && k !== 'note') continue;
        if (v === undefined) continue;
        const prev = nextF[k];
        if (!prev || canonicalJson(prev[0]) !== canonicalJson(v)) {
          nextF[k] = [v, getHlc()];
          syncedChanged = true;
        }
      }
    }

    // 2. 类型集合 t
    if (patch.t) {
      for (const [k, v] of Object.entries(patch.t)) {
        const flag: 0 | 1 = v ? 1 : 0;
        const prev = nextT[k];
        if (!prev || prev[0] !== flag) {
          nextT[k] = [flag, getHlc()];
          syncedChanged = true;
        }
      }
    }

    // 3. 标签集合 g
    if (patch.g) {
      for (const [k, v] of Object.entries(patch.g)) {
        const flag: 0 | 1 = v ? 1 : 0;
        const prev = nextG[k];
        if (!prev || prev[0] !== flag) {
          nextG[k] = [flag, getHlc()];
          syncedChanged = true;
        }
      }
    }

    // 4. 非敏感参数 p
    if (patch.p) {
      for (const [pkey, val] of Object.entries(patch.p)) {
        if (val === undefined) continue;
        if (isParamKeySensitive(pkey, typeMap)) {
          throw new Error(`敏感参数 ${pkey} 必须通过 secrets 通道写入`);
        }
        const prev = nextP[pkey];
        if (!prev || canonicalJson(prev[0]) !== canonicalJson(val)) {
          nextP[pkey] = [structuredClone(val), getHlc()];
          syncedChanged = true;
        }
      }
    }

    // 5. 自定义字段 x
    const consumedSecrets = new Set<string>();
    if (patch.x) {
      for (const [xid, spec] of Object.entries(patch.x)) {
        if (isReservedPinOtpKey(xid) || isReservedAccountKey(xid)) {
          throw new Error(`保留字段 ${xid} 不允许直接修改`);
        }
        if (spec === null) {
          const prev = nextX[xid];
          if (prev && prev[0] !== null) {
            nextX[xid] = [null, getHlc()];
            syncedChanged = true;
          }
          continue;
        }
        const prevVal = nextX[xid]?.[0] ?? null;
        const sensitive = Boolean(spec.sensitive ?? prevVal?.sensitive);
        let storedValue: string;
        if (sensitive) {
          if (opts.secrets && Object.prototype.hasOwnProperty.call(opts.secrets, xid)) {
            consumedSecrets.add(xid);
            const rawSecret = opts.secrets[xid];
            storedValue = rawSecret ? sealFieldValue(this.key, id, xid, rawSecret) : '';
          } else if (prevVal?.sensitive && isSealedValue(prevVal.value)) {
            storedValue = prevVal.value;
          } else if (spec.value !== undefined && spec.value !== '') {
            throw new Error(`敏感自定义字段 ${xid} 必须通过 secrets 通道写入`);
          } else {
            storedValue = '';
          }
        } else {
          storedValue = spec.value ?? prevVal?.value ?? '';
        }
        const nextVal: CustomFieldValue = sensitive
          ? { name: spec.name, value: storedValue, sensitive: true }
          : { name: spec.name, value: storedValue };
        if (!prevVal || canonicalJson(prevVal) !== canonicalJson(nextVal)) {
          nextX[xid] = [nextVal, getHlc()];
          syncedChanged = true;
        }
      }
    }

    // 6. 敏感值通道 opts.secrets（参数或已有敏感自定义字段）
    if (opts.secrets) {
      for (const [skey, plain] of Object.entries(opts.secrets)) {
        if (consumedSecrets.has(skey)) continue;
        if (plain === undefined) continue;
        if (isReservedPinOtpKey(skey) || isReservedAccountKey(skey)) {
          throw new Error(`保留字段 ${skey} 不允许直接修改`);
        }

        // 若是已有自定义字段
        if (nextX[skey]?.[0]) {
          const prevCf = nextX[skey]![0]!;
          const sealed = plain ? sealFieldValue(this.key, id, skey, plain) : '';
          nextX[skey] = [{ name: prevCf.name, value: sealed, sensitive: true }, getHlc()];
          syncedChanged = true;
          continue;
        }

        // 参数键
        if (plain === null || plain === '') {
          const prev = nextP[skey];
          if (!prev || prev[0] !== null) {
            nextP[skey] = [null, getHlc()];
            syncedChanged = true;
          }
        } else {
          const normalized = skey === 'otp.seed' ? normalizeOtpSeed(plain) : plain;
          // 如果与已有解封明文相同则跳过，避免无意义重密封与写历史
          let unchanged = false;
          const prev = nextP[skey];
          if (prev && typeof prev[0] === 'string' && isSealedValue(prev[0])) {
            try {
              if (unsealFieldValue(this.key, id, skey, prev[0]) === normalized) {
                unchanged = true;
              }
            } catch {
              // 原值损坏则重密封覆盖
            }
          }
          if (!unchanged) {
            nextP[skey] = [sealFieldValue(this.key, id, skey, normalized), getHlc()];
            syncedChanged = true;
          }
        }
      }
    }

    const invalidateRowLocal = (rowId: string) => {
      const loginLocal = nextL[LOGIN_LOCAL_KEY];
      if (loginLocal && typeof loginLocal === 'object' && !Array.isArray(loginLocal)) {
        const map = loginLocal as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(map, rowId)) {
          delete map[rowId];
          if (Object.keys(map).length === 0) delete nextL[LOGIN_LOCAL_KEY];
        }
      }
    };

    const prevLoginUrl = pickFirstHttpUrl(existing?.p['login.url']?.[0]);
    const prevLoginUser = typeof existing?.p['login.username']?.[0] === 'string' ? existing.p['login.username'][0] : '';
    const prevLoginProfile = typeof existing?.p['login.profile']?.[0] === 'string' ? existing.p['login.profile'][0] : '';

    // 7. 界面字段 u
    let accountRowsTouched = false;
    let localProfileMap: Record<string, string> | null = null;
    let profileMapDirty = false;
    const ensureLocalProfileMap = (): Record<string, string> => {
      if (!localProfileMap) localProfileMap = this.readLocalProfileMap();
      return localProfileMap;
    };
    if (patch.u) {
      const { source, pendingSecrets } = patch.u;
      if (source != null && source !== 'session' && source !== 'manual' && source !== 'photo') {
        throw new Error('条目来源无效');
      }
      if (pendingSecrets != null && (!Array.isArray(pendingSecrets)
        || pendingSecrets.some(k => typeof k !== 'string' || !isParamKeySensitive(k, typeMap)))) {
        throw new Error('待填字段只能包含敏感参数键');
      }
      for (const [k, v] of Object.entries(patch.u)) {
        if (v === undefined) continue;
        let nextUiVal: unknown = v;
        if (k.startsWith(ACCOUNT_UI_PREFIX)) {
          accountRowsTouched = true;
          const rowId = k.slice(ACCOUNT_UI_PREFIX.length);
          if (!isValidAccountRowId(rowId)) throw new Error('账号条目 id 无效');
          const pwXid = accountPwCustomKey(rowId);
          const otpXid = accountOtpCustomKey(rowId);
          if (v === null) {
            const prevPw = nextX[pwXid];
            if (prevPw && prevPw[0] !== null) {
              nextX[pwXid] = [null, getHlc()];
              syncedChanged = true;
            }
            const prevOtp = nextX[otpXid];
            if (prevOtp && prevOtp[0] !== null) {
              nextX[otpXid] = [null, getHlc()];
              syncedChanged = true;
            }
          } else {
            const parsed = parseAccountRowPatch(v);
            const existingPw = this.readAccountPassword(id, nextX, rowId);
            let hasPassword = false;
            if (parsed.password === null) {
              const prevPw = nextX[pwXid];
              if (prevPw && prevPw[0] !== null) {
                nextX[pwXid] = [null, getHlc()];
                syncedChanged = true;
              }
              hasPassword = false;
            } else if (typeof parsed.password === 'string' && parsed.password.length > 0) {
              if (existingPw !== parsed.password) {
                nextX[pwXid] = [
                  { name: rowId, value: sealFieldValue(this.key, id, pwXid, parsed.password), sensitive: true },
                  getHlc(),
                ];
                syncedChanged = true;
              }
              hasPassword = true;
            } else if (existingPw !== null && existingPw.length > 0) {
              hasPassword = true;
            } else if (parsed.inheritLegacyPassword) {
              const legacySealed = nextP['login.password']?.[0];
              if (typeof legacySealed === 'string' && isSealedValue(legacySealed)) {
                try {
                  const legacyPlain = unsealFieldValue(this.key, id, 'login.password', legacySealed);
                  if (legacyPlain.length > 0) {
                    nextX[pwXid] = [
                      { name: rowId, value: sealFieldValue(this.key, id, pwXid, legacyPlain), sensitive: true },
                      getHlc(),
                    ];
                    syncedChanged = true;
                    hasPassword = true;
                  }
                } catch {
                  // 旧密码无法解封时不中断写入
                }
              }
            }

            const existingOtp = this.readAccountOtpConfig(id, nextX, rowId);
            let activeOtp: PinOtpConfig | null = null;
            if (parsed.otp === null) {
              const prevOtp = nextX[otpXid];
              if (prevOtp && prevOtp[0] !== null) {
                nextX[otpXid] = [null, getHlc()];
                syncedChanged = true;
              }
              activeOtp = null;
            } else if (typeof parsed.otp === 'string' && parsed.otp.trim().length > 0) {
              const config = parsePinOtpInput(parsed.otp);
              if (!existingOtp || canonicalJson(existingOtp) !== canonicalJson(config)) {
                nextX[otpXid] = [
                  { name: rowId, value: sealFieldValue(this.key, id, otpXid, JSON.stringify(config)), sensitive: true },
                  getHlc(),
                ];
                syncedChanged = true;
              }
              activeOtp = config;
            } else {
              activeOtp = existingOtp;
            }

            const prevRowRaw = existing?.u?.[k]?.[0];
            const prevRow =
              prevRowRaw && typeof prevRowRaw === 'object' && !Array.isArray(prevRowRaw)
                ? (sanitizeAccountUiValue(prevRowRaw) as AccountRowUiView)
                : null;
            const prevLogicalId = (prevRow?.logicalId ?? '').trim();
            let nextLogicalId = prevLogicalId;
            let bindingChanged = false;
            let storedProfile = parsed.profile;

            if (!opts.internal) {
              const map = ensureLocalProfileMap();
              const prevEffectiveProfile = prevLogicalId
                ? (map[prevLogicalId] ?? '')
                : (prevRow?.profile ?? '').trim();
              const reqProfile = parsed.profile.trim();

              if (parsed.logicalId !== undefined) {
                nextLogicalId = parsed.logicalId.trim();
                bindingChanged = nextLogicalId !== prevLogicalId;
                if (nextLogicalId && reqProfile && map[nextLogicalId] !== reqProfile) {
                  const existingOwner = this.findLogicalIdForLocalProfile(map, reqProfile);
                  if (existingOwner && existingOwner !== nextLogicalId) {
                    throw new VaultConflictError(null, '本机映射不能让两个逻辑身份指向同一个本机实例');
                  }
                  map[nextLogicalId] = reqProfile;
                  profileMapDirty = true;
                }
              } else if (prevRow && prevLogicalId && reqProfile === prevEffectiveProfile) {
                // 排序/别名/跨机未映射回传：保持原共享逻辑身份，不重绑也不解绑
                nextLogicalId = prevLogicalId;
                bindingChanged = false;
              } else if (!reqProfile) {
                nextLogicalId = '';
                bindingChanged = prevLogicalId !== '';
              } else {
                const existingLid = this.findLogicalIdForLocalProfile(map, reqProfile);
                nextLogicalId = existingLid ?? crypto.randomUUID();
                if (map[nextLogicalId] !== reqProfile) {
                  map[nextLogicalId] = reqProfile;
                  profileMapDirty = true;
                }
                bindingChanged = nextLogicalId !== prevLogicalId;
              }
              // 共享字段永不写入本机浏览器实例名，避免跨机按名称误配对
              storedProfile = '';
            } else {
              nextLogicalId =
                parsed.logicalId !== undefined ? parsed.logicalId : (prevRow?.logicalId ?? '');
              bindingChanged = nextLogicalId !== prevLogicalId;
            }

            const nextPaused =
              parsed.paused !== undefined ? parsed.paused : Boolean(prevRow?.paused);
            const nextVerifiedId =
              parsed.verifiedId !== undefined ? parsed.verifiedId : (prevRow?.verifiedId ?? '');
            const identityChanged =
              !prevRow ||
              prevRow.account !== parsed.account ||
              prevRow.url !== parsed.url ||
              (opts.internal ? prevRow.profile !== parsed.profile : bindingChanged) ||
              prevLogicalId !== nextLogicalId ||
              (prevRow.verifiedId ?? '') !== nextVerifiedId;
            const nextRevision =
              parsed.revision !== undefined
                ? parsed.revision
                : identityChanged
                  ? getHlc()
                  : (prevRow?.revision ?? getHlc());
            if (identityChanged) {
              invalidateRowLocal(rowId);
            }

            if (!opts.internal && (bindingChanged || (!prevRow && nextLogicalId))) {
              const claimPrefix = `${LOGIN_BIND_UI_PREFIX}${rowId}.`;
              for (const uk of Object.keys(nextU)) {
                if (uk.startsWith(claimPrefix) && nextU[uk]?.[0] !== null) {
                  nextU[uk] = [null, getHlc()];
                  syncedChanged = true;
                }
              }
              if (nextLogicalId) {
                nextU[`${claimPrefix}${this.deviceId}`] = [
                  {
                    logicalId: nextLogicalId,
                    revision: nextRevision,
                    deviceId: this.deviceId,
                    at: this.nowFn().getTime(),
                  },
                  getHlc(),
                ];
                syncedChanged = true;
              }
            }

            const preservedExtra: Record<string, unknown> = {};
            const KNOWN_ROW_KEYS = new Set([
              'alias', 'account', 'url', 'profile', 'fields', 'order',
              'hasPassword', 'hasOtp', 'otpPeriod', 'logicalId', 'revision', 'paused', 'verifiedId',
            ]);
            if (prevRow) {
              for (const [ek, ev] of Object.entries(prevRow)) {
                if (!KNOWN_ROW_KEYS.has(ek) && ev !== undefined) preservedExtra[ek] = structuredClone(ev);
              }
            }
            if (parsed.extra) {
              for (const [ek, ev] of Object.entries(parsed.extra)) {
                if (!KNOWN_ROW_KEYS.has(ek) && ev !== undefined) preservedExtra[ek] = structuredClone(ev);
              }
            }

            nextUiVal = {
              ...preservedExtra,
              alias: parsed.alias,
              account: parsed.account,
              url: parsed.url,
              profile: storedProfile,
              fields: parsed.fields,
              order: parsed.order,
              hasPassword,
              hasOtp: Boolean(activeOtp),
              ...(activeOtp ? { otpPeriod: activeOtp.period } : {}),
              ...(nextLogicalId ? { logicalId: nextLogicalId } : {}),
              ...(nextRevision ? { revision: nextRevision } : {}),
              ...(nextPaused ? { paused: true } : {}),
              ...(nextVerifiedId ? { verifiedId: nextVerifiedId } : {}),
            };
          }
        } else if (k.startsWith(PIN_UI_PREFIX)) {
          const pinId = k.slice(PIN_UI_PREFIX.length);
          if (!pinId) throw new Error('固定片段格式无效');
          const xid = pinOtpCustomKey(pinId);
          if (v === null) {
            const prevX = nextX[xid];
            if (prevX && prevX[0] !== null) {
              nextX[xid] = [null, getHlc()];
              syncedChanged = true;
            }
          } else {
            if (typeof v !== 'object' || Array.isArray(v)) {
              throw new Error('固定片段格式无效');
            }
            const pin = v as Record<string, unknown>;
            if (
              typeof pin.label !== 'string' || pin.label.length > 80 ||
              typeof pin.text !== 'string' || pin.text.length > 8192 ||
              typeof pin.at !== 'number' || !Number.isFinite(pin.at)
            ) {
              throw new Error('固定片段格式无效');
            }
            if (pin.otp !== undefined) {
              if (
                pin.text !== '' ||
                !pin.otp || typeof pin.otp !== 'object' || Array.isArray(pin.otp)
              ) {
                throw new Error('固定片段格式无效');
              }
              const otpObj = pin.otp as Record<string, unknown>;
              if (typeof otpObj.sync !== 'boolean') {
                throw new Error('固定片段格式无效');
              }
              let config: PinOtpConfig;
              const existingConfig = this.readPinOtpConfig(id, nextX, pinId);
              if (otpObj.input !== undefined) {
                config = parsePinOtpInput(otpObj.input);
                if (!existingConfig || canonicalJson(existingConfig) !== canonicalJson(config)) {
                  nextX[xid] = [
                    { name: pinId, value: sealFieldValue(this.key, id, xid, JSON.stringify(config)), sensitive: true },
                    getHlc(),
                  ];
                  syncedChanged = true;
                }
              } else {
                if (!existingConfig) {
                  throw new Error('缺少动态码密钥');
                }
                config = existingConfig;
              }
              nextUiVal = {
                label: pin.label,
                text: '',
                at: pin.at,
                otp: {
                  sync: otpObj.sync,
                  period: config.period,
                },
              };
            } else {
              const prevX = nextX[xid];
              if (prevX && prevX[0] !== null) {
                nextX[xid] = [null, getHlc()];
                syncedChanged = true;
              }
              nextUiVal = {
                label: pin.label,
                text: pin.text,
                at: pin.at,
              };
            }
          }
        }
        const prev = nextU[k];
        if (!prev || canonicalJson(prev[0]) !== canonicalJson(nextUiVal)) {
          nextU[k] = [structuredClone(nextUiVal), getHlc()];
          syncedChanged = true;
        }
      }
    }

    // 主账号行与旧 login.* 字段双向同步
    const primaryAccount = this.findPrimaryAccountRow(nextU);
    if (accountRowsTouched) {
      if (primaryAccount && !(opts.secrets && Object.prototype.hasOwnProperty.call(opts.secrets, 'login.password'))) {
        const primaryPw = this.readAccountPassword(id, nextX, primaryAccount.rowId);
        const prevLoginPw = nextP['login.password'];
        if (primaryPw !== null && primaryPw.length > 0) {
          let same = false;
          if (prevLoginPw && typeof prevLoginPw[0] === 'string' && isSealedValue(prevLoginPw[0])) {
            try {
              same = unsealFieldValue(this.key, id, 'login.password', prevLoginPw[0]) === primaryPw;
            } catch {
              same = false;
            }
          }
          if (!same) {
            nextP['login.password'] = [sealFieldValue(this.key, id, 'login.password', primaryPw), getHlc()];
            syncedChanged = true;
          }
        } else if (prevLoginPw && prevLoginPw[0] !== null) {
          nextP['login.password'] = [null, getHlc()];
          syncedChanged = true;
        }
      }
    } else if (primaryAccount) {
      const nextPrimary: AccountRowUiView = structuredClone(primaryAccount.value);
      let primaryChanged = false;
      if (patch.p && Object.prototype.hasOwnProperty.call(patch.p, 'login.username')) {
        const uVal = typeof nextP['login.username']?.[0] === 'string' ? nextP['login.username'][0] : '';
        if (nextPrimary.account !== uVal) {
          nextPrimary.account = uVal;
          primaryChanged = true;
        }
      }
      if (patch.p && Object.prototype.hasOwnProperty.call(patch.p, 'login.profile')) {
        const pVal = typeof nextP['login.profile']?.[0] === 'string' ? nextP['login.profile'][0].trim() : '';
        if (!opts.internal) {
          const map = ensureLocalProfileMap();
          const prevLid = (nextPrimary.logicalId ?? '').trim();
          const prevEff = prevLid ? (map[prevLid] ?? '') : (nextPrimary.profile ?? '').trim();
          if (pVal !== prevEff) {
            if (!pVal) {
              delete nextPrimary.logicalId;
            } else {
              const lid = this.findLogicalIdForLocalProfile(map, pVal) ?? crypto.randomUUID();
              if (map[lid] !== pVal) {
                map[lid] = pVal;
                profileMapDirty = true;
              }
              nextPrimary.logicalId = lid;
            }
            nextPrimary.profile = '';
            primaryChanged = true;
          }
        } else if (nextPrimary.profile !== pVal) {
          nextPrimary.profile = pVal;
          primaryChanged = true;
        }
      }
      if (opts.secrets && Object.prototype.hasOwnProperty.call(opts.secrets, 'login.password')) {
        const newPw = opts.secrets['login.password'];
        const pwXid = accountPwCustomKey(primaryAccount.rowId);
        if (newPw === null || newPw === '') {
          const prevPw = nextX[pwXid];
          if (prevPw && prevPw[0] !== null) {
            nextX[pwXid] = [null, getHlc()];
            syncedChanged = true;
          }
          if (nextPrimary.hasPassword) {
            nextPrimary.hasPassword = false;
            primaryChanged = true;
          }
        } else if (typeof newPw === 'string') {
          if (this.readAccountPassword(id, nextX, primaryAccount.rowId) !== newPw) {
            nextX[pwXid] = [
              { name: primaryAccount.rowId, value: sealFieldValue(this.key, id, pwXid, newPw), sensitive: true },
              getHlc(),
            ];
            syncedChanged = true;
          }
          if (!nextPrimary.hasPassword) {
            nextPrimary.hasPassword = true;
            primaryChanged = true;
          }
        }
      }
      if (primaryChanged) {
        if (
          (patch.p && Object.prototype.hasOwnProperty.call(patch.p, 'login.username')) ||
          (patch.p && Object.prototype.hasOwnProperty.call(patch.p, 'login.profile'))
        ) {
          nextPrimary.revision = getHlc();
          invalidateRowLocal(primaryAccount.rowId);
        }
        nextU[primaryAccount.uiKey] = [nextPrimary, getHlc()];
        syncedChanged = true;
      }
    }

    // 组级 login.url / 旧单账号字段变化时同步作废受影响行的本机结论与修订
    const nextLoginUrl = pickFirstHttpUrl(nextP['login.url']?.[0]);
    const nextLoginUser = typeof nextP['login.username']?.[0] === 'string' ? nextP['login.username'][0] : '';
    const nextLoginProfile = typeof nextP['login.profile']?.[0] === 'string' ? nextP['login.profile'][0] : '';
    if (nextLoginUrl !== prevLoginUrl) {
      for (const [k, entry] of Object.entries(nextU)) {
        if (!k.startsWith(ACCOUNT_UI_PREFIX)) continue;
        const rowId = k.slice(ACCOUNT_UI_PREFIX.length);
        const raw = entry?.[0];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const row = raw as AccountRowUiView;
        if (!row.url) {
          nextU[k] = [{ ...row, revision: getHlc() }, getHlc()];
          invalidateRowLocal(rowId);
          syncedChanged = true;
        }
      }
    }
    if (!primaryAccount && (nextLoginUrl !== prevLoginUrl || nextLoginUser !== prevLoginUser || nextLoginProfile !== prevLoginProfile)) {
      const revHlc = getHlc();
      nextU['loginRev.primary'] = [revHlc, revHlc];
      invalidateRowLocal('primary');
      syncedChanged = true;
    }

    const pending = nextU.pendingSecrets?.[0];
    const secrets = opts.secrets;
    if (secrets && Array.isArray(pending)) {
      const written = new Set(Object.keys(secrets).filter(k => secrets[k] && !nextX[k]?.[0]));
      const remaining = pending.filter(k => !written.has(k));
      if (remaining.length !== pending.length) {
        nextU.pendingSecrets = [remaining, getHlc()];
        syncedChanged = true;
      }
    }

    // 8. 本机字段 l（不标脏、不写历史）
    if (opts.local) {
      for (const [k, v] of Object.entries(opts.local)) {
        if (v === undefined) delete nextL[k];
        else nextL[k] = structuredClone(v);
      }
    }

    // 如果之前已删除且本次有同步字段变更，推进全部内容 HLC 使条目复活
    if (existing && isItemDeleted(existing) && syncedChanged) {
      const h = getHlc();
      const bump = <T,>(m: Record<string, FieldEntry<T>>) => {
        for (const k of Object.keys(m)) {
          if (m[k] && m[k]![1] < h) m[k] = [m[k]![0], h];
        }
      };
      bump(nextF);
      bump(nextT);
      bump(nextG);
      bump(nextP);
      bump(nextX);
      bump(nextU);
    }

    const shard = existing?.shard ?? computeItemShard(id, this.shards);
    const updated = itemMaxHlc({
      f: nextF,
      t: nextT,
      g: nextG,
      p: nextP,
      x: nextX,
      u: nextU,
      del: existing?.del ?? null,
    }) ?? getHlc();

    const nextRec: ItemInternal = {
      id,
      f: nextF,
      t: nextT,
      g: nextG,
      p: nextP,
      ...(Object.keys(nextX).length > 0 ? { x: nextX } : {}),
      ...(Object.keys(nextU).length > 0 ? { u: nextU } : {}),
      ...(existing?.c ? { c: structuredClone(existing.c) } : {}),
      ...(Object.keys(nextL).length > 0 ? { l: nextL } : {}),
      del: existing?.del ?? null,
      mergedInto: null,
      nk: null,
      shard,
      rev: existing ? (opts.keepRev ? existing.rev : existing.rev + 1) : (opts.initialRev ?? 1),
      updated,
    };
    nextRec.nk = this.computeNkColumn(nextRec);

    if (!opts.internal && !isInternalVaultItem(nextRec) && !nextRec.mergedInto && !isItemDeleted(nextRec)) {
      this.assertAccountBindingsUnique(nextRec);
    }

    this.tx(() => {
      if (profileMapDirty && localProfileMap) {
        this.writeLocalProfileMap(localProfileMap);
      }
      this.persistItemTx(nextRec, syncedChanged ? prevCopy : null);
      if (syncedChanged) this.markFileDirtyTx(shardFileName(shard));
    });
    this.itemsCache.set(id, nextRec);

    return { item: this.toItemView(nextRec), syncedChanged, shard };
  }

  /** 软删除条目（打墓碑进入回收站） */
  deleteItem(id: string, opts: { expectedRev?: number; hlcOverride?: string } = {}): { item: VaultItemView; shard: number } {
    const existing = this.itemsCache.get(id) ?? null;
    if (!existing || existing.mergedInto || isItemDeleted(existing)) {
      if (opts.expectedRev !== undefined) {
        throw new VaultConflictError(existing ? this.toItemView(existing) : null);
      }
      throw new Error(`条目不存在：${id}`);
    }
    if (opts.expectedRev !== undefined && existing.rev !== opts.expectedRev) {
      throw new VaultConflictError(this.toItemView(existing));
    }

    const prevCopy = structuredClone(existing);
    const delHlc = opts.hlcOverride ?? this.clock.tick();
    if (opts.hlcOverride) this.clock.observe(opts.hlcOverride);
    const nextRec: ItemInternal = {
      ...structuredClone(existing),
      del: delHlc,
      nk: null,
      rev: existing.rev + 1,
      updated: maxHlc(existing.updated, delHlc) ?? delHlc,
    };

    this.tx(() => {
      this.persistItemTx(nextRec, prevCopy);
      this.markFileDirtyTx(shardFileName(nextRec.shard));
    });
    this.itemsCache.set(id, nextRec);

    return { item: this.toItemView(nextRec), shard: nextRec.shard };
  }

  /** 从回收站恢复条目：用新 HLC 重写全部内容字段 */
  restoreItem(id: string): { item: VaultItemView; shard: number } {
    const existing = this.itemsCache.get(id) ?? null;
    if (!existing || !isItemDeleted(existing)) {
      throw new Error(`回收站中未找到条目：${id}`);
    }
    const hasContent =
      Object.keys(existing.f).length > 0 ||
      Object.keys(existing.t).length > 0 ||
      Object.keys(existing.p).length > 0;
    if (existing.mergedInto || !hasContent) {
      throw new Error('该条目已过期清理或已去重合并，无法恢复');
    }

    const prevCopy = structuredClone(existing);
    const hlc = this.clock.tick();
    const rewrite = <T,>(m?: Record<string, FieldEntry<T>>): Record<string, FieldEntry<T>> => {
      const out: Record<string, FieldEntry<T>> = {};
      if (!m) return out;
      for (const [k, e] of Object.entries(m)) {
        if (e) out[k] = [structuredClone(e[0]), hlc];
      }
      return out;
    };

    const nextX = rewrite(existing.x);
    const nextU = rewrite(existing.u);
    const nextRec: ItemInternal = {
      ...structuredClone(existing),
      f: rewrite(existing.f),
      t: rewrite(existing.t),
      g: rewrite(existing.g),
      p: rewrite(existing.p),
      ...(Object.keys(nextX).length > 0 ? { x: nextX } : {}),
      ...(Object.keys(nextU).length > 0 ? { u: nextU } : {}),
      nk: null,
      rev: existing.rev + 1,
      updated: maxHlc(existing.updated, hlc) ?? hlc,
    };
    nextRec.nk = this.computeNkColumn(nextRec);

    this.tx(() => {
      this.persistItemTx(nextRec, prevCopy);
      this.markFileDirtyTx(shardFileName(nextRec.shard));
    });
    this.itemsCache.set(id, nextRec);

    return { item: this.toItemView(nextRec), shard: nextRec.shard };
  }

  recordUsage(id: string, delta: number, at = Date.now()): VaultItemView {
    const existing = this.itemsCache.get(id);
    if (!existing || existing.mergedInto || isItemDeleted(existing)) {
      throw new Error(`条目不存在：${id}`);
    }
    if (!Number.isSafeInteger(delta) || delta < 1) throw new Error('使用次数无效');
    const next = structuredClone(existing);
    const uses = (next.c ??= {}).uses ??= {};
    uses[this.deviceId] = (uses[this.deviceId] ?? 0) + delta;
    (next.u ??= {}).lastUsedAt = [at, this.clock.tick()];
    this.tx(() => {
      this.persistItemTx(next, null);
      this.markFileDirtyTx(shardFileName(next.shard));
    });
    this.itemsCache.set(id, next);
    return this.toItemView(next);
  }

  /** 增加使用计数器（c.uses[deviceId] += delta） */
  incrementCounter(id: string, delta = 1, opts: { keepRev?: boolean } = {}): { item: VaultItemView; shard: number } {
    const existing = this.itemsCache.get(id);
    if (!existing || existing.mergedInto || isItemDeleted(existing)) {
      throw new Error(`条目不存在：${id}`);
    }
    const inc = Math.max(0, Math.floor(delta));
    if (inc === 0) return { item: this.toItemView(existing), shard: existing.shard };

    const prevCopy = structuredClone(existing);
    const nextC = existing.c ? structuredClone(existing.c) : {};
    const bucket = nextC.uses ?? {};
    bucket[this.deviceId] = (bucket[this.deviceId] ?? 0) + inc;
    nextC.uses = bucket;

    const nextRec: ItemInternal = {
      ...structuredClone(existing),
      c: nextC,
      rev: opts.keepRev ? existing.rev : existing.rev + 1,
    };

    this.tx(() => {
      this.persistItemTx(nextRec, prevCopy);
      this.markFileDirtyTx(shardFileName(nextRec.shard));
    });
    this.itemsCache.set(id, nextRec);

    return { item: this.toItemView(nextRec), shard: nextRec.shard };
  }

  // ───────────── 导出与远端合并 ─────────────

  exportTypesFile(): { types: VaultWireType[]; tags: VaultWireTag[] } {
    const types = [...this.typesCache.values()]
      .map(toWireType)
      .sort((a, b) => a.key.localeCompare(b.key));
    const tags = [...this.tagsCache.values()]
      .map(toWireTag)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { types, tags };
  }

  exportTypesByKeys(typeKeys: readonly string[], tagNames: readonly string[]): { types: VaultWireType[]; tags: VaultWireTag[] } {
    const types: VaultWireType[] = [];
    for (const k of typeKeys) {
      const rec = this.typesCache.get(k);
      if (rec) types.push(toWireType(rec));
    }
    const tags: VaultWireTag[] = [];
    for (const n of tagNames) {
      const rec = this.tagsCache.get(n);
      if (rec) tags.push(toWireTag(rec));
    }
    return { types, tags };
  }

  exportShardItems(shard: number): VaultWireItem[] {
    const out: VaultWireItem[] = [];
    for (const rec of this.itemsCache.values()) {
      if (rec.shard === shard) out.push(toWireItem(rec));
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  exportItemsByIds(ids: readonly string[]): VaultWireItem[] {
    const out: VaultWireItem[] = [];
    for (const id of ids) {
      const rec = this.itemsCache.get(id);
      if (rec) out.push(toWireItem(rec));
    }
    return out;
  }

  /** 返回当前非空分片号列表（升序） */
  nonEmptyShards(): number[] {
    const set = new Set<number>();
    for (const rec of this.itemsCache.values()) {
      set.add(rec.shard);
    }
    return [...set].sort((a, b) => a - b);
  }

  /** 将远端/对端的 types 与 tags 合并进本地 */
  applyRemoteTypesAndTags(
    remoteTypes: readonly VaultWireType[],
    remoteTags: readonly VaultWireTag[],
  ): {
    mergedTypes: VaultWireType[];
    mergedTags: VaultWireTag[];
    changedTypeKeys: string[];
    changedTagNames: string[];
  } {
    for (const t of remoteTypes) {
      const m = typeMaxHlc(t);
      if (m) this.clock.observe(m);
    }
    for (const tag of remoteTags) {
      const m = tagMaxHlc(tag);
      if (m) this.clock.observe(m);
    }

    const localTypes = [...this.typesCache.values()].map(toWireType);
    const localTags = [...this.tagsCache.values()].map(toWireTag);
    const mergedTypes = mergeTypes(localTypes, remoteTypes);
    const mergedTags = mergeTags(localTags, remoteTags);

    const changedTypeKeys: string[] = [];
    const changedTagNames: string[] = [];

    this.tx(() => {
      for (const wire of mergedTypes) {
        const existing = this.typesCache.get(wire.key) ?? null;
        if (existing && wireTypesEqual(toWireType(existing), wire)) continue;
        changedTypeKeys.push(wire.key);
        const next: TypeInternal = {
          ...cloneWireType(wire),
          builtin: Boolean(wire.builtin || existing?.builtin || BUILTIN_TYPE_MAP.has(wire.key)),
          rev: (existing?.rev ?? 0) + 1,
          updated: typeMaxHlc(wire) ?? existing?.updated ?? '',
        };
        this.persistTypeTx(next);
        this.typesCache.set(wire.key, next);
      }

      for (const wire of mergedTags) {
        const existing = this.tagsCache.get(wire.name) ?? null;
        if (existing && wireTagsEqual(toWireTag(existing), wire)) continue;
        changedTagNames.push(wire.name);
        const next: TagInternal = {
          ...cloneWireTag(wire),
          rev: (existing?.rev ?? 0) + 1,
          updated: tagMaxHlc(wire) ?? existing?.updated ?? '',
        };
        this.persistTagTx(next);
        this.tagsCache.set(wire.name, next);
      }
    });

    // 确保内置类型始终保有最新参数并集
    this.ensureBuiltinTypes();

    return {
      mergedTypes: this.exportTypesFile().types,
      mergedTags: this.exportTypesFile().tags,
      changedTypeKeys,
      changedTagNames,
    };
  }

  /**
   * 将远端/对端的条目集合与本地全量条目合并（含跨分片自然键去重）：
   * 保留本机字段 l，发生变化的条目写 history 并递增 rev。
   */
  applyRemoteItems(
    remoteItems: readonly VaultWireItem[],
    opts: { markDirtyIfLocalDiffers?: boolean } = {},
  ): { changedIds: string[]; affectedShards: number[] } {
    for (const r of remoteItems) {
      const m = itemMaxHlc(r);
      if (m) this.clock.observe(m);
    }

    const localAll = [...this.itemsCache.values()].map(toWireItem);
    const mergedAll = mergeItems(localAll, remoteItems, {
      getNaturalKeys: (item) => this.computeNaturalKeysForWire(item),
      resealSecret: this.resealForMerge,
    });

    const changedIds: string[] = [];
    const affectedShardSet = new Set<number>();

    this.tx(() => {
      for (const wire of mergedAll) {
        const existing = this.itemsCache.get(wire.id) ?? null;
        const prev = existing && toWireItem(existing);
        if (prev && wireItemsEqual(prev, wire)) continue;
        const content = withoutUsage(wire);
        const usageOnly = prev && wireItemsEqual(withoutUsage(prev), content);
        changedIds.push(wire.id);
        const shard = existing?.shard ?? computeItemShard(wire.id, this.shards);
        affectedShardSet.add(shard);
        const nextRec: ItemInternal = {
          ...cloneWireItem(wire),
          ...(existing?.l ? { l: structuredClone(existing.l) } : {}),
          nk: null,
          shard,
          rev: usageOnly && existing ? existing.rev : (existing?.rev ?? 0) + 1,
          updated: itemMaxHlc(content) ?? existing?.updated ?? '',
        };
        nextRec.nk = this.computeNkColumn(nextRec);
        this.persistItemTx(nextRec, existing && !usageOnly ? structuredClone(existing) : null);
        this.itemsCache.set(wire.id, nextRec);
        if (opts.markDirtyIfLocalDiffers) {
          this.markFileDirtyTx(shardFileName(shard));
        }
      }
    });

    return {
      changedIds,
      affectedShards: [...affectedShardSet].sort((a, b) => a - b),
    };
  }

  /** 对本地全部活跃条目执行一次自然键去重（如批量迁移完成后调用） */
  dedupeLocalItems(): { changedIds: string[]; affectedShards: number[] } {
    return this.applyRemoteItems([], { markDirtyIfLocalDiffers: true });
  }

  // ───────────── 历史与回收站 ─────────────

  /** 获取某条目的历史版本（只返回变化的字段名和时间，绝不返回任何值） */
  getHistory(id: string): VaultHistoryItem[] {
    const rows = this.db
      .prepare('SELECT seq, body, at FROM history WHERE id = ? ORDER BY seq ASC')
      .all(id) as Array<{ seq: number; body: Uint8Array; at: string }>;

    const snapshotMap = (body: StoredItemBody): Record<string, unknown> => {
      const flat: Record<string, unknown> = {};
      for (const [k, e] of Object.entries(body.f ?? {})) flat[k] = e?.[0];
      for (const [k, e] of Object.entries(body.t ?? {})) flat[`type:${k}`] = e?.[0];
      for (const [k, e] of Object.entries(body.g ?? {})) flat[`tag:${k}`] = e?.[0];
      for (const [k, e] of Object.entries(body.p ?? {})) flat[k] = e?.[0];
      for (const [k, e] of Object.entries(body.x ?? {})) {
        if (isReservedPinOtpKey(k)) {
          flat[`__reserved_pin_otp:${k}`] = e?.[0];
        } else if (isReservedAccountKey(k)) {
          flat[`__reserved_account:${k}`] = e?.[0];
        } else {
          flat[`custom:${k}`] = e?.[0];
        }
      }
      for (const [k, e] of Object.entries(body.u ?? {})) {
        if (k !== 'lastUsedAt') flat[`ui:${k}`] = e?.[0];
      }
      return flat;
    };

    // 历史保存的是修改前的快照，从当前值倒推才能把置顶等变化归到当次操作。
    const current = this.itemsCache.get(id);
    let prevFlat = current ? snapshotMap(toStoredItemBody(current)) : {};
    const history: VaultHistoryItem[] = [];
    for (const row of rows.reverse()) {
      const buf = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
      const parsed = JSON.parse(decryptDbBody(this.key, 'item', id, buf)) as StoredItemBody;
      const curFlat = snapshotMap(parsed);
      const keys = new Set<string>([...Object.keys(prevFlat), ...Object.keys(curFlat)]);
      const changedSet = new Set<string>();
      for (const k of [...keys].sort()) {
        if (canonicalJson(prevFlat[k]) !== canonicalJson(curFlat[k])) {
          if (k.startsWith('__reserved_pin_otp:')) {
            const pinId = pinIdFromReservedKey(k.slice('__reserved_pin_otp:'.length));
            if (pinId) changedSet.add(`ui:${PIN_UI_PREFIX}${pinId}`);
          } else if (k.startsWith('__reserved_account:')) {
            const rowId = accountRowIdFromReservedKey(k.slice('__reserved_account:'.length));
            if (rowId) changedSet.add(`ui:${ACCOUNT_UI_PREFIX}${rowId}`);
          } else {
            changedSet.add(k);
          }
        }
      }
      history.push({ seq: Number(row.seq), at: row.at, fields: [...changedSet].sort() });
      prevFlat = curFlat;
    }
    return history;
  }

  /** 列出回收站条目（已软删除、未过 30 天清理、非去重合并墓碑） */
  listTrash(): VaultTrashItem[] {
    const items: VaultTrashItem[] = [];
    for (const rec of this.itemsCache.values()) {
      if (!isItemDeleted(rec) || rec.mergedInto || isInternalVaultItem(rec)) continue;
      const hasContent =
        Object.keys(rec.f).length > 0 ||
        Object.keys(rec.t).length > 0 ||
        Object.keys(rec.p).length > 0;
      if (!hasContent) continue;
      const delMs = hlcMs(rec.del);
      const deletedAt = delMs > 0 ? new Date(delMs).toISOString() : '';
      const purgeAt = delMs > 0 ? new Date(delMs + TRASH_RETENTION_MS).toISOString() : '';
      const title = typeof rec.f.title?.[0] === 'string' && rec.f.title[0].trim() ? rec.f.title[0].trim() : rec.id;
      items.push({
        id: rec.id,
        types: extractActiveTypes(rec),
        label: title,
        deletedAt,
        purgeAt,
      });
    }
    items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
    return items;
  }

  /** 清理超过 30 天的回收站条目：清空所有字段只留墓碑（id 和 del） */
  purgeExpiredTrash(nowMs: number = this.nowFn().getTime()): number {
    let purged = 0;
    this.tx(() => {
      for (const rec of this.itemsCache.values()) {
        if (!isItemDeleted(rec)) continue;
        const hasAny =
          Object.keys(rec.f).length > 0 ||
          Object.keys(rec.t).length > 0 ||
          Object.keys(rec.g).length > 0 ||
          Object.keys(rec.p).length > 0 ||
          Boolean(rec.x && Object.keys(rec.x).length > 0) ||
          Boolean(rec.u && Object.keys(rec.u).length > 0) ||
          Boolean(rec.c) ||
          Boolean(rec.l);
        if (!hasAny) continue;
        const delMs = hlcMs(rec.del);
        if (delMs <= 0 || nowMs - delMs < TRASH_RETENTION_MS) continue;

        const nextRec: ItemInternal = {
          id: rec.id,
          f: {},
          t: {},
          g: {},
          p: {},
          del: rec.del,
          mergedInto: rec.mergedInto ?? null,
          nk: null,
          shard: rec.shard,
          rev: rec.rev + 1,
          updated: rec.updated,
        };
        this.persistItemTx(nextRec, null);
        this.itemsCache.set(rec.id, nextRec);
        // 条目彻底清除：其照片附件一并打墓碑（同步删除远端分块）
        for (const blobId of this.blobIdsForItem(rec.id)) this.tombstoneBlobTx(blobId);
        purged++;
      }
    });
    return purged;
  }

  // ───────────── 同步状态表 sync_files ─────────────

  getSyncFile(file: string): SyncFileRow {
    const row = this.db
      .prepare('SELECT file, remote_sha, dirty, last_ok_at, last_error, fail_since FROM sync_files WHERE file = ?')
      .get(file) as
      | {
          file: string;
          remote_sha: string | null;
          dirty: number;
          last_ok_at: string | null;
          last_error: string | null;
          fail_since: string | null;
        }
      | undefined;
    if (!row) {
      return { file, remoteSha: null, dirty: false, lastOkAt: null, lastError: null, failSince: null };
    }
    return {
      file: row.file,
      remoteSha: row.remote_sha,
      dirty: row.dirty === 1,
      lastOkAt: row.last_ok_at,
      lastError: row.last_error,
      failSince: row.fail_since,
    };
  }

  /** 返回所有需要展示的文件状态：'types' + 已存在记录的 'items-NN'（含 sync_files 中已跟踪的分片） */
  listSyncFiles(): VaultFileStatus[] {
    const fileSet = new Set<string>(['types']);
    for (const s of this.nonEmptyShards()) {
      fileSet.add(shardFileName(s));
    }
    const rows = this.db.prepare('SELECT file FROM sync_files').all() as Array<{ file: string }>;
    for (const r of rows) {
      fileSet.add(r.file);
    }

    const ordered = [...fileSet].sort((a, b) => {
      if (a === 'types') return -1;
      if (b === 'types') return 1;
      return a.localeCompare(b);
    });

    return ordered.map((file) => {
      const row = this.getSyncFile(file);
      return {
        file,
        dirty: row.dirty,
        ...(row.lastOkAt ? { lastOkAt: row.lastOkAt } : {}),
        ...(row.lastError ? { lastError: row.lastError } : {}),
        ...(row.failSince ? { failSince: row.failSince } : {}),
      };
    });
  }

  markFileSyncOk(file: string, remoteSha: string | null, at: string = this.nowIso()): void {
    this.db
      .prepare(
        `INSERT INTO sync_files (file, remote_sha, dirty, last_ok_at, last_error, fail_since)
         VALUES (?, ?, 0, ?, NULL, NULL)
         ON CONFLICT(file) DO UPDATE SET
           remote_sha = excluded.remote_sha,
           dirty = 0,
           last_ok_at = excluded.last_ok_at,
           last_error = NULL,
           fail_since = NULL`,
      )
      .run(file, remoteSha, at);
  }

  markFileSyncError(file: string, error: string, at: string = this.nowIso()): void {
    const cur = this.getSyncFile(file);
    const failSince = cur.failSince ?? at;
    this.db
      .prepare(
        `INSERT INTO sync_files (file, dirty, last_error, fail_since)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(file) DO UPDATE SET
           last_error = excluded.last_error,
           fail_since = COALESCE(sync_files.fail_since, excluded.fail_since)`,
      )
      .run(file, error, failSince);
  }

  markAllFilesDirty(): void {
    this.tx(() => {
      this.markFileDirtyTx('types');
      for (const s of this.nonEmptyShards()) {
        this.markFileDirtyTx(shardFileName(s));
      }
      const rows = this.db.prepare('SELECT file FROM sync_files').all() as Array<{ file: string }>;
      for (const r of rows) {
        this.markFileDirtyTx(r.file);
      }
      // 仓库重建：附件元数据与分块全部重新推送
      this.db.prepare('UPDATE vault_blobs SET dirty = 1, remote_sha = NULL, remote_gone = 0').run();
      this.db.prepare('UPDATE vault_blob_chunks SET pushed = 0').run();
    });
  }


  // ───────────── 照片附件（vault_blobs / vault_blob_chunks） ─────────────

  private readBlobRow(row: { id: string; body: Uint8Array }): VaultBlobMeta {
    const json = decryptDbBody(this.key, 'blob', row.id, Buffer.from(row.body));
    return JSON.parse(json) as VaultBlobMeta;
  }

  private writeBlobMetaTx(meta: VaultBlobMeta, flags: { dirty: boolean; remoteSha?: string | null }): void {
    const body = encryptDbBody(this.key, 'blob', meta.id, JSON.stringify(meta));
    this.db
      .prepare(
        `INSERT INTO vault_blobs (id, item_id, body, del, chunks, dirty, remote_sha)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           item_id = excluded.item_id,
           body = excluded.body,
           del = excluded.del,
           chunks = excluded.chunks,
           dirty = excluded.dirty,
           remote_sha = COALESCE(excluded.remote_sha, vault_blobs.remote_sha)`,
      )
      .run(meta.id, meta.itemId, body, meta.deleted, meta.chunks, flags.dirty ? 1 : 0, flags.remoteSha ?? null);
  }

  /** 新建本地附件：写元数据与全部加密分块，标记待推送 */
  putBlob(meta: Omit<VaultBlobMeta, 'createdHlc' | 'deleted'>, encryptedChunks: readonly Buffer[]): VaultBlobMeta {
    if (encryptedChunks.length !== meta.chunks) {
      throw new Error('附件分块数量与元数据不一致');
    }
    if (this.getBlobMeta(meta.id)) {
      throw new Error(`附件已存在：${meta.id}`);
    }
    const full: VaultBlobMeta = { ...meta, createdHlc: this.clock.tick(), deleted: null };
    this.tx(() => {
      this.writeBlobMetaTx(full, { dirty: true });
      const ins = this.db.prepare(
        'INSERT OR REPLACE INTO vault_blob_chunks (blob_id, idx, data, pushed) VALUES (?, ?, ?, 0)',
      );
      encryptedChunks.forEach((c, i) => ins.run(meta.id, i, c));
      this.setMeta('hlc_high', this.clock.current());
    });
    return full;
  }

  getBlobMeta(id: string): VaultBlobMeta | null {
    const row = this.db.prepare('SELECT id, body FROM vault_blobs WHERE id = ?').get(id) as
      | { id: string; body: Uint8Array }
      | undefined;
    return row ? this.readBlobRow(row) : null;
  }

  listBlobMetas(): VaultBlobMeta[] {
    const rows = this.db.prepare('SELECT id, body FROM vault_blobs ORDER BY id').all() as Array<{
      id: string;
      body: Uint8Array;
    }>;
    return rows.map((r) => this.readBlobRow(r));
  }

  blobIdsForItem(itemId: string): string[] {
    const rows = this.db.prepare('SELECT id FROM vault_blobs WHERE item_id = ? AND del IS NULL').all(itemId) as Array<{
      id: string;
    }>;
    return rows.map((r) => r.id);
  }

  getBlobChunk(id: string, idx: number): Buffer | null {
    const row = this.db.prepare('SELECT data FROM vault_blob_chunks WHERE blob_id = ? AND idx = ?').get(id, idx) as
      | { data: Uint8Array }
      | undefined;
    return row ? Buffer.from(row.data) : null;
  }

  /** 读取附件全部密文分块；缺任一块（尚未同步完成）返回 null */
  getBlobChunks(id: string, chunks: number): Buffer[] | null {
    const rows = this.db
      .prepare('SELECT idx, data FROM vault_blob_chunks WHERE blob_id = ? AND idx < ? ORDER BY idx')
      .all(id, chunks) as Array<{ idx: number; data: Uint8Array }>;
    if (rows.length !== chunks) return null;
    return rows.map((r) => Buffer.from(r.data));
  }

  /** 已有的分块序号集合 */
  blobChunkIndexes(id: string): Set<number> {
    const rows = this.db.prepare('SELECT idx FROM vault_blob_chunks WHERE blob_id = ?').all(id) as Array<{ idx: number }>;
    return new Set(rows.map((r) => r.idx));
  }

  /** 写入从远端/对端收到的密文分块（已校验过）；已删除的附件忽略 */
  putRemoteBlobChunk(id: string, idx: number, data: Buffer, opts: { pushed: boolean }): boolean {
    const row = this.db.prepare('SELECT del FROM vault_blobs WHERE id = ?').get(id) as { del: string | null } | undefined;
    if (row?.del) return false;
    const res = this.db
      .prepare('INSERT OR IGNORE INTO vault_blob_chunks (blob_id, idx, data, pushed) VALUES (?, ?, ?, ?)')
      .run(id, idx, data, opts.pushed ? 1 : 0);
    return Number(res.changes) > 0;
  }

  private tombstoneBlobTx(id: string): boolean {
    const meta = this.getBlobMeta(id);
    if (!meta || meta.deleted) return false;
    const next: VaultBlobMeta = { ...meta, deleted: this.clock.tick() };
    this.writeBlobMetaTx(next, { dirty: true });
    this.db.prepare('DELETE FROM vault_blob_chunks WHERE blob_id = ?').run(id);
    this.setMeta('hlc_high', this.clock.current());
    return true;
  }

  /** 给附件打删除墓碑：删除本地分块，元数据标脏待同步（远端分块随后删除） */
  tombstoneBlob(id: string): boolean {
    return this.tx(() => this.tombstoneBlobTx(id));
  }

  /**
   * 合并远端/对端附件元数据：不可变字段以先到者为准；删除标记任一方有即生效（取较早 HLC）。
   * 返回本地是否发生变化，以及合并后是否需要回推远端。
   */
  applyRemoteBlobMeta(remote: VaultBlobMeta): { changed: boolean; needPush: boolean } {
    this.clock.observe(remote.createdHlc);
    if (remote.deleted) this.clock.observe(remote.deleted);
    const local = this.getBlobMeta(remote.id);
    return this.tx(() => {
      if (!local) {
        this.writeBlobMetaTx(remote, { dirty: false });
        if (remote.deleted) this.db.prepare('DELETE FROM vault_blob_chunks WHERE blob_id = ?').run(remote.id);
        this.setMeta('hlc_high', this.clock.current());
        return { changed: true, needPush: false };
      }
      const deleted =
        local.deleted && remote.deleted
          ? (local.deleted < remote.deleted ? local.deleted : remote.deleted)
          : local.deleted ?? remote.deleted;
      const merged: VaultBlobMeta = { ...local, deleted };
      const changed = merged.deleted !== local.deleted;
      const needPush = merged.deleted !== remote.deleted;
      const curDirty = (this.db.prepare('SELECT dirty FROM vault_blobs WHERE id = ?').get(remote.id) as { dirty: number }).dirty === 1;
      this.writeBlobMetaTx(merged, { dirty: needPush || curDirty });
      if (merged.deleted) this.db.prepare('DELETE FROM vault_blob_chunks WHERE blob_id = ?').run(remote.id);
      this.setMeta('hlc_high', this.clock.current());
      return { changed, needPush };
    });
  }

  getBlobSyncState(id: string): { dirty: boolean; remoteSha: string | null; remoteGone: boolean } | null {
    const row = this.db.prepare('SELECT dirty, remote_sha, remote_gone FROM vault_blobs WHERE id = ?').get(id) as
      | { dirty: number; remote_sha: string | null; remote_gone: number }
      | undefined;
    if (!row) return null;
    return { dirty: row.dirty === 1, remoteSha: row.remote_sha, remoteGone: row.remote_gone === 1 };
  }

  /** 需要向远端推送的附件：元数据脏、或有未推送分块、或已删除但远端分块未清理 */
  listBlobsNeedingPush(): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM vault_blobs
         WHERE dirty = 1
            OR (del IS NOT NULL AND remote_gone = 0)
            OR (del IS NULL AND EXISTS (SELECT 1 FROM vault_blob_chunks c WHERE c.blob_id = vault_blobs.id AND c.pushed = 0))
         ORDER BY id`,
      )
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  unpushedBlobChunkIndexes(id: string): number[] {
    const rows = this.db
      .prepare('SELECT idx FROM vault_blob_chunks WHERE blob_id = ? AND pushed = 0 ORDER BY idx')
      .all(id) as Array<{ idx: number }>;
    return rows.map((r) => r.idx);
  }

  markBlobChunkPushed(id: string, idx: number): void {
    this.db.prepare('UPDATE vault_blob_chunks SET pushed = 1 WHERE blob_id = ? AND idx = ?').run(id, idx);
  }

  markBlobMetaSynced(id: string, remoteSha: string | null): void {
    this.db.prepare('UPDATE vault_blobs SET dirty = 0, remote_sha = ? WHERE id = ?').run(remoteSha, id);
  }

  markBlobDirty(id: string): void {
    this.db.prepare('UPDATE vault_blobs SET dirty = 1 WHERE id = ?').run(id);
  }

  setBlobRemoteSha(id: string, remoteSha: string | null): void {
    this.db.prepare('UPDATE vault_blobs SET remote_sha = ? WHERE id = ?').run(remoteSha, id);
  }

  markBlobRemoteGone(id: string): void {
    this.db.prepare('UPDATE vault_blobs SET remote_gone = 1 WHERE id = ?').run(id);
  }

  // ───────────── 每日快照（VACUUM INTO，保留 30 天） ─────────────

  ensureDailySnapshot(nowDate: Date = this.nowFn()): { created: boolean; path: string; pruned: number } {
    const today = formatUtcDate(nowDate);
    const snapshotsDir = path.join(path.dirname(this.dbPath), 'snapshots');
    const targetPath = path.join(snapshotsDir, `vault-${today}.db`);
    let created = false;

    fs.mkdirSync(snapshotsDir, { recursive: true });
    if (this.getMeta('last_snapshot_date') !== today || !fs.existsSync(targetPath)) {
      if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { force: true });
      }
      const escaped = targetPath.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escaped}'`);
      this.setMeta('last_snapshot_date', today);
      created = true;
    }

    const todayMs = parseUtcDateMs(today) ?? nowDate.getTime();
    const cutoffMs = todayMs - SNAPSHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let pruned = 0;
    try {
      for (const name of fs.readdirSync(snapshotsDir)) {
        const m = /^vault-(\d{4}-\d{2}-\d{2})\.db$/.exec(name);
        if (!m) continue;
        const fileMs = parseUtcDateMs(m[1]!);
        if (fileMs !== null && fileMs < cutoffMs) {
          fs.rmSync(path.join(snapshotsDir, name), { force: true });
          pruned++;
        }
      }
    } catch {
      // 忽略清理异常
    }

    return { created, path: targetPath, pruned };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export { normalizeParamKind };
