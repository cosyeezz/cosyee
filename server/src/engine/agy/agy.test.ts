import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createAgyEngine, type AgyEngine } from './index.js';
import { ensureAgyToolGuard } from '../../accounts/agy-env.js';
import { TranscriptStore } from '../kit/transcript.js';
import { engineRpc } from '../kit/mcpBridge.js';
import type { Json } from '../../transcript.js';

const config = { model: 'gemini-4-hydrogen-low', effort: 'low' as const };
let root: string;
let engine: AgyEngine;
const rows = (file = path.join(root, 'wire')): Json[] =>
  readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));

function setup(nativeId?: string) {
  root = mkdtempSync(path.join(tmpdir(), 'agy-main-'));
  vi.stubEnv('COSYEE_HOME', root);
  const hooks = {
    onEvent: vi.fn(), onTurnEnd: vi.fn(), onStatus: vi.fn(), onExit: vi.fn(),
    onStopped: vi.fn(), onSettings: vi.fn(),
  };
  const onNativeId = vi.fn();
  engine = createAgyEngine({
    sessionId: 'local', cwd: root, config, isNew: !nativeId, hooks,
    extraEnv: () => ({ COSYEE_BROWSER_CALLER: 'browser', COSYEE_API_URL: 'http://127.0.0.1:1234' }),
  }, {
    agyPath: process.execPath, prefixArgs: [fileURLToPath(new URL('./fake.mjs', import.meta.url))],
    accountDir: path.join(root, 'acc'), nativeId, onNativeId,
    reminders: () => [{ id: 'note', text: 'once' }],
  });
  const events = () => hooks.onEvent.mock.calls.map(([e]) => e);
  const done = async () => {
    await vi.waitFor(() => expect(hooks.onTurnEnd).toHaveBeenCalledOnce());
    expect(hooks.onExit.mock.calls, JSON.stringify(hooks.onStatus.mock.calls)).toHaveLength(0);
  };
  return { ...hooks, onNativeId, events, done, file: new TranscriptStore('local', root).file };
}

afterEach(async () => {
  engine.killSync();
  await vi.waitFor(() => expect(engine.exited).toBe(true));
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it.each([undefined, 'native'])('streams and persists with native id %s', async native => {
  const f = setup(native);
  engine.send('hello', config, 'user');
  await f.done();
  const wire = rows();
  expect(wire[0]).toMatchObject({ argv: ['acp', '--gemini-dir', root, '--app-data-dir', 'acc'], sid: 'local', caller: 'browser' });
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
  await vi.waitFor(() => expect(JSON.stringify(rows(f.file))).toContain('answer'));
  const history = rows(f.file);
  expect(history[0].uuid).toBe('user');
  expect(JSON.stringify(history)).not.toContain('discard replay');
  expect(history.flatMap(e => e.message.content)).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'thinking', thinking: 'thinking' }),
    expect.objectContaining({ type: 'tool_use', name: 'Bash', input: { command: 'echo hi' } }),
    expect.objectContaining({ type: 'tool_result', content: 'hi' }),
  ]));
});

it('waits for the last tool after both steer responses', async () => {
  const f = setup();
  engine.send('long', config);
  engine.send('steer', config, 'next', 'next');
  await vi.waitFor(() => expect(JSON.stringify(f.events())).toContain('second'));
  expect(f.onTurnEnd).not.toHaveBeenCalled();
  await f.done();
  expect(f.events().filter(e => e.type === 'result')).toHaveLength(1);
});

it('cancels active tools', async () => {
  const f = setup();
  engine.send('long', config);
  await vi.waitFor(() => expect(engine.phase).toBe('tool-running'));
  engine.interrupt();
  await f.done();
  expect(rows().at(-1)?.method).toBe('session/cancel');
  expect(f.onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true }));
});

it('selects allow_once in auto', async () => {
  const f = setup();
  engine.send('permission', config);
  await f.done();
  expect(rows().at(-1)?.result.outcome).toEqual({ outcome: 'selected', optionId: 'yes' });
});

