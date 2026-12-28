import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_DELEGATE_MAX_RUNS } from '@cosyee/shared';
import { accountLimiterKey, MAX_RUNS_PER_WORKSPACE, remoteLimiterKey, WorkspaceLimiter } from './limiter.js';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('WorkspaceLimiter', () => {
  it.each([1, 2])('%i 个候选：刷新期间退场且回调抛错，同批及下一批仍通知', async count => {
    const limiter = new WorkspaceLimiter(1);
    const keys = ['a', 'b'].slice(0, count);
    const held = keys.map(k => limiter.tryAcquire(k)!);
    const ac = new AbortController();
    const changed = vi.fn();
    const batches: VoidFunction[] = [];
    const schedule = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(fn => { batches.push(fn); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = new Error('synthetic');
    try {
      const first = limiter.acquireAny(keys, ac.signal, undefined, 'one', () => {
        limiter.retire('a', held[0]!);
        throw error;
      });
      const second = limiter.acquireAny(keys, ac.signal, undefined, 'two', changed);
      const third = limiter.acquireAny(keys, ac.signal, undefined, 'three', () => { throw error; });
      expect(() => batches.shift()!()).not.toThrow();
      expect(changed).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]?.join(' ')).toContain('2 个');
      expect(batches).toHaveLength(1);
      batches.shift()!();
      expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ running: count - 1, retiring: 1 }));
      expect(changed).toHaveBeenCalledTimes(2);
      ac.abort();
      expect(warn).toHaveBeenCalledTimes(2);
      await Promise.all([first, second, third]);
    } finally {
      schedule.mockRestore(); warn.mockRestore(); ac.abort(); held.forEach(release => release());
    }
    for (const key of keys) expect(limiter.details(key)).toEqual({ running: [], retiring: [], waiting: [] });
  });

  it.each(['自己', '前位'])('刷新回调同步取消%s，后位本批收到提示，下批更新位次', async mode => {
    const limiter = new WorkspaceLimiter(1);
    const release = limiter.tryAcquire('a')!;
    const first = new AbortController(), rest = new AbortController();
    const cancel = () => first.abort();
    const changed = vi.fn();
    const pending = [
      limiter.acquireAny(['a'], first.signal, undefined, 'one', mode === '自己' ? cancel : undefined),
      limiter.acquireAny(['a'], rest.signal, undefined, 'two', mode === '前位' ? cancel : changed),
      limiter.acquireAny(['a'], rest.signal, undefined, 'three', changed),
    ];
    try {
      await Promise.resolve();
      expect(changed.mock.calls.map(([s]) => s.position)).toEqual(mode === '自己' ? [2, 3] : [3]);
      changed.mockClear();
      await Promise.resolve();
      expect(changed.mock.calls.map(([s]) => s.position)).toEqual(mode === '自己' ? [1, 2] : [2]);
    } finally { first.abort(); rest.abort(); release(); await Promise.all(pending); }
    expect(limiter['slots'].size).toBe(0);
  });

  it('默认上限与 key 构造', () => {
    expect(MAX_RUNS_PER_WORKSPACE).toBe(DEFAULT_DELEGATE_MAX_RUNS);
    expect(accountLimiterKey('claude', 'acc1')).toBe('account:claude:acc1');
    expect(remoteLimiterKey(' Mac-Mini ')).toBe('remote:mac-mini');
  });

  it('按 key 传上限且不同 key 互不影响', () => {
    const limiter = new WorkspaceLimiter(12);
    const r1 = limiter.tryAcquire('k1', 2);
    const r2 = limiter.tryAcquire('k1', 2);
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(limiter.tryAcquire('k1', 2)).toBeNull();
    expect(limiter.activeCount('k1')).toBe(2);

    // 另一个 key 有自己的上限
    const r3 = limiter.tryAcquire('k2', 1);
    expect(r3).not.toBeNull();
    expect(limiter.tryAcquire('k2', 1)).toBeNull();

    // 归还幂等
    r1!();
    r1!();
    expect(limiter.activeCount('k1')).toBe(1);
    r2!();
    r3!();
    expect(limiter.activeCount('k1')).toBe(0);
    expect(limiter.activeCount('k2')).toBe(0);
  });

  it('上限调大时，下一次 tryAcquire / acquire 按 FIFO 放行队首等待者', async () => {
    const limiter = new WorkspaceLimiter(12);
    const r1 = limiter.tryAcquire('k', 1);
    expect(r1).not.toBeNull();

    const order: string[] = [];
    const ac2 = new AbortController();
    const ac3 = new AbortController();
    const p2 = limiter.acquire('k', ac2.signal, 1).then((rel) => {
      order.push('w2');
      return rel;
    });
    const p3 = limiter.acquire('k', ac3.signal, 1).then((rel) => {
      order.push('w3');
      return rel;
    });
    expect(limiter.waitingCount('k')).toBe(2);

    // 上限从 1 调到 2：下一次 tryAcquire 应先放行队首 w2，自己仍拿不到名额
    const r4 = limiter.tryAcquire('k', 2);
    expect(r4).toBeNull();
    const rel2 = await p2;
    expect(rel2).not.toBeNull();
    expect(order).toEqual(['w2']);
    expect(limiter.activeCount('k')).toBe(2);
    expect(limiter.waitingCount('k')).toBe(1);

    // 上限从 2 调到 4：下一次 tryAcquire 先放行 w3，自己也能立即拿到第 4 个名额
    const r5 = limiter.tryAcquire('k', 4);
    expect(r5).not.toBeNull();
    const rel3 = await p3;
    expect(rel3).not.toBeNull();
    expect(order).toEqual(['w2', 'w3']);
    expect(limiter.activeCount('k')).toBe(4);
    expect(limiter.waitingCount('k')).toBe(0);

    r1!();
    rel2!();
    rel3!();
    r5!();
    expect(limiter.activeCount('k')).toBe(0);
  });

  it('上限调小时不打断已运行任务，归还名额直到低于新上限才放行等待者', async () => {
    const limiter = new WorkspaceLimiter(12);
    const r1 = limiter.tryAcquire('k', 3);
    const r2 = limiter.tryAcquire('k', 3);
    const r3 = limiter.tryAcquire('k', 3);
    expect(limiter.activeCount('k')).toBe(3);

    // 新请求按上限 1 排队，不会打断已在跑的 3 个
    let granted = false;
    const ac = new AbortController();
    const pWait = limiter.acquire('k', ac.signal, 1).then((rel) => {
      granted = true;
      return rel;
    });
    expect(limiter.activeCount('k')).toBe(3);
    expect(limiter.waitingCount('k')).toBe(1);

    // 归还 1 个 -> active=2，仍 >= 1，不放行
    r1!();
    await tick();
    expect(granted).toBe(false);
    expect(limiter.activeCount('k')).toBe(2);

    // 再归还 1 个 -> active=1，仍 >= 1，不放行
    r2!();
    await tick();
    expect(granted).toBe(false);
    expect(limiter.activeCount('k')).toBe(1);

    // 再归还 1 个 -> active=0 < 1，放行等待者
    r3!();
    const relWait = await pWait;
    expect(granted).toBe(true);
    expect(relWait).not.toBeNull();
    expect(limiter.activeCount('k')).toBe(1);
    expect(limiter.waitingCount('k')).toBe(0);

    relWait!();
    expect(limiter.activeCount('k')).toBe(0);
  });

  it('等待期间取消只移除自己并归还空槽', async () => {
    const limiter = new WorkspaceLimiter(1);
    const r1 = limiter.tryAcquire('k');
    const ac = new AbortController();
    const p = limiter.acquire('k', ac.signal);
    expect(limiter.waitingCount('k')).toBe(1);
    ac.abort();
    expect(await p).toBeNull();
    expect(limiter.waitingCount('k')).toBe(0);
    r1!();
    expect(limiter.activeCount('k')).toBe(0);
  });

  it('acquireAny：按顺序挑选有空位的 key；全满时等任一 key 腾出并从其他 key 队列摘除', async () => {
    const limiter = new WorkspaceLimiter(1);
    const k1 = accountLimiterKey('claude', 'a1');
    const k2 = accountLimiterKey('claude', 'a2');

    // 第一个落到 a1，第二个自动落到 a2
    const g1 = limiter.tryAcquireAny([k1, k2], () => 1);
    expect(g1?.key).toBe(k1);
    const g2 = limiter.tryAcquireAny([k1, k2], () => 1);
    expect(g2?.key).toBe(k2);
    expect(limiter.tryAcquireAny([k1, k2], () => 1)).toBeNull();

    // 第三个排队等 [a1, a2] 任一空位
    const ac3 = new AbortController();
    const p3 = limiter.acquireAny([k1, k2], ac3.signal, () => 1);
    expect(limiter.waitingCount(k1)).toBe(1);
    expect(limiter.waitingCount(k2)).toBe(1);

    // 释放 a2 -> 第三个立即拿到 a2，同时从 a1 的等待队列摘除
    g2!.release();
    const g3 = await p3;
    expect(g3?.key).toBe(k2);
    expect(limiter.waitingCount(k1)).toBe(0);
    expect(limiter.waitingCount(k2)).toBe(0);
    expect(limiter.activeCount(k1)).toBe(1);
    expect(limiter.activeCount(k2)).toBe(1);

    g1!.release();
    g3!.release();
    expect(limiter.activeCount(k1)).toBe(0);
    expect(limiter.activeCount(k2)).toBe(0);
  });

  it('acquireAny：FIFO 公平、支持取消、updateLimit 调大上限时立即放行', async () => {
    const limiter = new WorkspaceLimiter(1);
    const k1 = accountLimiterKey('codex', 'c1');
    const k2 = accountLimiterKey('codex', 'c2');
    const r1 = limiter.tryAcquire(k1, 1)!;
    const r2 = limiter.tryAcquire(k2, 1)!;

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();
    const p1 = limiter.acquireAny([k1, k2], ac1.signal, () => 1, 'first');
    const p2 = limiter.acquireAny([k1, k2], ac2.signal, () => 1);
    const p3 = limiter.acquireAny([k1, k2], ac3.signal, () => 1);
    expect(limiter.waitingCount(k1)).toBe(3);
    expect(limiter.waitingCount(k2)).toBe(3);

    // 取消中间的 p2 -> 两个队列都减少 1
    ac2.abort();
    expect(await p2).toBeNull();
    expect(limiter.waitingCount(k1)).toBe(2);
    expect(limiter.waitingCount(k2)).toBe(2);

    // 调大 k2 上限到 2 -> 队首 p1 立刻拿到 k2
    limiter.updateLimit(k2, 2);
    expect(limiter.details(k2).running).toContain('first');
    const g1 = await p1;
    expect(g1?.key).toBe(k2);
    expect(limiter.activeCount(k2)).toBe(2);
    expect(limiter.waitingCount(k1)).toBe(1);
    expect(limiter.waitingCount(k2)).toBe(1);

    // 释放 k1 -> p3 拿到 k1
    r1();
    const g3 = await p3;
    expect(g3?.key).toBe(k1);
    expect(limiter.waitingCount(k1)).toBe(0);
    expect(limiter.waitingCount(k2)).toBe(0);

    r2();
    g1!.release();
    g3!.release();
    expect(limiter.activeCount(k1)).toBe(0);
    expect(limiter.activeCount(k2)).toBe(0);
  });

  it('同一委派不能跨键重复占位，排队后放行也复核，归还后可续跑', async () => {
    const limiter = new WorkspaceLimiter(1);
    const release = limiter.tryAcquire('a')!;
    const wait = limiter.acquireAny(['a'], new AbortController().signal, undefined, 'dlg_x');
    const slot = limiter.tryAcquireAny(['b'], undefined, 'dlg_x')!;
    expect(() => limiter.tryAcquireAny(['c'], undefined, 'dlg_x')).toThrow(/已占用/);
    release();
    await expect(wait).rejects.toThrow(/已占用/);
    expect(limiter.activeCount('a')).toBe(0);
    expect(limiter.waitingCount('a')).toBe(0);
    slot.release();
    const next = limiter.tryAcquireAny(['c'], undefined, 'dlg_x')!;
    expect(limiter.details('c').running).toEqual(['dlg_x']);
    next.release();
  });

  it('退场占容量但不算运行，放行后委派编号跟随实际名额', async () => {
    const limiter = new WorkspaceLimiter(1);
    const first = limiter.tryAcquireAny(['k'], undefined, 'dlg_a')!;
    const next = limiter.acquireAny(['k'], new AbortController().signal, undefined, 'dlg_b');
    limiter.retire('k', first.release);
    expect(limiter.details('k')).toEqual({ running: [], retiring: ['dlg_a'], waiting: ['dlg_b'] });
    expect(limiter.tryAcquire('k')).toBeNull();
    first.release();
    const granted = await next;
    first.release();
    expect(limiter.details('k')).toEqual({ running: ['dlg_b'], retiring: [], waiting: [] });
    granted!.release();
    expect(limiter.activeCount('k')).toBe(0);
  });
});
