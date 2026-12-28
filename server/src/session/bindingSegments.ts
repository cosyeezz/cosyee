import type { DatabaseSync } from 'node:sqlite';
import { storageFor } from '../engine/adapters/declarations.js';
import { isMainEngineId, type AccountPlace, type MainEngineId } from '@cosyee/shared';

export interface SegmentBinding {
  engine: MainEngineId;
  accountId: string;
  place: AccountPlace;
  /** 正式原生编号或文件引用；null 表示正式会话还没打开。 */
  native: string | null;
}

export interface BindingSegment extends SegmentBinding {
  sessionId: string;
  seq: number;
  startedAt: number;
  endedAt: number | null;
  firstTurn: string | null;
  reason: 'initial' | 'engine' | 'native';
  requestId: string;
}

interface Change {
  sessionId: string;
  requestId: string;
  nativeMode: 'new' | 'reuse';
  from: SegmentBinding;
  target: SegmentBinding;
  seq: number | null;
  epoch: string;
  createdAt: number;
  at: number;
}

function binding({ engine, accountId, place, native }: SegmentBinding): SegmentBinding {
  if (native !== null && !native.trim()) throw new Error('正式原生编号不能为空白');
  return { engine, accountId, place, native };
}

export function planBindingChange(change: Change) {
  const { sessionId, requestId, seq, epoch, createdAt, at } = change;
  const from = binding(change.from);
  const target = binding(change.target);
  if (from.native === null) throw new Error('来源缺少正式原生编号');
  const split = change.nativeMode === 'new';
  if (split && from.native === target.native) throw new Error('新原生会话不能使用来源编号');
  if (!split && (change.nativeMode !== 'reuse' || from.engine !== target.engine || from.accountId !== target.accountId || from.native !== target.native)) {
    throw new Error('沿用原生会话必须保持引擎、账号和编号不变');
  }
  const segment = (value: SegmentBinding, index: number, reason: BindingSegment['reason']): BindingSegment => ({
    ...value, sessionId, requestId, seq: index, startedAt: index === 0 ? createdAt : at,
    endedAt: null, firstTurn: null, reason,
  });
  return {
    sessionId, requestId, from, target, at, expectedEpoch: epoch, expectedSeq: seq,
    seed: seq === null ? segment(from, 0, 'initial') : null,
    close: split ? seq ?? 0 : null,
    open: split ? segment(target, (seq ?? 0) + 1, from.engine === target.engine ? 'native' : 'engine') : null,
    rotateEpoch: split || from.place !== target.place,
    clearLastContext: split,
  };
}

// 回退会物理删除首轮。只把活动非零段的悬空引用视为空，已封存的边界不再追溯。
const staleFirst = `ended_at IS NULL AND seq>0 AND first_turn IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM turns WHERE turns.s=binding_segments.s AND turns.id=binding_segments.first_turn)`;
const selectSegments = `SELECT *, CASE WHEN ${staleFirst} THEN NULL ELSE first_turn END AS effective_first FROM binding_segments`;

function decode(row: Record<string, unknown>): BindingSegment {
  return {
    sessionId: String(row.s), seq: Number(row.seq), engine: row.engine as MainEngineId,
    accountId: String(row.account_id), place: row.place as AccountPlace, native: row.native as string | null,
    startedAt: Number(row.started_at), endedAt: row.ended_at as number | null, firstTurn: row.effective_first as string | null,
    reason: row.reason as BindingSegment['reason'], requestId: JSON.parse(String(row.data)).requestId,
  };
}

