import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import type { DriverEvent } from '../contract.js';
import { fixture } from '../runtime/fake-adapter.js';
import { MainRuntime, type MainRuntimeOptions } from './mainRuntime.js';

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'rate_limit', state: 'waiting', reason: '限流', account: 'a', attempts: 2,
  at: now - 200, retryAt: now - 100, suggest: { account: 'b', remainPct: 80 },
};
const retrying = { ...waiting, state: 'retrying' as const, at: now, attempts: 3 };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function setup(overrides: Partial<MainRuntimeOptions> = {}) {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const f = fixture(true, { database });
  const { registry, adapter } = f;
  const jobs = new Map<string, InternalJob>();
  const poll = async () => { await jobs.get('engine.retryPoll')!.run({} as JobCtx); };
  const onError = vi.fn(), onChange = vi.fn();
  const runtime = new MainRuntime({
    registry, now: () => now, onError, onChange,
    scheduler: {
      register(job) { jobs.set(job.id, job); },
      unregister: id => jobs.delete(id), upsertKeyed: vi.fn(),
    },
    canResume: () => true, schedule: vi.fn(), markUnread: vi.fn(), stopDelivery: vi.fn(),
    shuttingDown: () => false, draining: () => false, holding: () => false,
    hasBackground: () => false, hasRunningDelegateJobs: () => false,
    isQuotaCompactActive: () => false, isHostCompacting: () => false,
    ...overrides,
  });
  cleanups.push(() => runtime.dispose());
  const { mains, stops } = runtime;
  // 用驱动启动时拿到的账号记录实际交付，不能从轮询结束后的绑定推断。
  const prompts: string[] = [], starts: string[] = [];
  const create = adapter.createDriver;
  const hooks: { start?(): Promise<void>; prompt?(): Promise<void>; emit?(event: DriverEvent): void } = {};
  vi.spyOn(adapter, 'createDriver').mockImplementation(async ctx => {
    const driver = await create(ctx);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      const { accountId } = spec.account;
      starts.push(accountId);
      hooks.emit = emit;
      if (hooks.start) await hooks.start();
      const live = await start(spec, emit);
      const prompt = live.prompt;
      live.prompt = async request => {
        prompts.push(accountId);
        if (hooks.prompt) await hooks.prompt();
        await prompt(request);
      };
      return live;
    };
    return driver;
  });
  const engine = await registry.get(f.type);
  const open = () => engine.open({ sessionId: 's', kind: 'chat', cwd: '/work', model: 'one' });
  const session = await open();
  const b = { ...session.record.account, accountId: 'b' };
  stops.set('s', waiting);
  await runtime.start();
  const list = adapter.accounts;
  const accounts = vi.spyOn(adapter, 'accounts');
  async function retryOnce(account: string) {
    accounts.mockClear();
    await poll();
    await poll();
    expect(accounts).toHaveBeenCalled();
    expect(prompts).toEqual([account]);
    expect(f.requests).toHaveLength(1);
    expect(f.lastRequest()?.messages).toMatchObject([{ source: 'system' }]);
    expect(mains.peek('s')?.binding.info.account.accountId).toBe(account);
    expect(onError).not.toHaveBeenCalled();
  }
  return { f, registry, mains, stops, session, b, open, poll, accounts, hooks, prompts, starts,
    retryOnce, onError, onChange, list };
}

it.each(['session', 'main'])('换号先进入 %s.configure，轮询不得排在其后误投 b', async source => {
  const h = await setup();
  const target = source === 'main' ? await h.mains.resume('s') : h.session;
  const entered = latch(), hold = latch();
  h.accounts.mockClear().mockImplementationOnce(async () => {
    entered.release();
    await hold.wait;
    return h.list();
  });
  const change = target.configure({ account: h.b });
  await entered.wait;
  const work = h.poll();
  try {
    // configure 的首查挂起，轮询可独立核验 a，并在换号后才轮到它的 send。
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(h.accounts).toHaveBeenCalledTimes(2);
    expect(h.stops.get('s')).toEqual(retrying);
  } finally { hold.release(); }
  await Promise.all([change, work]);
  expect(h.session.record.account).toEqual(h.b);
  expect(h.prompts).toEqual([]);
  expect(h.mains.peek('s')?.binding.info.account).toEqual(h.session.record.account);
  expect(h.stops.get('s')).toEqual(waiting);
  expect(h.mains.peek('s')?.stop).toEqual(waiting);
  expect(h.registry.store.pending('s')).toEqual([]);
  expect(h.onError).not.toHaveBeenCalled();
  await h.retryOnce('b');
});

