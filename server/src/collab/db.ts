// 跨机协作信箱的 SQLite 持久化层（<stateDir>/collab.db，WAL 模式）。
// 沿用 server/src/browser/history.ts 的 createRequire 惰性加载 node:sqlite。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export type MailType =
  | 'task.new'
  | 'task.append'
  | 'task.cancel'
  | 'task.status'
  | 'task.result'
  | 'session.msg'
  | 'session.msg.failed'
  | 'vault.change'
  | 'vault.key.request'
  | 'vault.key.grant';
export type CollabRole = 'out' | 'in';
export type TurnState = 'sent' | 'queued' | 'running' | 'done' | 'error' | 'cancelled';

export const TERMINAL_TURN_STATES: ReadonlySet<TurnState> = new Set<TurnState>(['done', 'error', 'cancelled']);

export interface MailOutRow {
  id: string;
  peer: string;
  type: MailType;
  task_id: string;
  turn: number;
  payload: string;
  created_at: number;
  attempts: number;
  next_at: number;
  acked_at: number | null;
  failed_at: number | null;
  last_error: string | null;
}

export interface MailInRow {
  id: string;
  peer: string;
  type: MailType;
  task_id: string;
  turn: number;
  payload: string;
  received_at: number;
  processed_at: number | null;
  error: string | null;
}

export interface CollabTaskRow {
  task_id: string;
  role: CollabRole;
  peer: string;
  session_id: string | null;
  origin: string | null;
  /** 执行方会话的工作目录；旧记录 / 未指定时为空 = 协作工作空间 */
  cwd?: string | null;
  state: string;
  created_at: number;
  updated_at: number;
}

export interface CollabTurnRow {
  task_id: string;
  turn: number;
  msg_id: string | null;
  state: TurnState;
  result_id: string | null;
  result_payload: string | null;
  updated_at: number;
}

