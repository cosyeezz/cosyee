import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isMainEngineId, type EngineQueueItem, type DelegateNotification, type HandoffChoice } from '@cosyee/shared';
import { DamagedRecord, notices, object, optionalText, text } from '../../engine/shared/persisted.js';

type Kind = 'handoff' | 'idle' | 'engine-switch';
const states = ['writing', 'prepared', 'delivering', 'delivered', 'done', 'failed', 'cancelled', 'interrupted'] as const;
type State = typeof states[number];
type Target = HandoffChoice & { engine: NonNullable<HandoffChoice['engine']> };
type Notice = Pick<DelegateNotification, 'conversationId' | 'toolUseId' | 'resultId'>;
type Data = { direct?: boolean; description?: string; target?: Target; lastTurnId?: string; writer?: string; notifications?: Notice[]; transferPending?: boolean; error?: string; dismissed?: boolean; notified?: boolean; reminder?: number };
type Mail = 'pending' | 'done' | { error: string } | undefined;

/** 仅供旧 operations 未完成意图使用；没有说明可重投。 */
export function legacyHandoffRecovery(intent: { step: string; data: { msgId?: string } }, lookup: (id: string) => Mail) {
  if (intent.step === 'done') return 'confirm';
  if (intent.step !== 'sending' || !intent.data.msgId) return 'interrupt';
  const mail = lookup(intent.data.msgId);
  if (!mail) return 'interrupt';
  return mail === 'done' ? 'confirm' : mail === 'pending' ? 'wait' : 'fail';
}
export interface HandoffRecord extends Data {
  id: string;
  kind: Kind;
  s: string;
  requestId: string;
  state: State;
  version: number;
  targetS: string | null;
  messageId: string | null;
  createdAt: number;
  updatedAt: number;
}
type Expected = Pick<HandoffRecord, 'id' | 'version' | 'state'>;
type Row = Record<string, unknown>;
const unfinished = "state NOT IN ('done','failed','cancelled','interrupted')";
// 仅索引已结单、跨库通知还没落盘的记录。旧记录和损坏正文不参与补签。
const pendingTransfer = `state='done' AND kind='handoff' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.transferPending')=1 ELSE 0 END`;
const errors = {
  empty: '整理轮结束，但交接说明为空，请重新发起交接。',
  interrupted: '交接整理已中断，请重新发起交接。',
  error: '交接整理报错，请重新发起交接。',
  prepared: '交接目标准备失败，请重试。',
  delivering: '交接说明投递失败，请重试。',
};

function decode(row: Row): HandoffRecord {
  const state = row.state as State;
  const data: Data = JSON.parse(String(row.data));
  const saved = state === 'prepared' || state === 'delivering' || state === 'delivered';
  if (!states.includes(state) || !object(data) || (data.direct !== undefined && typeof data.direct !== 'boolean') || !optionalText(data.writer) || !optionalText(data.error)
      || (data.reminder !== undefined && (!Number.isSafeInteger(data.reminder) || data.reminder < 0))
      || (data.dismissed !== undefined && typeof data.dismissed !== 'boolean')
      || (data.notified !== undefined && typeof data.notified !== 'boolean') || !notices(data.notifications)
      // 旧版在受理时就删了说明，仍能按目标编号补登记。
      || (saved && (!text(row.target_s) || !text(row.message_id) || (!text(data.lastTurnId) && !(data.direct && data.lastTurnId === ''))
        || (state === 'delivered' ? !optionalText(data.description) : !text(data.description))
        || !object(data.target) || !isMainEngineId(data.target.engine) || !text(data.target.account)
        || !text(data.target.model) || !optionalText(data.target.effort)))) throw new DamagedRecord('交接记录损坏');
  return { ...data, id: String(row.id), kind: row.kind as Kind, s: String(row.s), requestId: String(row.request_id),
    state, version: Number(row.version), targetS: row.target_s as string | null, messageId: row.message_id as string | null,
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
}

function settings({ engine, account, model, effort }: Target): Target {
  return { engine, account, model, effort };
}

// 原件消费后可能只剩编号或回执；撤回、丢弃也不能重新投递。
const accepted = `EXISTS (SELECT 1 FROM inputs i WHERE i.s=target_s AND i.id=message_id)
  OR EXISTS (SELECT 1 FROM delivery_receipts r WHERE r.s=target_s AND r.id=message_id)`;

function occupied(db: DatabaseSync) {
  const rows = db.prepare(`SELECT s FROM handoffs WHERE ${unfinished} AND kind='handoff'
    AND (state='writing' OR ${accepted})`).all();
  return new Set(rows.map(row => String(row.s)));
}

/** 启动前整批只读，缺库、旧库无表与读取失败分开处理。 */
export function readOccupied(file: string) {
  if (!statSync(file, { throwIfNoEntry: false })) return new Set<string>();
  const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoffs'").get() ? occupied(db) : new Set<string>();
  } finally { db.close(); }
}

