import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { Duplex, PassThrough, type Readable } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { start as startHost } from '../../../engine-host/host.ts';
import { childEnvironment, processes } from '../../../engine-host/process.ts';
import { FakeCli } from '../engine/adapters/acp/fake.js';
import type { DriverContext, DriverProcess, EngineDriver, Link } from '../engine/contract.ts';
import { sandboxSpawn } from './client.ts';
import { memoryLink, transportPair } from './testkit.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

// Inspect settled state at an explicit event-loop or fake-clock boundary.
// A missed cancellation or deadline must fail an assertion, not time out.
function observe<T>(promise: Promise<T>) {
  const result: { value?: T; error?: Error; settled: boolean } = { settled: false };
  void promise.then(value => { result.value = value; result.settled = true; },
    error => { result.error = error; result.settled = true; });
  return result;
}

function fakeChild(pid?: number) {
  const child = Object.assign(new EventEmitter(), {
    pid, unref: vi.fn(), stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const exit = (code: number | null = 0, signal: NodeJS.Signals | null = null) => {
    child.emit('exit', code, signal);
  };
  const close = (code = 0) => {
    child.stdin.destroy();
    child.stdout.end();
    child.stderr.end();
    child.emit('close', code, null);
  };
  return { child, exit, close };
}

function fixture(link: Link, start?: Parameters<typeof processes>[2]) {
  const spawned: ReturnType<typeof fakeChild>[] = [];
  const spawn = vi.fn((_cmd: string, _args: readonly string[], _options: SpawnOptionsWithoutStdio) => {
    const proc = fakeChild(4200 + spawned.length);
    spawned.push(proc);
    return proc.child as unknown as ChildProcessWithoutNullStreams;
  });
  const kill = vi.fn((_group: number, _signal: NodeJS.Signals) => {});
  const host = processes(link, { spawn, kill }, start);
  return { host, spawned, spawn, kill };
}

function rpc(base?: Parameters<typeof processes>[2]) {
  const { a: client, b: server } = memoryLink();
  const streams: Duplex[] = [];
  const open = vi.fn(async (name: string): Promise<Duplex> => new Duplex({
    read() { if (!name.endsWith('.stdin')) this.push(null); },
    write(_chunk, _encoding, done) { done(); },
  }));
  server.openStream = async name => {
    const stream = await open(name);
    streams.push(stream);
    return stream;
  };
  const emit = vi.spyOn(server, 'emit');
  const start = (id: string, signal?: AbortSignal) => client.call('vm.spawn',
    { id, command: 'fake', args: [], unset: [] }, { signal });
  const stop = (id: string, graceMs?: number) => client.call('vm.stop', { id, graceMs });
  return { ...fixture(server, base), client, server, start, stop, emit, streams, open };
}

function fakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('vm.spawn 准备与封闭', () => {
  it('预取消、非法 id 和未支持的挂载均在开流和直启之前拒绝', async () => {
    const f = rpc();
    const signal = AbortSignal.abort();
    await expect(f.start('a', signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(f.start('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(f.client.call('vm.spawn', { id: 1, unset: [] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(f.client.call('vm.spawn', { id: 'a', options: { mounts: [{}] }, unset: [] }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(() => f.host.start('fake', [], { signal })).toThrow(expect.objectContaining({ code: 'CANCELLED' }));
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    await f.host.stop();
  });

  it('流就绪到 spawn 之间的同步 stop 仍可取消', async () => {
    const f = rpc();
    f.open.mockResolvedValueOnce(new Duplex({
      read() {},
      final(done) { void f.stop('a'); done(); },
    }));
    await expect(f.start('a')).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.streams.every(s => s.destroyed)).toBe(true);
    await f.host.stop();
  });

  it('链路封闭立即覆盖直启进程，异常注销不影响其他清理', async () => {
    const { a, b } = memoryLink();
    const removed: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handle = b.handle.bind(b);
    b.handle = (name, handler) => {
      const off = handle(name, handler);
      return () => {
        removed.push(name);
        off();
        if (name === 'vm.spawn') throw new Error('off failed');
      };
    };
    const f = fixture(b);
    const ctrl = new AbortController();
    f.host.start('fake', [], { signal: ctrl.signal });
    a.close();
    await turn();
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGTERM']]);
    f.spawned[0].exit();
    f.spawned[0].close();
    await turn();
    expect(removed.sort()).toEqual(['vm.fetch', 'vm.spawn', 'vm.stop']);
    expect(getEventListeners(ctrl.signal, 'abort')).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('清理失败'));
    await f.host.stop();
  });

  it('第一次开流即能取消，迟到的流不能污染复用的 id', async () => {
    const f = rpc();
    const late = deferred<Duplex>();
    f.open.mockImplementationOnce(async () => {
      await f.stop('a');
      return new PassThrough();
    }).mockReturnValueOnce(late.promise);
    const first = observe(f.start('a'));
    await turn();
    expect(first.error).toMatchObject({ code: 'CANCELLED' });
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.streams.map(s => s.destroyed)).toEqual([true, true]);

    await f.start('a');
    const stale = new PassThrough();
    late.resolve(stale);
    await turn();
    expect(stale.destroyed).toBe(true);
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.streams.slice(2, 5).every(s => !s.destroyed)).toBe(true);
    const stopping = f.stop('a');
    await turn();
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGTERM']]);
    f.spawned[0].exit(3);
    f.spawned[0].close();
    await stopping;
    expect(f.emit.mock.calls).toEqual([['vm.exit.a', { code: 3, signal: null }]]);
    await f.host.stop();
  });

  it('准备中、运行中和排空中均拒绝重复 id，开齐之前不启动', async () => {
    const f = rpc();
    const gate = deferred<Duplex>();
    f.open.mockReturnValueOnce(gate.promise);
    const first = f.start('a');
    await turn();
    expect(f.spawn).not.toHaveBeenCalled();
    await expect(f.start('a')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.open).toHaveBeenCalledTimes(3);
    gate.resolve(new PassThrough());
    await first;
    expect(f.spawn.mock.calls[0][2].detached).toBe(true);
    await expect(f.start('a')).rejects.toMatchObject({ code: 'CONFLICT' });
    f.spawned[0].exit();
    await expect(f.start('a')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.spawn).toHaveBeenCalledTimes(1);
    f.spawned[0].close();
    await turn();
    await f.host.stop();
  });

  it.each(['abort', 'shutdown', 'disconnect'])('%s 不等未决开流，回收已到和晚到的流', async mode => {
    const f = rpc();
    const ctrl = new AbortController();
    const slow = deferred<Duplex>();
    f.open.mockReturnValueOnce(slow.promise);
    const pending = observe(f.start('a', ctrl.signal));
    await turn();
    if (mode === 'abort') ctrl.abort();
    if (mode === 'shutdown') {
      const closing = f.host.stop();
      expect(f.host.stop()).toBe(closing);
      expect(() => f.host.start('fake', [])).toThrow(expect.objectContaining({ code: 'CANCELLED' }));
    }
    if (mode === 'disconnect') f.client.close();
    await turn();
    expect(pending.error).toMatchObject({ code: 'CANCELLED' });
    expect(f.streams.map(s => s.destroyed)).toEqual([true, true]);
    const stream = new PassThrough();
    slow.resolve(stream);
    await turn();
    expect(stream.destroyed).toBe(true);
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.emit).not.toHaveBeenCalled();
    await f.host.stop();
    expect(() => f.host.start('fake', [])).toThrow();
    await expect(f.start('late')).rejects.toThrow();
    expect(f.open).toHaveBeenCalledTimes(3);
  });

  it.each(['reject', 'close', 'error'])('开流期间 %s 也清空占位和迟到流', async mode => {
    const f = rpc();
    const late = deferred<Duplex>();
    f.open.mockReturnValueOnce(late.promise);
    if (mode === 'reject') f.open.mockRejectedValueOnce(new Error('open failed'));
    const first = observe(f.start('a'));
    await turn();
    if (mode === 'close') f.streams[0].destroy();
    if (mode === 'error') f.streams[0].destroy(new Error('stream failed'));
    await turn();
    expect(first.error).toBeInstanceOf(Error);
    expect(f.streams.every(s => s.destroyed)).toBe(true);
    const stream = new PassThrough();
    late.resolve(stream);
    await turn();
    expect(stream.destroyed).toBe(true);
    expect(f.spawn).not.toHaveBeenCalled();
    f.spawn.mockImplementationOnce(() => { throw new Error('spawn failed'); });
    await expect(f.start('a')).rejects.toThrow('spawn failed');
    expect(f.streams.every(s => s.destroyed)).toBe(true);
    expect(f.emit).not.toHaveBeenCalled();
    await f.host.stop();
  });
});

describe('子进程退出与组信号', () => {
  it('父先退孙持管道，立即清同组，双路排空前不发退出或重发信号', async () => {
    const f = rpc();
    await f.start('a');
    const { child, exit, close } = f.spawned[0];
    exit(17);
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGKILL']]);
    child.stdout.end('last');
    await turn();
    expect(f.emit).not.toHaveBeenCalled();
    expect(f.streams[0].destroyed).toBe(true);
    child.stderr.end('tail');
    await turn();
    expect(f.emit.mock.calls).toEqual([['vm.exit.a', { code: 17, signal: null }]]);
    close(99);
    await f.stop('a');
    await f.host.stop();
    expect(f.kill).toHaveBeenCalledTimes(1);
    expect(f.emit).toHaveBeenCalledTimes(1);
    expect(child.eventNames()).toEqual([]);
  });

  it('多个任务各自停止，关停也覆盖直启进程和准备中的请求', async () => {
    fakeClock();
    const f = rpc();
    const direct = f.host.start('fake', []);
    await f.start('a');
    await f.start('b');
    f.open.mockReturnValueOnce(deferred<Duplex>().promise);
    const pending = observe(f.start('c'));
    const a = observe(f.stop('a', 10));
    const again = observe(f.stop('a', 0));
    await turn();
    expect(f.kill.mock.calls).toEqual([[-4201, 'SIGTERM']]);
    await vi.advanceTimersByTimeAsync(9);
    expect(f.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.kill.mock.calls[1]).toEqual([-4201, 'SIGKILL']);
    expect(a.settled || again.settled).toBe(false);
    f.spawned[1].exit(null, 'SIGKILL');
    f.spawned[1].close();
    await turn();
    expect([a, again]).toEqual([{ settled: true }, { settled: true }]);
    expect(f.emit.mock.calls).toEqual([['vm.exit.a', { code: null, signal: 'SIGKILL' }]]);
    expect(vi.getTimerCount()).toBe(0);

    const shutting = observe(f.host.stop());
    await turn();
    const overlapping = observe(f.stop('b'));
    await turn();
    expect(overlapping.settled).toBe(false);
    expect(pending.error).toMatchObject({ code: 'CANCELLED' });
    expect(f.kill.mock.calls.slice(2)).toEqual([[-4200, 'SIGTERM'], [-4202, 'SIGTERM']]);
    expect(shutting.settled).toBe(false);
    for (const proc of [f.spawned[0], f.spawned[2]]) { proc.exit(); proc.close(); }
    await turn();
    expect(shutting).toEqual({ settled: true });
    expect(overlapping).toEqual({ settled: true });
    expect(f.kill.mock.calls.slice(4)).toEqual([[-4200, 'SIGKILL'], [-4202, 'SIGKILL']]);
    expect(f.emit.mock.calls[1][0]).toBe('vm.exit.b');
    await direct.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abort、重入 stop 和自然退出共用收尾，撤销定时器和监听', async () => {
    fakeClock();
    const f = rpc();
    const ctrl = new AbortController();
    const task = f.host.start('fake', [], { signal: ctrl.signal });
    const proc = f.spawned[0];
    let nested: Promise<void> | undefined;
    f.kill.mockImplementationOnce(() => { nested = task.stop(); proc.exit(6); proc.close(); });
    ctrl.abort();
    const stopping = task.stop();
    await turn();
    expect(nested).toBe(stopping);
    await stopping;
    expect(await task.exited).toEqual({ code: 6, signal: null });
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGTERM'], [-4200, 'SIGKILL']]);
    expect(getEventListeners(ctrl.signal, 'abort')).toHaveLength(0);
    expect(proc.child.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await f.host.stop();
  });

  it.each([-1, 0, 1, NaN, 1.5, 0x80000000])('无效 PID %s 禁止发信号', async pid => {
    const f = rpc();
    const proc = fakeChild(pid);
    f.spawn.mockReturnValueOnce(proc.child as unknown as ChildProcessWithoutNullStreams);
    const task = f.host.start('fake', []);
    const stopping = task.stop({ graceMs: 0 });
    await turn();
    proc.exit();
    proc.close();
    await stopping;
    expect(f.kill).not.toHaveBeenCalled();
    await f.host.stop();
  });

  it('无 pid 的启动失败只结算一次，不发送信号或残留流', async () => {
    const f = rpc();
    const child = new EventEmitter();
    f.spawn.mockReturnValueOnce(child as unknown as ChildProcessWithoutNullStreams);
    await f.start('a');
    child.emit('error', new Error('spawn failed'));
    child.emit('close', 99, null);
    await turn();
    expect(f.emit.mock.calls).toEqual([['vm.exit.a', { code: -1, signal: null }]]);
    expect(f.kill).not.toHaveBeenCalled();
    expect(f.streams.every(s => s.destroyed)).toBe(true);
    await f.host.stop();
  });

  it('有 pid 的 error 清组但不能替代真实退出，迟到 close 不再使用旧 pid', async () => {
    const f = rpc();
    await f.start('a');
    const proc = f.spawned[0];
    proc.child.emit('error', new Error('kill failed'));
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGKILL']]);
    proc.child.stdout.end();
    proc.child.stderr.end();
    await turn();
    expect(f.emit).not.toHaveBeenCalled();
    proc.exit(12);
    proc.close();
    await turn();
    expect(f.emit.mock.calls).toEqual([['vm.exit.a', { code: 12, signal: null }]]);
    expect(f.kill).toHaveBeenCalledTimes(1);
    await f.host.stop();
  });

  it('ESRCH 后不再以原组号升级，仍需等待退出证据', async () => {
    fakeClock();
    const f = rpc();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    f.kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
    const task = f.host.start('fake', []);
    const stopping = observe(task.stop({ graceMs: 2 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(stopping.settled).toBe(false);
    f.spawned[0].exit();
    f.spawned[0].close();
    await turn();
    expect(stopping).toEqual({ settled: true });
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGTERM']]);
    expect(warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await f.host.stop();
  });

  it('只有迟到的 close 时不再以历史 pid 发信号', async () => {
    const f = rpc();
    const task = f.host.start('fake', []);
    f.spawned[0].close(8);
    await task.stop();
    expect(await task.exited).toEqual({ code: 8, signal: null });
    expect(f.kill).not.toHaveBeenCalled();
    await f.host.stop();
  });
});

describe('强制收尾与输出完整性', () => {
  it('管道销毁回调卡住也能释放任务，同 id 重用后旧完成回调不重复通知', async () => {
    fakeClock();
    const f = rpc();
    let release!: () => void;
    const stuck = new Duplex({
      read() { this.push(null); },
      write() {},
      destroy(_error, done) { release = () => done(null); },
    });
    f.open.mockResolvedValueOnce(new PassThrough()).mockResolvedValueOnce(stuck);
    await f.start('a');
    f.spawned[0].child.stdout.end('x');
    f.spawned[0].child.stderr.end();
    f.spawned[0].exit(8);
    await turn();
    const stopping = observe(f.stop('a'));
    await vi.advanceTimersByTimeAsync(1500);
    expect(stopping).toEqual({ settled: true });
    expect(stuck.destroyed).toBe(true);
    expect(f.emit).toHaveBeenCalledTimes(1);
    await f.start('a');
    release();
    f.spawned[0].close();
    await turn();
    expect(f.emit).toHaveBeenCalledTimes(1);
    await expect(f.start('a')).rejects.toMatchObject({ code: 'CONFLICT' });
    f.spawned[1].exit(9);
    f.spawned[1].close();
    await turn();
    expect(f.emit.mock.calls.map(call => call[1])).toEqual([{ code: 8, signal: null }, { code: 9, signal: null }]);
    expect(vi.getTimerCount()).toBe(0);
    await f.host.stop();
  });

  it('客户端 stop 有上限，未确认退出时拒绝，真实退出后才通知', async () => {
    fakeClock();
    const { a, b } = memoryLink();
    const f = fixture(b);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const emit = vi.spyOn(b, 'emit');
    const remote = await sandboxSpawn(a, { acquire: async () => ({ release() {} }) })('fake', []);
    const exited = observe(remote.exited);
    const stopping = observe(remote.stop({ graceMs: 1_000_000 }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGTERM'], [-4200, 'SIGKILL']]);
    expect(stopping.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(stopping.error).toMatchObject({ code: 'TIMEOUT' });
    expect(exited.settled).toBe(false);
    expect(emit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('未确认'));
    expect(vi.getTimerCount()).toBe(0);
    const { child, exit, close } = f.spawned[0];
    expect([child.stdin, child.stdout, child.stderr].every(s => s.destroyed)).toBe(true);
    expect(child.unref).toHaveBeenCalledTimes(1);
    exit(null, 'SIGKILL');
    close();
    await turn();
    expect(exited.value).toEqual({ code: null, signal: 'SIGKILL' });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(f.kill).toHaveBeenCalledTimes(2);
    expect(child.eventNames()).toEqual([]);
    await f.host.stop();
    a.close();
  });

  it.each(['pipe', 'write'])('慢读 %s 不截断，明确 stop 才限时放弃排空，客户端拿到原退出码', async mode => {
    fakeClock();
    const { a, b } = memoryLink();
    const f = fixture(b);
    const emit = vi.spyOn(b, 'emit');
    const channels: Duplex[] = [];
    const open = b.openStream.bind(b);
    b.openStream = async name => {
      const stream = await open(name);
      channels.push(stream);
      return stream;
    };
    const remote = await sandboxSpawn(a, { acquire: async () => ({ release() {} }) })('fake', []);
    const done = observe(remote.exited);
    const { child, exit, close } = f.spawned[0];
    if (mode === 'write') child.stdout.end(Buffer.alloc(1_048_576, 'x'));
    child.stderr.end('tail');
    exit(23);
    await turn();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(done.settled).toBe(false);
    expect(channels[1].destroyed).toBe(false);
    const stopped = observe(remote.stop());
    await vi.advanceTimersByTimeAsync(1499);
    expect(stopped.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toEqual({ settled: true });
    expect(done.value).toEqual({ code: 23, signal: null });
    expect(channels.every(s => s.destroyed)).toBe(true);
    expect([child.stdin, child.stdout, child.stderr].every(s => s.destroyed)).toBe(true);
    close();
    await turn();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGKILL']]);
    expect(vi.getTimerCount()).toBe(0);
    await f.host.stop();
    a.close();
  });

  it('EPERM 可观测，显式 stop 报错，关停仍等其它进程完成', async () => {
    fakeClock();
    const f = rpc();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    f.kill.mockImplementation(group => {
      if (group === -4200) throw Object.assign(new Error('private details'), { code: 'EPERM' });
    });
    await f.start('a');
    await f.start('b');
    const stop = observe(f.stop('a', 0));
    const global = observe(f.host.stop());
    await turn();
    expect(f.kill.mock.calls).toContainEqual([-4200, 'SIGKILL']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EPERM'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private details');
    f.spawned[0].exit(4);
    f.spawned[0].close();
    await turn();
    expect(stop.error).toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('EPERM') });
    expect(global.settled).toBe(false);
    f.spawned[1].exit();
    f.spawned[1].close();
    await turn();
    expect(global).toEqual({ settled: true });
    expect(f.emit).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['stdout', 'stderr'])('%s 输出断开后自动停止，信号失败不产生未处理拒绝，链路关闭不再通知', async name => {
    fakeClock();
    const f = rpc();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    f.kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EACCES' }); });
    await f.start('a');
    f.streams[name === 'stdout' ? 1 : 2].destroy(new Error('write failed'));
    await turn();
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGTERM']]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.kill.mock.calls[1]).toEqual([-4200, 'SIGKILL']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
    expect(f.emit).not.toHaveBeenCalled();
    expect(f.streams.every(stream => stream.destroyed)).toBe(true);
    f.client.close();
    f.spawned[0].exit();
    f.spawned[0].close();
    await turn();
    expect(f.emit).not.toHaveBeenCalled();
    await expect(f.host.stop()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('退出通知抛错时关闭失效链路，避免客户端继续等待', async () => {
    const { a, b } = memoryLink();
    const f = fixture(b);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const remote = await sandboxSpawn(a, { acquire: async () => ({ release() {} }) })('fake', []);
    const done = observe(remote.exited);
    vi.spyOn(b, 'emit').mockImplementation(() => { throw new Error('send failed'); });
    remote.child.stdout!.resume();
    remote.child.stderr!.resume();
    f.spawned[0].exit();
    f.spawned[0].close();
    await turn();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('通知'));
    expect(a.state).toBe('closed');
    expect(done.value).toEqual({ code: -1, signal: null });
    await f.host.stop();
  });

  it('真实链路双路都超过高水位，分别慢读并校验全部字节', async () => {
    const pair = transportPair();
    const f = fixture(pair.server);
    const emit = vi.spyOn(pair.server, 'emit');
    async function readSlowly(stream: Readable) {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) { chunks.push(chunk); await turn(); }
      return Buffer.concat(chunks);
    }
    try {
      await pair.open();
      const remote = await sandboxSpawn(pair.client, { acquire: async () => ({ release() {} }) })('fake', []);
      remote.child.stdin!.end();
      const stdout = remote.child.stdout!;
      const stderr = remote.child.stderr!;
      const out = Buffer.alloc(stdout.readableHighWaterMark * 16 + 37, 'abc');
      const err = Buffer.alloc(stderr.readableHighWaterMark * 8 + 13, 'xy');
      const { child, exit, close } = f.spawned[0];
      child.stdout.end(out);
      child.stderr.end(err);
      exit(7);
      await turn();
      expect(stdout.readableLength).toBeGreaterThanOrEqual(stdout.readableHighWaterMark);
      expect(child.stdout.isPaused()).toBe(true);
      expect(emit).not.toHaveBeenCalled();
      expect((await readSlowly(stdout)).equals(out)).toBe(true);
      expect(emit).not.toHaveBeenCalled();
      expect((await readSlowly(stderr)).equals(err)).toBe(true);
      expect(await remote.exited).toEqual({ code: 7, signal: null });
      close();
      await turn();
      expect(emit).toHaveBeenCalledTimes(1);
    } finally {
      pair.close();
      await f.host.stop();
    }
  });

  it('运行中的外部 abort 独立发起停止，保留排空期和原始退出码', async () => {
    fakeClock();
    const f = rpc();
    const ctrl = new AbortController();
    await f.start('a', ctrl.signal);
    ctrl.abort();
    await turn();
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGTERM']]);
    f.spawned[0].exit(7);
    await vi.advanceTimersByTimeAsync(1499);
    expect(f.emit).not.toHaveBeenCalled();
    f.spawned[0].close();
    await turn();
    expect(f.emit.mock.calls).toEqual([['vm.exit.a', { code: 7, signal: null }]]);
    expect(vi.getTimerCount()).toBe(0);
    await f.host.stop();
  });

  it('超时仍存活的进程保留 id，再次 stop 不能假报成功或重发信号', async () => {
    fakeClock();
    const f = rpc();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await f.start('a');
    const stopping = observe(f.stop('a', 0));
    await vi.advanceTimersByTimeAsync(1500);
    expect(stopping.error).toMatchObject({ code: 'TIMEOUT' });
    await expect(f.start('a')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.stop('a')).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(f.emit).not.toHaveBeenCalled();
    f.spawned[0].exit(11);
    f.spawned[0].close();
    await turn();
    expect(f.kill.mock.calls).toEqual([[-4200, 'SIGTERM'], [-4200, 'SIGKILL']]);
    expect(f.emit.mock.calls).toEqual([['vm.exit.a', { code: 11, signal: null }]]);
    expect(vi.getTimerCount()).toBe(0);
    await f.host.stop();
  });
});

describe('VM 子进程环境白名单构造', () => {
  it('正常会话与登录子进程同一构造函数：只保留客体基础变量、site.env/unset 与账号显式值', async () => {
    vi.stubEnv('PATH', '/cli/bin:/usr/local/bin:/usr/bin:/bin');
    vi.stubEnv('HTTPS_PROXY', 'http://host-proxy:7890');
    vi.stubEnv('HTTP_PROXY', 'http://host-proxy:7891');
    vi.stubEnv('GH_TOKEN', 'host-gh');
    vi.stubEnv('GITHUB_TOKEN', 'host-gh2');
    vi.stubEnv('COSYEE_HOME', 'C:/real-home');
    vi.stubEnv('COSYEE_AGENT_TOKEN', 'host-token');
    vi.stubEnv('HOST_ONLY_SECRET', 'host-secret');
    const start = {
      env: { HOME: '/home/self', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
        USE_BUILTIN_RIPGREP: '0', KEEP: 'site', EXTRA: 'x', DROP: 'x' },
      unset: ['DROP'],
    };
    const f = rpc(start);
    try {
      const overlay = { CODEX_HOME: '/home/engine/.codex-accounts/a', HTTPS_PROXY: 'http://127.0.0.1:18888/egress' };
      f.host.start('fake', [], { env: { ...overlay, EXTRA: undefined, DROP: undefined } });
      await f.client.call('vm.spawn', { id: 'login', command: 'fake', args: [], options: { env: overlay }, unset: ['EXTRA', 'DROP'] });
      const normal = f.spawn.mock.calls[0]![2].env as Record<string, string>;
      const login = f.spawn.mock.calls[1]![2].env as Record<string, string>;
      expect(login).toEqual(normal);
      expect(normal).toMatchObject({
        PATH: '/cli/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/home/self', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
        USE_BUILTIN_RIPGREP: '0', KEEP: 'site', CODEX_HOME: '/home/engine/.codex-accounts/a',
        HTTPS_PROXY: 'http://127.0.0.1:18888/egress',
      });
      for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'COSYEE_HOME', 'COSYEE_AGENT_TOKEN', 'HOST_ONLY_SECRET', 'EXTRA', 'DROP'])
        expect(Object.hasOwn(normal, key), key).toBe(false);
      expect(normal.HTTP_PROXY).toBeUndefined();
      f.spawned.forEach(p => { p.exit(0); p.close(); });
      await turn();
      await f.host.stop();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['PATH', 'Path', 'path'])('site.env 带 %s 在构造函数就报错说明原因，不静默丢弃也不覆盖', async key => {
    vi.stubEnv('PATH', '/cli/bin:/usr/local/bin:/usr/bin:/bin');
    try {
      const reason = expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('guard.py') });
      expect(() => processes(memoryLink().b, undefined, { env: { [key]: '/evil/bin' } })).toThrow(reason);
      expect(() => processes(memoryLink().b, undefined, { unset: [key] })).toThrow(reason);
      // 其他 overlay（如用户 stdio MCP 配置的 env）不属于账号 site.env：允许带 PATH。
      expect(childEnvironment({ PATH: '/cli/bin' }, { [key]: '/user/bin' })).toHaveProperty(key, '/user/bin');
      expect(childEnvironment({ PATH: '/cli/bin' }, { [key]: undefined })).not.toHaveProperty(key);
      // vm.spawn 与直接 spawn 的 overlay 也按子进程自身环境生效，不被当成 site.env 拒绝。
      const f = rpc({ env: { HOME: '/home/self' } });
      try {
        expect(f.host.start('fake', [], { env: { [key]: '/user/bin' } })).toBeTruthy();
        await f.client.call('vm.spawn',
          { id: 'mcp', command: 'fake', args: [], options: { env: { [key]: '/user/bin' } }, unset: [] });
        expect(f.spawn).toHaveBeenCalledTimes(2);
        expect((f.spawn.mock.calls[0]![2].env as Record<string, unknown>)[key]).toBe('/user/bin');
        expect((f.spawn.mock.calls[1]![2].env as Record<string, unknown>)[key]).toBe('/user/bin');
      } finally {
        await f.host.stop();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('host.start 把 start.json 的 env/unset 接到进程托管', () => {
  it('直启子进程拿到 site.env/unset，宿主变量不透传，PATH 保持守卫值；子进程 overlay 可自带 PATH', async () => {
    vi.stubEnv('PATH', '/cli/bin:/usr/local/bin:/usr/bin:/bin');
    vi.stubEnv('HOME', '/host-home');
    vi.stubEnv('HTTPS_PROXY', 'http://host-proxy:7890');
    vi.stubEnv('GH_TOKEN', 'host-gh');
    vi.stubEnv('COSYEE_HOME', 'C:/real-home');
    vi.stubEnv('HOST_ONLY_SECRET', 'host-secret');
    const { a: client, b: server } = memoryLink();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      let ctxRef!: DriverContext;
      await startHost(server, {
        type: 'fake', machine: 'local', cli: { command: '/cli/bin/fake', args: [] },
        ports: [], uid: 1001, gid: 1001, loopbackAddress: '127.0.0.2', accelerate: false,
        env: { HOME: '/home/self', LANG: 'C.UTF-8', KEEP: 'site', EXTRA: 'x', DROP: 'x' },
        unset: ['DROP'],
      }, async ctx => { ctxRef = ctx; return { dispose: async () => {} } as unknown as EngineDriver; });
      const script = 'process.stdout.write(JSON.stringify(process.env))';
      const childEnv = (child: DriverProcess['child']) => new Promise<Record<string, string>>((resolve, reject) => {
        let out = '';
        child.stdout!.on('data', chunk => { out += chunk; });
        child.on('close', () => { try { resolve(JSON.parse(out)); } catch (err) { reject(err); } });
        child.on('error', reject);
      });
      const direct = ctxRef.spawn(process.execPath, ['-e', script], { env: { EXTRA: undefined } });
      const env = await childEnv(direct.child);
      await direct.exited;
      expect(env).toMatchObject({ PATH: '/cli/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/home/self', LANG: 'C.UTF-8', KEEP: 'site' });
      for (const key of ['EXTRA', 'DROP', 'HTTPS_PROXY', 'GH_TOKEN', 'COSYEE_HOME', 'HOST_ONLY_SECRET'])
        expect(Object.hasOwn(env, key), key).toBe(false);
      const overlaid = ctxRef.spawn(process.execPath, ['-e', script], { env: { PATH: '/user/bin' } });
      const overlaidEnv = await childEnv(overlaid.child);
      await overlaid.exited;
      expect(overlaidEnv.PATH).toBe('/user/bin');
      await client.call('driver.dispose', {});
      client.close();
      await turn();
    } finally {
      exit.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('site.env 带 PATH 时 host.start 在构造进程托管时就报错，不创建驱动也不建工作目录', async () => {
    vi.stubEnv('PATH', '/cli/bin:/usr/local/bin:/usr/bin:/bin');
    const { a: client, b: server } = memoryLink();
    try {
      const factory = vi.fn(async () => ({ dispose: async () => {} } as unknown as EngineDriver));
      await expect(startHost(server, {
        type: 'fake', machine: 'local', cli: { command: '/cli/bin/fake', args: [] },
        ports: [], uid: 1001, gid: 1001, loopbackAddress: '127.0.0.2', accelerate: false,
        env: { PATH: '/evil/bin' },
      }, factory)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('guard.py') });
      expect(factory).not.toHaveBeenCalled();
      client.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('虚拟机内 ACP 驱动与用户 stdio MCP 环境', () => {
  it.each(['codebuddy', 'dsh', 'kirocli'] as const)('%s 用户 MCP 配置 env 带 PATH 时正常启动，不显示 failed', async type => {
    const f = new FakeCli(type);
    try {
      const base = { PATH: '/cli/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/home/self' };
      const realSpawn = f.ctx.spawn.bind(f.ctx);
      const seen: NodeJS.ProcessEnv[] = [];
      f.ctx.spawn = (cmd, args, o) => {
        // 与虚拟机进程托管一致：overlay 经 childEnvironment 合并到客体基础环境。
        const env = childEnvironment(base, o?.env);
        seen.push(env);
        return realSpawn(cmd, args, { ...o, env });
      };
      const spec = await f.spec();
      spec.resources.mcp = [{ name: 'demo', transport: 'stdio', command: 'fixture-mcp', args: [],
        env: { PATH: '/user/mcp/bin', FOO: 'bar' } }];
      const driver = await f.adapter.createDriver(f.ctx);
      try {
        const s = await driver.start(spec, () => {});
        await vi.waitFor(async () => {
          expect((await s.inventory()).mcp.find(m => m.name === 'demo')?.state).toBe('connected');
        }, { interval: 10 });
        const inv = await s.inventory();
        expect(inv.mcp.find(m => m.name === 'demo')).toMatchObject({ state: 'connected', toolIds: ['mcp__demo__sample'] });
        expect(inv.mcp.some(m => m.state === 'failed')).toBe(false);
        expect(seen.find(env => env.FOO === 'bar')).toMatchObject({ PATH: '/user/mcp/bin', FOO: 'bar' });
        await s.close();
      } finally { await driver.dispose(); }
    } finally { f.cleanup(); }
  });
});
