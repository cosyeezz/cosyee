import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler } from '../scheduler/engine.ts';
import { AccountCollector, type AccountCollectorDeps } from './account-collector.ts';
import type { AccountKey } from './database.ts';

import { fault } from '../engine/contract.js';

const a: AccountKey = { family: 'claude', id: 'sample-a' };
const b: AccountKey = { family: 'codex', id: a.id };
const c: AccountKey = { family: 'claude', id: 'sample-c' };
const minute = 60_000;

function deferred() {
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>(done => { resolve = done; });
  return { promise, resolve };
}

describe('AccountCollector', () => {
  let scheduler: Scheduler;
  let collector: AccountCollector;
  const row = () => ({ generation: 1, disabled: false, removedAt: null as number | null, supported: true });
  const rows = new Map<string, ReturnType<typeof row>>();
  const token = (key: AccountKey) => key.family + ':' + key.id;
  const state = (key: AccountKey) => rows.get(token(key))!;
  const get = vi.fn((key: AccountKey) => rows.get(token(key)));
  const refresh = vi.fn<AccountCollectorDeps['refresh']>();
  const onFailure = vi.fn<NonNullable<AccountCollectorDeps['onFailure']>>();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    for (const key of [a, b, c]) rows.set(token(key), row());
    get.mockClear();
    refresh.mockReset().mockResolvedValue(true);
    onFailure.mockReset();
    scheduler = new Scheduler({ now: Date.now });
    collector = new AccountCollector({
      scheduler, get, supportsRefresh: key => state(key).supported, refresh, onFailure, now: Date.now,
    });
  });

  afterEach(async () => {
    collector.stop();
    await scheduler.shutdown({ timeoutMs: 0 });
    vi.useRealTimers();
  });

  it('仅本轮明确停机时通知每个手动等待者，普通失败不复用原因', async () => {
    collector.start([a]);
    refresh.mockRejectedValueOnce(fault('vm_not_running', 'PRIVATE')).mockRejectedValueOnce(new Error('vm_not_running'));
    const stopped = vi.fn();
    expect(await Promise.all([collector.refresh(a, stopped), collector.refresh(a, stopped)])).toEqual([false, false]);
    expect(stopped).toHaveBeenCalledTimes(2);
    expect(await collector.refresh(a, stopped)).toBe(false);
    expect(stopped).toHaveBeenCalledTimes(2);
  });

  it('订阅等待各自取消，最后一人离开才中止请求，不记失败', async () => {
    collector.start([a]);
    const pending = deferred();
    const run = vi.fn((_signal: AbortSignal) => pending.promise);
    const first = new AbortController(), second = new AbortController();
    const one = collector.subscriptionProbe(a.id, 1, run, first.signal);
    const two = collector.subscriptionProbe(a.id, 1, run, second.signal);
    expect(run).toHaveBeenCalledOnce();
    first.abort();
    await expect(one).rejects.toMatchObject({ name: 'AbortError' });
    expect(run.mock.calls[0][0].aborted).toBe(false);
    second.abort();
    await expect(two).rejects.toMatchObject({ name: 'AbortError' });
    expect(run.mock.calls[0][0].aborted).toBe(true);
    pending.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('订阅回读排在在途周期之后，与手动共用一次完整采集', async () => {
    const periodic = deferred();
    refresh.mockReturnValueOnce(periodic.promise);
    collector.start([a]);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledOnce();
    const full = vi.fn(async () => true);
    const read = collector.subscriptionProbe(a.id, 1, full);
    const manual = collector.refresh(a);
    expect(full).not.toHaveBeenCalled();
    periodic.resolve(false);
    expect(await Promise.all([read, manual])).toEqual([true, true]);
    expect(full).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('提前部署，按账号错峰，重复通知和采集提交都不重排', async () => {
    const register = vi.spyOn(scheduler, 'upsertKeyed');
    collector.start([a, b, a]);
    collector.start([c]);
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(refresh).not.toHaveBeenCalled();
    scheduler.start();
    const jobs = scheduler.snapshot();
    expect(jobs).toHaveLength(2);
    expect(new Set(jobs.map(job => job.nextAt)).size).toBe(2);
    get.mockClear();
    collector.reconcile({ ...a });
    expect(get.mock.calls).toEqual([[a]]);
    refresh.mockImplementation(async key => {
      collector.reconcile(key);
      return true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(register).toHaveBeenCalledTimes(2);
    expect(scheduler.snapshot().map(job => job.id)).toEqual(jobs.map(job => job.id));
  });

  it('定时与手动共用上限，同键合并，跨家族同 id 独立，排队时也去重', async () => {
    collector.start([a, b, c]);
    scheduler.start();
    const first = deferred();
    const second = deferred();
    refresh.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await vi.advanceTimersByTimeAsync(1000);
    const one = collector.refresh(a);
    expect(collector.refresh({ ...a })).toBe(one);
    const two = collector.refresh(b);
    const three = collector.refresh(c);
    expect(collector.refresh(c)).toBe(three);
    await vi.advanceTimersByTimeAsync(3000);
    expect(refresh.mock.calls.map(([key]) => key)).toEqual([a, b]);
    second.resolve(true);
    await expect(three).resolves.toBe(true);
    first.resolve(true);
    expect(await Promise.all([one, two])).toEqual([true, true]);
    expect(refresh.mock.calls.map(([key]) => key)).toEqual([a, b, c, a]);
    const modes: boolean[] = refresh.mock.calls.map(([, , , manual]) => manual);
    expect(modes).toEqual([false, true, true, true]);
  });

  it('失败指数退避，屏蔽原始异常，成功后恢复常规间隔', async () => {
    collector.start([a]);
    scheduler.start();
    refresh.mockRejectedValueOnce(new Error('sensitive')).mockResolvedValueOnce(false);
    onFailure.mockRejectedValueOnce(new Error('sensitive'));
    await vi.advanceTimersByTimeAsync(1000);
    const [job] = scheduler.snapshot();
    expect(onFailure).toHaveBeenCalledWith(a, 1, Date.now());
    expect(job.nextAt).toBe(Date.now() + 10 * minute);
    expect(JSON.stringify([job, scheduler.history(job.id)])).not.toMatch(/sample-a|sensitive/);
    await vi.advanceTimersByTimeAsync(10 * minute - 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() + 20 * minute);
    await vi.advanceTimersByTimeAsync(20 * minute);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() + 5 * minute);
  });

  it('手动请求以真实发起时间标记失败，首次周期采集仍按原计划执行', async () => {
    collector.start([a]);
    scheduler.start();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise);
    const startedAt = Date.now();
    const planned = scheduler.snapshot()[0].nextAt!;
    expect(planned).toBe(startedAt + 1000);
    const result = collector.refresh(a);
    await vi.advanceTimersByTimeAsync(500);
    first.resolve(false);
    expect(await result).toBe(false);
    expect(onFailure).toHaveBeenCalledWith(a, 1, startedAt);
    expect(scheduler.snapshot()[0].nextAt).toBe(planned);
    await vi.advanceTimersByTimeAsync(499);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh.mock.calls.map(([, , , manual]) => manual)).toEqual([true, false]);
  });

  it('手动请求进行中周期到点，失败后重新排期，不会立刻再跑一次', async () => {
    collector.start([a]);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    const slow = deferred();
    refresh.mockReturnValueOnce(slow.promise);
    await vi.advanceTimersByTimeAsync(5 * minute - 1000);
    const manual = collector.refresh(a);
    await vi.advanceTimersByTimeAsync(2000);
    slow.resolve(false);
    expect(await manual).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() + 5 * minute);
    await vi.advanceTimersByTimeAsync(5 * minute - 1);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it.each(['排队出队', '手动追加'])('%s后才开始独立计算 30 秒超时', async mode => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const timer = new AbortController();
      setTimeout(() => timer.abort(), ms);
      return timer.signal;
    });
    const first = deferred();
    const last = deferred();
    try {
      const queued = mode === '排队出队';
      const busy = [collector.immediate(a, 1, false, () => first.promise)];
      if (queued) busy.push(collector.immediate(b, 1, false, () => first.promise));
      const run = vi.fn((_: AbortSignal) => last.promise);
      const done = vi.fn();
      const manual = collector.immediate(queued ? c : a, 1, true, run).then(done);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(run).not.toHaveBeenCalled();
      first.resolve(true);
      await Promise.all(busy);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0][0].aborted).toBe(false);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(run.mock.calls[0][0].aborted).toBe(true);
      expect(done).toHaveBeenCalledWith(false);
      await manual;
    } finally {
      first.resolve(true);
      last.resolve(true);
      timeout.mockRestore();
    }
  });

  it('超时先按失败应答，底层退出前仍占用名额', async () => {
    const limits: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const limit = new AbortController();
      limits.push(limit);
      return limit.signal;
    });
    try {
      collector.start([a, b, c]);
      scheduler.start();
      const stuck = deferred();
      const other = deferred();
      refresh.mockReturnValueOnce(stuck.promise).mockReturnValueOnce(other.promise);
      const first = collector.refresh(a);
      const second = collector.refresh(b);
      const queued = collector.refresh(c);
      expect(timeout).toHaveBeenCalledWith(30_000);
      limits[0].abort();
      expect(await first).toBe(false);
      expect(onFailure).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(0);
      expect(refresh).toHaveBeenCalledTimes(2);
      stuck.resolve(true);
      expect(await queued).toBe(true);
      other.resolve(true);
      expect(await second).toBe(true);
    } finally { timeout.mockRestore(); }
  });

  it('连续失败退避封顶，重登清除上一代的退避', async () => {
    collector.start([a]);
    scheduler.start();
    refresh.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(1000);
    for (const minutes of [10, 20, 40, 60, 60]) {
      expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() + minutes * minute);
      await vi.advanceTimersByTimeAsync(minutes * minute);
    }
    state(a).generation++;
    collector.reconcile(a);
    refresh.mockResolvedValue(true);
    expect(await collector.refresh(a)).toBe(true);
    expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() + 5 * minute);
  });

  it('新鲜值可供后台复用，显式刷新仍通知单账号入口采样', async () => {
    const sample = vi.fn(async (_key: AccountKey, _generation: number, signal: AbortSignal) => !signal.aborted);
    const observedAt = Date.now();
    const read: AccountCollectorDeps['refresh'] = async (key, generation, signal, manual) => {
      if (!manual && Date.now() - observedAt < 180_000) return true;
      return sample(key, generation, signal);
    };
    collector = new AccountCollector({ scheduler, get, supportsRefresh: () => true, refresh: read });
    collector.start([a]);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sample).not.toHaveBeenCalled();
    expect(await collector.refresh(a)).toBe(true);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(sample).toHaveBeenCalledWith(a, 1, expect.any(AbortSignal));
  });

  it('调度器启动前手动刷新照常采集，周期采集仍等调度器', async () => {
    collector.start([a]);
    expect(await collector.refresh(a)).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('退避期间手动刷新照常采集，反复失败不再推远周期采集，成功即恢复', async () => {
    collector.start([a]);
    scheduler.start();
    refresh.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(1000);
    const nextAt = Date.now() + 10 * minute;
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(3 * minute);
      expect(await collector.refresh(a)).toBe(false);
      expect(scheduler.snapshot()[0].nextAt).toBe(nextAt);
    }
    expect(refresh.mock.calls.map(call => call[3])).toEqual([false, true, true, true]);
    // 到点照常周期采集，失败只按周期自己的次数翻倍。
    await vi.advanceTimersByTimeAsync(minute);
    expect(refresh.mock.calls.map(call => call[3])).toEqual([false, true, true, true, false]);
    expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() + 20 * minute);
    refresh.mockResolvedValue(true);
    expect(await collector.refresh(a)).toBe(true);
    expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() + 5 * minute);
  });

  it('暂停期间手动刷新失败不改周期计划，恢复时已到点就立即采集', async () => {
    collector.start([a]);
    scheduler.start();
    refresh.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(1000);
    const [{ id }] = scheduler.snapshot();
    scheduler.pause(id);
    await vi.advanceTimersByTimeAsync(9 * minute);
    expect(await collector.refresh(a)).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(refresh).toHaveBeenCalledTimes(2);
    scheduler.resume(id);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh.mock.calls.map(call => call[3])).toEqual([false, true, false]);
  });

  it.each([false, true])('周期采集还在排队时暂停：升级成手动 %s', async manual => {
    collector.start([c, a, b]);
    scheduler.start();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise).mockReturnValueOnce(first.promise);
    const busy = [collector.refresh(a), collector.refresh(b)];
    await vi.advanceTimersByTimeAsync(1000);
    const joined = manual ? collector.refresh(c) : undefined;
    scheduler.pause(scheduler.snapshot().find(job => job.running)!.id);
    first.resolve(true);
    await Promise.all(busy);
    await vi.advanceTimersByTimeAsync(1000);
    if (joined) expect(await joined).toBe(true);
    expect(refresh.mock.calls.filter(([key]) => key.id === c.id).map(call => call[3])).toEqual(manual ? [true] : []);
  });

  it('换代时旧周期采集后面排着的手动请求一起作废，不串到新账号', async () => {
    collector.start([a]);
    scheduler.start();
    const old = deferred();
    refresh.mockReturnValueOnce(old.promise);
    await vi.advanceTimersByTimeAsync(1000);
    const queued = collector.refresh(a);
    state(a).generation++;
    collector.reconcile(a);
    expect(await queued).toBe(false);
    old.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await collector.refresh(a)).toBe(true);
    expect(refresh.mock.calls[1].slice(0, 2)).toEqual([a, 2]);
  });

  it.each(['账号刷新', '即时查询'])('周期采集在途时排队的手动%s不被暂停取消', async kind => {
    collector.start([a]);
    scheduler.start();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise);
    await vi.advanceTimersByTimeAsync(1000);
    const run = vi.fn(async () => true);
    const manual = kind === '账号刷新' ? collector.refresh(a) : collector.immediate(a, 1, true, run);
    scheduler.pause(scheduler.snapshot()[0].id);
    expect(refresh.mock.calls[0][2].aborted).toBe(true);
    expect(await manual).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(kind === '账号刷新' ? 2 : 1);
    expect(run).toHaveBeenCalledTimes(kind === '账号刷新' ? 0 : 1);
    first.resolve(true);
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(refresh).toHaveBeenCalledTimes(kind === '账号刷新' ? 2 : 1);
  });

  it.each([true, false])('周期暂停只退出自己的等待，即时先到 %s，不重触发或记失败', async immediateFirst => {
    collector.start([a]);
    scheduler.start();
    const gate = deferred();
    const run = vi.fn((_signal: AbortSignal) => gate.promise);
    refresh.mockReturnValueOnce(gate.promise);
    const join = () => collector.immediate(a, 1, false, run);
    let joined = immediateFirst ? join() : undefined;
    await vi.advanceTimersByTimeAsync(1000);
    joined ??= join();
    const signal = immediateFirst ? run.mock.calls[0][0] : refresh.mock.calls[0][2];
    const id = scheduler.snapshot()[0].id;
    scheduler.pause(id);
    expect(signal.aborted).toBe(false);
    gate.resolve(true);
    expect(await joined).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.resume(id);
    await vi.advanceTimersByTimeAsync(1);
    expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() - 1 + 5 * minute);
    expect(onFailure).not.toHaveBeenCalled();
    expect(refresh.mock.calls.length + run.mock.calls.length).toBe(1);
  });

  it('暂停只停周期采集，即时查询照常执行且不会被暂停打断', async () => {
    collector.start([a]);
    scheduler.start();
    const result = deferred();
    const run = vi.fn((_: AbortSignal) => result.promise);
    const first = collector.immediate(a, 1, true, run);
    await vi.advanceTimersByTimeAsync(0);
    scheduler.pause(scheduler.snapshot()[0].id);
    expect(run.mock.calls[0][0].aborted).toBe(false);
    result.resolve(true);
    expect(await first).toBe(true);
    expect(await collector.immediate(a, 1, false, async () => true)).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(await collector.refresh(a)).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('定时采集已发出时多个手动请求只追加一次手动采样', async () => {
    collector.start([a]);
    scheduler.start();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledWith(a, 1, expect.any(AbortSignal), false);
    const joined = collector.refresh({ ...a });
    expect(collector.refresh(a)).toBe(joined);
    first.resolve(true);
    expect(await joined).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh.mock.calls.map(call => call[3])).toEqual([false, true]);
    expect(scheduler.snapshot()[0].nextAt).toBe(Date.now() + 5 * minute);
  });

  it('手动加入排队的定时采集时升级原请求，只以手动模式执行一次', async () => {
    collector.start([c, a, b]);
    scheduler.start();
    const first = deferred();
    const second = deferred();
    refresh.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const one = collector.refresh(a);
    const two = collector.refresh(b);
    await vi.advanceTimersByTimeAsync(1000);
    expect(scheduler.snapshot().filter(job => job.running)).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    const joined = collector.refresh(c);
    expect(collector.refresh({ ...c })).toBe(joined);
    first.resolve(true);
    expect(await joined).toBe(true);
    second.resolve(true);
    expect(await Promise.all([one, two])).toEqual([true, true]);
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenNthCalledWith(1, a, 1, expect.any(AbortSignal), true);
    expect(refresh).toHaveBeenNthCalledWith(2, b, 1, expect.any(AbortSignal), true);
    expect(refresh).toHaveBeenNthCalledWith(3, c, 1, expect.any(AbortSignal), true);
  });

  it.each(['停用', '移除', '消失', '不支持'])('%s时取消并注销，拒绝手动强刷', async reason => {
    collector.start([a, b]);
    scheduler.start();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise);
    const result = collector.refresh(a);
    if (reason === '停用') state(a).disabled = true;
    if (reason === '移除') state(a).removedAt = 0;
    if (reason === '消失') rows.delete(token(a));
    if (reason === '不支持') state(a).supported = false;
    collector.reconcile(a);
    expect(refresh.mock.calls[0][2].aborted).toBe(true);
    expect(await result).toBe(false);
    expect(await collector.refresh(a)).toBe(false);
    first.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(onFailure).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(scheduler.snapshot()).toHaveLength(1);
  });

  it('排队出队与完成时复核资格，未收到通知也不采纳旧观测', async () => {
    collector.start([a, b, c]);
    scheduler.start();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise).mockReturnValueOnce(first.promise);
    const results = [collector.refresh(a), collector.refresh(b), collector.refresh(c)];
    state(a).generation++;
    state(b).supported = false;
    state(c).disabled = true;
    first.resolve(true);
    expect(await Promise.all(results)).toEqual([false, false, false]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(scheduler.snapshot()).toHaveLength(1);
  });

  it('移除已触发的定时任务后，晚到结果不复活排程或触发失败标记', async () => {
    collector.start([a]);
    scheduler.start();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise);
    await vi.advanceTimersByTimeAsync(1000);
    state(a).removedAt = Date.now();
    collector.reconcile(a);
    first.resolve(false);
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
    expect(scheduler.snapshot()).toHaveLength(0);
    expect(scheduler.hasActiveTimer()).toBe(false);
  });

  it('重登后晚到的旧请求不释放新请求或污染新代次退避', async () => {
    collector.start([a]);
    scheduler.start();
    const old = deferred();
    const fresh = deferred();
    refresh.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const previous = collector.refresh(a);
    state(a).generation++;
    collector.reconcile(a);
    expect(refresh.mock.calls[0][2].aborted).toBe(true);
    const result = collector.refresh(a);
    expect(await previous).toBe(false);
    old.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(collector.refresh(a)).toBe(result);
    expect(refresh.mock.calls[1][1]).toBe(2);
    fresh.resolve(true);
    expect(await result).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('忽略取消的请求退出前仍占用名额，已取消的排队请求不出队执行', async () => {
    collector.start([a, b, c]);
    scheduler.start();
    const old = deferred();
    const other = deferred();
    refresh.mockReturnValueOnce(old.promise).mockReturnValueOnce(other.promise);
    const first = collector.refresh(a);
    const second = collector.refresh(b);
    const queued = collector.refresh(c);
    state(c).disabled = true;
    collector.reconcile(c);
    state(a).generation++;
    const fresh = collector.refresh(a);
    expect(await Promise.all([first, queued])).toEqual([false, false]);
    expect(refresh).toHaveBeenCalledTimes(2);
    old.resolve(true);
    expect(await fresh).toBe(true);
    expect(refresh.mock.calls.map(([key, generation]) => [key, generation])).toEqual([[a, 1], [b, 1], [a, 2]]);
    other.resolve(true);
    expect(await second).toBe(true);
  });

  it('不支持或无法确认资格时不注册，能力变化后只新增对应任务', async () => {
    state(a).supported = false;
    get.mockImplementationOnce(() => { throw new Error('sensitive'); });
    scheduler.start();
    collector.start([b, a]);
    expect(scheduler.snapshot()).toHaveLength(0);
    expect(await collector.refresh(a)).toBe(false);
    state(a).supported = true;
    collector.reconcile(a);
    expect(scheduler.snapshot()).toHaveLength(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('暂停取消进行中的采集，重登与手动刷新不解除暂停', async () => {
    collector.start([a]);
    scheduler.start();
    const [{ id }] = scheduler.snapshot();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise);
    await vi.advanceTimersByTimeAsync(1000);
    scheduler.pause(id);
    expect(refresh.mock.calls[0][2].aborted).toBe(true);
    state(a).generation++;
    collector.reconcile(a);
    expect(await collector.refresh(a)).toBe(true);
    first.resolve(true);
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(scheduler.snapshot()[0]).toMatchObject({ id, paused: true });
    scheduler.resume(id);
    expect(await collector.refresh(a)).toBe(true);
  });

  it('重新注册沿用稳定任务键和已保存的暂停状态', async () => {
    collector.start([a]);
    scheduler.start();
    const [{ id }] = scheduler.snapshot();
    scheduler.pause(id);
    state(a).disabled = true;
    collector.reconcile(a);
    state(a).disabled = false;
    collector.reconcile(a);
    expect(scheduler.snapshot()).toMatchObject([{ id, paused: true }]);
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('调度器的中止信号传给共享请求，忽略晚到的失败', async () => {
    collector.start([a]);
    scheduler.start();
    const first = deferred();
    refresh.mockReturnValueOnce(first.promise);
    await vi.advanceTimersByTimeAsync(1000);
    const result = collector.refresh(a);
    const shutdown = scheduler.shutdown({ timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(20);
    expect(refresh.mock.calls[0][2].aborted).toBe(true);
    first.resolve(false);
    await shutdown;
    expect(await result).toBe(false);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('停服取消排队和在途工作，仅清理本 owner，过期回调不能复活', async () => {
    scheduler.register({
      id: 'other', owner: 'other', title: '其他任务', group: 'account', lane: 'network',
      schedule: { kind: 'nextAt', nextAt: () => null }, run: vi.fn(),
    });
    collector.start([a, b, c]);
    scheduler.start();
    scheduler.pause('other');
    const first = deferred();
    refresh.mockReturnValue(first.promise);
    await vi.advanceTimersByTimeAsync(1000);
    const results = [collector.refresh(a), collector.refresh(b), collector.refresh(c)];
    collector.stop();
    collector.stop();
    expect(await Promise.all(results)).toEqual([false, false, false]);
    expect(refresh.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
    first.resolve(false);
    collector.start([a]);
    collector.reconcile(b);
    expect(await collector.refresh(c)).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onFailure).not.toHaveBeenCalled();
    expect(scheduler.snapshot()).toMatchObject([{ id: 'other', paused: true }]);
    expect(scheduler.hasActiveTimer()).toBe(false);
  });
});
