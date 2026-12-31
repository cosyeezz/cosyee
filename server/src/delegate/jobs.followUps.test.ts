import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { BackendRunOptions, DelegateBackend } from './backend.js';
import { RESTART_RESUME_PROMPT, STEER_PREFIX } from './format.js';
import { JobTable } from './job.js';
import { DelegateJobs, type DelegateJobsOptions } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { accountLimiterKey, WorkspaceLimiter } from './limiter.js';
import { toPersistedJob } from './persistence.js';
import { QuotaMemory } from './quota.js';
import type { PersistedJob } from './record.js';
import { DelegateRecorder } from './recordFixture.js';
import { parseJobsText } from './store.js';

const cid = 'dlg_' + 'a'.repeat(24);
const sid = 'follow-ups';
const first = { text: '追加甲', steer: false, visible: true };
const second = { text: '追加乙', steer: false, visible: true };
const steers = [{ text: '插话一', steer: true, visible: true }, { text: '插话二', steer: true, visible: false }];
const saved: PersistedJob & { taskId: string } = {
  taskId: `task_${'c'.repeat(32)}`,
  conversationId: cid, toolUseId: 'task', agent: 'general-purpose', description: '任务', startedAt: 1,
  state: 'paused', background: true, prompt: '原始任务', followUps: [first, second],
};
const done = { response: '完成', sessionId: 'session', stopReason: 'end_turn', toolCalls: 0 };
const managers: DelegateJobs[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const jobs of managers.splice(0)) { jobs.abortAll(); await jobs.flushPersist(); }
  await DelegateRecorder.closeAll();
  for (const dir of dirs.splice(0)) {
    expect(path.dirname(dir)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(dir)).toMatch(/^cosyee-follow-ups-/);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function make(overrides: DelegateJobsOptions = {}, pj: PersistedJob = saved) {
  const calls: BackendRunOptions[] = [];
  const backend: DelegateBackend = {
    id: 'claude', label: 'fake', available: () => true, models: vi.fn(),
    run: async o => { calls.push(o); return done; },
  };
  const ctx: DelegateCtx = { backend, cwd: '/work', agents: { configDir: '', cwd: '/work', disabled: [] } };
  const jobs = new DelegateJobs({
    limiter: new WorkspaceLimiter(), quota: new QuotaMemory(), git: async () => '', onFinish: vi.fn(),
    resolveResumeCtx: () => ctx, persist: { load: () => ({ jobs: [pj], pendingNotifications: [] }), save: async () => {} },
    ...overrides,
  });
  managers.push(jobs);
  const wait = (state = 'done') => vi.waitFor(() => expect(jobs.list()[0]?.state).toBe(state), { interval: 5 });
  return { jobs, ctx, backend, calls, wait };
}

function blocked(o: BackendRunOptions) {
  return new Promise<typeof done>(resolve => o.signal.addEventListener('abort', () => resolve({ ...done, stopReason: 'cancelled' }), { once: true }));
}

it('恢复等待重叠：旧上下文先返回也只启动一次原始任务', async () => {
  const pending: ((ctx: DelegateCtx) => void)[] = [];
  const s = make({ resolveResumeCtx: () => new Promise<DelegateCtx>(r => pending.push(r)) });
  await vi.waitFor(() => expect(pending).toHaveLength(1), { interval: 5 });
  expect((await s.jobs.drain({ timeoutMs: 0 })).forced).toEqual([cid]);
  s.jobs.cancelDrain();
  await vi.waitFor(() => expect(pending).toHaveLength(2), { interval: 5 });
  pending[0]!(s.ctx);
  pending[1]!(s.ctx);
  await s.wait();
  expect(s.calls.map(o => o.prompt)).toEqual([expect.stringMatching(/原始任务$/), first.text, second.text]);
});

for (const timing of ['上下文前', '上下文后']) {
  it.each(['成功', '取消', '抛错'])('强停后旧代在' + timing + '迟到%s，不抢跑、不阻断恢复', async result => {
    let resume!: (ctx: DelegateCtx) => void;
    let finish!: () => void;
    let n = 0;
    const s: ReturnType<typeof make> = make({ resolveResumeCtx: () => ++n === 1 ? s.ctx : new Promise<DelegateCtx>(r => { resume = r; }) });
    s.backend.run = async o => {
      s.calls.push(o);
      if (s.calls.length === 1) return { ...done, sessionId: '' };
      if (s.calls.length > 2) return done;
      await new Promise<void>(r => { finish = r; });
      o.onSession?.('late', 'default');
      if (result === '抛错') throw new Error('late');
      return { ...done, sessionId: 'late', stopReason: result === '取消' ? 'cancelled' : 'end_turn' };
    };
    await vi.waitFor(() => expect(finish).toBeDefined(), { interval: 5 });
    await s.jobs.drain({ timeoutMs: 0 });
    s.jobs.cancelDrain();
    await vi.waitFor(() => expect(resume).toBeDefined(), { interval: 5 });
    if (timing === '上下文后') { resume(s.ctx); await Promise.resolve(); }
    finish();
    await new Promise(r => setTimeout(r, 5));
    if (timing === '上下文前') {
      expect(s.jobs.list()[0]).toMatchObject({ state: 'resuming', pending: 2 });
      expect(s.calls).toHaveLength(2);
      resume(s.ctx);
    }
    await s.wait();
    expect(s.calls.slice(2).map(o => o.prompt)).toEqual([expect.stringMatching(/原始任务$/), first.text, second.text]);
    expect(s.calls[2]?.sessionId).toBeUndefined();
    expect(s.jobs.pendingNotifications()).toHaveLength(1);
  });
}

it.each(['暂停', '停止', '超时', '迁移抛错', '静默关闭'])('追加等待迁移时%s：未交给后端的原项排在队首', async mode => {
  const visible: string[] = [];
  let finish!: () => void;
  const snapshots: PersistedJob[] = [];
  const s = make({
    ...(mode === '超时' ? { maxJobMs: 150 } : {}),
    migrate: async () => {
      await new Promise<void>(r => { finish = r; });
      if (mode === '迁移抛错') throw new Error('failed');
      return { ok: true, sessionId: 'moved' };
    },
    persist: { load: () => ({ jobs: [saved], pendingNotifications: [] }), save: async data => { snapshots.push(data.jobs[0]!); } },
    onEvents: events => { for (const e of events) if (e.type === 'user') visible.push(e.message.content[0].text); },
  });
  s.ctx.routeDeps = { backendFor: () => s.backend, accountsForGroup: () => ['b'] };
  s.backend.run = async o => { s.calls.push(o); return { ...done, accountId: 'a' }; };
  await vi.waitFor(() => expect(finish).toBeDefined(), { interval: 5 });
  if (mode === '暂停') await s.jobs.drain({ timeoutMs: 0 });
  if (mode === '停止') s.jobs.stopByToolUse('task', saved.taskId);
  if (mode === '静默关闭') s.jobs.abortAll();
  if (mode === '超时') await s.wait('error');
  finish();
  if (mode === '迁移抛错') await s.wait('error');
  await s.jobs.flushPersist();
  expect(s.calls).toHaveLength(1);
  if (mode === '暂停' || mode === '静默关闭') {
    expect(snapshots.at(-1)?.followUps).toEqual([first, second]);
    expect(s.jobs.pendingNotifications()).toEqual([]);
    expect(visible).toEqual([]);
    if (mode === '暂停') {
      s.ctx.routeDeps = undefined;
      s.jobs.cancelDrain();
      await s.wait();
      expect(s.calls.slice(2).map(o => o.prompt)).toEqual([first.text, second.text]);
      expect(visible).toEqual([first.text, second.text]);
    } else {
      const next = make({}, snapshots.at(-1)!);
      await next.wait();
      expect(next.calls.slice(1).map(o => o.prompt)).toEqual([first.text, second.text]);
    }
  } else {
    expect(s.jobs.pendingNotifications().map(p => p.n.result)).toEqual([expect.stringContaining('unsent_messages: 2')]);
    expect(s.jobs.pendingNotifications()[0]!.n.result).toContain('"追加甲" | "追加乙"');
    expect(visible).toEqual([]);
  }
});

it('beforeSend 拒绝追加，未送达仍包含取出的第一条', async () => {
  let valid = true;
  const s = make({ useAccount: () => valid ? { release: vi.fn(), generation: 1 } : null });
  s.backend.run = async o => { s.calls.push(o); valid = false; return done; };
  await s.wait('error');
  expect(s.calls).toHaveLength(1);
  expect(s.jobs.pendingNotifications()[0]!.n.result).toContain('"追加甲" | "追加乙"');
});

it('已交给后端但无会话：暂停放回，恢复不重复显示用户原文', async () => {
  const visible: string[] = [];
  const s = make({ onEvents: events => { for (const e of events) if (e.type === 'user') visible.push(e.message.content[0].text); } });
  s.backend.run = async o => {
    s.calls.push(o);
    if (s.calls.length === 1) return { ...done, sessionId: '' };
    if (s.calls.length === 2) return blocked(o);
    return done;
  };
  await vi.waitFor(() => expect(s.calls).toHaveLength(2), { interval: 5 });
  await s.jobs.drain({ timeoutMs: 0 });
  s.jobs.cancelDrain();
  await s.wait();
  expect(s.calls.slice(3).map(o => o.prompt)).toEqual([first.text, second.text]);
  expect(visible).toEqual([first.text, second.text]);
});

it('追加已交给后端再失败，未送达只列下一条', async () => {
  const s = make();
  s.backend.run = async o => {
    if (o.prompt === first.text) throw new Error('fatal');
    return done;
  };
  await s.wait('error');
  const text = s.jobs.pendingNotifications()[0]!.n.result;
  expect(text).toContain('unsent_messages: 1');
  expect(text).toContain(second.text);
  expect(text).not.toContain(first.text);
});

function disk() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-follow-ups-'));
  dirs.push(dir);
  return new DelegateRecorder(dir);
}

