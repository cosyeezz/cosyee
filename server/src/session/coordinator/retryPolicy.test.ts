import { expect, it } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { classifyEngineStop, dueRetry, retryAttempt, scheduleStop, type RetryFacts } from './retryPolicy.js';

const now = 1_000_000;
const stop: StopInfo = { kind: 'rate_limit', state: 'waiting', reason: '限流', at: 0, retryAt: now, attempts: 2 };
const facts: RetryFacts = { expectedOperation: stop, currentOperation: stop, stop };

it.each([
  ['CONCURRENCY_LIMITED', true, 'concurrency'], ['CONCURRENCY_LIMITED', false, 'fatal'],
  ['RATE_LIMITED', true, 'rate_limit'], ['QUOTA_EXCEEDED', false, 'rate_limit'],
  ['CANCELLED', true, 'interrupted'], ['CANCELLED', false, 'interrupted'],
  ['TRANSPORT_LOST', true, 'fatal'], ['AUTH_REQUIRED', false, 'fatal'],
  ['AUTH_REQUIRED', true, 'transient'], ['TIMEOUT', true, 'transient'], ['INTERNAL', false, 'fatal'],
] as const)('%s retryable=%s → %s', (code, retryable, kind) => {
  expect(classifyEngineStop({ code, retryable, message: '错误' })).toMatchObject({ kind, reason: `[${code}] 错误` });
});

it('并发退避独立分四档，服务端时间为下限，第四次重试失败后停止', () => {
  const event = classifyEngineStop({ code: 'CONCURRENCY_LIMITED', retryable: true, message: '', retryAt: now + 1 });
  let previous: StopInfo | null = null;
  for (const delay of [5_000, 10_000, 20_000, 30_000]) {
    const scheduled = scheduleStop(event, previous, now);
    expect(scheduled.state).toBe('waiting');
    expect(scheduled.retryAt).toBeGreaterThanOrEqual(now + delay);
    expect(scheduled.retryAt).toBeLessThan(now + delay + 1_000);
    previous = retryAttempt(scheduled, 'dir', now);
  }
  const later = { ...event, resetsAt: now / 1000 + 120 };
  expect(scheduleStop(later, null, now).retryAt).toBeGreaterThanOrEqual(now + 120_000);
  expect(scheduleStop(later, previous, now)).toMatchObject({ attempts: 4, state: 'gave_up' });
});

it('并发重试只放行纯后台占用，仍拦截前台和主任务', () => {
  const concurrent: RetryFacts = { ...facts, stop: { ...stop, kind: 'concurrency' }, background: true, engine: 'idle' };
  expect(dueRetry(concurrent, now)).toBe('retry');
  expect(dueRetry({ ...concurrent, engine: 'running' }, now)).toBe('skip');
  for (const key of ['delegate', 'pending', 'prompt', 'handingOff', 'compacting', 'switching', 'holding', 'draining', 'retrying']) {
    expect(dueRetry({ ...concurrent, [key]: true }, now)).toBe('skip');
  }
});

it.each([[999, 1], [1000, 1], [1001, 2]] as const)('额度 %i 毫秒向上取整，即使已过期也绕过上限', (retryAt, resetsAt) => {
  const event = classifyEngineStop({ code: 'RATE_LIMITED', message: '', retryable: false, retryAt });
  expect(scheduleStop(event, { ...stop, state: 'retrying', attempts: 3 }, now)).toMatchObject({
    state: 'waiting', attempts: 3, resetsAt, retryAt: resetsAt * 1000 + 60_000,
  });
});

it.each([undefined, 0, -1, NaN, Infinity])('重置无效 %s：固定五分钟', resetsAt => {
  const scheduled = scheduleStop({ kind: 'rate_limit', reason: '', resetsAt }, stop, now);
  expect(scheduled).toEqual({ kind: 'rate_limit', reason: '', at: now, attempts: 0, state: 'waiting', retryAt: now + 300_000 });
});

