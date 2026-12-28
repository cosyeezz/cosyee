import { createHash, randomUUID } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { EngineQueueItem } from '@cosyee/shared';
import { DamagedRecord } from '../shared/persisted.js';
import { inputItem } from './persisted.js';

export type DeliveryClaim = {
  sessionId: string;
  attempt: string;
  kind: 'prompt' | 'steer';
  ids: readonly string[];
};

export type DeliveryChoice = 'resend' | 'discard' | 'confirm';

export type DeliveryOrigin = { kind: 'interrupted'; turnId: string } | { kind: 'retry'; token: string } | { kind: 'system' };

type ReservationOptions = { origin?: DeliveryOrigin; steerOwner?: string; steerTurnId?: string; binding?: string;
  checkQueue?: () => boolean;
  separateTail?: readonly EngineQueueItem[];
  bindingConsent?: EngineQueueItem };

// 只跟随宿主写后绑定的原对象；复制消息、客户端字段和 meta 都不能携带操作身份。
const retries = new WeakMap<object, string>();
export function bindRetryReceipt(message: object, token: string): void {
  if (!valid(token)) throw new Error('重试投递身份无效');
  retries.set(message, token);
}

export function retryReceipt(message: object): string | undefined {
  return retries.get(message);
}

type Sql = (query: string) => StatementSync;
type Transaction = <T>(work: () => T) => T;

export class DeliveryReservationError extends Error {
  constructor(cause: unknown) {
    super('投递预留未能确认落盘，消息未发送，请重试', { cause });
    this.name = 'DeliveryReservationError';
  }
}

// 条件未命中也必须先回滚整个批次；不能把 SQLite 错误吞成身份过期。
const stale = Symbol('stale delivery');
function changed(result: { changes: number | bigint }) {
  if (!result.changes) throw stale;
}

// 旧记录允许整组没有 kind，按普通投递归属；不能和显式标注的成员混用。
function groupKind(kind: unknown, turn: unknown, previous?: string | null) {
  if ((kind !== null && kind !== 'prompt' && kind !== 'steer') || (previous !== undefined && kind !== previous)
      || (kind === 'steer' && (typeof turn !== 'string' || !valid(turn)))) {
    throw new DamagedRecord('未决投递记录不完整');
  }
  return kind;
}

function valid(value: string) {
  return typeof value === 'string' && value.length > 0;
}

const bindingFields = "json_extract(a.data, '$.account.machine', '$.account.type', '$.account.accountId', '$.cwd') AS fields";
const readBinding = `SELECT ${bindingFields} FROM sessions a WHERE a.id=?`;

// 与 Session 的 [accountKey(account), cwd] 一致，只从持久会话取值，不信任消息字段。
function sessionBinding(fields: unknown): string | undefined {
  if (typeof fields !== 'string') return;
  const values: unknown = JSON.parse(fields);
  if (!Array.isArray(values) || values.length !== 4) return;
  const [machine, type, accountId, cwd] = values;
  if (!valid(machine) || !valid(type) || !valid(accountId) || !valid(cwd)) return;
  return JSON.stringify([JSON.stringify([machine, type, accountId]), cwd]);
}

export function bindingDigest(binding: string) {
  return createHash('sha256').update(binding).digest('hex');
}

// 绑定冲突时保留的原件只能主动重发；普通队首与中断整批必须使用同一筛选条件。
export const deliveryRows = `FROM inputs INDEXED BY pending WHERE s=? AND item IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.s=inputs.s AND r.id=inputs.id AND r.state='confirmed')
  AND NOT EXISTS (SELECT 1 FROM delivery_unsent u WHERE u.s=inputs.s AND u.id=inputs.id
    AND json_extract(inputs.item,'$.messageId')=u.id AND NOT EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.s=u.s AND r.id=u.id))
  ORDER BY inputs.rowid`;

function pending(item: EngineQueueItem) {
  return item && valid(item.messageId) && !item.heldReason && (item.state === undefined || item.state === 'pending');
}

function bindingOnly(item: EngineQueueItem) {
  const reasons = item.meta?.holdReasons;
  return item.state === 'held' && item.heldReason === 'restart' && Array.isArray(reasons)
    && reasons.length === 1 && reasons[0] === 'binding';
}

