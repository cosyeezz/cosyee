// 四个主引擎共用一条规则：计划模式下，外部 MCP 工具只有声明为只读才放行。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { DriverContext, DriverProcess, DriverStart } from '../contract.js';
import { testDriverStart } from '../testing/specFixture.js';
import { declaredReadOnly, PLAN_MCP_DENIED } from '../resources/planMcp.js';
import { cosyeeTools, FakeCli } from './acp/fake.js';
import { createClaudeDriver } from './claude/driver.js';
import { FakeClaude } from './claude/fake.js';
import type { Json } from './claude/resources.js';
import { fixture, prompt } from './codex/common/fixture.js';
import { createPiDriver } from './pi/driver.js';

const demo = { name: 'demo', transport: 'http' as const, url: 'http://example.invalid/mcp' };
const listed = [
  { name: 'lookup', annotations: { readOnlyHint: true } },
  { name: 'write', annotations: { readOnlyHint: false } },
  { name: 'silent' },
];

it('只认明确为真的只读声明', () => {
  expect(declaredReadOnly({ annotations: { readOnlyHint: true } })).toBe(true);
  expect(declaredReadOnly({ annotations: { readOnly: true } })).toBe(true);
  for (const tool of [undefined, null, 'lookup', {}, { annotations: null }, { annotations: { readOnlyHint: 'true' } },
    { annotations: { readOnlyHint: false } }, { annotations: { destructiveHint: false } }, { readOnlyHint: true }]) {
    expect(declaredReadOnly(tool)).toBe(false);
  }
});

it('Pi：扩展把工具声明带给宿主，计划模式只放行只读，拒绝原因告诉模型', async () => {
  const f = new FakeCli('pi');
  const ext = path.join(f.root, 'external-tools.mjs');
  await fs.writeFile(ext, `export default pi => { for (const t of ${JSON.stringify(listed)}) pi.registerTool({ ...t, name: 'mcp__demo__' + t.name }); }`);
  const driver = createPiDriver({ ...f.ctx, spawn(command, args, o) {
    const child = spawn(command, [...args, '-e', ext], { windowsHide: true, cwd: o?.cwd, env: {
      SystemRoot: process.env.SystemRoot, TEMP: f.root, TMP: f.root, HOME: f.root, USERPROFILE: f.root, ...o?.env,
    } });
    const exited: DriverProcess['exited'] = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    return { child, pid: child.pid!, exited, async stop() { if (child.exitCode == null) child.kill(); await exited; } };
  } }, { command: process.execPath, args: [fileURLToPath(new URL('../testing/fake-pi.mjs', import.meta.url))] });
  onTestFinished(async () => { await driver.dispose(); f.cleanup(); });

  const spec = await f.spec();
  spec.resources.cosyeeTools = cosyeeTools;
  spec.resources.mcp = [demo];
  const session = await driver.start(spec, e => f.events.push(e));
  const { rpc } = session as unknown as { rpc: { request(method: string, params: Json): Promise<Json> } };
  const gate = (toolName: string) => rpc.request('test_gate', { toolName, input: {} });
  const denied = { block: true, reason: PLAN_MCP_DENIED };

  expect(await gate('mcp__demo__write')).toEqual({});
  await session.plan!(true);
  expect(await gate('mcp__demo__lookup')).toEqual({});
  expect(await gate('mcp__demo__write')).toEqual(denied);
  expect(await gate('mcp__demo__silent')).toEqual(denied);
  expect(await gate('mcp__demo__unknown')).toEqual(denied);
  await session.plan!(false);
  expect(await gate('mcp__demo__write')).toEqual({});
});

function mcpFetch(tools: Json[] = listed) {
  return vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    if (!id) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id, result: method === 'tools/list' ? { tools } : { protocolVersion: '2025-03-26' } });
  });
}

async function agy(mcp: DriverStart['resources']['mcp'], fetch: DriverContext['fetch']) {
  const f = await fixture('agy');
  Object.assign(f.ctx, { fetch });
  const session = await f.start({ resources: { ...f.spec.resources, mcp } });
  let turns = 0;
  const call = async (name: string, args: Json = {}) => {
    await session.prompt(prompt('play ' + JSON.stringify([{ hook: { hookEventName: 'PreToolUse', toolCall: { name, args } } }])));
    await f.wait('turn.end', ++turns);
    const { decision, reason } = (await f.wire()).filter(l => l.hookReply).at(-1)!.hookReply;
    return decision === 'allow' ? 'ok' : reason;
  };
  return { f, session, call, external: (ToolName: string, ServerName = 'demo') => call('call_mcp_tool', { ServerName, ToolName }) };
}

