import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemorySchedulerPersist, Scheduler } from './engine.js';
import type { InternalJob } from './types.js';

function makeJob(overrides: Partial<InternalJob> & Pick<InternalJob, 'id' | 'schedule' | 'run'>): InternalJob {
  return {
    owner: 'test',
    title: overrides.id,
    group: 'infra',
    lane: 'memory',
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Scheduler 核心引擎', () => {
  it('无任务时无活跃定时器；未 start 前 register 不启动定时器，start 后才排程', () => {
    vi.useFakeTimers();
    const s = new Scheduler();
    expect(s.hasActiveTimer()).toBe(false);

    const ran: number[] = [];
    s.register(
      makeJob({
        id: 'j1',
        schedule: { kind: 'interval', everyMs: 1000 },
        run: () => {
          ran.push(Date.now());
        },
      }),
    );
    expect(s.hasActiveTimer()).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(ran).toEqual([]);

    s.start();
    expect(s.hasActiveTimer()).toBe(true);
    vi.advanceTimersByTime(2500);
    expect(ran.length).toBe(2);

    s.unregister('j1');
    expect(s.hasActiveTimer()).toBe(false);
  });

  it('fake timers 兼容：全局 timer 在调用时动态从 globalThis 取，advanceTimersByTime 可触发 interval', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));

    const s = new Scheduler({ autoStart: true });
    let count = 0;
    s.register(
      makeJob({
        id: 'fake-interval',
        schedule: { kind: 'interval', everyMs: 500 },
        run: () => {
          count++;
        },
      }),
    );

    vi.advanceTimersByTime(1600);
    expect(count).toBe(3);
    await s.shutdown();
  });

  it('最小堆顺序：乱序注册的任务按 nextAt 严格升序触发', async () => {
    vi.useFakeTimers();
    const base = 1_700_000_000_000;
    vi.setSystemTime(base);

    const s = new Scheduler({ autoStart: true });
    const order: string[] = [];

    s.register(makeJob({ id: 'c', schedule: { kind: 'once', at: base + 300 }, run: () => { order.push('c'); } }));
    s.register(makeJob({ id: 'a', schedule: { kind: 'once', at: base + 100 }, run: () => { order.push('a'); } }));
    s.register(makeJob({ id: 'b', schedule: { kind: 'once', at: base + 200 }, run: () => { order.push('b'); } }));

    await vi.advanceTimersByTimeAsync(350);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(s.hasActiveTimer()).toBe(false);
    await s.shutdown();
  });

  it('覆盖全部 Schedule 类型：interval / cron / once / delay / nextAt + wake', async () => {
    vi.useFakeTimers();
    // 2026-06-01 10:00:00 本地时间
    const start = new Date(2026, 5, 1, 10, 0, 0, 0).getTime();
    vi.setSystemTime(start);

    const s = new Scheduler({ autoStart: true });
    const hits: string[] = [];

    s.register(makeJob({ id: 'delay', schedule: { kind: 'delay', delayMs: 200 }, run: () => { hits.push('delay'); } }));
    s.register(makeJob({ id: 'once', schedule: { kind: 'once', at: start + 500 }, run: () => { hits.push('once'); } }));
    s.register(makeJob({ id: 'cron', schedule: { kind: 'cron', expr: '1 10 * * *' }, run: () => { hits.push('cron'); } }));

    let pendingAt: number | null = null;
    s.register(
      makeJob({
        id: 'dyn',
        schedule: { kind: 'nextAt', nextAt: () => pendingAt },
        run: () => {
          hits.push('dyn');
          pendingAt = null;
        },
      }),
    );

    // delay 和 once 触发，dyn 挂起不触发
    await vi.advanceTimersByTimeAsync(600);
    expect(hits).toEqual(['delay', 'once']);

    // wake 唤醒 nextAt 任务
    pendingAt = Date.now() + 300;
    s.wake('dyn');
    await vi.advanceTimersByTimeAsync(350);
    expect(hits).toEqual(['delay', 'once', 'dyn']);

    // 前进到 10:01:00 触发 cron
    const remainTo1001 = new Date(2026, 5, 1, 10, 1, 0, 0).getTime() - Date.now();
    await vi.advanceTimersByTimeAsync(remainTo1001);
    expect(hits).toEqual(['delay', 'once', 'dyn', 'cron']);

    await s.shutdown();
  });

  it('interval jitterMs：nextAt 严格落在 [now + everyMs, now + everyMs + jitterMs]', () => {
    vi.useFakeTimers();
    const base = 1_700_000_000_000;
    vi.setSystemTime(base);

    const s = new Scheduler({ autoStart: true });
    for (let i = 0; i < 30; i++) {
      s.register(
        makeJob({
          id: 'jit',
          schedule: { kind: 'interval', everyMs: 1000, jitterMs: 250 },
          run: () => {},
        }),
      );
      const snap = s.snapshot().find((j) => j.id === 'jit')!;
      expect(snap.nextAt).not.toBeNull();
      expect(snap.nextAt!).toBeGreaterThanOrEqual(base + 1000);
      expect(snap.nextAt!).toBeLessThanOrEqual(base + 1250);
    }
  });

  it('overlap=skip：任务在跑时跳过重叠触发并累加 skipCount 与历史记录', async () => {
    vi.useFakeTimers();
    const s = new Scheduler({ autoStart: true });
    const gate = deferred();
    let runs = 0;

    s.register(
      makeJob({
        id: 'slow-skip',
        overlap: 'skip',
        schedule: { kind: 'interval', everyMs: 100 },
        run: async () => {
          runs++;
          await gate.promise;
        },
      }),
    );

    // t=100 启动第 1 次；t=200、t=300 均重叠跳过
    await vi.advanceTimersByTimeAsync(350);
    expect(runs).toBe(1);
    const snap = s.snapshot().find((j) => j.id === 'slow-skip')!;
    expect(snap.running).toBe(true);
    expect(snap.skipCount).toBe(2);

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    const hist = s.history('slow-skip');
    expect(hist.filter((r) => r.status === 'skipped').length).toBe(2);
    expect(hist.filter((r) => r.status === 'ok').length).toBe(1);
    await s.shutdown();
  });

  it('overlap=coalesce：在跑期间多次触发合并为跑完后立即补跑一次', async () => {
    vi.useFakeTimers();
    const s = new Scheduler({ autoStart: true });
    let gate = deferred();
    let runs = 0;

    s.register(
      makeJob({
        id: 'slow-coal',
        overlap: 'coalesce',
        schedule: { kind: 'interval', everyMs: 100 },
        run: async () => {
          runs++;
          if (runs === 1) await gate.promise;
        },
      }),
    );

    // t=100 开始；t=200、t=300 两次重叠合并
    await vi.advanceTimersByTimeAsync(350);
    expect(runs).toBe(1);

    // 第 1 次结束，立即补跑 1 次（不会补跑 2 次）
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(2);
    await s.shutdown();
  });

  it('timeoutMs：超时后 abort signal 并记录 timeout', async () => {
    vi.useFakeTimers();
    const s = new Scheduler({ autoStart: true });
    let aborted = false;

    s.register(
      makeJob({
        id: 'to',
        timeoutMs: 150,
        schedule: { kind: 'delay', delayMs: 50 },
        run: async (ctx) => {
          await new Promise<void>((_, reject) => {
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              reject(ctx.signal.reason);
            });
          });
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(250);
    expect(aborted).toBe(true);

    const hist = s.history('to');
    expect(hist.length).toBe(1);
    expect(hist[0]!.status).toBe('timeout');
    const snap = s.snapshot().find((j) => j.id === 'to')!;
    expect(snap.lastError).toMatch(/超时/);
    await s.shutdown();
  });

  it('backoff：指数退避序列，超过 maxAttempts 后清零并回到正常排程', async () => {
    vi.useFakeTimers();
    const base = 1_700_000_000_000;
    vi.setSystemTime(base);

    const s = new Scheduler({ autoStart: true });
    const runTimes: number[] = [];

    s.register(
      makeJob({
        id: 'bf',
        runOnStart: true,
        schedule: { kind: 'interval', everyMs: 10_000 },
        backoff: { baseMs: 100, factor: 2, maxMs: 350, maxAttempts: 3 },
        run: (ctx) => {
          runTimes.push(ctx.now() - base);
          throw new Error('boom');
        },
      }),
    );

    // t=0 失败 -> attempt=1 -> +100ms (t=100)
    await vi.advanceTimersByTimeAsync(0);
    expect(runTimes).toEqual([0]);
    expect(s.snapshot()[0]!.attempt).toBe(1);
    expect(s.snapshot()[0]!.nextAt).toBe(base + 100);

    // t=100 失败 -> attempt=2 -> +200ms (t=300)
    await vi.advanceTimersByTimeAsync(100);
    expect(runTimes).toEqual([0, 100]);
    expect(s.snapshot()[0]!.attempt).toBe(2);
    expect(s.snapshot()[0]!.nextAt).toBe(base + 300);

    // t=300 失败 -> attempt=3 -> min(400, 350)=350ms (t=650)
    await vi.advanceTimersByTimeAsync(200);
    expect(runTimes).toEqual([0, 100, 300]);
    expect(s.snapshot()[0]!.attempt).toBe(3);
    expect(s.snapshot()[0]!.nextAt).toBe(base + 650);

    // t=650 失败 -> 超过 maxAttempts(3) -> 清零并回到正常排程 (+10_000ms = base+10650)
    await vi.advanceTimersByTimeAsync(350);
    expect(runTimes).toEqual([0, 100, 300, 650]);
    expect(s.snapshot()[0]!.attempt).toBe(0);
    expect(s.snapshot()[0]!.nextAt).toBe(base + 10_650);

    await s.shutdown();
  });

  it('车道并发上限与 FIFO 排队', async () => {
    vi.useFakeTimers();
    const s = new Scheduler({ autoStart: true, laneLimits: { agent: 1 } });
    const g1 = deferred();
    const g2 = deferred();
    const g3 = deferred();
    const started: string[] = [];

    s.register(makeJob({ id: 'a1', lane: 'agent', schedule: { kind: 'once', at: 10 }, run: async () => { started.push('a1'); await g1.promise; } }));
    s.register(makeJob({ id: 'a2', lane: 'agent', schedule: { kind: 'once', at: 10 }, run: async () => { started.push('a2'); await g2.promise; } }));
    s.register(makeJob({ id: 'a3', lane: 'agent', schedule: { kind: 'once', at: 10 }, run: async () => { started.push('a3'); await g3.promise; } }));

    const p1 = s.runNow('a1');
    const p2 = s.runNow('a2');
    const p3 = s.runNow('a3');
    await Promise.resolve();
    expect(started).toEqual(['a1']);

    g1.resolve();
    await p1;
    expect(started).toEqual(['a1', 'a2']);

    g2.resolve();
    await p2;
    expect(started).toEqual(['a1', 'a2', 'a3']);

    g3.resolve();
    await p3;
    await s.shutdown();
  });

  it('pause / resume 与 critical 拒绝暂停', async () => {
    vi.useFakeTimers();
    const s = new Scheduler({ autoStart: true });
    let count = 0;

    s.register(
      makeJob({
        id: 'normal',
        schedule: { kind: 'interval', everyMs: 100 },
        run: () => { count++; },
      }),
    );
    s.register(
      makeJob({
        id: 'crit',
        critical: true,
        schedule: { kind: 'interval', everyMs: 100 },
        run: () => {},
      }),
    );

    expect(() => s.pause('crit')).toThrow(/不允许暂停/);

    s.pause('normal');
    expect(s.snapshot().find((j) => j.id === 'normal')!.paused).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(count).toBe(0);

    s.resume('normal');
    await vi.advanceTimersByTimeAsync(250);
    expect(count).toBe(2);

    await s.shutdown();
  });

  it('disposeOwner 只注销对应 owner 的任务与 observe 条目', () => {
    const s = new Scheduler({ autoStart: true });
    s.register(makeJob({ id: 'm1', owner: 'mail', schedule: { kind: 'interval', everyMs: 1000 }, run: () => {} }));
    s.register(makeJob({ id: 'm2', owner: 'mail', schedule: { kind: 'interval', everyMs: 1000 }, run: () => {} }));
    s.register(makeJob({ id: 'v1', owner: 'vault', schedule: { kind: 'interval', everyMs: 1000 }, run: () => {} }));
    s.observe({ id: 'obs-mail', title: 'IMAP IDLE', group: 'mail', owner: 'mail', note: '长连接' });

    const removed = s.disposeOwner('mail');
    expect(removed).toBe(3);
    expect(s.snapshot().map((j) => j.id)).toEqual(['v1']);
  });

  it('upsertKeyed：实际 id 为 ${job.id}:${key}，面板可按 baseId 聚合', () => {
    const s = new Scheduler({ autoStart: true });
    const id1 = s.upsertKeyed(
      makeJob({ id: 'mail.sync', owner: 'mail', schedule: { kind: 'interval', everyMs: 5000 }, run: () => {} }),
      'acc-1',
    );
    const id2 = s.upsertKeyed(
      makeJob({ id: 'mail.sync', owner: 'mail', schedule: { kind: 'interval', everyMs: 5000 }, run: () => {} }),
      'acc-2',
    );
    expect(id1).toBe('mail.sync:acc-1');
    expect(id2).toBe('mail.sync:acc-2');

    const snaps = s.snapshot();
    expect(snaps.length).toBe(2);
    expect(snaps.every((j) => j.baseId === 'mail.sync')).toBe(true);
    expect(snaps.map((j) => j.key).sort()).toEqual(['acc-1', 'acc-2']);
  });

  it('60s 单次等待上限：长周期任务每 60s 醒来重算，应对时钟跳变/休眠', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const s = new Scheduler({ now: () => clock, autoStart: true });
    let ran = 0;
    s.register(
      makeJob({
        id: 'long',
        schedule: { kind: 'once', at: clock + 300_000 }, // 5 分钟后
        run: () => { ran++; },
      }),
    );

    // 首次排程单次等待被钳制到 60_000ms
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);

    // 经过 60s（时钟仅走了 60s），未到点不触发，继续等待下一段 60s
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ran).toBe(0);

    // 模拟系统休眠时钟向前跳变 5 分钟：下一次 60s 醒来时重算，立即触发
    clock += 300_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ran).toBe(1);

    await s.shutdown();
  });

  it('shutdown：停止排程、abort 在跑任务、等待结束或超时返回', async () => {
    vi.useFakeTimers();
    const s = new Scheduler({ autoStart: true });
    let aborted = false;

    s.register(
      makeJob({
        id: 'hang',
        runOnStart: true,
        schedule: { kind: 'interval', everyMs: 100 },
        run: async (ctx) => {
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              // 故意延迟 50ms 收尾
              globalThis.setTimeout(resolve, 50);
            });
          });
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(0);
    const shut = s.shutdown({ timeoutMs: 200 });
    expect(aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60);
    await shut;
    expect(s.hasActiveTimer()).toBe(false);

    // 测试超时兜底（任务完全忽略 abort）
    const s2 = new Scheduler({ autoStart: true });
    s2.register(
      makeJob({
        id: 'ignore-abort',
        runOnStart: true,
        schedule: { kind: 'once', at: Date.now() },
        run: () => new Promise<void>(() => {}),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    let done = false;
    const shut2 = s2.shutdown({ timeoutMs: 100 }).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(100);
    await shut2;
    expect(done).toBe(true);
  });

  it('enabled() 返回 false 时不执行并按正常排程继续；ctx.skip 记录跳过；历史环形缓冲上限 20 条', async () => {
    vi.useFakeTimers();
    const s = new Scheduler({ autoStart: true });
    let allow = false;
    let calls = 0;

    s.register(
      makeJob({
        id: 'toggle',
        enabled: () => allow,
        schedule: { kind: 'interval', everyMs: 100 },
        run: (ctx) => {
          calls++;
          if (calls === 1) ctx.skip('nothing to do');
        },
      }),
    );

    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toBe(0);

    allow = true;
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls).toBeGreaterThanOrEqual(22);

    const hist = s.history('toggle');
    expect(hist.length).toBe(20);
    expect(s.snapshot().find((j) => j.id === 'toggle')!.skipCount).toBe(1);
    await s.shutdown();
  });

  it('onChange 节流（<=1 次/秒）与 SchedulerPersist 恢复暂停态/persistNextAt', async () => {
    vi.useFakeTimers();
    const base = 1_700_000_000_000;
    vi.setSystemTime(base);

    const persist = new MemorySchedulerPersist();
    const s1 = new Scheduler({ autoStart: true, persist });
    let changes = 0;
    const unsub = s1.onChange(() => { changes++; });

    s1.register(makeJob({ id: 'p1', persistNextAt: true, schedule: { kind: 'interval', everyMs: 60_000 }, run: () => {} }));
    s1.register(makeJob({ id: 'p2', schedule: { kind: 'interval', everyMs: 60_000 }, run: () => {} }));
    s1.pause('p2');
    s1.observe({ id: 'o1', title: '心跳', group: 'infra', intervalMs: 1000, note: 'WS 心跳' });

    // 短时间内多次变化只触发首次立即通知 + 1 秒后合并通知
    expect(changes).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(changes).toBe(2);
    unsub();

    const savedNextAt = s1.snapshot().find((j) => j.id === 'p1')!.nextAt!;
    await s1.shutdown();

    // 用同一 persist 构造新调度器，验证 paused 和 persistNextAt 被恢复
    vi.setSystemTime(base + 5_000);
    const s2 = new Scheduler({ persist });
    s2.register(makeJob({ id: 'p1', persistNextAt: true, schedule: { kind: 'interval', everyMs: 60_000 }, run: () => {} }));
    s2.register(makeJob({ id: 'p2', schedule: { kind: 'interval', everyMs: 60_000 }, run: () => {} }));
    s2.start();

    expect(s2.snapshot().find((j) => j.id === 'p1')!.nextAt).toBe(savedNextAt);
    expect(s2.snapshot().find((j) => j.id === 'p2')!.paused).toBe(true);
    await s2.shutdown();
  });
});

