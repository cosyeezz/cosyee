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

function setup(nativeId?: string, modelRetryMs = [5, 5, 5], baseDeny?: string[]) {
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
    accountDir: path.join(root, 'acc'), nativeId, onNativeId, baseDeny,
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
  expect(wire[2].params._meta.antigravity.eagerMcpServers).toBeUndefined();
  expect(wire[2].params._meta.antigravity).toMatchObject({ systemPrompt: { append: expect.any(String) } });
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
  expect(f.decisionStore.append('local', 'Keep the current protocol', 100).ok).toBe(true);
  expect(f.decisionStore.replaceAll('local', '- Keep the current protocol\n- New protocol note', 200).ok).toBe(true);
  engine.send('/compact', config);
  await f.done(2);
  expect(f.onTurnEnd.mock.calls[1][0]?.compactedInTurn).toBe(true);
  expect(rows(f.file).at(-1)?.subtype).toBe('compact_boundary');
  const items = f.decisionStore.list('local');
  expect(items).toHaveLength(2);
  expect(f.decisionStore.archiveVersions('local')).toHaveLength(1);
  engine.send('continue', config);
  await f.done(3);
  const invoke = async () => (await fetch(rows()[0].hook, {
    method: 'POST', body: JSON.stringify({ hookEventName: 'PreInvocation' }),
  })).json();
  const injected = await invoke();
  expect(injected).toMatchObject({
    injectSteps: expect.arrayContaining([{
      systemMessage: { systemMessage: renderDecisions(items, f.decisionStore.archivePath('local')) },
    }]),
  });
  const hint = `整理前的完整纪要已归档在 ${f.decisionStore.archivePath('local')}，确认缺信息时可读取。`;
  const injectedTexts = (injected as { injectSteps?: { systemMessage?: { systemMessage?: string } }[] }).injectSteps
    ?.map((step) => step.systemMessage?.systemMessage ?? '') ?? [];
  expect(injectedTexts.some((text) => text.includes(hint))).toBe(true);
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
  expect(hooks.cosyeeMain.PreToolUse[0].matcher).toBe('.*');
  for (const tool of ['mcp_cosyee_ExitPlanMode', 'manage_task', 'update_steps', 'send_message', 'manage_subagents', 'swarm', 'run_workflow', 'call_mcp_tool', 'browser_open']) {
    expect(new RegExp(hooks.cosyeeMain.PreToolUse[0].matcher).test(tool)).toBe(true);
  }
  const run = async (name: string, event = 'PreToolUse', main = true, guard = false, raw?: string, args: Json = {}, extraEnv: Record<string, string> = {}) => {
    const script = guard ? 'cosyee-tool-guard.mjs' : 'cosyee-main.mjs';
    const child = spawn(process.execPath, [path.join(dir, script), '--allow=read_file'], {
      cwd: dir, env: { ...process.env, COSYEE_SESSION_ID: '', COSYEE_AGY_MAIN_HOOK: '', ...extraEnv },
    });
    let out = '';
    child.stdout.on('data', chunk => out += chunk);
    child.stdin.end(raw ?? JSON.stringify({ conversationId: main ? sid : '00000000-0000-0000-0000-000000000000',
      hookEventName: event, toolCall: { id: 't', name, args }, toolResult: 'old' }));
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
  expect(await run('enter_plan_mode')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('EnterPlanMode') });
  // 非托管外部调用返回 {}（1.5.30 语义：默认 allow 并走正常权限检查）
  expect(await run('invoke_subagent', 'PreToolUse', false)).toEqual({});
  expect(await run('ask_question', 'PreToolUse', false, true)).toMatchObject({ decision: 'deny' });
  expect(await run('ask_question', 'PreToolUse', true, true)).toEqual({ decision: 'allow' });
  expect(await run('', 'PreInvocation')).toEqual({ injectSteps: [{ systemMessage: { systemMessage: 'once' } }] });
  expect(await run('', 'PreInvocation')).toEqual({});
  await run('read_file', 'PostToolUse');
  await run('read_file', 'PostToolUse');
  expect((await run('read_file', 'PostToolUse')).overwriteResult).toContain('old\n');
  // 受管主会话 fail-closed：非 2xx / 登记损坏 / 网关失联 / 环境变量受管但无网关均拒绝 PreToolUse
  const failClosed = { decision: 'deny', reason: 'Cosyee permission gateway unavailable.' };
  const saved = readFileSync(registration(), 'utf8');
  writeFileSync(registration(), JSON.stringify({ ...JSON.parse(saved), url: JSON.parse(saved).url + '/bad' }));
  expect(await run('read_file')).toEqual(failClosed);
  expect(await run('', 'PreInvocation')).toEqual({});
  writeFileSync(registration(), '{');
  expect(await run('invoke_subagent')).toEqual(failClosed);
  expect(await run('read_file', 'PreToolUse', false, false, undefined, {}, { COSYEE_SESSION_ID: 'local' })).toEqual(failClosed);
  writeFileSync(registration(), saved);
  const exited = once(lifecycle, 'exit');
  engine.killSync();
  await exited;
  expect(existsSync(registration())).toBe(false);
  writeFileSync(registration(), saved);
  expect(await run('invoke_subagent')).toEqual(failClosed);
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

it('启动快照、桥读写分离、liveApply 实时拦截与重建闭环', async () => {
  const f = setup();
  expect(await engine.initInfo()).toBeNull();
  engine.send('hello', config);
  await f.done();
  const initEvent = f.events().find(e => e.type === 'system' && e.subtype === 'init');
  const info = await engine.initInfo();
  expect(info?.tools).toEqual(initEvent?.tools);
  expect(engine.bootTools).toEqual(info?.tools);
  expect(engine.gateAlert).toBeUndefined();
  // 11 项静态可见原生/内置工具 + 宿主桥工具（不含 generate_image / call_mcp_tool / AskUserQuestion）
  expect(info?.tools).toEqual(expect.arrayContaining([
    'read_file', 'write_file', 'edit_file', 'run_command', 'manage_task', 'search_web',
    'ask_question', 'update_steps', 'schedule', 'list_resources', 'read_resource',
    'Skill', 'EnterPlanMode', 'ExitPlanMode',
    'mcp__cosyee__delegate', 'mcp__cosyee__delegate_send', 'mcp__cosyee__delegate_stop',
    'mcp__cosyee__delegate_result', 'mcp__cosyee__delegate_agents',
    'mcp__cosyee__session_send', 'mcp__cosyee__record_decision', 'mcp__cosyee__request_compaction',
  ]));
  expect(info?.tools).not.toContain('generate_image');
  expect(info?.tools).not.toContain('call_mcp_tool');
  expect(info?.tools).not.toContain('AskUserQuestion');
  expect(engine.resetPending).toBe(false);

  const token = rows()[2].params.mcpServers[0].url.split('/').at(-1);
  const listTools = async (tok: string) => {
    const r = await engineRpc(tok, async () => ({ id: 1, method: 'tools/list' }));
    return ((r.body as Json)?.result?.tools ?? []).map((t: Json) => t.name as string);
  };
  const beforeList = await listTools(token);
  expect(beforeList).toContain('session_send');
  expect(beforeList).toContain('EnterPlanMode');

  // 运行期 liveApply：不改变当前进程 bootTools / tools/list，立即通过 liveDisabled / tools/call / PreToolUse 拦截
  await engine.liveApply(['mcp__cosyee__session_send', 'EnterPlanMode'], 'p1');
  expect(engine.resetPending).toBe(true);
  expect(engine.liveDisabled).toEqual(['mcp__cosyee__session_send', 'EnterPlanMode']);
  expect((await engine.initInfo())?.tools).toEqual(info?.tools);
  expect(await listTools(token)).toEqual(beforeList);
  const deniedCall = await engineRpc(token, async () => ({
    id: 2, method: 'tools/call', params: { name: 'session_send', arguments: { to: 'x', text: 'hi' } },
  }));
  expect((deniedCall.body as Json).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('disabled') }] });
  const hookUrl = rows()[0].hook;
  const hookDeny = await (await fetch(hookUrl, {
    method: 'POST',
    body: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'mcp_cosyee_session_send', args: {} } }),
  })).json();
  expect(hookDeny).toMatchObject({ decision: 'deny', reason: expect.stringContaining('disabled') });

  // 跨引擎无关项与锁定工具不触发 resetPending；撤销停用回原状后 resetPending 归零
  await engine.liveApply(['ls', 'AskUserQuestion', 'Skill', 'mcp__cosyee__delegate'], 'p2');
  expect(engine.liveDisabled).toEqual([]);
  expect(engine.resetPending).toBe(false);
  await engine.liveApply([], 'p0');
  expect(engine.liveDisabled).toEqual([]);
  expect(engine.resetPending).toBe(false);

  // /compact 成功后关闭旧进程，重建新进程才从 tools/list / bootTools 中移除已停用桥工具
  await engine.liveApply(['mcp__cosyee__session_send'], 'p3');
  engine.send('/compact', config);
  await f.done(2);
  expect(f.onTurnEnd.mock.calls[1][0]?.compactedInTurn).toBe(true);
  const exited1 = once(lifecycle, 'exit');
  engine.killSync();
  await exited1;

  const f2 = setup(undefined, [5, 5, 5], ['mcp__cosyee__session_send']);
  engine.send('hello', config);
  await f2.done();
  const info2 = await engine.initInfo();
  const token2 = rows()[2].params.mcpServers[0].url.split('/').at(-1);
  expect(info2?.tools).not.toContain('mcp__cosyee__session_send');
  expect(await listTools(token2)).not.toContain('session_send');
  expect(engine.liveDisabled).toEqual([]);
  expect(engine.resetPending).toBe(false);

  // 再次启用并重建后恢复
  await engine.liveApply([], 'p0');
  expect(engine.resetPending).toBe(true);
  const exited2 = once(lifecycle, 'exit');
  engine.killSync();
  await exited2;

  const f3 = setup(undefined, [5, 5, 5], []);
  engine.send('hello', config);
  await f3.done();
  const info3 = await engine.initInfo();
  const token3 = rows()[2].params.mcpServers[0].url.split('/').at(-1);
  expect(info3?.tools).toContain('mcp__cosyee__session_send');
  expect(await listTools(token3)).toContain('session_send');
});

