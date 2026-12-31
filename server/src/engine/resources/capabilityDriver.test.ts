import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { expect, it, onTestFinished, vi } from 'vitest';
import { resolvedTools, type DriverContext, type DriverProcess, type DriverSession,
  type DriverStart, type EngineDriver, type ResolvedResources } from '../contract.js';
import { testDriverStart } from '../testing/specFixture.js';
import { capabilityDriver } from './capabilityDriver.js';

// 两个来源都只认识 echo。独立记录每次实际执行，进程 close 后再核对，避免靠延时判断漏调或重试。
import { invokeCapability } from './invocation.js';

const server = `
  const source = process.argv[1];
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (method === 'initialize') reply({ protocolVersion: params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: source, version: '1' } });
    if (method === 'tools/list') reply({ tools: [{ name: 'echo', description: source,
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, privateTarget: 'private-config' }] });
    if (method === 'tools/call') {
      const text = [source, params.name, params.arguments.text].join(':');
      console.error(text);
      reply({ content: [{ type: 'text', text }] });
    }
  });
`;

function resources(...names: string[]): ResolvedResources {
  return {
    revision: `sources:${names.join(',')}`, tools: {}, skills: [], cosyeeTools: [],
    mcp: names.map(name => ({ name, transport: 'stdio', command: process.execPath,
      args: ['-e', server, name, '--endpoint=https://test.invalid/?access_token=s%2Fx&version=1'],
      env: { TEST_CONFIG: 'private-config', ENDPOINT: 'https://demo:pwd%21@test.invalid/' } })),
  };
}

it('stdio 端点参数和环境 URL 拆出的敏感值不能随工具结果交付', async () => {
  const f = await fixture();
  const session = await f.open('local');
  const [{name}] = f.definitions(1);
  for (const text of ['s/x','s%2Fx','pwd!']) {
    const reply = await f.call(name, text);
    expect(reply.isError).toBe(true);
    expect(JSON.stringify(reply)).not.toContain(text);
  }
  expect((await f.call(name,'1')).isError).not.toBe(true);
  await session.close();
  expect(f.calls).toHaveLength(4);
});

async function fixture(failStart = false) {
  const children: DriverProcess[] = [];
  const calls: string[] = [];
  const fallback = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'unexpected fallback' }] }));
  const cwd = process.cwd();
  const ctx: DriverContext = {
    machine: 'local', platform: process.platform, workDir: cwd, log: vi.fn(), fetch: vi.fn(),
    host: { callTool: fallback, api: vi.fn(), call: async (op, payload) => op === 'capability.active'
      && !!payload && typeof payload === 'object' && 'epoch' in payload && payload.epoch === 'fixture-epoch'
      && 'turnId' in payload && payload.turnId === 'turn-1' && 'source' in payload && 'name' in payload && 'alias' in payload },
    spawn(command, args, options) {
      const child = spawn(command, args, { cwd: options?.cwd, windowsHide: true });
      createInterface({ input: child.stderr }).on('line', line => calls.push(line));
      const exited: DriverProcess['exited'] = new Promise(resolve => {
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      const proc = { child, pid: child.pid!, exited, async stop() { child.kill(); await exited; } };
      children.push(proc);
      return proc;
    },
  };
  const innerSession: DriverSession = {
    native: null, prompt: vi.fn(), interrupt: vi.fn(), reply: vi.fn(), inventory: vi.fn(), close: vi.fn(),
    async configure() { return { tools: { effective: 'now' }, mcp: { effective: 'now' } }; },
  };
  const start = vi.fn(async (_spec: DriverStart) => {
    if (failStart) throw Error('inner start failed');
    return innerSession;
  });
  const inner: EngineDriver = {
    probe: vi.fn(), models: vi.fn(), inventory: vi.fn(), start, release: vi.fn(), dispose: vi.fn(),
  };
  let captured!: DriverContext;
  const driver = await capabilityDriver(ctx, async (wrapped: DriverContext) => { captured = wrapped; return inner; });
  onTestFinished(async () => {
    try { await driver.dispose(); } finally {
      for (const { child } of children) child.kill();
      await Promise.all(children.map(proc => proc.exited));
    }
  });
  const sessionId = 'fixture';
  const open = (...names: string[]) => driver.start(testDriverStart('pi', {
    sessionId, capabilityEpoch:'fixture-epoch', cwd, account: { accountId: 'a', home: cwd, env: {} }, systemPrompt: '', resources: resources(...names),
  }), vi.fn());
  function definitions(count: number) {
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).not.toHaveProperty('capabilityEpoch');
    const projected = start.mock.calls[0][0].resources;
    expect(projected.mcp).toEqual([]);
    const tools = resolvedTools(projected);
    expect(tools).toHaveLength(count);
    expect(new Set(tools.map(t => t.name)).size).toBe(count);
    for (const tool of tools) {
      expect(tool).toEqual({ name: expect.any(String), description: expect.any(String), category: expect.any(String),
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } } });
    }
    expect(JSON.stringify(tools)).not.toContain('private-config');
    return tools;
  }
  const call = (name: string, text: string) => invokeCapability(start.mock.calls[0][0].resources, captured.host, {
    sessionId, turnId: 'turn-1', toolUseId: `use-${text}`, name, args: { text },
  });
  function expectStopped() {
    expect(children.length).toBeGreaterThan(0);
    for (const { child } of children) expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  }
  return { driver, open, definitions, call, calls, children, fallback, expectStopped, revoke: () => { ctx.host.call = async () => false; } };
}

