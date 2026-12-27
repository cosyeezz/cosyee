import { fileAccountSites } from './claudeAccounts.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineMessage, StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { FakeClaude } from '../adapters/claude/fake.js';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { fixture } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { MainRuntime, mainClaudeIdle, type MainRuntimeOptions } from './mainRuntime.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'transient', state: 'waiting', reason: '超时', attempts: 2, at: now - 100, retryAt: now, cwd: '/work',
};
const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function clock() {
  const jobs = new Map<string, InternalJob>();
  const scheduler = {
    register: vi.fn((job: InternalJob) => { jobs.set(job.id, job); }),
    unregister: vi.fn((id: string) => jobs.delete(id)),
    upsertKeyed(job: InternalJob, key: string) {
      const id = job.id + ':' + key;
      jobs.set(id, { ...job, id });
      return id;
    },
  };
  const run = async (id = 'engine.retryPoll') => { await jobs.get(id)!.run({} as JobCtx); };
  return { jobs, scheduler, run };
}

function setup(overrides: Partial<MainRuntimeOptions> = {}, database = ':memory:') {
  const f = fixture(true, { database });
  const { registry } = f;
  const { store } = registry;
  const { jobs, scheduler, run: poll } = clock();
  const timers = new Map<string, () => Promise<void>>();
  const schedule = vi.fn<MainRuntimeOptions['schedule']>((id, _, run) => {
    timers.set(id, async () => { timers.delete(id); await run(); });
    return () => { timers.delete(id); };
  });
  const busy = new Set<string>();
  const markUnread = vi.fn(), onError = vi.fn(), onChange = vi.fn(), stopDelivery = vi.fn();
  const runtime = new MainRuntime({
    registry, scheduler, onChange, onError, markUnread, schedule, stopDelivery, now: () => now,
    canResume: () => true, shuttingDown: () => busy.has('shutdown'),
    draining: id => busy.has(id ? 'drain:' + id : 'drain'),
    holding: id => busy.has(id ? 'hold:' + id : 'hold'),
    hasBackground: id => busy.has('background:' + id),
    hasRunningDelegateJobs: id => busy.has('delegate:' + id),
    isQuotaCompactActive: id => busy.has('quota:' + id),
    isHostCompacting: id => busy.has('compact:' + id),
    driverOf: id => busy.has('exiting:' + id) ? { alive: false, idle: true } : undefined,
    ...overrides,
  });
  const { mains, stops } = runtime;
  cleanups.push(() => runtime.dispose());
  function seed(sessionId = 's', kind = 'chat') {
    store.save({ sessionId, kind, account: { machine: registry.machine, type: f.type, accountId: 'a' },
      cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1 });
  }
  function interrupted(id: string) {
    seed(id);
    store.start(id, { turnId: 'old', startedBy: 'message', startedAt: 1, messageIds: ['m'] });
  }
  return { f, registry, store, mains, stops, runtime, jobs, scheduler, poll, timers, schedule,
    seed, interrupted, busy, markUnread, onError, onChange, stopDelivery };
}

it('重开数据库，waiting 交给轮询，按注入时钟到期时只发一次，回合结束清除共享记录', async () => {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const first = setup({}, database);
  first.interrupted('s');
  first.stops.set('s', waiting);
  await first.runtime.dispose();

  let time = now - 1;
  const h = setup({ now: () => time }, database);
  await Promise.all([h.runtime.start(), h.runtime.start()]);
  expect(h.scheduler.register).toHaveBeenCalledOnce();
  expect(h.jobs.get('engine.retryPoll')?.schedule).toEqual({ kind: 'interval', everyMs: 60_000 });
  expect(h.timers.size).toBe(0);
  expect(h.markUnread).toHaveBeenCalledWith('s');
  expect([...h.store.inflight()]).toEqual([]);
  await h.poll();
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.f.requests).toEqual([]);
  time = now;
  h.f.script([{ kind: 'gate', id: 'hold' }]);
  try {
    await h.poll();
    await h.poll();
    expect(h.f.requests).toHaveLength(1);
    expect(h.f.lastRequest()?.messages).toMatchObject([
      { source: 'system', content: [{ text: expect.stringContaining('【自动重试】') }] },
    ]);
    expect(h.stops.get('s')).toEqual({ ...waiting, state: 'retrying', attempts: 3, at: now });
    expect(h.mains.peek('s')?.stop).toEqual(h.stops.get('s'));
    expect(h.onChange).toHaveBeenCalledOnce();
  } finally { h.f.release('hold'); }
  await vi.waitFor(() => expect(h.stops.get('s')).toBeNull());
  expect(h.onChange).toHaveBeenLastCalledWith('s', null);
  expect(h.onError).not.toHaveBeenCalled();
});