it('永久拦截全部 9 项冲突原生工具与 call_mcp_tool Lazy 包装的禁用桥工具', async () => {
  const f = setup();
  engine.send('hello', config);
  await f.done();
  await engine.liveApply(['mcp__cosyee__session_send'], 'p1');

  for (const blocked of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message', 'swarm', 'run_workflow', 'enter_plan_mode', 'exit_plan_mode', 'submit_plan']) {
    engine.send('pretool ' + JSON.stringify({ name: blocked }), config);
    await f.done(f.onTurnEnd.mock.calls.length + 1);
    expect(f.events().at(-1)).toMatchObject({ is_error: true, result: expect.stringContaining('denied by pre-tool hook') });
  }

  // call_mcp_tool Lazy 包装调用被禁用的 cosyee 桥工具时同样被 PreToolUse 拒绝
  engine.send('pretool ' + JSON.stringify({
    name: 'call_mcp_tool',
    args: { ServerName: 'cosyee', ToolName: 'session_send', Arguments: { to: 'a', text: 'b' } },
  }), config);
  await f.done(f.onTurnEnd.mock.calls.length + 1);
  expect(f.events().at(-1)).toMatchObject({ is_error: true, result: expect.stringContaining('disabled') });

  // call_mcp_tool Lazy 包装调用未禁用的 cosyee 桥工具时放行
  engine.send('pretool ' + JSON.stringify({
    name: 'call_mcp_tool',
    args: { ServerName: 'cosyee', ToolName: 'record_decision', Arguments: { text: 'ok' } },
  }), config);
  await f.done(f.onTurnEnd.mock.calls.length + 1);
  expect(f.events().at(-1)).toMatchObject({ is_error: false, result: 'answer' });
});