// 只有宿主重核过的中断整批可以带入原队列里的暂扣成员。
function recoveryMember(item: EngineQueueItem) {
  return item && valid(item.messageId) && !(Array.isArray(item.meta?.holdReasons)
    && item.meta.holdReasons.some(r => r === 'binding' || r === 'imported')) && (item.heldReason === 'compact' || item.heldReason === 'restart')
    && (item.state === undefined || item.state === 'pending' || item.state === 'held');
}

// 与 Store 共用连接。初始化在旧库迁移事务内；驱动调用不得放在预留事务内。
export class DeliveryReceipts {
  onSettlement?: (sessionId: string, messageId: string, action: DeliveryChoice | 'withdraw' | 'unsent', replacement?: string) => void;
  private readonly connection = randomUUID();
  private readonly sql: Sql;
  private readonly transaction: Transaction;
  private readonly reserveTransaction: Transaction;

  // 两参仅供独立构造；Store 显式注入预留专用的同步根事务。
  constructor(sql: Sql, transaction: Transaction, reserveTransaction: Transaction = transaction) {
    this.sql = sql;
    this.transaction = transaction;
    this.reserveTransaction = reserveTransaction;
    // 明确未受理时可释放消息，但旧 attempt 不再授予任何一组消息。
    sql(`CREATE TABLE IF NOT EXISTS delivery_attempts(
      s TEXT NOT NULL, attempt TEXT NOT NULL, PRIMARY KEY(s,attempt)
    ) WITHOUT ROWID`).run();
    sql(`CREATE TABLE IF NOT EXISTS delivery_bindings(
      s TEXT NOT NULL, attempt TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(s,attempt)
    ) WITHOUT ROWID`).run();
    sql(`CREATE TABLE IF NOT EXISTS delivery_receipts(
      s TEXT NOT NULL, id TEXT NOT NULL, attempt TEXT, kind TEXT, position INTEGER, total INTEGER,
      state TEXT NOT NULL CHECK(state IN ('reserved','confirmed','discarded','resent','withdrawn')),
      replacement TEXT, PRIMARY KEY(s,id)
    ) WITHOUT ROWID`).run();
    sql(`CREATE UNIQUE INDEX IF NOT EXISTS delivery_reserved ON delivery_receipts(s,attempt,position)
      WHERE state='reserved'`).run();
    // 普通输入不复制正文。仅尚未入队的系统头在这里保留原文，终态只留身份。
    sql(`CREATE TABLE IF NOT EXISTS delivery_origins(
      s TEXT NOT NULL, attempt TEXT NOT NULL, origin TEXT NOT NULL, head TEXT NOT NULL,
      turn_id TEXT, retry_token TEXT, payload TEXT, PRIMARY KEY(s,attempt), UNIQUE(s,retry_token)
    ) WITHOUT ROWID`).run();
    sql(`CREATE UNIQUE INDEX IF NOT EXISTS delivery_interrupted ON delivery_origins(s,turn_id)
      WHERE origin='interrupted'`).run();
    // 首条插话也要核原回合。即使前一条已消费，同一回合也不能换连接或换 live 接管。
    sql(`CREATE TABLE IF NOT EXISTS delivery_steer_owners(
      s TEXT NOT NULL, turn_id TEXT NOT NULL, owner TEXT NOT NULL, connection TEXT NOT NULL,
      PRIMARY KEY(s,turn_id)
    ) WITHOUT ROWID`).run();
    // 只记冷恢复启动时改绑而未投的原输入，不占用 attempt，也不复制正文。
    sql(`CREATE TABLE IF NOT EXISTS delivery_unsent(
      s TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(s,id)
    ) WITHOUT ROWID`).run();
    sql(`CREATE TRIGGER IF NOT EXISTS delivery_unsent_delete AFTER DELETE ON inputs
      WHEN EXISTS (SELECT 1 FROM delivery_unsent WHERE s=OLD.s AND id=OLD.id)
      BEGIN DELETE FROM delivery_unsent WHERE s=OLD.s AND id=OLD.id; END`).run();
    sql(`CREATE TRIGGER IF NOT EXISTS delivery_unsent_clear AFTER UPDATE OF item,id,s ON inputs
      WHEN (NEW.item IS NULL OR NEW.id IS NOT OLD.id OR NEW.s IS NOT OLD.s)
        AND EXISTS (SELECT 1 FROM delivery_unsent WHERE s=OLD.s AND id=OLD.id)
      BEGIN DELETE FROM delivery_unsent WHERE s=OLD.s AND id=OLD.id; END`).run();
    sql(`CREATE TRIGGER IF NOT EXISTS delivery_guard_head BEFORE INSERT ON inputs
      WHEN EXISTS (SELECT 1 FROM delivery_receipts r JOIN delivery_origins o ON o.s=r.s AND o.attempt=r.attempt
        WHERE r.s=NEW.s AND r.id=NEW.id AND r.position=0 AND r.state='reserved'
          AND o.payload IS NOT NULL AND o.payload IS NOT NEW.item)
      BEGIN SELECT RAISE(ABORT,'投递消息身份冲突'); END`).run();
    // 旧的 reject、acknowledge 和 updatePending 也不能越过占用。
    // 先在同一事务中结清凭证，才能改写原行；整会话删除同理。
    for (const op of ['UPDATE', 'DELETE']) {
      sql(`CREATE TRIGGER IF NOT EXISTS delivery_guard_${op} BEFORE ${op} ON inputs
        WHEN EXISTS (SELECT 1 FROM delivery_receipts WHERE s=OLD.s AND id=OLD.id AND state='reserved')
        BEGIN SELECT RAISE(IGNORE); END`).run();
    }
  }

