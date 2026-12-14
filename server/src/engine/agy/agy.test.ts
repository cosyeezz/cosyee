import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createAgyEngine, type AgyEngine } from './index.js';
import { agyQuotaResetMs } from '../../delegate/agyAcp.js';
import { ensureAgyToolGuard, registerAgyMainHook, unregisterAgyMainHook } from '../../accounts/agy-env.js';
import { DecisionStore, renderDecisions } from '../../claude/decisionStore.js';
import { TranscriptStore } from '../kit/transcript.js';
import { engineRpc } from '../kit/mcpBridge.js';
import type { TurnEndInfo } from '../../claude/runner.js';
import type { Json } from '../../transcript.js';

const config = { model: 'gemini-4-hydrogen-low', effort: 'low' as const };
let root: string;
let engine: AgyEngine;
let lifecycle: EventEmitter;
const rows = (file = path.join(root, 'wire')): Json[] =>
  readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));

function setup(nativeId?: string, modelRetryMs = [5, 5, 5]) {
  root = mkdtempSync(path.join(tmpdir(), 'agy-main-'));
  vi.stubEnv('COSYEE_HOME', root);
  const signals = lifecycle = new EventEmitter();
  const hooks = {
    onEvent: vi.fn((event: unknown) => {
      if ((event as Json).event?.delta?.text === 'second') signals.emit('second');
    }),
    onTurnEnd: vi.fn((_info?: TurnEndInfo) => { signals.emit('turnEnd'); }),
    onStatus: vi.fn(), onExit: vi.fn(() => { signals.emit('exit'); }),
    onStopped: vi.fn(), onSettings: vi.fn(() => { signals.emit('settings'); }),
    onPhase(phase: string) { if (phase === 'tool-running') signals.emit('tool'); },
    onPrompts(items: { kind: string }[]) { if (items[0]?.kind === 'question') signals.emit('question'); },
  };
  const onNativeId = vi.fn();
  const decisionStore = new DecisionStore(root);
  engine = createAgyEngine({
    decisionStore, timings: { modelRetryMs },
    sessionId: 'local', cwd: root, config, isNew: !nativeId, hooks,
    extraEnv: () => ({ COSYEE_BROWSER_CALLER: 'browser', COSYEE_API_URL: 'http://127.0.0.1:1234' }),
  }, {
    agyPath: process.execPath, prefixArgs: [fileURLToPath(new URL('./fake.mjs', import.meta.url))],
    accountDir: path.join(root, 'acc'), nativeId, onNativeId,
    reminders: () => [{ id: 'note', text: 'once' }],
  });
  const events = () => hooks.onEvent.mock.calls.map(([e]) => e as Json);
  const done = async (turn = 1) => {
    if (hooks.onTurnEnd.mock.calls.length < turn) await once(signals, 'turnEnd');
    expect(hooks.onTurnEnd).toHaveBeenCalledTimes(turn);
    expect(hooks.onExit.mock.calls, JSON.stringify(hooks.onStatus.mock.calls)).toHaveLength(0);
  };
  return { ...hooks, decisionStore, onNativeId, events, done, file: new TranscriptStore('local', root).file };
}

