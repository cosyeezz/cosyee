import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { applyEngineEvent, type EngineEvent, type EngineMessage } from '@cosyee/shared';
import type { DriverEvent } from '../contract.js';
import { MainSessions } from '../consumers/main.js';
import { Recovery } from '../consumers/recovery.js';
import { StopStore } from '../consumers/stops.js';
import { fixture } from './fake-adapter.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });
const answer = { kind: 'answer' as const, answers: { a: '是' } };
const rejectCommit = `
  CREATE TABLE parents(id INTEGER PRIMARY KEY);
  CREATE TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
  CREATE TRIGGER reject_commit AFTER INSERT ON frames
  WHEN NEW.s='s' BEGIN INSERT INTO children VALUES(1); END;
`;
const rejectRequests = `
  CREATE TRIGGER reject_requests BEFORE UPDATE OF data ON sessions
  WHEN OLD.id='s' AND json_extract(NEW.data,'$.requests') <> json_extract(OLD.data,'$.requests')
  BEGIN SELECT RAISE(ABORT,'SQL 私密账号 C:/private/work'); END;
`;

async function coldPlan() {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const old = fixture(true, { database });
  try {
    const session = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'plan', plan: '旧计划' }]);
    await session.send(msg('first'));
  } finally { await old.dispose(); }
  return database;
}

type Port = {
  emit: (e: DriverEvent) => void;
  ask: (id: string, at: number) => void;
  finish: (id: string, reason: string) => void;
  exit: (reason?: 'closed' | 'crashed') => void;
  reply?: (id: string) => Promise<{ ok: boolean; reason?: string }>;
};

async function setup(active = false, onNext?: (port: Port) => void, onFirst?: (port: Port) => void) {
  const database = await coldPlan();
  const db = new DatabaseSync(database);
  const events: EngineEvent[] = [];
  const observed: EngineEvent[] = [];
  const f = fixture(true, { database, onEvent(_, event) { events.push(event); } });
  const mains = new MainSessions(f.registry, () => ({ onEvent: event => observed.push(event) }));
  const main = await mains.resume('s');
  const s = await f.registry.session('s');
  const initial = s.state();
  const plan = initial.requests[0].requestId;
  const prior = [...s.store.inflight()];
  const replies: [number, string][] = [];
  const ports: Port[] = [];
  const { driver } = await f.registry.placement.driver(s.record.account);
  const start = driver.start;
  driver.start = async (spec, emit) => {
    const live = await start(spec, emit);
    const index = ports.length;
    const owned = new Set<string>();
    const port: Port = {
      emit,
      ask(requestId, at) {
        owned.add(requestId);
        emit({ kind: 'request', data: { kind: 'question', requestId, at, questions: [] } });
      },
      finish(requestId, reason) {
        owned.delete(requestId);
        emit({ kind: 'request.closed', data: { requestId, reason } });
      },
      exit(reason = 'crashed') { owned.clear(); emit({ kind: 'exit', data: { reason } }); },
    };
    ports.push(port);
    if (!index) {
      emit({ kind: 'background', data: { tasks: [{ taskId: 'old', state: 'running' }] } });
      port.ask('live', 1);
      onFirst?.(port);
    } else if (index === 1) onNext?.(port);
    return {
      ...live,
      // 首代可延迟中断回报，测试控制 request.closed、turn.end 与 exit 的先后。
      async interrupt() { if (index) await live.interrupt(); },
      async reply(id) {
        replies.push([index, id]);
        if (!owned.has(id)) return { ok: false, reason: 'stale' };
        if (port.reply) return port.reply(id);
        port.finish(id, 'answered');
        return { ok: true };
      },
    };
  };
  const read = () => {
    const row = db.prepare("SELECT data FROM sessions WHERE id='s'").get()!;
    return JSON.parse(String(row.data)).requests;
  };
  const closed = () => events.flatMap(e => e.kind === 'request.closed' ? [e.data] : []);
  const check = async () => {
    await nextTurn();
    const state = s.state();
    expect(s.record.requests).toEqual(state.requests);
    expect(read()).toEqual(state.requests);
    expect(main.state.requests).toEqual(state.requests);
    expect(main.state.background).toEqual(state.background);
    expect(main.cards.list()).toEqual(state.requests.map(({ requestId, ...r }) => ({ id: requestId, ...r })));
    const replay: EngineEvent[] = [];
    const after = { epoch: s.stream.epoch, seq: 0 };
    for await (const e of s.events(after)) {
      replay.push(e);
      if (e.seq === s.stream.seq) break;
    }
    expect(replay).toEqual(events);
    expect(observed.filter(e => e.kind !== 'snapshot')).toEqual(events);
    expect(replay.reduce(applyEngineEvent, initial).requests).toEqual(state.requests);
    expect(s.store.pending('s')).toEqual([]);
  };
  const dispose = async () => {
    db.close();
    await mains.dispose();
    await f.dispose();
    f.release('failed');
    f.release('next');
  };
  try {
    await nextTurn();
    db.exec(rejectCommit);
    if (active) f.script([{ kind: 'gate', id: 'failed' }]);
    const first = await main.send(msg('new-1'));
    expect(first.state).toBe('started');
    await check();
    expect(s.current.error).toMatchObject({ code: 'INTERNAL' });
    expect(s.current.requests.slice(0, 2)).toMatchObject([{ requestId: plan, stale: true }, { requestId: 'live', at: 1 }]);
    expect(s.current.requests[1].stale).toBeFalsy();
    expect(s.store.hasTurn('s', first.turnId!)).toBe(false);
    expect([...s.store.inflight()]).toEqual(prior);
    expect(closed()).toEqual([]);
    return { database, db, f, s, main, old: ports[0], ports, plan, prior, events, replies, closed, check, dispose };
  } catch (error) { await dispose(); throw error; }
}

const end = { kind: 'turn.end', data: { outcome: 'interrupted' } } as const;
const done = { kind: 'background', data: { tasks: [{ taskId: 'old', state: 'done' }] } } satisfies DriverEvent;

