import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scheduler } from '../scheduler/index.js';
import { DelegateExecution } from './execute.js';
import { clearRun, JobTable, newGen } from './job.js';
import type { DelegateCtx, Gen, Job } from './jobTypes.js';
import type { AcquiredSlot } from './limiter.js';
import type { DelegateRouting } from './routing.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const jobs: Job[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const job of jobs.splice(0)) clearRun(job);
  vi.useRealTimers();
});

function setup(queue = false) {
  const job = new JobTable(vi.fn()).restore({
    toolUseId: 'call', conversationId: 'conv', description: '任务', agent: 'agent', background: true, state: 'done', startedAt: 1,
  }, false, false, 2);
  jobs.push(job);
  const ctx = { cwd: 'work', backend: { id: 'test' } } as DelegateCtx;
  const route = { backend: ctx.backend, accountId: 'chosen', defaults: { model: null, effort: null } };
  const events: string[] = [];
  const state = { closing: false, draining: false };
  const slot = { key: 'slot', release: vi.fn() };
  const waiting = deferred<AcquiredSlot | null>();
  const requestSlot = vi.fn<DelegateRouting['requestSlot']>(() => {
    events.push('slot');
    return {
      acquired: queue ? null : slot,
      wait(signal, changed) {
        changed('等待');
        signal.addEventListener('abort', () => waiting.resolve(null), { once: true });
        return waiting.promise;
      },
    };
  });
  const routing = {
    newBinding: () => ({ backend: ctx.backend, group: undefined, accountId: route.accountId }),
    requestSlot,
    hold: vi.fn((_job: Job, acquired: AcquiredSlot) => acquired.release),
    selectAccount: vi.fn<DelegateRouting['selectAccount']>(() => ({ error: '已失效' })),
  };
  const persistence = {
    owns: vi.fn(() => true),
    getId: () => undefined,
    resolveIdRecord: vi.fn(async () => null),
    schedulePersist: vi.fn(() => { events.push('save'); }),
  };
  const host = {
    closing: () => state.closing,
    draining: () => state.draining,
    live: (j: Job, gen: Gen) => !state.closing && j.gen === gen && j.state === 'running',
    waitDrainRelease: vi.fn(async () => false),
    stopJob: vi.fn((j: Job) => j.slotAbort?.abort()),
    endGen: vi.fn(),
    loop: vi.fn(async () => {}),
    warn: vi.fn(),
    reportLongRun: vi.fn(),
    changed: vi.fn(() => { events.push('change'); }),
  };
  const execution = new DelegateExecution(persistence, routing, {
    now: Date.now, disposed: () => false, onEvents: rows => { events.push(String(rows[0]?.subtype)); },
    prevRunWaitMs: 10, maxJobMs: 100, warnAfterMs: 20, longJobMs: 30, silentJobMs: 40,
  }, host);
  const start = (requestedAccountId?: string) => execution.start(job, '任务', ctx, { background: true, routed: route, requestedAccountId });
  const attach = () => execution.start(job, '任务', ctx, { background: true, routed: route, attach: true });
  return { job, ctx, route, start, attach, host, state, routing, persistence, events, slot, waiting };
}

it('同步发路线事件，早于排队，启动只落盘和推送一次', async () => {
  const s = setup();
  const prev = s.job.loopP;
  s.start();
  expect(s.events).toEqual(['cosyee_delegate_route', 'save', 'change']);
  expect(s.job.loopP).not.toBe(prev);
  await s.job.loopP;
  expect(s.events).toEqual(['cosyee_delegate_route', 'save', 'change', 'slot']);
  expect(s.slot.release).toHaveBeenCalledTimes(1);
});

it('本地绑定申请名额不采用代理上的远端标记', async () => {
  const s = setup();
  s.job.agent = { ...s.job.agent, remote: { machine: 'peer' } };
  s.start();
  await s.job.loopP;
  expect(s.routing.requestSlot.mock.calls[0]![3]).toBeUndefined();
  expect(s.slot.release).toHaveBeenCalledOnce();
});