it.each(['换号', '同 id 重建', '取消', '改期', '已开完一轮', '不变'])(
  '首次查目录期间%s，旧排期不能转给新绑定', async change => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const entered = latch(), hold = latch();
    const findCwd = vi.fn(async () => { entered.release(); await hold.wait; return '/work'; });
    const h = await setup({ findCwd });
    const next = { ...waiting, suggest: { account: 'b', remainPct: 10 } };
    let session = h.session;
    const work = h.poll();
    try {
      await entered.wait;
      expect(h.starts).toEqual([]);
      if (change === '换号') await h.session.configure({ account: h.b });
      if (change === '同 id 重建') {
        await h.session.remove();
        session = await h.open();
        expect(session).not.toBe(h.session);
        expect(session.record.createdAt).toBe(h.session.record.createdAt);
        h.stops.set('s', waiting);
      }
      if (change === '取消') h.stops.clear('s');
      if (change === '改期') h.stops.set('s', next);
      if (change === '已开完一轮') {
        await h.session.send({ messageId: 'user', content: [{ type: 'text', text: '新一轮' }] });
        expect(h.session.state().lastTurn?.outcome).toBe('ok');
      }
    } finally { hold.release(); }
    await work;
    expect(findCwd).toHaveBeenCalledOnce();
    expect(h.onError).not.toHaveBeenCalled();
    if (change === '不变') {
      await h.poll();
      expect(h.prompts).toEqual(['a']);
      return;
    }
    expect(h.prompts).toEqual(change === '已开完一轮' ? ['a'] : []);
    expect(h.stops.get('s')).toEqual(change === '取消' ? null : change === '改期' ? next : waiting);
    expect(h.mains.peek('s')).toBeUndefined();
    if (change === '换号' || change === '同 id 重建') {
      await h.retryOnce(session.record.account.accountId);
      expect(h.mains.peek('s')?.session).toBe(session);
    }
  },
);

it.each(['换号', '同 id 重建', '取消', '改期', '自主开轮', '不变'])('目录缺失，查找期间%s，只有原会话原排期可写 gave_up', async change => {
  const entered = latch(), hold = latch();
  const h = await setup({ findCwd: async () => { entered.release(); await hold.wait; return null; } });
  const next = { ...waiting, suggest: { account: 'b', remainPct: 10 } };
  const work = h.poll();
  try {
    await entered.wait;
    if (change === '换号') await h.session.configure({ account: h.b });
    if (change === '同 id 重建') {
      await h.session.remove();
      await h.open();
      h.stops.set('s', waiting);
    }
    if (change === '取消') h.stops.clear('s');
    if (change === '改期') h.stops.set('s', next);
    if (change === '自主开轮') {
      await h.session.warm();
      h.hooks.emit!({ kind: 'turn.start',
        data: { turnId: 'auto', startedBy: 'engine', messageIds: [], startedAt: 1 } });
    }
  } finally { hold.release(); }
  await work;
  expect(h.prompts).toEqual([]);
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.stops.get('s')).toEqual(change === '取消' ? null : change === '改期' ? next : change === '不变'
    ? { state: 'gave_up', kind: waiting.kind, attempts: 2, reason: waiting.reason, at: now } : waiting);
});

