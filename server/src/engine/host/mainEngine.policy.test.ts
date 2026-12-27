import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createEngineSessionState, type MainEngineId } from '@cosyee/shared';
import { ClaudeSession } from '../adapters/claude/session.js';
import { Compaction, type CompactionIO } from '../consumers/compaction.js';
import { Session } from '../runtime/session.js';
import { CodexProjection } from './projection.js';
import { createV2MainEngine } from './mainEngine.js';

const matrix = [
  { engine: 'claude', restart: 'Claude Code', awaited: false, rotation: false, focus: true, hook: true, preload: false, projection: false, image: false, ultra: true },
  { engine: 'agy', restart: 'Agy', awaited: true, rotation: true, focus: true, hook: false, preload: true, projection: true, image: false, ultra: false },
  { engine: 'codex', restart: '', awaited: false, rotation: false, focus: true, hook: false, preload: false, projection: true, image: true, ultra: false },
  { engine: 'pi', restart: '', awaited: false, rotation: false, focus: true, hook: false, preload: false, projection: true, image: false, ultra: false },
  { engine: 'codebuddy', restart: '', awaited: false, rotation: false, focus: true, hook: false, preload: false, projection: true, image: false, ultra: false },
  { engine: 'dsh', restart: 'DeepSeek Harness', awaited: true, rotation: false, focus: false, hook: false, preload: false, projection: true, image: false, ultra: false },
  { engine: 'kirocli', restart: '', awaited: false, rotation: false, focus: true, hook: false, preload: false, projection: true, image: false, ultra: false },
] as const;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
});