it.each([true, false])('终态追加的新工作在等名额时重启，先发本次指令且仅一次（已有会话=%s）', async hasSession => {
  const rec = disk();
  const limiter = new WorkspaceLimiter(1);
  const a = make({ ...rec.ports(sid), limiter });
  a.backend.run = async () => ({ ...done, sessionId: hasSession ? done.sessionId : '' });
  const old = await a.jobs.callTool('AgentStart', { type: saved.agent, prompt: saved.prompt, description: saved.description },
    a.ctx, 'task', new AbortController().signal);
  const { session_id, task_id } = JSON.parse(old.content[0].text);
  await a.wait();
  const release = limiter.tryAcquire(accountLimiterKey('claude', 'default'))!;
  const next = await a.jobs.callTool('AgentAppend', { session_id, message: '新工作原文' }, a.ctx, 'next', new AbortController().signal);
  const accepted = JSON.parse(next.content[0].text);
  expect(accepted.status).toBe('accepted');
  expect(accepted.task_id).not.toBe(task_id);
  await vi.waitFor(() => expect(a.jobs.list()[0]?.tail).toContain('排队中'), { interval: 5 });
  expect(a.jobs.sendByToolUse('task', first.text, 'queue', accepted.task_id)).toBe(true);
  await a.jobs.flushPersist(true);
  a.jobs.abortAll();
  release();

  // 等恢复上下文时再次重启：中间的 resuming 快照也必须保留原指令。
  const b = make({ ...rec.ports(sid), resolveResumeCtx: () => new Promise(() => {}) });
  expect(rec.readJobs(sid)?.jobs[0]).toMatchObject({ state: 'resuming', taskId: accepted.task_id });
  b.jobs.abortAll();
  const visible: string[] = [];
  const c = make({ ...rec.ports(sid), onEvents: events => {
    for (const e of events) if (e.type === 'user') visible.push(e.message.content[0].text);
  } });
  c.backend.run = async o => {
    c.calls.push(o);
    o.onSession?.(done.sessionId, 'default');
    return blocked(o);
  };
  await vi.waitFor(() => expect(c.calls).toHaveLength(1), { interval: 5 });
  expect(c.calls[0]!.sessionId).toBe(hasSession ? done.sessionId : undefined);
  expect(c.calls[0]!.prompt).toMatch(/新工作原文$/);
  expect(visible).toEqual(['新工作原文']);
  expect(rec.readJobs(sid)?.jobs[0]?.followUps).toEqual([first]);
  c.jobs.abortAll();

  const d = make({ ...rec.ports(sid) });
  await d.wait();
  expect(d.calls.map(o => o.prompt)).toEqual([RESTART_RESUME_PROMPT, first.text]);
  expect(d.jobs.pendingNotifications().map(p => p.n.taskId)).toEqual([task_id, accepted.task_id]);
});

