import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EngineMessage, StopInfo } from '@cosyee/shared';
import { fixture } from '../runtime/fake-adapter.js';
import { MainSessions } from './main.js';
import { Recovery, type RecoveryOptions } from './recovery.js';
import { StopStore } from './stops.js';

const cleanups: (() => Promise<void>)[] = [];
const jobs: Promise<void>[] = [];
async function advance(ms?: number) {
  if (ms === undefined) await vi.runAllTimersAsync();
  else await vi.advanceTimersByTimeAsync(ms);
  await Promise.all(jobs.splice(0));
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.useRealTimers(); vi.restoreAllMocks(); }
});

const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });
const waiting: StopInfo = { kind: 'transient', state: 'waiting', attempts: 0, at: 1, reason: '超时' };
// 测试框架已为每个文件隔离并负责清理 COSYEE_HOME。
const file = () => join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');

function setup(database = ':memory:') {
  const f = fixture(true, { database });
  const { registry } = f;
  const { store } = registry;
  const stops = new StopStore(store);
  const mains = new MainSessions(registry, undefined, stops);
  const resume = vi.fn(async (id: string) => {
    await mains.resume(id);
    return registry.session(id);
  });
  const markUnread = vi.fn();
  const options: RecoveryOptions = {
    store, stops, markUnread, canResume: () => true, resume, now: () => 123,
    schedule(_, delay, run) {
      const timer = setTimeout(() => jobs.push(run()), delay);
      return () => clearTimeout(timer);
    },
  };
  const recovery = new Recovery(options);
  cleanups.push(async () => { await recovery.dispose(); await mains.dispose(); await f.dispose(); });
  function seed(sessionId = 's', kind = 'chat') {
    store.save({ sessionId, kind, account: { machine: registry.machine, type: f.type, accountId: 'a' },
      cwd: f.cwd, model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1 });
    store.start(sessionId, { turnId: 't', startedBy: 'message', startedAt: 1, messageIds: ['m'] });
  }
  return { f, store, stops, markUnread, resume, recovery, options, seed };
}

it('运行中崩溃后只续一次，已消费的开轮与插话不重投，未消费的输入按原顺序同轮交付一次', async () => {
  const database = file();
  const old = fixture();
  try {
    const s = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('first'));
    await s.send({ ...msg('steer'), mode: 'steer' });
    await s.send({ ...msg('later'), source: 'peer', meta: { origin: 'peer' } });
    await s.send(msg('last'));
    // 截取未走 close 的磁盘状态，原实例仍按约释放。
    const { db } = s.store as unknown as { db: DatabaseSync };
    db.prepare('VACUUM INTO ?').run(database);
  } finally { await old.dispose(); old.release('hold'); }

  const { recovery, f, store, resume, options } = setup(database);
  recovery.start();
  recovery.start();
  await advance(0);
  expect(resume).toHaveBeenCalledTimes(1);
  expect(f.requests).toHaveLength(1);
  expect(f.lastRequest()?.messages).toMatchObject([
    { source: 'system', content: [{ text: '服务已重启，从中断处继续。' }] },
    { messageId: 'later', source: 'peer' }, { messageId: 'last' },
  ]);
  expect(store.pending('s')).toEqual([]);
  expect(store.detail('s', 'later')).toMatchObject({ meta: { origin: 'peer' } });
  expect([...store.inflight()]).toEqual([]);
  const session = await f.registry.session('s');
  for (const id of ['first', 'steer', 'later', 'last']) expect(await session.send(msg(id))).toEqual({ state: 'duplicate' });
  new Recovery(options).start();
  await advance(1_000);
  expect(f.requests).toHaveLength(1);
});

