import { expect, it, onTestFinished, vi } from 'vitest';
import { tempDir } from '../../../vm/testkit.js';
import type { DriverEvent } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { createClaudeDriver } from './driver.js';
import { FakeClaude } from './fake.js';

async function setup(model?: string) {
  const dir = await tempDir('cosyee-compact-claude-');
  const cli = new FakeClaude(dir.path);
  const events: DriverEvent[] = [];
  const driver = createClaudeDriver({
    machine: 'local', platform: process.platform, workDir: dir.path, cli: { command: 'fake' },
    spawn: cli.spawn, fetch: vi.fn(), log: vi.fn(), host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn() },
  });
  onTestFinished(async () => {
    cli.wait('hold').release();
    await driver.dispose();
    await dir.remove();
  });
  const sessionId = crypto.randomUUID();
  const session = await driver.start(testDriverStart('claude', {
    sessionId, native: { kind: 'claude', id: sessionId }, cwd: dir.path, model, kind: 'chat', ephemeral: false, unattended: false,
    account: { accountId: 'a', home: dir.path, env: {} }, systemPrompt: '',
    resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [] },
  }), e => events.push(e));
  const compactions = () => events.filter(e => e.kind === 'compaction');
  const ended = (n: number) => vi.waitFor(() => expect(events.filter(e => e.kind === 'turn.end')).toHaveLength(n), { interval: 5 });
  return { session, cli, events, compactions, ended };
}

it('Claude 换进程仍用受理时的标记，子代理和重放边界不确认主压缩', async () => {
  const { session, cli, events, compactions, ended } = await setup();
  cli.compactGate = 'hold';
  const options = { focus: '保留进展', operationId: 'private-claude' };
  const accepted = session.compact!(options);
  options.operationId = 'changed';
  await accepted;
  await vi.waitFor(() => expect(cli.requests).toHaveLength(1), { interval: 5 });
  await expect(session.compact!({ operationId: 'busy' })).rejects.toMatchObject({ code: 'CONFLICT' });
  const proc = cli.processes[1];
  const boundary = { type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 1 } };
  proc.send({ ...boundary, parent_tool_use_id: 'child' });
  proc.send({ ...boundary, isReplay: true });
  proc.send({ type: 'result', subtype: 'success', parent_tool_use_id: 'child' });
  expect(events.filter(e => e.kind === 'context')).toHaveLength(0);
  const delta = { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '摘' } } };
  proc.send({ ...delta, parent_tool_use_id: 'child' });
  proc.send({ ...delta, isReplay: true });
  expect(compactions()).toHaveLength(1);
  proc.send(delta);
  proc.send(delta);
  expect(events.some(e => e.kind === 'turn.end')).toBe(false);
  cli.wait('hold').release();
  await ended(1);
  expect(compactions()).toMatchObject([
    { operationId: 'private-claude', data: { phase: 'running', trigger: 'manual' } },
    { operationId: 'private-claude', data: { phase: 'running', progressBytes: 3 } },
    { operationId: 'private-claude', data: { phase: 'running', progressBytes: 6 } },
    { operationId: 'private-claude', data: { phase: 'done', trigger: 'manual', afterTokens: 17 } },
  ]);
  expect(events.find(e => e.kind === 'turn.start')?.data).toMatchObject({ startedBy: 'engine', messageIds: [] });
  expect(events.find(e => e.kind === 'turn.end')?.data).toMatchObject({ outcome: 'ok', compacted: true });
  expect(cli.requests[0].messages[0].content).toEqual([{ type: 'text', text: '/compact 保留进展' }]);
  expect(JSON.stringify([cli.processes, cli.requests, events.map(e => e.data)])).not.toContain('private-claude');
});

