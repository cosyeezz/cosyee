import { afterEach, expect, it, vi } from 'vitest';
import type { Json } from '../../transcript.js';
import { createAgyEngine } from './index.js';
import type { Turn } from './turn.js';
import { TranscriptStore } from '../kit/transcript.js';
import { scheduler } from '../../scheduler/index.js';

const config = { model: 'gemini-4-hydrogen-low', effort: 'low' } as const;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function setup(withUsage = true, text = 'work') {
  const hooks = { onEvent: vi.fn(), onStatus: vi.fn(), onExit: vi.fn(), onSettings: vi.fn(), onTurnEnd: vi.fn() };
  const due = vi.fn(() => true);
  const onContext = vi.fn();
  const engine = createAgyEngine({ sessionId: 'local', cwd: '.', isNew: true, config, hooks, shouldPauseForCompact: due },
    { agyPath: '', accountDir: null, onNativeId: vi.fn(), onContext });
  const append = vi.spyOn(TranscriptStore.prototype, 'append').mockResolvedValue();
  let resolve!: (value: Json) => void;
  let reject!: (error: Error) => void;
  const write = vi.fn();
  const replies: ((value: Json) => void)[] = [];
  const call = vi.fn(() => new Promise<Json>((ok, fail) => { replies.push(ok); resolve = ok; reject = fail; }));
  // 只替换启动与传输，不启动 ACP、HTTP 桥或写入真实会话。
  Object.assign(engine, { startup: Promise.resolve(), connected: true, sid: 'native', sent: { ...config, permissionMode: 'auto' },
    proc: { call, write }, local: { streak: { reset: vi.fn() } }, mcp: { currentAppend: () => '', names: [], tools: async () => [],
      runningTools: () => [], toolEnd: vi.fn() } });
  engine.start();
  engine.send(text, config);
  await tick();
  expect(call).toHaveBeenCalledTimes(1);
  const driver = engine as unknown as { current: Turn; syncJobs(): boolean };
  const { current } = driver;
  const tool = (toolCallId: string, status = 'completed') => current.update({ sessionUpdate: 'tool_call', toolCallId, status, name: 'read' });
  const usage = () => current.update({ sessionUpdate: 'usage_update', used: 90, size: 100 });
  const end = async (stopReason = 'cancelled', beforeFinish?: () => void) => {
    if (stopReason === 'error') reject(Error('failed'));
    else resolve({ stopReason });
    await tick();
    if (beforeFinish) {
      expect(hooks.onTurnEnd).not.toHaveBeenCalled();
      beforeFinish();
      await tick();
    }
    expect(hooks.onTurnEnd).toHaveBeenCalledTimes(1);
    return hooks.onTurnEnd.mock.calls[0][0];
  };
  if (withUsage) usage();
  return { engine, due, tool, usage, end, append, write, call, replies, driver, onContext, hooks };
}

async function compactTurn(before = 162349, command = '/compact') {
  const f = await setup(false);
  const sample = (used: number, size = 1_000_000) => f.driver.current.update({ sessionUpdate: 'usage_update', used, size });
  sample(before);
  await f.end('end_turn');
  f.engine.send(command, config, undefined, undefined, command === '/compact' ? 'compact-request' : undefined);
  await tick();
  const start = (name = 'read', toolCallId = 'business') => f.driver.current.update({
    sessionUpdate: 'tool_call', toolCallId, status: 'in_progress', name,
  });
  const boundaries = () => f.hooks.onEvent.mock.calls.map(([e]) => e).filter(e => e.subtype === 'compact_boundary');
  return { ...f, sample, start, boundaries };
}