it.each(['dispose', 'close'])('%s 打断的回合下次启动会续跑，手动中断和正常完成不续跑', async (method) => {
  const database = file();
  const old = fixture(true, { database });
  try {
    const engine = await old.registry.get(old.type);
    for (const id of ['done', 'cancel', 'active']) {
      const s = await engine.open({ sessionId: id, cwd: old.cwd });
      if (id !== 'done') old.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('first'));
      if (id === 'cancel') await s.interrupt();
      if (method === 'close') await s.close();
    }
  } finally { await old.dispose(); old.release('hold'); }
  const { recovery, resume, f } = setup(database);
  recovery.start();
  await advance(0);
  await advance();
  expect(resume.mock.calls).toEqual([['active']]);
  expect(f.requests).toHaveLength(1);
});

it('停机保留待答请求，冷启动不续跑、不改写请求', async () => {
  const database = file();
  const old = fixture(true, { database });
  try {
    const s = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'plan', plan: '原计划' }]);
    await s.send(msg('first'));
  } finally { await old.dispose(); }
  const { recovery, f, store, resume, options } = setup(database);
  const schedule = vi.spyOn(options, 'schedule');
  recovery.start();
  await advance();
  expect(schedule).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect([...store.inflight()]).toMatchObject([{ sessionId: 's' }]);
  expect((await f.registry.session('s')).state().requests).toMatchObject([{ stale: true, plan: '原计划' }]);
});

async function unanswered(database: string) {
  const old = fixture(true, { database });
  try {
    const s = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'question', questions: [{ question: '继续吗？', options: [] }] }]);
    await s.send(msg('first'));
    return s.state().requests[0].requestId;
  } finally { await old.dispose(); }
}

it('冷启动后普通消息即使仿冒答复编号和元数据，也只会取消旧提问，正常结束后不再续跑', async () => {
  const database = file();
  const requestId = await unanswered(database);
  const current = fixture(true, { database });
  const events: unknown[] = [];
  const mains = new MainSessions(current.registry, () => ({
    onEvent(event) {
      if (event.kind === 'request.closed' || event.kind === 'turn.start') events.push(event);
    },
  }));
  try {
    const main = await mains.resume('s');
    await advance(0);
    expect(main.cards.list()).toMatchObject([{ id: requestId, stale: true }]);
    const { turnId } = await main.send({ ...msg('reply-' + requestId), meta: { requestId } });
    await advance(0);
    expect(events).toMatchObject([
      { kind: 'request.closed', data: { requestId, reason: 'cancelled' } },
      { kind: 'turn.start', data: { turnId } },
    ]);
    expect(main.state.lastTurn).toMatchObject({ turnId, outcome: 'ok' });
    expect(main.session.state().requests).toEqual([]);
    expect(main.state.requests).toEqual([]);
    expect(main.cards.list()).toEqual([]);
    expect(current.registry.store.get('s')?.requests).toEqual([]);
  } finally { await mains.dispose(); await current.dispose(); }
  const { recovery, resume, store } = setup(database);
  recovery.start();
  await advance();
  expect(store.get('s')?.requests).toEqual([]);
  expect([...store.inflight()]).toEqual([]);
  expect(resume).not.toHaveBeenCalled();
});

