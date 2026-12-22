import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CapabilityService } from '../../capabilities/service.js';
import type { Json } from '../../transcript.js';
import { createDecisionHost } from '../host/decisions.js';
import { PRECOMPACT_PROMPT } from '../../notes/index.js';
import { DecisionStore } from '../../claude/decisionStore.js';
import { engineRpc } from '../kit/mcpBridge.js';
import { TranscriptStore } from '../kit/transcript.js';
import { createPiEngine, piCanonicalToolOrder, type PiEngine } from './index.js';

const statusMock = vi.hoisted(() => ({
  caps: {} as Record<string, { levels: string[]; defaultEffort?: string; effortDescriptions?: Record<string, string> }>,
  ensure: vi.fn(async (_dir: string, _refresh?: boolean) => {}),
}));
vi.mock('../../accounts/pi-status.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../accounts/pi-status.js')>();
  return { ...orig, ensurePiCustomCapabilities: statusMock.ensure, readPiCapabilities: () => statusMock.caps };
});

const config = { model: 'test/one', effort: 'low' } as const;
let cwd: string;
let engine: PiEngine;
let decisionStore: DecisionStore;
let events: Json[];
let lifecycle: EventEmitter;
const stopped = vi.fn();
const ended = vi.fn();
const native = vi.fn();
const context = vi.fn();
const settings = vi.fn();

