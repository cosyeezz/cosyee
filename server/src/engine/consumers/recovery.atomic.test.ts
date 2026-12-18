import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { EngineMessage } from '@cosyee/shared';
import { fixture } from '../runtime/fake-adapter.js';
import { MainSessions } from './main.js';
import { Recovery } from './recovery.js';
import { StopStore } from './stops.js';

const file = () => join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

it.each(['unqueue', 'sendNow'])('恢复批次等待开轮时 %s 不能抢走第二条 q2，整批只交付一次', async operation => {
  const database = file();
  const old = fixture(true, { database });
  try {
    const s = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('first'));
    for (const id of ['q1', 'q2']) expect(await s.send(msg(id))).toEqual({ state: 'queued' });
  } finally { await old.dispose(); old.release('hold'); }

  const f = fixture(true, { database });
  const { registry } = f;
  const { store } = registry;
  const stops = new StopStore(store);
  const mains = new MainSessions(registry, undefined, stops);
  const scheduled: (() => Promise<void>)[] = [];
  const recovery = new Recovery({
    store, stops, markUnread: vi.fn(), canResume: () => true,
    async resume(id) { await mains.resume(id); return registry.session(id); },
    schedule(_id, _delay, run) { scheduled.push(run); return () => {}; },
  });
  try {
    const session = await registry.session('s');
    const { driver } = await registry.placement.driver(session.record.account);
    const start = driver.start;
    let deliver!: () => Promise<void>;
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      // 接收整批后延迟开轮，控制命令在 pending.batch 仍有效时进入。
      return { ...live, async prompt(turn) { deliver = () => live.prompt(turn); } };
    };
    recovery.start();
    expect(scheduled).toHaveLength(1);
    await scheduled[0]();
    expect(session.busy).toBe(true);
    expect(session.state().turn).toBeNull();
    const pending = store.pending('s');
    expect(pending.map(q => q.messageId)).toEqual(['q1', 'q2']);
    if (operation === 'unqueue') expect(await session.unqueue('q2')).toBe(false);
    else await expect(session.sendNow('q2')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(session.state().queue).toEqual(pending);
    expect(store.pending('s')).toEqual(pending);
    expect(f.requests).toHaveLength(0);

    await deliver();
    await nextTurn();
    expect(f.requests).toMatchObject([{ messages: [
      { source: 'system' }, { messageId: 'q1' }, { messageId: 'q2' },
    ] }]);
    expect(session.state().queue).toEqual([]);
    expect(store.pending('s')).toEqual([]);
    expect((await session.history({ turns: 'all' })).entries).toMatchObject([
      { uuid: 'first' }, { source: 'system', uuid: expect.any(String) }, { uuid: 'q1' }, { uuid: 'q2' },
    ]);
    for (const id of ['q1', 'q2']) expect(await session.send(msg(id))).toEqual({ state: 'duplicate' });
  } finally { await recovery.dispose(); await mains.dispose(); await f.dispose(); }
});

async function leaveTwoRequests(database: string) {
  const f = fixture(true, { database });
  try {
    const s = await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    // 同一轮驱动可以并存多条待答。用正常 request 事件建立快照，不直接写库。
    driver.start = (spec, emit) => start(spec, event => {
      if (event.kind !== 'request') return emit(event);
      emit({ kind: 'request', data: { kind: 'question', requestId: 'A', at: 1,
        questions: [{ question: '继续吗？', options: [] }] } });
      emit({ kind: 'request', data: { ...event.data, requestId: 'B' } });
    });
    f.script([{ kind: 'plan', plan: '计划 B' }]);
    await s.send(msg('first'));
    expect(s.state().requests.map(r => r.requestId)).toEqual(['A', 'B']);
  } finally { await f.dispose(); }
}

it.each(['批准 B', '普通消息仿冒 reply-B 和 meta'])('冷启动同时保留 A、B，%s 时逐个确认关闭原因', async action => {
  const database = file();
  await leaveTwoRequests(database);
  const f = fixture(true, { database });
  const approved = vi.fn();
  const closed: unknown[] = [];
  const mains = new MainSessions(f.registry, () => ({
    onApproved: approved,
    onEvent(event) { if (event.kind === 'request.closed') closed.push(event.data); },
  }));
  try {
    const main = await mains.resume('s');
    await nextTurn();
    expect(main.cards.list()).toMatchObject([
      { kind: 'question', id: 'A', stale: true }, { kind: 'plan', id: 'B', stale: true },
    ]);
    const approve = action === '批准 B';
    if (approve) expect(await main.cards.reply('B', { kind: 'approve' })).toEqual({ ok: true });
    else expect(await main.send({ ...msg('reply-B'), meta: { requestId: 'B' } })).toMatchObject({ state: 'started' });
    await nextTurn();
    expect(await main.cards.reply('B', { kind: 'approve' })).toEqual({ ok: false, reason: 'stale' });
    expect(closed).toEqual([
      { requestId: 'A', reason: 'cancelled' }, { requestId: 'B', reason: approve ? 'answered' : 'cancelled' },
    ]);
    expect(approved.mock.calls).toEqual(approve ? [['B', false]] : []);
    expect(f.requests).toMatchObject([{ messages: [
      { messageId: 'reply-B', content: [{ type: 'text', text: approve ? '批准计划' : 'reply-B' }] },
    ] }]);
    expect(main.session.state().requests).toEqual([]);
    expect(main.state.requests).toEqual([]);
    expect(main.cards.list()).toEqual([]);
    expect(f.registry.store.get('s')?.requests).toEqual([]);
    expect(f.registry.store.pending('s')).toEqual([]);
    expect([...f.registry.store.inflight()]).toEqual([]);
  } finally { await mains.dispose(); await f.dispose(); }
});