it('账号复核期间换号不挂接旧观察者，下一轮从 b 重新复核', async () => {
  const h = await setup();
  h.accounts.mockImplementationOnce(async () => {
    await h.session.configure({ account: h.b });
    return h.list();
  });
  await h.poll();
  expect(h.session.record.account).toEqual(h.b);
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  await h.retryOnce('b');
});

it('首次查询前深拷贝完整 stop，查目录时列表对象嵌套修改也不能写 gave_up', async () => {
  const row = structuredClone(waiting);
  const entered = latch(), hold = latch();
  const h = await setup({ findCwd: async () => { entered.release(); await hold.wait; return null; } });
  vi.spyOn(h.stops, 'list').mockReturnValueOnce([{ sessionId: 's', info: row }]);
  const work = h.poll();
  try {
    await entered.wait;
    row.suggest!.remainPct = 10;
    h.stops.set('s', row);
  } finally { hold.release(); }
  await work;
  expect(h.stops.get('s')).toEqual(row);
});

it('账号校验期间暂停，不挂接观察者，解除后再复核', async () => {
  let paused = false;
  const h = await setup({ holding: () => paused });
  h.accounts.mockImplementationOnce(async () => { paused = true; return h.list(); });
  await h.poll();
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.stops.get('s')).toEqual(waiting);
  paused = false;
  await h.retryOnce('a');
});

it('写 retrying 前的最后判忙回调同步取消，不能覆盖取消', async () => {
  const h = await setup({ hasBackground: () => {
    const main = h.mains.peek('s');
    if (main?.stop?.state === 'waiting') main.cancelRetry();
    return false;
  } });
  await h.poll();
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual({ ...waiting, state: 'stopped', retryAt: undefined });
});

it('自动重试从启动后最后一次判忙到实际 prompt 之间不再异步让出', async () => {
  const observed: string[][] = [];
  const h = await setup({ hasBackground: () => {
    if (h.session.live) queueMicrotask(() => observed.push([...h.prompts]));
    return false;
  } });
  await h.poll();
  expect(observed).toEqual([['a']]);
});

it.each(['machine', 'type', 'accountId'])('账号复核结果仅 %s 不同，不能视为原绑定', async field => {
  const h = await setup();
  h.accounts.mockImplementationOnce(async () => {
    const [account] = await h.list();
    return [{ ...account, ref: { ...account.ref, [field]: 'other' } }];
  });
  await h.poll();
  expect(h.prompts).toEqual([]);
  expect(h.starts).toEqual([]);
  expect(h.onError).toHaveBeenCalledWith('s', expect.objectContaining({ code: 'ACCOUNT_NOT_FOUND' }));
  expect(h.stops.get('s')).toEqual(waiting);
});

it('首次查目录期间从 a 切到 b 又切回 a，旧绑定仍失效', async () => {
  const entered = latch(), hold = latch();
  const h = await setup({ findCwd: async () => { entered.release(); await hold.wait; return '/work'; } });
  const a = h.session.record.account;
  const work = h.poll();
  try {
    await entered.wait;
    await h.session.configure({ account: h.b });
    await h.session.configure({ account: a });
  } finally { hold.release(); }
  await work;
  expect(h.session.record.account).toEqual(a);
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  await h.retryOnce('a');
});

it.each(['cwd', 'account'])('目录查空期间原句柄的 %s 改变，不覆盖 waiting', async field => {
  const entered = latch(), hold = latch();
  const h = await setup({ findCwd: async () => { entered.release(); await hold.wait; return null; } });
  const work = h.poll();
  try {
    await entered.wait;
    if (field === 'cwd') h.session.record.cwd = '/elsewhere';
    else h.session.record.account = h.b;
    h.registry.store.save(h.session.record);
  } finally { hold.release(); }
  await work;
  expect(h.stops.get('s')).toEqual(waiting);
});

