import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CompactAdvisor } from '../../claude/compactAdvisor.js';
import { DecisionStore } from '../../claude/decisionStore.js';
import { versionLess } from '../../delegate/codexProtocol.js';
import type { Json } from '../../transcript.js';
import { engineRpc } from '../kit/mcpBridge.js';
import { CcShaper } from '../kit/shaper.js';
import { CodexEvents } from './events.js';
import { TranscriptStore } from '../kit/transcript.js';
import type { EngineModel } from '../types.js';
import { createCodexEngine, type CodexEngine, type CodexExtra } from './index.js';

const config = { model: 'gpt-5.3-codex', effort: 'low' } as const;
let cwd: string;
let engine: CodexEngine;
let events: Json[];
let lifecycle: EventEmitter;
const stopped = vi.fn();
const ended = vi.fn();
const monitor = { start: vi.fn(), end: vi.fn() };
const context = vi.fn();
const usage = vi.fn();
const native = vi.fn();

function make(isNew = true, nativeId = 'thread-test', opts?: { model?: string; baseDeny?: string[] }, extra?: Partial<CodexExtra>) {
  const signals = lifecycle = new EventEmitter();
  const cfg = opts?.model ? { ...config, model: opts.model } : config;
  return createCodexEngine({
    sessionId: nativeId === 'thread-test' ? 'codex-test' : 'branch-test', cwd, config: cfg, isNew,
    advisor: new CompactAdvisor({ limits: () => null }), decisionStore: new DecisionStore(cwd),
    evolve: { monitor } as never,
    flagSettings: () => ({ skillOverrides: { 'test-visible': 'on', 'test-hidden': 'off', 'native-only': 'on' } }),
    extraEnv: () => ({ COSYEE_BROWSER_CALLER: 'test', COSYEE_API_URL: 'http://127.0.0.1:12345' }),
    hooks: {
      onPrompts(items) { if (items.length) signals.emit('prompt', items[0]); },
      onEvent(e) {
        events.push(e as Json);
        if ((e as Json).status === 'compacting') signals.emit('compacting');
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
    onContext: context,
    baseDeny: opts?.baseDeny,
    codexPath: fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url)),
    accountDir: path.join(cwd, 'agent'), nativeId: isNew ? undefined : nativeId, onUsage: usage, onNativeId: native,
    ...extra,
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
  for (const name of ['test-visible', 'test-hidden', 'native-only']) {
    const root = name === 'native-only' ? '.claude' : '.agents';
    const dir = path.join(cwd, root, 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'test');
  }
  const info = await engine.initInfo();
  expect(info.model).toBe(config.model);
  expect(info.tools).toEqual(expect.arrayContaining(['exec_command', 'write_stdin', 'web_search', 'view_image',
    'Skill', 'ExitPlanMode', 'AskUserQuestion', 'EnterPlanMode', 'mcp__cosyee__record_decision']));
  expect(info.tools).not.toContain('Bash');
  expect(info.tools).not.toContain('Read');
  expect(info.tools).not.toContain('apply_patch');
  expect(info.skills).toContain('test-visible');
  expect(info.skills).not.toContain('test-hidden');
  expect(info.skills).not.toContain('native-only');
  engine.send('hello', config);
  await idle();
  expect(events.find(e => e.subtype === 'init')).toMatchObject(info);
  expect(read(engine['store'].file).some(e => e.subtype === 'init' || e.type === 'result')).toBe(false);
});

it('非只读桥工具 record_decision 通过 Codex 审批', async () => {
  engine.send('decision', config);
  await idle();
  expect(events.find(e => e.message?.content?.[0]?.tool_use_id === 'decision')?.message.content[0])
    .toMatchObject({ type: 'tool_result', content: 'ok' });
});

it('分支立即续发且源线程仍可续发', async () => {
  await history();
  const source = engine;
  const signals = lifecycle;
  const id = await source.fork();
  engine = make(false, id);
  try {
    await engine.loadSession();
    engine.send('branch', config);
    await idle();
  } finally {
    await close();
    engine = source;
    lifecycle = signals;
  }
  engine.send('source', config);
  await idle();
  expect(read().filter(r => r.method === 'turn/start').slice(-2).map(r => r.params.threadId))
    .toEqual([id, 'thread-test']);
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
  expect(calls.map(c => c.name)).toEqual(['Write', 'Edit', 'WebSearch', 'WebFetch', 'view_image',
    'Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'mcp__cosyee__delegate']);
  expect(calls[1].input).toMatchObject({ file_path: 'b', old_string: 'old', new_string: 'new' });
  expect(events.filter(e => e.type === 'user').map(e => e.message.content[0].tool_use_id)).toEqual(calls.map(c => c.id));
});

it.each(['allow', 'deny', 'drain', 'plan'])('逐项明确应答原生审批 %s', async mode => {
  if (mode === 'deny') await engine.liveApply(['Bash', 'Write'], 'restricted');
  if (mode === 'drain') vi.spyOn(engine, 'stopForDrain').mockReturnValue('drain');
  engine.send(mode, { ...config, permissionMode: mode === 'plan' ? 'plan' : 'auto' });
  await idle();
  expect(read().filter(r => r.method.startsWith('reply/'))).toHaveLength(6);
  expect(stopped).not.toHaveBeenCalled();
});

it('原生问题等待卡片，按协议问题 ID 返回答案', async () => {
  const prompt = once(lifecycle, 'prompt');
  engine.send('question', config);
  const [card] = await prompt;
  expect(ended).not.toHaveBeenCalled();
  expect(engine.reply(card.id, { kind: 'answer', answers: { 'Color?': 'red' } })).toBe(true);
  await idle();
  expect(read().at(-1)?.method).toBe('reply/q');
});

async function call(name: string, args: Json) {
  const response = await engineRpc(engine['bridge']!.token, async () =>
    ({ method: 'tools/call', id: 1, params: { name, arguments: args } }));
  return (response.body as Json).result;
}

it('桥按裸名列出工具，实时禁用和排空先于分发，关闭后令牌失效', async () => {
  await engine.initInfo();
  const token = engine['bridge']!.token;
  const list = () => engineRpc(token, async () => ({ method: 'tools/list', id: 2 }));
  const names = ((await list()).body as Json).result.tools.map((t: Json) => t.name);
  expect(names).toContain('record_decision');
  expect(names.some((n: string) => n.startsWith('mcp__'))).toBe(false);
  await engine.liveApply(['mcp__cosyee__record_decision'], 'restricted');
  expect(await call('record_decision', { text: 'test' })).toMatchObject({ isError: true });
  vi.spyOn(engine, 'stopForDrain').mockReturnValue('drain');
  expect(await call('EnterPlanMode', {})).toMatchObject({ isError: true, content: [{ text: 'drain' }] });
  await close();
  expect((await list()).status).toBe(401);
});

const cards = [
  ['ExitPlanMode', { plan: 'plan' }, { kind: 'approve' }, 'The plan was approved. Permission mode is now auto: you can edit files and run commands.'],
  ['ExitPlanMode', { plan: 'plan' }, { kind: 'revise', feedback: 'redo' }, 'The user did not approve the plan. Their feedback:\nredo'],
  ['confirm_intent', { understanding: 'test' }, { kind: 'intentConfirm' }, 'confirmed：用户确认，按以上理解执行。'],
  ['confirm_intent', { understanding: 'test' }, { kind: 'intentCorrect', text: 'redo' }, 'corrected：用户纠正如下，按纠正执行：\nredo'],
  ['AskUserQuestion', { questions: [{ header: 'color', question: 'Color?', multiSelect: false,
    options: ['red', 'blue'].map(label => ({ label, description: label })) }] },
    { kind: 'skip' }, 'The user chose not to answer these questions. Continue with your best judgment.'],
] as const;
for (const [name, args, reply, expected] of cards) {
  async function answer() {
    await engine.initInfo();
    const prompt = once(lifecycle, 'prompt');
    const pending = call(name, args);
    const [card] = await prompt;
    expect(engine.reply(card.id, reply)).toBe(true);
    const result = await pending;
    expect(result.content[0].text).not.toContain('已提交，等待用户回应');
    return result.content[0].text;
  }
  it(name + ' 阻塞等待 ' + reply.kind, async () => { await answer(); });
  it(name + ' 与 cc 文案一致 ' + reply.kind, async () => { expect(await answer()).toBe(expected); });
}

it('启动期间排队的插话只发给当前轮', async () => {
  engine.send('hold', config, 'main');
  engine.send('follow', config, 'follow');
  await idle();
  expect(read().filter(r => r.method.startsWith('turn/')).map(r => r.method)).toEqual(['turn/start', 'turn/steer']);
  expect(read(engine['store'].file).map(r => r.uuid)).toEqual(['main', 'follow']);
  expect(ended).toHaveBeenCalledTimes(1);
});

it.each(['hidden', 'unsupported'])('隐藏注入 %s 不进入用户转录', async note => {
  engine.addPendingNote(note);
  engine.send('visible', config);
  await idle();
  const [inject, start] = read().slice(-2);
  expect(inject.method).toBe('thread/inject_items');
  expect(inject.params.items[0].content[0].text).toBe(note);
  expect(start.params.input[0].text).toBe(note === 'hidden' ? 'visible' : 'unsupported\n\nvisible');
  const rows = read(engine['store'].file);
  expect(rows[0].message.content).toBe('visible');
  expect(JSON.stringify(rows)).not.toContain(note);
});

it('图片走 localImage，保留转录内原路径', async () => {
  engine.send('@"demo.png"', config);
  await idle();
  expect(read().at(-1)?.params.input[1]).toEqual({ type: 'localImage', path: path.join(cwd, 'demo.png') });
  expect(read(engine['store'].file)[0].message.content).toBe('@"demo.png"');
  expect(stopped).not.toHaveBeenCalled();
});

it('进程退出结束错误轮，下一轮重新启动并恢复同一线程', async () => {
  engine.send('crash', config);
  await idle();
  expect(stopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'fatal' }));
  expect(events.find(e => e.type === 'result')?.stop_reason).toBe('error');
  engine.send('next', config);
  await idle();
  expect(read().filter(r => r.method.startsWith('thread/')).map(r => r.method)).toEqual(['thread/start', 'thread/resume']);
  expect(ended).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }));
});

