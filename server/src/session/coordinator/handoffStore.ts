import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { HandoffChoice } from '@cosyee/shared';

type Kind = 'handoff' | 'idle' | 'engine-switch';
const states = ['writing', 'prepared', 'delivering', 'done', 'failed', 'cancelled', 'interrupted'] as const;
type State = typeof states[number];
type Target = Required<HandoffChoice>;
type Data = { description?: string; target?: Target; lastTurnId?: string; error?: string };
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
  writing: '交接说明生成失败。',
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

export class HandoffStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    // 两个连接同时推进时，短等先写方提交后再判断版本，保留调用方已有的等待设置。
    if (!db.prepare('PRAGMA busy_timeout').get()?.timeout) db.exec('PRAGMA busy_timeout=100');
    db.exec(`CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, s TEXT NOT NULL, request_id TEXT NOT NULL,
      state TEXT NOT NULL, version INTEGER NOT NULL, target_s TEXT UNIQUE, message_id TEXT UNIQUE,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(s, request_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS handoffs_active ON handoffs(s) WHERE ${unfinished};`);
  }

  begin(s: string, requestId: string): HandoffRecord {
    const now = Date.now();
    this.db.prepare(`INSERT INTO handoffs(id, kind, s, request_id, state, version, created_at, updated_at, data)
      VALUES (?, 'handoff', ?, ?, 'writing', 0, ?, ?, '{}') ON CONFLICT(s, request_id) DO NOTHING`)
      .run(randomUUID(), s, requestId, now, now);
    return decode(this.db.prepare('SELECT * FROM handoffs WHERE s=? AND request_id=?').get(s, requestId)!);
  }

  prepare(expected: Expected, description: string, target: Target, lastTurnId: string) {
    if (expected.state !== 'writing') throw new Error('只能在整理中保存交接说明');
    if (!description.trim()) throw new Error('交接说明不能为空');
    return this.update(expected, 'prepared', { description, target: settings(target), lastTurnId });
  }

  retarget(expected: Expected, target: Target) {
    if (expected.state !== 'prepared') throw new Error('只能在交接说明已存时改选目标');
    return this.update(expected, 'prepared', { target: settings(target), error: null });
  }

  advance(expected: Expected, next: 'delivering' | 'done' | 'failed' | 'cancelled' | 'interrupted') {
    const { state } = expected;
    if (state !== 'writing' && state !== 'prepared' && state !== 'delivering') throw new Error('交接已结束');
    if (next === 'failed') {
      // 只持久化阶段对应的安全说明，不接收驱动或网络错误原文。
      return this.update(expected, state === 'writing' ? 'failed' : 'prepared', { error: errors[state] });
    }
    if (next === 'cancelled' || next === 'interrupted') return this.update(expected, next, { error: null });
    if (next === 'delivering' && state === 'prepared') return this.update(expected, next, { error: null });
    if (next === 'done' && state === 'delivering') return this.update(expected, next, { description: null, error: null });
    throw new Error('非法交接状态跳转');
  }

  // 单条 UPDATE 即一个原子事务。只在首次保存正文时分配两个编号，后续不从调用方快照回写。
  private update(expected: Expected, state: State, patch: Partial<Record<keyof Data, unknown>>): HandoffRecord | null {
    const preparing = expected.state === 'writing' && state === 'prepared';
    const row = this.db.prepare(`UPDATE handoffs SET state=?, version=version+1, updated_at=?,
      target_s=coalesce(target_s, ?), message_id=coalesce(message_id, ?), data=json_patch(data, ?)
      WHERE id=? AND version=? AND state=? RETURNING *`).get(state, Date.now(), preparing ? randomUUID() : null,
      preparing ? randomUUID() : null, JSON.stringify(patch), expected.id, expected.version, expected.state);
    return row ? decode(row) : null;
  }

  reusable(s: string, lastTurnId: string): HandoffRecord | null {
    const row = this.db.prepare(`SELECT * FROM handoffs WHERE s=? AND ${unfinished} AND state='prepared'`).get(s);
    if (!row) return null;
    const record = decode(row);
    if (record.lastTurnId === lastTurnId) return record;
    this.advance(record, 'interrupted');
    return null;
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
      this.db.prepare(`UPDATE handoffs SET state='interrupted', version=version+1, updated_at=?
        WHERE id=? AND version=? AND state=?`).run(Date.now(), String(row.id), Number(row.version), String(row.state));
    }
    return records;
  }

  purge(s: string): void {
    this.db.prepare('DELETE FROM handoffs WHERE s=?').run(s);
  }
}
