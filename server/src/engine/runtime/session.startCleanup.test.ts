import { afterEach, expect, it, vi } from 'vitest';
import { fault, type DriverProcess } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { currentStartSignal } from './startAttempt.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

function observe(work: Promise<unknown>) {
  let result = 'pending';
  void work.then(() => { result = 'ok'; }, () => { result = 'failed'; });
  return () => result;
}

async function until(done: () => boolean) {
  for (let i = 0; i < 256 && !done(); i++) await Promise.resolve();
  expect(done()).toBe(true);
}

async function host() {
  let exit!: () => void;
  const exited: DriverProcess['exited'] = new Promise(resolve => {
    exit = () => resolve({ code: 0, signal: null });
  });
  let failStop!: () => void;
  const stop = vi.fn(() => new Promise<void>((resolve, reject) => {
    failStop = () => reject(fault('INTERNAL', '测试进程停止失败'));
    void exited.then(() => resolve());
  }));
  const child: DriverProcess = { child: {} as DriverProcess['child'], pid: 1, exited, stop };
  const spawn = vi.fn(() => child);
  const f = fixture(true, { database: ':memory:', spawn });
  cleanups.push(async () => { exit(); await f.dispose(); });
  const { registry } = f;
  const account = { type: f.type, machine: registry.machine, accountId: 'a' };
  registry.store.save({
    sessionId: 's', kind: 'chat', account, cwd: '/work', model: 'one', revision: 0, createdAt: 1, lastActiveAt: 1,
  });
  const create = vi.spyOn(f.adapter, 'createDriver');
  const s = await registry.session('s');
  // 先完成站点的文件 I/O，再通过宿主包装过的 spawn 登记启动进程。
  const { driver } = await registry.placement.driver(account);
  const [ctx] = create.mock.calls[0]!;
  const release = vi.spyOn(driver, 'release');
  const enter = vi.fn(async () => {});
  const drain = () => registry.gate.exclusive(account, '测试排空', enter);
  const holders = () => registry.gate.holders(account).map(h => h.sessionId);
  return { f, s, driver, ctx, spawn, stop, exit, failStop: () => failStop(), release, enter, drain, holders };
}

async function starting() {
  const h = await host();
  let lateExit!: () => void;
  vi.spyOn(h.driver, 'start').mockImplementationOnce(async (_spec, emit) => {
    lateExit = () => emit({ kind: 'exit', data: { reason: 'crashed' } });
    h.ctx.spawn('fake', []);
    return new Promise<never>(() => {});
  });
  const warm = h.s.warm();
  const opened = observe(warm);
  await until(() => h.spawn.mock.calls.length === 1);
  const closing = h.s.close();
  const closed = observe(closing);
  return { ...h, warm, opened, closing, closed, lateExit };
}

async function drainAfterRejection(h: Awaited<ReturnType<typeof starting>>) {
  await until(() => h.opened() === 'failed');
  await expect(h.warm).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(h.stop).toHaveBeenCalledTimes(1);
  // 必须晚于 warm 拒绝。提前排空会拿到旧 holder，掩盖启动失败时过早 leave 的窗口。
  const drain = h.drain();
  const drained = observe(drain);
  for (let i = 0; i < 64; i++) await Promise.resolve();
  expect(h.closed()).toBe('pending');
  expect(drained()).toBe('pending');
  expect(h.holders()).toEqual(['s']);
  expect(h.release).not.toHaveBeenCalled();
  expect(h.enter).not.toHaveBeenCalled();
  return { drain, drained };
}

it('启动拒绝后才排空也要等旧进程停止，无需等 driver.start 返回', async () => {
  const h = await starting();
  const { drain, drained } = await drainAfterRejection(h);
  h.exit();
  await until(() => h.closed() === 'ok' && (h.release.mock.calls.length > 0 || drained() === 'ok'));
  // 站点释放可能包含文件 I/O，只在进入释放后等待完整排空。
  await drain;
  expect(h.enter).toHaveBeenCalledTimes(1);
  expect(h.holders()).toEqual([]);
  expect(h.stop).toHaveBeenCalledTimes(1);
});

it('stop 拒绝时关闭和排空均报错，真实退出前重试也不能释放站点', async () => {
  const h = await starting();
  const { drain, drained } = await drainAfterRejection(h);
  h.failStop();
  await until(() => h.closed() === 'failed' && drained() === 'failed');
  await expect(h.closing).rejects.toMatchObject({ code: 'INTERNAL' });
  await expect(drain).rejects.toMatchObject({ code: 'INTERNAL' });
  const retry = h.drain();
  const retried = observe(retry);
  await until(() => retried() === 'failed');
  await expect(retry).rejects.toMatchObject({ code: 'INTERNAL' });
  expect(h.holders()).toEqual(['s']);
  expect(h.release).not.toHaveBeenCalled();
  expect(h.enter).not.toHaveBeenCalled();

  h.exit();
  await Promise.resolve();
  const recovery = h.drain();
  const recovered = observe(recovery);
  await until(() => h.release.mock.calls.length > 0 || recovered() === 'ok');
  await recovery;
  expect(h.holders()).toEqual([]);
  expect(h.enter).toHaveBeenCalledTimes(1);
  expect(h.stop).toHaveBeenCalledTimes(1);
});

