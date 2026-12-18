import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { memoryLink } from '../../vm/testkit.ts';
import { serveNamespaceTunnel } from '../../../../engine-host/egress-guest.ts';
import { createTunnelHost, readExact } from './index.js';
import { startTcpServer } from './testSupport.js';

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

function summary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    avg: sorted.reduce((sum, value) => sum + value, 0) / (sorted.length || 1),
  };
}

describe('Namespace 代理入口性能记录（无硬门槛）', () => {
  it('memoryLink 单流 16 MiB 吞吐与 100 并发流 RTT（对比 localhost 直连 echo）', async () => {
    const echo = await startTcpServer(socket => socket.pipe(socket));
    const links = memoryLink();
    const stopGuest = serveNamespaceTunnel(links.b, {
      namespaces: { ns1: { host: '127.0.0.1', port: echo.port } },
    });
    const host = createTunnelHost(links.a);
    try {
      // 单流吞吐：writer 按 write()/drain 背压写，reader 计入 16 MiB 回显并等到 end。
      const stream = await host.open({ namespaceId: 'ns1' });
      const TOTAL = 16 * 1024 * 1024;
      const CHUNK = Buffer.alloc(64 * 1024, 0x5a);
      let received = 0;
      let ended = false;
      const receivedAll = new Promise<void>((resolve, reject) => {
        stream.on('data', chunk => {
          received += (chunk as Buffer).length;
          if (received > TOTAL) reject(new Error('回显字节超过预期'));
          else if (received === TOTAL && ended) resolve();
        });
        stream.once('end', () => {
          ended = true;
          if (received === TOTAL) resolve();
          else reject(new Error(`回显不足：${received}`));
        });
        stream.once('error', reject);
      });
      const started = performance.now();
      let sent = 0;
      const writtenAll = new Promise<void>((resolve, reject) => {
        const pump = () => {
          try {
            while (sent < TOTAL) {
              const size = Math.min(CHUNK.length, TOTAL - sent);
              const ok = stream.write(size === CHUNK.length ? CHUNK : CHUNK.subarray(0, size));
              sent += size;
              if (!ok) {
                stream.once('drain', pump);
                return;
              }
            }
            stream.end();
            resolve();
          } catch (err) { reject(err); }
        };
        pump();
      });
      await Promise.all([writtenAll, receivedAll]);
      const elapsedMs = performance.now() - started;
      const MiB = TOTAL / (1024 * 1024);
      const throughput = MiB / (elapsedMs / 1000);
      stream.destroy();
      console.log(
        `[perf][throughput] memoryLink echo 16 MiB (chunk=64 KiB, write/drain 背压): ` +
        `${elapsedMs.toFixed(1)} ms, ${throughput.toFixed(1)} MiB/s`,
      );

      // 100 并发流单次 64B 往返：每流 5 轮，共 500 样本；与 100 条 localhost TCP 直连 echo 对比。
      const CONCURRENCY = 100;
      const ROUNDS = 5;
      const PAYLOAD = Buffer.alloc(64, 0x33);
      const tunnelStreams = await Promise.all(Array.from({ length: CONCURRENCY }, () =>
        host.open({ namespaceId: 'ns1' })));
      const directSockets: Socket[] = [];
      for (let i = 0; i < CONCURRENCY; i++) {
        const socket = connect({ host: '127.0.0.1', port: echo.port, allowHalfOpen: true });
        socket.on('error', () => {});
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', resolve);
          socket.once('error', reject);
        });
        directSockets.push(socket);
      }
      const roundTrip = async (target: Duplex) => {
        const start = performance.now();
        target.write(PAYLOAD);
        const got = await readExact(target, PAYLOAD.length);
        if (got.length !== PAYLOAD.length) throw new Error('回显长度不符');
        return performance.now() - start;
      };
      const tunnelSamples: number[] = [];
      const directSamples: number[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const [tunnelRound, directRound] = await Promise.all([
          Promise.all(tunnelStreams.map(stream => roundTrip(stream))),
          Promise.all(directSockets.map(socket => roundTrip(socket))),
        ]);
        tunnelSamples.push(...tunnelRound);
        directSamples.push(...directRound);
      }
      const tunnelStats = summary(tunnelSamples);
      const directStats = summary(directSamples);
      console.log(
        `[perf][rtt] samples=${tunnelSamples.length} each, concurrency=${CONCURRENCY}, rounds=${ROUNDS}, ` +
        `payload=64B, memoryLink + real localhost echo: ` +
        `tunnel p50=${tunnelStats.p50.toFixed(3)}ms p95=${tunnelStats.p95.toFixed(3)}ms ` +
        `direct p50=${directStats.p50.toFixed(3)}ms p95=${directStats.p95.toFixed(3)}ms ` +
        `extra p50=${(tunnelStats.p50 - directStats.p50).toFixed(3)}ms ` +
        `p95=${(tunnelStats.p95 - directStats.p95).toFixed(3)}ms`,
      );
      expect(tunnelSamples.length).toBe(CONCURRENCY * ROUNDS);
      expect(directSamples.length).toBe(CONCURRENCY * ROUNDS);
      for (const stream of tunnelStreams) stream.destroy();
      for (const socket of directSockets) socket.destroy();
    } finally {
      host.close();
      stopGuest();
      links.a.close();
      await echo.close();
    }
  });
});
