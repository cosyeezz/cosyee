import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DelegateNotification, HandoffChoice } from '@cosyee/shared';

type Kind = 'handoff' | 'idle' | 'engine-switch';
const states = ['writing', 'prepared', 'delivering', 'delivered', 'done', 'failed', 'cancelled', 'interrupted'] as const;
type State = typeof states[number];
type Target = HandoffChoice & { engine: NonNullable<HandoffChoice['engine']> };
type Notice = Pick<DelegateNotification, 'conversationId' | 'toolUseId' | 'resultId'>;
type Data = { description?: string; target?: Target; lastTurnId?: string; writer?: string; notifications?: Notice[]; error?: string; dismissed?: boolean };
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
  if (!states.includes(state) || !data || typeof data !== 'object' || Array.isArray(data)) throw new Error('交接记录损坏');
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
    AND (state IN ('writing','delivered') OR ${accepted})`).all();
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
    CREATE UNIQUE INDEX IF NOT EXISTS handoffs_active ON handoffs(s) WHERE ${unfinished};`);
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

  // 开闸前扫描就可能作废坏记录，等接管时再通知一次。
  readonly damaged = new Set<string>();

  interrupted() {
    return this.db.prepare(`SELECT DISTINCT s FROM handoffs WHERE state='interrupted' AND kind='handoff'
      AND CASE WHEN json_valid(data) THEN json_extract(data,'$.error') IS NOT NULL OR json_type(data)!='object' OR target_s IS NULL ELSE 1 END`)
      .all().map(row => String(row.s));
  }

  notifyMissing(record: HandoffRecord) {
    return this.update(record, 'delivered', { error: errors.interrupted });
  }

  dismiss(s: string) {
    this.durable(() => this.db.prepare(`UPDATE handoffs SET version=version+1,
      state=CASE WHEN state='interrupted' THEN 'cancelled' ELSE state END,
      data=CASE WHEN NOT json_valid(data) THEN data WHEN state='interrupted' THEN json_remove(data,'$.description')
        ELSE json_set(data,'$.dismissed',json('true')) END
      WHERE s=? AND kind='handoff' AND state IN ('interrupted','prepared','delivering','delivered')`).run(s));
  }

  prepare(expected: Expected, description: string, target: Target, lastTurnId: string, notifications: readonly Notice[] = []) {
    if (expected.state !== 'writing') throw new Error('只能在整理中保存交接说明');
    if (!description.trim()) throw new Error('交接说明不能为空');
    return this.update(expected, 'prepared', { description, target: settings(target), lastTurnId,
      notifications: notifications.map(({ conversationId, toolUseId, resultId }) => ({ conversationId, toolUseId, resultId })) });
  }

  retarget(expected: Expected, target: Target) {
    if (expected.state !== 'prepared') throw new Error('只能在交接说明已存时改选目标');
    return this.update(expected, 'prepared', { target: settings(target), error: null, dismissed: null });
  }

  failWriting(expected: Expected, reason: 'empty' | 'interrupted' | 'error') {
    if (expected.state !== 'writing') throw new Error('整理已结束');
    return this.update(expected, reason === 'interrupted' ? 'interrupted' : 'failed', { error: errors[reason] });
  }

  advance(expected: Expected, next: 'delivering' | 'delivered' | 'done' | 'failed' | 'cancelled' | 'interrupted', keepDescription = false) {
    const { state } = expected;
    if (state === 'delivered' && next === 'done') return this.update(expected, next, { description: keepDescription ? undefined : null, error: null });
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

  // 单条 UPDATE 即一个原子事务。只在首次保存正文时分配两个编号，后续不从调用方快照回写。
  private update(expected: Expected, state: State, patch: Partial<Record<keyof Data, unknown>>): HandoffRecord | null {
    const preparing = expected.state === 'writing' && state === 'prepared';
    if (state === 'interrupted' || state === 'cancelled') patch.description = null;
    const row = this.durable(() => this.db.prepare(`UPDATE handoffs SET state=?, version=version+1, updated_at=?,
      target_s=coalesce(target_s, ?), message_id=coalesce(message_id, ?), data=json_patch(data, ?)
      WHERE id=? AND version=? AND state=? RETURNING *`).get(state, Date.now(), preparing ? randomUUID() : null,
      preparing ? randomUUID() : null, JSON.stringify(patch), expected.id, expected.version, expected.state));
    return row ? decode(row) : null;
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
    if (owner && (record.state === 'prepared' || record.state === 'delivering')) {
      if (owner.accepted(record)) return this.advance(record, 'delivered');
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
    active?: ReadonlyMap<string, unknown>) {
    const actions: { action: 'interrupt' | 'confirm'; record: HandoffRecord }[] = [];
    for (const record of this.unfinished()) {
      if (record.kind !== 'handoff' || active?.has(record.s)) continue;
      if (record.state === 'writing') {
        if (record.writer && dropWriter(record.s, record.writer) === false) continue;
        const stopped = this.failWriting(record, 'interrupted');
        if (stopped) actions.push({ action: 'interrupt', record: stopped });
      } else if (record.state === 'delivered') actions.push({ action: 'confirm', record });
      else if (accepted(record)) {
        const sent = this.advance(record, 'delivered');
        if (sent) actions.push({ action: 'confirm', record: sent });
      } else actions.push({ action: 'interrupt', record });
    }
    return actions;
  }

  unfinished(): HandoffRecord[] {
    const records: HandoffRecord[] = [];
    const damaged: Row[] = [];
    for (const row of this.db.prepare(`SELECT * FROM handoffs WHERE ${unfinished}`).iterate()) {
      try { records.push(decode(row)); }
      catch { damaged.push(row); }
    }
    // 扫描结束再释放来源，损坏的 data 不能走 json_patch，也不能覆盖并发推进。
    for (const row of damaged) {
      console.warn('跳过损坏的交接记录', row.id);
      const result = this.db.prepare(`UPDATE handoffs SET state='interrupted', version=version+1, updated_at=?,
        data=CASE WHEN NOT json_valid(data) THEN data WHEN target_s IS NULL THEN json_remove(data,'$.description')
          ELSE json_set(json_remove(data,'$.description'),'$.error',?) END
        WHERE id=? AND version=? AND state=?`).run(Date.now(), errors.interrupted, String(row.id), Number(row.version), String(row.state));
      if (result.changes && row.kind === 'handoff') this.damaged.add(String(row.s));
    }
    return records;
  }

  purge(s: string): void {
    this.db.prepare('DELETE FROM handoffs WHERE s=? OR target_s=?').run(s, s);
    this.damaged.delete(s);
  }
}
