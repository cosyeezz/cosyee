import type { Store } from '../runtime/store.js';

type Fact = { sessionId: string; turnId: string; nativeToolId: string; ordinal: number };
type Render = (fact: Readonly<Fact>) => string | undefined;
type Result = {
  result(turnId: string, id: string, error: boolean): { milestone: number; text: string } | undefined;
  commit(turnId: string, milestone: unknown): boolean;
  ack(turnId: string, milestone: unknown): boolean;
};
const installed = new WeakMap<Store, (session: string, live: (turn: string) => boolean) => Result>();
const pipes = new WeakMap<object, Result>();
const valid = (s: unknown): s is string => typeof s === 'string' && !!s.trim();

// operations 已有 (s,kind,id) 主键和会话删除清理。只保存原生编号和计数，不保存工具正文。
export function installPiReminder(store: Store, render: Render) {
  installed.set(store, store.attach(db => {
    // 已结束回合由 inflight 拒绝，去重记录只需保留当前回合。
    const last = db.prepare(`SELECT step FROM operations WHERE s=? AND kind='pi.reminder' AND id=''`);
    const clear = db.prepare(`DELETE FROM operations WHERE s=? AND kind='pi.reminder' AND id<>''`);
    const insert = db.prepare(`INSERT INTO operations(s,kind,id,step,data,at)
      VALUES(?,'pi.reminder',?,'executed','',?) ON CONFLICT(s,kind,id) DO NOTHING`);
    const bump = db.prepare(`INSERT INTO operations(s,kind,id,step,data,at)
      VALUES(?,'pi.reminder','',?,'1',?) ON CONFLICT(s,kind,id) DO UPDATE SET
      data=CAST(operations.data AS INTEGER)+1,step=excluded.step,at=excluded.at RETURNING data`);
    // 只保留一个待发水位；旧回包不能确认较新的里程碑。
    const defer = db.prepare(`INSERT OR REPLACE INTO operations VALUES(?,'pi.pending','','due',?,?)`);
    const pending = db.prepare(`SELECT step,data FROM operations WHERE s=? AND kind='pi.pending' AND id=''`);
    const commit = db.prepare(`UPDATE operations SET step='delivered' WHERE s=? AND kind='pi.pending' AND id='' AND step='due' AND data=?`);
    const take = db.prepare(`DELETE FROM operations WHERE s=? AND kind='pi.pending' AND id='' AND step='delivered' AND data=?`);
    return (sessionId: string, live: (turn: string) => boolean): Result => {
      function result(turnId: string, nativeToolId: string, error: boolean) {
        if (!valid(turnId) || !valid(nativeToolId) || typeof error !== 'boolean' || !live(turnId)) return;
        const due = store.transaction(() => {
          if (!store.hasInflight(sessionId, turnId)) return;
          const now = Date.now();
          if (last.get(sessionId)?.step !== turnId) clear.run(sessionId);
          if (!insert.run(sessionId, nativeToolId, now).changes) return;
          const ordinal = Number(bump.get(sessionId, turnId, now)!.data);
          if (ordinal % 20 === 0) defer.run(sessionId, String(ordinal), now);
          if (error || ordinal < 20) return;
          const row = pending.get(sessionId);
          if (row?.step === 'delivered') take.run(sessionId, row.data);
          else if (row) return { ordinal, milestone: Number(row.data) };
        });
        if (!due) return;
        const text = render({ sessionId, turnId, nativeToolId, ordinal: due.ordinal });
        if (text?.trim()) return { milestone: due.milestone, text };
      }
      const transition = (statement: typeof take) => (turnId: string, milestone: unknown) =>
        typeof milestone === 'number' && Number.isSafeInteger(milestone) && milestone > 0 && live(turnId)
        && store.hasInflight(sessionId, turnId) && !!statement.run(sessionId, String(milestone)).changes;
      return { result, commit: transition(commit), ack: transition(take) };
    };
  }));
}

// 只绑定本次启动的内存对象，不序列化到远端，也不向工具暴露 Store。
export function bindPiReminder(spec: object, store: Store, sessionId: string, live: (turn: string) => boolean) {
  const factory = installed.get(store);
  if (factory && valid(sessionId)) pipes.set(spec, factory(sessionId, live));
}
export function connectPiReminder(spec: object, bridge: object) {
  const result = pipes.get(spec);
  if (result) pipes.set(bridge, result);
}
export function piPipe(bridge: object) { return pipes.get(bridge); }
