// 邮件本地 SQLite 缓存层（<mailDir>/cache.db，WAL 模式）。
// 沿用 server/src/collab/db.ts 的 createRequire 惰性加载 node:sqlite。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { MAIL_NOTICE_LIMIT } from '@cosyee/shared';
import type {
  MailAddress,
  MailAiInfo,
  MailArchivedItem,
  MailAttachment,
  MailBatchFilter,
  MailCategory,
  MailCategoryFilter,
  MailCode,
  MailDigestContent,
  MailDigestDetail,
  MailDigestEntry,
  MailDigestKind,
  MailDigestStatus,
  MailDigestSummary,
  MailFact,
  MailNotice,
  MailNoticeKind,
  MailSummary,
} from './types.js';
import { extractLocalCodes, htmlToPlainText } from './localCodes.js';
import { decodeMessageId, encodeMessageId } from './imap.js';

export const DEFAULT_MAX_BODY_BYTES = 300 * 1024 * 1024; // 300 MB
export const DEFAULT_MAX_BODY_COUNT = 2000;
export const MAX_STORED_NOTICES = 50;
export const MAX_STORED_DIGESTS = 60;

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
  notice_sent INTEGER NOT NULL DEFAULT 0,
  ai_at INTEGER,
  ai_err TEXT,
  ai_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_acc_date ON messages(account_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_messages_cat_date ON messages(category, date DESC);
CREATE INDEX IF NOT EXISTS idx_messages_acc_uid ON messages(account_id, uid);
CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date DESC);

CREATE TABLE IF NOT EXISTS archived_messages (
  account_id TEXT NOT NULL,
  uid_validity TEXT NOT NULL,
  uid INTEGER NOT NULL,
  archived_at INTEGER NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  date INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, uid_validity, uid)
);
CREATE INDEX IF NOT EXISTS idx_archived_at ON archived_messages(archived_at DESC);