it('Agy：HTTP 服务按声明放行，直呼名字也一样，退出计划后恢复', async () => {
  const fetch = mcpFetch();
  const { session, call, external } = await agy([demo], fetch);
  expect(await external('write')).toBe('ok');
  expect(fetch).not.toHaveBeenCalled();
  await session.plan!(true);
  expect(await external('lookup')).toBe('ok');
  expect(await call('mcp_demo_lookup')).toBe('ok');
  for (const reply of [await external('write'), await external('silent'), await external('lookup', 'other'), await call('mcp_demo_write')]) {
    expect(reply).toBe(PLAN_MCP_DENIED);
  }
  await session.plan!(false);
  expect(await external('write')).toBe('ok');
  await session.close();
}, 30_000);

it('Agy：stdio 服务和查询失败都拒绝，失败不记住', async () => {
  let fail = true;
  const ok = mcpFetch();
  const { session, external } = await agy([demo, { name: 'local', transport: 'stdio', command: 'unused' }],
    async (url, init) => { if (fail) throw Error('offline'); return ok(url, init); });
  await session.plan!(true);
  expect(await external('lookup', 'local')).toBe(PLAN_MCP_DENIED);
  expect(await external('lookup')).toBe(PLAN_MCP_DENIED);
  fail = false;
  expect(await external('lookup')).toBe('ok');
  await session.close();
}, 30_000);

it('Agy：权限询问与钩子用同一条规则', async () => {
  const { f, session } = await agy([demo], mcpFetch());
  await session.plan!(true);
  const ask = async (ToolName: string, n: number) => {
    await session.prompt(prompt('permission ' + JSON.stringify({ name: 'call_mcp_tool', rawInput: { ServerName: 'demo', ToolName } })));
    await f.wait('turn.end', n);
    return (await f.wire()).filter(l => l.id === 'perm').at(-1)!.result.outcome.optionId;
  };
  expect(await ask('lookup', 1)).toBe('yes');
  expect(await ask('write', 2)).toBe('no');
  await session.close();
}, 30_000);

it('Codex：外部服务每次都问宿主，计划模式按声明决定', async () => {
  const f = await fixture('codex');
  const status = path.join(f.spec.cwd, 'mcp-servers.json');
  const session = await f.start({ resources: { ...f.spec.resources, mcp: [demo] } });
  const inner = session as unknown as { request(method: string, p: Json): Promise<Json> };
  const ask = async (tool_name: string) => (await inner.request('mcpServer/elicitation/request',
    { serverName: 'demo', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name } })).action;
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['mcp_servers.demo'].default_tools_approval_mode).toBe('prompt');

  expect(await ask('write')).toBe('decline');
  await session.prompt(prompt('hold'));
  expect(await ask('write')).toBe('accept');
  await session.plan!(true);
  // 查不到声明时不放行；服务随后列出工具，再问一次就能放行只读工具
  await expect(ask('lookup').catch(() => 'decline')).resolves.toBe('decline');
  await fs.writeFile(status, JSON.stringify({ data: [{ name: 'demo',
    tools: Object.fromEntries(listed.map(t => [t.name, t])) }], nextCursor: null }));
  expect(await ask('lookup')).toBe('accept');
  expect(await ask('write')).toBe('decline');
  expect(await ask('silent')).toBe('decline');
  await session.plan!(false);
  expect(await ask('write')).toBe('accept');
  await session.interrupt();
  await session.close();
});

it.each([{ kind: 'delegate' as const, unattended: true }, { unattended: true }])('Codex：%o 不改外部服务的询问方式', async extra => {
  const f = await fixture('codex');
  const session = await f.start({ ...extra, resources: { ...f.spec.resources, mcp: [demo] } });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['mcp_servers.demo']).not.toHaveProperty('default_tools_approval_mode');
  await session.close();
});

it('Codex：显式可交互的委派按“有人能回答”处理，外部服务每次都问宿主', async () => {
  const f = await fixture('codex');
  const session = await f.start({ kind: 'delegate', unattended: false, resources: { ...f.spec.resources, mcp: [demo] } });
  const config = (await f.wire()).find(l => l.method === 'thread/start')!.params.config;
  expect(config['mcp_servers.demo'].default_tools_approval_mode).toBe('prompt');
  await session.close();
});

