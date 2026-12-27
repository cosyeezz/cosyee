import { expect, it } from 'vitest';
import { advanceDrain, atBoundary, beginDrain, cancelDrainEffects } from './drainPolicy.js';

const text = { idle: false, phase: 'generating' } as const;
const tool = { idle: false, phase: 'tool-running', toolUseId: 't' } as const;
const start = 123;
const waiting = beginDrain(text, start, 'restart');
const tick = (ms: number, runner: Parameters<typeof beginDrain>[0] = text, state = waiting) =>
  advanceDrain(state, { type: 'tick', now: start + ms, runner });

it.each(['restart', 'account'] as const)('%s 只在最后一个工具结果落地时挂起', reason => {
  const facts = { reason, turn: true, toolRunning: false, toolResult: true };
  expect(atBoundary(facts)).toBe('suspend');
  expect(atBoundary({ ...facts, turn: false })).toBe('wait');
  expect(atBoundary({ ...facts, toolResult: false })).toBe('wait');
  for (const key of ['prompt', 'closing', 'interrupting', 'compacting', 'toolRunning']) {
    expect(atBoundary({ ...facts, [key]: true })).toBe('wait');
  }
});

it('交接先撤卡再等工具，生成时可直接中断', () => {
  const facts = { reason: 'handoff', turn: true, toolRunning: true } as const;
  expect(atBoundary({ ...facts, prompt: true })).toBe('cancel-cards');
  expect(atBoundary(facts)).toBe('wait');
  expect(atBoundary({ ...facts, toolRunning: false })).toBe('interrupt');
});

it('开始时空闲和待答优先于强停', () => {
  expect(beginDrain({ ...text, idle: true, prompt: true }, start, 'restart', 0, true).outcome).toBe('idle');
  expect(beginDrain({ ...text, prompt: true }, start, 'restart', 0, true).outcome).toBe('waiting-user');
  expect(beginDrain({ ...text, phase: 'waiting-user' }, start, 'restart').outcome).toBe('waiting-user');
  expect(beginDrain(tool, start, 'restart', 0, true)).toEqual({ outcome: 'forced', timedOut: false, phase: 'tool-running', toolUseId: 't' });
});

it.each([-1, 0, 1])('宽限、复查和总时限偏移 %i ms', delta => {
  const expected = delta < 0 ? 'waiting' : 'forced';
  for (const phase of ['generating', null] as const) {
    expect(tick(20_000 + delta, { ...text, phase }).outcome).toBe(expected);
  }
  const polling = tick(20_000, tool);
  expect(polling).toMatchObject({ outcome: 'waiting', checkAt: start + 21_000 });
  expect(tick(21_000 + delta, text, polling).outcome).toBe(expected);
  expect(tick(180_000 + delta, tool).outcome).toBe(expected);
  const short = beginDrain(text, start, 'restart', 10);
  expect(tick(10 + delta, text, short).outcome).toBe(expected);
});

it('总时限优先于宽限，负数按零，保留强停时的阶段', () => {
  expect(tick(20_000, text, beginDrain(text, start, 'restart', 20_000))).toMatchObject({ timedOut: true });
  expect(tick(0, tool, beginDrain(text, start, 'restart', -1))).toEqual({
    outcome: 'forced', timedOut: true, phase: 'tool-running', toolUseId: 't',
  });
  expect(tick(20_000)).toEqual({ outcome: 'forced', timedOut: false, phase: 'generating' });
});

it('只在换号等后台任务时跳过生成宽限，但仍受总时限约束', () => {
  const runner = { ...text, awaitingBackground: true };
  const account = beginDrain(text, start, 'account');
  expect(tick(20_000, runner, account).outcome).toBe('waiting');
  expect(tick(20_000, runner).outcome).toBe('forced');
  expect(tick(180_000, runner, account)).toMatchObject({ outcome: 'forced', timedOut: true });
});

it.each(['cancel', 'waiting-user', 'text-done', 'tool-boundary'] as const)('%s 只结算一次，过期回调无效', type => {
  const done = advanceDrain(waiting, { type });
  expect(done.outcome).toBe(type === 'cancel' ? 'cancelled' : type);
  expect(tick(180_000, tool, done)).toBe(done);
  expect(advanceDrain(done, { type: 'force', runner: text })).toBe(done);
});

it.each(['exit', 'force'] as const)('%s 立即收口，取消不改结果', type => {
  const done = advanceDrain(waiting, { type, runner: tool });
  expect(done).toEqual({ outcome: 'forced', phase: 'tool-running', toolUseId: 't', timedOut: false });
  expect(advanceDrain(done, { type: 'cancel' })).toBe(done);
});

it('取消不影响另一排空；正常停下只清 drained，强停只清已空闲的记录', () => {
  const f = { outcome: 'text-done', stillDraining: false, stillHolding: false, idle: false, inflight: 'drained' } as const;
  expect(cancelDrainEffects(f)).toEqual({ clearInflight: true, releaseRestart: true });
  expect(cancelDrainEffects({ ...f, stillDraining: true })).toEqual({ clearInflight: false, releaseRestart: false });
  expect(cancelDrainEffects({ ...f, stillHolding: true }).releaseRestart).toBe(false);
  expect(cancelDrainEffects({ ...f, release: false }).releaseRestart).toBe(false);
  expect(cancelDrainEffects({ ...f, outcome: 'tool-boundary', inflight: 'generating' }).clearInflight).toBe(false);
  expect(cancelDrainEffects({ ...f, outcome: 'waiting-user' }).clearInflight).toBe(false);
  expect(cancelDrainEffects({ ...f, outcome: 'forced' }).clearInflight).toBe(false);
  expect(cancelDrainEffects({ ...f, outcome: 'forced', idle: true }).clearInflight).toBe(true);
});
