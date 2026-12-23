// 订阅用量账本：SQLite 持久化存储（node:sqlite）。
// 设计原则：
// - 绝对不能影响正常请求：所有写入先入内存队列，定期（默认 2s）或满 200 条异步批量事务落盘；
// - 队列上限（默认 5000）溢出丢弃最旧条目，防止极端情况下内存膨胀；
// - 任何异常（建库失败、写库失败、查询失败）只在内部吞掉，自动停用账本并只打一次警告日志；
// - 保留 180 天数据，启动时和每天定时清理一次。
import fs from 'node:fs';
import { beginSpan } from '../observability/host.js';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import type { LedgerAccountKind, LedgerBackend, LedgerLayer, LedgerWindowKind } from '@cosyee/shared';
import { cosyeeHome } from '../paths.js';
import { scheduler } from '../scheduler/index.js';
import type { LedgerRequest, LedgerSink, LedgerSnapshot } from './sink.js';

const require = createRequire(import.meta.url);
function loadSqlite(): { DatabaseSync: typeof DatabaseSync } {
  return require('node:sqlite') as { DatabaseSync: typeof DatabaseSync };
}

export const RETENTION_DAYS = 180;
export const RETENTION_MS = RETENTION_DAYS * 24 * 3600_000;
const DAY_MS = 24 * 3600_000;
const DEFAULT_FLUSH_INTERVAL_MS = 2000;
const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_MAX_QUEUE = 5000;
let nextStoreId = 0;
/** 进程退出时尽力 flush 的时间预算（毫秒），避免拖慢退出 */
const EXIT_FLUSH_BUDGET_MS = 100;

type QueueItem =
  | { type: 'request'; data: LedgerRequest }
  | { type: 'snapshot'; data: LedgerSnapshot };

export interface LedgerStoreOptions {
  onCommitted?: (row: LedgerRequest) => void;
  /** SQLite 文件路径，默认 ~/.cosyee/usage-ledger.sqlite；测试可传 ':memory:' */
  path?: string;
  now?: () => number;
  flushIntervalMs?: number;
  batchSize?: number;
  maxQueue?: number;
}

export function requestFromRow(row: Record<string, unknown>): LedgerRequest {
  return {
    backend: row.backend as LedgerBackend,
    id: String(row.id),
    at: Number(row.at),
    account: String(row.account),
    accountKind: row.account_kind as LedgerAccountKind,
    session: row.session == null ? null : String(row.session),
    layer: row.layer as LedgerLayer,
    agent: row.agent == null ? null : String(row.agent),
    toolUseId: row.tool_use_id == null ? null : String(row.tool_use_id),
    model: row.model == null ? null : String(row.model),
    effort: row.effort == null ? null : String(row.effort),
    input: Number(row.input),
    create5m: Number(row.create5m),
    create1h: Number(row.create1h),
    read: Number(row.read),
    output: Number(row.output),
    reasoning: Number(row.reasoning),
    fast: Number(row.fast) !== 0,
    usGeo: Number(row.us_geo) !== 0,
    estimated: Number(row.estimated) !== 0,
    allocated: Number(row.allocated) !== 0,
    ...(Number(row.credits) > 0 ? { credits: Number(row.credits) } : {}),
  };
}

export function snapshotFromRow(row: Record<string, unknown>): LedgerSnapshot {
  return {
    backend: row.backend as LedgerBackend,
    account: String(row.account),
    accountKind: row.account_kind as LedgerAccountKind,
    kind: row.kind as LedgerWindowKind,
    group: row.grp === null || row.grp === undefined ? null : String(row.grp),
    at: Number(row.at),
    percent: Number(row.percent),
    resetsAt: row.resets_at === null || row.resets_at === undefined ? null : Number(row.resets_at),
    windowMs: row.window_ms === null || row.window_ms === undefined ? null : Number(row.window_ms),
    source: row.source === 'event' ? 'event' : 'probe',
    used: row.used === null || row.used === undefined ? null : Number(row.used),
    limit: row.limit === null || row.limit === undefined ? null : Number(row.limit),
  };
}

export interface SnapshotQuery {
  backend?: LedgerBackend;
  account?: string;
  kind?: LedgerWindowKind;
  /** 传 undefined 表示不过滤；传 null 表示只查 grp IS NULL；传字符串表示只查 grp = ? */
  group?: string | null;
  sinceAt?: number;
  untilAt?: number;
}

