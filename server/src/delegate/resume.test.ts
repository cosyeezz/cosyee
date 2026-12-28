import { afterEach, expect, it, vi } from 'vitest';
import type { DelegateExecution } from './execute.js';
import { RESTART_ERROR, RESTART_RESUME_PROMPT, RESTART_SKILL_ERROR } from './format.js';
import { JobTable } from './job.js';
import type { DelegateJobsOptions } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import type { DelegateIdRecord, PersistedJob } from './record.js';
import { DelegateResume } from './resume.js';
import * as skills from './skillInject.js';

afterEach(() => { vi.restoreAllMocks(); });

function setup() {
  const table = new JobTable(vi.fn());
  const events: string[] = [];
  const note = (s: string) => () => { events.push(s); };
  const pj: PersistedJob = {
    conversationId: 'conv', toolUseId: 'call', description: '任务', agent: '', background: false,
    state: 'paused', startedAt: 1, prompt: '原任务', cwd: 'work',
    route: { backend: 'claude', group: 'claude', model: null, effort: null },
  };
  const ctx = {
    cwd: 'parent', agents: { configDir: 'conf', disabled: [] }, backend: { id: 'claude' },
    route: () => ({ backend: { id: 'claude' }, route: { group: 'claude' } }),
  } as unknown as DelegateCtx;
  const rec: DelegateIdRecord = { agent: '', backend: 'claude', cwd: 'work', createdAt: 1, sessionId: 'saved', accountId: 'a' };
  const options: DelegateJobsOptions = { resolveResumeCtx: vi.fn(() => { events.push('ctx'); return ctx; }) };
  const drainControl = { active: false, settled: vi.fn(note('settled')) };
  const start = vi.fn<DelegateExecution['start']>(job => { events.push('start'); return job.gen; });
  const closed = vi.fn(() => false);
  const restartInterrupted = vi.fn(note('interrupt'));
  const persistence = {
    owns: vi.fn(() => true),
    load: () => ({ jobs: [pj], pendingNotifications: [] }),
    resolveIdRecord: vi.fn(async (): Promise<DelegateIdRecord | null> => { events.push('id'); return rec; }),
    schedulePersist: vi.fn(() => { events.push('save:' + table.all.map(j => j.state).join(',')); }),
  };
  const resume = new DelegateResume(options, {
    now: () => 5, closed, live: () => true, changed: note('change'), mkProgress: () => null,
    table, persistence, drainControl, notifications: { restore: note('restore'), restartInterrupted }, execution: { start },
  });
  return { resume, table, events, pj, ctx, rec, options, drainControl, closed, start, restartInterrupted, persistence };
}

it.each([true, false])('启动半途抛错只中断本任务，接回=%s', async remote => {
  const s = setup();
  if (remote) s.options.getPendingRemoteTask = () => ({ peer: 'peer', sessionId: 'S' });
  s.start.mockImplementationOnce(job => { job.state = 'running'; throw new Error('startup'); });
  for (const id of ['one', 'two']) s.table.restore({ ...s.pj, conversationId: id }, false, false, undefined);
  s.resume.resumePaused();
  await Promise.resolve();
  await Promise.resolve();
  expect(s.start).toHaveBeenCalledTimes(2);
  expect(s.table.all[0]).toMatchObject({ state: 'error', error: 'startup', endedAt: 5 });
  expect(s.restartInterrupted).toHaveBeenCalledOnce();
});

it('恢复等待上下文时不启动，首次保存前已还原原轮实际路线', async () => {
  const s = setup();
  s.pj.runRoute = { backend: 'claude', accountId: 'aaaa', model: '实际模型' };
  s.resume.restore();
  expect(s.table.all[0]?.runRoute).toEqual(s.pj.runRoute);
  await Promise.resolve();
  expect(s.start).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(s.start).toHaveBeenCalledOnce();
  expect(s.table.all).toHaveLength(1);
});

it('取消排空先全部置为恢复中，合并一次落盘和推送，再按原次序读记录、续跑', async () => {
  const s = setup();
  for (const id of ['one', 'two']) s.table.restore({ ...s.pj, conversationId: id }, false, false, undefined);
  s.resume.resumePaused();
  expect(s.events).toEqual(['save:resuming,resuming', 'change', 'id', 'id']);
  await Promise.resolve();
  await Promise.resolve();
  expect(s.start.mock.calls.map(([job, message]) => [job.conversationId, message])).toEqual([
    ['one', RESTART_RESUME_PROMPT], ['two', RESTART_RESUME_PROMPT],
  ]);
});

it.each(['id', 'ctx'])('旧恢复等待 %s 返回时不能替新恢复结算排空', async stage => {
  const s = setup();
  s.resume.restore();
  if (stage === 'ctx') await Promise.resolve();
  let release!: (rec: DelegateIdRecord) => void;
  s.persistence.resolveIdRecord.mockImplementationOnce(() => new Promise(r => { release = r; }));
  s.table.all[0]!.state = 'paused';
  s.resume.resumePaused();
  s.drainControl.active = true;
  s.events.length = 0;
  await Promise.resolve();
  expect(s.events).toEqual([]);
  release(s.rec);
  await Promise.resolve();
  expect(s.drainControl.settled).toHaveBeenCalledTimes(1);
  expect(s.start).not.toHaveBeenCalled();
});

