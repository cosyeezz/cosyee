import { expect, it, vi } from 'vitest';
import { delegateCompactTokens } from '../engine/shared/compact.js';
import { RunAttempt } from './attempt.js';
import type { DelegateBackend } from './backend.js';
import { TAIL_MAX, TURN_TEXT_MAX } from './format.js';
import { JobTable, newGen } from './job.js';
import type { DelegateCtx } from './jobTypes.js';
import { RunUpdates, type ItemUpdates } from './updates.js';

function setup() {
  const runner = { id: 'fake', compact: vi.fn() } as unknown as DelegateBackend;
  const table = new JobTable(vi.fn());
  const job = table.create({ cwd: 'dir', backend: runner } as DelegateCtx, 'tu', '任务', 'dlg_a', {
    name: 'agent', description: '', prompt: 'prompt', source: 'builtin', omitClaudeMd: false, omitGitStatus: false,
  }, () => 1, () => null);
  const gen = job.gen;
  const tried = new RunAttempt(runner, 'a', 's');
  job.state = 'running';
  job.cur = tried.ctl;
  const host = {
    persistence: { getId: vi.fn(), schedulePersist: vi.fn() }, steerWaitMs: 30000, longContextTokens: 2, warnTokens: 3,
    draining: vi.fn(() => false), changed: vi.fn(), tailChanged: vi.fn(), normFilePath: vi.fn((path: string) => path),
    scheduleDrainCancel: vi.fn(), reportLongContext: vi.fn(), warnTokensExceeded: vi.fn(),
  };
  const updates = new RunUpdates(host);
  const item: ItemUpdates = {
    job, gen, options: {}, progress: null, toolUseId: 'tu', emit: vi.fn(), now: () => 1, ctxCwd: 'dir',
    compactPhase: undefined, compactFiredThisItem: false, live: () => job.gen === gen && job.state === 'running', markRunning: vi.fn(),
  };
  const session = vi.fn();
  const route = () => updates.route(item, tried, undefined);
  const cb = updates.callbacks(item, tried, route, session);
  return { job, gen, tried, host, updates, item, route, cb, session, table };
}

it.each([false, true])('控制器已清空时停止确认只为本代推送证据，已换代=%s', replaced => {
  const { job, tried, cb, host, table } = setup();
  tried.ctl.abort();
  job.cur = null;
  if (replaced) job.gen = newGen();
  job.state = 'stopped';
  cb.onStopEvidence!('interrupted');
  expect(host.changed).toHaveBeenCalledTimes(replaced ? 0 : 1);
  expect(table.list()[0]?.stopEvidence).toBe(replaced ? undefined : 'interrupted');
});

it.each([['停止', 1], ['暂停作废', 0], ['换代', 0]] as const)('%s后才到的会话登记 %i 次', (mode, times) => {
  const { job, gen, cb, session } = setup();
  job.state = mode === '停止' ? 'stopped' : 'resuming';
  if (mode === '暂停作废') gen.retired = true;
  if (mode === '换代') job.gen = newGen();
  cb.onSession!('late', 'b');
  expect(session).toHaveBeenCalledTimes(times);
  expect(gen.activeBackendSessionId === 'late').toBe(times === 1);
});

it('流式文字同步截取上限和尾巴，每段只触发一次尾部变化', () => {
  const { job, cb, host, tried } = setup();
  const text = 'a'.repeat(TURN_TEXT_MAX) + 'b'.repeat(TAIL_MAX);
  expect(cb.onUpdate!({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })).toBeUndefined();
  expect(job.turnText).toBe(text.slice(-TURN_TEXT_MAX));
  expect(job.tail).toBe(text.slice(-TAIL_MAX));
  expect(host.tailChanged).toHaveBeenCalledTimes(1);
  expect(host.changed).not.toHaveBeenCalled();
  expect(tried.sawText).toBe(true);
  expect(tried.started).toBe(false);
});