function make(isNew = true, extraEnv?: Record<string, string>, deny?: string[],
  cfg: Parameters<typeof createPiEngine>[0]['config'] = config,
  capabilities?: Parameters<typeof createPiEngine>[0]['capabilities'],
  compression?: Parameters<typeof createPiEngine>[0]['compression']) {
  const signals = lifecycle = new EventEmitter();
  decisionStore = new DecisionStore(cwd);
  return createPiEngine({
    sessionId: 'pi-test', cwd, config: cfg, isNew, decisionStore, capabilities,
    ...(compression ? { compression, decisions: createDecisionHost({ store: decisionStore, notesPrompts: true }) } : {}),
    ...(deny ? { flagSettings: () => ({ permissions: { deny } }) } : {}),
    extraEnv: () => ({ COSYEE_BROWSER_CALLER: 'test', ...extraEnv }),
    hooks: {
      onEvent(e) {
        events.push(e as Json);
        if ((e as Json).subtype === 'init') signals.emit('init');
      },
      onTurnEnd(info) {
        ended(info);
        signals.emit('turnEnd');
      },
      onPrompts(items) { if (items[0]?.kind === 'plan') signals.emit('plan'); },
      onStopped: stopped, onStatus: vi.fn(), onSettings: settings,
      onExit() { signals.emit('exit'); },
    },
  }, {
    piPath: fileURLToPath(new URL('./fake-pi.mjs', import.meta.url)),
    accountDir: path.join(cwd, 'agent'), sessionFile: path.join(cwd, 'session.jsonl'),
    onNativeId: native, onContext: context,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-test-'));
  vi.stubEnv('COSYEE_HOME', cwd);
  events = [];
  statusMock.caps = {};
  engine = make();
});

async function close() {
  if (engine.exited) return;
  const exited = once(lifecycle, 'exit');
  engine.shutdown();
  await exited;
  expect(engine.exited).toBe(true);
}

afterEach(async () => {
  try {
    await close();
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function read(file = path.join(cwd, 'rpc.jsonl')): Json[] {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

async function idle() {
  if (engine.status !== 'idle') await once(lifecycle, 'turnEnd');
  expect(engine.status).toBe('idle');
  // agent_settled 先于最后几条异步写盘。与 PiEngine.rewind 一样等待当前 writer 的队列。
  await engine['store'].append({});
}

it('启动、图片、隐藏提示、流式思考和工具、续接', async () => {
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'local rule');
  fs.writeFileSync(path.join(cwd, 'img.png'), 'abc');
  engine.addPendingNote('note');
  engine.send('@"img.png"', config, 'first');
  await idle();
  expect(stopped).not.toHaveBeenCalled();
  expect(read()[0]).toMatchObject({ prompt: expect.stringContaining('local rule'), session: 'pi-test', caller: 'test' });
  expect(read().find(r => r.msg)).toMatchObject({ msg: { display: false, content: 'note' }, options: { deliverAs: 'nextTurn' } });
  expect(read().find(r => r.images)?.images[0]).toMatchObject({ mimeType: 'image/png', data: 'YWJj' });
  expect(events.some(e => e.event?.delta?.type === 'input_json_delta')).toBe(true);
  expect(events.some(e => e.type === 'tool_progress')).toBe(true);
  expect(events.filter(e => e.type === 'assistant').map(e => e.message.content[0].type)).toEqual(['thinking', 'text', 'tool_use']);
  const file = new TranscriptStore(engine.sessionId, cwd).file;
  expect(read(file).at(-1)?.message.content[0].type).toBe('tool_result');
  expect(read(file).find(r => r.uuid === 'first')).toBeDefined();
  await close();
  engine = make(false);
  expect(await engine.caps.models()).toEqual([
    { id: 'test/one', name: 'one' }, { id: 'test/two', name: 'two' }, { id: 'test/plain', name: 'plain' },
  ]);
  expect(native.mock.calls[1]).toEqual(native.mock.calls[0]);
});

it('运行中换模型、仅变化时设置思考档、插话与排队', async () => {
  const ready = once(lifecycle, 'init');
  engine.send('hold', config);
  await ready;
  const next = { ...config, model: 'test/two' };
  engine.setConfig(next);
  const high = { ...next, effort: 'high' } as const;
  engine.setConfig(high);
  engine.send('later', high, 'b', 'later');
  engine.send('now', high, 'c', 'next');
  await idle();
  expect(read().filter(r => r.type).map(r => r.type)).toEqual([
    'get_state', 'get_available_thinking_levels', 'prompt', 'set_model', 'get_available_thinking_levels',
    'set_thinking_level', 'get_state', 'get_available_thinking_levels', 'set_thinking_level', 'get_state',
    'get_available_thinking_levels', 'steer', 'get_available_thinking_levels', 'prompt',
  ]);
});

it('配置模型与强度后回读实际值并上报；不支持的档位报错且不假成功', async () => {
  await engine.initInfo();
  settings.mockClear();
  await engine['configure']({ ...config, effort: 'high' });
  expect(settings).toHaveBeenLastCalledWith({ model: 'test/one', effort: 'high' });
  settings.mockClear();
  await expect(engine['configure']({ ...config, effort: 'xhigh' })).rejects.toThrow('不支持');
  expect(settings).not.toHaveBeenCalled();

  settings.mockClear();
  await engine['configure']({ ...config, model: 'test/two', effort: 'xhigh' });
  expect(settings).toHaveBeenLastCalledWith({ model: 'test/two', effort: 'xhigh' });
  expect(read().filter(r => r.type).slice(-4).map(r => r.type)).toEqual([
    'set_model', 'get_available_thinking_levels', 'set_thinking_level', 'get_state',
  ]);
});

it('回读发现 Pi 未采用指定档位时报错', async () => {
  await close();
  engine = make(true, { FAKE_PI_IGNORE_LEVEL: '1' });
  await engine.initInfo();
  statusMock.caps = {};
  settings.mockClear();
  await expect(engine['configure']({ ...config, effort: 'high' })).rejects.toThrow('没有采用指定思考档位');
  expect(settings).not.toHaveBeenCalled();
});

it('能力刷新后已有会话在下次配置时重读能力，不重启进程', async () => {
  await engine.initInfo();
  settings.mockClear();
  statusMock.caps = { one: { levels: ['off', 'low'] } };
  await expect(engine['configure']({ ...config, effort: 'high' })).rejects.toThrow('不支持');
  statusMock.caps = { one: { levels: ['off', 'high'] } };
  await engine['configure']({ ...config, effort: 'high' });
  expect(settings).toHaveBeenLastCalledWith({ model: 'test/one', effort: 'high' });
  expect(native).toHaveBeenCalledTimes(1);
});

it('恢复时会校验配置强度，非推理模型仅 off 无强度选项', async () => {
  await close();
  engine = make(false, { FAKE_PI_MODELS: JSON.stringify([
    { provider: 'test', id: 'plain', name: 'plain', reasoning: false, contextWindow: 32000 },
  ]) });
  const plain = { ...config, model: 'test/plain' };
  await engine.initInfo();
  statusMock.caps = { plain: { levels: [] } };
  await expect(engine['configure'](plain)).rejects.toThrow('不支持');
  settings.mockClear();
  await engine['configure']({ ...plain, effort: 'none' });
  expect(settings).toHaveBeenLastCalledWith({ model: 'test/plain', effort: 'none' });
});

it('恢复会话时按持久化配置回读并应用思考档位', async () => {
  await engine.initInfo();
  await close();
  engine = make(false, undefined, undefined, { model: 'test/one', effort: 'high' });
  await engine.initInfo();
  settings.mockClear();
  await engine['configure'](engine.config);
  expect(settings).toHaveBeenLastCalledWith({ model: 'test/one', effort: 'high' });
  expect(read().filter(r => r.type).map(r => r.type).slice(-3)).toEqual([
    'get_available_thinking_levels', 'set_thinking_level', 'get_state',
  ]);
});

it('启动 Pi 进程前确保账号自定义能力', async () => {
  await engine.initInfo();
  expect(statusMock.ensure).toHaveBeenCalledWith(path.join(cwd, 'agent'));
});

function writeCustomModel(thinkingLevelMap: Record<string, string | null>) {
  const dir = path.join(cwd, 'agent');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({
    providers: {
      'cosyee-custom': {
        name: 'custom', api: 'openai-completions', baseUrl: 'https://example.test/v1',
        models: [{ id: 'm1', name: 'M1', reasoning: true, contextWindow: 10000, input: ['text'], thinkingLevelMap }],
      },
    },
  }));
}

const customConfig = { model: 'cosyee-custom/m1', effort: 'low' } as const;

it('空闲发送发现 models.json 新增档位时安全重载并实际生效，不重启进程', async () => {
  writeCustomModel({ off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
  statusMock.caps = { m1: { levels: ['off', 'low', 'high'] } };
  await engine.initInfo();
  await engine['configure'](customConfig);
  expect(settings).toHaveBeenLastCalledWith({ model: 'cosyee-custom/m1', effort: 'low' });

  writeCustomModel({
    off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null, turbo: 'turbo',
  });
  statusMock.caps = { m1: { levels: ['off', 'low', 'high', 'turbo'] } };
  const nativeBefore = native.mock.calls.length;
  const rpcBefore = read().length;
  settings.mockClear();
  await engine['configure']({ ...customConfig, effort: 'turbo' as any });
  expect(settings).toHaveBeenLastCalledWith({ model: 'cosyee-custom/m1', effort: 'turbo' });
  expect(native.mock.calls.length).toBe(nativeBefore);
  const commands = read().slice(rpcBefore).map(r => r.type === 'prompt' ? `prompt:${r.message}` : r.type);
  expect(commands).toEqual(expect.arrayContaining([
    'get_commands', 'prompt:/cosyee-reload-models', 'set_model', 'get_state',
  ]));
});

it('在途回合中模型配置变化不中断也不重载，空闲下次发送才生效', async () => {
  writeCustomModel({ off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
  statusMock.caps = { m1: { levels: ['off', 'low', 'high'] } };
  await engine.initInfo();
  await engine['configure'](customConfig);
  const ready = once(lifecycle, 'init');
  engine.send('hold', customConfig);
  await ready;
  expect(engine.status).toBe('running');

  writeCustomModel({
    off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null, turbo: 'turbo',
  });
  statusMock.caps = { m1: { levels: ['off', 'low', 'high', 'turbo'] } };
  const nativeBefore = native.mock.calls.length;
  const rpcBefore = read().length;
  await expect(engine['configure']({ ...customConfig, effort: 'turbo' as any }))
    .rejects.toThrow('无法安全重载模型');
  const during = read().slice(rpcBefore);
  expect(during.some(r => r.type === 'get_commands'
    || (r.type === 'prompt' && typeof r.message === 'string' && r.message.startsWith('/cosyee-reload')))).toBe(false);
  expect(native.mock.calls.length).toBe(nativeBefore);
  expect(engine.status).toBe('running');
  engine.interrupt();
  await idle();

  settings.mockClear();
  await engine['configure']({ ...customConfig, effort: 'turbo' as any });
  expect(settings).toHaveBeenLastCalledWith({ model: 'cosyee-custom/m1', effort: 'turbo' });
});

it('无法安全重载模型时明确提示需要重新打开会话', async () => {
  await close();
  writeCustomModel({ off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
  statusMock.caps = { m1: { levels: ['off', 'low', 'high'] } };
  engine = make(true, { FAKE_PI_NO_RELOAD_COMMAND: '1' });
  await engine.initInfo();
  await engine['configure'](customConfig);
  writeCustomModel({
    off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null, turbo: 'turbo',
  });
  statusMock.caps = { m1: { levels: ['off', 'low', 'high', 'turbo'] } };
  await expect(engine['configure']({ ...customConfig, effort: 'turbo' as any }))
    .rejects.toThrow('重新打开会话');
});

it('模型配置重载失败时明确提示需要重新打开会话', async () => {
  writeCustomModel({ off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
  statusMock.caps = { m1: { levels: ['off', 'low', 'high', 'turbo'] } };
  await engine.initInfo();
  await engine['configure'](customConfig);
  fs.writeFileSync(path.join(cwd, 'agent', 'models.json'), '{broken');
  await expect(engine['configure']({ ...customConfig, effort: 'turbo' as any }))
    .rejects.toThrow('重新打开会话');
});

it('打断走 abort', async () => {
  const ready = once(lifecycle, 'init');
  engine.send('hold', config);
  await ready;
  engine.interrupt();
  await idle();
  expect(read().at(-1)?.type).toBe('abort');
  expect(ended).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true }));
});

it('扩展代理工具并阻塞等待方案批准，计划模式拒绝写入', async () => {
  const info = await engine.initInfo();
  expect(info.tools).toEqual(expect.arrayContaining(['Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']));
  const plan = once(lifecycle, 'plan');
  engine.send('plan', config);
  await plan;
  expect(engine.promptItems()[0]?.kind).toBe('plan');
  expect(engine.config.permissionMode).toBe('plan');
  expect(read().find(r => r.msg)?.options.deliverAs).toBe('steer');
  expect(read().filter(r => r.toolName).map(r => r.blocked)).toEqual([true, true, false, true]);
  engine.reply(engine.promptItems()[0].id, { kind: 'approve' });
  await idle();
  expect(engine.config.permissionMode).toBe('auto');
  expect(read().find(r => r.plan)?.plan).toContain('The plan was approved');
});

it('额度错误发 rate_limit_event 和 onStopped', async () => {
  engine.send('limit', config);
  await idle();
  expect(events.some(e => e.type === 'rate_limit_event')).toBe(true);
  expect(stopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rate_limit' }));
});

it('压缩写边界，回退切到分叉文件并截断历史', async () => {
  engine.send('one', config, 'one');
  await idle();
  const clone = await engine.fork();
  expect(JSON.parse(fs.readFileSync(clone, 'utf8'))[0].text).toBe('one');
  await engine.compact('keep decisions');
  engine.send('two', config, 'two');
  await idle();
  expect(await engine.rewind('two')).toMatchObject({ rewound: true, prefillText: 'two' });
  const file = native.mock.calls.at(-1)?.[0];
  expect(file).toBe(path.join(cwd, 'session.jsonl'));
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([{ entryId: '0', text: 'one' }]);
  const rows = read(new TranscriptStore(engine.sessionId, cwd).file);
  expect(rows.some(r => r.subtype === 'compact_boundary')).toBe(true);
  expect(rows.some(r => r.uuid === 'two')).toBe(false);
});

it('宿主压缩命令走 compact RPC 并结束回合', async () => {
  engine.send('/compact focus', config);
  await idle();
  expect(ended).toHaveBeenCalledWith(expect.objectContaining({ ok: true, compactedInTurn: true }));
});

it('压缩指令与压缩后注入的都是整理后的纪要', async () => {
  expect(decisionStore.append('pi-test', '旧结论', 100).ok).toBe(true);
  expect(decisionStore.replaceAll('pi-test', '- 新结论', 200).ok).toBe(true);
  expect(engine.instructions()).toContain('- 新结论');
  await engine.compact('keep');
  const notes = engine.takePendingNotes();
  expect(notes.some((n) => n.includes('- 新结论') && !n.includes('旧结论'))).toBe(true);
});

it('get_context_usage 声明能力、上报真实用量并兜底缺失值', async () => {
  expect(engine.caps.controlRequests).toContain('get_context_usage');
  const writeStats = (data: Json) => fs.writeFileSync(path.join(cwd, 'stats.json'), JSON.stringify(data));

  // 初始缺失 contextUsage，回退到模型窗口
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 0, maxTokens: 10000 });

  // 真实用量：get_session_stats 返回 tokens 和 contextWindow
  writeStats({ contextUsage: { tokens: 3500, contextWindow: 20000 } });
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 3500, maxTokens: 20000 });

  // 缺失 contextWindow 时回退到当前模型窗口
  writeStats({ contextUsage: { tokens: 1800 } });
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 1800, maxTokens: 10000 });

  // tokens 为 null（如刚压缩或尚无助手消息）归零但保留窗口
  writeStats({ contextUsage: { tokens: null, contextWindow: 10000 } });
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 0, maxTokens: 10000 });

  // 回合产生用量触发 onContext；若 get_session_stats 缺失 contextUsage 则回退到最近用量，压缩后清空
  engine.send('hello', config, 'u1');
  await idle();
  expect(context).toHaveBeenCalledWith(12, 10000);
  writeStats({});
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 12, maxTokens: 10000 });
  await engine.compact('keep');
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 0, maxTokens: 10000 });

  // 模型窗口与 contextUsage 均缺失时返回 0/0
  await close();
  engine = make(true, { FAKE_PI_NO_WINDOW: '1' });
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 0, maxTokens: 0 });
});