  private atomic<T>(work: () => T, reservation = false): T | false {
    try {
      return reservation ? this.reserveTransaction(work) : this.transaction(work);
    } catch (error) {
      if (error === stale) return false;
      if (reservation) throw new DeliveryReservationError(error);
      throw error;
    }
  }

  retainUnsent(s: string, items: readonly EngineQueueItem[], binding: string): void {
    if (!items.length) return;
    if (!valid(s) || !valid(binding)) throw new Error('未投递消息来源无效');
    const digest = bindingDigest(binding);
    this.atomic(() => {
      const read = this.sql(`SELECT item FROM inputs WHERE s=? AND id=? AND item IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.s=inputs.s AND r.id=inputs.id)`);
      const retain = this.sql(`INSERT INTO delivery_unsent(s,id,digest) VALUES(?,?,?)
        ON CONFLICT(s,id) DO NOTHING`);
      for (const item of items) {
        if (!pending(item) && !recoveryMember(item)) continue;
        const body = read.get(s, item.messageId)?.item;
        // 按持久化后的值核对，不依赖对象键顺序或未落盘的 undefined 字段。
        if (typeof body === 'string' && isDeepStrictEqual(JSON.parse(body), JSON.parse(JSON.stringify(item)))) {
          retain.run(s, item.messageId, digest);
        }
      }
    });
  }

  unsentBindings(s: string): Map<string, string> {
    const result = new Map<string, string>();
    const rows = this.sql(`SELECT u.id,u.digest FROM delivery_unsent u CROSS JOIN inputs i ON i.s=u.s AND i.id=u.id
      WHERE u.s=? AND i.item IS NOT NULL AND json_extract(i.item,'$.messageId')=u.id
        AND NOT EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.s=u.s AND r.id=u.id)`).all(s);
    for (const { id, digest } of rows) {
      if (typeof id === 'string' && typeof digest === 'string') result.set(id, digest);
    }
    return result;
  }

  private reserveSteer(s: string, attempt: string, id: string, owner: string, turn: string) {
    // 用同一写锁核实预期回合和连接；不得把上一代的调用绑定到查询时碰巧活跃的新回合。
    changed(this.sql(`INSERT INTO delivery_steer_owners(s,turn_id,owner,connection)
      SELECT s,t,?,? FROM inflight WHERE s=? AND t=?
      ON CONFLICT(s,turn_id) DO UPDATE SET owner=excluded.owner
        WHERE owner=excluded.owner AND connection=excluded.connection`).run(owner, this.connection, s, turn));
    changed(this.sql(`INSERT INTO delivery_attempts(s,attempt) SELECT ?,?
      WHERE NOT EXISTS (SELECT 1 FROM delivery_receipts r INDEXED BY delivery_reserved
        LEFT JOIN delivery_origins o ON o.s=r.s AND o.attempt=r.attempt
        WHERE r.s=? AND r.state='reserved' AND (r.kind IS NOT 'steer' OR o.turn_id IS NOT ?))
      ON CONFLICT(s,attempt) DO NOTHING`).run(s, attempt, s, turn));
    changed(this.sql(`INSERT INTO delivery_origins(s,attempt,origin,head,turn_id) VALUES(?,?,'steer',?,?)`)
      .run(s, attempt, id, turn));
  }

