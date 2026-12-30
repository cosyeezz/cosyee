import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DelegateNotification } from '@cosyee/shared';
import type { BackendResult } from './backend.js';
import { DelegateJobs, type DelegateJobsOptions } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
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
  return { jobs, notices, saves, finish, complete, read, ctx };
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
  const result = read(n);
  expect(jobs.unreadResultIds(source)).toEqual([]);
  expect((await result).content[0].text).toBe('(empty)');
});

it('收尾确认后目标会话获授权，摘要保留本次签收的未读结果直到结束收尾', async () => {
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
    jobs.ackNotification(digest.notifications, target);
    await jobs.flushPersist();
    expect(await results.readResult(n.resultId!)).toContain('交接全文');
    expect(jobs.handoffDigest()).toEqual({ text: digest.text, notifications: [] });
    jobs.endWrapUp();
    expect(jobs.handoffDigest()).toBeNull();
    expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
  } finally {
    await rec.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});

it('直接交接移交运行体，旧入口关闭不停止，完成只通知目标且按原编号续接', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-transfer-'));
  const rec = new DelegateRecorder(dir);
  try {
    const { jobs, notices, finish, ctx } = await launch(rec.ports(source));
    const received: DelegateNotification[] = [];
    const next = new DelegateJobs({ ...rec.ports(target), sessionId: target, onFinish: n => received.push(n) });
    const cid = jobs.list()[0]!.conversationId;
    jobs.beginWrapUp();
    jobs.transferDelegates(next);
    jobs.transferDelegates(next);
    expect(jobs.delegateStatus()).toBe('');
    expect(jobs.stopByToolUse('toolu_task')).toBe(false);
    expect(next.delegateStatus()).toContain(`${cid}（运行中）task`);
    expect(next.wrapping).toBe(false);
    expect(await rec.ports(source).ids.readId(cid)).toBeNull();
    expect(rec.readJobs(target)?.jobs[0]?.conversationId).toBe(cid);
    jobs.forget();
    finish('仅新会话可见');
    await expect.poll(() => received.length).toBe(1);
    expect(notices).toEqual([]);
    const n = received[0]!;
    expect(next.delegateStatus()).toContain(n.resultId);
    expect(next.delegateStatus()).not.toContain('仅新会话可见');
    next.ackNotification(n);
    await next.flushPersist(true);
    expect((await rec.ports(target).ids.readId(cid))?.sessionId).toBe('fake');
    const restored = new DelegateJobs({ sessionId: target, ...rec.ports(target), git: async () => '',
      limiter: new WorkspaceLimiter(), onFinish: n => received.push(n) });
    expect(restored.unreadResultIds(target)).toEqual([n.resultId]);
    const result = await restored.callTool('delegate_result', { result_id: n.resultId }, ctx, 'read', signal);
    expect(result.content[0].text).toContain('仅新会话可见');
    expect(restored.delegateStatus()).toBe('');
    await restored.flushPersist(true);
    expect(rec.readJobs(target)?.unreadNotifications).toBeUndefined();
    const resumed: string[] = [];
    ctx.backend.run = async o => {
      resumed.push(o.sessionId ?? '');
      return { response: '续接成功', sessionId: 'fake', stopReason: 'end_turn', toolCalls: 0 };
    };
    const sent = await restored.callTool('delegate_send', { conversation_id: cid, message: '继续' }, ctx, 'send', signal);
    expect(sent.isError).toBeUndefined();
    await expect.poll(() => received.length).toBe(2);
    expect(resumed).toEqual(['fake']);
    expect(received[1]?.conversationId).toBe(cid);
    await restored.flushPersist(true);
    restored.forget();
    next.forget();
  } finally {
    await rec.close();
    if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith('cosyee-transfer-')) throw new Error('非法临时目录');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});