it.each(['new-1', 'reply-B'])('实际受理 %s 后回滚，关库重开保留两张旧卡，只续后续成功开轮一次', async id => {
  const database = file();
  await leaveTwoRequests(database);
  const approved = vi.fn();
  const closed: unknown[] = [];
  const f = fixture(true, { database });
  const mains = new MainSessions(f.registry, () => ({
    onApproved: approved,
    onEvent(e) { if (e.kind === 'request.closed') closed.push(e.data); },
  }));
  const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(database);
  const original = f.registry.store.get('s')?.requests;
  const previous = [...f.registry.store.inflight()];
  try {
    const main = await mains.resume('s');
    await nextTurn();
    const cards = main.cards.list();
    db.exec(`CREATE TRIGGER reject_clear BEFORE UPDATE OF data ON sessions
      WHEN OLD.id='s' AND json_array_length(OLD.data,'$.requests') > 0
        AND json_array_length(NEW.data,'$.requests') = 0
      BEGIN SELECT RAISE(ABORT,'私密账号和路径'); END;`);
    if (id === 'reply-B') {
      expect(await main.cards.reply('B', { kind: 'approve' })).toEqual({ ok: false, reason: 'invalid' });
    } else expect(await main.send(msg(id))).toMatchObject({ state: 'started' });
    await nextTurn();
    expect(main.state.error).toMatchObject({ code: 'INTERNAL' });
    expect(main.state.error?.message).not.toContain('私密');
    expect(main.cards.list()).toEqual(cards);
    expect(main.state.requests).toEqual(main.session.state().requests);
    expect(closed).toEqual([]);
    expect(approved).not.toHaveBeenCalled();
    expect(f.requests).toMatchObject([{ messages: [{ messageId: id }] }]);
    db.exec('DROP TRIGGER reject_clear');
  } finally { db.close(); await mains.dispose(); await f.dispose(); }

  let newTurn: string | undefined;
  for (const phase of ['回滚后', '新轮停机后', '续接完成后']) {
    const next = fixture(true, { database });
    const { registry } = next;
    const { store } = registry;
    const stops = new StopStore(store);
    const sessions = new MainSessions(registry, undefined, stops);
    const jobs: (() => Promise<void>)[] = [];
    const recovery = new Recovery({
      store, stops, markUnread: vi.fn(), canResume: () => true,
      async resume(key) { await sessions.resume(key); return registry.session(key); },
      schedule(_key, _delay, run) { jobs.push(run); return () => {}; },
    });
    try {
      const main = await sessions.resume('s');
      await nextTurn();
      recovery.start();
      expect(store.pending('s')).toEqual([]);
      expect(await main.send(msg(id))).toEqual({ state: 'duplicate' });
      expect(jobs).toHaveLength(phase === '新轮停机后' ? 1 : 0);
      if (phase === '回滚后') {
        expect(store.get('s')?.requests).toEqual(original);
        expect([...store.inflight()]).toEqual(previous);
        expect(main.cards.list().map(c => c.id)).toEqual(['A', 'B']);
        next.script([{ kind: 'gate', id: 'hold' }]);
        const result = await main.send(msg('new-2'));
        newTurn = result.turnId;
        expect(result.state).toBe('started');
        expect(store.get('s')?.requests).toEqual([]);
        expect(next.requests).toMatchObject([{ messages: [{ messageId: 'new-2' }] }]);
      } else if (phase === '新轮停机后') {
        expect([...store.inflight()]).toEqual([{ sessionId: 's', turnId: newTurn, tool: false }]);
        await jobs[0]();
        expect(next.requests).toMatchObject([{ messages: [{ source: 'system' }] }]);
        expect([...store.inflight()]).toEqual([]);
      } else {
        expect(next.requests).toEqual([]);
        expect([...store.inflight()]).toEqual([]);
        expect((await main.session.history({ turns: 'all' })).entries).toMatchObject([
          { uuid: 'first' }, { uuid: 'new-2' }, { source: 'system' },
        ]);
      }
    } finally { await recovery.dispose(); await sessions.dispose(); await next.dispose(); next.release('hold'); }
  }
});