it.each(['background:s', 'delegate:s', 'quota:s', 'compact:s', 'exiting:s', 'drain', 'drain:s', 'hold', 'hold:s', 'shutdown'])(
  '%s 阻止冷会话轮询和手动重试，保留原排期，解除后放行', async blocker => {
    const h = setup();
    h.seed();
    h.stops.set('s', waiting);
    h.busy.add(blocker);
    await h.runtime.start();
    await h.poll();
    expect(h.mains.peek('s')).toBeUndefined();
    const main = await h.mains.resume('s');
    expect(await main.retry()).toBe(false);
    await h.poll();
    expect(h.f.requests).toEqual([]);
    expect(h.stops.get('s')).toEqual(waiting);
    h.busy.clear();
    await h.poll();
    expect(h.f.requests).toHaveLength(1);
    expect(h.onError).not.toHaveBeenCalled();
  },
);

it('冷会话已有队列或待答、非 chat、非本机均不恢复也不执行到点动作', async () => {
  const onReset = { switch: vi.fn(), handoff: vi.fn(), compact: vi.fn() };
  const h = setup({ onReset });
  for (const id of ['queued', 'pending', 'delegate', 'peer']) {
    h.seed(id, id === 'delegate' ? 'delegate' : 'chat');
    h.stops.set(id, { ...waiting, kind: 'rate_limit', onReset: 'switch' });
  }
  const peer = h.store.get('peer')!;
  h.store.save({ ...peer, account: { ...peer.account, machine: 'other' } });
  h.store.save({ ...h.store.get('pending')!, requests: [{ kind: 'question', requestId: 'q', at: 1, questions: [] }] });
  h.store.enqueue('queued', { ...msg('q'), mode: 'queue', at: 1 });
  await h.runtime.start();
  await h.poll();
  expect(onReset.switch).not.toHaveBeenCalled();
  expect(h.stops.list()).toHaveLength(4);
  expect(h.f.requests).toEqual([]);
  expect(h.onError).not.toHaveBeenCalled();
});

it('写 retrying 失败时不发送、不清排期、不计数，下一轮仍能重试', async () => {
  const h = setup();
  h.seed();
  h.stops.set('s', waiting);
  await h.runtime.start();
  const before = h.store.readStopRow('s');
  if (!before?.identity.token || !/^[0-9a-f-]+$/.test(before.identity.token)) throw new Error('停止记录身份无效');
  expect(before.data).toStrictEqual(waiting);
  const retrying: StopInfo = { ...waiting, state: 'retrying', attempts: 3, at: now };
  const write = vi.spyOn(h.store, 'writeStop');
  const db = h.store['db'];
  // 只在本连接的 BEFORE 触发器已换代后中止，验证同一条 UPDATE 回滚数据和身份。
  db.exec(`
    CREATE TEMP TRIGGER main_runtime_abort_retrying AFTER UPDATE OF data ON main.stops
    WHEN NEW.session_id='s' AND json_extract(NEW.data,'$.state')='retrying'
      AND EXISTS (SELECT 1 FROM main.journal_identity WHERE kind='stop' AND session_id=NEW.session_id
        AND token<>'${before.identity.token}')
    BEGIN SELECT RAISE(ABORT, 'disk full'); END;
  `);
  try {
    await h.poll();
    expect(write).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith('s', retrying, now, before.identity);
    const result = write.mock.results[0];
    expect(result?.type).toBe('throw');
    const fail: unknown = result?.value;
    expect(fail).toMatchObject({ message: 'disk full', errcode: 1811 }); // SQLITE_CONSTRAINT_TRIGGER
    expect(h.onError).toHaveBeenCalledWith('s', fail);
    expect(h.onError.mock.calls[0]?.[1]).toBe(fail);
    expect(h.store.readStopRow('s')).toStrictEqual(before);
    expect(h.f.requests).toEqual([]);
    expect(h.mains.peek('s')?.stop).toEqual(waiting);
    expect(h.stops.get('s')).toEqual(waiting);
    expect(h.onChange).toHaveBeenCalledOnce();
    expect(h.onChange).toHaveBeenCalledWith('s', waiting);
  } finally {
    db.exec('DROP TRIGGER temp.main_runtime_abort_retrying');
  }
  await h.poll();
  expect(write).toHaveBeenNthCalledWith(2, 's', retrying, now, before.identity);
  expect(h.onError).toHaveBeenCalledOnce();
  expect(h.f.requests).toHaveLength(1);
});

