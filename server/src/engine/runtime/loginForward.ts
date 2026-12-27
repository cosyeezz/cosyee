import { createServer, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { fault, type Link, type DriverProcess } from '../contract.js';

export function checkLoginPort(port: number) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw fault('INVALID_ARGUMENT', '登录回调端口无效');
}

/** 临时登录和已登记账号共用；只转发到本次 Link 的同号端口。 */
export async function forwardLogin(link: Link, port: number, onStop?: () => void) {
  checkLoginPort(port);
  const sockets = new Set<Socket>();
  const streams = new Set<Duplex>();
  let closing: Promise<void> | undefined;
  const unavailable = () => link.state === 'closed' || !!closing;
  const server = createServer({ allowHalfOpen: true }, socket => {
    if (unavailable()) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    void (async () => {
      const stream = await link.openStream('vm.login', port);
      if (unavailable() || socket.destroyed) { stream.destroy(); return; }
      streams.add(stream);
      stream.once('close', () => { streams.delete(stream); socket.destroy(); });
      stream.on('error', () => socket.destroy());
      socket.once('close', () => stream.destroy());
      socket.pipe(stream).pipe(socket);
    })().catch(() => socket.destroy());
  });
  const stop = () => {
    if (!closing) {
      closing = new Promise<void>(resolve => server.close(() => resolve()));
      off();
      for (const stream of streams) stream.destroy();
      for (const socket of sockets) socket.destroy();
      onStop?.();
    }
    return closing;
  };
  let off = () => {};
  try {
    if (unavailable()) throw fault('EGRESS_BLOCKED', '登录沙箱不可用');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port }, () => {
        server.off('error', reject);
        server.on('error', stop);
        resolve();
      });
    });
    if (unavailable()) throw fault('EGRESS_BLOCKED', '登录沙箱不可用');
    off = link.onState(state => { if (state === 'closed') void stop(); });
    return stop;
  } catch (err) {
    await stop();
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE') {
      throw fault('CONFLICT', `本机登录回调端口已被占用（${port}），请先完成或取消其他网页登录后再试`);
    }
    throw fault('EGRESS_BLOCKED', '登录回调不可用');
  }
}

/** 取消即撤销回传，不用等进程退出；进程占用仍由原登录流程管理。 */
export async function withLoginForward(open: () => Promise<() => Promise<void>>, signal: AbortSignal | undefined,
  spawn: () => Promise<DriverProcess>) {
  const release = await open();
  let closing: Promise<void> | undefined;
  const stop = () => {
    signal?.removeEventListener('abort', stop);
    return closing ??= release();
  };
  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', stop, { once: true });
    const proc = await spawn();
    void proc.exited.then(stop, stop).catch(() => {});
    return proc;
  } catch (e) { await stop(); throw e; }
}
