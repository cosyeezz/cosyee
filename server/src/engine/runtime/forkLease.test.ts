import assert from 'node:assert/strict';
import { it, vi } from 'vitest';
import { contextFork, type ContextForkHost } from './contextFork.js';
import { ForkLeaseManager } from './forkLease.js';

const point = { sessionId: 's', turnId: 't', segmentId: 'b', generation: 2, contextRef: 'snap', requestId: 'job', attemptId: 'try' };
const usage = { requestId: 'wire', at: 1, input: 2, output: 3, cacheRead: null, cacheWrite: null };

it('冻结七元组，互斥至同步脱离；拒绝重复 send，回收不依赖 send 结束', async () => {
  let driver!: ContextForkHost;
  let cleaned = 0;
  const manager = new ForkLeaseManager(source => ({ source, mode: 'same-point-isolated-text',
    send(_, host) { driver = host; return new Promise<string>(() => {}); },
    cleanup() { cleaned++; },
  }));
  assert.equal(manager.acquire({ ...point, generation: -1 }), null);
  const input = { ...point };
  const lease = manager.acquire(input)!;
  input.turnId = 'moved';
  assert.ok(Object.isFrozen(lease.source));
  assert.deepEqual(lease.source, point);
  assert.equal(manager.acquire(input), null);
  const frames: string[] = [];
  const host: ContextForkHost = { signal: new AbortController().signal, event(f) { frames.push(f.kind); },
    allow: () => false, usage() {} };
  void lease.send('one', host);
  await assert.rejects(lease.send('two', host));
  driver.event({ kind: 'text', snapshot: 'a' });
  driver.signal.addEventListener('abort', () => {
    lease.release();
    driver.event({ kind: 'text', snapshot: 'late' });
  });
  lease.release();
  assert.ok(driver.signal.aborted);
  const next = manager.acquire(input)!;
  lease.release();
  driver.event({ kind: 'thinking', delta: 'late' });
  assert.equal(manager.acquire(input), null);
  assert.deepEqual(frames, ['text']);
  await Promise.resolve();
  assert.equal(cleaned, 1);
  next.release();
});

it('来源不符不发送，回收异常不阻塞下一次领取', async () => {
  let cleaned = 0;
  const manager = new ForkLeaseManager(source => ({
    source: cleaned ? source : { ...source, contextRef: 'wrong' }, mode: 'same-point-isolated-text',
    async send() { throw new Error('unexpected'); },
    async cleanup() { if (++cleaned === 1) throw new Error('cleanup failed'); },
  }));
  assert.equal(manager.acquire(point), null);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(cleaned, 1);
  manager.acquire(point)!.release();
  await Promise.resolve();
  assert.equal(cleaned, 2);
});

it('超时后回收窗口只收原来源的独立模型号修正，不向下一租约转投', async () => {
  vi.useFakeTimers();
  try {
    let driver!: ContextForkHost;
    const reports: unknown[] = [];
    const manager = new ForkLeaseManager(source => ({ source, mode: 'same-point-isolated-text',
      send(_, host) { driver = host; host.usage(usage); return new Promise<string>(() => {}); },
      cleanup() {},
    }));
    const request = { ...point, tail: 'task', signal: new AbortController().signal };
    const pending = contextFork(request, { acquire: manager.acquire, authorize: () => true,
      onUsage(source, value) { reports.push([source, value.requestId, value.output]); },
    });
    request.turnId = 'next';
    vi.advanceTimersByTime(300_000);
    assert.ok(driver.signal.aborted);
    const next = manager.acquire(request)!;
    assert.equal((await pending).status, 'timeout');
    for (const requestId of [point.requestId, point.attemptId, usage.requestId]) {
      driver.usage({ ...usage, requestId, output: 4, final: true });
    }
    assert.deepEqual(reports, [[point, 'wire', 3], [point, 'wire', 4]]);
    next.release();
    assert.equal(vi.getTimerCount(), 0);
  } finally { vi.useRealTimers(); }
});
