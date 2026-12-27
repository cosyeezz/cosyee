import { createServer, connect as tcp, type Socket } from 'node:net';
import { pipeline } from 'node:stream/promises';
import type { Link } from '../server/src/engine/contract.ts';

async function listen(address: string | number, connect: (socket: Socket) => Promise<void>, host = '127.0.0.1') {
  const clients = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => clients.delete(socket));
    void connect(socket).catch(() => socket.destroy());
  });
  server.maxConnections = 64;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(typeof address === 'string' ? { path: address } : { host, port: address }, resolve);
  });
  return () => {
    server.close();
    for (const socket of clients) socket.destroy();
  };
}

export function listenLoopback(link: Link, port: number, host = '127.0.0.1') {
  return listen(port, async socket => {
    const stream = await link.openStream('vm.loopback', port);
    if (socket.destroyed) { stream.destroy(); return; }
    stream.on('error', () => socket.destroy());
    socket.once('close', () => stream.destroy());
    stream.once('close', () => socket.destroy());
    socket.pipe(stream).pipe(socket);
  }, host);
}

// 同一账号可并发启动多个驱动会话。只接受宿主的开关，不接受客体传入端口。
export function skillListener(link: Link, port: number, host: string, listen = listenLoopback) {
  let stop: (() => void) | undefined;
  let tail = Promise.resolve();
  function set(enabled: boolean) {
    const next = tail.then(async () => {
      if (enabled) stop ??= await listen(link, port, host);
      else { stop?.(); stop = undefined; }
    });
    tail = next.catch(() => {});
    return next;
  }
  const off = link.handle('vm.skillListener', async enabled => { await set(enabled === true); return null; });
  return () => { off(); return set(false); };
}

export function serveLogin(link: Link, ports: readonly number[] = [1455]) {
  const allowed = new Set(ports);
  const sockets = new Set<Socket>();
  const off = link.onStream('vm.login', (stream, port) => {
    if (typeof port !== 'number' || !Number.isInteger(port) || !allowed.has(port) || sockets.size >= 64) {
      stream.destroy();
      return;
    }
    const socket = tcp({ host: '127.0.0.1', port, allowHalfOpen: true });
    sockets.add(socket);
    socket.setTimeout(300_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    stream.on('error', () => socket.destroy());
    stream.once('close', () => socket.destroy());
    socket.once('close', () => { sockets.delete(socket); stream.destroy(); });
    stream.pipe(socket).pipe(stream);
  });
  return () => { off(); sockets.forEach(socket => socket.destroy()); };
}

export function serveWrappers(link: Link) {
  return listen('/ipc/read', async socket => {
    socket.setTimeout(30_000, () => socket.destroy());
    let buf = Buffer.alloc(0);
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      if (buf.length + chunk.length > 16 * 1024) throw Error();
      buf = Buffer.concat([buf, chunk]);
      if (buf.includes(10)) {
        const stream = await link.openStream('vm.read', JSON.parse(buf.toString()));
        stream.end();
        socket.once('close', () => stream.destroy());
        await pipeline(stream, socket);
        return;
      }
    }
    socket.destroy();
  });
}