it.each(['先结束再崩溃', '直接崩溃', '正常退出', '主动关闭'])('%s 后旧驱动的 live 不能交给新实例', async order => {
  const x = await setup(order !== '先结束再崩溃');
  const { old, s, main, f, db, events, plan, replies, closed, check } = x;
  try {
    if (order === '主动关闭') await s.close();
    else old.exit(order === '正常退出' ? 'closed' : 'crashed');
    old.emit(end);
    old.finish(plan, 'cancelled');
    await check();
    expect(s.owns(s.record.account)).toBe(false);
    expect(s.current.status).toBe('exited');
    expect(s.current.background).toEqual([]);
    expect.soft(s.current.requests).toMatchObject([{ requestId: plan, stale: true }, { requestId: 'live', stale: true }]);
    expect.soft(events.flatMap(e => e.kind === 'request' && e.data.stale ? [e.data.requestId] : [])).toEqual(['live']);
    expect(closed()).toEqual([]);
    expect([...s.store.inflight()]).toEqual(x.prior);
    db.exec('DROP TRIGGER reject_commit');
    f.script([{ kind: 'gate', id: 'next' }]);
    const next = await main.send(msg('new-2'));
    expect(next.state).toBe('started');
    await check();
    expect.soft(closed()).toEqual([plan, 'live'].map(requestId => ({ requestId, reason: 'cancelled' })));
    expect.soft(main.cards.list()).toEqual([]);
    expect.soft(s.current.requests).toEqual([]);
    expect(await main.cards.reply('live', answer)).toEqual({ ok: false, reason: 'stale' });
    expect.soft(replies).toEqual([]);
    expect(await main.send(msg('new-1'))).toEqual({ state: 'duplicate' });
    expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['new-1', 'new-2']);
    expect(s.store.hasInflight('s', next.turnId!)).toBe(true);
  } finally { await x.dispose(); }
});

