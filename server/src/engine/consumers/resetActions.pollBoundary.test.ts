import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { fault } from '../contract.js';
import { fixture } from '../runtime/fake-adapter.js';
import { ResetActions, type ResetActionsOptions } from './resetActions.js';
import { RetryPoller, type RetryPollerOptions } from './retryPoller.js';
import { StopStore } from './stops.js';

type Reset = keyof RetryPollerOptions['onReset'];
const ok = { ok: true } as const;
const due: StopInfo = {
  kind: 'rate_limit', state: 'waiting', account: 'a', cwd: '/work', reason: '额度已用尽',
  attempts: 2, at: 30, resetsAt: 1, retryAt: 100, suggest: { account: 'b', remainPct: 72 },
};
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
});

function setup(action: Reset) {
  const f = fixture(true, { database: join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') });
  cleanups.push(f.dispose);
  const now = () => 100;
  const stops = new StopStore(f.registry.store, { now });
  const account = { machine: f.registry.machine, type: f.type, accountId: 'a' };
  const other = { ...account, accountId: 'b' };
  const callbacks = {
    compact: vi.fn<ResetActionsOptions['compact']>(() => ok),
    handoff: vi.fn<ResetActionsOptions['handoffSession']>(() => ok),
    switch: vi.fn<ResetActionsOptions['switchSessionAccount']>(() => ok),
  };
  const actions = new ResetActions({
    stops, now, binding: () => ({ instance: f, account, cwd: '/work' }),
    paused: () => false, idle: () => true, isQuotaCompactActive: () => false,
    engineStatus: () => 'registered', markUnread: vi.fn(),
    accounts: () => [{ account: { ref: other, state: 'ready' }, isApi: false,
      quota: { account: other, windows: [{ id: 'w', label: '窗口', usedPercent: 28 }] } }],
    defaultConfig: () => ({ model: 'two', effort: 'low' }),
    validateChoice: () => ok, validateCompact: () => ({ ...ok, models: [] }),
    compact: callbacks.compact, handoffSession: callbacks.handoff, switchSessionAccount: callbacks.switch,
    retryOriginal: () => ok,
  });
  stops.set('blocked', { ...due, onReset: action,
    ...(action === 'compact' && { onResetCompact: { account: 'b', model: 'two' } }) });
  const order = ['blocked', 'same', 'next'];
  const list = vi.fn(() => stops.list()
    .sort((a, b) => order.indexOf(a.sessionId) - order.indexOf(b.sessionId))
    .map(({ sessionId, info }) => ({ sessionId, stop: info })));
  const dispatched: Reset[] = [];
  const sent: string[] = [];
  const errors = vi.fn();
  // 从创建时就观察每个任务，避免等到闸门释放才处理拒绝。仍将原 Promise 交还轮询器。
  const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
  function track<T>(task: Promise<T>) {
    pending.push(Promise.allSettled([task]));
    return task;
  }
  const dispatch = (key: Reset) => (id: string, stop: StopInfo) => {
    dispatched.push(key);
    return track(actions.onReset[key](id, stop));
  };
  const poller = new RetryPoller({
    scheduler: { register: vi.fn(), unregister: vi.fn() }, retryPollMs: 0, now, onError: errors,
    onReset: { compact: dispatch('compact'), handoff: dispatch('handoff'), switch: dispatch('switch') },
    executeRetry: async id => { sent.push(id); stops.clear(id); },
    track,
    stops: {
      list,
      get: id => stops.get(id), pin: id => stops.pin(id),
      set: (id, info, current) => stops.setIfCurrent(id, info, current),
    },
    shuttingDown: () => false, draining: () => false, holding: () => false,
    idle: () => ({ hasBackground: () => false, isCompacting: () => false, hasRunningDelegateJobs: () => false }),
  });
  cleanups.push(() => { poller.dispose(); actions.dispose(); });
  async function drain() {
    const results: PromiseSettledResult<unknown>[] = [];
    for (const task of pending) results.push(...await task);
    expect(results.filter(r => r.status === 'rejected')).toStrictEqual([]);
    expect(errors).not.toHaveBeenCalled();
  }
  return { stops, callbacks, poller, track, drain, list, dispatched, sent };
}

for (const mode of ['抛出 ACCOUNT_NOT_FOUND', '返回同文案拒绝'] as const) {
  it.each(['handoff', 'switch'] as const)('C41 %s ' + mode + ' 时停止，下一轮不再派发', async action => {
    const { stops, callbacks, poller, dispatched, sent, drain } = setup(action);
    const active = callbacks[action];
    active.mockImplementation(() => {
      if (mode === '抛出 ACCOUNT_NOT_FOUND') throw fault('ACCOUNT_NOT_FOUND', '账号不存在');
      return { ok: false, error: '账号不存在' } as const;
    });
    const snapshot = () => ({ calls: active.mock.calls.length, stop: stops.get('blocked') });
    await poller.tick();
    const first = snapshot();
    await poller.tick();
    const second = snapshot();
    await drain();
    const stopped: StopInfo = {
      kind: 'rate_limit', state: 'stopped', account: 'a', cwd: '/work', at: 100, attempts: 2, resetsAt: 1,
      reason: action === 'handoff' ? '交接失败：账号不存在' : '切换账号失败：账号不存在',
    };
    const expected = { calls: 1, stop: stopped };
    expect({ first, second, dispatched, sent }).toStrictEqual({ first: expected, second: expected, dispatched: [action], sent: [] });
    expect(callbacks[action === 'handoff' ? 'switch' : 'handoff']).not.toHaveBeenCalled();
    expect(callbacks.compact).not.toHaveBeenCalled();
  });
}

// 所有非闸门回调都同步完成或返回已兑现的 Promise。跨过一次事件循环即可观察它们的后续微任务。
const checkpoint = () => new Promise<void>(resolve => setImmediate(resolve));

it.each(['compact', 'handoff', 'switch'] as const)('P1 %s 挂起时核对本轮后续会话和下一轮的实际投递', async action => {
  const { stops, callbacks, poller, track, drain, list, dispatched, sent } = setup(action);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = 0;
  let finished = 0;
  let completed = 0;
  callbacks[action].mockImplementation(async () => {
    entered++;
    await gate;
    if (action !== 'handoff') stops.clear('blocked');
    finished++;
    return ok;
  });
  const start = () => { track(poller.tick().then(() => { completed++; })); };
  const snapshot = () => ({
    entered, finished, completed, scans: list.mock.calls.length, dispatched: [...dispatched], sent: [...sent],
  });
  stops.set('same', due);
  try {
    start();
    await checkpoint();
    const first = snapshot();
    stops.set('next', due);
    start();
    await checkpoint();
    const second = snapshot();
    const blocked = { entered: 1, finished: 0, scans: 1, dispatched: [action], sent: [] };
    expect({ first, second }).toStrictEqual(action === 'compact' ? {
      first: { ...blocked, completed: 1, sent: ['same'] },
      second: { ...blocked, completed: 2, scans: 2, sent: ['same', 'next'] },
    } : {
      first: { ...blocked, completed: 0 },
      second: { ...blocked, completed: 1 },
    });
  } finally {
    release();
    await drain();
    await checkpoint();
    expect({ entered, finished, completed }).toStrictEqual({ entered: 1, finished: 1, completed: 2 });
    expect(stops.get('blocked')).toBeNull();
  }
  expect(sent).toStrictEqual(action === 'compact' ? ['same', 'next'] : ['same']);
  await poller.tick();
  await drain();
  expect(sent).toStrictEqual(['same', 'next']);
  expect(dispatched).toStrictEqual([action]);
  expect(stops.list()).toStrictEqual([]);
});
