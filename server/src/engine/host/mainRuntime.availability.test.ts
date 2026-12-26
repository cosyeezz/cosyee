import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { fault } from '../contract.js';
import { fakeAdapter, fixture } from '../runtime/fake-adapter.js';
import { registerTestEngineProfile } from '../spec.js';
import type { EngineDirectory, MainRetryActions } from './engineAvailability.js';
import { MainRuntime, type MainRuntimeOptions } from './mainRuntime.js';

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'rate_limit', reason: '限额', state: 'waiting', attempts: 2, account: 'a', at: now - 5, retryAt: now,
  suggest: { account: 'b', remainPct: 50 },
};
const interrupted = (type: string): StopInfo => ({
  kind: 'interrupted', reason: '会话引擎不可用：' + type, state: 'stopped', attempts: 0, at: now,
});
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.useRealTimers(); vi.restoreAllMocks(); }
});

function latch() {
  let release!: () => void, reject!: (error: unknown) => void;
  const wait = new Promise<void>((resolve, fail) => { release = resolve; reject = fail; });
  return { wait, release, reject };
}

function setup(overrides: Partial<MainRuntimeOptions> = {}, database = ':memory:') {
  const f = fixture(true, { database });
  const { registry, adapter } = f;
  const { store } = registry;
  const jobs = new Map<string, InternalJob>();
  const timers = new Map<string, () => Promise<void>>();
  const poll = async () => { await jobs.get('engine.retryPoll')!.run({} as JobCtx); };
  const onChange = vi.fn(), markUnread = vi.fn(), onError = vi.fn();
  const engines = new Map<string, 'registered' | 'unavailable'>([[f.type, 'registered']]);
  const directory = vi.fn((): EngineDirectory | null => ({ loaded: true, engines }));
  const identities = new Map<string, object>();
  const compact = vi.fn<MainRetryActions['compact']>(() => ({ ok: true }));
  const handoffSession = vi.fn<MainRetryActions['handoffSession']>(() => ({ ok: true }));
  const switchSessionAccount = vi.fn<MainRetryActions['switchSessionAccount']>(() => ({ ok: true }));
  const retryActions: MainRetryActions = {
    directory, compact, handoffSession, switchSessionAccount,
    binding(id) {
      const session = registry.peekLocal(id);
      const record = session?.record ?? store.get(id);
      if (!record) return;
      if (!identities.has(id)) identities.set(id, {});
      return { instance: identities.get(id)!, account: record.account, cwd: record.cwd || undefined,
        turnId: session?.current.lastTurn?.turnId };
    },
    accounts: from => [{
      account: { ref: { ...from, accountId: 'b' }, state: 'ready' }, isApi: false,
      quota: { account: { ...from, accountId: 'b' }, windows: [{ id: 'test', label: '额度', usedPercent: 20 }] },
    }],
    validateCompact: () => ({ ok: true, models: 'mapped' }),
    defaultConfig: () => ({ model: 'one', effort: 'medium' }),
    validateChoice: () => ({ ok: true }),
  };
  const runtime = new MainRuntime({
    registry, retryActions, onChange, markUnread, onError, now: () => now,
    scheduler: {
      register(job) { jobs.set(job.id, job); },
      unregister: id => jobs.delete(id), upsertKeyed: vi.fn(),
    },
    schedule(id, _, run) {
      timers.set(id, async () => { timers.delete(id); await run(); });
      return () => { timers.delete(id); };
    },
    canResume: () => true, stopDelivery: vi.fn(), shuttingDown: () => false,
    draining: () => false, holding: () => false, hasBackground: () => false,
    hasRunningDelegateJobs: () => false, isQuotaCompactActive: () => false, isHostCompacting: () => false,
    ...overrides,
  });
  cleanups.push(() => runtime.dispose());
  const { stops, mains } = runtime;
  function seed(sessionId = 's', type = f.type, stop: StopInfo = waiting, kind = 'chat', cwd = '/work') {
    store.save({ sessionId, kind, cwd, model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1,
      account: { type, machine: registry.machine, accountId: 'a' } });
    stops.set(sessionId, stop);
  }
  function register(type: string) {
    const other = fakeAdapter(registry.machine, false);
    registerTestEngineProfile(type);
    registry.register({ ...other.adapter, type, accounts: async () => (await other.adapter.accounts())
      .map(account => ({ ...account, ref: { ...account.ref, type } })) });
    engines.set(type, 'registered');
    return other;
  }
  const accounts = vi.spyOn(adapter, 'accounts');
  const prompts: string[] = [];
  const hooks: { start?(): Promise<void>; prompt?(): Promise<void> } = {};
  const create = adapter.createDriver;
  vi.spyOn(adapter, 'createDriver').mockImplementation(async context => {
    const driver = await create(context);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      if (hooks.start) await hooks.start();
      const live = await start(spec, emit);
      const prompt = live.prompt;
      live.prompt = async request => {
        prompts.push(spec.account.accountId);
        if (hooks.prompt) await hooks.prompt();
        await prompt(request);
      };
      return live;
    };
    return driver;
  });
  return { f, registry, store, runtime, mains, stops, poll, jobs, timers, seed, register, identities,
    directory, engines, accounts, onChange, markUnread, onError, compact, handoffSession, switchSessionAccount, prompts, hooks };
}