it.each([true, false])('elicitation answer %s', async accept => {
  const f = setup();
  engine.send('ask', config);
  await vi.waitFor(() => expect(engine.promptItems()[0]?.kind).toBe('question'));
  engine.reply(engine.promptItems()[0].id, accept ? { kind: 'answer', answers: { 'Which?': 'Second' } } : { kind: 'skip' });
  await f.done();
  expect(rows().at(-1)?.result).toEqual(accept ? { action: 'accept', content: { pick: 'b' } } : { action: 'decline' });
});

it('reports split quota messages', async () => {
  const f = setup();
  engine.send('quota', config);
  engine.send('later', config, 'queued', 'later');
  await f.done();
  expect(engine.queueItems()[0]).toMatchObject({ id: 'queued', held: 'restart' });
  expect(rows().filter(m => m.method === 'session/prompt')).toHaveLength(1);
  expect(f.events().some(e => e.type === 'rate_limit_event')).toBe(true);
  expect(f.onStopped).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rate_limit' }));
});

it('reloads an idle crashed process without replaying the user prompt', async () => {
  const f = setup();
  engine.send('disconnect', config);
  await f.done();
  await vi.waitFor(() => expect(rows().filter(m => m.method === 'session/load')).toHaveLength(1), { timeout: 3000 });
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
  engine.send('/compact', config);
  await vi.waitFor(() => expect(f.onTurnEnd).toHaveBeenCalledTimes(2));
  expect(f.onTurnEnd.mock.calls[1][0].compactedInTurn).toBe(true);
  expect(rows(f.file).at(-1)?.subtype).toBe('compact_boundary');
});

it('returns the plan card immediately and sets auto before the hidden follow-up', async () => {
  const f = setup();
  engine.send('hello', { ...config, permissionMode: 'plan' });
  await f.done();
  const token = rows()[2].params.mcpServers[0].url.split('/').at(-1);
  const response = await engineRpc(token, async () => ({
    id: 1, method: 'tools/call', params: { name: 'ExitPlanMode', arguments: { plan: 'proposal' } },
  }));
  expect(JSON.stringify(response.body)).toContain('等待用户回应');
  const [card] = engine.promptItems();
  expect(card.kind).toBe('plan');
  expect(engine.reply(card.id, { kind: 'approve' })).toBe(true);
  await vi.waitFor(() => expect(f.onTurnEnd).toHaveBeenCalledTimes(2));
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
  const run = async (name: string, event = 'PreToolUse', main = true, guard = false) => {
    const child = spawn(process.execPath, [path.join(dir, 'cosyee-main.mjs'), ...(guard ? ['--delegate-guard', '--allow=read_file'] : [])], {
      cwd: dir, env: { ...process.env, COSYEE_SESSION_ID: 'local', COSYEE_AGY_MAIN_HOOK: main ? rows()[0].hook : '' },
    });
    let out = '';
    child.stdout.on('data', chunk => out += chunk);
    child.stdin.end(JSON.stringify({ hookEventName: event, toolCall: { name }, toolResult: 'old' }));
    await once(child, 'close');
    return JSON.parse(out);
  };
  expect(await run('invoke_subagent')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('mcp__cosyee__delegate') });
  expect(await run('exit_plan_mode')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('ExitPlanMode') });
  expect(await run('invoke_subagent', 'PreToolUse', false)).toEqual({});
  expect(await run('ask_question', 'PreToolUse', false, true)).toMatchObject({ decision: 'deny' });
  expect(await run('ask_question', 'PreToolUse', true, true)).toEqual({});
  expect(await run('', 'PreInvocation')).toEqual({ injectSteps: [{ systemMessage: { systemMessage: 'once' } }] });
  expect(await run('', 'PreInvocation')).toEqual({});
  await run('read_file', 'PostToolUse');
  await run('read_file', 'PostToolUse');
  expect((await run('read_file', 'PostToolUse')).overwriteResult).toContain('old\n');
}, 15000);