it.each(['answered', 'closed', 'interrupted', 'cancelled'])('故障轮结束前原驱动确认 %s，只收口原待答', async reason => {
  const x = await setup(true);
  const { old, main, db, plan, closed, check, s } = x;
  try {
    old.finish(plan, reason);
    old.finish('unknown', reason);
    expect(closed()).toEqual([]);
    old.finish('live', reason);
    old.finish('live', 'closed');
    await check();
    expect(closed()).toEqual([{ requestId: 'live', reason }]);
    expect(main.cards.list()).toMatchObject([{ id: plan, stale: true }]);
    old.emit(end);
    db.exec('DROP TRIGGER reject_commit');
    await expect(main.send(msg('new-2'))).rejects.toMatchObject({ code: 'CONFLICT' });
    old.emit(done);
    await check();
    expect(s.current.background).toEqual(done.data.tasks);
    expect(await main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    await check();
    expect(closed()).toEqual([{ requestId: 'live', reason }, { requestId: plan, reason: 'cancelled' }]);
  } finally { await x.dispose(); }
});

it('已结束的孤儿轮不能凭一次 cancelled 撤卡，原驱动可正常应答且只答一次', async () => {
  const x = await setup();
  const { old, replies, main, db, closed, check, plan } = x;
  try {
    old.emit({ kind: 'request.closed', data: { requestId: 'live', reason: 'cancelled' } });
    old.emit(done);
    db.exec('DROP TRIGGER reject_commit');
    await expect(main.send(msg('new-2'))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(closed()).toEqual([]);
    expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
    await check();
    expect(replies).toEqual([[0, 'live']]);
    expect(closed()).toEqual([{ requestId: 'live', reason: 'answered' }]);
    old.exit();
    await check();
    expect(main.cards.list()).toMatchObject([{ id: plan, stale: true }]);
    expect(await main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    expect(closed()).toHaveLength(2);
  } finally { await x.dispose(); }
});

it('先有明确答复事件再退出，迟到的 reply 结果不重关也不复活', async () => {
  const x = await setup();
  const { old, closed, main, check, plan } = x;
  try {
    let atReply: ReturnType<typeof closed> | undefined;
    old.reply = async id => {
      old.finish(id, 'answered');
      atReply = closed();
      old.exit();
      return { ok: true };
    };
    expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
    expect(atReply).toEqual([{ requestId: 'live', reason: 'answered' }]);
    await check();
    expect(main.cards.list()).toMatchObject([{ id: plan, stale: true }]);
    expect(closed()).toEqual([{ requestId: 'live', reason: 'answered' }]);
  } finally { await x.dispose(); }
});

it('旧驱动确认 live 已失效，不能让它永久阻塞新一轮', async () => {
  const x = await setup();
  const { old, main, db, check, closed } = x;
  try {
    old.finish('live', 'cancelled');
    old.emit(done);
    await check();
    expect(closed()).toEqual([]);
    expect(await main.cards.reply('live', answer)).toEqual({ ok: false, reason: 'stale' });
    await check();
    expect(closed()).toEqual([{ requestId: 'live', reason: 'cancelled' }]);
    db.exec('DROP TRIGGER reject_commit');
    expect(await main.send(msg('new-2'))).toMatchObject({ state: 'started' });
  } finally { await x.dispose(); }
});

it('退出后直接答旧 live 走新消息，不把旧编号转交新驱动', async () => {
  const x = await setup();
  const { old, main, f, db, check, replies, plan, closed } = x;
  try {
    old.exit();
    db.exec('DROP TRIGGER reject_commit');
    await check();
    expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
    await check();
    expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['new-1', 'reply-live']);
    expect(replies).toEqual([]);
    expect(closed()).toEqual([{ requestId: plan, reason: 'cancelled' }, { requestId: 'live', reason: 'answered' }]);
    expect(await main.cards.reply('live', answer)).toEqual({ ok: false, reason: 'stale' });
  } finally { await x.dispose(); }
});

it('孤儿轮同号提问和撤卡不能冒领原待答，迟到旧帧也不能撤掉下一代同号卡', async () => {
  const x = await setup(true);
  const { old, main, s, db, check, plan, f, ports, replies, closed } = x;
  try {
    for (const id of ['live', plan, 'orphan']) {
      old.ask(id, 2);
      old.finish(id, 'answered');
    }
    await check();
    expect(s.current.requests).toMatchObject([{ requestId: plan, stale: true }, { requestId: 'live', at: 1 }]);
    expect(closed()).toEqual([]);
    old.exit();
    db.exec('DROP TRIGGER reject_commit');
    f.script([{ kind: 'gate', id: 'next' }]);
    await main.send(msg('new-2'));
    ports[1].ask('live', 3);
    old.finish('live', 'closed');
    old.ask('live', 4);
    old.emit(end);
    old.exit();
    await check();
    expect(closed()).toEqual([plan, 'live'].map(requestId => ({ requestId, reason: 'cancelled' })));
    expect(main.cards.list()).toMatchObject([{ id: 'live', at: 3 }]);
    expect(s.current.requests[0].stale).toBeFalsy();
    expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
    expect(replies).toEqual([[1, 'live']]);
    await check();
    expect(closed().at(-1)).toEqual({ requestId: 'live', reason: 'answered' });
    expect(closed()).toHaveLength(3);
  } finally { await x.dispose(); }
});

it.each(['退出', '已答', '关闭'])('%s 时请求快照不可写，保持一致并在修复后先补存', async mode => {
  const x = await setup(true);
  const { db, main, s, old, replies, events, closed, check, f, plan } = x;
  try {
    db.exec('DROP TRIGGER reject_commit;' + rejectRequests);
    const before = s.state().requests;
    const cursor = events.length;
    if (mode === '已答') {
      old.finish('live', 'answered');
      old.finish('live', 'cancelled');
    }
    if (mode === '关闭') await s.close();
    else old.exit();
    await check();
    const errors = events.slice(cursor).flatMap(e => e.kind === 'status' && e.data.error ? [e.data.error] : []);
    expect(errors).toContainEqual(expect.objectContaining({ code: 'INTERNAL', message: expect.stringContaining('待答') }));
    expect(JSON.stringify(events.slice(cursor))).not.toMatch(/SQL|私密|private|new-1/i);
    expect(s.current.status).toBe('exited');
    expect(s.current.requests).toEqual(before);
    expect(closed()).toEqual([]);
    expect(s.owns(s.record.account)).toBe(false);
    await expect(main.send(msg('new-2'))).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(await main.cards.reply('live', answer)).toEqual({ ok: false, reason: 'invalid' });
    expect(f.requests).toHaveLength(1);
    expect(x.ports).toHaveLength(1);
    expect(s.store.seen('s', 'new-2')).toBe(false);
    expect([...s.store.inflight()]).toEqual(x.prior);
    await check();
    db.exec('DROP TRIGGER reject_requests');
    if (mode === '关闭') {
      expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
    } else {
      expect(await main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    }
    await check();
    expect(replies).toEqual([]);
    expect(closed()).toEqual(mode === '已答'
      ? [{ requestId: 'live', reason: 'answered' }, { requestId: plan, reason: 'cancelled' }]
      : [{ requestId: plan, reason: 'cancelled' }, { requestId: 'live', reason: mode === '关闭' ? 'answered' : 'cancelled' }]);
    expect(main.cards.list()).toEqual([]);
    expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['new-1', mode === '关闭' ? 'reply-live' : 'new-2']);
  } finally { await x.dispose(); }
});

it('再一次 COMMIT 失败不提前撤掉任一旧卡，第三轮成功才关闭一次', async () => {
  const x = await setup();
  const { old, s, main, db, check, plan, f, closed } = x;
  try {
    old.exit();
    await main.send(msg('new-2'));
    await check();
    expect(s.current.requests).toMatchObject([{ requestId: plan, stale: true }, { requestId: 'live', stale: true }]);
    expect([...s.store.inflight()]).toEqual(x.prior);
    expect(closed()).toEqual([]);
    db.exec('DROP TRIGGER reject_commit');
    await main.send(msg('new-3'));
    await check();
    expect(main.cards.list()).toEqual([]);
    expect(closed()).toEqual([plan, 'live'].map(requestId => ({ requestId, reason: 'cancelled' })));
    expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['new-1', 'new-2', 'new-3']);
  } finally { await x.dispose(); }
});

it.each(['可写', '退出持续拒写'])('关库时%s，重开待答阻断旧续接，成功后只续 new-2 一次', async mode => {
  const x = await setup(true);
  try {
    x.db.exec('DROP TRIGGER reject_commit');
    if (mode === '退出持续拒写') x.db.exec(rejectRequests);
  } finally { await x.dispose(); }

  let turnId: string | undefined;
  for (const phase of ['故障后', '新轮后', '续接后']) {
    const f = fixture(true, { database: x.database });
    const { registry } = f;
    const { store } = registry;
    const stops = new StopStore(store);
    const mains = new MainSessions(registry, undefined, stops);
    const jobs: (() => Promise<void>)[] = [];
    const recovery = new Recovery({
      store, stops, canResume: () => true, markUnread: vi.fn(),
      async resume(id) { await mains.resume(id); return registry.session(id); },
      schedule(_key, _delay, run) { jobs.push(run); return () => {}; },
    });
    try {
      const main = await mains.resume('s');
      await nextTurn();
      recovery.start();
      expect(jobs).toHaveLength(phase === '新轮后' ? 1 : 0);
      expect(await main.send(msg('new-1'))).toEqual({ state: 'duplicate' });
      if (phase === '故障后') {
        expect([...store.inflight()]).toEqual(x.prior);
        expect(main.cards.list()).toMatchObject([{ id: x.plan, stale: true }, { id: 'live', stale: true }]);
        expect(!!store.get('s')!.requests![1].stale).toBe(mode === '可写');
        if (mode === '退出持续拒写') {
          const db = new DatabaseSync(x.database);
          try { db.exec('DROP TRIGGER reject_requests'); } finally { db.close(); }
        }
        f.script([{ kind: 'gate', id: 'next' }]);
        const result = await main.send(msg('new-2'));
        expect(result.state).toBe('started');
        turnId = result.turnId;
        expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['new-2']);
      } else if (phase === '新轮后') {
        expect([...store.inflight()]).toEqual([{ sessionId: 's', turnId, tool: false }]);
        await jobs[0]();
        expect(f.requests).toMatchObject([{ messages: [{ source: 'system' }] }]);
        expect([...store.inflight()]).toEqual([]);
      } else {
        expect(f.requests).toEqual([]);
        expect([...store.inflight()]).toEqual([]);
        expect((await main.session.history({ turns: 'all' })).entries).toMatchObject([
          { uuid: 'first' }, { uuid: 'new-2' }, { source: 'system' },
        ]);
      }
      await nextTurn();
      expect(store.pending('s')).toEqual([]);
      expect(store.get('s')?.requests).toEqual([]);
      expect(main.cards.list()).toEqual([]);
    } finally { await recovery.dispose(); await mains.dispose(); await f.dispose(); f.release('next'); }
  }
});

