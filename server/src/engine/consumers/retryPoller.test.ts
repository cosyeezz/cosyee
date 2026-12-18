import { expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { RetryPoller, type RetryPollerOptions } from './retryPoller.js';

const waiting = (patch: Partial<StopInfo> = {}): StopInfo => ({
  kind: 'transient', reason: '过载', attempts: 1, state: 'waiting', retryAt: 100, at: 10, cwd: '/work', ...patch,
});

function setup(overrides: Partial<RetryPollerOptions> = {}) {
  const records = new Map<string, StopInfo>();
  const list = vi.fn(() => Array.from(records, ([sessionId, stop]) => ({ sessionId, stop })));
  const set = vi.fn((id: string, stop: StopInfo) => { records.set(id, stop); });
  const scheduler = { register: vi.fn<(job: InternalJob) => void>(), unregister: vi.fn(() => true) };
  const executeRetry = vi.fn<RetryPollerOptions['executeRetry']>(async () => true);
  const onReset = { compact: vi.fn(async () => {}), handoff: vi.fn(async () => {}), switch: vi.fn(async () => {}) };
  const onError = vi.fn();
  const busy = new Set<string>();
  const poller = new RetryPoller({
    scheduler, stops: { list, set, get: id => records.get(id) }, now: () => 100,
    idle: () => ({ hasBackground: id => busy.has(id), isCompacting: () => false, hasRunningDelegateJobs: () => false }),
    shuttingDown: () => false, draining: () => false, holding: () => false,
    executeRetry, onReset, onError, ...overrides,
  });
  return { poller, scheduler, list, set, records, busy, executeRetry, onReset, onError };
}

it('注册默认周期，调度器能直接触发冷会话，到期等号有效，释放后旧回调也失效', async () => {
  const f = setup();
  expect(f.scheduler.register).toHaveBeenCalledTimes(1);
  const [job] = f.scheduler.register.mock.calls[0];
  expect(job).toMatchObject({ id: 'engine.retryPoll', owner: 'engine', group: 'session', lane: 'memory',
    cost: 'low', schedule: { kind: 'interval', everyMs: 60_000 } });
  f.records.set('cold', waiting());
  await job.run({} as JobCtx);
  expect(f.executeRetry).toHaveBeenCalledWith('cold', waiting(), '/work');
  f.poller.dispose();
  f.poller.dispose();
  expect(f.scheduler.unregister).toHaveBeenCalledTimes(1);
  expect(f.scheduler.unregister).toHaveBeenCalledWith('engine.retryPoll');
  await job.run({} as JobCtx);
  expect(f.list).toHaveBeenCalledTimes(1);
});

it('采用指定间隔', () => {
  const f = setup({ retryPollMs: 123 });
  expect(f.scheduler.register.mock.calls[0][0].schedule).toEqual({ kind: 'interval', everyMs: 123 });
  f.poller.dispose();
});

it.each([0, -1])('间隔 %i 不注册也不误注销', retryPollMs => {
  const f = setup({ retryPollMs });
  f.poller.dispose();
  expect(f.scheduler.register).not.toHaveBeenCalled();
  expect(f.scheduler.unregister).not.toHaveBeenCalled();
});

it.each(['shuttingDown', 'draining', 'holding'] as const)('%s 时连记录都不读', async key => {
  const f = setup({ [key]: () => true });
  await f.poller.tick();
  expect(f.list).not.toHaveBeenCalled();
});

it.each(['draining', 'holding'] as const)('只跳过单会话 %s', async key => {
  const f = setup({ [key]: (id?: string) => id === 'skip' });
  f.records.set('skip', waiting()).set('ok', waiting());
  await f.poller.tick();
  expect(f.executeRetry.mock.calls.map(([id]) => id)).toEqual(['ok']);
});

const skipped: [string, Partial<StopInfo>][] = [
  ['已取消', { state: 'stopped' }], ['已放弃', { state: 'gave_up' }],
  ['已在重试', { state: 'retrying' }], ['压缩中', { state: 'compacting' }],
  ['未排期', { retryAt: undefined }], ['未到期', { retryAt: 101 }],
  ['无效时间戳', { retryAt: NaN }],
  ['到期当时失败', { at: 100, error: '失败' }], ['到期之后失败', { at: 101, error: '失败' }],
];
it.each(skipped)('%s 时跳过', async (_, patch) => {
  const f = setup();
  f.records.set('s', waiting(patch));
  await f.poller.tick();
  expect(f.executeRetry).not.toHaveBeenCalled();
  expect(f.set).not.toHaveBeenCalled();
});

it('原排期在上次失败之后仍然有效，非限额记录忽略 onReset', async () => {
  const f = setup();
  f.records.set('s', waiting({ error: '失败', at: 99, onReset: 'switch' }));
  await f.poller.tick();
  expect(f.executeRetry).toHaveBeenCalledTimes(1);
  expect(f.onReset.switch).not.toHaveBeenCalled();
});

it('忙时不查目录、不触发到点动作，空闲后可以重试', async () => {
  const findCwd = vi.fn(async () => '/dir');
  const f = setup({ findCwd });
  f.records.set('a', waiting({ cwd: undefined })).set('b', waiting({ kind: 'rate_limit', onReset: 'switch' }));
  f.busy.add('a').add('b');
  await f.poller.tick();
  expect(findCwd).not.toHaveBeenCalled();
  expect(f.onReset.switch).not.toHaveBeenCalled();
  f.busy.clear();
  await f.poller.tick();
  expect(f.executeRetry).toHaveBeenCalledWith('a', waiting({ cwd: undefined }), '/dir');
  expect(f.onReset.switch).toHaveBeenCalledTimes(1);
});

it('同一轮不重复派发，等待发送期间不重入，结束后可再次轮询', async () => {
  const f = setup();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  f.executeRetry.mockReturnValueOnce(pending);
  const item = { sessionId: 'a', stop: waiting() };
  f.list.mockReturnValue([item, item]);
  f.records.set('a', item.stop);
  const first = f.poller.tick();
  await f.poller.tick();
  expect(f.list).toHaveBeenCalledTimes(1);
  release();
  await first;
  expect(f.executeRetry).toHaveBeenCalledTimes(1);
  await f.poller.tick();
  expect(f.executeRetry).toHaveBeenCalledTimes(2);
});

it('限额按用户选择分派，长压缩不挡后续记录，跨轮去重，失败释放占用', async () => {
  const f = setup();
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_, fail) => { reject = fail; });
  f.onReset.compact.mockReturnValueOnce(pending);
  for (const onReset of ['compact', 'handoff', 'switch', 'retry', undefined] as const) {
    f.records.set(onReset ?? 'default', waiting({ kind: 'rate_limit', onReset }));
  }
  await f.poller.tick();
  for (const key of ['compact', 'handoff', 'switch'] as const) {
    expect(f.onReset[key]).toHaveBeenCalledWith(key, f.records.get(key));
  }
  expect(f.executeRetry.mock.calls.map(([id]) => id)).toEqual(['retry', 'default']);
  await f.poller.tick();
  expect(f.onReset.compact).toHaveBeenCalledTimes(1);
  const error = new Error('压缩失败');
  reject(error);
  await pending.catch(() => {});
  expect(f.onError).toHaveBeenCalledWith('compact', error);
  await f.poller.tick();
  expect(f.onReset.compact).toHaveBeenCalledTimes(2);
});