function fixture(engine: MainEngineId, awaited = false) {
  const sessionId = randomUUID(), cwd = 'synthetic', accountId = 'a';
  const state = createEngineSessionState();
  state.settings = { ...state.settings, model: 'actual', effort: 'high', ultracode: false };
  state.background = [{ taskId: 'task', state: 'running', awaited }];
  const trace: string[] = [];
  const invoke = vi.fn(), onStatus = vi.fn();
  const configure = vi.fn(async () => { trace.push('configure'); return { fields: {} }; });
  const start = vi.fn(async () => { trace.push('start'); return session.live; });
  const session = Object.assign(Object.create(Session.prototype), {
    sessionId, record: { ephemeral: true, native: { kind: 'session', id: 'old' } }, stream: { state },
    registry: { mailbox: { queue: () => [], applyHoldSync() {}, finishCompact() {} } },
    engine: { models: async () => { trace.push('models'); } },
    state: () => state, info: async () => ({ account: { type: engine, accountId }, cwd, model: 'old', effort: 'low' }),
    async *events(_: unknown, { signal }: { signal: AbortSignal }) {
      yield { kind: 'snapshot', sessionId, seq: 1, data: { state, turnMessages: [] } };
      yield { kind: 'compaction', sessionId, seq: 2, ts: 1, data: { phase: 'done' } };
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    configure, invoke, start, close: async () => {}, context: async () => ({ usedTokens: 3, windowTokens: 10, percent: 30 }),
  });
  const main = createV2MainEngine({ engine, accountId, open: async () => session, nativeId: () => undefined,
    init: { sessionId, cwd, config: { model: 'desired', effort: 'low', ultracode: true },
      hooks: { onStatus, onSettings() {}, onExit() {} } } as never });
  cleanup.push(async () => { main.shutdown(); await main.whenClosed(); });
  return { main, session, trace, start, invoke, configure, onStatus };
}

it.each(matrix)('$engine：加载、投影、压缩与发送', async row => {
  const sync = vi.spyOn(CodexProjection.prototype, 'sync').mockResolvedValue(undefined);
  const recover = vi.spyOn(Compaction.prototype, 'recover');
  const { main, session, trace, invoke, configure, onStatus } = fixture(row.engine);
  await main.loadSession!({ allowDuringDrain: true });
  expect(trace).toEqual(row.preload ? ['models', 'configure', 'start'] : ['start']);
  expect(main.config).toMatchObject(row.preload ? { model: 'actual', effort: 'high' } : { model: 'desired', effort: 'low' });
  expect(sync).toHaveBeenCalledTimes(Number(row.projection));
  expect(onStatus.mock.calls.some(([, message]) => message === '超强模式未生效')).toBe(row.ultra);
  main.setConfig({ model: 'old', effort: 'low', ultracode: false });
  await main.initInfo!();
  expect(configure.mock.calls).toEqual(row.ultra ? [[{ ultracode: false }]] : row.preload ? [[{ model: 'desired' }]] : []);
  const text = '@"a.JPG" @"b.txt"';
  const render = (source: string) => session.renderInput({ messageId: 'msg', source, content: [{ type: 'text', text }] }).body.content;
  const body = [...row.hook ? [] : [{ type: 'text', text: expect.stringContaining('【后台任务】') }], { type: 'text', text }];
  expect(render('system')).toEqual(body);
  expect(render('user')).toEqual([...body, ...row.image ? [{ type: 'image', path: 'a.JPG' }] : []]);
  const { io } = recover.mock.instances[0] as unknown as { io: CompactionIO };
  expect(!!io.rotation).toBe(row.rotation);
  if (row.rotation) {
    expect(io.rotation!.current()).toBe('old');
    expect(io.rotation!.completed('old')).toBe(false);
    session.record.native.id = 'new';
    expect(() => io.rotation!.completed('old')).toThrow('无法确认 Agy 压缩结果');
    session.record.native.extra = { pendingSummary: '摘要' };
    expect(io.rotation!.completed('old')).toBe(true);
  }
  await io.compact('重点');
  expect(invoke).toHaveBeenCalledWith('compact', 'start', row.focus ? { focus: '重点' } : {});
  expect(!!session.compactionRecord).toBe(!row.hook);
  const blocked = `压缩会重启 ${row.restart}，请先结束正在运行的后台命令`;
  expect(main.requestCompaction('')).toBe(row.restart ? blocked : undefined);
  const other = fixture(row.engine, true);
  await other.main.initInfo!();
  expect(other.main.requestCompaction('')).toBe(row.awaited ? blocked : undefined);
  if (!row.ultra) await expect(main.request('mcp_status')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('Claude 活动控制：保留原始用量、叠加设置、改名先写记录再转发并传播错误', async () => {
  const { main, session, trace, start } = fixture('claude');
  const rawSettings = vi.fn(async () => ({ model: 'live' }));
  const applyFlagSettings = vi.fn(async () => ({ applied: true }));
  const failure = new Error('拒绝改名');
  session.live = Object.assign(Object.create(ClaudeSession.prototype), {
    rawSettings, applyFlagSettings, rawContext: async () => ({ detail: 'raw' }), mcpStatus: async () => ({ active: true }),
    rename: async (title: string) => { trace.push(title); throw failure; },
  });
  await expect(main.request('get_context_usage')).resolves.toEqual({ detail: 'raw' });
  await expect(main.request('get_settings', { background: true })).resolves.toMatchObject({ model: 'live', effort: 'high' });
  expect(rawSettings).toHaveBeenCalledWith(true);
  await expect(main.request('mcp_status')).resolves.toEqual({ active: true });
  await expect(main.request('apply_flag_settings', { settings: { flag: true } })).resolves.toEqual({ applied: true });
  expect(applyFlagSettings).toHaveBeenCalledWith({ flag: true });
  await expect(main.request('rename_session', { title: '标题' })).rejects.toBe(failure);
  expect(trace).toEqual(['configure', '标题']);
  expect(start).not.toHaveBeenCalled();
});

it('Claude 未运行：查询回落、空状态、设置报错、改名只改记录，合法开关才启动', async () => {
  const { main, start, configure } = fixture('claude');
  await expect(main.request('get_context_usage')).resolves.toEqual({ totalTokens: 3, maxTokens: 10, percentage: 30 });
  await expect(main.request('get_settings')).resolves.toMatchObject({ model: 'actual' });
  await expect(main.request('mcp_status')).resolves.toEqual({});
  await expect(main.request('apply_flag_settings', { settings: [] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(main.request('apply_flag_settings', { settings: {} })).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  await expect(main.request('rename_session', { title: '标题' })).resolves.toEqual({});
  expect(configure).toHaveBeenCalledWith({ title: '标题' });
  await expect(main.request('mcp_toggle', { serverName: '', enabled: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(start).not.toHaveBeenCalled();
  const toggleMcp = vi.fn(async () => ({ ok: true }));
  start.mockResolvedValue(Object.assign(Object.create(ClaudeSession.prototype), { toggleMcp }));
  await expect(main.request('mcp_toggle', { serverName: 'x', enabled: false })).resolves.toEqual({ ok: true });
  expect(toggleMcp).toHaveBeenCalledWith('x', false);
  expect(start).toHaveBeenCalledTimes(1);
});