it.each(['保留', '先关闭', '再次回滚'])('下一代启动时同号提问%s，不得在提交前覆盖旧记录', async mode => {
  const before: unknown[] = [];
  let queued: Promise<{ ok: boolean; reason?: string }> | undefined;
  const x = await setup(false, port => {
    port.finish(x.plan, 'closed');
    port.ask('live', 3);
    if (mode === '先关闭') port.finish('live', 'closed');
    before.push(x.s.state().requests, x.s.store.get('s')?.requests);
    queued = x.main.cards.reply('live', answer);
  });
  const { main, s, db, f, old, plan, closed, events, check, replies } = x;
  try {
    old.exit();
    await check();
    const stale = s.state().requests;
    if (mode !== '再次回滚') db.exec('DROP TRIGGER reject_commit');
    f.script([{ kind: 'gate', id: 'next' }]);
    const sending = main.send(msg('new-2'));
    expect(await sending).toMatchObject({ state: 'started' });
    expect(await queued).toEqual({ ok: false, reason: 'stale' });
    expect(replies).toEqual([]);
    expect(before).toEqual([stale, stale]);
    await check();
    if (mode === '再次回滚') {
      expect(s.current.requests).toEqual(stale);
      expect(closed()).toEqual([]);
      expect([...s.store.inflight()]).toEqual(x.prior);
      db.exec('DROP TRIGGER reject_commit');
      await main.send(msg('new-3'));
      await check();
    }
    expect(closed()).toEqual([plan, 'live'].map(requestId => ({ requestId, reason: 'cancelled' })));
    if (mode === '保留') {
      expect(main.cards.list()).toMatchObject([{ id: 'live', at: 3 }]);
      expect(events.findIndex(e => e.kind === 'request' && e.data.at === 3))
        .toBeGreaterThan(events.findIndex(e => e.kind === 'turn.start'));
      expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
      expect(replies).toEqual([[1, 'live']]);
      await check();
    }
    expect(main.cards.list()).toEqual([]);
  } finally { await x.dispose(); }
});

it('旧卡答复排在新投递后，不能答到下一代已开轮的同号请求', async () => {
  const x = await setup();
  const { main, s, f, db, old, replies } = x;
  try {
    old.exit();
    await x.check();
    db.exec('DROP TRIGGER reject_commit');
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      return { ...live, async prompt(prompt) { await live.prompt(prompt); x.ports[1].ask('live', 4); } };
    };
    f.script([{ kind: 'gate', id: 'next' }]);
    const sent = main.send(msg('new-2'));
    const reply = main.cards.reply('live', answer);
    await sent;
    expect(await reply).toEqual({ ok: false, reason: 'stale' });
    await x.check();
    expect(main.cards.list()).toMatchObject([{ id: 'live', at: 4 }]);
    expect(replies).toEqual([]);
  } finally { await x.dispose(); }
});

it('故障代复用 live 后旧答复不能发到孤儿请求，等退出标旧后才用新消息答复', async () => {
  const x = await setup(true);
  const { main, db, old, replies, closed } = x;
  try {
    old.ask('live', 2);
    old.emit(done);
    db.exec('DROP TRIGGER reject_commit');
    expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
    await x.check();
    expect(replies).toEqual([]);
    expect(x.f.requests.map(r => r.messages[0].messageId)).toEqual(['new-1', 'reply-live']);
    expect(closed()).toEqual([{ requestId: x.plan, reason: 'cancelled' }, { requestId: 'live', reason: 'answered' }]);
  } finally { await x.dispose(); }
});

it('旧答复只返回结果，不把 invalid 当作已答；已受理的结果落盘失败不能重答', async () => {
  const x = await setup();
  const { main, db, old, replies, s, closed } = x;
  try {
    old.reply = async () => ({ ok: false, reason: 'invalid' });
    expect(await main.cards.reply('live', answer)).toEqual({ ok: false, reason: 'invalid' });
    await x.check();
    expect(closed()).toEqual([]);
    expect(main.cards.list()).toHaveLength(2);
    db.exec(rejectRequests);
    old.reply = async () => ({ ok: true });
    expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
    await x.check();
    expect(s.current.status).toBe('idle');
    expect(s.current.error?.message).toContain('待答');
    expect(closed()).toEqual([]);
    expect(await main.cards.reply('live', answer)).toEqual({ ok: false, reason: 'invalid' });
    expect(replies).toHaveLength(2);
    old.finish('live', 'closed');
    db.exec('DROP TRIGGER reject_requests');
    expect(await main.cards.reply('live', answer)).toEqual({ ok: false, reason: 'stale' });
    expect(replies).toHaveLength(2);
    expect(closed()).toEqual([{ requestId: 'live', reason: 'answered' }]);
    await x.check();
  } finally { await x.dispose(); }
});

it('拒写解除后同句柄 close 可以补存，已退出无需重启驱动', async () => {
  const x = await setup();
  try {
    x.db.exec(rejectRequests);
    x.old.exit();
    expect(x.s.current.requests[1].stale).toBeFalsy();
    x.db.exec('DROP TRIGGER reject_requests');
    await x.s.close();
    await x.check();
    expect(x.s.current.requests[1].stale).toBe(true);
    expect(x.ports).toHaveLength(1);
    expect(x.closed()).toEqual([]);
  } finally { await x.dispose(); }
});