it('中断五秒仍不收尾，只关闭本会话进程', async () => {
  const ready = once(lifecycle, 'init');
  engine.send('stuck', config);
  await ready;
  const proc = engine['proc']!;
  const request = vi.spyOn(proc, 'request');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    engine.interrupt();
    await request.mock.results[0].value;
    vi.advanceTimersByTime(4999);
    expect(proc.dead).toBe(false);
    vi.advanceTimersByTime(1);
    expect(proc.dead).toBe(true);
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true }));
  } finally {
    vi.useRealTimers();
    await proc.whenClosed();
  }
});

it.each([['hold', 120_000], ['idle-watch', 600_000], ['tool-watch', 1_800_000]] as const)(
  '看门狗 %s 到期后结束当前轮', async (text, ms) => {
    await engine.initInfo();
    const proc = engine['proc']!;
    const watch = engine['watch'].bind(engine);
    const armed = once(lifecycle, 'armed');
    vi.spyOn(engine as any, 'watch').mockImplementation((...args: unknown[]) => {
      watch(Number(args[0]));
      if (args[0] === ms) lifecycle.emit('armed');
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ready = once(lifecycle, 'init');
      engine.send(text, config);
      await Promise.all([ready, armed]);
      await engine['submitted'];
      vi.advanceTimersByTime(ms - 1);
      expect(proc.dead).toBe(false);
      vi.advanceTimersByTime(1);
      expect(stopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'fatal' }));
    } finally {
      vi.useRealTimers();
      if (proc.dead) await proc.whenClosed();
    }
  },
);