  private checkOrigin(s: string, origin: DeliveryOrigin) {
    if (origin.kind === 'interrupted' && !this.sql('SELECT 1 FROM inflight WHERE s=? AND t=?')
      .get(s, origin.turnId)) throw stale;
    if (origin.kind === 'retry' && !this.sql(`SELECT 1 FROM stops st JOIN journal_identity j
      ON j.kind='stop' AND j.session_id=st.session_id
      WHERE st.session_id=? AND j.token=? AND json_extract(st.data,'$.state')='retrying'`).get(s, origin.token)) throw stale;
  }

  private reserveHead(s: string, attempt: string, origin: DeliveryOrigin, id: string, body: string, total: number,
      digest: string | null) {
    const turn = origin.kind === 'interrupted' ? origin.turnId : null;
    const token = origin.kind === 'retry' ? origin.token : null;
    // 旧号即使是 NULL 墓碑也不可重领。已入队的头必须与原输入完全相同。
    changed(this.sql(`INSERT INTO delivery_origins(s,attempt,origin,head,turn_id,retry_token,payload)
      SELECT ?,?,?,?,?,?,CASE WHEN i.id IS NULL THEN ? END FROM (SELECT 1) AS seed
      LEFT JOIN inputs i ON i.s=? AND i.id=? WHERE i.id IS NULL OR i.item=?
      ON CONFLICT DO NOTHING`).run(s, attempt, origin.kind, id, turn, token, body, s, id, body));
    changed(this.sql(`INSERT INTO delivery_receipts(s,id,attempt,kind,position,total,state)
      SELECT ?,?,?,'prompt',0,?,'reserved' WHERE NOT EXISTS (
        SELECT 1 FROM delivery_unsent WHERE s=? AND id=? AND digest IS NOT ?)
      ON CONFLICT(s,id) DO NOTHING`).run(s, id, attempt, total, s, id, digest));
  }

  reserve(sessionId: string, attempt: string, items: readonly EngineQueueItem[],
      kind: DeliveryClaim['kind'] = 'prompt', options: ReservationOptions = {}): DeliveryClaim | false {
    const { origin, steerOwner, steerTurnId, binding } = options;
    const head = items[0];
    const recoveringHead = head && kind === 'prompt' && items.length === 1
      && origin === undefined && steerOwner === undefined && steerTurnId === undefined
      && options.bindingConsent === head && !!binding && bindingOnly(head);
    if (!valid(sessionId) || !valid(attempt) || (kind !== 'prompt' && kind !== 'steer')
        || !head || (!pending(head) && !recoveringHead)) return false;
    if (kind === 'steer') {
      if (origin !== undefined || items.length !== 1 || !steerOwner || !valid(steerOwner)
          || !steerTurnId || !valid(steerTurnId)) return false;
    } else if (steerOwner !== undefined || steerTurnId !== undefined) return false;
    if (origin !== undefined) {
      if (!origin || head.source !== 'system' || !['interrupted', 'retry', 'system'].includes(origin.kind)) return false;
      if (origin.kind === 'interrupted' ? !valid(origin.turnId) : items.length !== 1) return false;
      if (origin.kind === 'retry' && !valid(origin.token)) return false;
    }
    if (!items.every((item, index) => pending(item)
        || (index === 0 && item === head && recoveringHead)
        || (index > 0 && origin?.kind === 'interrupted' && recoveryMember(item)))) return false;
    const ids = items.map(item => item.messageId);
    if (new Set(ids).size !== ids.length) return false;
    const payloads = items.map(item => ({ id: item.messageId, body: JSON.stringify(item) }));
    return this.atomic(() => {
      if (options.checkQueue && !options.checkQueue()) throw stale;
      if (kind === 'steer' && steerOwner && steerTurnId) {
        this.reserveSteer(sessionId, attempt, head.messageId, steerOwner, steerTurnId);
      } else {
        if (origin) this.checkOrigin(sessionId, origin);
        if (origin?.kind === 'interrupted') {
          // 单项 INSERT 已核对原文，但不能发现另一连接在准备期间追加或重排了队尾。
          const tail = options.separateTail;
          const rows = this.sql(`SELECT id ${deliveryRows}`).all(sessionId);
          if (tail ? ids.length !== 1 || rows.length !== tail.length || rows.some((row, i) => row.id !== tail[i].messageId)
            : rows.length !== ids.length - 1 || rows.some((row, i) => row.id !== ids[i + 1])) throw stale;
        }
        // 写锁内也要拦住另一连接的直发，不能绕过未决队首另领后项。
        changed(this.sql(`INSERT INTO delivery_attempts(s,attempt) SELECT ?,?
          WHERE NOT EXISTS (SELECT 1 FROM delivery_receipts INDEXED BY delivery_reserved WHERE s=? AND state='reserved')
          ON CONFLICT(s,attempt) DO NOTHING`).run(sessionId, attempt, sessionId));
      }
      let digest: string | null = null;
      if (binding !== undefined) {
        const current = sessionBinding(this.sql(readBinding).get(sessionId)?.fields);
        if (!valid(binding) || current !== binding) throw stale;
        digest = bindingDigest(current);
        changed(this.sql('INSERT INTO delivery_bindings(s,attempt,digest) VALUES(?,?,?)')
          .run(sessionId, attempt, digest));
      }
      const insert = origin && ids.length === 1 ? undefined : this.sql(`INSERT INTO delivery_receipts(s,id,attempt,kind,position,total,state)
        SELECT s,id,?,?,?,?,'reserved' FROM inputs WHERE s=? AND id=? AND item=?
          AND NOT EXISTS (SELECT 1 FROM delivery_unsent u WHERE u.s=inputs.s AND u.id=inputs.id AND u.digest IS NOT ?)
        ON CONFLICT(s,id) DO NOTHING`);
      for (const [position, { id, body }] of payloads.entries()) {
        if (position === 0 && origin) this.reserveHead(sessionId, attempt, origin, id, body, ids.length, digest);
        else if (insert) changed(insert.run(attempt, kind, position, ids.length, sessionId, id, body, digest));
        else throw stale;
      }
      return { sessionId, attempt, kind, ids };
    }, true);
  }

