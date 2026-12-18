import { duplexPair, type Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { fault } from '../../engine/contract.js';
import { transportPair, waitFor } from '../../vm/testkit.ts';
import { nsenterArgs, serveNamespaceTunnel } from '../../../../engine-host/egress-guest.ts';
import {
  createTunnelHost, parseTunnelTarget, parseUpstream, TUNNEL_STREAM, validNetnsPath,
} from './index.js';
import { startTcpServer, type TcpServerHandle } from './testSupport.js';

function collect(stream: Duplex): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.once('end', () => resolve(Buffer.concat(chunks)));
    stream.once('error', reject);
  });
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function nextError(stream: Duplex, timeoutMs = 1500): Promise<Error> {
  return new Promise((resolve, reject) => {
    if (stream.errored) { resolve(stream.errored); return; }
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('error', onError);
      stream.off('close', onClose);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('等待流错误超时')); }, timeoutMs);
    const onError = (err: Error) => { cleanup(); resolve(err); };
    const onClose = () => { cleanup(); reject(new Error('流已关闭但没有错误')); };
    stream.once('error', onError);
    stream.once('close', onClose);
  });
}

async function echoTunnel(server: TcpServerHandle) {
  const pair = transportPair();
  await pair.open();
  const stopGuest = serveNamespaceTunnel(pair.server, {
    namespaces: { ns1: { host: '127.0.0.1', port: server.port } },
  });
  const host = createTunnelHost(pair.client);
  return {
    pair, host, stopGuest,
    async close() {
      host.close();
      stopGuest();
      pair.close();
      await server.close();
    },
  };
}

