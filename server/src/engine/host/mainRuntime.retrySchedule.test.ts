import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { ResetActions, type ResetActionsOptions } from '../consumers/resetActions.js';
import { StopStore } from '../consumers/stops.js';
import { fixture } from '../runtime/fake-adapter.js';
import type { MainRetryActions } from './engineAvailability.js';
import { MainRuntime, type MainRuntimeOptions } from './mainRuntime.js';

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'rate_limit', state: 'waiting', account: 'a', reason: '限流', attempts: 2,
  at: now - 200, retryAt: now - 100, suggest: { account: 'b', remainPct: 80 },
};
const retrying = { ...waiting, state: 'retrying' as const, attempts: 3, at: now };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

// 先落文件再重开，轮询看到的 waiting 没有本进程的 set 或监听通知。
async function setup(overrides: Partial<MainRuntimeOptions> = {}, info = waiting, leading?: StopInfo) {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const seed = fixture(true, { database });
  try {
    const engine = await seed.registry.get(seed.type);
    const stops = new StopStore(seed.registry.store, { now: () => now });
    for (const id of leading ? ['first', 's'] : ['s']) {
      await engine.open({ sessionId: id, kind: 'chat', cwd: '/work', model: 'one' });
      stops.set(id, id === 's' ? info : leading!);
    }
  } finally { await seed.dispose(); }

  const f = fixture(true, { database });
  const { registry, adapter } = f;
  const jobs = new Map<string, InternalJob>();
  const onError = vi.fn(), onChange = vi.fn();
  const runtime = new MainRuntime({
    registry, now: () => now, onError, onChange,
    scheduler: {
      register(job) { jobs.set(job.id, job); },
      unregister: id => jobs.delete(id), upsertKeyed: vi.fn(),
    },
    shuttingDown: () => false, draining: () => false, holding: () => false,
    hasBackground: () => false, hasRunningDelegateJobs: () => false,
    isQuotaCompactActive: () => false, isHostCompacting: () => false,
    canResume: () => true, schedule: vi.fn(), markUnread: vi.fn(), stopDelivery: vi.fn(),
    ...overrides,
  });
  cleanups.push(() => runtime.dispose());
  const { stops, mains } = runtime;
  const prompts: string[] = [];
  const hooks: { start?(): Promise<void>; prompt?(): Promise<void> } = {};
  const create = adapter.createDriver;
  vi.spyOn(adapter, 'createDriver').mockImplementation(async context => {
    const driver = await create(context);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      await hooks.start?.();
      const live = await start(spec, emit);
      const prompt = live.prompt;
      live.prompt = async request => {
        prompts.push(spec.account.accountId);
        await hooks.prompt?.();
        return prompt(request);
      };
      return live;
    };
    return driver;
  });
  const list = adapter.accounts;
  const accounts = vi.spyOn(adapter, 'accounts');
  await runtime.start();
  expect(stops.get('s')).toStrictEqual(info);
  expect(registry.peekLocal('s')).toBeUndefined();
  async function poll() {
    await jobs.get('engine.retryPoll')!.run({} as JobCtx);
    await flush();
  }
  async function nextOnce(prior = 0) {
    accounts.mockClear();
    await poll();
    await poll();
    expect(accounts).toHaveBeenCalled();
    expect(prompts).toEqual(Array(prior + 1).fill('a'));
    expect(f.requests).toHaveLength(prior + 1);
    expect(stops.get('s')).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  }
  return { f, registry, runtime, mains, stops, prompts, hooks, list, accounts, onError, onChange, poll, nextOnce };
}

type Harness = Awaited<ReturnType<typeof setup>>;
const rewrites = ['清空再设', '改期再还原', '直接同值写'] as const;
function rewrite(stops: StopStore, how: typeof rewrites[number], info = waiting) {
  if (how === '清空再设') stops.clear('s');
  if (how === '改期再还原') stops.set('s', { ...info, retryAt: now + 900 });
  stops.set('s', structuredClone(info));
}

for (const how of rewrites) {
  it.each(['空目录', '抛错', '成功'])('早窗查目录 ' + how + ' 后%s，保留新排期到下一轮', async result => {
    const entered = latch(), hold = latch();
    const findCwd = vi.fn(async () => '/work' as string | null).mockImplementationOnce(async () => {
      entered.release();
      await hold.wait;
      if (result === '抛错') throw new Error('目录暂不可读');
      return result === '成功' ? '/work' : null;
    });
    const h = await setup({ findCwd });
    const work = h.poll();
    try { await entered.wait; rewrite(h.stops, how); }
    finally { hold.release(); }
    await work;
    expect(h.prompts).toEqual([]);
    expect(h.stops.get('s')).toStrictEqual(waiting);
    expect(h.accounts).not.toHaveBeenCalled();
    expect(h.registry.peekLocal('s')).toBeUndefined();
    expect(h.mains.peek('s')).toBeUndefined();
    await h.nextOnce();
    expect(findCwd).toHaveBeenCalledTimes(2);
  });

  it.each(['冷记录', '已有句柄'])('账号复核 ' + how + ' 时%s不得误投', async state => {
    const h = await setup();
    const existing = state === '已有句柄' ? await h.registry.session('s') : undefined;
    const entered = latch(), hold = latch();
    h.accounts.mockImplementationOnce(async () => { entered.release(); await hold.wait; return h.list(); });
    const work = h.poll();
    try { await entered.wait; rewrite(h.stops, how); }
    finally { hold.release(); }
    await work;
    expect(h.prompts).toEqual([]);
    expect(h.stops.get('s')).toStrictEqual(waiting);
    expect(h.registry.peekLocal('s')).toBe(existing);
    expect(h.mains.peek('s')).toBeUndefined();
    await h.nextOnce();
  });
}

it.each(['无改动', '不同会话', '保留新值', '换走又换回', '写入失败'])('目录等待期间%s，按真实排期决定是否发送', async change => {
  const entered = latch(), hold = latch();
  const h = await setup({ findCwd: async () => { entered.release(); await hold.wait; return '/work'; } });
  const session = await h.registry.session('s');
  const next = { ...waiting, retryAt: now + 100 };
  const work = h.poll();
  try {
    await entered.wait;
    if (change === '不同会话') h.stops.set('other', waiting);
    if (change === '保留新值') h.stops.set('s', next);
    if (change === '换走又换回') {
      const a = { ...session.record.account };
      await session.configure({ account: { ...a, accountId: 'b' } });
      await session.configure({ account: a });
    }
    if (change === '写入失败') {
      vi.spyOn(h.registry.store, 'writeStop').mockImplementationOnce(() => { throw new Error('只读'); });
      expect(() => h.stops.set('s', waiting)).toThrow('只读');
    }
  } finally { hold.release(); }
  await work;
  if (change === '换走又换回' || change === '保留新值') {
    expect(h.prompts).toEqual([]);
    expect(h.stops.get('s')).toStrictEqual(change === '换走又换回' ? waiting : next);
    if (change === '保留新值') h.stops.set('s', waiting);
    await h.nextOnce();
  } else {
    await h.poll();
    expect(h.prompts).toEqual(['a']);
    expect(h.stops.get('s')).toBeNull();
    expect(h.onError).not.toHaveBeenCalled();
  }
});