export interface RequestQuery {
  backend?: LedgerBackend;
  account?: string;
  session?: string;
  sinceAt?: number;
  untilAt?: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS requests (
  backend TEXT NOT NULL,
  id TEXT NOT NULL,
  at INTEGER NOT NULL,
  account TEXT NOT NULL,
  account_kind TEXT NOT NULL,
  session TEXT,
  layer TEXT NOT NULL,
  agent TEXT,
  tool_use_id TEXT,
  model TEXT,
  effort TEXT,
  input INTEGER NOT NULL DEFAULT 0,
  create5m INTEGER NOT NULL DEFAULT 0,
  create1h INTEGER NOT NULL DEFAULT 0,
  read INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  reasoning INTEGER NOT NULL DEFAULT 0,
  fast INTEGER NOT NULL DEFAULT 0,
  us_geo INTEGER NOT NULL DEFAULT 0,
  estimated INTEGER NOT NULL DEFAULT 0,
  allocated INTEGER NOT NULL DEFAULT 0,
  credits REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (backend, id)
);
CREATE INDEX IF NOT EXISTS idx_requests_lookup ON requests (backend, account, at);
CREATE INDEX IF NOT EXISTS idx_requests_session ON requests (session, at);
CREATE INDEX IF NOT EXISTS idx_requests_at ON requests (at);

CREATE TABLE IF NOT EXISTS snapshots (
  backend TEXT NOT NULL,
  account TEXT NOT NULL,
  account_kind TEXT NOT NULL,
  kind TEXT NOT NULL,
  grp TEXT,
  at INTEGER NOT NULL,
  percent REAL NOT NULL,
  resets_at INTEGER,
  window_ms INTEGER,
  source TEXT NOT NULL,
  used REAL,
  "limit" REAL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_lookup ON snapshots (backend, account, kind, grp, at);
CREATE INDEX IF NOT EXISTS idx_snapshots_at ON snapshots (at);
`;

// token：同为估算或同为精确时取较大值；估算 → 精确时以精确值为准（估算点常把整段上下文算进 input，取 max 会多记）；
// 已经是精确值时，迟到的估算点不覆盖。estimated 一旦精确就不再回到估算。
// 两边都是估算时：按整轮合计分摊出的最终拆分（allocated）直接替换临时估算值，之后迟到的临时估算点也不再盖回去。
const TOKEN_COLUMNS = ['input', 'create5m', 'create1h', 'read', 'output', 'reasoning'] as const;
const tokenUpsert = (col: string): string =>
  `${col} = CASE` +
  ` WHEN requests.estimated = 1 AND excluded.estimated = 0 THEN excluded.${col}` +
  ` WHEN requests.estimated = 0 AND excluded.estimated = 1 THEN requests.${col}` +
  ` WHEN excluded.allocated = 1 THEN excluded.${col}` +
  ` WHEN requests.allocated = 1 AND excluded.estimated = 1 THEN requests.${col}` +
  ` ELSE MAX(requests.${col}, excluded.${col}) END`;

const UPSERT_REQUEST_SQL = `
INSERT INTO requests (
  backend, id, at, account, account_kind, session, layer, agent, tool_use_id,
  model, effort, input, create5m, create1h, read, output, reasoning, fast, us_geo, estimated, allocated, credits
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(backend, id) DO UPDATE SET
  account = COALESCE(NULLIF(excluded.account, ''), requests.account),
  account_kind = COALESCE(NULLIF(excluded.account_kind, ''), requests.account_kind),
  session = COALESCE(excluded.session, requests.session),
  layer = COALESCE(NULLIF(excluded.layer, ''), requests.layer),
  agent = COALESCE(excluded.agent, requests.agent),
  tool_use_id = COALESCE(excluded.tool_use_id, requests.tool_use_id),
  model = COALESCE(excluded.model, requests.model),
  effort = COALESCE(excluded.effort, requests.effort),
  ${TOKEN_COLUMNS.map(tokenUpsert).join(',\n  ')},
  fast = excluded.fast,
  us_geo = excluded.us_geo,
  estimated = MIN(requests.estimated, excluded.estimated),
  allocated = MAX(requests.allocated, excluded.allocated),
  credits = MAX(requests.credits, excluded.credits)
`;

/** 旧库补列：CREATE TABLE IF NOT EXISTS 不会给已有表加列 */
function migrateRequestColumns(db: { prepare(sql: string): { all(...a: unknown[]): unknown[] }; exec(sql: string): void }): void {
  const cols = db.prepare('PRAGMA table_info(requests)').all() as Array<{ name?: unknown }>;
  if (!cols.some((c) => c.name === 'credits')) db.exec('ALTER TABLE requests ADD COLUMN credits REAL NOT NULL DEFAULT 0');
  if (!cols.some((c) => c.name === 'allocated')) db.exec('ALTER TABLE requests ADD COLUMN allocated INTEGER NOT NULL DEFAULT 0');
  // 一次性回填：allocated 列出现之前写入的分摊点补列后是 0，已拆出缓存或输出的估算行记为已分摊
  const version = db.prepare('PRAGMA user_version').all() as Array<{ user_version?: unknown }>;
  if (Number(version[0]?.user_version ?? 0) < 1) {
    db.exec(
      'BEGIN IMMEDIATE; ' +
        'UPDATE requests SET allocated = 1 WHERE estimated = 1 AND allocated = 0 AND (read > 0 OR output > 0 OR create5m > 0 OR create1h > 0); ' +
        'PRAGMA user_version = 1; COMMIT;',
    );
  }
}

const INSERT_SNAPSHOT_SQL = `
INSERT INTO snapshots (
  backend, account, account_kind, kind, grp, at, percent, resets_at, window_ms, source, used, "limit"
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

export function defaultLedgerPath(): string {
  return path.join(cosyeeHome(), 'usage-ledger.sqlite');
}

function nonNegInt(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** 观测出错只告警，不影响已提交的账目。 */
function endSpan(end: ReturnType<typeof beginSpan>, status?: string): void {
  try {
    end?.(status);
  } catch (error) {
    console.warn('[ledger] 观测回调失败，已忽略', error);
  }
}

export class LedgerStore implements LedgerSink {
  private readonly schedulerKey = String(++nextStoreId);
  private readonly schedulerOwner = `ledger:${this.schedulerKey}`;
  private readonly now: () => number;
  private readonly batchSize: number;
  private readonly maxQueue: number;
  private db: DatabaseSync | null = null;
  private upsertReqStmt: StatementSync | null = null;
  private insertSnapStmt: StatementSync | null = null;
  private queue: QueueItem[] = [];
  private _enabled = false;
  private warned = false;
  private closed = false;
  private _writeSeq = 0;
  private immediateScheduled = false;
  private readonly onProcessExit: () => void;

  private readonly onCommitted?: LedgerStoreOptions['onCommitted'];
  private finalRequest?: StatementSync;

  constructor(opts: LedgerStoreOptions = {}) {
    this.onCommitted = opts.onCommitted;
    this.now = opts.now ?? Date.now;
    this.batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
    this.maxQueue = Math.max(1, opts.maxQueue ?? DEFAULT_MAX_QUEUE);
    const flushIntervalMs = Math.max(10, opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    const dbPath = opts.path ?? defaultLedgerPath();

    this.onProcessExit = () => {
      this.flush(EXIT_FLUSH_BUDGET_MS);
    };

    try {
      if (dbPath !== ':memory:') {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      }
      const { DatabaseSync: SqliteDatabaseSync } = loadSqlite();
      const db = new SqliteDatabaseSync(dbPath);
      if (dbPath !== ':memory:') {
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
      }
      db.exec(SCHEMA_SQL);
      migrateRequestColumns(db);
      this.db = db;
      this.upsertReqStmt = db.prepare(UPSERT_REQUEST_SQL);
      this.insertSnapStmt = db.prepare(INSERT_SNAPSHOT_SQL);
      this._enabled = true;

      this.prune();
      if (!this.enabled()) return;

      scheduler.upsertKeyed({
        id: 'ledger.flush',
        owner: this.schedulerOwner,
        title: '用量账本批量落盘',
        group: 'infra',
        lane: 'disk',
        cost: 'low',
        critical: true,
        schedule: { kind: 'interval', everyMs: flushIntervalMs },
        run: () => this.flush(),
      }, this.schedulerKey);
      scheduler.upsertKeyed({
        id: 'ledger.prune',
        owner: this.schedulerOwner,
        title: '清理过期用量账本',
        group: 'infra',
        lane: 'disk',
        cost: 'low',
        schedule: { kind: 'interval', everyMs: DAY_MS },
        run: () => this.prune(),
      }, this.schedulerKey);

      process.once('exit', this.onProcessExit);
    } catch (e) {
      this.disable('初始化数据库失败', e);
    }
  }

  enabled(): boolean {
    return this._enabled && !this.closed;
  }

  /** 每次落盘提交或清理后递增，供上层查询缓存判断是否失效 */
  writeSeq(): number {
    return this._writeSeq;
  }

  record(r: LedgerRequest): void {
    if (!this.enabled()) return;
    this.enqueue({ type: 'request', data: { ...r } });
  }

  snapshot(s: LedgerSnapshot): void {
    if (!this.enabled()) return;
    this.enqueue({ type: 'snapshot', data: { ...s } });
  }

  private enqueue(item: QueueItem): void {
    if (this.queue.length >= this.maxQueue) {
      // 队列溢出时丢弃最旧条目，保最新数据且不阻塞主请求
      const drop = this.queue.length - this.maxQueue + 1;
      this.queue.splice(0, drop);
    }
    this.queue.push(item);
    if (this.queue.length >= this.batchSize && !this.immediateScheduled) {
      this.immediateScheduled = true;
      setImmediate(() => {
        this.immediateScheduled = false;
        this.flush();
      });
    }
  }

  /** 将内存队列批量事务落盘；可选 budgetMs 限制退出时的耗时 */
  flush(budgetMs?: number): void {
    if (!this.enabled() || this.queue.length === 0) return;
    const db = this.db;
    const upsertReq = this.upsertReqStmt;
    const insertSnap = this.insertSnapStmt;
    if (!db || !upsertReq || !insertSnap) return;

    const deadline = budgetMs !== undefined ? Date.now() + budgetMs : Infinity;
    while (this.queue.length > 0 && this.enabled()) {
      const batch = this.queue.splice(0, this.batchSize);
      const persisted = beginSpan('usage.persist');
      let inTx = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        inTx = true;
        for (const item of batch) {
          if (item.type === 'request') {
            const r = item.data;
            upsertReq.run(
              r.backend,
              r.id,
              Math.trunc(r.at),
              r.account,
              r.accountKind,
              r.session ?? null,
              r.layer,
              r.agent ?? null,
              r.toolUseId ?? null,
              r.model ?? null,
              r.effort ?? null,
              nonNegInt(r.input),
              nonNegInt(r.create5m),
              nonNegInt(r.create1h),
              nonNegInt(r.read),
              nonNegInt(r.output),
              nonNegInt(r.reasoning),
              r.fast ? 1 : 0,
              r.usGeo ? 1 : 0,
              r.estimated ? 1 : 0,
              r.estimated && r.allocated ? 1 : 0,
              typeof r.credits === 'number' && Number.isFinite(r.credits) && r.credits > 0 ? r.credits : 0,
            );
          } else {
            const s = item.data;
            insertSnap.run(
              s.backend,
              s.account,
              s.accountKind,
              s.kind,
              s.group ?? null,
              Math.trunc(s.at),
              Number.isFinite(s.percent) ? s.percent : 0,
              s.resetsAt !== null && Number.isFinite(s.resetsAt) ? Math.trunc(s.resetsAt) : null,
              s.windowMs !== null && Number.isFinite(s.windowMs) ? Math.trunc(s.windowMs) : null,
              s.source,
              s.used !== undefined && s.used !== null && Number.isFinite(s.used) ? s.used : null,
              s.limit !== undefined && s.limit !== null && Number.isFinite(s.limit) ? s.limit : null,
            );
          }
        }
        db.exec('COMMIT');
        inTx = false;
        this._writeSeq++;
      } catch (e) {
        if (inTx) {
          try {
            db.exec('ROLLBACK');
          } catch { /* 忽略回滚失败 */ }
        }
        endSpan(persisted, 'error');
        this.disable('批量写入失败', e);
        return;
      }
      endSpan(persisted);
      // 只在提交成功后读取最终行，镜像异常不能停用旧账本。
      if (this.onCommitted) {
        const seen = new Set<string>();
        for (const item of batch) {
          if (item.type !== 'request') continue;
          const { backend, id } = item.data;
          const key = `${backend}:${id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          try {
            this.finalRequest ??= db.prepare('SELECT * FROM requests WHERE backend = ? AND id = ?');
            const row = this.finalRequest.get(backend, id);
            if (row) this.onCommitted(requestFromRow(row));
          } catch (error) {
            console.warn('[ledger] 镜像回调失败，已忽略', error);
          }
        }
      }
      if (Date.now() >= deadline) break;
    }
  }

  /** 清理超过 180 天的历史记录 */
  prune(): void {
    if (!this.enabled() || !this.db) return;
    const cutoff = Math.trunc(this.now() - RETENTION_MS);
    try {
      this.db.prepare('DELETE FROM requests WHERE at < ?').run(cutoff);
      this.db.prepare('DELETE FROM snapshots WHERE at < ?').run(cutoff);
    } catch (e) {
      this.disable('清理过期数据失败', e);
    }
  }

  querySnapshots(q: SnapshotQuery = {}): LedgerSnapshot[] {
    if (!this.enabled()) return [];
    this.flush();
    if (!this.enabled() || !this.db) return [];

    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (q.backend !== undefined) {
      where.push('backend = ?');
      params.push(q.backend);
    }
    if (q.account !== undefined) {
      where.push('account = ?');
      params.push(q.account);
    }
    if (q.kind !== undefined) {
      where.push('kind = ?');
      params.push(q.kind);
    }
    if (q.group !== undefined) {
      if (q.group === null) {
        where.push('grp IS NULL');
      } else {
        where.push('grp = ?');
        params.push(q.group);
      }
    }
    if (q.sinceAt !== undefined) {
      where.push('at >= ?');
      params.push(Math.trunc(q.sinceAt));
    }
    if (q.untilAt !== undefined) {
      where.push('at <= ?');
      params.push(Math.trunc(q.untilAt));
    }

    const sql =
      `SELECT backend, account, account_kind, kind, grp, at, percent, resets_at, window_ms, source, used, "limit" FROM snapshots` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY at ASC`;

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      return rows.map(snapshotFromRow);
    } catch (e) {
      this.disable('查询快照失败', e);
      return [];
    }
  }

  /** 按时间顺序翻页读取已提交的请求，不触发刷新；账本不可用时返回 null */
  requestsAfter(after: Pick<LedgerRequest, 'at' | 'backend' | 'id'>, limit: number): LedgerRequest[] | null {
    if (!this.enabled() || !this.db) return null;
    return this.db.prepare('SELECT * FROM requests WHERE (at, backend, id) > (?, ?, ?) ORDER BY at, backend, id LIMIT ?')
      .all(after.at, after.backend, after.id, limit).map(row => requestFromRow(row as Record<string, unknown>));
  }

  queryRequests(q: RequestQuery = {}): LedgerRequest[] {
    if (!this.enabled()) return [];
    this.flush();
    if (!this.enabled() || !this.db) return [];

    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (q.backend !== undefined) {
      where.push('backend = ?');
      params.push(q.backend);
    }
    if (q.account !== undefined) {
      where.push('account = ?');
      params.push(q.account);
    }
    if (q.session !== undefined) {
      where.push('session = ?');
      params.push(q.session);
    }
    if (q.sinceAt !== undefined) {
      where.push('at >= ?');
      params.push(Math.trunc(q.sinceAt));
    }
    if (q.untilAt !== undefined) {
      where.push('at <= ?');
      params.push(Math.trunc(q.untilAt));
    }

    const sql =
      `SELECT backend, id, at, account, account_kind, session, layer, agent, tool_use_id, model, effort, ` +
      `input, create5m, create1h, read, output, reasoning, fast, us_geo, estimated, allocated, credits FROM requests` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY at ASC`;

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      return rows.map(requestFromRow);
    } catch (e) {
      this.disable('查询请求失败', e);
      return [];
    }
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    this.finalRequest = undefined;
    this.closed = true;
    this._enabled = false;
    this.cleanupResources();
  }

  private disable(reason: string, err: unknown): void {
    this._enabled = false;
    this.queue = [];
    this.cleanupResources();
    if (!this.warned) {
      this.warned = true;
      console.warn(`[ledger] ${reason}，已自动停用账本（不影响正常请求）:`, err);
    }
  }

  private cleanupResources(): void {
    process.off('exit', this.onProcessExit);
    scheduler.disposeOwner(this.schedulerOwner);
    this.upsertReqStmt = null;
    this.insertSnapStmt = null;
    if (this.db) {
      try {
        this.db.close();
      } catch { /* 忽略关闭失败 */ }
      this.db = null;
    }
  }
}
