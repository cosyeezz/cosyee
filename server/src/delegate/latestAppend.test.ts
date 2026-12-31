import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { JobTable, newGen, nextItem, resetRun } from './job.js';
import type { DelegateCtx } from './jobTypes.js';
import { toPersistedJob } from './persistence.js';
import { DelegateRecorder } from './recordFixture.js';
import { parseJobsText } from './store.js';
import { RunUpdates } from './updates.js';

const saved = {
  conversationId: `dlg_${'a'.repeat(24)}`, taskId: `task_${'a'.repeat(32)}`, toolUseId: 'tu',
  description: '任务', agent: 'implement', background: true, startedAt: 1, state: 'running' as const, prompt: '原目标',
};

it('最近受理按接收顺序而非队尾，出队后重开 SQLite 仍可恢复，同会话新任务不继承', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-append-'));
  const ctx = { cwd } as DelegateCtx;
  const job = new JobTable(vi.fn()).restore(saved, true, true, undefined);
  const updates = new RunUpdates({
    persistence: {
      getId: () => ({ sessionId: 'session', backend: 'claude', agent: saved.agent, cwd, createdAt: 1 }),
      schedulePersist: vi.fn(),
    },
    steerWaitMs: 30000, longContextTokens: 2, warnTokens: 3,
    draining: () => false, changed: vi.fn(), tailChanged: vi.fn(), normFilePath: vi.fn(),
    scheduleDrainCancel: vi.fn(), reportLongContext: vi.fn(), warnTokensExceeded: vi.fn(),
  });
  try {
    expect(updates.append(job, '稍后处理', 'steer')).toBe('queue');
    expect(job.latestAppend).toEqual({ text: '稍后处理', mode: 'queue' });
    job.cur = new AbortController();
    const text = '只改\n服务端 ' + '甲'.repeat(300);
    expect(updates.append(job, text, 'steer')).toBe('steer');
    expect(nextItem(job)?.parts[0]?.text).toBe(text);
    const first = new DelegateRecorder(cwd);
    await first.saveJobs('append', { jobs: [toPersistedJob(job)], pendingNotifications: [] });
    await first.close();
    const snapshot = new DelegateRecorder(cwd).ports('append').persist.load()!.jobs[0]!;
    const restored = new JobTable(vi.fn()).restore(snapshot, true, true, undefined);
    resetRun(restored, newGen('tu', 'test', '恢复'), ctx, Date.now, { background: true, fromRestart: true });
    expect(restored).toMatchObject({ taskId: saved.taskId, agent: { name: 'implement' }, originalPrompt: '原目标',
      latestAppend: { text: expect.stringMatching(/^只改 服务端 甲+…$/), mode: 'steer' } });
    expect(restored.latestAppend!.text.length).toBeLessThanOrEqual(240);
    expect(restored.queue.map(q => q.text)).toEqual(['恢复', '稍后处理']);
    restored.taskId = `task_${'b'.repeat(32)}`;
    resetRun(restored, newGen('tu', 'test', '新目标'), ctx, Date.now, { background: true, userVisible: true });
    expect(restored.originalPrompt).toBe('新目标');
    expect(toPersistedJob(restored)).not.toHaveProperty('latestAppend');
  } finally {
    await DelegateRecorder.closeAll();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it('无效摘要不丢任务，也不从待发队列推断最近追加', () => {
  const job = { ...saved, latestAppend: { text: '错误', mode: 'done' }, followUps: [{ text: '待发', steer: true }] };
  const parsed = parseJobsText(JSON.stringify({ jobs: [job] }));
  expect(parsed?.jobs[0]).toEqual({ ...saved, followUps: job.followUps });
});