it('文件库重开，未就绪和故障保留原排期，到期等号判断未知早于缺目录，重新注册不复活已停止记录', async () => {
  const file = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const old = setup({}, file);
  old.seed('future', 'next');
  old.seed('s');
  old.store.start('s', { turnId: 'old', startedAt: 1, startedBy: 'message', messageIds: ['old'] });
  await old.runtime.dispose();
  let time = now - 1;
  const cwdOf = vi.fn(() => undefined);
  const findCwd = vi.fn(async (id: string) => id === 's' ? '/work' : null);
  const h = setup({ now: () => time, cwdOf, findCwd }, file);
  await h.runtime.start();
  expect([...h.jobs.keys()]).toEqual(['engine.retryPoll']);
  expect(h.timers.size).toBe(0);
  expect(h.markUnread.mock.calls).toEqual([['s']]);
  h.markUnread.mockClear();
  await h.poll();
  expect(h.directory).not.toHaveBeenCalled();
  time = now;
  const failure = new Error('注册目录暂时不可读');
  for (const snapshot of [null, { loaded: false } as const, failure]) {
    h.directory.mockImplementation(() => {
      if (snapshot instanceof Error) throw snapshot;
      return snapshot;
    });
    await h.poll();
    expect(h.stops.get('future')).toStrictEqual(waiting);
    expect(h.stops.get('s')).toStrictEqual(waiting);
    expect(h.onChange).not.toHaveBeenCalled();
  }
  expect(h.onError).toHaveBeenCalledWith('s', failure);
  h.directory.mockImplementation(() => ({ loaded: true, engines: h.engines }));
  h.engines.set(h.f.type, 'unavailable');
  await h.poll();
  expect(h.stops.get('future')).toStrictEqual(interrupted('next'));
  expect(h.stops.get('s')).toStrictEqual(waiting);
  expect(h.markUnread.mock.calls).toEqual([['future']]);
  expect(cwdOf).not.toHaveBeenCalled();
  expect(findCwd).not.toHaveBeenCalled();
  expect(h.accounts).not.toHaveBeenCalled();
  expect(h.registry['handles'].size).toBe(0);
  expect(h.mains.peek('future')).toBeUndefined();
  await h.runtime.dispose();

  const current = setup({}, file);
  const next = current.register('next');
  await current.runtime.start();
  await current.poll();
  expect(current.prompts).toEqual(['a']);
  expect(current.stops.get('future')).toStrictEqual(interrupted('next'));
  expect(next.requests).toHaveLength(0);
  current.stops.set('future', waiting);
  await current.poll();
  await current.poll();
  expect(next.requests).toHaveLength(1);
  expect(current.stops.get('future')).toBeNull();
  expect(current.onError).not.toHaveBeenCalled();
});

it('七个正式类型与扩展按完整目录投递，缺可选能力不查 describe、探测或局部列表', async () => {
  const h = setup();
  const list = vi.spyOn(h.registry, 'list');
  const types = ['claude', 'codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli', 'extension'];
  const adapters = types.map(type => h.register(type));
  const describe = [];
  for (const type of types) {
    h.seed(type, type);
    describe.push(vi.spyOn(await h.registry.get(type), 'describe'));
  }
  await h.runtime.start();
  await h.poll();
  expect(list).not.toHaveBeenCalled();
  for (const call of describe) expect(call).not.toHaveBeenCalled();
  expect(adapters.map(adapter => adapter.requests.length)).toEqual(types.map(() => 1));
  expect(h.stops.list()).toEqual([]);
  expect(h.markUnread).not.toHaveBeenCalled();
  expect(h.onError).not.toHaveBeenCalled();
});