it.each(['空目录', '抛错'])('未改排期，查目录%s仍按原策略写 gave_up', async result => {
  const h = await setup({ findCwd: async () => {
    if (result === '抛错') throw new Error('未找到');
    return null;
  } });
  await h.poll();
  expect(h.stops.get('s')).toStrictEqual({ kind: 'rate_limit', state: 'gave_up', reason: '限流', attempts: 2, at: now });
  expect(h.prompts).toEqual([]);
});

it.each(['普通', 'switch', 'handoff', 'compact'] as const)('同轮前一会话同步重排后，%s 必须等下一轮', async action => {
  const info = action === '普通' ? waiting : { ...waiting, onReset: action };
  const leading = { ...waiting, onReset: 'switch' as const };
  const seen: string[] = [];
  const run = async (id: string) => {
    seen.push(id);
    if (id === 'first') rewrite(h.stops, '清空再设', info);
    h.stops.clear(id);
  };
  const h: Harness = await setup({ onReset: { switch: run, handoff: run, compact: run } }, info, leading);
  expect(h.stops.list().map(entry => entry.sessionId)).toEqual(['first', 's']);
  await h.poll();
  expect(seen).toEqual(['first']);
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toStrictEqual(info);
  if (action === '普通') await h.nextOnce();
  else {
    await h.poll();
    await h.poll();
    expect(seen).toEqual(['first', 's']);
    expect(h.prompts).toEqual([]);
    expect(h.onError).not.toHaveBeenCalled();
  }
});

it.each(['首次判忙', '查目录入口', '挂接观察者', '交给 retry 后'])('同步重排发生在%s，旧任务不能写 retrying', async phase => {
  let changed = false;
  let idleAfterAttach = 0;
  const replace = (at: string) => {
    if (!changed && phase === at) {
      changed = true;
      rewrite(h.stops, '直接同值写');
    }
  };
  const findCwd = vi.fn(async () => '/work');
  const h: Harness = await setup({
    hasBackground() {
      replace('首次判忙');
      if (h.mains.peek('s')) {
        idleAfterAttach++;
        replace('交给 retry 后');
      }
      return false;
    },
    cwdOf() { replace('查目录入口'); return undefined; },
    findCwd,
    optionsFor() { replace('挂接观察者'); return {}; },
  });
  await h.poll();
  expect(changed).toBe(true);
  expect(h.prompts).toEqual([]);
  expect(h.onChange.mock.calls).toStrictEqual([['s', waiting]]);
  if (phase === '首次判忙' || phase === '查目录入口') expect(findCwd).not.toHaveBeenCalled();
  if (phase === '挂接观察者') expect(idleAfterAttach).toBe(0);
  await h.nextOnce();
});

// N13 原先用晚挂的旧观察者触发投前实例复核。现在旧调用在入表前失败，
// 两道宿主终端防线另由 mainRuntime.observer.test.ts 的错配对照覆盖。
function n13Checks(h: Harness) {
  const store = h.registry.store;
  const write = vi.spyOn(store, 'writeStop'), erase = vi.spyOn(store, 'deleteStop');
  const waitingIdentity = store.readStopRow('s')!.identity;
  const owners: ReturnType<typeof h.registry.peekLocal>[] = [];
  h.onChange.mockImplementation((id: string) => {
    const session = h.registry.peekLocal(id);
    owners.push(h.mains.peek(id)?.session === session ? session : undefined);
  });
  return {
    waiting() {
      expect(store.readStop('s')).toStrictEqual(waiting);
      expect(h.stops.get('s')).toStrictEqual(waiting);
      expect(write).not.toHaveBeenCalled();
      expect(erase).not.toHaveBeenCalled();
      expect(h.onChange).not.toHaveBeenCalled();
      expect(h.prompts).toEqual([]);
      expect(h.f.requests).toHaveLength(0);
    },
    async afterFirstPoll() {
      const owner = h.registry.peekLocal('s');
      expect(owner).toBeDefined();
      expect(h.registry.isCurrent(owner!)).toBe(true);
      const main = h.mains.peek('s');
      expect(main?.session === owner).toBe(true);
      expect(main?.binding.info.epoch).toBe((await owner!.info()).epoch);
      expect(store.get('s')?.account).toEqual(owner!.record.account);
      expect(h.accounts).toHaveBeenCalled();
      h.accounts.mockClear();
      for (let round = 1; round <= 3; round++) {
        if (round > 1) await h.poll();
        expect(h.mains.peek('s') === main).toBe(true);
        expect(h.registry.peekLocal('s') === owner).toBe(true);
        expect(h.prompts).toEqual(['a']);
        expect(h.f.requests).toHaveLength(1);
        expect(h.onError).not.toHaveBeenCalled();
        expect(h.stops.get('s')).toBeNull();
        expect(store.readStop('s')).toBeUndefined();
        expect(store.pending('s')).toEqual([]);
        expect([...store.inflight()]).toEqual([]);
      }
      expect(h.accounts).not.toHaveBeenCalled();
      expect(h.f.lastRequest()?.messages).toMatchObject([{ source: 'system' }]);
      expect(write.mock.calls).toEqual([['s', retrying, now, waitingIdentity]]);
      const written = write.mock.results[0]!.value;
      expect(written).toMatchObject({ kind: 'stop', sessionId: 's', token: expect.any(String) });
      expect(erase.mock.calls).toEqual([['s', written]]);
      expect(h.onChange.mock.calls).toEqual([['s', retrying], ['s', null]]);
      expect(owners.map(session => session === owner)).toEqual([true, true]);
      await h.runtime.dispose();
      expect(h.mains.peek('s')).toBeUndefined();
      expect(h.stops['listeners'].has('s')).toBe(false);
      expect(h.stops['pinned'].size).toBe(0);
      expect(h.registry['listeners'].size).toBe(0);
      expect(h.registry['handles'].size).toBe(0);
      expect(h.onError).not.toHaveBeenCalled();
    },
  };
}