it('并发关闭只停止旧进程一次，迟到退出不发布新代 closed', async () => {
  const h = await starting();
  const repeated = observe(h.s.close());
  await until(() => h.opened() === 'failed' && h.stop.mock.calls.length > 0);
  expect([h.closed(), repeated()]).toEqual(['pending', 'pending']);
  h.exit();
  await until(() => h.closed() === 'ok' && repeated() === 'ok');
  expect(h.stop).toHaveBeenCalledTimes(1);
  const fresh = observe(h.s.warm());
  await until(() => fresh() === 'ok');
  const publish = vi.spyOn(h.s['stream'], 'publish');
  h.lateExit();
  await Promise.resolve();
  expect(publish.mock.calls.some(([kind]) => kind === 'closed')).toBe(false);
  expect(h.holders()).toEqual(['s']);
});

it('已提交的进程由 live.close 接管，关闭完成前仍持有账号', async () => {
  const h = await host();
  const start = h.driver.start.bind(h.driver);
  let signal: AbortSignal | undefined;
  h.driver.start = vi.fn(start).mockImplementationOnce(async (spec, emit) => {
    signal = currentStartSignal();
    h.ctx.spawn('fake', []);
    return start(spec, emit);
  });
  await h.s.warm();
  const hold = h.f.holdClose('s');
  try {
    const entered = observe(hold.entered);
    const closed = observe(h.s.close());
    await until(() => entered() === 'ok');
    expect(closed()).toBe('pending');
    expect(h.holders()).toEqual(['s']);
    expect(signal?.aborted).toBe(false);
    expect(h.stop).not.toHaveBeenCalled();
    h.exit();
    hold.release();
    await until(() => closed() === 'ok');
    expect(h.holders()).toEqual([]);
    expect(signal?.aborted).toBe(false);
    expect(h.stop).not.toHaveBeenCalled();
  } finally { hold.release(); }
});

function controlledChild(pid: number, failStop = true) {
  let exit!: () => void;
  let loseExit!: () => void;
  const exited: DriverProcess['exited'] = new Promise((resolve, reject) => {
    exit = () => resolve({ code: 0, signal: null });
    loseExit = () => reject(new Error('无法确认进程退出'));
  });
  const stop = vi.fn(async () => {
    if (failStop) throw fault('INTERNAL', '测试进程停止失败');
    exit();
  });
  cleanups.push(async () => { exit(); });
  return { pid, child: {} as DriverProcess['child'], exited, stop, exit, loseExit };
}

it('spawn 同步重入关闭后才返回的进程只停一次，另一进程挂起也立即报错', async () => {
  const h = await host();
  const late = controlledChild(2);
  let closing!: Promise<void>;
  let closed = () => 'pending';
  let abortedBeforeReturn = false;
  let spawnReturned = false;
  vi.spyOn(h.driver, 'start').mockImplementationOnce(async () => {
    h.ctx.spawn('blocked', []);
    h.spawn.mockImplementationOnce(() => {
      const signal = currentStartSignal();
      closing = h.s.close();
      closed = observe(closing);
      abortedBeforeReturn = signal?.aborted === true;
      return late;
    });
    h.ctx.spawn('reentrant', []);
    spawnReturned = true;
    return new Promise<never>(() => {});
  });
  const warm = h.s.warm();
  const opened = observe(warm);
  await until(() => opened() === 'failed' && closed() === 'failed');
  await expect(warm).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect(closing).rejects.toMatchObject({ code: 'INTERNAL' });
  expect(abortedBeforeReturn).toBe(true);
  expect(spawnReturned).toBe(false);
  expect(h.stop).toHaveBeenCalledTimes(1);
  expect(late.stop).toHaveBeenCalledTimes(1);
  const drain = h.drain();
  const drained = observe(drain);
  await until(() => drained() === 'failed');
  await expect(drain).rejects.toMatchObject({ code: 'INTERNAL' });
  expect(h.enter).not.toHaveBeenCalled();
  expect(h.release).not.toHaveBeenCalled();

  // 第一个 stop 直到这里才放行。它完成后还缺重入进程的退出凭据。
  h.exit();
  for (let i = 0; i < 64; i++) await Promise.resolve();
  expect(h.holders()).toEqual(['s']);
  late.exit();
  await until(() => h.holders().length === 0);
  expect(late.stop).toHaveBeenCalledTimes(1);
  expect(h.stop).toHaveBeenCalledTimes(1);
});

