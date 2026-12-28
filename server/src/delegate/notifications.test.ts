import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DelegateNotification } from '@cosyee/shared';
import type { BackendResult } from './backend.js';
import { DelegateJobs, type DelegateJobsOptions } from './jobsFixture.js';
import type { DelegateCtx } from './jobTypes.js';
import { MAX_JOBS } from './format.js';
import { WorkspaceLimiter } from './limiter.js';
import { DelegatePersistence } from './persistence.js';
import { DelegateRecorder, type PersistedJobs } from './recordFixture.js';

const source = '11111111-1111-4111-8111-111111111111';
const target = '22222222-2222-4222-8222-222222222222';
const signal = new AbortController().signal;

afterEach(() => vi.restoreAllMocks());

async function launch(options: DelegateJobsOptions = {}, inject?: (n: DelegateNotification) => Promise<void>) {
  const saves: PersistedJobs[] = [];
  const notices: DelegateNotification[] = [];
  let finish!: (response: string) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const ctx: DelegateCtx = {
    cwd: '/work', agents: { cwd: '', configDir: '', disabled: [] },
    backend: {
      id: 'fake', label: 'Fake', available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: () => new Promise<BackendResult>(resolve => {
        finish = response => resolve({ response, sessionId: 'fake', stopReason: 'end_turn', toolCalls: 0 });
        started();
      }),
    },
  };
  const jobs = new DelegateJobs({
    sessionId: source, limiter: new WorkspaceLimiter(), git: async () => '',
    persist: { save: async data => { saves.push(data); }, load: () => null },
    onFinish: n => {
      notices.push(n);
      if (inject) void inject(n).then(() => jobs.ackNotification(n), () => {});
    }, ...options,
  });
  const res = await jobs.callTool('delegate', {
    agent: 'general-purpose', description: 'task', prompt: 'go', run_in_background: true, no_auto_skills: true,
  }, ctx, 'toolu_task', signal);
  expect(res.isError).toBeUndefined();
  await ready;
  const complete = async (body: string) => {
    finish(body);
    await expect.poll(() => notices.length).toBe(1);
    await jobs.flushPersist();
    return notices[0]!;
  };
  const read = (n: DelegateNotification, offset = 0) =>
    jobs.callTool('delegate_result', { result_id: n.resultId, offset }, ctx, 'toolu_read', signal);
  return { jobs, notices, saves, finish, complete, read };
}

it('投递未受理时保留通知；补投确认只写一次，读完仍可再取正文', async () => {
  const inject = vi.fn().mockRejectedValueOnce(new Error('引擎拒绝')).mockResolvedValueOnce(undefined);
  const { jobs, saves, complete, read } = await launch({}, inject);
  const n = await complete('完整正文');
  expect(inject).toHaveBeenCalledWith(n);
  expect(jobs.hasPendingNotification(n)).toBe(true);
  expect(jobs.unreadResultIds(source)).toEqual([]);
  const restored = new DelegateJobs({ persist: { load: () => saves.at(-1)!, save: async () => {} } });
  expect(restored.pendingNotifications()).toEqual([{ n, fromRestart: true }]);
  restored.forget();
  expect(restored.pendingNotifications()).toEqual([]);
  await inject(n);
  jobs.ackNotification(n);
  jobs.ackNotification({ ...n });
  expect(jobs.pendingNotifications()).toEqual([]);
  expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
  expect(jobs.unreadResultIds(target)).toEqual([]);
  const first = read(n);
  expect(jobs.unreadResultIds(source)).toEqual([]);
  expect((await first).content[0].text).toContain('完整正文');
  expect((await read(n)).content[0].text).toContain('完整正文');
  await jobs.flushPersist();
  expect(saves.map(s => s.unreadNotifications?.length ?? 0)).toEqual([0, 0, 0, 1, 0]);
});

it('第一页和越界都不清未读，按返回的 offset 读到末页才清', async () => {
  const { jobs, complete, read } = await launch();
  const n = await complete('长'.repeat(25000) + '末尾');
  jobs.ackNotification(n);
  const page = (await read(n)).content[0].text;
  expect(page).not.toContain('末尾');
  expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
  expect((await read(n, 99999)).content[0].text).toContain('past the end');
  expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
  const next = Number(/continue with offset: (\d+)/.exec(page)?.[1]);
  expect((await read(n, next)).content[0].text).toContain('末尾');
  expect(jobs.unreadResultIds(source)).toEqual([]);
});

it('空字符串也是缓存命中，调用当轮就清未读', async () => {
  const { jobs, complete, read } = await launch();
  const n = await complete('ok');
  jobs.ackNotification(n);
  // 正常通知总会附加页脚，在缓存边界模拟真正的空正文。
  vi.spyOn(DelegatePersistence.prototype, 'getCachedResult').mockReturnValue('');
  expect((await read(n, 1)).content[0].text).toContain('past the end');
  expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
  const result = read(n);
  expect(jobs.unreadResultIds(source)).toEqual([]);
  expect((await result).content[0].text).toBe('(empty)');
});