it('启动传入 --exclude-tools ls 与桥 bootProfile 排除可选桥工具，并破除旧会话激活压制', async () => {
  await close();
  // 模拟旧会话 JSONL 历史仅保留了 ['read']，同时启动时停用 ls / EnterPlanMode / confirm_intent，
  // 并混入锁定工具 read 和跨引擎工具 WebFetch（两者均不应被排除）
  engine = make(
    true,
    { FAKE_PI_RESTORED_ACTIVE: JSON.stringify(['read']) },
    ['ls', 'EnterPlanMode', 'mcp__cosyee__confirm_intent', 'read', 'WebFetch'],
  );
  await engine.initInfo();

  const bootLog = read()[0];
  expect(bootLog.excludeTools).toEqual(['ls']);
  expect(bootLog.canonicalTools).toEqual(piCanonicalToolOrder());
  expect(bootLog.bootActiveNative).toEqual(['read', 'bash', 'edit', 'write']);

  // bootTools 不含启动排除项，但保留锁定原生工具与未排除桥工具
  expect(engine.bootTools).toBeDefined();
  expect(engine.bootTools).not.toContain('ls');
  expect(engine.bootTools).not.toContain('EnterPlanMode');
  expect(engine.bootTools).not.toContain('mcp__cosyee__confirm_intent');
  expect(engine.bootTools).toEqual(expect.arrayContaining(['read', 'bash', 'edit', 'write', 'Skill', 'ExitPlanMode', 'mcp__cosyee__delegate']));
  expect(engine.liveDisabled).toEqual([]);
  expect(engine.resetPending).toBe(false);
  expect(engine.gateAlert).toBeUndefined();

  // 显式激活：恢复默认激活原生工具 + 本次注册桥工具，不误激活未开启的非默认原生工具（grep/find/powershell）
  const rpc = (type: string, params?: Json) => (engine as unknown as { rpc(t: string, p?: Json): Promise<Json> }).rpc(type, params);
  const stateTools = await rpc('test_state_tools');
  expect(stateTools.activeTools).toEqual(expect.arrayContaining(['read', 'bash', 'edit', 'write', 'Skill', 'ExitPlanMode', 'mcp__cosyee__delegate']));
  expect(stateTools.activeTools).toContain('tool_search');
  expect(stateTools.allTools).toContain('mcp__cosyee__delegate_agents');
  expect(stateTools.activeTools).not.toContain('mcp__cosyee__delegate_agents');
  expect(stateTools.activeTools).not.toContain('ls');
  expect(stateTools.activeTools).not.toContain('EnterPlanMode');
  expect(stateTools.activeTools).not.toContain('grep');
  expect(stateTools.activeTools).not.toContain('find');
  expect(stateTools.activeTools).not.toContain('powershell');
});