it('多进程停止失败时，任一退出通知拒绝都使归还令牌为 false', async () => {
  const { StartAttempt, trackStartSpawn } = await import('./startAttempt.js');
  const attempt = new StartAttempt();
  if (!('cleanupExited' in attempt) || typeof attempt.cleanupExited !== 'function') {
    throw new Error('StartAttempt 缺少 cleanupExited');
  }
  // 直接检查归还令牌，避免在真实 registry 中遗留永久无法确认退出的占用。
  const first = controlledChild(1), lost = controlledChild(2), last = controlledChild(3);
  const children = [first, lost, last];
  let next = 0;
  const spawn = trackStartSpawn(() => children[next++]!);
  const options = { holdFailedStops: true, onCleanupError: vi.fn() };
  const opening = attempt.run(async () => {
    for (const child of children) spawn('fake', [String(child.pid)]);
    return new Promise<never>(() => {});
  }, () => {}, options);
  const opened = observe(opening);
  // 在取消前让拒绝处理器先运行，不能把退出通知失败当成进程已退出。
  if (next === children.length) lost.loseExit();
  await Promise.resolve();
  attempt.cancel();
  expect(next).toBe(children.length);
  const token: Promise<boolean> = attempt.cleanupExited();
  const confirmed = observe(token);
  await until(() => opened() === 'failed' && options.onCleanupError.mock.calls.length === 3);
  await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
  for (const child of children) expect(child.stop).toHaveBeenCalledTimes(1);
  first.exit();
  last.exit();
  await until(() => confirmed() === 'ok');
  await expect(token).resolves.toBe(false);
});

it('停止失败且退出通知拒绝后，会话仍占用账号，排空重试也不能放行', async () => {
  const { RuntimeGate } = await import('./gate.js');
  const h = await host();
  // 退出永远无法确认，只把本次启动登记在独立的真实闸门中。
  const gate = new RuntimeGate();
  const admission = vi.spyOn(h.f.registry.gate, 'enter').mockImplementationOnce(gate.enter.bind(gate));
  const lost = controlledChild(2);
  h.spawn.mockReturnValueOnce(lost);
  vi.spyOn(h.driver, 'start').mockImplementationOnce(async () => {
    h.ctx.spawn('fake', []);
    return new Promise<never>(() => {});
  });
  const opened = observe(h.s.warm());
  await until(() => h.spawn.mock.calls.length === 1);
  const [account] = admission.mock.calls[0]!;
  const startup = h.s['startup']!;
  // 仅在用例结束后摘除测试代，避免宿主销毁时重试；不补发退出或调用 leave。
  cleanups.push(async () => { if (h.s['startup'] === startup) h.s['startup'] = undefined; });
  const cleanup = vi.spyOn(startup.attempt, 'cleanupExited');
  const closed = observe(h.s.close());
  await until(() => opened() === 'failed' && closed() === 'failed' && cleanup.mock.calls.length === 1);
  const drain = () => gate.exclusive(account, '测试排空', h.enter);
  const holders = () => gate.holders(account).map(holder => holder.sessionId);
  const drained = observe(drain());
  await until(() => drained() === 'failed');
  expect(holders()).toEqual(['s']);

  // 同一令牌上，Session 的归还回调先于下面的观察者登记。
  const token = cleanup.mock.results[0];
  if (token?.type !== 'return') throw new Error('未取得启动清理令牌');
  const confirmed = observe(token.value);
  lost.loseExit();
  await until(() => confirmed() === 'ok');
  await expect(token.value).resolves.toBe(false);
  expect(holders()).toEqual(['s']);
  expect(h.s['startup']).toBe(startup);
  const retry = drain();
  const retried = observe(retry);
  await until(() => retried() !== 'pending');
  await expect(retry).rejects.toMatchObject({ code: 'INTERNAL' });
  expect(holders()).toEqual(['s']);
  expect(h.enter).not.toHaveBeenCalled();
  expect(lost.stop).toHaveBeenCalledTimes(1);
});

it('withoutStartAttempt 中的共享进程不接收本次启动的取消信号，也不参与清理', async () => {
  const { withoutStartAttempt } = await import('./startAttempt.js');
  const h = await host();
  const shared = controlledChild(2, false);
  h.spawn.mockReturnValueOnce(shared);
  vi.spyOn(h.driver, 'start').mockImplementationOnce(async () => {
    withoutStartAttempt(() => h.ctx.spawn('shared', []));
    h.ctx.spawn('owned', []);
    return new Promise<never>(() => {});
  });
  const warm = h.s.warm();
  const opened = observe(warm);
  await until(() => h.spawn.mock.calls.length === 2);
  const closed = observe(h.s.close());
  await until(() => opened() === 'failed' && h.stop.mock.calls.length === 1);
  await expect(warm).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(h.spawn).toHaveBeenNthCalledWith(1, 'shared', [], undefined);
  expect(h.spawn).toHaveBeenNthCalledWith(2, 'owned', [], expect.objectContaining({
    signal: expect.objectContaining({ aborted: true }),
  }));
  expect(shared.stop).not.toHaveBeenCalled();
  h.exit();
  await until(() => closed() === 'ok' && h.holders().length === 0);
  expect(shared.stop).not.toHaveBeenCalled();
  await shared.stop();
});