it.each([true, false])('publishes a single compact boundary inside a live prompt, usage first: %s', async usageFirst => {
  const { sample, start, boundaries, driver, engine, replies, hooks, write, due } = await compactTurn();
  due.mockReturnValue(false);
  sample(276334);
  if (usageFirst) sample(47290);
  else start();
  expect(boundaries()).toHaveLength(0);
  if (usageFirst) start();
  else sample(47290);
  expect(boundaries()).toMatchObject([{ compact_metadata: { pre_tokens: 162349, post_tokens: 47290, resumed_in_turn: true } }]);
  expect(engine.status).toBe('running');
  expect(engine.compactedAt).toBeGreaterThan(0);
  sample(60262);
  driver.current.update({ sessionUpdate: 'tool_call_update', toolCallId: 'business', status: 'completed' });
  await tick();
  expect(replies).toHaveLength(2);
  expect(write).not.toHaveBeenCalled();
  engine.send('follow up', config);
  await tick();
  expect(replies).toHaveLength(3);
  driver.current.update({ sessionUpdate: 'agent_message_chunk', content: { text: 'done' } });
  replies[1]({ stopReason: 'end_turn' });
  replies[2]({ stopReason: 'end_turn' });
  await tick();
  expect(hooks.onTurnEnd.mock.calls[1][0]).toMatchObject({ compactedInTurn: true, resumedAfterCompact: true });
  expect(boundaries()).toHaveLength(1);
});

it('rearms after an in-turn compact, ignores replay, and pauses once per fresh threshold crossing', async () => {
  const { sample, start, driver, engine, replies, hooks, write, boundaries, onContext, due } = await compactTurn(322316);
  due.mockImplementation(() => (onContext.mock.calls.at(-1)?.[0] ?? 0) >= 150000);
  for (let cycle = 1; cycle <= 2; cycle++) {
    sample(338260);
    sample(59907);
    start();
    driver.current.update({ sessionUpdate: 'tool_call_update', toolCallId: 'business', status: 'completed' });
    sample(338260);
    sample(cycle === 1 ? 322316 : 310866);
    await tick();
    expect(boundaries()).toHaveLength(cycle);
    expect(write).toHaveBeenCalledTimes(cycle - 1);
    expect(onContext).toHaveBeenLastCalledWith(59907, 1000000);
    start('read', 'next');
    sample(310866 + cycle - 1);
    await tick();
    expect(write).toHaveBeenCalledTimes(cycle - 1);
    driver.current.update({ sessionUpdate: 'tool_call_update', toolCallId: 'next', status: 'completed' });
    await tick();
    expect(write).toHaveBeenCalledTimes(cycle);
    replies[cycle]({ stopReason: 'cancelled' });
    await tick();
    expect(hooks.onTurnEnd.mock.calls[cycle][0]).toMatchObject({
      ok: true, pausedForCompact: true, compactedInTurn: true, resumedAfterCompact: true,
    });
    if (cycle === 1) {
      engine.send('/compact', config, undefined, undefined, 'compact-request');
      await tick();
    }
  }
});

it.each(['zero', 'no baseline', 'window', 'model', 'relative', 'absolute', 'summary', 'ordinary', 'cancel', 'error',
  'mcp__cosyee__record_decision', 'request_compaction'])('rejects insufficient compact evidence: %s', async reason => {
  const before = reason === 'absolute' ? 50000 : reason === 'no baseline' ? 0 : 162349;
  const { sample, start, boundaries, driver, engine, replies } = await compactTurn(before, reason === 'ordinary' ? 'work' : '/compact');
  sample(276334);
  if (reason === 'model') driver.current.setModel('another');
  if (reason === 'cancel') engine.interrupt();
  if (reason === 'error') driver.current.error = 'failed';
  if (reason === 'summary') driver.current.result({ usage: { inputTokens: 47290 } });
  else sample(reason === 'relative' ? 105000 : reason === 'absolute' ? 25000 : reason === 'zero' ? 0 : 47290,
    reason === 'window' ? 500000 : 1_000_000);
  start(reason.includes('_') ? reason : 'read');
  expect(boundaries()).toHaveLength(0);
  expect(engine.compactedAt).toBe(0);
  replies[1]({ stopReason: 'cancelled' });
  await tick();
  expect(boundaries()).toHaveLength(0);
});

