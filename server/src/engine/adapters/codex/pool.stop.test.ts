import { getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { fault, type DriverContext, type DriverProcess, type DriverStart, type EngineLog } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { createCodexDriver } from './driver.js';
import { CodexPool } from './pool.js';
import { Rpc, type Json } from './common/rpc.js';
import { Session } from './common/session.js';

type Failure = 'throw' | 'reject';
type Mode = Failure | 'hold' | 'manual' | 'noExit' | 'ok';

interface ControlledProcess extends DriverProcess {
  readonly error: Error;
  readonly stops: (number | undefined)[];
  mode: Mode;
  onStop(): void;
  rejectStop(): void;
  exit(): void;
  lose(reason: unknown): void;
  send(message: Json): boolean;
  calls(method: string): Json[];
  reply(request: Json, result?: Json): boolean;
  refuse(request: Json): boolean;
}

const idle = 'Codex 进程停止失败（空闲回收）';
const late = 'Codex 进程停止失败（迟到线程注销）';
const stdio = 'Codex 进程停止失败（标准流不可用）';
const startup = 'Codex 进程停止失败（启动撤回）';

function fixture() {
  const account = { accountId: 'private-account', home: 'private-home', env: {} };
  const cwd = 'private-directory';
  const logs: Parameters<EngineLog>[] = [];
  const held = new Set<string>();
  const setup = {
    mode: 'ok' as Mode, missing: '' as '' | 'stdin' | 'stdout',
    onLog: (): unknown => undefined,
    onSpawn: (): void => {},
  };
  // 故意重复使用同一个模拟 pid。归属只能来自这一次实际交给池的对象。
  function spawn(): ControlledProcess {
    const stdin = new PassThrough(), stdout = new PassThrough();
    const child = Object.assign(new PassThrough(), {
      stdin: setup.missing === 'stdin' ? null : stdin, stdout: setup.missing === 'stdout' ? null : stdout,
    }) as unknown as DriverProcess['child'];
    const error: Error = new Error('private-stop-' + children.length);
    let exit!: () => void, lose!: (reason: unknown) => void;
    const exited: DriverProcess['exited'] = new Promise((resolve, reject) => {
      exit = () => resolve({ code: 0, signal: null });
      lose = reject;
    });
    const sent: Json[] = [];
    const send = (msg: Json) => stdout.write(JSON.stringify(msg) + '\n');
    const calls = (method: string) => sent.filter(m => m.method === method);
    const reply = (req: Json, result: Json = {}) => send({ id: req.id, result });
    const refuse = (req: Json) => send({ id: req.id, error: { code: -32602, message: 'private-peer' } });
    const worker: ControlledProcess = {
      child, pid: 7, exited, exit, lose, error, send, calls, reply, refuse, mode: setup.mode,
      stops: [] as (number | undefined)[], onStop: (): void => {},
      rejectStop: (): void => { throw Error('stop 未发起'); },
      stop(options?: { graceMs?: number }): Promise<void> {
        worker.stops.push(options?.graceMs);
        worker.onStop();
        if (worker.mode === 'throw') throw error;
        if (worker.mode === 'reject') return Promise.reject(error);
        if (worker.mode === 'manual') return new Promise((_, reject) => { worker.rejectStop = () => reject(error); });
        if (worker.mode === 'noExit') return Promise.resolve();
        if (worker.mode === 'ok') exit();
        return exited.then(() => undefined);
      },
    };
    stdin.on('data', data => {
      const req = JSON.parse(data.toString());
      sent.push(req);
      if (req.id == null || held.has(req.method)) return;
      if (req.method === 'thread/unsubscribe') refuse(req);
      else if (req.method === 'initialize') reply(req, { userAgent: 'fake/0.175.0' });
      else reply(req);
    });
    children.push(worker);
    setup.onSpawn();
    return worker;
  }
  const children: ControlledProcess[] = [];
  const ctx: DriverContext = {
    workDir: cwd, machine: 'fake', platform: process.platform, cli: { command: 'fake', version: '0.175.0' },
    log(...args) { logs.push(args); return setup.onLog() as void; },
    host: { async call() { return []; }, async api() { throw Error(); }, async callTool() { throw Error(); } },
    async fetch() { throw Error('unexpected fetch'); }, spawn,
  };
  const pool = new CodexPool(ctx, undefined, 10);
  const take = (signal?: AbortSignal, id = account.accountId, dir = cwd) =>
    pool.acquire({ ...account, accountId: id }, dir, 'delegate', signal);
  return { setup, account, cwd, ctx, pool, take, children, logs, held };
}

type Lease = Awaited<ReturnType<CodexPool['acquire']>>;

async function abandon(lease: Lease, count = 1) {
  for (let i = 0; i < count; i++) {
    const controller = new AbortController();
    const pending = lease.rpc.call('thread/start', {}, 30000, undefined, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
  }
}

afterEach(() => { vi.useRealTimers(); });

for (const mode of ['throw', 'reject'] as const) {
  it('idle ' + mode + ' 空闲回收只汇报一次，显式释放仍拿到原错误，真实退出才解除归属', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fixture();
    const lease = await f.take();
    const proc = f.children[0];
    proc.mode = mode;
    await lease.release();
    vi.advanceTimersByTime(9);
    expect(proc.stops).toEqual([]);
    vi.advanceTimersByTime(1);
    await tick();
    expect(f.logs).toEqual([['error', idle]]);
    expect(lease.rpc.closed).toBe(true);
    expect(remaining(f.pool)).toEqual({ groups: 0, all: 1 });
    await expect(f.pool.release(f.account.accountId)).rejects.toBe(proc.error);
    await expect(f.pool.release()).rejects.toBe(proc.error);
    expect(proc.stops).toEqual([250]);
    expect(f.logs).toHaveLength(1);
    proc.exit();
    await tick();
    await f.pool.release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('late ' + mode + ' 迟到线程注销失败只回收对应进程，取消原空闲计时', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fixture();
    f.held.add('thread/start');
    const lease = await f.take();
    const proc = f.children[0];
    proc.mode = mode;
    await abandon(lease, 2);
    await lease.release();
    for (const [i, req] of proc.calls('thread/start').entries()) proc.reply(req, { thread: { id: 'private-' + i } });
    await tick();
    expect(proc.calls('thread/unsubscribe')).toHaveLength(2);
    expect(f.logs).toEqual([['error', late]]);
    expect(vi.getTimerCount()).toBe(0);
    await expect(f.pool.release()).rejects.toBe(proc.error);
    expect(proc.stops).toEqual([250]);
    proc.exit();
    await tick();
    await f.pool.release();
  });

  it('stdio ' + mode + ' 标准流缺失保留构造错误，清理失败可追踪到真正退出', async () => {
    const f = fixture();
    f.setup.mode = mode;
    f.setup.missing = mode === 'throw' ? 'stdin' : 'stdout';
    await expect(f.take()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: 'CLI 标准流不可用' });
    await tick();
    const proc = f.children[0];
    expect(f.logs).toEqual([['error', stdio]]);
    expect(proc.calls('initialize')).toEqual([]);
    await expect(f.pool.release()).rejects.toBe(proc.error);
    expect(proc.stops).toEqual([250]);
    proc.exit();
    await tick();
    await f.pool.release();
  });
}

function watch(promise: Promise<unknown>) {
  const outcome = { value: 'waiting' as unknown };
  void promise.then(() => { outcome.value = 'resolved'; }, error => { outcome.value = error; });
  return outcome;
}

it('explicit 同步失败只发起一次停止，重入、强制归还、账号释放均保留原拒绝', async () => {
  const f = fixture();
  const lease = await f.take();
  const proc = f.children[0];
  proc.mode = 'throw';
  let reentered: ReturnType<typeof watch> | undefined;
  proc.onStop = () => {
    proc.onStop = () => {};
    reentered = watch(f.pool.release(f.account.accountId));
  };
  const stopping = lease.release(true);
  const second = lease.release();
  expect(lease.rpc.closed).toBe(true);
  await expect(stopping).rejects.toBe(proc.error);
  await expect(second).rejects.toBe(proc.error);
  await tick();
  expect(reentered?.value).toBe(proc.error);
  expect(lease.rpc.stop()).toBe(lease.rpc.stop());
  await expect(lease.rpc.stop()).rejects.toBe(proc.error);
  expect(proc.stops).toEqual([250]);
  expect(f.logs).toEqual([]);
  proc.exit();
  await tick();
  await f.pool.release();
});

it('handoff 首位取消不误停，末位撤回释放槽位，旧失败回调不影响同名健康进程', async () => {
  const f = fixture();
  f.held.add('initialize');
  const a = new AbortController(), b = new AbortController();
  const first = f.take(a.signal), second = f.take(b.signal);
  await tick();
  const old = f.children[0];
  old.mode = 'reject';
  a.abort(fault('TIMEOUT', 'test'));
  await expect(first).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(old.stops).toEqual([]);
  b.abort();
  f.held.clear();
  const fresh = f.take();
  await expect(second).rejects.toMatchObject({ code: 'CANCELLED' });
  const live = await fresh;
  old.reply(old.calls('initialize')[0]);
  await tick();
  expect(old.calls('initialized')).toHaveLength(0);
  expect(old.stops).toEqual([250]);
  expect(f.logs).toEqual([['error', startup]]);
  expect(getEventListeners(a.signal, 'abort')).toHaveLength(0);
  expect(getEventListeners(b.signal, 'abort')).toHaveLength(0);
  const same = await f.take();
  expect(same.rpc).toBe(live.rpc);
  old.exit();
  await tick();
  const again = await f.take();
  expect(again.rpc).toBe(live.rpc);
  expect(f.children).toHaveLength(2);
  expect(f.children[1].stops).toHaveLength(0);
  await Promise.all([live.release(), same.release(), again.release()]);
  await f.pool.release();
  expect(f.children[1].stops).toEqual([250]);
});

it('handoff-late 握手已回复但未交接时撤回，停止失败不丢失也不覆盖取消', async () => {
  const f = fixture();
  f.held.add('initialize');
  const abort = new AbortController();
  const pending = f.take(abort.signal);
  await tick();
  const proc = f.children[0];
  proc.mode = 'throw';
  proc.reply(proc.calls('initialize')[0]);
  await Promise.resolve();
  abort.abort();
  await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  await tick();
  expect(proc.stops).toEqual([250]);
  expect(f.logs).toEqual([['error', startup]]);
  await expect(f.pool.release()).rejects.toBe(proc.error);
  proc.exit();
  await tick();
  await f.pool.release();
});

it('startup-error 启动拒绝和回收拒绝分别可见，后一次真实退出不重复报告', async () => {
  const f = fixture();
  f.held.add('initialize');
  const first = f.take(), second = f.take();
  await tick();
  const proc = f.children[0];
  proc.mode = 'reject';
  proc.refuse(proc.calls('initialize')[0]);
  await Promise.all([first, second].map(p => expect(p).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })));
  expect(f.logs).toEqual([['error', startup]]);
  await expect(f.pool.release()).rejects.toBe(proc.error);
  proc.exit();
  await tick();
  await f.pool.release();
  expect(f.logs).toHaveLength(1);
});