  // 开轮事务内返回 false 时调用方必须抛错，连同 start、用户帧和会话保存一起回滚。
  confirm(claim: DeliveryClaim, acknowledge?: (id: string) => void): boolean {
    return this.settle(claim, true, acknowledge);
  }

  // 仅在调用方已证明未受理且未开轮时使用。超时、失联或没有回执不构成证明。
  release(claim: DeliveryClaim): boolean {
    return this.settle(claim, false);
  }

  private settle({ sessionId, attempt, kind, ids }: DeliveryClaim, confirm: boolean,
      acknowledge?: (id: string) => void): boolean {
    if (!valid(sessionId) || !valid(attempt) || (kind !== 'prompt' && kind !== 'steer')
        || !ids.length || !ids.every(valid)) return false;
    return this.atomic(() => {
      if (kind === 'steer' && !this.sql(`SELECT 1 FROM delivery_origins o JOIN delivery_steer_owners a
        ON a.s=o.s AND a.turn_id=o.turn_id WHERE o.s=? AND o.attempt=? AND o.origin='steer' AND a.connection=?`)
        .get(sessionId, attempt, this.connection)) throw stale;
      const write = confirm ? "UPDATE delivery_receipts SET state='confirmed'" : 'DELETE FROM delivery_receipts';
      // 系统头只在旁表中，确认后清正文、留回执去重；旧库已登记的头仍须核对原文并出队。
      const cas = this.sql(`${write} WHERE s=? AND id=? AND attempt=? AND kind=?
        AND position=? AND total=? AND state='reserved'
        RETURNING CASE WHEN position=0 THEN (SELECT CASE WHEN o.payload IS NULL THEN 0
          WHEN i.id IS NULL THEN 2 WHEN o.payload=i.item THEN 1 ELSE -1 END FROM delivery_origins o LEFT JOIN inputs i
          ON i.s=o.s AND i.id=o.head WHERE o.s=? AND o.attempt=?) END AS header`);
      let origin = false;
      let payload = false, detached = false;
      for (const [position, id] of ids.entries()) {
        const row = cas.get(sessionId, id, attempt, kind, position, ids.length, sessionId, attempt);
        if (!row || (confirm && row.header === -1)) throw stale;
        this.onSettlement?.(sessionId, id, confirm ? 'confirm' : 'unsent');
        if (position === 0) {
          origin = row.header !== null;
          detached = row.header === 2;
          payload = detached || row.header === 1;
        }
      }
      if (confirm && payload) {
        if (detached) this.sql("DELETE FROM operations WHERE s=? AND kind='send' AND id=?").run(sessionId, ids[0]!);
        changed(this.sql('UPDATE delivery_origins SET payload=NULL WHERE s=? AND attempt=?').run(sessionId, attempt));
      } else if (!confirm && origin) {
        changed(this.sql('DELETE FROM delivery_origins WHERE s=? AND attempt=?').run(sessionId, attempt));
      }
      // 全组身份命中后才按原顺序确认输入，Session 的真实 ack 与独立清空二选一。
      if (confirm) {
        for (const id of ids) {
          if (detached && id === ids[0]) continue;
          if (acknowledge) acknowledge(id);
          else this.clear(sessionId, id);
        }
      }
      return true;
    });
  }

