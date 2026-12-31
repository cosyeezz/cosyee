import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { browserCallerInfo, browserCallerOf, setBrowserCallerReleaser } from '../browser/caller.js';
import type { DelegateBackend } from './backend.js';
import { accountLimiterKey, WorkspaceLimiter } from './limiter.js';
import { QuotaMemory } from './quota.js';
import type { Monitor } from '../evolve/monitor.js';
import { DelegateExecution } from './execute.js';
import { DelegateFinish } from './finish.js';
import { JobTable } from './job.js';
import { DelegateJobs } from './jobs.js';
import type { DelegateCtx, Job, Outcome } from './jobTypes.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function setup() {
  const job = new JobTable(vi.fn()).restore({
    toolUseId: 'call', conversationId: `dlg_${'a'.repeat(24)}`, taskId: `task_${'1'.repeat(32)}`, description: '任务', agent: 'agent', background: true, state: 'running', startedAt: 1,
  }, true, true, undefined);
  job.state = 'running';
  job.queue = [{ text: '追加', steer: false }];
  job.queuedForSlot = true;
  job.tail = job.queuedNote = '排队中';
  const events: string[] = [];
  const note = (name: string) => () => { events.push(name); };
  for (const key of ['cur', 'slotAbort', 'retryAbort'] as const) {
    const ctl = job[key] = new AbortController();
    ctl.signal.addEventListener('abort', () => events.push(`${key}:${job.state}`));
  }
  job.gen.resolve = vi.fn((o: Outcome) => {
    events.push(`resolve:${job.state}:${o.state}:${job.queue.length}`);
  });
  job.maxTimer = setTimeout(() => {}, 1000);
  const monitor = {
    runningFor: () => null, cancelOpen: note('cancelOpen'), jobEnd: () => events.push(`monitor:${job.state}`),
  } as unknown as Monitor;
  const host = {
    now: () => 40, prevRunWaitMs: 17, disposed: () => false, changed: note('change'),
    persistence: { schedulePersist: vi.fn(note('save')), beginClosing: vi.fn(), getId: vi.fn() },
    routing: { releaseAfterGrace: vi.fn(note('grace')) },
    drainControl: { settled: vi.fn(note('settled')) },
    notifications: { notify: vi.fn(note('notify')) },
    orphans: { prepare: () => { events.push('exclusive'); return note('snapshot'); } },
  };
  const finish = new DelegateFinish({ monitor, onJobResult: note('result') }, host);
  host.persistence.beginClosing.mockImplementation(() => events.push(`flush:${finish.isClosing}`));
  return { job, events, host, finish };
}

it.each(['paused', 'forced'] as const)('%s 旧代永久失效，恢复等待中仍可停止、检查孤儿并通知', bucket => {
  const { job, events, finish } = setup();
  finish.pauseJob(job, job.gen, bucket);
  job.state = 'resuming';
  events.length = 0;
  expect(finish.live(job, job.gen)).toBe(false);
  finish.pauseJob(job, job.gen, bucket);
  finish.endGen(job, job.gen, { state: 'done', response: '', conv: 'conv' });
  expect(events).toEqual([]);
  expect(finish.stopJob(job, 'user')).toBe(true);
  expect(job.state).toBe('stopped');
  expect(events).toEqual(expect.arrayContaining(['exclusive', 'snapshot', 'notify']));
});

it('强停后恢复等待期间静默关闭不报未送达、不重复检查孤儿', () => {
  const { job, events, finish } = setup();
  finish.pauseJob(job, job.gen, 'forced');
  job.state = 'resuming';
  events.length = 0;
  finish.beginClosing();
  expect(finish.stopJob(job, 'abort', true)).toBe(true);
  expect(finish.stopJob(job, 'abort', true)).toBe(false);
  expect(vi.mocked(job.gen.resolve).mock.calls.at(-1)![0].stats?.dropped).toBeUndefined();
  expect(events).not.toContain('exclusive');
  expect(events).not.toContain('notify');
});

function expectQueueCleared(job: Job) {
  expect(job).toMatchObject({ queuedForSlot: false, slotAbort: null, queuedNote: null, tail: '' });
  expect(job.maxTimer).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
}

it.each(['done', 'error'] as const)('%s 同步可见终态、清排队和计时，通过通知落盘后再上报', state => {
  const { job, events, finish } = setup();
  job.gen.hadCancelledOrBackgrounded = true;
  finish.endGen(job, job.gen, { state, response: 'output', conv: 'conv' });
  expectQueueCleared(job);
  expect(job.endedAt).toBe(40);
  expect(events).toEqual(['exclusive', 'cancelOpen', 'monitor:running', `resolve:${state}:${state}:0`, 'notify', 'snapshot', 'change', 'settled', 'result']);
});