it.each(['保留新句柄', '仅冷记录'])('N13 %s，旧 resume 在新轮账号复核中返回，首轮由新观察者接管', async phase => {
  const onError = vi.fn(), optionsFor = vi.fn(() => ({ onError }));
  const h = await setup({ optionsFor });
  const old = await h.registry.session('s');
  const send = vi.spyOn(old, 'send');
  const oldEntered = latch(), oldHold = latch(), nextEntered = latch(), nextHold = latch();
  h.accounts.mockImplementationOnce(async () => { oldEntered.release(); await oldHold.wait; return h.list(); });
  const late = Promise.allSettled([h.mains.resume('s')]);
  try {
    expect(await Promise.race([oldEntered.wait, late])).toBeUndefined();
    expect(h.registry.store.readStop('s')).toStrictEqual(waiting);
    expect(h.f.requests).toHaveLength(0);
    await old.remove();
    expect(h.registry.store.readStop('s')).toBeUndefined();
    const engine = await h.registry.get(h.f.type);
    const next = await engine.open({ sessionId: 's', kind: 'chat', cwd: '/work', model: 'one' });
    expect(next.record.account).toEqual(old.record.account);
    expect(h.f.requests).toHaveLength(0);
    h.stops.set('s', waiting);
    if (phase === '仅冷记录') {
      await h.f.disposeEngine();
      h.f.registerEngine();
    }
    const existing = phase === '仅冷记录' ? undefined : next;
    expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
    h.onChange.mockClear();
    const checks = n13Checks(h);
    h.accounts.mockClear();
    h.accounts.mockImplementationOnce(async () => { nextEntered.release(); await nextHold.wait; return h.list(); });
    const poll = Promise.allSettled([h.poll()]);
    try {
      expect(await Promise.race([nextEntered.wait, poll])).toBeUndefined();
      oldHold.release();
      expect(await late).toMatchObject([{ status: 'rejected', reason: { code: 'SESSION_CLOSED' } }]);
      expect(optionsFor).not.toHaveBeenCalled();
      expect(h.mains.peek('s')).toBeUndefined();
      expect(h.registry.peekLocal('s') === existing).toBe(true);
      checks.waiting();
    } finally {
      nextHold.release();
      const [outcome] = await poll;
      if (outcome.status === 'rejected') throw outcome.reason;
    }
    const owner = h.registry.peekLocal('s');
    expect(owner === old).toBe(false);
    expect(owner === next).toBe(phase === '保留新句柄');
    await checks.afterFirstPoll();
    expect(send).not.toHaveBeenCalled();
    expect(optionsFor).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  } finally { oldHold.release(); nextHold.release(); await late; }
});