export class BindingSegments {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS binding_segments(
      s TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq>=0), engine TEXT NOT NULL, account_id TEXT NOT NULL,
      place TEXT NOT NULL CHECK(place IN ('host','vm')), native TEXT CHECK(seq>0 OR native IS NOT NULL),
      started_at INTEGER NOT NULL,
      ended_at INTEGER, first_turn TEXT, reason TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(s,seq), UNIQUE(s,native)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS binding_active ON binding_segments(s) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS binding_request ON binding_segments(s,json_extract(data,'$.requestId'));`);
  }

  // 删除整批只读一次快照，不为每个候选文件重扫 JSON。seq=null 表示正式绑定（含未分段旧会话）。
  *otherBindings(sessionId: string) {
    const rows = this.db.prepare(`SELECT s,seq,engine,native,NULL AS data FROM binding_segments WHERE s<>?
      UNION ALL SELECT id,NULL,NULL,NULL,data FROM sessions WHERE id<>?`).iterate(sessionId, sessionId);
    for (const row of rows) {
      const s = row.s;
      const seq = row.seq;
      let { engine, native } = row;
      if (seq === null) {
        const record = JSON.parse(String(row.data));
        if (record.sessionId !== s) throw new Error('正式绑定会话编号不符');
        engine = record.account?.type;
        if (record.native !== undefined) {
          const storage = typeof engine === 'string' && storageFor(engine);
          if (!storage || record.native?.kind !== storage.kind) throw new Error('正式绑定原生存储种类不符');
        }
        native = record.native === undefined ? s : record.native?.id;
      } else if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
        throw new Error('段号不合法');
      }
      if (typeof s !== 'string' || !s || !isMainEngineId(engine)) throw new Error('无法确认转录引用');
      if (native === null && seq !== null && seq > 0) continue;
      if (typeof native !== 'string' || !native.trim()) throw new Error('原生编号不合法');
      yield { sessionId: s, seq, engine, native };
    }
  }

  active(sessionId: string): BindingSegment | null {
    const row = this.db.prepare(`${selectSegments} WHERE s=? AND ended_at IS NULL`).get(sessionId);
    return row ? decode(row) : null;
  }

  list(sessionIds: readonly string[]): BindingSegment[] {
    if (!sessionIds.length) return [];
    return this.db.prepare(`${selectSegments} WHERE s IN (SELECT value FROM json_each(?))
      ORDER BY s,seq`).all(JSON.stringify(sessionIds)).map(decode);
  }

  private writing() {
    if (!this.db.isTransaction) throw new Error('分段写入必须在调用方事务中');
  }

  private insert(segment: BindingSegment) {
    const { sessionId, seq, engine, accountId, place, native, startedAt, reason, requestId } = segment;
    this.db.prepare(`INSERT INTO binding_segments(s,seq,engine,account_id,place,native,started_at,reason,data)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(sessionId, seq, engine, accountId, place, native, startedAt, reason,
      JSON.stringify({ requestId }));
  }

  // 调用方在同一事务核对正式绑定和 expectedEpoch；返回 false 时也不能重复执行换代等副作用。
  apply(plan: ReturnType<typeof planBindingChange>): boolean {
    this.writing();
    const { sessionId, requestId, from, target, seed, close, open, expectedSeq, at } = plan;
    if (this.db.prepare(`SELECT 1 FROM binding_segments WHERE s=? AND json_extract(data,'$.requestId')=? LIMIT 1`)
      .get(sessionId, requestId)) return false;
    if (this.db.prepare(`SELECT 1 FROM binding_segments WHERE s=? AND ended_at IS NULL AND json_extract(data,'$.lastUpdate')=?`)
      .get(sessionId, requestId)) return false;
    const current = this.active(sessionId);
    if ((current?.seq ?? null) !== expectedSeq || (current && (current.native !== from.native || current.engine !== from.engine
      || current.accountId !== from.accountId || current.place !== from.place))) throw new Error('来源绑定已变化');
    if (seed) this.insert(seed);
    if (open) {
      const result = this.db.prepare(`UPDATE binding_segments SET ended_at=? WHERE s=? AND seq=? AND ended_at IS NULL`)
        .run(at, sessionId, close);
      if (!result.changes) throw new Error('旧段已关闭');
      this.insert(open);
    } else {
      this.db.prepare(`UPDATE binding_segments SET account_id=?, place=?, data=json_set(data,'$.lastUpdate',?)
        WHERE s=? AND seq=? AND ended_at IS NULL`).run(target.accountId, target.place, requestId, sessionId, expectedSeq ?? 0);
    }
    return true;
  }

  bindNative(sessionId: string, seq: number, native: string): boolean {
    this.writing();
    if (!native.trim()) throw new Error('正式原生编号不能为空白');
    if (this.db.prepare(`SELECT 1 FROM operations WHERE s=? AND kind='switch-engine'
      AND json_extract(data,'$.proof.native')=? LIMIT 1`).get(sessionId, native)) throw new Error('试开编号不能作为正式原生编号');
    const result = this.db.prepare(`UPDATE binding_segments SET native=? WHERE s=? AND seq=?
      AND ended_at IS NULL AND native IS NULL`).run(native, sessionId, seq);
    if (result.changes) return true;
    const current = this.active(sessionId);
    if (current?.seq !== seq) throw new Error('活动段已变化');
    if (current.native !== native) throw new Error('正式原生编号已确定');
    return false;
  }

  firstTurn(sessionId: string, seq: number, turnId: string) {
    this.writing();
    // 第 0 段的空边界表示从头读，不能用上线后的第一次开轮覆盖。
    this.db.prepare(`UPDATE binding_segments SET first_turn=? WHERE s=? AND seq=? AND seq>0
      AND ended_at IS NULL AND (first_turn IS NULL OR (${staleFirst}))`).run(turnId, sessionId, seq);
  }

  purge(sessionId: string) {
    this.writing();
    this.db.prepare('DELETE FROM binding_segments WHERE s=?').run(sessionId);
  }
}
