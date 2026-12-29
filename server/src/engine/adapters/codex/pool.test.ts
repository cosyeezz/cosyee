import { getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { codexNativeSubagentArgs, versionLess } from './protocol.js';
import { fault, type DriverContext, type DriverEvent, type DriverProcess, type DriverStart } from '../../contract.js';
import { testDriverStart, type LegacyDriverStartInput } from '../../testing/specFixture.js';
import { StartAttempt, trackStartSpawn } from '../../runtime/startAttempt.js';
import { Bridge } from './common/resources.js';
import { Slots, waitFor, type Json, type Waiter } from './common/rpc.js';
import { createCodexDriver } from './driver.js';
import { CodexPool, limits, textConfig } from './pool.js';

it('Codex 限额读取保留无百分比的明确拒绝', () => {
  expect(limits({ rateLimits: { primary: { severity: 'rejected' } } }))
    .toMatchObject([{ id: 'codex.primary', rejected: true, usedPercent: null }]);
});

// 只替换进程的两条管道，启动保护、RPC 分派、线程监听和进程池都走实际实现。
function worker(pid: number, hold: Set<string>, args: readonly string[], userAgent: () => string | undefined, signal?: AbortSignal) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new PassThrough(), { stdin, stdout }) as unknown as DriverProcess['child'];
  let exit!: () => void;
  const exited: DriverProcess['exited'] = new Promise(resolve => {
    exit = () => resolve({ code: 0, signal: null });
  });
  const messages: Json[] = [];
  const send = (msg: Json) => stdout.write(JSON.stringify(msg) + '\n');
  const reply = (msg: Json, result: Json = {}) => send({ id: msg.id, result });
  const calls = (method: string) => messages.filter(m => m.method === method);
  const proc = {
    child, pid, signal, args, exited, exit, send, reply, calls, stops: 0, delayStop: false,
    async stop() { proc.stops++; if (!proc.delayStop) exit(); await exited; },
  };
  stdin.on('data', chunk => {
    const msg = JSON.parse(chunk.toString());
    messages.push(msg);
    if (msg.id == null || hold.has(msg.method)) return;
    const result: Json = {
      initialize: { userAgent: userAgent() }, 'config/read': { config: {} },
      'thread/start': { thread: { id: 't-' + msg.params.config?.['shell_environment_policy.set.COSYEE_SESSION_ID'] } },
      'thread/resume': { thread: { id: msg.params.threadId } },
      'turn/start': { turn: { id: 'turn' } },
    };
    reply(msg, result[msg.method]);
  });
  return proc;
}

