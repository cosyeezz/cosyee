import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Json } from '../../transcript.js';
import { CcShaper } from '../kit/shaper.js';
import { CodexEvents } from './events.js';
import { TranscriptStore } from '../kit/transcript.js';
import { createCodexEngine, type CodexEngine } from './index.js';

const config = { model: 'gpt-5.3-codex', effort: 'low' } as const;
let cwd: string;
let engine: CodexEngine;
let events: Json[];
let lifecycle: EventEmitter;
const stopped = vi.fn();
const ended = vi.fn();
const monitor = { start: vi.fn(), end: vi.fn() };
const usage = vi.fn();
const native = vi.fn();

function make(isNew = true) {
  const signals = lifecycle = new EventEmitter();
  return createCodexEngine({
    sessionId: 'codex-test', cwd, config, isNew,
    evolve: { monitor } as never,
    flagSettings: () => ({ skillOverrides: { 'test-visible': 'on', 'test-hidden': 'off' } }),
    extraEnv: () => ({ COSYEE_BROWSER_CALLER: 'test' }),
    hooks: {
      onEvent(e) {
        events.push(e as Json);
        if ((e as Json).subtype === 'init') signals.emit('init');
      },
      onTurnEnd(info) {
        ended(info);
        signals.emit('turnEnd');
      },
      onStopped: stopped, onStatus: vi.fn(), onSettings: vi.fn(),
      onExit() { signals.emit('exit'); },
    },
  }, {
    codexPath: fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url)),
    accountDir: path.join(cwd, 'agent'), nativeId: isNew ? undefined : 'thread-test', onUsage: usage, onNativeId: native,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-test-'));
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
  // agent_settled 先于最后几条异步写盘。与 CodexEngine.rewind 一样等待当前 writer 的队列。
  await engine['store'].append({});
}

it('按 cc 格式落盘，按原生线程续接且不重复导入历史', async () => {
  expect(await engine.request('get_context_usage')).toEqual({});
  engine.send('hello', config, 'first');
  await idle();
  expect(stopped).not.toHaveBeenCalled();
  expect(monitor.start).toHaveBeenCalledWith(expect.objectContaining({ backend: 'codex', tool: 'Bash', scope: 'main' }));
  expect(monitor.end).toHaveBeenCalledWith('cmd', 'ok', undefined, expect.any(Number));
  expect(native).toHaveBeenCalledWith('thread-test');
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 120, maxTokens: 400000 });
  expect(usage).toHaveBeenCalledWith([expect.objectContaining({
    input: 70, output: 20, read: 30, create: 0, model: config.model, tools: ['cmd'],
  })]);
  const file = new TranscriptStore(engine.sessionId, cwd).file;
  const rows = read(file);
  expect(rows.map(r => r.type)).toEqual(['user', 'assistant', 'assistant', 'assistant', 'user', 'assistant']);
  expect(rows[0]).toMatchObject({ uuid: 'first', message: { content: 'hello' } });
  expect(events.find(e => e.subtype === 'init')).toMatchObject({ subtype: 'init', model: config.model });
  expect(rows[1].message.content[0].type).toBe('thinking');
  expect(rows[2].message.content[0].text).toBe('answer');
  expect(rows[3].message.content[0]).toMatchObject({ type: 'tool_use', name: 'Bash', id: 'cmd', input: { command: 'echo ok' } });
  expect(rows[4].message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'cmd', content: 'ok' });
  expect(events.find(e => e.type === 'result')).toMatchObject({ subtype: 'success', result: 'done', modelUsage: {
    [config.model]: { inputTokens: 70, cacheReadInputTokens: 30, cacheCreationInputTokens: 0, outputTokens: 20 },
  } });
  await close();
  engine = make(false);
  expect((await engine.caps.models()).map(m => m.id)).toEqual(['one', 'two']);
  expect(read().filter(r => r.method.startsWith('thread/')).map(r => r.method)).toEqual(['thread/start', 'thread/resume']);
  engine.send('again', config, 'second');
  await idle();
  const resumed = read(file);
  expect(resumed.slice(0, rows.length)).toEqual(rows);
  expect(resumed[rows.length]).toMatchObject({ uuid: 'second', parentUuid: rows.at(-1)?.uuid });
  expect(resumed.length).toBe(rows.length * 2);
});

it('只运行委派子代理，initInfo 与主会话初始化事件列出相同工具和可见技能', async () => {
  for (const name of ['test-visible', 'test-hidden']) {
    const dir = path.join(cwd, '.claude', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'test');
  }
  expect(engine.runningSubagent()).toBe('delegate');
  const info = await engine.initInfo();
  expect(info.model).toBe(config.model);
  expect(info.tools).toEqual(['Bash', 'Edit', 'Write', 'WebSearch', 'WebFetch', 'Read']);
  expect(info.skills).toContain('test-visible');
  expect(info.skills).not.toContain('test-hidden');
  engine.send('hello', config);
  await idle();
  expect(events.find(e => e.subtype === 'init')).toMatchObject(info);
  expect(read(engine['store'].file).some(e => e.subtype === 'init' || e.type === 'result')).toBe(false);
});

it('打断走 turn/interrupt 并收尾', async () => {
  const ready = once(lifecycle, 'init');
  engine.send('hold', config);
  await ready;
  engine.interrupt();
  await idle();
  expect(read().at(-1)?.method).toBe('turn/interrupt');
  expect(ended).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true }));
  expect(events.find(e => e.type === 'result')?.stop_reason).toBe('aborted');
});

it('额度错误只上报一次并结束当前轮', async () => {
  engine.send('limit', config);
  await idle();
  expect(events.filter(e => e.type === 'rate_limit_event')).toHaveLength(1);
  expect(stopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rate_limit' }));
});

it('多文件补丁、搜索、图片和桥工具沿用 cc 名称', () => {
  const shaper = new CcShaper({ sessionId: engine.sessionId, cwd, model: config.model, source: 'codex' });
  const translator = new CodexEvents({ model: config.model, tools: [], skills: [] }, event => events.push(...shaper.push(event)));
  translator.push('turn/started', {});
  const items = [
    { type: 'fileChange', changes: [
      { path: 'a', kind: { type: 'add' }, diff: '+new' },
      { path: 'b', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new' },
    ] },
    { type: 'webSearch', query: 'query' },
    { type: 'webSearch', action: { type: 'openPage', url: 'https://example.org' } },
    { type: 'imageView', path: 'a.png' },
    ...['Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'delegate'].map(tool =>
      ({ type: 'mcpToolCall', server: 'cosyee', tool, arguments: {}, result: { content: [{ type: 'text', text: 'ok' }] } })),
  ];
  for (const [i, item] of items.entries()) {
    translator.push('item/started', { item: { ...item, id: String(i), status: 'inProgress' } });
    translator.push('item/completed', { item: { ...item, id: String(i), status: 'completed' } });
  }
  const calls = events.filter(e => e.type === 'assistant').map(e => e.message.content[0]);
  expect(calls.map(c => c.name)).toEqual(['Write', 'Edit', 'WebSearch', 'WebFetch', 'Read',
    'Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'mcp__cosyee__delegate']);
  expect(calls[1].input).toMatchObject({ file_path: 'b', old_string: 'old', new_string: 'new' });
  expect(events.filter(e => e.type === 'user').map(e => e.message.content[0].tool_use_id)).toEqual(calls.map(c => c.id));
});
