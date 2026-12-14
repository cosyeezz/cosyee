import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Json } from '../../transcript.js';
import { TranscriptStore } from '../kit/transcript.js';
import { createPiEngine, type PiEngine } from './index.js';

const config = { model: 'test/one', effort: 'low' } as const;
let cwd: string;
let engine: PiEngine;
let events: Json[];
let lifecycle: EventEmitter;
const stopped = vi.fn();
const ended = vi.fn();
const native = vi.fn();
const context = vi.fn();

function make(isNew = true, extraEnv?: Record<string, string>) {
  const signals = lifecycle = new EventEmitter();
  return createPiEngine({
    sessionId: 'pi-test', cwd, config, isNew,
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
      onStopped: stopped, onStatus: vi.fn(), onSettings: vi.fn(),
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
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-test-'));
  vi.stubEnv('COSYEE_HOME', cwd);
  events = [];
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
  expect(await engine.caps.models()).toEqual([{ id: 'test/one', name: 'one' }]);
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
    'get_state', 'prompt', 'set_model', 'set_thinking_level', 'steer', 'prompt',
  ]);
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