it.each(['同内容新写入', '取消'])('retrying 同步广播时%s，在串行入口阻止启动', async change => {
  const h = await setup();
  h.onChange.mockImplementationOnce(() => {
    if (change === '取消') h.mains.peek('s')!.cancelRetry();
    else h.stops.set('s', retrying);
  });
  await h.poll();
  expect(h.starts).toEqual([]);
  expect(h.prompts).toEqual([]);
  const expected = change === '取消' ? { ...retrying, state: 'stopped', retryAt: undefined } : retrying;
  expect(h.stops.get('s')).toEqual(expected);
  expect(h.mains.peek('s')?.stop).toEqual(expected);
  h.stops.set('s', waiting);
  await h.retryOnce('a');
});

it('写 retrying 后删除并复用同 id、同内容，旧发送拒绝不能回滚新记录', async () => {
  const h = await setup();
  const { store } = h.registry;
  const record = store.get('s')!;
  const off = h.registry.watch(change => {
    if (change.kind !== 'session.removed') return;
    // 直接恢复同样的库行，排除仅凭停止记录事件次数区分两代的可能。
    store.save(record);
    store.writeStop('s', retrying, now);
  });
  h.onChange.mockImplementationOnce(() => h.session.remove());
  try { await h.poll(); } finally { off(); }
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual(retrying);
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.onError).not.toHaveBeenCalled();
  h.stops.set('s', waiting);
  await h.retryOnce('a');
  expect(h.mains.peek('s')?.session).not.toBe(h.session);
});

it('启动期间库中 retrying 仅嵌套字段变化，不能发送或回滚', async () => {
  const h = await setup();
  const next = { ...retrying, suggest: { account: 'b', remainPct: 10 } };
  h.hooks.start = async () => { h.registry.store.writeStop('s', next, now); };
  await h.poll();
  expect(h.prompts).toEqual([]);
  expect(h.registry.store.readStop('s')).toEqual(next);
  expect(h.onError).not.toHaveBeenCalled();
});

it.each(['解绑观察者', '绑定目录变更', '启动即退出'])('驱动启动中%s，本次仍持有的 retrying 精确恢复', async change => {
  const h = await setup();
  const off = h.registry.watch(event => {
    if (change === '启动即退出' && event.kind === 'session' && event.info.status === 'idle') {
      h.hooks.emit!({ kind: 'exit', data: { reason: 'closed' } });
    }
  });
  h.hooks.start = async () => {
    if (change === '解绑观察者') await h.mains.release('s');
    if (change === '绑定目录变更') h.session.record.cwd = '/other';
  };
  try { await h.poll(); } finally { off(); }
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  expect(h.onChange.mock.calls).toEqual([['s', waiting], ['s', retrying], ['s', waiting]]);
  expect(h.onError).not.toHaveBeenCalled();
});

it('prompt 未确认就退出，不留下可被普通队列再次交付的系统消息', async () => {
  const markUnread = vi.fn();
  const h = await setup({ markUnread });
  h.hooks.prompt = async () => {
    h.hooks.emit!({ kind: 'exit', data: { reason: 'crashed' } });
    throw new Error('失联');
  };
  await h.poll();
  const { receipts } = h.registry.store;
  const blocked = receipts.blocked('s');
  expect(blocked).toHaveLength(1);
  const { attempt, item } = blocked[0]!;
  expect(item.messageId).toBeTruthy();
  function expectStopped() {
    const { queue } = h.session.state();
    expect(h.prompts).toEqual(['a']);
    expect(queue).toMatchObject([{ source: 'system', state: 'started' }]);
    expect(queue).toEqual([item]);
    expect(queue.filter(entry => entry.state !== 'started')).toEqual([]);
    expect(receipts.systemHead('s', attempt)).toBe(item.messageId);
    expect(h.registry.store.pending('s')).toEqual([]);
    const stop = h.stops.get('s');
    expect(stop).toMatchObject({ state: 'stopped', attempts: 2, at: waiting.at, retryAt: waiting.retryAt });
    expect(stop?.reason).toContain('未确认');
    expect(h.onError).toHaveBeenCalledOnce();
    expect(markUnread.mock.calls).toEqual([['s']]);
  }
  expectStopped();
  await h.poll();
  expect(receipts.blocked('s')).toEqual(blocked);
  expectStopped();
});