it('独立桥接收到 decisions 后共用追加和两次压缩请求', async () => {
  await close();
  const checklist = vi.fn(), request = vi.fn();
  engine = make(true, undefined, undefined, config, undefined, { checklist, request } as never);
  await engine.initInfo();
  const bridge = (engine as unknown as { bridge: { mcp: { token: string } } }).bridge;
  const call = async (name: string, args: Json) => {
    const res = await engineRpc(bridge.mcp.token, async () => ({ id: 1, method: 'tools/call', params: { name, arguments: args } }));
    return (res.body as Json).result;
  };
  expect(await call('record_decision', { text: '决定' })).toMatchObject({ content: [{ text: '已记录，继续' }] });
  expect((await call('record_decision', { all: '替换' })).isError).toBe(true);
  expect(await call('request_compaction', {})).toMatchObject({ content: [{ text: expect.stringContaining(PRECOMPACT_PROMPT) }] });
  expect(checklist).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
  await call('request_compaction', { focus: '继续' });
  expect(request).toHaveBeenCalledWith('继续');
});

it('运行中停用可选工具：tools/list 不变、gate 与 tools/call 实时拦截、撤销恢复且 resetPending=false', async () => {
  await engine.initInfo();
  const rpc = (type: string, params?: Json) => (engine as unknown as { rpc(t: string, p?: Json): Promise<Json> }).rpc(type, params);
  const bridge = (engine as unknown as { bridge: { mcp?: { token: string } } }).bridge;
  const listBridgeTools = async () => {
    const res = await engineRpc(bridge.mcp!.token, async () => ({ id: 1, method: 'tools/list', params: {} }));
    return ((res.body as Json).result.tools as Array<{ name: string }>).map(t => t.name);
  };

  const initialBridgeTools = await listBridgeTools();
  expect(initialBridgeTools).toEqual(expect.arrayContaining(['EnterPlanMode', 'mcp__cosyee__confirm_intent', 'mcp__cosyee__record_decision']));
  expect(engine.bootTools).toEqual(expect.arrayContaining(['ls', 'EnterPlanMode', 'mcp__cosyee__confirm_intent', 'mcp__cosyee__record_decision']));
  expect(engine.resetPending).toBe(false);
  expect(engine.liveDisabled).toEqual([]);

  // 运行中停用可选原生与桥工具（混入锁定工具 read 和跨引擎 WebFetch）
  await engine.liveApply(['ls', 'EnterPlanMode', 'mcp__cosyee__confirm_intent', 'mcp__cosyee__record_decision', 'read', 'WebFetch'], 'p1');
  expect(engine.resetPending).toBe(true);
  expect(engine.liveDisabled).toEqual(['ls', 'EnterPlanMode', 'mcp__cosyee__confirm_intent', 'mcp__cosyee__record_decision']);

  // tools/list 严格锁定启动定义，不随运行中 liveApply 漂移
  expect(await listBridgeTools()).toEqual(initialBridgeTools);

  // gate 实时拦截直接名、大小写变体与非规范化桥名，同时放行锁定工具
  for (const name of ['ls', 'LS', 'EnterPlanMode', 'confirm_intent', 'mcp_cosyee_confirm_intent', 'mcp__cosyee__confirm_intent', 'record_decision']) {
    const gate = await rpc('test_gate', { toolName: name, input: {} });
    expect(gate).toEqual({ block: true, reason: 'Tool disabled in current session.' });
  }
  expect(await rpc('test_gate', { toolName: 'read', input: { path: 'a.txt' } })).toEqual({});

  // tools/call 实时 fail-closed 拦截
  const blockedPlan = await rpc('test_call_tool', { name: 'EnterPlanMode', args: {} });
  expect(blockedPlan.ok).toBe(false);
  expect(blockedPlan.error).toContain('disabled');
  const blockedDecision = await rpc('test_call_tool', { name: 'mcp__cosyee__record_decision', args: { text: 'd1' } });
  expect(blockedDecision.ok).toBe(false);
  expect(blockedDecision.error).toContain('disabled');

  // 撤销停用（含空保存 / 仅含无关或锁定工具）：立即恢复执行且 resetPending 归回 false
  await engine.liveApply(['WebFetch', 'read'], 'p0');
  expect(engine.resetPending).toBe(false);
  expect(engine.liveDisabled).toEqual([]);
  for (const name of ['ls', 'EnterPlanMode', 'confirm_intent', 'mcp__cosyee__record_decision']) {
    expect(await rpc('test_gate', { toolName: name, input: {} })).toEqual({});
  }
  const restoredPlan = await rpc('test_call_tool', { name: 'EnterPlanMode', args: {} });
  expect(restoredPlan.ok).toBe(true);
});

it('WS 异常断连触发 gateAlert，in-flight 工具调用追踪准确', async () => {
  await engine.initInfo();
  expect(engine.gateAlert).toBeUndefined();
  expect(engine.runningTools).toEqual([]);

  // 模拟 tool_execution_start / toolEnd 追踪
  engine.toolUseStart('t-1', 'mcp_cosyee_confirm_intent');
  expect(engine.runningTools).toEqual(['mcp_cosyee_confirm_intent']);
  engine.toolUseEnd('t-1');
  expect(engine.runningTools).toEqual([]);

  // 模拟运行中扩展 WS 意外断开
  const rpc = (type: string, params?: Json) => (engine as unknown as { rpc(t: string, p?: Json): Promise<Json> }).rpc(type, params);
  await rpc('test_disconnect_ws');
  await vi.waitFor(() => {
    expect(engine.gateAlert).toBeTruthy();
  });
});