it('在用目录优先，其次是记录，缺失才查历史，仍缺失则放弃并去掉排期', async () => {
  const findCwd = vi.fn(async () => null);
  const f = setup({ cwdOf: id => id === 'live' ? '/live' : undefined, findCwd });
  f.records.set('live', waiting()).set('cold', waiting()).set('missing', waiting({ cwd: undefined }));
  await f.poller.tick();
  expect(f.executeRetry.mock.calls.map(([id, , cwd]) => [id, cwd])).toEqual([['live', '/live'], ['cold', '/work']]);
  expect(findCwd).toHaveBeenCalledTimes(1);
  expect(f.set).toHaveBeenCalledWith('missing', {
    kind: 'transient', reason: '过载', attempts: 1, state: 'gave_up', at: 100,
  });
});

it.each(['取消', '清除', '同状态改期', '重新忙碌', '停机', '释放', '缺目录时取消'])(
  '查目录期间%s 不发送也不覆盖新记录', async change => {
    let closing = false;
    const f = setup({ shuttingDown: () => closing, findCwd: async () => change === '缺目录时取消' ? null : '/found' });
    const stop = waiting({ cwd: undefined });
    f.records.set('s', stop);
    const tick = f.poller.tick();
    if (change === '清除') f.records.delete('s');
    else if (change === '同状态改期') stop.retryAt = 200;
    else if (change === '重新忙碌') f.busy.add('s');
    else if (change === '停机') closing = true;
    else if (change === '释放') f.poller.dispose();
    else f.records.set('s', waiting({ state: 'stopped' }));
    await tick;
    expect(f.executeRetry).not.toHaveBeenCalled();
    expect(f.set).not.toHaveBeenCalled();
  },
);

it('前一条执行时后面的到点动作被替换，不再按旧选择执行', async () => {
  const f = setup();
  f.records.set('first', waiting()).set('next', waiting({ kind: 'rate_limit', onReset: 'handoff' }));
  f.executeRetry.mockImplementationOnce(async () => { f.records.set('next', waiting({ state: 'stopped' })); });
  await f.poller.tick();
  expect(f.onReset.handoff).not.toHaveBeenCalled();
});

it('后台压缩和错误回调同时抛错时仍能处理下一条', async () => {
  const f = setup();
  f.records.set('a', waiting({ kind: 'rate_limit', onReset: 'compact' })).set('b', waiting());
  const error = new Error('压缩失败');
  f.onReset.compact.mockRejectedValueOnce(error);
  f.onError.mockImplementation(() => { throw new Error('上报失败'); });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await f.poller.tick();
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'a', error);
    expect(f.executeRetry).toHaveBeenCalledWith('b', waiting(), '/work');
  } finally {
    warn.mockRestore();
  }
});

it('单会话抛错不阻塞下一条，下一次调用可重入，排空后停止遍历', async () => {
  let draining = false;
  const f = setup({ draining: () => draining });
  const error = new Error('发送失败');
  f.executeRetry.mockRejectedValueOnce(error);
  f.records.set('a', waiting()).set('b', waiting());
  await f.poller.tick();
  expect(f.onError).toHaveBeenCalledWith('a', error);
  f.executeRetry.mockImplementationOnce(async () => { draining = true; });
  await f.poller.tick();
  expect(f.executeRetry.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a']);
});