it.each(['取消', '改期', '成功'])('实际调用 prompt 后%s，不能撤回已发调用或用迟到的拒绝覆盖新记录', async change => {
  const h = await setup();
  const entered = latch(), hold = latch();
  h.hooks.prompt = async () => {
    entered.release();
    await hold.wait;
    if (change !== '成功') throw new Error('迟到的拒绝');
  };
  const work = h.poll();
  let expected: StopInfo | null = null;
  try {
    await entered.wait;
    expect(h.prompts).toEqual(['a']);
    if (change === '改期') h.stops.set('s', { ...waiting, retryAt: now + 100 });
    else h.mains.peek('s')!.cancelRetry();
    expected = h.stops.get('s');
  } finally { hold.release(); }
  await work;
  await h.poll();
  expect(h.prompts).toEqual(['a']);
  expect(h.registry.store.pending('s')).toEqual([]);
  if (change === '成功') {
    expect(h.f.requests).toHaveLength(1);
    expect(h.session.state().lastTurn?.outcome).toBe('ok');
    expect(h.onError).not.toHaveBeenCalled();
  } else {
    expect(h.onError).toHaveBeenCalledOnce();
    expect(h.stops.get('s')).toEqual(expected);
    expect(h.mains.peek('s')?.stop).toEqual(expected);
  }
});

it('串行入口前已关闭旧驱动，不能在本轮重新拉起', async () => {
  const h = await setup();
  await h.session.warm();
  h.onChange.mockImplementationOnce(() => h.session.close());
  await h.poll();
  expect(h.starts).toEqual(['a']);
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  await h.retryOnce('a');
});

it('串行入口前驱动已接收普通投递但未开轮，重试不能进入普通队列', async () => {
  const h = await setup();
  await h.session.warm();
  const prompt = vi.spyOn(h.session.live!, 'prompt').mockResolvedValueOnce(undefined);
  h.onChange.mockImplementationOnce(() => h.session.send({
    messageId: 'user', content: [{ type: 'text', text: '先到' }],
  }));
  await h.poll();
  expect(h.session.busy).toBe(true);
  expect(prompt).toHaveBeenCalledOnce();
  const queue = h.session.state().queue;
  expect(queue.map(item => item.messageId)).toEqual(['user']);
  expect(queue[0]!.source).not.toBe('system');
  expect(h.registry.mailbox.queue('s')).toEqual([]);
  expect(h.registry.store.pending('s').map(item => item.messageId)).toEqual(['user']);
  expect(h.stops.get('s')).toEqual(waiting);
});

it.each(['取消', '改期', '暂停', '后台忙'])('已写 retrying，驱动异步启动期间%s，prompt 前终止', async change => {
  let paused = false, busy = false;
  const h = await setup({ holding: () => paused, hasBackground: () => busy });
  const entered = latch(), hold = latch();
  h.hooks.start = async () => { entered.release(); await hold.wait; };
  const next = { ...waiting, retryAt: now + 1 };
  const work = h.poll();
  let expected: StopInfo | null = waiting;
  try {
    await entered.wait;
    expect(h.stops.get('s')).toEqual(retrying);
    if (change === '取消') {
      h.mains.peek('s')!.cancelRetry();
      expected = h.stops.get('s');
      expect(expected?.state).toBe('stopped');
    } else if (change === '改期') {
      h.stops.set('s', next);
      expected = next;
    } else if (change === '暂停') paused = true;
    else busy = true;
  } finally { hold.release(); }
  await work;
  expect(h.prompts).toEqual([]);
  expect(h.session.state().queue).toEqual([]);
  expect(h.registry.store.pending('s')).toEqual([]);
  expect(h.stops.get('s')).toEqual(expected);
  expect(h.mains.peek('s')?.stop).toEqual(expected);
  expect(h.onError).not.toHaveBeenCalled();
  paused = busy = false;
  h.stops.set('s', waiting);
  await h.retryOnce('a');
});

