import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import WebSocket, { createWebSocketStream } from 'ws';
import { fault } from '../contract.ts';
import type { AcceptingLink } from './link.ts';
import { encode, MAX_FRAME_BYTES } from './wire.ts';

type Headers = Record<string, string>;

function open(signal: AbortSignal, url: string, options: WebSocket.ClientOptions): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(fault('CANCELLED', '拨号已取消'));
    const ws = new WebSocket(url, {
      ...options, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES + 4, followRedirects: false,
    });
    const abort = () => ws.terminate();
    const fail = () => {
      signal.removeEventListener('abort', abort);
      reject(fault('TRANSPORT_LOST', 'WebSocket 连接失败'));
    };
    signal.addEventListener('abort', abort, { once: true });
    ws.once('error', fail).once('close', fail);
    ws.once('unexpected-response', (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) reject(fault('AUTH_REQUIRED', '链路鉴权未通过'));
      res.destroy();
      ws.terminate();
    });
    ws.once('open', () => {
      signal.removeEventListener('abort', abort);
      ws.off('error', fail).off('close', fail);
      resolve(createWebSocketStream(ws));
    });
  });
}

/** 每次拨号重新取握手头。远程使用方提供 wss 地址和现有鉴权机制。 */
export function webSocketConnector(
  url: string, headers?: (signal: AbortSignal) => Headers | Promise<Headers>,
): (signal: AbortSignal) => Promise<Duplex> {
  return async signal => open(signal, url, { headers: await headers?.(signal) });
}

/** stdio 已经桥接到虚拟机内 WebSocket 服务时使用。HTTP Upgrade 只走传入的 Duplex。 */
export function webSocketOverDuplex(io: Duplex, signal: AbortSignal): Promise<Duplex> {
  if (signal.aborted) io.destroy();
  return open(signal, 'ws://localhost/', { createConnection: () => io as Socket });
}

/** 服务端必须先验证本次升级请求属于该 Link。鉴权完成前不读 hello、不发业务帧。 */
export async function acceptWebSocket(
  link: AcceptingLink, ws: WebSocket, authorize: (signal: AbortSignal) => boolean | Promise<boolean>,
): Promise<boolean> {
  if (ws.readyState !== WebSocket.OPEN) return false;
  const io = createWebSocketStream(ws);
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  // 鉴权期间不消费 io，远端断开时其可读侧可能一直不发 end。
  ws.once('close', abort);
  io.on('error', abort).once('end', abort).once('close', abort);
  const timeout = setTimeout(abort, 10_000).unref();
  try {
    const allowed = await Promise.race([
      new Promise<false>(resolve => ctrl.signal.addEventListener('abort', () => resolve(false), { once: true })),
      authorize(ctrl.signal),
    ]);
    if (allowed === true && !ctrl.signal.aborted && ws.readyState === WebSocket.OPEN) {
      link.accept(io);
      return !io.destroyed;
    }
  } catch { /* 鉴权失败时不泄漏原因 */ }
  finally {
    clearTimeout(timeout);
    ws.off('close', abort);
    io.off('error', abort).off('close', abort).off('end', abort);
  }
  io.on('error', () => {});
  if (!io.destroyed && ws.readyState === WebSocket.OPEN) {
    const timer = setTimeout(() => io.destroy(), 1000).unref();
    io.once('close', () => clearTimeout(timer));
    io.end(encode({ t: 'lost' }), () => io.destroy());
  } else io.destroy();
  return false;
}