it.each(['排空', '压缩', '追加'])('最后一个工具结束只触发最高优先级：%s', mode => {
  const { job, cb, host, tried } = setup();
  host.draining.mockReturnValue(mode === '排空');
  const update = cb.onUpdate!;
  for (const id of ['a', 'b']) update({ sessionUpdate: 'tool_call', toolCallId: id });
  job.pendingCompact = mode !== '追加';
  job.pendingSteer = true;
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'failed' });
  expect(host.scheduleDrainCancel).not.toHaveBeenCalled();
  expect(tried.ctl.signal.aborted).toBe(false);
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' });
  expect(host.scheduleDrainCancel).toHaveBeenCalledTimes(mode === '排空' ? 1 : 0);
  expect(job.compactAborted.has(tried.ctl)).toBe(mode === '压缩');
  expect(job.steered.has(tried.ctl)).toBe(mode === '追加');
  expect(job.pendingCompact).toBe(mode === '排空');
  expect(job.pendingSteer).toBe(mode === '排空');
});

it('工具重复开始只计一次，结果补差；结束沿用开始的文件类型', () => {
  const { job, cb, host, tried, updates } = setup();
  for (let n = 0; n < 2; n++) cb.onUpdate!({ sessionUpdate: 'tool_call', toolCallId: 1, kind: 'edit' });
  cb.onUpdate!({ sessionUpdate: 'tool_call_update', toolCallId: 1, status: 'completed', locations: [{ path: 'file' }] });
  expect(host.normFilePath).toHaveBeenCalledWith('file', 'dir');
  expect(job.filesChanged.has('file')).toBe(true);
  expect(job.toolCalls).toBe(1);
  updates.reconcileTools(job, tried, 3);
  expect(job.toolCalls).toBe(3);
  expect(host.persistence.schedulePersist).toHaveBeenCalledTimes(1);
});

it.each(['queue', 'steer'] as const)('%s 入队即请求保存，早于控制器中断', mode => {
  const { job, tried, host, updates } = setup();
  host.persistence.getId.mockReturnValue({ sessionId: 'session' });
  host.persistence.schedulePersist.mockImplementation(() => {
    expect(job.queue).toEqual([{ text: '追加', visible: true, steer: mode === 'steer' }]);
    expect(tried.ctl.signal.aborted).toBe(false);
  });
  expect(updates.append(job, '追加', mode)).toBe(mode);
  expect(host.persistence.schedulePersist.mock.calls).toEqual([[true]]);
  expect(tried.ctl.signal.aborted).toBe(mode === 'steer');
});

it('路线相同不重发，实际模型变化后发一次，回退不重复存提示', () => {
  const { item, route, updates, cb } = setup();
  route();
  route();
  cb.onModel!({ model: 'm' });
  cb.onModel!({ model: 'm' });
  expect(item.emit).toHaveBeenCalledTimes(2);
  updates.recordPrompt(item, 'fake', 'context', null, true);
  updates.recordPrompt(item, 'other', 'context', null, true);
  expect(item.emit).toHaveBeenCalledTimes(3);
});

it('同条回放低高点不重复压缩，交接不解锁，续接回落才解锁', () => {
  const { job, item, cb, tried, updates } = setup();
  const usage = (input: number) => cb.onUsage!({ id: 'pt', turn: 1, input, read: 0, create: 0, rate: 0 }, null);
  const high = delegateCompactTokens();
  usage(high);
  usage(1);
  usage(high);
  expect(item.emit).toHaveBeenCalledTimes(1);
  expect(job.compactAwaitDrop).toBe(true);
  item.compactFiredThisItem = false;
  item.compactPhase = 'handoff';
  usage(1);
  expect(job.compactAwaitDrop).toBe(true);
  job.compactAwaitDrop = false;
  usage(high);
  expect(item.emit).toHaveBeenCalledTimes(1);
  item.compactPhase = 'resume';
  job.compactAwaitDrop = true;
  usage(high);
  expect(item.emit).toHaveBeenCalledTimes(1);
  usage(1);
  usage(high);
  expect(item.emit).toHaveBeenCalledTimes(2);
  expect(tried.usagePoints).toBe(8);
  expect(updates.append(job, 'later', 'steer')).toBe('queue');
});

it('换代后迟到进度、会话、模型与进程回调不更新新任务', () => {
  const { job, cb, host, item, session } = setup();
  const next = job.gen = newGen();
  cb.onUpdate!({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } });
  cb.onPid!(12);
  cb.onSession!('late', 'b');
  cb.onModel!({ model: 'late' });
  expect(host.tailChanged).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  expect(item.emit).not.toHaveBeenCalled();
  expect(next.activePid).not.toBe(12);
  expect(next.activeBackendSessionId).not.toBe('late');
});