it.each([0, 1, 2])('已试 %i 次：分档退避，只有实际执行才计次', attempts => {
  for (const kind of ['transient', 'interrupted', 'rate_limit'] as const) {
    const delay = kind === 'rate_limit' ? 300_000 : [60_000, 300_000, 900_000][attempts]!;
    const scheduled = scheduleStop({ kind, reason: '' }, { ...stop, state: 'retrying', attempts }, now);
    expect(scheduled).toMatchObject({ attempts, state: 'waiting', retryAt: now + delay });
    expect([-1, 0, 1].map(offset => dueRetry({ ...facts, stop: scheduled }, now + delay + offset)))
      .toEqual(['skip', 'retry', 'retry']);
    expect(retryAttempt(scheduled, 'dir', now + delay)).toMatchObject({ attempts: attempts + 1, state: 'retrying', retryAt: now + delay });
  }
});

it.each(['transient', 'interrupted', 'rate_limit', 'fatal'] as const)('%s 三次后不再排期', kind => {
  const result = scheduleStop({ kind, reason: '' }, { ...stop, state: 'retrying', attempts: 3 }, now);
  expect(result.state).toBe(kind === 'fatal' ? 'stopped' : 'gave_up');
  expect(result.retryAt).toBeUndefined();
});

it('临时错误忽略驱动排期；首次致命错误也不排期', () => {
  const event = classifyEngineStop({ code: 'TIMEOUT', message: '', retryable: true, retryAt: now + 1 });
  expect(scheduleStop(event, null, now)).toMatchObject({ attempts: 0, retryAt: now + 60_000 });
  expect(scheduleStop({ kind: 'fatal', reason: '' }, null, now).state).toBe('stopped');
});

it('查不到工作目录放弃，不累计；能执行则保留两个时间', () => {
  expect(retryAttempt(stop, undefined, now)).toEqual({ kind: stop.kind, reason: stop.reason, state: 'gave_up', at: now, attempts: 2 });
  expect(retryAttempt({ ...stop, resetsAt: 4 }, 'dir', now)).toMatchObject({ resetsAt: 4, retryAt: now });
});

it.each([-1, 0, 1])('排期前后 %i ms，失败动作不能立即循环', delta => {
  expect(dueRetry(facts, now + delta)).toBe(delta < 0 ? 'skip' : 'retry');
  expect(dueRetry({ ...facts, stop: { ...stop, error: '失败', at: now + delta } }, now)).toBe(delta < 0 ? 'retry' : 'skip');
});

it.each(['paused', 'newMessage', 'handingOff', 'retrying'] as const)('%s 先于到点交接', key => {
  expect(dueRetry({ ...facts, [key]: true, stop: { ...stop, onReset: 'handoff' } }, now)).toBe('skip');
});

it.each(['draining', 'holding', 'compacting', 'switching', 'pending', 'prompt', 'delegate', 'background'] as const)(
  '%s 拦普通空闲检查，不拦到点交接登记', key => {
    const busy = { ...facts, [key]: true };
    expect(dueRetry(busy, now)).toBe('skip');
    expect(dueRetry({ ...busy, stop: { ...stop, onReset: 'handoff' } }, now)).toBe('handoff');
  });

it.each(['idle', 'starting', 'running', 'exited'] as const)('进程 %s', engine => {
  expect(dueRetry({ ...facts, engine }, now)).toBe(engine === 'idle' ? 'retry' : 'skip');
});

it.each(['stopped', 'gave_up', 'retrying', 'compacting'] as const)('已变为 %s，不执行旧计划', state => {
  expect(dueRetry({ ...facts, stop: { ...stop, state } }, now)).toBe('skip');
});

it('同值重写、已清除、未排期均不重试', () => {
  expect(dueRetry({ ...facts, currentOperation: { ...stop }, stop: { ...stop } }, now)).toBe('skip');
  expect(dueRetry({ ...facts, stop: null }, now)).toBe('skip');
  expect(dueRetry({ ...facts, stop: { ...stop, retryAt: undefined } }, now)).toBe('skip');
});

it.each(['compact', 'switch', 'handoff'] as const)('只对限流分发 %s，先校验绑定', onReset => {
  const reset = { ...facts, stop: { ...stop, onReset } };
  expect(dueRetry(reset, now)).toBe(onReset);
  expect(dueRetry({ ...reset, unavailable: true }, now)).toBe('unavailable');
  expect(dueRetry({ ...reset, stop: { ...reset.stop, kind: 'transient' } }, now)).toBe('retry');
});

it('未决先核对，删除中不执行', () => {
  expect(dueRetry({ ...facts, blockedDelivery: true }, now)).toBe('settle-delivery');
  expect(dueRetry({ ...facts, blockedDelivery: true, purging: true }, now)).toBe('skip');
});
