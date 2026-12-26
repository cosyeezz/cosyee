import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DriverContext, DriverEvent, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { createClaudeDriver } from './driver.js';
import { FakeClaude } from './fake.js';

// 只覆盖协议边界：陌生、重复、迟到、损坏的消息，不代表真实命令行一定会这样发。
let root: string;
let cli: FakeClaude;
let driver: ReturnType<typeof createClaudeDriver>;
let spec: DriverStart;
let raw: (line: string) => void;
let log: ReturnType<typeof vi.fn>;
const events: DriverEvent[] = [];
const kinds = (kind: DriverEvent['kind']) => events.filter(e => e.kind === kind);
const wait = (kind: DriverEvent['kind'], n = 1) =>
  vi.waitFor(() => expect(kinds(kind).length).toBeGreaterThanOrEqual(n), { interval: 5 });
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r)); };
const prompt = () => ({ turnId: crypto.randomUUID(), messages: [
  { messageId: crypto.randomUUID(), source: 'user' as const, content: [{ type: 'text' as const, text: '开始' }] },
] });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-protocol-'));
  events.length = 0;
  cli = new FakeClaude(root);
  log = vi.fn();
  const ctx: DriverContext = { machine: 'local', platform: process.platform, workDir: root, cli: { command: 'fake' },
    log, fetch: vi.fn(), host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn(async () => ({ content: [] })) },
    spawn(...args) {
      const proc = cli.spawn(...args);
      raw = line => (proc.child.stdout as PassThrough).write(line + '\n');
      return proc;
    } };
  driver = createClaudeDriver(ctx);
  spec = testDriverStart('claude', { cwd: root, sessionId: crypto.randomUUID(), kind: 'chat', ephemeral: false, unattended: false,
    account: { accountId: 'one', home: root, env: {} }, systemPrompt: '规则',
    resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [] } });
});
afterEach(async () => {
  await driver.dispose();
  await fs.rm(root, { recursive: true, force: true });
});

async function hold() {
  const session = await driver.start(spec, e => events.push(e));
  cli.scripts.push([{ kind: 'gate', id: 'hold' }, { kind: 'text', text: '完成' }]);
  await session.prompt(prompt());
  await wait('turn.start');
  return { session, proc: cli.processes.at(-1)! };
}
const answers = (proc: FakeClaude['processes'][number], id: string) =>
  proc.stdin.filter(f => f.type === 'control_response' && f.response.request_id === id).map(f => f.response);

it('未知、缺编号、重复和迟到的回执都被忽略，当前轮正常结束', async () => {
  const { session, proc } = await hold();
  const response = (request_id?: string, extra = {}) =>
    proc.send({ type: 'control_response', response: { request_id, subtype: 'success', response: {}, ...extra } });
  response('never-sent');
  response(undefined);
  proc.send({ type: 'control_response' });
  const asked = proc.stdin.filter(f => f.type === 'control_request').map(f => f.request_id);
  expect(asked.length).toBeGreaterThan(0);
  for (const id of asked) response(id, { subtype: 'error', error: 'late' });
  await settle();
  cli.wait('hold').release();
  await wait('turn.end');
  expect(kinds('turn.end')[0].data).toMatchObject({ outcome: 'ok', text: '完成' });
  expect(kinds('exit')).toEqual([]);
  // 之后的控制请求仍按自己的编号配对
  expect(await session.context!()).toMatchObject({ usedTokens: 24 });
});

it('未知控制请求逐条答不支持，不弹卡片，当前轮继续', async () => {
  const { proc } = await hold();
  proc.send({ type: 'control_request', request_id: 'odd', request: { subtype: 'future_request', value: 1 } });
  proc.send({ type: 'control_request', request_id: 'odd-mcp', request: { subtype: 'mcp_message', server_name: 'other', message: {} } });
  await vi.waitFor(() => expect(answers(proc, 'odd-mcp')).toHaveLength(1), { interval: 5 });
  expect(answers(proc, 'odd')).toEqual([expect.objectContaining({ subtype: 'error' })]);
  expect(answers(proc, 'odd-mcp')).toEqual([expect.objectContaining({ subtype: 'error' })]);
  expect(kinds('request')).toEqual([]);
  cli.wait('hold').release();
  await wait('turn.end');
  expect(kinds('turn.end')[0].data).toMatchObject({ outcome: 'ok' });
});

it('未知顶层类型不开新轮，也不改当前轮的结果', async () => {
  const session = await driver.start(spec, e => events.push(e));
  const proc = cli.processes.at(-1)!;
  proc.send({ type: 'future_event', payload: { a: 1 } });
  proc.send({ type: 'system', subtype: 'future_status' });
  proc.send({ noType: true });
  await settle();
  expect(kinds('turn.start')).toEqual([]);
  cli.scripts.push([{ kind: 'gate', id: 'hold' }, { kind: 'text', text: '完成' }]);
  await session.prompt(prompt());
  proc.send({ type: 'future_event', subtype: 'error', is_error: true, result: 'x' });
  await settle();
  expect(kinds('turn.end')).toEqual([]);
  cli.wait('hold').release();
  await wait('turn.end');
  expect(kinds('turn.end')[0].data).toMatchObject({ outcome: 'ok', text: '完成' });
  expect(kinds('exit')).toEqual([]);
});

it('损坏的帧按连接故障收尾并停掉进程，原文不进日志和事件', async () => {
  const { proc } = await hold();
  raw('{"type":"assistant","message":PRIVATE-TEXT');
  await wait('exit');
  expect(kinds('turn.end')).toHaveLength(1);
  expect(kinds('turn.end')[0].data).toMatchObject({ outcome: 'error' });
  expect(kinds('exit')).toHaveLength(1);
  expect(proc.stopped).toBe(true);
  expect(JSON.stringify([events, log.mock.calls])).not.toContain('PRIVATE-TEXT');
});

it('提问卡被命令行撤回后，迟到的回答只得到已失效，不再写回命令行', async () => {
  const { session, proc } = await hold();
  proc.send({ type: 'control_request', request_id: 'card', request: { subtype: 'can_use_tool',
    tool_name: 'AskUserQuestion', input: { questions: [{ question: '颜色?', header: '颜色', options: [] }] } } });
  await wait('request');
  proc.send({ type: 'control_cancel_request', request_id: 'card' });
  await wait('request.closed');
  proc.send({ type: 'control_cancel_request', request_id: 'card' });
  proc.send({ type: 'control_cancel_request', request_id: 'never-asked' });
  await settle();
  expect(kinds('request.closed')).toHaveLength(1);
  expect(await session.reply('card', { kind: 'answer', answers: { '颜色?': '红' } })).toMatchObject({ ok: false, reason: 'stale' });
  expect(answers(proc, 'card')).toEqual([]);
  cli.wait('hold').release();
  await wait('turn.end');
  expect(kinds('turn.end')[0].data).toMatchObject({ outcome: 'ok' });
});