export class HandoffStore {
  occupied() { return occupied(this.db); }

  // 完成后仍可能留下损坏原件。普通空消息不受此限制，也不为正常正文查库。
  checkOriginal(to: string, item: EngineQueueItem | undefined, known = false) {
    if (!item || item.content.some(part => part.type === 'text' && part.text.trim())) return;
    if (known || this.db.prepare("SELECT 1 FROM handoffs WHERE target_s=? AND message_id=? AND kind='handoff'").get(to, item.messageId)) {
      throw new DamagedRecord('交接说明原件为空');
    }
  }

  accepted(record: HandoffRecord) {
    return !!this.db.prepare(`SELECT 1 FROM (SELECT ? AS target_s, ? AS message_id) WHERE ${accepted}`)
      .get(record.targetS, record.messageId);
  }

  private readonly db: DatabaseSync;

  private readonly durable: <T>(work: () => T) => T;

  constructor(db: DatabaseSync, durable?: <T>(work: () => T) => T) {
    this.db = db;
    this.durable = durable ?? (work => work());
    // 两个连接同时推进时，短等先写方提交后再判断版本，保留调用方已有的等待设置。
    if (!durable && !db.prepare('PRAGMA busy_timeout').get()?.timeout) db.exec('PRAGMA busy_timeout=100');
    db.exec(`CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, s TEXT NOT NULL, request_id TEXT NOT NULL,
      state TEXT NOT NULL, version INTEGER NOT NULL, target_s TEXT UNIQUE, message_id TEXT UNIQUE,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(s, request_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS handoffs_active ON handoffs(s) WHERE ${unfinished};
    CREATE INDEX IF NOT EXISTS handoffs_by_source ON handoffs(s) WHERE kind='handoff';
    CREATE INDEX IF NOT EXISTS handoffs_transfer ON handoffs(id) WHERE ${pendingTransfer};
    CREATE INDEX IF NOT EXISTS handoffs_interrupted ON handoffs(s) WHERE state='interrupted' AND kind='handoff';`);
  }

  // 准入只读目标，不能调用可能推进或终止记录的 reusable。
  pendingTarget(s: string): string | undefined {
    const target = this.db.prepare(`SELECT target_s FROM handoffs WHERE s=? AND ${unfinished} AND kind='handoff'`).get(s)?.target_s;
    return typeof target === 'string' ? target : undefined;
  }

  lastTurn(s: string): string | undefined {
    return this.db.prepare('SELECT id FROM turns WHERE s=? ORDER BY rowid DESC LIMIT 1').get(s)?.id as string | undefined;
  }

  begin(s: string, requestId: string, writer?: string): HandoffRecord {
    const now = Date.now();
    this.durable(() => this.db.prepare(`INSERT INTO handoffs(id, kind, s, request_id, state, version, created_at, updated_at, data)
      VALUES (?, 'handoff', ?, ?, 'writing', 0, ?, ?, ?) ON CONFLICT(s, request_id) DO NOTHING`)
      .run(randomUUID(), s, requestId, now, now, JSON.stringify({ writer })));
    return decode(this.db.prepare('SELECT * FROM handoffs WHERE s=? AND request_id=?').get(s, requestId)!);
  }

