import { afterEach, expect, it, vi } from 'vitest';
import { browserCallerInfo, browserCallerOf, clearBrowserCallers, findBrowserCaller, sessionCallerOf, setBrowserCallerReleaser } from '../browser/caller.js';
import { RunAttempt } from './attempt.js';
import type { DelegateBackend } from './backend.js';
import { AttemptBrowserCaller } from './browserCaller.js';
import { newGen } from './job.js';
import type { Job } from './jobTypes.js';

afterEach(() => {
  setBrowserCallerReleaser(null);
  clearBrowserCallers();
});

function setup() {
  const job = { conversationId: 'dlg_test', taskId: `task_${'a'.repeat(32)}`, description: '任务', gen: newGen() } as Job;
  const caller = new AttemptBrowserCaller(job, job.gen, 'parent');
  caller.begin();
  return { caller, job, task: browserCallerOf(job.taskId!) };
}

it('任务与独占进程都归还完才注销，期间保留父会话和任务反查', async () => {
  const { caller, job, task } = setup();
  const proc = browserCallerOf('proc');
  const runner = { id: 'fake', processFor: () => ({ pid: 1, activeSessions: 1, browserCaller: proc }) } as unknown as DelegateBackend;
  const attempt = new RunAttempt(runner, 'a', 's');
  attempt.activate(job.gen);
  caller.onSession(attempt, true);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const release = vi.fn((id: string) => id === proc ? pending : undefined);
  setBrowserCallerReleaser(release);
  const wait = caller.release();
  expect(wait).toBe(job.browserRelease);
  expect(release.mock.calls).toEqual([[task], [proc]]);
  await Promise.resolve();
  expect(findBrowserCaller(job.conversationId)).toBe(task);
  expect(browserCallerInfo(proc)?.parentCaller).toBe(sessionCallerOf('parent'));
  finish();
  await wait;
  expect(browserCallerInfo(task)).toBeNull();
  expect(browserCallerInfo(proc)).toBeNull();
});

it('换代后只释放仍属旧任务的页签，无异步清理时同步注销', () => {
  const { caller, job, task } = setup();
  const release = vi.fn();
  setBrowserCallerReleaser(release);
  job.gen = newGen();
  expect(caller.release()).toBeUndefined();
  expect(release.mock.calls).toEqual([[task]]);
  expect(browserCallerInfo(task)).toBeNull();
});