async function prepareCompact(mode: string) {
  fs.writeFileSync(path.join(cwd, 'compact-mode'), mode);
  engine.send('before', config);
  await idle();
  expect(context).toHaveBeenCalledWith(120, 400000);
  expect(engine.recordDecision('keep-me').ok).toBe(true);
  return read(engine['store'].file);
}

it('request_compaction 经宿主触发原生压缩，先注入重点再压缩，不额外起轮且仅一次边界和一次纪要注入', async () => {
  const before = await prepareCompact('ok');
  const store = engine['options'].decisionStore!;
  expect(store.replaceAll('codex-test', '- keep-me-updated', 200).ok).toBe(true);
  expect(await call('request_compaction', { focus: 'focus' })).toMatchObject({ isError: false });
  const focus = engine['options'].advisor!.takeRequest();
  expect(focus).toBe('focus');
  engine.send('/compact ' + focus, config);
  await idle();
  expect(engine.compactedAt).toBeGreaterThan(0);
  expect(ended).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, compactedInTurn: true }));
  expect(await engine.request('get_context_usage')).toEqual({});
  expect(read(engine['store'].file).slice(before.length)).toMatchObject([{ subtype: 'compact_boundary' }]);
  const rpcsAfterCompact = read();
  expect(rpcsAfterCompact.filter(r => r.method === 'turn/start')).toHaveLength(1);
  const [injectFocus, compactStart] = rpcsAfterCompact.slice(-2);
  expect(injectFocus.method).toBe('thread/inject_items');
  expect(injectFocus.params.items[0].content[0].text).toContain('focus');
  expect(compactStart.method).toBe('thread/compact/start');
  engine.send('after', config);
  await idle();
  engine.send('again', config);
  await idle();
  const notes = read().filter(r => r.method === 'thread/inject_items');
  expect(notes).toHaveLength(2);
  expect(notes[0].params.items[0].content[0].text).toContain('focus');
  expect(notes[1].params.items[0].content[0].text).toContain('- keep-me-updated');
});

