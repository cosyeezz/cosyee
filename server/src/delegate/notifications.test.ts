import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { type DelegateNotification, formatDelegateNotification, parseDelegateNotification } from '@cosyee/shared';
import { DelegateNotifications, formatMainDelegateNotification } from './notifications.js';
import type { BackendResult } from './backend.js';
import { DelegateJobs, type DelegateJobsOptions } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';
import { DelegatePersistence } from './persistence.js';
import { DelegateRecorder, type PersistedJobs } from './recordFixture.js';
import type { DelegateCommit } from './store.js';

const source = '11111111-1111-4111-8111-111111111111';
const target = '22222222-2222-4222-8222-222222222222';
const signal = new AbortController().signal;

afterEach(() => vi.restoreAllMocks());

async function launch(options: DelegateJobsOptions = {}, inject?: (n: DelegateNotification) => Promise<void>) {
  const saves: PersistedJobs[] = [];
  const notices: DelegateNotification[] = [];
  let finish!: (response: string) => void;
  let fail!: (error: Error) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const ctx: DelegateCtx = {
    cwd: '/work', agents: { cwd: '', configDir: '', disabled: [] },
    backend: {
      id: 'fake', label: 'Fake', available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: () => new Promise<BackendResult>((resolve, reject) => {
        fail = reject;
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
  const res = await jobs.callTool('AgentStart', {
    type: 'general-purpose', description: 'task', prompt: 'go',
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
    jobs.callTool('AgentResult', { result_id: n.resultId, offset }, ctx, 'toolu_read', signal);
  return { jobs, notices, saves, finish, fail, complete, read, ctx, taskId: JSON.parse(res.content[0].text).task_id };
}

it('按子会话归组，恢复尝试和待发消息不覆盖同会话旧任务的未读引用', async () => {
  const { jobs, complete } = await launch();
  const first = await complete('不复制正文');
  const list = jobs['notifications'];
  const job = jobs['table'].all[0]!;
  const next = { ...job, taskId: `task_${'a'.repeat(32)}`, state: 'running' as const, fromRestart: true, queue: [{}] };
  const other = { ...next, conversationId: `dlg_${'b'.repeat(24)}`, taskId: `task_${'c'.repeat(32)}` };
  const rows = list.delegateStatus([next, other]).split('\n');
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain(next.taskId);
  expect(rows[0]).toContain('原任务恢复尝试，待发 1 项');
  expect(rows[1]).toContain(first.resultId);
  expect(rows[1]).toContain(first.taskId);
  expect(rows[2]).toContain(other.conversationId);
});

it('任务缓存淘汰不能删除未读或待投引用，恢复时重新核对当前可读性', async () => {
  const { jobs, complete } = await launch();
  const first = await complete('不应写回上下文的正文');
  const notices = Array.from({ length: 102 }, (_, i) => ({ ...first,
    resultId: `res_${(i + 1).toString(16).padStart(32, '0')}`,
    taskId: `task_${(i + 1).toString(16).padStart(32, '0')}`,
  }));
  const list = jobs['notifications'];
  list.clear();
  list.restore({ unreadNotifications: notices.slice(0, 51), pendingNotifications: notices.slice(51) });
  const status = list.delegateStatus([], (id, conversation) => id !== notices[2]!.resultId && conversation === first.conversationId);
  expect(status.match(/result_id:/g)).toHaveLength(101);
  expect(status).toContain(notices[0]!.resultId);
  expect(status).toContain(notices[51]!.resultId);
  expect(status).not.toContain(notices[2]!.resultId);
  expect(status).not.toContain('不应写回上下文的正文');
  expect(list.delegateStatus([]).match(/result_id:/g)).toHaveLength(102);
});

it('撤销读取授权后即使已有缓存也不可读，不清未读且不再推荐引用', async () => {
  const { jobs, complete, read } = await launch({
    persist: { save: async () => {}, load: () => null, canReadResult: () => false },
    results: { readResult: async () => null },
  });
  const n = await complete('只限获准会话');
  jobs.ackNotification(n);
  expect(jobs.delegateStatus()).not.toContain(n.resultId);
  expect((await read(n)).isError).toBe(true);
  expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
});

it('正文读取期间授权被撤回，不返回已取出的正文、不推进未读位置', async () => {
  let allowed = true;
  const { jobs, complete, read } = await launch({
    persist: { save: async () => {}, load: () => null, canReadResult: () => allowed },
    results: { readResult: async () => { allowed = false; return '撤权前正文'; } },
  });
  const n = await complete('撤权前正文');
  jobs.ackNotification(n);
  expect(jobs.delegateStatus()).toContain(n.resultId);
  const result = await read(n);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('撤权前正文');
  expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
});

it('读尽后再次取正文仍复核授权，即使没有未读通知', async () => {
  let allowed = true, reads = 0;
  const { jobs, complete, read } = await launch({
    persist: { save: async () => {}, load: () => null, canReadResult: () => allowed },
    results: { readResult: async () => { if (++reads > 1) allowed = false; return '再次读取的正文'; } },
  });
  const n = await complete('再次读取的正文');
  jobs.ackNotification(n);
  expect(JSON.stringify(await read(n))).toContain('再次读取的正文');
  expect(jobs.unreadResultIds(source)).toEqual([]);
  const result = await read(n);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('再次读取的正文');
});

it('终态先于名额释放时不提前提示，不唤醒或补发', async () => {
  let release!: () => void;
  const loopP = new Promise<void>(resolve => { release = resolve; });
  const onFinish = vi.fn();
  const notifications = new DelegateNotifications({
    storeResult: () => `res_${'1'.repeat(32)}`, setHandoff: vi.fn(),
    hasPendingHandoff: () => false, schedulePersist: vi.fn(),
  }, { isClosed: () => false, onFinish });
  notifications.notify({
    taskId: `task_${'2'.repeat(32)}`, conversationId: `dlg_${'3'.repeat(24)}`, toolUseId: 'tool',
    description: '任务', agent: { name: 'implement' }, state: 'done', background: true,
    lastResponse: '', tail: '', filesChanged: new Set(), fromRestart: false, loopP,
  }, 'done', '正文');
  const n = notifications.pendingNotifications()[0]!.n;
  expect(formatMainDelegateNotification(n, true)).toBe(formatDelegateNotification(n));
  notifications.ackNotification(n);
  release();
  await loopP;
  expect(formatMainDelegateNotification(n, true)).toBe(formatDelegateNotification(n));
  expect(onFinish).toHaveBeenCalledTimes(1);
});

it('主会话仅在明确授权且本代退场后附一条提醒，签收、恢复副本不重复提醒', async () => {
  const { jobs, complete, notices } = await launch();
  const n = await complete('完整正文');
  const original = formatDelegateNotification(n);
  expect(formatMainDelegateNotification(n)).toBe(original);
  expect(formatMainDelegateNotification(n, false)).toBe(original);
  expect(formatMainDelegateNotification({ ...n }, true)).toBe(original);
  const wire = formatMainDelegateNotification(n, true);
  expect(wire.replace(' 委派已释放名额，如有可独立推进的工作，可按授权继续并行。', '')).toBe(original);
  expect(wire).not.toBe(original);
  expect(parseDelegateNotification(wire)).toEqual(parseDelegateNotification(original));
  expect(formatMainDelegateNotification(n, true)).toBe(wire);
  jobs.ackNotification(n);
  expect(formatMainDelegateNotification(n, true)).toBe(original);
  expect(notices).toHaveLength(1);
});

it.each(['done', 'error', 'stopped'] as const)('%s 首次保存终态时同批写入待投通知和正文', async state => {
  const writes: Array<{ data: PersistedJobs; commit: DelegateCommit }> = [];
  const { jobs, notices, finish, fail, taskId } = await launch({
    persist: { load: () => null, save: async (data, commit) => { writes.push({ data, commit }); } },
  });
  if (state === 'error') fail(new Error('fatal'));
  else {
    if (state === 'stopped') jobs.stopByToolUse('toolu_task', taskId);
    finish('完整正文');
  }
  await expect.poll(() => notices.length).toBe(1);
  await jobs.flushPersist();
  if (state !== 'done') expect(formatMainDelegateNotification(notices[0]!, true)).toBe(formatDelegateNotification(notices[0]!));
  const terminal = writes.filter(({ data }) => data.jobs[0]?.state === state);
  expect(terminal).toHaveLength(1);
  const { data, commit } = terminal[0]!;
  expect(data.pendingNotifications).toEqual([expect.objectContaining({ status: state, resultId: notices[0]!.resultId })]);
  expect(commit.results).toEqual([{ id: notices[0]!.resultId, conversationId: notices[0]!.conversationId, text: notices[0]!.result }]);
});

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
  expect(saves.map(s => s.unreadNotifications?.length ?? 0)).toEqual([0, 0, 1, 0]);
});

it('第一页和越界都不清未读，按返回的 offset 读到末页才清', async () => {
  const { jobs, complete, read } = await launch();
  const n = await complete('长'.repeat(25000) + '末尾');
  jobs.ackNotification(n);
  const page = (await read(n)).content[0].text;
  expect(page).not.toContain('末尾');
  expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
  expect((await read(n, 99999)).isError).toBe(true);
  expect(jobs.unreadResultIds(source)).toEqual([n.resultId]);
  const next = JSON.parse(page).offset;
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
  expect(JSON.parse((await result).content[0].text)).toMatchObject({ body: '', eof: true });
});

it('收尾确认后目标会话获授权，结束收尾不清除未读引用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-notifications-'));
  const rec = new DelegateRecorder(dir);
  try {
    const { jobs, complete } = await launch(rec.ports(source));
    jobs.beginWrapUp();
    const n = await complete('交接全文');
    const results = rec.ports(target).results;
    expect(await results.readResult(n.resultId!)).toBeNull();
    expect(jobs.pendingNotifications().map(item => item.n)).toEqual([n]);
    jobs.ackNotification([n], target);
    await jobs.flushPersist();
    expect(await results.readResult(n.resultId!)).toContain('交接全文');
    expect(jobs.pendingNotifications()).toEqual([]);
    expect(jobs.delegateStatus()).toContain(n.resultId);
    jobs.endWrapUp();
    expect(jobs.delegateStatus()).not.toContain('交接全文');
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
    const { jobs, notices, finish, ctx, taskId } = await launch(rec.ports(source));
    const received: DelegateNotification[] = [];
    const next = new DelegateJobs({ ...rec.ports(target), sessionId: target, onFinish: n => received.push(n) });
    const cid = jobs.list()[0]!.conversationId;
    jobs.beginWrapUp();
    jobs.transferDelegates(next);
    jobs.transferDelegates(next);
    expect(jobs.delegateStatus()).toBe('');
    expect(jobs.stopByToolUse('toolu_task', taskId)).toBe(false);
    expect(next.delegateStatus()).toContain(`${cid} task_id: task_`);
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
    const result = await restored.callTool('AgentResult', { result_id: n.resultId }, ctx, 'read', signal);
    expect(result.content[0].text).toContain('仅新会话可见');
    expect(restored.delegateStatus()).toBe('');
    await restored.flushPersist(true);
    expect(rec.readJobs(target)?.unreadNotifications).toBeUndefined();
    const resumed: string[] = [];
    ctx.backend.run = async o => {
      resumed.push(o.sessionId ?? '');
      return { response: '续接成功', sessionId: 'fake', stopReason: 'end_turn', toolCalls: 0 };
    };
    const sent = await restored.callTool('AgentAppend', { session_id: cid, message: '继续' }, ctx, 'send', signal);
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

it('交接后原调用信号取消不终止原代次，新主会话可以继续追加', async () => {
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
  const fg = jobs.callTool('AgentStart', { type: 'general-purpose', prompt: '检查', description: '检查' }, ctx, 'fg', stop.signal);
  await started;
  jobs.beginWrapUp();
  jobs.transferDelegates(next);
  stop.abort();
  const accepted = JSON.parse((await fg).content[0].text);
  expect(accepted.status).toBe('accepted');
  expect(next.sendByToolUse('fg', '追加', 'queue', accepted.task_id)).toBe(true);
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
  const stale = jobs.callTool('AgentAppend', { session_id: n.conversationId, message: '迟到' }, ctx, 'send', signal);
  const next = new DelegateJobs({ sessionId: target });
  jobs.transferDelegates(next);
  expect((await stale).isError).toBe(true);
  expect(next.delegateStatus()).toBe('');
  expect((await next.callTool('AgentResult', { result_id: n.resultId }, ctx, 'read', signal)).isError).toBe(true);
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
    const result = await restored.callTool('AgentResult', { result_id: n.resultId }, ctx, 'read', signal);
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