it('同一代一项已关闭、另一项仍可答，保留终态时间并且后台不能复活', async () => {
  const x = await setup(true, undefined, port => port.ask('other', 2));
  try {
    x.old.emit({ kind: 'request.closed', data: { requestId: 'live', reason: 'interrupted' }, ts: 123 });
    x.old.emit(end);
    x.old.emit(done);
    await x.check();
    expect(x.events.filter(e => e.kind === 'request.closed')).toMatchObject([
      { data: { requestId: 'live', reason: 'interrupted' }, ts: 123 },
    ]);
    expect(x.main.cards.list()).toMatchObject([{ id: x.plan, stale: true }, { id: 'other', at: 2 }]);
    expect(x.s.current.requests[1].stale).toBeFalsy();
    x.old.emit({ kind: 'background', data: { tasks: [{ taskId: 'old', state: 'running' }] } });
    expect(x.s.current.background).toEqual(done.data.tasks);
    expect(await x.main.cards.reply('other', answer)).toEqual({ ok: true });
    expect(x.replies).toEqual([[0, 'other']]);
    x.db.exec('DROP TRIGGER reject_commit');
    expect(await x.main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    await x.check();
    expect(x.closed()).toEqual([
      { requestId: 'live', reason: 'interrupted' }, { requestId: 'other', reason: 'answered' },
      { requestId: x.plan, reason: 'cancelled' },
    ]);
  } finally { await x.dispose(); }
});

it('旧驱动退场时标旧失败，不得绕过快照直接启动下一代', async () => {
  const x = await setup(true);
  try {
    x.old.ask('live', 2);
    x.old.emit(done);
    x.db.exec('DROP TRIGGER reject_commit;' + rejectRequests);
    await expect(x.main.send(msg('new-2'))).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(x.ports).toHaveLength(1);
    expect(x.closed()).toEqual([]);
    await x.check();
    x.db.exec('DROP TRIGGER reject_requests');
    await x.s.warm();
    expect(x.ports).toHaveLength(2);
    expect(x.s.current.requests[1].stale).toBe(true);
    expect(x.closed()).toEqual([]);
    expect(await x.main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    await x.check();
    expect(x.closed()).toHaveLength(2);
  } finally { await x.dispose(); }
});

it('写入已答快照被拒且原驱动仍在，收到结果后只补存一次，退出不得再写空变更', async () => {
  const x = await setup();
  try {
    const save = vi.spyOn(x.s.store, 'save');
    x.db.exec(rejectRequests);
    x.old.reply = async id => {
      x.old.finish(id, 'answered');
      return { ok: true };
    };
    expect(await x.main.cards.reply('live', answer)).toEqual({ ok: true });
    expect(save).toHaveBeenCalledTimes(1);
    expect(x.closed()).toEqual([]);
    x.db.exec('DROP TRIGGER reject_requests');
    x.old.exit('closed');
    await x.check();
    expect(x.closed()).toEqual([{ requestId: 'live', reason: 'answered' }]);
    await x.s.close();
    expect(save).toHaveBeenCalledTimes(2);
    expect(x.replies).toEqual([[0, 'live']]);
  } finally { await x.dispose(); }
});

it.each(['当前失效', '退出后失效', '退出后确认', '复用后失效'])('等待 reply 时%s，按已知归属保留终态', async mode => {
  const x = await setup();
  try {
    x.old.reply = async id => {
      if (mode === '复用后失效') x.old.ask(id, 2);
      else if (mode !== '当前失效') x.old.exit();
      if (mode === '退出后确认') return { ok: true };
      return { ok: false, reason: 'stale' };
    };
    const reply = await x.main.cards.reply('live', answer);
    await x.check();
    expect(reply.ok).toBe(mode === '退出后确认');
    expect(x.replies).toEqual([[0, 'live']]);
    if (mode === '当前失效' || mode === '退出后确认') {
      expect(x.closed()).toEqual([{ requestId: 'live', reason: mode === '当前失效' ? 'closed' : 'answered' }]);
      expect(x.main.cards.list()).toMatchObject([{ id: x.plan }]);
    } else {
      if (mode === '复用后失效') x.old.exit();
      await x.check();
      expect(x.closed()).toEqual([]);
      expect(x.main.cards.list()).toMatchObject([{ id: x.plan, stale: true }, { id: 'live', at: 1, stale: true }]);
    }
  } finally { await x.dispose(); }
});

it('退出保存时 record、流和 SQL 均不提前标旧，观察者重入也不能收到旧代事件', async () => {
  const x = await setup();
  const { s, old, events, check } = x;
  try {
    const before = s.state().requests;
    const inside: unknown[] = [];
    const save = s.store.save.bind(s.store);
    vi.spyOn(s.store, 'save').mockImplementationOnce(record => {
      inside.push(structuredClone([s.record.requests, s.current.requests, s.store.get('s')?.requests]));
      return save(record);
    });
    const visible: unknown[] = [];
    const notify = x.f.registry.options.onEvent!;
    x.f.registry.options.onEvent = (id, event) => {
      notify(id, event);
      if (event.kind === 'request' && event.data.stale) {
        visible.push([s.owns(s.record.account), s.current.status, s.store.get('s')?.requests, s.record.requests]);
        old.finish('live', 'closed');
        old.emit({ kind: 'background', data: { tasks: [{ taskId: 'old', state: 'running' }] } });
      }
    };
    old.exit();
    await check();
    const after = s.state().requests;
    expect(inside).toEqual([[before, before, before]]);
    expect(visible).toEqual([[false, 'exited', after, after]]);
    expect(events.filter(e => e.kind === 'closed')).toEqual([]);
    expect(x.closed()).toEqual([]);
    expect(after[1].stale).toBe(true);
  } finally { await x.dispose(); }
});

it.each([
  { mode: '自动 interrupted', direct: false }, { mode: '手动 cancelled', direct: false },
  { mode: '自动 interrupted', direct: true }, { mode: '手动 cancelled', direct: true },
  { mode: '未关 live', direct: false }, { mode: '结束后 cancelled', direct: false },
])('在线故障轮 %o', async ({ mode, direct }) => {
  const database = await coldPlan();
  const db = new DatabaseSync(database);
  const events: EngineEvent[] = [];
  const f = fixture(true, { database, onEvent(_, event) { events.push(event); } });
  const mains = new MainSessions(f.registry);
  try {
    const main = await mains.resume('s');
    const s = await f.registry.session('s');
    const initial = s.state();
    const plan = initial.requests[0].requestId;
    const prior = [...s.store.inflight()];
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    const trace: string[] = [];
    const replies: [number, string, boolean][] = [];
    const late = mode === '结束后 cancelled';
    const open = mode === '未关 live';
    let instances = 0;
    let cancel!: () => void;
    let drain!: () => void;
    driver.start = async (spec, emit) => {
      const index = instances++;
      const owned = new Set<string>();
      function forward(event: DriverEvent) {
        if (event.kind === 'request') owned.add(event.data.requestId);
        if (event.kind === 'request.closed') owned.delete(event.data.requestId);
        if (event.kind === 'exit') owned.clear();
        if (!index) {
          if (event.kind === 'request.closed') trace.push(event.data.reason);
          if (event.kind === 'turn.start' || event.kind === 'turn.end' || event.kind === 'exit') trace.push(event.kind);
        }
        emit(event);
      }
      const live = await start(spec, forward);
      const finish = (reason: string) => forward({ kind: 'request.closed', data: { requestId: 'live', reason } });
      if (!index) {
        forward({ kind: 'background', data: { tasks: [{ taskId: 'old', state: 'running' }] } });
        forward({ kind: 'request', data: { kind: 'question', requestId: 'live', at: 1, questions: [] } });
        cancel = () => finish('cancelled');
        drain = () => forward({ kind: 'background', data: { tasks: [] } });
      }
      return {
        ...live,
        async interrupt() {
          if (!index) {
            trace.push('interrupt');
            if (mode === '手动 cancelled') return; // 取消帧由驱动稍后送达，回合仍在门上。
            if (mode === '自动 interrupted') finish('interrupted');
          }
          await live.interrupt();
        },
        async reply(id) {
          replies.push([index, id, owned.has(id)]);
          if (!owned.has(id)) return { ok: false, reason: 'stale' };
          forward({ kind: 'request.closed', data: { requestId: id, reason: 'answered' } });
          return { ok: true };
        },
      };
    };
    const closed = () => events.flatMap(e => e.kind === 'request.closed' ? [e.data] : []);
    const consistent = async () => {
      await nextTurn();
      const requests = s.state().requests;
      const row = db.prepare("SELECT data FROM sessions WHERE id='s'").get()!;
      expect(JSON.parse(String(row.data)).requests).toEqual(requests);
      expect(s.record.requests).toEqual(requests);
      expect(main.state.requests).toEqual(requests);
      expect(main.cards.list()).toEqual(requests.map(({ requestId, ...r }) => ({ id: requestId, ...r })));
      const replay: EngineEvent[] = [];
      for await (const e of s.events({ epoch: s.stream.epoch, seq: 0 })) {
        replay.push(e);
        if (e.seq === s.stream.seq) break;
      }
      expect(replay).toEqual(events);
      expect(replay.reduce(applyEngineEvent, initial).requests).toEqual(requests);
    };
    db.exec(rejectCommit);
    if (!late) f.script([{ kind: 'gate', id: 'failed' }]);
    const first = await main.send(msg('new-1'));
    expect(first.state).toBe('started');
    await nextTurn();
    if (mode === '手动 cancelled') {
      expect(trace).toEqual(['turn.start', 'interrupt']);
      cancel();
      f.release('failed');
    } else if (late) cancel();
    await consistent();
    const reason = mode === '自动 interrupted' ? 'interrupted' : open ? 'answered' : 'cancelled';
    expect(trace).toEqual(late ? ['turn.start', 'turn.end', 'cancelled']
      : ['turn.start', 'interrupt', ...(open ? [] : [reason]), 'turn.end']);
    expect(s.current.error).toMatchObject({ code: 'INTERNAL' });
    expect(s.store.hasTurn('s', first.turnId!)).toBe(false);
    expect(s.store.pending('s')).toEqual([]);
    expect([...s.store.inflight()]).toEqual(prior);
    expect(s.current.background).toMatchObject([{ taskId: 'old', state: 'running' }]);
    if (!open && !late) {
      expect.soft(closed()).toEqual([{ requestId: 'live', reason }]);
      expect.soft(main.cards.list()).toMatchObject([{ id: plan, stale: true }]);
    }
    db.exec('DROP TRIGGER reject_commit');
    drain();
    expect(s.current.background).toEqual([]);
    if (open) await expect(main.send(msg('new-2'))).rejects.toMatchObject({ code: 'CONFLICT' });
    if (!direct) {
      const result = await main.cards.reply('live', answer);
      expect(result).toEqual(open ? { ok: true } : { ok: false, reason: 'stale' });
    }
    await consistent();
    expect.soft(replies).toEqual(open || late ? [[0, 'live', open]] : []);
    expect.soft(closed()).toEqual([{ requestId: 'live', reason }]);
    expect.soft(main.cards.list()).toMatchObject([{ id: plan, stale: true }]);
    expect(s.owns(s.record.account)).toBe(true);
    expect(trace).not.toContain('exit');
    expect(instances).toBe(1);
    expect([...s.store.inflight()]).toEqual(prior);
    f.script([{ kind: 'gate', id: 'next' }]);
    // 连续两次都走公开入口，只把待答冲突记入结果，其余异常原样抛出。
    const send = async () => {
      try { return (await main.send(msg('new-2'))).state; }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'CONFLICT') return error.code;
        throw error;
      }
    };
    expect([await send(), await send()]).toEqual(['started', 'duplicate']);
    await consistent();
    expect(instances).toBe(2);
    expect(trace.filter(item => item === 'exit')).toEqual(['exit']);
    expect(events.flatMap(e => e.kind === 'turn.start' ? e.data.messageIds : [])).toEqual(['new-2']);
    expect(s.store.hasInflight('s', s.current.turn!.turnId)).toBe(true);
    expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['new-1', 'new-2']);
    expect(main.cards.list()).toEqual([]);
    expect(closed()).toEqual([{ requestId: 'live', reason }, { requestId: plan, reason: 'cancelled' }]);
    expect(await main.cards.reply('live', answer)).toEqual({ ok: false, reason: 'stale' });
    expect(replies).toEqual(open || late ? [[0, 'live', open]] : []);
    f.release('next');
    await consistent();
    expect(s.current.turn).toBeNull();
    expect(closed()).toHaveLength(2);
    expect([...s.store.inflight()]).toEqual([]);
  } finally {
    db.close();
    await mains.dispose();
    await f.dispose();
    f.release('failed');
    f.release('next');
  }
});