afterEach(async () => {
  try {
    if (!engine.exited) {
      const exited = once(lifecycle, 'exit');
      engine.killSync();
      await exited;
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const sid = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
const registration = () => path.join(root, 'config', 'cosyee-main-hooks', sid + '.json');

it.each([undefined, sid])('streams and persists with native id %s', async native => {
  const f = setup(native);
  engine.send('hello', config, 'user');
  await f.done();
  const wire = rows();
  expect(wire[0]).toMatchObject({ argv: ['acp', '--gemini-dir', root, '--app-data-dir', 'acc'], sid: 'local', caller: 'browser' });
  expect(wire.find(m => m.method === 'session/prompt')).toMatchObject({ conversationId: sid, registered: true });
  expect(JSON.parse(readFileSync(registration(), 'utf8'))).toEqual({ url: wire[0].hook, sessionId: 'local' });
  expect(wire[1].params.clientCapabilities.elicitation.form).toBe(true);
  expect(wire[2].method).toBe(native ? 'session/load' : 'session/new');
  expect(wire[2].params._meta.antigravity).toMatchObject({ eagerMcpServers: ['cosyee'], systemPrompt: { append: expect.any(String) } });
  expect(wire[2].params.mcpServers[0].url).toContain('/mcp/engine/');
  expect(wire[3].params.modeId).toBe('auto');
  expect(wire[4].params.modelId).toBe(config.model);
  expect(wire[5].params).toMatchObject({ configId: 'thought_level', value: 'low' });
  expect(f.onNativeId).toHaveBeenCalledTimes(native ? 0 : 1);
  expect(JSON.stringify(f.events())).not.toContain('discard replay');
  expect(f.events().at(-1)).toMatchObject({ type: 'result', result: 'answer', modelUsage: {
    [config.model]: { inputTokens: 17, outputTokens: 3, contextWindow: 1000 },
  } });
  const history = rows(f.file);
  expect(JSON.stringify(history)).toContain('answer');
  expect(history[0].uuid).toBe('user');
  expect(JSON.stringify(history)).not.toContain('discard replay');
  expect(history.flatMap(e => e.message.content)).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'thinking', thinking: 'thinking' }),
    expect.objectContaining({ type: 'tool_use', name: 'Bash', input: { command: 'echo hi' } }),
    expect.objectContaining({ type: 'tool_result', content: 'hi' }),
  ]));
});

const prompts = () => rows().filter(m => m.method === 'session/prompt');

it('retries M437 with fresh settings and one persisted turn', async () => {
  const f = setup(sid);
  engine.send('model-retry', config, 'user');
  await f.done();
  for (const method of ['set_mode', 'set_model', 'set_config_option', 'prompt']) {
    expect(rows().filter(m => m.method === 'session/' + method)).toHaveLength(3);
  }
  expect(f.events().filter(e => e.subtype === 'init')).toHaveLength(1);
  expect(f.events().filter(e => e.type === 'result')).toEqual([expect.objectContaining({ result: 'recovered' })]);
  expect(rows(f.file).filter(m => m.uuid === 'user')).toHaveLength(1);
  expect(JSON.stringify(f.events())).not.toContain('M437');
  expect(JSON.stringify(rows(f.file))).not.toContain('M437');
});

it('replays steer blocks in order', async () => {
  const f = setup();
  engine.send('wait-model', config);
  engine.send('model-steer', config, 'next', 'next');
  await f.done();
  expect(prompts().slice(2).map(m => m.params.prompt.map((b: Json) => b.text))).toEqual([
    ['wait-model', '\n\n', 'model-steer'], ['wait-model', '\n\n', 'model-steer'],
  ]);
});

it.each(['model-tool', 'model-thought'])('fails without replay after %s', async text => {
  const f = setup();
  engine.send(text, config);
  await f.done();
  expect(prompts()).toHaveLength(1);
  expect(f.onStopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'fatal' }));
  expect(f.events().at(-1)).toMatchObject({ is_error: true });
});

it('flushes a quoted M437 as normal text', async () => {
  const f = setup();
  engine.send('model-quote', config);
  await f.done();
  expect(f.events().at(-1)).toMatchObject({ is_error: false, result: expect.stringMatching(/M437.*\n日志说明$/) });
});

it('interrupts model backoff immediately', async () => {
  const f = setup(undefined, [60_000]);
  engine.send('model-retry', config);
  await vi.waitFor(() => expect(f.onStatus).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('60s 后重试（1/3）')));
  engine.interrupt();
  await f.done();
  expect(f.onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true }));
  expect(prompts()).toHaveLength(1);
});