function observe(promise: Promise<unknown>) {
  const state = { value: 'pending' };
  void promise.then(() => { state.value = 'ok'; }, e => { state.value = e.code ?? 'error'; });
  return state;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture(...held: string[]) {
  const workers: ReturnType<typeof worker>[] = [];
  const hold = new Set(held);
  /** 握手报告的版本，缺省与探测版本相同；null 表示回应里没有版本 */
  const actual: { version?: string | null } = {};
  const userAgent = () => actual.version === null ? undefined : 'test/' + (actual.version ?? ctx.cli!.version);
  const cwd = process.cwd();
  const ctx: DriverContext = {
    workDir: cwd, machine: 'local', platform: process.platform, log() {},
    cli: { command: 'fake', version: '0.175.0' },
    host: { async call() { return []; }, async api() { throw Error(); }, async callTool() { throw Error(); } },
    async fetch() { throw Error('unexpected fetch'); },
    spawn: trackStartSpawn((_command, args, options) => {
      const proc = worker(workers.length + 1, hold, args, userAgent, options?.signal);
      workers.push(proc);
      return proc;
    }),
  };
  const account = { accountId: 'a', home: cwd, env: {} };
  const base: LegacyDriverStartInput = {
    cwd, sessionId: 'session', systemPrompt: '', account, kind: 'delegate', unattended: false, ephemeral: false,
    resources: { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: [] },
  };
  const spec: DriverStart = testDriverStart('codex', base);
  const driver = createCodexDriver(ctx);
  const pool = new CodexPool(ctx);
  const start = (sessionId: string, overrides?: Partial<LegacyDriverStartInput>,
    options: { timeoutMs?: number; onNative?: () => void; commit?: () => void } = {}) => {
    const attempt = new StartAttempt();
    const events: DriverEvent[] = [];
    let inner!: ReturnType<typeof observe>;
    const result = attempt.run(emit => {
      // 假 CLI 按发起会话号给线程起名；委派没有父会话时不传这个变量，线程会重名。
      const opening = driver.start(testDriverStart('codex', { ...base, sessionId, parent: { sessionId }, ...overrides }), emit);
      inner = observe(opening);
      return opening;
    }, event => {
      events.push(event);
      if (event.kind === 'native') options.onNative?.();
    }, options);
    void result.catch(() => {});
    return { attempt, result, events, inner };
  };
  onTestFinished(async () => {
    for (const w of workers) if (w.delayStop || hold.size) w.exit();
    hold.clear();
    await Promise.all([driver.dispose(), pool.release()]);
  });
  const take = (signal?: AbortSignal) => pool.acquire(account, cwd, 'delegate', signal);
  return { ctx, driver, start, spec, pool, workers, hold, take, account, actual };
}

const related = (args: readonly string[]) => args.filter(v => /^(features\.multi_agent_v2|agents)\b/.test(v));
const natives = (version?: string) => codexNativeSubagentArgs(version).filter(v => v !== '-c');
const purposes = ['chat', 'delegate', 'text'] as const;

it.each(['0.145.0', '0.162.0', '0.162.9', '0.163.0', '0.175.0', '0.180.1'])(
  'CLI 版本 %s：只启动一次，原生子代理参数与委派侧逐项一致，普通和文本模式都没有重复键', async version => {
    const f = fixture();
    const native = codexNativeSubagentArgs(version);
    Object.assign(f.ctx, { cli: { command: 'fake', version } });
    for (const purpose of purposes) {
      const opening = f.pool.acquire(f.account, process.cwd(), purpose);
      // 文本模式另有 0.175.0 的下限，参数仍须完整。
      if (purpose === 'text' && versionLess(version, '0.175.0')) await expect(opening).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      else await (await opening).release();
      const { args } = f.workers.at(-1)!;
      expect(related(args), purpose).toEqual(natives(version));
      const at = args.indexOf(native[1]);
      expect(args.slice(at - 1, at - 1 + native.length), purpose).toEqual(native);
      const keys = args.filter((_, i) => args[i - 1] === '-c').map(v => v.slice(0, v.indexOf('=')));
      expect(new Set(keys).size, purpose).toBe(keys.length);
      for (const key of Object.keys(textConfig)) {
        if (key.startsWith('features.multi_agent_v2')) continue;
        expect(keys.includes(key), purpose + ' ' + key).toBe(purpose === 'text');
      }
    }
    expect(f.workers.length).toBe(3);
  });

it.each<[string | undefined, string, number]>([
  [undefined, '0.145.0', 1], [undefined, '0.162.9', 1], [undefined, '0.163.0', 2], [undefined, '0.179.0', 2],
  ['0.162.0', '0.179.0', 2], ['0.179.0', '0.162.0', 2],
])('探测版本 %s、实际版本 %s：共启动 %i 次，确认参数合适后才进入 initialized', async (version, actual, starts) => {
  for (const purpose of purposes) {
    const f = fixture();
    Object.assign(f.ctx, { cli: { command: 'fake', version } });
    f.actual.version = actual;
    const opening = f.pool.acquire(f.account, process.cwd(), purpose);
    if (purpose === 'text' && versionLess(actual, '0.175.0')) await expect(opening).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    else await opening;
    expect(f.workers.length, purpose).toBe(starts);
    expect(related(f.workers[0].args), purpose).toEqual(natives(version));
    expect(related(f.workers.at(-1)!.args), purpose).toEqual(natives(actual));
    expect(f.workers.map(w => w.calls('initialized').length), purpose).toEqual(starts === 2 ? [0, 1] : [1]);
    if (starts === 2) expect(f.workers[0].stops, purpose).toBeGreaterThan(0);
  }
});

it.each<[string | undefined, string | null, number, RegExp]>([
  ['0.144.9', '0.144.9', 0, /版本过低（0\.144\.9，需要 0\.145\.0/],
  [undefined, '0.144.9', 1, /版本过低（0\.144\.9，需要 0\.145\.0/],
  ['0.179.0', '0.144.9', 1, /版本过低（0\.144\.9，需要 0\.145\.0/],
  [undefined, null, 1, /无法确认 Codex 版本，不能保证原生子代理已禁用/],
])('探测版本 %s、实际版本 %s：拒绝，不进入 initialized，不留进程和槽位', async (version, actual, starts, message) => {
  for (const purpose of purposes) {
    const f = fixture();
    Object.assign(f.ctx, { cli: { command: 'fake', version } });
    f.actual.version = actual;
    await expect(f.pool.acquire(f.account, process.cwd(), purpose)).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE', message: expect.stringMatching(message) });
    expect(f.workers.length, purpose).toBe(starts);
    for (const w of f.workers) {
      expect(w.calls('initialized'), purpose).toEqual([]);
      expect(w.stops, purpose).toBeGreaterThan(0);
    }
    // 失败的进程不能占着位置：装好可用版本后马上能用。
    Object.assign(f.ctx, { cli: { command: 'fake', version: '0.179.0' } });
    f.actual.version = undefined;
    await f.pool.acquire(f.account, process.cwd(), purpose);
  }
});

it('重开后实际版本又变了：拒绝，不第三次启动', async () => {
  const f = fixture('initialize');
  Object.assign(f.ctx, { cli: { command: 'fake', version: undefined } });
  const opening = observe(f.pool.acquire(f.account, process.cwd(), 'chat'));
  for (const [i, version] of ['0.179.0', '0.162.0'].entries()) {
    await vi.waitFor(() => expect(f.workers[i]?.calls('initialize').length).toBe(1));
    f.workers[i].reply(f.workers[i].calls('initialize')[0], { userAgent: 'test/' + version });
  }
  await vi.waitFor(() => expect(opening.value).toBe('ENGINE_UNAVAILABLE'));
  expect(f.workers.map(w => [w.calls('initialized').length, w.stops > 0])).toEqual([[0, true], [0, true]]);
});

it.each([
  [undefined, '401 Unauthorized', '账号需要重新登录'], ['0.179.0', '401 Unauthorized', '账号需要重新登录'],
  [undefined, 'connection reset', '引擎请求失败'], ['0.179.0', 'connection reset', '引擎请求失败'],
])('探测版本 %s：握手报错 %s 时只启动一次，不改成版本诊断', async (version, message, shown) => {
  const f = fixture('initialize');
  Object.assign(f.ctx, { cli: { command: 'fake', version } });
  const opening = f.pool.acquire(f.account, process.cwd(), 'chat');
  const failed = expect(opening).rejects.toThrow(shown);
  await vi.waitFor(() => expect(f.workers[0]?.calls('initialize').length).toBe(1));
  const [w] = f.workers;
  w.send({ id: w.calls('initialize')[0].id, error: { code: -32000, message } });
  await failed;
  expect(f.workers.length).toBe(1);
});

it('探测不到版本且进程在握手前退出：给出版本诊断，不重试', async () => {
  const f = fixture('initialize');
  Object.assign(f.ctx, { cli: { command: 'fake', version: undefined } });
  const failed = expect(f.pool.acquire(f.account, process.cwd(), 'chat')).rejects.toMatchObject({
    code: 'ENGINE_UNAVAILABLE', message: expect.stringMatching(/^无法确认 Codex 版本.+（.+）$/) });
  await vi.waitFor(() => expect(f.workers[0]?.calls('initialize').length).toBe(1));
  f.workers[0].exit();
  await failed;
  expect(f.workers.length).toBe(1);
});

it('重开途中取消：两个进程都停止，槽位可再用', async () => {
  const f = fixture('initialize');
  Object.assign(f.ctx, { cli: { command: 'fake', version: undefined } });
  const ctrl = new AbortController();
  const opening = observe(f.pool.acquire(f.account, process.cwd(), 'chat', ctrl.signal));
  await vi.waitFor(() => expect(f.workers[0]?.calls('initialize').length).toBe(1));
  f.workers[0].reply(f.workers[0].calls('initialize')[0], { userAgent: 'test/0.179.0' });
  await vi.waitFor(() => expect(f.workers[1]?.calls('initialize').length).toBe(1));
  ctrl.abort();
  await vi.waitFor(() => expect(opening.value).toBe('CANCELLED'));
  await vi.waitFor(() => expect(f.workers.every(w => w.stops > 0)).toBe(true));
  f.hold.clear();
  Object.assign(f.ctx, { cli: { command: 'fake', version: '0.179.0' } });
  await f.pool.acquire(f.account, process.cwd(), 'chat');
  expect(f.workers.length).toBe(3);
});

it('结果钩子只随会话和委派进程启动，文本、探针和分叉进程不带', async () => {
  const f = fixture();
  Object.assign(f.ctx, { cli: { command: 'fake', version: '0.179.0' } });
  const account = { accountId: 'a', home: process.cwd(), env: {} };
  const hooked = () => {
    const { args } = f.workers.at(-1)!;
    const on = args.some(v => v.startsWith('hooks.PostToolUse='));
    expect(args).toContain('features.hooks=' + on);
    return on;
  };
  for (const [purpose, on] of [['chat', true], ['delegate', true], ['text', false], ['probe', false]] as const) {
    const { release } = await f.pool.acquire(account, process.cwd(), purpose);
    expect(hooked(), purpose).toBe(on);
    await release();
  }
  const fork = await f.pool.open(account, process.cwd());
  expect(hooked()).toBe(false);
  await fork.stop();
});

it('B 已开线程，首租户 A 在 thread/start 中取消不能停止 B 的进程', async () => {
  const f = fixture('thread/start');
  const a = f.start('a'), b = f.start('b');
  await tick();
  expect(f.workers.length).toBe(1);
  const w = f.workers[0];
  const [first, second] = w.calls('thread/start');
  w.reply(second, { thread: { id: 'b' } });
  const live = await b.result;
  a.attempt.cancel();
  await expect(a.result).rejects.toMatchObject({ code: 'CANCELLED' });
  await tick();
  expect(w.stops, 'A 取消误杀已提交的 B').toBe(0);
  expect(a.inner.value, '取消须结束驱动自身的等待').toBe('CANCELLED');
  expect(b.events.some(e => e.kind === 'exit')).toBe(false);
  w.reply(first, { thread: { id: 'late' } });
  await tick();
  expect(w.calls('thread/unsubscribe').map(m => m.params.threadId)).toEqual(['late']);
  await live.prompt({ turnId: 'p', messages: [{ messageId: 'm', source: 'user', content: [{ type: 'text', text: 'ok' }] }] });
  w.send({ method: 'turn/completed', params: { threadId: 'b', turn: { id: 'turn', status: 'completed' } } });
  expect(b.events.some(e => e.kind === 'turn.end')).toBe(true);
  await live.close();
});

it('预取消不占槽、不启动桥或进程，RPC 不写入，交接期间取消归还刚取得的槽', async () => {
  const f = fixture();
  const ctrl = new AbortController();
  ctrl.abort();
  const slots = new Slots(1);
  await expect(slots.take(ctrl.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(slots.empty).toBe(true);
  const occupied = await slots.take();
  const preCancelled = observe(slots.take(ctrl.signal));
  await tick();
  expect(preCancelled.value, '预取消请求仍在等待满槽').toBe('CANCELLED');
  occupied();
  await expect(f.take(ctrl.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  const listen = vi.spyOn(Bridge.prototype, 'listen');
  const attempt = new StartAttempt();
  let inner!: ReturnType<typeof observe>;
  const result = attempt.run(emit => {
    attempt.cancel();
    const opening = f.driver.start(f.spec, emit);
    inner = observe(opening);
    return opening;
  }, () => {});
  await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
  await tick();
  expect(inner.value).toBe('CANCELLED');
  expect(listen).not.toHaveBeenCalled();
  expect(f.workers.length).toBe(0);
  const next = new AbortController();
  const waiting = f.take(next.signal);
  next.abort();
  await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(f.workers.length, '交接取消不能发起握手').toBe(0);
  const lease = await f.take();
  const settle = vi.fn();
  await expect(lease.rpc.call('test', {}, 0, settle, ctrl.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(settle).toHaveBeenCalledTimes(1);
  expect(f.workers[0].calls('test').length).toBe(0);
  await lease.release();
});

it('Slots 排队取消立即摘除，交接中止让给下一位，清空和重复归还不丢容量', async () => {
  const slots = new Slots(1);
  const free = await slots.take();
  const first = new AbortController(), second = new AbortController(), last = new AbortController();
  const a = slots.take(first.signal), b = slots.take(second.signal), c = slots.take(last.signal);
  const handed = observe(b), next = observe(c);
  first.abort();
  const skipped = observe(a);
  await tick();
  expect(skipped.value).toBe('CANCELLED');
  expect(getEventListeners(first.signal, 'abort').length).toBe(0);
  free();
  free();
  second.abort(fault('TIMEOUT', '超时'));
  await tick();
  expect(next.value).toBe('ok');
  expect(handed.value).toBe('TIMEOUT');
  expect(getEventListeners(last.signal, 'abort').length).toBe(0);
  const queued = observe(slots.take(last.signal));
  slots.cancel();
  await tick();
  expect(queued.value).toBe('CANCELLED');
  expect(getEventListeners(last.signal, 'abort').length).toBe(0);
  (await c)();
  expect(slots.empty).toBe(true);
});

it('首位等待者在 initialize 时超时，另一位继续，进程退出后不复用旧项', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture('initialize');
  const a = f.start('a', {}, { timeoutMs: 40 }), b = f.start('b');
  await tick();
  const w = f.workers[0];
  expect(w.signal, '共享进程不继承首租户信号').toBeUndefined();
  await vi.advanceTimersByTimeAsync(40);
  expect(a.inner.value).toBe('TIMEOUT');
  expect(w.stops).toBe(0);
  expect(b.inner.value).toBe('pending');
  w.reply(w.calls('initialize')[0]);
  const live = await b.result;
  expect(w.calls('thread/start').length).toBe(1);
  await live.close();
  expect(vi.getTimerCount()).toBe(1);
  w.exit();
  await tick();
  expect(vi.getTimerCount(), '启动者已取消也要保留退出观察').toBe(0);
  f.hold.clear();
  await f.start('c').result;
  expect(f.workers.length).toBe(2);
});

it('最后等待者离开即收回挂住的握手，迟到 initialize 和旧失败不能删同键新项', async () => {
  const f = fixture('initialize');
  const a = new AbortController(), b = new AbortController();
  const first = observe(f.take(a.signal)), second = observe(f.take(b.signal));
  await tick();
  const old = f.workers[0];
  old.delayStop = true;
  a.abort();
  expect(old.stops).toBe(0);
  b.abort();
  f.hold.clear();
  const replacement = f.take();
  const fresh = observe(replacement);
  await tick();
  expect([first.value, second.value]).toEqual(['CANCELLED', 'CANCELLED']);
  expect(old.stops, '最后等待者取消后仍有挂起进程').toBe(1);
  expect(fresh.value).toBe('ok');
  old.reply(old.calls('initialize')[0]);
  old.exit();
  await tick();
  expect(old.calls('initialized').length).toBe(0);
  const again = await f.take();
  expect(again.rpc.proc.pid, '旧握手回调移除了新项').toBe((await replacement).rpc.proc.pid);
  expect(f.workers.length).toBe(2);
  await Promise.all([again.release(), (await replacement).release()]);
});

it('initialize 响应与取消同栈时不发送 initialized，也不在定位撤销后 spawn', async () => {
  const f = fixture('initialize');
  const early = new AbortController();
  const located = observe(f.take(early.signal));
  await Promise.resolve();
  early.abort();
  await tick();
  expect(located.value).toBe('CANCELLED');
  expect(f.workers.length, '取消后仍从 locate 返回启动进程').toBe(0);
  const controller = new AbortController();
  const opening = observe(f.take(controller.signal));
  await tick();
  const w = f.workers[0];
  w.reply(w.calls('initialize')[0]);
  controller.abort();
  await tick();
  expect(opening.value).toBe('CANCELLED');
  expect(w.calls('initialized').length).toBe(0);
  expect(w.stops).toBe(1);
});

it('文本模式关闭继承 MCP 后重启仍由池控制，取消最后等待者收回 config/read', async () => {
  const f = fixture('config/read');
  const a = f.start('a', { ephemeral: true }), b = f.start('b', { ephemeral: true });
  await tick();
  const first = f.workers[0];
  first.reply(first.calls('config/read')[0], { config: { mcp_servers: { other: {} } } });
  await tick();
  expect(first.stops).toBe(1);
  const second = f.workers[1];
  expect(second.args).toContain('mcp_servers={ "other"={ enabled=false } }');
  expect(second.signal).toBeUndefined();
  a.attempt.cancel();
  await tick();
  expect(second.stops).toBe(0);
  b.attempt.cancel();
  await tick();
  expect(second.stops).toBe(1);
  expect(second.calls('thread/start').length).toBe(0);
  expect([a.inner.value, b.inner.value]).toEqual(['CANCELLED', 'CANCELLED']);
});

it('握手失败通知所有等待者，解除监听并可重新租用', async () => {
  const f = fixture('initialize');
  const controller = new AbortController();
  const a = observe(f.take(controller.signal)), b = observe(f.take());
  await tick();
  const w = f.workers[0];
  w.send({ id: w.calls('initialize')[0].id, error: { code: -32602 } });
  await tick();
  expect([a.value, b.value]).toEqual(['INVALID_ARGUMENT', 'INVALID_ARGUMENT']);
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0);
  expect(w.stops).toBe(1);
  f.hold.clear();
  const next = await f.take();
  expect(next.rpc.proc.pid).toBe(2);
  await next.release();
});

it('同组每进程四租户、十二槽，排队中止不消耗名额，强退等最后一份租约', async () => {
  const f = fixture();
  const requests = Array.from({ length: 12 }, () => f.take());
  const states = requests.map(observe);
  const abort = new AbortController();
  const queued = observe(f.take(abort.signal));
  const next = f.take(), later = f.take();
  const head = observe(next), tail = observe(later);
  await tick();
  expect(states.every(s => s.value === 'ok')).toBe(true);
  const leases = await Promise.all(requests);
  expect(leases.map(l => l.rpc.proc.pid)).toEqual([1,1,1,1, 2,2,2,2, 3,3,3,3]);
  expect([queued.value, head.value, tail.value]).toEqual(['pending', 'pending', 'pending']);
  abort.abort();
  await tick();
  expect(queued.value).toBe('CANCELLED');
  await leases[0].release(true);
  await leases[0].release();
  await tick();
  expect([head.value, tail.value]).toEqual(['ok', 'pending']);
  expect((await next).rpc.proc.pid).toBe(4);
  expect(f.workers[0].stops).toBe(0);
  await leases[1].release();
  await tick();
  expect(tail.value).toBe('ok');
  expect((await later).rpc.proc.pid).toBe(4);
  await leases[2].release();
  expect(f.workers[0].stops).toBe(0);
  await leases[3].release();
  expect(f.workers[0].stops).toBe(1);
  await Promise.all([...leases.slice(4), await next, await later].map(l => l.release()));
});

it('满槽同时启动时取消一份等待只补一席，释放账号同时中止握手与队列', async () => {
  const f = fixture('initialize');
  const starts = Array.from({ length: 14 }, (_, i) => f.start(String(i)));
  await tick();
  expect(f.workers.length).toBe(3);
  starts[0].attempt.cancel();
  starts[12].attempt.cancel();
  await tick();
  expect(starts[0].inner.value).toBe('CANCELLED');
  expect(starts[12].inner.value).toBe('CANCELLED');
  expect(f.workers.map(w => w.stops)).toEqual([0, 0, 0]);
  const other = f.start('other', { account: { ...f.spec.account, accountId: 'other' } });
  await tick();
  const releasing = observe(f.driver.release('a'));
  await tick();
  expect(releasing.value, '账号释放仍在等待握手').toBe('ok');
  expect(starts.every(s => s.inner.value === 'CANCELLED')).toBe(true);
  expect(f.workers.map(w => w.stops)).toEqual([1, 1, 1, 0]);
  const remaining = f.workers[3];
  remaining.reply(remaining.calls('initialize')[0]);
  await other.result;
  expect(other.inner.value).toBe('ok');
  f.hold.clear();
  await f.start('again').result;
  expect(f.workers.length).toBe(5);
  await f.driver.release('a');
  expect(remaining.stops).toBe(0);
  expect(other.events.some(e => e.kind === 'exit')).toBe(false);
});

it('池释放中止探针等待和排队，旧租约晚还不能删除同键新组', async () => {
  const f = fixture();
  const old = await Promise.all(Array.from({ length: 12 }, () => f.take()));
  const queued = observe(f.take());
  f.hold.add('initialize');
  const probe = observe(f.pool.acquire(f.spec.account, f.spec.cwd, 'probe'));
  await tick();
  f.hold.clear();
  const releasing = observe(f.pool.release('a'));
  const after = await f.take();
  await tick();
  expect([queued.value, probe.value, releasing.value]).toEqual(['CANCELLED', 'CANCELLED', 'ok']);
  expect(f.workers.map(w => w.stops)).toEqual([1, 1, 1, 1, 0]);
  await Promise.all(old.map(l => l.release()));
  const again = await f.take();
  expect(again.rpc.proc.pid).toBe(after.rpc.proc.pid);
  await Promise.all([again.release(), after.release()]);
});

it('多进程空闲两分钟，最后一个十分钟，复租重置计时并按账户、目录和用途分组', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  const leases = await Promise.all(Array.from({ length: 5 }, () => f.take()));
  await leases[4].release();
  await vi.advanceTimersByTimeAsync(119999);
  expect(f.workers[1].stops).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.workers[1].stops).toBe(1);
  await Promise.all(leases.slice(0, 4).map(l => l.release()));
  await vi.advanceTimersByTimeAsync(599999);
  const again = await f.take();
  expect(again.rpc.proc.pid).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.workers[0].stops).toBe(0);
  await again.release();
  await vi.advanceTimersByTimeAsync(600000);
  expect(f.workers[0].stops).toBe(1);
  const { account, cwd } = f.spec;
  const others = await Promise.all([
    f.take(), f.pool.acquire({ ...account, accountId: 'b' }, cwd, 'delegate'),
    f.pool.acquire({ ...account, home: cwd + '/b' }, cwd, 'delegate'),
    f.pool.acquire(account, cwd + '/b', 'delegate'), f.pool.acquire(account, cwd, 'text'),
    f.pool.acquire(account, cwd, 'probe'),
  ]);
  expect(new Set(others.map(l => l.rpc.proc.pid)).size).toBe(6);
  await Promise.all(others.map(l => l.release()));
  await f.pool.release();
  expect(vi.getTimerCount()).toBe(0);
});

it('chat 独占，保留单次启动的跟踪信号，关闭互不影响', async () => {
  const f = fixture();
  const a = f.start('a', { kind: 'chat' }), b = f.start('b', { kind: 'chat' });
  const shared = f.start('shared');
  const [first, second, other] = await Promise.all([a.result, b.result, shared.result]);
  expect(f.workers.length).toBe(3);
  expect(f.workers.map(w => w.signal)).toEqual([a.attempt.signal, b.attempt.signal, undefined]);
  await first.close();
  expect(f.workers.map(w => w.stops)).toEqual([1, 0, 0]);
  await Promise.all([second.close(), other.close()]);
  expect(f.workers.map(w => w.stops)).toEqual([1, 1, 0]);
  expect(f.workers.map(w => w.calls('thread/unsubscribe').length)).toEqual([0, 0, 1]);
});

it('取消单条 RPC 清掉计时器和监听，迟到返回不再结算，其他应答正常', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture('held');
  const { rpc, release } = await f.take();
  const controller = new AbortController();
  const settle = vi.fn();
  const first = observe(rpc.call('held', {}, 1000, settle, controller.signal));
  const second = rpc.call('held', {}, 1000);
  const w = f.workers[0];
  const [a, b] = w.calls('held');
  controller.abort(fault('TIMEOUT', '超时'));
  await tick();
  expect(first.value).toBe('TIMEOUT');
  expect(vi.getTimerCount()).toBe(1);
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0);
  w.reply(a);
  w.reply(b, { ok: true });
  expect(await second).toEqual({ ok: true });
  expect(settle).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  const healthy = new AbortController();
  await rpc.call('test', {}, 5000, undefined, healthy.signal);
  expect(getEventListeners(healthy.signal, 'abort').length).toBe(0);
  await release();
});