it.each(['冷启动', '自主轮'])('集成：普通%s 的实时同号提问立即可见、可答，不等下一条消息', async mode => {
  const database = await coldPlan();
  const db = new DatabaseSync(database);
  const events: EngineEvent[] = [];
  const f = fixture(true, { database, onEvent(_, e) { events.push(e); } });
  const mains = new MainSessions(f.registry);
  try {
    const main = await mains.resume('s');
    const s = await f.registry.session('s');
    const id = s.current.requests[0].requestId;
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    const answered: string[] = [];
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      if (mode === '自主轮') emit({ kind: 'turn.start', data: {
        turnId: 'auto', messageIds: [], startedBy: 'engine', startedAt: 3,
      } });
      emit({ kind: 'request', data: { kind: 'question', requestId: id, at: 4, questions: [] } });
      return { ...live, async reply(key) {
        if (key !== id || answered.length) return { ok: false, reason: 'stale' };
        answered.push(key);
        emit({ kind: 'request.closed', data: { requestId: key, reason: 'answered' } });
        return { ok: true };
      } };
    };
    await s.warm();
    await nextTurn();
    const read = () => JSON.parse(String(db.prepare("SELECT data FROM sessions WHERE id='s'").get()!.data)).requests;
    expect(main.cards.list()).toEqual([{ kind: 'question', id, at: 4, questions: [] }]);
    expect(read()).toEqual([{ kind: 'question', requestId: id, at: 4, questions: [] }]);
    expect(s.current.requests).toEqual(read());
    expect(main.state.requests).toEqual(read());
    expect(await main.cards.reply(id, answer)).toEqual({ ok: true });
    await nextTurn();
    expect(answered).toEqual([id]);
    expect(f.requests).toEqual([]);
    expect(events.flatMap(e => e.kind === 'request.closed' ? [e.data] : []))
      .toEqual([{ requestId: id, reason: 'answered' }]);
    expect(read()).toEqual([]);
    expect(main.cards.list()).toEqual([]);
  } finally { db.close(); await mains.dispose(); await f.dispose(); }
});