it('真实落盘重启，分别在暂停、发送一条后读盘，静默关闭不重发已取出的追加', async () => {
  const rec = disk();
  const a = make({ ...rec.ports(sid) });
  let report!: ReturnType<DelegateJobs['drain']>;
  a.backend.run = async o => {
    o.onSession?.('session', 'default');
    a.jobs.sendByToolUse('task', first.text, 'queue', o.taskId!);
    a.jobs.sendByToolUse('task', second.text, 'queue', o.taskId!);
    report = a.jobs.drain({ timeoutMs: 1000 });
    return done;
  };
  await a.jobs.callTool('AgentStart', { type: saved.agent, prompt: saved.prompt, description: saved.description }, a.ctx, 'task', new AbortController().signal);
  await a.jobs['table'].all[0]!.gen.done;
  expect((await report).paused).toHaveLength(1);
  expect(a.jobs.list()[0]).toMatchObject({ pending: 2, state: 'paused' });
  expect(rec.readJobs(sid)?.jobs[0]?.followUps).toEqual([first, second]);
  a.jobs.abortAll();
  const b = make({ ...rec.ports(sid), persistDebounceMs: 60000 });
  b.backend.run = async o => {
    b.calls.push(o);
    return b.calls.length === 1 ? done : blocked(o);
  };
  await vi.waitFor(() => expect(b.calls).toHaveLength(2), { interval: 5 });
  expect(b.calls.map(o => o.prompt)).toEqual([RESTART_RESUME_PROMPT, first.text]);
  // 不手动刷盘：取出追加时必须主动写盘。
  await vi.waitFor(() => expect(rec.readJobs(sid)?.jobs[0]?.followUps).toEqual([second]), { interval: 5 });
  b.jobs.abortAll();
  await b.jobs.flushPersist();
  expect(b.jobs.pendingNotifications()).toEqual([]);
  const c = make({ ...rec.ports(sid) });
  await c.wait();
  expect(c.calls.map(o => o.prompt)).toEqual([RESTART_RESUME_PROMPT, second.text]);
  await c.jobs.flushPersist();
  expect(rec.readJobs(sid)?.jobs[0]?.followUps).toBeUndefined();
});