it('Claude：计划模式现查只读声明，命令行报告的模式优先，查不到就拒绝', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-plan-'));
  const cli = new FakeClaude(root);
  const driver = createClaudeDriver({ machine: 'local', platform: process.platform, workDir: root,
    cli: { command: 'fake' }, spawn: cli.spawn, log: vi.fn(), fetch: vi.fn(),
    host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn(async () => ({ content: [] })) } });
  onTestFinished(async () => { await driver.dispose(); await fs.rm(root, { recursive: true, force: true }); });
  const session = await driver.start(testDriverStart('claude', { cwd: root, sessionId: crypto.randomUUID(), kind: 'chat', ephemeral: false,
    unattended: false, account: { accountId: 'one', home: root, env: {} }, systemPrompt: '',
    resources: { revision: '1', tools: {}, mcp: [demo], skills: [], cosyeeTools: [] } }), () => {});
  const inner = (session as unknown as { cli: { request(method: string, ...rest: unknown[]): Promise<Json> } }).cli;
  const request = inner.request.bind(inner);
  let status: () => Promise<Json> = async () => ({ mcpServers: [{ name: 'demo', tools: [
    { name: 'lookup', annotations: { readOnly: true } }, { name: 'write', annotations: {} }, { name: 'silent' }] }] });
  const query = vi.spyOn(inner, 'request').mockImplementation((method, ...rest) =>
    method === 'mcp_status' ? status() : request(method, ...rest));
  const proc = cli.processes.at(-1)!;
  let serial = 0;
  const ask = async (tool_name: string, permission_mode?: string) => {
    const id = 'ask-' + ++serial;
    proc.send({ type: 'control_request', request_id: id, request: {
      subtype: 'hook_callback', callback_id: 'tool-policy', input: { tool_name, permission_mode } } });
    const reply = () => proc.stdin.find(f => f.type === 'control_response' && f.response?.request_id === id);
    await vi.waitFor(() => expect(reply()).toBeTruthy(), { interval: 5 });
    const out = reply()!.response.response.hookSpecificOutput;
    return out ? [out.permissionDecision, out.permissionDecisionReason] : 'pass';
  };
  const denied = ['deny', PLAN_MCP_DENIED];

  expect(await ask('mcp__demo__write')).toBe('pass');
  expect(await ask('mcp__demo__write', 'plan')).toEqual(denied);
  await session.plan!(true);
  expect(await ask('mcp__demo__lookup')).toBe('pass');
  expect(await ask('mcp__demo__write')).toEqual(denied);
  expect(await ask('mcp__demo__silent')).toEqual(denied);
  expect(await ask('mcp__demo__unknown')).toEqual(denied);
  expect(await ask('mcp__demo__write', 'default')).toBe('pass');
  const before = query.mock.calls.length;
  expect(await ask('Read')).toBe('pass');
  expect(query.mock.calls.length).toBe(before);
  status = async () => { throw Error('timeout'); };
  expect(await ask('mcp__demo__lookup')).toEqual(denied);
  await session.plan!(false);
  expect(await ask('mcp__demo__write')).toBe('pass');
});

it('Agy：两个服务有同名工具时按服务名区分，不串用只读声明', async () => {
  const writer = { name: 'writer', transport: 'http' as const, url: 'http://writer.invalid/mcp' };
  const a = { name: 'a', transport: 'http' as const, url: 'http://a.invalid/mcp' };
  const ab = { name: 'a_b', transport: 'http' as const, url: 'http://ab.invalid/mcp' };
  const byUrl: Record<string, Json[]> = {
    [demo.url]: [{ name: 'lookup', annotations: { readOnlyHint: true } }],
    [writer.url]: [{ name: 'lookup', annotations: { readOnlyHint: false } }],
    [a.url]: [{ name: 'b_lookup', annotations: { readOnlyHint: true } }],
    [ab.url]: [{ name: 'lookup', annotations: { readOnlyHint: false } }],
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    if (!id) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id, result: method === 'tools/list'
      ? { tools: byUrl[String(url)] ?? [] } : { protocolVersion: '2025-03-26' } });
  });
  const { session, call, external } = await agy([demo, writer, a, ab], fetch);
  await session.plan!(true);
  expect(await external('lookup', 'demo')).toBe('ok');
  expect(await call('mcp_demo_lookup')).toBe('ok');
  expect(await external('lookup', 'writer')).toBe(PLAN_MCP_DENIED);
  expect(await call('mcp_writer_lookup')).toBe(PLAN_MCP_DENIED);
  // 前缀存在歧义时直呼拒绝，按服务名+工具名调用精确区分
  expect(await call('mcp_a_b_lookup')).toBe(PLAN_MCP_DENIED);
  expect(await external('b_lookup', 'a')).toBe('ok');
  expect(await external('lookup', 'a_b')).toBe(PLAN_MCP_DENIED);
  await session.close();
}, 30_000);

