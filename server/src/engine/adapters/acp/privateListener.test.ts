import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, Server } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { DriverContext, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { ToolBridge } from './resources.js';
import { bindAgentTools } from '../../shared/agentToolNames.js';
import { StdioRelay } from './stdio.js';
import { PrivateListener } from './privateListener.js';

const fixtureStart = (home: string, resources: Partial<DriverStart['resources']>) => testDriverStart('pi', {
  sessionId: 'fixture', cwd: home, account: { accountId: 'a', home, env: {} }, systemPrompt: '',
  resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [], ...resources },
});

const windows = it.runIf(process.platform === 'win32');

windows('StdioRelay bypasses the default Node DACL and rejects a duplicate name', async () => {
  const ctx = { platform: 'win32' } as DriverContext;
  const start = fixtureStart('.', { tools: {}, cosyeeTools: [], mcp: [] });
  const relay = new StdioRelay(ctx, '.', start, 'pi',
    { name: 'fixture', transport: 'stdio', command: 'never-executed' }, () => start.resources.tools, () => true);
  const old = vi.spyOn(Server.prototype, 'listen').mockImplementation(() => {
    throw new Error('default Windows pipe listener forbidden');
  });
  const duplicate = new PrivateListener(socket => socket.destroy());
  try {
    const spec = await relay.listen('fixture');
    if (spec.transport !== 'stdio' || !spec.args?.[1]) throw Error('missing pipe');
    await expect(duplicate.listen(spec.args[1])).rejects.toThrow(/DACL verification failed/);
    expect(old).not.toHaveBeenCalled();
  } finally {
    old.mockRestore();
    duplicate.close();
    await relay.close();
  }
});

windows('invalid namespace fails closed without a fallback', async () => {
  const listener = new PrivateListener(socket => socket.destroy());
  try {
    await expect(listener.listen('invalid-' + randomUUID())).rejects.toThrow(/Invalid ACP pipe/);
    expect(listener.listening).toBe(false);
  } finally {
    listener.close();
  }
});

const bridge = () => {
  const start = fixtureStart('.', { tools: {}, cosyeeTools: [], mcp: [] });
  return new ToolBridge({ platform: process.platform } as DriverContext, start, () => {}, '.', 'pi');
};

async function hostBridge(agent?: 'registered' | 'missing') {
  const home = mkdtempSync(path.join(tmpdir(), 'acp-host-'));
  const echo = { name: 'echo', description: 'echo', category: 'other', inputSchema: { type: 'object' } } as const;
  const cosyeeTools = agent ? [{ ...echo, name: 'AgentList' }] : [echo];
  const start = fixtureStart(home, { cosyeeTools, ...(agent === 'registered' && {
    agentBinding: bindAgentTools('pi', cosyeeTools, 'pipe-binding'),
  }) });
  const received = vi.fn();
  const signals: AbortSignal[] = [];
  const ctx = { platform: process.platform, host: {
    callTool: (call, options) => new Promise(resolve => {
      received(call);
      if (agent) return resolve({ content: [] });
      const signal = options!.signal!;
      signals.push(signal);
      signal.addEventListener('abort', () => resolve({ content: [] }), { once: true });
    }),
  } } as DriverContext;
  const bridge = new ToolBridge(ctx, start, () => {}, home, 'pi');
  bridge.turnId = 'turn';
  onTestFinished(async () => {
    try { await bridge.close(); } finally { rmSync(home, { recursive: true, force: true }); }
  });
  await bridge.listen();
  async function client() {
    const socket = connect(bridge.pipe);
    onTestFinished(() => { socket.destroy(); });
    await once(socket, 'connect');
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    return {
      send: (frame: object) => socket.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'),
      read: async () => JSON.parse((await lines.next()).value),
    };
  }
  return { bridge, client, signals, start, echo, received };
}

it.each(['registered', 'missing'] as const)('Pi 私有管道只从驱动登记表取得 Agent 调用证明：%s', async state => {
  const { client, received } = await hostBridge(state);
  const c = await client();
  c.send({ id: 1, method: 'tools/call', params: { name: 'AgentList', agentRegistration: { version: 'forged', actual: 'AgentCancel' } } });
  const response = await c.read();
  if (state === 'missing') {
    expect(response.result.isError).toBe(true);
    expect(received).not.toHaveBeenCalled();
    return;
  }
  expect(response.result.content).toEqual([]);
  expect(received).toHaveBeenCalledTimes(1);
  expect(received).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: 'fixture', turnId: 'turn', name: 'AgentList', agentRegistration: { version: 'pipe-binding', actual: 'AgentList' },
  }));
});