it('record_decision(all=…) 按模型给的内容整份替换，不限制删减', async () => {
  await engine.initInfo();
  const store = engine['options'].decisionStore!;
  const seed = Array.from({ length: 8 }, (_, i) => `- 规则 ${i + 1}`).join('\n');
  expect(store.append('codex-test', seed, 100).ok).toBe(true);
  const res = await call('record_decision', { all: '- 只剩一条' });
  expect(res).toMatchObject({ isError: false });
  expect(store.list('codex-test').map((d) => d.text)).toEqual(['只剩一条']);
});

it.each(['/compact', '/compact   \n\t '])('空重点 %j 压缩不调用 thread/inject_items', async cmd => {
  await prepareCompact('ok');
  engine.send(cmd, config);
  await idle();
  expect(ended).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true, compactedInTurn: true }));
  const rpcs = read();
  expect(rpcs.filter(r => r.method === 'thread/inject_items')).toHaveLength(0);
  expect(rpcs.at(-1)?.method).toBe('thread/compact/start');
});

it('压缩前注入重点失败时不触发 thread/compact/start 且不更改转录、用量、时间或待注入纪要', async () => {
  const before = await prepareCompact('inject-fail');
  engine.send('/compact keep-focus', config);
  await idle();
  const rpcs = read();
  expect(rpcs.filter(r => r.method === 'thread/inject_items')).toHaveLength(1);
  expect(rpcs.filter(r => r.method === 'thread/compact/start')).toHaveLength(0);
  expect(ended).toHaveBeenLastCalledWith(expect.objectContaining({
    ok: false, interrupted: false, compactedInTurn: false,
  }));
  expect(engine.compactedAt).toBe(0);
  expect(engine.takePendingNotes()).toEqual([]);
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 120, maxTokens: 400000 });
  expect(read(engine['store'].file)).toEqual(before);
});

it.each(['failed', 'declined', 'error', 'turn-error', 'reject', 'interrupt', 'crash', 'timeout'])(
  '压缩 %s 不更改转录、用量、时间或待注入纪要', async mode => {
    const before = await prepareCompact(mode);
    const proc = engine['proc']!;
    const started = once(lifecycle, 'compacting');
    if (mode === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      engine.send('/compact', config);
      if (mode === 'interrupt' || mode === 'timeout') {
        await started;
        if (mode === 'interrupt') engine.interrupt();
        else vi.advanceTimersByTime(300_000);
      }
      await idle();
      expect(ended).toHaveBeenLastCalledWith(expect.objectContaining({
        ok: false, interrupted: mode === 'interrupt', compactedInTurn: false,
      }));
      expect(engine.compactedAt).toBe(0);
      expect(engine.takePendingNotes()).toEqual([]);
      expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 120, maxTokens: 400000 });
      expect(read(engine['store'].file)).toEqual(before);
    } finally {
      vi.useRealTimers();
      if (proc.dead) await proc.whenClosed();
    }
  },
);

async function history() {
  engine.send('hold', config, 'first');
  engine.send('follow', config, 'follow');
  await idle();
  engine.send('second message', config, 'second');
  await idle();
  return read(engine['store'].file);
}

