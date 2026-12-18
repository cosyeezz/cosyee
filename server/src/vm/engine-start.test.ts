import { getEventListeners } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindDriver } from '../../../engine-host/host.ts';
import {
  fault, type DriverContext, type DriverEvent, type DriverProcess, type DriverSession, type DriverStart, type EngineDriver,
  type HostServices, type Link,
} from '../engine/contract.ts';
import { connectSandbox } from '../engine/runtime/sandbox.ts';
import { START_TIMEOUT_MS, StartAttempt } from '../engine/runtime/startAttempt.ts';
import { memoryLink, transportPair } from './testkit.ts';

const ref = { machine: 'local', type: 'test', accountId: 'account' };
const install = { kind: 'npm', package: 'test', version: '1', bin: 'test' } as const;
async function unexpected(): Promise<never> { throw new Error('启动测试不应调用此方法'); }
const host: HostServices = { callTool: unexpected, api: unexpected, call: unexpected };
const exited: DriverEvent = { kind: 'exit', data: { reason: 'closed' } };
const event: DriverEvent = { kind: 'steer.consumed', data: { messageId: 'm' } };
function spec(sessionId: string): DriverStart {
  return {
    sessionId, account: { accountId: ref.accountId, home: '/fake', env: {} }, cwd: '/test', kind: 'chat',
    systemPrompt: '', ephemeral: false, unattended: false,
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
  return (await connectSandbox(client, host, ref, install)).driver;
}

async function pair(start: (...args: [...Parameters<EngineDriver['start']>, DriverContext['spawn']]) => Promise<DriverSession>) {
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
  cleanups.push(async () => { transport.close(); await cleanup(); });
  server.handle('driver.init', async () => {});
  server.handle('driver.dispose', cleanup);
  server.handle('sync', async () => true);
  await transport.open();
  const driver = await connect(client);
  const call = vi.spyOn(client, 'call');
  return { ...transport, driver, call, signals, cleanup, dispose, release, stopped, sync: () => client.call('sync', {}) };
}

describe('虚拟机启动的双向 Link', () => {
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
    const discard = vi.fn();
    f.server.on('driver.discardStart', discard);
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
    expect(discard).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledWith({ id: (f.call.mock.calls[0][1] as { id: string }).id });
  });

  it('结果在途时断线超过 30 秒，重连后仍能回收未交接的句柄', async () => {
    const bound = deferred<void>(), live = handle();
    const f = await pair(async () => { bound.resolve(); return live.session; });
    f.sockets[0].pause();
    const result = f.driver.start(spec('undelivered'), vi.fn()).catch(e => e);
    await bound.promise;
    await tick();
    expect(f.sockets[0].readableLength).toBeGreaterThan(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const offline = vi.spyOn(f.server, 'accept').mockImplementation(io => { io.destroy(); });
    f.sockets[0].destroy();
    await tick();
    await expect(result).resolves.toMatchObject({ code: 'TRANSPORT_LOST' });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(f.client.state).toBe('reconnecting');
    offline.mockRestore();
    await vi.advanceTimersByTimeAsync(6000);
    await tick();
    expect(f.client.state).toBe('open');
    await f.sync();
    expect(live.close).toHaveBeenCalledOnce();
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
    finish(exited);
    await f.client.call('driver.start', { id, spec: spec('new') });
    finish(event);
    finish(exited);
    closed.resolve();
    await closing;
    expect(events).toHaveBeenCalledOnce();
    await f.client.call('session.interrupt', { id, args: [] });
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