it('驱动已接收用户消息但还没发 turn.start，手动和轮询都不追加重试', async () => {
  const h = setup();
  h.seed();
  h.stops.set('s', waiting);
  await h.runtime.start();
  const main = await h.mains.resume('s');
  const session = await h.registry.session('s');
  await session.warm();
  const prompt = vi.spyOn(session.live!, 'prompt').mockResolvedValueOnce(undefined);
  await main.send(msg('first'));
  expect(session.busy).toBe(true);
  expect(session.state().turn).toBeNull();
  expect(await main.retry()).toBe(false);
  await h.poll();
  expect(prompt).toHaveBeenCalledOnce();
  const queue = session.state().queue;
  expect(queue.map(item => item.messageId)).toEqual(['first']);
  expect(queue[0]!.source).not.toBe('system');
  expect(h.registry.mailbox.queue('s')).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
});

it.each(['delete', 'new turn', 'finished turn', 'cancel', 'reschedule', 'background:s', 'drain:s', 'hold', 'shutdown'])(
  '账号校验期间发生 %s，恢复后不发送，也不覆盖新状态', async change => {
    const h = setup();
    h.seed();
    const expected: StopInfo = { ...waiting, suggest: { account: 'b', remainPct: 80 } };
    h.stops.set('s', expected);
    await h.runtime.start();
    const session = await h.registry.session('s');
    const accounts = h.f.adapter.accounts;
    const next = { ...expected, suggest: { account: 'b', remainPct: 10 } };
    const turn = change === 'new turn' || change === 'finished turn';
    const check = vi.spyOn(h.f.adapter, 'accounts').mockImplementationOnce(async () => {
      if (change === 'delete') await session.remove();
      else if (turn) {
        if (change === 'new turn') h.f.script([{ kind: 'gate', id: 'hold' }]);
        await session.send(msg('user'));
      } else if (change === 'cancel') h.stops.clear('s');
      else if (change === 'reschedule') h.stops.set('s', next);
      else h.busy.add(change);
      return accounts();
    });
    try {
      await h.poll();
      expect(check).toHaveBeenCalled();
      expect(h.f.requests.flatMap(r => r.messages.map(m => m.messageId))).toEqual(turn ? ['user'] : []);
      expect(h.stops.get('s')).toEqual(change === 'delete' || change === 'cancel' ? null :
        change === 'reschedule' ? next : expected);
      if (change === 'delete') expect(h.mains.peek('s')).toBeUndefined();
      expect(h.onError).not.toHaveBeenCalled();
    } finally { h.f.release('hold'); }
  },
);

it('校验后挂接观察者时记录变更，最终复核仍拒绝发送，删除时解绑', async () => {
  const h = setup({ optionsFor: () => {
    h.stops.set('s', { ...waiting, attempts: 5 });
    return {};
  } });
  h.seed();
  h.stops.set('s', waiting);
  await h.runtime.start();
  await h.poll();
  const main = h.mains.peek('s')!;
  expect(main.stop?.attempts).toBe(5);
  expect(h.f.requests).toEqual([]);
  await main.session.remove();
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.stops.get('s')).toBeNull();
});

it('校验中删除并复用同 id、同排期，旧句柄不重新挂接，下一轮可重试新会话', async () => {
  const h = setup();
  h.seed();
  h.stops.set('s', waiting);
  await h.runtime.start();
  const old = await h.registry.session('s');
  const accounts = h.f.adapter.accounts;
  vi.spyOn(h.f.adapter, 'accounts').mockImplementationOnce(async () => {
    await old.remove();
    h.seed();
    h.stops.set('s', waiting);
    return accounts();
  });
  await h.poll();
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.f.requests).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  await h.poll();
  expect(h.mains.peek('s')?.session).not.toBe(old);
  expect(h.f.requests).toHaveLength(1);
});