it('Claude 失败、自动钩子、下一次手动和无标记压缩分别归属', async () => {
  const { session, cli, compactions, ended } = await setup();
  cli.scripts.push([{ kind: 'fail', code: 'AUTH_REQUIRED' }]);
  await session.compact!({ operationId: 'first' });
  await ended(1);
  const proc = cli.processes.at(-1)!;
  proc.send({ type: 'control_request', request_id: 'auto', request: {
    subtype: 'hook_callback', callback_id: 'before-compact', input: { trigger: 'auto' },
  } });
  await vi.waitFor(() => expect(compactions()).toHaveLength(3), { interval: 5 });
  await expect(session.compact!({ operationId: 'overlap' })).rejects.toMatchObject({ code: 'CONFLICT' });
  proc.send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 171000, post_tokens: 9 } });
  expect(compactions().at(-1)?.data).toMatchObject({ phase: 'done', beforeTokens: 171000, afterTokens: 9 });
  await session.compact!({ operationId: 'next' });
  await ended(2);
  await session.compact!({});
  await ended(3);
  expect(compactions().map(e => [e.data.trigger, e.data.phase, e.operationId])).toEqual([
    ['manual', 'running', 'first'], ['manual', 'failed', 'first'],
    ['auto', 'running', undefined], ['auto', 'done', undefined],
    ['manual', 'running', 'next'], ['manual', 'done', 'next'],
    ['manual', 'running', undefined], ['manual', 'done', undefined],
  ]);
  for (const e of compactions().filter(e => !e.operationId)) expect(e).not.toHaveProperty('operationId');
});

it('Claude 已有边界后崩溃也只发一次带标记的失败，先收轮再退出', async () => {
  const { session, cli, events, compactions } = await setup();
  cli.scripts.push([{ kind: 'crash' }]);
  await session.compact!({ operationId: 'crashed' });
  await vi.waitFor(() => expect(events.at(-1)?.kind).toBe('exit'), { interval: 5 });
  expect(events.slice(-3).map(e => e.kind)).toEqual(['compaction', 'turn.end', 'exit']);
  expect(compactions().map(e => [e.operationId, e.data.phase])).toEqual([['crashed', 'running'], ['crashed', 'failed']]);
});

it('Claude 自行换过模型后轮换进程，新进程按启动模型取窗口，不沿用旧进程的模型', async () => {
  const { session, cli, events, ended } = await setup('opus');
  const contexts = () => events.flatMap(e => e.kind === 'context' ? [e.data] : []);
  const live = session as unknown as { refreshSettings(): Promise<unknown> };
  await live.refreshSettings();
  cli.answers.get_settings = { applied: { model: 'sonnet' } };
  await live.refreshSettings();
  expect(contexts().at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'catalog' });

  // 新进程的设置回包一直不到，窗口仍要按启动参数里的模型取。
  cli.silent.add('get_settings');
  const before = contexts().length;
  await session.compact!({ operationId: 'rotate' });
  await ended(1);
  expect(cli.processes).toHaveLength(3);
  for (const proc of cli.processes.slice(1)) expect(proc.args[proc.args.indexOf('--model') + 1]).toBe('opus');
  cli.scripts.push([{ kind: 'text', text: '好' }]);
  await session.prompt({ turnId: 't', messages: [{ messageId: crypto.randomUUID(), source: 'user', content: [{ type: 'text', text: '继续' }] }] });
  await ended(2);
  const after = contexts().slice(before);
  expect(after.length).toBeGreaterThan(1);
  expect(after.every(c => c.windowTokens === 1_000_000)).toBe(true);
  expect(after.at(-1)).toMatchObject({ usedTokens: 25, windowSource: 'catalog' });
});

it('轮换后新进程首次报告的模型全名只作基准，中途不发错误窗口', async () => {
  const { session, cli, events, ended } = await setup('opus');
  const contexts = () => events.flatMap(e => e.kind === 'context' ? [e.data] : []);
  const live = session as unknown as { refreshSettings(): Promise<unknown> };
  cli.answers.get_settings = { applied: { model: 'claude-opus-full' } };
  await live.refreshSettings();
  cli.answers.get_settings = { applied: { model: 'sonnet' } };
  await live.refreshSettings();
  expect(contexts().at(-1)).toMatchObject({ windowTokens: 200_000, windowSource: 'catalog' });

  cli.answers.get_settings = { applied: { model: 'claude-opus-full' } };
  const before = contexts().length;
  await session.compact!({ operationId: 'rotate' });
  await ended(1);
  await live.refreshSettings();
  const after = contexts().slice(before);
  expect(after.length).toBeGreaterThan(0);
  expect(after.map(c => c.windowTokens)).toEqual(after.map(() => 1_000_000));
});