it('cosyee-pi.mjs before_provider_request 对五类典型 Provider payload 逐字节确定性重排（含 Anthropic cache_control 迁移）', async () => {
  const mod = await import(new URL('./ext/cosyee-pi.mjs', import.meta.url).href) as {
    default: (pi: Json) => void;
    reorderProviderPayload: (payload: Json, canonicalOrder: string[]) => Json;
  };
  const extension = mod.default;
  const reorderProviderPayload = mod.reorderProviderPayload;
  const order = piCanonicalToolOrder();

  // 1) OpenAI Chat Completions (function.name / custom.name + 未知工具保序排末尾 + 顶层键序不变)
  const openaiA: Json = {
    model: 'gpt-5',
    temperature: 0,
    tools: [
      { type: 'function', function: { name: 'custom_z', parameters: {} } },
      { type: 'function', function: { name: 'mcp__cosyee__delegate', parameters: {} } },
      { type: 'custom', custom: { name: 'write' } },
      { type: 'function', function: { name: 'read', parameters: {} } },
      { type: 'function', function: { name: 'custom_a', parameters: {} } },
    ],
    messages: [{ role: 'user', content: 'hi' }],
  };
  const openaiB: Json = {
    model: 'gpt-5',
    temperature: 0,
    tools: [
      { type: 'function', function: { name: 'read', parameters: {} } },
      { type: 'function', function: { name: 'mcp__cosyee__delegate', parameters: {} } },
      { type: 'custom', custom: { name: 'write' } },
      { type: 'function', function: { name: 'custom_z', parameters: {} } },
      { type: 'function', function: { name: 'custom_a', parameters: {} } },
    ],
    messages: [{ role: 'user', content: 'hi' }],
  };
  reorderProviderPayload(openaiA, order);
  reorderProviderPayload(openaiB, order);
  expect(Object.keys(openaiA)).toEqual(['model', 'temperature', 'tools', 'messages']);
  expect(openaiA.tools.map((t: Json) => t.function?.name ?? t.custom?.name)).toEqual([
    'read', 'write', 'mcp__cosyee__delegate', 'custom_z', 'custom_a',
  ]);
  expect(JSON.stringify(openaiA)).toBe(JSON.stringify(openaiB));

  // 2) OpenAI Responses (top-level name)
  const responsesA: Json = {
    model: 'gpt-5-codex',
    tools: [
      { type: 'function', name: 'EnterPlanMode', parameters: {} },
      { type: 'function', name: 'bash', parameters: {} },
      { type: 'function', name: 'read', parameters: {} },
    ],
  };
  const responsesB: Json = {
    model: 'gpt-5-codex',
    tools: [
      { type: 'function', name: 'bash', parameters: {} },
      { type: 'function', name: 'read', parameters: {} },
      { type: 'function', name: 'EnterPlanMode', parameters: {} },
    ],
  };
  reorderProviderPayload(responsesA, order);
  reorderProviderPayload(responsesB, order);
  expect(responsesA.tools.map((t: Json) => t.name)).toEqual(['read', 'bash', 'EnterPlanMode']);
  expect(JSON.stringify(responsesA)).toBe(JSON.stringify(responsesB));

  // 3) Anthropic Messages（兼容 OAuth toClaudeCodeName 大小写 + 末尾 cache_control 迁移且不污染原对象）
  const origWrite = { name: 'Write', input_schema: { type: 'object' } };
  const origDelegate = { name: 'mcp__cosyee__delegate', input_schema: { type: 'object' } };
  const origReadWithCache = { name: 'Read', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } };
  const anthropicA: Json = {
    model: 'claude-sonnet-4-6',
    tools: [origWrite, origDelegate, origReadWithCache],
  };
  const anthropicB: Json = {
    model: 'claude-sonnet-4-6',
    tools: [
      { name: 'mcp__cosyee__delegate', input_schema: { type: 'object' } },
      { name: 'Read', input_schema: { type: 'object' } },
      { name: 'Write', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } },
    ],
  };
  reorderProviderPayload(anthropicA, order);
  reorderProviderPayload(anthropicB, order);
  expect(anthropicA.tools.map((t: Json) => t.name)).toEqual(['Read', 'Write', 'mcp__cosyee__delegate']);
  expect(anthropicA.tools[0]).not.toHaveProperty('cache_control');
  expect(anthropicA.tools[1]).not.toHaveProperty('cache_control');
  expect(anthropicA.tools[2].cache_control).toEqual({ type: 'ephemeral' });
  // 原工具定义对象未被就地污染
  expect(origReadWithCache.cache_control).toEqual({ type: 'ephemeral' });
  expect(origDelegate).not.toHaveProperty('cache_control');
  expect(JSON.stringify(anthropicA)).toBe(JSON.stringify(anthropicB));

  // 已按规范顺序时不做多余拷贝
  const alreadyOrderedTools = anthropicA.tools;
  reorderProviderPayload(anthropicA, order);
  expect(anthropicA.tools).toBe(alreadyOrderedTools);

  // 4) Google Gemini / Vertex (config.tools[*].functionDeclarations，不动 googleSearch)
  const geminiA: Json = {
    config: {
      tools: [
        { googleSearch: {} },
        {
          functionDeclarations: [
            { name: 'Skill', description: 's' },
            { name: 'write', description: 'w' },
            { name: 'read', description: 'r' },
          ],
        },
      ],
    },
  };
  const geminiB: Json = {
    config: {
      tools: [
        { googleSearch: {} },
        {
          functionDeclarations: [
            { name: 'write', description: 'w' },
            { name: 'Skill', description: 's' },
            { name: 'read', description: 'r' },
          ],
        },
      ],
    },
  };
  reorderProviderPayload(geminiA, order);
  reorderProviderPayload(geminiB, order);
  expect(geminiA.config.tools[0]).toEqual({ googleSearch: {} });
  expect(geminiA.config.tools[1].functionDeclarations.map((d: Json) => d.name)).toEqual(['read', 'write', 'Skill']);
  expect(JSON.stringify(geminiA)).toBe(JSON.stringify(geminiB));

  // 5) AWS Bedrock Converse (toolConfig.tools[*].toolSpec.name)
  const bedrockA: Json = {
    toolConfig: {
      tools: [
        { toolSpec: { name: 'mcp__cosyee__record_decision', inputSchema: {} } },
        { toolSpec: { name: 'edit', inputSchema: {} } },
        { toolSpec: { name: 'read', inputSchema: {} } },
      ],
    },
  };
  const bedrockB: Json = {
    toolConfig: {
      tools: [
        { toolSpec: { name: 'edit', inputSchema: {} } },
        { toolSpec: { name: 'mcp__cosyee__record_decision', inputSchema: {} } },
        { toolSpec: { name: 'read', inputSchema: {} } },
      ],
    },
  };
  reorderProviderPayload(bedrockA, order);
  reorderProviderPayload(bedrockB, order);
  expect(bedrockA.toolConfig.tools.map((t: Json) => t.toolSpec.name)).toEqual(['read', 'edit', 'mcp__cosyee__record_decision']);
  expect(JSON.stringify(bedrockA)).toBe(JSON.stringify(bedrockB));

  // 6) 通过 extension(pi) 注册的 before_provider_request 钩子（兼容 event.payload 包装形态）
  vi.stubEnv('COSYEE_PI_CANONICAL_TOOLS', JSON.stringify(order));
  const hooks: Record<string, (ev: Json) => Json> = {};
  extension({ on(name: string, fn: (ev: Json) => Json) { hooks[name] = fn; } });
  const piMessages: Json = {
    context: {
      tools: [{ name: 'write' }, { name: 'read' }],
    },
  };
  const returned = hooks.before_provider_request({ type: 'before_provider_request', payload: piMessages });
  expect(returned).toBe(piMessages);
  expect(piMessages.context.tools.map((t: Json) => t.name)).toEqual(['read', 'write']);
});