it('independent-open 十二次失败后新调用仍能开，旧退出只解除自己的登记', async () => {
  const f = fixture();
  const retired = new Set<Lease['rpc']>();
  for (let i = 0; i < 12; i++) {
    const lease = await f.take();
    const proc = f.children[i];
    expect(retired.has(lease.rpc)).toBe(false);
    retired.add(lease.rpc);
    proc.mode = 'reject';
    await expect(lease.release(true)).rejects.toBe(proc.error);
    expect(lease.rpc.closed).toBe(true);
    expect(proc.stops).toEqual([250]);
  }
  await tick();
  expect(f.children).toHaveLength(12);
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 12 });
  const opening = f.take();
  await expect(opening).resolves.toHaveProperty('rpc');
  const fresh = await opening;
  expect(retired.has(fresh.rpc)).toBe(false);
  expect(fresh.rpc.proc).toBe(f.children[12]);
  const other = await f.take(undefined, 'another-account');
  const elsewhere = await f.take(undefined, f.account.accountId, 'another-directory');
  f.children[5].exit();
  await tick();
  expect(remaining(f.pool)).toEqual({ groups: 3, all: 14 });
  const same = await f.take();
  expect(same.rpc).toBe(fresh.rpc);
  await expect(same.rpc.call('probe', {})).resolves.toEqual({});
  expect(f.children.slice(12).map(c => c.stops.length)).toEqual([0, 0, 0]);
  await expect(f.pool.release(f.account.accountId)).rejects.toBe(f.children[0].error);
  expect(f.children.slice(12).map(c => c.stops.length)).toEqual([1, 0, 1]);
  await expect(other.rpc.call('probe', {})).resolves.toEqual({});
  for (const proc of f.children.slice(0, 12)) proc.exit();
  await Promise.all([fresh.release(), same.release(), other.release(), elsewhere.release()]);
  await f.pool.release();
  expect(f.children.every(c => c.stops.length === 1)).toBe(true);
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
  expect(f.logs).toEqual([]);
});