it('按上一轮分支、按当前轮回退，续写接回正确父节点', async () => {
  expect(engine.caps).toMatchObject({ steer: true, fork: true, rewind: 'native', compact: 'host',
    controlRequests: ['get_context_usage', 'rename_session'], images: true });
  const rows = await history();
  expect(await engine.fork('second')).toBe('fork-test');
  expect(read().filter(r => r.method.startsWith('thread/')).slice(-3).map(r => r.method))
    .toEqual(['thread/turns/list', 'thread/turns/list', 'thread/fork']);
  expect(read().at(-1)?.params).toEqual({ threadId: 'thread-test', lastTurnId: 'turn-1' });
  expect(await engine.fork()).toBe('fork-test');
  expect(read().at(-1)?.params).toEqual({ threadId: 'thread-test' });
  expect(read(engine['store'].file)).toEqual(rows);
  expect(await engine.rewind('second')).toEqual({ rewound: true, prefillText: 'second message' });
  expect(read().at(-1)?.params).toEqual({ threadId: 'thread-test', beforeTurnId: 'turn-2' });
  expect(read(engine['store'].file)).toEqual(rows.slice(0, 2));
  expect(await engine.request('get_context_usage')).toEqual({});
  engine.send('new', config, 'third');
  await idle();
  expect(read(engine['store'].file)[2]).toMatchObject({ uuid: 'third', parentUuid: 'follow' });
  expect(await engine.fork('third')).toBe('fork-test');
});

it('插话分支与回退均返回 400，不写两份历史', async () => {
  const before = await history();
  for (const method of ['fork', 'rewind'] as const) {
    await expect(engine[method]('follow')).rejects.toMatchObject({ status: 400,
      message: 'Codex 只能按整轮分支/回退，插话消息不能作为分支或回退点' });
  }
  await expect(engine.fork('first')).rejects.toMatchObject({ status: 400 });
  await expect(engine.rewind('unknown')).rejects.toMatchObject({ status: 400 });
  expect(read().filter(r => ['thread/fork', 'thread/revert'].includes(r.method))).toHaveLength(0);
  expect(read(engine['store'].file)).toEqual(before);
});

it('原生回退失败还原原文件、用量和写入链', async () => {
  const before = await history();
  const file = engine['store'].file;
  const bytes = fs.readFileSync(file);
  fs.writeFileSync(path.join(cwd, 'reject-revert'), '');
  await expect(engine.rewind('second')).rejects.toThrow('revert rejected');
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(await engine.request('get_context_usage')).toEqual({ totalTokens: 120, maxTokens: 400000 });
  engine.send('new', config, 'new');
  await idle();
  expect(read(file)[before.length].parentUuid).toBe(before.at(-1)?.uuid);
  expect(await engine.fork('new')).toBe('fork-test');
  expect(read().at(-1)?.params.lastTurnId).toBe('turn-2');
});

it('压缩轮不占用用户消息序号，分支包含前一轮压缩', async () => {
  await prepareCompact('ok');
  engine.send('/compact', config);
  await idle();
  engine.send('next', config, 'next');
  await idle();
  await engine.fork('next');
  expect(read().at(-1)?.params.lastTurnId).toBe('compact-2');
});

it('历史不一致时不猜测轮次', async () => {
  await history();
  await engine['store'].user('extra', 'extra');
  await expect(engine.rewind('first')).rejects.toMatchObject({ status: 400 });
  expect(read().some(r => r.method === 'thread/revert')).toBe(false);
});

it('gpt-5.4 与 gpt-5.5 原生工具目录区分 apply_patch，并展开外部 MCP 工具且支持启动期 disabled_tools 裁剪', async () => {
  fs.writeFileSync(path.join(cwd, 'mcp-servers.json'), JSON.stringify({
    data: [
      { name: 'cosyee', tools: [{ name: 'record_decision' }] },
      { name: 'github', tools: [{ name: 'list_issues' }, { name: 'create_issue' }] },
      { name: 'docs', tools: { search: {}, fetch: {} } },
    ],
  }));
  await close();
  engine = make(true, 'thread-test', {
    model: 'gpt-5.4',
    baseDeny: ['mcp__github__create_issue', 'exec_command', 'ls'],
  });
  const info54 = await engine.initInfo();
  expect(info54.tools).toEqual(expect.arrayContaining([
    'exec_command', 'write_stdin', 'web_search', 'view_image',
    'mcp__github__list_issues', 'mcp__docs__search', 'mcp__docs__fetch',
  ]));
  expect(info54.tools).not.toContain('apply_patch');
  expect(engine.bootTools).not.toContain('apply_patch');
  expect(engine.bootTools).toContain('mcp__github__list_issues');
  expect(engine.bootTools).not.toContain('mcp__cosyee__cosyee');

  // 校验 -c mcp_servers.github.disabled_tools=["create_issue"] 注入且保持 features.hooks=false
  const argvs = read(path.join(cwd, 'argv.jsonl'));
  const lastArgv = argvs.at(-1) as string[];
  expect(lastArgv).toContain('features.hooks=false');
  expect(lastArgv).toContain('mcp_servers.github.disabled_tools=["create_issue"]');

  // 切到 gpt-5.5 后自动刷新包含 apply_patch，切回 gpt-5.4 后移除
  engine.setConfig({ model: 'gpt-5.5', effort: 'low' });
  expect(engine.bootTools).toContain('apply_patch');
  const info55 = await engine.initInfo();
  expect(info55.tools).toContain('apply_patch');
  engine.send('hello', { model: 'gpt-5.5', effort: 'low' });
  await idle();
  const init55 = events.filter(e => e.subtype === 'init').at(-1);
  expect(init55?.tools).toContain('apply_patch');

  engine.setConfig({ model: 'gpt-5.4', effort: 'low' });
  expect(engine.bootTools).not.toContain('apply_patch');
});

