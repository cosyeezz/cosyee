import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DelegateDrain } from './drain.js';
import { JobTable, newGen } from './job.js';
import type { Gen, Job } from './jobTypes.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup(...ids: string[]) {
  const jobs = ids.map(id => {
    const job = new JobTable(vi.fn()).restore({
      toolUseId: id, conversationId: id, description: '任务', agent: 'agent', background: true, state: 'done', startedAt: 1,
    }, false, false, 2);
    job.state = 'running';
    return job;
  });
  const host = {
    jobs: () => jobs, closed: vi.fn(() => false), live: (_job: Job, _gen: Gen) => true,
    flushPersist: vi.fn(async () => {}), resumePaused: vi.fn(),
    pause: vi.fn((job: Job, _gen: Gen, bucket: 'paused' | 'forced') => {
      job.state = 'paused';
      drain.settled(job, bucket);
    }),
  };
  const drain = new DelegateDrain(host);
  return { jobs, host, drain, begin: () => drain.begin({ timeoutMs: 20 }) };
}

it('重复排空共享报告，排队不观察，重试立即暂停，压缩立即中断，超时强停，等落盘后才返回', async () => {
  const { jobs: [queued, retry, compact, slow], host, drain, begin } = setup('queued', 'retry', 'compact', 'slow');
  queued.queuedForSlot = true;
  retry.retryAbort = new AbortController();
  compact.compactRunning = true;
  compact.cur = new AbortController();
  let saved!: () => void;
  host.flushPersist.mockReturnValue(new Promise<void>(r => { saved = r; }));
  const p = begin();
  expect(begin()).toBe(p);
  expect(retry.state).toBe('paused');
  expect(compact.cur.signal.reason).toBe('drain');
  drain.settled(compact, 'finished');
  const report = vi.fn();
  void p.then(report);
  await vi.advanceTimersByTimeAsync(20);
  expect(slow.state).toBe('paused');
  expect(queued.state).toBe('running');
  expect(host.flushPersist).toHaveBeenCalledOnce();
  expect(report).not.toHaveBeenCalled();
  saved();
  expect(await p).toEqual({ paused: ['retry'], finished: ['compact'], forced: ['slow'] });
});

it('取消放行全部等待者，清标记，返回未落定报告，停止强停计时', async () => {
  const { jobs: [a, b, c], host, drain, begin } = setup('a', 'b', 'c');
  c.inProgressTools.add('tool');
  const p = begin();
  const wake = vi.fn();
  void drain.waitRelease(a, a.gen).then(wake);
  void drain.waitRelease(b, b.gen).then(wake);
  c.drainCancelScheduled = true;
  drain.cancel();
  await vi.advanceTimersByTimeAsync(21);
  expect(wake.mock.calls).toEqual([[true], [true]]);
  expect(c.drainPendingCancel || c.drainCancelScheduled).toBe(false);
  expect(host.resumePaused).toHaveBeenCalledOnce();
  expect(host.pause).not.toHaveBeenCalled();
  expect(await p).toEqual({ paused: [], forced: [], finished: [] });
});

it('已作废的旧代既不把任务移出排空观察，也不清掉新代的待取消标记', async () => {
  const { jobs: [job], host, drain, begin } = setup('a');
  const old = job.gen;
  job.gen = newGen();
  host.live = (_job, gen) => gen === job.gen;
  const report = vi.fn();
  void begin().then(report);
  expect(await drain.waitRelease(job, old)).toBe(false);
  drain.scheduleCancel(job, old, new AbortController());
  await vi.advanceTimersByTimeAsync(0);
  expect(job.drainCancelScheduled).toBe(true);
  expect(report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(20);
  expect(report).toHaveBeenCalledWith({ paused: [], finished: [], forced: ['a'] });
});

it('关闭时放行但不续跑，关闭后排空直接返回空报告', async () => {
  const { host, drain, begin } = setup('a');
  const p = begin();
  host.closed.mockReturnValue(true);
  drain.cancel('closing');
  expect(await p).toEqual({ paused: [], forced: [], finished: [] });
  expect(await begin()).toEqual({ paused: [], forced: [], finished: [] });
  expect(host.resumePaused).not.toHaveBeenCalled();
});

it('等所有工具退出，在微任务里复查后取消', async () => {
  const { jobs: [job], drain, begin } = setup('a');
  job.cur = new AbortController();
  job.inProgressTools.add('tool');
  const p = begin();
  drain.scheduleCancel(job, job.gen, job.cur);
  await Promise.resolve();
  expect(job.cur.signal.aborted).toBe(false);
  job.inProgressTools.clear();
  drain.scheduleCancel(job, job.gen, job.cur);
  expect(job.cur.signal.aborted).toBe(false);
  await Promise.resolve();
  expect(job.cur.signal.reason).toBe('drain');
  drain.settled(job, 'paused');
  await p;
});