  private clear(s: string, id: string) {
    changed(this.sql('UPDATE inputs SET item=NULL WHERE s=? AND id=? AND item IS NOT NULL').run(s, id));
  }

  /** 这条消息的投递记录：reserved 投递中或不明，confirmed 已开轮，withdrawn/discarded 撤回或放弃，resent 换了新编号 */
  /** 只沿这次投递的中断续接链找新消息号；不能凭用户正文猜测系统续接。 */
  continuations(s: string, id: string): string[] {
    return this.sql(`WITH RECURSIVE chain(attempt,head) AS (
      SELECT attempt,id FROM delivery_receipts WHERE s=? AND id=?
      UNION SELECT o.attempt,o.head FROM chain c JOIN delivery_origins o
        ON o.s=? AND o.turn_id=c.attempt AND o.origin='interrupted'
    ) SELECT head FROM chain WHERE head<>?`).all(s, id, s, id).map(row => String(row.head));
  }

  stateOf(sessionId: string, messageId: string): { state: string; attempt: string; replacement?: string } | undefined {
    const row = this.sql('SELECT state,attempt,replacement FROM delivery_receipts WHERE s=? AND id=?').get(sessionId, messageId);
    if (!row) return;
    return { state: String(row.state), attempt: String(row.attempt), ...(typeof row.replacement === 'string' && { replacement: row.replacement }) };
  }

  /** 同一快照核对本次回执和原始队列，不能用会过滤已确认消息的投递视图。 */
  settledBy(sessionId: string, messageId: string, attempt: string): boolean {
    return !!this.sql(`SELECT 1 FROM delivery_receipts r WHERE r.s=? AND r.id=? AND r.attempt=? AND r.state='confirmed'
      AND NOT EXISTS (SELECT 1 FROM inputs i WHERE i.s=r.s AND i.id=r.id AND i.item IS NOT NULL)`)
      .get(sessionId, messageId, attempt);
  }

  protectedId(sessionId: string, messageId: string): boolean {
    return !!this.sql("SELECT 1 FROM delivery_receipts WHERE s=? AND id=? AND state='reserved'")
      .get(sessionId, messageId);
  }

  hasPending(sessionId: string, attempt?: string, expectedTurnId?: string | null): boolean {
    const query = `SELECT 1 FROM delivery_receipts r INDEXED BY delivery_reserved WHERE r.s=? AND r.state='reserved'`;
    if (expectedTurnId === undefined) {
      return attempt === undefined ? !!this.sql(query).get(sessionId)
        : !!this.sql(`${query} AND r.attempt=?`).get(sessionId, attempt);
    }
    // 比较预留时核实的原回合，不把后来出现的 inflight 当成本组的身份。
    if (!attempt || (expectedTurnId !== null && !valid(expectedTurnId))) return false;
    return !!this.sql(`${query} AND r.attempt=? AND
      (SELECT turn_id FROM delivery_origins WHERE s=r.s AND attempt=r.attempt) IS ?`)
      .get(sessionId, attempt, expectedTurnId);
  }

  pendingSessions(): Array<{ sessionId: string; attempt: string }> {
    const groups = this.sql(`SELECT DISTINCT s,attempt FROM delivery_receipts INDEXED BY delivery_reserved
      WHERE state='reserved' ORDER BY s,attempt`);
    groups.setReturnArrays(true);
    return groups.all().map(row => ({ sessionId: String(row[0]), attempt: String(row[1]) }));
  }

  retryState(sessionId: string, token: string | null): 'reserved' | 'confirmed' | undefined {
    if (!token || !valid(token)) return;
    const state = this.sql(`SELECT coalesce((SELECT state FROM delivery_receipts INDEXED BY delivery_reserved
        WHERE s=o.s AND attempt=o.attempt AND state='reserved'), r.state) AS state
      FROM delivery_origins o LEFT JOIN delivery_receipts r ON r.s=o.s AND r.id=o.head AND r.attempt=o.attempt
      WHERE o.s=? AND o.retry_token=? AND o.origin='retry'`).get(sessionId, token)?.state;
    return state === 'reserved' || state === 'confirmed' ? state : undefined;
  }