it.each(['新开轮', '故障关闭', '退出标旧'])('集成：%s 的请求保存影响零行，不能提前撤卡或标旧', async phase => {
  const x = await setup(true);
  const { db, s, old, f, plan, main, check, closed } = x;
  try {
    db.exec('DROP TRIGGER reject_commit');
    if (phase === '新开轮') old.exit();
    await check();
    const before = s.state().requests;
    db.exec(`CREATE TRIGGER skip_requests BEFORE UPDATE OF data ON sessions
      WHEN OLD.id='s' AND json_extract(NEW.data,'$.requests') <> json_extract(OLD.data,'$.requests')
      BEGIN SELECT RAISE(IGNORE); END`);
    let turnId: string | undefined;
    if (phase === '新开轮') {
      f.script([{ kind: 'gate', id: 'next' }]);
      const first = await main.send(msg('new-2'));
      expect(first.state).toBe('started');
      turnId = first.turnId;
    } else if (phase === '故障关闭') old.finish('live', 'interrupted');
    else old.exit();
    await nextTurn();
    expect.soft(s.current.error?.code).toBe('INTERNAL');
    expect.soft(s.current.requests).toEqual(before);
    expect.soft(s.record.requests).toEqual(before);
    expect.soft(closed()).toEqual([]);
    expect.soft([...s.store.inflight()]).toEqual(x.prior);
    if (turnId) expect.soft(s.store.hasTurn('s', turnId)).toBe(false);
    db.exec('DROP TRIGGER skip_requests');
    await check();
    if (phase === '故障关闭') {
      old.emit(end);
      old.emit(done);
    }
    const id = phase === '新开轮' ? 'new-3' : 'new-2';
    expect(await main.send(msg(id))).toMatchObject({ state: 'started' });
    await check();
    expect(main.cards.list()).toEqual([]);
    expect(closed()).toEqual(phase === '故障关闭'
      ? [{ requestId: 'live', reason: 'interrupted' }, { requestId: plan, reason: 'cancelled' }]
      : [plan, 'live'].map(requestId => ({ requestId, reason: 'cancelled' })));
    expect(await main.send(msg('new-2'))).toEqual({ state: 'duplicate' });
    expect(f.requests.map(r => r.messages[0].messageId))
      .toEqual(phase === '新开轮' ? ['new-1', 'new-2', 'new-3'] : ['new-1', 'new-2']);
  } finally { await x.dispose(); }
});

it('集成：拒收尝试的同号提问不得带入下一次匹配回执', async () => {
  const x = await setup();
  const { db, old, ports, s, f, main, check, closed, plan } = x;
  try {
    old.exit();
    db.exec('DROP TRIGGER reject_commit');
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      return { ...live, async prompt(prompt) {
        if (prompt.messages[0].messageId === 'denied') {
          ports[1].ask('live', 8);
          throw new Error('declined before receipt');
        }
        await live.prompt(prompt);
      } };
    };
    await expect(main.send(msg('denied'))).rejects.toMatchObject({ code: 'INTERNAL' });
    await check();
    expect(s.store.seen('s', 'denied')).toBe(false);
    expect(main.cards.list()).toMatchObject([{ id: plan, stale: true }, { id: 'live', at: 1, stale: true }]);
    expect(closed()).toEqual([]);
    f.script([{ kind: 'gate', id: 'next' }]);
    expect(await main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    await check();
    expect(main.cards.list()).toEqual([]);
    expect(closed()).toEqual([plan, 'live'].map(requestId => ({ requestId, reason: 'cancelled' })));
    expect(x.events.some(e => e.kind === 'request' && e.data.at === 8)).toBe(false);
    expect(f.requests.map(r => r.messages[0].messageId)).toEqual(['new-1', 'new-2']);
  } finally { await x.dispose(); }
});