it('1.5.30 语义：fake.mjs 在缺省 decision ({}) 下放行，但受管主会话网关异常时 fail-closed 拦截', async () => {
  const f = setup();
  engine.send('hello', config);
  await f.done();

  // 1) 临时覆盖为非托管返回 {} 的脚本，验证 fake.mjs 按 1.5.30 语义放行缺省 decision
  const mainScript = path.join(root, 'config', 'cosyee-main.mjs');
  const origScript = readFileSync(mainScript, 'utf8');
  writeFileSync(mainScript, 'console.log("{}");\n');
  engine.send('pretool ' + JSON.stringify({ name: 'read_file' }), config);
  await f.done(2);
  expect(f.events().at(-1)).toMatchObject({ is_error: false, result: 'answer' });

  // 2) 恢复真实脚本并关闭本地 Hook HTTP 服务模拟宿主网关失联：受管主会话 fail-closed 拦截
  writeFileSync(mainScript, origScript);
  engine['local']!.close();
  engine.send('pretool ' + JSON.stringify({ name: 'read_file' }), config);
  await f.done(3);
  expect(f.events().at(-1)).toMatchObject({
    is_error: true,
    result: expect.stringContaining('Cosyee permission gateway unavailable.'),
  });
});

it.each(['/compact fail-error', '/compact fail-empty', '/compact fail-cancel'])('%s 不触发 markCompacted 且保留进程', async cmd => {
  const f = setup();
  engine.send('hello', config);
  await f.done();
  engine.send(cmd, config);
  await f.done(2);
  expect(f.onTurnEnd.mock.calls[1][0]?.compactedInTurn).toBe(false);
  expect(engine.compactedAt).toBe(0);
  expect(rows(f.file).some(m => m.subtype === 'compact_boundary')).toBe(false);
  expect(engine.alive).toBe(true);
});