it('thread/start 已应答但驱动尚未绑定时取消，清理已开的线程，不发现工具', async () => {
  const f = fixture('thread/start');
  const a = f.start('a');
  await tick();
  const w = f.workers[0];
  w.reply(w.calls('thread/start')[0], { thread: { id: 'new' } });
  a.attempt.cancel();
  await tick();
  expect(a.inner.value).toBe('CANCELLED');
  expect(a.events.length).toBe(0);
  expect(w.calls('mcpServerStatus/list').length).toBe(0);
  expect(w.calls('thread/unsubscribe').map(m => m.params.threadId)).toEqual(['new']);
  expect(w.stops).toBe(0);
});

it('取消续接时同步到达的回复要注销，旧回复不能注销后来同名的线程', async () => {
  const f = fixture('thread/resume');
  const native = { kind: 'thread', id: 'same' };
  const a = f.start('one', { native });
  await tick();
  const w = f.workers[0];
  a.attempt.cancel();
  w.reply(w.calls('thread/resume')[0], { thread: native });
  await tick();
  expect(w.calls('thread/unsubscribe').map(m => m.params.threadId)).toEqual(['same']);
  const b = f.start('one', { native });
  await tick();
  b.attempt.cancel();
  await tick();
  expect(b.inner.value).toBe('CANCELLED');
  f.hold.clear();
  const again = await f.start('one', { native }).result;
  w.reply(w.calls('thread/resume')[1], { thread: native });
  await tick();
  expect(w.calls('thread/unsubscribe').length, '旧回复注销了新租户').toBe(1);
  await expect(f.start('conflict', { native }).result).rejects.toMatchObject({ code: 'CONFLICT' });
  await again.close();
  expect(w.calls('thread/unsubscribe').length).toBe(2);
  expect(f.workers.length).toBe(1);
});