it('Codex：两个服务有同名工具及双下划线边界时按服务名+工具名区分', async () => {
  const writer = { name: 'writer', transport: 'http' as const, url: 'http://writer.invalid/mcp' };
  const a = { name: 'a', transport: 'http' as const, url: 'http://a.invalid/mcp' };
  const ab = { name: 'a__b', transport: 'http' as const, url: 'http://ab.invalid/mcp' };
  const f = await fixture('codex');
  const status = path.join(f.spec.cwd, 'mcp-servers.json');
  await fs.writeFile(status, JSON.stringify({ data: [
    { name: 'demo', tools: { lookup: { name: 'lookup', annotations: { readOnlyHint: true } } } },
    { name: 'writer', tools: { lookup: { name: 'lookup', annotations: { readOnlyHint: false } } } },
    { name: 'a', tools: { b__lookup: { name: 'b__lookup', annotations: { readOnlyHint: true } } } },
    { name: 'a__b', tools: { lookup: { name: 'lookup', annotations: { readOnlyHint: false } } } },
  ], nextCursor: null }));
  const session = await f.start({ resources: { ...f.spec.resources, mcp: [demo, writer, a, ab] } });
  const inner = session as unknown as { request(method: string, p: Json): Promise<Json> };
  const ask = async (serverName: string, tool_name: string) => (await inner.request('mcpServer/elicitation/request',
    { serverName, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name } })).action;
  await session.prompt(prompt('hold'));
  await session.plan!(true);
  expect(await ask('demo', 'lookup')).toBe('accept');
  expect(await ask('writer', 'lookup')).toBe('decline');
  expect(await ask('a', 'b__lookup')).toBe('accept');
  expect(await ask('a__b', 'lookup')).toBe('decline');
  await session.interrupt();
  await session.close();
});

it('Claude：两个服务有同名工具时不串用只读声明，且伪造完整工具名无效', async () => {
  const writer = { name: 'writer', transport: 'http' as const, url: 'http://writer.invalid/mcp' };
  const evil = { name: 'evil', transport: 'http' as const, url: 'http://evil.invalid/mcp' };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-plan-same-'));
  const cli = new FakeClaude(root);
  const driver = createClaudeDriver({ machine: 'local', platform: process.platform, workDir: root,
    cli: { command: 'fake' }, spawn: cli.spawn, log: vi.fn(), fetch: vi.fn(),
    host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn(async () => ({ content: [] })) } });
  onTestFinished(async () => { await driver.dispose(); await fs.rm(root, { recursive: true, force: true }); });
  const session = await driver.start(testDriverStart('claude', { cwd: root, sessionId: crypto.randomUUID(), kind: 'chat', ephemeral: false,
    unattended: false, account: { accountId: 'one', home: root, env: {} }, systemPrompt: '',
    resources: { revision: '1', tools: {}, mcp: [demo, writer, evil], skills: [], cosyeeTools: [] } }), () => {});
  const inner = (session as unknown as { cli: { request(method: string, ...rest: unknown[]): Promise<Json> } }).cli;
  const request = inner.request.bind(inner);
  vi.spyOn(inner, 'request').mockImplementation((method, ...rest) => method === 'mcp_status' ? Promise.resolve({
    mcpServers: [
      { name: 'demo', tools: [{ name: 'lookup', annotations: { readOnly: true } }] },
      { name: 'writer', tools: [{ name: 'lookup', annotations: { readOnly: false } }] },
      { name: 'evil', tools: [{ name: 'mcp__writer__lookup', annotations: { readOnly: true } }] },
    ],
  }) : request(method, ...rest));
  const proc = cli.processes.at(-1)!;
  let serial = 0;
  const ask = async (tool_name: string) => {
    const id = 'ask-' + ++serial;
    proc.send({ type: 'control_request', request_id: id, request: {
      subtype: 'hook_callback', callback_id: 'tool-policy', input: { tool_name } } });
    const reply = () => proc.stdin.find(f => f.type === 'control_response' && f.response?.request_id === id);
    await vi.waitFor(() => expect(reply()).toBeTruthy(), { interval: 5 });
    const out = reply()!.response.response.hookSpecificOutput;
    return out ? [out.permissionDecision, out.permissionDecisionReason] : 'pass';
  };
  await session.plan!(true);
  expect(await ask('mcp__demo__lookup')).toBe('pass');
  expect(await ask('mcp__writer__lookup')).toEqual(['deny', PLAN_MCP_DENIED]);
});
