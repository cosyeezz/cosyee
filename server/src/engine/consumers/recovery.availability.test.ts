import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { fixture } from '../runtime/fake-adapter.js';
import { Recovery, type RecoveryOptions } from './recovery.js';
import { StopStore } from './stops.js';

const interrupted: StopInfo = {
  kind: 'interrupted', state: 'stopped', attempts: 0, at: 123, reason: '服务重启，这一轮没有执行完',
};
const waiting: StopInfo = { kind: 'transient', state: 'waiting', attempts: 2, at: 10, retryAt: 300, reason: '超时' };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.useRealTimers(); vi.restoreAllMocks(); }
});

function latch<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const wait = new Promise<T>((pass, fail) => { resolve = pass; reject = fail; });
  return { wait, resolve, reject };
}

function setup() {
  const f = fixture();
  const { store } = f.registry;
  const stops = new StopStore(store);
  const jobs = new Map<string, () => Promise<void>>();
  const markUnread = vi.fn(), onError = vi.fn<NonNullable<RecoveryOptions['onError']>>();
  const resumeInterrupted = vi.fn(async () => {});
  const resume = vi.fn(async () => ({ resumeInterrupted }));
  const options: RecoveryOptions = {
    store, stops, markUnread, onError, resume, canResume: () => true, now: () => 123,
    schedule(id, _, run) {
      jobs.set(id, async () => { jobs.delete(id); await run(); });
      return () => { jobs.delete(id); };
    },
  };
  const recovery = new Recovery(options);
  cleanups.push(async () => { await recovery.dispose(); await f.dispose(); });
  const seed = (sessionId = 's', kind = 'chat') => {
    store.save({ sessionId, kind, account: { machine: f.registry.machine, type: f.type, accountId: 'a' },
      cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1 });
    store.start(sessionId, { turnId: 'old', startedAt: 1, startedBy: 'message', messageIds: ['old'] });
  };
  seed();
  return { store, stops, jobs, seed, recovery, options, onError, markUnread, resume, resumeInterrupted };
}

it.each(['同步检查', '异步检查', '获取句柄', '驱动投递'])('%s 异常仅上报 id 和原错误，监听异常不影响中断回退', async phase => {
  const h = setup();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = new Error('内部详情');
  h.store.enqueue('s', { messageId: 'q', mode: 'queue', at: 1, content: [{ type: 'text', text: '排队正文' }] });
  if (phase === '同步检查') h.options.canResume = () => { throw error; };
  if (phase === '异步检查') h.options.canResume = async () => { throw error; };
  if (phase === '获取句柄') h.resume.mockRejectedValueOnce(error);
  if (phase === '驱动投递') h.resumeInterrupted.mockRejectedValueOnce(error);
  if (phase === '同步检查') h.onError.mockImplementation(() => { throw new Error('上报失败'); });
  else h.onError.mockRejectedValueOnce(new Error('异步上报失败'));
  h.recovery.start();
  await h.jobs.get('s')!();
  expect(h.onError.mock.calls).toEqual([['s', error]]);
  expect(h.onError.mock.calls[0][1]).toBe(error);
  expect(warn).not.toHaveBeenCalled();
  expect(h.stops.get('s')).toStrictEqual(interrupted);
  expect(h.store.hasInflight('s', 'old')).toBe(false);
  expect(h.store.pending('s').map(item => item.messageId)).toEqual(['q']);
  expect(h.markUnread.mock.calls).toEqual([['s']]);
  expect(h.stops['listeners'].size).toBe(0);
});

it.each(['waiting', '新停止', '外部写入', '同值重写', '用户清除', '新回合', '删除', '同 id 新绑定', '待答', '非 chat'])(
  '异步上报期间%s 接手，不能用旧失败覆盖或标未读', async change => {
    const h = setup();
    const prev = { ...interrupted, at: 1 };
    h.stops.set('s', prev);
    const record = h.store.get('s')!;
    h.resume.mockRejectedValueOnce(new Error('无法恢复'));
    h.onError.mockImplementation(async () => {
      await Promise.resolve();
      if (change === 'waiting') h.stops.set('s', waiting);
      if (change === '新停止') h.stops.set('s', { ...prev, reason: '其它原因' });
      if (change === '外部写入') h.store.writeStop('s', { ...prev, reason: '其它原因' }, 2);
      if (change === '同值重写') h.stops.set('s', prev);
      if (change === '用户清除') h.stops.clear('s');
      if (change === '新回合') h.store.start('s', { turnId: 'new', startedAt: 2, startedBy: 'message', messageIds: ['new'] });
      if (change === '删除') h.store.remove('s');
      if (change === '同 id 新绑定') h.store.save({ ...record, account: { ...record.account, accountId: 'b' } });
      if (change === '待答') h.store.save({ ...record, requests: [{ kind: 'question', requestId: 'q', at: 1, questions: [] }] });
      if (change === '非 chat') h.store.save({ ...record, kind: 'delegate' });
      throw new Error('上报本身失败');
    });
    h.recovery.start();
    await h.jobs.get('s')!();
    expect(h.onError).toHaveBeenCalledOnce();
    expect(h.stops.get('s')).toEqual(change === 'waiting' ? waiting : ['新停止', '外部写入'].includes(change) ? { ...prev, reason: '其它原因' }
      : change === '用户清除' || change === '删除' ? null : prev);
    expect(h.markUnread).not.toHaveBeenCalled();
    expect(h.store.hasInflight('s', 'old')).toBe(!['waiting', '删除', '新回合'].includes(change));
    expect(h.store.hasInflight('s', 'new')).toBe(change === '新回合');
    expect(h.stops['listeners'].size).toBe(0);
  },
);