it('同一线程按最新 Codex 模型能力解析 turn/start 档位：默认/刷新新增移除/默认变化/其他模型回退，均不下发占位', async () => {
  await close();
  const MODEL = 'gpt-5.3-codex';
  let models: EngineModel[] = [{ id: MODEL, name: 'GPT', efforts: ['low', 'persistent'], defaultEffort: 'low' }];
  engine = make(true, 'thread-test', {}, { cachedModels: () => models });
  const send = async (model: string, effort: 'persistent' | 'default' | 'max') => {
    engine.send('hello', { model, effort });
    await idle();
  };

  await send(MODEL, 'persistent');
  await send(MODEL, 'default');

  // 刷新：新增 max，默认从 low 改为 high
  models = [{ id: MODEL, name: 'GPT', efforts: ['low', 'high', 'max', 'persistent'], defaultEffort: 'high' }];
  await send(MODEL, 'max');
  await send(MODEL, 'default');

  // 刷新：移除 persistent，默认改回 low；旧显式档位回退到新默认
  models = [{ id: MODEL, name: 'GPT', efforts: ['low', 'high', 'max'], defaultEffort: 'low' }];
  await send(MODEL, 'persistent');
  expect((await engine.caps.models()).map((m) => m.id)).toEqual([MODEL]);

  // 其他模型不支持该档位时回退到该模型自己的默认
  models = [...models, { id: 'other-model', name: 'Other', efforts: ['low', 'medium'], defaultEffort: 'medium' }];
  await send('other-model', 'persistent');

  const starts = read().filter((r) => r.method === 'turn/start');
  expect(starts.map((r) => ({
    threadId: r.params.threadId,
    model: r.params.model,
    effort: r.params.effort,
  }))).toEqual([
    { threadId: 'thread-test', model: MODEL, effort: 'persistent' },
    { threadId: 'thread-test', model: MODEL, effort: 'low' },
    { threadId: 'thread-test', model: MODEL, effort: 'max' },
    { threadId: 'thread-test', model: MODEL, effort: 'high' },
    { threadId: 'thread-test', model: MODEL, effort: 'low' },
    { threadId: 'thread-test', model: 'other-model', effort: 'medium' },
  ]);
  expect(starts.every((r) => r.params.effort !== 'default')).toBe(true);
  // 有共享账号模型能力时，主会话不再额外发 model/list RPC
  expect(read().filter((r) => r.method === 'model/list')).toHaveLength(0);
});

