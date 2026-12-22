import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { IDLE_COMPACT_DEFAULT, type EngineEvent } from '@cosyee/shared';
import { Scheduler } from '../../scheduler/index.js';
import { FakeClaude } from '../adapters/claude/fake.js';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { isSessionIdleForRetry } from '../consumers/idle.js';
import { idleCheckText, type IdleCompactRequest, type IdleTurnEnd } from '../consumers/idleCompact.js';
import { MainSessions } from '../consumers/main.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { IdleAdvisor } from './idleAdvisor.js';

const MIN = 60_000;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each(['回收', '保活', '请求压缩', '五分钟', '插话'])('Claude 主用量与 30 分钟回收、50 分钟检查配合，%s', async mode => {
  const root = process.env.COSYEE_HOME!;
  const id = randomUUID();
  vi.stubEnv('COSYEE_CLAUDE', join(root, 'fake-claude'));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const scheduler = new Scheduler();
  scheduler.startForTest();
  const cli = new FakeClaude(root);
  let background = mode !== '回收';
  const adapter = createClaudeAdapter({
    machine: 'local', baseHome: root, version: async () => '2.1.351',
    idle: { scheduler, hasBackground: () => background },
    accounts: {
      listAsync: async () => ({ list: [{ id: 'one', label: 'one', name: null, plan: null,
        loggedIn: true, disabled: false, isDefault: true, active: true }] }),
      dirFor: () => null, activeId: () => 'one', subagentClaudeId: () => 'one',
      sessionAccountState: () => ({ id: 'one', missing: false }),
    },
  });
  const registry = createHostTestRegistry([adapter], {
    machine: 'local', workRoot: root, database: join(root, id + '.sqlite'), spawn: cli.spawn, mcp: [], skills: [],
  });
  const events: EngineEvent[] = [];
  const errors: unknown[] = [];
  const ends: (IdleTurnEnd | undefined)[] = [];
  let compact: IdleCompactRequest | undefined;
  const mains = new MainSessions(registry, () => ({
    onError: error => errors.push(error),
    onEvent(event) {
      events.push(event);
      if (compact && event.kind === 'compaction' && event.data.phase === 'running') host.watch.bindCompact(compact, event);
      const end = host.onEvent(event, mode === '请求压缩' && ends.length === 1 ? '保留原任务' : null);
      if (event.kind !== 'turn.end') return;
      ends.push(end);
      if (!end) host.watch.schedule(id);
      if (end?.compact) {
        compact = end.compact;
        void registry.peekLocal(id)!.invoke('compact', 'start', { focus: compact.focus }).catch(e => errors.push(e));
      }
    },
  }));
  const host = new IdleAdvisor({
    registry, mains, scheduler, now: Date.now,
    setTimer: (fn, ms, value) => setTimeout(fn, ms, value),
    clearTimer: handle => clearTimeout(handle as NodeJS.Timeout),
    store: { get: () => IDLE_COMPACT_DEFAULT, set() {} }, broadcast() {},
    quiescent: sid => !background && isSessionIdleForRetry(sid, mains.peek(sid)!.retryIdle()),
    onError: (_, error) => { errors.push(error); },
  });
  try {
    const main = await mains.open({ type: adapter.type, cwd: root, sessionId: id });
    const session = registry.peekLocal(id)!;
    const history = vi.spyOn(session, 'history');
    const page = vi.spyOn(registry.store, 'page');
    cli.scripts.push([{ kind: 'gate', id: 'usage' }]);
    host.onMessage(id, 'user');
    await main.send({ messageId: 'user', content: [{ type: 'text', text: '开始' }] });
    const proc = cli.processes.at(-1)!;
    const usage = {
      input_tokens: 12_345, output_tokens: 1_655, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 6_000,
      cache_creation: mode === '五分钟' ? { ephemeral_5m_input_tokens: 6_000 } : { ephemeral_1h_input_tokens: 5_000 },
    };
    const assistant = { type: 'assistant', requestId: 'real-usage', message: {
      role: 'assistant', content: [{ type: 'text', text: '结束' }], usage,
    } };
    const at = Date.now();
    proc.send(assistant);
    proc.send({ ...assistant, requestId: 'child', parent_tool_use_id: 'agent',
      message: { ...assistant.message, usage: { ...usage, input_tokens: 600_000 } } });
    cli.wait('usage').release();
    await vi.waitFor(() => expect(ends).toHaveLength(1), { interval: 1 });
    expect(host.advisor(id)).toEqual({ used: 50_000, lastAssistantAt: at,
      ttlMs: mode === '五分钟' ? undefined : 60 * MIN });
    expect(host.watch.size).toBe(mode === '五分钟' ? 0 : 1);
    const until = (ms: number) => vi.advanceTimersByTimeAsync(at + ms - Date.now());
    const reclaim = main.state.lastTurn!.endedAt - at + 30 * MIN;
    await until(reclaim - 1);
    expect(proc.stopped).toBe(false);
    await until(reclaim);
    expect(proc.stopped).toBe(mode === '回收');
    background = false;
    if (mode === '回收') {
      expect(events.some(event => event.kind === 'closed')).toBe(true);
      expect(host.live(id)).toBeUndefined();
      expect(host.advisor(id)).toBeUndefined();
      host.watch.setIdleCompact({ enabled: true });
      expect(host.watch.size).toBe(0);
    }
    if (mode === '插话') {
      host.onMessage(id, 'next');
      cli.scripts.push([{ kind: 'gate', id: 'next' }]);
      await main.send({ messageId: 'next', content: [{ type: 'text', text: '继续' }] });
      proc.send(assistant); // 旧 requestId 由 Claude 归给上轮。
      cli.wait('next').release();
      await vi.waitFor(() => expect(ends).toHaveLength(2), { interval: 1 });
      expect(main.state.usage).toHaveLength(0);
      expect(host.advisor(id)).toBeUndefined();
    }
    const count = cli.requests.length, processes = cli.processes.length;
    await until(50 * MIN - 1);
    expect(cli.requests).toHaveLength(count);
    await until(50 * MIN);
    const check = mode === '保活' || mode === '请求压缩';
    if (check) {
      await vi.waitFor(() => expect(ends).toHaveLength(mode === '请求压缩' ? 3 : 2), { interval: 1 });
      expect(ends[1]).toMatchObject({ quiet: true, resume: false });
      expect(cli.requests[count].messages[0].content).toEqual([{ type: 'text', text: idleCheckText() }]);
      expect(events.some(e => e.kind === 'message' && (e.data as { origin?: string }).origin === 'idle-check')).toBe(true);
    }
    if (mode === '请求压缩') {
      expect(compact).toEqual({ sessionId: id, focus: '保留原任务', origin: 'idle' });
      expect(ends[2]).toEqual({ quiet: true, resume: false });
      expect(cli.requests[count + 1].messages[0].content).toEqual([{ type: 'text', text: '/compact 保留原任务' }]);
      expect(cli.requests).toHaveLength(count + 2);
    } else {
      expect(cli.requests).toHaveLength(count + (check ? 1 : 0));
      expect(cli.processes).toHaveLength(processes);
    }
    expect(registry.store.pending(id)).toEqual([]);
    expect(history).not.toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  } finally {
    host.dispose();
    await mains.dispose();
    await registry.dispose();
    await scheduler.shutdown();
  }
  expect(host.watch.size).toBe(0);
  expect(scheduler.snapshot()).toEqual([]);
});
