// 邮件本地 SQLite 缓存层（<mailDir>/cache.db，WAL 模式）。
// 沿用 server/src/collab/db.ts 的 createRequire 惰性加载 node:sqlite。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { MAIL_NOTICE_LIMIT } from '@cosyee/shared';
import type {
  MailAddress,
  MailAiInfo,
  MailAttachment,
  MailCategory,
  MailCategoryFilter,
  MailCode,
  MailFact,
  MailNotice,
  MailNoticeKind,
  MailSummary,
} from './types.js';

export const DEFAULT_MAX_BODY_BYTES = 300 * 1024 * 1024; // 300 MB
export const DEFAULT_MAX_BODY_COUNT = 2000;
export const MAX_STORED_NOTICES = 50;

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

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  uid INTEGER NOT NULL,
  uid_validity TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  date INTEGER NOT NULL DEFAULT 0,
  seen INTEGER NOT NULL DEFAULT 0,
  flagged INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  has_att INTEGER NOT NULL DEFAULT 0,
  snippet TEXT NOT NULL DEFAULT '',
  category TEXT,
  summary TEXT,
  importance INTEGER,
  codes TEXT,
  facts TEXT,
  notify INTEGER,
  ai_at INTEGER,
  ai_err TEXT,
  ai_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_acc_date ON messages(account_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_messages_cat_date ON messages(category, date DESC);
CREATE INDEX IF NOT EXISTS idx_messages_acc_uid ON messages(account_id, uid);

CREATE TABLE IF NOT EXISTS bodies (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  html TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  fetched_at INTEGER NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bodies_fetched ON bodies(fetched_at ASC);
CREATE INDEX IF NOT EXISTS idx_bodies_acc ON bodies(account_id);

CREATE TABLE IF NOT EXISTS sync_state (
  account_id TEXT PRIMARY KEY,
  uid_validity TEXT NOT NULL DEFAULT '',
  uid_next INTEGER NOT NULL DEFAULT 0,
  highest_modseq TEXT,
  total_exists INTEGER NOT NULL DEFAULT 0,
  min_uid INTEGER NOT NULL DEFAULT 0,
  last_sync_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS notices (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_label TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  code TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_notices_created ON notices(created_at DESC);
`;

export interface CachedMessageInput {
  id: string;
  accountId: string;
  uid: number;
  uidValidity: string;
  subject: string;
  from: MailAddress | null;
  date: number;
  seen: boolean;
  flagged: boolean;
  size: number;
  hasAttachments: boolean;
  snippet?: string;
}

export interface CachedMessageRow extends MailSummary {
  uid: number;
  uidValidity: string;
  aiAt: number | null;
  aiErr: string | null;
  aiAttempts: number;
  notify: boolean | null;
}

export interface CachedBody {
  id: string;
  accountId: string;
  html: string;
  text: string;
  to: MailAddress[];
  cc: MailAddress[];
  attachments: MailAttachment[];
  fetchedAt: number;
  bytes: number;
}

export interface SyncStateRow {
  accountId: string;
  uidValidity: string;
  uidNext: number;
  highestModseq: string | null;
  totalExists: number;
  minUid: number;
  lastSyncAt: number;
  lastError: string | null;
}

export interface MailCacheQuery {
  accountIds?: string[];
  category?: MailCategoryFilter;
  q?: string;
  limit: number;
  offset?: number;
  before?: number;
}

export interface MailCacheOptions {
  maxBodyBytes?: number;
  maxBodyCount?: number;
}

const VALID_CATEGORIES = new Set<string>([
  'important',
  'code',
  'bill',
  'subscription',
  'social',
  'notification',
  'promo',
  'spam',
]);

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asNullableStr(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function asNum(v: unknown): number {
  return typeof v === 'number' ? v : Number(v ?? 0);
}

function asNullableNum(v: unknown): number | null {
  return v === null || v === undefined ? null : asNum(v);
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function appendSearchQueryCond(conds: string[], params: unknown[], q: string | undefined): void {
  const trimmed = q?.trim();
  if (!trimmed) return;
  const pat = `%${escapeLike(trimmed)}%`;
  conds.push(
    `(subject LIKE ? ESCAPE '\\' OR from_name LIKE ? ESCAPE '\\' OR from_addr LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\' OR COALESCE(summary, '') LIKE ? ESCAPE '\\')`,
  );
  params.push(pat, pat, pat, pat, pat);
}

/** 判定邮件分类是否命中筛选条件，口径与 listMessages SQL 条件保持一致 */
export function matchesCategory(
  cat: string | null | undefined,
  filter: MailCategoryFilter | undefined,
): boolean {
  const target = filter ?? 'all';
  if (target === 'all') {
    return cat !== 'promo' && cat !== 'spam';
  }
  if (target === 'filtered') {
    return cat === 'promo' || cat === 'spam';
  }
  return cat === target;
}

function rowToAi(r: Record<string, unknown>): MailAiInfo | undefined {
  const cat = asNullableStr(r.category);
  if (!cat || !VALID_CATEGORIES.has(cat)) return undefined;
  return {
    category: cat as MailCategory,
    summary: asStr(r.summary),
    importance: Math.max(0, Math.min(3, Math.round(asNum(r.importance)))),
    codes: parseJsonArray<MailCode>(r.codes),
    facts: parseJsonArray<MailFact>(r.facts),
  };
}

function rowToSummary(r: Record<string, unknown>): MailSummary {
  const fromName = asStr(r.from_name);
  const fromAddr = asStr(r.from_addr);
  const snippet = asStr(r.snippet);
  const ai = rowToAi(r);
  const out: MailSummary = {
    id: asStr(r.id),
    accountId: asStr(r.account_id),
    subject: asStr(r.subject),
    from: fromName || fromAddr ? { name: fromName, address: fromAddr } : null,
    date: asNum(r.date),
    seen: asNum(r.seen) !== 0,
    flagged: asNum(r.flagged) !== 0,
    size: asNum(r.size),
    hasAttachments: asNum(r.has_att) !== 0,
  };
  if (snippet) out.snippet = snippet;
  if (ai) out.ai = ai;
  return out;
}

function rowToMessageRow(r: Record<string, unknown>): CachedMessageRow {
  return {
    ...rowToSummary(r),
    uid: asNum(r.uid),
    uidValidity: asStr(r.uid_validity),
    aiAt: asNullableNum(r.ai_at),
    aiErr: asNullableStr(r.ai_err),
    aiAttempts: asNum(r.ai_attempts),
    notify: r.notify === null || r.notify === undefined ? null : asNum(r.notify) !== 0,
  };
}

function rowToBody(r: Record<string, unknown>): CachedBody {
  return {
    id: asStr(r.id),
    accountId: asStr(r.account_id),
    html: asStr(r.html),
    text: asStr(r.text),
    to: parseJsonArray<MailAddress>(r.to_json),
    cc: parseJsonArray<MailAddress>(r.cc_json),
    attachments: parseJsonArray<MailAttachment>(r.attachments_json),
    fetchedAt: asNum(r.fetched_at),
    bytes: asNum(r.bytes),
  };
}

function rowToSyncState(r: Record<string, unknown>): SyncStateRow {
  return {
    accountId: asStr(r.account_id),
    uidValidity: asStr(r.uid_validity),
    uidNext: asNum(r.uid_next),
    highestModseq: asNullableStr(r.highest_modseq),
    totalExists: asNum(r.total_exists),
    minUid: asNum(r.min_uid),
    lastSyncAt: asNum(r.last_sync_at),
    lastError: asNullableStr(r.last_error),
  };
}

function rowToNotice(r: Record<string, unknown>): MailNotice {
  const code = asNullableStr(r.code);
  const expiresAt = asNullableNum(r.expires_at);
  const out: MailNotice = {
    id: asStr(r.id),
    messageId: asStr(r.message_id),
    accountId: asStr(r.account_id),
    kind: asStr(r.kind) as MailNoticeKind,
    from: asStr(r.from_label),
    title: asStr(r.title),
    createdAt: asNum(r.created_at),
    read: asNum(r.read) !== 0,
  };
  if (code) out.code = code;
  if (expiresAt !== null) out.expiresAt = expiresAt;
  return out;
}

export class MailCache {
  private readonly db: SqliteDb;
  private readonly maxBodyBytes: number;
  private readonly maxBodyCount: number;
  private closed = false;
  private txDepth = 0;

  constructor(readonly file: string, opts: MailCacheOptions = {}) {
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.maxBodyCount = opts.maxBodyCount ?? DEFAULT_MAX_BODY_COUNT;
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const mod = loadSqlite();
    this.db = new mod.DatabaseSync(file);
    if (file !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    }
    this.db.exec(SCHEMA_SQL);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth += 1;
      try {
        return fn();
      } finally {
        this.txDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch { /* ignore */ }
      throw e;
    } finally {
      this.txDepth = 0;
    }
  }

  // ───────────── messages ─────────────

  /** 批量写入或更新邮件头（保留已有的 AI 整理结果与非空 snippet）；返回新增封数 */
  upsertMessages(items: readonly CachedMessageInput[]): number {
    if (items.length === 0) return 0;
    return this.transaction(() => {
      const checkStmt = this.db.prepare('SELECT 1 AS ok FROM messages WHERE id = ?');
      const stmt = this.db.prepare(
        `INSERT INTO messages (
           id, account_id, uid, uid_validity, subject, from_name, from_addr,
           date, seen, flagged, size, has_att, snippet
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           subject = excluded.subject,
           from_name = excluded.from_name,
           from_addr = excluded.from_addr,
           date = excluded.date,
           seen = excluded.seen,
           flagged = excluded.flagged,
           size = excluded.size,
           has_att = excluded.has_att,
           snippet = CASE WHEN excluded.snippet != '' THEN excluded.snippet ELSE messages.snippet END`,
      );
      let added = 0;
      for (const m of items) {
        const existed = Boolean(checkStmt.get(m.id));
        stmt.run(
          m.id,
          m.accountId,
          m.uid,
          m.uidValidity,
          m.subject,
          m.from?.name ?? '',
          m.from?.address ?? '',
          m.date,
          m.seen ? 1 : 0,
          m.flagged ? 1 : 0,
          m.size,
          m.hasAttachments ? 1 : 0,
          m.snippet ?? '',
        );
        if (!existed) added++;
      }
      return added;
    });
  }

  /** 批量刷新某账号邮件的 seen / flagged 标志 */
  updateFlags(accountId: string, updates: ReadonlyArray<{ uid: number; seen: boolean; flagged: boolean }>): void {
    if (updates.length === 0) return;
    this.transaction(() => {
      const stmt = this.db.prepare('UPDATE messages SET seen = ?, flagged = ? WHERE account_id = ? AND uid = ?');
      for (const u of updates) {
        stmt.run(u.seen ? 1 : 0, u.flagged ? 1 : 0, accountId, u.uid);
      }
    });
  }

  /** 更新单封邮件的已读状态 */
  setSeen(messageId: string, seen: boolean): void {
    this.db.prepare('UPDATE messages SET seen = ? WHERE id = ?').run(seen ? 1 : 0, messageId);
  }

  /** 获取单封邮件摘要记录 */
  getMessage(id: string): CachedMessageRow | null {
    const r = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    return r ? rowToMessageRow(r) : null;
  }

  /** 获取某账号缓存中最新的 N 封邮件的 UID（用于不支持 CONDSTORE 时刷新 flags） */
  getRecentUids(accountId: string, limit = 200): number[] {
    const rows = this.db
      .prepare('SELECT uid FROM messages WHERE account_id = ? ORDER BY date DESC, uid DESC LIMIT ?')
      .all(accountId, limit);
    return rows.map((r) => asNum(r.uid)).filter((u) => u > 0);
  }

  /** 获取某账号缓存中的邮件总数与最小 UID */
  getAccountMessageStats(accountId: string): { count: number; minUid: number; maxUid: number } {
    const r = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(MIN(uid), 0) AS min_uid, COALESCE(MAX(uid), 0) AS max_uid FROM messages WHERE account_id = ?')
      .get(accountId);
    return {
      count: asNum(r?.cnt),
      minUid: asNum(r?.min_uid),
      maxUid: asNum(r?.max_uid),
    };
  }

  /** 写入单封邮件的 AI 整理结果 */
  updateAiResult(
    id: string,
    res: {
      category: MailCategory;
      summary: string;
      importance: number;
      codes: MailCode[];
      facts: MailFact[];
      notify: boolean;
      aiAt: number;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE messages
         SET category = ?, summary = ?, importance = ?, codes = ?, facts = ?, notify = ?, ai_at = ?, ai_err = NULL
         WHERE id = ?`,
      )
      .run(
        res.category,
        res.summary,
        Math.max(0, Math.min(3, Math.round(res.importance))),
        JSON.stringify(res.codes),
        JSON.stringify(res.facts),
        res.notify ? 1 : 0,
        res.aiAt,
        id,
      );
  }

  /** 记录单封邮件 AI 整理失败（递增重试计数） */
  updateAiError(id: string, error: string, aiAt: number): void {
    this.db
      .prepare(
        `UPDATE messages
         SET ai_err = ?, ai_at = ?, ai_attempts = ai_attempts + 1
         WHERE id = ?`,
      )
      .run(error.slice(0, 500), aiAt, id);
  }

  /** 列出尚未整理且可重试（首次或失败 1 次以内）的邮件 */
  listPendingAi(limit = 50, accountId?: string): CachedMessageRow[] {
    if (accountId) {
      const rows = this.db
        .prepare(
          `SELECT * FROM messages
           WHERE account_id = ? AND category IS NULL AND (ai_err IS NULL OR ai_attempts < 2)
           ORDER BY date DESC, uid DESC
           LIMIT ?`,
        )
        .all(accountId, limit);
      return rows.map(rowToMessageRow);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE category IS NULL AND (ai_err IS NULL OR ai_attempts < 2)
         ORDER BY date DESC, uid DESC
         LIMIT ?`,
      )
      .all(limit);
    return rows.map(rowToMessageRow);
  }

  /** 按账号、分类、搜索词分页查询邮件列表（按 date 降序） */
  listMessages(query: MailCacheQuery): { items: MailSummary[]; total: number } {
    const conds: string[] = [];
    const params: unknown[] = [];

    if (query.accountIds && query.accountIds.length > 0) {
      const ph = query.accountIds.map(() => '?').join(', ');
      conds.push(`account_id IN (${ph})`);
      params.push(...query.accountIds);
    }

    const cat = query.category ?? 'all';
    if (cat === 'all') {
      conds.push(`(category IS NULL OR category NOT IN ('promo', 'spam'))`);
    } else if (cat === 'filtered') {
      conds.push(`category IN ('promo', 'spam')`);
    } else {
      conds.push(`category = ?`);
      params.push(cat);
    }

    appendSearchQueryCond(conds, params, query.q);

    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM messages ${where}`).get(...params);
    const total = asNum(countRow?.cnt);

    const pageConds = [...conds];
    const pageParams = [...params];
    if (typeof query.before === 'number' && Number.isFinite(query.before)) {
      pageConds.push('date < ?');
      pageParams.push(query.before);
    }
    const pageWhere = pageConds.length > 0 ? `WHERE ${pageConds.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(query.limit)));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));

    const rows = this.db
      .prepare(`SELECT * FROM messages ${pageWhere} ORDER BY date DESC, uid DESC LIMIT ? OFFSET ?`)
      .all(...pageParams, limit, offset);

    return {
      items: rows.map(rowToSummary),
      total,
    };
  }

  /** 分类计数：all 不含 promo 和 spam；filtered = promo + spam；传入 q 时仅统计命中搜索词的行 */
  getCounts(accountIds?: string[], q?: string): Record<MailCategoryFilter, number> {
    const counts: Record<MailCategoryFilter, number> = {
      all: 0,
      important: 0,
      code: 0,
      bill: 0,
      subscription: 0,
      filtered: 0,
    };
    const conds: string[] = [];
    const params: unknown[] = [];
    if (accountIds && accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(', ');
      conds.push(`account_id IN (${ph})`);
      params.push(...accountIds);
    }
    appendSearchQueryCond(conds, params, q);
    const where = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';
    const sql = `SELECT category, COUNT(*) AS cnt FROM messages${where} GROUP BY category`;
    const rows = this.db.prepare(sql).all(...params);
    for (const r of rows) {
      const cat = asNullableStr(r.category);
      const cnt = asNum(r.cnt);
      if (cat === 'promo' || cat === 'spam') {
        counts.filtered += cnt;
      } else {
        counts.all += cnt;
        if (cat === 'important' || cat === 'code' || cat === 'bill' || cat === 'subscription') {
          counts[cat] += cnt;
        }
      }
    }
    return counts;
  }

  /** 各账号未读数（不含 promo / spam） */
  getUnreadCounts(accountIds?: string[]): Record<string, number> {
    const out: Record<string, number> = {};
    if (accountIds) {
      for (const id of accountIds) out[id] = 0;
    }
    let sql = `SELECT account_id, COUNT(*) AS cnt FROM messages WHERE seen = 0 AND (category IS NULL OR category NOT IN ('promo', 'spam'))`;
    const params: unknown[] = [];
    if (accountIds && accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(', ');
      sql += ` AND account_id IN (${ph})`;
      params.push(...accountIds);
    }
    sql += ' GROUP BY account_id';
    const rows = this.db.prepare(sql).all(...params);
    for (const r of rows) {
      out[asStr(r.account_id)] = asNum(r.cnt);
    }
    return out;
  }

  // ───────────── bodies (LRU) ─────────────

  getBody(id: string, touchAt?: number): CachedBody | null {
    const r = this.db.prepare('SELECT * FROM bodies WHERE id = ?').get(id);
    if (!r) return null;
    if (touchAt !== undefined) {
      this.db.prepare('UPDATE bodies SET fetched_at = ? WHERE id = ?').run(touchAt, id);
    }
    return rowToBody(r);
  }

  hasBody(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM bodies WHERE id = ?').get(id));
  }

  putBody(body: Omit<CachedBody, 'bytes'>): void {
    const toJson = JSON.stringify(body.to);
    const ccJson = JSON.stringify(body.cc);
    const attachmentsJson = JSON.stringify(body.attachments);
    const bytes =
      Buffer.byteLength(body.html, 'utf8') +
      Buffer.byteLength(body.text, 'utf8') +
      Buffer.byteLength(toJson, 'utf8') +
      Buffer.byteLength(ccJson, 'utf8') +
      Buffer.byteLength(attachmentsJson, 'utf8');

    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO bodies (id, account_id, html, text, to_json, cc_json, attachments_json, fetched_at, bytes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             html = excluded.html,
             text = excluded.text,
             to_json = excluded.to_json,
             cc_json = excluded.cc_json,
             attachments_json = excluded.attachments_json,
             fetched_at = excluded.fetched_at,
             bytes = excluded.bytes`,
        )
        .run(body.id, body.accountId, body.html, body.text, toJson, ccJson, attachmentsJson, body.fetchedAt, bytes);
      this.evictBodiesIfNeeded();
    });
  }

  private evictBodiesIfNeeded(): void {
    const stats = this.db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS total FROM bodies').get();
    let count = asNum(stats?.cnt);
    let totalBytes = asNum(stats?.total);
    if (count <= this.maxBodyCount && totalBytes <= this.maxBodyBytes) return;

    const delStmt = this.db.prepare('DELETE FROM bodies WHERE id = ?');
    const oldest = this.db
      .prepare('SELECT id, bytes FROM bodies ORDER BY fetched_at ASC, rowid ASC')
      .all();
    for (const row of oldest) {
      if (count <= this.maxBodyCount && totalBytes <= this.maxBodyBytes) break;
      delStmt.run(asStr(row.id));
      count--;
      totalBytes -= asNum(row.bytes);
    }
  }

  getBodyStats(): { count: number; bytes: number } {
    const stats = this.db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS total FROM bodies').get();
    return { count: asNum(stats?.cnt), bytes: asNum(stats?.total) };
  }

  // ───────────── sync_state ─────────────

  getSyncState(accountId: string): SyncStateRow | null {
    const r = this.db.prepare('SELECT * FROM sync_state WHERE account_id = ?').get(accountId);
    return r ? rowToSyncState(r) : null;
  }

  listSyncStates(accountIds?: string[]): SyncStateRow[] {
    if (accountIds && accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(', ');
      const rows = this.db.prepare(`SELECT * FROM sync_state WHERE account_id IN (${ph})`).all(...accountIds);
      return rows.map(rowToSyncState);
    }
    const rows = this.db.prepare('SELECT * FROM sync_state').all();
    return rows.map(rowToSyncState);
  }

  upsertSyncState(state: SyncStateRow): void {
    this.db
      .prepare(
        `INSERT INTO sync_state (account_id, uid_validity, uid_next, highest_modseq, total_exists, min_uid, last_sync_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           uid_validity = excluded.uid_validity,
           uid_next = excluded.uid_next,
           highest_modseq = excluded.highest_modseq,
           total_exists = excluded.total_exists,
           min_uid = excluded.min_uid,
           last_sync_at = excluded.last_sync_at,
           last_error = excluded.last_error`,
      )
      .run(
        state.accountId,
        state.uidValidity,
        state.uidNext,
        state.highestModseq,
        state.totalExists,
        state.minUid,
        state.lastSyncAt,
        state.lastError,
      );
  }

  setSyncError(accountId: string, error: string): void {
    const prev = this.getSyncState(accountId);
    if (prev) {
      this.db.prepare('UPDATE sync_state SET last_error = ? WHERE account_id = ?').run(error, accountId);
    } else {
      this.upsertSyncState({
        accountId,
        uidValidity: '',
        uidNext: 0,
        highestModseq: null,
        totalExists: 0,
        minUid: 0,
        lastSyncAt: 0,
        lastError: error,
      });
    }
  }

  // ───────────── notices ─────────────

  /** 写入一条通知（按 message_id 去重），最多保留最近 50 条；返回是否新插入 */
  insertNotice(notice: MailNotice): boolean {
    return this.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO notices (id, message_id, account_id, kind, from_label, title, code, created_at, expires_at, read)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          notice.id,
          notice.messageId,
          notice.accountId,
          notice.kind,
          notice.from,
          notice.title,
          notice.code ?? null,
          notice.createdAt,
          notice.expiresAt ?? null,
          notice.read ? 1 : 0,
        );
      if (Number(res.changes) === 0) return false;
      this.db
        .prepare(
          `DELETE FROM notices WHERE id NOT IN (
             SELECT id FROM notices ORDER BY created_at DESC, rowid DESC LIMIT ?
           )`,
        )
        .run(MAX_STORED_NOTICES);
      return true;
    });
  }

  hasNoticeForMessage(messageId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM notices WHERE message_id = ?').get(messageId));
  }

  /** 返回最近 ≤ limit 条通知，自动过滤掉已过期的验证码通知 */
  listNotices(now: number, limit = MAIL_NOTICE_LIMIT): MailNotice[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM notices
         WHERE NOT (kind = 'code' AND expires_at IS NOT NULL AND expires_at <= ?)
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(now, limit);
    return rows.map(rowToNotice);
  }

  /** 标记通知已读；不传 ids 或传空数组表示全部标已读 */
  markNoticesRead(ids?: readonly string[]): void {
    if (ids && ids.length > 0) {
      const ph = ids.map(() => '?').join(', ');
      this.db.prepare(`UPDATE notices SET read = 1 WHERE id IN (${ph})`).run(...ids);
    } else {
      this.db.prepare('UPDATE notices SET read = 1 WHERE read = 0').run();
    }
  }

  // ───────────── account lifecycle ─────────────

  /** uidValidity 变更时清理该账号的邮件、正文和通知（保留 sync_state 由调用方覆盖） */
  clearAccountData(accountId: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM bodies WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM notices WHERE account_id = ?').run(accountId);
    });
  }

  /** 删除账号时级联清理所有关联数据 */
  clearAccount(accountId: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM bodies WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM notices WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM sync_state WHERE account_id = ?').run(accountId);
    });
  }
}