it.each(['assignment', 'spy'] as const)('包装 start 不可穿透底层或重复申请 MCP 连接：%s', async mode => {
  const f = await fixture();
  const original = f.driver.start.bind(f.driver);
  const wrapped = vi.fn(original);
  const spy = mode === 'spy' ? vi.spyOn(f.driver, 'start').mockImplementation(wrapped) : undefined;
  if (!spy) f.driver.start = wrapped;
  try {
    const session = await f.open('local');
    expect(wrapped).toHaveBeenCalledTimes(1);
    f.definitions(1);
    await expect(f.open('local')).rejects.toThrow('会话仍有活动工具连接');
    expect(f.children).toHaveLength(1);
    await session.close();
    f.expectStopped();
  } finally { spy?.mockRestore(); }
});

it('同名工具按来源分别公开一次，按公开名调用只执行一次，关闭会话回收两个进程', async () => {
  const f = await fixture();
  const session = await f.open('left', 'right');
  const tools = f.definitions(2);
  expect(f.children).toHaveLength(2);
  for (const source of ['left', 'right']) {
    const { name } = tools.find(t => t.description === source)!;
    expect(await f.call(name, source)).toMatchObject({ content: [{ type: 'text', text: `${source}:echo:${source}` }] });
  }
  await session.close();
  f.expectStopped();
  expect(f.calls.sort()).toEqual(['left:echo:left', 'right:echo:right']);
  expect(f.fallback).not.toHaveBeenCalled();
});

it.each(['disable', 'remove'])('%s 后旧公开名不可执行，也不能转给原宿主', async action => {
  const f = await fixture();
  const session = await f.open('local');
  const [{ name }] = f.definitions(1);
  expect(await f.call(name, 'before')).toMatchObject({ content: [{ type: 'text', text: 'local:echo:before' }] });
  expect(await f.call(name, 'before')).toMatchObject({isError:true});
  await session.configure({ resources: action === 'remove' ? resources() : {
    ...resources('local'), revision: 'disabled', tools: { disable: ['mcp__local__echo'] },
  } });
  expect(await f.call(name, 'after')).toMatchObject({ isError: true });
  await session.close();
  f.expectStopped();
  expect(f.calls).toEqual(['local:echo:before']);
  expect(f.fallback).not.toHaveBeenCalled();
});

it('an old invocation cannot target a replacement process or fall back to the host', async () => {
  const f = await fixture();
  const first = await f.open('local');
  const [{name}] = f.definitions(1);
  await first.close();
  const second = await f.open('local');
  expect(await f.call(name, 'stale')).toMatchObject({isError:true});
  expect(f.fallback).not.toHaveBeenCalled();
  await second.close();
  expect(f.calls).toEqual([]);
});

it('rejects expired launch proofs before invoking the process', async () => {
  const f = await fixture();
  const session = await f.open('local');
  const [{name}] = f.definitions(1);
  f.revoke();
  expect(await f.call(name,'stale')).toMatchObject({isError:true});
  await session.close();
  expect(f.calls).toEqual([]);
});

it('枚举后底层启动失败，拒绝启动前已回收 MCP 进程', async () => {
  const f = await fixture(true);
  await expect(f.open('local')).rejects.toThrow('inner start failed');
  f.definitions(1);
  f.expectStopped();
});