describe('调度运行实例', () => {
  const schedule = { kind: 'delay', delayMs: 60000 } as const;

  it('C01 排队和合并都保留手动触发', async () => {
    const s = new Scheduler({ autoStart: true, laneLimits: { agent: 1 } });
    const gate = deferred();
    const calls: boolean[] = [];
    s.register(makeJob({ id: 'busy', lane: 'agent', schedule, run: () => gate.promise }));
    s.register(makeJob({ id: 'next', lane: 'agent', schedule, overlap: 'coalesce',
      run: ({ manual }) => { calls.push(manual === true); } }));
    const pending = [s.runNow('busy'), s.runNow('next'), s.runNow('next')];
    gate.resolve();
    await Promise.all(pending);
    await s.shutdown();
    expect(calls).toEqual([true, true]);
  });

  it('C02 超时返回后仍占用任务与车道，停机等待实际退出', async () => {
    vi.useFakeTimers();
    const s = new Scheduler({ autoStart: true, laneLimits: { agent: 1 } });
    const gate = deferred();
    const run = vi.fn(() => gate.promise);
    const other = vi.fn();
    s.register(makeJob({ id: 'slow', lane: 'agent', schedule, timeoutMs: 25, run }));
    s.register(makeJob({ id: 'other', lane: 'agent', schedule, run: other }));
    const first = s.runNow('slow');
    await vi.advanceTimersByTimeAsync(25);
    await first;
    expect(s.history('slow')[0]?.status).toBe('timeout');
    void s.runNow('slow');
    void s.runNow('other');
    await vi.advanceTimersByTimeAsync(30);
    let stopped = false;
    const shutdown = s.shutdown().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(run).toHaveBeenCalledTimes(1);
    expect.soft(other).not.toHaveBeenCalled();
    expect.soft(stopped).toBe(false);
    gate.resolve();
    await shutdown;
  });

  it('C02 宽限期后只告警，迟到的拒绝释放车道且不重复记账', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = new Scheduler({ autoStart: true, laneLimits: { agent: 1 } });
    const gate = deferred();
    const other = vi.fn();
    s.register(makeJob({ id: 'slow', lane: 'agent', schedule, timeoutMs: 25, run: () => gate.promise }));
    s.register(makeJob({ id: 'other', lane: 'agent', schedule, run: other }));
    const first = s.runNow('slow');
    const queued = s.runNow('other');
    await vi.advanceTimersByTimeAsync(30_025);
    await first;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    gate.reject(new Error('late'));
    await queued;
    expect(other).toHaveBeenCalledTimes(1);
    expect(s.history('slow').map((record) => record.status)).toEqual(['timeout']);
    await s.shutdown();
  });

  it('C03 旧实例结束后停机仍能中止同名新实例', async () => {
    const s = new Scheduler({ autoStart: true });
    const old = deferred();
    const current = deferred();
    const signals: AbortSignal[] = [];
    s.register(makeJob({ id: 'same', schedule, run: () => old.promise }));
    const first = s.runNow('same');
    s.unregister('same');
    s.register(makeJob({ id: 'same', schedule, run: ({ signal }) => {
      signals.push(signal);
      return current.promise;
    } }));
    void s.runNow('same');
    old.resolve();
    await first;
    const shutdown = s.shutdown();
    current.resolve();
    await shutdown;
    expect(signals[0]?.aborted).toBe(true);
  });
});