for (const mode of ['throw', 'reject'] as const) {
  it('log ' + mode + ' 日志通道重入并失败，复用原停止失败且不泄露对端信息', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fixture();
    const lease = await f.take();
    const proc = f.children[0];
    proc.mode = mode;
    const seen: ReturnType<typeof watch>[] = [];
    f.setup.onLog = () => {
      seen.push(watch(f.pool.release()), watch(f.take()));
      if (mode === 'throw') throw Error('private-log');
      return Promise.reject(Error('private-log'));
    };
    await lease.release();
    vi.advanceTimersByTime(10);
    await tick();
    expect(f.logs).toEqual([['error', idle]]);
    expect(seen[0].value).toBe(proc.error);
    expect(seen[1].value).toBe('resolved');
    expect(f.children).toHaveLength(2);
    expect(f.children[1].stops).toEqual([]);
    expect(proc.stops).toEqual([250]);
    proc.exit();
    await tick();
    await f.pool.release();
  });
}

it('timeout-late 注销五秒超时后排空，其他租户正常应答，最后归还才转交停止错误', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  f.held.add('thread/start');
  f.held.add('thread/unsubscribe');
  const first = await f.take(), other = await f.take();
  const proc = f.children[0];
  proc.mode = 'throw';
  await abandon(first);
  await first.release();
  proc.reply(proc.calls('thread/start')[0], { thread: { id: 'late' } });
  await vi.advanceTimersByTimeAsync(4999);
  const before = await f.take();
  expect(before.rpc).toBe(other.rpc);
  await before.release();
  await vi.advanceTimersByTimeAsync(1);
  const fresh = await f.take();
  expect(fresh.rpc).not.toBe(other.rpc);
  expect(proc.stops).toEqual([]);
  await expect(other.rpc.call('probe', {})).resolves.toEqual({});
  await expect(other.release()).rejects.toBe(proc.error);
  expect(proc.stops).toEqual([250]);
  expect(f.logs).toEqual([]);
  proc.reply(proc.calls('thread/unsubscribe')[0]);
  proc.exit();
  await tick();
  expect(f.children[1].stops).toEqual([]);
  await fresh.release();
  await f.pool.release();
  expect(vi.getTimerCount()).toBe(0);
});

it('driver-drain 账号释放与 dispose 等同批收尾，慢退出不能被先到拒绝越过', async () => {
  const f = fixture();
  const driver = createCodexDriver(f.ctx);
  await driver.quota!(f.account);
  await driver.quota!({ ...f.account, accountId: 'other' });
  const [first, other] = f.children;
  first.mode = 'reject';
  other.mode = 'hold';
  const scoped = watch(driver.release(f.account.accountId));
  const all = watch(driver.dispose());
  await tick();
  expect(scoped.value).toBe(first.error);
  expect(all.value).toBe('waiting');
  expect([first.stops, other.stops]).toEqual([[250], [250]]);
  other.exit();
  await tick();
  expect(all.value).toBe(first.error);
  await expect(driver.dispose()).rejects.toBe(first.error);
  first.exit();
  await tick();
  await driver.dispose();
  expect(f.logs).toEqual([]);
  expect([first.stops, other.stops]).toEqual([[250], [250]]);
});

it('lost-exit 已拒绝的退出观察不冒充成功，晚到注销拒绝与 stop 只归同一笔', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  f.held.add('thread/start');
  f.held.add('thread/unsubscribe');
  const lease = await f.take();
  const proc = f.children[0];
  proc.mode = 'reject';
  await abandon(lease);
  await lease.release();
  proc.reply(proc.calls('thread/start')[0], { thread: { id: 'lost' } });
  expect(proc.calls('thread/unsubscribe')).toHaveLength(1);
  proc.lose(Error('private-exit'));
  await tick();
  expect(f.logs).toEqual([['error', 'Codex 进程退出未确认']]);
  expect(lease.rpc.closed).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  await expect(f.pool.release()).rejects.toBe(proc.error);
  const replacement = await f.take();
  expect(replacement.rpc.proc).toBe(f.children[1]);
  await replacement.release(true);
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 1 });
  expect(proc.stops).toEqual([250]);
});

it('premature stop 返回成功但退出仍未确认时拒绝假回收，退出到达后可恢复', async () => {
  const f = fixture();
  const lease = await f.take();
  const proc = f.children[0];
  proc.mode = 'noExit';
  await expect(lease.release(true)).rejects.toMatchObject({
    code: 'ENGINE_UNAVAILABLE', message: 'Codex 进程退出未确认',
  });
  await expect(f.pool.release()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 1 });
  expect(proc.stops).toEqual([250]);
  proc.exit();
  await tick();
  const fresh = await f.take();
  expect(fresh.rpc.proc).toBe(f.children[1]);
  await fresh.release(true);
  await f.pool.release();
  expect(f.logs).toEqual([]);
});

it('listeners 停止失败清空监听和未决 RPC，同步抛错与异步拒绝不覆盖显式结果', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  f.held.add('pending');
  const lease = await f.take();
  const proc = f.children[0];
  proc.mode = 'reject';
  const signal = new AbortController().signal;
  const notices: string[] = [];
  for (const key of ['throw', 'reject', 'ok']) lease.rpc.listeners.set(key, {
    update() {}, async request() { return {}; },
    gone(error) {
      notices.push(key + ':' + error.message);
      if (key === 'throw') throw Error('private-callback');
      if (key === 'reject') return Promise.reject(Error('private-callback'));
    },
  });
  const pending = watch(lease.rpc.call('pending', {}, 30000, undefined, signal));
  await expect(lease.release(true)).rejects.toBe(proc.error);
  await tick();
  expect(notices).toEqual(['throw:引擎进程连接已关闭', 'reject:引擎进程连接已关闭', 'ok:引擎进程连接已关闭']);
  expect(lease.rpc.listeners.size).toBe(0);
  expect(lease.rpc.onGlobal).toBeUndefined();
  expect(lease.rpc.onLateResult).toBeUndefined();
  expect(pending.value).toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '引擎进程连接已关闭' });
  expect(vi.getTimerCount()).toBe(0);
  expect(getEventListeners(signal, 'abort')).toEqual([]);
  expect(f.logs).toEqual(Array(2).fill(['error', '引擎进程断开监听回调失败']));
  proc.exit();
  await tick();
  expect(notices).toHaveLength(3);
  await f.pool.release();
});