it('发现工具时取消必须归还线程、桥、写锁与槽位，同会话可立即再次打开', async () => {
  const listen = vi.spyOn(Bridge.prototype, 'listen');
  const f = fixture('mcpServerStatus/list');
  const resources = { ...f.spec.resources, cosyeeTools: [
    { name: 'Read', category: 'read' as const, inputSchema: { type: 'object' }, description: 'Read' },
  ] };
  const a = f.start('a', { resources });
  await tick();
  const w = f.workers[0];
  const bridge = Reflect.get(listen.mock.contexts[0] as Bridge, 'server');
  expect(bridge.listening).toBe(true);
  expect(w.calls('mcpServerStatus/list').length).toBe(1);
  const native = { kind: 'thread', id: 't-a' };
  const racing = f.start('racing', { kind: 'chat', native });
  await tick();
  expect(racing.inner.value, '跨进程续接也必须遵守正在绑定的写锁').toBe('CONFLICT');
  a.attempt.cancel();
  await tick();
  expect(a.inner.value).toBe('CANCELLED');
  expect(bridge.listening).toBe(false);
  expect(w.calls('thread/unsubscribe').map(m => m.params.threadId)).toEqual(['t-a']);
  f.hold.clear();
  const reopened = await f.start('a', { native }).result;
  w.reply(w.calls('mcpServerStatus/list')[0], { nextCursor: 'late' });
  await tick();
  expect(w.calls('mcpServerStatus/list').length).toBe(2);
  expect(f.workers.length).toBe(1);
  await reopened.close();
});

