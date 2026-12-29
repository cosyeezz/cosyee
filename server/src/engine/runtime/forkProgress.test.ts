import { afterEach, expect, it, vi } from 'vitest';
import { contextFork, type ContextForkHost, type ContextForkSource } from './contextFork.js';

const source: ContextForkSource = { sessionId: 'S1', turnId: 'T1', segmentId: 'B1', generation: 1,
  contextRef: 'snapshot', requestId: 'fork', attemptId: 'attempt' };

afterEach(() => { vi.useRealTimers(); });

function start(timeoutMs: number, display: 'normal' | 'missing' | 'throws' = 'normal') {
  vi.useFakeTimers();
  const cancel = new AbortController();
  const release = vi.fn();
  let host!: ContextForkHost;
  let finish!: (text: string) => void;
  const visible: string[] = [];
  const pending = contextFork({ ...source, tail: 'notes', timeoutMs, signal: cancel.signal }, {
    authorize: () => true, onUsage() {},
    onProgress: display === 'missing' ? undefined : (point, delta) => {
      if (display === 'throws') throw new Error('display');
      expect(point).toEqual(source);
      visible.push(delta);
    },
    acquire: () => ({ source, mode: 'same-point-isolated-text', release,
      send(_, h) { host = h; return new Promise<string>(resolve => { finish = resolve; }); },
    }),
  });
  return { cancel, host, pending, visible, finish, release };
}

it.each([120_000, 300_000])('%i ms 从最后一次有效新增计时，超时不交候选', async ms => {
  const f = start(ms);
  for (const text of ['甲', '甲 乙']) {
    vi.advanceTimersByTime(ms - 1);
    f.host.event({ kind: 'text', snapshot: text });
    expect(f.host.signal.aborted).toBe(false);
  }
  vi.advanceTimersByTime(ms - 1);
  for (const text of ['', ' ', '甲 乙', '甲 乙 \n', '甲', '不相干的快照']) f.host.event({ kind: 'text', snapshot: text });
  for (const kind of ['thinking', 'heartbeat', 'tool_args', 'tool_result', 'control'] as const) {
    f.host.event({ kind, snapshot: '甲 乙' + kind });
  }
  f.host.usage({ requestId: 'wire', at: 1, input: 2, output: 3, cacheRead: null, cacheWrite: null });
  expect(f.host.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(f.host.signal.aborted).toBe(true);
  await expect(f.pending).resolves.toEqual({ status: 'timeout', partial: { text: '甲 乙', totalChars: 3, truncated: false } });
  f.host.event({ kind: 'text', snapshot: '甲 乙丙' });
  f.finish('late');
  expect(f.visible).toEqual(['甲', ' 乙']);
  expect(f.cancel.signal.aborted).toBe(false);
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['missing', 'throws'] as const)('无可靠展示 %s 时终态保留有界正文与真实长度', async display => {
  for (const status of ['cancelled', 'timeout'] as const) {
    const f = start(120_000, display);
    const text = '字'.repeat(64 * 1024);
    f.host.event({ kind: 'text', snapshot: text });
    f.host.event({ kind: 'text', snapshot: text + '尾部' });
    if (status === 'cancelled') f.cancel.abort(); else vi.advanceTimersByTime(120_000);
    f.host.event({ kind: 'text', snapshot: text + '尾部迟到' });
    await expect(f.pending).resolves.toEqual({ status, partial: { text, totalChars: text.length + 2, truncated: true } });
    expect(f.visible).toEqual([]);
  }
});

it('取消只中止独立发送，保留此前可见部分', async () => {
  const f = start(120_000);
  f.host.event({ kind: 'text', snapshot: '部分' });
  f.cancel.abort();
  f.host.event({ kind: 'text', snapshot: '部分迟到' });
  await expect(f.pending).resolves.toEqual({ status: 'cancelled', partial: { text: '部分', totalChars: 2, truncated: false } });
  expect(f.host.signal.aborted).toBe(true);
  expect(f.visible).toEqual(['部分']);
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('超过展示上限仍可续期，候选只取 send 结果，正常结束清表', async () => {
  const f = start(300_000);
  const full = 'a'.repeat(64 * 1024);
  f.host.event({ kind: 'text', snapshot: full });
  vi.advanceTimersByTime(299_999);
  f.host.event({ kind: 'text', snapshot: full + 'b' });
  vi.advanceTimersByTime(1);
  f.finish('candidate');
  await expect(f.pending).resolves.toEqual({ status: 'ok', candidate: 'candidate' });
  expect(f.visible).toEqual([full]);
  expect(vi.getTimerCount()).toBe(0);
});