CREATE TABLE IF NOT EXISTS digests (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  period_key TEXT NOT NULL UNIQUE,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  overview TEXT NOT NULL DEFAULT '',
  content_json TEXT,
  model TEXT,
  error TEXT,
  message_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_digests_created ON digests(created_at DESC);

CREATE TABLE IF NOT EXISTS digest_entries (
  digest_id TEXT NOT NULL,
  ord INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  date INTEGER NOT NULL DEFAULT 0,
  category TEXT,
  importance INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (digest_id, ord)
);
CREATE INDEX IF NOT EXISTS idx_digest_entries_msg ON digest_entries(message_id);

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

export interface SaveDigestInput {
  id: string;
  kind: MailDigestKind;
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  createdAt: number;
  status: MailDigestStatus;
  title: string;
  overview: string;
  content: MailDigestContent | null;
  model: string | null;
  error: string | null;
  messageCount: number;
  entries: Array<{
    ord: number;
    messageId: string;
    accountId: string;
    subject: string;
    fromName: string;
    fromAddr: string;
    date: number;
    category: MailCategory | null;
    importance: number;
    summary: string;
  }>;
}

export interface DigestCandidatesResult {
  items: CachedMessageRow[];
  total: number;
  filteredCount: number;
  byCategory: Partial<Record<MailCategory, number>>;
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
  else {
    const codes = parseJsonArray<MailCode>(r.codes);
    if (codes.length) out.localCodes = codes;
  }
  const error = asNullableStr(r.ai_err);
  if (error) out.aiError = error;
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

function rowToArchivedItem(r: Record<string, unknown>): MailArchivedItem {
  const accountId = asStr(r.account_id);
  const uidValidity = asStr(r.uid_validity);
  const uid = asNum(r.uid);
  const fromName = asStr(r.from_name);
  const fromAddr = asStr(r.from_addr);
  return {
    id: encodeMessageId(accountId, uidValidity, uid),
    accountId,
    uidValidity,
    uid,
    archivedAt: asNum(r.archived_at),
    subject: asStr(r.subject),
    from: fromName || fromAddr ? { name: fromName, address: fromAddr } : null,
    date: asNum(r.date),
  };
}

function rowToDigestSummary(r: Record<string, unknown>): MailDigestSummary {
  return {
    id: asStr(r.id),
    kind: (asStr(r.kind) === 'weekly' ? 'weekly' : 'daily') as MailDigestKind,
    periodKey: asStr(r.period_key),
    periodStart: asNum(r.period_start),
    periodEnd: asNum(r.period_end),
    createdAt: asNum(r.created_at),
    status: (asStr(r.status) || 'ready') as MailDigestStatus,
    title: asStr(r.title),
    overview: asStr(r.overview),
    model: asNullableStr(r.model),
    error: asNullableStr(r.error),
    messageCount: asNum(r.message_count),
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

const LOCAL_BODY_PREVIEW_CHARS = 16_384;

// 验证码筛选也包含尚未分类或已归入其他正常分类的含码邮件。
const CODE_FILTER = "(category = 'code' OR ((category IS NULL OR category NOT IN ('promo', 'spam')) AND codes IS NOT NULL AND codes != '[]'))";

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
    // 旧库从仍可见的通知恢复标记。标记随邮件归档、账号清理或 UIDVALIDITY 换代一起删除。
    if (!this.db.prepare('PRAGMA table_info(messages)').all().some((row) => row.name === 'notice_sent')) {
      this.transaction(() => {
        this.db.exec('ALTER TABLE messages ADD COLUMN notice_sent INTEGER NOT NULL DEFAULT 0');
        this.db.exec('UPDATE messages SET notice_sent = 1 WHERE id IN (SELECT message_id FROM notices)');
      });
    }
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

  /** 批量写入或更新邮件头（保留已有的 AI 整理结果与非空 snippet；自动跳过已归档墓碑）；返回新增封数 */
  upsertMessages(items: readonly CachedMessageInput[]): number {
    if (items.length === 0) return 0;
    return this.transaction(() => {
      const archivedStmt = this.db.prepare(
        'SELECT 1 AS ok FROM archived_messages WHERE account_id = ? AND uid_validity = ? AND uid = ?',
      );
      const checkStmt = this.db.prepare('SELECT 1 AS ok FROM messages WHERE id = ?');
      const stmt = this.db.prepare(
        `INSERT INTO messages (
           id, account_id, uid, uid_validity, subject, from_name, from_addr,
           date, seen, flagged, size, has_att, snippet, codes
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           subject = excluded.subject,
           from_name = excluded.from_name,
           from_addr = excluded.from_addr,
           date = excluded.date,
           seen = excluded.seen,
           flagged = excluded.flagged,
           size = excluded.size,
           has_att = excluded.has_att,
           codes = CASE WHEN messages.category IS NULL THEN COALESCE(messages.codes, excluded.codes) ELSE messages.codes END,
           snippet = CASE WHEN excluded.snippet != '' THEN excluded.snippet ELSE messages.snippet END`,
      );
      let added = 0;
      for (const m of items) {
        if (archivedStmt.get(m.accountId, m.uidValidity, m.uid)) continue;
        const existed = Boolean(checkStmt.get(m.id));
        const codes = extractLocalCodes(m.subject, m.snippet ?? '');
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
          codes.length ? JSON.stringify(codes) : null,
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

  /** 批量更新邮件的已读状态 */
  setSeenBatch(messageIds: readonly string[], seen: boolean): void {
    if (messageIds.length === 0) return;
    this.transaction(() => {
      const stmt = this.db.prepare('UPDATE messages SET seen = ? WHERE id = ?');
      const val = seen ? 1 : 0;
      for (const id of messageIds) {
        stmt.run(val, id);
      }
    });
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

  saveLocalCodes(id: string, codes: MailCode[]): void {
    this.db.prepare(`UPDATE messages SET codes = ? WHERE id = ?
      AND (category IS NULL OR codes IS NULL OR codes = '[]')`).run(JSON.stringify(codes), id);
  }

  resetAi(id: string): void {
    this.db.prepare(`UPDATE messages SET ai_err = NULL, ai_attempts = 0, ai_at = NULL,
      codes = CASE WHEN category IS NULL THEN codes END,
      category = NULL, summary = NULL, importance = NULL, facts = NULL, notify = NULL WHERE id = ?`).run(id);
  }

  resetRecentAiFailures(now: number): string[] {
    // 换路线时限制模型用量，只补最近一周内最新的 200 封未归档失败邮件。
    return this.db.prepare(`UPDATE messages SET ai_attempts = 0 WHERE id IN (
      SELECT id FROM messages WHERE ai_err IS NOT NULL AND category IS NULL AND date >= ?
        AND NOT EXISTS (SELECT 1 FROM archived_messages a WHERE a.account_id = messages.account_id
          AND a.uid_validity = messages.uid_validity AND a.uid = messages.uid)
      ORDER BY date DESC, uid DESC LIMIT 200
    ) RETURNING id`).all(now - 7 * 86_400_000).map((row) => asStr(row.id));
  }

  /** 记录单封邮件 AI 整理失败（递增重试计数） */
  updateAiError(id: string, error: string): void {
    this.db
      .prepare(
        `UPDATE messages
         SET ai_err = ?, ai_at = NULL, ai_attempts = ai_attempts + 1
         WHERE id = ?`,
      )
      .run(error.slice(0, 500), id);
  }

  /** 列出尚未整理且可重试（首次或失败 1 次以内）的邮件（排除已归档） */
  listPendingAi(limit = 50, accountId?: string): CachedMessageRow[] {
    const notArchived = `NOT EXISTS (
      SELECT 1 FROM archived_messages a
      WHERE a.account_id = messages.account_id
        AND a.uid_validity = messages.uid_validity
        AND a.uid = messages.uid
    )`;
    if (accountId) {
      const rows = this.db
        .prepare(
          `SELECT * FROM messages
           WHERE account_id = ? AND category IS NULL AND (ai_err IS NULL OR ai_attempts < 2) AND ${notArchived}
           ORDER BY date DESC, uid DESC
           LIMIT ?`,
        )
        .all(accountId, limit);
      return rows.map(rowToMessageRow);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE category IS NULL AND (ai_err IS NULL OR ai_attempts < 2) AND ${notArchived}
         ORDER BY date DESC, uid DESC
         LIMIT ?`,
      )
      .all(limit);
    return rows.map(rowToMessageRow);
  }

  /** 按批量筛选条件查询匹配的邮件 id（按 date 降序） */
  queryMessageIds(filter: MailBatchFilter, options: { forArchive?: boolean } = {}): string[] {
    const conds: string[] = [];
    const params: unknown[] = [];

    if (filter.accountId?.trim()) {
      conds.push('account_id = ?');
      params.push(filter.accountId.trim());
    }
    if (filter.category) {
      // 归档时让 code 走下方精确分类匹配，避免连带归档含码的账单、重要邮件和待分类邮件。
      if (filter.category === 'all') {
        conds.push(`(category IS NULL OR category NOT IN ('promo', 'spam'))`);
      } else if (filter.category === 'code' && !options.forArchive) {
        conds.push(CODE_FILTER);
      } else if (filter.category === 'filtered') {
        conds.push(`category IN ('promo', 'spam')`);
      } else {
        conds.push('category = ?');
        params.push(filter.category);
      }
    }
    if (filter.fromAddr?.trim()) {
      conds.push('LOWER(from_addr) = LOWER(?)');
      params.push(filter.fromAddr.trim());
    }
    if (typeof filter.before === 'number' && Number.isFinite(filter.before)) {
      conds.push('date < ?');
      params.push(filter.before);
    }
    appendSearchQueryCond(conds, params, filter.q);

    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT id FROM messages ${where} ORDER BY date DESC, uid DESC`)
      .all(...params);
    return rows.map((r) => asStr(r.id));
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
    } else if (cat === 'code') {
      conds.push(CODE_FILTER);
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
      items: rows.map((row) => {
        const item = rowToSummary(row);
        // 列表行只读取 ai.codes。数据库和整理队列仍以空分类表示待处理。
        if (item.localCodes?.length) {
          item.ai = { category: 'code', codes: item.localCodes, summary: '', facts: [], importance: 0 };
        }
        return item;
      }),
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
    const sql = `SELECT category, COUNT(*) AS cnt, COUNT(*) FILTER (WHERE ${CODE_FILTER}) AS code_count FROM messages${where} GROUP BY category`;
    const rows = this.db.prepare(sql).all(...params);
    for (const r of rows) {
      const cat = asNullableStr(r.category);
      const cnt = asNum(r.cnt);
      if (cat === 'promo' || cat === 'spam') {
        counts.filtered += cnt;
      } else {
        counts.all += cnt;
        counts.code += asNum(r.code_count);
        if (cat === 'important' || cat === 'bill' || cat === 'subscription') {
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
      // 预取逐封完成时即补识别，不等待整批正文或模型返回。
      const row = this.db.prepare(`SELECT subject, snippet, codes FROM messages WHERE id = ?
        AND (category IS NULL OR codes IS NULL OR codes = '[]')`).get(body.id);
      if (row) {
        const subject = asStr(row.subject);
        // 已有主题或片段命中时保留首屏结果。长正文剩余部分交给后台整理时检查。
        if (!row.codes || row.codes === '[]' || !extractLocalCodes(subject, asStr(row.snippet)).length) {
          const text = body.text.slice(0, LOCAL_BODY_PREVIEW_CHARS).trim()
            || htmlToPlainText(body.html.slice(0, LOCAL_BODY_PREVIEW_CHARS));
          const codes = extractLocalCodes(subject, text);
          if (codes.length) this.saveLocalCodes(body.id, codes);
        }
      }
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

  updateSyncPaging(accountId: string, minUid: number, totalExists: number): void {
    this.db.prepare('UPDATE sync_state SET min_uid = MIN(min_uid, ?), total_exists = ? WHERE account_id = ?')
      .run(minUid, totalExists, accountId);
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
      if (this.hasNoticeForMessage(notice.messageId)) return false;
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
      this.db.prepare('UPDATE messages SET notice_sent = 1 WHERE id = ?').run(notice.messageId);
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
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM messages WHERE id = ? AND notice_sent = 1').get(messageId));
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

  // ───────────── archived_messages (本地归档墓碑) ─────────────

  /** 批量本地归档：事务内写墓碑（含主题/发件人/时间快照）并删除 messages / bodies / notices；返回归档封数 */
  archiveMessages(ids: readonly string[], archivedAt = Date.now()): number {
    if (ids.length === 0) return 0;
    return this.transaction(() => {
      const getMsgStmt = this.db.prepare('SELECT subject, from_name, from_addr, date FROM messages WHERE id = ?');
      const upsertTombStmt = this.db.prepare(
        `INSERT INTO archived_messages (
           account_id, uid_validity, uid, archived_at, subject, from_name, from_addr, date
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id, uid_validity, uid) DO UPDATE SET
           archived_at = excluded.archived_at,
           subject = CASE WHEN excluded.subject != '' THEN excluded.subject ELSE archived_messages.subject END,
           from_name = CASE WHEN excluded.from_name != '' THEN excluded.from_name ELSE archived_messages.from_name END,
           from_addr = CASE WHEN excluded.from_addr != '' THEN excluded.from_addr ELSE archived_messages.from_addr END,
           date = CASE WHEN excluded.date != 0 THEN excluded.date ELSE archived_messages.date END`,
      );
      const checkTombStmt = this.db.prepare(
        'SELECT 1 AS ok FROM archived_messages WHERE account_id = ? AND uid_validity = ? AND uid = ?',
      );
      const delMsgStmt = this.db.prepare('DELETE FROM messages WHERE id = ?');
      const delBodyStmt = this.db.prepare('DELETE FROM bodies WHERE id = ?');
      const delNoticeStmt = this.db.prepare('DELETE FROM notices WHERE message_id = ?');

      const seen = new Set<string>();
      let count = 0;
      for (const rawId of ids) {
        if (!rawId || seen.has(rawId)) continue;
        seen.add(rawId);
        const parsed = decodeMessageId(rawId);
        if (!parsed) continue;
        const msgRow = getMsgStmt.get(rawId);
        const alreadyArchived = Boolean(checkTombStmt.get(parsed.accountId, parsed.uidValidity, parsed.uid));
        upsertTombStmt.run(
          parsed.accountId,
          parsed.uidValidity,
          parsed.uid,
          archivedAt,
          msgRow ? asStr(msgRow.subject) : '',
          msgRow ? asStr(msgRow.from_name) : '',
          msgRow ? asStr(msgRow.from_addr) : '',
          msgRow ? asNum(msgRow.date) : 0,
        );
        delMsgStmt.run(rawId);
        delBodyStmt.run(rawId);
        delNoticeStmt.run(rawId);
        if (!alreadyArchived || msgRow) count++;
      }
      return count;
    });
  }

  /** 批量取消归档（删除墓碑，下次同步或补拉时回来）；返回实际删除的墓碑数 */
  unarchive(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    return this.transaction(() => {
      const delStmt = this.db.prepare(
        'DELETE FROM archived_messages WHERE account_id = ? AND uid_validity = ? AND uid = ?',
      );
      const seen = new Set<string>();
      let count = 0;
      for (const rawId of ids) {
        if (!rawId || seen.has(rawId)) continue;
        seen.add(rawId);
        const parsed = decodeMessageId(rawId);
        if (!parsed) continue;
        const res = delStmt.run(parsed.accountId, parsed.uidValidity, parsed.uid);
        count += Number(res.changes);
      }
      return count;
    });
  }

  /** 判断单封邮件是否已本地归档 */
  isArchived(id: string): boolean {
    const parsed = decodeMessageId(id);
    if (!parsed) return false;
    return Boolean(
      this.db
        .prepare('SELECT 1 AS ok FROM archived_messages WHERE account_id = ? AND uid_validity = ? AND uid = ?')
        .get(parsed.accountId, parsed.uidValidity, parsed.uid),
    );
  }

  /** 过滤掉已归档的邮件 id，返回未归档的 id 列表 */
  filterArchived(ids: readonly string[]): string[] {
    if (ids.length === 0) return [];
    const archived = this.getArchivedSet(ids);
    return ids.filter((id) => !archived.has(id));
  }

  /** 返回给定 id 列表中已归档的 id 集合 */
  getArchivedSet(ids: readonly string[]): Set<string> {
    const out = new Set<string>();
    if (ids.length === 0) return out;
    const stmt = this.db.prepare(
      'SELECT 1 AS ok FROM archived_messages WHERE account_id = ? AND uid_validity = ? AND uid = ?',
    );
    for (const id of ids) {
      const parsed = decodeMessageId(id);
      if (!parsed) continue;
      if (stmt.get(parsed.accountId, parsed.uidValidity, parsed.uid)) {
        out.add(id);
      }
    }
    return out;
  }

  /** 已归档邮件数量（可按单账号或账号列表过滤） */
  archivedCount(accountIds?: string | readonly string[]): number {
    if (typeof accountIds === 'string') {
      const r = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM archived_messages WHERE account_id = ?')
        .get(accountIds);
      return asNum(r?.cnt);
    }
    if (Array.isArray(accountIds) && accountIds.length > 0) {
      const ph = accountIds.map(() => '?').join(', ');
      const r = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM archived_messages WHERE account_id IN (${ph})`)
        .get(...accountIds);
      return asNum(r?.cnt);
    }
    const r = this.db.prepare('SELECT COUNT(*) AS cnt FROM archived_messages').get();
    return asNum(r?.cnt);
  }

  /** 分页列出已归档墓碑（按归档时间倒序） */
  listArchived(opts: { accountId?: string; limit?: number; offset?: number } = {}): {
    items: MailArchivedItem[];
    total: number;
  } {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (opts.accountId?.trim()) {
      conds.push('account_id = ?');
      params.push(opts.accountId.trim());
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM archived_messages ${where}`).get(...params);
    const total = asNum(countRow?.cnt);
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const rows = this.db
      .prepare(`SELECT * FROM archived_messages ${where} ORDER BY archived_at DESC, date DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { items: rows.map(rowToArchivedItem), total };
  }

  // ───────────── digests (定期整理) ─────────────

  /** 查询周期内的候选邮件（promo/spam 仅计数不入列表），按重要度与时间降序截断 limit 封 */
  listDigestCandidates(opts: { since: number; until: number; limit?: number }): DigestCandidatesResult {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 200)));
    const statRows = this.db
      .prepare('SELECT category, COUNT(*) AS cnt FROM messages WHERE date >= ? AND date < ? GROUP BY category')
      .all(opts.since, opts.until);

    let total = 0;
    let filteredCount = 0;
    const byCategory: Partial<Record<MailCategory, number>> = {};
    for (const r of statRows) {
      const cat = asNullableStr(r.category);
      const cnt = asNum(r.cnt);
      total += cnt;
      if (cat && VALID_CATEGORIES.has(cat)) {
        const c = cat as MailCategory;
        byCategory[c] = (byCategory[c] ?? 0) + cnt;
        if (c === 'promo' || c === 'spam') {
          filteredCount += cnt;
        }
      }
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE date >= ? AND date < ?
           AND (category IS NULL OR category NOT IN ('promo', 'spam'))
         ORDER BY COALESCE(importance, 1) DESC, date DESC, uid DESC
         LIMIT ?`,
      )
      .all(opts.since, opts.until, limit);

    return {
      items: rows.map(rowToMessageRow),
      total,
      filteredCount,
      byCategory,
    };
  }

  /** 判断某周期是否已有整理记录 */
  hasDigestForPeriod(periodKey: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM digests WHERE period_key = ?').get(periodKey));
  }

  /** 保存一份定期整理及其条目快照，并裁剪保留最近 60 份 */
  saveDigest(input: SaveDigestInput): void {
    this.transaction(() => {
      const existing = this.db
        .prepare('SELECT id FROM digests WHERE period_key = ?')
        .get(input.periodKey);
      if (existing) {
        const oldId = asStr(existing.id);
        this.db.prepare('DELETE FROM digest_entries WHERE digest_id = ?').run(oldId);
        this.db.prepare('DELETE FROM digests WHERE id = ?').run(oldId);
      }

      this.db
        .prepare(
          `INSERT INTO digests (
             id, kind, period_key, period_start, period_end, created_at,
             status, title, overview, content_json, model, error, message_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.kind,
          input.periodKey,
          input.periodStart,
          input.periodEnd,
          input.createdAt,
          input.status,
          input.title,
          input.overview,
          input.content ? JSON.stringify(input.content) : null,
          input.model,
          input.error,
          input.messageCount,
        );

      const entryStmt = this.db.prepare(
        `INSERT INTO digest_entries (
           digest_id, ord, message_id, account_id, subject, from_name, from_addr,
           date, category, importance, summary
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const e of input.entries) {
        entryStmt.run(
          input.id,
          e.ord,
          e.messageId,
          e.accountId,
          e.subject,
          e.fromName,
          e.fromAddr,
          e.date,
          e.category,
          e.importance,
          e.summary,
        );
      }

      this.db
        .prepare(
          `DELETE FROM digests WHERE id NOT IN (
             SELECT id FROM digests ORDER BY created_at DESC, rowid DESC LIMIT ?
           )`,
        )
        .run(MAX_STORED_DIGESTS);
      this.db
        .prepare('DELETE FROM digest_entries WHERE digest_id NOT IN (SELECT id FROM digests)')
        .run();
    });
  }

  /** 列出历史整理摘要（按创建时间倒序） */
  listDigests(limit = MAX_STORED_DIGESTS, offset = 0): MailDigestSummary[] {
    const lim = Math.max(1, Math.min(MAX_STORED_DIGESTS, Math.floor(limit)));
    const off = Math.max(0, Math.floor(offset));
    const rows = this.db
      .prepare('SELECT * FROM digests ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?')
      .all(lim, off);
    return rows.map(rowToDigestSummary);
  }

  /** 读取单份整理详情（条目的 archived 字段实时按 archived_messages 墓碑判断） */
  getDigest(id: string): MailDigestDetail | null {
    const row = this.db.prepare('SELECT * FROM digests WHERE id = ?').get(id);
    if (!row) return null;
    const summary = rowToDigestSummary(row);
    let content: MailDigestContent | null = null;
    const rawContent = asNullableStr(row.content_json);
    if (rawContent) {
      try {
        content = JSON.parse(rawContent) as MailDigestContent;
      } catch {
        content = null;
      }
    }
    const entryRows = this.db
      .prepare('SELECT * FROM digest_entries WHERE digest_id = ? ORDER BY ord ASC')
      .all(id);
    const msgIds = entryRows.map((r) => asStr(r.message_id));
    const archivedSet = this.getArchivedSet(msgIds);
    const entries: MailDigestEntry[] = entryRows.map((r) => {
      const fromName = asStr(r.from_name);
      const fromAddr = asStr(r.from_addr);
      const cat = asNullableStr(r.category);
      const messageId = asStr(r.message_id);
      return {
        ord: asNum(r.ord),
        messageId,
        accountId: asStr(r.account_id),
        subject: asStr(r.subject),
        from: fromName || fromAddr ? { name: fromName, address: fromAddr } : null,
        date: asNum(r.date),
        category: cat && VALID_CATEGORIES.has(cat) ? (cat as MailCategory) : null,
        importance: asNum(r.importance),
        summary: asStr(r.summary),
        archived: archivedSet.has(messageId),
      };
    });
    return { ...summary, content, entries };
  }

  // ───────────── account lifecycle ─────────────

  /** uidValidity 变更时清理该账号的邮件、正文、通知与旧墓碑（保留 sync_state 由调用方覆盖） */
  clearAccountData(accountId: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM bodies WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM notices WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM archived_messages WHERE account_id = ?').run(accountId);
    });
  }

  /** 删除账号时级联清理所有关联数据 */
  clearAccount(accountId: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM bodies WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM notices WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM archived_messages WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM sync_state WHERE account_id = ?').run(accountId);
    });
  }
}