it.each(['native', 'commit'])('在 %s 交接中取消不遗留线程、写锁或槽位，也不影响同进程会话', async phase => {
  const f = fixture();
  const b = await f.start('b').result;
  const cancel = () => a.attempt.cancel();
  const a = f.start('a', {}, phase === 'native' ? { onNative: cancel } : { commit: cancel });
  await expect(a.result).rejects.toMatchObject({ code: 'CANCELLED' });
  await a.attempt.cleanup;
  await tick();
  const w = f.workers[0];
  expect(w.calls('thread/unsubscribe').map(m => m.params.threadId)).toEqual(['t-a']);
  expect(w.calls('mcpServerStatus/list').length).toBe(phase === 'native' ? 1 : 2);
  const reopened = f.start('a', { native: { kind: 'thread', id: 't-a' } });
  const others = [reopened, f.start('c'), f.start('d')];
  await tick();
  expect(others.map(s => s.inner.value), '交接取消后同一线程必须能重新打开').toEqual(['ok', 'ok', 'ok']);
  expect(f.workers.length).toBe(1);
  expect(w.stops).toBe(0);
  await b.close();
});

it('release 在桥监听期间介入，等桥关完才返回，不再 spawn 或接受同账号新启动', async () => {
  const listen = vi.spyOn(Bridge.prototype, 'listen');
  const f = fixture();
  const resources = { ...f.spec.resources, cosyeeTools: [
    { name: 'Read', category: 'read' as const, inputSchema: { type: 'object' }, description: 'Read' },
  ] };
  const a = f.start('a', { resources });
  const releasing = f.driver.release('a');
  const tooEarly = f.start('too-early');
  await releasing;
  expect([a.inner.value, tooEarly.inner.value]).toEqual(['CANCELLED', 'CANCELLED']);
  expect(f.workers.length).toBe(0);
  expect(Reflect.get(listen.mock.contexts[0] as Bridge, 'server').listening).toBe(false);
  await f.start('a').result;
});