it('无会话先重跑原任务，连续两次排空后首条不重复，合并相邻插话且按原标记显示', async () => {
  const visible: string[] = [];
  const s = make({ onEvents: events => {
    for (const e of events) if (e.type === 'user') visible.push(e.message.content[0].text);
  } }, { ...saved, followUps: [...steers, first, second] });
  const reports: ReturnType<DelegateJobs['drain']>[] = [];
  s.backend.run = async o => {
    s.calls.push(o);
    if (s.calls.length <= 2) reports.push(s.jobs.drain({ timeoutMs: 1000 }));
    return done;
  };
  for (let i = 0; i < 2; i++) {
    await s.wait('paused');
    expect((await reports[i]!).paused).toEqual([cid]);
    expect(s.jobs.list()[0]?.pending).toBe(4);
    s.jobs.cancelDrain();
  }
  await s.wait();
  expect(s.calls[0]?.prompt).toContain(saved.prompt);
  expect(s.calls[0]?.sessionId).toBeUndefined();
  expect(s.calls.slice(1).map(o => o.prompt)).toEqual([RESTART_RESUME_PROMPT, RESTART_RESUME_PROMPT, STEER_PREFIX + '插话一\n\n插话二', first.text, second.text]);
  expect(visible).toEqual(['插话一', first.text, second.text]);
});

it('等读记录与上下文期间分别追加，按启动时队列而非旧快照发送', async () => {
  let resume!: (ctx: DelegateCtx) => void;
  const s = make({ resolveResumeCtx: () => new Promise<DelegateCtx>(r => { resume = r; }) });
  expect(s.jobs.sendByToolUse('task', '读记录时', 'queue', saved.taskId)).toBe(true);
  await vi.waitFor(() => expect(resume).toBeDefined(), { interval: 5 });
  const out = await s.jobs.callTool('AgentAppend', { session_id: cid, task_id: saved.taskId, message: '等上下文时', mode: 'queue' }, s.ctx, 'send', new AbortController().signal);
  expect(out.isError).toBeUndefined();
  resume(s.ctx);
  await s.wait();
  expect(s.calls.slice(1).map(o => o.prompt)).toEqual([first.text, second.text, '读记录时', '等上下文时']);
});