it.each(['send', 'reply'])('%s 回执不匹配、尚未接收及最终拒收都保留旧提问和卡片', async (operation) => {
  const database = file();
  const requestId = await unanswered(database);
  const current = fixture(true, { database });
  const closed = vi.fn();
  const mains = new MainSessions(current.registry, () => ({
    onEvent(event) { if (event.kind === 'request.closed') closed(event.data); },
  }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const main = await mains.resume('s');
    const s = await current.registry.session('s');
    const saved = s.store.get('s')!.requests;
    const previous = [...s.store.inflight()];
    const { driver } = await current.registry.placement.driver(s.record.account);
    const start = driver.start;
    driver.start = async (spec, emit) => ({
      ...await start(spec, emit),
      async prompt({ messages }) {
        emit({ kind: 'turn.start', data: { turnId: 'other', startedAt: 1, startedBy: 'message',
          messageIds: messages.map(m => m.messageId) } });
        await gate;
        throw new Error('拒收');
      },
    });
    const retained = () => {
      expect(s.state().requests).toMatchObject([{ requestId, stale: true }]);
      expect(s.store.get('s')?.requests).toEqual(saved);
      expect([...s.store.inflight()]).toEqual(previous);
      expect(main.cards.list()).toMatchObject([{ id: requestId, stale: true }]);
      expect(closed).not.toHaveBeenCalled();
    };
    const sending = operation === 'send' ? main.send(msg('next')) : s.reply(requestId, { kind: 'skip' });
    try {
      await advance(0);
      expect(s.busy).toBe(true);
      expect(s.state().turn).toBeNull();
      retained();
    } finally {
      release();
      await expect(sending).rejects.toMatchObject({ code: 'INTERNAL', cause: expect.objectContaining({ message: '拒收' }) });
    }
    await advance(0);
    retained();
    expect(s.store.pending('s')).toEqual([]);
  } finally { await mains.dispose(); await current.dispose(); }
});

it('旧答复已接收但只有不匹配的回执，等开轮才关闭原请求一次', async () => {
  const database = file();
  const requestId = await unanswered(database);
  const { f, store } = setup(database);
  const s = await f.registry.session('s');
  const { driver } = await f.registry.placement.driver(s.record.account);
  const start = driver.start;
  const closed = vi.fn();
  f.registry.options.onEvent = (_, event) => { if (event.kind === 'request.closed') closed(event.data); };
  let deliver!: () => Promise<void>;
  driver.start = async (spec, emit) => {
    const live = await start(spec, emit);
    return { ...live, async prompt(turn) {
      emit({ kind: 'turn.start', data: { turnId: 'other', startedAt: 1, startedBy: 'message',
        messageIds: turn.messages.map(m => m.messageId) } });
      deliver = () => live.prompt(turn);
    } };
  };
  expect(await s.reply(requestId, { kind: 'skip' })).toEqual({ ok: true });
  expect(closed).not.toHaveBeenCalled();
  expect(s.state().requests).toMatchObject([{ requestId, stale: true }]);
  expect(store.get('s')?.requests).toMatchObject([{ requestId }]);
  await deliver();
  expect(closed.mock.calls).toEqual([[{ requestId, reason: 'answered' }]]);
  expect(s.state().requests).toEqual([]);
  expect(store.get('s')?.requests).toEqual([]);
});

it('旧答复编号已被占用时不假报 answered，也不丢掉待答快照', async () => {
  const database = file();
  const requestId = await unanswered(database);
  const { f, store } = setup(database);
  store.enqueue('s', { ...msg('reply-' + requestId), mode: 'queue', at: 2 });
  const s = await f.registry.session('s');
  const before = store.get('s')?.requests;
  await expect(s.reply(requestId, { kind: 'skip' })).resolves.toEqual({ ok: false, reason: 'invalid' });
  expect(f.requests).toEqual([]);
  expect(s.state().requests).toMatchObject([{ requestId, stale: true }]);
  expect(store.get('s')?.requests).toEqual(before);
});

it('直接答复旧提问只发一次 answered，同编号的新提问仍在卡片和磁盘中', async () => {
  const database = file();
  const requestId = await unanswered(database);
  const f = fixture(true, { database });
  const closed = vi.fn();
  const mains = new MainSessions(f.registry, () => ({
    onEvent(event) { if (event.kind === 'request.closed') closed(event.data); },
  }));
  try {
    const main = await mains.resume('s');
    await advance(0);
    const { driver } = await f.registry.placement.driver(main.binding.info.account);
    const start = driver.start;
    const live = { kind: 'question' as const, requestId, questions: [{ question: '新问题', options: [] }], at: 2 };
    driver.start = async (spec, emit) => {
      const instance = await start(spec, emit);
      return { ...instance, async prompt(turn) {
        await instance.prompt(turn);
        emit({ kind: 'request', data: live });
      } };
    };
    f.script([{ kind: 'gate', id: 'hold' }]);
    expect(await main.cards.reply(requestId, { kind: 'answer', answers: { '继续吗？': '是' } })).toEqual({ ok: true });
    await advance(0);
    expect(closed.mock.calls).toEqual([[{ requestId, reason: 'answered' }]]);
    expect(f.requests).toMatchObject([{ messages: [{ messageId: 'reply-' + requestId }] }]);
    expect(main.state.requests).toEqual([live]);
    expect(main.cards.list()).toMatchObject([{ id: requestId, questions: live.questions }]);
    expect(f.registry.store.get('s')?.requests).toEqual([live]);
  } finally { await mains.dispose(); await f.dispose(); f.release('hold'); }
});

it.each(['dispose', 'close', '活跃库副本'])('冷启动后新消息取代旧提问，%s 重开只续新轮一次', async (method) => {
  const database = file();
  const requestId = await unanswered(database);
  const current = fixture(true, { database });
  const reopen = method === '活跃库副本' ? file() : database;
  let turnId: string;
  try {
    const s = await current.registry.session('s');
    expect(s.state().requests).toMatchObject([{ requestId, stale: true }]);
    current.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('next'));
    turnId = s.state().turn!.turnId;
    if (method === 'close') await s.close();
    if (method === '活跃库副本') {
      // 在宿主收尾之前取一致副本模拟崩溃，原库仍正常释放。
      const { db } = s.store as unknown as { db: DatabaseSync };
      db.prepare('VACUUM INTO ?').run(reopen);
    }
  } finally { await current.dispose(); current.release('hold'); }
  const { recovery, f, store, options } = setup(reopen);
  expect([...store.inflight()]).toEqual([{ sessionId: 's', turnId, tool: false }]);
  const requests = store.get('s')?.requests;
  const resume = vi.spyOn(await f.registry.session('s'), 'resumeInterrupted');
  recovery.start();
  await advance(0);
  await advance();
  expect(resume.mock.calls.map(([id]) => id)).toEqual([turnId]);
  expect(requests).toEqual([]);
  expect(f.requests).toMatchObject([{ messages: [{ source: 'system', content: [{ text: '服务已重启，从中断处继续。' }] }] }]);
  expect([...store.inflight()]).toEqual([]);
  const next = new Recovery(options);
  next.start();
  await advance();
  await next.dispose();
  expect(resume).toHaveBeenCalledTimes(1);
  expect(f.requests).toHaveLength(1);
});