// 只模拟 Pi 的工具注册表和活动集。握手、策略回执、门控与执行均使用原扩展和回环 WS。
async function capabilityPi() {
  await close();
  const service = new CapabilityService({ state: path.join(cwd, 'state') });
  const binding = { engine: 'pi', environment: 'fixture', account: 'fixture', project: cwd, session: 'pi-test' };
  const capabilities = service.open({
    current: () => binding, home: path.join(cwd, 'fixture-home'), native: () => [], modes: () => ({}),
    active: () => true, plan: () => false, allowed: () => true, status: () => engine.toolState,
  });
  engine = make(true, undefined, undefined, config, capabilities);
  const bridge = engine['bridge'];
  const hooks: Record<string, (event?: Json) => Promise<Json | undefined>> = {};
  const tools = new Map<string, Json>([['tool_search', { name: 'tool_search' }]]);
  let active: string[] = [];
  let seq = 0;
  const dispose = async () => {
    try { await hooks.session_shutdown?.(); } finally {
      vi.unstubAllGlobals();
      service.close();
    }
  };
  try {
    const env = await bridge.listen();
    vi.stubEnv('COSYEE_PI_WS', env.COSYEE_PI_WS);
    vi.stubEnv('COSYEE_PI_TOKEN', env.COSYEE_PI_TOKEN);
    vi.stubGlobal('WebSocket', WebSocket);
    const { default: extension } = await import(new URL('./ext/cosyee-pi.mjs', import.meta.url).href);
    extension({
      on(name: string, fn: typeof hooks[string]) { hooks[name] = fn; },
      registerTool(tool: Json) { tools.set(tool.name, tool); },
      getAllTools: () => [...tools.values()], getActiveTools: () => [...active],
      setActiveTools(names: string[]) { active = names.filter(name => tools.has(name)); },
    });
    await hooks.session_start();
  } catch (error) {
    await dispose();
    throw error;
  }
  const gate = (toolName: string, input: Json) => hooks.tool_call({ toolName, input });
  async function prepare(name: string, input: Json) {
    expect(active).toContain(name);
    const handle = tools.get(name)!;
    expect(await gate(name, input)).toBeUndefined();
    return async (): Promise<string> => (await handle.execute(`fixture-${++seq}`, input)).content[0].text;
  }
  const call = async (name: string, input: Json) => (await prepare(name, input))();
  const item = (name: string) => capabilities.view().items.find(row => row.name === name)!;
  async function mode(name: string, mode: 'manual' | 'disabled' | 'deferred') {
    const { revision, items } = capabilities.view();
    capabilities.edit({ revision, id: items.find(row => row.name === name)!.id, mode });
    await bridge.settled();
    expect(engine.gateAlert).toBeUndefined();
  }
  return { service, capabilities, bridge, gate, prepare, call, item, mode, dispose, disconnect: hooks.session_shutdown };
}

const searchName = 'mcp__cosyee__CapabilitySearch';
const decisionName = 'mcp__cosyee__record_decision';

it('统一能力检索经 Pi 回执激活按需工具，撤权时拒绝已通过 gate 的旧句柄', async () => {
  const pi = await capabilityPi();
  try {
    expect(engine.toolState?.driver).toMatchObject({ discovery: 'native', visibility: 'reported' });
    expect(pi.item('delegate_agents').facts).toMatchObject({ registered: true, visible: false, searchable: true });
    await pi.mode('record_decision', 'deferred');
    expect(pi.item('record_decision').facts).toMatchObject({ registered: true, visible: false, callable: null });
    const hits = JSON.parse(await pi.call(searchName, { type: 'tool', query: 'record_decision' }));
    expect(hits).toContainEqual(expect.objectContaining({ id: pi.item('record_decision').id }));
    expect(pi.item('record_decision').facts).toMatchObject({ visible: true, callable: true });
    expect(decisionStore.list('pi-test')).toHaveLength(0);
    await pi.call(decisionName, { text: 'fixture decision' });
    const late = await pi.prepare(decisionName, { text: 'late decision' });
    await pi.mode('record_decision', 'disabled');
    expect(pi.item('record_decision').facts).toMatchObject({ visible: false, callable: false, searchable: false });
    expect(await pi.gate(decisionName, {})).toMatchObject({ block: true, reason: 'Tool disabled in current session.' });
    await expect(late()).rejects.toThrow('disabled');
    expect(decisionStore.list('pi-test')).toHaveLength(1);
  } finally { await pi.dispose(); }
});

it('Pi 手动工具不参加检索，只有本会话受信点名可调用一次', async () => {
  const pi = await capabilityPi();
  try {
    await pi.mode('record_decision', 'manual');
    const text = '@record_decision';
    const hits = JSON.parse(await pi.call(searchName, { type: 'tool', query: 'record_decision' }));
    expect(hits).not.toContainEqual(expect.objectContaining({ id: pi.item('record_decision').id }));
    pi.capabilities.expand(text, 'untrusted');
    expect(await pi.gate(decisionName, {})).toMatchObject({ block: true });
    pi.service.accept('pi-test', 'mention', text);
    pi.capabilities.expand(text, 'mention');
    await pi.bridge.settled();
    expect(pi.item('record_decision').facts).toMatchObject({ visible: true, searchable: false });
    await pi.call(decisionName, { text: 'once' });
    await pi.bridge.settled();
    pi.capabilities.expand(text, 'mention');
    expect(await pi.gate(decisionName, {})).toMatchObject({ block: true });
    expect(pi.item('record_decision').facts.visible).toBe(false);
    expect(decisionStore.list('pi-test')).toHaveLength(1);
  } finally { await pi.dispose(); }
});

// 不启动 CLI，不伪造事件；直接驱动原队列与回合边界，保留 submit、权限和 WS 回执链。
async function capabilityTurns() {
  const pi = await capabilityPi();
  const driver = engine as unknown as {
    ensure(): Promise<void>;
    configure(cfg: typeof config): Promise<void>;
    rpc(type: string, params?: Json): Promise<Json>;
  };
  const ensure = vi.spyOn(driver, 'ensure').mockResolvedValue(undefined);
  const configure = vi.spyOn(driver, 'configure').mockResolvedValue(undefined);
  const rpc = vi.spyOn(driver, 'rpc').mockResolvedValue({});
  const mention = '@record_decision';
  const sendMention = (id: string) => {
    pi.service.accept(engine.sessionId, id, mention);
    engine.send(mention, config, id);
  };
  return { ...pi, rpc, sendMention, async dispose() {
    rpc.mockRestore();
    configure.mockRestore();
    ensure.mockRestore();
    await close();
    await pi.dispose();
  } };
}

it('Pi 插话保留当前点名，非末尾回合结束立即收回，队列下一条不继承', async () => {
  const pi = await capabilityTurns();
  try {
    await pi.mode('record_decision', 'manual');
    pi.sendMention('first');
    engine.ready();
    await engine['pendingOps'];
    const late = await pi.prepare(decisionName, { text: 'late' });
    engine['streaming'] = true;
    engine.send('later', config, 'queued', 'later');
    engine.send('now', config, 'steer', 'next');
    await engine['pendingOps'];
    expect(pi.rpc).toHaveBeenLastCalledWith('steer', expect.objectContaining({ message: 'now' }));
    expect(await pi.gate(decisionName, {})).toBeUndefined();
    engine['streaming'] = false;
    engine.turnEnd();
    expect(ended).not.toHaveBeenCalled();
    expect.soft(pi.capabilities.permitsTool(decisionName)).toBe(false);
    await engine['pendingOps'];
    expect(pi.rpc).toHaveBeenLastCalledWith('prompt', expect.objectContaining({ message: 'later' }));
    expect(await pi.gate(decisionName, {})).toMatchObject({ block: true });
    await expect(late()).rejects.toThrow('disabled');
    expect(decisionStore.list(engine.sessionId)).toHaveLength(0);
    pi.sendMention('fresh');
    engine.turnEnd();
    await engine['pendingOps'];
    expect(await pi.gate(decisionName, {})).toBeUndefined();
    engine.turnEnd();
    await pi.bridge.settled();
    expect(ended).toHaveBeenCalledOnce();
    expect(await pi.gate(decisionName, {})).toMatchObject({ block: true });
  } finally { await pi.dispose(); }
});

