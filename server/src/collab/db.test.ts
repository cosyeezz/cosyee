import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CollabDb } from './db.js';

describe('CollabDb 跨机顺序与提前取消', () => {
  let db: CollabDb;
  beforeEach(() => { db = new CollabDb(':memory:'); });
  afterEach(() => { db.close(); });

  it('时钟回拨时仍按入箱先后取未处理来信，跨页不漏不重', () => {
    const ids = Array.from({ length: 130 }, (_, i) => `mail-${i}`);
    for (const [i, id] of ids.entries()) {
      db.insertMailIn({ id, peer: 'win-a', type: 'task.new', task_id: id, turn: 1, payload: '{}', received_at: 1000 - i });
    }
    expect(Array.from(db.pendingMailIn(), row => row.id)).toEqual(ids);
  });

  it('首轮确定归属时只收拢已回执的取消，未回执的留给对应来信', () => {
    for (const turn of [2, 3]) db.recordEarlyCancel('win-a', 'task', turn, 1);
    db.recordEarlyCancel('other', 'task', 4, 1);
    db.markEarlyCancelReplied('win-a', 'task', 2);
    db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: null, state: 'queued', created_at: 1, updated_at: 1 });
    db.bindEarlyCancels('win-a', 'task', 2);
    expect(db.listTurns('task').map(t => [t.turn, t.state])).toEqual([[2, 'cancelled']]);
    expect(db.earlyCancel('win-a', 'task', 2)).toBeNull();
    expect(db.earlyCancel('win-a', 'task', 3)).toBe('pending');
    expect(db.earlyCancel('other', 'task', 4)).toBeNull();
  });

  it('首轮提前取消后，首个执行轮已写库再重放仍负责新建会话，后一轮不新建', () => {
    db.insertTask({ task_id: 'task', role: 'in', peer: 'win-a', session_id: 'sid', origin: null, state: 'queued', created_at: 1, updated_at: 1 });
    db.upsertTurn({ task_id: 'task', turn: 1, state: 'cancelled', updated_at: 1 });
    db.upsertTurn({ task_id: 'task', turn: 2, msg_id: 'm2', state: 'queued', updated_at: 1 });
    expect(db.startsAfterEarlyCancel('task', 2)).toBe(true);
    expect(db.startsAfterEarlyCancel('task', 3)).toBe(false);
  });
});