it.each(['unqueue', 'sendNow'])('恢复批次已接收但未开轮时 %s 不能抢走 q1，开轮只交付一次', async (operation) => {
  const { recovery, seed, f, store } = setup();
  seed();
  for (const id of ['q1', 'q2']) store.enqueue('s', { ...msg(id), mode: 'queue', at: 2 });
  const session = await f.registry.session('s');
  const { driver } = await f.registry.placement.driver(session.record.account);
  const start = driver.start;
  let deliver!: () => Promise<void>;
  driver.start = async (spec, emit) => {
    const live = await start(spec, emit);
    // prompt 已 resolve，延后模拟驱动的 turn.start，让控制命令进入 pending.batch 窗口。
    return { ...live, async prompt(turn) { deliver = () => live.prompt(turn); } };
  };
  recovery.start();
  await advance();
  expect(session.busy).toBe(true);
  expect(session.state().turn).toBeNull();
  expect(session.state().queue.map(q => q.messageId)).toEqual(['q1', 'q2']);
  if (operation === 'unqueue') expect(await session.unqueue('q1')).toBe(false);
  else await expect(session.sendNow('q1')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(store.pending('s').map(q => q.messageId)).toEqual(['q1', 'q2']);
  await deliver();
  expect(f.requests).toMatchObject([{ messages: [{ source: 'system' }, { messageId: 'q1' }, { messageId: 'q2' }] }]);
  expect(session.state().queue).toEqual([]);
  expect(store.pending('s')).toEqual([]);
  expect((await session.history()).entries).toMatchObject([{ uuid: expect.any(String) }, { uuid: 'q1' }, { uuid: 'q2' }]);
  expect(await session.send(msg('q1'))).toEqual({ state: 'duplicate' });
});

it('旧计划答复遇到 duplicate 不触发批准，保留原卡片和同编号的普通排队消息', async () => {
  const database = file();
  const old = fixture(true, { database });
  let requestId: string;
  try {
    const s = await (await old.registry.get(old.type)).open({ sessionId: 's', cwd: old.cwd });
    old.script([{ kind: 'plan', plan: '原计划' }]);
    await s.send(msg('first'));
    requestId = s.state().requests[0].requestId;
    // 普通客户端可以先占用这个编号，重启后仍有去重凭据，但从未投递过批准。
    expect(await s.send(msg('reply-' + requestId))).toEqual({ state: 'queued' });
  } finally { await old.dispose(); }

  const f = fixture(true, { database });
  const { store } = f.registry;
  const onApproved = vi.fn();
  const closed = vi.fn();
  const mains = new MainSessions(f.registry, () => ({
    onApproved,
    onEvent(event) { if (event.kind === 'request.closed') closed(event.data); },
  }));
  try {
    const main = await mains.resume('s');
    await advance(0);
    const snapshot = () => ({
      requests: main.session.state().requests, cards: main.cards.list(), saved: store.get('s')?.requests,
      pending: store.pending('s'), inflight: [...store.inflight()],
    });
    const before = snapshot();
    expect(before.cards).toMatchObject([{ id: requestId, stale: true, plan: '原计划' }]);
    expect(before.pending).toMatchObject([msg('reply-' + requestId)]);
    const result = await main.cards.reply(requestId, { kind: 'approve' });
    await advance(0);
    expect({ result, closed: closed.mock.calls, approved: onApproved.mock.calls, sent: f.requests, after: snapshot() })
      .toEqual({ result: { ok: false, reason: 'invalid' }, closed: [], approved: [], sent: [], after: before });
  } finally { await mains.dispose(); await f.dispose(); }
});

it('工具执行中停机补核实提示，结束工具后恢复通用提示', async () => {
  const database = file();
  const old = fixture(true, { database });
  try {
    const engine = await old.registry.get(old.type);
    for (const id of ['running', 'done']) {
      const s = await engine.open({ sessionId: id, cwd: old.cwd });
      const { driver } = await old.registry.placement.driver(s.record.account);
      const start = driver.start;
      driver.start = async (spec, emit) => {
        const live = await start(spec, emit);
        return { ...live, async prompt(turn) {
          await live.prompt(turn);
          emit({ kind: 'phase', data: { phase: 'Read', toolUseId: 'tool' } });
          if (id === 'done') emit({ kind: 'phase', data: { phase: null } });
        } };
      };
      old.script([{ kind: 'gate', id: 'hold' }]);
      await s.send(msg('first'));
      driver.start = start;
    }
  } finally { await old.dispose(); old.release('hold'); }
  const { recovery, f } = setup(database);
  recovery.start();
  await advance(0);
  await advance(1_000);
  expect(f.requests.map((r) => r.messages[0].content[0])).toEqual([
    { type: 'text', text: '服务已重启，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。' },
    { type: 'text', text: '服务已重启，从中断处继续。' },
  ]);
});

it('waiting、retrying、压缩和非主会话不抢跑，启动只清理幽灵 stop', async () => {
  const { recovery, resume, stops, seed, options } = setup();
  const schedule = vi.spyOn(options, 'schedule');
  for (const state of ['waiting', 'retrying', 'compacting'] as const) {
    seed(state);
    stops.set(state, { ...waiting, state });
  }
  seed('job', 'automation');
  stops.set('ghost', waiting);
  recovery.start();
  await advance();
  expect(schedule).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(stops.get('waiting')).toEqual(waiting);
  expect(stops.get('ghost')).toBeNull();
  expect(stops.list()).toHaveLength(3);
  // 轮询接管后用户取消重试，第二次重启也不能再靠旧标记抢跑。
  stops.set('waiting', { ...waiting, state: 'stopped' });
  const next = new Recovery(options);
  next.start();
  await advance();
  await next.dispose();
  expect(resume).not.toHaveBeenCalled();
});

it.each(['账号不可用', '缺模型', '工作目录不存在', 'resume 失败', '驱动拒收'])('%s 写中断、标未读、保留队列', async (reason) => {
  const { recovery, store, f, markUnread, options, stops, seed, resume } = setup();
  seed();
  const record = store.get('s')!;
  if (reason === '账号不可用') store.save({ ...record, account: f.unavailableAccount });
  if (reason === '缺模型') store.save({ ...record, model: '' });
  if (reason === '工作目录不存在') options.canResume = () => false;
  if (reason === 'resume 失败') resume.mockRejectedValueOnce(new Error('失败'));
  if (reason === '驱动拒收') {
    const { driver } = await f.registry.placement.driver(record.account);
    const start = driver.start;
    driver.start = async (spec, emit) => ({
      ...await start(spec, emit), async prompt() { throw new Error('拒收'); },
    });
  }
  store.enqueue('s', { ...msg('pending'), mode: 'queue', at: 2 });
  recovery.start();
  await advance();
  expect(stops.get('s')).toMatchObject({ kind: 'interrupted', state: 'stopped', attempts: 0, at: 123 });
  expect(markUnread).toHaveBeenCalledWith('s');
  expect([...store.inflight()]).toEqual([]);
  expect(store.pending('s').map((m) => m.messageId)).toEqual(['pending']);
  expect(f.requests).toHaveLength(0);
});

it('回退写入和消费中断标记一并回滚，错误可见且不发虚假通知', async () => {
  const { recovery, seed, options, store, stops, markUnread } = setup();
  seed();
  options.canResume = () => false;
  const changed = vi.fn();
  stops.onChange(changed);
  vi.spyOn(store, 'finishInflight').mockImplementationOnce(() => { throw new Error('disk full'); });
  let run!: () => Promise<void>;
  options.schedule = (_, __, job) => { run = job; return () => {}; };
  recovery.start();
  await expect(run()).rejects.toThrow('disk full');
  expect(store.hasInflight('s', 't')).toBe(true);
  expect(stops.get('s')).toBeNull();
  expect(changed).not.toHaveBeenCalled();
  expect(markUnread).not.toHaveBeenCalled();
});

it.each([undefined, 30])('首个立即调度，后续按间隔 %s 错峰，dispose 注销未触发任务并保留候选', async (ms) => {
  const { recovery, resume, seed, store, options } = setup();
  options.staggerMs = ms;
  for (const id of ['a', 'b', 'c']) seed(id);
  recovery.start();
  await advance((ms ?? 1000) - 1);
  expect(resume.mock.calls).toEqual([['a']]);
  await advance(1);
  expect(resume.mock.calls).toEqual([['a'], ['b']]);
  await recovery.dispose();
  expect(vi.getTimerCount()).toBe(0);
  expect(store.hasInflight('c', 't')).toBe(true);
  await advance();
  expect(resume).toHaveBeenCalledTimes(2);
});

it('账号校验在途时停机不再发送，保留候选供下一次启动', async () => {
  const { recovery, options, seed, f, store, markUnread } = setup();
  seed();
  let finish!: (value: boolean) => void;
  options.canResume = () => new Promise<boolean>((resolve) => { finish = resolve; });
  recovery.start();
  await vi.advanceTimersByTimeAsync(0);
  const closing = recovery.dispose();
  finish(true);
  await closing;
  await advance();
  expect(f.requests).toHaveLength(0);
  expect(markUnread).not.toHaveBeenCalled();
  expect(store.hasInflight('s', 't')).toBe(true);
});

it('等待期间新增 stop、会话删除或已开新轮，均不续跑也不补写中断', async () => {
  const { recovery, f, seed, stops, store, resume, markUnread } = setup();
  for (const id of ['a', 'b', 'c']) seed(id);
  recovery.start();
  stops.set('a', waiting);
  store.remove('b');
  await (await f.registry.session('c')).send(msg('new'));
  await advance();
  expect(resume).not.toHaveBeenCalled();
  expect(markUnread).not.toHaveBeenCalled();
  expect(stops.list()).toEqual([{ sessionId: 'a', info: waiting }]);
});
