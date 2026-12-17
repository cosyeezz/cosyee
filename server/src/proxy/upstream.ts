// 上游代理：解析上游 URL，经上游建立到目标的 TCP 隧道（HTTP CONNECT / 最小 SOCKS5），以及直连。
import net from 'node:net';

export interface Upstream {
  kind: 'http' | 'socks5';
  host: string;
  port: number;
  user?: string;
  pass?: string;
}

/** 解析 http(s)://[user:pass@]host:port、socks5(h)://...；不合法返回 null */
export function parseUpstream(raw: string): Upstream | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const proto = u.protocol.replace(/:$/, '').toLowerCase();
  const kind = proto === 'http' || proto === 'https' ? 'http' : proto === 'socks5' || proto === 'socks5h' || proto === 'socks' ? 'socks5' : null;
  if (!kind) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || (kind === 'http' ? 80 : 1080));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const out: Upstream = { kind, host, port };
  if (u.username) out.user = decodeURIComponent(u.username);
  if (u.password) out.pass = decodeURIComponent(u.password);
  return out;
}

/** 上游描述（不含密码） */
export function describeUpstream(u: Upstream | null): string | null {
  if (!u) return null;
  const h = u.host.includes(':') ? `[${u.host}]` : u.host;
  return `${u.kind}://${h}:${u.port}`;
}

export class TunnelError extends Error {
  constructor(message: string, readonly code: 'upstream_unreachable' | 'upstream_refused' | 'target_unreachable' | 'timeout', cause?: unknown) {
    super(message, { cause });
  }
}

const CONNECT_TIMEOUT_MS = 10_000;

function connectTcp(host: string, port: number, timeoutMs: number, signal?: AbortSignal, onAttempt?: (ip: string, port: number) => void): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port, signal });
    if (onAttempt) sock.on('connectionAttempt', onAttempt);
    const fail = (e: Error) => {
      sock.destroy();
      reject(e);
    };
    sock.setTimeout(timeoutMs, () => fail(new TunnelError(`连接 ${host}:${port} 超时`, 'timeout')));
    sock.once('error', (e) => fail(e));
    sock.once('connect', () => {
      sock.setTimeout(0);
      sock.removeAllListeners('error');
      resolve(sock);
    });
  });
}

/** 直连目标 */
export async function connectDirect(host: string, port: number, timeoutMs = CONNECT_TIMEOUT_MS, signal?: AbortSignal, onAttempt?: (ip: string, port: number) => void): Promise<net.Socket> {
  try {
    return await connectTcp(host, port, timeoutMs, signal, onAttempt);
  } catch (e) {
    if (e instanceof TunnelError) throw e;
    throw new TunnelError(`直连 ${host}:${port} 失败: ${(e as Error).message}`, 'target_unreachable');
  }
}

/** 从 socket 读数据直到 pred 返回 >=0 的长度（或出错/超时）；返回读到的整块 Buffer，多余部分 unshift 回去 */
function readUntil(sock: net.Socket, pred: (buf: Buffer) => number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => done(new TunnelError('等待上游响应超时', 'timeout')), timeoutMs);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const n = pred(buf);
      if (n >= 0) {
        const rest = buf.subarray(n);
        done(null, buf.subarray(0, n));
        if (rest.length) sock.unshift(rest);
      } else if (buf.length > 64 * 1024) {
        done(new TunnelError('上游响应过长', 'upstream_refused'));
      }
    };
    const onErr = (e: Error) => done(new TunnelError(`上游连接出错: ${e.message}`, 'upstream_unreachable'));
    const onEnd = () => done(new TunnelError('上游提前关闭连接', 'upstream_refused'));
    const done = (err: Error | null, out?: Buffer) => {
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('end', onEnd);
      sock.off('close', onEnd);
      if (err) reject(err);
      else {
        sock.pause();
        resolve(out!);
      }
    };
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('end', onEnd);
    sock.once('close', onEnd);
    sock.resume();
  });
}

function fmtHost(host: string): string {
  return net.isIPv6(host) ? `[${host}]` : host;
}

