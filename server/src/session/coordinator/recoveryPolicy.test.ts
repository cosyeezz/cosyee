import { expect, it } from 'vitest';
import { recoveryPlan, resumeAt, type RecoveryFacts } from './recoveryPolicy.js';

const queue: RecoveryFacts = { vm: true, queue: 'pending' };
const turn: RecoveryFacts = { ...queue, phase: 'generating', expectedTurn: 'old', currentTurn: 'old' };
const none = { action: 'none', startVm: false };

it.each(['generating', 'tool-running', 'tool-boundary', 'drained'] as const)('%s：续接说明单独在前，受理后才释放旧暂扣并按原序送', phase => {
  expect(recoveryPlan({ ...turn, phase, queue: 'imported' })).toEqual({
    action: 'resume', startVm: true, phase, head: 'separate',
    onAccepted: { release: ['imported', 'compact', 'restart'], deliver: 'fifo' },
  });
});

it('旧状态点可无回合号，本机续接不启动虚拟机', () => {
  expect(recoveryPlan({ vm: false, phase: 'generating', queue: 'empty' })).toMatchObject({ action: 'resume', startVm: false });
});

it.each(['empty', 'imported'] as const)('无中断回合且队列 %s，跨重启留队', kind => {
  expect(recoveryPlan({ ...queue, queue: kind })).toEqual(none);
});

it.each([true, false])('新消息或纯重启暂扣只投递，vm=%s', vm => {
  for (const kind of ['pending', 'restart'] as const) {
    expect(recoveryPlan({ vm, queue: kind })).toEqual({ action: 'deliver-only', startVm: vm, releaseRestart: kind === 'restart' });
  }
});

it.each(['closed', 'deleted', 'superseded', 'nonChat', 'ephemeral', 'handingOff', 'switching', 'draining', 'holding', 'stopError'] as const)(
  '%s 阻止错峰任务及旧暂扣释放', key => {
    for (const f of [turn, queue]) expect(recoveryPlan({ ...f, [key]: true })).toEqual(none);
  });

it.each([undefined, 'new'])('原回合已消失或被替代：%s', currentTurn => {
  expect(recoveryPlan({ ...turn, currentTurn })).toEqual(none);
});

it('错峰时新回合出现，旧的队列投递不抢跑', () => {
  expect(recoveryPlan({ ...queue, currentTurn: 'new' })).toEqual(none);
});

it.each(['idle', 'busy'] as const)('已有 %s 进程不恢复冷队列，中断回合只让空闲进程续接', runner => {
  expect(recoveryPlan({ ...queue, runner })).toEqual(none);
  expect(recoveryPlan({ ...turn, runner }).action).toBe(runner === 'idle' ? 'resume' : 'none');
});

it('待答与未决证据不明等用户，不启环境', () => {
  const wait = { action: 'wait-user', startVm: false };
  expect(recoveryPlan({ ...turn, phase: 'waiting-user' })).toEqual(wait);
  for (const f of [turn, queue]) {
    expect(recoveryPlan({ ...f, prompt: true })).toEqual(wait);
    expect(recoveryPlan({ ...f, delivery: 'unknown' })).toEqual(wait);
    expect(recoveryPlan({ ...f, delivery: 'unresolved' })).toEqual({ action: 'settle-delivery', startVm: false });
  }
});

it.each(['waiting', 'compacting'] as const)('已有 %s 不抢跑', stop => {
  expect(recoveryPlan({ ...turn, stop })).toEqual({ action: 'mark-unread', startVm: false });
  expect(recoveryPlan({ ...queue, stop })).toEqual(none);
});

it('正在压缩不续接或放行；普通停止不拦旧中断但拦冷队列', () => {
  expect(recoveryPlan({ ...turn, compacting: true })).toEqual({ action: 'mark-unread', startVm: false });
  expect(recoveryPlan({ ...queue, compacting: true })).toEqual(none);
  expect(recoveryPlan({ ...turn, stop: 'stopped' }).action).toBe('resume');
  expect(recoveryPlan({ ...queue, stop: 'stopped' })).toEqual(none);
});

it('引擎不可用保留队列；中断缺目录或配置记停止；纯重启暂扣要求配置', () => {
  for (const f of [queue, turn]) expect(recoveryPlan({ ...f, unavailable: true })).toEqual({ action: 'unavailable', startVm: false });
  for (const key of ['missingCwd', 'missingConfig']) {
    expect(recoveryPlan({ ...turn, [key]: true })).toEqual({ action: 'interrupted-stop', startVm: false });
  }
  expect(recoveryPlan({ ...queue, queue: 'restart', missingConfig: true })).toEqual(none);
  expect(recoveryPlan({ ...queue, missingCwd: true })).toEqual(none);
  expect(recoveryPlan({ ...queue, missingConfig: true }).action).toBe('deliver-only');
});

it.each([0, 1, 49])('第 %i 个错峰边界', index => {
  const at = resumeAt(123, index);
  const expected = 123 + index * 1000;
  expect([expected - 1, expected, expected + 1].map(now => now >= at)).toEqual([false, true, true]);
});