it('账号校验期间改了绑定，不把旧排期发到新账号', async () => {
  const h = setup();
  h.seed();
  h.stops.set('s', waiting);
  await h.runtime.start();
  const session = await h.registry.session('s');
  const accounts = h.f.adapter.accounts;
  vi.spyOn(h.f.adapter, 'accounts').mockImplementationOnce(async () => {
    await session.configure({ account: { ...session.record.account, accountId: 'b' } });
    return accounts();
  });
  await h.poll();
  expect(session.record.account.accountId).toBe('b');
  expect(h.f.requests).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
});

it('恢复绑定的账号不可用时保留 waiting，错误交给宿主', async () => {
  const h = setup();
  h.seed();
  h.store.save({ ...h.store.get('s')!, account: h.f.unavailableAccount });
  h.stops.set('s', waiting);
  await h.runtime.start();
  await h.poll();
  expect(h.onError).toHaveBeenCalledWith('s', expect.objectContaining({ code: 'ACCOUNT_UNAVAILABLE' }));
  expect(h.stops.get('s')).toEqual(waiting);
  expect(h.f.requests).toEqual([]);
});

it('优先询问宿主目录，再异步查找，查找期间取消不覆盖，确实缺失才写 gave_up', async () => {
  const cwdOf = vi.fn((id: string) => id === 'live' ? '/work' : undefined);
  const findCwd = vi.fn(async (id: string) => {
    if (id === 'cancel') h.stops.clear(id);
    return id === 'found' ? '/work' : null;
  });
  const h = setup({ cwdOf, findCwd });
  for (const id of ['live', 'found', 'cancel', 'missing']) {
    h.seed(id);
    h.stops.set(id, { ...waiting, cwd: undefined });
  }
  await h.runtime.start();
  await h.poll();
  expect(cwdOf).toHaveBeenCalledWith('live');
  expect(findCwd.mock.calls).toEqual([['found'], ['cancel'], ['missing']]);
  expect(h.f.requests).toHaveLength(2);
  expect(h.stops.get('cancel')).toBeNull();
  expect(h.stops.get('missing')).toEqual({ state: 'gave_up', kind: 'transient', reason: '超时', attempts: 2, at: now });
});

it('查到的目录与绑定冲突时保留排期，修正后才发往原会话', async () => {
  const h = setup({ cwdOf: vi.fn().mockReturnValueOnce('/other').mockReturnValue('/work') });
  h.seed();
  h.stops.set('s', waiting);
  await h.runtime.start();
  await h.poll();
  expect(h.f.requests).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  await h.poll();
  expect(h.f.requests).toHaveLength(1);
});

it('d2 恢复后才登记轮询，再错峰续接并清孤立 stop，dispose 按序注销，旧回调失效', async () => {
  const ready = latch();
  const restore = vi.fn(() => ready.wait);
  const h = setup({ recoverQuotaCompacts: restore, retryPollMs: 1500, staggerMs: 25 });
  h.interrupted('one');
  h.interrupted('two');
  h.stops.set('orphan', waiting);
  const clear = vi.spyOn(h.stops, 'clear');
  const started = h.runtime.start();
  expect(restore).toHaveBeenCalledWith(h.stops, h.mains);
  expect(h.jobs.size).toBe(0);
  expect(h.timers.size).toBe(0);
  ready.release();
  await started;
  const job = h.jobs.get('engine.retryPoll')!;
  expect(job.schedule).toEqual({ kind: 'interval', everyMs: 1500 });
  expect(h.scheduler.register.mock.invocationCallOrder[0]).toBeLessThan(h.schedule.mock.invocationCallOrder[0]);
  expect(h.schedule.mock.calls.map(([id, delay]) => [id, delay])).toEqual([['one', 0], ['two', 25]]);
  expect(h.schedule.mock.invocationCallOrder[1]).toBeLessThan(clear.mock.invocationCallOrder[0]);
  expect(h.stops.get('orphan')).toBeNull();
  const resume = h.timers.get('one')!;
  const detach = vi.spyOn(h.mains, 'dispose');
  const close = vi.spyOn(h.registry, 'dispose');
  await Promise.all([h.runtime.dispose(), h.runtime.dispose()]);
  await h.runtime.start();
  expect(h.stopDelivery).toHaveBeenCalledOnce();
  expect(h.scheduler.unregister.mock.calls).toEqual([['engine.retryPoll']]);
  expect(h.stopDelivery.mock.invocationCallOrder[0]).toBeLessThan(h.scheduler.unregister.mock.invocationCallOrder[0]);
  expect(h.scheduler.unregister.mock.invocationCallOrder[0]).toBeLessThan(detach.mock.invocationCallOrder[0]);
  expect(detach.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]);
  expect(h.jobs.size).toBe(0);
  expect(h.timers.size).toBe(0);
  await job.run({} as JobCtx);
  await resume();
  expect(h.f.requests).toEqual([]);
});