it('includes a steer during backoff only in the replay', async () => {
  vi.stubEnv('MODEL_FAILURES', '1');
  const f = setup(undefined, [300]);
  engine.send('model-retry', config);
  await vi.waitFor(() => expect(f.onStatus).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('后重试')));
  engine.send('extra', config, 'next', 'next');
  await f.done();
  expect(prompts()).toHaveLength(2);
  expect(prompts()[1]!.params.prompt.map((b: Json) => b.text)).toEqual(['model-retry', '\n\n', 'extra']);
});

it('clears model backoff on shutdown', async () => {
  const f = setup(undefined, [60_000]);
  engine.send('model-retry', config);
  await vi.waitFor(() => expect(f.onStatus).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('后重试')));
  const turn = engine['current']!;
  const exit = once(lifecycle, 'exit');
  engine.shutdown();
  expect(turn.retryTimer).toBeUndefined();
  await exit;
  expect(prompts()).toHaveLength(1);
});

it('reports fatal M437 after three retries', async () => {
  vi.stubEnv('MODEL_FAILURES', '4');
  const f = setup();
  engine.send('model-retry', config);
  await f.done();
  expect(prompts()).toHaveLength(4);
  expect(f.onStopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'fatal' }));
  expect(f.events().at(-1)).toMatchObject({ is_error: true, result: expect.stringMatching(/已重试 3 次.*M437/) });
});

it('waits for the last tool after both steer responses', async () => {
  const f = setup();
  const second = once(lifecycle, 'second');
  engine.send('long', config);
  engine.send('steer', config, 'next', 'next');
  await second;
  // 同一 ACP 管道上的应答保证两条 prompt 响应都已读到，再放行最后一个工具。
  const proc = engine['proc']!;
  await proc.call('test/barrier', {});
  expect(f.onTurnEnd).not.toHaveBeenCalled();
  await proc.call('test/finishTool', {});
  await f.done();
  expect(f.events().filter(e => e.type === 'result')).toHaveLength(1);
});

it('cancels active tools', async () => {
  const f = setup();
  const tool = once(lifecycle, 'tool');
  engine.send('long', config);
  await tool;
  expect(engine.phase).toBe('tool-running');
  engine.interrupt();
  await f.done();
  expect(rows().at(-1)?.method).toBe('session/cancel');
  expect(f.onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true }));
});

it.each([
  ['auto', { name: 'read_file' }, 'yes'],
  ['auto', { name: 'write_to_file' }, 'yes'],
  ['plan', { name: 'read_file' }, 'yes'],
  ['plan', { name: 'write_to_file' }, 'no'],
  ['plan', { name: 'replace_file_content' }, 'no'],
  ['plan', { name: 'multi_replace_file_content' }, 'no'],
  ['plan', { name: 'run_command', rawInput: { CommandLine: 'rm file' } }, 'no'],
  ['plan', { title: 'run_command', args: { CommandLine: 'git status' } }, 'yes'],
] as const)('checks %s permission for %j', async (permissionMode, toolCall, optionId) => {
  const f = setup();
  engine.send('permission ' + JSON.stringify(toolCall), { ...config, permissionMode });
  await f.done();
  expect(rows().at(-1)?.result.outcome).toEqual({ outcome: 'selected', optionId });
});

it.each([true, false])('elicitation answer %s', async accept => {
  const f = setup();
  const question = once(lifecycle, 'question');
  engine.send('ask', config);
  await question;
  expect(engine.promptItems()[0]?.kind).toBe('question');
  engine.reply(engine.promptItems()[0].id, accept ? { kind: 'answer', answers: { 'Which?': 'Second' } } : { kind: 'skip' });
  await f.done();
  expect(rows().at(-1)?.result).toEqual(accept ? { action: 'accept', content: { pick: 'b' } } : { action: 'decline' });
});