  writer(expected: Expected, writer: string) {
    if (expected.state !== 'writing') throw new Error('整理已结束');
    return this.update(expected, 'writing', { writer });
  }

  interruptLegacy(s: string, notified: boolean, finish: () => void) {
    const now = Date.now();
    return this.durable(() => {
      const row = this.db.prepare(`INSERT INTO handoffs(id,kind,s,request_id,state,version,created_at,updated_at,data)
        VALUES (?,'handoff',?,?,'interrupted',0,?,?,?) RETURNING *`).get(randomUUID(), s, randomUUID(), now, now,
          JSON.stringify({ error: errors.interrupted, notified }));
      finish();
      return decode(row!);
    });
  }

  // 同毫秒按插入顺序；补登记、补提醒只改变 updated_at，不改变先后。
  private readonly latest = `SELECT rowid FROM handoffs WHERE s=h.s AND kind='handoff' ORDER BY rowid DESC LIMIT 1`;

  latestResult(record: HandoffRecord) {
    return !!this.db.prepare(`SELECT 1 FROM handoffs h WHERE id=? AND rowid=(${this.latest})`).get(record.id);
  }

  private interruptedQuery?: ReturnType<DatabaseSync['prepare']>;

  interrupted() {
    // 历史中断可能很多，批量读取不为每行构造带列名的 SQLite 对象。
    const query = this.interruptedQuery ??= this.db.prepare(`SELECT id,s,request_id,version,created_at,updated_at,target_s,message_id,data
      FROM handoffs h WHERE state='interrupted' AND kind='handoff' AND rowid=(${this.latest})`);
    query.setReturnArrays(true);
    const records: HandoffRecord[] = [];
    for (const row of query.all()) {
      const record = this.readOrInterrupt({ id: row[0], s: row[1], request_id: row[2], version: row[3], created_at: row[4],
        updated_at: row[5], target_s: row[6], message_id: row[7], data: row[8], kind: 'handoff', state: 'interrupted' });
      if (record?.error) records.push(record);
    }
    return records;
  }

  notified(record: HandoffRecord) {
    // 备注不参与状态推进；接管者仍可拿原快照推进，后续 json_patch 会保留备注。
    this.durable(() => this.db.prepare(`UPDATE handoffs SET data=json_set(data,'$.notified',json('true'))
      WHERE id=? AND version=?`).run(record.id, record.version));
  }

  private nextReminder(record: HandoffRecord) {
    return { dismissed: null, notified: null, reminder: (record.reminder ?? 0) + 1 };
  }

  confirmationFailed(record: HandoffRecord, error: string) {
    const changed = record.error && record.error !== error;
    return this.update(record, 'delivered', { error, ...((record.dismissed || changed) && this.nextReminder(record)) });
  }

  dismissConfirmation(record: HandoffRecord) {
    const saved = this.update(record, 'delivered', { dismissed: true });
    if (!saved) throw new Error('交接已变更');
    return saved;
  }

  dismiss(s: string, excludeId?: string) {
    this.durable(() => this.db.prepare(`UPDATE handoffs SET version=version+1,
      state=CASE WHEN state='interrupted' THEN 'cancelled' ELSE state END,
      data=CASE WHEN state='interrupted' THEN json_object('error',?)
        ELSE json_set(data,'$.dismissed',json('true')) END
      WHERE s=? AND kind='handoff' AND state IN ('interrupted','prepared','delivering','delivered')
        AND (? IS NULL OR id <> ?)`).run(errors.interrupted, s, excludeId ?? null, excludeId ?? null));
  }