  /** 未决投递落在哪个回合：普通投递自成一轮，插话归原回合 */
  turnOf(sessionId: string, attempt: string): { turnId: string; steer: boolean } | undefined {
    const rows = this.sql(`SELECT DISTINCT r.kind,o.turn_id FROM delivery_receipts r INDEXED BY delivery_reserved
      LEFT JOIN delivery_origins o ON o.s=r.s AND o.attempt=r.attempt
      WHERE r.s=? AND r.attempt=? AND r.state='reserved'`).all(sessionId, attempt);
    let kind: string | null | undefined;
    for (const row of rows) kind = groupKind(row.kind, row.turn_id, kind);
    if (kind === undefined) return;
    return kind === 'steer' ? { turnId: rows[0]!.turn_id as string, steer: true } : { turnId: attempt, steer: false };
  }

  systemHead(sessionId: string, attempt: string): string | undefined {
    const head = this.sql(`SELECT head FROM delivery_origins WHERE s=? AND attempt=? AND payload IS NOT NULL`)
      .get(sessionId, attempt)?.head;
    return typeof head === 'string' ? head : undefined;
  }

  // 多条插话各自成组，按原输入顺序展示；同一批次只按预留位置读取。
  private reserved(sessionId: string, attempt?: string) {
    const query = `SELECT r.attempt,r.id,r.total,r.position,o.origin,r.kind,o.turn_id,
        CASE WHEN r.position=0 THEN coalesce(o.payload,i.item) ELSE i.item END AS item,
        count(*) OVER (PARTITION BY r.s,r.attempt) AS members,
        row_number() OVER (PARTITION BY r.s,r.attempt ORDER BY r.position) - 1 AS expected_position
      FROM delivery_receipts r INDEXED BY delivery_reserved
      LEFT JOIN delivery_origins o ON o.s=r.s AND o.attempt=r.attempt
      LEFT JOIN inputs i ON i.s=r.s AND i.id=r.id WHERE r.s=? AND r.state='reserved'`;
    const rows = attempt === undefined
      ? this.sql(`${query} ORDER BY CASE WHEN r.kind='steer' THEN i.rowid END,r.attempt,r.position`).all(sessionId)
      : this.sql(`${query} AND r.attempt=? ORDER BY r.position`).all(sessionId, attempt);
    const kinds = new Map<unknown, string | null>();
    return rows.map(row => {
      kinds.set(row.attempt, groupKind(row.kind, row.turn_id, kinds.get(row.attempt)));
      const item = inputItem(row.item, row.id);
      const held = (row.origin === 'interrupted' && row.position !== 0 && recoveryMember(item))
        || (row.origin == null && row.total === 1 && (bindingOnly(item) || recoveryMember(item)));
      if (typeof row.attempt !== 'string' || !row.attempt || row.total !== row.members
          || row.position !== row.expected_position || (!pending(item) && !held)) {
        throw new DamagedRecord('未决投递记录不完整');
      }
      return { attempt: row.attempt, item };
    });
  }

  blocked(sessionId: string): Array<{ attempt: string; item: EngineQueueItem }> {
    const entries = this.reserved(sessionId);
    for (const { item } of entries) item.state = 'started';
    return entries;
  }

  matchesBinding(s: string, attempt: string, binding: string): boolean {
    return valid(s) && valid(attempt) && valid(binding) && this.checkBinding(s, attempt, binding);
  }

  private checkBinding(s: string, attempt: string, binding?: string): boolean {
    const row = this.sql(`SELECT b.digest, a.id AS sessionId, ${bindingFields} FROM delivery_receipts r INDEXED BY delivery_reserved
      LEFT JOIN delivery_bindings b ON b.s=r.s AND b.attempt=r.attempt
      LEFT JOIN sessions a ON a.id=r.s
      WHERE r.s=? AND r.attempt=? AND r.state='reserved'`).get(s, attempt);
    if (!row) return false;
    // 仅无会话的底层直调可处理无绑定凭证；不得用后来保存的账号补授旧预留。
    if (row.sessionId === null) return binding === undefined && row.digest === null;
    const current = sessionBinding(row.fields);
    return current !== undefined && (binding === undefined || binding === current) && row.digest === bindingDigest(current);
  }