it.each(['user', 'model', 'timeout'] as const)('%s 停止先通过通知保存终态再依次中断，延迟释放一次', by => {
  const { job, events, finish, host } = setup();
  const state = by === 'timeout' ? 'error' : 'stopped';
  expect(finish.stopJob(job, by)).toBe(true);
  expect(finish.stopJob(job, by)).toBe(false);
  expectQueueCleared(job);
  expect(job.error).toBe(by === 'timeout' ? '超时' : undefined);
  expect(host.routing.releaseAfterGrace).toHaveBeenCalledWith(job, 17);
  expect(events).toEqual(['exclusive', 'cancelOpen', 'monitor:running', 'snapshot', 'notify', `cur:${state}`, `slotAbort:${state}`, `retryAbort:${state}`,
    'grace', `resolve:${state}:${state}:0`, 'change', 'settled', ...(by === 'user' ? [] : ['result'])]);
});

it.each(['signal', 'abort'] as const)('%s 停止不发通知，仍立即保存终态', by => {
  const { job, events, finish, host } = setup();
  expect(finish.stopJob(job, by)).toBe(true);
  expect(host.persistence.schedulePersist.mock.calls).toEqual([[true]]);
  expect(events).not.toContain('notify');
  expect(events.indexOf('save')).toBeLessThan(events.indexOf('cur:stopped'));
});

it('缺少任务编号的旧任务结束仍保存终态', () => {
  const { job, events, finish, host } = setup();
  delete job.taskId;
  finish.endGen(job, job.gen, { state: 'done', response: 'output', conv: job.conversationId });
  expect(host.persistence.schedulePersist.mock.calls).toEqual([[true]]);
  expect(events).not.toContain('notify');
});

it('先刷盘再关闭，静默停止同一代只一次，迟到收尾不落盘、不检查、不通知', () => {
  const { job, events, finish } = setup();
  finish.beginClosing();
  finish.beginClosing();
  finish.endGen(job, job.gen, { state: 'done', response: 'late', conv: 'conv' });
  expect(finish.stopJob(job, 'timeout')).toBe(true);
  expect(finish.stopJob(job, 'abort', true)).toBe(false);
  expect(job.endedAt).toBeUndefined();
  expect(job.state).toBe('running');
  expect(events).toEqual(['flush:false', 'cancelOpen', 'monitor:running', 'cur:running', 'slotAbort:running', 'retryAbort:running', 'grace', 'resolve:running:error:0']);
  expectQueueCleared(job);
});

