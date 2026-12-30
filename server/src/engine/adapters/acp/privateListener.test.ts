import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, Server } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { DriverContext, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { ToolBridge } from './resources.js';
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
    { name: 'fixture', transport: 'stdio', command: 'never-executed' }, () => start.resources.tools);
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