  // Session 只可传入本实例冷开所见或已核实失联的 attempt，不能按消息号现查现处置。
  // confirm 仅用于原生历史已查到这组消息，结清后不再投递。
  resolve(sessionId: string, attempt: string, action: DeliveryChoice): EngineQueueItem[] | false {
    if (!valid(sessionId) || !valid(attempt) || !['resend', 'discard', 'confirm'].includes(action)) return false;
    return this.atomic(() => {
      if (action === 'resend' && !this.checkBinding(sessionId, attempt)) return false;
      const entries = this.reserved(sessionId, attempt);
      if (!entries.length) return false;
      const head = this.systemHead(sessionId, attempt);
      if (head !== undefined && entries[0]?.item.messageId !== head) throw stale;
      const result: EngineQueueItem[] = [];
      for (const { item } of entries) {
        const id = item.messageId;
        const replacement = action === 'resend' ? randomUUID() : null;
        changed(this.sql(`UPDATE delivery_receipts SET state=?,replacement=?
          WHERE s=? AND id=? AND attempt=? AND state='reserved'`)
          .run(replacement ? 'resent' : action === 'confirm' ? 'confirmed' : 'discarded', replacement, sessionId, id, attempt));
        this.onSettlement?.(sessionId, id, action, replacement ?? undefined);
        if (id === head) {
          // 原系统头没有 inputs 行；先补旧号墓碑，再将新号放在所有待投输入之前。
          changed(this.sql(`INSERT INTO inputs(s,id,item) VALUES(?,?,NULL) ON CONFLICT(s,id) DO NOTHING`)
            .run(sessionId, id));
          if (replacement) {
            const next = { ...item, messageId: replacement };
            changed(this.sql(`INSERT INTO inputs(rowid,s,id,item)
              SELECT coalesce(min(rowid),0)-1,?,?,? FROM inputs`).run(sessionId, replacement, JSON.stringify(next)));
            result.push(next);
          }
          continue;
        }
        if (!replacement) {
          this.clear(sessionId, id);
          continue;
        }
        // 原位换键保留 rowid；旧号另留空行，让旧版 seen 也能去重。
        const next = { ...item, messageId: replacement };
        if (recoveryMember(item) || bindingOnly(item)) {
          if (bindingOnly(item)) delete next.meta!.holdReasons;
          delete next.heldReason;
          next.state = 'pending';
        }
        changed(this.sql(`UPDATE inputs SET id=?,item=? WHERE s=? AND id=? AND item IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM inputs WHERE s=? AND id=?)`)
          .run(replacement, JSON.stringify(next), sessionId, id, sessionId, replacement));
        changed(this.sql('INSERT INTO inputs(s,id,item) VALUES(?,?,NULL)').run(sessionId, id));
        result.push(next);
      }
      if (head !== undefined) {
        changed(this.sql('UPDATE delivery_origins SET payload=NULL WHERE s=? AND attempt=? AND head=?')
          .run(sessionId, attempt, head));
      }
      return result;
    });
  }

  withdraw(sessionId: string, messageId: string): boolean {
    if (!valid(sessionId) || !valid(messageId)) return false;
    return this.atomic(() => {
      changed(this.sql(`INSERT INTO delivery_receipts(s,id,state)
        SELECT s,id,'withdrawn' FROM inputs WHERE s=? AND id=? AND item IS NOT NULL
          AND json_extract(item,'$.messageId')=id AND coalesce(json_extract(item,'$.state'),'pending') IN ('pending','held')
        ON CONFLICT(s,id) DO NOTHING`).run(sessionId, messageId));
      this.onSettlement?.(sessionId, messageId, 'withdraw');
      this.clear(sessionId, messageId);
      return true;
    });
  }

  // Store.remove 的写事务内，在 inputs 之前清除。
  remove(sessionId: string): void {
    this.sql('DELETE FROM delivery_unsent WHERE s=?').run(sessionId);
    this.sql('DELETE FROM delivery_bindings WHERE s=?').run(sessionId);
    this.sql('DELETE FROM delivery_steer_owners WHERE s=?').run(sessionId);
    this.sql('DELETE FROM delivery_origins WHERE s=?').run(sessionId);
    this.sql('DELETE FROM delivery_receipts WHERE s=?').run(sessionId);
    this.sql('DELETE FROM delivery_attempts WHERE s=?').run(sessionId);
  }
}
