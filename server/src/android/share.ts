// 跨机投屏的转发层。
//
// 被投屏端 B：WS /api/android/share/tunnel?port=N 把 WebSocket 二进制帧和 B 的 127.0.0.1:N 对接。
//   N 只能是 adb server（5037）或 scrcpy 转发端口（27183–27199）。N=5037 时检查每条连接的第一条 adb 请求，
//   拒绝 host:kill，免得 A 的 adb 版本不同时把 B 的 adb server 杀掉。
// 投屏端 A：在 127.0.0.1 开本地端口，每进来一条 TCP 连接就开一条 WS 连到 B 的 tunnel。

import net from 'node:net';
import { ANDROID_ADB_PORT, ANDROID_FORWARD_PORT_MAX, ANDROID_FORWARD_PORT_MIN } from '@cosyee/shared';
import { WebSocket, type RawData } from 'ws';

export class MirrorOwners {
  private active = new Map<string, { id: string; sockets: Set<WebSocket> }>();

  claim(serial: string, id: string, control: WebSocket): void {
    const old = this.active.get(serial);
    const current = { id, sockets: new Set([control]) };
    this.active.set(serial, current);
    for (const socket of old?.sockets ?? []) socket.terminate();
    control.once('close', () => {
      if (this.active.get(serial) !== current) return;
      this.active.delete(serial);
      for (const socket of current.sockets) if (socket !== control) socket.terminate();
    });
  }

  join(serial: string, id: string, ws: WebSocket): boolean {
    const owner = this.active.get(serial);
    if (!owner || owner.id !== id) return false;
    owner.sockets.add(ws);
    ws.once('close', () => owner.sockets.delete(ws));
    return true;
  }
}

export function tunnelPortAllowed(port: number): boolean {
  return Number.isInteger(port) && (port === ANDROID_ADB_PORT || (port >= ANDROID_FORWARD_PORT_MIN && port <= ANDROID_FORWARD_PORT_MAX));
}

/**
 * adb 客户端请求：4 位十六进制长度 + 内容。传入连接开头收到的字节，
 * 返回 'need'（还不够判断）、'ok' 或 'deny'。
 */
export function checkAdbFirstRequest(buf: Buffer): 'need' | 'ok' | 'deny' {
  if (buf.length < 4) return 'need';
  const head = buf.subarray(0, 4).toString('latin1');
  if (!/^[0-9a-fA-F]{4}$/.test(head)) return 'deny';
  const len = Number.parseInt(head, 16);
  if (buf.length < 4 + len) return 'need';
  const req = buf.subarray(4, 4 + len).toString('latin1');
  // host:kill / host:kill-server；带 serial 前缀的 host-serial:X:kill 不是 adb 协议里的合法请求，一并拒绝
  return /(^|:)kill(-server)?$/.test(req) || req.startsWith('host:kill') ? 'deny' : 'ok';
}

const toBuf = (d: RawData): Buffer => (Array.isArray(d) ? Buffer.concat(d) : Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer));

/** B 端：一条 WS 对接本机 127.0.0.1:port */
export function attachTunnel(ws: WebSocket, port: number, connect: typeof net.connect = net.connect): void {
  if (!tunnelPortAllowed(port)) {
    ws.close(1008, 'port');
    return;
  }
  let checked = port !== ANDROID_ADB_PORT;
  let pending: Buffer[] = [];
  let pendingLen = 0;
  const sock = connect({ host: '127.0.0.1', port });
  sock.setNoDelay(true);
  let open = false;
  const queue: Buffer[] = [];
  sock.on('connect', () => {
    open = true;
    for (const b of queue.splice(0)) sock.write(b);
  });
  const toSock = (b: Buffer) => (open ? sock.write(b) : queue.push(b));
  const end = () => {
    sock.destroy();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  };
  ws.on('message', (data) => {
    const b = toBuf(data);
    if (checked) return void toSock(b);
    pending.push(b);
    pendingLen += b.length;
    const all = Buffer.concat(pending, pendingLen);
    const verdict = checkAdbFirstRequest(all);
    if (verdict === 'need') {
      if (pendingLen > 8 * 1024) end();
      return;
    }
    if (verdict === 'deny') {
      // 按 adb 协议回 FAIL，A 端 adb 能给出可读的错误
      const msg = '对端不允许关闭 adb 服务（两台电脑的 platform-tools 版本可能不一致）';
      const body = Buffer.from(msg, 'utf8');
      try {
        ws.send(Buffer.concat([Buffer.from(`FAIL${body.length.toString(16).padStart(4, '0')}`, 'latin1'), body]));
      } catch { /* 已断 */ }
      return end();
    }
    checked = true;
    pending = [];
    toSock(all);
  });
  sock.on('data', (b) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(b);
  });
  sock.on('error', end);
  sock.on('close', end);
  ws.on('close', end);
  ws.on('error', end);
}

export interface LocalForward {
  port: number;
  close(): void;
}

/** A 端：本机 127.0.0.1 上开一个端口，每条连接经 wsUrl 转到对端 */
export function openLocalForward(wsUrl: string, WebSocketImpl: typeof WebSocket = WebSocket): Promise<LocalForward> {
  const conns = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    conns.add(sock);
    sock.setNoDelay(true);
    sock.pause();
    const ws = new WebSocketImpl(wsUrl, { perMessageDeflate: false, handshakeTimeout: 10_000 });
    const end = () => {
      conns.delete(sock);
      sock.destroy();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
    };
    ws.on('open', () => {
      sock.on('data', (b) => ws.send(b));
      sock.resume();
    });
    ws.on('message', (d) => sock.write(toBuf(d)));
    ws.on('close', end);
    ws.on('error', end);
    ws.on('unexpected-response', end);
    sock.on('close', end);
    sock.on('error', end);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        close() {
          server.close();
          for (const s of conns) s.destroy();
          conns.clear();
        },
      });
    });
  });
}

/** 端口在本机 127.0.0.1 上是否空闲 */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/** 取 27183–27199 里一个空闲端口（跳过 skip 里的） */
export async function freeForwardPort(skip: Iterable<number> = [], free: (p: number) => Promise<boolean> = portFree): Promise<number | null> {
  const busy = new Set(skip);
  for (let p = ANDROID_FORWARD_PORT_MIN; p <= ANDROID_FORWARD_PORT_MAX; p++) {
    if (!busy.has(p) && (await free(p))) return p;
  }
  return null;
}