it('交接后旧前台调用取消不终止原代次，新主会话可以继续追加', async () => {
  const { jobs, complete, ctx } = await launch({ persist: undefined });
  await complete('第一轮');
  let start!: () => void, finish!: (value: BackendResult) => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const waiting = new Promise<BackendResult>(resolve => { finish = resolve; });
  let backendSignal!: AbortSignal;
  const received: DelegateNotification[] = [];
  const next = new DelegateJobs({ sessionId: target, onFinish: n => received.push(n) });
  const stop = new AbortController();
  const calls: string[] = [];
  ctx.backend.run = async o => {
    calls.push(o.parentSessionId!);
    if (calls.length === 1) {
      backendSignal = o.signal;
      start();
      return waiting;
    }
    return { response: '追加完成', sessionId: 'fake', stopReason: 'end_turn', toolCalls: 0 };
  };
  const fg = jobs.callTool('delegate', { agent: 'general-purpose', prompt: '前台', description: '前台',
    run_in_background: false, no_auto_skills: true }, ctx, 'fg', stop.signal);
  await started;
  jobs.beginWrapUp();
  jobs.transferDelegates(next);
  stop.abort();
  expect((await fg).content[0].text).toContain('原委派仍在后台执行');
  expect(next.sendByToolUse('fg', '追加', 'queue')).toBe(true);
  expect(backendSignal.aborted).toBe(false);
  finish({ response: '前台完成', sessionId: 'fake', stopReason: 'end_turn', toolCalls: 0 });
  await expect.poll(() => received.length).toBe(1);
  expect(calls).toEqual([source, target]);
  expect(received[0]?.status).toBe('done');
  next.forget();
});

it('已读不随交接带入目标缓存，旧入口的迟到续接也不能启动新一轮', async () => {
  const { jobs, complete, read, ctx } = await launch({ persist: undefined });
  const n = await complete('读过的正文');
  jobs.ackNotification(n);
  await read(n);
  const stale = jobs.callTool('delegate_send', { conversation_id: n.conversationId, message: '迟到' }, ctx, 'send', signal);
  const next = new DelegateJobs({ sessionId: target });
  jobs.transferDelegates(next);
  expect((await stale).isError).toBe(true);
  expect(next.delegateStatus()).toBe('');
  expect((await next.callTool('delegate_result', { result_id: n.resultId }, ctx, 'read', signal)).isError).toBe(true);
  next.forget();
});

it.each([true, false])('接续转移通知并耐受冷重放，已签收=%s', async ack => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-transfer-'));
  const rec = new DelegateRecorder(dir);
  try {
    const { jobs, complete, ctx } = await launch(rec.ports(source));
    const n = await complete('original');
    if (ack) jobs.ackNotification(n);
    const make = (sessionId: string) => new DelegateJobs({ sessionId, ...rec.ports(sessionId) });
    const next = make(target);
    expect(() => jobs.transferDelegates(new DelegateJobs({ sessionId: target, controlled: true }))).toThrow();
    jobs.transferDelegates(next);
    expect(next.pendingNotifications()).toHaveLength(ack ? 0 : 1);
    expect(next.delegateStatus().split(n.resultId!)).toHaveLength(2);
    expect(jobs.delegateStatus()).toBe('');
    const third = '33333333-3333-4333-8333-333333333333';
    expect(await rec.ports(third).results.readResult(n.resultId!)).toBeNull();
    const last = make(third);
    next.transferDelegates(last);
    make(source).transferDelegates(make(target));
    expect(make(target).delegateStatus()).toBe('');
    const restored = make(third);
    expect(restored.delegateStatus()).toContain(n.resultId);
    const result = await restored.callTool('delegate_result', { result_id: n.resultId }, ctx, 'read', signal);
    expect(result.content[0].text).toContain('original');
    expect(restored.delegateStatus()).toBe('');
    await restored.flushPersist(true);
    expect(make(third).delegateStatus()).toBe('');
  } finally {
    await rec.close();
    if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith('cosyee-transfer-')) throw new Error('非法临时目录');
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
