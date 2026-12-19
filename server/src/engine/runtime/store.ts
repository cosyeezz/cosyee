// 只在宿主机加载。队列、交付凭据和转录共用事务，流增量只进内存补发窗口。
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type {
  AccountRef, EngineQueueItem, EngineRequest, EngineSessionInfo, EngineTurn, EngineTurnEnd,
  EngineUsage, HistoryPage, HistoryQuery, OpenSession,
} from '@cosyee/shared';
import { fault, type NativeSessionRef } from '../contract.js';
import { userFrame } from './common.js';

export interface RecordData extends OpenSession {
  sessionId: string;
  account: AccountRef;
  model: string;
  kind: string;
  createdAt: number;
  lastActiveAt: number;
  revision: number;
  native?: NativeSessionRef;
  paths?: EngineSessionInfo['paths'];
  requests?: EngineRequest[];
}

interface Frame {
  type?: string;
  subtype?: string;
  uuid?: string;
  message?: { id?: string; content?: { type: string; id?: string; tool_use_id?: string }[] };
}

type Turn = NonNullable<HistoryPage['turns']>[number];

export class Store {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;

  constructor(file: string) {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    this.db = new sqlite.DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, version TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stops(session_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_journals(
        s TEXT PRIMARY KEY NOT NULL, data TEXT, quarantine TEXT, CHECK(data IS NOT NULL OR quarantine IS NOT NULL)
      );
      CREATE TABLE IF NOT EXISTS inputs(s TEXT, id TEXT, item TEXT, PRIMARY KEY(s,id));
      CREATE INDEX IF NOT EXISTS pending ON inputs(s) WHERE item IS NOT NULL;
      CREATE TABLE IF NOT EXISTS turns(s TEXT, id TEXT, data TEXT, anchor TEXT, PRIMARY KEY(s,id));
      CREATE INDEX IF NOT EXISTS ordered_turns ON turns(s);
      CREATE TABLE IF NOT EXISTS frames(s TEXT, t TEXT, n INTEGER, data TEXT, PRIMARY KEY(s,n));
      CREATE INDEX IF NOT EXISTS turn_frames ON frames(s,t,n);
      CREATE TABLE IF NOT EXISTS locations(s TEXT, id TEXT, n INTEGER, PRIMARY KEY(s,id));
      CREATE TABLE IF NOT EXISTS usages(s TEXT, id TEXT, t TEXT, data TEXT, PRIMARY KEY(s,id));
      CREATE INDEX IF NOT EXISTS turn_usages ON usages(s,t);
    `);
    // 老库只在建表时按 ordered_turns 取每个会话的最后一轮。旧的 interrupted 无法区分用户中断。
    if (!this.sql("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inflight'").get()) {
      this.transaction(() => this.db.exec(`
        CREATE TABLE inflight(s TEXT PRIMARY KEY, t TEXT NOT NULL, tool INTEGER NOT NULL DEFAULT 0);
        INSERT INTO inflight(s,t)
          SELECT sessions.id, turns.id FROM sessions JOIN turns ON turns.rowid=(
            SELECT rowid FROM turns WHERE s=sessions.id ORDER BY rowid DESC LIMIT 1
          ) WHERE json_extract(turns.data,'$.endedAt') IS NULL;
      `));
    }
  }

  private sql(query: string) {
    let statement = this.statements.get(query);
    if (!statement) {
      statement = this.db.prepare(query);
      this.statements.set(query, statement);
    }
    return statement;
  }

  transaction<T>(work: () => T): T {
    const savepoint = `runtime_sp_${this.depth}`;
    const root = this.depth === 0;
    this.db.exec(root ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    this.depth++;
    try {
      const result = work();
      this.db.exec(root ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (e) {
      try {
        this.db.exec(root ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      } catch {}
      throw e;
    } finally {
      this.depth--;
    }
  }

  close() { this.db.close(); }

  save(record: RecordData): true | void {
    if (record.ephemeral) return;
    const result = this.sql('INSERT INTO sessions VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(record.sessionId, JSON.stringify(record), randomUUID());
    if (result.changes > 0) return true;
  }

  get(id: string): RecordData | undefined {
    const row = this.sql('SELECT data FROM sessions WHERE id=?').get(id);
    return row && JSON.parse(String(row.data));
  }

  *records(): Generator<RecordData> {
    for (const row of this.sql('SELECT data FROM sessions').iterate()) yield JSON.parse(String(row.data));
  }

  remove(id: string) {
    this.transaction(() => {
      for (const table of ['inputs', 'turns', 'frames', 'locations', 'usages', 'inflight', 'quota_journals']) {
        this.sql('DELETE FROM ' + table + ' WHERE s=?').run(id);
      }
      this.deleteStop(id);
      this.sql('DELETE FROM sessions WHERE id=?').run(id);
    });
  }

  readStop(s: string): unknown {
    const row = this.sql('SELECT data FROM stops WHERE session_id=?').get(s);
    return row && JSON.parse(String(row.data));
  }
  writeStop(s: string, data: unknown, updatedAt: number) {
    this.sql(`INSERT INTO stops VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET
      data=excluded.data, updated_at=excluded.updated_at`).run(s, JSON.stringify(data), updatedAt);
  }
  deleteStop(s: string) {
    return this.sql('DELETE FROM stops WHERE session_id=?').run(s).changes > 0;
  }
  *stops() {
    for (const row of this.sql('SELECT session_id,data FROM stops').iterate()) {
      yield { sessionId: String(row.session_id), data: JSON.parse(String(row.data)) as unknown };
    }
  }
  orphanStops() {
    return this.sql('SELECT session_id FROM stops WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id=session_id)')
      .all().map((row) => String(row.session_id));
  }

  // 宿主核对真实会话实例后同步调用。只保存已去除凭据的原文，不投影到 stop 或会话信息。
  readQuotaState(s: string) {
    const row = this.sql('SELECT data,quarantine FROM quota_journals WHERE s=?').get(s);
    if (!row) return;
    if ((row.data !== null && typeof row.data !== 'string')
        || (row.quarantine !== null && typeof row.quarantine !== 'string')) {
      throw fault('INTERNAL', '额度压缩日志存储类型无效');
    }
    return { value: row.data ?? undefined, quarantine: row.quarantine ?? undefined };
  }
  *quotaSessions() {
    for (const row of this.sql('SELECT s FROM quota_journals ORDER BY s').iterate()) yield String(row.s);
  }
  writeQuotaJournal(s: string, value: string) {
    // 隔离期间换了原件，旧的修复确认也随之失效。
    const result = this.sql(`INSERT INTO quota_journals(s,data) SELECT id,? FROM sessions WHERE id=?
      ON CONFLICT(s) DO UPDATE SET data=excluded.data,
        quarantine=CASE WHEN quarantine IS NOT NULL THEN ? END`).run(value, s, randomUUID());
    if (!result.changes) throw fault('SESSION_NOT_FOUND', '找不到持久会话');
  }
  clearQuotaJournal(s: string, expected: string) {
    return this.transaction(() => {
      if (this.sql('DELETE FROM quota_journals WHERE s=? AND data=? AND quarantine IS NULL')
        .run(s, expected).changes) return true;
      return this.sql('UPDATE quota_journals SET data=NULL WHERE s=? AND data=? AND quarantine IS NOT NULL')
        .run(s, expected).changes > 0;
    });
  }
  quarantineQuotaSession(s: string) {
    const result = this.sql(`INSERT INTO quota_journals(s,quarantine) SELECT id,? FROM sessions WHERE id=?
      ON CONFLICT(s) DO UPDATE SET quarantine=excluded.quarantine`).run(randomUUID(), s);
    if (!result.changes) throw fault('SESSION_NOT_FOUND', '找不到持久会话');
  }
  // 仅在宿主验证修复并清掉对应原件后，用本次隔离标记解除。
  releaseQuotaQuarantine(s: string, expected: string) {
    return this.sql('DELETE FROM quota_journals WHERE s=? AND quarantine=? AND data IS NULL')
      .run(s, expected).changes > 0;
  }

  // 开轮和交付回执共用事务。宿主停机中断时保留这一行，下一轮覆盖，不随 fork 复制。
  *inflight() {
    for (const row of this.sql('SELECT s,t,tool FROM inflight ORDER BY rowid').iterate()) {
      yield { sessionId: String(row.s), turnId: String(row.t), tool: !!row.tool };
    }
  }
  hasInflight(s: string, t: string) {
    return !!this.sql('SELECT 1 FROM inflight WHERE s=? AND t=?').get(s, t);
  }
  finishInflight(s: string, t: string) {
    return this.sql('DELETE FROM inflight WHERE s=? AND t=?').run(s, t).changes > 0;
  }
  toolRunning(s: string, t: string, running: boolean) {
    this.sql('UPDATE inflight SET tool=? WHERE s=? AND t=?').run(Number(running), s, t);
  }

  seen(s: string, id: string) { return !!this.sql('SELECT 1 FROM inputs WHERE s=? AND id=?').get(s, id); }
  pending(s: string): EngineQueueItem[] {
    return this.sql('SELECT item FROM inputs WHERE s=? AND item IS NOT NULL ORDER BY rowid').all(s)
      .map((row) => JSON.parse(String(row.item)));
  }
  enqueue(s: string, item: EngineQueueItem) {
    this.sql('INSERT INTO inputs VALUES(?,?,?)').run(s, item.messageId, JSON.stringify(item));
  }
  updatePending(s: string, expected: EngineQueueItem, next: EngineQueueItem): boolean {
    if (expected.messageId !== next.messageId) return false;
    return this.sql('UPDATE inputs SET item=? WHERE s=? AND id=? AND item=?')
      .run(JSON.stringify(next), s, expected.messageId, JSON.stringify(expected)).changes === 1;
  }
  acknowledge(s: string, id: string) {
    this.sql('UPDATE inputs SET item=NULL WHERE s=? AND id=?').run(s, id);
  }
  reject(s: string, id: string) {
    this.sql('DELETE FROM inputs WHERE s=? AND id=? AND item IS NOT NULL').run(s, id);
  }

  private bump(s: string) {
    return this.sql('UPDATE sessions SET version=? WHERE id=?').run(randomUUID(), s).changes > 0;
  }
  start(s: string, turn: EngineTurn, anchor?: string) {
    this.transaction(() => {
      this.sql('INSERT INTO turns VALUES(?,?,?,?)').run(s, turn.turnId, JSON.stringify(turn), anchor ?? null);
      this.sql('INSERT OR REPLACE INTO inflight(s,t) VALUES(?,?)').run(s, turn.turnId);
      this.bump(s);
    });
  }
  end(s: string, turn: EngineTurn, result: EngineTurnEnd, endedAt: number,
      hostInterrupted = false, activitySaved = false) {
    this.transaction(() => {
      const ended = this.sql('UPDATE turns SET data=? WHERE s=? AND id=?')
        .run(JSON.stringify({ ...turn, ...result, endedAt }), s, turn.turnId);
      if (!ended.changes) throw fault('INTERNAL', '回合结束结果未写入');
      if (!hostInterrupted && !this.finishInflight(s, turn.turnId) && this.hasInflight(s, turn.turnId)) {
        throw fault('INTERNAL', '回合执行标记未清除');
      }
      // 只有本轮在同一事务中已保存时间才能略过 JSON 改写。保留待答时仍需单独补时间。
      const updated = activitySaved ? this.bump(s)
        : this.sql("UPDATE sessions SET version=?, data=json_set(data,'$.lastActiveAt',json(?)) WHERE id=?")
          .run(randomUUID(), JSON.stringify(endedAt), s).changes > 0;
      if (!updated) throw fault('INTERNAL', '会话结束状态未写入');
    });
  }
  hasTurn(s: string, id: string) { return !!this.sql('SELECT 1 FROM turns WHERE s=? AND id=?').get(s, id); }
  usage(s: string, t: string, data: EngineUsage) {
    this.transaction(() => {
      this.sql(`INSERT INTO usages VALUES(?,?,?,?)
        ON CONFLICT(s,id) DO UPDATE SET t=excluded.t, data=excluded.data`)
        .run(s, data.requestId, t, JSON.stringify(data));
      this.bump(s);
    });
  }

  user(record: RecordData, t: string, item: EngineQueueItem, mode: 'start' | 'later' | 'next') {
    const { text, id, ...extra } = userFrame(item, mode);
    this.frame(record, t, { ...extra, type: 'user', uuid: id, content: item.content,
      message: { role: 'user', content: text } }, item.at);
  }

  frame(record: RecordData, t: string, input: unknown, ts: number) {
    const frame = input as Frame;
    if (!frame || (frame.type !== 'assistant' && frame.type !== 'user'
        && !(frame.type === 'system' && frame.subtype === 'compact_boundary'))) return;
    this.transaction(() => {
      const s = record.sessionId;
      const n = Number(this.sql('SELECT max(n) AS n FROM frames WHERE s=?').get(s)?.n ?? 0) + 1;
      const uuid = frame.uuid ?? randomUUID();
      const data = { sessionId: s, cwd: record.cwd, timestamp: new Date(ts).toISOString(), ...frame, uuid };
      this.sql('INSERT INTO frames VALUES(?,?,?,?)').run(s, t, n, JSON.stringify(data));
      const ids = [uuid, frame.message?.id];
      if (Array.isArray(frame.message?.content)) {
        for (const block of frame.message.content) if (block?.type === 'tool_use') ids.push(block.id);
      }
      for (const id of ids) if (id) this.sql('INSERT OR IGNORE INTO locations VALUES(?,?,?)').run(s, id, n);
      this.bump(s);
    });
  }

  messageMetas(s: string, ids: readonly string[]): Map<string, Record<string, unknown>> {
    const result = new Map<string, Record<string, unknown>>();
    const all = [...new Set(ids)];
    for (let i = 0; i < all.length; i += 500) {
      const chunk = all.slice(i, i + 500);
      const rows = this.sql(`SELECT l.id, f.data FROM locations l JOIN frames f ON f.s=l.s AND f.n=l.n
        WHERE l.s=? AND l.id IN (${chunk.map(() => '?').join(',')})`).all(s, ...chunk);
      for (const row of rows) {
        const id = String(row.id);
        const data = JSON.parse(String(row.data)) as { type?: unknown; uuid?: unknown; meta?: Record<string, unknown> };
        if (data.type === 'user' && data.uuid === id && data.meta !== undefined) result.set(id, data.meta);
      }
    }
    return result;
  }

  detail(s: string, id: string) {
    const row = this.sql('SELECT data FROM frames WHERE s=? AND n=(SELECT n FROM locations WHERE s=? AND id=?)')
      .get(s, s, id);
    return row ? JSON.parse(String(row.data)) : null;
  }

  page(s: string, q: HistoryQuery): HistoryPage {
    const version = String(this.sql('SELECT version FROM sessions WHERE id=?').get(s)?.version ?? '');
    if (!q.before && !q.locate && version === q.since) return { version, entries: [], unchanged: true };
    const end = Number(this.sql('SELECT max(n) AS n FROM frames WHERE s=? AND n<?')
      .get(s, q.before ?? Number.MAX_SAFE_INTEGER)?.n ?? 0);
    const count = q.turns === 'all' ? -1 : Math.min(200, Math.max(1, q.turns ?? (q.limit ? 200 : 1)));
    const rows = this.sql(`SELECT t.id,t.data,(SELECT min(n) FROM frames WHERE s=t.s AND t=t.id) AS first
      FROM turns t WHERE t.s=? AND (first<=? OR first IS NULL) ORDER BY rowid DESC LIMIT ?`).all(s, end, count);
    let start = Number(rows.at(-1)?.first ?? 1);
    if (q.limit && !q.turns) start = Math.max(start, end - Math.min(2000, Math.max(1, q.limit)) + 1);
    if (q.locate) {
      const hit = this.sql('SELECT n FROM locations WHERE s=? AND id=?').get(s, q.locate);
      if (hit) start = Math.min(start, Number(hit.n));
    }
    const frames = this.sql('SELECT data FROM frames WHERE s=? AND n BETWEEN ? AND ? ORDER BY n').all(s, start, end);
    const turns = this.sql(`SELECT id,data FROM turns WHERE s=? AND id IN
      (SELECT DISTINCT t FROM frames WHERE s=? AND n BETWEEN ? AND ?) ORDER BY rowid`).all(s, s, start, end);
    const usages = this.sql(`SELECT t,data FROM usages WHERE s=? AND t IN
      (SELECT DISTINCT t FROM frames WHERE s=? AND n BETWEEN ? AND ?) ORDER BY rowid`).all(s, s, start, end);
    const usageByTurn = new Map<string, EngineUsage[]>();
    for (const row of usages) {
      const turnId = String(row.t);
      const usage = JSON.parse(String(row.data)) as EngineUsage;
      const list = usageByTurn.get(turnId);
      if (list) list.push(usage);
      else usageByTurn.set(turnId, [usage]);
    }
    return { version, entries: frames.map((row) => JSON.parse(String(row.data))),
      turns: turns.map((row) => {
        const turn = JSON.parse(String(row.data)) as Turn;
        const usage = usageByTurn.get(String(row.id));
        return usage ? { ...turn, usage } : turn;
      }), hasMore: start > 1,
      range: { startLine: start, endLine: end } };
  }

  point(s: string, messageId?: string) {
    if (messageId === undefined) return { dropTurns: 0, row: Number.MAX_SAFE_INTEGER };
    const hit = this.sql(`SELECT rowid,anchor,data FROM turns WHERE s=? AND id=
      (SELECT t FROM frames WHERE s=? AND n=(SELECT n FROM locations WHERE s=? AND id=?))`).get(s, s, s, messageId);
    if (!hit || !(JSON.parse(String(hit.data)) as Turn).messageIds.includes(messageId)) {
      throw fault('INVALID_ARGUMENT', '找不到该回合的起始消息');
    }
    const row = Number(hit.rowid);
    const dropTurns = Number(this.sql('SELECT count(*) AS n FROM turns WHERE s=? AND rowid>=?').get(s, row)?.n);
    return { row, dropTurns, anchor: hit.anchor === null ? undefined : String(hit.anchor),
      prefill: this.detail(s, messageId)?.content };
  }

  branch(s: string, row: number, target?: string) {
    this.transaction(() => {
      if (target) {
        this.sql('INSERT INTO turns SELECT ?,id,data,anchor FROM turns WHERE s=? AND rowid<? ORDER BY rowid')
          .run(target, s, row);
        this.sql('INSERT INTO frames SELECT ?,t,n,data FROM frames WHERE s=? AND t IN (SELECT id FROM turns WHERE s=?)')
          .run(target, s, target);
        this.sql('INSERT INTO locations SELECT ?,id,n FROM locations WHERE s=? AND n IN (SELECT n FROM frames WHERE s=?)')
          .run(target, s, target);
        this.sql(`INSERT INTO usages SELECT ?,id,t,data FROM usages
          WHERE s=? AND t IN (SELECT id FROM turns WHERE s=? AND rowid<?)`)
          .run(target, s, s, row);
      } else {
        this.sql('DELETE FROM turns WHERE s=? AND rowid>=?').run(s, row);
        this.sql('DELETE FROM inflight WHERE s=? AND t NOT IN (SELECT id FROM turns WHERE s=?)').run(s, s);
        this.sql('DELETE FROM frames WHERE s=? AND t NOT IN (SELECT id FROM turns WHERE s=?)').run(s, s);
        this.sql('DELETE FROM locations WHERE s=? AND n NOT IN (SELECT n FROM frames WHERE s=?)').run(s, s);
        this.sql('DELETE FROM usages WHERE s=? AND t NOT IN (SELECT id FROM turns WHERE s=?)').run(s, s);
        this.bump(s);
      }
    });
  }
}