it('中断广播同步重排后不标记新记录，检查明确否决不报异常', async () => {
  const h = setup();
  h.options.canResume = () => false;
  const off = h.stops.onChange((id, stop) => {
    if (stop?.kind === 'interrupted') h.stops.set(id, waiting);
  });
  h.recovery.start();
  await h.jobs.get('s')!();
  off();
  expect(h.stops.get('s')).toEqual(waiting);
  expect(h.markUnread).not.toHaveBeenCalled();
  expect(h.onError).not.toHaveBeenCalled();
  expect(h.stops['listeners'].size).toBe(0);
});

it('无上报回调仍回退，等待、真正待答和非 chat 的启动保护不改变', async () => {
  const h = setup();
  h.options.onError = undefined;
  h.resume.mockRejectedValueOnce(new Error('失败'));
  h.seed('waiting');
  h.stops.set('waiting', waiting);
  h.seed('job', 'automation');
  h.seed('q');
  h.store.save({ ...h.store.get('q')!, requests: [{ kind: 'question', requestId: 'ask', at: 1, questions: [] }] });
  h.recovery.start();
  expect([...h.jobs.keys()]).toEqual(['s']);
  await h.jobs.get('s')!();
  expect(h.markUnread.mock.calls).toEqual([['waiting'], ['s']]);
  expect(h.stops.get('s')).toEqual(interrupted);
  expect(h.stops.get('waiting')).toEqual(waiting);
  expect([...h.store.inflight()].map(row => row.sessionId)).toEqual(['job', 'q']);
});

it.each(['成功', '拒绝'])('默认关停宽限等待一秒，迟到检查%s 不再访问库，重复关闭不加期限', async result => {
  vi.useFakeTimers();
  const h = setup();
  const check = latch<boolean>();
  h.options.canResume = () => check.wait;
  h.seed('later');
  h.recovery.start();
  const running = h.jobs.get('s')!();
  const closed = vi.fn();
  const closing = h.recovery.dispose();
  expect(h.recovery.dispose()).toBe(closing);
  expect(h.jobs.size).toBe(0);
  void closing.then(closed);
  try {
    await vi.advanceTimersByTimeAsync(999);
    expect(closed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toHaveBeenCalledOnce();
  } catch (error) { check.resolve(false); throw error; }
  await running;
  expect(vi.getTimerCount()).toBe(0);
  expect(h.recovery['running'].size).toBe(0);
  expect(h.stops['listeners'].size).toBe(0);
  expect(h.store.hasInflight('s', 'old')).toBe(true);
  const read = vi.spyOn(h.store, 'readStop');
  if (result === '成功') check.resolve(true);
  else check.reject(new Error('晚到'));
  await vi.advanceTimersByTimeAsync(0);
  expect(read).not.toHaveBeenCalled();
  expect(h.onError).not.toHaveBeenCalled();
  expect(h.resume).not.toHaveBeenCalled();
  expect(h.markUnread).not.toHaveBeenCalled();
});

it('检查在宽限内拒绝，上报只用剩余宽限，晚到拒绝不外抛或补写', async () => {
  vi.useFakeTimers();
  const h = setup();
  const check = latch<boolean>(), report = latch<void>();
  h.options.shutdownGraceMs = 40;
  h.options.canResume = () => check.wait;
  h.onError.mockReturnValue(report.wait);
  h.recovery.start();
  const running = h.jobs.get('s')!();
  const closed = vi.fn();
  const closing = h.recovery.dispose().then(closed);
  await vi.advanceTimersByTimeAsync(30);
  const error = new Error('检查失败');
  check.reject(error);
  try {
    await vi.advanceTimersByTimeAsync(9);
    expect(h.onError).toHaveBeenCalledWith('s', error);
    expect(closed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toHaveBeenCalledOnce();
  } catch (e) { report.resolve(); throw e; }
  await Promise.all([closing, running]);
  report.reject(new Error('晚到'));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.stops.get('s')).toBeNull();
  expect(h.markUnread).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('已交给 resumeInterrupted 的投递超出宽限仍等待，不继续写库或启动超期上报', async () => {
  vi.useFakeTimers();
  const h = setup();
  const delivery = latch<void>();
  h.resumeInterrupted.mockReturnValue(delivery.wait);
  h.recovery.start();
  const running = h.jobs.get('s')!();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.resumeInterrupted).toHaveBeenCalledOnce();
  const closed = vi.fn();
  const closing = h.recovery.dispose().then(closed);
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(closed).not.toHaveBeenCalled();
  } finally { delivery.reject(new Error('投递失败')); }
  await Promise.all([running, closing]);
  expect(h.onError).not.toHaveBeenCalled();
  expect(h.store.hasInflight('s', 'old')).toBe(true);
  expect(h.markUnread).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