it('恢复时不按任务历史上限淘汰未读引用，同一条签收通知不再次投递', async () => {
  const { jobs, complete, saves } = await launch();
  const n = await complete('正文');
  const unreadNotifications = Array.from({ length: MAX_JOBS + 1 }, (_, i) => ({ ...n,
    resultId: `res_${i.toString(16).padStart(32, '0')}`, result: '' }));
  const saved = { ...saves.at(-1)!, unreadNotifications, pendingNotifications: [unreadNotifications[0]!] };
  const restored = new DelegateJobs({ sessionId: source, persist: { load: () => saved, save: async () => {} } });
  expect(restored.unreadResultIds(source)).toEqual(unreadNotifications.map(row => row.resultId));
  expect(restored.pendingNotifications()).toEqual([]);
  jobs.forget(); restored.forget();
});

it('同号重查只带真未读引用，重启不重发，末页才清除，其他会话不可见', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-notifications-'));
  const rec = new DelegateRecorder(dir);
  try {
    const { jobs, complete, read } = await launch(rec.ports(source));
    expect(jobs.sameSessionBrief(target)).toEqual({ groups: [], unreadResults: [] });
    expect(jobs.sameSessionBrief(source).groups).toMatchObject([{ role: 'general-purpose', tasks: [{ toolUseId: 'toolu_task', status: 'running', description: 'task' }] }]);
    const n = await complete('😀'.repeat(13000));
    expect(jobs.sameSessionBrief(source).unreadResults).toEqual([]);
    jobs.ackNotification(n);
    const page = (await read(n)).content[0].text;
    await jobs.flushPersist();
    const restored = new DelegateJobs({ sessionId: source, ...rec.ports(source) });
    expect(restored.pendingNotifications()).toEqual([]);
    expect(restored.sameSessionBrief(target)).toEqual({ groups: [], unreadResults: [] });
    expect(restored.sameSessionBrief(source)).toEqual({ groups: [], unreadResults: [{
      resultId: n.resultId, toolUseId: n.toolUseId, conversationId: n.conversationId, description: n.description, totalChars: n.result.length,
    }] });
    expect(jobs.sameSessionBrief(source)).toEqual(restored.sameSessionBrief(source));
    // 旧快照中即使残留可读的行，撤销归属或非终态也不得随恢复注入。
    vi.spyOn(restored, 'unreadResultIds').mockReturnValueOnce([]);
    expect(restored.sameSessionBrief(source).unreadResults).toEqual([]);
    vi.spyOn(restored['notifications'], 'unreadView').mockReturnValueOnce([{ ...n, status: 'running' } as never]);
    expect(restored.sameSessionBrief(source).unreadResults).toEqual([]);
    await read(n, Number(/continue with offset: (\d+)/.exec(page)?.[1]));
    expect(jobs.sameSessionBrief(source).unreadResults).toEqual([]);
    await jobs.flushPersist();
  } finally {
    await rec.close();
  }
});

it('收尾确认后仍只有原会话获授权，摘要保留本次签收的未读结果直到结束收尾', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-notifications-'));
  const rec = new DelegateRecorder(dir);
  try {
    const { jobs, complete } = await launch(rec.ports(source));
    jobs.beginWrapUp();
    const n = await complete('交接全文');
    const results = rec.ports(target).results;
    expect(await results.readResult(n.resultId!)).toBeNull();
    const digest = jobs.handoffDigest()!;
    expect(digest.notifications).toEqual([n]);
    jobs.ackNotification(digest.notifications);
    await jobs.flushPersist();
    expect(await results.readResult(n.resultId!)).toBeNull();
    expect(jobs.handoffDigest()).toEqual({ text: digest.text, notifications: [] });
    jobs.endWrapUp();
    expect(jobs.handoffDigest()).toBeNull();
    expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
  } finally {
    await rec.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});

it.each(['关闭', '强制排空'])('%s后迟到的完成事件不通知、不写盘', async mode => {
  const { jobs, saves, notices, finish } = await launch();
  if (mode === '关闭') jobs.abortAll();
  else expect((await jobs.drain({ timeoutMs: 0 })).forced).toHaveLength(1);
  await jobs.flushPersist();
  const count = saves.length;
  expect(saves.at(-1)?.jobs[0]?.state).toBe(mode === '关闭' ? 'running' : 'paused');
  finish('迟到');
  await new Promise(resolve => setImmediate(resolve));
  await jobs.flushPersist();
  expect(notices).toEqual([]);
  expect(jobs.pendingNotifications()).toEqual([]);
  expect(saves).toHaveLength(count);
});
