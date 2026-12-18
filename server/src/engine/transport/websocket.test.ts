import { once } from 'node:events';
import { createServer } from 'node:http';
import { duplexPair } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterEach, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { Link } from '../contract.ts';
import { acceptWebSocket, createLink, MAX_FRAME_BYTES, webSocketConnector, webSocketOverDuplex } from './index.ts';

let server: WebSocketServer;
const links: Link[] = [];

afterEach(async () => {
  for (const link of links.splice(0)) link.close();
  for (const socket of server.clients) socket.terminate();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function listen(verifyClient?: WebSocket.ServerOptions['verifyClient']): Promise<string> {
  server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_FRAME_BYTES + 4, verifyClient });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('未取得临时监听地址');
  return `ws://127.0.0.1:${address.port}`;
}

it('每次 WebSocket 重连都重新鉴权，断开时的调用返回和后续字节流都可用', async () => {
  const url = await listen();
  const b = createLink();
  let handshakes = 0;
  let checks = 0;
  const seen: number[] = [];
  server.on('connection', (ws, req) => {
    void acceptWebSocket(b, ws, async () => req.headers['x-attempt'] === String(++checks));
  });
  const a = createLink({
    reconnectDelayMs: 5,
    connect: webSocketConnector(url, () => ({ 'x-attempt': String(++handshakes) })),
  });
  links.push(a, b);
  b.handle('drop', async n => {
    seen.push(Number(n));
    for (const socket of server.clients) socket.terminate();
    return n;
  });
  expect(await a.call('drop', 99)).toBe(99);
  expect(seen).toEqual([99]);
  expect([handshakes, checks]).toEqual([2, 2]);
  a.onStream('io', s => { s.pipe(s); });
  const s = await b.openStream('io');
  const payload = Buffer.alloc(200_000, 255);
  const reading = buffer(s);
  s.end(payload);
  expect((await reading).equals(payload)).toBe(true);
});

it('未经授权的 WebSocket 不得抢占当前连接或触发已注册方法', async () => {
  const url = await listen();
  const b = createLink();
  const seen: unknown[] = [];
  server.on('connection', (ws, req) => {
    void acceptWebSocket(b, ws, () => req.headers['x-test'] === 'allow');
  });
  b.handle('ok', async x => { seen.push(x); return true; });
  const a = createLink({ connect: webSocketConnector(url, () => ({ 'x-test': 'allow' })) });
  links.push(a, b);
  expect(await a.call('ok', 1)).toBe(true);
  const denied = createLink({ connect: webSocketConnector(url) });
  links.push(denied);
  await expect(denied.call('ok', 2)).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
  expect(await a.call('ok', 3)).toBe(true);
  expect(seen).toEqual([1, 3]);
});

it('鉴权尚未结束时断开 WebSocket，立即取消鉴权并释放承载', async () => {
  const url = await listen();
  const b = createLink();
  links.push(b);
  const connected = once(server, 'connection');
  const client = new WebSocket(url);
  const [ws] = await connected;
  let checking!: AbortSignal;
  const accepted = acceptWebSocket(b, ws, signal => {
    checking = signal;
    return new Promise<boolean>(() => {});
  });
  await once(client, 'open');
  const closed = once(ws, 'close');
  client.terminate();
  await closed;
  expect(checking.aborted).toBe(true);
  expect(await accepted).toBe(false);
  expect(b.state).toBe('reconnecting');
});

it('HTTP Upgrade 拒绝鉴权时停止重拨并终止排队调用', async () => {
  const url = await listen(() => false);
  let attempts = 0;
  const a = createLink({ connect: webSocketConnector(url, () => { attempts++; return {}; }) });
  links.push(a);
  await expect(a.call('work', null)).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
  expect(a.state).toBe('closed');
  expect(attempts).toBe(1);
});

it('WebSocket 的 Upgrade 和数据可完全经过已有 Duplex，无需 TCP 监听', async () => {
  const http = createServer();
  server = new WebSocketServer({ server: http, maxPayload: MAX_FRAME_BYTES + 4 });
  const b = createLink();
  server.on('connection', ws => { void acceptWebSocket(b, ws, () => true); });
  const a = createLink({
    connect(signal) {
      const [client, guest] = duplexPair();
      http.emit('connection', guest);
      return webSocketOverDuplex(client, signal);
    },
  });
  links.push(a, b);
  b.handle('echo', async x => x);
  expect(await a.call('echo', 'stdio')).toBe('stdio');
  expect(http.listening).toBe(false);
});