it('主会话禁用原生子代理，新建与恢复进程都传同样参数', async () => {
  await engine.initInfo();
  await close();
  engine = make(false);
  await engine.initInfo();
  const argvs = fs.readFileSync(path.join(cwd, 'argv.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as string[]);
  expect(argvs).toHaveLength(2);
  for (const argv of argvs) {
    expect(argv).toEqual(expect.arrayContaining([
      'features.multi_agent=false',
      'features.multi_agent_v2=false',
      'features.multi_agent_v2.max_concurrent_threads_per_session=1',
      'features.multi_agent_v2.disable_native_tools=true',
      'agents.enabled=false',
      'features.hooks=false',
      'skills.include_instructions=false',
      'skills.bundled.enabled=false',
      'tools.experimental_request_user_input.enabled=false',
    ]));
  }
});

it('Codex 0.144.0 在创建会话前拒绝并提示升级', async () => {
  const prev = process.env.COSYEE_FAKE_CODEX_VERSION;
  process.env.COSYEE_FAKE_CODEX_VERSION = '0.144.0';
  try {
    await expect(engine.initInfo()).rejects.toThrow(/Codex CLI 版本过低（0\.144\.0，需要 0\.145\.0 或更新），请升级/);
    expect(fs.existsSync(path.join(cwd, 'argv.jsonl'))).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.COSYEE_FAKE_CODEX_VERSION;
    else process.env.COSYEE_FAKE_CODEX_VERSION = prev;
  }
});

it('Codex 0.145.0 用 agents.enabled 关闭原生子代理，不带 0.163 才支持的参数', async () => {
  const prev = process.env.COSYEE_FAKE_CODEX_VERSION;
  process.env.COSYEE_FAKE_CODEX_VERSION = '0.145.0';
  try {
    await engine.initInfo();
    const argv = JSON.parse(fs.readFileSync(path.join(cwd, 'argv.jsonl'), 'utf8').trim().split('\n')[0]) as string[];
    expect(argv).toEqual(expect.arrayContaining([
      'features.multi_agent=false',
      'features.multi_agent_v2=false',
      'features.multi_agent_v2.max_concurrent_threads_per_session=1',
      'agents.enabled=false',
      'tools.experimental_request_user_input.enabled=false',
    ]));
    expect(argv).not.toContain('features.multi_agent_v2.disable_native_tools=true');
  } finally {
    if (prev === undefined) delete process.env.COSYEE_FAKE_CODEX_VERSION;
    else process.env.COSYEE_FAKE_CODEX_VERSION = prev;
  }
});

it.each<[string, string, number]>([
  ['not-a-version', '0.179.0', 2], ['not-a-version', '0.163.0', 2], ['not-a-version', '0.162.9', 1], ['not-a-version', '0.145.0', 1],
  ['0.162.0', '0.179.0', 2], ['0.162.0', '0.162.0', 1], ['0.163.0', '0.163.0', 1],
])('探测输出 %s、实际版本 %s：主会话共启动 %i 次，以全部适用的禁用参数运行', async (probed, actual, starts) => {
  vi.stubEnv('COSYEE_FAKE_CODEX_VERSION', probed);
  vi.stubEnv('COSYEE_FAKE_CODEX_HANDSHAKE', actual);
  await engine.initInfo();
  const runs = fs.readFileSync(path.join(cwd, 'argv.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  expect(runs.length).toBe(starts);
  const native = (argv: string[]) => argv.filter(v => /^(features\.multi_agent_v2|agents)\b/.test(v));
  const shared = ['features.multi_agent_v2=false', 'features.multi_agent_v2.max_concurrent_threads_per_session=1', 'agents.enabled=false'];
  if (starts === 2) expect(native(runs[0])).toEqual(shared);
  const last = runs.at(-1)!;
  expect(native(last)).toEqual(versionLess(actual, '0.163.0') ? shared : [...shared, 'features.multi_agent_v2.disable_native_tools=true']);
  // 固定禁用项排在其他配置之后，前面的额外参数盖不掉
  expect(last.slice(-3 - 2 * native(last).length, -3).filter(v => v !== '-c')).toEqual(native(last));
  const calls = fs.readFileSync(path.join(cwd, 'rpc.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).method);
  expect(calls.filter(m => m === 'initialize').length).toBe(starts);
  expect(calls.filter(m => m === 'initialized').length).toBe(1);
});

it('探测不到版本、握手确认低于最低版本：主会话拒绝并提示升级', async () => {
  vi.stubEnv('COSYEE_FAKE_CODEX_VERSION', 'not-a-version');
  vi.stubEnv('COSYEE_FAKE_CODEX_HANDSHAKE', '0.144.9');
  await expect(engine.initInfo()).rejects.toThrow(/Codex CLI 版本过低（0\.144\.9，需要 0\.145\.0 或更新），请升级/);
  expect(fs.readFileSync(path.join(cwd, 'argv.jsonl'), 'utf8').trim().split('\n').length).toBe(1);
});

it('运行中停用桥工具即时拦截但 tools/list 不变，撤销停用或无关配置后 resetPending 为 false', async () => {
  await engine.initInfo();
  const token = engine['bridge']!.token;
  const listTools = async () => ((await engineRpc(token, async () => ({ method: 'tools/list', id: 10 }))).body as Json)
    .result.tools.map((t: Json) => t.name as string);
  const initialList = await listTools();
  expect(initialList).toContain('record_decision');
  expect(engine.resetPending).toBe(false);
  expect(engine.liveDisabled).toEqual([]);

  // 空保存、跨引擎工具、锁定工具均不触发 resetPending
  await engine.liveApply([], 'default');
  expect(engine.resetPending).toBe(false);
  await engine.liveApply(['ls', 'NotebookEdit', 'exec_command', 'view_image', 'Skill'], 'default');
  expect(engine.resetPending).toBe(false);
  expect(engine.liveDisabled).toEqual([]);

  // 运行中停用可选桥工具：即时拒绝 tools/call，但 tools/list 保持启动快照不变
  await engine.liveApply(['mcp__cosyee__record_decision'], 'restricted');
  expect(engine.resetPending).toBe(true);
  expect(engine.liveDisabled).toEqual(['mcp__cosyee__record_decision']);
  expect(await listTools()).toEqual(initialList);
  expect(await call('record_decision', { text: 'blocked' })).toMatchObject({ isError: true });

  // 撤销停用回到启动快照：resetPending 恢复 false，liveDisabled 清空，tools/call 恢复放行
  await engine.liveApply([], 'default');
  expect(engine.resetPending).toBe(false);
  expect(engine.liveDisabled).toEqual([]);
  expect(await call('record_decision', { text: 'allowed' })).toMatchObject({ isError: false });
});

it('压缩完成后重建移除桥工具定义，重新启用后重建恢复', async () => {
  await prepareCompact('ok');
  await engine.liveApply(['mcp__cosyee__record_decision'], 'restricted');
  expect(engine.resetPending).toBe(true);
  engine.send('/compact', config);
  await idle();
  expect(engine.compactedAt).toBeGreaterThan(0);

  // 重建进程（以停用后的配置续接同一线程）：tools/list 与 bootTools 均移除 record_decision
  await close();
  engine = make(false, 'thread-test', { baseDeny: ['mcp__cosyee__record_decision'] });
  const infoDisabled = await engine.initInfo();
  const listDisabled = ((await engineRpc(engine['bridge']!.token, async () => ({ method: 'tools/list', id: 11 }))).body as Json)
    .result.tools.map((t: Json) => t.name as string);
  expect(listDisabled).not.toContain('record_decision');
  expect(engine.bootTools).not.toContain('mcp__cosyee__record_decision');
  expect(infoDisabled.tools).not.toContain('mcp__cosyee__record_decision');
  expect(engine.liveDisabled).toEqual([]);
  expect(engine.resetPending).toBe(false);

  // 重新启用后重建：record_decision 恢复出现在 tools/list 与 bootTools 中
  await engine.liveApply([], 'default');
  expect(engine.resetPending).toBe(true);
  await close();
  engine = make(false, 'thread-test', { baseDeny: [] });
  const infoRestored = await engine.initInfo();
  const listRestored = ((await engineRpc(engine['bridge']!.token, async () => ({ method: 'tools/list', id: 12 }))).body as Json)
    .result.tools.map((t: Json) => t.name as string);
  expect(listRestored).toContain('record_decision');
  expect(engine.bootTools).toContain('mcp__cosyee__record_decision');
  expect(infoRestored.tools).toContain('mcp__cosyee__record_decision');
});

it('compacting 且尚未分配 turnId 时取消不销毁原进程，收到 turn/started 后自动发 turn/interrupt', async () => {
  await prepareCompact('delayed-interrupt');
  const proc = engine['proc']!;
  const shutdownSpy = vi.spyOn(proc, 'shutdown');
  const pidBefore = engine.pid;

  engine.send('/compact', config);
  // 等待 thread/compact/start RPC 返回，此时 delayed-interrupt 尚未发 turn/started，故 turnId 仍为 undefined
  await engine['submitted'];
  expect(engine['compacting']).toBeTruthy();
  expect(engine['turnId']).toBeUndefined();

  engine.interrupt();
  await idle();

  expect(shutdownSpy).not.toHaveBeenCalled();
  expect(proc.dead).toBe(false);
  expect(engine.pid).toBe(pidBefore);
  expect(read().at(-1)?.method).toBe('turn/interrupt');
  expect(ended).toHaveBeenLastCalledWith(expect.objectContaining({
    ok: false, interrupted: true, compactedInTurn: false,
  }));

  // 原进程继续正常处理下一轮对话
  engine.send('after-cancel', config);
  await idle();
  expect(engine.pid).toBe(pidBefore);
  expect(ended).toHaveBeenLastCalledWith(expect.objectContaining({ ok: true }));
});
