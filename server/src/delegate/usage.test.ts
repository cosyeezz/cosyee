import { afterEach, expect, it, vi } from 'vitest';
import { cosyeeUsageEvent } from '@cosyee/shared';
import * as ledger from '../ledger/collect/delegate.js';
import { newGen } from './job.js';
import type { Job } from './jobTypes.js';
import { handleUsage } from './usage.js';

const point = { id: 'pt', turn: 1, input: 10, read: 2, create: 3, rate: 0, tools: ['tool'] };
const source = { backendId: 'claude', accountId: 'a', sessionId: 'backend', effort: 'high' };
function setup() {
  const gen = newGen();
  const job = { gen, agent: { name: 'agent' }, usagePoints: new Map() } as Job;
  const host = {
    options: { sessionId: 'parent', accountKind: vi.fn(() => { throw new Error(); }) },
    job, gen, toolUseId: 'tu', progress: {} as Job['progress'], now: () => 42,
    markRunning: vi.fn(), live: () => job.gen === gen, emit: vi.fn(),
  };
  const record = vi.spyOn(ledger, 'recordDelegateUsage').mockImplementation(() => {});
  return { host, record, job };
}
afterEach(() => { vi.restoreAllMocks(); });

it.each([true, false])('每点只记一次，账号类型异常仍发用量；普通请求=%s', normal => {
  const { host, record, job } = setup();
  const request = vi.fn();
  if (normal) handleUsage(host, source, point, 100, request, { reasoning: 7 });
  else handleUsage(host, source, point, 100);
  expect(record).toHaveBeenCalledTimes(1);
  expect(record.mock.calls[0]).toStrictEqual([point, {
    backend: 'claude', account: 'a', session: 'parent', agent: 'agent', toolUseId: 'tu', backendSessionId: 'backend',
    effort: 'high', at: 42, accountKind: 'subscription', ...(normal ? { reasoning: 7 } : {}),
  }]);
  expect(job.lastContextTokens).toBe(15);
  expect(job.gen.peakContextTokens).toBe(normal ? 15 : undefined);
  expect(request).toHaveBeenCalledTimes(normal ? 1 : 0);
  expect(host.emit.mock.calls).toEqual([[[cosyeeUsageEvent('tu', { ...point, at: 42, tools: ['agy_tu_tool'] }, 100)]]]);
});

it('换代迟到只记账，不累加、不触发提醒也不推送', () => {
  const { host, record, job } = setup();
  job.gen = newGen();
  const request = vi.fn();
  handleUsage(host, source, point, null, request);
  expect(record).toHaveBeenCalledTimes(1);
  expect(job.usagePoints.size).toBe(0);
  expect(job.lastContextTokens).toBeUndefined();
  expect(host.markRunning).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(host.emit).not.toHaveBeenCalled();
});

it('远端不记本机账，采集抛错也不阻塞输出', () => {
  const { host, record } = setup();
  handleUsage(host, { ...source, backendId: 'remote' }, point, null);
  expect(record).not.toHaveBeenCalled();
  record.mockImplementation(() => { throw new Error(); });
  handleUsage(host, source, point, null);
  expect(host.emit).toHaveBeenCalledTimes(2);
});