it('pending-open 停止挂起时无自动重开或重试，独立新调用不占旧槽且等退出后才完成停止', async () => {
  const f = fixture();
  const pending: Promise<void>[] = [];
  const order: string[] = [];
  for (let i = 0; i < 12; i++) {
    const lease = await f.take();
    const proc = f.children[i];
    proc.mode = 'hold';
    if (!i) void proc.exited.then(() => { order.push('exit'); });
    pending.push(lease.release(true).then(() => { if (!i) order.push('release'); }));
  }
  await tick();
  expect(f.children).toHaveLength(12);
  expect(f.children.every(c => c.stops.length === 1)).toBe(true);
  expect(order).toEqual([]);
  const opening = f.take();
  await expect(opening).resolves.toHaveProperty('rpc');
  const next = await opening;
  expect(next.rpc.proc).toBe(f.children[12]);
  f.children[0].exit();
  await pending[0];
  expect(order).toEqual(['exit', 'release']);
  expect(remaining(f.pool)).toEqual({ groups: 1, all: 12 });
  for (const child of f.children.slice(1, 12)) child.exit();
  await Promise.all(pending);
  expect(remaining(f.pool)).toEqual({ groups: 1, all: 1 });
  await next.release(true);
  await f.pool.release();
  expect(f.children.every(c => c.stops.length === 1)).toBe(true);
});

it('account-scope 空账号值不会被当作释放全部，其他账号仍能正常应答', async () => {
  const f = fixture();
  const live = await f.take();
  const empty = await f.take(undefined, '');
  f.pool.rates.set('', { at: 1, windows: [] });
  f.pool.rates.set(f.account.accountId, { at: 2, windows: [] });
  await f.pool.release('');
  expect(f.children.map(c => c.stops.length)).toEqual([0, 1]);
  expect([...f.pool.rates.keys()]).toEqual([f.account.accountId]);
  const next = await f.take();
  expect(next.rpc).toBe(live.rpc);
  await expect(live.rpc.call('probe', {})).resolves.toEqual({});
  await Promise.all([live.release(), next.release(), empty.release()]);
  await f.pool.release();
  expect(f.children.map(c => c.stops.length)).toEqual([1, 1]);
});

it('release-race 空闲漏窗触发后再释放，停止未返回前不能宣告完成', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  const lease = await f.take();
  const proc = f.children[0];
  proc.mode = 'hold';
  await lease.release();
  vi.advanceTimersByTime(10);
  const a = watch(f.pool.release(f.account.accountId));
  const b = watch(f.pool.release());
  await tick();
  expect([a.value, b.value]).toEqual(['waiting', 'waiting']);
  expect(proc.stops).toEqual([250]);
  proc.lose(proc.error);
  await tick();
  expect([a.value, b.value]).toEqual([proc.error, proc.error]);
  expect(f.logs).toEqual([['error', idle]]);
  await expect(f.pool.release()).rejects.toBe(proc.error);
  expect(proc.stops).toEqual([250]);
});

it('slots 失败进程退出前仍可复用同组健康租户，排队撤销后仍可用满十二槽', async () => {
  const f = fixture();
  const leases = await Promise.all(Array.from({ length: 12 }, () => f.take()));
  const abort = new AbortController();
  const queued = f.take(abort.signal);
  abort.abort();
  await expect(queued).rejects.toMatchObject({ code: 'CANCELLED' });
  const old = f.children[0];
  old.mode = 'throw';
  await expect(leases[0].release(true)).resolves.toBeUndefined();
  await leases[1].release();
  await leases[2].release();
  expect(old.stops).toEqual([]);
  await expect(leases[3].release()).rejects.toBe(old.error);
  await leases[4].release();
  const live = await f.take();
  expect(live.rpc).toBe(leases[4].rpc);
  old.exit();
  await tick();
  const more = await Promise.all(Array.from({ length: 4 }, () => f.take()));
  const extra = f.take();
  const queuedAgain = watch(extra);
  await tick();
  expect(queuedAgain.value).toBe('waiting');
  expect(f.children).toHaveLength(4);
  await live.release();
  await (await extra).release();
  await Promise.all([...leases.slice(5), ...more].map(l => l.release()));
  await f.pool.release();
  expect(f.children.map(c => c.stops)).toEqual([[250], [250], [250], [250]]);
});

function remaining(pool: CodexPool) {
  return { groups: (Reflect.get(pool, 'groups') as Map<unknown, unknown>).size,
    all: (Reflect.get(pool, 'all') as Map<unknown, unknown>).size };
}

for (const event of ['exit-first', 'reject-first']) {
  it('single-late ' + event + ' 单条迟到与一次注销拒绝，真实退出才解登记，旧回调不串新租户', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fixture();
    f.held.add('thread/start');
    const lease = await f.take();
    const old = f.children[0];
    old.mode = 'manual';
    await abandon(lease);
    await lease.release();
    old.reply(old.calls('thread/start')[0], { thread: { id: 'old' } });
    await tick();
    expect(old.calls('thread/unsubscribe').map(req => req.params)).toEqual([{ threadId: 'old' }]);
    expect(old.stops).toEqual([250]);
    expect(lease.rpc.closed).toBe(true);
    expect(remaining(f.pool)).toEqual({ groups: 0, all: 1 });
    expect(vi.getTimerCount()).toBe(0);
    if (event === 'exit-first') {
      old.exit();
      await tick();
      expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
      expect(f.logs).toEqual([]);
    } else {
      old.rejectStop();
      await tick();
      expect(remaining(f.pool)).toEqual({ groups: 0, all: 1 });
      expect(f.logs).toEqual([['error', late]]);
      await expect(f.pool.release(f.account.accountId)).rejects.toBe(old.error);
    }
    const replacement = await f.take();
    expect(replacement.rpc.proc).toBe(f.children[1]);
    if (event === 'exit-first') old.rejectStop();
    else old.exit();
    await tick();
    expect(f.logs).toEqual([['error', late]]);
    expect(old.stops).toEqual([250]);
    expect(remaining(f.pool)).toEqual({ groups: 1, all: 1 });
    expect(f.children[1].stops).toEqual([]);
    await expect(replacement.rpc.call('probe', {})).resolves.toEqual({});
    const next = await f.take();
    expect(next.rpc).toBe(replacement.rpc);
    await Promise.all([replacement.release(), next.release()]);
    await f.pool.release();
    expect(f.children[1].stops).toEqual([250]);
    expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
  });
}

