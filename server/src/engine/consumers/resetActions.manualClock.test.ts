import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { fixture } from '../runtime/fake-adapter.js';
import { ResetActions, type ResetActionsOptions } from './resetActions.js';
import { StopStore } from './stops.js';

const common = {
  kind: 'rate_limit', reason: '额度已用尽', account: 'a', attempts: 2, at: 30, resetsAt: 1,
  suggest: { account: 'b', remainPct: 72 },
} as const;
const scheduled = { ...common, state: 'waiting', retryAt: 100 } as const;
const initial: StopInfo = {
  ...scheduled, onReset: 'compact', onResetCompact: { account: 'b', model: 'one' }, error: '上次失败',
};
const target = { account: 'b', model: 'two' };
const methods = ['retry', 'handoff', 'switch', 'compact', 'cancel'] as const;
type Manual = typeof methods[number];

function expected(method: Manual): StopInfo {
  if (method === 'cancel') return { ...common, state: 'stopped' };
  if (method === 'retry') return scheduled;
  if (method === 'compact') return { ...scheduled, onReset: 'compact', onResetCompact: target };
  return { ...scheduled, onReset: method };
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const f = fixture(true, { database: join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') });
  cleanups.push(f.dispose);
  const engine = await f.registry.get(f.type);
  const session = await engine.open({ sessionId: 's', cwd: '/work', model: 'one' });
  const now = vi.fn(() => 100);
  const stops = new StopStore(f.registry.store, { now });
  stops.set('s', initial);
  const options: ResetActionsOptions = {
    stops, now: () => 100,
    binding: () => ({ instance: session, account: session.record.account, cwd: '/work' }),
    paused: () => false, idle: () => true, isQuotaCompactActive: () => false,
    engineStatus: () => 'registered', markUnread: vi.fn(), accounts: () => [],
    validateCompact: () => ({ ok: true, models: [{ id: 'two' }] }),
    defaultConfig: () => ({ model: 'one', effort: 'medium' }), validateChoice: () => ({ ok: true }),
    handoffSession: vi.fn(), switchSessionAccount: vi.fn(), compact: vi.fn(), retryOriginal: vi.fn(),
  };
  const actions = new ResetActions(options);
  cleanups.push(() => actions.dispose());
  const changes: (StopInfo | null)[] = [];
  cleanups.push(stops.onChange((_id, info) => changes.push(info), 's'));

  // 写入本身会使 current() 失效，单看失效无法证明调用方执行过 release()。
  const pin = stops.pin.bind(stops);
  const releases: number[] = [];
  vi.spyOn(stops, 'pin').mockImplementation(id => {
    const entry = pin(id);
    const index = releases.push(0) - 1;
    return { current: entry.current, release() { releases[index]++; entry.release(); } };
  });
  function checkReleased() {
    expect(releases.length).toBeGreaterThan(0);
    for (const count of releases) expect(count).toBe(1);
  }
  function invoke(method: Manual) {
    if (method === 'cancel') return actions.retryCancel('s');
    return actions.setStopOnReset('s', method, method === 'compact' ? target : undefined);
  }
  // 构造恢复和初次落库都已结束。单次回调只挂在 StopStore 的写库时钟。
  now.mockClear();
  return { now, actions, options, stops, changes, invoke, checkReleased };
}

for (const outer of methods) {
  it.each(['取消', '设置', '同值重建', '清除'] as const)(
    '手动 ' + outer + ' 写库取时钟时重入%s，只有内层能改变记录和通知',
    async inner => {
      const { now, actions, stops, changes, invoke, checkReleased } = await setup();
      const next = outer === 'switch' ? 'handoff' : 'switch';
      const winner = inner === '取消' ? expected('cancel') : inner === '设置' ? expected(next)
        : inner === '同值重建' ? initial : null;
      let setting: ReturnType<ResetActions['setStopOnReset']> | undefined;
      let inside: StopInfo | null | undefined;
      now.mockImplementationOnce(() => {
        if (inner === '取消') actions.retryCancel('s');
        else if (inner === '设置') setting = actions.setStopOnReset('s', next);
        else {
          const same = stops.get('s')!;
          stops.clear('s');
          if (inner === '同值重建') stops.set('s', same);
        }
        inside = stops.get('s');
        return 100;
      });

      const result = await invoke(outer);
      if (inner === '设置') expect(await setting).toStrictEqual({ ok: true });
      expect(inside).toStrictEqual(winner);
      expect(stops.get('s')).toStrictEqual(winner);
      expect(changes).toStrictEqual(inner === '同值重建' ? [null, initial] : [winner]);
      expect(result).toStrictEqual(outer === 'cancel' ? undefined : { ok: false, error: '停止记录已变更', code: 400 });
      checkReleased();
    },
  );

  it('手动 ' + outer + ' 无重入时写入一次并释放凭证', async () => {
    const { now, stops, changes, invoke, checkReleased } = await setup();
    expect(await invoke(outer)).toStrictEqual(outer === 'cancel' ? undefined : { ok: true });
    expect(stops.get('s')).toStrictEqual(expected(outer));
    expect(changes).toStrictEqual([expected(outer)]);
    expect(now).toHaveBeenCalledOnce();
    checkReleased();
  });
}

it.each(['handoff', 'cancel'] as const)('手动 %s 写库时钟抛错，不落库、不通知并释放凭证', async method => {
  const { now, stops, changes, invoke, checkReleased } = await setup();
  const error = new Error('写库时钟异常');
  now.mockImplementationOnce(() => { throw error; });
  if (method === 'cancel') expect(() => invoke(method)).toThrow(error);
  else await expect(invoke(method)).rejects.toBe(error);
  expect(stops.get('s')).toStrictEqual(initial);
  expect(changes).toStrictEqual([]);
  checkReleased();
});

it.each(['handoff', 'compact'] as const)('手动 %s 取时钟时启动新校验，外层不能写入或释放新占用', async outer => {
  const { now, actions, options, stops, changes, invoke, checkReleased } = await setup();
  const next = { ...target, model: 'next' };
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let inner!: ReturnType<ResetActions['setStopOnReset']>;
  now.mockImplementationOnce(() => {
    vi.spyOn(options, 'validateCompact').mockImplementationOnce(async () => {
      await gate;
      return { ok: true as const, models: [{ id: next.model }] };
    });
    inner = actions.setStopOnReset('s', 'compact', next);
    return 100;
  });

  expect(await invoke(outer)).toStrictEqual({ ok: false, error: '停止记录已变更', code: 400 });
  expect(stops.get('s')).toStrictEqual(initial);
  expect(changes).toStrictEqual([]);
  expect(await actions.retryCompact('s', target)).toStrictEqual({ ok: false, error: '会话正在执行中，无法压缩' });
  expect(options.compact).not.toHaveBeenCalled();
  finish();
  expect(await inner).toStrictEqual({ ok: true });
  const winner = { ...scheduled, onReset: 'compact', onResetCompact: next };
  expect(stops.get('s')).toStrictEqual(winner);
  expect(changes).toStrictEqual([winner]);
  checkReleased();
});

it('手动设置取时钟时启动立即压缩，尚未改写停止记录的执行也能拦住外层', async () => {
  const { now, actions, options, stops, changes, invoke, checkReleased } = await setup();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const compact = vi.mocked(options.compact).mockImplementationOnce(async () => {
    await gate;
    return { ok: true as const };
  });
  let inner!: ReturnType<ResetActions['retryCompact']>;
  now.mockImplementationOnce(() => {
    inner = actions.retryCompact('s', target);
    return 100;
  });

  expect(await invoke('switch')).toStrictEqual({ ok: false, error: '停止记录已变更', code: 400 });
  expect(compact).toHaveBeenCalledOnce();
  expect(compact).toHaveBeenCalledWith('s', { target }, expect.any(Function));
  expect(stops.get('s')).toStrictEqual(initial);
  expect(changes).toStrictEqual([]);
  finish();
  expect(await inner).toStrictEqual({ ok: true });
  checkReleased();
});

it('压缩校验拒绝后无须改选即可立即压缩', async () => {
  const { actions, options, stops, changes, invoke, checkReleased } = await setup();
  vi.spyOn(options, 'validateCompact').mockReturnValueOnce({ ok: false, error: '模型不可用' });
  expect(await invoke('compact')).toStrictEqual({ ok: false, error: '模型不可用', code: 400 });
  expect(stops.get('s')).toStrictEqual(initial);
  expect(changes).toStrictEqual([]);
  vi.mocked(options.compact).mockResolvedValueOnce({ ok: true });
  expect(await actions.retryCompact('s', target)).toStrictEqual({ ok: true });
  expect(options.compact).toHaveBeenCalledOnce();
  expect(options.compact).toHaveBeenCalledWith('s', { target }, expect.any(Function));
  checkReleased();
});

for (const method of ['handoff', 'cancel'] as const) {
  it.each(['paused', 'isQuotaCompactActive'] as const)('手动 ' + method + ' 取时钟时仅 %s 变为真', async flag => {
    const { now, options, stops, changes, invoke, checkReleased } = await setup();
    now.mockImplementationOnce(() => {
      vi.spyOn(options, flag).mockReturnValue(true);
      return 100;
    });
    const cancelled = method === 'cancel' && flag === 'paused';
    expect(await invoke(method)).toStrictEqual(method === 'cancel' ? undefined : { ok: false, error: '停止记录已变更', code: 400 });
    expect(now).toHaveBeenCalledOnce();
    expect(stops.get('s')).toStrictEqual(cancelled ? expected('cancel') : initial);
    expect(changes).toStrictEqual(cancelled ? [expected('cancel')] : []);
    checkReleased();
  });
}
