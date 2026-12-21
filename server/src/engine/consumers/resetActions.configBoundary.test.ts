import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { fault } from '../contract.js';
import { fixture } from '../runtime/fake-adapter.js';
import { ResetActions, type ResetActionsOptions } from './resetActions.js';
import { RetryPoller } from './retryPoller.js';
import { StopStore } from './stops.js';

const ok = { ok: true } as const;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
});

async function setup(action: 'handoff' | 'switch', projectCwd = true) {
  const f = fixture(true, { database: join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') });
  cleanups.push(f.dispose);
  const engine = await f.registry.get(f.type);
  const session = await engine.open({ sessionId: 's', cwd: '/work', model: 'one' });
  const now = () => 100;
  const stops = new StopStore(f.registry.store, { now });
  const waiting: StopInfo = {
    kind: 'rate_limit', state: 'waiting', account: 'a', cwd: '/work', at: 30, attempts: 2, reason: '额度已用尽',
    retryAt: 100, resetsAt: 1, suggest: { account: 'b', remainPct: 72 }, onReset: action,
  };
  stops.set('s', waiting);
  const other = { ...session.record.account, accountId: 'b' };
  const findCwd = vi.fn(async () => '/work');
  const validateChoice = vi.fn<ResetActionsOptions['validateChoice']>(() => ok);
  const handoff = vi.fn<ResetActionsOptions['handoffSession']>(() => ok);
  const switchAccount = vi.fn<ResetActionsOptions['switchSessionAccount']>(() => ok);
  const actions = new ResetActions({
    stops, now, findCwd, validateChoice, handoffSession: handoff, switchSessionAccount: switchAccount,
    binding() {
      const { account, cwd, model, effort, revision } = session.record;
      if (effort !== undefined && effort !== 'high') throw new Error('意外的测试力度');
      return { instance: session, account, cwd: projectCwd ? cwd : undefined, revision,
        config: { model, effort: effort ?? 'medium' } };
    },
    paused: () => false, idle: () => true, isQuotaCompactActive: () => false,
    engineStatus: () => 'registered', markUnread: vi.fn(),
    accounts: () => [{ account: { ref: other, state: 'ready' }, isApi: false,
      quota: { account: other, windows: [{ id: 'w', label: '窗口', usedPercent: 28 }] } }],
    defaultConfig: () => ({ model: 'two', effort: 'low' }),
    validateCompact: () => ({ ...ok, models: [] }), compact: () => ok, retryOriginal: () => ok,
  });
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
  cleanups.push(() => { poller.dispose(); actions.dispose(); });
  return { engine, session, stops, waiting, poll: () => poller.tick(), findCwd, validateChoice, handoff, switchAccount, errors };
}

for (const [action, reason] of [
  ['handoff', '交接失败：内部故障'], ['switch', '切换账号失败：内部故障'],
] as const) {
  it.each(['INTERNAL', 'ENGINE_UNAVAILABLE', 'AUTH_REQUIRED', 'ACCOUNT_UNAVAILABLE', 'Error'] as const)(
    'C41 ' + action + ' 抛出 %s，逐轮核验完整停止记录和实际调用次数', async code => {
      const { poll, waiting, stops, handoff, switchAccount, errors } = await setup(action);
      const fail = () => { throw code === 'Error' ? new Error('内部故障') : fault(code, '内部故障'); };
      const active = action === 'handoff' ? handoff : switchAccount;
      active.mockImplementation(fail);
      const snapshot = () => ({ stop: stops.get('s'), calls: active.mock.calls.length });
      await poll();
      const first = snapshot();
      await poll();
      const second = snapshot();
      expect(errors).not.toHaveBeenCalled();
      expect(action === 'handoff' ? switchAccount : handoff).not.toHaveBeenCalled();
      const temporary = code === 'ENGINE_UNAVAILABLE' || code === 'AUTH_REQUIRED' || code === 'ACCOUNT_UNAVAILABLE';
      const stop: StopInfo = temporary ? waiting : {
        kind: 'rate_limit', state: 'stopped', account: 'a', cwd: '/work', at: 100, attempts: 2, reason, resetsAt: 1,
      };
      expect({ first, second }).toStrictEqual({
        first: { stop, calls: 1 }, second: { stop, calls: temporary ? 2 : 1 },
      });
    },
  );
}

it('公开 open 拒绝空目录，正常投影有 cwd 时同步校验并进入交接回调', async () => {
  const { engine, session, waiting, stops, poll, findCwd, validateChoice, handoff, errors } = await setup('handoff');
  await expect(engine.open({ cwd: '' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(session.record).toMatchObject({ cwd: '/work', model: 'one', revision: 0 });
  const { cwd: _cwd, ...noCwd } = waiting;
  stops.set('s', noCwd);
  const work = poll();
  const beforeYield = [findCwd.mock.calls.length, validateChoice.mock.calls.length, handoff.mock.calls.length];
  await work;
  expect(beforeYield).toStrictEqual([0, 2, 1]);
  expect(handoff.mock.calls[0][2]).toStrictEqual({ record: false, cwd: '/work' });
  expect(stops.get('s')).toBeNull();
  expect(errors).not.toHaveBeenCalled();
});

it('兼容投影不提供 cwd 时优先用 stop.cwd，两者都缺才等 findCwd', async () => {
  const { session, waiting, stops, poll, findCwd, handoff, errors } = await setup('handoff', false);
  expect(session.record.cwd).toBe('/work');
  await poll();
  expect(findCwd).not.toHaveBeenCalled();
  expect(handoff).toHaveBeenCalledOnce();
  const { cwd: _cwd, ...noCwd } = waiting;
  stops.set('s', noCwd);
  const work = poll();
  const beforeYield = [findCwd.mock.calls.length, handoff.mock.calls.length];
  await work;
  expect(beforeYield).toStrictEqual([1, 1]);
  expect(handoff).toHaveBeenCalledTimes(2);
  expect(stops.get('s')).toBeNull();
  expect(errors).not.toHaveBeenCalled();
});
