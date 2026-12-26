import { getEventListeners } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindDriver } from '../../../engine-host/host.ts';
import { drivers } from '../../../engine-host/drivers.ts';
import { FakeCli } from '../engine/adapters/acp/fake.ts';
import {
  fault, type DriverContext, type DriverEvent, type DriverProcess, type DriverSession, type DriverStart, type EngineDriver,
  type HostServices, type Link,
} from '../engine/contract.ts';
import { connectSandbox } from '../engine/runtime/sandbox.ts';
import { START_TIMEOUT_MS, StartAttempt } from '../engine/runtime/startAttempt.ts';
import { testSessionSpec } from '../engine/testing/specFixture.ts';
import { Decoder } from '../engine/transport/wire.ts';
import { memoryLink, transportPair } from './testkit.ts';

const ref = { machine: 'local', type: 'test', accountId: 'account' };
const install = { kind: 'npm', package: 'test', version: '1', bin: 'test' } as const;
async function unexpected(): Promise<never> { throw new Error('启动测试不应调用此方法'); }
const host: HostServices = { callTool: unexpected, api: unexpected, call: unexpected };
const exited: DriverEvent = { kind: 'exit', data: { reason: 'closed' } };
const event: DriverEvent = { kind: 'steer.consumed', data: { messageId: 'm' } };
function spec(sessionId: string): DriverStart {
  return {
    sessionId, account: { accountId: ref.accountId, home: '/fake', env: {} }, cwd: '/test',
    spec: testSessionSpec('claude', 'chat', { sessionId }),
    systemPrompt: '',
    resources: { revision: '', tools: {}, skills: [], mcp: [], cosyeeTools: [] },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function handle() {
  const close = vi.fn(async () => {}), interrupt = vi.fn(async () => {});
  const session: DriverSession = {
    native: null, close, interrupt, prompt: unexpected, configure: unexpected, reply: unexpected, inventory: unexpected,
  };
  return { close, interrupt, session };
}

function launcher() {
  const stopped = vi.fn();
  const spawn: DriverContext['spawn'] = (cmd, _args, o) => {
    const result = deferred<Awaited<DriverProcess['exited']>>();
    return {
      pid: 1, child: {} as DriverProcess['child'], exited: result.promise,
      async stop() { stopped(cmd, o?.signal?.aborted); result.resolve({ code: 0, signal: null }); },
    };
  };
  return { spawn, stopped };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

async function connect(client: Link) {
  return (await connectSandbox(client, host, ref, install, { acquire: async () => ({ release() {} }) })).driver;
}

// Link.call 只承诺返回 Promise。底层调用仍走真实 Link，外层允许在 abort 监听中直接拒绝。
function rejectStartOnAbort(real: Link): Link {
  return {
    get id() { return real.id; }, get state() { return real.state; },
    call<T>(method: string, params: unknown, options?: Parameters<Link['call']>[2]) {
      const rpc = real.call<T>(method, params, options), signal = options?.signal;
      if (method !== 'driver.start' || !signal) return rpc;
      return new Promise<T>((resolve, reject) => {
        const abort = () => reject(fault('CANCELLED', '已取消启动'));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        void rpc.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      });
    },
    handle: real.handle.bind(real), on: real.on.bind(real), emit: (name, data) => real.emit(name, data),
    openStream: real.openStream.bind(real), onStream: real.onStream.bind(real),
    onState: real.onState.bind(real), close: real.close.bind(real),
  };
}

async function pair(
  start: (...args: [...Parameters<EngineDriver['start']>, DriverContext['spawn']]) => Promise<DriverSession>,
  wrap?: (client: Link) => Link,
) {
  const transport = transportPair(), { client, server } = transport;
  const signals: AbortSignal[] = [];
  const register = server.handle.bind(server);
  server.handle = (name, fn) => register(name, (params, ctx) => {
    if (name === 'driver.start') signals.push(ctx.signal);
    return fn(params, ctx);
  });
  const dispose = vi.fn(async () => {}), release = vi.fn(async () => {});
  const { spawn, stopped } = launcher();
  const cleanup = await bindDriver(server, async (ctx: DriverContext): Promise<EngineDriver> => ({
    probe: unexpected, models: unexpected, inventory: unexpected,
    start: (s, emit) => start(s, emit, ctx.spawn), dispose, release,
  }), {
    machine: ref.machine, platform: 'linux', workDir: '/test', spawn, host, log() {}, fetch: unexpected,
  });
  const discard = vi.fn();
  const off = server.on('driver.discardStart', discard);
  cleanups.push(async () => { off(); transport.close(); await cleanup(); });
  server.handle('driver.init', async () => {});
  server.handle('driver.dispose', cleanup);
  server.handle('sync', async () => true);
  await transport.open();
  const driver = await connect(wrap ? wrap(client) : client);
  const call = vi.spyOn(client, 'call'), sent = vi.spyOn(client, 'emit');
  return { ...transport, driver, call, sent, discard, signals, cleanup, dispose, release, stopped, sync: () => client.call('sync', {}) };
}

function expectSingleDiscard(f: Awaited<ReturnType<typeof pair>>, id: string) {
  expect(f.discard).toHaveBeenCalledOnce();
  expect(f.discard.mock.calls).toStrictEqual([[{ id }]]);
  expect(f.sent.mock.calls).toStrictEqual([['driver.discardStart', { id }]]);
}

describe('虚拟机启动的双向 Link', () => {
  it('分支续接：Pi 客体驱动将来源交给进程，不泄露宿主中转标记', async () => {
    const fake = new FakeCli('pi');
    cleanups.push(async () => {
      expect(path.dirname(fake.root)).toBe(path.normalize(os.tmpdir()));
      expect(path.basename(fake.root)).toMatch(/^cosyee-/);
      fake.cleanup();
    });
    const driver = await drivers.pi({ ...fake.ctx, cli: { command: process.execPath, args: ['fake-pi'] } });
    try {
      const data = await fake.spec();
      for (const sessionId of ['A', 'B', 'A']) {
        const live = await driver.start({
          ...data, parent: { sessionId, taskId: 'task' },
          spec: testSessionSpec('pi', 'delegate', { sessionId: data.sessionId, parent: { sessionId, taskId: 'task' } }),
        }, vi.fn());
        try {
          expect(fake.child.env).toMatchObject({ COSYEE_SESSION_ID: sessionId, COSYEE_TASK_ID: 'task' });
          expect(fake.child.env).not.toHaveProperty('COSYEE_PI_PARENT_SESSION');
        } finally { await live.close(); }
      }
    } finally { await driver.dispose(); }
  });

  it('分支续接：跨 Link 原样透传显式来源，并透传 interrupt({ fastCancel })', async () => {
    const seen: DriverStart[] = [];
    const h = handle();
    const f = await pair(async s => { seen.push(s); return h.session; });
    const data: DriverStart = {
      ...spec('task-session'), parent: { sessionId: 'B', taskId: 'task' },
      spec: testSessionSpec('claude', 'delegate', { sessionId: 'task-session', parent: { sessionId: 'B', taskId: 'task' } }),
    };
    const live = await f.driver.start(data, vi.fn());
    await live.interrupt({ fastCancel: true });
    await live.close();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.parent).toEqual({ sessionId: 'B', taskId: 'task' });
    expect(seen[0]!.spec.origin.parent).toBe('B');
    expect(h.interrupt).toHaveBeenCalledWith({ fastCancel: true });
  });

  it('同账号两次启动只取消一条，信号走第三参，两端监听都回收', async () => {
    const late = deferred<DriverSession>(), one = handle(), two = handle();
    const f = await pair(async (s, send, spawn) => {
      await Promise.resolve();
      const child = spawn(s.sessionId, []);
      if (s.sessionId === 'b') {
        two.close.mockImplementation(() => child.stop());
        return two.session;
      }
      const session = await late.promise;
      send(event);
      return session;
    });
    const a = new StartAttempt(), b = new StartAttempt(), emit = vi.fn();
    const first = a.run(send => f.driver.start(spec('a'), send), emit).catch(e => e);
    const live = await b.run(send => f.driver.start(spec('b'), send), vi.fn());
    const starts = f.call.mock.calls.filter(([method]) => method === 'driver.start');
    expect(starts).toHaveLength(2);
    expect(starts[0][1]).toEqual({ id: expect.any(String), spec: spec('a') });
    const [localA, localB] = starts.map(([, , options]) => options?.signal);
    expect(localA).toBeInstanceOf(AbortSignal);
    expect(getEventListeners(localA!, 'abort')).toHaveLength(1);
    expect(getEventListeners(f.signals[0], 'abort')).toHaveLength(1);
    a.cancel();
    b.cancel();
    await expect(first).resolves.toMatchObject({ code: 'CANCELLED' });
    await f.sync();
    expect(f.signals.map(signal => signal.aborted)).toEqual([true, false]);
    for (const signal of [localA!, localB!, ...f.signals]) expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(f.stopped.mock.calls).toEqual([['a', true]]);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.dispose).not.toHaveBeenCalled();
    late.resolve(one.session);
    await f.sync();
    expect(one.close).toHaveBeenCalledOnce();
    expect(two.close).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    await live.interrupt();
    expect(two.interrupt).toHaveBeenCalledOnce();
    await live.close();
    expect(two.close).toHaveBeenCalledOnce();
  });

  it('已回包但宿主尚未收到时取消，按 UUID 只补偿关闭一次', async () => {
    const bound = deferred<void>(), live = handle();
    const f = await pair(async () => { bound.resolve(); return live.session; });
    const socket = f.sockets[0];
    socket.pause();
    const attempt = new StartAttempt();
    const result = attempt.run(send => f.driver.start(spec('late'), send), vi.fn());
    await bound.promise;
    await tick();
    expect(socket.readableLength).toBeGreaterThan(0);
    expect(getEventListeners(f.signals[0], 'abort')).toHaveLength(0);
    attempt.cancel();
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    socket.resume();
    await f.sync();
    expect(f.signals[0].aborted).toBe(false);
    expect(live.close).toHaveBeenCalledOnce();
    expect(f.call.mock.calls.map(([method]) => method)).toEqual(['driver.start', 'sync']);
    expectSingleDiscard(f, (f.call.mock.calls[0][1] as { id: string }).id);
  });

  it('普通 Promise 在 abort 监听中拒绝时，释放驱动前就回收已绑定的进程与句柄', async () => {
    const bound = deferred<void>(), target = handle(), other = handle();
    let handles = 0, processes = 0;
    const f = await pair(async (s, _send, spawn) => {
      if (s.sessionId === 'other') return other.session;
      const child = spawn('target', []);
      processes++;
      void child.exited.then(() => { processes--; });
      handles++;
      target.close.mockImplementation(async () => { await child.stop(); handles--; });
      bound.resolve();
      return target.session;
    }, rejectStartOnAbort);
    const active = await f.driver.start(spec('other'), vi.fn());
    const socket = f.sockets[0], attempt = new StartAttempt();
    socket.pause();
    const result = attempt.run(send => f.driver.start(spec('target'), send), vi.fn());
    await bound.promise;
    await tick();
    const [, params, options] = f.call.mock.calls.filter(c => c[0] === 'driver.start').at(-1)!;
    const { id } = params as { id: string };
    const rpc = f.call.mock.results[1].value;
    const signal = options!.signal!;
    expect(getEventListeners(signal, 'abort')).toHaveLength(2);
    expect(getEventListeners(f.signals[1], 'abort')).toHaveLength(0);
    expect([handles, processes]).toEqual([1, 1]);

    // 只解码取消前就已积压的字节，确认其中有成功 result，不能把 ACK 当成已绑定的证明。
    let buffered = socket.readableLength;
    expect(buffered).toBeGreaterThan(0);
    const decoder = new Decoder(), replies: unknown[] = [];
    const inspect = (chunk: Buffer) => {
      const part = chunk.subarray(0, buffered);
      buffered -= part.length;
      decoder.read(part, frame => {
        if (frame.t === 'result') replies.push(frame.data);
        return true;
      });
      if (!buffered) socket.off('data', inspect);
    };
    attempt.cancel();
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(rpc).rejects.toMatchObject({ code: 'CANCELLED' });
    socket.on('data', inspect);
    socket.resume();
    await f.sync();
    expect(replies).toEqual([expect.objectContaining({ native: null })]);
    expect(f.signals[1].aborted).toBe(false);
    for (const s of [attempt.signal, signal, f.signals[1]]) expect(getEventListeners(s, 'abort')).toHaveLength(0);
    expect(f.call.mock.calls.map(([method]) => method)).toEqual(['driver.start', 'driver.start', 'sync']);
    for (let i = 0; i < 20 && (handles || processes); i++) await delay(5);
    await active.interrupt();
    expect(other.interrupt).toHaveBeenCalledOnce();
    expect(other.close).not.toHaveBeenCalled();
    expect(f.dispose).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();

    const resources = () => ({
      close: target.close.mock.calls.length, stop: f.stopped.mock.calls.length, handles, processes,
    });
    const clean = { close: 1, stop: 1, handles: 0, processes: 0 };
    try {
      expect({ discard: f.discard.mock.calls.length, ...resources() }).toStrictEqual({ discard: 1, ...clean });
      expectSingleDiscard(f, id);
    } finally {
      await f.driver.dispose();
      expect(resources()).toStrictEqual(clean);
      expect(other.close).toHaveBeenCalledOnce();
      expect(f.dispose).toHaveBeenCalledOnce();
    }
  });

  it.each(['拒绝', '成功'])('%s result 已结算、宿主未交接时同 tick 取消，只补偿本次 UUID', async outcome => {
    const reply = deferred<DriverSession>(), target = handle(), other = handle();
    const f = await pair(async s => s.sessionId === 'other' ? other.session : reply.promise);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempt = new StartAttempt(), sibling = new StartAttempt();
    const result = attempt.run(send => f.driver.start(spec('target'), send), vi.fn());
    const active = await sibling.run(send => f.driver.start(spec('other'), send), vi.fn());
    sibling.cancel(); // 已交接，不能影响同账号另一条启动。
    const [[, params, options], [, otherParams, otherOptions]] = f.call.mock.calls;
    const { id } = params as { id: string };
    const local = options!.signal!;
    expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect((otherParams as { id: string }).id).not.toBe(id);
    expect(getEventListeners(local, 'abort')).toHaveLength(1);
    expect(getEventListeners(f.signals[0], 'abort')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(3); // 外层、宿主代理、客端各一个启动时限。
    expect(f.sent).not.toHaveBeenCalled();

    // 同账号的成功请求已返回，线上只剩 target 的结果。Link 先消费数据并移除 abort 监听，
    // 再从同一帧排入取消微任务，赶在 sandbox 的 .catch 或交接之前。
    const socket = f.sockets[0], decoder = new Decoder(), beforeCancel = vi.fn();
    const watch = (chunk: Buffer) => decoder.read(chunk, frame => {
      if (frame.t === 'result') {
        socket.off('data', watch);
        queueMicrotask(() => {
          beforeCancel({
            error: frame.error?.code, aborted: local.aborted,
            link: getEventListeners(local, 'abort').length, parent: getEventListeners(attempt.signal, 'abort').length,
          });
          attempt.cancel();
        });
      }
      return true;
    });
    socket.on('data', watch);
    const rejected = outcome === '拒绝';
    if (rejected) reply.reject(fault('ENGINE_UNAVAILABLE', '客端拒绝'));
    else reply.resolve(target.session);
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    await f.sync();
    expect(beforeCancel.mock.calls).toStrictEqual([[{
      error: rejected ? 'ENGINE_UNAVAILABLE' : undefined, aborted: false, link: 0, parent: 1,
    }]]);
    expect(local.aborted).toBe(true);
    expect(f.signals.map(signal => signal.aborted)).toEqual([false, false]);
    for (const signal of [attempt.signal, sibling.signal, local, otherOptions!.signal!, ...f.signals]) {
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(f.call.mock.calls.map(([method]) => method)).toEqual(['driver.start', 'driver.start', 'sync']);
    expect(f.stopped).not.toHaveBeenCalled();
    expect(target.close).toHaveBeenCalledTimes(rejected ? 0 : 1);
    expect(other.close).not.toHaveBeenCalled();
    expectSingleDiscard(f, id);
    await active.interrupt();
    expect(other.interrupt).toHaveBeenCalledOnce();
    await active.close();
    expect(other.close).toHaveBeenCalledOnce();
  });

  it.each(['拒绝', '成功'])('迟到的%s回包未遇到取消，保留原结果且不补偿', async outcome => {
    const reply = deferred<DriverSession>(), live = handle();
    const f = await pair(async () => reply.promise);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempt = new StartAttempt();
    const result = attempt.run(send => f.driver.start(spec('slow'), send), vi.fn());
    await f.sync();
    expect(vi.getTimerCount()).toBe(3);
    if (outcome === '拒绝') {
      reply.reject(fault('ENGINE_UNAVAILABLE', '客端拒绝'));
      await expect(result).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '客端拒绝' });
    } else {
      reply.resolve(live.session);
      const active = await result;
      attempt.cancel();
      expect(live.close).not.toHaveBeenCalled();
      await active.close();
    }
    await f.sync();
    expect(f.sent).not.toHaveBeenCalled();
    expect(f.discard).not.toHaveBeenCalled();
    expect(live.close).toHaveBeenCalledTimes(outcome === '成功' ? 1 : 0);
    expect(f.stopped).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const startCall = f.call.mock.calls.find(c => c[0] === 'driver.start')!;
    for (const signal of [attempt.signal, startCall[2]!.signal!, f.signals[0]]) {
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    }
  });

  it('结果在途时断线超过 30 秒，重连后仍能回收未交接的句柄', async () => {
    const bound = deferred<void>(), live = handle();
    const f = await pair(async () => { bound.resolve(); return live.session; });
    f.sockets[0].pause();
    const result = f.driver.start(spec('undelivered'), vi.fn()).then(() => 'started', e => e.code);
    await bound.promise;
    const [, params, options] = f.call.mock.calls.find(c => c[0] === 'driver.start')!;
    await tick();
    expect(f.sockets[0].readableLength).toBeGreaterThan(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const offline = vi.spyOn(f.server, 'accept').mockImplementation(io => { io.destroy(); });
    f.sockets[0].destroy();
    await tick();
    expect({
      result: await Promise.race([result, tick('pending')]), aborted: options!.signal!.aborted,
    }).toStrictEqual({ result: 'TRANSPORT_LOST', aborted: true });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(f.client.state).toBe('reconnecting');
    expect(f.discard).not.toHaveBeenCalled();
    // 客端已收补偿、尚未发 ACK 时再断一次，下一次握手应确认已收序号。
    const attempts = f.sockets.length;
    f.discard.mockImplementationOnce(() => { f.sockets.at(-1)!.destroy(); });
    offline.mockRestore();
    await vi.advanceTimersByTimeAsync(6000);
    await tick();
    expect(f.client.state).toBe('open');
    expect(f.sockets.length).toBeGreaterThanOrEqual(attempts + 2);
    await f.sync();
    expectSingleDiscard(f, (params as { id: string }).id);
    expect(live.close).toHaveBeenCalledOnce();
    expect(getEventListeners(options!.signal!, 'abort')).toHaveLength(0);
  });

  it('相同 id 在途和已绑定都拒绝覆盖，取消后重用不收旧事件或旧退出', async () => {
    const late = deferred<DriverSession>(), old = handle(), next = handle(), events = vi.fn();
    let count = 0;
    const f = await pair(async (_s, emit) => {
      if (++count > 1) return next.session;
      const result = await late.promise;
      emit(event);
      emit(exited);
      return result;
    });
    f.client.on('driver.event', events);
    const params = { id: 'same', spec: spec('one') }, controller = new AbortController();
    const pending = f.client.call('driver.start', params, { signal: controller.signal }).catch(e => e);
    await expect(f.client.call('driver.start', params)).rejects.toMatchObject({ code: 'CONFLICT' });
    controller.abort();
    await expect(pending).resolves.toMatchObject({ code: 'CANCELLED' });
    await f.sync();
    await f.client.call('driver.start', params);
    await expect(f.client.call('driver.start', params)).rejects.toMatchObject({ code: 'CONFLICT' });
    late.resolve(old.session);
    await f.sync();
    expect(count).toBe(2);
    expect(old.close).toHaveBeenCalledOnce();
    expect(events).not.toHaveBeenCalled();
    await f.client.call('session.interrupt', { id: 'same', args: [] });
    expect(next.interrupt).toHaveBeenCalledOnce();
  });

  it('旧会话退出后同 id 再启动，旧回调及未完成 close 不删除新绑定', async () => {
    const old = handle(), next = handle(), closed = deferred<void>(), events = vi.fn();
    old.close.mockImplementation(() => closed.promise);
    let finish!: (e: DriverEvent) => void;
    const f = await pair(async (s, emit) => {
      if (s.sessionId === 'old') { finish = emit; return old.session; }
      return next.session;
    });
    f.client.on('driver.event', events);
    const id = 'reuse';
    await f.client.call('driver.start', { id, spec: spec('old') });
    const closing = f.client.call('session.close', { id, args: [] });
    await f.sync();
    const outcome = (rpc: Promise<unknown>) => rpc.then(() => 'ok', e => e.code);
    try {
      finish(exited);
      const restart = await outcome(f.client.call('driver.start', { id, spec: spec('new') }));
      expect(restart, '退出应立即释放旧 id').toBe('ok');
      finish(event);
      finish(exited);
    } finally {
      closed.resolve();
      await closing;
    }
    expect(events).toHaveBeenCalledOnce();
    const interrupt = await outcome(f.client.call('session.interrupt', { id, args: [] }));
    expect(interrupt, '旧 close 完成后新绑定仍应可用').toBe('ok');
    expect(next.interrupt).toHaveBeenCalledOnce();
  });

  it('启动中退出，错误传给调用方，不留下句柄', async () => {
    const live = handle(), events = vi.fn();
    const f = await pair(async (_s, emit) => {
      emit({ kind: 'exit', data: { reason: 'crashed', error: fault('ENGINE_UNAVAILABLE', '启动失败').error } });
      return live.session;
    });
    await expect(f.driver.start(spec('early'), events)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '启动失败' });
    await f.sync();
    expect(live.close).toHaveBeenCalledOnce();
    expect(events).toHaveBeenCalledOnce();
  });

  it('读取启动结果失败，进程和句柄都回收，清理失败单独上报', async () => {
    const live = handle(), logs = vi.fn();
    live.close.mockRejectedValue(new Error('close failed'));
    Object.defineProperty(live.session, 'native', { get() { throw fault('ENGINE_UNAVAILABLE', '无法读取启动结果'); } });
    const f = await pair(async (_s, _emit, spawn) => { spawn('bad', []); return live.session; });
    f.client.on('driver.log', logs);
    await expect(f.driver.start(spec('bad'), vi.fn())).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '无法读取启动结果' });
    await f.sync();
    expect(f.stopped.mock.calls).toEqual([['bad', true]]);
    expect(live.close).toHaveBeenCalledOnce();
    expect(logs).toHaveBeenCalledWith({ level: 'error', message: '启动失败后清理引擎资源失败' });
    expect(getEventListeners(f.signals[0], 'abort')).toHaveLength(0);
  });

  it('用户关闭与释放同时到达，只关闭已交接句柄一次', async () => {
    const live = handle(), done = deferred<void>();
    live.close.mockImplementation(() => done.promise);
    const f = await pair(async () => live.session);
    const active = await f.driver.start(spec('closing'), vi.fn());
    const closing = active.close();
    await f.sync();
    const disposing = f.driver.dispose();
    await f.sync();
    done.resolve();
    await Promise.all([closing, disposing]);
    expect(live.close).toHaveBeenCalledOnce();
    expect(f.dispose).toHaveBeenCalledOnce();
    await expect(f.driver.start(spec('later'), vi.fn())).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  });

  it('超时后对端也停止，迟到拒绝不影响后续调用', async () => {
    const late = deferred<DriverSession>();
    const f = await pair(async (_s, _send, spawn) => { spawn('timeout', []); return late.promise; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = f.driver.start(spec('timeout'), vi.fn()).catch(e => e);
    await f.sync();
    await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);
    await f.sync();
    expect(f.stopped.mock.calls).toEqual([['timeout', true]]);
    await expect(result).resolves.toMatchObject({ code: 'TIMEOUT' });
    late.reject(new Error('late failure'));
    await expect(f.sync()).resolves.toBe(true);
  });

  it('未经过宿主代理的请求断线时由客端独立取消', async () => {
    const f = await pair(async (_s, _emit, spawn) => {
      spawn('raw', []);
      return new Promise<DriverSession>(() => {});
    });
    const result = f.client.call('driver.start', { id: 'raw', spec: spec('raw') }).catch(e => e);
    await f.sync();
    f.sockets[0].destroy();
    await tick();
    await f.sync();
    expect(f.stopped.mock.calls).toEqual([['raw', true]]);
    await expect(Promise.race([result, tick('pending')])).resolves.toMatchObject({ code: 'TRANSPORT_LOST' });
  });

  it.each(['重连', '断链', '宿主 dispose', '客端 dispose'])('%s 立即回收未完成启动，监听解除，迟到会话仍关闭', async mode => {
    const late = deferred<DriverSession>(), old = handle(), live = handle();
    const f = await pair(async (s, _send, spawn) => {
      if (s.sessionId === 'live') return live.session;
      spawn('pending', []);
      return late.promise;
    });
    const emit = vi.fn(), active = await f.driver.start(spec('live'), emit);
    const result = f.driver.start(spec('pending'), vi.fn()).catch(e => e);
    await f.sync();
    const signal = f.signals[1];
    if (mode === '重连') {
      f.sockets[0].destroy();
      await tick();
      await f.sync();
      expect(live.close).not.toHaveBeenCalled();
      await active.interrupt();
      expect(live.interrupt).toHaveBeenCalledOnce();
    } else if (mode === '断链') {
      const closed = deferred<void>();
      f.server.onState(s => { if (s === 'closed') closed.resolve(); });
      f.client.close();
      await closed.promise;
      expect(emit).toHaveBeenCalledOnce();
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'exit' }));
    } else {
      if (mode === '宿主 dispose') await f.driver.dispose();
      else await f.cleanup();
      expect(f.dispose).toHaveBeenCalledOnce();
      expect(live.close).toHaveBeenCalledOnce();
      await f.sync();
    }
    expect(f.stopped.mock.calls).toEqual([['pending', true]]);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    const code = mode.includes('dispose') ? 'CANCELLED' : 'TRANSPORT_LOST';
    await expect(Promise.race([result, tick('pending')])).resolves.toMatchObject({ code });
    const [, params, options] = f.call.mock.calls.filter(c => c[0] === 'driver.start').at(-1)!;
    expect(getEventListeners(options!.signal!, 'abort')).toHaveLength(0);
    if (mode === '重连') expectSingleDiscard(f, (params as { id: string }).id);
    else {
      expect(f.sent).not.toHaveBeenCalled();
      expect(f.discard).not.toHaveBeenCalled();
    }
    late.resolve(old.session);
    await tick();
    expect(old.close).toHaveBeenCalledOnce();
  });

  it('拒绝把信号或函数放进启动参数，不发出 RPC', async () => {
    const f = await pair(async () => handle().session);
    for (const [value, message] of [
      [() => {}, '驱动启动参数不能包含函数'],
      [new AbortController().signal, '驱动启动参数不能包含取消信号'],
    ] as const) {
      const invalid = { ...spec('invalid'), options: { value } };
      await expect(f.driver.start(invalid, vi.fn())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message });
    }
    expect(f.call).not.toHaveBeenCalled();
  });

  it('宿主释放不等待忽略取消且不返回的 RPC', async () => {
    const { a, b } = memoryLink();
    cleanups.push(async () => { a.close(); });
    b.handle('driver.init', async () => {});
    b.handle('driver.dispose', async () => {});
    b.handle('driver.start', () => new Promise(() => {}));
    const driver = await connect(a);
    const result = driver.start(spec('hang'), vi.fn()).catch(e => e);
    await driver.dispose();
    await expect(Promise.race([result, tick('pending')])).resolves.toMatchObject({ code: 'CANCELLED' });
  });

  it('忽略 signal 的 RPC 迟到也不重复关闭或转发事件', async () => {
    const { a, b } = memoryLink(), late = deferred<{ native: null }>(), close = vi.fn(async () => {});
    cleanups.push(async () => { a.close(); });
    b.handle('driver.init', async () => {});
    let id!: string;
    b.handle('driver.start', async raw => { id = (raw as { id: string }).id; return late.promise; });
    b.on('driver.discardStart', close);
    const driver = await connect(a), attempt = new StartAttempt(), emit = vi.fn();
    const result = attempt.run(send => driver.start(spec('one'), send), emit).catch(e => e);
    await tick();
    attempt.cancel();
    await expect(Promise.race([result, tick('pending')])).resolves.toMatchObject({ code: 'CANCELLED' });
    expect(close).toHaveBeenCalledOnce();
    b.emit('driver.event', { id, event });
    late.resolve({ native: null });
    await tick();
    expect(close).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
  });
});