it('追踪 ACP in-flight 工具到 runningTools', async () => {
  const f = setup();
  const tool = once(lifecycle, 'tool');
  engine.send('long', config);
  await tool;
  expect(engine.runningTools).toEqual(['run_command']);
  await engine['proc']!.call('test/finishTool', {});
  engine.send('steer', config, 'next', 'next');
  await f.done();
  expect(engine.runningTools).toEqual([]);
});

it('无可用委派路线时 delegate 返回具体原因且 delegate_agents 只读工具仍可用', async () => {
  const f = setup();
  engine.send('hello', config);
  await f.done();
  const token = rows()[2].params.mcpServers[0].url.split('/').at(-1);
  const agents = await engineRpc(token, async () => ({
    id: 1, method: 'tools/call', params: { name: 'delegate_agents', arguments: {} },
  }));
  const agentsResult = (agents.body as Json).result;
  expect(agentsResult.isError).not.toBe(true);
  expect(JSON.stringify(agentsResult)).toContain('research');
  const dispatched = await engineRpc(token, async () => ({
    id: 2, method: 'tools/call',
    params: { name: 'delegate', arguments: { agent: 'research', prompt: 'x', description: 'x' } },
  }));
  const result = (dispatched.body as Json).result;
  expect(result).toMatchObject({ isError: true });
  expect(result.content[0].text).toContain('无法派发角色「research」');
  expect(result.content[0].text).toContain('还没有选择默认委派账号');
});
