import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FrontRecovery } from './frontRecovery.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function fixture(run: (id: string) => Promise<void>) {
  const open = new Map<string, number>();
  let seq = 0;
  const add = (id: string) => open.set(id, ++seq);
  const report = vi.fn();
  const reconcile = vi.fn(async (id: string) => { await run(id); return 'unchanged' as const; });
  const inspect = vi.fn(async (_id: string): Promise<void> => {});
  const recovery = new FrontRecovery({
    unsettled(after = 0) {
      return [...open].filter(([, n]) => n > after).slice(0, 2).map(([id, n]) => ({ id, seq: n }));
    },
    reconcile,
    async inspect(id) { await inspect(id); return 'unchanged' as const; },
  }, report);
  return { recovery, open, add, report, reconcile, inspect };
}

it('同号单飞，未结原号按 1、5、30 秒退避，新收件不提前唤醒或续期旧号', async () => {
  const { recovery, add, open, reconcile } = fixture(async id => {
    if (id !== 'old') open.delete(id);
  });
  add('old');
  const first = recovery.wake();
  expect(recovery.wake()).toBe(first);
  await first;
  for (const [index, delay] of [1000, 5000, 30000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    add(`new${index}`);
    await recovery.wake();
    expect(reconcile.mock.calls.filter(([id]) => id === 'old')).toHaveLength(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reconcile.mock.calls.at(-1)).toEqual(['old']);
  }
  await vi.advanceTimersByTimeAsync(60000);
  await recovery.wake();
  expect(reconcile.mock.calls.flat()).toEqual(['old', 'new0', 'old', 'new1', 'old', 'new2', 'old']);
  expect(vi.getTimerCount()).toBe(0);
  await recovery.stop();
});

it('显式查证仅限耗尽原号，未知和异常均不重投、不续期，已结不再查', async () => {
  const { recovery, add, open, reconcile, report, inspect } = fixture(async id => {
    if (id === 'new') open.delete(id);
  });
  add('old');
  add('other');
  await recovery.wake();
  await vi.advanceTimersByTimeAsync(35999);
  await recovery.reconcileExhausted('old');
  await vi.advanceTimersByTimeAsync(1);
  await recovery.reconcileExhausted('missing');
  open.delete('other');
  await recovery.reconcileExhausted('other');
  expect(inspect).not.toHaveBeenCalled();
  const flight = recovery.reconcileExhausted('old');
  expect(recovery.reconcileExhausted('old')).toBe(flight);
  expect(recovery.reconcileExhausted('other')).toBe(flight);
  await flight;
  inspect.mockRejectedValueOnce(new Error('断线'));
  await recovery.reconcileExhausted('old');
  expect(report).toHaveBeenCalledTimes(1);
  add('new');
  await recovery.wake();
  await vi.advanceTimersByTimeAsync(60000);
  expect(inspect.mock.calls).toEqual([['old'], ['old']]);
  expect(reconcile.mock.calls.filter(([id]) => id === 'old')).toHaveLength(4);
  expect(vi.getTimerCount()).toBe(0);
  inspect.mockImplementationOnce(async id => { open.delete(id); });
  await recovery.reconcileExhausted('old');
  await recovery.reconcileExhausted('old');
  expect(inspect).toHaveBeenCalledTimes(3);
  await recovery.stop();
});

it('显式查证与普通恢复共用四路，关闭丢弃排队查证并等待在途', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { recovery, add, inspect } = fixture(async id => { if (id === 'new') await gate; });
  inspect.mockImplementation(async () => { await gate; });
  for (const id of ['a', 'b', 'c', 'd']) add(id);
  await recovery.wake();
  await vi.advanceTimersByTimeAsync(36000);
  add('new');
  const flight = recovery.wake();
  await vi.advanceTimersByTimeAsync(0);
  for (const id of ['new', 'a', 'b', 'c', 'd']) expect(recovery.reconcileExhausted(id)).toBe(flight);
  await vi.advanceTimersByTimeAsync(0);
  expect(recovery.reconcileExhausted('a')).toBe(flight);
  expect(inspect.mock.calls.flat()).toEqual(['a', 'b', 'c']);
  const stopping = recovery.stop();
  expect(stopping).toBe(flight);
  release();
  await stopping;
  await recovery.reconcileExhausted('d');
  expect(inspect.mock.calls.flat()).toEqual(['a', 'b', 'c']);
  expect(vi.getTimerCount()).toBe(0);
});

it('慢请求不阻塞后页及新增收件，异常只报告本次，完成后不再查', async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let fail = true;
  const { recovery, add, open, report, reconcile } = fixture(async id => {
    if (id === 'slow') await slow;
    if (id === 'error' && fail) { fail = false; throw new Error('断线'); }
    open.delete(id);
  });
  for (const id of ['slow', 'error', 'a', 'b', 'c', 'd']) add(id);
  const flight = recovery.wake();
  await vi.advanceTimersByTimeAsync(0);
  add('new');
  expect(recovery.wake()).toBe(flight);
  await vi.advanceTimersByTimeAsync(1000);
  expect([...open.keys()]).toEqual(['slow']);
  expect(report).toHaveBeenCalledTimes(1);
  expect(reconcile.mock.calls.flat()).toEqual(['slow', 'error', 'a', 'b', 'c', 'd', 'new', 'error']);
  release();
  await flight;
  expect(vi.getTimerCount()).toBe(0);
  await recovery.stop();
});

it('停止清掉退避，等在途回执写完，不再领取后页或接受唤醒', async () => {
  let release!: () => void;
  const writing = new Promise<void>(resolve => { release = resolve; });
  const written: string[] = [];
  const { recovery, add, reconcile } = fixture(async id => {
    if (id === 'unknown') return;
    await writing;
    written.push(id);
  });
  for (const id of ['unknown', 'a', 'b', 'c', 'd', 'e', 'f']) add(id);
  void recovery.wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1);
  const stopping = recovery.stop();
  expect(recovery.stop()).toBe(stopping);
  let stopped = false;
  void stopping.then(() => { stopped = true; });
  void recovery.wake();
  await vi.advanceTimersByTimeAsync(60000);
  expect(stopped).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  release();
  await stopping;
  await recovery.wake();
  expect(written).toEqual(['a', 'b', 'c', 'd']);
  expect(reconcile.mock.calls.flat()).toEqual(['unknown', ...written]);
});

it('排队后立即停止，不启动首个请求', async () => {
  const { recovery, add, reconcile } = fixture(async () => {});
  add('a');
  void recovery.wake();
  await recovery.stop();
  expect(reconcile).not.toHaveBeenCalled();
});