  prepare(expected: Expected, description: string, target: Target, lastTurnId: string, notifications: readonly Notice[] = [], direct = false) {
    if (expected.state !== 'writing') throw new Error('只能在整理中保存交接说明');
    if (!description.trim()) throw new Error('交接说明不能为空');
    // 待投队列可兼容旧空编号，但不能保存重启后无法解码的交接记录。
    if (!notices(notifications)) throw new Error('交接通知标识不完整');
    return this.update(expected, 'prepared', { description, target: settings(target), lastTurnId, direct: direct || undefined,
      notifications: notifications.map(({ conversationId, toolUseId, resultId }) => ({ conversationId, toolUseId, resultId })) });
  }

  retarget(expected: HandoffRecord, target: Target) {
    if (expected.state !== 'prepared') throw new Error('只能在交接说明已存时改选目标');
    const next = settings(target), prior = expected.target!;
    const changed = prior.engine !== next.engine || prior.account !== next.account || prior.model !== next.model || prior.effort !== next.effort;
    return this.update(expected, 'prepared', { target: next, error: null, ...((changed || expected.dismissed) && this.nextReminder(expected)) });
  }

  failWriting(expected: Expected, reason: 'empty' | 'interrupted' | 'error') {
    if (expected.state !== 'writing') throw new Error('整理已结束');
    return this.update(expected, reason === 'interrupted' ? 'interrupted' : 'failed', { error: errors[reason] });
  }

  pendingTransfers() {
    return this.db.prepare(`SELECT * FROM handoffs WHERE ${pendingTransfer}`).all().flatMap(row => {
      try { return [decode(row)]; }
      catch (error) { if (error instanceof DamagedRecord) return []; throw error; }
    });
  }

  transferred(record: HandoffRecord) {
    this.durable(() => this.db.prepare(`UPDATE handoffs SET data=json_remove(data,'$.transferPending')
      WHERE id=? AND version=? AND ${pendingTransfer}`).run(record.id, record.version));
  }

  advance(expected: HandoffRecord, next: 'delivering' | 'delivered' | 'done' | 'failed' | 'cancelled' | 'interrupted',
    inspect?: () => 'missing' | 'damaged' | 'accepted', onAccepted?: () => void) {
    const { state } = expected;
    if (state === 'delivered' && next === 'done') {
      if (!inspect) throw new Error('交接确认缺少受理核对');
      return this.durable(() => {
        const result = inspect();
        if (result === 'missing') return this.withdraw(expected);
        const saved = this.write(expected, next, { description: result === 'damaged' ? undefined : null, error: null,
          transferPending: expected.notifications?.length ? true : undefined });
        if (saved && result === 'accepted') onAccepted?.();
        return saved;
      });
    }
    if (state !== 'writing' && state !== 'prepared' && state !== 'delivering') throw new Error('交接已结束或等待确认');
    if (state === 'writing' && (next === 'failed' || next === 'interrupted')) {
      return this.failWriting(expected, next === 'failed' ? 'error' : next);
    }
    if (next === 'failed' && state !== 'writing') return this.update(expected, 'prepared', { error: errors[state] });
    if (next === 'cancelled' || next === 'interrupted') return this.update(expected, next, { error: null });
    if (next === 'delivering' && state === 'prepared') return this.update(expected, next, { error: null });
    if (next === 'delivered' && (state === 'delivering' || state === 'prepared')) return this.update(expected, next, { error: null });
    throw new Error('非法交接状态跳转');
  }

  private update(expected: Expected, state: State, patch: Partial<Record<keyof Data, unknown>>) {
    return this.durable(() => this.write(expected, state, patch));
  }

  // 只在首次保存正文时分配两个编号，后续不从调用方快照回写。
  private write(expected: Expected, state: State, patch: Partial<Record<keyof Data, unknown>>): HandoffRecord | null {
    const preparing = expected.state === 'writing' && state === 'prepared';
    if (state === 'interrupted') patch.description = null;
    // 取消不再复用任何字段，原文已损坏时也不能调用 json_patch。
    const data = state === 'cancelled' ? 'json_object(\'error\',?)' : 'json_patch(data, ?)';
    const row = this.db.prepare(`UPDATE handoffs SET state=?, version=version+1, updated_at=?,
      target_s=coalesce(target_s, ?), message_id=coalesce(message_id, ?), data=${data}
      WHERE id=? AND version=? AND state=? RETURNING *`).get(state, Date.now(), preparing ? randomUUID() : null,
      preparing ? randomUUID() : null, state === 'cancelled' ? errors.interrupted : JSON.stringify(patch), expected.id, expected.version, expected.state);
    return row ? decode(row) : null;
  }