export interface ActiveTurnWithTask extends CollabTurnRow {
  cwd: string | null;
  peer: string;
  session_id: string | null;
  origin: string | null;
  role: CollabRole;
}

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
CREATE TABLE IF NOT EXISTS mail_out (
  id TEXT PRIMARY KEY,
  peer TEXT NOT NULL,
  type TEXT NOT NULL,
  task_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  acked_at INTEGER,
  failed_at INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_mail_out_pending ON mail_out(peer, acked_at, failed_at, created_at);
CREATE INDEX IF NOT EXISTS idx_mail_out_task ON mail_out(task_id, turn);

CREATE TABLE IF NOT EXISTS mail_in (
  id TEXT PRIMARY KEY,
  peer TEXT NOT NULL,
  type TEXT NOT NULL,
  task_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  payload TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  processed_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_mail_in_unprocessed ON mail_in(processed_at, received_at);
CREATE INDEX IF NOT EXISTS idx_mail_in_pending ON mail_in(processed_at) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS collab_task (
  task_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  peer TEXT NOT NULL,
  session_id TEXT,
  origin TEXT,
  cwd TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collab_task_session ON collab_task(role, session_id);

CREATE TABLE IF NOT EXISTS collab_turn (
  task_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  msg_id TEXT,
  state TEXT NOT NULL,
  result_id TEXT,
  result_payload TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, turn)
);

CREATE TABLE IF NOT EXISTS early_cancel (
  peer TEXT NOT NULL,
  task_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  replied INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (task_id, peer, turn)
);

CREATE TABLE IF NOT EXISTS local_turn (
  msg_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_local_turn_session ON local_turn(session_id);
`;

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

function toMailOut(r: Record<string, unknown>): MailOutRow {
  return {
    id: asStr(r.id),
    peer: asStr(r.peer),
    type: asStr(r.type) as MailType,
    task_id: asStr(r.task_id),
    turn: asNum(r.turn),
    payload: asStr(r.payload),
    created_at: asNum(r.created_at),
    attempts: asNum(r.attempts),
    next_at: asNum(r.next_at),
    acked_at: asNullableNum(r.acked_at),
    failed_at: asNullableNum(r.failed_at),
    last_error: asNullableStr(r.last_error),
  };
}

function toMailIn(r: Record<string, unknown>): MailInRow {
  return {
    id: asStr(r.id),
    peer: asStr(r.peer),
    type: asStr(r.type) as MailType,
    task_id: asStr(r.task_id),
    turn: asNum(r.turn),
    payload: asStr(r.payload),
    received_at: asNum(r.received_at),
    processed_at: asNullableNum(r.processed_at),
    error: asNullableStr(r.error),
  };
}

function toTask(r: Record<string, unknown>): CollabTaskRow {
  return {
    task_id: asStr(r.task_id),
    role: asStr(r.role) as CollabRole,
    peer: asStr(r.peer),
    session_id: asNullableStr(r.session_id),
    origin: asNullableStr(r.origin),
    cwd: asNullableStr(r.cwd),
    state: asStr(r.state),
    created_at: asNum(r.created_at),
    updated_at: asNum(r.updated_at),
  };
}

function toTurn(r: Record<string, unknown>): CollabTurnRow {
  return {
    task_id: asStr(r.task_id),
    turn: asNum(r.turn),
    msg_id: asNullableStr(r.msg_id),
    state: asStr(r.state) as TurnState,
    result_id: asNullableStr(r.result_id),
    result_payload: asNullableStr(r.result_payload),
    updated_at: asNum(r.updated_at),
  };
}

export class CollabDb {
  private readonly db: SqliteDb;
  private closed = false;
  private txDepth = 0;

  constructor(readonly file: string) {
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const mod = loadSqlite();
    this.db = new mod.DatabaseSync(file);
    if (file !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    }
    this.db.exec(SCHEMA_SQL);
    // 旧库补列：collab_task.cwd（执行方会话目录，旧记录为空 = 协作工作空间）
    const taskCols = this.db.prepare('PRAGMA table_info(collab_task)').all() as Array<{ name?: unknown }>;
    if (!taskCols.some((c) => c.name === 'cwd')) {
      this.db.exec('ALTER TABLE collab_task ADD COLUMN cwd TEXT');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  get isClosed(): boolean {
    return this.closed;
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

  // ───────────── mail_out ─────────────

  insertMailOut(row: {
    id: string;
    peer: string;
    type: MailType;
    task_id: string;
    turn: number;
    payload: string;
    created_at: number;
  }): MailOutRow {
    this.db
      .prepare(
        `INSERT INTO mail_out (id, peer, type, task_id, turn, payload, created_at, attempts, next_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
      )
      .run(row.id, row.peer, row.type, row.task_id, row.turn, row.payload, row.created_at);
    return {
      ...row,
      attempts: 0,
      next_at: 0,
      acked_at: null,
      failed_at: null,
      last_error: null,
    };
  }

  getMailOut(id: string): MailOutRow | null {
    const r = this.db.prepare('SELECT * FROM mail_out WHERE id = ?').get(id);
    return r ? toMailOut(r) : null;
  }

  nextPendingMailOutForPeer(peer: string): MailOutRow | null {
    const r = this.db
      .prepare(
        `SELECT * FROM mail_out
         WHERE peer = ? AND acked_at IS NULL AND failed_at IS NULL
         ORDER BY created_at ASC, rowid ASC
         LIMIT 1`,
      )
      .get(peer);
    return r ? toMailOut(r) : null;
  }

  listPendingMailOutPeers(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT peer FROM mail_out
         WHERE acked_at IS NULL AND failed_at IS NULL`,
      )
      .all();
    return rows.map((r) => asStr(r.peer)).filter(Boolean);
  }

  hasPendingMailOut(taskId: string, turn: number): boolean {
    const r = this.db
      .prepare(
        `SELECT 1 AS ok FROM mail_out
         WHERE task_id = ? AND turn = ? AND acked_at IS NULL AND failed_at IS NULL
         LIMIT 1`,
      )
      .get(taskId, turn);
    return !!r;
  }

  markMailOutAcked(id: string, ackedAt: number): void {
    this.db
      .prepare('UPDATE mail_out SET acked_at = ?, last_error = NULL WHERE id = ?')
      .run(ackedAt, id);
  }

  markMailOutRetry(id: string, attempts: number, nextAt: number, lastError: string): void {
    this.db
      .prepare('UPDATE mail_out SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?')
      .run(attempts, nextAt, lastError, id);
  }

  markMailOutFailed(id: string, failedAt: number, lastError: string): void {
    this.db
      .prepare('UPDATE mail_out SET failed_at = ?, last_error = ? WHERE id = ?')
      .run(failedAt, lastError, id);
  }

  // ───────────── mail_in ─────────────

  insertMailIn(row: {
    id: string;
    peer: string;
    type: MailType;
    task_id: string;
    turn: number;
    payload: string;
    received_at: number;
  }): { inserted: boolean; row: MailInRow } {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO mail_in (id, peer, type, task_id, turn, payload, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.peer, row.type, row.task_id, row.turn, row.payload, row.received_at);
    const inserted = Number(res.changes) > 0;
    const saved = this.getMailIn(row.id);
    return {
      inserted,
      row: saved ?? { ...row, processed_at: null, error: null },
    };
  }

  getMailIn(id: string): MailInRow | null {
    const r = this.db.prepare('SELECT * FROM mail_in WHERE id = ?').get(id);
    return r ? toMailIn(r) : null;
  }

  // 用入箱顺序而非墙钟排序。积压时只扫队列头信息，跳过的邮件不加载正文。
  *pendingMailIn(): Generator<Pick<MailInRow, 'id' | 'type' | 'task_id'>> {
    let cursor = 0;
    const page = this.db.prepare(`SELECT rowid, id, type, task_id FROM mail_in
      WHERE processed_at IS NULL AND rowid > ? ORDER BY rowid LIMIT 128`);
    while (!this.isClosed) {
      const rows = page.all(cursor);
      for (const row of rows) {
        cursor = asNum(row.rowid);
        yield { id: asStr(row.id), type: asStr(row.type) as MailType, task_id: asStr(row.task_id) };
      }
      if (rows.length < 128) break;
    }
  }

  listUnprocessedMailIn(): MailInRow[] {
    return Array.from(this.pendingMailIn(), row => this.getMailIn(row.id)!);
  }

  markMailInProcessed(id: string, processedAt: number, error?: string | null): void {
    this.db
      .prepare('UPDATE mail_in SET processed_at = ?, error = ? WHERE id = ?')
      .run(processedAt, error ?? null, id);
  }

  // 任务邮件无限重试，不能按时间丢弃；等终态轮次接替去重后再清理。
  recordEarlyCancel(peer: string, taskId: string, turn: number, receivedAt: number): void {
    this.db.prepare('INSERT OR IGNORE INTO early_cancel (peer, task_id, turn, received_at) VALUES (?, ?, ?, ?)')
      .run(peer, taskId, turn, receivedAt);
  }

  earlyCancel(peer: string, taskId: string, turn: number): 'pending' | 'replied' | null {
    const row = this.db.prepare('SELECT replied FROM early_cancel WHERE peer = ? AND task_id = ? AND turn = ?')
      .get(peer, taskId, turn);
    return row ? (row.replied ? 'replied' : 'pending') : null;
  }

  markEarlyCancelReplied(peer: string, taskId: string, turn: number): void {
    this.db.prepare('UPDATE early_cancel SET replied = 1 WHERE peer = ? AND task_id = ? AND turn = ?')
      .run(peer, taskId, turn);
  }

  /** 首轮确定归属后，收拢先到且已回执的追加轮；其他机器的记录已不可能命中。 */
  bindEarlyCancels(peer: string, taskId: string, now: number): void {
    this.db.prepare(`INSERT OR IGNORE INTO collab_turn (task_id, turn, state, updated_at)
      SELECT task_id, turn, 'cancelled', ? FROM early_cancel WHERE task_id = ? AND peer = ? AND replied = 1`)
      .run(now, taskId, peer);
    this.db.prepare('DELETE FROM early_cancel WHERE task_id = ? AND (peer <> ? OR replied = 1)').run(taskId, peer);
  }

  clearEarlyCancel(peer: string, taskId: string, turn: number): void {
    this.db.prepare('DELETE FROM early_cancel WHERE peer = ? AND task_id = ? AND turn = ?').run(peer, taskId, turn);
  }

  // ───────────── collab_task ─────────────

  getTask(taskId: string): CollabTaskRow | null {
    const r = this.db.prepare('SELECT * FROM collab_task WHERE task_id = ?').get(taskId);
    return r ? toTask(r) : null;
  }

  insertTask(row: CollabTaskRow): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO collab_task (task_id, role, peer, session_id, origin, cwd, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.task_id,
        row.role,
        row.peer,
        row.session_id,
        row.origin,
        row.cwd ?? null,
        row.state,
        row.created_at,
        row.updated_at,
      );
    return Number(res.changes) > 0;
  }

  updateTaskSession(taskId: string, sessionId: string, updatedAt: number): void {
    this.db
      .prepare('UPDATE collab_task SET session_id = ?, updated_at = ? WHERE task_id = ?')
      .run(sessionId, updatedAt, taskId);
  }

  updateTaskState(taskId: string, state: string, updatedAt: number): void {
    this.db
      .prepare('UPDATE collab_task SET state = ?, updated_at = ? WHERE task_id = ?')
      .run(state, updatedAt, taskId);
  }

  updateTaskOrigin(taskId: string, origin: string, updatedAt: number): void {
    this.db
      .prepare('UPDATE collab_task SET origin = ?, updated_at = ? WHERE task_id = ?')
      .run(origin, updatedAt, taskId);
  }

  updateTaskCwd(taskId: string, cwd: string, updatedAt: number): void {
    this.db
      .prepare('UPDATE collab_task SET cwd = ?, updated_at = ? WHERE task_id = ?')
      .run(cwd, updatedAt, taskId);
  }

  // ───────────── collab_turn ─────────────

  getTurnForFinish(taskId: string, turn: number) {
    const row = this.db.prepare(`SELECT t.msg_id, t.state, k.peer, k.session_id, k.origin
      FROM collab_turn t JOIN collab_task k ON k.task_id = t.task_id
      WHERE t.task_id = ? AND t.turn = ? AND k.role = 'in'`).get(taskId, turn);
    return row && { msg_id: asNullableStr(row.msg_id), state: asStr(row.state) as TurnState,
      peer: asStr(row.peer), session_id: asNullableStr(row.session_id), origin: asNullableStr(row.origin) };
  }

  getTurn(taskId: string, turn: number): CollabTurnRow | null {
    const r = this.db
      .prepare('SELECT * FROM collab_turn WHERE task_id = ? AND turn = ?')
      .get(taskId, turn);
    return r ? toTurn(r) : null;
  }

  /** 首轮提前取消后，首次实际执行的追加轮负责新建会话，重放也要沿用。 */
  startsAfterEarlyCancel(taskId: string, turn: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM collab_turn
      WHERE task_id = ? AND turn = 1 AND state = 'cancelled' AND msg_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM collab_turn WHERE task_id = ? AND turn < ? AND msg_id IS NOT NULL)`)
      .get(taskId, taskId, turn));
  }

  getLatestTurn(taskId: string): CollabTurnRow | null {
    const r = this.db
      .prepare('SELECT * FROM collab_turn WHERE task_id = ? ORDER BY turn DESC LIMIT 1')
      .get(taskId);
    return r ? toTurn(r) : null;
  }

  listTurns(taskId: string): CollabTurnRow[] {
    const rows = this.db
      .prepare('SELECT * FROM collab_turn WHERE task_id = ? ORDER BY turn ASC')
      .all(taskId);
    return rows.map(toTurn);
  }

  /** 列出指定本地会话上所有入站（role='in'）跨机协同轮次的消息 uuid，供历史接口标记 fromPeer */
  listInTurnMsgIdsBySession(sessionId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT t.msg_id FROM collab_turn t
         JOIN collab_task k ON k.task_id = t.task_id
         WHERE k.role = 'in' AND k.session_id = ? AND t.msg_id IS NOT NULL`,
      )
      .all(sessionId) as Array<{ msg_id: unknown }>;
    return rows.map((r) => String(r.msg_id));
  }

  /** 会话间消息（session.msg）在接收方落成的本地轮次：按 msg_id 幂等，origin 为发送方 JSON */
  insertLocalTurn(row: { msg_id: string; session_id: string; origin: string; created_at: number }): boolean {
    const res = this.db
      .prepare(`INSERT INTO local_turn (msg_id, session_id, origin, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(msg_id) DO UPDATE SET session_id=excluded.session_id, origin=excluded.origin
        WHERE local_turn.session_id<>excluded.session_id AND EXISTS (
          SELECT 1 FROM mail_in WHERE id=excluded.msg_id AND type='session.msg' AND processed_at IS NULL
        )`)
      .run(row.msg_id, row.session_id, row.origin, row.created_at);
    return Number(res.changes) > 0;
  }

  hasLocalTurn(msgId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM local_turn WHERE msg_id = ?').get(msgId));
  }

  localTurnSessions(ids: readonly string[]) {
    const rows = this.db.prepare(`SELECT value FROM json_each(?) WHERE EXISTS
      (SELECT 1 FROM local_turn WHERE session_id = value)`).all(JSON.stringify(ids));
    return new Set(rows.map(row => String(row.value)));
  }

  hasLocalTurnForSession(sessionId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS ok FROM local_turn WHERE session_id = ? LIMIT 1').get(sessionId));
  }

  /** 列出某会话收到的会话间消息 id，供历史接口标记 fromPeer */
  listLocalTurnMsgIdsBySession(sessionId: string): string[] {
    const rows = this.db
      .prepare('SELECT msg_id FROM local_turn WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Array<{ msg_id: unknown }>;
    return rows.map((r) => String(r.msg_id));
  }

  insertTurnIfAbsent(row: {
    task_id: string;
    turn: number;
    msg_id?: string | null;
    state: TurnState;
    result_id?: string | null;
    result_payload?: string | null;
    updated_at: number;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO collab_turn (task_id, turn, msg_id, state, result_id, result_payload, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.task_id,
        row.turn,
        row.msg_id ?? null,
        row.state,
        row.result_id ?? null,
        row.result_payload ?? null,
        row.updated_at,
      );
    return Number(res.changes) > 0;
  }

  upsertTurn(row: {
    task_id: string;
    turn: number;
    msg_id?: string | null;
    state: TurnState;
    result_id?: string | null;
    result_payload?: string | null;
    updated_at: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO collab_turn (task_id, turn, msg_id, state, result_id, result_payload, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, turn) DO UPDATE SET
           msg_id = COALESCE(excluded.msg_id, collab_turn.msg_id),
           state = excluded.state,
           result_id = COALESCE(excluded.result_id, collab_turn.result_id),
           result_payload = COALESCE(excluded.result_payload, collab_turn.result_payload),
           updated_at = excluded.updated_at`,
      )
      .run(
        row.task_id,
        row.turn,
        row.msg_id ?? null,
        row.state,
        row.result_id ?? null,
        row.result_payload ?? null,
        row.updated_at,
      );
  }

  updateTurnState(
    taskId: string,
    turn: number,
    state: TurnState,
    updatedAt: number,
    opts?: { msgId?: string | null; resultId?: string | null; resultPayload?: string | null },
  ): void {
    this.db
      .prepare(
        `UPDATE collab_turn
         SET state = ?,
             msg_id = COALESCE(?, msg_id),
             result_id = COALESCE(?, result_id),
             result_payload = COALESCE(?, result_payload),
             updated_at = ?
         WHERE task_id = ? AND turn = ?`,
      )
      .run(
        state,
        opts?.msgId ?? null,
        opts?.resultId ?? null,
        opts?.resultPayload ?? null,
        updatedAt,
        taskId,
        turn,
      );
  }

  /** 按角色与轮次状态查询所有未终结的轮次（用于 B 启动扫描与 A 重启恢复） */
  listTurnsByRoleAndStates(role: CollabRole, states: readonly TurnState[], sessionId?: string): ActiveTurnWithTask[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT t.task_id, t.turn, t.msg_id, t.state, t.result_id, t.result_payload, t.updated_at,
                k.peer, k.session_id, k.origin, k.role, k.cwd
         FROM ${sessionId === undefined ? 'collab_turn t JOIN collab_task k' : 'collab_task k CROSS JOIN collab_turn t'} ON k.task_id = t.task_id
         WHERE k.role = ? ${sessionId === undefined ? '' : 'AND k.session_id = ?'} AND t.state IN (${placeholders})
         ORDER BY t.updated_at ASC, t.turn ASC`,
      )
      .all(role, ...sessionId === undefined ? states : [sessionId, ...states]);
    return rows.map((r) => ({
      ...toTurn(r),
      peer: asStr(r.peer),
      session_id: asNullableStr(r.session_id),
      origin: asNullableStr(r.origin),
      cwd: asNullableStr(r.cwd),
      role: asStr(r.role) as CollabRole,
    }));
  }

  /** 查询发起方（role='out'）指定 task 是否有未出结果的轮（或已出结果但主进程重启前尚未消费） */
  getPendingOutTask(taskId: string): { task: CollabTaskRow; turn: CollabTurnRow } | null {
    const task = this.getTask(taskId);
    if (!task || task.role !== 'out') return null;
    const turn = this.getLatestTurn(taskId);
    if (!turn) return null;
    if (TERMINAL_TURN_STATES.has(turn.state) && !turn.result_payload) return null;
    return { task, turn };
  }
}