it('等待共享模型目录时单租户可取消，dispose 能收回仍在等待探针的启动', async () => {
  const f = fixture('model/list');
  const model = observe(f.driver.models(f.spec.account));
  await tick();
  const cancelled = new StartAttempt();
  let early!: ReturnType<typeof observe>;
  const result = cancelled.run(emit => {
    cancelled.cancel();
    const opening = f.driver.start(f.spec, emit);
    early = observe(opening);
    return opening;
  }, () => {});
  await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
  await tick();
  expect(early.value, '预取消请求还在等待模型目录').toBe('CANCELLED');
  const a = f.start('a'), b = f.start('b');
  a.attempt.cancel();
  await tick();
  expect([a.inner.value, b.inner.value]).toEqual(['CANCELLED', 'pending']);
  expect(f.workers[0].stops).toBe(0);
  const disposed = observe(f.driver.dispose());
  await tick();
  expect([b.inner.value, disposed.value]).toEqual(['CANCELLED', 'ok']);
  expect(model.value).toBe('ENGINE_UNAVAILABLE');
  expect(f.workers.map(w => w.stops)).toEqual([1]);
});

it('close、release、dispose 与注销应答交错，写锁和进程保留到应答且只回收一次', async () => {
  const f = fixture('thread/unsubscribe');
  const live = await f.start('a').result;
  const closed = observe(live.close());
  await tick();
  const w = f.workers[0];
  await expect(f.start('a', { native: live.native! }).result).rejects.toMatchObject({ code: 'CONFLICT' });
  const release = f.driver.release('a');
  expect(f.driver.release('a')).toBe(release);
  const done = observe(Promise.all([release, f.driver.dispose(), live.close()]));
  await tick();
  expect([done.value, closed.value]).toEqual(['pending', 'pending']);
  expect(w.stops).toBe(0);
  expect(w.calls('thread/unsubscribe').length).toBe(1);
  w.reply(w.calls('thread/unsubscribe')[0]);
  await tick();
  expect([done.value, closed.value]).toEqual(['ok', 'ok']);
  expect(w.stops).toBe(1);
});

it('新 resume 成功响应和旧回复同栈到达，监听交接无空窗', async () => {
  const f = fixture('thread/resume');
  const native = { kind: 'thread', id: 'thread' };
  const old = f.start('a', { native });
  await tick();
  old.attempt.cancel();
  await tick();
  const next = f.start('a', { native });
  await tick();
  const w = f.workers[0];
  const [first, second] = w.calls('thread/resume');
  w.reply(second, { thread: native });
  w.reply(first, { thread: native });
  await tick();
  expect(next.inner.value).toBe('ok');
  expect(w.calls('thread/unsubscribe').length, '旧回复命中新续接的交接空窗').toBe(0);
  await (await next.result).close();
});

it('直接租用默认跟随当前启动，释放与槽位交接同栈时不能在旧组创建进程', async () => {
  const f = fixture('initialize');
  const attempt = new StartAttempt();
  let inner!: ReturnType<typeof observe>;
  const result = attempt.run(async () => {
    const opening = f.take();
    inner = observe(opening);
    await opening;
    throw Error('意外租用');
  }, () => {});
  await tick();
  attempt.cancel();
  await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
  await tick();
  expect(inner.value).toBe('CANCELLED');
  expect(f.workers[0].stops).toBe(1);
  f.hold.clear();
  const old = observe(f.take());
  const release = f.pool.release('a');
  const next = await f.take();
  await release;
  expect(old.value).toBe('CANCELLED');
  expect(f.workers.length).toBe(2);
  await next.release();
});

