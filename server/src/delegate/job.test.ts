import { expect, it, vi } from 'vitest';
import { MAX_JOBS, STEER_PREFIX } from './format.js';
import { addUsage, clearRun, collectPartialOutput, JobTable, newGen, nextItem, resetRun, statsOf } from './job.js';
import type { DelegateCtx, Job } from './jobTypes.js';

const ctx = { cwd: 'work' } as DelegateCtx;
function create(table = new JobTable(vi.fn()), id = 'a') {
  return table.create(ctx, id, '任务', `dlg_${id}`, { name: 'agent', description: '', prompt: '', source: 'builtin', omitClaudeMd: false, omitGitStatus: false }, () => 1, () => null);
}

it('任务集合独立，恢复不带上下文或进度，保留指定账号和交接信息', () => {
  const table = new JobTable(vi.fn());
  const a = create(table);
  const b = table.restore({
    toolUseId: 'b', conversationId: 'dlg_b', description: '任务', agent: 'agent', background: true,
    startedAt: 2, state: 'done', toolCalls: 3, skills: ['hello'], compactNote: 'note', requestedAccountId: 'second',
  }, false, false, 4);
  for (const k of ['skills', 'queue', 'warned', 'usagePoints', 'filesChanged', 'steered', 'toolKinds', 'inProgressTools',
    'aliasToolUseIds', 'responses', 'drainAborted', 'compactAborted', 'gen'] as const) expect(a[k]).not.toBe(b[k]);
  expect(table.find('dlg_b')).toBe(b);
  expect(b).toMatchObject({ state: 'done', ctx: null, progress: null, toolCalls: 3, skillNames: ['hello'], compactNote: 'note', gen: { requestedAccountId: 'second' } });
});

it.each([
  ['活跃前台任务', false, undefined, true, true],
  ['活跃后台任务', true, undefined, true, false],
  ['曾是前台、已转后台', true, true, true, true],
  ['已结束的前台任务', false, undefined, false, false],
] as const)('恢复时记住原来是否前台：%s', (_name, background, wasForeground, wasActive, expected) => {
  const job = new JobTable(vi.fn()).restore({
    toolUseId: 'f', conversationId: 'dlg_f', description: '任务', agent: 'agent', background, startedAt: 2,
    state: wasActive ? 'paused' : 'done', ...(wasForeground ? { wasForeground } : {}),
  }, wasActive, false, 4);
  expect(job.wasForeground).toBe(expected);
});

it('恢复换代只保留追加，不继承上一代的首条和压缩轮', () => {
  const job = create();
  job.runRoute = { backend: 'claude', accountId: 'aaaa', model: '原轮' };
  job.deliveredSteer = '已交付';
  const follow = { text: '追加', steer: true };
  job.queue = [{ text: '旧', steer: false, initial: true }, follow, { text: '内部', steer: false, compact: 'resume' }];
  resetRun(job, newGen('a', 'test', '新'), ctx, () => 5, { background: true, fromRestart: true });
  expect(job.queue).toEqual([{ text: '新', steer: false, initial: true }, follow]);
  expect(job.runRoute?.model).toBe('原轮');
  expect(job.deliveredSteer).toBe('已交付');
  resetRun(job, newGen('a', 'test', '续聊'), ctx, () => 6, { background: true });
  expect(job.runRoute).toBeUndefined();
  expect(job.deliveredSteer).toBeUndefined();
});

function dirty(job: Job) {
  job.inProgressTools.add('tool');
  job.pendingSteer = job.pendingCompact = job.compacting = job.compactRunning = true;
  job.drainPendingCancel = job.drainCancelScheduled = true;
  job.queue.push({ text: 'old', steer: true });
  job.steerTimer = setTimeout(() => {}, 1000);
}
function expectCleared(job: Job) {
  expect(job.inProgressTools.size).toBe(0);
  expect(job).toMatchObject({ pendingSteer: false, pendingCompact: false, compacting: false, compactRunning: false,
    drainPendingCancel: false, drainCancelScheduled: false, steerTimer: null });
}