it('集成：旧故障保留的同号卡撤销再出现，匹配前不发布，迟到拒绝不撤新卡', async () => {
  const x = await setup();
  const { db, old, ports, s, f, main, check, closed, plan } = x;
  try {
    old.exit();
    db.exec('DROP TRIGGER reject_commit');
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    const before: unknown[] = [];
    driver.start = async (spec, emit) => {
      const live = await start(spec, emit);
      return { ...live, async prompt(prompt) {
        ports[1].ask('live', 8);
        ports[1].finish('live', 'closed');
        ports[1].ask('live', 9);
        emit({ kind: 'turn.start', data: {
          turnId: 'wrong', messageIds: ['new-2'], startedBy: 'message', startedAt: 10,
        } });
        before.push(s.state().requests, s.store.get('s')?.requests, closed());
        await live.prompt(prompt);
        throw new Error('rejected after receipt');
      } };
    };
    const held = s.state().requests;
    f.script([{ kind: 'gate', id: 'next' }]);
    expect(await main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    old.finish('live', 'answered');
    old.exit();
    await check();
    expect(before).toEqual([held, held, []]);
    expect(x.events.flatMap(e => e.kind === 'request' && e.data.at >= 8 && !e.data.stale ? [e.data.at] : [])).toEqual([9]);
    expect(x.events.some(e => e.kind === 'turn.start' && e.data.turnId === 'wrong')).toBe(false);
    expect(closed()).toEqual([plan, 'live'].map(requestId => ({ requestId, reason: 'cancelled' })));
    expect(main.cards.list()).toMatchObject([{ id: 'live', at: 9 }]);
    expect(await main.cards.reply('live', answer)).toEqual({ ok: true });
    expect(x.replies).toEqual([[1, 'live']]);
    await check();
    expect(await main.send(msg('new-2'))).toEqual({ state: 'duplicate' });
  } finally { await x.dispose(); }
});

it.each(['普通', '旧计划'])('集成：%s 开轮的 SQL 条数包含一次交付凭证确认', async mode => {
  const database = mode === '普通' ? join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') : await coldPlan();
  const f = fixture(true, { database });
  try {
    if (mode === '普通') await (await f.registry.get(f.type)).open({ sessionId: 's', cwd: f.cwd });
    const s = await f.registry.session('s');
    const { driver } = await f.registry.placement.driver(s.record.account);
    const start = driver.start;
    const queries: string[] = [];
    driver.start = (spec, emit) => start(spec, event => {
      if (event.kind !== 'turn.start') return emit(event);
      const trace = vi.spyOn(s.store as unknown as { sql(query: string): unknown }, 'sql');
      try { emit(event); } finally {
        queries.push(...trace.mock.calls.map(([query]) => query));
        trace.mockRestore();
      }
    });
    f.script([{ kind: 'gate', id: 'next' }]);
    expect(await s.send(msg('one'))).toMatchObject({ state: 'started' });
    expect(queries.filter(q => q.startsWith('SELECT'))).toHaveLength(1);
    expect(queries.filter(q => q.startsWith('INSERT INTO sessions'))).toHaveLength(mode === '普通' ? 0 : 1);
    const confirmations = queries.filter(q => q.startsWith("UPDATE delivery_receipts SET state='confirmed'"));
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toMatch(/\bAND state='reserved'\s+RETURNING\b/);
    expect(queries.filter(q => q === 'DELETE FROM openings WHERE s=?')).toHaveLength(1);
    expect(queries).toHaveLength(mode === '普通' ? 10 : 11);
    expect(s.current.requests).toEqual([]);
  } finally { await f.dispose(); f.release('next'); }
});

it.each(['确认', '失效'])('集成：续接后第一张同号卡的迟到%s不能关掉第二张实时卡', async mode => {
  const x = await setup(false, port => port.ask('live', 8));
  try {
    x.old.exit();
    x.db.exec('DROP TRIGGER reject_commit');
    x.f.script([{ kind: 'gate', id: 'next' }]);
    expect(await x.main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    await x.check();
    const current = x.ports[1];
    const reason = mode === '确认' ? 'answered' : 'closed';
    current.reply = async id => {
      current.finish(id, reason);
      current.ask(id, 9);
      await nextTurn();
      return mode === '确认' ? { ok: true } : { ok: false, reason: 'stale' };
    };
    expect(await x.main.cards.reply('live', answer)).toEqual(mode === '确认'
      ? { ok: true } : { ok: false, reason: 'stale' });
    await x.check();
    expect(x.main.cards.list()).toMatchObject([{ id: 'live', at: 9 }]);
    expect(x.closed().slice(2)).toEqual([{ requestId: 'live', reason }]);
    current.reply = undefined;
    expect(await x.main.cards.reply('live', answer)).toEqual({ ok: true });
    await x.check();
    expect(x.replies).toEqual([[1, 'live'], [1, 'live']]);
    expect(x.main.cards.list()).toEqual([]);
  } finally { await x.dispose(); }
});

it.each(['正常退出', '崩溃', '无同号新卡'])('集成：重启实例未受理就%s，离场代的暂存不能交给下代', async mode => {
  const x = await setup(false, port => port.ask('live', 8));
  try {
    x.old.exit();
    x.db.exec('DROP TRIGGER reject_commit');
    const before = x.s.state().requests;
    await x.s.warm();
    await x.check();
    expect(x.s.current.requests).toEqual(before);
    x.ports[1].exit(mode === '崩溃' ? 'crashed' : 'closed');
    await x.check();
    await x.s.warm();
    if (mode !== '无同号新卡') x.ports[2].ask('live', 9);
    x.ports[1].finish('live', 'closed');
    await x.check();
    expect(x.s.current.requests).toEqual(before);
    expect(x.closed()).toEqual([]);
    x.f.script([{ kind: 'gate', id: 'next' }]);
    expect(await x.main.send(msg('new-2'))).toMatchObject({ state: 'started' });
    await x.check();
    expect(x.closed()).toEqual([x.plan, 'live'].map(requestId => ({ requestId, reason: 'cancelled' })));
    expect(x.events.some(e => e.kind === 'request' && e.data.at === 8)).toBe(false);
    if (mode !== '无同号新卡') {
      expect(x.main.cards.list()).toMatchObject([{ id: 'live', at: 9 }]);
      expect(await x.main.cards.reply('live', answer)).toEqual({ ok: true });
      expect(x.replies).toEqual([[2, 'live']]);
      await x.check();
    }
    expect(x.main.cards.list()).toEqual([]);
  } finally { await x.dispose(); }
});