it('Pi 新非插话投递不继承残留点名，限额失败后收回本次授权', async () => {
  const pi = await capabilityTurns();
  try {
    await pi.mode('record_decision', 'manual');
    pi.service.accept(engine.sessionId, 'old', '@record_decision');
    pi.capabilities.expand('@record_decision', 'old');
    await pi.bridge.settled();
    expect(await pi.gate(decisionName, {})).toBeUndefined();
    engine.send('plain', config, 'plain');
    engine.ready();
    await engine['pendingOps'];
    expect.soft(pi.capabilities.permitsTool(decisionName)).toBe(false);
    engine.turnEnd();
    pi.rpc.mockImplementationOnce(async () => {
      expect(pi.capabilities.permitsTool(decisionName)).toBe(true);
      throw new Error('429 quota exceeded');
    });
    pi.sendMention('limited');
    await engine['pendingOps'];
    await pi.bridge.settled();
    expect(stopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rate_limit' }));
    expect(await pi.gate(decisionName, {})).toMatchObject({ block: true });
  } finally { await pi.dispose(); }
});

it('Pi 独立压缩不沿用点名，运行中关闭也收回未消费的授权', async () => {
  const pi = await capabilityTurns();
  try {
    await pi.mode('record_decision', 'manual');
    pi.sendMention('start');
    engine.ready();
    await engine['pendingOps'];
    expect(await pi.gate(decisionName, {})).toBeUndefined();
    engine.send('/compact', config, 'compact', 'later');
    engine.turnEnd();
    await engine['pendingOps'];
    expect(pi.rpc).toHaveBeenLastCalledWith('compact', expect.any(Object));
    expect(ended).toHaveBeenCalledOnce();
    expect(await pi.gate(decisionName, {})).toMatchObject({ block: true });
    pi.service.accept(engine.sessionId, 'idle-grant', '@record_decision');
    pi.capabilities.expand('@record_decision', 'idle-grant');
    await pi.bridge.settled();
    expect(await pi.gate(decisionName, {})).toBeUndefined();
    await engine.compact();
    await pi.bridge.settled();
    expect(await pi.gate(decisionName, {})).toMatchObject({ block: true });
    expect(ended).toHaveBeenCalledOnce();
    pi.sendMention('before-close');
    await engine['pendingOps'];
    expect(await pi.gate(decisionName, {})).toBeUndefined();
    await close();
    expect(pi.capabilities.permitsTool(decisionName)).toBe(false);
  } finally { await pi.dispose(); }
});

it('Pi 检索不交付技能正文，Skill 返回项目根目录并在本轮去重', async () => {
  const skill = 'fixture-guide';
  const dir = path.join(cwd, '.agents', 'skills', skill);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\ndescription: fixture guide\n---\nfixture-body ${SKILL_DIR}/ref');
  const pi = await capabilityPi();
  try {
    await pi.mode(skill, 'deferred');
    const found = await pi.call(searchName, { type: 'skill', query: skill });
    expect(JSON.parse(found)).toContainEqual(expect.objectContaining({ id: pi.item(skill).id }));
    expect(found).not.toContain('fixture-body');
    const root = dir.replaceAll('\\', '/');
    const result = await pi.call('Skill', { skill });
    expect(result).toContain('Base directory for this skill: ' + root);
    expect(result).toContain(`fixture-body ${root}/ref`);
    await expect(pi.call('Skill', { skill })).rejects.toThrow('已经交付');
    expect(pi.capabilities.activity().filter(row => row.stage === 'load')).toHaveLength(1);
  } finally { await pi.dispose(); }
});

it('Pi 并发卡片按各自调用记录等待与唯一终态，保留工具回复且活动不含正文', async () => {
  const pi = await capabilityPi();
  const intent = 'mcp__cosyee__confirm_intent';
  let release!: () => void;
  const pending = new Promise<{ outcome: 'timeout' }>(resolve => { release = () => resolve({ outcome: 'timeout' }); });
  const host = vi.spyOn(engine, 'openCard').mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ behavior: 'deny', message: 'confirmed：private-denial' })
    .mockResolvedValueOnce({ outcome: 'cancelled' });
  const rows = () => pi.capabilities.activity();
  const check = (correlation: string, expected: string) => {
    const stages = rows().filter(row => row.correlation === correlation).map(row => row.stage);
    expect(stages).toContain('waiting');
    expect(stages.filter(stage => ['success', 'error', 'denied', 'timeout', 'cancelled'].includes(stage))).toEqual([expected]);
  };
  const first = pi.call(intent, { understanding: 'private-first' });
  try {
    await vi.waitFor(() => expect(host).toHaveBeenCalledOnce());
    const waiting = rows().find(row => row.name === 'confirm_intent' && row.stage === 'waiting')!;
    expect(waiting).toBeDefined();
    const denied = await pi.call('AskUserQuestion', { questions: [{
      question: 'private-question', header: 'fixture', multiSelect: false,
      options: ['a', 'b'].map(label => ({ label, description: label })),
    }] });
    expect(denied).toBe('confirmed：private-denial');
    check(rows().find(row => row.name === 'AskUserQuestion' && row.stage === 'waiting')!.correlation, 'denied');
    expect(await pi.call(intent, { understanding: 'private-second' })).toBe('cancelled：本轮已中断。');
    const second = rows().find(row => row.name === 'confirm_intent' && row.stage === 'waiting'
      && row.correlation !== waiting.correlation)!;
    check(second.correlation, 'cancelled');
    expect(rows().filter(row => row.correlation === waiting.correlation).at(-1)?.stage).toBe('waiting');
    release();
    expect(await first).toBe('timeout：倒计时结束用户未反馈，按以上理解执行。');
    check(waiting.correlation, 'timeout');
    expect(host).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(rows())).not.toContain('private-');
  } finally {
    release();
    await Promise.allSettled([first]);
    host.mockRestore();
    await pi.dispose();
  }
});

it('Pi WS 关闭后不沿用注册和可见性回执，在途调用收到取消请求', async () => {
  const pi = await capabilityPi();
  const name = 'mcp__cosyee__confirm_intent';
  let release!: () => void;
  const pending = new Promise<{ outcome: 'cancelled' }>(resolve => { release = () => resolve({ outcome: 'cancelled' }); });
  const host = vi.spyOn(engine, 'openCard').mockReturnValue(pending);
  try {
    const run = await pi.prepare(name, { understanding: 'fixture' });
    const disconnected = expect(run()).rejects.toThrow('Host disconnected');
    await vi.waitFor(() => expect(host).toHaveBeenCalledOnce());
    expect(pi.item('confirm_intent').facts).toMatchObject({ registered: true, visible: true });
    await pi.disconnect();
    await disconnected;
    await vi.waitFor(() => expect(engine.toolState).toBeUndefined());
    expect(pi.item('confirm_intent').facts).toMatchObject({ registered: null, visible: null, callable: null });
    const stages = pi.capabilities.activity().filter(row => row.name === 'confirm_intent').map(row => row.stage);
    expect(stages).toContain('cancel-requested');
  } finally {
    release();
    host.mockRestore();
    await pi.dispose();
  }
});