  private reconcile(record: HandoffRecord, accepted: boolean) {
    if (accepted) return record.state === 'delivered' ? record : this.advance(record, 'delivered');
    if (record.state !== 'delivered') return record;
    return this.durable(() => this.withdraw(record));
  }

  private withdraw(record: HandoffRecord) {
    // 旧版可能已删除说明，没有正文时只能重新整理。
    return this.write(record, record.description?.trim() ? 'prepared' : 'interrupted', { error: errors.interrupted });
  }

  reusable(s: string, lastTurnId: string, owner?: { accepted: (record: HandoffRecord) => boolean }): HandoffRecord | null {
    const row = this.db.prepare(`SELECT * FROM handoffs WHERE s=? AND ${unfinished} AND kind='handoff'`).get(s);
    if (!row) return null;
    let record = decode(row);
    if (record.state === 'writing') {
      if (owner) this.failWriting(record, 'error');
      return null;
    }
    // 旧版受理后也可能退回 prepared。先核对原编号，再判断能否改选或作废。
    if (owner) {
      const checked = this.reconcile(record, owner.accepted(record));
      if (!checked) throw new Error('交接已变更');
      if (checked.state === 'interrupted') return null;
      record = checked;
      if (record.state === 'delivering') {
        const failed = this.advance(record, 'failed');
        if (!failed) throw new Error('交接已变更');
        record = failed;
      }
    }
    if (record.state !== 'prepared' || record.lastTurnId === lastTurnId) return record;
    this.advance(record, 'interrupted');
    return null;
  }

  /** 受理前的任何断点都可能已向用户报告失败，只有用户重新发起才能投递。 */
  recover(dropWriter: (s: string, writer: string) => void | false, accepted: (record: HandoffRecord) => boolean,
    active?: ReadonlyMap<string, unknown>, allowed?: (record: HandoffRecord) => boolean) {
    const actions: { action: 'interrupt' | 'confirm'; record: HandoffRecord }[] = [];
    for (const record of this.unfinished()) {
      if (record.kind !== 'handoff' || active?.has(record.s) || (allowed && !allowed(record))) continue;
      if (record.state === 'writing') {
        if (record.writer && dropWriter(record.s, record.writer) === false) continue;
        const stopped = this.failWriting(record, 'interrupted');
        if (stopped) actions.push({ action: 'interrupt', record: stopped });
      } else {
        const checked = this.reconcile(record, accepted(record));
        if (checked) actions.push({ action: checked.state === 'delivered' ? 'confirm' : 'interrupt', record: checked });
      }
    }
    return actions;
  }

  private readOrInterrupt(row: Row) {
    try { return decode(row); }
    catch (error) {
      if (!(error instanceof SyntaxError || error instanceof DamagedRecord)) throw error;
      console.warn('跳过损坏的交接记录', row.id);
      const saved = this.db.prepare(`UPDATE handoffs SET state='interrupted', version=version+1, updated_at=?, data=json_object('error',?)
        WHERE id=? AND version=? AND state=? RETURNING *`).get(Date.now(), errors.interrupted, String(row.id), Number(row.version), String(row.state));
      return saved && decode(saved);
    }
  }

  unfinished(): HandoffRecord[] {
    // 先结束扫描，再按版本作废，避免更新改变游标或覆盖并发推进。
    return this.db.prepare(`SELECT * FROM handoffs WHERE ${unfinished}`).all().flatMap(row => {
      const record = this.readOrInterrupt(row);
      return record && record.state !== 'interrupted' ? [record] : [];
    });
  }

  purge(s: string): void {
    this.db.prepare('DELETE FROM handoffs WHERE s=? OR target_s=?').run(s, s);
  }
}
