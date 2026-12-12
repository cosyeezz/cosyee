import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLAN_APPROVED_NOTE } from '../../claude/notices.js';
import { PromptStore } from '../../claude/promptStore.js';
import { QueueStore } from '../../claude/queueStore.js';
import { DRAIN_STOP_REASONS } from '../../claude/runner.js';
import { EngineCore, type Delivery, type EngineCoreInit } from './core.js';

const config = { model: 'test', effort: 'low' } as const;
const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function setup(overrides: Partial<EngineCoreInit> = {}) {
  const deliver = vi.fn(async (_text: string, _opts: Delivery) => {});
  const cancel = vi.fn();
  const setConfig = vi.fn();
  const hooks = {
    onStatus: vi.fn(), onEvent: vi.fn(), onSettings: vi.fn(), onWaiting: vi.fn(),
    onTurnEnd: vi.fn(), onExit: vi.fn(), onStopped: vi.fn(), onMode: vi.fn(),
  };
  const core = new EngineCore({
    engine: 'agy', sessionId, config, hooks, driver: { deliver, cancel, setConfig, canSteer: () => true },
    ...overrides,
  });
  core.send('first', config, 'a');
  core.ready();
  return { core, hooks, deliver, cancel, setConfig };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('EngineCore', () => {
  it.each(['fatal', 'rate_limit'] as const)('停止 %s 保留队列', kind => {
    const { core, hooks, deliver } = setup();
    core.send('later', config, 'b', 'later');
    core.turnEnd({ kind, reason: 'error' });
    expect(hooks.onStopped).toHaveBeenCalledWith({ kind, reason: 'error' });
    expect(deliver).toHaveBeenCalledOnce();
    expect(core.queueItems()[0]).toMatchObject({ id: 'b', held: 'restart' });
  });

  it('主动关停后的退出只记中断，不触发自动重试', () => {
    const { core, hooks } = setup();
    core.shutdown();
    core.exit('terminated');
    core.exit();
    expect(core.status).toBe('idle');
    expect(hooks.onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ ok: false, interrupted: true }));
    expect(hooks.onStopped).not.toHaveBeenCalled();
    expect(hooks.onExit).toHaveBeenCalledOnce();
  });

  it('插话提交失败不会提前结束仍在运行的主回合', async () => {
    const { core, deliver, hooks } = setup();
    deliver.mockRejectedValueOnce(new Error('steer failed'));
    core.send('next', config, 'b', 'next');
    await Promise.resolve();
    expect(hooks.onStatus).toHaveBeenLastCalledWith('running', 'steer failed');
    expect(hooks.onTurnEnd).not.toHaveBeenCalled();
    core.turnEnd();
    expect(hooks.onTurnEnd).toHaveBeenCalledOnce();
  });

  it('S3 首个 prompt 和 steer 的 Promise 都已完成，仍等驱动明确收尾', async () => {
    const { core, hooks, deliver } = setup();
    core.toolStart('long');
    core.send('later', config, 'b', 'later');
    core.send('next', config, 'c', 'next');
    await Promise.all(deliver.mock.results.map(r => r.value));
    expect(deliver.mock.calls.map(([text, opts]) => [text, opts.steer])).toEqual([['first', false], ['next', true]]);
    expect(core.phaseToolUseId).toBe('long');
    expect(core.status).toBe('running');
    expect(await core.cancelQueued('c')).toEqual({ ok: false });
    core.toolEnd('long');
    expect(core.phase).toBe('tool-boundary');
    core.turnEnd();
    expect(deliver).toHaveBeenLastCalledWith('later', expect.objectContaining({ steer: false }));
    expect(hooks.onTurnEnd).not.toHaveBeenCalled();
    core.turnEnd();
    expect(core.status).toBe('idle');
    expect(hooks.onTurnEnd).toHaveBeenCalledTimes(1);
  });

  it('S6 计划卡立即返回，end_turn 后跨过三分钟再批准，唤醒且只附送一次说明', async () => {
    vi.useFakeTimers();
    const { core, deliver, setConfig, hooks } = setup({
      promptCountdown: () => ({ planSeconds: 600, intentSeconds: 600 }),
    });
    const result = await core.openCard({ id: 'p', kind: 'plan', input: { plan: 'go' }, deferred: true });
    expect(result).toEqual({ pending: true, id: 'p' });
    expect(core.phase).toBe('waiting-user');
    core.turnEnd();
    expect(core.phase).toBeNull();
    expect(core.status).toBe('idle');
    expect(core.canReset()).toBe(false);
    vi.advanceTimersByTime(599_999);
    expect(core.promptItems()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(setConfig).toHaveBeenCalledWith({ ...config, permissionMode: 'auto' });
    expect(hooks.onMode).toHaveBeenCalledWith('auto');
    expect(deliver).toHaveBeenLastCalledWith(expect.stringContaining('allow'), expect.objectContaining({
      injected: true, steer: false, notes: [PLAN_APPROVED_NOTE],
    }));
    expect(core.takePendingNotes()).toEqual([]);
    expect(core.reply('p', { kind: 'approve' })).toBe(false);
    core.turnEnd();
    expect(core.canReset()).toBe(true);
  });

  it('S6 工具回合尚未结束时回答问题，延后注入，不作为 steer 或用户消息', async () => {
    const { core, deliver, hooks } = setup();
    await core.openCard({
      kind: 'question', id: 'q', deferred: true,
      input: { questions: [{ question: 'color?', options: [{ label: 'blue' }] }] },
    });
    expect(core.reply('q', { kind: 'approve' })).toBe(false);
    expect(core.reply('q', { kind: 'answer', answers: { 'color?': 'blue' } })).toBe(true);
    core.flushSteers();
    expect(deliver).toHaveBeenCalledTimes(1);
    core.turnEnd();
    expect(deliver).toHaveBeenLastCalledWith(expect.stringContaining('"color?":"blue"'),
      expect.objectContaining({ injected: true, steer: false }));
    expect(hooks.onEvent).toHaveBeenCalledTimes(1);
  });

  it('retimePrompt 重置意图卡、关闭计时后重新启动并超时', async () => {
    vi.useFakeTimers();
    const { core } = setup({ engine: 'pi', promptCountdown: () => ({ intentSeconds: 20, planSeconds: 0 }) });
    const id = 'i';
    const result = core.openCard({ kind: 'intent', id, understanding: 'test' });
    for (const seconds of [5, 2000, 1.5, 10.5]) expect(core.retimePrompt(id, seconds)).toBe(false);
    core.holdPrompt(id, true, true);
    expect(core.retimePrompt(id, 15)).toBe(true);
    expect(core.promptItems()[0]).toMatchObject({ seconds: 15, deadline: Date.now() + 15_000, paused: false, held: false });
    core.holdPrompt(id, true);
    core.holdPrompt(id, true, true);
    expect(core.retimePrompt(id, 12)).toBe(true);
    expect(core.promptItems()[0]).toMatchObject({ remainingMs: 12_000, deadline: null, held: true, paused: false });
    vi.advanceTimersByTime(20_000);
    core.holdPrompt(id, false);
    expect(core.retimePrompt(id, 0)).toBe(true);
    vi.advanceTimersByTime(20_000);
    expect(core.promptItems()[0]).toMatchObject({ seconds: 0, deadline: null, held: false, paused: false });
    expect(core.promptItems()[0]).not.toHaveProperty('remainingMs');
    expect(core.retimePrompt(id, 10)).toBe(true);
    vi.advanceTimersByTime(9999);
    expect(core.promptItems()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(core.retimePrompt(id, 10)).toBe(false);
    expect(await result).toEqual({ outcome: 'timeout' });
  });

  it('retimePrompt 让原本不计时的计划卡到点自动批准', async () => {
    vi.useFakeTimers();
    const { core, hooks } = setup({ promptCountdown: () => ({ intentSeconds: 0, planSeconds: 0 }) });
    const result = core.openCard({ kind: 'plan', id: 'p', input: { plan: 'go' } });
    expect(core.retimePrompt('p', 10)).toBe(true);
    vi.advanceTimersByTime(9999);
    expect(core.promptItems()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(await result).toMatchObject({ behavior: 'allow' });
    expect(hooks.onMode).toHaveBeenCalledWith('auto');
  });

  it('pi 阻塞等待意图卡，手动暂停与卡内 hold 独立', async () => {
    vi.useFakeTimers();
    const { core } = setup({ engine: 'pi', promptCountdown: () => ({ intentSeconds: 10, planSeconds: 0 }) });
    const result = core.openCard({ kind: 'intent', id: 'i', understanding: 'test' });
    vi.advanceTimersByTime(3000);
    core.holdPrompt('i', true);
    core.holdPrompt('i', true, true);
    core.holdPrompt('i', false);
    vi.advanceTimersByTime(20_000);
    expect(core.promptItems()[0]).toMatchObject({ paused: true, remainingMs: 7000 });
    core.holdPrompt('i', false, true);
    vi.advanceTimersByTime(7000);
    expect(await result).toEqual({ outcome: 'timeout' });
    expect(core.phase).toBe('generating');
  });

  it('sendNow 先取消，等 turnEnd 后优先投递选中的消息', async () => {
    const { core, deliver, cancel } = setup();
    core.send('second', config, 'b', 'later');
    core.send('third', config, 'c', 'later');
    expect(await core.sendNow('c')).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledTimes(1);
    core.turnEnd();
    expect(deliver).toHaveBeenLastCalledWith('third', expect.objectContaining({ steer: false }));
    expect(core.queueItems().map(q => q.id)).toEqual(['b']);
  });

  it('排空收回未交付消息，关停保留卡和待注入回应', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-core-'));
    try {
      const queueStore = new QueueStore(dir);
      const promptStore = new PromptStore(dir);
      const { core, hooks } = setup({ queueStore, promptStore });
      core.send('later', config, 'b', 'later');
      core.setDraining(true, 'account');
      expect(core.reclaimStdinQueued()[0]?.held).toBe('restart');
      expect(queueStore.read(sessionId)[0]).toMatchObject({ state: 'held', heldReason: 'restart' });
      expect(core.stopForDrain()).toBe(DRAIN_STOP_REASONS.account);
      await core.openCard({ kind: 'intent', id: 'i', understanding: 'test', deferred: true });
      core.reply('i', { kind: 'intentCorrect', text: 'correction' });
      const plan = core.openCard({ kind: 'plan', id: 'p', input: { plan: 'steps' } });
      core.turnEnd();
      expect(hooks.onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ drainStopped: true }));
      core.shutdown();
      expect(await plan).toMatchObject({ behavior: 'deny' });
      expect(promptStore.read(sessionId).prompts[0]?.id).toBe('p');
      expect(promptStore.read(sessionId).notes[0]).toContain('correction');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