it('上一代不退出，等到上限后继续', async () => {
  const s = setup();
  s.job.loopP = new Promise(() => {});
  s.start();
  await vi.advanceTimersByTimeAsync(9);
  expect(s.host.loop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(s.host.loop).toHaveBeenCalledTimes(1);
});

it('浏览器清理不设上限，等待中换代后不再读记录或启动', async () => {
  const s = setup();
  const browser = deferred<void>();
  s.job.browserRelease = browser.promise;
  s.start();
  await vi.advanceTimersByTimeAsync(500);
  expect(s.persistence.resolveIdRecord).not.toHaveBeenCalled();
  s.job.gen = newGen();
  browser.resolve();
  await s.job.loopP;
  expect(s.persistence.resolveIdRecord).not.toHaveBeenCalled();
  expect(s.host.loop).not.toHaveBeenCalled();
});

it.each(['换代', '排空'])('排队拿到名额后发现%s，立即归还一次', async reason => {
  const s = setup(true);
  s.start();
  await vi.advanceTimersByTimeAsync(0);
  if (reason === '换代') s.job.gen = newGen();
  else s.state.draining = true;
  s.waiting.resolve(s.slot);
  await s.job.loopP;
  expect(s.slot.release).toHaveBeenCalledTimes(1);
  expect(s.routing.hold).not.toHaveBeenCalled();
  expect(s.host.loop).not.toHaveBeenCalled();
  if (reason === '排空') expect(s.host.waitDrainRelease).toHaveBeenCalledTimes(1);
});

it('排队期间归属失效，拿到名额后归还，不启动后端', async () => {
  const s = setup(true);
  s.start();
  await vi.advanceTimersByTimeAsync(0);
  s.persistence.owns.mockReturnValue(false);
  s.waiting.resolve(s.slot);
  await s.job.loopP;
  expect(s.slot.release).toHaveBeenCalledTimes(1);
  expect(s.host.loop).not.toHaveBeenCalled();
});

it('排队超时停止，不占用运行名额', async () => {
  const s = setup(true);
  s.start();
  await vi.advanceTimersByTimeAsync(99);
  expect(s.job.tail).toBe('等待');
  expect(s.host.stopJob).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await s.job.loopP;
  expect(s.host.stopJob).toHaveBeenCalledWith(s.job, 'timeout');
  expect(s.host.loop).not.toHaveBeenCalled();
  expect(s.slot.release).not.toHaveBeenCalled();
});

it('运行上限单独计时，排队提示被替换时保留新的文字', async () => {
  const s = setup(true);
  s.start();
  await vi.advanceTimersByTimeAsync(80);
  s.job.tail = '更新';
  s.waiting.resolve(s.slot);
  await vi.advanceTimersByTimeAsync(99);
  expect(s.job.tail).toBe('更新');
  expect(s.host.stopJob).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(s.host.stopJob).toHaveBeenCalledWith(s.job, 'timeout');
});

it('激活名额同步触发换代后不安装计时器或进入旧循环', async () => {
  const s = setup();
  s.routing.requestSlot.mockReturnValueOnce({
    acquired: s.slot, wait: vi.fn(), activate: () => { s.job.gen = newGen(); },
  });
  s.start();
  await s.job.loopP;
  expect(s.slot.release).toHaveBeenCalledOnce();
  expect(s.host.loop).not.toHaveBeenCalled();
  expect(s.job.maxTimer).toBeNull();
});

it('指定账号按派发路线复查，失败按出错结束并归还一次', async () => {
  const s = setup(true);
  const gen = s.start('chosen');
  s.ctx.route = () => null;
  s.waiting.resolve(s.slot);
  await s.job.loopP;
  expect(s.job.tail).toBe('');
  expect(s.routing.selectAccount).toHaveBeenCalledWith(s.ctx, s.job.agent, s.route, 'chosen');
  expect(s.host.loop).not.toHaveBeenCalled();
  expect(s.host.endGen).toHaveBeenCalledWith(s.job, gen, expect.objectContaining({ state: 'error', error: 'account_id=chosen：已失效' }));
  expect(s.slot.release).toHaveBeenCalledTimes(1);
});

it.each(['正常', '关闭', '旧代'])('读会话记录抛错：%s时只处理当前代，不停在运行中', async mode => {
  const s = setup();
  s.persistence.resolveIdRecord.mockImplementation(async () => {
    s.state.closing = mode === '关闭';
    if (mode === '旧代') s.job.gen = newGen();
    throw new Error('SQLITE_BUSY');
  });
  const gen = s.start();
  await s.job.loopP;
  if (mode === '正常') expect(s.host.endGen).toHaveBeenCalledWith(s.job, gen, expect.objectContaining({ state: 'error', error: 'SQLITE_BUSY' }));
  else expect(s.host.endGen).not.toHaveBeenCalled();
  expect(s.host.stopJob).toHaveBeenCalledTimes(mode === '关闭' ? 1 : 0);
  expect(s.routing.requestSlot).not.toHaveBeenCalled();
  expect(s.host.loop).not.toHaveBeenCalled();
});

it.each(['正常', '关闭', '旧代'])('循环抛错：%s时只处理当前代并归还一次', async mode => {
  const s = setup();
  s.host.loop.mockImplementation(async () => {
    s.state.closing = mode !== '正常';
    if (mode === '旧代') s.job.gen = newGen();
    throw new Error('失败');
  });
  const gen = s.start();
  await s.job.loopP;
  if (mode === '正常') expect(s.host.endGen).toHaveBeenCalledWith(s.job, gen, expect.objectContaining({ state: 'error', error: '失败' }));
  else expect(s.host.endGen).not.toHaveBeenCalled();
  if (mode === '关闭') expect(s.host.stopJob).toHaveBeenCalledWith(s.job, 'abort', true);
  else expect(s.host.stopJob).not.toHaveBeenCalled();
  expect(s.slot.release).toHaveBeenCalledTimes(1);
});

it('换代后四个旧计时器都不生效', async () => {
  const s = setup();
  s.start();
  await s.job.loopP;
  expect([s.job.maxTimer, s.job.warnTimer, s.job.longJobTimer, s.job.silentTimer].every(Boolean)).toBe(true);
  s.job.gen = newGen();
  await vi.advanceTimersByTimeAsync(100);
  expect(s.host.stopJob).not.toHaveBeenCalled();
  expect(s.host.warn).not.toHaveBeenCalled();
  expect(s.host.reportLongRun).not.toHaveBeenCalled();
});

it('接回远端任务：不重新选路线，用本代绑定上报首次路线', async () => {
  const s = setup();
  const gen = s.attach();
  await s.job.loopP;
  expect(gen.attach).toBe(true);
  expect(gen.hasInitialRouted).toBeFalsy();
  expect(gen.initialRouted).toBeFalsy();
  expect(gen.binding?.accountId).toBe('chosen');
  expect(s.events).toEqual(['cosyee_delegate_route', 'save', 'change', 'slot']);
  expect(s.host.loop).toHaveBeenCalledWith(s.job, gen);
});

it('开始运行时登记看门狗，清理后注销', async () => {
  const s = setup();
  const watching = () => scheduler.snapshot().some(j => j.id === 'delegate.job.watchdog:call');
  s.start();
  await s.job.loopP;
  expect(watching()).toBe(true);
  clearRun(s.job);
  expect(watching()).toBe(false);
});

it('远端不设运行上限，仍有提醒和监控', async () => {
  const s = setup();
  s.ctx.backend = { ...s.ctx.backend, id: 'remote' };
  s.route.accountId = 'peer';
  const gen = s.start();
  await s.job.loopP;
  await vi.advanceTimersByTimeAsync(100);
  expect(s.host.stopJob).not.toHaveBeenCalled();
  expect(s.host.warn).toHaveBeenCalledWith(s.job, 'time');
  expect(s.host.reportLongRun).toHaveBeenCalledWith(s.job, gen, 'long_job');
  expect(s.host.reportLongRun).toHaveBeenCalledWith(s.job, gen, 'silent');
});