async function viaHttp(up: Upstream, sock: net.Socket, host: string, port: number, timeoutMs: number): Promise<void> {
  const target = `${fmtHost(host)}:${port}`;
  let req = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`;
  if (up.user !== undefined) req += `Proxy-Authorization: Basic ${Buffer.from(`${up.user}:${up.pass ?? ''}`).toString('base64')}\r\n`;
  req += '\r\n';
  sock.write(req);
  const head = await readUntil(sock, (b) => {
    const i = b.indexOf('\r\n\r\n');
    return i >= 0 ? i + 4 : -1;
  }, timeoutMs);
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.toString('latin1'))?.[1];
  if (status !== '200') throw new TunnelError(`上游拒绝 CONNECT ${target}（${status ?? '无效响应'}）`, status === '502' || status === '504' ? 'target_unreachable' : 'upstream_refused');
}

async function viaSocks5(up: Upstream, sock: net.Socket, host: string, port: number, timeoutMs: number): Promise<void> {
  const auth = up.user !== undefined;
  sock.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]));
  const sel = await readUntil(sock, (b) => (b.length >= 2 ? 2 : -1), timeoutMs);
  if (sel[0] !== 5) throw new TunnelError('上游不是 SOCKS5', 'upstream_refused');
  if (sel[1] === 2) {
    if (!auth) throw new TunnelError('SOCKS5 上游要求认证', 'upstream_refused');
    const u = Buffer.from(up.user ?? '');
    const p = Buffer.from(up.pass ?? '');
    sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
    const r = await readUntil(sock, (b) => (b.length >= 2 ? 2 : -1), timeoutMs);
    if (r[1] !== 0) throw new TunnelError('SOCKS5 认证失败', 'upstream_refused');
  } else if (sel[1] !== 0) {
    throw new TunnelError('SOCKS5 上游没有可用的认证方式', 'upstream_refused');
  }
  let addr: Buffer;
  const kind = net.isIP(host);
  if (kind === 4) addr = Buffer.from([1, ...host.split('.').map(Number)]);
  else if (kind === 6) {
    const words = expandV6(host.replace(/%.*$/, ''));
    addr = Buffer.alloc(17);
    addr[0] = 4;
    words.forEach((w, i) => addr.writeUInt16BE(w, 1 + i * 2));
  } else {
    const h = Buffer.from(host);
    if (h.length > 255) throw new TunnelError('域名过长', 'target_unreachable');
    addr = Buffer.concat([Buffer.from([3, h.length]), h]);
  }
  const pb = Buffer.alloc(2);
  pb.writeUInt16BE(port);
  sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, pb]));
  const rep = await readUntil(sock, (b) => {
    if (b.length < 5) return -1;
    const atyp = b[3];
    const len = atyp === 1 ? 4 : atyp === 4 ? 16 : atyp === 3 ? 1 + b[4]! : -1;
    if (len < 0) return 5;
    const total = 4 + len + 2;
    return b.length >= total ? total : -1;
  }, timeoutMs);
  if (rep[1] !== 0) throw new TunnelError(`SOCKS5 上游连接 ${host}:${port} 失败（代码 ${rep[1]}）`, 'target_unreachable');
}

function expandV6(addr: string): number[] {
  const [a, b] = addr.split('::');
  const head = a ? a.split(':') : [];
  const tail = b !== undefined && b ? b.split(':') : [];
  const fill = b !== undefined ? 8 - head.length - tail.length : 0;
  return [...head, ...Array<string>(fill).fill('0'), ...tail].map((g) => parseInt(g, 16) || 0);
}

/** 经上游建立到 host:port 的隧道；返回的 socket 已暂停，调用方自行 pipe */
export async function connectViaUpstream(up: Upstream, host: string, port: number, timeoutMs = CONNECT_TIMEOUT_MS, signal?: AbortSignal): Promise<net.Socket> {
  let sock: net.Socket;
  try {
    sock = await connectTcp(up.host, up.port, timeoutMs, signal);
  } catch (e) {
    throw new TunnelError(`连不上上游代理 ${describeUpstream(up)}: ${(e as Error).message}`, 'upstream_unreachable', e);
  }
  try {
    if (up.kind === 'http') await viaHttp(up, sock, host, port, timeoutMs);
    else await viaSocks5(up, sock, host, port, timeoutMs);
    return sock;
  } catch (e) {
    sock.destroy();
    throw e;
  }
}

/** 试连上游 TCP 端口 */
export async function upstreamTcpOk(up: Upstream, timeoutMs = 2000): Promise<boolean> {
  try {
    const s = await connectTcp(up.host, up.port, timeoutMs);
    s.destroy();
    return true;
  } catch {
    return false;
  }
}
