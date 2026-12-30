import { afterEach, expect, it, vi } from 'vitest';
import { contextFork, type ContextForkHost, type ContextForkSource } from './contextFork.js';

const source: ContextForkSource = { sessionId: 'S1', turnId: 'T1', segmentId: 'B1', generation: 1,
  contextRef: 'snapshot', requestId: 'fork', attemptId: 'attempt' };

afterEach(() => { vi.useRealTimers(); });

function start(timeoutMs?: number, display: 'normal' | 'missing' | 'throws' = 'normal', clock?: import('./forkProgress.js').ForkClock) {
  vi.useFakeTimers();
  const cancel = new AbortController();
  const release = vi.fn();
  let host!: ContextForkHost;
  let finish!: (text: string) => void;
  const visible: string[] = [];
  const pending = contextFork({ ...source, tail: 'notes', timeoutMs, clock, signal: cancel.signal }, {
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

it('旧单窗口思考不续期，显式策略思考续期但不能越过硬限', async () => {
  const legacy = start(10);
  vi.advanceTimersByTime(9);
  legacy.host.event({ kind: 'thinking', delta: '思考' });
  expect(legacy.host.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(legacy.host.signal.aborted).toBe(true);
  await expect(legacy.pending).resolves.toMatchObject({ status: 'timeout' });
  expect(vi.getTimerCount()).toBe(0);

  const staged = start(10, 'normal', { preTextIdleMs: 10, postTextIdleMs: 4, hardLimitMs: 15 });
  vi.advanceTimersByTime(9);
  staged.host.event({ kind: 'thinking', delta: '思考' });
  vi.advanceTimersByTime(5);
  expect(staged.host.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(staged.host.signal.aborted).toBe(true);
  await expect(staged.pending).resolves.toMatchObject({ status: 'timeout' });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['text', 'thinking', 'finish'] as const)('定时器未调度也拒绝过期事件：%s', async kind => {
  const f = start(undefined, 'normal', { preTextIdleMs: 10, postTextIdleMs: 4, hardLimitMs: 30 });
  if (kind !== 'text') f.host.event({ kind: 'text', snapshot: '早' });
  const spy = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + (kind === 'text' ? 11 : 4));
  try {
    if (kind === 'text') f.host.event({ kind, snapshot: '迟' });
    if (kind === 'thinking') f.host.event({ kind, delta: '迟' });
    if (kind !== 'finish') expect(f.host.signal.aborted).toBe(true);
    f.finish('late');
    await expect(f.pending).resolves.toMatchObject({ status: 'timeout', partial: { text: kind === 'text' ? '' : '早' } });
    expect(f.host.signal.aborted).toBe(true);
    expect(f.visible).toEqual(kind === 'text' ? [] : ['早']);
    expect(f.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { spy.mockRestore(); }
});

it('思考只续当前窗口，首正文切换；空帧、重复、回退与改写均不续期', async () => {
  const f = start();
  vi.advanceTimersByTime(299_999);
  f.host.event({ kind: 'thinking', delta: '推理' });
  vi.advanceTimersByTime(130_000);
  expect(f.visible).toEqual([]);
  f.host.event({ kind: 'text', snapshot: '正文' });
  vi.advanceTimersByTime(119_999);
  f.host.event({ kind: 'thinking', delta: '继续' });
  vi.advanceTimersByTime(20_000);
  expect(f.host.signal.aborted).toBe(false);
  f.cancel.abort();
  await expect(f.pending).resolves.toEqual({ status: 'cancelled', partial: { text: '正文', totalChars: 2, truncated: false } });
  expect(f.visible).toEqual(['正文']);

  const g = start();
  g.host.event({ kind: 'text', snapshot: '正文' });
  vi.advanceTimersByTime(119_999);
  for (const snapshot of ['正文', '正', '正文 \n', '其他前缀']) g.host.event({ kind: 'text', snapshot });
  for (const delta of [undefined, '', ' \n']) g.host.event({ kind: 'thinking', delta });
  for (const kind of ['control', 'heartbeat', 'tool_args', 'tool_result'] as const) g.host.event({ kind, snapshot: 'x' });
  expect(g.host.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  await expect(g.pending).resolves.toEqual({ status: 'timeout', partial: { text: '正文', totalChars: 2, truncated: false } });
});

it('连续思考和新增正文不能推迟绝对硬限', async () => {
  const f = start();
  for (let i = 1; i <= 6; i++) {
    vi.advanceTimersByTime(99_999);
    f.host.event({ kind: 'thinking', delta: '思考' });
    if (i % 2 === 0) f.host.event({ kind: 'text', snapshot: '字'.repeat(i / 2) });
  }
  vi.advanceTimersByTime(5);
  expect(f.host.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(f.host.signal.aborted).toBe(true);
  await expect(f.pending).resolves.toEqual({ status: 'timeout', partial: { text: '字字字', totalChars: 3, truncated: false } });
  expect(f.visible).toEqual(['字', '字', '字']);
  expect(vi.getTimerCount()).toBe(0);
});

it('显式策略优先，空思考和空正文不进入正文阶段', async () => {
  const f = start(1, 'normal', { preTextIdleMs: 10, postTextIdleMs: 2, hardLimitMs: 30 });
  vi.advanceTimersByTime(9);
  f.host.event({ kind: 'thinking', delta: ' ' });
  f.host.event({ kind: 'text', snapshot: ' ' });
  expect(f.host.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  await expect(f.pending).resolves.toEqual({ status: 'timeout', partial: { text: '', totalChars: 0, truncated: false } });
});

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
