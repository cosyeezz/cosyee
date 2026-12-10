// 通用加密存储 vault 本地 SQLite 存储层（node:sqlite，WAL 模式，全量内存缓存，AES-256-GCM 行加密）
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { VaultFileStatus, VaultHistoryItem, VaultTrashItem } from '@cosyee/shared';
import type { VaultCategory, VaultCategoryRegistry } from './categories.js';
import { computeNaturalKeyHmac, decryptDbBody, encryptDbBody } from './crypto.js';
import { HlcClock, hlcMs, maxHlc } from './hlc.js';
import {
  canonicalJson,
  cloneWireRecord,
  extractFields,
  isRecordDeleted,
  mergeCategoryRecords,
  recordMaxHlc,
  sumCounter,
  wireRecordsEqual,
  type FieldEntry,
  type VaultWireRecord,
} from './merge.js';

const MAX_HISTORY_PER_RECORD = 10;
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

/** 加密后落盘到 records.body 与 history.body 的 JSON 结构 */
export interface VaultStoredBody {
  f: Record<string, FieldEntry>;
  c?: Record<string, Record<string, number>>;
  l?: Record<string, unknown>;
  mergedInto?: string | null;
}

/** 内存缓存中的完整记录状态 */
export interface VaultRecordInternal {
  cat: string;
  id: string;
  f: Record<string, FieldEntry>;
  c?: Record<string, Record<string, number>>;
  l?: Record<string, unknown>;
  del: string | null;
  mergedInto: string | null;
  nk: string | null;
  rev: number;
  updated: string;
}

/** 暴露给上层业务（2FA / 邮箱适配层等）的只读视图 */
export interface VaultRecordView {
  cat: string;
  id: string;
  /** 合并后的明文字段（不含 localFields） */
  fields: Record<string, unknown>;
  /** 本机专属字段（不参与同步） */
  localFields: Record<string, unknown>;
  /** 计数字段总和（各设备之和） */
  counters: Record<string, number>;
  /** 本地修订号（用于乐观锁 version） */
  rev: number;
  /** 最大 HLC */
  updated: string;
  /** 墓碑 HLC（null 表示未删除） */
  deleted: string | null;
}

/** 乐观锁冲突错误 */
export class VaultConflictError extends Error {
  constructor(
    public readonly current: VaultRecordView | null,
    message = '记录版本已过期，请刷新后重试',
  ) {
    super(message);
    this.name = 'VaultConflictError';
  }
}

