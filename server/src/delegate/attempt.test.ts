import { expect, it, vi } from 'vitest';
import { RunAttempt } from './attempt.js';
import type { DelegateBackend } from './backend.js';
import { newGen } from './job.js';
import type { Job } from './jobTypes.js';

const runner = { id: 'fake' } as DelegateBackend;

it('换号重新统计，额度优先配置模型，显示优先实际模型', () => {
  const first = new RunAttempt(runner, 'a', 's');
  first.model = 'configured';
  first.actualModel = 'observed';
  first.seenTools.add('x');
  first.usagePoints++;
  first.started = first.sawText = true;
  expect(first.quotaModel).toBe('configured');
  expect(first.routeModel).toBe('observed');
  const next = new RunAttempt(runner, 'b', 't');
  const gen = newGen();
  next.activate(gen);
  expect(gen).toMatchObject({ activeRunner: runner, activeAccountId: 'b', activeBackendSessionId: 't' });
  expect(next.seenTools.size).toBe(0);
  expect(next).toMatchObject({ usagePoints: 0, started: false, sawText: false });
});

it('迟到清理不碰新一代控制器、工具和计时器', () => {
  const old = new RunAttempt(runner, 'a', 's');
  const cur = new AbortController();
  const timer = setTimeout(() => {}, 10000);
  const job = { cur, steerTimer: timer, compactTimer: timer, inProgressTools: new Set(['x']), toolKinds: new Map() } as Job;
  try {
    old.clear(job);
    expect(job.cur).toBe(cur);
    expect(job.inProgressTools.has('x')).toBe(true);
    expect(job.steerTimer).toBe(timer);
    expect(job.compactTimer).toBe(timer);
    job.cur = old.ctl;
    old.clear(job);
    expect(job.cur).toBeNull();
    expect(job.steerTimer).toBeNull();
    expect(job.compactTimer).toBeNull();
  } finally { clearTimeout(timer); }
});

it('额度只认本次原租约，同代不同租约、失效或缺代次均拒绝', () => {
  const attempt = new RunAttempt(runner, 'a', 's');
  const job = {} as Job;
  const use = { generation: 3, release: vi.fn() };
  const routing = { checkUse: vi.fn(() => use) };
  attempt.use = use;
  expect(attempt.ownsLease(job, 'a', routing)).toBe(true);
  expect(routing.checkUse).toHaveBeenCalledWith(job, 'fake', 'a');
  attempt.use = { ...use };
  expect(attempt.ownsLease(job, 'a', routing)).toBe(false);
  routing.checkUse.mockImplementation(() => { throw new Error(); });
  expect(attempt.ownsLease(job, 'a', routing)).toBe(false);
  attempt.use = { release: vi.fn() };
  expect(attempt.ownsLease(job, 'a', routing)).toBe(false);
});