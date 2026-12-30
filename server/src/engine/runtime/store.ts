// 只在宿主机加载。队列、交付凭据和转录共用事务，流增量只进内存补发窗口。
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { turnHasMessage } from '@cosyee/shared';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type {
  AccountRef, MainEngineId, EngineQueueItem, EngineRequest, EngineSessionInfo, EngineTurn, EngineTurnEnd,
  EngineContextUsage, EngineUsage, HistoryPage, HistoryQuery, OpenSession,
} from '@cosyee/shared';
import { fault, type NativeSessionRef, type SessionParent } from '../contract.js';
import { userFrame } from './common.js';
import { DamagedRecord } from '../shared/persisted.js';
import { compactionData, content, inputItem, intentData, sessionData, turnData } from './persisted.js';
import { DeliveryReceipts, deliveryRows } from './deliveryReceipts.js';

export interface Opening {
  cwd: string; engine: MainEngineId; machine: string; accountId: string; isNew: boolean; at: number;
}
export type OpeningLookup = (sessionId: string) => Opening | undefined;

export interface RecordData extends Omit<OpenSession, 'parent'> {
  sessionId: string;
  account: AccountRef;
  model: string;
  kind: string;
  parent?: SessionParent;
  createdAt: number;
  lastActiveAt: number;
  revision: number;
  native?: NativeSessionRef;
  paths?: EngineSessionInfo['paths'];
  requests?: EngineRequest[];
  lastContext?: EngineContextUsage;
}

interface Frame {
  type?: string;
  subtype?: string;
  uuid?: string;
  message?: { id?: string; content?: { type: string; id?: string; tool_use_id?: string }[] };
}

type Turn = NonNullable<HistoryPage['turns']>[number];

export type OperationIdentity = Readonly<{ kind: 'stop' | 'quota'; sessionId: string; token: string | null }>;

const stopToken = "(SELECT token FROM journal_identity WHERE kind='stop' AND session_id=stops.session_id)";
const quotaToken = "(SELECT token FROM journal_identity WHERE kind='quota' AND session_id=quota_journals.s)";

function identity(kind: OperationIdentity['kind'], sessionId: string, token: unknown, legacy = false): OperationIdentity {
  if (typeof token === 'string' || (legacy && token === null)) return { kind, sessionId, token };
  throw fault('INTERNAL', '日志操作身份无效');
}

function matches(expected: OperationIdentity | undefined, kind: OperationIdentity['kind'], s: string): expected is OperationIdentity {
  return expected?.kind === kind && expected.sessionId === s
    && (expected.token === null || typeof expected.token === 'string');
}

// 旧程序的同值写也要换代。UPSERT 已有行只走 UPDATE 轮换，RETURNING 在 AFTER 触发器之前取值。
function identityTriggers(kind: OperationIdentity['kind']) {
  const table = kind === 'stop' ? 'stops' : 'quota_journals';
  const key = kind === 'stop' ? 'session_id' : 's';
  const rotate = `INSERT INTO journal_identity(kind,session_id,token) VALUES('${kind}',NEW.${key},
        lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2)
          || '-' || substr('89ab',1+(random() & 3),1) || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6))))
        ON CONFLICT(kind,session_id) DO UPDATE SET token=excluded.token;`;
  const remove = `DELETE FROM journal_identity WHERE kind='${kind}' AND session_id=OLD.${key}`;
  return `
    CREATE TRIGGER IF NOT EXISTS ${kind}_identity_insert BEFORE INSERT ON ${table}
    WHEN NOT EXISTS (SELECT 1 FROM ${table} WHERE ${key}=NEW.${key})
    BEGIN ${rotate} END;
    CREATE TRIGGER IF NOT EXISTS ${kind}_identity_update BEFORE UPDATE ON ${table} BEGIN
      ${remove} AND OLD.${key} IS NOT NEW.${key};
      ${rotate}
    END;
    CREATE TRIGGER IF NOT EXISTS ${kind}_identity_delete AFTER DELETE ON ${table}
    BEGIN ${remove}; END;`;
}

type SavePart = 'start' | 'nativeStart' | 'switch' | 'requests' | 'end';

const sameBinding = `id=? AND json_extract(data,'$.sessionId')=?
  AND json_extract(data,'$.createdAt')=? AND json_extract(data,'$.kind')=?
  AND coalesce(json_type(data,'$.ephemeral'),'false')='false'
  AND json_extract(data,'$.cwd')=? AND json_extract(data,'$.account.machine')=?
  AND json_extract(data,'$.account.type')=? AND json_extract(data,'$.account.accountId')=?`;

const saveEnd = `INSERT INTO sessions (id,data,version)
  SELECT id,json_patch(data,?),version FROM sessions WHERE ${sameBinding}
  ON CONFLICT(id) DO UPDATE SET data=excluded.data`.replace(/\s+/g, ' ');

function bindingValues(expected: RecordData) {
  const { sessionId, createdAt, kind, cwd, account } = expected;
  return [sessionId, sessionId, createdAt, kind, cwd, account.machine, account.type, account.accountId];
}

function saveFields(part: Exclude<SavePart, 'end'>) {
  switch (part) {
    case 'start': return ['paths'] as const;
    case 'nativeStart': return ['paths', 'native'] as const;
    case 'switch': return ['paths', 'native', 'account'] as const;
    case 'requests': return ['requests'] as const;
  }
}

/** 只读查一条会话记录。库不存在或打不开时返回 undefined，不建库、不升级、不启动引擎服务 */
export function readRecord(file: string, id: string): RecordData | undefined {
  if (!existsSync(file)) return;
  let db: DatabaseSync | undefined;
  try {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    const row = db.prepare('SELECT data FROM sessions WHERE id=?').get(id);
    return row && JSON.parse(String(row.data));
  } catch {
    return;
  } finally {
    db?.close();
  }
}

const anyTurn = 'SELECT 1 FROM turns WHERE s=? LIMIT 1';

/** 引擎库尚未打开时只读检查。查询失败不能当作空会话。 */
export function readHasAnyTurn(file: string, id: string): boolean {
  if (!statSync(file, { throwIfNoEntry: false })) return false;
  const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    return !!db.prepare(anyTurn).get(id);
  } finally { db.close(); }
}

interface LegacyReplay {
  decision: 'review' | 'plan-hold';
  evidence: string;
  write(decision: LegacyReplay['decision'], evidence: string): boolean;
}

export class Store {
  readonly receipts: DeliveryReceipts;
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private depth = 0;
  private readonly rollbackDecisions = new Map<number, Map<string, LegacyReplay>>();