it('已注册但运行时未装载、缺 CLI 和账号停用分别保留 waiting，下一轮重新检查并投递', async () => {
  const h = setup();
  h.seed('missing', 'known');
  h.seed('cli', 'no-cli');
  h.seed('disabled');
  h.store.save({ ...h.store.get('disabled')!, account: h.f.unavailableAccount });
  h.engines.set('known', 'registered');
  h.engines.set('no-cli', 'unavailable');
  await h.runtime.start();
  await h.poll();
  expect(h.onError).toHaveBeenCalledWith('missing', expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
  expect(h.onError).toHaveBeenCalledWith('disabled', expect.objectContaining({ code: 'ACCOUNT_UNAVAILABLE' }));
  expect(h.onError).toHaveBeenCalledTimes(2);
  for (const id of ['missing', 'cli', 'disabled']) expect(h.stops.get(id)).toStrictEqual(waiting);
  expect(h.markUnread).not.toHaveBeenCalled();
  expect(h.registry['handles'].size).toBe(0);
  const missing = h.register('known'), cli = h.register('no-cli');
  h.seed('disabled');
  await h.poll();
  expect([missing.requests.length, cli.requests.length, h.f.requests.length]).toEqual([1, 1, 1]);
  expect(h.stops.list()).toEqual([]);
});

it('未知时显式借号压缩仍先自校验，交接换号和普通由同一个 d2 处理一次', async () => {
  const extra = vi.fn(async () => {});
  const h = setup({ onReset: { compact: extra, handoff: extra, switch: extra } });
  for (const onReset of ['compact', 'switch', 'handoff', 'retry'] as const) {
    h.seed(onReset, 'gone', { ...waiting, onReset, ...(onReset === 'compact'
      && { onResetCompact: { account: 'b', model: 'two' } }) });
  }
  h.compact.mockImplementation((id, _, current) => {
    if (current()) h.stops.clear(id);
    return { ok: true };
  });
  await h.runtime.start();
  const actions = h.runtime.actions!;
  const handoff = vi.spyOn(actions.onReset, 'handoff');
  const change = vi.spyOn(actions.onReset, 'switch');
  const ordinary = vi.spyOn(actions, 'executeRetry');
  await h.poll();
  await h.poll();
  expect(h.compact).toHaveBeenCalledOnce();
  expect(h.stops.get('compact')).toBeNull();
  expect(handoff).toHaveBeenCalledOnce();
  expect(change).toHaveBeenCalledOnce();
  expect(ordinary).toHaveBeenCalledOnce();
  expect(extra).not.toHaveBeenCalled();
  for (const action of ['switch', 'handoff', 'retry']) expect(h.stops.get(action)).toStrictEqual(interrupted('gone'));
  expect(h.handoffSession).not.toHaveBeenCalled();
  expect(h.switchSessionAccount).not.toHaveBeenCalled();
  expect(h.prompts).toEqual([]);
});

it('暂不可用延后交接与换号，恢复后按原选择分派一次，非限额和手动重试不进特殊动作', async () => {
  const h = setup();
  for (const onReset of ['switch', 'handoff'] as const) h.seed(onReset, h.f.type, { ...waiting, onReset });
  h.seed('normal', h.f.type, { ...waiting, kind: 'transient', onReset: 'handoff' });
  h.seed('manual', h.f.type, { ...waiting, retryAt: now + 100, onReset: 'compact' });
  h.engines.set(h.f.type, 'unavailable');
  await h.runtime.start();
  await h.poll();
  expect(h.handoffSession).not.toHaveBeenCalled();
  expect(h.switchSessionAccount).not.toHaveBeenCalled();
  expect(h.stops.get('handoff')).toEqual({ ...waiting, onReset: 'handoff' });
  expect(h.stops.get('switch')).toEqual({ ...waiting, onReset: 'switch' });
  expect(await (await h.mains.resume('manual')).retry(false)).toBe(true);
  expect(h.compact).not.toHaveBeenCalled();
  h.engines.set(h.f.type, 'registered');
  await h.poll();
  await h.poll();
  expect(h.handoffSession).toHaveBeenCalledOnce();
  expect(h.switchSessionAccount).toHaveBeenCalledOnce();
  expect(h.switchSessionAccount.mock.calls[0].slice(0, 2)).toEqual(['switch', 'b']);
  expect(h.prompts).toEqual(['a', 'a']);
  expect(h.onError).not.toHaveBeenCalled();
});

it('非 chat、非本机、待答、未到期、失败动作、忙会话均不清理也不查注册目录', async () => {
  const h = setup({ hasBackground: id => id === 'busy' });
  h.seed('job', 'gone', waiting, 'delegate');
  h.seed('busy', 'gone');
  h.seed('peer', 'gone');
  const peer = h.store.get('peer')!;
  h.store.save({ ...peer, account: { ...peer.account, machine: 'peer' } });
  h.seed('question', 'gone');
  h.store.save({ ...h.store.get('question')!, requests: [{ kind: 'question', requestId: 'q', at: 1, questions: [] }] });
  h.seed('early', 'gone', { ...waiting, retryAt: now + 1 });
  h.seed('failed', 'gone', { ...waiting, error: '失败', at: now });
  const before = h.stops.list();
  await h.runtime.start();
  await h.poll();
  expect(h.directory).not.toHaveBeenCalled();
  expect(h.stops.list()).toEqual(before);
  expect(h.registry['handles'].size).toBe(0);
  expect(h.markUnread).not.toHaveBeenCalled();
});

it.each(['取消', '改期', '同值排期', '重建', '换号', '原行变化', '新句柄', '暂不可用', '变为未知', '仍缺目录'])(
  '无句柄查目录期间%s，复核原绑定和目录状态再决定是否放弃', async change => {
    const started = latch(), lookup = latch();
    const h = setup({ findCwd: async () => { started.release(); await lookup.wait; return null; } });
    h.seed();
    await h.runtime.start();
    const listeners = h.registry['listeners'].size;
    const next = { ...waiting, suggest: { account: 'b', remainPct: 5 } };
    const poll = h.poll();
    try {
      await started.wait;
      expect(h.registry.peekLocal('s')).toBeUndefined();
      if (change === '取消') h.runtime.actions!.retryCancel('s');
      if (change === '改期') h.stops.set('s', next);
      if (change === '同值排期') h.stops.set('s', waiting);
      if (change === '重建') {
        const original = h.store.get('s')!;
        await (await h.registry.session('s')).remove();
        h.store.save(original);
        h.store.writeStop('s', waiting, now);
      }
      if (change === '原行变化') h.store.save({ ...h.store.get('s')!, cwd: '/other' });
      if (change === '新句柄') await h.registry.session('s');
      if (change === '换号') {
        const session = await h.registry.session('s');
        await session.configure({ account: { ...session.record.account, accountId: 'b' } });
      }
      if (change === '暂不可用') h.engines.set(h.f.type, 'unavailable');
      if (change === '变为未知') h.engines.clear();
    } finally { lookup.release(); }
    await poll;
    expect(h.stops.get('s')).toEqual(change === '取消' ? { ...waiting, state: 'stopped', retryAt: undefined }
      : change === '改期' ? next : change === '变为未知' ? interrupted(h.f.type)
      : change === '仍缺目录' ? { kind: waiting.kind, state: 'gave_up', attempts: 2, at: now, reason: waiting.reason }
      : waiting);
    expect(h.markUnread.mock.calls).toEqual(change === '变为未知' ? [['s']] : []);
    expect(h.registry['listeners'].size).toBe(listeners);
    expect(h.mains.peek('s')).toBeUndefined();
    expect(h.prompts).toEqual([]);
    expect(h.onError).not.toHaveBeenCalled();
  },
);

it.each(['取消', '同值重写', '换实例', '暂不可用', '正常'].flatMap(change => [true, false].map(hot => ({ hot, change }))))(
  '在场=$hot，账号复核期间$change，原始绑定与 d2 的 waiting 守卫都有效', async ({ hot, change }) => {
    const h = setup();
    h.seed();
    if (hot) await h.registry.session('s');
    await h.runtime.start();
    const list = await h.f.adapter.accounts();
    h.accounts.mockClear();
    h.accounts.mockImplementationOnce(async () => {
      if (change === '取消') h.runtime.actions!.retryCancel('s');
      if (change === '换实例') h.identities.set('s', {});
      if (change === '同值重写') h.stops.set('s', waiting);
      if (change === '暂不可用') h.engines.set(h.f.type, 'unavailable');
      return list;
    });
    await h.poll();
    const ok = change === '正常';
    expect(h.prompts).toEqual(ok ? ['a'] : []);
    expect(!!h.registry.peekLocal('s')).toBe(hot || ok);
    expect(!!h.mains.peek('s')).toBe(ok);
    expect(h.stops.get('s')?.state).toBe(ok ? undefined : change === '取消' ? 'stopped' : 'waiting');
    expect(h.onError).not.toHaveBeenCalled();
  },
);

it('查目录前固定实际绑定，换走又换回作废本轮，后续轮询按真实账号而非始发账号投递', async () => {
  const findCwd = vi.fn(async () => '/work');
  const h = setup({ findCwd });
  h.seed();
  const session = await h.registry.session('s');
  const a = session.record.account, b = { ...a, accountId: 'b' };
  await h.runtime.start();
  findCwd.mockImplementationOnce(async () => {
    await session.configure({ account: b });
    await session.configure({ account: a });
    return '/work';
  });
  await h.poll();
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  await session.configure({ account: b });
  await h.poll();
  expect(h.prompts).toEqual(['b']);
  expect(h.onChange.mock.calls.filter(([, stop]) => stop?.state === 'retrying')).toEqual([
    ['s', { ...waiting, state: 'retrying', attempts: 3, at: now }],
  ]);
});

it.each(['暂不可用', '注册异常', '取消', '改期'])('启动后 prompt 前%s，串行发送不得覆盖用户状态', async change => {
  const h = setup();
  h.seed();
  const next = { ...waiting, retryAt: now + 5 };
  const failure = new Error('快照故障');
  h.hooks.start = async () => {
    if (change === '暂不可用') h.engines.set(h.f.type, 'unavailable');
    if (change === '注册异常') h.directory.mockImplementation(() => { throw failure; });
    if (change === '取消') h.runtime.actions!.retryCancel('s');
    if (change === '改期') h.stops.set('s', next);
  };
  await h.runtime.start();
  await h.poll();
  expect(h.onChange.mock.calls[1][1]).toEqual({ ...waiting, state: 'retrying', attempts: 3, at: now });
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual(change === '取消' ? { ...waiting, state: 'stopped', attempts: 3, at: now, retryAt: undefined }
    : change === '改期' ? next : waiting);
  expect(h.onError.mock.calls).toEqual(change === '注册异常' ? [['s', failure]] : []);
  expect(h.markUnread).not.toHaveBeenCalled();
});

it.each(['原排期', '已改期'])('prompt 已调用后晚到拒绝，%s 只由 d1 决定停止或保留新排期', async change => {
  const h = setup();
  h.seed();
  // 底层 prompt 调用前账号可明确拒收；引擎失联则无法确认是否已投递。
  const error = fault(change === '原排期' ? 'ACCOUNT_UNAVAILABLE' : 'ENGINE_UNAVAILABLE', '拒收');
  const next = { ...waiting, retryAt: now + 5 };
  h.hooks.prompt = async () => {
    if (change === '已改期') h.stops.set('s', next);
    throw error;
  };
  await h.runtime.start();
  await h.poll();
  expect(h.prompts).toEqual(['a']);
  expect(h.stops.get('s')).toEqual(change === '原排期' ? { ...waiting, state: 'stopped', reason: '拒收' } : next);
  expect(h.onError).toHaveBeenCalledWith('s', error);
  expect(h.runtime['running'].size).toBe(0);
});

it('未知记录同步广播中改期，旧分派不标记新记录未读', async () => {
  const h = setup();
  h.seed('s', 'gone');
  const next = { ...waiting, retryAt: now + 5 };
  h.onChange.mockImplementationOnce(() => h.stops.set('s', next));
  await h.runtime.start();
  await h.poll();
  expect(h.stops.get('s')).toStrictEqual(next);
  expect(h.markUnread).not.toHaveBeenCalled();
});

it('Recovery 取本机账号异步失败只上报一次，监听器异步重排由原 waiting 接管', async () => {
  const h = setup();
  h.seed();
  h.stops.clear('s');
  h.store.start('s', { turnId: 'old', startedAt: 1, startedBy: 'message', messageIds: ['old'] });
  const error = fault('AUTH_REQUIRED', '绑定未就绪');
  h.accounts.mockRejectedValueOnce(error);
  h.onError.mockImplementation(async () => {
    await Promise.resolve();
    h.stops.set('s', waiting);
    throw new Error('监听失败');
  });
  await h.runtime.start();
  await h.timers.get('s')!();
  expect(h.onError.mock.calls).toEqual([['s', error]]);
  expect(h.onError.mock.calls[0][1]).toBe(error);
  expect(h.stops.get('s')).toStrictEqual(waiting);
  expect(h.markUnread).not.toHaveBeenCalled();
  expect(h.store.hasInflight('s', 'old')).toBe(false);
  expect(h.prompts).toEqual([]);
});

it.each(['查目录', '交接查目录', '冷账号', '在场账号', '恢复账号', '轮询上报'].flatMap(phase =>
  [true, false].map(reject => ({ phase, reject }))))(
  '关停等到宽限，$phase 晚回拒绝=$reject 不能重新读库或挂接', async ({ phase, reject }) => {
    vi.useFakeTimers();
    const pending = latch();
    const h = setup({ shutdownGraceMs: 25, findCwd: async () => {
      if (phase.includes('查目录')) await pending.wait;
      return '/work';
    } });
    if (phase === '交接查目录') h.seed('s', h.f.type, { ...waiting, onReset: 'handoff' }, 'chat', '');
    else h.seed();
    if (phase === '在场账号') await h.registry.session('s');
    if (phase === '恢复账号') {
      h.stops.clear('s');
      h.store.start('s', { turnId: 'old', startedBy: 'message', startedAt: 1, messageIds: ['m'] });
    }
    if (phase.includes('账号')) {
      const accounts = await h.f.adapter.accounts();
      h.accounts.mockImplementationOnce(async () => { await pending.wait; return accounts; });
    }
    if (phase === '轮询上报') {
      h.directory.mockImplementation(() => { throw new Error('目录错误'); });
      h.onError.mockReturnValue(pending.wait);
    }
    await h.runtime.start();
    const poller = h.runtime['poller']!;
    const close = vi.spyOn(h.store, 'close');
    const work = phase === '恢复账号' ? h.timers.get('s')!() : h.poll();
    await vi.advanceTimersByTimeAsync(0);
    const disposed = h.runtime.dispose();
    try {
      expect(h.runtime.dispose()).toBe(disposed);
      expect(h.jobs.size).toBe(0);
      await vi.advanceTimersByTimeAsync(24);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledOnce();
      await Promise.all([work, disposed]);
      expect(h.runtime['running'].size).toBe(0);
      expect(poller['retrying'].size).toBe(0);
      expect(h.registry['listeners'].size).toBe(0);
      expect(h.registry['handles'].size).toBe(0);
      expect(h.runtime.actions!['running'].size).toBe(0);
      expect(h.stops['listeners'].has('s')).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      const get = vi.spyOn(h.store, 'get'), stop = vi.spyOn(h.store, 'readStop');
      const peek = vi.spyOn(h.registry, 'peekLocal');
      const calls = h.onChange.mock.calls.length;
      if (reject) pending.reject(new Error('迟到的读取拒绝'));
      else pending.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(get).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(peek).not.toHaveBeenCalled();
      expect(h.onChange).toHaveBeenCalledTimes(calls);
      expect(h.onError).toHaveBeenCalledTimes(phase === '轮询上报' ? 1 : 0);
      expect(h.mains.peek('s')).toBeUndefined();
      expect(h.prompts).toEqual([]);
      expect(h.handoffSession).not.toHaveBeenCalled();
    } finally { pending.release(); }
  },
);

it.each(['驱动启动', '已调用 prompt', 'compact', 'handoff', 'switch'])('关停宽限不可截断%s，所有者结算后才关库', async phase => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const gate = latch(), entered = latch();
  const hold = async () => { entered.release(); await gate.wait; return { ok: true } as const; };
  const h = setup({ shutdownGraceMs: 20 });
  if (phase === 'compact' || phase === 'handoff' || phase === 'switch') {
    h.seed('s', h.f.type, { ...waiting, onReset: phase,
      ...(phase === 'compact' && { onResetCompact: { account: 'b', model: 'two' } }) });
  } else h.seed();
  h.compact.mockImplementation(hold);
  h.handoffSession.mockImplementation(hold);
  h.switchSessionAccount.mockImplementation(hold);
  if (phase === '驱动启动') h.hooks.start = async () => { await hold(); };
  if (phase === '已调用 prompt') h.hooks.prompt = async () => { await hold(); };
  await h.runtime.start();
  const close = vi.spyOn(h.store, 'close');
  const work = h.poll();
  await entered.wait;
  const disposed = h.runtime.dispose();
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(close).not.toHaveBeenCalled();
  } finally { gate.release(); }
  await Promise.all([work, disposed]);
  expect(close).toHaveBeenCalledOnce();
  expect(h.prompts).toEqual(phase === '已调用 prompt' ? ['a'] : []);
  expect(h.runtime['running'].size).toBe(0);
  expect(h.registry['handles'].size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('文件库万条未到期只扫描一次，混入五条到期也只点读和创建这五个句柄', async () => {
  const h = setup({}, join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite'));
  h.store.transaction(() => {
    const future = { ...waiting, retryAt: now + 1 };
    for (let i = 0; i < 10_000; i++) {
      const sessionId = 'early-' + i;
      h.store.save({ sessionId, kind: 'chat', cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1,
        account: { type: h.f.type, machine: h.registry.machine, accountId: 'a' } });
      h.store.writeStop(sessionId, future, now);
    }
  });
  await h.runtime.start();
  const sql = h.store['sql'].bind(h.store);
  const queries = vi.spyOn(h.store as unknown as { sql: typeof sql }, 'sql');
  const records = vi.spyOn(h.store, 'get'), stops = vi.spyOn(h.store, 'readStopRow');
  const scan = vi.spyOn(h.store, 'stops');
  const handles = vi.spyOn(h.registry, 'localSession');
  const listeners = h.registry['listeners'].size;
  await h.poll();
  expect(scan).toHaveBeenCalledOnce();
  expect(queries).toHaveBeenCalledOnce();
  expect(queries.mock.calls).toEqual([['SELECT session_id,data FROM stops']]);
  expect(h.directory).not.toHaveBeenCalled();
  expect(handles).not.toHaveBeenCalled();
  expect(h.registry['handles'].size).toBe(0);
  expect(h.registry['listeners'].size).toBe(listeners);
  const due = Array.from({ length: 5 }, (_, i) => 'due-' + i);
  for (const id of due) h.seed(id);
  queries.mockClear();
  await h.poll();
  expect(scan).toHaveBeenCalledTimes(2);
  const batch = "SELECT session_id,token FROM journal_identity WHERE kind='stop' AND session_id IN (SELECT value FROM json_each(?))";
  expect(queries.mock.calls.filter(([query]) => query === batch)).toStrictEqual([[batch]]);
  expect(new Set(records.mock.calls.map(([id]) => id))).toEqual(new Set(due));
  expect(new Set(stops.mock.calls.map(([id]) => id))).toEqual(new Set(due));
  expect(handles.mock.calls.map(([id]) => id)).toEqual(due);
  expect([...h.registry['handles'].keys()]).toEqual(due);
  expect(h.prompts).toEqual(due.map(() => 'a'));
  expect(h.registry['listeners'].size).toBe(listeners);
  expect(h.onError).not.toHaveBeenCalled();
});

it('冷账号校验后挂接观察者时同步重写相同排期，不能让旧轮询继续', async () => {
  const h = setup({ optionsFor: () => { h.stops.set('s', waiting); return {}; } });
  h.seed();
  await h.runtime.start();
  await h.poll();
  expect(h.prompts).toEqual([]);
  expect(h.stops.get('s')).toEqual(waiting);
  await h.poll();
  expect(h.prompts).toEqual(['a']);
});

it('注册目录最后一次同步读取中用户改期，缺目录不能写 gave_up', async () => {
  const h = setup({ findCwd: async () => null });
  h.seed();
  await h.runtime.start();
  const next = { ...waiting, retryAt: now + 1 };
  h.directory.mockReturnValueOnce({ loaded: true, engines: h.engines }).mockImplementationOnce(() => {
    h.stops.set('s', next);
    return { loaded: true, engines: h.engines };
  });
  await h.poll();
  expect(h.stops.get('s')).toEqual(next);
});

it('恢复账号在宽限内正常返回，已关闭的宿主不重新挂接也不误报账号或会话缺失', async () => {
  const h = setup();
  h.seed();
  h.stops.clear('s');
  h.store.start('s', { turnId: 'old', startedBy: 'message', startedAt: 1, messageIds: ['m'] });
  const entered = latch(), gate = latch();
  const accounts = await h.f.adapter.accounts();
  h.accounts.mockImplementationOnce(async () => { entered.release(); await gate.wait; return accounts; });
  await h.runtime.start();
  const work = h.timers.get('s')!();
  await entered.wait;
  const close = h.runtime.dispose();
  gate.release();
  await Promise.all([close, work]);
  expect(h.prompts).toEqual([]);
  expect(h.mains.peek('s')).toBeUndefined();
  expect(h.onError).not.toHaveBeenCalled();
});

it('d2 原样透传 initial，交给 d1 前守卫失效则不查账号，释放捕获后可重试', async () => {
  const h = setup();
  h.seed();
  await h.runtime.start();
  const poll = h.runtime['poller']!['options'];
  const capture = vi.fn(poll.captureRetry);
  poll.captureRetry = capture;
  const options = h.runtime.actions!['options'], original = options.retryOriginal;
  const retry = vi.spyOn(options, 'retryOriginal').mockImplementationOnce((...params) => {
    h.identities.set('s', {});
    return original(...params);
  });
  await h.poll();
  expect(retry).toHaveBeenCalledOnce();
  const first = capture.mock.results[0];
  if (first.type !== 'return' || !first.value) throw new Error('缺少原始绑定');
  const initial = first.value.current;
  expect(retry.mock.calls[0][4]).toBe(initial);
  expect(h.runtime['cold'].has(initial)).toBe(false);
  expect(h.accounts).not.toHaveBeenCalled();
  expect(h.stops.get('s')).toStrictEqual(waiting);
  await h.poll();
  expect(h.prompts).toEqual(['a']);
  expect(h.f.lastRequest()?.messages[0].content).toEqual([{ type: 'text', text: expect.stringContaining('【自动重试】') }]);
});

it('恢复异常监听器删除并同 id 同回合重建，旧任务不能写停止记录或标未读', async () => {
  const h = setup({ canResume: async () => { throw new Error('校验异常'); } });
  h.seed();
  h.stops.clear('s');
  const record = h.store.get('s')!;
  const recreate = () => {
    h.store.save(record);
    h.store.start('s', { turnId: 'old', startedBy: 'message', startedAt: 1, messageIds: ['m'] });
  };
  recreate();
  h.onError.mockImplementation(async () => {
    await (await h.registry.session('s')).remove();
    recreate();
  });
  await h.runtime.start();
  await h.timers.get('s')!();
  expect(h.onError).toHaveBeenCalledOnce();
  expect(h.store.hasInflight('s', 'old')).toBe(true);
  expect(h.stops.get('s')).toBeNull();
  expect(h.markUnread).not.toHaveBeenCalled();
});

it.each(['已排期', '检查中'])('删除立即注销恢复任务，同 id 同回合重建不接收旧回调（%s）', async phase => {
  const gate = latch();
  const canResume = vi.fn(async () => { await gate.wait; return true; });
  const h = setup({ canResume });
  h.seed();
  h.stops.clear('s');
  const record = h.store.get('s')!;
  const start = () => h.store.start('s', { turnId: 'old', startedBy: 'message', startedAt: 1, messageIds: ['m'] });
  start();
  await h.runtime.start();
  const original = await h.registry.session('s');
  const scheduled = h.timers.get('s');
  if (!scheduled) throw new Error('没有登记恢复任务');
  const checking = phase === '检查中';
  const work = checking ? scheduled() : undefined;
  try {
    expect(canResume).toHaveBeenCalledTimes(checking ? 1 : 0);
    expect(h.timers.has('s')).toBe(!checking);
    await original.remove();
    // 已出队的回调仍可能晚到。必须在调用它之前确认排期已被注销。
    expect(h.timers.size).toBe(0);
    expect(h.store.hasInflight('s', 'old')).toBe(false);
    h.store.save(record);
    start();
    const read = vi.spyOn(h.store, 'readStop');
    const resume = vi.spyOn(h.mains, 'resume');
    gate.release();
    if (work) await work;
    else await scheduled();
    expect(resume).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(canResume).toHaveBeenCalledTimes(checking ? 1 : 0);
    expect(h.store.hasInflight('s', 'old')).toBe(true);
    expect(h.stops.get('s')).toBeNull();
    expect(h.prompts).toEqual([]);
    expect(h.markUnread).not.toHaveBeenCalled();
    expect(h.onError).not.toHaveBeenCalled();
  } finally { gate.release(); await work; }
});
