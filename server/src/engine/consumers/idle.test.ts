import { createEngineSessionState } from '@cosyee/shared';
import { expect, it } from 'vitest';
import { isSessionIdleForRetry, type RetryIdleInput } from './idle.js';

const cold: RetryIdleInput = {
  hasBackground: () => false, hasRunningDelegateJobs: () => false, isCompacting: () => false,
};
const idle = () => ({
  ...cold, state: createEngineSessionState(), pendingCards: 0, driver: { alive: true, idle: true },
});

it('冷会话不要求驱动或观察者，退出中的驱动不能当作冷会话', () => {
  expect(isSessionIdleForRetry('s', cold)).toBe(true);
  expect(isSessionIdleForRetry('s', { ...cold, driver: { alive: false, idle: true } })).toBe(false);
});

const blockers: [string, (input: ReturnType<typeof idle>) => void][] = [
  ['驱动退出', i => { i.driver.alive = false; }],
  ['驱动忙', i => { i.driver.idle = false; }],
  ['回合', i => { i.state.turn = { turnId: 't', messageIds: [], startedBy: 'engine', startedAt: 1 }; }],
  ['暂存队列', i => { i.state.queue.push({ messageId: 'm', content: [], at: 1, mode: 'queue', state: 'held' }); }],
  ['待答请求', i => { i.state.requests.push({ kind: 'question', requestId: 'q', questions: [], at: 1, stale: true }); }],
  ['待答卡片', i => { i.pendingCards = 1; }],
  ['引擎压缩', i => { i.state.compaction = { trigger: 'auto', phase: 'running' }; }],
  ['引擎后台任务', i => { i.state.background.push({ taskId: 'b', state: 'running' }); }],
];

it.each(blockers)('%s 阻止重试，解除后恢复空闲', (_, block) => {
  const input = idle();
  block(input);
  expect(isSessionIdleForRetry('s', input)).toBe(false);
  Object.assign(input, idle());
  expect(isSessionIdleForRetry('s', input)).toBe(true);
});

it.each(['isCompacting', 'hasRunningDelegateJobs', 'hasBackground'] as const)(
  '%s 按会话阻止和放行冷、热会话', key => {
    const busy = new Set(['s']);
    for (const input of [cold, idle()]) {
      const check = { ...input, [key]: (id: string) => busy.has(id) };
      expect(isSessionIdleForRetry('s', check)).toBe(false);
      expect(isSessionIdleForRetry('other', check)).toBe(true);
      busy.delete('s');
      expect(isSessionIdleForRetry('s', check)).toBe(true);
      busy.add('s');
    }
  },
);

it.each(['done', 'failed'] as const)('压缩和后台任务已 %s 不阻止重试', phase => {
  const input = idle();
  input.state.compaction = { trigger: 'manual', phase };
  input.state.background.push({ taskId: 'b', state: phase });
  expect(isSessionIdleForRetry('s', input)).toBe(true);
});