it('换代重置输出、统计和队列，结束清空打断与排空标记', () => {
  const job = create();
  dirty(job);
  addUsage(job, { id: 'old', turn: 1, input: 3, read: 2, create: 1, output: 4, rate: 0 });
  Object.assign(job, { endedAt: 3, error: 'error', tail: 'old', turnText: 'old', responses: ['old'], toolCalls: 4, totalTokens: 7 });
  job.filesChanged.add('file');
  const gen = newGen('a', 'test', 'next');
  resetRun(job, gen, ctx, () => 5, { background: true, userVisible: true });
  expect(job.gen).toBe(gen);
  expect(job).toMatchObject({ state: 'running', background: true, startedAt: 5, runningSince: 5, tail: '', turnText: '',
    responses: [], toolCalls: 4, totalTokens: undefined, queue: [{ text: 'next', steer: false, initial: true, visible: true }] });
  expect(job.error).toBeUndefined();
  expect(job.endedAt).toBeUndefined();
  expect(job.filesChanged.size).toBe(0);
  expect(job.usageSum).toBeNull();
  expect(job.usagePoints.size).toBe(0);
  expectCleared(job);
  dirty(job);
  clearRun(job);
  expectCleared(job);
  expect(job.queue).toEqual([]);
});

it('淘汰最早结束者并写索引，不淘汰运行、暂停或刚新增的任务', () => {
  const index = vi.fn((job: Job): void => {
    expect(table.find(job.conversationId)).toBe(job);
  });
  const table: JobTable = new JobTable(index);
  const all = table.all;
  create(table, 'running').state = 'running';
  create(table, 'paused').state = 'paused';
  create(table, 'later').endedAt = 8;
  const oldest = create(table, 'old');
  oldest.endedAt = 1;
  for (let i = 4; i <= MAX_JOBS; i++) create(table, String(i)).endedAt = 9;
  expect(table.all).toBe(all);
  expect(all).toHaveLength(MAX_JOBS);
  expect(index).toHaveBeenCalledTimes(1);
  expect(index.mock.calls[0]![0]).toBe(oldest);
  expect(table.find('dlg_old')).toBeUndefined();
});

it('淘汰时登记索引抛错：错误照常抛出，任务表不会越来越长', () => {
  const table = new JobTable(() => { throw new Error('SQLITE_BUSY'); });
  for (let i = 0; i < MAX_JOBS; i++) create(table, String(i)).endedAt = i + 1;
  for (let i = 0; i < 3; i++) {
    expect(() => create(table, `new${i}`)).toThrow('SQLITE_BUSY');
    expect(table.all).toHaveLength(MAX_JOBS);
  }
});

it('主编号优先于别名，只保留最近 20 个不同别名', () => {
  const table = new JobTable(vi.fn());
  const a = create(table), b = create(table, '20');
  a.state = b.state = 'running';
  for (let i = 0; i <= 20; i++) table.addAlias(a, String(i));
  table.addAlias(a, '20');
  expect(a.aliasToolUseIds).toHaveLength(20);
  expect(table.runningByToolUse('0')).toBeUndefined();
  expect(table.runningByToolUse('20')).toBe(b);
  b.state = 'done';
  expect(table.runningByToolUse('20')).toBe(a);
});

it('同编号用量覆盖，输出只增不减', () => {
  const job = create();
  const point = { id: 'p', turn: 1, input: 3, read: 2, create: 1, output: 4, rate: 0 };
  addUsage(job, point);
  addUsage(job, { ...point, input: 5, output: 2 });
  expect(statsOf(job, 5)).toMatchObject({ input: 5, cacheRead: 2, cacheWrite: 1, output: 4, totalTokens: 12 });
});

it('只合并相邻 steer，部分输出去重并排除排队提示', () => {
  const job = create();
  job.queue = ['a', 'b', 'c', 'd'].map(text => ({ text, steer: text !== 'c' }));
  expect(nextItem(job)?.text).toBe(STEER_PREFIX + 'a\n\nb');
  expect(nextItem(job)?.text).toBe('c');
  expect(nextItem(job)?.text).toBe(STEER_PREFIX + 'd');
  job.lastResponse = 'abc';
  job.tail = 'bc';
  expect(collectPartialOutput(job, 'abc')).toBe('abc');
  job.tail = job.queuedNote = '等待';
  job.responses = ['first'];
  job.turnText = 'second';
  expect(collectPartialOutput(job)).toBe('first\n\n---\n\nsecond');
});