it('reports split quota messages', async () => {
  const f = setup();
  const start = Math.floor(Date.now() / 1000);
  engine.send('quota', config);
  engine.send('later', config, 'queued', 'later');
  await f.done();
  expect(engine.queueItems()[0]).toMatchObject({ id: 'queued', held: 'restart' });
  expect(rows().filter(m => m.method === 'session/prompt')).toHaveLength(1);
  const { resetsAt } = f.onStopped.mock.calls[0][0];
  expect(resetsAt).toBeGreaterThanOrEqual(start + 3 * 3600);
  expect(resetsAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3 * 3600);
  expect(f.onStopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rate_limit', resetsAt }));
  expect(f.events().find(e => e.type === 'rate_limit_event')).toMatchObject({ rate_limit_info: { resetsAt } });
});

it('parses mixed quota reset durations in milliseconds', () => {
  expect(agyQuotaResetMs('⚠ Individual quota reached. Resets in 2h46m50s.')).toBe(10_010_000);
});

it('omits resetsAt when the quota message has no reset duration', async () => {
  const f = setup();
  engine.send('quota-no-reset', config);
  await f.done();
  expect(f.onStopped.mock.calls[0][0]).toMatchObject({ kind: 'rate_limit' });
  expect(f.onStopped.mock.calls[0][0]).not.toHaveProperty('resetsAt');
  const event = f.events().find(e => e.type === 'rate_limit_event');
  expect(event?.rate_limit_info.resetsAt).toBeUndefined();
});

it('reloads an idle crashed process without replaying the user prompt', async () => {
  const f = setup();
  engine.send('disconnect', config);
  await f.done();
  const reloaded = once(lifecycle, 'settings');
  engine['proc']!.write({ method: 'test/disconnect' });
  await reloaded;
  expect(rows().filter(m => m.method === 'session/load')).toHaveLength(1);
  expect(rows().filter(m => m.method === 'session/prompt')).toHaveLength(1);
  expect(f.onNativeId).toHaveBeenCalledOnce();
});

it('sends image blocks, forks the whole session and emits a compact boundary', async () => {
  const f = setup();
  writeFileSync(path.join(root, 'a.png'), 'image');
  engine.send('look @"a.png"', config);
  await f.done();
  expect(rows().at(-1)?.params.prompt[1]).toEqual({ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' });
  expect(await engine.fork()).toBe('forked');
  f.decisionStore.append('local', 'Keep the current protocol');
  engine.send('/compact', config);
  await f.done(2);
  expect(f.onTurnEnd.mock.calls[1][0]?.compactedInTurn).toBe(true);
  expect(rows(f.file).at(-1)?.subtype).toBe('compact_boundary');
  const items = f.decisionStore.list('local');
  expect(items).toHaveLength(1);
  engine.send('continue', config);
  await f.done(3);
  const invoke = async () => (await fetch(rows()[0].hook, {
    method: 'POST', body: JSON.stringify({ hookEventName: 'PreInvocation' }),
  })).json();
  expect(await invoke()).toMatchObject({
    injectSteps: expect.arrayContaining([{ systemMessage: { systemMessage: renderDecisions(items) } }]),
  });
  expect(await invoke()).toEqual({});
});

it('returns the plan card immediately and sets auto before the hidden follow-up', async () => {
  const f = setup();
  engine.send('permission {"name":"cosyee/ExitPlanMode"}', { ...config, permissionMode: 'plan' });
  await f.done();
  expect(rows().at(-1)?.result.outcome).toEqual({ outcome: 'selected', optionId: 'yes' });
  const token = rows()[2].params.mcpServers[0].url.split('/').at(-1);
  const response = await engineRpc(token, async () => ({
    id: 1, method: 'tools/call', params: { name: 'ExitPlanMode', arguments: { plan: 'proposal' } },
  }));
  expect(JSON.stringify(response.body)).toContain('等待用户回应');
  const [card] = engine.promptItems();
  expect(card.kind).toBe('plan');
  expect(engine.reply(card.id, { kind: 'approve' })).toBe(true);
  await f.done(2);
  expect(rows().at(-2)?.params.modeId).toBe('auto');
  expect(rows().at(-1)?.params.prompt[0].text).toContain('User confirmation result');
  expect(rows(f.file).some(m => m.isMeta && m.message.content.includes('User confirmation result'))).toBe(true);
});

it('installs scoped hooks, preserves delegate guard and deduplicates reminders', async () => {
  const f = setup();
  ensureAgyToolGuard(root);
  const dir = path.join(root, 'config');
  const file = path.join(dir, 'hooks.json');
  writeFileSync(file, JSON.stringify({ other: { enabled: true }, ...JSON.parse(readFileSync(file, 'utf8')) }));
  engine.send('hello', config);
  await f.done();
  const before = readFileSync(file, 'utf8');
  ensureAgyToolGuard(root);
  expect(readFileSync(file, 'utf8')).toBe(before);
  const hooks = JSON.parse(before);
  expect(hooks['cosyee-delegate-tools'].PreToolUse[0].hooks[0].command).toContain('--allow=');
  expect(hooks.other.enabled).toBe(true);
  expect(hooks.cosyeeMain.PreInvocation[0].type).toBe('command');
  expect(hooks.cosyeeMain.PreToolUse[0].hooks[0].command).toContain('cosyee-main.mjs');
  expect(new RegExp(hooks.cosyeeMain.PreToolUse[0].matcher).test('mcp_cosyee_ExitPlanMode')).toBe(true);
  const run = async (name: string, event = 'PreToolUse', main = true, guard = false, raw?: string) => {
    const script = guard ? 'cosyee-tool-guard.mjs' : 'cosyee-main.mjs';
    const child = spawn(process.execPath, [path.join(dir, script), '--allow=read_file'], {
      cwd: dir, env: { ...process.env, COSYEE_SESSION_ID: '', COSYEE_AGY_MAIN_HOOK: '' },
    });
    let out = '';
    child.stdout.on('data', chunk => out += chunk);
    child.stdin.end(raw ?? JSON.stringify({ conversationId: main ? sid : '00000000-0000-0000-0000-000000000000',
      hookEventName: event, toolCall: { id: 't', name, args: {} }, toolResult: 'old' }));
    expect((await once(child, 'close'))[0]).toBe(0);
    return JSON.parse(out);
  };
  expect(await run('invoke_subagent')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('mcp_cosyee_delegate') });
  expect(await run('mcp_cosyee_ExitPlanMode')).toEqual({ decision: 'allow' });
  expect(await run('read_file', 'PreToolUse', false, true)).toEqual({ decision: 'allow' });
  for (const raw of ['{', '{}', '{"conversationId":"../bad"}']) {
    expect(await run('', 'PreToolUse', true, false, raw)).toEqual({});
  }
  expect(await run('exit_plan_mode')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('ExitPlanMode') });
  expect(await run('invoke_subagent', 'PreToolUse', false)).toEqual({ decision: 'allow' });
  expect(await run('ask_question', 'PreToolUse', false, true)).toMatchObject({ decision: 'deny' });
  expect(await run('ask_question', 'PreToolUse', true, true)).toEqual({ decision: 'allow' });
  expect(await run('', 'PreInvocation')).toEqual({ injectSteps: [{ systemMessage: { systemMessage: 'once' } }] });
  expect(await run('', 'PreInvocation')).toEqual({});
  await run('read_file', 'PostToolUse');
  await run('read_file', 'PostToolUse');
  expect((await run('read_file', 'PostToolUse')).overwriteResult).toContain('old\n');
  const saved = readFileSync(registration(), 'utf8');
  writeFileSync(registration(), JSON.stringify({ ...JSON.parse(saved), url: JSON.parse(saved).url + '/bad' }));
  expect(await run('read_file')).toEqual({ decision: 'allow' });
  expect(await run('', 'PreInvocation')).toEqual({});
  writeFileSync(registration(), '{');
  expect(await run('invoke_subagent')).toEqual({ decision: 'allow' });
  writeFileSync(registration(), saved);
  const exited = once(lifecycle, 'exit');
  engine.killSync();
  await exited;
  expect(existsSync(registration())).toBe(false);
  writeFileSync(registration(), saved);
  expect(await run('invoke_subagent')).toEqual({ decision: 'allow' });
}, 15000);

it.each([true, false])('keeps the actual model after set_model rejection (startup=%s)', async startup => {
  const f = setup();
  const bad = { ...config, model: 'unavailable' };
  if (startup) engine.send('hello', bad);
  else {
    engine.send('hello', config);
    await f.done();
    const settings = once(lifecycle, 'settings');
    engine.setConfig(bad);
    expect(engine.config.model).toBe(config.model);
    await settings;
  }
  await f.done();
  expect(f.onStatus).toHaveBeenCalledWith(expect.any(String), '切换模型失败: Unknown model ID');
  expect(f.onSettings).toHaveBeenLastCalledWith(config);
  expect(engine.config.model).toBe(config.model);
  engine.send('again', engine.config);
  await f.done(2);
  expect(f.events().at(-1)).toMatchObject({ type: 'result', result: 'answer' });
  expect(rows().filter(m => m.params?.modelId === 'unavailable')).toHaveLength(1);
});

it('cleans stale registrations once and preserves a replacement on late exit', () => {
  setup();
  mkdirSync(path.dirname(registration()), { recursive: true });
  writeFileSync(registration(), '{}');
  ensureAgyToolGuard(root);
  expect(existsSync(registration())).toBe(false);
  const entry = { url: 'http://127.0.0.1:1/new', sessionId: 'local' };
  registerAgyMainHook(root, '../bad', entry);
  expect(existsSync(path.join(root, 'config', 'bad.json'))).toBe(false);
  registerAgyMainHook(root, sid, entry);
  ensureAgyToolGuard(root);
  unregisterAgyMainHook(root, sid, 'http://127.0.0.1:1/old');
  expect(JSON.parse(readFileSync(registration(), 'utf8'))).toEqual(entry);
  unregisterAgyMainHook(root, sid);
  expect(existsSync(registration())).toBe(false);
});

it('retains successful settings and retries only rejected mode and effort', async () => {
  const f = setup();
  engine.send('hello', config);
  await f.done();
  await engine['proc']!.call('test/rejectOnce', { methods: ['session/set_mode', 'session/set_config_option'] });
  const next = { model: 'other', effort: 'high', permissionMode: 'plan' } as const;
  const settings = once(lifecycle, 'settings');
  engine.setConfig(next);
  await settings;
  expect(engine.config).toMatchObject({ model: 'other', permissionMode: 'auto', effort: 'low' });
  expect(f.onSettings).toHaveBeenLastCalledWith({ model: 'other', effort: 'low' });
  engine.send('retry', next);
  await f.done(2);
  expect(engine.config).toMatchObject(next);
  expect(rows().slice(-3).map(m => m.method)).toEqual(['session/set_mode', 'session/set_config_option', 'session/prompt']);
});

it('initInfo 与 system/init 仅上报实际注册且放行的桥工具', async () => {
  const f = setup();
  expect(await engine.initInfo()).toBeNull();
  engine.send('hello', config);
  await f.done();
  const initEvent = f.events().find(e => e.type === 'system' && e.subtype === 'init');
  const info = await engine.initInfo();
  expect(info?.tools).toEqual(initEvent?.tools);
  expect(info?.tools).toEqual(expect.arrayContaining([
    'Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode',
    'mcp__cosyee__delegate', 'mcp__cosyee__session_send',
    'mcp__cosyee__record_decision', 'mcp__cosyee__request_compaction',
  ]));
  await engine.liveApply(['AskUserQuestion', 'mcp__cosyee__delegate'], 'p1');
  const updated = await engine.initInfo();
  expect(updated?.tools).not.toContain('AskUserQuestion');
  expect(updated?.tools).not.toContain('mcp__cosyee__delegate');
  expect(updated?.tools).not.toContain('mcp__cosyee__delegate_send');
  expect(updated?.tools).toContain('Skill');
});