it.each(['session', 'main'])('手动重试排在 %s.configure 后不能误投新账号，再次点击才允许交付', async source => {
  const h = await setup();
  const main = await h.mains.resume('s');
  const entered = latch(), hold = latch();
  h.accounts.mockImplementationOnce(async () => {
    entered.release();
    await hold.wait;
    return h.list();
  });
  const change = (source === 'main' ? main : h.session).configure({ account: h.b });
  await entered.wait;
  const work = main.retry();
  try { expect(h.stops.get('s')).toEqual(retrying); }
  finally { hold.release(); }
  const [, sent] = await Promise.all([change, work]);
  expect(h.prompts).toEqual([]);
  expect(sent).toBe(false);
  expect(h.registry.store.pending('s')).toEqual([]);
  expect(main.binding.info.account).toEqual(h.b);
  expect(h.stops.get('s')).toEqual(waiting);
  expect(main.stop).toEqual(waiting);
  expect(await main.retry()).toBe(true);
  expect(h.prompts).toEqual(['b']);
  expect(h.f.lastRequest()?.messages).toMatchObject([
    { source: 'system', content: [{ text: expect.stringContaining('【重试】') }] },
  ]);
});

it.each(['取消', '改期', '不变'])('手动重试发送中%s，旧 send 拒绝只可改写本次记录', async change => {
  const h = await setup();
  const main = await h.mains.resume('s');
  const entered = latch(), hold = latch();
  const failure = new Error('发送拒绝');
  vi.spyOn(h.session, 'send').mockImplementationOnce(async () => {
    entered.release();
    await hold.wait;
    throw failure;
  });
  const rejected = expect(main.retry()).rejects.toBe(failure);
  let expected: StopInfo | null;
  try {
    await entered.wait;
    expect(h.stops.get('s')).toEqual(retrying);
    if (change === '取消') main.cancelRetry();
    if (change === '改期') h.stops.set('s', { ...waiting, retryAt: now + 123 });
    expected = change === '不变' ? { ...waiting, state: 'stopped', reason: '恢复执行失败' } : h.stops.get('s');
  } finally { hold.release(); }
  await rejected;
  expect(h.stops.get('s')).toEqual(expected);
  expect(main.stop).toEqual(expected);
  expect(h.prompts).toEqual([]);
  expect(await main.retry()).toBe(true);
  expect(h.prompts).toEqual(['a']);
});

it('手动重试启动中取消，保留取消记录和队列，下一次点击仍可发送', async () => {
  const h = await setup();
  const main = await h.mains.observe('s');
  h.hooks.start = async () => { main.cancelRetry(); };
  const sent = await main.retry();
  expect(h.prompts).toEqual([]);
  expect(sent).toBe(false);
  expect(h.registry.store.pending('s')).toEqual([]);
  expect(h.stops.get('s')).toEqual({ ...retrying, state: 'stopped', retryAt: undefined });
  expect(main.stop).toEqual(h.stops.get('s'));
  expect(await main.retry()).toBe(true);
  expect(h.prompts).toEqual(['a']);
});

