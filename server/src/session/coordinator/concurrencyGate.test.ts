import { expect, it } from 'vitest';
import { ConcurrencyRetryGate } from './concurrencyGate.js';

it('同账号同时重试只放行一次，拒绝不推迟下一次放行', () => {
  const gate = new ConcurrencyRetryGate();
  expect(gate.tryAcquire('a', 0)).toBe(true);
  expect(gate.tryAcquire('a', 0)).toBe(false);
  expect(gate.tryAcquire('a', 1_999)).toBe(false);
  expect(gate.tryAcquire('a', 2_000)).toBe(true);
  expect(gate.tryAcquire('a', 2_001)).toBe(false);
});

it('不同账号独立放行，下一次调用回收所有过期账号，保留未到期账号', () => {
  const gate = new ConcurrencyRetryGate();
  expect(gate.tryAcquire('a', 100)).toBe(true);
  expect(gate.tryAcquire('b', 100)).toBe(true);
  expect(gate.tryAcquire('c', 500)).toBe(true);
  expect(gate.tryAcquire('c', 2_100)).toBe(false);
  expect(gate['nextAllowed'].size).toBe(1);
  expect(gate.tryAcquire('c', 2_500)).toBe(true);
});