it('握手完成和租约交接之间取消，迟到进程被停止，健康进程没有丢失租约', async () => {
  const f = fixture('initialize');
  const a = new AbortController(), b = new AbortController();
  const first = observe(f.take(a.signal));
  await tick();
  const w = f.workers[0];
  w.reply(w.calls('initialize')[0]);
  await Promise.resolve(); // open 已返回，池尚未接收 RPC。
  a.abort();
  await tick();
  expect(first.value).toBe('CANCELLED');
  expect(w.stops, '迟到的握手结果未回收').toBe(1);
  const second = observe(f.take(b.signal));
  await tick();
  const next = f.workers[1];
  next.reply(next.calls('initialize')[0]);
  await Promise.resolve();
  await Promise.resolve(); // 握手已唤醒等待者，租约尚未移交。
  b.abort();
  await tick();
  expect(second.value).toBe('CANCELLED');
  f.hold.clear();
  const leases = await Promise.all(Array.from({ length: 4 }, () => f.take()));
  expect(leases.map(l => l.rpc.proc.pid)).toEqual([2, 2, 2, 2]);
  await Promise.all(leases.map(l => l.release()));
});

it('迟到线程注销失败时排空，不中断其他租户，也不处理无关应答', async () => {
  const f = fixture('thread/start', 'thread/unsubscribe');
  const a = f.start('a');
  await tick();
  const w = f.workers[0];
  f.hold.delete('thread/start');
  const b = await f.start('b').result;
  a.attempt.cancel();
  await tick();
  w.send({ id: 999, result: { thread: { id: 'unknown' } } });
  expect(w.calls('thread/unsubscribe').length).toBe(0);
  w.reply(w.calls('thread/start')[0], { thread: { id: 'late' } });
  expect(w.calls('thread/unsubscribe').length).toBe(1);
  w.send({ id: w.calls('thread/unsubscribe')[0].id, error: { code: -32601 } });
  await tick();
  expect(w.stops).toBe(0);
  f.hold.clear();
  await f.start('c').result;
  expect(f.workers.length).toBe(2);
  await b.close();
  expect(w.stops).toBe(1);
});

it('旧进程关停期间的额度通知不能覆盖同键新进程的额度', async () => {
  const f = fixture();
  const lease = await f.take();
  const old = f.workers[0];
  old.delayStop = true;
  const releasing = f.pool.release('a');
  const next = await f.take();
  const rate = (usedPercent: number) => ({
    method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent } } },
  });
  const calls = vi.spyOn(f.ctx.host, 'call');
  f.workers[1].send(rate(20));
  old.send(rate(80));
  old.exit();
  await releasing;
  expect(calls.mock.calls.filter(([op]) => op === 'observeRateLimits')).toEqual([
    ['observeRateLimits', rate(20).params],
  ]);
  await Promise.all([lease.release(), next.release()]);
});

it('发现工具时进程退出不能移交已关闭的会话，再次续接可用', async () => {
  const f = fixture('mcpServerStatus/list');
  const a = f.start('a');
  await tick();
  f.workers[0].exit();
  await tick();
  expect(a.inner.value).toBe('ENGINE_UNAVAILABLE');
  f.hold.clear();
  const live = await f.start('a', { native: { kind: 'thread', id: 't-a' } }).result;
  expect(live.native?.id).toBe('t-a');
  expect(f.workers.length).toBe(2);
});

it('释放账号能中止预先占用写锁的续接和独占聊天，随后可以重开', async () => {
  const f = fixture('thread/resume', 'thread/start');
  const native = { kind: 'thread', id: 'shared' };
  const chat = f.start('main', { kind: 'chat' }), resumed = f.start('a', { native });
  await tick();
  const closed = observe(f.driver.release('a'));
  await tick();
  expect([chat.inner.value, resumed.inner.value, closed.value]).toEqual(['CANCELLED', 'CANCELLED', 'ok']);
  expect(f.workers.map(w => w.stops)).toEqual([1, 1]);
  f.hold.clear();
  await f.start('a', { native }).result;
  expect(f.workers.length).toBe(3);
});

it('同一共享任务连续取消 256 次，不保留已退等待者和监听', async () => {
  const waiting = new Set<Waiter<number>>();
  const owner = new AbortController();
  const live = waitFor(waiting, owner.signal);
  const cancelled = [];
  for (let i = 0; i < 256; i++) {
    const controller = new AbortController();
    cancelled.push(observe(waitFor(waiting, controller.signal)));
    controller.abort();
  }
  expect(waiting.size).toBe(1);
  for (const waiter of waiting) waiter.resolve(42);
  expect(await live).toBe(42);
  expect(cancelled.every(s => s.value === 'CANCELLED')).toBe(true);
  expect(waiting.size).toBe(0);
  expect(getEventListeners(owner.signal, 'abort').length).toBe(0);
});

it('共享目录失败传给正在等待的启动，重试时连续取消不影响其他会话和后续命中', async () => {
  const f = fixture('model/list');
  const first = observe(f.driver.models(f.spec.account));
  const failed = f.start('failed');
  await tick();
  const probe = f.workers[0];
  probe.send({ id: probe.calls('model/list')[0].id, error: { code: -32602 } });
  await tick();
  expect([first.value, failed.inner.value]).toEqual(['INVALID_ARGUMENT', 'INVALID_ARGUMENT']);
  const retry = observe(f.driver.models(f.spec.account));
  const ok = f.start('ok');
  const aborting = Array.from({ length: 64 }, (_, i) => f.start('gone' + i));
  for (const s of aborting) s.attempt.cancel();
  await tick();
  expect(probe.calls('model/list').length).toBe(2);
  expect(aborting.every(s => s.inner.value === 'CANCELLED')).toBe(true);
  expect(ok.inner.value).toBe('pending');
  expect(f.workers.length).toBe(1);
  probe.reply(probe.calls('model/list')[1], { data: [] });
  await tick();
  expect([retry.value, ok.inner.value]).toEqual(['ok', 'ok']);
  const cached = f.start('cached');
  await tick();
  expect(cached.inner.value).toBe('ok');
  expect(probe.calls('model/list').length).toBe(2);
  expect(f.workers.length).toBe(2);
});