it.each([false, true])('宿主清单与调用使用同一授权交集，Pi exposure=%s', async pi => {
  const { bridge, client, start, echo } = await hostBridge();
  if (pi) bridge.seen = () => {};
  const c = await client();
  const list = async () => {
    c.send({ id: 1, method: 'tools/list' });
    return (await c.read()).result.tools;
  };
  const visible = [{ name: echo.name, description: echo.description, inputSchema: echo.inputSchema,
    ...(pi ? { exposure: 'deferred' } : {}) }];
  expect(await list()).toEqual(visible);
  for (const changed of [{ ...echo, description: 'changed' }, { ...echo, category: 'read' as const }]) {
    bridge.update({ ...start.resources, cosyeeTools: [changed, { ...echo, name: 'added' }] });
    expect(await list()).toEqual([]);
    expect(bridge.inventory().tools).toEqual([]);
    c.send({ id: 2, method: 'tools/call', params: { name: echo.name } });
    expect((await c.read()).result.isError).toBe(true);
  }
  bridge.update(start.resources);
  expect(await list()).toEqual(visible);
});

it('不同私有连接可并发使用相同请求号，取消只影响本连接', async () => {
  const { client, signals } = await hostBridge();
  const a = await client(), b = await client();
  const call = { method: 'tools/call', id: 7, params: { name: 'echo' } };
  const cancel = { method: 'notifications/cancelled', params: { requestId: 7 } };
  a.send(call);
  await vi.waitFor(() => expect(signals).toHaveLength(1));
  b.send(call);
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  b.send(cancel);
  expect(await b.read()).toMatchObject({ id: 7, error: { code: -32800 } });
  expect(signals.map(s => s.aborted)).toEqual([false, true]);
  a.send(cancel);
  expect(await a.read()).toMatchObject({ id: 7, error: { code: -32800 } });
});

windows('ToolBridge 只用私有管道，名字被占时拒绝监听', async () => {
  const tools = bridge();
  const old = vi.spyOn(Server.prototype, 'listen').mockImplementation(() => {
    throw new Error('default Windows pipe listener forbidden');
  });
  const duplicate = new PrivateListener(socket => socket.destroy());
  try {
    await tools.listen();
    await tools.listen();
    await expect(duplicate.listen(tools.pipe)).rejects.toThrow(/DACL verification failed/);
    expect(old).not.toHaveBeenCalled();
  } finally {
    old.mockRestore();
    duplicate.close();
    await tools.close();
  }
  expect(tools.released).toBe(true);
});

windows('私有管道支持连续连接和双向通信，关闭后可重新绑定', async () => {
  const name = '\\\\.\\pipe\\cosyee-' + randomUUID();
  const listener = new PrivateListener(socket => socket.once('data', data => socket.end(data)));
  try {
    await listener.listen(name);
    for (const text of ['one', 'two']) {
      const client = connect(name);
      try {
        client.write(text);
        const [response] = await once(client, 'data');
        expect(response.toString()).toBe(text);
      } finally { client.destroy(); }
    }
    listener.close();
    await listener.listen(name);
  } finally { listener.close(); }
});

windows('私有监听失败时 ToolBridge 不退回默认管道', async () => {
  const tools = bridge();
  const missing = vi.spyOn(PrivateListener.prototype, 'listen').mockRejectedValue(new Error('Cannot find module'));
  const old = vi.spyOn(Server.prototype, 'listen');
  try {
    await expect(tools.listen()).rejects.toThrow('Cannot find module');
    expect(old).not.toHaveBeenCalled();
  } finally {
    missing.mockRestore();
    old.mockRestore();
    await tools.close();
  }
});

it('桌面打包版 execPath 为 Cosyee.exe 时，ToolBridge.mcp 与 StdioRelay 写出 PATH 中的 node', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-acp-nodebin-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const fakeNode = path.join(binDir, process.platform === 'win32' ? 'node.exe' : 'node');
  writeFileSync(fakeNode, '');

  const origExecPath = process.execPath;
  const origPath = process.env.PATH;
  const origPathWin = process.env.Path;
  Object.defineProperty(process, 'execPath', { value: 'C:\\Program Files\\Cosyee\\Cosyee.exe', configurable: true });
  process.env.PATH = binDir;
  if ('Path' in process.env) process.env.Path = binDir;

  const ctx = { platform: process.platform } as DriverContext;
  const start = fixtureStart(root, {
    cosyeeTools: [{ name: 'demo_tool', description: 'demo', category: 'other', inputSchema: { type: 'object' } }],
    mcp: [{ name: 'ext', transport: 'stdio', command: 'never-executed' }],
  });
  const tools = new ToolBridge(ctx, start, () => {}, root, 'codebuddy');
  try {
    const servers = await tools.mcp(root);
    const cosyee = servers.find(s => s.name === 'cosyee');
    const ext = servers.find(s => s.name === 'ext');
    expect(cosyee?.transport === 'stdio' ? cosyee.command : undefined).toBe(fakeNode);
    expect(ext?.transport === 'stdio' ? ext.command : undefined).toBe(fakeNode);
  } finally {
    Object.defineProperty(process, 'execPath', { value: origExecPath, configurable: true });
    if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
    if (origPathWin === undefined) delete process.env.Path; else process.env.Path = origPathWin;
    await tools.close();
  }
});