it('tenant-reject 注销拒绝时 B 继续使用，显式末租约与账号释放都观察原拒绝', async () => {
  const f = fixture();
  f.held.add('thread/start');
  const first = await f.take(), b = await f.take();
  const proc = f.children[0];
  proc.mode = 'reject';
  await abandon(first);
  await first.release();
  proc.reply(proc.calls('thread/start')[0], { thread: { id: 'old' } });
  await tick();
  expect(proc.calls('thread/unsubscribe')).toHaveLength(1);
  expect(proc.stops).toEqual([]);
  await expect(b.rpc.call('probe', {})).resolves.toEqual({});
  await expect(b.release()).rejects.toBe(proc.error);
  await expect(f.pool.release(f.account.accountId)).rejects.toBe(proc.error);
  expect(proc.stops).toEqual([250]);
  expect(f.logs).toEqual([]);
  proc.exit();
  await tick();
  await f.pool.release();
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
});

it('idle-exit-first 空闲停止前已挂退出观察，先退出再拒绝仍上报一次', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  const lease = await f.take();
  const proc = f.children[0];
  proc.mode = 'manual';
  await lease.release();
  vi.advanceTimersByTime(10);
  await tick();
  expect(proc.stops).toEqual([250]);
  proc.exit();
  await tick();
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
  expect(f.logs).toEqual([]);
  proc.rejectStop();
  await tick();
  expect(f.logs).toEqual([['error', idle]]);
  await f.pool.release();
});

it('scope-race spawn 内同步重入账号释放时仍等待本次停止，不能漏报失败', async () => {
  const f = fixture();
  f.setup.mode = 'manual';
  const releases: ReturnType<typeof watch>[] = [];
  f.setup.onSpawn = () => { releases.push(watch(f.pool.release(f.account.accountId))); };
  const started = watch(f.take());
  await tick();
  const proc = f.children[0];
  expect(started.value).toMatchObject({ code: 'CANCELLED' });
  expect(proc.calls('initialize')).toHaveLength(0);
  expect(releases[0].value).toBe('waiting');
  expect(proc.stops).toEqual([250]);
  proc.rejectStop();
  await tick();
  expect(releases[0].value).toBe(proc.error);
  await expect(f.pool.release()).rejects.toBe(proc.error);
  proc.exit();
  await tick();
  await f.pool.release();
});

it('explicit-late 显式停止引起的注销失败不重复报告，也不吞掉等待方的错误', async () => {
  const f = fixture();
  f.held.add('thread/start');
  f.held.add('thread/unsubscribe');
  const lease = await f.take();
  const proc = f.children[0];
  proc.mode = 'reject';
  await abandon(lease);
  proc.reply(proc.calls('thread/start')[0], { thread: { id: 'late' } });
  await expect(lease.release(true)).rejects.toBe(proc.error);
  await tick();
  expect(f.logs).toEqual([]);
  expect(proc.stops).toEqual([250]);
  proc.exit();
  await tick();
  await f.pool.release();
});

it('already-exited 已确认退出的旧进程不能再发停止，晚归还不得动同号替代者', async () => {
  const f = fixture();
  const lease = await f.take();
  const old = f.children[0];
  old.exit();
  await tick();
  const replacement = await f.take();
  expect(replacement.rpc.proc).toBe(f.children[1]);
  await lease.release(true);
  expect(f.children.map(proc => proc.stops.length)).toEqual([0, 0]);
  await expect(replacement.rpc.call('probe', {})).resolves.toEqual({});
  await replacement.release(true);
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
});

it('stdio-lost 构造失败时 exited 与 stop 同拒绝，保留原构造错误和未确认归属', async () => {
  const f = fixture();
  f.setup.mode = 'hold';
  f.setup.missing = 'stdout';
  await expect(f.take()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: 'CLI 标准流不可用' });
  const proc = f.children[0];
  proc.lose(proc.error);
  await tick();
  expect(f.logs).toEqual([['error', stdio]]);
  await expect(f.pool.release()).rejects.toBe(proc.error);
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 1 });
  expect(proc.stops).toEqual([250]);
});

it('async-report 日志回调返回的拒绝被接收，回调不能延迟停止结果', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  const lease = await f.take();
  const proc = f.children[0];
  proc.mode = 'reject';
  let sink: ((e: Error) => void) | undefined;
  f.setup.onLog = () => ({
    then(_ok: () => void, reject: (e: Error) => void) { sink = reject; },
  });
  await lease.release();
  vi.advanceTimersByTime(10);
  await tick();
  expect(sink).toBeTypeOf('function');
  const observed = watch(f.pool.release());
  await tick();
  expect(observed.value).toBe(proc.error);
  sink!(Error('private-log'));
  await tick();
  expect(f.logs).toEqual([['error', idle]]);
  proc.exit();
  await tick();
  await f.pool.release();
});

it('chat-open 独占 chat 与 fork 的临时 open 均可继续创建，旧失败回调不串号', async () => {
  const f = fixture();
  const chat = () => f.pool.acquire(f.account, f.cwd, 'chat');
  const active = await Promise.all(Array.from({ length: 13 }, chat));
  expect(new Set(active.map(l => l.rpc)).size).toBe(13);
  for (const [i, lease] of active.slice(0, 12).entries()) {
    f.children[i].mode = 'reject';
    await expect(lease.release()).rejects.toBe(f.children[i].error);
  }
  const opening = chat();
  await expect(opening).resolves.toHaveProperty('rpc');
  const next = await opening;
  const fork = f.pool.open(f.account, f.cwd);
  await expect(fork).resolves.toHaveProperty('proc');
  const worker = await fork;
  const other = await f.take();
  expect(next.rpc.proc).toBe(f.children[13]);
  expect(worker.proc).toBe(f.children[14]);
  expect(other.rpc.proc).toBe(f.children[15]);
  for (const proc of f.children.slice(0, 12)) proc.exit();
  await tick();
  expect(remaining(f.pool)).toEqual({ groups: 1, all: 4 });
  for (const rpc of [active[12].rpc, next.rpc, worker, other.rpc]) {
    await expect(rpc.call('probe', {})).resolves.toEqual({});
  }
  await Promise.all([active[12].release(), next.release(), worker.stop(), other.release(true)]);
  await f.pool.release();
  expect(f.children.every(c => c.stops.length === 1)).toBe(true);
});