for (const stage of ['id', 'ctx']) {
  it.each(['关闭或删除', '状态变化', '重新排空'])('等待' + stage + '后复查%s', async mode => {
    const s = setup();
    s.resume.restore();
    if (stage === 'ctx') await Promise.resolve();
    const job = s.table.all[0]!;
    expect(s.events.at(-1)).toBe(stage);
    if (mode === '关闭或删除') s.closed.mockReturnValue(true);
    if (mode === '状态变化') job.state = 'stopped';
    if (mode === '重新排空') s.drainControl.active = true;
    await Promise.resolve();
    await Promise.resolve();
    expect(s.start).not.toHaveBeenCalled();
    expect(s.restartInterrupted).not.toHaveBeenCalled();
    const checks = stage === 'id' ? ['id'] : ['id', 'ctx'];
    expect(s.events).toEqual(['restore', 'save:resuming', 'change', ...checks, ...(mode === '重新排空' ? ['save:paused', 'change', 'settled'] : [])]);
  });
}

it.each(['远端无信箱记录', '缺任务', '分组变化', '账号变化', '后端变化', '技能未授权'])('%s 只中断一次，不重派或换号', async mode => {
  const s = setup();
  if (mode === '远端无信箱记录') s.rec.backend = 'remote';
  if (mode === '缺任务' || mode === '技能未授权') delete s.rec.sessionId;
  if (mode === '缺任务') s.pj.prompt = ' ';
  if (mode.endsWith('变化')) s.pj.requestedAccountId = 'a';
  if (mode === '分组变化') s.pj.route!.group = 'api';
  if (mode === '账号变化') s.rec.accountId = 'b';
  if (mode === '后端变化') s.rec.backend = 'codex';
  if (mode === '技能未授权') {
    s.pj.skills = ['skill'];
    s.options.authorizeSkill = vi.fn(() => { throw new Error('private-path'); });
  }
  s.resume.restore();
  await Promise.resolve();
  await Promise.resolve();
  expect(s.start).not.toHaveBeenCalled();
  expect(s.events.slice(-3)).toEqual(['interrupt', 'save:error', 'change']);
  expect(s.restartInterrupted).toHaveBeenCalledOnce();
  expect(s.table.all[0]).toMatchObject({ state: 'error', endedAt: 5, error: mode === '技能未授权' ? RESTART_SKILL_ERROR : RESTART_ERROR });
  if (mode === '技能未授权') {
    expect(s.options.authorizeSkill).toHaveBeenCalledWith('skill', 'work');
    expect(s.restartInterrupted).toHaveBeenCalledWith(s.pj, true, RESTART_SKILL_ERROR);
  }
});

it('有信箱记录只接回远端一次，补齐离线机器', async () => {
  const s = setup();
  s.rec.backend = 'remote';
  s.options.getPendingRemoteTask = () => ({ peer: 'peer', sessionId: 'saved' });
  s.resume.restore();
  await Promise.resolve();
  await Promise.resolve();
  expect(s.start).toHaveBeenCalledOnce();
  expect(s.start).toHaveBeenCalledWith(expect.objectContaining({ agent: expect.objectContaining({ remote: { machine: 'peer' } }) }),
    '原任务', s.ctx, expect.objectContaining({ attach: true, fromRestart: true, wasForeground: true, initialState: 'running' }));
});

it('即使有原提示也不恢复无归属快照', async () => {
  const s = setup();
  s.persistence.owns.mockReturnValue(false);
  s.resume.restore();
  expect(s.table.all).toHaveLength(0);
  expect(s.start).not.toHaveBeenCalled();
});

it('已有归属但未建后端会话时重新授权读取技能，不用旧正文，按原提示跑', async () => {
  const s = setup();
  s.pj.skills = ['skill'];
  delete s.rec.sessionId;
  s.options.authorizeSkill = vi.fn(() => 'new');
  vi.spyOn(skills, 'resolveDelegateSkills').mockImplementation(([name], o) => ({
    skills: [{ name: name!, dir: 'dir', body: '新正文', capabilityVersion: o.authorize?.(name!, o.cwd) }], unknown: [],
  }));
  const job = s.table.restore(s.pj, false, false, undefined);
  job.skills = [{ name: 'skill', dir: 'old', body: '旧正文' }];
  s.resume.resumePaused();
  await Promise.resolve();
  await Promise.resolve();
  expect(s.options.authorizeSkill).toHaveBeenCalledWith('skill', 'work');
  expect(job.skills).toEqual([{ name: 'skill', dir: 'dir', body: '新正文', capabilityVersion: 'new' }]);
  expect(s.start).toHaveBeenCalledWith(job, '原任务', s.ctx, expect.objectContaining({ initialState: 'resuming' }));
});