export interface SyncFileRow {
  file: string;
  remoteSha: string | null;
  dirty: boolean;
  lastOkAt: string | null;
  lastError: string | null;
  failSince: string | null;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS records (
  cat TEXT NOT NULL,
  id TEXT NOT NULL,
  body BLOB NOT NULL,
  del TEXT,
  nk TEXT,
  rev INTEGER NOT NULL DEFAULT 1,
  updated TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (cat, id)
);
CREATE INDEX IF NOT EXISTS idx_records_cat_nk ON records(cat, nk);

CREATE TABLE IF NOT EXISTS history (
  cat TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  body BLOB NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (cat, id, seq)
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
`;

function toWire(rec: VaultRecordInternal): VaultWireRecord {
  const w: VaultWireRecord = { id: rec.id, f: rec.f };
  if (rec.c && Object.keys(rec.c).length > 0) w.c = rec.c;
  if (rec.del) w.del = rec.del;
  if (rec.mergedInto) w.mergedInto = rec.mergedInto;
  return cloneWireRecord(w);
}

function toStoredBody(rec: VaultRecordInternal): VaultStoredBody {
  const b: VaultStoredBody = { f: rec.f };
  if (rec.c && Object.keys(rec.c).length > 0) b.c = rec.c;
  if (rec.l && Object.keys(rec.l).length > 0) b.l = rec.l;
  if (rec.mergedInto) b.mergedInto = rec.mergedInto;
  return b;
}

function toView(rec: VaultRecordInternal, category?: VaultCategory): VaultRecordView {
  const fields = extractFields(rec);
  const localFields = rec.l ? structuredClone(rec.l) : {};
  const counters: Record<string, number> = {};
  const counterNames = new Set<string>([...(category?.counters ?? []), ...Object.keys(rec.c ?? {})]);
  for (const name of counterNames) {
    counters[name] = sumCounter(rec.c, name);
  }
  return {
    cat: rec.cat,
    id: rec.id,
    fields,
    localFields,
    counters,
    rev: rec.rev,
    updated: rec.updated,
    deleted: isRecordDeleted(rec) ? rec.del : null,
  };
}

function formatUtcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function parseUtcDateMs(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export class VaultDb {
  private readonly db: SqliteDb;
  private readonly key: Buffer;
  private readonly categories: VaultCategoryRegistry;
  private readonly nowFn: () => Date;
  private readonly dbPath: string;
  readonly clock: HlcClock;
  readonly deviceId: string;

  /** 全量内存缓存：cat -> id -> VaultRecordInternal */
  private readonly cache = new Map<string, Map<string, VaultRecordInternal>>();
  private closed = false;

  constructor(opts: {
    dbPath: string;
    key: Buffer;
    categories: VaultCategoryRegistry;
    now?: () => Date;
    deviceId?: string;
  }) {
    this.dbPath = opts.dbPath;
    this.key = Buffer.from(opts.key);
    this.categories = opts.categories;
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
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);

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

    // 确保所有已注册文件在 sync_files 中都有行
    for (const file of this.categories.files()) {
      this.db.prepare('INSERT OR IGNORE INTO sync_files (file, dirty) VALUES (?, 0)').run(file);
    }

    this.loadAllIntoCache();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 忽略回滚失败
      }
      throw e;
    }
  }

  private catMap(cat: string): Map<string, VaultRecordInternal> {
    let m = this.cache.get(cat);
    if (!m) {
      m = new Map();
      this.cache.set(cat, m);
    }
    return m;
  }

  private loadAllIntoCache(): void {
    const rows = this.db
      .prepare('SELECT cat, id, body, del, nk, rev, updated FROM records')
      .all() as Array<{
      cat: string;
      id: string;
      body: Uint8Array;
      del: string | null;
      nk: string | null;
      rev: number;
      updated: string;
    }>;

    for (const row of rows) {
      const buf = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
      const plain = decryptDbBody(this.key, row.cat, row.id, buf);
      const parsed = JSON.parse(plain) as VaultStoredBody;
      const rec: VaultRecordInternal = {
        cat: row.cat,
        id: row.id,
        f: parsed.f ?? {},
        ...(parsed.c ? { c: parsed.c } : {}),
        ...(parsed.l ? { l: parsed.l } : {}),
        del: row.del ?? null,
        mergedInto: parsed.mergedInto ?? null,
        nk: row.nk ?? null,
        rev: Number(row.rev) || 1,
        updated: row.updated ?? '',
      };
      this.catMap(row.cat).set(row.id, rec);
      if (rec.updated) this.clock.observe(rec.updated);
      if (rec.del) this.clock.observe(rec.del);
    }
  }

  private computeNk(cat: string, rec: Pick<VaultRecordInternal, 'f' | 'del' | 'mergedInto'>): string | null {
    if (rec.mergedInto || isRecordDeleted(rec)) return null;
    const category = this.categories.get(cat);
    if (!category?.naturalKey) return null;
    const nkPlain = category.naturalKey(extractFields(rec));
    if (!nkPlain) return null;
    return computeNaturalKeyHmac(this.key, cat, nkPlain);
  }

  private persistRecordTx(rec: VaultRecordInternal, previousForHistory: VaultRecordInternal | null): void {
    if (previousForHistory) {
      this.appendHistoryTx(previousForHistory);
    }
    const bodyBlob = encryptDbBody(this.key, rec.cat, rec.id, JSON.stringify(toStoredBody(rec)));
    this.db
      .prepare(
        `INSERT INTO records (cat, id, body, del, nk, rev, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cat, id) DO UPDATE SET
           body = excluded.body,
           del = excluded.del,
           nk = excluded.nk,
           rev = excluded.rev,
           updated = excluded.updated`,
      )
      .run(rec.cat, rec.id, bodyBlob, rec.del, rec.nk, rec.rev, rec.updated);
    this.setMeta('hlc_high', this.clock.current());
  }

  private appendHistoryTx(oldRec: VaultRecordInternal): void {
    const maxRow = this.db
      .prepare('SELECT MAX(seq) AS m FROM history WHERE cat = ? AND id = ?')
      .get(oldRec.cat, oldRec.id) as { m: number | null } | undefined;
    const nextSeq = (maxRow?.m ?? 0) + 1;
    const blob = encryptDbBody(this.key, oldRec.cat, oldRec.id, JSON.stringify(toStoredBody(oldRec)));
    this.db
      .prepare('INSERT INTO history (cat, id, seq, body, at) VALUES (?, ?, ?, ?, ?)')
      .run(oldRec.cat, oldRec.id, nextSeq, blob, this.nowIso());
    // 每条记录最多保留 10 个历史版本
    this.db
      .prepare(
        `DELETE FROM history
         WHERE cat = ? AND id = ?
           AND seq NOT IN (
             SELECT seq FROM history WHERE cat = ? AND id = ? ORDER BY seq DESC LIMIT ?
           )`,
      )
      .run(oldRec.cat, oldRec.id, oldRec.cat, oldRec.id, MAX_HISTORY_PER_RECORD);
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

  // ───────────── 读操作（全走内存缓存，不访问磁盘） ─────────────

  /** 列出指定类别的记录（默认只返回未删除记录） */
  list(cat: string, opts: { includeDeleted?: boolean } = {}): VaultRecordView[] {
    const category = this.categories.get(cat);
    const map = this.cache.get(cat);
    if (!map) return [];
    const out: VaultRecordView[] = [];
    for (const rec of map.values()) {
      if (!opts.includeDeleted && (rec.mergedInto || isRecordDeleted(rec))) continue;
      out.push(toView(rec, category));
    }
    return out;
  }

  /** 读取单条记录（默认已删除返回 null） */
  get(cat: string, id: string, opts: { includeDeleted?: boolean } = {}): VaultRecordView | null {
    const rec = this.cache.get(cat)?.get(id);
    if (!rec) return null;
    if (!opts.includeDeleted && (rec.mergedInto || isRecordDeleted(rec))) return null;
    return toView(rec, this.categories.get(cat));
  }

  /** 导出指定远端文件包含的全部类别记录（用于上传 GitHub） */
  exportFile(file: string): Record<string, VaultWireRecord[]> {
    const cats = this.categories.categoriesForFile(file);
    const out: Record<string, VaultWireRecord[]> = {};
    for (const c of cats) {
      const map = this.cache.get(c.cat);
      const list = map ? [...map.values()].map(toWire).sort((a, b) => a.id.localeCompare(b.id)) : [];
      out[c.cat] = list;
    }
    return out;
  }

  /** 导出指定记录集合（用于构造 vault.change 增量邮件） */
  exportWireRecords(cat: string, ids: readonly string[]): VaultWireRecord[] {
    const map = this.cache.get(cat);
    if (!map) return [];
    const out: VaultWireRecord[] = [];
    for (const id of ids) {
      const rec = map.get(id);
      if (rec) out.push(toWire(rec));
    }
    return out;
  }

  // ───────────── 写操作（事务落盘 + 更新内存缓存） ─────────────

  /**
   * 写入或更新一条记录：
   * - fields 中的字段按 localFields 拆分为同步字段与本机字段；
   * - 若指定 expectedRev 且与当前 rev 不符，抛出 VaultConflictError；
   * - 仅改动同步字段或删除态时写入 history 并标脏 sync_files。
   */
  put(
    cat: string,
    id: string,
    fields: Record<string, unknown>,
    opts: { expectedRev?: number; localFields?: Record<string, unknown>; hlcOverride?: string } = {},
  ): { record: VaultRecordView; syncedChanged: boolean } {
    const category = this.categories.require(cat);
    const localSet = new Set<string>(category.localFields ?? []);
    const existing = this.cache.get(cat)?.get(id) ?? null;

    if (opts.expectedRev !== undefined) {
      if (!existing || existing.rev !== opts.expectedRev) {
        throw new VaultConflictError(existing ? toView(existing, category) : null);
      }
    }

    const prevCopy: VaultRecordInternal | null = existing ? structuredClone(existing) : null;
    const nextF: Record<string, FieldEntry> = existing ? structuredClone(existing.f) : {};
    const nextL: Record<string, unknown> = existing?.l ? structuredClone(existing.l) : {};
    let syncedChanged = !existing;
    let hlcUsed: string | null = null;

    const getHlc = (): string => {
      if (!hlcUsed) {
        hlcUsed = opts.hlcOverride ?? this.clock.tick();
        if (opts.hlcOverride) this.clock.observe(opts.hlcOverride);
      }
      return hlcUsed;
    };

    for (const [k, v] of Object.entries(fields)) {
      if (localSet.has(k)) {
        if (v === undefined) delete nextL[k];
        else nextL[k] = structuredClone(v);
        continue;
      }
      const prevEntry = nextF[k];
      if (!prevEntry || canonicalJson(prevEntry[0]) !== canonicalJson(v)) {
        nextF[k] = [structuredClone(v), getHlc()];
        syncedChanged = true;
      }
    }

    if (opts.localFields) {
      for (const [k, v] of Object.entries(opts.localFields)) {
        if (v === undefined) delete nextL[k];
        else nextL[k] = structuredClone(v);
      }
    }

    // 如果之前处于已删除状态且本次有写入，需要保证至少有一个字段 HLC > del 才能复活
    if (existing && isRecordDeleted(existing) && syncedChanged) {
      const h = getHlc();
      for (const k of Object.keys(nextF)) {
        if (nextF[k] && nextF[k]![1] < h) {
          nextF[k] = [nextF[k]![0], h];
        }
      }
    }

    const updated = recordMaxHlc({ f: nextF, del: existing?.del ?? null }) ?? getHlc();
    const nextRec: VaultRecordInternal = {
      cat,
      id,
      f: nextF,
      ...(existing?.c ? { c: structuredClone(existing.c) } : {}),
      ...(Object.keys(nextL).length > 0 ? { l: nextL } : {}),
      del: existing?.del ?? null,
      mergedInto: null,
      nk: null,
      rev: (existing?.rev ?? 0) + 1,
      updated,
    };
    nextRec.nk = this.computeNk(cat, nextRec);

    this.tx(() => {
      this.persistRecordTx(nextRec, syncedChanged ? prevCopy : null);
      if (syncedChanged) this.markFileDirtyTx(category.file);
    });
    this.catMap(cat).set(id, nextRec);

    return { record: toView(nextRec, category), syncedChanged };
  }

  /** 软删除（打墓碑进入回收站） */
  delete(cat: string, id: string, opts: { expectedRev?: number; hlcOverride?: string } = {}): VaultRecordView {
    const category = this.categories.require(cat);
    const existing = this.cache.get(cat)?.get(id) ?? null;
    if (!existing || existing.mergedInto || isRecordDeleted(existing)) {
      if (opts.expectedRev !== undefined) {
        throw new VaultConflictError(existing ? toView(existing, category) : null);
      }
      throw new Error(`记录不存在：${cat}/${id}`);
    }
    if (opts.expectedRev !== undefined && existing.rev !== opts.expectedRev) {
      throw new VaultConflictError(toView(existing, category));
    }

    const prevCopy = structuredClone(existing);
    const delHlc = opts.hlcOverride ?? this.clock.tick();
    if (opts.hlcOverride) this.clock.observe(opts.hlcOverride);
    const nextRec: VaultRecordInternal = {
      ...structuredClone(existing),
      del: delHlc,
      nk: null,
      rev: existing.rev + 1,
      updated: maxHlc(existing.updated, delHlc) ?? delHlc,
    };

    this.tx(() => {
      this.persistRecordTx(nextRec, prevCopy);
      this.markFileDirtyTx(category.file);
    });
    this.catMap(cat).set(id, nextRec);

    return toView(nextRec, category);
  }

  /** 从回收站恢复：用新的 HLC 重写全部字段 */
  restore(cat: string, id: string): VaultRecordView {
    const category = this.categories.require(cat);
    const existing = this.cache.get(cat)?.get(id) ?? null;
    if (!existing || !isRecordDeleted(existing)) {
      throw new Error(`回收站中未找到记录：${cat}/${id}`);
    }
    if (existing.mergedInto || Object.keys(existing.f).length === 0) {
      throw new Error('该记录已过期清理或已去重合并，无法恢复');
    }

    const prevCopy = structuredClone(existing);
    const hlc = this.clock.tick();
    const nextF: Record<string, FieldEntry> = {};
    for (const [k, entry] of Object.entries(existing.f)) {
      nextF[k] = [structuredClone(entry[0]), hlc];
    }
    const nextRec: VaultRecordInternal = {
      ...structuredClone(existing),
      f: nextF,
      nk: null,
      rev: existing.rev + 1,
      updated: maxHlc(existing.updated, hlc) ?? hlc,
    };
    nextRec.nk = this.computeNk(cat, nextRec);

    this.tx(() => {
      this.persistRecordTx(nextRec, prevCopy);
      this.markFileDirtyTx(category.file);
    });
    this.catMap(cat).set(id, nextRec);

    return toView(nextRec, category);
  }

  /** 增加计数字段（写入当前设备的计数器桶，合并时各设备取较大值） */
  incrementCounter(cat: string, id: string, counterField: string, delta = 1): VaultRecordView {
    const category = this.categories.require(cat);
    const existing = this.cache.get(cat)?.get(id);
    if (!existing || existing.mergedInto || isRecordDeleted(existing)) {
      throw new Error(`记录不存在：${cat}/${id}`);
    }
    const inc = Math.max(0, Math.floor(delta));
    if (inc === 0) return toView(existing, category);

    const prevCopy = structuredClone(existing);
    const nextC = existing.c ? structuredClone(existing.c) : {};
    const bucket = nextC[counterField] ?? {};
    bucket[this.deviceId] = (bucket[this.deviceId] ?? 0) + inc;
    nextC[counterField] = bucket;

    const nextRec: VaultRecordInternal = {
      ...structuredClone(existing),
      c: nextC,
      rev: existing.rev + 1,
    };

    this.tx(() => {
      this.persistRecordTx(nextRec, prevCopy);
      this.markFileDirtyTx(category.file);
    });
    this.catMap(cat).set(id, nextRec);

    return toView(nextRec, category);
  }

  /**
   * 将远端/对端传入的某类别记录与本地记录合并落盘：
   * - 推进 HLC 高水位；
   * - 保留本地 localFields；
   * - 发生变化的记录写入 history 并递增 rev；
   * - 返回合并后的完整 wire 列表及本机发生变更的 id 列表。
   */
  applyRemoteCategory(
    cat: string,
    remoteRecords: readonly VaultWireRecord[],
    opts: { markDirtyIfLocalDiffers?: boolean } = {},
  ): { merged: VaultWireRecord[]; changedIds: string[] } {
    const category = this.categories.require(cat);
    for (const r of remoteRecords) {
      const m = recordMaxHlc(r);
      if (m) this.clock.observe(m);
    }

    const map = this.catMap(cat);
    const localWire = [...map.values()].map(toWire);
    const merged = mergeCategoryRecords(localWire, remoteRecords, category);
    const changedIds: string[] = [];

    this.tx(() => {
      for (const wire of merged) {
        const existing = map.get(wire.id) ?? null;
        if (existing && wireRecordsEqual(toWire(existing), wire)) {
          continue;
        }
        changedIds.push(wire.id);
        const updated = recordMaxHlc(wire) ?? existing?.updated ?? '';
        const nextRec: VaultRecordInternal = {
          cat,
          id: wire.id,
          f: structuredClone(wire.f),
          ...(wire.c ? { c: structuredClone(wire.c) } : {}),
          ...(existing?.l ? { l: structuredClone(existing.l) } : {}),
          del: wire.del ?? null,
          mergedInto: wire.mergedInto ?? null,
          nk: null,
          rev: (existing?.rev ?? 0) + 1,
          updated,
        };
        nextRec.nk = this.computeNk(cat, nextRec);
        this.persistRecordTx(nextRec, existing ? structuredClone(existing) : null);
        map.set(wire.id, nextRec);
      }
      if (opts.markDirtyIfLocalDiffers && changedIds.length > 0) {
        this.markFileDirtyTx(category.file);
      }
    });

    return { merged, changedIds };
  }

  // ───────────── 历史与回收站 ─────────────

  /** 获取某条记录的历史版本列表（只返回变化的字段名和时间，绝不返回秘密值） */
  getHistory(cat: string, id: string): VaultHistoryItem[] {
    const rows = this.db
      .prepare('SELECT seq, body, at FROM history WHERE cat = ? AND id = ? ORDER BY seq ASC')
      .all(cat, id) as Array<{ seq: number; body: Uint8Array; at: string }>;

    let prevFields: Record<string, FieldEntry> = {};
    const asc: VaultHistoryItem[] = [];
    for (const row of rows) {
      const buf = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
      const parsed = JSON.parse(decryptDbBody(this.key, cat, id, buf)) as VaultStoredBody;
      const curFields = parsed.f ?? {};
      const keys = new Set<string>([...Object.keys(prevFields), ...Object.keys(curFields)]);
      const changed: string[] = [];
      for (const k of [...keys].sort()) {
        const a = prevFields[k];
        const b = curFields[k];
        if (!a || !b || canonicalJson(a[0]) !== canonicalJson(b[0])) {
          changed.push(k);
        }
      }
      asc.push({ seq: Number(row.seq), at: row.at, fields: changed });
      prevFields = curFields;
    }
    return asc.reverse();
  }

  /** 列出回收站中的记录（已软删除、未过 30 天清理、非去重合并墓碑） */
  listTrash(): VaultTrashItem[] {
    const items: VaultTrashItem[] = [];
    for (const [cat, map] of this.cache.entries()) {
      const category = this.categories.get(cat);
      for (const rec of map.values()) {
        if (!isRecordDeleted(rec) || rec.mergedInto) continue;
        if (Object.keys(rec.f).length === 0) continue;
        const delMs = hlcMs(rec.del);
        const deletedAt = delMs > 0 ? new Date(delMs).toISOString() : '';
        const purgeAt = delMs > 0 ? new Date(delMs + TRASH_RETENTION_MS).toISOString() : '';
        const fields = extractFields(rec);
        const label = category?.label ? category.label(fields) : rec.id;
        items.push({ cat, id: rec.id, label, deletedAt, purgeAt });
      }
    }
    items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
    return items;
  }

  /** 清理超过 30 天的回收站记录：清空字段与本机字段，只保留墓碑（id 和 del） */
  purgeExpiredTrash(nowMs: number = this.nowFn().getTime()): number {
    let purged = 0;
    this.tx(() => {
      for (const map of this.cache.values()) {
        for (const rec of map.values()) {
          if (!isRecordDeleted(rec)) continue;
          if (Object.keys(rec.f).length === 0 && !rec.c && !rec.l) continue;
          const delMs = hlcMs(rec.del);
          if (delMs <= 0 || nowMs - delMs < TRASH_RETENTION_MS) continue;
          const nextRec: VaultRecordInternal = {
            ...rec,
            f: {},
            nk: null,
            rev: rec.rev + 1,
          };
          delete nextRec.c;
          delete nextRec.l;
          this.persistRecordTx(nextRec, null);
          map.set(rec.id, nextRec);
          purged++;
        }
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

  listSyncFiles(): VaultFileStatus[] {
    const files = this.categories.files();
    return files.map((file) => {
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
      for (const file of this.categories.files()) {
        this.markFileDirtyTx(file);
      }
    });
  }

  // ───────────── 每日快照（VACUUM INTO，保留 30 天） ─────────────

  /** 检查并创建当日加密快照，同时清理超过 30 天的旧快照 */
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

    // 删除超过 30 天的快照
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