it('wait-before 等待者仅交还启动槽，账号释放自己等待拒绝', async () => {
  const f = fixture();
  f.held.add('initialize');
  const a = new AbortController(), b = new AbortController();
  const first = f.take(a.signal), second = f.take(b.signal);
  await tick();
  const proc = f.children[0];
  proc.mode = 'manual';
  expect(getEventListeners(a.signal, 'abort')).toHaveLength(1);
  a.abort();
  await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(getEventListeners(a.signal, 'abort')).toEqual([]);
  expect(proc.stops).toEqual([]);
  const releasing = watch(f.pool.release(f.account.accountId));
  await expect(second).rejects.toMatchObject({ code: 'CANCELLED' });
  await tick();
  expect(getEventListeners(b.signal, 'abort')).toEqual([]);
  expect(releasing.value).toBe('waiting');
  expect(proc.stops).toEqual([250]);
  proc.rejectStop();
  await tick();
  expect(releasing.value).toBe(proc.error);
  expect(f.logs).toEqual([]);
  proc.exit();
  await tick();
  await f.pool.release();
});

it('wait-after 交接后取消已无等待监听，停止拒绝只到显式归还方', async () => {
  const f = fixture();
  const ctl = new AbortController();
  const lease = await f.take(ctl.signal);
  const proc = f.children[0];
  proc.mode = 'reject';
  expect(getEventListeners(ctl.signal, 'abort')).toEqual([]);
  ctl.abort();
  await expect(lease.rpc.call('probe', {})).resolves.toEqual({});
  expect(proc.stops).toEqual([]);
  await expect(lease.release(true)).rejects.toBe(proc.error);
  expect(proc.stops).toEqual([250]);
  expect(f.logs).toEqual([]);
  proc.exit();
  await tick();
  await f.pool.release();
});

it('closed-worker RPC 已开始关闭、退出未到时不能再接新租约', async () => {
  const f = fixture();
  const lease = await f.take();
  const old = f.children[0];
  old.mode = 'hold';
  const stopping = lease.rpc.stop();
  const pending = f.take();
  await expect(pending).resolves.toHaveProperty('rpc');
  const replacement = await pending;
  expect(replacement.rpc.proc).toBe(f.children[1]);
  old.exit();
  await stopping;
  await lease.release();
  expect(old.stops).toEqual([250]);
  await expect(replacement.rpc.call('probe', {})).resolves.toEqual({});
  await replacement.release(true);
  await f.pool.release();
});

const disconnected = '引擎会话关闭失败（断连）';
const timedOut = '引擎会话关闭失败（取消超时）';
const unconfirmed = 'Codex 进程退出未确认';
type Harness = ReturnType<typeof fixture>;
function spec(f: Harness, sessionId: string, kind: 'chat' | 'delegate' = 'delegate'): DriverStart {
  return testDriverStart('codex', {
    cwd: f.cwd, sessionId, account: f.account, systemPrompt: '', kind, unattended: false, ephemeral: false,
    resources: { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: [] },
  });
}

function liveFixture() {
  const f = fixture();
  f.held.add('thread/start');
  const driver = createCodexDriver(f.ctx);
  const exits: string[] = [];
  const open = async (id: string, kind: 'chat' | 'delegate' = 'delegate') => {
    const opened = driver.start(spec(f, id, kind), e => { if (e.kind === 'exit') exits.push(id); });
    await tick();
    const proc = f.children.at(-1)!;
    proc.reply(proc.calls('thread/start').at(-1)!, { thread: { id } });
    return opened;
  };
  return { ...f, open, driver, exits };
}

it('live-owner 同进程两租户断连只记同因一次，同号替代可复用原线程名', async () => {
  const f = liveFixture();
  const a = await f.open('a'), b = await f.open('b');
  expect(f.children).toHaveLength(1);
  const old = f.children[0];
  old.mode = 'reject';
  old.lose(old.error);
  await tick();
  expect(f.exits).toEqual(['a', 'b']);
  expect(f.logs).toEqual([['error', unconfirmed]]);
  await expect(a.close()).resolves.toBeUndefined();
  await expect(b.close()).rejects.toBe(old.error);
  await expect(f.driver.release(f.account.accountId)).rejects.toBe(old.error);
  const fresh = await f.open('b');
  expect(f.children[1].stops).toEqual([]);
  expect(f.children[1].calls('thread/start')).toHaveLength(1);
  await fresh.close();
  await expect(f.driver.dispose()).rejects.toBe(old.error);
  expect([old.stops, f.children[1].stops]).toEqual([[250], [250]]);
  expect(f.logs).toEqual([['error', unconfirmed]]);
});

it('live-distinct 退出观察与会话关闭分别失败时各记一次，等待方仍得原错', async () => {
  const f = liveFixture();
  const session = await f.open('active');
  const proc = f.children[0];
  proc.mode = 'throw';
  proc.lose(Error('private-exit'));
  await tick();
  expect(f.logs).toEqual([['error', unconfirmed], ['error', disconnected]]);
  expect(f.exits).toEqual(['active']);
  await expect(session.close()).rejects.toBe(proc.error);
  await expect(f.driver.dispose()).rejects.toBe(proc.error);
  expect(proc.stops).toEqual([250]);
});

it('chat-fork 独占 chat 和 fork 都验证真实退出，线程关闭通知直接触发后台收尾', async () => {
  const f = liveFixture();
  const chat = await f.open('main', 'chat');
  f.setup.mode = 'noExit';
  f.held.add('thread/fork');
  const fork = chat.fork!({ dropTurns: 0 });
  await tick();
  const [main, temp] = f.children;
  expect(temp.calls('thread/fork')[0].params.threadId).toBe('main');
  temp.reply(temp.calls('thread/fork')[0], { thread: { id: 'forked' } });
  await expect(fork).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: unconfirmed });
  expect(main.stops).toEqual([]);
  expect(temp.stops).toEqual([250]);
  temp.exit();
  await tick();
  main.mode = 'noExit';
  main.send({ method: 'thread/closed', params: { threadId: 'main' } });
  await tick();
  expect(f.exits).toEqual(['main']);
  expect(f.logs).toEqual([['error', disconnected]]);
  await expect(chat.close()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: unconfirmed });
  expect(main.stops).toEqual([250]);
  main.exit();
  await tick();
  await f.driver.dispose();
});