it('waits for parallel results and persisted history, then yields the unsent queue once', async () => {
  const { engine, tool, usage, end, append, write, call } = await setup();
  usage();
  await tick();
  expect(write).not.toHaveBeenCalled();
  tool('a', 'pending'); tool('b', 'pending'); tool('a');
  await tick();
  expect(write).not.toHaveBeenCalled();
  let saved!: () => void;
  append.mockReturnValue(new Promise<void>(resolve => { saved = resolve; }));
  tool('b');
  await tick();
  expect(write).not.toHaveBeenCalled();
  saved();
  await tick();
  usage(); tool('b');
  engine.send('next', config, 'next');
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith({ method: 'session/cancel', params: { sessionId: 'native' } });
  expect(await end()).toMatchObject({ ok: true, interrupted: false, pausedForCompact: true });
  expect(call).toHaveBeenCalledTimes(1);
  expect(engine.reclaimStdinQueued()).toMatchObject([{ id: 'next', text: 'next' }]);
  engine.clearHeldForRestart();
  expect(engine.canReset()).toBe(true);
});

it.each(['end_turn', 'error', 'interrupt', 'expired'])('does not resume after %s', async outcome => {
  const { engine, tool, end, write } = await setup();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  tool('a');
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
  if (outcome === 'interrupt') engine.interrupt();
  if (outcome === 'expired') vi.advanceTimersByTime(6000);
  const info = await end(outcome === 'interrupt' || outcome === 'expired' ? 'cancelled' : outcome);
  expect(info.pausedForCompact).toBeUndefined();
  expect(info.interrupted).toBe(outcome === 'interrupt');
  if (outcome === 'expired') expect(info.ok).toBe(false);
  expect(engine.alive).toBe(true);
});

it.each([true, false])('pauses after steer without replay, first prompt already settled: %s', async settled => {
  const { engine, call, replies, tool, write, end } = await setup();
  engine.send('follow up', config, 'steer');
  await tick();
  expect(call).toHaveBeenCalledTimes(2);
  if (settled) replies[0]({ stopReason: 'end_turn' });
  await tick();
  tool('a');
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
  if (!settled) replies[0]({ stopReason: 'end_turn' });
  expect(await end()).toMatchObject({ ok: true, pausedForCompact: true });
  expect(engine.reclaimStdinQueued()).toEqual([]);
  expect(call).toHaveBeenCalledTimes(2);
});

it('ignores replayed context after successful compact until a distinct sample arrives', async () => {
  const { engine, driver, end, onContext, write, replies } = await setup(true, '/compact');
  driver.current.update({ sessionUpdate: 'agent_message_chunk', content: { text: 'summary' } });
  expect((await end('end_turn')).compactedInTurn).toBe(true);
  onContext.mockClear();
  engine.send('continue', config);
  await tick();
  driver.current.update({ sessionUpdate: 'usage_update', used: 90, size: 100 });
  driver.current.update({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'completed', name: 'read' });
  await tick();
  expect(onContext).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  driver.current.update({ sessionUpdate: 'usage_update', used: 91, size: 100 });
  await tick();
  expect(onContext).toHaveBeenCalledWith(91, 100);
  expect(write).toHaveBeenCalledTimes(1);
  replies[1]({ stopReason: 'cancelled' });
  await tick();
});

it('does not pause on stale due without usage in this turn', async () => {
  const { tool, end, write } = await setup(false);
  tool('a');
  await tick();
  expect(write).not.toHaveBeenCalled();
  expect((await end('end_turn')).pausedForCompact).toBeUndefined();
});

it('rechecks due and live tools after writes; late usage can trigger a fresh check', async () => {
  const { tool, usage, end, due, write } = await setup();
  tool('a'); due.mockReturnValue(false);
  await tick();
  due.mockReturnValue(true); usage(); tool('b', 'pending');
  await tick();
  expect(write).not.toHaveBeenCalled();
  due.mockReturnValue(false); tool('b');
  await tick();
  due.mockReturnValue(true); usage();
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
  expect((await end()).pausedForCompact).toBe(true);
});

it('keeps unsent messages paused if the user stops before cancel acknowledgement', async () => {
  const { engine, tool, usage, end, write } = await setup();
  usage(); tool('a');
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
  engine.send('next', config, 'q');
  engine.interrupt();
  expect(await end()).toMatchObject({ interrupted: true, ok: false });
  expect(engine.queueItems()).toMatchObject([{ id: 'q', held: 'paused' }]);
});