it('Recovery 绑定本机观察者后交付旧输入，运行期间删除或开新一轮均不续跑', async () => {
  const h = setup({ canResume: async record => {
    const session = await h.registry.session(record.sessionId);
    if (record.sessionId === 'deleted') await session.remove();
    if (record.sessionId === 'active') await session.send(msg('new'));
    return true;
  } });
  for (const id of ['deleted', 'active', 'resume']) h.interrupted(id);
  h.store.enqueue('resume', { ...msg('later'), mode: 'queue', at: 1 });
  await h.runtime.start();
  for (const run of h.timers.values()) await run();
  expect(h.f.requests).toHaveLength(2);
  expect(h.f.requests[0].messages).toMatchObject([{ messageId: 'new' }]);
  expect(h.f.requests[1].messages).toMatchObject([{ source: 'system' }, { messageId: 'later' }]);
  expect(h.mains.peek('resume')?.session).toBe(await h.registry.session('resume'));
  expect([...h.store.inflight()]).toEqual([]);
  expect(h.stops.list()).toEqual([]);
});

it('dispose 阻止在途重试和续接，等账号和配置检查结束才关库', async () => {
  const inRetry = latch(), inRecovery = latch(), retry = latch(), recovery = latch();
  const h = setup({ canResume: async () => { inRecovery.release(); await recovery.wait; return true; } });
  h.interrupted('recover');
  h.seed();
  h.stops.set('s', waiting);
  await h.runtime.start();
  const accounts = h.f.adapter.accounts;
  vi.spyOn(h.f.adapter, 'accounts').mockImplementationOnce(async () => {
    inRetry.release();
    await retry.wait;
    return accounts();
  });
  const close = vi.spyOn(h.registry, 'dispose');
  const resume = h.timers.get('recover')!;
  const work = Promise.all([resume(), h.poll()]);
  try {
    await Promise.all([inRetry.wait, inRecovery.wait]);
    const disposed = h.runtime.dispose();
    expect(h.jobs.size).toBe(0);
    recovery.release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(close).not.toHaveBeenCalled();
    retry.release();
    await Promise.all([work, disposed]);
    expect(close).toHaveBeenCalledOnce();
    expect(h.f.requests).toEqual([]);
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.onChange).toHaveBeenCalledOnce();
  } finally { recovery.release(); retry.release(); }
});

it('启动时停机，等待 d2 和宿主已接收的投递，不再登记轮询和续接', async () => {
  const restoring = latch(), sending = latch();
  const h = setup({ recoverQuotaCompacts: () => restoring.wait, stopDelivery: () => sending.wait });
  h.interrupted('s');
  const start = h.runtime.start();
  const close = vi.spyOn(h.registry, 'dispose');
  const dispose = h.runtime.dispose();
  try {
    restoring.release();
    await start;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(close).not.toHaveBeenCalled();
    expect(h.scheduler.register).not.toHaveBeenCalled();
    expect(h.schedule).not.toHaveBeenCalled();
  } finally { restoring.release(); sending.release(); }
  await dispose;
  expect(close).toHaveBeenCalledOnce();
});

it('启动登记中途失败，已登记的轮询和续接全部注销', async () => {
  const h = setup();
  h.interrupted('one');
  h.interrupted('two');
  const schedule = h.schedule.getMockImplementation()!;
  h.schedule.mockImplementationOnce(schedule).mockImplementationOnce(() => { throw new Error('scheduler'); });
  await expect(h.runtime.start()).rejects.toThrow('scheduler');
  expect(h.jobs.size).toBe(0);
  expect(h.timers.size).toBe(0);
});

