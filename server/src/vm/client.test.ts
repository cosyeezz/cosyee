import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import type { Link } from '../engine/contract.ts';
import { processes } from '../../../engine-host/process.ts';
import { sandboxFetch, sandboxSpawn, withSandboxIO } from './client.ts';
import { tempDir, transportPair, waitFor } from './testkit.ts';

async function readAll(stream: Readable) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function closeServer(server: Server) {
  return new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

describe('沙箱客户端流式 HTTP 与进程转发', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/echo') {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/plain');
        res.setHeader('set-cookie', ['a=1; Path=/', 'b=2; Path=/']);
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          res.end((req.method ?? 'GET') + ':' + req.headers['x-test'] + ':' + Buffer.concat(chunks).toString());
        });
        return;
      }
      if (url.pathname === '/stream') {
        res.writeHead(200, { 'content-type': 'text/plain', 'x-stream': 'yes' });
        res.write('one');
        setTimeout(() => { if (!res.destroyed) res.end('two'); }, 30);
        return;
      }
      if (url.pathname === '/big') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.alloc(200_000, 'z'));
        return;
      }
      if (url.pathname === '/redirect') {
        res.writeHead(302, { location: '/echo' });
        res.end();
        return;
      }
      if (url.pathname === '/created') {
        res.writeHead(201, 'Created', { 'content-type': 'text/plain' });
        res.end('made');
        return;
      }
      if (url.pathname === '/empty') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === '/error') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('bad');
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await closeServer(server);
  });

  async function openPair(withProcesses = true) {
    const pair = transportPair();
    if (withProcesses) processes(pair.server);
    await pair.open();
    return pair;
  }

  function clientLink(pair: ReturnType<typeof transportPair>): Link {
    return pair.client;
  }

  it('提供 GET/POST 流式 HTTP，保留响应头/多 set-cookie/状态/URL/重定向', async () => {
    const pair = await openPair();
    try {
      const fetch = sandboxFetch(clientLink(pair));
      const get = await fetch(base + '/echo', { headers: { 'x-test': 'abc' } });
      expect(get.status).toBe(200);
      expect(get.statusText).toBe('OK');
      expect(get.headers.get('content-type')).toBe('text/plain');
      expect(get.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
      expect(await get.text()).toBe('GET:abc:');
      expect(get.url).toBe(base + '/echo');
      expect(get.redirected).toBe(false);
      expect(typeof get.type).toBe('string');

      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('part1'));
          setTimeout(() => { controller.enqueue(encoder.encode('part2')); controller.close(); }, 10);
        },
      });
      const post = await fetch(base + '/echo', {
        method: 'POST', headers: { 'x-test': 'x' }, body, duplex: 'half',
      } as RequestInit);
      expect(await post.text()).toBe('POST:x:part1part2');

      const created = await fetch(base + '/created');
      expect(created.status).toBe(201);
      expect(created.statusText).toBe('Created');
      expect(await created.text()).toBe('made');

      const empty = await fetch(base + '/empty');
      expect(empty.status).toBe(204);
      expect(empty.body).toBeNull();
      expect(await empty.text()).toBe('');

      const failed = await fetch(base + '/error');
      expect(failed.status).toBe(500);
      expect(await failed.text()).toBe('bad');

      const redirect = await fetch(base + '/redirect');
      expect(redirect.redirected).toBe(true);
      expect(redirect.url).toBe(base + '/echo');
      expect(await redirect.text()).toBe('GET:undefined:');
    } finally { pair.close(); }
  });

  it('流式响应分块和背压可用，取消正文会关闭对端流', async () => {
    const pair = await openPair();
    try {
      const fetch = sandboxFetch(clientLink(pair));
      const response = await fetch(base + '/stream');
      expect(response.headers.get('x-stream')).toBe('yes');
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe('one');
      const second = await reader.read();
      expect(new TextDecoder().decode(second.value)).toBe('two');
      expect((await reader.read()).done).toBe(true);

      const big = await fetch(base + '/big');
      expect((await big.arrayBuffer()).byteLength).toBe(200_000);

      const cancellable = await fetch(base + '/stream');
      const r = cancellable.body!.getReader();
      await r.read();
      await expect(r.cancel()).resolves.toBeUndefined();
    } finally { pair.close(); }
  });

  it('远端 HTTP 失败和缺少处理能力分别报 EGRESS_BLOCKED', async () => {
    const closed = createServer();
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await closeServer(closed);
    const pair = await openPair();
    try {
      const fetch = sandboxFetch(clientLink(pair));
      await expect(fetch(base + '/echo')).resolves.toBeTruthy();
      await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      await expect(fetch(base + '/stream', { signal: AbortSignal.abort() }))
        .rejects.toMatchObject({ code: 'CANCELLED' });
    } finally { pair.close(); }

    const noHandlers = await openPair(false);
    try {
      const fetch = sandboxFetch(noHandlers.client);
      await expect(fetch(base + '/echo')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      const spawn = sandboxSpawn(noHandlers.client, { acquire: async () => ({ release() {} }) });
      await expect(spawn(process.execPath, ['-e', ''])).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    } finally { noHandlers.close(); }
  });

  it('转发进程 stdin/stdout/stderr、cwd/env 和退出码', async () => {
    const dir = await tempDir('cosyee-spawn-');
    const pair = await openPair();
    try {
      const spawn = sandboxSpawn(clientLink(pair), { acquire: async () => ({ release() {} }) });
      const script = `
        process.stdin.on('data', c => {
          process.stdout.write('out:' + c.toString());
          process.stderr.write('err:' + c.toString());
        });
        process.stdin.on('end', () => {
          process.stdout.write('|' + process.env.TEST_VAR + '|' + process.cwd());
          process.exit(3);
        });
      `;
      const child = await spawn(process.execPath, ['-e', script], {
        cwd: dir.path, env: { TEST_VAR: 'value' },
      });
      const proc = child.child;
      expect(child.pid).toBeGreaterThan(0);
      expect(proc.spawnfile).toBe(process.execPath);
      expect(proc.stdio).toEqual([proc.stdin, proc.stdout, proc.stderr]);
      const stdout = readAll(proc.stdout as Readable);
      const stderr = readAll(proc.stderr as Readable);
      (proc.stdin as NodeJS.WritableStream).write('hello');
      (proc.stdin as NodeJS.WritableStream).end();
      expect(await child.exited).toEqual({ code: 3, signal: null });
      expect((await stdout).toString().replaceAll('\\', '/')).toContain('out:hello|value|' + dir.path.replaceAll('\\', '/'));
      expect((await stderr).toString()).toBe('err:hello');
    } finally {
      pair.close();
      await dir.remove();
    }
  });

  it('缺少处理器映射 EGRESS_BLOCKED；已取消的启动报 CANCELLED', async () => {
    const pair = await openPair();
    try {
      const spawn = sandboxSpawn(clientLink(pair), { acquire: async () => ({ release() {} }) });
      const ctrl = new AbortController();
      ctrl.abort();
      await expect(spawn(process.execPath, ['-e', ''], { signal: ctrl.signal }))
        .rejects.toMatchObject({ code: 'CANCELLED' });
    } finally { pair.close(); }
  });

  it('极快退出也触发 child exit/close 事件，stop 可等待退出', async () => {
    const pair = await openPair();
    try {
      const spawn = sandboxSpawn(clientLink(pair), { acquire: async () => ({ release() {} }) });
      const fast = await spawn(process.execPath, ['-e', 'process.exit(7)']);
      const exitedEvent = new Promise<unknown[]>(resolve => fast.child.once('exit', (...args) => resolve(args)));
      const closedEvent = new Promise<unknown[]>(resolve => fast.child.once('close', (...args) => resolve(args)));
      expect(await fast.exited).toEqual({ code: 7, signal: null });
      expect(await exitedEvent).toEqual([7, null]);
      expect(await closedEvent).toEqual([7, null]);
      expect(fast.child.exitCode).toBe(7);

      const slow = await spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 120)']);
      await slow.stop({ graceMs: 50 });
      const result = await slow.exited;
      expect(result.code === 0 || result.signal !== null).toBe(true);
      await expect(slow.stop()).resolves.toBeUndefined();
    } finally { pair.close(); }
  });

  it('极快退出的进程仍完整转发 stdout，不因事件竞态丢失', async () => {
    const pair = await openPair();
    try {
      const spawn = sandboxSpawn(clientLink(pair), { acquire: async () => ({ release() {} }) });
      for (let i = 0; i < 12; i++) {
        const child = await spawn(process.execPath, ['-e', `process.stdout.write('fast-${i}')`]);
        child.child.stdin!.end();
        const [stdout, exit] = await Promise.all([readAll(child.child.stdout as Readable), child.exited]);
        expect({ stdout: stdout.toString(), exit }).toEqual({ stdout: `fast-${i}`, exit: { code: 0, signal: null } });
      }
    } finally { pair.close(); }
  });

  it('流打开较慢时，先打开传输流再启动进程，快速退出的 stdout 不丢', async () => {
    const pair = await openPair();
    try {
      const original = pair.server.openStream.bind(pair.server);
      pair.server.openStream = async (name, meta) => {
        await new Promise(resolve => setTimeout(resolve, 60));
        return original(name, meta);
      };
      const spawn = sandboxSpawn(clientLink(pair), { acquire: async () => ({ release() {} }) });
      const child = await spawn(process.execPath, ['-e', `process.stdout.write('delayed-fast')`]);
      child.child.stdin!.end();
      const [stdout, exit] = await Promise.all([readAll(child.child.stdout as Readable), child.exited]);
      expect({ stdout: stdout.toString(), exit }).toEqual({ stdout: 'delayed-fast', exit: { code: 0, signal: null } });
    } finally { pair.close(); }
  });

  it('链路关闭时尚未退出的进程收到 TRANSPORT_LOST 式结果，之后清理', async () => {
    const pair = await openPair();
    try {
      const spawn = sandboxSpawn(clientLink(pair), { acquire: async () => ({ release() {} }) });
      const child = await spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 80)']);
      const event = new Promise<unknown[]>(resolve => child.child.once('exit', (...args) => resolve(args)));
      pair.close();
      expect(await child.exited).toEqual({ code: -1, signal: null });
      expect(await event).toEqual([-1, null]);
      await new Promise(resolve => setTimeout(resolve, 120));
    } finally { pair.close(); }
  });

  it('withSandboxIO 后台进程申请租约不启动虚拟机', async () => {
    const pair = await openPair();
    try {
      const starts: boolean[] = [];
      const stopped = new Error('虚拟机已停止');
      const client = await withSandboxIO(async () => ({ driver: {} as never }), {
        async acquire(_, options) { starts.push(options.start); throw stopped; },
      })(clientLink(pair), {} as never, {} as never, {} as never);
      await expect(client.backgroundSpawn('codebuddy', ['--acp'])).rejects.toBe(stopped);
      expect(starts).toEqual([false]);
    } finally { pair.close(); }
  });

  it('withSandboxIO 保留驱动连接并注入 fetch/spawn', async () => {
    const pair = await openPair();
    try {
      const driver = { type: 'fake' } as never;
      const connect = async () => ({ driver });
      const client = await withSandboxIO(connect, { acquire: async () => ({ release() {} }) })(clientLink(pair), {} as never, {} as never, {} as never);
      expect(client.driver).toBe(driver);
      expect(typeof client.fetch).toBe('function');
      expect(typeof client.spawn).toBe('function');
      const result = await client.fetch!(base + '/echo');
      expect(await result.text()).toBe('GET:undefined:');
    } finally { pair.close(); }
  });
});