it.each(['直接中断', '等待后中断', '停止', '出错'])('%s：未送达只列一次，清空后不再发送', async mode => {
  const s = make(mode === '直接中断' ? { resolveResumeCtx: undefined } : mode === '等待后中断' ? { resolveResumeCtx: () => null } : {});
  if (mode === '等待后中断') expect(s.jobs.sendByToolUse('task', '新追加', 'queue', saved.taskId)).toBe(true);
  s.backend.run = async o => {
    s.calls.push(o);
    if (mode === '停止') return blocked(o);
    throw new Error('fatal');
  };
  if (mode === '停止') {
    await vi.waitFor(() => expect(s.calls).toHaveLength(1), { interval: 5 });
    expect(s.jobs.stopByToolUse('task', saved.taskId)).toBe(true);
  }
  await s.wait(mode === '停止' ? 'stopped' : 'error');
  const notices = s.jobs.pendingNotifications();
  expect(notices).toHaveLength(1);
  const text = notices[0]!.n.result;
  expect(text.match(/unsent_messages:/g)).toHaveLength(1);
  expect(text).toContain(mode === '等待后中断' ? '"追加甲" | "追加乙" | "新追加"' : '"追加甲" | "追加乙"');
  expect(text.match(/追加甲|追加乙/g)).toHaveLength(2);
  expect(s.jobs.list()[0]?.pending).toBe(0);
  expect(s.calls).toHaveLength(mode.endsWith('中断') ? 0 : 1);
});

it('任务恢复等待中被用户停止，通知交还全部追加', async () => {
  const s = make({}, saved);
  expect(s.jobs.stopByToolUse('task', saved.taskId)).toBe(true);
  await s.jobs.flushPersist();
  expect(s.calls).toHaveLength(0);
  expect(s.jobs.pendingNotifications().map(p => p.n.result)).toEqual([expect.stringContaining('"追加甲" | "追加乙"')]);
});

it('远端只首轮接回，后续追加照常续接', async () => {
  const s = make({ getPendingRemoteTask: () => ({ peer: 'peer', sessionId: 'session' }),
    ids: { readId: async () => ({ backend: 'remote', sessionId: 'session', accountId: 'peer', agent: 'implement', cwd: '/work', createdAt: 1 }), saveId: async () => {} },
  }, { ...saved, agent: 'implement' });
  const remote = { ...s.backend, id: 'remote' };
  s.ctx.backendFor = id => id === 'remote' ? remote : null;
  await s.wait();
  expect(s.calls.map(o => !!o.attach)).toEqual([true, false, false]);
  expect(s.calls.slice(1).map(o => o.prompt)).toEqual([first.text, second.text]);
});

it.each(['迁移失败兜底', '跨类型回退', '迁移兜底已建新会话'])('%s：按暂停时会话决定是否放回本轮原始插话', async mode => {
  const migrate = vi.fn(async () => ({ ok: false as const, reason: '源文件不存在' }));
  const cross = mode === '跨类型回退';
  const established = mode === '迁移兜底已建新会话';
  const snapshots: PersistedJob[] = [];
  const s = make({ migrate, persist: {
    load: () => ({ jobs: [{ ...saved, followUps: [...steers, first] }], pendingNotifications: [] }),
    save: async data => { snapshots.push(data.jobs[0]!); },
  } });
  let report!: ReturnType<DelegateJobs['drain']>;
  const pause = async (o: BackendRunOptions) => {
    if (established) o.onSession?.('new', 'b');
    report = s.jobs.drain({ timeoutMs: 0 });
    return blocked(o);
  };
  const fallback = vi.fn(pause);
  s.ctx.fallbackRoute = () => ({ backend: { ...s.backend, id: 'agy', run: fallback }, accountId: 'b', defaults: { model: null, effort: null } });
  s.ctx.routeDeps = { backendFor: () => s.backend, accountsForGroup: () => ['b'] };
  s.backend.run = async o => {
    s.calls.push(o);
    if (s.calls.length === 1) {
      // 有工具调用但无正文、无会话时，下一轮仍可走新会话的跨类型回退。
      return cross ? { ...done, response: '', sessionId: '', toolCalls: 1 } : { ...done, accountId: 'a' };
    }
    if (cross) throw new Error('failed to start');
    return pause(o);
  };
  await s.wait('paused');
  expect((await report).forced).toEqual([cid]);
  expect(migrate).toHaveBeenCalledTimes(cross ? 0 : 1);
  expect(fallback).toHaveBeenCalledTimes(cross ? 1 : 0);
  expect((cross ? fallback.mock.calls[0]![0] : s.calls[1]!).prompt).toContain(STEER_PREFIX + '插话一\n\n插话二');
  expect(snapshots.at(-1)?.followUps).toEqual(established ? [first] : [...steers, first]);
  s.calls.length = 0;
  s.backend.run = async o => { s.calls.push(o); return { ...done, accountId: 'b' }; };
  s.jobs.cancelDrain();
  await s.wait();
  expect(s.calls[0]?.prompt).toContain(established ? RESTART_RESUME_PROMPT : saved.prompt);
  expect(s.calls.slice(1).map(o => o.prompt)).toEqual(established ? [first.text] : [STEER_PREFIX + '插话一\n\n插话二', first.text]);
});