it('槽位交接时取消不能让空闲进程续期', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  await (await f.take()).release();
  await vi.advanceTimersByTimeAsync(599999);
  const controller = new AbortController();
  const aborted = observe(f.take(controller.signal));
  controller.abort();
  await tick();
  expect(aborted.value).toBe('CANCELLED');
  await vi.advanceTimersByTimeAsync(1);
  expect(f.workers[0].stops, '交接时已取消的租户重置了空闲计时').toBe(1);
});

it('取消时注销挂住，五秒边界后才能重开，旧进程等其他租户归还', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  const b = await f.start('b').result;
  f.hold.add('mcpServerStatus/list');
  f.hold.add('thread/unsubscribe');
  const a = f.start('a');
  await tick();
  a.attempt.cancel();
  await tick();
  const w = f.workers[0];
  expect(w.calls('thread/unsubscribe').length).toBe(1);
  await vi.advanceTimersByTimeAsync(4999);
  expect(a.inner.value).toBe('pending');
  await vi.advanceTimersByTimeAsync(1);
  expect(a.inner.value).toBe('CANCELLED');
  expect(w.stops).toBe(0);
  f.hold.clear();
  await f.start('a', { native: { kind: 'thread', id: 't-a' } }).result;
  expect(f.workers.length).toBe(2);
  await b.close();
  expect(w.stops).toBe(1);
});

if (process.env.COSYEE_CODEX_POOL_PERF === '1') it('进程池冷热租用和满槽等待', async () => {
  const { pool, spec, workers } = fixture();
  const { signal } = new AbortController();
  const take = () => pool.acquire(spec.account, spec.cwd, 'delegate', signal);
  let reclaimed = 0;
  const stats = (samples: number[]) => {
    samples.sort((a, b) => a - b);
    return [0.5, 0.95].map(p => +(1000 * samples[Math.ceil(samples.length * p) - 1]).toFixed(2));
  };
  async function measure(cold: boolean, count: number) {
    const samples = [];
    for (let i = 0; i < count; i++) {
      const at = performance.now();
      await (await take()).release(cold);
      samples.push(performance.now() - at);
      if (cold && workers.pop()?.stops === 1) reclaimed++;
    }
    return stats(samples);
  }
  await measure(true, 200);
  const cold = await measure(true, 1000);
  expect(reclaimed).toBe(1200);
  await measure(false, 1000);
  const hot = await measure(false, 10000);
  expect(workers.length).toBe(1);
  const leases = await Promise.all(Array.from({ length: 12 }, take));
  const wait = [], handoff = [];
  for (let i = -200; i < 2000; i++) {
    const at = performance.now();
    const pending = take();
    await tick();
    const free = performance.now();
    await leases[0].release();
    leases[0] = await pending;
    const end = performance.now();
    if (i < 0) continue;
    wait.push(end - at);
    handoff.push(end - free);
  }
  expect(workers.length).toBe(3);
  await Promise.all(leases.map(l => l.release()));
  await pool.release();
  expect(workers.map(w => w.stops)).toEqual([1, 1, 1]);
  expect(getEventListeners(signal, 'abort').length).toBe(0);
  console.log('pool μs [p50, p95]', JSON.stringify({ cold, hot, wait: stats(wait), handoff: stats(handoff) }));
});

it('delegateTuning 影响 Codex 委派启动参数且分池隔离，主会话/纯文本不受影响，安全底线不可放开', async () => {
  const f = fixture();
  const base = f.start('base-delegate');
  const baseSession = await base.result;
  const baseArgs = f.workers[0].args;
  expect(baseArgs).toContain('features.browser_use=false');
  expect(baseArgs).toContain('features.multi_agent=false');
  expect(baseArgs).not.toContain('features.custom_exp=false');

  // 改委派调优设置：放开 browser_use、追加禁用 custom_exp，并尝试放开底线项（multi_agent / hooks / skills）
  const tuned = f.start('tuned-delegate', {
    resources: {
      ...f.spec.resources,
      tuning: {
        deny: ['custom_exp', 'hooks', 'bad feature!'],
        allow: ['browser_use', 'multi_agent', 'hooks', 'skills.bundled.enabled'],
      },
    },
  });
  const tunedSession = await tuned.result;
  // 配置变化后起新进程，不复用旧配置 worker
  expect(f.workers.length).toBe(2);
  const tunedArgs = f.workers[1].args;
  expect(tunedArgs).not.toContain('features.browser_use=false');
  expect(tunedArgs).toContain('features.custom_exp=false');
  // 安全底线：原生子代理与固定关闭项不可被 allow 放开
  expect(tunedArgs).toContain('features.multi_agent=false');
  expect(tunedArgs).toContain('features.multi_agent_v2=false');
  expect(tunedArgs).toContain('agents.enabled=false');
  expect(tunedArgs).toContain('features.multi_agent_v2.disable_native_tools=true');
  expect(tunedArgs).toContain('skills.bundled.enabled=false');
  expect(tunedArgs).toContain('tools.experimental_request_user_input.enabled=false');
  // 非法功能名被忽略，hooks 不受 tuning 破坏（与 baseArgs 的 features.hooks 保持一致）
  expect(tunedArgs.some(a => a.includes('bad feature'))).toBe(false);
  expect(tunedArgs).toContain(baseArgs.find(a => a.startsWith('features.hooks='))!);

  // 主会话（chat）与纯文本（ephemeral）不受 tuning 影响
  const chat = await f.start('chat-ignore', {
    kind: 'chat',
    resources: { ...f.spec.resources, tuning: { deny: ['custom_exp'], allow: ['browser_use'] } },
  }).result;
  const chatArgs = f.workers[2].args;
  expect(chatArgs).toContain('features.browser_use=false');
  expect(chatArgs).not.toContain('features.custom_exp=false');

  const text = await f.start('text-ignore', {
    kind: 'delegate',
    ephemeral: true,
    resources: { ...f.spec.resources, tuning: { deny: ['custom_exp'], allow: ['browser_use'] } },
  }).result;
  const textArgs = f.workers[3].args;
  expect(textArgs).toContain('features.browser_use=false');
  expect(textArgs).not.toContain('features.custom_exp=false');
  expect(textArgs).toContain('features.shell_tool=false');

  await Promise.all([baseSession.close(), tunedSession.close(), chat.close(), text.close()]);
  await f.pool.release();
});
