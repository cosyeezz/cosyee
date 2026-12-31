import type { Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetProxyRuntimeForTest, setProxyRuntime } from '../proxy/runtime.js';
import { discoverMapping } from './directStun.js';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup }));

beforeEach(() => {
  vi.useFakeTimers();
  for (const key of Object.keys(process.env)) {
    if (/^(http_proxy|https_proxy|all_proxy|node_use_env_proxy)$/i.test(key)) vi.stubEnv(key, undefined);
  }
  lookup.mockReset().mockResolvedValueOnce({ address: '1.1.1.1' }).mockResolvedValueOnce({ address: '8.8.8.8' });
});

afterEach(() => {
  resetProxyRuntimeForTest();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function probe() {
  const controller = new AbortController();
  const send = vi.fn();
  const close = vi.fn();
  const existing = vi.fn();
  const socket = Object.assign(new EventEmitter(), { send, close, address: () => ({ family: 'IPv4' }) });
  socket.on('message', existing);
  const result = discoverMapping(socket as unknown as Socket, controller.signal);
  function cleaned() {
    expect(socket.listeners('message')).toEqual([existing]);
    expect(socket.listenerCount('error') + socket.listenerCount('close')).toBe(0);
    expect(close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  }
  return { socket, send, controller, result, cleaned };
}

const source = { family: 'IPv4', address: '8.8.8.8', port: 19302 };
function reply(request: Buffer, ip = 0xc8ca0102, port = 54321) {
  const packet = Buffer.concat([request, Buffer.from('002000080001000000000000', 'hex')]);
  packet.writeUInt16BE(0x101);
  packet.writeUInt16BE(12, 2);
  packet.writeUInt16BE(port ^ 0x2112, 26);
  packet.writeUInt32BE((ip ^ 0x2112a442) >>> 0, 28);
  return packet;
}

it('同一 socket 并行探测，忽略伪造来源、串线事务、畸形属性及非公网映射', async () => {
  const { socket, send, result, cleaned } = probe();
  await Promise.resolve();
  expect(lookup.mock.calls).toEqual([['stun.cloudflare.com', { family: 4 }], ['stun.l.google.com', { family: 4 }]]);
  expect(send.mock.calls.map(call => call.slice(1, 3))).toEqual([[3478, '1.1.1.1'], [19302, '8.8.8.8']]);
  const request: Buffer = send.mock.calls[1][0];
  expect(request).toHaveLength(20);
  expect(request.subarray(0, 8).toString('hex')).toBe('000100002112a442');
  const bad = reply(request, 0x08080404, 9999);
  socket.emit('message', bad, { ...source, port: 3478 });
  socket.emit('message', bad, { ...source, address: '1.1.1.1' });
  socket.emit('message', reply(send.mock.calls[0][0], 0x08080404), source);
  for (const index of [0, 3, 4, 8, 21, 23, 25]) {
    const packet = Buffer.from(bad);
    packet[index] ^= 1;
    socket.emit('message', packet, source);
  }
  const trailing = Buffer.concat([bad, Buffer.from('80220001', 'hex')]);
  trailing.writeUInt16BE(16, 2);
  for (const packet of [bad.subarray(0, 18), trailing, reply(request, 1, 0), reply(request, 0x08080404, 0)]) {
    socket.emit('message', packet, source);
  }
  for (const ip of [0x0a000001, 0x64400001, 0x7f000001, 0xa9fe0001, 0xc0000201, 0xc6120001, 0xe0000001]) {
    socket.emit('message', reply(request, ip), source);
  }
  const padded = Buffer.concat([reply(request), Buffer.from('8022000161000000', 'hex')]);
  padded.writeUInt16BE(20, 2);
  socket.emit('message', padded, source);
  await expect(result).resolves.toEqual({ ip: '200.202.1.2', port: 54321 });
  cleaned();
});

it('环境代理阻止 DNS 和发包', async () => {
  vi.stubEnv('ALL_PROXY', 'http://localhost:3128');
  const { result, cleaned } = probe();
  await expect(result).rejects.toThrow('代理');
  expect(lookup).not.toHaveBeenCalled();
  cleaned();
});

it.each(['代理', '取消', '超时'])('%s 后迟到的解析不能发包', async reason => {
  let release!: (value: unknown) => void;
  lookup.mockReset().mockReturnValue(new Promise(resolve => { release = resolve; }));
  const { controller, result, cleaned, send } = probe();
  if (reason === '代理') setProxyRuntime({ mode: 'system', gatewayPort: null });
  if (reason === '取消') controller.abort(new Error(reason));
  if (reason === '超时') vi.advanceTimersByTime(2500);
  await expect(result).rejects.toThrow(reason);
  release({ address: '1.1.1.1' });
  await Promise.resolve();
  expect(send).not.toHaveBeenCalled();
  cleaned();
});

it('拒绝内网 DNS，等待回包时环境代理开启也终止', async () => {
  lookup.mockReset().mockResolvedValueOnce({ address: '127.0.0.1' }).mockResolvedValueOnce({ address: '8.8.8.8' });
  const { send, result, cleaned } = probe();
  await Promise.resolve();
  expect(send).toHaveBeenCalledOnce();
  vi.stubEnv('NODE_USE_ENV_PROXY', '1');
  vi.advanceTimersByTime(200);
  await expect(result).rejects.toThrow('代理');
  cleaned();
});