it('手动重试发现库中换号，不写 retrying 也不退回普通发送', async () => {
  const h = await setup();
  const main = await h.mains.observe('s');
  h.registry.store.save({ ...h.session.record, account: h.b });
  const send = vi.spyOn(main.session, 'send');
  expect(await main.retry()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
  expect(h.stops.get('s')).toEqual(waiting);
});

it('观察同 id 外来句柄立即拒绝，两端都不挂接、不改排期、不发送', async () => {
  const h = await setup();
  const other = await setup();
  const checks = [h, other].map(source => ({
    source, pin: source.stops.pin('s'),
    write: vi.spyOn(source.registry.store, 'writeStop'), erase: vi.spyOn(source.registry.store, 'deleteStop'),
    listen: vi.spyOn(source.stops, 'onChange'), watch: vi.spyOn(source.registry, 'watch'),
    events: vi.spyOn(source.session, 'events'), send: vi.spyOn(source.session, 'send'),
  }));
  try {
    // 防御性注入。正常 registry.session 不会返回另一个注册中心的本地句柄。
    vi.spyOn(h.registry, 'session').mockResolvedValueOnce(other.session);
    const result = await h.mains.observe('s').then(() => '挂接成功', error => error.code);
    expect(result).toBe('SESSION_CLOSED');
    for (const { source, pin, write, erase, listen, watch, events, send } of checks) {
      expect(source.mains.peek('s')).toBeUndefined();
      expect(source.registry.peekLocal('s') === source.session).toBe(true);
      expect(pin.current()).toBe(true);
      expect(source.stops.get('s')).toStrictEqual(waiting);
      expect(source.onChange.mock.calls).toEqual([['s', waiting]]);
      for (const spy of [write, erase, listen, watch, events, send]) expect(spy).not.toHaveBeenCalled();
      expect(source.registry.store.pending('s')).toEqual([]);
      expect(source.starts).toEqual([]);
      expect(source.prompts).toEqual([]);
      expect(source.f.requests).toHaveLength(0);
      expect(source.onError).not.toHaveBeenCalled();
    }
  } finally { for (const { pin } of checks) pin.release(); }
});

it('自动重试进入共用投递检查时仍须核对首次查询前的绑定', async () => {
  let replaced = false;
  const h = await setup({ hasBackground: () => {
    if (!replaced && h.mains.peek('s')) {
      replaced = true;
      h.session.record = { ...h.session.record, account: h.b };
      h.registry.store.save(h.session.record);
    }
    return false;
  } });
  await h.poll();
  expect(replaced).toBe(true);
  expect(h.prompts).toEqual([]);
  expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
  await h.retryOnce('b');
});

it('手动重试首次判忙时，已受理未开轮的消息优先于宿主空闲报告', async () => {
  const h = await setup({ driverOf: () => ({ alive: true, idle: true }) });
  const main = await h.mains.resume('s');
  await h.session.warm();
  vi.spyOn(h.session.live!, 'prompt').mockResolvedValueOnce(undefined);
  await main.send({ messageId: 'pending', content: [{ type: 'text', text: '先到' }] });
  expect(h.session.state().turn).toBeNull();
  expect(main.retryIdle().driver).toEqual({ alive: true, idle: false });
  expect(await main.retry()).toBe(false);
  expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
});

it('手动重试遇到会话暂停时不产生短暂的 retrying 广播', async () => {
  const h = await setup({ holding: id => id === 's' });
  const main = await h.mains.resume('s');
  expect(await main.retry()).toBe(false);
  expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
  expect(h.starts).toEqual([]);
});

it('手动 retry(false) 排在 session.configure 首次查账号之后，取消优先于换号回滚', async () => {
  const h = await setup();
  const main = await h.mains.resume('s');
  h.stops.set('s', { ...waiting, retryAt: now + 60_000, onReset: 'switch' });
  const entered = latch(), hold = latch();
  h.accounts.mockClear().mockImplementationOnce(async () => {
    entered.release();
    await hold.wait;
    return h.list();
  });
  const change = h.session.configure({ account: h.b });
  await entered.wait;
  const work = main.retry(false);
  try {
    expect(h.stops.get('s')?.state).toBe('retrying');
    main.cancelRetry();
  } finally { hold.release(); }
  const [, sent] = await Promise.all([change, work]);
  expect(sent).toBe(false);
  expect(h.starts).toEqual(['b']); // 换号自身启动 b，不能以启动次数推断消息交付。
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual({ ...retrying, retryAt: undefined, state: 'stopped', onReset: 'switch' });
  expect(main.stop).toEqual(h.stops.get('s'));
  expect(main.binding.info.account).toEqual(h.b);
  expect(await main.retry(false)).toBe(true);
  expect(h.prompts).toEqual(['b']);
});

it.each(['目录缺失', '取消', '正常'])('无句柄的到期会话查目录时%s，只在有效投递时创建句柄', async change => {
  let during: string | undefined;
  const h = await setup({ findCwd: async id => {
    during = (await h.registry.sessions()).find(s => s.sessionId === id)?.epoch;
    if (change === '取消') h.stops.clear(id);
    return change === '目录缺失' ? null : '/work';
  } });
  h.registry.forget(h.session);
  const listeners = h.registry['listeners'].size;
  await h.poll();
  expect(during).toBe('');
  expect(h.registry['listeners'].size).toBe(listeners);
  expect(h.prompts).toEqual(change === '正常' ? ['a'] : []);
  expect(h.registry['handles'].has('s')).toBe(change === '正常');
  expect(h.stops.get('s')?.state).toBe(change === '目录缺失' ? 'gave_up' : undefined);
  expect(h.onError).not.toHaveBeenCalled();
});

it.each(['换号', '同 id 重建再释放', '仅取句柄', '库中目录变化'])('无句柄的会话查目录期间%s，原轮询不能写 gave_up', async change => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const entered = latch(), hold = latch();
  const h = await setup({ findCwd: async () => { entered.release(); await hold.wait; return null; } });
  h.registry.forget(h.session);
  const work = h.poll();
  try {
    await entered.wait;
    if (change === '库中目录变化') h.registry.store.save({ ...h.registry.store.get('s')!, cwd: '/other' });
    if (change === '仅取句柄') await h.registry.session('s');
    if (change === '换号') await (await h.registry.session('s')).configure({ account: h.b });
    if (change === '同 id 重建再释放') {
      await (await h.registry.session('s')).remove();
      const replacement = await h.open();
      h.stops.set('s', waiting);
      h.registry.forget(replacement);
    }
  } finally { hold.release(); }
  await work;
  expect(h.stops.get('s')).toEqual(waiting);
  expect(h.prompts).toEqual([]);
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.onError).not.toHaveBeenCalled();
});

