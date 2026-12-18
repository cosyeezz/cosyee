import { getEventListeners } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fault, type DriverContext, type DriverProcess, type DriverSession } from '../contract.js';
import { currentStartSignal, START_TIMEOUT_MS, StartAttempt, trackStartSpawn, withoutStartAttempt } from './startAttempt.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function child() {
  const exit = deferred<Awaited<DriverProcess['exited']>>();
  const stop = vi.fn(async () => exit.resolve({ code: 0, signal: null }));
  return { pid: 1, child: {} as DriverProcess['child'], exited: exit.promise, stop, exit };
}

function session(close = async () => {}): DriverSession {
  const unused = async (): Promise<never> => { throw new Error('启动测试不应调用此方法'); };
  return { native: null, close, prompt: unused, interrupt: unused, configure: unused, reply: unused, inventory: unused };
}

const event = { kind: 'steer.consumed', data: { messageId: 'm' } } as const;
afterEach(() => { vi.useRealTimers(); });

describe('单次驱动启动', () => {
  it('同一 spawn 交错启动，仅取消自己的进程，合并原信号且不修改选项', async () => {
    const a = new StartAttempt(), b = new StartAttempt();
    const one = child(), two = child(), other = child();
    const raw = vi.fn<DriverContext['spawn']>().mockReturnValueOnce(one).mockReturnValueOnce(two).mockReturnValue(other);
    const spawn = trackStartSpawn(raw);
    const source = new AbortController(), cancel = new AbortController();
    const options = { cwd: '/test', signal: source.signal };
    const gate = deferred<void>();
    const first = a.run(async () => {
      spawn('one', [], options);
      await gate.promise;
      spawn('other', []);
      return new Promise<DriverSession>(() => {});
    }, vi.fn(), { signal: cancel.signal });
    const second = b.run(async () => {
      await Promise.resolve();
      spawn('two', [], options);
      return session();
    }, vi.fn());
    gate.resolve();
    await second;
    expect(raw.mock.calls.map(([name]) => name)).toEqual(['one', 'two', 'other']);
    expect(currentStartSignal()).toBeUndefined();
    const [s1, s2, s3] = raw.mock.calls.map(([, , o]) => o!.signal!);
    expect(getEventListeners(cancel.signal, 'abort')).toHaveLength(1);
    cancel.abort();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
    await a.cleanup;
    expect([s1.aborted, s2.aborted, s3.aborted]).toEqual([true, false, true]);
    expect(options.signal).toBe(source.signal);
    expect(source.signal.aborted).toBe(false);
    expect(one.stop).toHaveBeenCalledOnce();
    expect(other.stop).toHaveBeenCalledOnce();
    expect(two.stop).not.toHaveBeenCalled();
    expect(getEventListeners(cancel.signal, 'abort')).toHaveLength(0);
    source.abort();
    expect(s2.aborted).toBe(true);
    await two.stop();
  });

  it('提交后放开派生重启，取消与超时均不再拥有进程', async () => {
    vi.useFakeTimers();
    const parent = new AbortController(), attempt = new StartAttempt();
    const proc = child(), original = new AbortController();
    const raw = vi.fn<DriverContext['spawn']>(() => proc);
    const spawn = trackStartSpawn(raw);
    const gate = deferred<void>(), commit = vi.fn();
    let restart!: Promise<DriverProcess>;
    const live = await attempt.run(async () => {
      expect(currentStartSignal()).toBe(attempt.signal);
      spawn('initial', []);
      restart = gate.promise.then(() => spawn('restart', [], { signal: original.signal }));
      return session();
    }, vi.fn(), { signal: parent.signal, commit });
    expect(commit).toHaveBeenCalledWith(live);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    parent.abort();
    attempt.cancel();
    gate.resolve();
    await restart;
    expect(raw.mock.calls[1][2]?.signal).toBe(original.signal);
    expect(raw.mock.calls[0][2]?.signal?.aborted).toBe(false);
    expect(proc.stop).not.toHaveBeenCalled();
    await expect(attempt.run(async () => session(), vi.fn())).rejects.toMatchObject({ code: 'CONFLICT' });
    await proc.stop();
  });

  it('启动回调与显式归池的共享进程均不继承启动信号', async () => {
    const attempt = new StartAttempt(), proc = child();
    const raw = vi.fn<DriverContext['spawn']>(() => proc);
    const spawn = trackStartSpawn(raw);
    const result = attempt.run(async emit => {
      await withoutStartAttempt(async () => {
        await Promise.resolve();
        spawn('pooled', []);
      });
      emit(event);
      throw fault('ENGINE_UNAVAILABLE', '握手失败');
    }, () => { spawn('subscriber', []); });
    await expect(result).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(raw.mock.calls.map(([cmd, , o]) => [cmd, o?.signal])).toEqual([['pooled', undefined], ['subscriber', undefined]]);
    expect(proc.stop).not.toHaveBeenCalled();
    await proc.stop();
  });

  it('启动失败只回收在跑的进程，停止异常可观察且不覆盖原错误', async () => {
    const attempt = new StartAttempt(), ended = child(), proc = child();
    const failure = new Error('stop failed'), report = vi.fn();
    proc.stop.mockRejectedValue(failure);
    const spawn = trackStartSpawn(cmd => cmd === 'ended' ? ended : proc);
    const parent = new AbortController();
    const original = fault('ENGINE_UNAVAILABLE', '握手失败');
    const result = attempt.run(async () => {
      spawn('ended', []);
      ended.exit.resolve({ code: 0, signal: null });
      await Promise.resolve();
      spawn('live', []);
      throw original;
    }, vi.fn(), { signal: parent.signal, onCleanupError: report });
    await expect(result).rejects.toBe(original);
    await attempt.cleanup;
    expect(ended.stop).not.toHaveBeenCalled();
    expect(proc.stop).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(failure);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    proc.exit.reject(failure);
  });

  it('取消不等永不返回的启动、stop 或退出，迟到的 spawn 在调用底层前被拒绝', async () => {
    const attempt = new StartAttempt(), proc = child();
    proc.stop.mockReturnValue(new Promise(() => {}));
    const raw = vi.fn<DriverContext['spawn']>(() => proc);
    const spawn = trackStartSpawn(raw);
    const later = deferred<void>();
    let late!: Promise<DriverProcess>;
    const result = attempt.run(async () => {
      spawn('running', []);
      late = later.promise.then(() => spawn('late', []));
      return new Promise<DriverSession>(() => {});
    }, vi.fn()).catch(e => e);
    attempt.cancel();
    attempt.cancel();
    await expect(Promise.race([result, tick('pending')])).resolves.toMatchObject({ code: 'CANCELLED' });
    expect(proc.stop).toHaveBeenCalledOnce();
    later.resolve();
    await expect(late).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(raw).toHaveBeenCalledOnce();
  });

  it('超时拒绝并停止，迟到的会话关闭一次且拒绝不会泄漏', async () => {
    vi.useFakeTimers();
    const attempt = new StartAttempt(), proc = child(), parent = new AbortController();
    const ready = deferred<DriverSession>(), report = vi.fn(), emit = vi.fn();
    const error = new Error('close failed');
    const close = vi.fn(async () => { throw error; });
    const result = attempt.run(async send => {
      trackStartSpawn(() => proc)('cli', []);
      const late = await ready.promise;
      send(event);
      return late;
    }, emit, { signal: parent.signal, timeoutMs: 321, onCleanupError: report }).catch(e => e);
    await vi.advanceTimersByTimeAsync(320);
    expect(attempt.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt.signal.aborted).toBe(true);
    await expect(result).resolves.toMatchObject({ code: 'TIMEOUT' });
    expect(proc.stop).toHaveBeenCalledOnce();
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    ready.resolve(session(close));
    await tick();
    await attempt.cleanup;
    expect(close).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(error);
    expect(emit).not.toHaveBeenCalled();
  });

  it('代次变化拒绝交接、丢弃旧事件并关闭迟到句柄', async () => {
    const attempt = new StartAttempt(), commit = vi.fn(), close = vi.fn(async () => {}), emit = vi.fn();
    let current = true;
    const result = attempt.run(async send => {
      await Promise.resolve();
      current = false;
      send(event);
      return session(close);
    }, emit, { isCurrent: () => current, commit });
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(commit).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('底层 spawn 返回前发生同步取消，也能收回已创建的进程', async () => {
    const attempt = new StartAttempt(), proc = child(), returned = vi.fn();
    const spawn = trackStartSpawn(() => {
      attempt.cancel();
      return proc;
    });
    const result = attempt.run(async () => {
      returned(spawn('child', []));
      return session();
    }, vi.fn());
    await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
    await attempt.cleanup;
    expect(proc.stop).toHaveBeenCalledOnce();
    expect(returned).not.toHaveBeenCalled();
  });

  it('交接失败时进程和句柄都回收，保留交接错误', async () => {
    const proc = child(), close = vi.fn(async () => {}), error = new Error('commit failed');
    const attempt = new StartAttempt();
    const result = attempt.run(async () => {
      trackStartSpawn(() => proc)('child', []);
      return session(close);
    }, vi.fn(), { commit() { throw error; } });
    await expect(result).rejects.toBe(error);
    await attempt.cleanup;
    expect(proc.stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('同步抛错和预取消都拆掉监听，不调用过期启动', async () => {
    vi.useFakeTimers();
    const parent = new AbortController(), before = new StartAttempt();
    const start = vi.fn(async () => session());
    const error = new Error('sync');
    await expect(new StartAttempt().run(() => { throw error; }, vi.fn(), { signal: parent.signal })).rejects.toBe(error);
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    parent.abort();
    before.cancel();
    await expect(before.run(start, vi.fn())).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(new StartAttempt().run(start, vi.fn(), { signal: parent.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(new StartAttempt().run(start, vi.fn(), { isCurrent: () => false })).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(new StartAttempt().run(start, vi.fn(), { timeoutMs: Infinity })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('默认时限允许慢启动，超时前成功会撤销定时器', async () => {
    vi.useFakeTimers();
    const ready = deferred<DriverSession>(), attempt = new StartAttempt();
    const result = attempt.run(() => ready.promise, vi.fn());
    await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS - 1);
    expect(attempt.signal.aborted).toBe(false);
    const handle = session();
    ready.resolve(handle);
    await expect(result).resolves.toBe(handle);
    expect(vi.getTimerCount()).toBe(0);
  });
});
