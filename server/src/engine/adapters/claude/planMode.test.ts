import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DriverEvent, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { createClaudeDriver } from './driver.js';
import { FakeClaude } from './fake.js';
import type { Json } from './resources.js';

let root: string;
let cli: FakeClaude;
let spec: DriverStart;
let driver: ReturnType<typeof createClaudeDriver>;
const events: DriverEvent[] = [];
const start = () => driver.start(spec, e => events.push(e));

async function control(id: string, name: string, input: Json) {
  cli.processes[0].send({ type: 'control_request', request_id: id,
    request: { subtype: 'can_use_tool', tool_name: name, tool_use_id: 'tu_' + id, input } });
  return vi.waitFor(() => {
    const reply = cli.processes[0].stdin.find(f => f.type === 'control_response' && f.response?.request_id === id);
    expect(reply).toBeDefined();
    return reply!.response.response;
  }, { interval: 5 });
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosyee-pkga-claude-'));
  events.length = 0;
  cli = new FakeClaude(root);
  driver = createClaudeDriver({
    machine: 'local', platform: process.platform, workDir: root, cli: { command: 'fake' },
    spawn: cli.spawn, log: vi.fn(), fetch: vi.fn(),
    host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn(async () => ({ content: [] })) },
  });
  spec = testDriverStart('claude', {
    cwd: root, sessionId: crypto.randomUUID(), kind: 'chat', ephemeral: false, unattended: false,
    account: { accountId: 'one', home: root, env: {} }, systemPrompt: '规则',
    resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [] },
  });
});

afterEach(async () => {
  await driver.dispose();
  if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('cosyee-')) throw Error('临时目录异常');
  await fs.rm(root, { recursive: true, force: true });
});

it('拒绝已停用的原生工具，忽略旧模式回显，不产生待答卡', async () => {
  const session = await start();
  cli.processes[0].send({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' });
  for (const name of ['EnterPlanMode', 'ExitPlanMode']) {
    expect(await control(name, name, {})).toMatchObject({ behavior: 'deny' });
  }
  expect(events.some(e => e.kind === 'request' || (e.kind === 'settings' && 'permissionMode' in e.data))).toBe(false);
  await session.close();
});

it('跳过提问回传默认文案', async () => {
  const session = await start();
  const response = control('skip', 'AskUserQuestion', { questions: [{ question: 'Pick?', options: [{ label: 'A' }] }] });
  await vi.waitFor(() => expect(events.some(e => e.kind === 'request')).toBe(true));
  expect(await session.reply('skip', { kind: 'skip' })).toEqual({ ok: true });
  expect(await response).toEqual({ behavior: 'deny',
    message: 'The user chose not to answer these questions. Continue with your best judgment.' });
  await session.close();
});

it('清洗提问，无有效问题不弹空卡，答复保留原 updatedInput', async () => {
  const session = await start();
  const badInput = { questions: [{ question: 123, options: [] }, { question: 'no opts' }], extra: true };
  expect(await control('empty', 'AskUserQuestion', badInput)).toEqual({ behavior: 'allow', updatedInput: badInput });
  expect(events.filter(e => e.kind === 'request')).toHaveLength(0);
  const rawInput = {
    questions: [
      { question: 'Pick?', header: 'H', multiSelect: false, junk: 'drop', options: [{ label: 'A', description: 'da', extra: 1 }, { label: 2 }] },
      { question: 'bad', options: 'nope' }, null,
    ], metadata: 'keep',
  };
  const response = control('clean', 'AskUserQuestion', rawInput);
  await vi.waitFor(() => expect(events.some(e => e.kind === 'request')).toBe(true));
  const req = events.find(e => e.kind === 'request')!;
  expect(req.data).toMatchObject({ kind: 'question', requestId: 'clean', toolUseId: 'tu_clean',
    questions: [{ question: 'Pick?', header: 'H', multiSelect: false, options: [{ label: 'A', description: 'da' }] }] });
  expect(JSON.stringify(req.data)).not.toContain('junk');
  expect(await session.reply('clean', { kind: 'answer', answers: { q: 1 } as any })).toEqual({ ok: false, reason: 'invalid' });
  expect(await session.reply('clean', { kind: 'answer', answers: { 'Pick?': 'A' } })).toEqual({ ok: true });
  expect(await response).toEqual({ behavior: 'allow', updatedInput: { ...rawInput, answers: { 'Pick?': 'A' } } });
  await session.close();
});
