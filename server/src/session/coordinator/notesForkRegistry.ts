import type { DatabaseSync } from 'node:sqlite';
import type { ContextForkSource as Source } from '../../engine/runtime/contextFork.js';
import type { NotesForkIO } from './notesFork.js';

type Durable = <T>(work: () => T) => T;
type Proof<T> = Readonly<{ source: Source } & T> | undefined;
type Execution = { status: 'not-sent' } | { status: 'ok' | 'failed'; modelRequestId: string };
type Meter = { status: 'not-sent' } | { status: 'settled'; modelRequestId: string };

/** 同一根事务内同步读取可信水位或不可撤销的持久终证，不得做外部 I/O。
 * guard 必须能从七元组定位已准备的任务，复核同点、授权、取消、预算和来源轮。
 * not-sent / aborted 必须已封住迟发 / 迟交；无记录、取消、超时、冲突均不够。
 * settled 表示真实请求已唯一归属且已落账，不是只预留了用量映射。 */
export interface ForkRegistryPorts {
  guard(source: Source): boolean;
  execution(source: Source): Proof<Execution>;
  publication(source: Source): Proof<{ status: 'committed' | 'aborted' }>;
  meter(source: Source): Proof<Meter>;
  /** 同一事务中以当前绑定和代次为条件更新，过期或重复的提交返回 false。 */
  saveWatermark?(source: Source, tokens: number): boolean;
}

type Registry = Pick<NotesForkIO, 'register' | 'reconcile' | 'saveWatermark'> & {
  /** 仅供计量核对原身份；不能据此授权发送或认定结算。 */
  lookup(requestId: string): Source | undefined;
};

function id(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0') && Buffer.from(value).toString() === value;
}

function freeze({ sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId }: Source): Source {
  if (![sessionId, turnId, segmentId, contextRef, requestId, attemptId].every(id)
    || requestId === attemptId || !Number.isSafeInteger(generation) || generation < 0) throw new Error('分叉身份无效');
  return Object.freeze({ sessionId, turnId, segmentId, generation, contextRef, requestId, attemptId });
}

function same(a: Source, b: Source) {
  return a.sessionId === b.sessionId && a.turnId === b.turnId && a.segmentId === b.segmentId
    && a.generation === b.generation && a.contextRef === b.contextRef
    && a.requestId === b.requestId && a.attemptId === b.attemptId;
}

function verdict(ports: ForkRegistryPorts, source: Source) {
  const run = ports.execution(source);
  const publication = ports.publication(source);
  const meter = ports.meter(source);
  if (!run || !publication || !meter || !same(source, run.source) || !same(source, publication.source)
    || !same(source, meter.source)) return 'unknown';
  if (run.status === 'not-sent') {
    return meter.status === 'not-sent' && publication.status === 'aborted' ? 'aborted' : 'unknown';
  }
  if ((run.status !== 'ok' && run.status !== 'failed') || meter.status !== 'settled'
    || !id(run.modelRequestId) || run.modelRequestId !== meter.modelRequestId) return 'unknown';
  if (publication.status === 'aborted') return 'aborted';
  return run.status === 'ok' && publication.status === 'committed' ? 'committed' : 'unknown';
}

const columns = `session_id AS sessionId, turn_id AS turnId, segment_id AS segmentId, generation,
  context_ref AS contextRef, request_id AS requestId, attempt_id AS attemptId, state`;

/** 仅供 attach(db, durable) 装配。这里不建表、不迁移；缺任何口须在 prepare 前停用。 */
export function createNotesForkRegistry(db: DatabaseSync, durable: Durable,
  ports?: Partial<ForkRegistryPorts>): Registry | 'restricted' {
  if (typeof durable !== 'function' || typeof ports?.guard !== 'function' || typeof ports.execution !== 'function'
    || typeof ports.publication !== 'function' || typeof ports.meter !== 'function') return 'restricted';
  const proof: ForkRegistryPorts = { guard: ports.guard.bind(ports), execution: ports.execution.bind(ports),
    publication: ports.publication.bind(ports), meter: ports.meter.bind(ports) };
  try {
    const byId = db.prepare(`SELECT ${columns} FROM main.context_fork_requests WHERE request_id=?`);
    const pending = db.prepare(`SELECT ${columns} FROM main.context_fork_requests WHERE session_id=? AND state='pending'`);
    const used = db.prepare('SELECT 1 FROM main.context_fork_requests WHERE request_id=? OR attempt_id=?');
    const insert = db.prepare(`INSERT INTO main.context_fork_requests
      (session_id,turn_id,segment_id,generation,context_ref,request_id,attempt_id,state) VALUES (?,?,?,?,?,?,?,'pending')`);
    const finish = db.prepare(`UPDATE main.context_fork_requests SET state=? WHERE state='pending'
      AND session_id=? AND turn_id=? AND segment_id=? AND generation=? AND context_ref=? AND request_id=? AND attempt_id=?`);
    const values = (s: Source) => [s.sessionId, s.turnId, s.segmentId, s.generation, s.contextRef, s.requestId, s.attemptId];
    return {
      ...(ports.saveWatermark && {
        saveWatermark(raw: Source, tokens: number) {
          if (!Number.isSafeInteger(tokens) || tokens <= 0) return false;
          try {
            const source = freeze(raw);
            return durable(() => {
              const row = byId.get(source.requestId);
              return row?.state === 'committed' && same(source, freeze(row as Source))
                && proof.guard(source) === true && ports.saveWatermark?.(source, tokens) === true;
            });
          } catch { return false; }
        },
      }),
      lookup(requestId) {
        if (!id(requestId)) return;
        const row = byId.get(requestId);
        if (row) return freeze(row as Source);
      },
      async register(raw) {
        try {
          const source = freeze(raw);
          return durable(() => {
            if (pending.get(source.sessionId)) return 'pending';
            if (used.get(source.requestId, source.attemptId) || proof.guard(source) !== true) return 'unknown';
            if (insert.run(...values(source)).changes !== 1) throw new Error('分叉登记未生效');
            return 'registered';
          });
        } catch { return 'unknown'; }
      },
      async reconcile(sessionId, attempted) {
        try {
          if (!id(sessionId)) return 'unknown';
          const hint = attempted === undefined ? undefined : freeze(attempted.source);
          if (hint && hint.sessionId !== sessionId) return 'unknown';
          return durable(() => {
            const row = hint ? byId.get(hint.requestId) : pending.get(sessionId);
            if (!row) return 'unknown';
            const source = freeze(row as Source);
            if (source.sessionId !== sessionId || (hint && !same(source, hint))) return 'unknown';
            if (row.state === 'committed' || row.state === 'aborted') return row.state;
            if (row.state !== 'pending') return 'unknown';
            const result = verdict(proof, source);
            if (result === 'unknown') return result;
            if (finish.run(result, ...values(source)).changes !== 1) throw new Error('分叉对账未生效');
            // 仅 S1 的恢复扫描可以解占，但不能领取旧请求的成功。
            return hint ? result : 'unknown';
          });
        } catch { return 'unknown'; }
      },
    };
  } catch { return 'restricted'; }
}
