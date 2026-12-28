import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createEngineSessionState, type MainEngineId } from '@cosyee/shared';
import { ClaudeSession } from '../adapters/claude/session.js';
import { Compaction, type CompactionIO } from '../../session/coordinator/compaction.js';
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
    isTemporaryModeEvent: () => false,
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
  if (row.ultra) await main.configureLive({ ultracode: false }, () => true);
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
    expect(() => io.rotation!.completed('old')).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    session.record.native.extra = { pendingSummary: ' \t\n' };
    expect(() => io.rotation!.completed('old')).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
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

it.each(['agy', 'codex', 'pi', 'codebuddy', 'dsh', 'kirocli'] as const)('%s：拒绝三种专属控制，保留通用查询与改名', async engine => {
  vi.spyOn(CodexProjection.prototype, 'sync').mockResolvedValue(undefined);
  const { main, configure, start } = fixture(engine);
  await expect(main.request('mcp_status')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(main.request('mcp_toggle', { serverName: 'x', enabled: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(main.request('apply_flag_settings', { settings: {} })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(main.request('get_context_usage')).resolves.toEqual({ totalTokens: 3, maxTokens: 10, percentage: 30 });
  await expect(main.request('get_settings')).resolves.toMatchObject({ model: 'actual', effort: 'high' });
  await expect(main.request('rename_session', { title: '标题' })).resolves.toEqual({});
  expect(configure).toHaveBeenCalledWith({ title: '标题' });
  expect(start).not.toHaveBeenCalled();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it.each([['响应先', 'low'], ['事件先', 'high']] as const)('Claude 设置：%s，按原始响应续体取快照', async (order, effort) => {
  const { session, main } = fixture('claude');
  const response = deferred<{ model: string }>(), reading = deferred<void>();
  const event = deferred<IteratorResult<unknown>>();
  session.live = Object.assign(Object.create(ClaudeSession.prototype), {
    rawSettings() { reading.resolve(); return response.promise; },
  });
  // 直接兑现 next()，避免异步生成器在两个相邻续体之间插入额外微任务。
  session.events = (_: unknown, { signal }: { signal: AbortSignal }) => {
    let seq = 0;
    const end = deferred<IteratorResult<unknown>>();
    signal.addEventListener('abort', () => end.resolve({ done: true, value: undefined }), { once: true });
    return { [Symbol.asyncIterator]() { return this; }, next() {
      if (++seq === 1) return Promise.resolve({ done: false, value: { kind: 'snapshot', seq, sessionId: session.sessionId,
        data: { state: createEngineSessionState({ settings: { effort: 'low' } }), turnMessages: [] } } });
      return seq === 2 ? event.promise : end.promise;
    } };
  };
  const result = main.request('get_settings');
  await reading.promise;
  const update = () => event.resolve({ done: false, value: { kind: 'settings', seq: 2, sessionId: session.sessionId, data: { effort: 'high' } } });
  if (order === '事件先') update();
  response.resolve({ model: 'live' });
  if (order === '响应先') update();
  await expect(result).resolves.toEqual({ model: 'live', effort });
  await expect(main.request('get_settings')).resolves.toEqual({ model: 'live', effort: 'high' });
});

it.each(['成功', '失败'])('Claude 改名等待 configure %s 后决定是否转发', async outcome => {
  const { main, session, configure } = fixture('claude');
  const entered = deferred<void>(), release = deferred<void>(), failure = new Error('写入失败');
  const rename = vi.fn(async () => {});
  session.live = Object.assign(Object.create(ClaudeSession.prototype), { rename });
  configure.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    if (outcome === '失败') throw failure;
    return { fields: {} };
  });
  const result = main.request('rename_session', { title: '新标题' });
  await entered.promise;
  expect(rename).not.toHaveBeenCalled();
  release.resolve();
  if (outcome === '失败') {
    await expect(result).rejects.toBe(failure);
    expect(rename).not.toHaveBeenCalled();
  } else {
    await expect(result).resolves.toEqual({});
    expect(rename).toHaveBeenCalledWith('新标题');
  }
});

it.each(['已退出', '空响应'])('Claude live 仍在但%s：设置与上下文回落', async mode => {
  const { main, session } = fixture('claude');
  session.live = Object.assign(Object.create(ClaudeSession.prototype), mode === '已退出' ? { exited: true } : {
    rawSettings: async () => null, rawContext: async () => null,
  });
  await expect(main.request('get_settings')).resolves.toMatchObject({ model: 'actual', effort: 'high' });
  await expect(main.request('get_context_usage')).resolves.toEqual({ totalTokens: 3, maxTokens: 10, percentage: 30 });
  if (mode === '已退出') {
    await expect(main.request('mcp_status')).resolves.toEqual({});
    await expect(main.request('apply_flag_settings', { settings: {} })).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    await expect(main.request('mcp_toggle', { serverName: 'x', enabled: true })).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    await expect(main.request('rename_session', { title: '标题' })).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  }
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
