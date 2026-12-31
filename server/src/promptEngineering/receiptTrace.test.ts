import { expect, it } from 'vitest';
import { ReceiptTraces } from './receiptTrace.js';

it('只保留最近 256 个消息号；快照和旧代回执不改写同号新尝试', () => {
  const traces = new ReceiptTraces();
  const old = traces.begin('prompt', 1, ['a', 'b']);
  const current = traces.begin('steer', 2, ['a']);
  old.observe('turn.start');
  expect(traces.read('b')?.status).toBe('accepted');
  Object.assign(traces.read('a')!, { status: 'accepted' });
  expect(traces.read('a')).toMatchObject({ status: 'attempted', driverGeneration: 2 });
  current.observe('rejected');
  expect(traces.read('a')?.status).toBe('failed');
  traces.begin('prompt', 3, Array.from({ length: 255 }, (_, i) => String(i)));
  traces.begin('prompt', 3, ['', 'x'.repeat(257)]);
  expect(traces.read('b')).toBeUndefined();
  expect(traces.read('a')?.status).toBe('failed');
  expect(traces.read('x'.repeat(257))).toBeUndefined();
});
