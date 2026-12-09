import { describe, expect, it } from 'vitest';
import { DEFAULT_DELEGATE_MAX_RUNS } from '@cosyee/shared';
import { localLimiterKey, MAX_RUNS_PER_WORKSPACE, remoteLimiterKey, WorkspaceLimiter } from './limiter.js';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('WorkspaceLimiter', () => {
  it('默认上限与 key 构造', () => {
    expect(MAX_RUNS_PER_WORKSPACE).toBe(DEFAULT_DELEGATE_MAX_RUNS);
    expect(localLimiterKey('/work', 'Explore')).toBe('/work|agent:Explore');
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
});