  // 每层保留第一次登记的 CAS 基准；后续升级只替换决策和证据，不引用将被回滚的中间 token。
  onLegacyRollback(id: string, next: LegacyReplay) {
    if (!this.depth) return;
    let layer = this.rollbackDecisions.get(this.depth);
    if (!layer) this.rollbackDecisions.set(this.depth, layer = new Map());
    const first = layer.get(id);
    if (!first) layer.set(id, next);
    else if (next.decision === 'plan-hold') layer.set(id, { ...next, write: first.write });
  }

  constructor(file: string) {
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    this.db = new sqlite.DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, version TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS managed_sessions(s TEXT PRIMARY KEY NOT NULL);
      -- 回合、帧都会更新 usage version；续发只跟随绑定的代次，换回原值也不能复用。
      CREATE TABLE IF NOT EXISTS legacy_recovery(s TEXT PRIMARY KEY, target TEXT NOT NULL, decision TEXT NOT NULL, evidence TEXT NOT NULL, token TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS binding_epochs(s TEXT PRIMARY KEY, token TEXT NOT NULL);
      -- binding_change 用 UPDATE 轮换令牌；只在建行写入首代锚点，不能在首次使用时推断。
      CREATE TABLE IF NOT EXISTS initial_bindings(s TEXT PRIMARY KEY, token TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS initial_binding_insert AFTER INSERT ON binding_epochs BEGIN
        INSERT OR REPLACE INTO initial_bindings VALUES(NEW.s,NEW.token); END;
      CREATE TRIGGER IF NOT EXISTS initial_binding_remove AFTER DELETE ON binding_epochs BEGIN
        DELETE FROM initial_bindings WHERE s=OLD.s; END;
      CREATE TRIGGER IF NOT EXISTS binding_insert AFTER INSERT ON sessions BEGIN
        INSERT OR REPLACE INTO binding_epochs VALUES(NEW.id,lower(hex(randomblob(16)))); END;
      CREATE TRIGGER IF NOT EXISTS binding_change AFTER UPDATE OF data ON sessions
        WHEN json_extract(OLD.data,'$.createdAt','$.cwd','$.account') IS NOT json_extract(NEW.data,'$.createdAt','$.cwd','$.account')
        BEGIN INSERT INTO binding_epochs VALUES(NEW.id,lower(hex(randomblob(16))))
          ON CONFLICT(s) DO UPDATE SET token=excluded.token; END;
      CREATE TRIGGER IF NOT EXISTS binding_remove AFTER DELETE ON sessions BEGIN
        DELETE FROM binding_epochs WHERE s=OLD.id; END;
      CREATE TABLE IF NOT EXISTS stops(session_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_journals(
        s TEXT PRIMARY KEY NOT NULL, data TEXT, quarantine TEXT, CHECK(data IS NOT NULL OR quarantine IS NOT NULL)
      );
      CREATE TABLE IF NOT EXISTS openings(s TEXT PRIMARY KEY, cwd TEXT NOT NULL, engine TEXT NOT NULL,
        machine TEXT NOT NULL, accountId TEXT NOT NULL, isNew INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inputs(s TEXT, id TEXT, item TEXT, PRIMARY KEY(s,id));
      CREATE INDEX IF NOT EXISTS held_order ON inputs(s) WHERE item IS NOT NULL
        AND CASE WHEN json_valid(item) THEN json_extract(item,'$.heldReason') IS NOT NULL
          OR json_array_length(item,'$.meta.holdReasons')>0 ELSE 1 END;
      CREATE TABLE IF NOT EXISTS operations(s TEXT, kind TEXT, id TEXT, step TEXT, data TEXT, at INTEGER, PRIMARY KEY(s,kind,id));
      CREATE TRIGGER IF NOT EXISTS accept_input AFTER INSERT ON inputs BEGIN
        DELETE FROM operations WHERE s=NEW.s AND kind='send' AND id=NEW.id;
      END;
      CREATE INDEX IF NOT EXISTS pending ON inputs(s) WHERE item IS NOT NULL;
      CREATE TABLE IF NOT EXISTS turns(s TEXT, id TEXT, data TEXT, anchor TEXT, PRIMARY KEY(s,id));
      CREATE INDEX IF NOT EXISTS ordered_turns ON turns(s);
      CREATE TABLE IF NOT EXISTS frames(s TEXT, t TEXT, n INTEGER, data TEXT, PRIMARY KEY(s,n));
      CREATE INDEX IF NOT EXISTS turn_frames ON frames(s,t,n);
      CREATE TABLE IF NOT EXISTS locations(s TEXT, id TEXT, n INTEGER, PRIMARY KEY(s,id));
      CREATE TABLE IF NOT EXISTS usages(s TEXT, id TEXT, t TEXT, data TEXT, PRIMARY KEY(s,id));
      CREATE INDEX IF NOT EXISTS turn_usages ON usages(s,t);
      CREATE TABLE IF NOT EXISTS compactions(s TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);
    // 不扩旧表，也不回填：旧行的空身份只能匹配到它第一次被改写或删除为止。
    this.receipts = this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS journal_identity(
          kind TEXT NOT NULL CHECK(kind IN ('stop','quota')), session_id TEXT NOT NULL, token TEXT NOT NULL,
          PRIMARY KEY(kind,session_id)
        ) WITHOUT ROWID;
        ${identityTriggers('stop')}
        ${identityTriggers('quota')}
      `);
      return new DeliveryReceipts(query => this.sql(query), work => this.transaction(work),
        work => this.reserveTransaction(work));
    });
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

  /** 装配同库组件，外部动作前的写入沿用投递预留的持久性。 */
  attach<T>(create: (db: DatabaseSync, durable: <R>(work: () => R) => R) => T): T {
    return create(this.db, work => this.reserveTransaction(work));
  }

  private sql(query: string, fresh = false) {
    if (fresh) return this.db.prepare(query);
    let statement = this.statements.get(query);
    if (!statement) {
      statement = this.db.prepare(query);
      this.statements.set(query, statement);
    }
    return statement;
  }

  transaction<T>(work: () => T): T {
    return this.runTransaction(work, 'BEGIN IMMEDIATE');
  }

  readSnapshot<T>(read: () => T): T {
    return this.depth ? read() : this.runTransaction(read, 'BEGIN DEFERRED');
  }

  private setSynchronous(mode: 'FULL' | 'NORMAL') {
    // PRAGMA 可在 prepare 时生效或取值，设置和读回都不能复用上一次的语句。
    if (this.depth || this.db.isTransaction) throw new Error('不能在事务内切换投递同步级别');
    this.sql(`PRAGMA synchronous=${mode}`, true).run();
    const actual = this.sql('PRAGMA synchronous', true).get()?.synchronous;
    if (actual !== (mode === 'FULL' ? 2 : 1)) throw new Error('投递同步级别未生效');
  }

  private reserveTransaction<T>(work: () => T): T {
    if (this.depth || this.db.isTransaction) throw new Error('投递预留必须使用独立根事务');
    try {
      this.setSynchronous('FULL');
      return this.transaction(work);
    } finally {
      try {
        this.setSynchronous('NORMAL');
      } catch {
        // 还原或日志失败都不能推翻已提交的预留，也不能覆盖原错。
        try { console.warn('投递预留后未能恢复 SQLite NORMAL 同步级别'); } catch {}
      }
    }
  }

  private runTransaction<T>(work: () => T, begin: 'BEGIN IMMEDIATE' | 'BEGIN DEFERRED'): T {
    const savepoint = `runtime_sp_${this.depth}`;
    const root = this.depth === 0;
    this.db.exec(root ? begin : `SAVEPOINT ${savepoint}`);
    this.depth++;
    let committed = false, rolledBack = false;
    try {
      const result = work();
      this.db.exec(root ? 'COMMIT' : `RELEASE ${savepoint}`);
      committed = true;
      return result;
    } catch (e) {
      try {
        this.db.exec(root ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
        rolledBack = true;
      } catch {}
      throw e;
    } finally {
      const layer = this.rollbackDecisions.get(this.depth);
      if (layer) this.rollbackDecisions.delete(this.depth);
      this.depth--;
      // 内层回滚立即在父层重放；即使父层捕获异常并提交，也不会丢暂停。
      if (layer && !(root && committed)) for (const [id, entry] of layer) {
        if (committed || (rolledBack && entry.write(entry.decision, entry.evidence))) this.onLegacyRollback(id, entry);
      }
    }
  }

  // 管家可能改用外部库或下次不启用。先记归属再建稿/投递，撤销、删除都不复用负责人编号。
  markManagedSession(id: string) {
    this.sql('INSERT OR IGNORE INTO managed_sessions(s) VALUES(?)').run(id);
  }
  hasManagedSession(id: string) { return !!this.sql('SELECT 1 FROM managed_sessions WHERE s=?').get(id); }

  close() { this.db.close(); }

  save(record: RecordData, expected?: RecordData, part?: SavePart): true | void {
    if (record.ephemeral) return;
    if (expected !== undefined) {
      if (expected.ephemeral || record.sessionId !== expected.sessionId || !part) return;
      if (part === 'end') {
        const patch = JSON.stringify({ requests: record.requests ?? [], lastActiveAt: record.lastActiveAt,
          lastContext: record.lastContext });
        if (this.sql(saveEnd).run(patch, ...bindingValues(expected)).changes > 0) return true;
        return;
      }
      // 在同一条写语句里核对绑定，只替换本次负责的顶层字段，不用旧快照覆盖其他更新。
      let data = 'data';
      const values: string[] = [];
      for (const field of saveFields(part)) {
        const value = record[field];
        if (value === undefined) {
          data = `json_remove(${data},'$.${field}')`;
        } else {
          data = `json_set(${data},'$.${field}',json(?))`;
          values.push(JSON.stringify(value));
        }
      }
      const result = this.sql(`INSERT INTO sessions(id,data,version)
        SELECT id,${data},version FROM sessions WHERE ${sameBinding}
        ON CONFLICT(id) DO UPDATE SET data=excluded.data${part === 'switch' ? ',version=lower(hex(randomblob(16)))' : ''}`)
        .run(...values, ...bindingValues(expected));
      if (result.changes > 0) return true;
      return;
    }
    // 绑定改回原值也不能继承原实例的恢复授权。与账号、目录无关的保存不刷新版本。
    const result = this.sql(`INSERT INTO sessions VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,
      version=CASE WHEN json_extract(sessions.data,'$.cwd','$.account.machine','$.account.type','$.account.accountId')
        IS NOT json_extract(excluded.data,'$.cwd','$.account.machine','$.account.type','$.account.accountId')
        THEN excluded.version ELSE sessions.version END`)
      .run(record.sessionId, JSON.stringify(record), randomUUID());
    if (result.changes > 0) return true;
  }

  get(id: string): RecordData | undefined {
    const row = this.sql('SELECT data FROM sessions WHERE id=?').get(id);
    return row && sessionData(row.data);
  }

  *records(): Generator<RecordData> {
    for (const row of this.sql('SELECT data FROM sessions').iterate()) yield JSON.parse(String(row.data));
  }

  intent(s: string, kind: string, step: string, data: unknown, id = '') {
    this.sql(`INSERT INTO operations VALUES(?,?,?,?,?,?) ON CONFLICT(s,kind,id)
      DO UPDATE SET step=excluded.step,data=excluded.data,at=excluded.at`)
      .run(s, kind, id, step, JSON.stringify(data), Date.now());
  }
  finishIntent(s: string, kind: string, id = '') {
    this.sql('DELETE FROM operations WHERE s=? AND kind=? AND id=?').run(s, kind, id);
  }
  intents<T>(kind: string, session?: string) {
    const rows = session === undefined ? this.sql('SELECT * FROM operations WHERE kind=? ORDER BY rowid').all(kind)
      : this.sql('SELECT * FROM operations WHERE s=? AND kind=? ORDER BY rowid').all(session, kind);
    return rows.map(r => ({ session: String(r.s), id: String(r.id), step: String(r.step), data: intentData<T>(kind, r) }));
  }
  // 启动批量恢复不能让一条坏意图阻断其他会话；普通读写仍严格解析，禁止当作不存在。
  recoveryIntents<T>(kind: string, isolate: (id: string, error: unknown) => void) {
    const rows = this.sql('SELECT s,step,data FROM operations WHERE kind=? ORDER BY rowid').all(kind);
    return rows.flatMap(row => {
      const session = String(row.s);
      try { return [{ session, data: intentData<T>(kind, row) }]; }
      catch (error) {
        isolate(session, error);
        return [];
      }
    });
  }
  *rawSendIntents() {
    // 分页读取，逐行解析，损坏的 JSON 不妨碍下一条。写事务开始前先结束 SELECT。
    let cursor = 0;
    for (;;) {
      const rows = this.sql(`SELECT rowid,s,id,data FROM operations WHERE kind='send' AND rowid>? ORDER BY rowid LIMIT 128`).all(cursor);
      if (!rows.length) return;
      for (const row of rows) {
        cursor = Number(row.rowid);
        yield { session: String(row.s), id: String(row.id), raw: String(row.data) };
      }
    }
  }
  hasSendIntent(s: string, id: string, raw: string) {
    return !!this.sql(`SELECT 1 FROM operations WHERE s=? AND kind='send' AND id=? AND data=?`).get(s, id, raw);
  }
  private readonly openingRow = (row: Record<string, unknown>): Opening => ({
    cwd: String(row.cwd), engine: row.engine as MainEngineId, machine: String(row.machine),
    accountId: String(row.accountId), isNew: !!row.isNew, at: Number(row.at),
  });
  opening(s: string): Opening | undefined {
    const row = this.sql('SELECT cwd,engine,machine,accountId,isNew,at FROM openings WHERE s=?').get(s);
    return row && this.openingRow(row);
  }
  /** 目录批量判断用，一次取全，不逐会话查。 */
  openings(): Map<string, Opening> {
    return new Map(this.sql('SELECT s,cwd,engine,machine,accountId,isNew,at FROM openings').all()
      .map(row => [String(row.s), this.openingRow(row)]));
  }
  insertOpening(s: string, data: Opening) {
    this.sql('INSERT INTO openings VALUES(?,?,?,?,?,?,?)')
      .run(s, data.cwd, data.engine, data.machine, data.accountId, Number(data.isNew), data.at);
  }
  clearEmptyOpening(s: string) {
    this.sql('DELETE FROM openings WHERE s=? AND NOT EXISTS(SELECT 1 FROM inputs WHERE s=? AND item IS NOT NULL)').run(s, s);
  }
  /** 停止记录与后续外部输入可共存；启动只取是否存在，不加载整队正文。 */
  hasExternalInput(s: string) {
    return !!this.sql(`SELECT 1 FROM inputs WHERE s=? AND item IS NOT NULL
      AND CASE WHEN json_valid(item) THEN json_extract(item,'$.meta.external')=1 OR json_extract(item,'$.source')='peer'
        OR (json_extract(item,'$.source')='system' AND json_extract(item,'$.meta.auto')=1) ELSE 0 END LIMIT 1`).get(s);
  }
  /** 只在启动扫描；不把压缩记录当作普通队列输入。分页释放读游标后才交给恢复方。 */
  *compactWorkSessions() {
    let after = '';
    for (;;) {
      const rows = this.sql(`SELECT s FROM compactions WHERE s > ? AND CASE WHEN json_valid(data) THEN
        json_extract(data,'$.stage')='inject' AND json_extract(data,'$.origin') IN ('manual','request','threshold')
        AND (json_type(data,'$.work') IS NULL OR json_type(data,'$.work')='object')
        AND json_type(data,'$.terminalClaimed') IS NULL END
        ORDER BY s LIMIT 128`).all(after);
      for (const row of rows) yield String(row.s);
      if (rows.length < 128) return;
      after = String(rows[rows.length - 1].s);
    }
  }

  pendingSessions() {
    return this.sql('SELECT s FROM inputs WHERE item IS NOT NULL UNION SELECT s FROM openings').all().map(row => String(row.s));
  }

  remove(id: string) {
    this.transaction(() => {
      this.receipts.remove(id);
      this.sql('DELETE FROM operations WHERE s=?').run(id);
      for (const table of ['legacy_recovery', 'openings', 'inputs', 'turns', 'frames', 'locations', 'usages', 'inflight', 'quota_journals', 'compactions']) {
        this.sql('DELETE FROM ' + table + ' WHERE s=?').run(id);
      }
      this.deleteStop(id);
      this.sql('DELETE FROM sessions WHERE id=?').run(id);
    });
  }

  /** 未完成的压缩，每会话最多一条 */
  readCompaction(s: string): unknown {
    const row = this.sql('SELECT data FROM compactions WHERE s=?').get(s);
    return row && compactionData(row.data);
  }
  writeCompaction(s: string, data: unknown) {
    if (data === null) this.sql('DELETE FROM compactions WHERE s=?').run(s);
    else this.sql('INSERT INTO compactions VALUES(?,?) ON CONFLICT(s) DO UPDATE SET data=excluded.data')
      .run(s, JSON.stringify(data));
  }

  readStopRow(s: string): { data: unknown; identity: OperationIdentity } | undefined {
    const row = this.sql(`SELECT data,${stopToken} AS token FROM stops WHERE session_id=?`).get(s);
    return row && { data: JSON.parse(String(row.data)), identity: identity('stop', s, row.token, true) };
  }
  readStop(s: string): unknown {
    return this.readStopRow(s)?.data;
  }
  writeStop(s: string, data: unknown, updatedAt: number, expected?: OperationIdentity | null): OperationIdentity | false {
    if (expected != null && !matches(expected, 'stop', s)) return false;
    const value = JSON.stringify(data);
    const row = expected === undefined
      ? this.sql(`INSERT INTO stops(session_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET
          data=excluded.data, updated_at=excluded.updated_at RETURNING ${stopToken} AS token`).get(s, value, updatedAt)
      : expected === null
        ? this.sql(`INSERT INTO stops(session_id,data,updated_at) SELECT ?,?,?
            WHERE NOT EXISTS (SELECT 1 FROM stops WHERE session_id=?) RETURNING ${stopToken} AS token`)
          .get(s, value, updatedAt, s)
        : this.sql(`UPDATE stops SET data=?,updated_at=? WHERE session_id=? AND ${stopToken} IS ?
            RETURNING ${stopToken} AS token`).get(value, updatedAt, s, expected.token);
    return row ? identity('stop', s, row.token) : false;
  }
  deleteStop(s: string, expected?: OperationIdentity): boolean {
    if (expected === undefined) return this.sql('DELETE FROM stops WHERE session_id=?').run(s).changes > 0;
    return matches(expected, 'stop', s) && this.sql(`DELETE FROM stops WHERE session_id=? AND ${stopToken} IS ?`)
      .run(s, expected.token).changes > 0;
  }
  *stopRows(): Iterable<{ sessionId: string; data: unknown; identity: OperationIdentity }> {
    for (const row of this.sql(`SELECT session_id,data,${stopToken} AS token FROM stops`).iterate()) {
      const sessionId = String(row.session_id);
      yield { sessionId, data: JSON.parse(String(row.data)), identity: identity('stop', sessionId, row.token, true) };
    }
  }
  *stops() {
    for (const row of this.sql('SELECT session_id,data FROM stops').iterate()) {
      const sessionId = String(row.session_id);
      const data: unknown = JSON.parse(String(row.data));
      yield { sessionId, data };
    }
  }
  // 普通轮在同一读快照内筛选并取齐身份；大批只带走原始行，不能逐项重读。
  readDueStops(now: number, select: (data: unknown, now: number) => import('@cosyee/shared').StopInfo | null, large = false) {
    const read = () => {
      const batchSize = 64;
      const entries: { sessionId: string; info: import('@cosyee/shared').StopInfo }[] = [];
      for (const { sessionId, data } of this.stops()) {
        const info = select(data, now);
        if (info) entries.push({ sessionId, info });
        if (large && entries.length === batchSize) break;
      }
      const byId = new Map<string, OperationIdentity>();
      if (large && entries.length === batchSize) {
        // 先结束 stops() 的迭代，再从同一快照的首行取齐；探测到的前缀不重复投递。
        entries.length = 0;
        const rows = this.sql(`SELECT s.session_id,s.data,j.token FROM stops s
          LEFT JOIN journal_identity j ON j.kind='stop' AND j.session_id=s.session_id`).all();
        function* batches() {
          for (let start = 0; start < rows.length; start += batchSize) {
            const selected: typeof entries = [];
            const identities = new Map<string, OperationIdentity>();
            for (const row of rows.slice(start, start + batchSize)) {
              const info = select(JSON.parse(String(row.data)), now);
              if (!info) continue;
              const sessionId = String(row.session_id);
              selected.push({ sessionId, info });
              identities.set(sessionId, identity('stop', sessionId, row.token, true));
            }
            yield { entries: selected, byId: identities };
          }
        }
        return { entries, byId, batches: batches() };
      }
      if (entries.length) {
        const ids = entries.map(entry => entry.sessionId);
        const rows = this.sql("SELECT session_id,token FROM journal_identity WHERE kind='stop' AND session_id IN (SELECT value FROM json_each(?))")
          .all(JSON.stringify(ids));
        for (const row of rows) {
          const sessionId = String(row.session_id);
          byId.set(sessionId, identity('stop', sessionId, row.token));
        }
      }
      return { entries, byId };
    };
    return this.readSnapshot(read);
  }
  orphanStops() {
    return this.sql('SELECT session_id FROM stops WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id=session_id)')
      .all().map((row) => String(row.session_id));
  }

  // 宿主核对真实会话实例后同步调用。只保存已去除凭据的原文，不投影到 stop 或会话信息。
  readQuotaRow(s: string): { value?: string; quarantine?: string; identity: OperationIdentity } | undefined {
    const row = this.sql(`SELECT data,quarantine,${quotaToken} AS token FROM quota_journals WHERE s=?`).get(s);
    if (!row) return;
    if ((row.data !== null && typeof row.data !== 'string')
        || (row.quarantine !== null && typeof row.quarantine !== 'string')) {
      throw fault('INTERNAL', '额度压缩日志存储类型无效');
    }
    const state: { value?: string; quarantine?: string; identity: OperationIdentity } = {
      identity: identity('quota', s, row.token, true),
    };
    if (row.data !== null) state.value = row.data;
    if (row.quarantine !== null) state.quarantine = row.quarantine;
    return state;
  }
  readQuotaState(s: string) {
    const row = this.readQuotaRow(s);
    return row && { value: row.value, quarantine: row.quarantine };
  }
  *quotaSessions() {
    for (const row of this.sql('SELECT s FROM quota_journals ORDER BY s').iterate()) yield String(row.s);
  }
  writeQuotaJournal(s: string, value: string, expected?: OperationIdentity | null): OperationIdentity | false {
    return this.putQuota(s, 'data', value, expected);
  }
  quarantineQuotaSession(s: string, expected?: OperationIdentity | null): OperationIdentity | false {
    return this.putQuota(s, 'quarantine', randomUUID(), expected);
  }
  private putQuota(s: string, field: 'data' | 'quarantine', value: string,
      expected: OperationIdentity | null | undefined): OperationIdentity | false {
    if (expected != null && !matches(expected, 'quota', s)) return false;
    const put = (): OperationIdentity | false => {
      const insert = `INSERT INTO quota_journals(s,${field}) SELECT id,? FROM sessions WHERE id=?`;
      // 隔离期间换了原件，旧的修复确认也随之失效。标记和操作身份分别生成。
      const reset = field === 'data' ? ', quarantine=CASE WHEN quarantine IS NOT NULL THEN ? END' : '';
      const mark = field === 'data' && expected !== null ? [randomUUID()] : [];
      const row = expected === undefined
        ? this.sql(`${insert} ON CONFLICT(s) DO UPDATE SET ${field}=excluded.${field}${reset}
            RETURNING ${quotaToken} AS token`).get(value, s, ...mark)
        : expected === null
          ? this.sql(`${insert} AND NOT EXISTS (SELECT 1 FROM quota_journals WHERE s=sessions.id)
              RETURNING ${quotaToken} AS token`).get(value, s)
          : this.sql(`UPDATE quota_journals SET ${field}=?${reset} WHERE s=? AND ${quotaToken} IS ?
              AND EXISTS (SELECT 1 FROM sessions WHERE id=quota_journals.s) RETURNING ${quotaToken} AS token`)
            .get(value, ...mark, s, expected.token);
      if (row) return identity('quota', s, row.token);
      if (expected === undefined || !this.sql('SELECT 1 FROM sessions WHERE id=?').get(s)) {
        throw fault('SESSION_NOT_FOUND', '找不到持久会话');
      }
      return false;
    };
    // 仅条件写未命中时需要区分会话消失与身份过期，在同一写锁内判断。
    return expected !== undefined && this.depth === 0 ? this.transaction(put) : put();
  }
  clearQuotaJournal(s: string, expectedValue: string, expected: OperationIdentity | undefined): boolean {
    if (!matches(expected, 'quota', s)) return false;
    return this.transaction(() => {
      if (this.sql(`DELETE FROM quota_journals WHERE s=? AND data=? AND quarantine IS NULL AND ${quotaToken} IS ?`)
        .run(s, expectedValue, expected.token).changes) return true;
      return this.sql(`UPDATE quota_journals SET data=NULL WHERE s=? AND data=? AND quarantine IS NOT NULL
        AND ${quotaToken} IS ?`).run(s, expectedValue, expected.token).changes > 0;
    });
  }
  // 仅在宿主验证修复并清掉对应原件后，用本次隔离标记解除。
  releaseQuotaQuarantine(s: string, expectedMark: string, expected: OperationIdentity | undefined): boolean {
    return matches(expected, 'quota', s) && this.sql(`DELETE FROM quota_journals WHERE s=? AND quarantine=?
      AND data IS NULL AND ${quotaToken} IS ?`).run(s, expectedMark, expected.token).changes > 0;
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
  inflightTurnId(s: string): string | undefined {
    const row = this.sql('SELECT t FROM inflight WHERE s=?').get(s);
    return row && String(row.t);
  }
  hasAnyInflight(s: string): boolean {
    return !!this.sql('SELECT 1 FROM inflight WHERE s=?').get(s);
  }
  finishInflight(s: string, t: string) {
    return this.sql('DELETE FROM inflight WHERE s=? AND t=?').run(s, t).changes > 0;
  }
  toolRunning(s: string, t: string, running: boolean) {
    this.sql('UPDATE inflight SET tool=? WHERE s=? AND t=?').run(Number(running), s, t);
  }

  seen(s: string, id: string) {
    return !!this.sql(`SELECT 1 FROM inputs WHERE s=? AND id=? UNION ALL
      SELECT 1 FROM delivery_receipts WHERE s=? AND id=? AND state='confirmed' LIMIT 1`).get(s, id, s, id);
  }
  inputState(s: string, id: string) {
    const row = this.sql(`SELECT i.item,r.attempt,r.state FROM (SELECT ? AS s, ? AS id) q
      LEFT JOIN inputs i USING(s,id) LEFT JOIN delivery_receipts r USING(s,id)`).get(s, id)!;
    return { attempt: row.attempt, state: row.state,
      item: row.item === null ? undefined : inputItem(row.item, id) };
  }
  // 开轮提交后通常没有未决；单条查询同时验证这一点，否则由信箱读取完整回执。
  confirmedQueue(s: string) {
    const rows = this.sql(`SELECT i.id,i.item,u.digest,i.rowid AS pos FROM inputs i LEFT JOIN delivery_unsent u
      ON u.s=i.s AND u.id=i.id AND json_extract(i.item,'$.messageId')=u.id
        AND NOT EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.s=u.s AND r.id=u.id)
      WHERE i.s=? AND i.item IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM delivery_receipts r WHERE r.s=i.s AND r.id=i.id AND r.state='confirmed')
      UNION ALL SELECT NULL,NULL,NULL,NULL WHERE EXISTS (
        SELECT 1 FROM delivery_receipts INDEXED BY delivery_reserved WHERE s=? AND state='reserved') ORDER BY pos`).all(s, s);
    if (rows.some(row => row.item === null)) return;
    const unsent = new Map<string, string>();
    const queue = rows.map(row => {
      const item = inputItem(row.item, row.id);
      if (typeof row.digest === 'string') unsent.set(item.messageId, row.digest);
      return item;
    });
    return { queue, unsent };
  }
  isInitialBinding(s: string, epoch: string | undefined) {
    return !!epoch && !!this.sql(`SELECT 1 FROM initial_bindings i JOIN binding_epochs b ON b.s=i.s
      WHERE i.s=? AND i.token=? AND b.token=i.token`).get(s, epoch);
  }
  bindingEpoch(s: string) {
    // 升级前已有的会话在首次换绑前没有代次行。
    return String(this.sql('SELECT token FROM binding_epochs WHERE s=?').get(s)?.token ?? 'legacy');
  }
  // 仅取授权前缀。索引按 (s,rowid) 排序，不能用 IN 忽略插队或重排。
  deliveryPrefix(s: string, count: number) {
    return this.sql(`SELECT id,item ${deliveryRows} LIMIT ?`).all(s, count).map(row => inputItem(row.item, row.id));
  }
  private readonly unconfirmed = `NOT EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.s=inputs.s AND r.id=inputs.id AND r.state='confirmed')`;
  private readonly heldRows = `FROM inputs INDEXED BY held_order WHERE item IS NOT NULL
      AND CASE WHEN json_valid(item) THEN json_extract(item,'$.heldReason') IS NOT NULL
        OR json_array_length(item,'$.meta.holdReasons')>0 ELSE 1 END
      AND ${this.unconfirmed}`;
  private readonly heldQuery = `SELECT id,item ${this.heldRows} AND s=?`;

  // 目录只读待投递 id 和暂扣索引中的项（含坏 JSON），不搬运普通消息正文。
  directoryInputs() {
    const pending = new Set(this.sql(`SELECT DISTINCT s FROM inputs INDEXED BY pending
      WHERE item IS NOT NULL AND ${this.unconfirmed}`).all().map(row => String(row.s)));
    // 暂扣消息也可能含大图；只取判定所需的两个字段，不让坏 JSON 中断整批 SELECT。
    const held = new Map<string, string[]>();
    const corrupt = new Set<string>();
    for (const row of this.sql(`SELECT s, CASE WHEN json_valid(item) THEN json_object(
      'heldReason',json_extract(item,'$.heldReason'),
      'meta',json_object('holdReasons',json_extract(item,'$.meta.holdReasons'))) END AS reasons ${this.heldRows}`).iterate()) {
      const id = String(row.s);
      if (row.reasons === null) { corrupt.add(id); continue; }
      const items = held.get(id) ?? [];
      items.push(String(row.reasons));
      held.set(id, items);
    }
    return { pending, held, corrupt };
  }
  hasHeldThrough(s: string, id?: string) {
    return !!(id === undefined ? this.sql(this.heldQuery + ' LIMIT 1').get(s)
      : this.sql(this.heldQuery + ' AND rowid<=(SELECT rowid FROM inputs WHERE s=? AND id=?) LIMIT 1').get(s, s, id));
  }
  heldItems(s: string, through?: string): EngineQueueItem[] {
    const rows = through === undefined ? this.sql(this.heldQuery).all(s)
      : this.sql(this.heldQuery + ' AND rowid<=(SELECT rowid FROM inputs WHERE s=? AND id=?)').all(s, s, through);
    return rows.map(row => inputItem(row.item, row.id));
  }
  // 仅用于已隔离会话的界面快照，不可据此投递或判断队列为空。
  readableInputs(s: string): EngineQueueItem[] {
    return this.sql(`SELECT id,item FROM inputs WHERE s=? AND item IS NOT NULL AND json_valid(item) AND NOT EXISTS (
      SELECT 1 FROM delivery_receipts r WHERE r.s=inputs.s AND r.id=inputs.id AND r.state IN ('confirmed','reserved')
    ) ORDER BY rowid`).all(s).flatMap(row => {
      try { return [inputItem(row.item, row.id)]; }
      catch (error) { if (error instanceof DamagedRecord) return []; throw error; }
    });
  }
  // 冷开在同一快照内先查两个稀疏索引。即便原件为空，预留也须进入信箱完整校验。
  hasMailboxRows(s: string) {
    return !!this.sql('SELECT 1 FROM inputs WHERE s=? AND item IS NOT NULL LIMIT 1').get(s)
      || this.receipts.hasPending(s);
  }
  pending(s: string, forDelivery?: boolean, limit?: number): EngineQueueItem[] {
    const query = forDelivery
      ? `SELECT id,item FROM inputs WHERE s=? AND item IS NOT NULL AND ${this.unconfirmed} ORDER BY inputs.rowid`
      : 'SELECT id,item FROM inputs WHERE s=? AND item IS NOT NULL ORDER BY rowid';
    const rows = limit === undefined ? this.sql(query).all(s) : this.sql(query + ' LIMIT ?').all(s, limit);
    return rows.map(row => inputItem(row.item, row.id));
  }
  enqueue(s: string, item: EngineQueueItem, position: 'head' | 'tail' = 'tail') {
    // 普通消息仍由 SQLite 分配 rowid；仅续接说明占用现有队首之前的位置。
    this.sql(`INSERT INTO inputs(rowid,s,id,item) VALUES(
      CASE WHEN ? THEN (SELECT coalesce(min(rowid),0)-1 FROM inputs) END,?,?,?)`)
      .run(position === 'head' ? 1 : 0, s, item.messageId, JSON.stringify(item));
  }
  matchesSession(expected: RecordData): boolean {
    return !expected.ephemeral && !!this.sql(`SELECT 1 FROM sessions WHERE ${sameBinding}`).get(...bindingValues(expected));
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
  start(s: string, turn: EngineTurn, anchor?: string, adopted = false) {
    this.transaction(() => {
      this.sql('DELETE FROM openings WHERE s=?').run(s);
      this.sql('INSERT INTO turns VALUES(?,?,?,?)').run(s, turn.turnId, JSON.stringify({ consumedSteerIds: [], ...turn }), anchor ?? null);
      this.sql('INSERT OR REPLACE INTO inflight(s,t) VALUES(?,?)').run(s, turn.turnId);
      // 暂停以会话为键；仅真实开轮事务提交才换代。回执补建不是新任务。
      if (!adopted && turn.startedBy === 'message') this.sql('DELETE FROM legacy_recovery WHERE s=?').run(s);
      this.bump(s);
    });
  }
  end(s: string, turn: EngineTurn, result: EngineTurnEnd, endedAt: number,
      hostInterrupted = false, activitySaved = false, expected?: RecordData) {
    this.transaction(() => {
      // 插话补存可能先于内存快照提交，轮末不能撤销已经写入的归属。
      const row = this.sql('SELECT data FROM turns WHERE s=? AND id=?').get(s, turn.turnId);
      const saved = row && this.readTurn(s, row.data).consumedSteerIds;
      const consumedSteerIds = [...new Set([...(saved ?? []), ...(turn.consumedSteerIds ?? [])])];
      const ended = this.sql('UPDATE turns SET data=? WHERE s=? AND id=?')
        .run(JSON.stringify({ ...turn, ...result, endedAt, consumedSteerIds }), s, turn.turnId);
      if (!ended.changes) throw fault('INTERNAL', '回合结束结果未写入');
      if (!hostInterrupted && !this.finishInflight(s, turn.turnId) && this.hasInflight(s, turn.turnId)) {
        throw fault('INTERNAL', '回合执行标记未清除');
      }
      // 只有本轮在同一事务中已保存时间才能略过 JSON 改写。保留待答时仍需单独补时间。
      const updated = activitySaved ? this.bump(s)
        : expected ? !expected.ephemeral && s === expected.sessionId
          && this.sql(`UPDATE sessions SET version=?, data=json_set(data,'$.lastActiveAt',json(?)) WHERE ${sameBinding}`)
            .run(randomUUID(), JSON.stringify(endedAt), ...bindingValues(expected)).changes > 0
        : this.sql("UPDATE sessions SET version=?, data=json_set(data,'$.lastActiveAt',json(?)) WHERE id=?")
          .run(randomUUID(), JSON.stringify(endedAt), s).changes > 0;
      if (!updated) throw fault('INTERNAL', '会话结束状态未写入');
    });
  }
  /** 除中断的那一轮外没有别的回合，原生记录可能还没写出来 */
  firstTurn(s: string) {
    return !this.sql('SELECT 1 FROM turns WHERE s=? AND id NOT IN (SELECT t FROM inflight WHERE s=?) LIMIT 1').get(s, s)
      && (this.hasAnyInflight(s) || this.receipts.hasPending(s));
  }
  private readTurn(s: string, raw: unknown): Turn {
    return this.resolveTurn(s, turnData(raw));
  }
  private resolveTurn(s: string, turn: Turn): Turn {
    if (turn.consumedSteerIds) return turn;
    // 旧库混存开轮和插话，只信同轮、同编号的用户帧，不猜缺失的模式。
    const messageIds: string[] = [], consumedSteerIds: string[] = [];
    for (const id of turn.messageIds) {
      const row = this.sql(`SELECT data FROM frames WHERE s=? AND t=? AND n=(SELECT n FROM locations WHERE s=? AND id=?)`)
        .get(s, turn.turnId, s, id);
      const frame = row && JSON.parse(String(row.data));
      if (frame?.type !== 'user' || frame.uuid !== id) continue;
      if (frame.mode === 'next') consumedSteerIds.push(id);
      else if (frame.mode === 'start' || frame.mode === 'later') messageIds.push(id);
    }
    return { ...turn, messageIds, consumedSteerIds };
  }
  lastTurn(s: string) {
    // 只在库内跳过能证明编号数组为空的未结束轮。坏 JSON 和其余结构仍交给 turnData 判错。
    const rows = this.sql(`SELECT data FROM turns WHERE s=? AND CASE WHEN json_valid(data) THEN
      json_type(data,'$.endedAt') IS NOT NULL OR json_type(data,'$.messageIds') IS NOT 'array'
      OR json_array_length(data,'$.messageIds')<>0 OR (json_type(data,'$.consumedSteerIds') IS NOT NULL AND
        (json_type(data,'$.consumedSteerIds')<>'array' OR json_array_length(data,'$.consumedSteerIds')<>0))
      ELSE 1 END ORDER BY rowid DESC`);
    for (const row of rows.iterate(s)) {
      const turn = turnData(row.data) as Turn;
      if (turn.outcome && turn.endedAt != null) {
        return { ...this.resolveTurn(s, turn), outcome: turn.outcome, endedAt: turn.endedAt };
      }
    }
    return null;
  }
  turnInput(s: string, id: string): { id: string; text: string }[] {
    const row = this.sql('SELECT data FROM turns WHERE s=? AND id=?').get(s, id);
    const ids = row ? this.readTurn(s, row.data).messageIds : [];
    return ids.map(id => {
      const frame = this.detail(s, id);
      if (frame === null) return { id, text: '' };
      const parts: unknown = frame.content;
      if (!content(parts)) throw new DamagedRecord('用户帧损坏');
      return { id, text: parts.map(part => part.type === 'text' ? part.text : part.path ? `@"${part.path}"` : '[图片]').join('') };
    });
  }
  /** 已结束的回合也算，不用首轮崩溃恢复的判据。 */
  hasAnyTurn(s: string): boolean { return !!this.sql(anyTurn).get(s); }
  hasTurn(s: string, id: string) { return !!this.sql('SELECT 1 FROM turns WHERE s=? AND id=?').get(s, id); }
  /** 以这条消息为输入的回合，按用户帧定位 */
  turnOfMessage(s: string, messageId: string): Turn | undefined {
    const row = this.sql(`SELECT data FROM turns WHERE s=? AND id=
      (SELECT t FROM frames WHERE s=? AND n=(SELECT n FROM locations WHERE s=? AND id=?))`).get(s, s, s, messageId);
    const turn = row ? this.readTurn(s, row.data) : undefined;
    return turnHasMessage(turn, messageId) ? turn : undefined;
  }
  *legacyPlanSessions() {
    // 保留损坏记录交由逐会话 get() 处理，避免整库 json_each 在一条坏记录处中断。
    for (const row of this.sql(`SELECT id FROM sessions WHERE CASE WHEN json_valid(data) THEN
      EXISTS (SELECT 1 FROM json_each(data,'$.requests') WHERE type='object' AND json_extract(value,'$.kind')='plan')
      ELSE 0 END`).iterate()) yield String(row.id);
  }

  legacyTurnBoundary(s: string) {
    const row = this.sql('SELECT id FROM turns WHERE s=? ORDER BY rowid DESC LIMIT 1').get(s);
    return row && String(row.id);
  }

  frameRevision(s: string, t: string) {
    return Number(this.sql('SELECT max(n) AS n FROM frames WHERE s=? AND t=?').get(s, t)?.n ?? 0);
  }

  legacyDecision(s: string) {
    const row = this.sql('SELECT target,decision,evidence,token FROM legacy_recovery WHERE s=?').get(s);
    if (!row) return;
    const { target, decision, evidence, token } = row;
    if ((decision !== 'plan-hold' && decision !== 'review') || typeof target !== 'string' || !target ||
        typeof token !== 'string' || !token || typeof evidence !== 'string' || !evidence) throw new DamagedRecord('旧规划暂停记录损坏');
    return { target, decision, evidence, token } as const;
  }

  // 只替换读到的那一代；首次登记也不能覆盖另一个连接已写入的结论。
  saveLegacyDecision(s: string, expected: string | undefined, target: string, decision: 'plan-hold' | 'review', evidence: string) {
    const token = randomUUID();
    return expected === undefined
      ? !!this.sql('INSERT INTO legacy_recovery VALUES(?,?,?,?,?) ON CONFLICT(s) DO NOTHING').run(s, target, decision, evidence, token).changes
      : !!this.sql('UPDATE legacy_recovery SET target=?,decision=?,evidence=?,token=? WHERE s=? AND token=?')
        .run(target, decision, evidence, token, s, expected).changes;
  }

  recoveryTurn(s: string, id: string) {
    const row = this.sql('SELECT data FROM turns WHERE s=? AND id=?').get(s, id);
    if (!row) return;
    const { messageIds, startedAt } = this.readTurn(s, row.data);
    if (!Number.isFinite(startedAt)) throw new DamagedRecord('中断回合时间损坏');
    return { startedAt: startedAt as number, messageIds };
  }

  turnFrames(s: string, t: string): unknown[] {
    return this.sql('SELECT data FROM frames WHERE s=? AND t=? ORDER BY n').all(s, t).map(row => JSON.parse(String(row.data)));
  }
  usageVersion(s: string) {
    return this.sql('SELECT version FROM sessions WHERE id=?').get(s)?.version as string | undefined;
  }
  *usages(s: string, turnId?: string): Generator<EngineUsage> {
    const rows = turnId === undefined ? this.sql('SELECT data FROM usages WHERE s=?').iterate(s)
      : this.sql('SELECT data FROM usages WHERE s=? AND t=?').iterate(s, turnId);
    for (const row of rows) yield JSON.parse(String(row.data));
  }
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
    const save = () => this.frame(record, t, { ...extra, type: 'user', uuid: id, content: item.content,
      message: { role: 'user', content: text } }, item.at);
    if (mode !== 'next') return save();
    this.transaction(() => {
      const s = record.sessionId;
      const row = this.sql('SELECT data FROM turns WHERE s=? AND id=?').get(s, t);
      if (!row) throw fault('INTERNAL', '插话所属回合不存在');
      const turn = this.readTurn(s, row.data);
      // 轮末可能先于补存写入归属，仍须补齐用户帧。
      if (!turnHasMessage(turn, id)) {
        const consumedSteerIds = [...(turn.consumedSteerIds ?? []), id];
        this.sql('UPDATE turns SET data=? WHERE s=? AND id=?').run(JSON.stringify({ ...turn, consumedSteerIds }), s, t);
      }
      save();
    });
  }

  frame(record: RecordData, t: string, input: unknown, ts: number) {
    const frame = input as Frame;
    if (!frame || (frame.type !== 'assistant' && frame.type !== 'user'
        && !(frame.type === 'system' && frame.subtype === 'compact_boundary'))) return;
    this.transaction(() => {
      const s = record.sessionId;
      const uuid = frame.uuid ?? randomUUID();
      const data = { sessionId: s, cwd: record.cwd, timestamp: new Date(ts).toISOString(), ...frame, uuid };
      const n = Number(this.sql(`INSERT INTO frames VALUES(?,?,
        (SELECT coalesce(max(n),0)+1 FROM frames WHERE s=?),?) RETURNING n`).get(s, t, s, JSON.stringify(data))!.n);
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
    if (!row) return null;
    const frame = JSON.parse(String(row.data));
    if (!frame || typeof frame.type !== 'string') throw new DamagedRecord('历史帧损坏');
    return frame;
  }

  page(s: string, q: HistoryQuery): HistoryPage {
    const version = this.usageVersion(s) ?? '';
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
        const turn = this.readTurn(s, row.data);
        const usage = usageByTurn.get(String(row.id));
        return usage ? { ...turn, usage } : turn;
      }), hasMore: start > 1,
      range: { startLine: start, endLine: end } };
  }

  point(s: string, messageId?: string) {
    if (messageId === undefined) return { dropTurns: 0, row: Number.MAX_SAFE_INTEGER };
    const hit = this.sql(`SELECT rowid,anchor,data FROM turns WHERE s=? AND id=
      (SELECT t FROM frames WHERE s=? AND n=(SELECT n FROM locations WHERE s=? AND id=?))`).get(s, s, s, messageId);
    if (!hit || !this.readTurn(s, hit.data).messageIds.includes(messageId)) {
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