it('启动和压缩条目不落盘；旧记录、坏字段及坏项不影响其他消息', () => {
  const job = new JobTable(vi.fn()).restore(saved, true, true, undefined);
  job.queue.unshift({ text: '启动', steer: false, initial: true }, { text: '交接', steer: false, compact: 'handoff' }, { text: '续接', steer: false, compact: 'resume' });
  for (const state of ['running', 'paused', 'resuming', 'error', 'done', 'stopped'] as const) {
    job.state = state;
    expect(toPersistedJob(job).followUps).toEqual(['running', 'paused', 'resuming'].includes(state) ? [first, second] : undefined);
  }
  const parse = (followUps?: unknown) => parseJobsText(JSON.stringify({ jobs: [{ ...saved, followUps }] }))!.jobs[0]!;
  expect(parse().followUps).toBeUndefined();
  expect(parse('bad').followUps).toBeUndefined();
  expect(parse([null, first, { text: 1, steer: false }, { text: 'bad', steer: 1 }, { ...first, visible: 1 }, ...steers, { text: 'ok', steer: false }]).followUps)
    .toEqual([first, ...steers, { text: 'ok', steer: false }]);
});

it.each([false, true])('源会话已收到追加后换号迁移失败，重试中冷重建（已登记新会话=%s）', async established => {
  const rec = disk();
  const visible: string[] = [];
  const onEvents: NonNullable<DelegateJobsOptions['onEvents']> = events => {
    for (const e of events) if (e.type === 'user') visible.push(e.message.content[0].text);
  };
  const migrate = vi.fn(async () => ({ ok: false as const, reason: '源文件不存在' }));
  const a = make({ ...rec.ports(sid), migrate, onEvents });
  a.ctx.routeDeps = { backendFor: () => a.backend, accountsForGroup: () => ['a', 'b'] };
  a.backend.run = async o => {
    a.calls.push(o);
    if (a.calls.length === 1) {
      o.onSession?.('source', 'a');
      a.jobs.sendByToolUse('task', first.text, 'queue', o.taskId!);
      a.jobs.sendByToolUse('task', second.text, 'queue', o.taskId!);
      return { ...done, sessionId: 'source', accountId: 'a' };
    }
    if (a.calls.length === 2) throw new Error('insufficient_quota');
    if (established) o.onSession?.('new', 'b');
    return blocked(o);
  };
  await a.jobs.callTool('AgentStart', { type: saved.agent, prompt: saved.prompt, description: saved.description },
    a.ctx, 'task', new AbortController().signal);
  await vi.waitFor(() => expect(a.calls).toHaveLength(3), { interval: 5 });
  expect(a.calls[1]).toMatchObject({ sessionId: 'source', prompt: first.text });
  expect(migrate).toHaveBeenCalledTimes(1);
  expect(a.calls[2]!.sessionId).toBeUndefined();
  expect(visible).toEqual([first.text]);
  await a.jobs.flushPersist(true);
  a.jobs.abortAll();

  const b = make({ ...rec.ports(sid), onEvents });
  await b.wait();
  expect.soft(b.calls.map(o => o.prompt)).toEqual(established
    ? [RESTART_RESUME_PROMPT, second.text]
    : [expect.stringMatching(/原始任务$/), first.text, second.text]);
  expect(b.calls[0]!.sessionId).toBe(established ? 'new' : undefined);
  expect(visible).toEqual([first.text, second.text]);
});
