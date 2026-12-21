import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { fault } from '../contract.js';
import type { MainRetryActions } from '../host/engineAvailability.js';
import { MainRuntime } from '../host/mainRuntime.js';
import { fixture } from '../runtime/fake-adapter.js';
import { ResetActions, type ResetActionsOptions, type ResetBinding } from './resetActions.js';
import { RetryPoller } from './retryPoller.js';
import { StopStore } from './stops.js';

const ok = { ok: true } as const;
const waiting: StopInfo = {
  kind: 'rate_limit', reason: '额度已用尽', account: 'a', attempts: 2, at: 30, resetsAt: 1,
  state: 'waiting', retryAt: 100, onReset: 'handoff', suggest: { account: 'b', remainPct: 72 },
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const yieldStop = { ok: false, error: '停止记录已变更', kind: 'superseded-before-delivery' } as const;
const firstChoice = { account: 'a', model: 'one', effort: 'medium' };
const nextChoice = { account: 'a', model: 'two', effort: 'high' };

function fileFixture() {
  return fixture(true, { database: join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') });
}

async function setup(host: 'local' | 'compat' = 'local') {
  const f = fileFixture();
  cleanups.push(f.dispose);
  const { registry } = f;
  const engine = await registry.get(f.type);
  const session = await engine.open({ sessionId: 's', cwd: '/work', model: 'one' });
  const now = vi.fn(() => 100);
  const stops = new StopStore(registry.store, { now });
  stops.set('s', waiting);
  const binding = (): ResetBinding => {
    const { account, model, effort, revision } = session.record;
    if (effort !== undefined && effort !== 'low' && effort !== 'high') throw new Error('意外的测试力度');
    return { instance: session, account, revision, cwd: host === 'local' ? session.record.cwd : undefined,
      config: { model, effort: effort ?? null } };
  };
  const sent: Parameters<ResetActionsOptions['handoffSession']>[1]['organize'][] = [];
  const options = {
    stops, now, binding: vi.fn<ResetActionsOptions['binding']>(binding),
    paused: () => false, idle: () => true, isQuotaCompactActive: () => false,
    engineStatus: vi.fn<ResetActionsOptions['engineStatus']>(() => 'registered'),
    markUnread: vi.fn(), accounts: vi.fn<ResetActionsOptions['accounts']>(() => []),
    validateCompact: () => ({ ...ok, models: [] }),
    defaultConfig: vi.fn<ResetActionsOptions['defaultConfig']>(() => ({ model: 'two', effort: 'low' })),
    handoffPref: vi.fn<NonNullable<ResetActionsOptions['handoffPref']>>(() => null),
    validateChoice: vi.fn<ResetActionsOptions['validateChoice']>(() => ok),
    findCwd: vi.fn<NonNullable<ResetActionsOptions['findCwd']>>(async () => '/work'),
    handoffSession: vi.fn<ResetActionsOptions['handoffSession']>((_id, request, _opts, guard) => {
      if (!guard.current()) return yieldStop;
      sent.push(request.organize);
      return ok;
    }),
    switchSessionAccount: vi.fn<ResetActionsOptions['switchSessionAccount']>(() => ok),
    compact: () => ok, retryOriginal: () => ok,
  };
  const actions = new ResetActions(options);
  const errors = vi.fn();
  const poller = new RetryPoller({
    scheduler: { register: vi.fn(), unregister: vi.fn() }, retryPollMs: 0, now, onError: errors,
    onReset: actions.onReset, executeRetry: actions.executeRetry,
    stops: {
      list: () => stops.list().map(({ sessionId, info }) => ({ sessionId, stop: info })),
      get: id => stops.get(id), pin: id => stops.pin(id),
      set: (id, info, current) => stops.setIfCurrent(id, info, current),
    },
    shuttingDown: () => false, draining: () => false, holding: () => false,
    idle: () => ({ hasBackground: () => false, isCompacting: () => false, hasRunningDelegateJobs: () => false }),
  });
  cleanups.push(async () => { poller.dispose(); actions.dispose(); expect(errors).not.toHaveBeenCalled(); });
  return { actions, binding, now, options, poll: () => poller.tick(), sent, session, stops, store: registry.store };
}

it('兼容宿主查目录时公开 configure 改模型和力度，旧轮不再校验或交接，后两轮只用新值一次', async () => {
  const { options, poll, sent, session, stops, store } = await setup('compat');
  const record = session.record;
  const gate = latch();
  options.findCwd.mockImplementationOnce(async () => { await gate.wait; return '/work'; });
  const work = poll();
  expect(options.findCwd).toHaveBeenCalledOnce();
  const result = await session.configure({ model: 'two', effort: 'high' });
  gate.release();
  await work;
  expect(result.revision).toBe(1);
  expect(session.record).toBe(record);
  expect(record).toMatchObject({ model: 'two', effort: 'high', revision: 1 });
  expect(store.get('s')).toMatchObject({ model: 'two', effort: 'high', revision: 1 });
  expect({
    choices: options.validateChoice.mock.calls.map(call => call[2]),
    handoffs: options.handoffSession.mock.calls.map(call => call[1]),
    sent, stop: stops.get('s'),
  }).toStrictEqual({ choices: [], handoffs: [], sent: [], stop: waiting });
  await poll();
  await poll();
  expect(sent).toStrictEqual([{ account: 'a', model: 'two', effort: 'high' }]);
  expect(stops.get('s')).toBeNull();
});

it.each(['model', 'effort', 'ABA'] as const)('原地记录 %s 变化，目录返回前失效，原值改回也须等新轮', async change => {
  const { options, poll, sent, session, stops } = await setup('compat');
  const record = session.record;
  const gate = latch();
  options.findCwd.mockImplementationOnce(async () => { await gate.wait; return '/work'; });
  const work = poll();
  if (change === 'effort') await session.configure({ effort: 'high' });
  else await session.configure({ model: 'two' });
  if (change === 'ABA') await session.configure({ model: 'one', effort: null });
  gate.release();
  await work;
  expect(session.record).toBe(record);
  expect(record.revision).toBe(change === 'ABA' ? 2 : 1);
  expect(options.validateChoice).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(waiting);
  await poll();
  await poll();
  expect(sent).toStrictEqual([{
    account: 'a', model: change === 'model' ? 'two' : 'one', effort: change === 'effort' ? 'high' : 'medium',
  }]);
  expect(stops.get('s')).toBeNull();
});

it.each(['missing', 'throw'] as const)('目录 %s 晚退时配置已换版，不写旧错误', async result => {
  const { options, poll, session, stops } = await setup('compat');
  const changed = vi.fn();
  stops.onChange(changed);
  options.findCwd.mockImplementationOnce(async () => {
    await session.configure({ effort: 'low' });
    if (result === 'throw') throw new Error('目录错误');
    return null;
  });
  await poll();
  expect(changed).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(waiting);
});

const saved = {
  organize: { account: 'a', model: 'two', effort: 'low' },
  target: { account: 'b', model: 'one', effort: 'high', engine: 'other' },
} as const;

it.each(['engine', 'defaults', 'pref'] as const)('首次捕获即固定配置，%s 同步原地改投影后不进入下一步', async phase => {
  const { binding, options, poll, stops } = await setup('compat');
  const live = binding();
  options.binding.mockReturnValue(live);
  options.engineStatus.mockImplementation(() => {
    if (phase === 'engine') live.config!.model = 'two';
    return 'registered';
  });
  options.defaultConfig.mockImplementation(() => {
    if (phase === 'defaults') live.config!.effort = 'high';
    return { model: 'two', effort: 'low' };
  });
  options.handoffPref.mockImplementation(() => {
    if (phase === 'pref') live.revision = 1;
    return saved;
  });
  await poll();
  expect(options.defaultConfig).toHaveBeenCalledTimes(phase === 'engine' ? 0 : 1);
  expect(options.handoffPref).toHaveBeenCalledTimes(phase === 'pref' ? 1 : 0);
  expect(options.validateChoice).not.toHaveBeenCalled();
  expect(options.findCwd).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(waiting);
});

it('不投影 revision 时同一引用改值仍拦截，空力度与默认 medium 等效', async () => {
  const { binding, options, poll, sent, stops } = await setup('compat');
  const live = binding();
  delete live.revision;
  options.binding.mockReturnValue(live);
  options.findCwd.mockImplementationOnce(async () => { live.config!.effort = 'high'; return '/work'; });
  await poll();
  expect(stops.get('s')).toStrictEqual(waiting);
  expect(options.validateChoice).not.toHaveBeenCalled();
  live.config!.effort = null;
  options.findCwd.mockImplementationOnce(async () => { live.config!.effort = 'medium'; return '/work'; });
  await poll();
  expect(sent).toStrictEqual([{ account: 'a', model: 'one', effort: 'medium' }]);
  expect(stops.get('s')).toBeNull();
});

it.each([
  [1, 'ok'], [2, 'ok'], [3, 'ok'], [4, 'ok'], [3, 'reject'], [4, 'throw'],
] as const)('有偏好时第 %i 次同步校验 %s，换版后不再查目录、校验下一组或预撤', async (index, outcome) => {
  const { binding, options, poll, sent, stops } = await setup('compat');
  const live = binding();
  options.binding.mockReturnValue(live);
  const changed = vi.fn();
  stops.onChange(changed);
  options.handoffPref.mockReturnValue(saved);
  let calls = 0;
  options.validateChoice.mockImplementation(() => {
    if (++calls !== index) return ok;
    live.revision = 1;
    if (outcome === 'throw') throw new Error('迟到异常');
    return outcome === 'reject' ? { ok: false, error: '旧选择不可用' } : ok;
  });
  await poll();
  expect(live.revision).toBe(1);
  expect(calls).toBe(index);
  expect(options.findCwd).toHaveBeenCalledTimes(index <= 2 ? 0 : 1);
  expect(changed).not.toHaveBeenCalled();
  expect(options.handoffSession).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(waiting);
  await poll();
  await poll();
  expect(options.handoffSession.mock.calls.map(call => call[1])).toStrictEqual([saved]);
  expect(sent).toStrictEqual([saved.organize]);
  expect(stops.get('s')).toBeNull();
});

it('撤排期的同步通知改配置时不调用交接，恢复完整 waiting 后下一轮只提交一次', async () => {
  const { binding, options, poll, sent, stops } = await setup();
  const live = binding();
  options.binding.mockReturnValue(live);
  const off = stops.onChange((_id, stop) => {
    if (stop?.state === 'stopped') live.config!.model = 'two';
  });
  await poll();
  off();
  expect(options.handoffSession).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(waiting);
  await poll();
  await poll();
  expect(sent).toStrictEqual([{ account: 'a', model: 'two', effort: 'medium' }]);
});

it.each(['local', 'compat'] as const)('%s 校验后异步等待，公开改配并主动让出，下一轮以新值提交一次', async host => {
  const { session, options, poll, sent, stops } = await setup(host);
  const gate = latch();
  const entered = latch();
  const checks: boolean[] = [];
  options.handoffSession.mockImplementationOnce(async (_id, request, _opts, guard) => {
    checks.push(guard.current());
    entered.release();
    await gate.wait;
    const ready = guard.current();
    checks.push(ready);
    if (!ready) return yieldStop;
    sent.push(request.organize);
    return ok;
  });
  const work = poll();
  await Promise.race([entered.wait, work]);
  const before = [options.findCwd.mock.calls.length, options.validateChoice.mock.calls.length, options.handoffSession.mock.calls.length];
  await session.configure({ model: 'two', effort: 'high' });
  gate.release();
  await work;
  expect(before).toStrictEqual([host === 'local' ? 0 : 1, 2, 1]);
  expect(session.record).toMatchObject({ cwd: '/work', revision: 1, model: 'two', effort: 'high' });
  const first = { checks, stop: stops.get('s'), sent: [...sent] };
  await poll();
  const second = [...sent];
  await poll();
  expect({ first, second, third: sent }).toStrictEqual({
    first: { checks: [true, false], stop: waiting, sent: [] }, second: [nextChoice], third: [nextChoice],
  });
  expect(stops.get('s')).toBeNull();
});

it.each(['local', 'compat'] as const)('%s 旧回调只用 current 提交后自己改配，三轮不重发', async host => {
  const { options, poll, sent, session, stops } = await setup(host);
  options.handoffSession.mockImplementationOnce(async (_id, request, _opts, guard) => {
    if (!guard.current()) return yieldStop;
    sent.push(request.organize);
    await session.configure({ model: 'two', effort: 'high' });
    return ok;
  });
  await poll();
  const first = { stop: stops.get('s'), sent: [...sent] };
  await poll();
  const second = [...sent];
  await poll();
  expect(session.record).toMatchObject({ revision: 1, model: 'two', effort: 'high' });
  expect({ first, second, third: sent }).toStrictEqual({
    first: { stop: null, sent: [firstChoice] }, second: [firstChoice], third: [firstChoice],
  });
  expect(options.handoffSession).toHaveBeenCalledOnce();
  expect(options.findCwd).toHaveBeenCalledTimes(host === 'local' ? 0 : 1);
  const old = options.handoffSession.mock.calls[0][3];
  expect([old.current(), old.rebound()]).toStrictEqual([false, false]);
});

it.each(['model', 'effort', 'ABA'] as const)('/work 提交点检查 %s 单字段或改回原值，旧回调不得放行', async change => {
  const { options, poll, sent, session, stops } = await setup();
  const checks: boolean[] = [];
  options.handoffSession.mockImplementationOnce(async (_id, request, _opts, guard) => {
    await session.configure(change === 'effort' ? { effort: 'high' } : { model: 'two' });
    if (change === 'ABA') await session.configure({ model: 'one', effort: null });
    const ready = guard.current();
    checks.push(ready, guard.rebound());
    if (!ready) return yieldStop;
    sent.push(request.organize);
    return ok;
  });
  await poll();
  expect(session.record.revision).toBe(change === 'ABA' ? 2 : 1);
  expect(checks).toStrictEqual([false, false]);
  expect(sent).toStrictEqual([]);
  expect(stops.get('s')).toStrictEqual(waiting);
  await poll();
  await poll();
  expect(sent).toStrictEqual([{
    account: 'a', model: change === 'model' ? 'two' : 'one', effort: change === 'effort' ? 'high' : 'medium',
  }]);
  expect(stops.get('s')).toBeNull();
});

it('无版本投影观察到配置失效后不能通过同账号 rebound 洗掉失效', async () => {
  const { binding, options, poll, sent, stops } = await setup();
  const live = binding();
  delete live.revision;
  options.binding.mockReturnValue(live);
  const checks: boolean[] = [];
  options.handoffSession.mockImplementationOnce((_id, _request, _opts, guard) => {
    live.config!.effort = 'high';
    checks.push(guard.current());
    live.config!.effort = null;
    checks.push(guard.rebound(), guard.current());
    return yieldStop;
  });
  await poll();
  expect(checks).toStrictEqual([false, false, false]);
  expect(stops.get('s')).toStrictEqual(waiting);
  await poll();
  await poll();
  expect(sent).toStrictEqual([firstChoice]);
});

it.each(['ok', 'reject', 'unobserved', 'throw', 'INTERNAL', 'AUTH_REQUIRED', 'ENGINE_UNAVAILABLE', 'ACCOUNT_UNAVAILABLE'] as const)(
  '改配后明确结果 %s 保持原分类，不能只凭守卫或错误文案重排', async outcome => {
    const { options, poll, sent, session, stops } = await setup();
    const checks: boolean[] = [];
    options.handoffSession.mockImplementationOnce(async (_id, request, _opts, guard) => {
      if (!guard.current()) return yieldStop;
      if (outcome === 'ok') sent.push(request.organize);
      await session.configure({ model: 'two', effort: 'high' });
      if (outcome === 'unobserved') return yieldStop;
      checks.push(guard.current());
      if (outcome === 'ok') return ok;
      if (outcome === 'reject') return { ok: false, error: '业务拒绝' };
      if (outcome === 'throw') throw new Error(yieldStop.error);
      throw fault(outcome, yieldStop.error);
    });
    await poll();
    const first = stops.get('s');
    await poll();
    await poll();
    const temporary = outcome === 'AUTH_REQUIRED' || outcome === 'ENGINE_UNAVAILABLE' || outcome === 'ACCOUNT_UNAVAILABLE';
    const reason = outcome === 'reject' ? '交接失败：业务拒绝' : '交接失败：停止记录已变更';
    const expected = outcome === 'ok' ? null : temporary ? waiting : {
      state: 'stopped', account: 'a', kind: 'rate_limit', attempts: 2, at: 100, resetsAt: 1, reason,
    };
    expect(first).toStrictEqual(expected);
    expect(checks).toStrictEqual(outcome === 'unobserved' ? [] : [false]);
    expect(options.handoffSession).toHaveBeenCalledTimes(temporary ? 2 : 1);
    expect(sent).toStrictEqual(outcome === 'ok' ? [firstChoice] : temporary ? [nextChoice] : []);
    expect(stops.get('s')).toStrictEqual(temporary ? null : expected);
  },
);

it.each(['stable', 'moved'] as const)('交接自行换到目标账号，rebound 后 %s 仍需按新配置复核', async outcome => {
  const { options, poll, sent, session, stops } = await setup();
  const account = { ...session.record.account, accountId: 'b' };
  const organize = { ...saved.organize, account: 'b' };
  options.handoffPref.mockReturnValue({ ...saved, organize });
  const checks: boolean[] = [];
  options.handoffSession.mockImplementationOnce(async (_id, request, _opts, guard) => {
    if (!guard.current()) return yieldStop;
    await session.configure({ account, model: 'two', effort: 'low' });
    checks.push(guard.current(), guard.rebound(), guard.current());
    if (checks[2]) sent.push(request.organize);
    if (outcome === 'moved') {
      await session.configure({ effort: 'high' });
      checks.push(guard.rebound(), guard.current());
    }
    return ok;
  });
  await poll();
  expect(session.record.account).toStrictEqual(account);
  expect(checks).toStrictEqual(outcome === 'stable' ? [false, true, true] : [false, true, true, false, false]);
  expect(stops.get('s')).toBeNull();
  await poll();
  await poll();
  expect(options.handoffSession).toHaveBeenCalledOnce();
  expect(sent).toStrictEqual([organize]);
});

for (const outcome of ['yield', 'ok', 'unavailable', 'reject'] as const) {
  it.each(['cancel', 'reschedule', 'rewrite', 'recreate', 'dispose'] as const)(
    '交接晚退 ' + outcome + ' / %s 不得动已失去归属的原记录', async event => {
      const { actions, binding, options, poll, sent, session, stops } = await setup();
      const changes: (StopInfo | null)[] = [];
      stops.onChange((_id, stop) => changes.push(stop));
      const next: StopInfo = { ...waiting, reason: '新排期', retryAt: 500 };
      const checks: boolean[] = [];
      options.handoffSession.mockImplementationOnce(async (id, request, _opts, guard) => {
        if (!guard.current()) return yieldStop;
        if (outcome === 'ok') sent.push(request.organize);
        await session.configure({ model: 'two' });
        checks.push(guard.current());
        if (event === 'cancel') actions.retryCancel(id);
        if (event === 'reschedule') stops.set(id, next);
        if (event === 'rewrite') stops.set(id, stops.get(id)!);
        if (event === 'recreate') options.binding.mockReturnValue({ ...binding(), instance: {} });
        if (event === 'dispose') actions.dispose();
        checks.push(guard.current());
        if (outcome === 'unavailable') throw fault('AUTH_REQUIRED', '登录失效');
        if (outcome === 'reject') return { ok: false, error: '真实失败' };
        return outcome === 'ok' ? ok : yieldStop;
      });
      await poll();
      const first = stops.get('s');
      await poll();
      await poll();
      expect(changes[0]).toMatchObject({ state: 'stopped', reason: waiting.reason });
      const owned = event === 'reschedule' ? next : changes[0];
      expect([first, stops.get('s')]).toStrictEqual([owned, owned]);
      expect(changes).toHaveLength(event === 'rewrite' || event === 'reschedule' ? 2 : 1);
      expect(checks).toStrictEqual([false, false]);
      expect(sent).toStrictEqual(outcome === 'ok' ? [firstChoice] : []);
      expect(options.handoffSession).toHaveBeenCalledOnce();
    },
  );
}

it.each(['turn', 'account', 'cwd', 'busy'] as const)('提交后 %s 变化，不能越过原归属检查清掉 stop', async event => {
  const { binding, options, poll, sent, stops } = await setup();
  const live = binding();
  options.binding.mockReturnValue(live);
  options.handoffSession.mockImplementationOnce((_id, request, _opts, guard) => {
    if (!guard.current()) return yieldStop;
    sent.push(request.organize);
    if (event === 'turn') live.turnId = 'new-turn';
    if (event === 'account') live.account = { ...live.account, accountId: 'b' };
    if (event === 'cwd') live.cwd = '/new';
    if (event === 'busy') options.idle = () => false;
    return ok;
  });
  await poll();
  await poll();
  await poll();
  expect(sent).toStrictEqual([firstChoice]);
  expect(stops.get('s')).toMatchObject({ state: 'stopped', reason: waiting.reason });
});

const sameFailure = { ok: false, error: '停止记录已变更' } as const;

it.each(['普通拒绝', '已部分交付', '先核再交付', '其他标记'] as const)(
  '同文案普通失败 / %s 在配置守卫失效后三轮均停止，不重放', async scenario => {
    const { options, poll, sent, session, stops } = await setup();
    const checks: boolean[] = [];
    const delivered = scenario === '已部分交付' || scenario === '先核再交付';
    options.handoffSession.mockImplementationOnce(async (_id, request, _opts, guard) => {
      if (scenario === '先核再交付') checks.push(guard.current());
      if (delivered) sent.push(request.organize);
      await session.configure({ model: 'two', effort: 'high' });
      checks.push(guard.current());
      // 旧回调可以带自己的附加信息。只有约定的提交前让出标记才有特殊含义。
      const legacy: typeof sameFailure = scenario === '其他标记'
        ? Object.assign({ kind: 'rejected' }, sameFailure) : sameFailure;
      return legacy;
    });
    const rounds = [];
    for (let i = 0; i < 3; i++) {
      await poll();
      rounds.push({ calls: options.handoffSession.mock.calls.length, sent: [...sent], stop: stops.get('s') });
    }
    expect(checks).toStrictEqual(scenario === '先核再交付' ? [true, false] : [false]);
    expect(session.record).toMatchObject({ cwd: '/work', model: 'two', effort: 'high', revision: 1 });
    const expected = {
      calls: 1, sent: delivered ? [firstChoice] : [],
      stop: { state: 'stopped', account: 'a', kind: 'rate_limit', attempts: 2, at: 100, resetsAt: 1, reason: '交接失败：停止记录已变更' },
    };
    expect(rounds).toStrictEqual([expected, expected, expected]);
  },
);

it.each(['配置换版', '未复核', '仍有效', '仅忙态拒绝'] as const)(
  '明确提交前让出 / %s 仅配置复核拒绝时恢复，文案不同也生效', async scenario => {
    const { options, poll, sent, session, stops } = await setup();
    const checks: boolean[] = [];
    const superseded = scenario === '配置换版';
    options.handoffSession.mockImplementationOnce(async (_id, _request, _opts, guard) => {
      if (superseded || scenario === '未复核') await session.configure({ model: 'two', effort: 'high' });
      if (scenario === '仅忙态拒绝') options.idle = () => false;
      if (scenario !== '未复核') checks.push(guard.current());
      options.idle = () => true;
      return { ...yieldStop, error: '准备阶段已结束' };
    });
    const rounds = [];
    for (let i = 0; i < 3; i++) {
      await poll();
      rounds.push({ calls: options.handoffSession.mock.calls.length, sent: [...sent], stop: stops.get('s') });
    }
    expect(checks).toStrictEqual(scenario === '未复核' ? [] : [scenario === '仍有效']);
    const failed = {
      calls: 1, sent: [],
      stop: { state: 'stopped', account: 'a', kind: 'rate_limit', attempts: 2, at: 100, resetsAt: 1, reason: '交接失败：准备阶段已结束' },
    };
    const accepted = { calls: 2, sent: [nextChoice], stop: null };
    expect(rounds).toStrictEqual(superseded
      ? [{ calls: 1, sent: [], stop: waiting }, accepted, accepted]
      : [failed, failed, failed]);
  },
);

// 通过 MainRuntime 实际登记的轮询任务，覆盖排期凭证、权威目录和交接回调之间的交接点。
async function hosted() {
  const { registry, type } = fileFixture();
  const jobs = new Map<string, InternalJob>();
  const loaded = { loaded: true, engines: new Map([[type, 'registered' as const]]) } as const;
  const directory = vi.fn<MainRetryActions['directory']>(() => loaded);
  const binding = vi.fn<MainRetryActions['binding']>(id => {
    const session = registry.peekLocal(id);
    if (!session) return;
    const { account, cwd, revision, model, effort } = session.record;
    if (effort !== undefined && effort !== 'high') throw new Error('意外的测试力度');
    return { instance: session, account, cwd, revision, config: { model, effort: effort ?? null },
      turnId: session.current.lastTurn?.turnId };
  });
  const sent: Parameters<MainRetryActions['handoffSession']>[1]['organize'][] = [];
  const handoff = vi.fn<MainRetryActions['handoffSession']>((_id, request, _options, guard) => {
    if (!guard.current()) return yieldStop;
    sent.push(request.organize);
    return ok;
  });
  const markUnread = vi.fn(), onError = vi.fn(), now = vi.fn(() => 100);
  const hasBackground = vi.fn(() => false);
  const runtime = new MainRuntime({
    registry, now, markUnread, onError, hasBackground,
    retryActions: {
      directory, binding, handoffSession: handoff, accounts: () => [],
      defaultConfig: () => ({ model: 'two', effort: 'low' }), validateChoice: () => ok,
      validateCompact: () => ({ ...ok, models: [] }), compact: () => ok, switchSessionAccount: () => ok,
    },
    scheduler: {
      register(job) { jobs.set(job.id, job); },
      unregister: id => jobs.delete(id), upsertKeyed: vi.fn(),
    },
    schedule: () => () => {}, canResume: () => true, stopDelivery: vi.fn(), shuttingDown: () => false,
    draining: () => false, holding: () => false, hasRunningDelegateJobs: () => false,
    isQuotaCompactActive: () => false, isHostCompacting: () => false,
  });
  cleanups.push(async () => { await runtime.dispose(); expect(onError).not.toHaveBeenCalled(); });
  const session = await (await registry.get(type)).open({ sessionId: 's', cwd: '/work', model: 'one' });
  await runtime.start();
  const { stops } = runtime;
  const { onReset: _plan, ...plain } = waiting;
  stops.set('s', plain);
  expect(await runtime.actions!.setStopOnReset('s', 'handoff')).toEqual(ok);
  expect(stops.get('s')).toStrictEqual(waiting);
  const round = async () => {
    await jobs.get('engine.retryPoll')!.run({} as JobCtx);
    return { calls: handoff.mock.calls.length, sent: [...sent], stop: stops.get('s') };
  };
  const recreate = () => {
    const same = stops.get('s')!;
    stops.clear('s');
    stops.set('s', same);
  };
  return { session, round, type, directory, binding, markUnread, handoff, sent, stops, recreate, now, hasBackground };
}

it.each(['未加载', '暂不可用', '未知', '目录内同值重建', '绑定内同值重建', '扫描后同值重建'] as const)(
  '公开轮询 / %s / 旧轮不得交付，复核新配置和新排期后才可执行', async phase => {
    const h = await hosted();
    const unknown = phase === '未知';
    const interrupted = {
      kind: 'interrupted', reason: '会话引擎不可用：' + h.type, state: 'stopped', attempts: 0, at: 100,
    };
    if (phase === '未加载') h.directory.mockReturnValueOnce({ loaded: false });
    if (phase === '暂不可用') h.directory.mockReturnValueOnce({ loaded: true, engines: new Map([[h.type, 'unavailable' as const]]) });
    if (unknown || phase === '目录内同值重建') h.directory.mockImplementationOnce(() => {
      if (!unknown) h.recreate();
      return { loaded: true, engines: new Map() };
    });
    if (phase === '绑定内同值重建') {
      const live = h.binding('s');
      h.binding.mockImplementationOnce(() => { h.recreate(); return live; });
    }
    if (phase === '扫描后同值重建') h.hasBackground.mockImplementationOnce(() => { h.recreate(); return false; });
    const first = await h.round();
    expect(h.directory).toHaveBeenCalledTimes(phase === '绑定内同值重建' || phase === '扫描后同值重建' ? 0 : 1);
    await h.session.configure({ model: 'two', effort: 'high' });
    const rounds = [first, await h.round(), await h.round()];
    const blocked = { calls: 0, sent: [], stop: unknown ? interrupted : waiting };
    const done = { calls: 1, sent: [nextChoice], stop: null };
    expect(rounds).toStrictEqual(unknown ? [blocked, blocked, blocked] : [blocked, done, done]);
    expect(h.markUnread.mock.calls).toStrictEqual(unknown ? [['s']] : []);
  },
);

it.each(['未交付', '只有标记', '普通拒绝', '部分交付', '已受理'] as const)(
  '公开交接 / %s / 以守卫和实际返回值决定三轮结果', async outcome => {
    const h = await hosted();
    const checks: boolean[] = [];
    const submitted = outcome === '部分交付' || outcome === '已受理';
    const marked = outcome === '只有标记' || outcome === '未交付';
    h.handoff.mockImplementationOnce(async (_id, request, _opts, guard) => {
      if (submitted) {
        checks.push(guard.current());
        h.sent.push(request.organize);
      }
      await h.session.configure({ model: 'two', effort: 'high' });
      if (outcome !== '只有标记') checks.push(guard.current());
      if (outcome === '已受理') return ok;
      return marked ? { ...yieldStop, error: '尚未交付' } : sameFailure;
    });
    const rounds = [await h.round(), await h.round(), await h.round()];
    expect(checks).toStrictEqual(submitted ? [true, false] : outcome === '只有标记' ? [] : [false]);
    const terminal = {
      calls: 1, sent: submitted ? [firstChoice] : [],
      stop: outcome === '已受理' ? null : {
        kind: 'rate_limit', state: 'stopped', account: 'a', attempts: 2, at: 100, resetsAt: 1,
        reason: marked ? '交接失败：尚未交付' : '交接失败：停止记录已变更',
      },
    };
    const done = { calls: 2, sent: [nextChoice], stop: null };
    expect(rounds).toStrictEqual(outcome === '未交付'
      ? [{ calls: 1, sent: [], stop: waiting }, done, done]
      : [terminal, terminal, terminal]);
  },
);

it.each(['成功收尾', '让出写库', '临时码写库', '失败写库'] as const)(
  '公开回调 / %s / 核验中同值删建保留新记录，三轮不会复派', async outcome => {
    const h = await hosted();
    const changes: (StopInfo | null)[] = [];
    const checks: boolean[] = [];
    h.stops.onChange((_id, stop) => changes.push(stop), 's');
    h.handoff.mockImplementationOnce(async (_id, request, _opts, guard) => {
      if (outcome === '成功收尾') h.sent.push(request.organize);
      await h.session.configure({ model: 'two', effort: 'high' });
      checks.push(guard.current());
      if (outcome === '成功收尾') {
        const live = h.binding('s');
        h.binding.mockImplementationOnce(() => { h.recreate(); return live; });
        return ok;
      }
      // 业务失败先读一次时钟生成 stopped，随后才进入 setIfCurrent 的写入窗口。
      if (outcome === '失败写库') h.now.mockReturnValueOnce(100);
      h.now.mockImplementationOnce(() => { h.recreate(); return 100; });
      if (outcome === '临时码写库') throw fault('AUTH_REQUIRED', '登录失效');
      return outcome === '让出写库' ? yieldStop : sameFailure;
    });
    const rounds = [await h.round(), await h.round(), await h.round()];
    const { retryAt: _due, onReset: _action, ...original } = waiting;
    const stop = { ...original, state: 'stopped' };
    const retained = { calls: 1, sent: outcome === '成功收尾' ? [firstChoice] : [], stop };
    expect(checks).toStrictEqual([false]);
    expect(changes).toStrictEqual([stop, null, stop]);
    expect(rounds).toStrictEqual([retained, retained, retained]);
  },
);

it.each(['预撤', '校验拒绝'] as const)('交接准备 / %s / 写库时钟中换版，旧检查不能产生任何写入', async phase => {
  const { binding, now, options, poll, stops } = await setup();
  const live = binding();
  options.binding.mockReturnValue(live);
  const changed = vi.fn();
  stops.onChange(changed, 's');
  options.validateChoice.mockReturnValueOnce(ok).mockImplementationOnce(() => {
    now.mockImplementationOnce(() => { live.revision = 1; return 100; });
    return phase === '预撤' ? ok : { ok: false, error: '旧选择已无效' };
  });
  await poll();
  expect(live.revision).toBe(1);
  expect(changed).not.toHaveBeenCalled();
  expect(stops.get('s')).toStrictEqual(waiting);
  expect(options.handoffSession).not.toHaveBeenCalled();
});

it.each(['未交付', 'ENGINE_UNAVAILABLE', 'AUTH_REQUIRED', 'ACCOUNT_UNAVAILABLE'] as const)(
  'D2 rebound / %s / b 不接管 a 的原排期，公开切回 a 后只交接一次',
  async outcome => {
    const { session, options, stops, poll, sent } = await setup();
    const source = { ...session.record.account };
    const target = { ...source, accountId: 'b' };
    const organize = { ...saved.organize, account: 'b' };
    options.handoffPref.mockReturnValue({ ...saved, organize });
    const entered = latch(), resume = latch();
    const checks: boolean[] = [];
    const changes: (StopInfo | null)[] = [];
    stops.onChange((_id, info) => changes.push(info), 's');
    options.handoffSession.mockImplementationOnce(async (_id, _request, _opts, guard) => {
      checks.push(guard.current());
      if (!checks[0]) return yieldStop;
      await session.configure({ account: target });
      checks.push(guard.rebound(), guard.current());
      entered.release();
      if (outcome !== '未交付') throw fault(outcome, '暂不可用');
      await resume.wait;
      checks.push(guard.current());
      return yieldStop;
    });
    const work = poll();
    try {
      await Promise.race([entered.wait, work]);
      expect(session.record.account).toStrictEqual(target);
      if (outcome === '未交付') await session.configure({ model: 'two', effort: 'high' });
    } finally {
      resume.release();
      await work;
    }
    expect(checks).toStrictEqual(outcome === '未交付' ? [true, true, true, false] : [true, true, true]);
    const snapshot = () => ({
      calls: options.handoffSession.mock.calls.length, sent: [...sent], stop: stops.get('s'), writes: changes.length,
    });
    const restored = { calls: 1, sent: [], stop: waiting, writes: 2 };
    expect(snapshot()).toStrictEqual(restored);
    await poll();
    expect(snapshot()).toStrictEqual(restored);
    expect(session.record.account).toStrictEqual(target);
    await session.configure({ account: source });
    await poll();
    expect(snapshot()).toStrictEqual({ calls: 2, sent: [organize], stop: null, writes: 4 });
    await poll();
    expect(options.handoffSession).toHaveBeenCalledTimes(2);
    expect(sent).toStrictEqual([organize]);
    expect(stops.get('s')).toBeNull();
  },
);

it('D2 rebound / 已确认 b 后回调内自行切回 a，旧守卫无权回写预撤记录', async () => {
  const { session, options, stops, poll, sent } = await setup();
  const source = { ...session.record.account };
  options.handoffPref.mockReturnValue({ ...saved, organize: { ...saved.organize, account: 'b' } });
  const checks: boolean[] = [];
  const changes: (StopInfo | null)[] = [];
  stops.onChange((_id, info) => changes.push(info), 's');
  options.handoffSession.mockImplementationOnce(async (_id, _request, _opts, guard) => {
    checks.push(guard.current());
    if (!checks[0]) return yieldStop;
    await session.configure({ account: { ...source, accountId: 'b' } });
    checks.push(guard.rebound(), guard.current());
    await session.configure({ account: source });
    checks.push(guard.current(), guard.rebound());
    throw fault('AUTH_REQUIRED', '登录失效');
  });
  await poll();
  await poll();
  await poll();
  const { retryAt: _due, onReset: _plan, ...rest } = waiting;
  const withdrawn = { ...rest, state: 'stopped' };
  expect(session.record.account).toStrictEqual(source);
  expect(checks).toStrictEqual([true, true, true, false, false]);
  expect(changes).toStrictEqual([withdrawn]);
  expect(stops.get('s')).toStrictEqual(withdrawn);
  expect(options.handoffSession).toHaveBeenCalledOnce();
  expect(sent).toStrictEqual([]);
});

const compactTarget = { account: 'b', model: 'two' };

it.each(['paused', 'isQuotaCompactActive', 'idle', 'binding'] as const)(
  'D2 pin / %s / 手动压缩同步同值重建，只有新调用可消费新记录',
  async phase => {
    const { actions, binding, options, stops } = await setup();
    const counts = observePins(stops);
    let replacements = 0;
    const replace = () => {
      if (replacements) return;
      ++replacements;
      const same = stops.get('s')!;
      stops.clear('s');
      stops.set('s', same);
    };
    if (phase === 'binding') options.binding.mockImplementationOnce(() => { replace(); return binding(); });
    else options[phase] = () => { replace(); return phase === 'idle'; };
    const compact = vi.fn<ResetActionsOptions['compact']>((id, _request, current) => {
      if (!current()) return { ok: false, error: '停止记录已变更' };
      stops.clear(id);
      return ok;
    });
    const host: ResetActionsOptions = options;
    host.compact = compact;
    const first = await actions.retryCompact('s', compactTarget);
    const after = { first, calls: compact.mock.calls.length, stop: stops.get('s'), pins: { ...counts } };
    const second = await actions.retryCompact('s', compactTarget);
    expect(after).toStrictEqual({
      first: { ok: false, error: '停止记录已变更' }, calls: 0, stop: waiting, pins: { opened: 1, released: 1 },
    });
    expect(replacements).toBe(1);
    expect(second).toStrictEqual(ok);
    expect(counts).toStrictEqual({ opened: 2, released: 2 });
    expect(compact).toHaveBeenCalledOnce();
    expect(compact.mock.calls[0][1]).toStrictEqual({ target: compactTarget });
    expect(stops.get('s')).toBeNull();
  },
);

function observePins(stops: StopStore) {
  const pin = stops.pin.bind(stops);
  const counts = { opened: 0, released: 0 };
  vi.spyOn(stops, 'pin').mockImplementation(id => {
    const entry = pin(id);
    counts.opened++;
    return { current: entry.current, release() { counts.released++; entry.release(); } };
  });
  return counts;
}

it.each(['暂停', '无记录', '忙态', '入口异常', '绑定异常'] as const)(
  'D2 pin / %s / 手动压缩早退和异常均释放入口凭证',
  async phase => {
    const { actions, options, stops } = await setup();
    const counts = observePins(stops);
    const fail = () => { throw new Error('宿主异常'); };
    if (phase === '暂停') options.paused = () => true;
    if (phase === '无记录') stops.clear('s');
    if (phase === '忙态') options.idle = () => false;
    if (phase === '入口异常') options.paused = fail;
    if (phase === '绑定异常') options.binding.mockImplementationOnce(fail);
    const work = actions.retryCompact('s', compactTarget);
    if (phase === '入口异常' || phase === '绑定异常') await expect(work).rejects.toThrow('宿主异常');
    else expect(await work).toStrictEqual({
      ok: false, error: phase === '无记录' ? '该会话没有停止记录' : '会话正在执行中，无法压缩',
    });
    expect(counts).toStrictEqual({ opened: 1, released: 1 });
    expect(stops.get('s')).toStrictEqual(phase === '无记录' ? null : waiting);
  },
);

it('D2 pin / 手动压缩在首次让出前交给 watch，等待中同值重写仍拦截且不增加入口点读', async () => {
  const { actions, options, stops } = await setup();
  const counts = observePins(stops);
  const reads = vi.spyOn(stops, 'get');
  const gate = latch();
  const checks: boolean[] = [];
  const host: ResetActionsOptions = options;
  let atCompact: typeof counts | undefined;
  host.compact = async (_id, _request, current) => {
    atCompact = { ...counts };
    await gate.wait;
    checks.push(current());
    return { ok: false, error: '已过期的失败' };
  };
  const work = actions.retryCompact('s', compactTarget);
  const before = { ...counts, reads: reads.mock.calls.length };
  try { stops.set('s', waiting); } finally { gate.release(); }
  expect(await work).toStrictEqual({ ok: false, error: '已过期的失败' });
  expect(atCompact).toStrictEqual({ opened: 1, released: 1 });
  expect(before).toStrictEqual({ opened: 1, released: 1, reads: 3 });
  expect(counts).toStrictEqual({ opened: 1, released: 1 });
  expect(checks).toStrictEqual([false]);
  expect(stops.get('s')).toStrictEqual(waiting);
});