it('user stop during final history write wins over confirmed cancel', async () => {
  const { engine, tool, end, append, write } = await setup();
  tool('a');
  await tick();
  let saved!: () => void;
  append.mockReturnValue(new Promise<void>(resolve => { saved = resolve; }));
  const info = await end('cancelled', () => { engine.interrupt(); saved(); });
  expect(info).toMatchObject({ ok: false, interrupted: true });
  expect(info.pausedForCompact).toBeUndefined();
  expect(write).toHaveBeenCalledTimes(1);
});

it('keeps 12 background jobs and their poll alive through pause, checklist, compact and continuation', async () => {
  const { engine, driver, tool, write, end, replies, hooks } = await setup();
  const active = Array.from({ length: 12 }, () => ({ state: 'running', background: true }));
  const jobs = { list: () => active, abortAll: vi.fn() };
  Object.assign(engine, { jobs });
  const poll = vi.spyOn(scheduler, 'upsertKeyed').mockReturnValue('test-poll');
  const unregister = vi.spyOn(scheduler, 'unregister').mockImplementation(() => false);
  driver.syncJobs();
  tool('a');
  await tick();
  expect(write).toHaveBeenCalledTimes(1);
  expect(() => engine.inject('result', config)).toThrow('正在暂停');
  expect(await end()).toMatchObject({ ok: true, pausedForCompact: true });
  expect(engine.canReset()).toBe(false);
  for (const [text, origin] of [['check', 'compact-check'], ['/compact', 'compact-request']] as const) {
    engine.send(text, config, undefined, undefined, origin);
    await tick();
    driver.current.update({ sessionUpdate: 'agent_message_chunk', content: { text: 'done' } });
    replies.at(-1)!({ stopReason: 'end_turn' });
    await tick();
    expect(engine.status).toBe('idle');
    expect(engine.waitingDetail(true)).toMatchObject({ delegates: 12, awaited: 12 });
  }
  expect(hooks.onTurnEnd).toHaveBeenCalledTimes(3);
  expect(poll).toHaveBeenCalledTimes(1);
  expect(unregister).not.toHaveBeenCalled();
  expect(jobs.abortAll).not.toHaveBeenCalled();
  engine.send('continue', config, undefined, undefined, 'continue');
  await tick();
  engine.inject('result', config);
  await tick();
  expect(replies).toHaveLength(5);
  for (const reply of replies.slice(3)) reply({ stopReason: 'end_turn' });
  await tick();
  expect(engine.waitingDetail()).toMatchObject({ delegates: 12, awaited: 12 });
  active.length = 0;
  driver.syncJobs();
  expect(engine.status).toBe('idle');
  expect(unregister).toHaveBeenCalledWith('test-poll');
});

it.each(['card', 'background', 'persistent', 'foreground', 'drain', 'compact', 'injection', 'origin'])('does not cancel with %s', async conflict => {
  const { engine, tool, usage, end, write } = await setup();
  tool('a');
  if (conflict === 'card') void engine.openCard({ kind: 'question', input: { questions: [{ question: 'ok?', options: [] }] } });
  if (conflict === 'background') engine.setBackground(1, 1);
  if (conflict === 'persistent') engine.setBackground(0, 0, 1);
  if (conflict === 'foreground') Object.assign(engine, { jobs: { list: () => [{ state: 'running', background: false }] } });
  if (conflict === 'drain') engine.setDraining(true, 'account');
  if (conflict === 'compact') engine.requestCompaction();
  if (conflict === 'injection') {
    Object.assign(engine, { connected: false });
    engine.inject('note', config);
    Object.assign(engine, { connected: true });
  }
  if (conflict === 'origin') engine.send('check', config, 'check', 'later', 'compact-check');
  usage();
  await tick();
  expect(write).not.toHaveBeenCalled();
  if (conflict === 'background' || conflict === 'persistent') engine.setBackground(0);
  if (conflict === 'injection' || conflict === 'origin') engine.interrupt();
  expect((await end('end_turn')).pausedForCompact).toBeUndefined();
});
