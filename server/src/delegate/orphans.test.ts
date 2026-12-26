import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OrphanChecks } from './orphans.js';
import { JobTable } from './job.js';
import type { DelegateBackend } from './backend.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup(attached = false) {
  const job = new JobTable(vi.fn()).restore({
    toolUseId: 'call', conversationId: 'conv', description: '任务', agent: 'agent', background: true, state: 'done', startedAt: 1,
  }, false, false, 2);
  const root = { pid: 10, ppid: 1, cmd: 'backend' };
  const child = { pid: 11, ppid: 10, cmd: 'tool', startedAt: 8000 };
  const before = [root, child, { ...child, pid: 12, startedAt: 7999 }, { pid: 13, ppid: 10, cmd: 'unknown' }];
  const listProcesses = vi.fn().mockResolvedValueOnce(before).mockResolvedValue(attached ? before : before.slice(1));
  const sole = vi.fn(() => true);
  const processFor = vi.fn(() => ({ pid: 10, activeSessions: 1, sole }));
  job.gen.activeRunner = { processFor } as unknown as DelegateBackend;
  job.gen.activeBackendSessionId = 'session';
  job.gen.firstToolAt = 10000;
  const onOrphans = vi.fn();
  const closing = vi.fn(() => false);
  const checks = new OrphanChecks({ listProcesses, onOrphans }, { now: Date.now, disposed: () => false, closing });
  const prepare = () => checks.prepare(job, job.gen);
  return { checks, prepare, listProcesses, onOrphans, sole, processFor, job, closing };
}

it('先取独占进程，十秒后二次核对，只报工具启动后仍存活的脱离进程（允许两秒误差）', async () => {
  const s = setup();
  const run = s.prepare();
  expect(s.processFor).toHaveBeenCalledOnce();
  expect(s.listProcesses).not.toHaveBeenCalled();
  run!();
  await vi.advanceTimersByTimeAsync(9999);
  expect(s.listProcesses).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(s.sole).toHaveBeenCalledTimes(2);
  expect(s.onOrphans).toHaveBeenCalledOnce();
  expect(s.onOrphans).toHaveBeenCalledWith(expect.objectContaining({ procs: [{ pid: 11, ppid: 10, cmd: 'tool' }] }), s.job.agent.name);
});

it.each(['首次失去独占', '二次失去独占', '仍挂在树下', '无首次工具', '关闭'] as const)('%s 不报', async mode => {
  const s = setup(mode === '仍挂在树下');
  if (mode === '首次失去独占') s.sole.mockReturnValueOnce(false);
  if (mode === '二次失去独占') s.sole.mockReturnValueOnce(true).mockReturnValueOnce(false);
  if (mode === '无首次工具') s.job.gen.firstToolAt = undefined;
  s.prepare()!();
  await vi.advanceTimersByTimeAsync(0);
  if (mode === '关闭') s.checks.cancelAll();
  await vi.advanceTimersByTimeAsync(10000);
  expect(s.listProcesses).toHaveBeenCalledTimes(['二次失去独占', '仍挂在树下'].includes(mode) ? 2 : 1);
  expect(s.onOrphans).not.toHaveBeenCalled();
});

it.each([1, 2])('第 %i 次快照在途时关闭，返回后不建计时器、不上报', async stage => {
  const s = setup();
  s.prepare()!();
  if (stage === 2) {
    await Promise.resolve();
    vi.advanceTimersByTime(10000);
  }
  expect(s.listProcesses).toHaveBeenCalledTimes(stage);
  s.closing.mockReturnValue(true);
  s.checks.cancelAll();
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
  expect(s.onOrphans).not.toHaveBeenCalled();
  expect(s.sole).toHaveBeenCalledTimes(stage - 1);
});

it('共享进程不取快照', () => {
  const s = setup();
  s.processFor.mockReturnValue({ pid: 10, activeSessions: 2, sole: s.sole });
  expect(s.prepare()).toBeNull();
  expect(s.listProcesses).not.toHaveBeenCalled();
});
