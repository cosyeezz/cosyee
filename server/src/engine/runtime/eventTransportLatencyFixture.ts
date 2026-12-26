import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { setImmediate as drain } from 'node:timers/promises';
import { expect } from 'vitest';
import { WebSocketServer } from 'ws';
import { bindDriver } from '../../../../engine-host/host.ts';
import { transportPair } from '../../vm/testkit.ts';
import { EngineSocketBridge, type BridgeMsg } from '../consumers/bridge.js';
import { MainSessions } from '../consumers/main.js';
import type { DriverEvent, EngineAdapter, EngineDriver } from '../contract.js';
import { acceptWebSocket, createLink, MAX_FRAME_BYTES, webSocketConnector } from '../transport/index.ts';
import { fakeAdapter } from './fake-adapter.js';
import { connectSandbox } from './sandbox.js';
import { createHostTestRegistry } from './testing.js';

export const carriers = ['direct', 'duplex', 'websocket'] as const;
export type Carrier = typeof carriers[number];
type Cleanup = () => void | Promise<void>;

async function loopback(cleanups: Cleanup[]) {
  const path = '/' + randomUUID();
  const listener = new WebSocketServer({
    host: '127.0.0.1', port: 0, path, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES + 4,
  });
  cleanups.push(async () => {
    // 停止监听的回调可能先于最后一个 WebSocket 的 close。
    const closed = Array.from(listener.clients, socket => new Promise<void>(resolve => {
      socket.once('close', () => resolve());
      socket.terminate();
    }));
    closed.push(new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())));
    await Promise.all(closed);
    expect(listener.clients.size).toBe(0);
    expect(listener.address(), '回环监听未释放').toBeNull();
  });
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('回环监听地址错误');
  const server = createLink();
  listener.on('connection', ws => { void acceptWebSocket(server, ws, () => true); });
  const client = createLink({ connect: webSocketConnector(`ws://127.0.0.1:${address.port}${path}`) });
  cleanups.push(() => { client.close(); server.close(); });
  return { client, server, listener, port: address.port };
}

async function open(carrier: Carrier, root: string, cleanups: Cleanup[]) {
  const memory = carrier === 'duplex' ? transportPair() : undefined;
  if (memory) cleanups.push(memory.close);
  const ws = carrier === 'websocket' ? await loopback(cleanups) : undefined;
  const pair = memory ?? ws;
  const liveSessions = new Set<string>();
  let drivers = 0, disposals = 0;
  let unbind: (() => Promise<void>) | undefined;
  cleanups.push(() => {
    expect(liveSessions.size, carrier + ' 仍有驱动会话').toBe(0);
    expect(disposals, carrier + ' 驱动释放次数').toBe(drivers);
  });
  cleanups.push(() => unbind?.());

  // 三组只换驱动到宿主的承载。捕获真实 start 回调，prompt 完成开轮，采样期间保持同一热会话。
  let emit!: (event: DriverEvent) => void;
  const { adapter } = fakeAdapter();
  const controlled: EngineAdapter = { ...adapter, async createDriver(ctx) {
    const base = await adapter.createDriver(ctx);
    drivers++;
    const driver: EngineDriver = {
      ...base,
      async dispose() { await base.dispose(); disposals++; },
      async start(spec, forward) {
        const live = await base.start(spec, forward);
        liveSessions.add(spec.sessionId);
        return {
          ...live,
          async close(o) { await live.close(o); liveSessions.delete(spec.sessionId); },
          async prompt({ turnId, messages }) {
            emit = forward;
            forward({ kind: 'turn.start', data: {
              turnId, messageIds: messages.map(m => m.messageId), startedBy: 'message', startedAt: Date.now(),
            } });
          },
        };
      },
    };
    if (!pair) return driver;
    unbind = await bindDriver(pair.server, driver);
    pair.server.handle('driver.init', async () => {});
    pair.server.handle('driver.dispose', unbind);
    pair.server.handle('latency.flush', async () => true);
    const { ref } = (await adapter.accounts())[0];
    return (await connectSandbox(pair.client, ctx.host, ref, {
      kind: 'npm', package: 'test', version: '1', bin: 'test',
    }, { acquire: async () => ({ release() {} }) })).driver;
  } };

  const registry = createHostTestRegistry([controlled], { database: ':memory:', workRoot: root });
  cleanups.push(() => registry.dispose());
  const sessions = new MainSessions(registry);
  cleanups.push(() => sessions.dispose());
  const bridge = new EngineSocketBridge(sessions, { defaultType: adapter.type });
  cleanups.push(() => bridge.dispose());
  const options = { type: adapter.type, cwd: root, model: 'one' };
  const main = await sessions.open({ ...options, sessionId: 'latency-' + carrier });
  const { stream } = await registry.session(main.id);
  await main.send({ messageId: 'begin', content: [{ type: 'text', text: 'test' }] });
  // 同账号、同一 Link 上再启动一个空闲会话，防止只按最后一个句柄分发。
  const other = await sessions.open({ ...options, sessionId: 'quiet-' + carrier });
  const quiet = await registry.session(other.id);
  await quiet.warm();
  await drain();
  expect(drivers, '同账号应复用驱动').toBe(1);
  expect(main.state.turn?.messageIds).toEqual(['begin']);
  const quietSeq = quiet.stream.seq;
  const after = { epoch: stream.epoch, seq: stream.seq };
  const frames: { at: number; msg: BridgeMsg }[] = [];
  // safeSend 会吞客户端异常，热路径只打点、收帧。
  await bridge.handle({ send(msg) { frames.push({ at: performance.now(), msg }); } },
    { t: 'subscribe', sessionId: main.id, after: { ...after } });
  await drain();
  expect(frames).toHaveLength(0);

  async function flush() {
    // 同 Link 的回包排在已发事件后，再排空本地迭代器。即使末帧丢失也能按条数失败。
    if (pair) {
      await drain();
      await pair.client.call('latency.flush', null, { timeoutMs: 5000 });
    }
    await drain();
    expect(quiet.stream.seq, carrier + ' 串到同账号另一会话').toBe(quietSeq);
  }
  return { carrier, sessionId: main.id, stream, after, emit, frames, flush, ws, memory };
}

export type Arm = Awaited<ReturnType<typeof open>>;

export async function withTransports<T>(run: (arms: Record<Carrier, Arm>) => Promise<T>) {
  const root = process.env.COSYEE_HOME;
  if (!root || !basename(root).startsWith('cosyee-') || dirname(realpathSync(root)) !== realpathSync(tmpdir())) {
    throw new Error('传输测试需要临时目录内独立的 COSYEE_HOME');
  }
  const cleanups: Cleanup[] = [];
  try {
    const arms = {
      direct: await open('direct', root, cleanups),
      duplex: await open('duplex', root, cleanups),
      websocket: await open('websocket', root, cleanups),
    };
    const result = await run(arms);
    for (const arm of Object.values(arms)) {
      arm.emit({ kind: 'turn.end', data: { outcome: 'ok' } });
      await arm.flush();
      expect(arm.frames.map(f => f.msg), arm.carrier + ' 收尾不能夹杂迟到帧').toEqual([{
        t: 'status', status: 'idle', sessionId: arm.sessionId, epoch: arm.after.epoch, seq: arm.after.seq + 1,
      }]);
    }
    return result;
  } finally {
    const errors: unknown[] = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, '传输测试释放失败');
  }
}