// 不启动 Agy 驱动或写登录目录。沿用其 acp=true、无 own 和共用 Session 的调用方式。
function agyFixture() {
  const f = fixture();
  const rpc = new Rpc(f.ctx, f.ctx.cli!, [], f.cwd, {}, true);
  const proc = f.children[0];
  const events: string[] = [];
  class MockAgySession extends Session {
    cancels = 0;
    constructor() {
      super('agy', f.ctx, spec(f, 'agy'), e => { events.push(e.kind); }, { first: 5, cancel: 7 });
    }
    async prompt() { this.begin({ turnId: 'turn', messages: [] }); }
    async steer() {}
    async compact() {}
    update() {}
    async request() { return {}; }
    protected cancel() { this.cancels++; }
    protected async release() {
      rpc.listeners.delete('agy');
      await rpc.stop();
    }
  }
  const session = new MockAgySession();
  rpc.listeners.set('agy', session);
  return { ...f, rpc, proc, events, session };
}

for (const mode of ['throw', 'reject'] as const) {
  it('direct-gone ' + mode + ' 直接断开关闭失败和日志重入不丢原错', async () => {
    const f = agyFixture();
    f.proc.mode = mode;
    const loss = fault('ENGINE_UNAVAILABLE', 'private-disconnect');
    f.setup.onLog = () => {
      if (f.logs.length === 1) f.session.gone(loss);
      if (mode === 'throw') throw Error('private-log');
      return Promise.reject(Error('private-log'));
    };
    f.session.gone(loss);
    f.session.gone(loss);
    await tick();
    expect(f.logs).toEqual([['error', disconnected]]);
    expect(f.events).toEqual(['exit']);
    await expect(f.session.close()).rejects.toBe(f.proc.error);
    expect(f.proc.stops).toEqual([250]);
    expect(f.rpc.listeners.size).toBe(0);
    f.proc.exit();
    await tick();
    expect(f.logs).toHaveLength(1);
  });

  it('cancel-close ' + mode + ' 取消超时自动关闭，明确等待仍收到同一拒绝', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = agyFixture();
    f.proc.mode = mode;
    await f.session.prompt();
    vi.advanceTimersByTime(11);
    expect(f.session.cancels).toBe(1);
    expect(f.proc.stops).toEqual([]);
    vi.advanceTimersByTime(1);
    await tick();
    expect(f.events.filter(k => k === 'turn.end' || k === 'exit')).toEqual(['turn.end', 'exit']);
    expect(f.logs).toEqual([['error', timedOut]]);
    f.session.gone(fault('ENGINE_UNAVAILABLE', 'private-late'));
    await expect(f.session.close()).rejects.toBe(f.proc.error);
    expect(f.logs).toHaveLength(1);
    expect(f.proc.stops).toEqual([250]);
    expect(vi.getTimerCount()).toBe(0);
    f.proc.exit();
  });
}

it('nonpool-disconnect 非池化 Agy 的断连会观察关闭拒绝，成功仍遵守非池原停止语义', async () => {
  const f = agyFixture();
  f.proc.mode = 'reject';
  f.proc.lose(f.proc.error);
  await tick();
  expect(f.logs).toEqual([['error', disconnected]]);
  await expect(f.session.close()).rejects.toBe(f.proc.error);
  expect(f.events).toEqual(['exit']);
  expect(f.proc.stops).toEqual([250]);
  const next = agyFixture();
  next.proc.mode = 'noExit';
  await expect(next.session.close()).resolves.toBeUndefined();
  expect(next.logs).toEqual([]);
  next.proc.exit();
});

it('nonpool-listeners 非池化断流先隔离同步抛错和异步拒绝，其他监听仍收到通知', async () => {
  const f = fixture();
  const rpc = new Rpc(f.ctx, f.ctx.cli!, [], f.cwd, {}, true);
  const proc = f.children[0];
  const received: string[] = [];
  for (const id of ['throw', 'reject', 'normal']) rpc.listeners.set(id, {
    update() {}, async request() { return {}; },
    gone(error) {
      received.push(id + ':' + error.message);
      if (id === 'throw') throw Error('private-gone');
      if (id === 'reject') return Promise.reject(Error('private-gone'));
    },
  });
  f.setup.onLog = () => Promise.reject(Error('private-log'));
  expect(() => proc.child.emit('error', Error('private-stream'))).not.toThrow();
  await tick();
  expect(received).toEqual(['throw:引擎进程连接已关闭', 'reject:引擎进程连接已关闭', 'normal:引擎进程连接已关闭']);
  expect(f.logs).toEqual(Array(2).fill(['error', '引擎进程断开监听回调失败']));
  expect(rpc.listeners.size).toBe(0);
  proc.exit();
  await tick();
  expect(received).toHaveLength(3);
});

it('explicit-session 已由显式关闭方接收时，断连不再领同一任务', async () => {
  const f = agyFixture();
  f.proc.mode = 'reject';
  const task = f.session.close();
  f.session.gone(fault('ENGINE_UNAVAILABLE', 'private-lost'));
  await expect(task).rejects.toBe(f.proc.error);
  await tick();
  expect(f.logs).toEqual([]);
  expect(f.session.close()).toBe(task);
  expect(f.proc.stops).toEqual([250]);
  f.proc.exit();
});

it('session-report 观察日志 thenable 的拒绝但不延迟或覆盖会话关闭', async () => {
  const f = agyFixture();
  f.proc.mode = 'reject';
  let rejectLog: ((e: Error) => void) | undefined;
  f.setup.onLog = () => ({
    then(_ok: () => void, reject: (e: Error) => void) { rejectLog = reject; },
  });
  f.session.gone(fault('ENGINE_UNAVAILABLE', 'private-lost'));
  await tick();
  expect(rejectLog).toBeTypeOf('function');
  const result = watch(f.session.close());
  await tick();
  expect(result.value).toBe(f.proc.error);
  rejectLog!(Error('private-sink'));
  await tick();
  expect(f.logs).toEqual([['error', disconnected]]);
  f.proc.exit();
});

for (const reason of ['gone', 'timeout']) {
  it('sync-close ' + reason + ' 关闭入口在返回 Promise 前抛错也只观察一次', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = agyFixture();
    const loss = fault('ENGINE_UNAVAILABLE', 'private');
    const close = vi.spyOn(f.session, 'close').mockImplementation(() => { throw f.proc.error; });
    f.setup.onLog = () => { if (f.logs.length === 1) f.session.gone(loss); throw Error('private-log'); };
    if (reason === 'gone') expect(() => f.session.gone(loss)).not.toThrow();
    else {
      await f.session.prompt();
      expect(() => vi.advanceTimersByTime(12)).not.toThrow();
    }
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
    expect(f.logs).toEqual([['error', reason === 'gone' ? disconnected : timedOut]]);
    close.mockRestore();
    await f.session.close();
    expect(f.proc.stops).toEqual([250]);
  });
}

