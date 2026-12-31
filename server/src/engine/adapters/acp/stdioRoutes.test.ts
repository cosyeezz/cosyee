import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, onTestFinished } from 'vitest';
import type { DriverContext, DriverProcess } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { StdioRelay } from './stdio.js';

// 子进程在 ping 时回报已经读到的帧，避免靠延时猜测被拒的调用有没有到达。
const server = `
  const frames = [];
  const send = body => console.log(JSON.stringify({ jsonrpc: '2.0', ...body }));
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    const { id, method, params } = msg;
    if (method === 'ping') return send({ id, result: { frames } });
    frames.push(msg);
    if (method === 'tools/list') {
      const tools = ['echo', 'hidden', 'duplicate', 'duplicate'].map(name => ({
        name, description: name, inputSchema: { type: 'object' }, privateTarget: 1,
      }));
      send({ id, result: { tools } });
    } else if (method === 'tools/call') {
      if (params.arguments.wait) send({ method: 'notifications/message', params: { level: 'info', data: id } });
      else send({ id, result: { content: [{ type: 'text', text: params.arguments.text }] } });
    } else if (method === 'notifications/cancelled') {
      send({ id: params.requestId, error: { code: -32800, message: params.reason } });
    }
  });
`;

const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const call = (id: string, name: string, args = {}) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
});

async function fixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'acp-stdio-'));
  const start = testDriverStart('pi', {
    sessionId: 'fixture', cwd, account: { accountId: 'a', home: cwd, env: {} }, systemPrompt: '',
    resources: { revision: '1', tools: { disable: ['mcp__local__hidden'] }, mcp: [], skills: [], cosyeeTools: [] },
  });
  let proc: DriverProcess | undefined;
  const ctx = {
    platform: process.platform,
    spawn(command, args, options) {
      const child = spawn(command, args, { cwd: options?.cwd, windowsHide: true });
      const exited: DriverProcess['exited'] = new Promise(resolve => {
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      return proc = { child, pid: child.pid!, exited, async stop() { child.kill(); await exited; } };
    },
  } as DriverContext;
  const policy = { active: true, disable: [] as string[] };
  const relay = new StdioRelay(ctx, cwd, start, 'pi', {
    name: 'local', transport: 'stdio', command: process.execPath, args: ['-e', server],
  }, () => ({ disable: policy.disable }), () => policy.active);
  onTestFinished(async () => {
    try { await relay.close(); } finally {
      proc?.child.kill();
      await proc?.exited;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  const spec = await relay.listen('fixture');
  if (spec.transport !== 'stdio' || !spec.args?.[1]) throw Error('missing pipe');
  const pipe = spec.args[1];
  const socket = connect(pipe);
  onTestFinished(() => { socket.destroy(); });
  await once(socket, 'connect');
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  async function request(frame: object) {
    socket.write(JSON.stringify(frame) + '\n');
    const line = await lines.next();
    if (line.done) throw Error('unexpected pipe EOF');
    return JSON.parse(line.value);
  }
  const frames = async () => (await request({ jsonrpc: '2.0', id: 99, method: 'ping' })).result.frames;
  return { relay, policy, request, frames, socket, pipe, process: () => proc! };
}

it('私有管道只列出唯一且允许的工具，调用一次，未知、重名和撤权调用不进子进程', async () => {
  const { relay, policy, request, frames } = await fixture();
  expect(await request(list)).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [
    { name: 'echo', description: 'echo', inputSchema: { type: 'object' } },
  ] } });
  expect(relay.inventory().mcp).toMatchObject([{ state: 'connected', toolIds: ['mcp__local__echo'] }]);
  const allowed = call('ok', 'echo', { text: '你好' });
  expect(await request(allowed)).toEqual({ jsonrpc: '2.0', id: 'ok', result: { content: [{ type: 'text', text: '你好' }] } });
  async function refused(id: string, name: string) {
    expect(await request(call(id, name))).toEqual({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool disabled' } });
  }
  for (const name of ['unknown', 'duplicate', 'hidden']) await refused(name, name);
  policy.disable = ['mcp__local__echo'];
  await refused('revoked', 'echo');
  expect(relay.inventory().tools).toEqual([]);
  policy.disable = [];
  expect(relay.inventory().tools).toHaveLength(1);
  policy.active = false;
  await refused('inactive', 'echo');
  policy.active = true; // 恢复连接授权后才可用 ping 读取子进程记录。
  expect(await frames()).toEqual([list, allowed]);
});

it('进行中的调用收到原结构取消通知，结束时关闭管道并回收子进程', async () => {
  const { relay, request, frames, socket, pipe, process: childProcess } = await fixture();
  await request(list);
  const pending = call('pending', 'echo', { wait: true });
  expect(await request(pending)).toMatchObject({ method: 'notifications/message', params: { data: pending.id } });
  const cancel = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: pending.id, reason: '用户取消' } };
  expect(await request(cancel)).toEqual({ jsonrpc: '2.0', id: pending.id, error: { code: -32800, message: '用户取消' } });
  expect(await frames()).toEqual([list, pending, cancel]);
  const closed = once(socket, 'close');
  await relay.close();
  await closed;
  const { child } = childProcess();
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  const probe = connect(pipe);
  try { await expect(once(probe, 'connect')).rejects.toThrow(); } finally { probe.destroy(); }
});
