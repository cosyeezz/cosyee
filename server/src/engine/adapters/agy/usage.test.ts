import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { AgyUsageAdapter } from './usage.js';

const totals = (input: number, output: number, read = 0, thought = 0) => ({ inputTokens: input, outputTokens: output,
  cachedReadTokens: read, cachedWriteTokens: 0, thoughtTokens: thought, totalTokens: input + output + read });
const frame = (used: number, ...t: Parameters<typeof totals>) => ({ sessionUpdate: 'usage_update', used, size: 1000,
  _meta: { antigravity: { turnUsage: totals(...t) } } });
const response = (...t: Parameters<typeof totals>) => ({ type: 'prompt_response', usage: totals(...t) });
const turn = () => new AgyUsageAdapter({ sessionId: randomUUID(), turnId: 't' });
const brief = (points: ReturnType<AgyUsageAdapter['push']>) => points.map(p => [p.id.split(':').at(-1), p.input, p.output, p.read, !!p.estimated]);

it('累计用量相减得到每次请求的精确值，轮末合计对得上就不再产出', () => {
  const m = turn();
  expect(brief(m.push({ sessionUpdate: 'usage_update', used: 0, size: 1000 }))).toEqual([]);
  expect(brief(m.push(frame(105, 100, 5, 0, 2)))).toEqual([['1', 100, 5, 0, false]]);
  expect(brief(m.push(frame(260, 150, 15, 200, 5)))).toEqual([['2', 50, 10, 200, false]]);
  expect(brief(m.push(frame(260, 150, 15, 200, 5)))).toEqual([]);
  expect(brief(m.push(response(150, 15, 200, 5)))).toEqual([]);
});

it('累计变小按新的起点算，轮末差额只补一次', () => {
  const m = turn();
  m.push(frame(105, 100, 5));
  expect(brief(m.push(frame(45, 40, 5)))).toEqual([['2', 40, 5, 0, false]]);
  expect(brief(m.push(response(170, 12)))).toEqual([['3', 30, 2, 0, false]]);
  expect(brief(m.push(response(170, 12)))).toEqual([]);
});

it('旧帧与新帧混在一轮时，合计先扣掉精确部分，剩余归旧帧', () => {
  const m = turn();
  const old = m.push({ sessionUpdate: 'usage_update', used: 60, size: 1000 });
  expect(old[0]?.estimated).toBe(true);
  m.push(frame(105, 100, 5));
  const last = m.push(response(160, 8));
  expect(last.map(p => p.id)).toEqual([old[0].id]);
  expect(brief(last)).toEqual([['1', 60, 3, 0, false]]);
});