it('宿主停止投递抛错也注销两类任务、关闭数据库，再向调用方报告失败', async () => {
  const h = setup({ stopDelivery() { throw new Error('delivery'); } });
  const dispose = cleanups.pop()!;
  const close = vi.spyOn(h.registry.store, 'close');
  try {
    h.interrupted('s');
    await h.runtime.start();
  } finally { await expect(dispose()).rejects.toThrow('delivery'); }
  expect(h.jobs.size).toBe(0);
  expect(h.timers.size).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it('未接 d2 时限流动作保留排期，非限流记录携带同名字段仍只普通重试', async () => {
  const h = setup();
  h.seed('quota');
  h.seed('ordinary');
  const stop: StopInfo = { ...waiting, onReset: 'handoff', kind: 'rate_limit' };
  h.stops.set('quota', stop);
  h.stops.set('ordinary', { ...stop, kind: 'transient' });
  await h.runtime.start();
  await h.poll();
  expect(h.stops.get('quota')).toEqual(stop);
  expect(h.mains.peek('quota')).toBeUndefined();
  expect(h.f.requests).toHaveLength(1);
  expect(h.onError).not.toHaveBeenCalled();
});

it('额度压缩、交接和换号只交给 d2，停机等待跨轮压缩', async () => {
  const compact = latch();
  const onReset = {
    compact: vi.fn(() => compact.wait), handoff: vi.fn(async () => {}), switch: vi.fn(async () => {}),
  };
  const h = setup({ onReset });
  for (const action of ['compact', 'handoff', 'switch'] as const) {
    h.seed(action);
    h.stops.set(action, { ...waiting, kind: 'rate_limit', onReset: action });
  }
  await h.runtime.start();
  const close = vi.spyOn(h.registry, 'dispose');
  try {
    await h.poll();
    for (const action of ['compact', 'handoff', 'switch'] as const) {
      expect(onReset[action]).toHaveBeenCalledWith(action, h.stops.get(action));
    }
    await h.poll();
    expect(onReset.compact).toHaveBeenCalledOnce();
    expect(h.f.requests).toEqual([]);
    const disposed = h.runtime.dispose();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(close).not.toHaveBeenCalled();
    compact.release();
    await disposed;
    expect(close).toHaveBeenCalledOnce();
  } finally { compact.release(); }
});

it('Claude 适配器收到宿主后台和委派标记，重排后实际回收通知账号归零', async () => {
  vi.stubEnv('COSYEE_CLAUDE', 'fake-claude');
  const root = process.env.COSYEE_HOME!;
  const cli = new FakeClaude(root);
  const { jobs, scheduler, run } = clock();
  let background = true, delegate = false;
  const id = randomUUID();
  const idle = mainClaudeIdle({
    scheduler, hasBackground: sid => sid === id && background,
    hasRunningDelegateJobs: sid => sid === id && delegate,
  }, { idleMs: 1234, probeIdleMs: 456 });
  const adapter = createClaudeAdapter({ ...fileAccountSites(),
    machine: 'local', baseHome: root, version: async () => '2.1.351', idle,
    accounts: {
      listAsync: async () => ({ list: [{ id: 'one', label: 'one', name: null, plan: null, loggedIn: true,
        disabled: false, isDefault: true, active: true }] }),
      dirFor: () => null, activeId: () => 'one', subagentClaudeId: () => 'one',
      sessionAccountState: () => ({ id: 'one', missing: false }),
    },
  });
  const onProcessesIdle = vi.fn();
  const registry = createHostTestRegistry([adapter], { workRoot: root, spawn: cli.spawn, onProcessesIdle });
  cleanups.push(() => registry.dispose());
  const session = await (await registry.get(adapter.type)).open({ cwd: root, sessionId: id });
  await session.warm();
  const [job] = jobs.values();
  expect(job.schedule).toEqual({ kind: 'delay', delayMs: 456 });
  cli.scripts.push([{ kind: 'text', text: '完成' }]);
  await session.send(msg('run'));
  await vi.waitFor(() => expect(session.state().lastTurn?.outcome).toBe('ok'));
  expect(jobs.get(job.id)?.schedule).toEqual({ kind: 'delay', delayMs: 1234 });
  await run(job.id);
  expect(jobs.size).toBe(1);
  background = false;
  delegate = true;
  await run(job.id);
  expect(jobs.size).toBe(1);
  expect(onProcessesIdle).not.toHaveBeenCalled();
  delegate = false;
  await run(job.id);
  expect(jobs.size).toBe(0);
  expect(cli.processes.at(-1)?.stopped).toBe(true);
  expect(onProcessesIdle.mock.calls).toEqual([[{ machine: 'local', type: 'claude', accountId: 'one' }]]);
});