it.each(['paused', 'forced'] as const)('%s 暂停不通知，只有强停才延迟释放', bucket => {
  const { job, events, finish, host } = setup();
  finish.pauseJob(job, job.gen, bucket);
  finish.pauseJob(job, job.gen, bucket);
  expect(host.drainControl.settled).toHaveBeenCalledWith(job, bucket);
  expect(events).toEqual([...(bucket === 'forced' ? ['cur:paused', 'slotAbort:paused'] : []), 'retryAbort:paused',
    ...(bucket === 'forced' ? ['grace'] : []), 'resolve:paused:paused:1', 'save', 'change', 'settled']);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['申请', '激活'])('排队后%s抛错：真实启动与收尾联动，清空排队提示、标记和控制器', async mode => {
  const { job, finish } = setup();
  const release = vi.fn();
  const fail = () => { throw new Error('failed'); };
  const execution = new DelegateExecution({ getId: () => undefined, resolveIdRecord: async () => null, schedulePersist: vi.fn() }, {
    requestSlot: () => ({ acquired: null, queuedNote: () => '等待', wait: async () => mode === '申请' ? fail() : { key: 'slot', release }, activate: fail }),
    hold: () => release, selectAccount: vi.fn(),
  }, {
    now: Date.now, disposed: () => false, prevRunWaitMs: 10, maxJobMs: 50, warnAfterMs: 10, longJobMs: 20, silentJobMs: 30,
  }, {
    live: (j, g) => finish.live(j, g), closing: () => false, draining: () => false, waitDrainRelease: vi.fn(),
    loop: vi.fn(), stopJob: vi.fn(), endGen: (j, g, o) => finish.endGen(j, g, o), changed: vi.fn(), warn: vi.fn(), reportLongRun: vi.fn(),
  });
  execution.start(job, '任务', { cwd: 'work', backend: { id: 'test' } } as DelegateCtx, { background: true });
  await job.loopP;
  expect(job.state).toBe('error');
  expect(job.error).toBe('failed');
  expectQueueCleared(job);
  expect(release).toHaveBeenCalledTimes(mode === '激活' ? 1 : 0);
});

it.each(['完成', '出错', '停止', '暂停', '关闭'])('%s：运行退场归还名额、租约、计时器、浏览器登记，不重复释放', async mode => {
  const limiter = new WorkspaceLimiter(1);
  const key = accountLimiterKey('claude', 'a');
  const leases: Array<ReturnType<typeof vi.fn>> = [];
  const releaseBrowser = vi.fn();
  const cid = 'dlg_' + 'a'.repeat(24);
  let exit!: () => void;
  const hold = new Promise<void>(r => { exit = r; });
  let started!: () => void;
  const running = new Promise<void>(r => { started = r; });
  const backend: DelegateBackend = {
    id: 'claude', label: 'fake', available: () => true, models: vi.fn(),
    run: async () => {
      started();
      await hold;
      if (mode === '出错') throw new Error('fatal');
      return { sessionId: 'saved', accountId: 'a', toolCalls: 0, response: 'ok', stopReason: 'end_turn' };
    },
  };
  const cwd = process.cwd();
  const ctx: DelegateCtx = { cwd, backend, agents: { cwd, configDir: cwd, disabled: [] },
    routeDeps: { backendFor: () => backend, accountsForGroup: () => ['a'] } };
  const jobs = new DelegateJobs({
    limiter, quota: new QuotaMemory(), prevRunWaitMs: 10, git: async () => '',
    ids: { readId: async () => ({ backend: 'claude', accountId: 'a', sessionId: 'saved', agent: 'general-purpose', cwd, createdAt: 1 }), saveId: async () => {} },
    useAccount: () => {
      const release = vi.fn();
      leases.push(release);
      return { generation: 1, release };
    },
  });
  setBrowserCallerReleaser(releaseBrowser);
  try {
    const result = jobs.callTool('AgentAppend', { session_id: cid, message: '继续' }, ctx, 'call', new AbortController().signal);
    await running;
    const job = jobs['table'].all[0]!;
    const caller = browserCallerOf(job.taskId!);
    expect(browserCallerInfo(caller)).toBeTruthy();
    expect(limiter.activeCount(key)).toBe(1);
    expect(job.watchdogObservation).toBeTruthy();
    if (mode === '停止') jobs.stopByToolUse('call', job.taskId!);
    if (mode === '关闭') jobs.abortAll();
    if (mode === '暂停') {
      const drained = jobs.drain({ timeoutMs: 1 });
      await vi.advanceTimersByTimeAsync(1);
      expect((await drained).forced).toEqual([cid]);
    }
    if (['停止', '暂停', '关闭'].includes(mode)) {
      expect(limiter.activeCount(key)).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(limiter.activeCount(key)).toBe(0);
      expect(leases[0]).not.toHaveBeenCalled();
    }
    exit();
    await result;
    await job.loopP;
    if (mode === '出错') expect(job.error).toContain('fatal');
    expect(job.state, job.error).toBe(({ 完成: 'done', 出错: 'error', 停止: 'stopped', 暂停: 'paused', 关闭: 'running' })[mode]);
    expect(limiter.activeCount(key)).toBe(0);
    expect(leases.length).toBeGreaterThan(0);
    for (const release of leases) expect(release).toHaveBeenCalledOnce();
    expect(job.watchdogObservation).toBeUndefined();
    expect(job).toMatchObject({ maxTimer: null, warnTimer: null, longJobTimer: null, silentTimer: null, tailTimer: null });
    expect(releaseBrowser.mock.calls).toEqual([[caller]]);
    expect(browserCallerInfo(caller)).toBeFalsy();
  } finally {
    exit();
    jobs.abortAll();
    setBrowserCallerReleaser(null);
  }
});

it('永久删除先清通知，再静默停，最后停掉落盘', () => {
  const jobs = new DelegateJobs();
  const clear = vi.spyOn(jobs['notifications'], 'clear');
  const stop = vi.spyOn(jobs, 'abortAll');
  const dispose = vi.spyOn(jobs['persistence'], 'dispose');
  jobs.forget();
  expect(clear.mock.invocationCallOrder[0]).toBeLessThan(stop.mock.invocationCallOrder[0]!);
  expect(stop.mock.invocationCallOrder[0]).toBeLessThan(dispose.mock.invocationCallOrder[0]!);
});