it('按原生回执区分已注册与激活，撤权和恢复时不触发调用或会话重建', async () => {
  await engine.initInfo();
  const pid = engine.pid;
  const rpc = (type: string, params?: Json) => engine['rpc'](type, params);
  const direct = 'mcp__cosyee__record_decision', rare = 'mcp__cosyee__delegate_agents';
  const tool = (name: string) => engine.toolState?.tools.find(t => t.id === name);
  expect(engine.toolState?.driver).toMatchObject({ discovery: 'native', registration: 'native' });
  expect(tool(direct)).toMatchObject({ mode: 'resident', registered: true, visible: true, enabled: true });
  expect(tool(rare)).toMatchObject({ mode: 'deferred', registered: true, visible: false, enabled: true });
  const boot = engine.bootTools;
  await engine.liveApply(['record_decision'], 'off');
  expect(tool(direct)).toMatchObject({ mode: 'disabled', registered: true, visible: false, enabled: false });
  expect((await rpc('test_state_tools')).activeTools).not.toContain(direct);
  expect((await rpc('test_call_tool', { name: direct, args: { text: 'must not write' } })).ok).toBe(false);
  expect(decisionStore.list('pi-test')).toHaveLength(0);
  await engine.liveApply([], 'on');
  expect((await rpc('test_state_tools')).activeTools).toContain(direct);
  expect((await rpc('test_state_tools')).activeTools).not.toContain(rare);
  expect(tool(direct)?.visible).toBe(true);
  expect(await rpc('test_call_tool', { name: direct, args: { text: 'exactly once' } })).toMatchObject({ ok: true });
  expect(decisionStore.list('pi-test')).toHaveLength(1);
  expect(engine.bootTools).toEqual(boot);
  expect(engine.runningTools).toEqual([]);
  expect(engine.pid).toBe(pid);
  expect(engine.gateAlert).toBeUndefined();
});

it('短时间内多次切换以最后一份权限为准，启动时未注册的工具不能按名称绕开', async () => {
  await close();
  engine = make(true, undefined, ['confirm_intent']);
  await engine.initInfo();
  const rpc = (type: string, params?: Json) => engine['rpc'](type, params);
  const token = engine['bridge']['mcp']!.token;
  const send = 'mcp__cosyee__session_send';
  expect(engine.bootTools).not.toContain('mcp__cosyee__confirm_intent');
  await Promise.all([engine.liveApply([send], 'd1'), engine.liveApply([], 'a2'), engine.liveApply([send], 'd3')]);
  expect(engine.toolState?.tools.find(t => t.id === send)).toMatchObject({ enabled: false, visible: false });
  expect((await rpc('test_state_tools')).activeTools).not.toContain(send);
  const direct = await engineRpc(token, async () => ({ id: 'raw', method: 'tools/call',
    params: { name: 'confirm_intent', arguments: { understanding: 'not authorized' } } }));
  expect(direct.body).toMatchObject({ result: { isError: true } });
  expect(engine.promptItems()).toHaveLength(0);
  expect(engine.gateAlert).toBeUndefined();
});

it('计划模式收回写工具的直接调用和可见性，批准后在同一进程恢复', async () => {
  await engine.initInfo();
  const pid = engine.pid;
  const rpc = (type: string, params?: Json) => engine['rpc'](type, params);
  const send = 'mcp__cosyee__session_send';
  const current = () => engine.toolState?.tools.find(t => t.id === send);
  const plan = once(lifecycle, 'plan');
  engine.send('plan', config);
  await plan;
  await vi.waitFor(() => expect(current()).toMatchObject({ enabled: false, visible: false }));
  expect(await rpc('test_gate', { toolName: send })).toMatchObject({ block: true });
  expect(engine.toolState?.running).toMatchObject([{ toolUseId: 'exit', toolId: 'ExitPlanMode' }]);
  engine.reply(engine.promptItems()[0].id, { kind: 'approve' });
  await idle();
  await vi.waitFor(() => expect(current()).toMatchObject({ enabled: true, visible: true }));
  expect(engine.toolState?.running).toEqual([]);
  expect(engine.pid).toBe(pid);
});

it('原生扩展断开后不保留可见性、运行中调用或旧桥直接调用权限', async () => {
  await engine.initInfo();
  const token = engine['bridge']['mcp']!.token;
  await engine['rpc']('test_disconnect_ws');
  await vi.waitFor(() => expect(engine.gateAlert).toBeTruthy());
  expect(engine.toolState).toBeUndefined();
  expect(engine.toolExposure.active).toBeUndefined();
  expect((await engine.initInfo()).tools).toEqual([]);
  const res = await engineRpc(token, async () => ({ id: 'lost', method: 'tools/call',
    params: { name: 'record_decision', arguments: { text: 'late' } } }));
  expect(res.body).toMatchObject({ result: { isError: true } });
  expect(decisionStore.list('pi-test')).toHaveLength(0);
});

it.each(['missing', 'old', 'exposed', 'malformed', 'duplicate'])('激活回执 %s 时清除旧显示，执行仍受限，下一次有效确认恢复', async failure => {
  await engine.initInfo();
  const direct = 'mcp__cosyee__record_decision';
  const current = () => engine.toolState?.tools.find(t => t.id === direct);
  const client = engine['bridge']['client']!;
  const send = vi.spyOn(client, 'send').mockImplementationOnce(raw => {
    const msg = JSON.parse(String(raw));
    const activeTools = failure === 'exposed' ? [direct] : failure === 'malformed' ? [null] : failure === 'duplicate' ? ['read', 'read'] : [];
    const revision = failure === 'missing' ? undefined : msg.revision - (failure === 'old' ? 1 : 0);
    client.emit('message', Buffer.from(JSON.stringify({ ack: msg.id, revision, activeTools })));
  });
  try {
    await engine.liveApply([direct], 'disabled');
    expect(current()).toMatchObject({ enabled: false, visible: null });
    expect(engine.gateAlert).toContain('未确认可见性');
    const gate = await engine['rpc']('test_gate', { toolName: direct });
    expect(gate).toMatchObject({ block: true });
  } finally {
    send.mockRestore();
  }
  await engine.liveApply([direct], 'retry');
  expect(current()).toMatchObject({ enabled: false, visible: false });
  expect(engine.gateAlert).toBeUndefined();
  await engine.liveApply([], 'restored');
  expect(current()).toMatchObject({ enabled: true, visible: true });
  expect(decisionStore.list('pi-test')).toHaveLength(0);
});