it('N13 对照，轮询前已订阅，注销重注后首轮直接接管且不调用旧 retry', async () => {
  const onError = vi.fn();
  const h = await setup({ optionsFor: () => ({ onError }) });
  const stale = await h.mains.resume('s');
  const send = vi.spyOn(stale.session, 'send');
  await h.f.disposeEngine();
  h.f.registerEngine();
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.registry.peekLocal('s')).toBeUndefined();
  h.accounts.mockClear();
  const called = vi.spyOn(stale, 'retry');
  const checks = n13Checks(h);
  checks.waiting();
  await h.poll();
  expect(h.registry.peekLocal('s') === stale.session).toBe(false);
  await checks.afterFirstPoll();
  expect(called).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it.each(['广播', '启动', 'prompt 后拒绝'])('retrying 交接后在%s重排，失效或拒绝均不覆盖新记录', async phase => {
  const h = await setup();
  const reset = () => rewrite(h.stops, '清空再设');
  if (phase === '广播') h.onChange.mockImplementationOnce(reset);
  if (phase === '启动') h.hooks.start = async () => reset();
  if (phase === 'prompt 后拒绝') h.hooks.prompt = async () => { reset(); throw new Error('拒发'); };
  await h.poll();
  expect(h.prompts).toEqual(phase === 'prompt 后拒绝' ? ['a'] : []);
  expect(h.f.requests).toHaveLength(0);
  expect(h.stops.get('s')).toStrictEqual(waiting);
  expect(h.mains.peek('s')?.stop).toStrictEqual(waiting);
  expect(h.onError).toHaveBeenCalledTimes(phase === 'prompt 后拒绝' ? 1 : 0);
  h.prompts.length = 0;
  h.onError.mockClear();
  h.hooks.prompt = h.hooks.start = undefined;
  await h.nextOnce();
});

it.each(['开轮前成功', '开轮后成功', '开轮后失败', '开轮后原样写回 retrying'])('%s，旧回合结束不能改写新记录', async phase => {
  const suggestAccount = vi.fn();
  const h = await setup({ optionsFor: () => ({ suggestAccount }) });
  const replacement = phase === '开轮后原样写回 retrying' ? retrying : waiting;
  const main = await h.mains.observe('s');
  if (phase === '开轮前成功') h.hooks.prompt = async () => rewrite(h.stops, '清空再设');
  else {
    h.f.script(phase === '开轮后失败'
      ? [{ kind: 'gate', id: 'hold' }, { kind: 'fail', code: 'RATE_LIMITED' }]
      : [{ kind: 'gate', id: 'hold' }]);
  }
  try {
    await h.poll();
    expect(h.prompts).toEqual(['a']);
    if (phase !== '开轮前成功') {
      expect(main.state.turn).not.toBeNull();
      expect(main.stop).toStrictEqual(retrying);
      rewrite(h.stops, '直接同值写', replacement);
    }
  } finally { h.f.release('hold'); }
  await flush();
  expect(main.state.turn).toBeNull();
  expect(suggestAccount).not.toHaveBeenCalled();
  expect(h.stops.get('s')).toStrictEqual(replacement);
  expect(main.stop).toStrictEqual(replacement);
  h.hooks.prompt = undefined;
  if (replacement === retrying) h.stops.set('s', waiting);
  await h.nextOnce(1);
});

function actionsFor(h: Harness, options: Partial<ResetActionsOptions> = {}) {
  const ok = { ok: true } as const;
  const instance = {};
  const account = { machine: h.registry.machine, type: h.f.type, accountId: 'a' };
  const ref = { ...account, accountId: 'b' };
  const handoff = vi.fn<ResetActionsOptions['handoffSession']>(() => ok);
  const change = vi.fn<ResetActionsOptions['switchSessionAccount']>(() => ok);
  const compact = vi.fn<ResetActionsOptions['compact']>(() => ok);
  const unread = vi.fn();
  const actions = new ResetActions({
    stops: h.stops, now: () => now, binding: () => ({ instance, account, cwd: '/work' }),
    paused: () => false, idle: () => true, isQuotaCompactActive: () => false,
    engineStatus: () => 'registered', markUnread: unread,
    accounts: () => [{ account: { ref, state: 'ready' }, isApi: false,
      quota: { account: ref, windows: [{ id: 'w', label: '正常', usedPercent: 20 }] } }],
    defaultConfig: () => ({ model: 'one', effort: 'medium' }), validateChoice: () => ok,
    validateCompact: () => ({ ok: true, models: 'mapped' }),
    handoffSession: handoff, switchSessionAccount: change, compact, retryOriginal: () => ok, ...options,
  });
  cleanups.push(() => actions.dispose());
  return { actions, handoff, change, compact, unread, account, instance };
}

it.each(['handoff', 'switch', 'compact'] as const)('到点 %s 在动作首次判忙中同值重排，交接前终止', async action => {
  const info = { ...waiting, onReset: action, ...(action === 'compact' && { onResetCompact: { account: 'b', model: 'two' } }) };
  const h: Harness = await setup({ onReset: {
    handoff: (id, stop) => d.actions.onReset.handoff(id, stop),
    switch: (id, stop) => d.actions.onReset.switch(id, stop),
    compact: (id, stop) => d.actions.onReset.compact(id, stop),
  } }, info);
  const idle = vi.fn(() => true).mockImplementationOnce(() => { rewrite(h.stops, '清空再设', info); return true; });
  const d = actionsFor(h, { idle });
  await h.poll();
  expect(idle).toHaveBeenCalled();
  const call = action === 'handoff' ? d.handoff : action === 'switch' ? d.change : d.compact;
  expect(call).not.toHaveBeenCalled();
  expect(h.stops.get('s')).toStrictEqual(info);
  await h.poll();
  expect(call).toHaveBeenCalledOnce();
  expect(h.onError).not.toHaveBeenCalled();
});

it.each(['查目录失败', '查目录成功', '预撤中重写', '预撤后晚退', '预撤后成功', '正常交付'])('真实交接动作%s，合法预撤只接管自己的写入', async phase => {
  const info = { ...waiting, onReset: 'handoff' as const };
  const h: Harness = await setup({ onReset: {
    handoff: (id, stop) => d.actions.onReset.handoff(id, stop), switch: vi.fn(), compact: vi.fn(),
  } }, info);
  const d: ReturnType<typeof actionsFor> = actionsFor(h, {
    binding: () => ({ instance: d.instance, account: d.account }),
    findCwd: async () => {
      await flush();
      if (phase.startsWith('查目录')) rewrite(h.stops, '改期再还原', info);
      if (phase === '查目录失败') throw new Error('目录错误');
      return '/work';
    },
  });
  const withdrawn: StopInfo = { ...info, state: 'stopped' };
  delete withdrawn.retryAt;
  delete withdrawn.onReset;
  if (phase === '预撤中重写') h.onChange.mockImplementationOnce(() => h.stops.set('s', withdrawn));
  if (phase.startsWith('预撤后')) d.handoff.mockImplementationOnce(async () => {
    await flush();
    h.stops.set('s', withdrawn);
    return phase === '预撤后成功' ? { ok: true } : { ok: false, error: '旧请求失败' };
  });
  await h.poll();
  const sent = phase === '正常交付' || phase.startsWith('预撤后');
  expect(d.handoff).toHaveBeenCalledTimes(sent ? 1 : 0);
  const expected = phase === '正常交付' ? null : phase.startsWith('查目录') ? info : withdrawn;
  expect(h.stops.get('s')).toStrictEqual(expected);
  expect(h.onError).not.toHaveBeenCalled();
});

it('动作复核回调同步重排后，注册未知也不能写中断或标未读', async () => {
  const info = { ...waiting, onReset: 'switch' as const };
  const h = await setup({}, info);
  let registered = false;
  const d = actionsFor(h, {
    engineStatus: () => { registered = true; return 'unknown'; },
    idle: () => {
      if (registered) rewrite(h.stops, '直接同值写', info);
      return true;
    },
  });
  await d.actions.onReset.switch('s', info);
  expect(registered).toBe(true);
  expect(h.stops.get('s')).toStrictEqual(info);
  expect(d.unread).not.toHaveBeenCalled();
});

it('动作从首次读时钟到读取绑定之间的重排，不能被深等吞掉', async () => {
  const info = { ...waiting, onReset: 'handoff' as const };
  const h = await setup({}, info);
  const d = actionsFor(h, {
    now: vi.fn(() => now).mockImplementationOnce(() => { rewrite(h.stops, '直接同值写', info); return now; }),
  });
  await d.actions.onReset.handoff('s', info);
  expect(d.handoff).not.toHaveBeenCalled();
  expect(h.stops.get('s')).toStrictEqual(info);
});

it('到点普通重试从绑定查询转到旧重试入口时，同值改写也撤销资格', async () => {
  const h = await setup();
  const retryOriginal = vi.fn<ResetActionsOptions['retryOriginal']>();
  const d: ReturnType<typeof actionsFor> = actionsFor(h, {
    binding: vi.fn<ResetActionsOptions['binding']>(() => ({ instance: d.instance, account: d.account }))
      .mockImplementationOnce(() => {
        rewrite(h.stops, '直接同值写');
        return { instance: d.instance, account: d.account };
      }),
    retryOriginal,
  });
  await d.actions.executeRetry('s', waiting, '/work');
  expect(retryOriginal).not.toHaveBeenCalled();
  await d.actions.executeRetry('s', waiting, '/work');
  expect(retryOriginal).toHaveBeenCalledOnce();
});

it.each(['gave_up 时间', 'gave_up 存储', 'retrying 存储'])('最后一次读取%s时重排，不让旧写入覆盖', async phase => {
  let reads = 0;
  let armed = false;
  const h: Harness = await setup({
    findCwd: async () => {
      if (!phase.startsWith('gave_up')) return '/work';
      armed = true;
      return null;
    },
    optionsFor() { armed = true; return {}; },
    now() {
      if (armed && ++reads === (phase === 'gave_up 时间' ? 1 : 2)) {
        armed = false;
        rewrite(h.stops, '直接同值写');
      }
      return now;
    },
  });
  await h.poll();
  expect(h.onChange.mock.calls).toStrictEqual([['s', waiting]]);
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toStrictEqual(waiting);
});

it('授权写入事务回滚不撤销仍在等待的轮询，也不通知观察者', async () => {
  const entered = latch(), hold = latch();
  const h = await setup({ findCwd: async () => { entered.release(); await hold.wait; return '/work'; } });
  const work = h.poll();
  try {
    await entered.wait;
    vi.spyOn(h.registry.store, 'finishInflight').mockImplementationOnce(() => { throw new Error('事务失败'); });
    expect(() => h.stops.set('s', { ...waiting, reason: '未提交' }, 'old')).toThrow('事务失败');
    expect(h.stops.get('s')).toStrictEqual(waiting);
    expect(h.onChange).not.toHaveBeenCalled();
  } finally { hold.release(); }
  await work;
  expect(h.prompts).toEqual(['a']);
  expect(h.stops.get('s')).toBeNull();
});

it('扫描后第一条暂停检查里重写同值，下一轮才执行到点动作', async () => {
  let checking = false;
  const handoff = vi.fn(async () => {});
  const info = { ...waiting, onReset: 'handoff' as const };
  const h: Harness = await setup({
    onReset: { handoff, compact: vi.fn(), switch: vi.fn() },
    holding(id) {
      if (checking && id === 's') {
        checking = false;
        rewrite(h.stops, '直接同值写', info);
      }
      return false;
    },
  }, info);
  checking = true;
  await h.poll();
  expect(handoff).not.toHaveBeenCalled();
  await h.poll();
  expect(handoff).toHaveBeenCalledOnce();
});

it('手动发送开轮后重排，旧回合只消耗原 retrying', async () => {
  const h = await setup();
  const main = await h.mains.observe('s');
  h.f.script([{ kind: 'gate', id: 'wait' }]);
  try {
    expect(await main.retry(false)).toBe(true);
    await flush();
    expect(main.state.turn).not.toBeNull();
    rewrite(h.stops, '清空再设');
  } finally { h.f.release('wait'); }
  await flush();
  expect(main.stop).toStrictEqual(waiting);
  expect(h.stops.get('s')).toStrictEqual(waiting);
  await h.nextOnce(1);
});

it('轻量 SQL 对照，未到期仅扫一表，冷成功一次，结束后不保留临时监听', async () => {
  const h = await setup();
  const later = { ...waiting, retryAt: now + 100 };
  h.stops.clear('s');
  h.registry.store.transaction(() => {
    for (let i = 0; i < 256; i++) h.stops.set('pending-' + i, later);
  });
  const sql = vi.spyOn(h.registry.store as unknown as { sql(query: string): unknown }, 'sql');
  let listeners = 0;
  const subscribe = h.stops.onChange.bind(h.stops);
  const listen = vi.spyOn(h.stops, 'onChange').mockImplementation((fn, id) => {
    const off = subscribe(fn, id);
    listeners++;
    return () => { listeners--; off(); };
  });
  const start = performance.now();
  await h.poll();
  const scanMs = performance.now() - start;
  expect(sql.mock.calls).toStrictEqual([['SELECT session_id,data FROM stops']]);
  expect(h.registry.peekLocal('s')).toBeUndefined();
  expect(h.accounts).not.toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
  expect(h.prompts).toEqual([]);
  h.stops.set('s', waiting);
  sql.mockClear();
  const coldStart = performance.now();
  await h.poll();
  const coldMs = performance.now() - coldStart;
  const coldSql = sql.mock.calls.length;
  expect(h.prompts).toEqual(['a']);
  await h.mains.release('s');
  expect(listeners).toBe(0);
  expect(h.stops.get('s')).toBeNull();
  console.info('retrySchedule cost', JSON.stringify({ scanMs, coldMs, coldSql }));
});

it.each(['gave_up', 'retrying'])('取存储时间时暂停，%s 不写临时状态', async phase => {
  let reads = 0, armed = false, paused = false;
  const h = await setup({
    holding: id => id === 's' && paused,
    findCwd: async () => {
      if (phase === 'retrying') return '/work';
      armed = true;
      return null;
    },
    optionsFor() { armed = true; return {}; },
    now() {
      if (armed && ++reads === 2) paused = true;
      return now;
    },
  });
  await h.poll();
  expect(paused).toBe(true);
  expect(h.onChange).not.toHaveBeenCalled();
  expect(h.stops.get('s')).toStrictEqual(waiting);
  expect(h.prompts).toEqual([]);
});

it('普通轮询已进入 retry 调用点时重排，不借后来观察者的同值镜像', async () => {
  const h = await setup();
  const main = await h.mains.observe('s');
  const send = main.retry.bind(main);
  const call = vi.spyOn(main, 'retry').mockImplementationOnce((...params) => {
    rewrite(h.stops, '直接同值写');
    return send(...params);
  });
  await h.poll();
  expect(call).toHaveBeenCalledOnce();
  expect(h.prompts).toEqual([]);
  expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
  await h.nextOnce();
});

it('手动重试取写入时间时同值改排，不让早先点击取得新排期', async () => {
  let armed = false, reads = 0;
  const h: Harness = await setup({ now() {
    if (armed && ++reads === 2) rewrite(h.stops, '直接同值写');
    return now;
  } });
  const main = await h.mains.observe('s');
  armed = true;
  expect(await main.retry(false)).toBe(false);
  expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
  expect(h.prompts).toEqual([]);
  await h.nextOnce();
});

it('压缩拒绝回写前，取存储时间时同值改排，旧错误不污染新排期', async () => {
  const info = { ...waiting, onReset: 'compact' as const, onResetCompact: { account: 'b', model: 'two' } };
  let armed = false;
  const h: Harness = await setup({ now() {
    if (armed) {
      armed = false;
      rewrite(h.stops, '直接同值写', info);
    }
    return now;
  } }, info);
  const d = actionsFor(h);
  d.compact.mockImplementationOnce(() => { armed = true; return { ok: false, error: '压缩失败' }; });
  await d.actions.onReset.compact('s', info);
  expect(d.compact).toHaveBeenCalledOnce();
  expect(h.stops.get('s')).toStrictEqual(info);
});

it.each(['失效回滚', '拒绝落盘'])('旧发送%s取时间时重排，保留同步写入的新排期', async phase => {
  const next = { ...waiting, retryAt: now + 900 };
  let armed = false;
  const h: Harness = await setup({ now() {
    if (armed) {
      armed = false;
      h.stops.set('s', next);
    }
    return now;
  } });
  if (phase === '失效回滚') h.hooks.start = async () => {
    await h.mains.release('s');
    armed = true;
  };
  else h.hooks.prompt = async () => { armed = true; throw new Error('拒发'); };
  await h.poll();
  expect(h.onChange.mock.calls).toEqual([['s', retrying], ['s', next]]);
  expect(h.stops.get('s')).toStrictEqual(next);
  expect(h.prompts).toEqual(phase === '失效回滚' ? [] : ['a']);
  expect(h.onError).toHaveBeenCalledTimes(phase === '失效回滚' ? 0 : 1);
});

it('动作确认写入时同步关闭，未知引擎不得再写入或标未读', async () => {
  const info = { ...waiting, onReset: 'switch' as const };
  const h = await setup({}, info);
  let closing = false;
  const d: ReturnType<typeof actionsFor> = actionsFor(h, {
    engineStatus: () => { closing = true; return 'unknown'; },
    idle: () => { if (closing) d.actions.dispose(); return true; },
  });
  await d.actions.onReset.switch('s', info);
  expect(closing).toBe(true);
  expect(h.stops.get('s')).toStrictEqual(info);
  expect(d.unread).not.toHaveBeenCalled();
});

it('写中断通知里原样重写，后来的中断不能被前一次标未读', async () => {
  const info = { ...waiting, onReset: 'switch' as const };
  const h = await setup({}, info);
  const d = actionsFor(h, { engineStatus: () => 'unknown' });
  h.onChange.mockImplementationOnce((id, next) => h.stops.set(id, next));
  await d.actions.onReset.switch('s', info);
  expect(h.onChange).toHaveBeenCalledTimes(2);
  expect(h.stops.get('s')?.kind).toBe('interrupted');
  expect(d.unread).not.toHaveBeenCalled();
});

// 完整权威目录与 d2 共用一个宿主。冷记录到句柄使用同一实例标识，不为查询创建句柄。
async function withDirectory(overrides: Partial<MainRuntimeOptions> = {}, info = waiting, leading?: StopInfo) {
  const instances = new Map<string, object>();
  const directory = vi.fn<MainRetryActions['directory']>(() => ({
    loaded: true, engines: new Map([[h.f.type, 'registered' as const]]),
  }));
  const markUnread = vi.fn();
  const compact = vi.fn<MainRetryActions['compact']>(() => ({ ok: true }));
  const switchSessionAccount = vi.fn<MainRetryActions['switchSessionAccount']>(() => ({ ok: true }));
  const handoffSession = vi.fn<MainRetryActions['handoffSession']>(() => ({ ok: true }));
  const h: Harness = await setup({
    ...overrides, markUnread,
    retryActions: {
      directory, compact, switchSessionAccount, handoffSession,
      binding(id) {
        const session = h.registry.peekLocal(id);
        const record = session?.record ?? h.registry.store.get(id);
        if (!record) return;
        if (!instances.has(id)) instances.set(id, {});
        return { instance: instances.get(id)!, account: record.account, cwd: record.cwd,
          turnId: session?.current.lastTurn?.turnId };
      },
      accounts: from => {
        const ref = { ...from, accountId: 'b' };
        return [{ account: { ref, state: 'ready' }, isApi: false,
          quota: { account: ref, windows: [{ id: 'w', label: '剩余', usedPercent: 20 }] } }];
      },
      validateCompact: () => ({ ok: true, models: 'mapped' }),
      defaultConfig: () => ({ model: 'one', effort: 'medium' }),
      validateChoice: () => ({ ok: true }),
    },
  }, info, leading);
  return { ...h, directory, markUnread, compact, switchSessionAccount, handoffSession };
}

type Full = Awaited<ReturnType<typeof withDirectory>>;

it.each(rewrites)('权威目录冷挂接时%s，旧轮不能清掉内容相同的新排期', async how => {
  const h: Full = await withDirectory({ optionsFor: () => { rewrite(h.stops, how); return {}; } });
  const erase = vi.spyOn(h.registry.store, 'deleteStop');
  await h.poll();
  expect(h.accounts).toHaveBeenCalledOnce();
  expect(h.mains.peek('s')?.session).toBe(h.registry.peekLocal('s'));
  expect(h.mains.peek('s')?.stop).toStrictEqual(waiting);
  expect(erase).toHaveBeenCalledTimes(how === '清空再设' ? 1 : 0);
  expect(h.onChange.mock.calls.map(([, info]) => info?.state ?? null)).toEqual(
    how === '清空再设' ? [null, 'waiting'] : how === '改期再还原' ? ['waiting', 'waiting'] : ['waiting']);
  expect(h.f.requests).toHaveLength(0);
  expect(h.stops.get('s')).toStrictEqual(waiting);
  await h.nextOnce();
  expect(erase).toHaveBeenCalledTimes(how === '清空再设' ? 2 : 1);
});

it.each(['普通', 'switch', 'handoff', 'compact'] as const)('权威目录同轮较早动作重写%s，等待下一轮重新核验', async action => {
  const info: StopInfo = action === '普通' ? waiting : { ...waiting, onReset: action,
    ...(action === 'compact' && { onResetCompact: { account: 'b', model: 'two' } }) };
  const h = await withDirectory({}, info, { ...waiting, onReset: 'switch' });
  h.switchSessionAccount.mockImplementationOnce(id => {
    rewrite(h.stops, '直接同值写', info);
    h.stops.clear(id);
    return { ok: true };
  });
  const erase = vi.spyOn(h.registry.store, 'deleteStop');
  await h.poll();
  expect(erase.mock.calls).toStrictEqual([['first', undefined]]);
  expect(h.stops.get('s')).toStrictEqual(info);
  expect(h.registry.peekLocal('s')).toBeUndefined();
  expect(h.accounts).not.toHaveBeenCalled();
  expect(h.switchSessionAccount.mock.calls.map(([id]) => id)).toEqual(['first']);
  expect(h.handoffSession).not.toHaveBeenCalled();
  expect(h.compact).not.toHaveBeenCalled();
  expect(h.f.requests).toHaveLength(0);
  if (action === '普通') await h.nextOnce();
  else {
    h.switchSessionAccount.mockClear();
    await h.poll();
    const call = action === 'switch' ? h.switchSessionAccount : action === 'compact' ? h.compact : h.handoffSession;
    expect(call).toHaveBeenCalledOnce();
    expect(h.onError).not.toHaveBeenCalled();
  }
});

it.each(['未就绪', '转未知', '抛错', '注册'])('权威目录查空后已同值重排，旧轮不再查询%s快照', async phase => {
  const entered = latch(), hold = latch();
  const h = await withDirectory({ findCwd: async () => { entered.release(); await hold.wait; return null; } });
  const erase = vi.spyOn(h.registry.store, 'deleteStop');
  const work = h.poll();
  try {
    await entered.wait;
    rewrite(h.stops, '直接同值写');
    if (phase === '未就绪') h.directory.mockReturnValue(null);
    if (phase === '转未知') h.directory.mockReturnValue({ loaded: true, engines: new Map() });
    if (phase === '抛错') h.directory.mockImplementation(() => { throw new Error('旧快照不可读'); });
  } finally { hold.release(); }
  await work;
  expect(h.onError).not.toHaveBeenCalled();
  expect(h.directory).toHaveBeenCalledOnce();
  expect(h.markUnread).not.toHaveBeenCalled();
  expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
  expect(h.stops.get('s')).toStrictEqual(waiting);
  expect(erase).not.toHaveBeenCalled();
  expect(h.registry.peekLocal('s')).toBeUndefined();
});

it('权威目录同步返回未知前同值改排，旧轮不能交给动作回退', async () => {
  const h = await withDirectory();
  h.directory.mockImplementationOnce(() => {
    rewrite(h.stops, '直接同值写');
    return { loaded: true, engines: new Map() };
  });
  const reset = vi.spyOn(h.runtime.actions!, 'executeRetry');
  await h.poll();
  expect(reset).not.toHaveBeenCalled();
  expect(h.markUnread).not.toHaveBeenCalled();
  expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
  await h.nextOnce();
});

it.each(['未装配目录', '权威目录'])('热点 SQL 对照 %s，同一在场会话连续三次到期重试', async mode => {
  const h = mode === '权威目录' ? await withDirectory() : await setup();
  await h.poll();
  expect(h.prompts).toEqual(['a']);
  const sql = vi.spyOn(h.registry.store as unknown as { sql(query: string): unknown }, 'sql');
  const samples: number[] = [];
  const batchSql = "SELECT session_id,token FROM journal_identity WHERE kind='stop' AND session_id IN (SELECT value FROM json_each(?))";
  for (let i = 0; i < 3; i++) {
    h.stops.set('s', waiting);
    sql.mockClear();
    await h.poll();
    samples.push(sql.mock.calls.length);
    expect(sql.mock.calls.filter(([query]) => query === batchSql)).toHaveLength(1);
    const queries = sql.mock.calls.map(([query]) => query.trim().replace(/\s+/g, ' '));
    const matching = (prefix: string) => queries.filter(query => query.startsWith(prefix));
    const once = (prefix: string) => {
      const hits = matching(prefix);
      expect(hits).toHaveLength(1);
      return hits[0]!;
    };

    once('SELECT s,attempt FROM delivery_receipts INDEXED BY ');
    const sessionRead = 'SELECT data FROM sessions WHERE id=?';
    const bindingRead = "SELECT json_extract(a.data, '$.account.machine', '$.account.type', '$.account.accountId', '$.cwd') AS fields FROM sessions a WHERE a.id=?";
    expect(queries.filter(query => query === sessionRead)).toHaveLength(3);
    expect(queries.filter(query => query === bindingRead)).toHaveLength(1);
    expect(matching('SELECT 1 FROM delivery_receipts ')).toHaveLength(4);
    expect(matching('PRAGMA ')).toEqual([
      'PRAGMA synchronous=FULL', 'PRAGMA synchronous', 'PRAGMA synchronous=NORMAL', 'PRAGMA synchronous',
    ]);
    once('SELECT 1 FROM stops st JOIN journal_identity ');
    const attempt = once('INSERT INTO delivery_attempts(');
    const binding = queries.indexOf(attempt) + 1;
    expect(queries[binding]).toBe(bindingRead);
    expect(queries[binding + 1]).toBe(once('INSERT INTO delivery_bindings('));
    once('INSERT INTO delivery_origins(');
    const head = once('INSERT INTO delivery_receipts(');
    expect(head).toContain("'prompt',0,?,'reserved'");
    expect(head).not.toContain('FROM inputs');
    once("UPDATE delivery_receipts SET state='confirmed'");
    once('UPDATE delivery_origins SET payload=NULL');

    // 两种目录配置的监听者集合不同；写卡和删卡通知都要防同步重入或跨连接改卡。
    const stopReads = (part: string[]) => part.filter(query =>
      query.startsWith("SELECT data,(SELECT token FROM journal_identity WHERE kind='stop'")).length;
    const write = queries.indexOf(once('UPDATE stops SET '));
    const reserve = queries.indexOf('PRAGMA synchronous=FULL');
    const clear = queries.indexOf(once('DELETE FROM stops '));
    expect(stopReads(queries)).toBe(mode === '权威目录' ? 18 : 10);
    expect([
      stopReads(queries.slice(0, write)), stopReads(queries.slice(write + 1, reserve)), stopReads(queries.slice(clear + 1)),
    ]).toEqual(mode === '权威目录' ? [8, 6, 4] : [4, 4, 2]);
    expect(h.stops.get('s')).toBeNull();
  }
  expect(h.prompts).toEqual(['a', 'a', 'a', 'a']);
  expect(h.onError).not.toHaveBeenCalled();
  // 每轮固定 17 次：批查、绑定读、未决检查、同步设置与读回、令牌与预留、开轮确认。
  const fixed = 1 + 1 + 4 + 4 + 5 + 2;
  // 目录模式在挂接观察者时和异步检查返回后各核对一次等待记录。
  const rechecks = mode === '权威目录' ? 9 : 4;
  expect(samples.map(total => total - fixed - rechecks)).toEqual(Array(3).fill(mode === '权威目录' ? 31 : 28));
  expect(samples).toEqual(Array(3).fill(mode === '权威目录' ? 57 : 49));
  console.info('hot SQL', mode, samples);
});

it('同一行多方持有，清除在同步通知前失效，旧释放不伤新排期', async () => {
  const h = await setup();
  const first = h.stops.pin('s'), second = h.stops.pin('s');
  first.release();
  expect(first.current()).toBe(false);
  first.release();
  expect(second.current()).toBe(true);
  const events: boolean[] = [];
  const created: ReturnType<StopStore['pin']>[] = [];
  const off = h.stops.onChange((_id, row) => {
    events.push(second.current());
    if (row) created.push(h.stops.pin('s'));
  }, 's');
  try {
    rewrite(h.stops, '清空再设');
    expect(events).toEqual([false, false]);
    second.release();
    expect(created[0].current()).toBe(true);
    h.stops.set('s', waiting);
    expect(created[0].current()).toBe(false);
    expect(created[1].current()).toBe(true);
  } finally { off(); for (const item of created) item.release(); }
});

it('重试接手已失效的轮询凭证时，同值镜像也不能发起写入', async () => {
  const h = await setup();
  const main = await h.mains.observe('s');
  const scan = h.stops.pin('s');
  const send = vi.spyOn(main.session, 'send');
  try {
    rewrite(h.stops, '直接同值写');
    expect(await main.retry(true, undefined, scan.current)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(h.onChange.mock.calls).toEqual([['s', waiting]]);
    expect(h.prompts).toEqual([]);
  } finally { scan.release(); }
  await h.nextOnce();
});

it.each(['正常跳过', '暂停余项', '等待时关闭'])('扫描%s，整轮凭证都释放', async phase => {
  const entered = latch(), hold = latch();
  let paused = false;
  const h = await setup({
    holding: () => paused,
    hasBackground: () => phase === '正常跳过',
    findCwd: async () => { entered.release(); await hold.wait; return '/work'; },
  }, waiting, waiting);
  const checks: (() => boolean)[] = [];
  const pin = h.stops.pin.bind(h.stops);
  vi.spyOn(h.stops, 'pin').mockImplementation(id => {
    const guard = pin(id);
    checks.push(guard.current);
    return guard;
  });
  const work = h.poll();
  let close: Promise<void> | undefined;
  try {
    if (phase !== '正常跳过') {
      await entered.wait;
      expect(checks.map(fn => fn())).toEqual([true, true]);
      if (phase === '等待时关闭') {
        close = h.runtime.dispose();
        expect(checks.map(fn => fn())).toEqual([false, false]);
      } else paused = true;
    }
  } finally { hold.release(); await work; await close; }
  expect(checks.map(fn => fn())).toEqual([false, false]);
  expect(h.prompts).toEqual([]);
  expect(h.onError).not.toHaveBeenCalled();
});

it('重试失败读取账号建议时同步重排，新排期不接旧回合的错误', async () => {
  const suggest = vi.fn(() => { rewrite(h.stops, '直接同值写'); return undefined; });
  const h: Harness = await setup({ optionsFor: () => ({ suggestAccount: suggest }) });
  h.f.script([{ kind: 'fail', code: 'RATE_LIMITED' }]);
  await h.poll();
  expect(suggest).toHaveBeenCalledOnce();
  expect(h.prompts).toEqual(['a']);
  expect(h.stops.get('s')).toStrictEqual(waiting);
  await h.nextOnce(1);
});

it('动作开始等待时释放入口凭证，关停立即撤销后继守卫', async () => {
  const info = { ...waiting, onReset: 'switch' as const };
  const h = await setup({}, info);
  const d = actionsFor(h);
  const pin = vi.spyOn(h.stops, 'pin');
  const hold = latch();
  d.change.mockImplementationOnce(async () => { await hold.wait; return { ok: true }; });
  const work = d.actions.onReset.switch('s', info);
  try {
    expect(d.change).toHaveBeenCalledOnce();
    const guard = d.change.mock.calls[0][3];
    const captured = pin.mock.results[0];
    if (captured.type !== 'return') throw new Error('未取得排期凭证');
    expect(captured.value.current()).toBe(false);
    expect(guard.current()).toBe(true);
    d.actions.dispose();
    expect(guard.current()).toBe(false);
  } finally { hold.release(); await work; }
  expect(h.stops.get('s')).toStrictEqual(info);
});

it('上一项已跳过而下一项仍在等待时，两个 Map 只持有未完成项', async () => {
  const entered = latch(), hold = latch();
  const h = await setup({
    hasBackground: id => id === 'first',
    findCwd: async () => { entered.release(); await hold.wait; return '/work'; },
  }, waiting, waiting);
  const inUse = h.stops['pinned'];
  const pending = h.runtime['poller']!['pending'];
  const work = h.poll();
  try {
    await entered.wait;
    expect([...inUse.keys()]).toEqual(['s']);
    expect([...pending.keys()]).toEqual(['s']);
    for (let i = 0; i < 100; i++) h.stops.pin('disposed-' + i).release();
    expect(inUse.size).toBe(1);
  } finally { hold.release(); await work; }
  expect(inUse.size).toBe(0);
  expect(pending.size).toBe(0);
  expect(h.prompts).toEqual(['a']);
});

it('权威目录查询中立即关闭，凭证和轮询入口同步注销，只读等待在宽限截止结束', async () => {
  const entered = latch(), hold = latch();
  const removed = vi.fn();
  const h = await withDirectory({
    shutdownGraceMs: 5,
    findCwd: async () => { entered.release(); await hold.wait; return '/work'; },
  });
  const poller = h.runtime['poller']!;
  const unregister = vi.spyOn(poller['options'].scheduler, 'unregister');
  const off = h.stops.onChange(removed);
  const work = h.poll();
  try {
    await entered.wait;
    const close = h.runtime.dispose();
    expect(unregister).toHaveBeenCalledWith('engine.retryPoll');
    expect(h.stops['pinned'].size).toBe(0);
    expect(poller['pending'].size).toBe(0);
    await Promise.all([close, work]);
    expect(h.runtime['running'].size).toBe(0);
    expect(h.stops['listeners'].has('s')).toBe(false);
    expect(poller['retrying'].size).toBe(0);
    expect(h.registry['handles'].size).toBe(0);
  } finally { hold.release(); off(); }
  await flush();
  expect(removed).not.toHaveBeenCalled();
  expect(h.accounts).not.toHaveBeenCalled();
  expect(h.onError).not.toHaveBeenCalled();
  expect(h.prompts).toEqual([]);
});

it('权威目录交给 retry 的同步边界被改回同值，保留原有改期监听', async () => {
  const h = await withDirectory();
  const main = await h.mains.observe('s');
  const run = main.retry.bind(main);
  const invoke = vi.spyOn(main, 'retry').mockImplementationOnce((...params) => {
    rewrite(h.stops, '改期再还原');
    return run(...params);
  });
  const erase = vi.spyOn(h.registry.store, 'deleteStop');
  await h.poll();
  expect(invoke).toHaveBeenCalledOnce();
  expect(h.prompts).toEqual([]);
  expect(h.f.requests).toHaveLength(0);
  expect(erase).not.toHaveBeenCalled();
  expect(h.onChange.mock.calls.map(([, info]) => info?.state)).toEqual(['waiting', 'waiting']);
  expect(h.stops.get('s')).toStrictEqual(waiting);
  await h.nextOnce();
});

it('权威目录下旧轮开轮后写回相同 retrying，后续 64 帧无附加 SQL 且结束不清新记录', async () => {
  let frames = 0;
  const h = await withDirectory({ optionsFor: () => ({
    onEvent(event) { if (event.kind === 'message') frames++; },
  }) });
  h.f.script([{ kind: 'gate', id: 'frames' },
    ...Array.from({ length: 64 }, (_, i) => ({ kind: 'text' as const, text: 'f' + i })),
    { kind: 'gate', id: 'finish' }]);
  const erase = vi.spyOn(h.registry.store, 'deleteStop');
  try {
    await h.poll();
    expect(h.prompts).toEqual(['a']);
    expect(h.mains.peek('s')?.state.turn).not.toBeNull();
    rewrite(h.stops, '直接同值写', retrying);
    const sql = vi.spyOn(h.registry.store as unknown as { sql(query: string): unknown }, 'sql');
    const initial = frames;
    h.f.release('frames');
    await flush();
    expect(frames - initial).toBe(64);
    // 帧序号已并入 INSERT RETURNING；每帧严格三条：帧、位置索引、会话版本。
    const stopReads = sql.mock.calls.filter(([query]) => /\bstops\b/i.test(query));
    console.info('message frames', frames - initial, 'SQL', sql.mock.calls.length, 'stops', stopReads.length);
    expect(stopReads).toEqual([]);
    expect(sql).toHaveBeenCalledTimes(64 * 3);
    for (const prefix of ['INSERT INTO frames', 'INSERT OR IGNORE INTO locations', 'UPDATE sessions']) {
      expect(sql.mock.calls.filter(([query]) => query.trimStart().startsWith(prefix))).toHaveLength(64);
    }
  } finally { h.f.release('frames'); h.f.release('finish'); }
  await flush();
  expect(h.mains.peek('s')?.state.turn).toBeNull();
  expect(erase).not.toHaveBeenCalled();
  expect(h.onChange.mock.calls).toEqual([['s', retrying], ['s', retrying]]);
  expect(h.stops.get('s')).toStrictEqual(retrying);
  expect(h.onError).not.toHaveBeenCalled();
});