it.each(['目录不符', '账号复核中取消', '账号不可用', '账号复核中暂停'])(
  '无句柄的冷记录遇到%s，不留下句柄和观察者', async change => {
    let paused = false;
    const h = await setup({ cwdOf: () => change === '目录不符' ? '/other' : '/work', holding: () => paused });
    h.registry.forget(h.session);
    const listeners = h.registry['listeners'].size;
    h.accounts.mockImplementationOnce(async () => {
      if (change === '账号复核中取消') h.stops.clear('s');
      if (change === '账号复核中暂停') paused = true;
      return change === '账号不可用' ? [] : h.list();
    });
    await h.poll();
    expect(h.registry['handles'].has('s')).toBe(false);
    expect(h.registry['listeners'].size).toBe(listeners);
    expect(h.mains.peek('s')).toBeUndefined();
    expect(h.prompts).toEqual([]);
    expect(h.accounts).toHaveBeenCalledTimes(change === '目录不符' ? 0 : 1);
    expect(h.stops.get('s')).toEqual(change === '账号复核中取消' ? null : waiting);
    expect(h.onError).toHaveBeenCalledTimes(change === '账号不可用' ? 1 : 0);
  },
);

it('冷绑定只受同机同 id 删除影响，账号复核后才创建一次句柄', async () => {
  const h = await setup();
  h.registry.forget(h.session);
  const seen: boolean[] = [];
  h.accounts.mockImplementationOnce(async () => {
    seen.push(h.registry['handles'].has('s'));
    h.registry.notify({ kind: 'session.removed', machine: 'peer', sessionId: 's' });
    h.registry.notify({ kind: 'session.removed', machine: h.registry.machine, sessionId: 'other' });
    return h.list();
  });
  await h.poll();
  expect(seen).toEqual([false]);
  expect(h.prompts).toEqual(['a']);
  expect(h.mains.peek('s')?.session).toBe(h.registry.peekLocal('s'));
  expect(h.onError).not.toHaveBeenCalled();
});