for (const state of ['confirmed', 'lost']) {
  it('handoff-state ' + state + ' 交接期间仅在该对象确认退出后沿用已退出文案', async () => {
    const f = fixture();
    f.held.add('initialize');
    const first = watch(f.take()), second = watch(f.take());
    await tick();
    const proc = f.children[0];
    proc.mode = 'reject';
    proc.reply(proc.calls('initialize')[0]);
    await Promise.resolve();
    if (state === 'confirmed') proc.exit();
    else proc.lose(proc.error);
    await tick();
    expect(first.value).toMatchObject({
      code: 'ENGINE_UNAVAILABLE', message: state === 'confirmed' ? '进程已退出' : '进程不可用',
    });
    if (state === 'confirmed') {
      expect(second.value).toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: '进程已退出' });
      expect(proc.stops).toEqual([]);
      expect(f.logs).toEqual([]);
      expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
    } else {
      expect(second.value).toBe(proc.error);
      expect(proc.stops).toEqual([250]);
      expect(f.logs).toEqual([['error', unconfirmed]]);
      expect(remaining(f.pool)).toEqual({ groups: 0, all: 1 });
    }
  });
}

it('confirmed-event 退出通知沿用原文案，迟归还不重复停止', async () => {
  const f = fixture();
  const lease = await f.take();
  const received: string[] = [];
  lease.rpc.listeners.set('confirmed', {
    update() {}, async request() { return {}; },
    gone(error) { received.push(error.message); },
  });
  f.children[0].exit();
  await tick();
  expect(received).toEqual(['引擎进程已退出']);
  await lease.release();
  expect(f.children[0].stops).toEqual([]);
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
});

it('same-error 两个同号 RPC 收到同一错误对象，日志重入释放仍各自归属一次', async () => {
  const f = liveFixture();
  const left = await f.open('left', 'chat'), right = await f.open('right', 'chat');
  const reason = Error('private-shared');
  const releases: ReturnType<typeof watch>[] = [];
  f.setup.onLog = () => {
    releases.push(watch(f.driver.dispose()));
    return Promise.reject(Error('private-log'));
  };
  for (const child of f.children) {
    child.mode = 'hold';
    child.lose(reason);
  }
  await tick();
  expect(f.logs).toEqual([['error', unconfirmed], ['error', unconfirmed]]);
  expect(f.exits.sort()).toEqual(['left', 'right']);
  expect(f.children.map(c => c.stops)).toEqual([[250], [250]]);
  expect(releases).toHaveLength(2);
  for (const release of releases) expect(release.value).toBe(reason);
  for (const session of [left, right]) await expect(session.close()).rejects.toBe(reason);
  await expect(f.driver.dispose()).rejects.toBe(reason);
  expect(f.logs).toHaveLength(2);
});

it('text-reopen 文本模式二次启动同步重入释放仍等新对象的停止结果', async () => {
  const f = fixture();
  f.held.add('config/read');
  const pending = watch(f.pool.acquire(f.account, f.cwd, 'text'));
  await tick();
  const first = f.children[0];
  expect(first.calls('config/read')).toHaveLength(1);
  const releases: ReturnType<typeof watch>[] = [];
  f.setup.mode = 'manual';
  f.setup.onSpawn = () => { releases.push(watch(f.pool.release(f.account.accountId))); };
  first.reply(first.calls('config/read')[0], { config: { mcp_servers: { private: {} } } });
  await tick();
  const second = f.children[1];
  expect(first.stops).toEqual([250]);
  expect(pending.value).toMatchObject({ code: 'CANCELLED' });
  expect(releases[0].value).toBe('waiting');
  expect(second.calls('initialize')).toEqual([]);
  expect(second.stops).toEqual([250]);
  second.rejectStop();
  await tick();
  expect(releases[0].value).toBe(second.error);
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 1 });
  second.exit();
  await tick();
  await f.pool.release();
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
});

if (process.env.COSYEE_POOL_STOP_PERF === '1') it('stop-cost 模拟管道入池和后台回收', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  f.held.add('thread/start');
  const stats = (samples: number[]) => {
    samples.sort((a, b) => a - b);
    return [0.5, 0.95].map(p => +(1000 * samples[Math.ceil(samples.length * p) - 1]).toFixed(2));
  };
  let stopped = 0, lateCalls = 0;
  const consume = () => {
    const child = f.children.pop()!;
    if (child.stops.length === 1) stopped++;
    lateCalls += child.calls('thread/unsubscribe').length;
  };
  async function ordinary(cold: boolean, n: number, warmup: number) {
    const samples: number[] = [];
    for (let i = -warmup; i < n; i++) {
      const at = performance.now();
      await (await f.take()).release(cold);
      if (i >= 0) samples.push(performance.now() - at);
      if (cold) consume();
    }
    return stats(samples);
  }
  async function cleanup(delayed: boolean) {
    const samples: number[] = [];
    for (let i = -200; i < 1000; i++) {
      const lease = await f.take();
      const proc = f.children[0];
      if (delayed) {
        const control = new AbortController();
        const pending = lease.rpc.call('thread/start', {}, 30000, undefined, control.signal);
        control.abort();
        await pending.catch(() => {});
      }
      await lease.release();
      const at = performance.now();
      if (delayed) proc.reply(proc.calls('thread/start')[0], { thread: { id: 'late' } });
      else vi.advanceTimersByTime(10);
      await tick();
      if (i >= 0) samples.push(performance.now() - at);
      consume();
    }
    return stats(samples);
  }
  const cold = await ordinary(true, 1000, 200);
  const hot = await ordinary(false, 10000, 1000);
  expect(f.children).toHaveLength(1);
  await f.pool.release();
  consume();
  const idleCost = await cleanup(false), lateCost = await cleanup(true);
  expect([stopped, lateCalls, f.logs.length, vi.getTimerCount()]).toEqual([3601, 1200, 0, 0]);
  expect(remaining(f.pool)).toEqual({ groups: 0, all: 0 });
  console.log('cost-us', JSON.stringify({ cold, hot, idleCost, lateCost, stopped, lateCalls }));
});