describe('Namespace 流隧道', () => {
  it('多路字节流并发复用、ack 不混入数据、错误和关闭干净', async () => {
    const server = await startTcpServer(socket => socket.pipe(socket));
    const env = await echoTunnel(server);
    try {
      const streams = await Promise.all(Array.from({ length: 4 }, (_, i) =>
        env.host.open({ namespaceId: 'ns1' })));
      const results = await Promise.all(streams.map((stream, i) => {
        const payload = Buffer.from(`stream-${i}-${'x'.repeat(1000 + i)}`);
        const done = collect(stream);
        stream.write(payload);
        stream.end();
        return done;
      }));
      results.forEach((buf, i) => {
        expect(buf.equals(Buffer.from(`stream-${i}-${'x'.repeat(1000 + i)}`))).toBe(true);
      });
      expect(server.connections()).toBe(4);
    } finally {
      await env.close();
    }
  });

  it('错误 ack 拒绝打开并销毁流，释放并发名额', async () => {
    const pair = transportPair();
    await pair.open();
    let first: Duplex | undefined;
    const off = pair.server.onStream(TUNNEL_STREAM, stream => {
      stream.on('error', () => {});
      stream.write(Buffer.from([first ? 0x00 : 0xff]));
      first ??= stream;
    });
    const host = createTunnelHost(pair.client, { maxStreams: 1 });
    try {
      await expect(host.open({ namespaceId: 'ns1' })).rejects.toMatchObject({
        code: 'TRANSPORT_LOST', message: '隧道确认帧无效',
      });
      await waitFor(() => !!first?.destroyed);
      const retry = await host.open({ namespaceId: 'ns1' });
      retry.destroy();
    } finally {
      host.close();
      off();
      pair.close();
    }
  });

  it('白名单拒绝未知 namespace、额外 meta 字段和非对象 meta，拨号次数为 0', async () => {
    const pair = transportPair();
    await pair.open();
    let dialed = 0;
    const stop = serveNamespaceTunnel(pair.server, {
      namespaces: { ns1: { host: '127.0.0.1', port: 9 } },
      dial: async () => { dialed++; throw fault('EGRESS_BLOCKED', '不应拨号'); },
    });
    const host = createTunnelHost(pair.client);
    try {
      await expect(host.open({ namespaceId: 'ns2' })).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      for (const meta of [
        { namespaceId: 'ns1', host: '127.0.0.1', port: 9 },
        { namespaceId: 'ns1', port: 9 },
        { namespaceId: 'bad id' },
        { namespaceId: 'ns1', extra: 1 },
        null,
        'ns1',
      ]) {
        const stream = await pair.client.openStream(TUNNEL_STREAM, meta);
        stream.on('error', () => {});
        await waitFor(() => stream.errored !== null || stream.destroyed);
        const error = stream.errored as (Error & { code?: string }) | null;
        expect(error?.code, JSON.stringify(meta)).toBe('EGRESS_BLOCKED');
      }
      expect(dialed).toBe(0);
      await expect(host.open({ namespaceId: 'bad id' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(host.open(null as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    } finally {
      host.close();
      stop();
      pair.close();
    }
  });

  it('协议严格校验：只接受 namespaceId、回环 host、合法端口和 netns 路径', () => {
    expect(parseTunnelTarget({ namespaceId: 'ns-1_a' })).toEqual({ namespaceId: 'ns-1_a' });
    expect(parseTunnelTarget({ namespaceId: 'ns1', host: '127.0.0.1' })).toBeNull();
    expect(parseTunnelTarget({ namespaceId: '../etc' })).toBeNull();
    expect(parseTunnelTarget([])).toBeNull();
    expect(parseUpstream({ port: 7890 })).toEqual({ host: '127.0.0.1', port: 7890 });
    expect(parseUpstream({ host: '10.0.0.1', port: 7890 })).toBeNull();
    expect(parseUpstream({ port: 0 })).toBeNull();
    expect(parseUpstream({ port: 65536 })).toBeNull();
    expect(parseUpstream({ port: 7890, netns: '/run/netns/ce-abc' }))
      .toEqual({ host: '127.0.0.1', port: 7890, netns: '/run/netns/ce-abc' });
    expect(parseUpstream({ port: 7890, netns: '/proc/12/ns/net' }))
      .toEqual({ host: '127.0.0.1', port: 7890, netns: '/proc/12/ns/net' });
    expect(parseUpstream({ port: 7890, netns: '/run/netns/../etc' })).toBeNull();
    expect(parseUpstream({ port: 7890, netns: 'netns/ce-abc' })).toBeNull();
    expect(validNetnsPath('/run/netns/ce-1')).toBe(true);
    expect(validNetnsPath('/run/netns/.')).toBe(false);
    const argv = nsenterArgs({ netns: '/run/netns/ce-1', host: '127.0.0.1', port: 7890 });
    expect(argv.slice(0, 5)).toEqual(['--net=/run/netns/ce-1', '--', process.execPath, '-e', expect.any(String)]);
    expect(argv.slice(-2)).toEqual(['127.0.0.1', '7890']);
    expect(argv[4]!.length).toBeGreaterThan(100);
    expect(() => nsenterArgs({ host: '127.0.0.1', port: 7890 })).toThrowError(/netns/);
  });

  it('白名单配置非法时拒绝启动', () => {
    const pair = transportPair();
    try {
      expect(() => serveNamespaceTunnel(pair.server, {
        namespaces: { ns1: { host: '10.1.2.3' as '127.0.0.1', port: 7890 } },
      })).toThrowError(/白名单/);
      expect(() => serveNamespaceTunnel(pair.server, { namespaces: { 'bad id': { host: '127.0.0.1', port: 7890 } } }))
        .toThrowError(/白名单/);
      expect(() => serveNamespaceTunnel(pair.server, { namespaces: {}, maxStreams: 0 }))
        .toThrowError(/并发/);
    } finally {
      pair.close();
    }
  });

  it('并发上限触发 RATE_LIMITED，取消 AbortSignal 拒绝打开', async () => {
    const server = await startTcpServer(() => { /* 保持连接 */ });
    const pair = transportPair();
    await pair.open();
    const stopGuest = serveNamespaceTunnel(pair.server, {
      namespaces: { ns1: { host: '127.0.0.1', port: server.port } },
      maxStreams: 1,
    });
    const host = createTunnelHost(pair.client);
    try {
      const first = await host.open({ namespaceId: 'ns1' });
      first.on('error', () => {});
      await expect(host.open({ namespaceId: 'ns1' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      first.destroy();
      let second: Duplex | undefined;
      for (let attempt = 0; attempt < 100 && !second; attempt++) {
        try {
          second = await host.open({ namespaceId: 'ns1' });
        } catch (err) {
          if ((err as { code?: string }).code !== 'RATE_LIMITED') throw err;
          await sleep(10);
        }
      }
      expect(second).toBeTruthy();
      second!.destroy();
    } finally {
      host.close();
      stopGuest();
      pair.close();
      await server.close();
    }

    const pair2 = transportPair();
    await pair2.open();
    const stop2 = serveNamespaceTunnel(pair2.server, {
      namespaces: { ns1: { host: '127.0.0.1', port: 7890 } },
      dial: async (_upstream, signal) => new Promise<Duplex>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(fault('CANCELLED', '取消拨号')), { once: true });
      }),
    });
    const host2 = createTunnelHost(pair2.client);
    try {
      const ctrl = new AbortController();
      const pending = host2.open({ namespaceId: 'ns1' }, { signal: ctrl.signal });
      ctrl.abort();
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
      await expect(host2.open({ namespaceId: 'ns1' }, { signal: AbortSignal.abort() })).rejects
        .toMatchObject({ code: 'CANCELLED' });
    } finally {
      host2.close();
      stop2();
      pair2.close();
    }
  });

  it('链路断开使所有活动流以 TRANSPORT_LOST 结束', async () => {
    const server = await startTcpServer(() => { /* 保持连接 */ });
    const env = await echoTunnel(server);
    try {
      const stream = await env.host.open({ namespaceId: 'ns1' });
      const errorEvent = new Promise<Error>(resolve => stream.once('error', resolve));
      env.pair.close();
      const err = await errorEvent;
      expect((err as Error & { code?: string }).code).toBe('TRANSPORT_LOST');
      await waitFor(() => env.host.state().state === 'down');
      expect(env.host.state().reason).toBe('隧道已断开');
      await expect(env.host.open({ namespaceId: 'ns1' })).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    } finally {
      env.host.close();
      env.stopGuest();
      env.pair.close();
      await server.close();
    }
  });

  it('半关闭保留：客户端 end 后仍能收到上游回应', async () => {
    const server = await startTcpServer(socket => {
      let text = '';
      socket.on('data', chunk => { text += chunk.toString('utf8'); });
      socket.on('end', () => socket.end('pong:' + text));
    });
    const env = await echoTunnel(server);
    try {
      const stream = await env.host.open({ namespaceId: 'ns1' });
      const result = collect(stream);
      stream.write('ping');
      stream.end();
      expect((await result).toString('utf8')).toBe('pong:ping');
    } finally {
      await env.close();
    }
  });

  it('双向错误传播：宿主流 destroy 关闭 guest socket；guest socket 错误保持 EngineFault；连接拒绝在 ack 前失败', async () => {
    const pair = transportPair();
    await pair.open();
    const guestSockets: Duplex[] = [];
    let dialed = 0;
    const stop = serveNamespaceTunnel(pair.server, {
      namespaces: { ns1: { host: '127.0.0.1', port: 7890 } },
      dial: async () => {
        dialed++;
        const [guestSide, remoteSide] = duplexPair();
        remoteSide.on('error', () => {});
        guestSockets.push(guestSide);
        return guestSide;
      },
    });
    const host = createTunnelHost(pair.client);
    try {
      const first = await host.open({ namespaceId: 'ns1' });
      first.on('error', () => {});
      const guestSocket = guestSockets[0]!;
      first.destroy(fault('EGRESS_BLOCKED', '宿主主动关闭'));
      await waitFor(() => guestSocket.destroyed);

      const second = await host.open({ namespaceId: 'ns1' });
      const secondError = new Promise<Error>(resolve => second.once('error', resolve));
      const guestSocket2 = guestSockets[1]!;
      guestSocket2.destroy(new Error('上游断开'));
      const err = await secondError;
      expect((err as Error & { code?: string }).code).toBe('EGRESS_BLOCKED');
      expect(err.message).toBe('Namespace 网关连接失败');
      expect(dialed).toBe(2);

      const refusedPair = transportPair();
      await refusedPair.open();
      const probe = await startTcpServer(() => {});
      const closedPort = probe.port;
      await probe.close();
      const stopRefused = serveNamespaceTunnel(refusedPair.server, {
        namespaces: { ns1: { host: '127.0.0.1', port: closedPort } },
      });
      const refusedHost = createTunnelHost(refusedPair.client);
      try {
        await expect(refusedHost.open({ namespaceId: 'ns1' })).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      } finally {
        refusedHost.close();
        stopRefused();
        refusedPair.close();
      }
    } finally {
      host.close();
      stop();
      pair.close();
      await sleep(10);
    }
  });

  it('背压：慢消费者下 Sent/可读缓存有界，恢复后数据完整', async () => {
    const TOTAL = 8 * 1024 * 1024;
    const CHUNK = Buffer.alloc(16 * 1024, 0x5a);
    let sent = 0;
    const server = await startTcpServer(socket => {
      let done = false;
      socket.once('close', () => { done = true; });
      const pump = () => {
        while (!done && sent < TOTAL) {
          const size = Math.min(CHUNK.length, TOTAL - sent);
          const ok = socket.write(size === CHUNK.length ? CHUNK : CHUNK.subarray(0, size));
          sent += size;
          if (!ok) { socket.once('drain', pump); return; }
        }
        if (sent >= TOTAL) socket.end();
      };
      pump();
    });
    const pair = transportPair();
    await pair.open();
    const stopGuest = serveNamespaceTunnel(pair.server, {
      namespaces: { ns1: { host: '127.0.0.1', port: server.port } },
    });
    const host = createTunnelHost(pair.client);
    try {
      const stream = await host.open({ namespaceId: 'ns1' });
      await waitFor(() => sent > 256 * 1024);
      await sleep(100);
      // 阈值注记：Link 单流窗口 64 KiB + 可读缓冲，未读时不应把 8 MiB 全部灌入。
      expect(stream.readableLength).toBeLessThanOrEqual(192 * 1024);
      expect(sent).toBeLessThan(4 * 1024 * 1024);
      const data = await collect(stream);
      expect(data.length).toBe(TOTAL);
      expect(data[0]).toBe(0x5a);
      expect(data[data.length - 1]).toBe(0x5a);
    } finally {
      host.close();
      stopGuest();
      pair.close();
      await server.close();
    }
  });

  it('并发流互不阻塞：一条流占满窗口时其它流仍能及时往返', async () => {
    const TOTAL = 2 * 1024 * 1024;
    const CHUNK = Buffer.alloc(16 * 1024, 0x61);
    const flood = await startTcpServer(socket => {
      let sent = 0;
      let stopped = false;
      socket.once('close', () => { stopped = true; });
      const pump = () => {
        while (!stopped && sent < TOTAL) {
          const ok = socket.write(CHUNK);
          sent += CHUNK.length;
          if (!ok) { socket.once('drain', pump); return; }
        }
      };
      pump();
    });
    const echo = await startTcpServer(socket => socket.pipe(socket));
    const pair = transportPair();
    await pair.open();
    const stopGuest = serveNamespaceTunnel(pair.server, {
      namespaces: {
        ns1: { host: '127.0.0.1', port: flood.port },
        ns2: { host: '127.0.0.1', port: echo.port },
      },
    });
    const host = createTunnelHost(pair.client);
    try {
      const stalled = await host.open({ namespaceId: 'ns1' });
      stalled.on('error', () => {});
      await waitFor(() => stalled.readableLength >= 32 * 1024);
      await sleep(50);

      const other = await host.open({ namespaceId: 'ns2' });
      const reply = new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        other.on('data', chunk => {
          chunks.push(chunk as Buffer);
          const all = Buffer.concat(chunks);
          if (all.length >= 4) resolve(all);
        });
        other.once('error', reject);
      });
      other.write('ping');
      const got = await Promise.race([
        reply,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('其它流被阻塞')), 2000)),
      ]);
      expect(got.subarray(0, 4).toString('utf8')).toBe('ping');
      other.destroy();
      stalled.destroy();
    } finally {
      host.close();
      stopGuest();
      pair.close();
      await flood.close();
      await echo.close();
    }
  });

  it('隧道关闭清理：host.close 终止活动流并解除监听，stopGuest 断开活动流并关闭上游', async () => {
    const server = await startTcpServer(socket => {
      socket.resume();
      socket.on('end', () => socket.end());
    });
    const env = await echoTunnel(server);
    try {
      const one = await env.host.open({ namespaceId: 'ns1' });
      const two = await env.host.open({ namespaceId: 'ns1' });
      await waitFor(() => server.connections() === 2);
      const err1 = nextError(one);
      const err2 = nextError(two);
      const stateEvents: unknown[] = [];
      env.host.onState(state => { stateEvents.push(state); });
      env.host.close();
      expect(env.host.state()).toEqual({ state: 'down', reason: '隧道已关闭' });
      expect(stateEvents).toEqual([env.host.state()]);
      env.host.close();
      expect((await err1 as Error & { code?: string }).code).toBe('CANCELLED');
      expect((await err2 as Error & { code?: string }).code).toBe('CANCELLED');
      expect(one.destroyed && two.destroyed).toBe(true);
      await waitFor(() => server.closed() === 2);
      await expect(env.host.open({ namespaceId: 'ns1' })).rejects.toMatchObject({ code: 'CANCELLED' });
      env.pair.close();
      await sleep(50);
      expect(stateEvents).toHaveLength(1);
    } finally {
      await env.close();
    }

    const server2 = await startTcpServer(socket => {
      socket.resume();
      socket.on('end', () => socket.end());
    });
    const pair2 = transportPair();
    await pair2.open();
    const stopGuest2 = serveNamespaceTunnel(pair2.server, {
      namespaces: { ns1: { host: '127.0.0.1', port: server2.port } },
    });
    const host2 = createTunnelHost(pair2.client);
    try {
      const active = await host2.open({ namespaceId: 'ns1' });
      await waitFor(() => server2.connections() === 1);
      const activeError = nextError(active);
      stopGuest2();
      expect((await activeError as Error & { code?: string }).code).toBe('CANCELLED');
      await waitFor(() => server2.closed() === 1);
      await expect(host2.open({ namespaceId: 'ns1' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    } finally {
      host2.close();
      stopGuest2();
      pair2.close();
      await server2.close();
    }

    const pair3 = transportPair();
    await pair3.open();
    let dialStarted!: () => void;
    const started = new Promise<void>(resolve => { dialStarted = resolve; });
    const stop3 = serveNamespaceTunnel(pair3.server, {
      namespaces: { ns1: { host: '127.0.0.1', port: 7890 } },
      dial: (_upstream, signal) => new Promise<Duplex>((_resolve, reject) => {
        dialStarted();
        signal.addEventListener('abort', () => reject(fault('CANCELLED', '取消拨号')), { once: true });
      }),
    });
    const host3 = createTunnelHost(pair3.client);
    try {
      const pending = host3.open({ namespaceId: 'ns1' });
      await started;
      host3.close();
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED', message: '隧道已关闭' });
      await expect(host3.open({ namespaceId: 'ns1' })).rejects.toMatchObject({ code: 'CANCELLED' });
    } finally {
      host3.close();
      stop3();
      pair3.close();
    }
  });
});
