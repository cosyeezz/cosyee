import { getEventListeners } from 'node:events';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { bindDriver } from '../../../engine-host/host.ts';
import type { DriverContext, DriverProcess, DriverStart, EngineDriver, Link } from '../engine/contract.ts';
import { connectSandbox } from '../engine/runtime/sandbox.ts';
import { currentStartSignal } from '../engine/runtime/startAttempt.ts';
import { testSessionSpec } from '../engine/testing/specFixture.ts';
import { transportPair } from './testkit.ts';

const noop = () => {};
async function unexpected(): Promise<never> { throw new Error('不应触发此调用'); }
const host = { callTool: unexpected, api: unexpected, call: unexpected };
const ref = { machine: 'local', type: 'test', accountId: 'account' };
const install = { kind: 'npm', package: 'test', version: '1', bin: 'test' } as const;

// 按 DriverStart 的 UTF-8 JSON 字节数补齐。两种大包只改变 schema 的引用关系。
function payload(kib: 8 | 47, shared = false): DriverStart {
  const spec: DriverStart = {
    sessionId: 's0000', account: { accountId: 'account', home: '/fake', env: {} }, cwd: '/test',
    spec: testSessionSpec('claude', 'chat', { sessionId: 's0000' }), systemPrompt: '',
    resources: { revision: '1', tools: {}, skills: [], mcp: [], cosyeeTools: [] },
  };
  spec.systemPrompt = 'p'.repeat(8192 - Buffer.byteLength(JSON.stringify(spec)));
  if (kib === 8) return spec;
  const { skills, cosyeeTools } = spec.resources;
  for (let i = 0; i < 64; i++) {
    skills.push({
      id: 's' + i, name: 'skill' + i, description: 's'.repeat(128),
      mode: 'on', source: 'project', dir: '/test/skills/' + i,
    });
    cosyeeTools.push({
      name: 'tool' + i, description: 't'.repeat(96), category: 'read',
      inputSchema: shared && i ? cosyeeTools[0].inputSchema : {
        type: 'object', properties: {
          query: { type: 'string', description: 'query' }, limit: { type: 'integer', minimum: 1, maximum: 20 },
        }, required: ['query'], additionalProperties: false,
      },
    });
  }
  const padding = kib * 1024 - Buffer.byteLength(JSON.stringify(spec));
  for (let i = 0; i < 64; i++) cosyeeTools[i].description += 't'.repeat(Math.floor((padding + i) / 64));
  return spec;
}

async function open(receive?: (spec: DriverStart) => void) {
  const transport = transportPair(), { server, client } = transport;
  const counters = { starts: 0, closes: 0, spawns: 0, stops: 0, live: 0, peak: 0 };
  const spawn: DriverContext['spawn'] = () => {
    counters.spawns++;
    counters.peak = Math.max(counters.peak, ++counters.live);
    let exit!: (status: Awaited<DriverProcess['exited']>) => void;
    const exited: DriverProcess['exited'] = new Promise(resolve => { exit = resolve; });
    return {
      pid: 1, child: {} as DriverProcess['child'], exited,
      async stop() {
        counters.stops++;
        counters.live--;
        exit({ code: 0, signal: null });
      },
    };
  };
  const make = (launch: DriverContext['spawn']): EngineDriver => ({
    probe: unexpected, models: unexpected, inventory: unexpected, release: unexpected, async dispose() {},
    async start(spec) {
      counters.starts++;
      receive?.(spec);
      await Promise.resolve();
      const child = launch('fake', []);
      return {
        native: null, prompt: unexpected, interrupt: unexpected, configure: unexpected, reply: unexpected, inventory: unexpected,
        async close() { counters.closes++; await child.stop(); },
      };
    },
  });

  const local: AbortSignal[] = [], remote: AbortSignal[] = [];
  const handle = server.handle.bind(server);
  server.handle = (name, fn) => handle(name, (params, ctx) => {
    if (name === 'driver.start') remote.push(ctx.signal);
    return fn(params, ctx);
  });
  const cleanup = await bindDriver(server, async (ctx: DriverContext) => make(ctx.spawn), {
    machine: ref.machine, platform: 'linux', workDir: '/test', spawn, host, log: noop, fetch: unexpected,
  });
  handle('driver.init', async () => {});
  handle('driver.dispose', cleanup);
  await transport.open();
  const { driver } = await connectSandbox(client, host, ref, install, { acquire: async () => ({ release() {} }) });
  const call = client.call.bind(client);
  const timing = { begin: 0, pre: [] as number[] };
  client.call = function<T>(method: string, params: unknown, options?: Parameters<Link['call']>[2]) {
    if (method === 'driver.start') {
      timing.pre.push(performance.now() - timing.begin);
      if (options?.signal) local.push(options.signal);
    }
    return call<T>(method, params, options);
  };
  return {
    driver, local, remote, timing, counters,
    async dispose() {
      try { await driver.dispose(); }
      finally { transport.close(); }
    },
  };
}

function listenerCount(signals: AbortSignal[]) {
  let count = 0;
  for (const signal of signals) count += getEventListeners(signal, 'abort').length;
  return count;
}

function us(ms: number) { return Math.round(ms * 1e5) / 100; }

function percentiles(times: number[]) {
  times.sort((a, b) => a - b);
  const at = (q: number) => us(times[Math.ceil(times.length * q) - 1]);
  return { p50: at(0.50), p95: at(0.95), p99: at(0.99) };
}

async function measure(batch: DriverStart[], count: number) {
  const f = await open(), { timing, local, remote } = f;
  const latency: number[] = [];
  let start = 0, close = 0, audit = 0, listeners = 0, signals = 0, deferred = 0;
  try {
    const before = process.memoryUsage();
    const loopBegin = performance.now();
    for (let i = 0; i < count; i += batch.length) {
      const begin = performance.now();
      const pending = batch.map(spec => {
        const at = performance.now();
        timing.begin = at;
        return f.driver.start(spec, noop).then(session => {
          latency.push(performance.now() - at);
          return session;
        });
      });
      // 并发共用一个起点槽，只在同一调用栈进入 Link 时成立。
      if (timing.pre.length !== i + batch.length) deferred++;
      const sessions = await Promise.all(pending);
      const started = performance.now();
      start += started - begin;
      // 取样在启动和关闭计时区间之外，不把观察监听器本身的耗时算给产品。
      signals += local.length + remote.length;
      listeners += listenerCount(local) + listenerCount(remote);
      local.length = remote.length = 0;
      const checked = performance.now();
      audit += checked - started;
      await Promise.all(sessions.map(session => session.close()));
      close += performance.now() - checked;
    }
    const wall = performance.now() - loopBegin;
    const after = process.memoryUsage();
    expect(deferred).toBe(0);
    expect(timing.pre).toHaveLength(count);
    expect(latency).toHaveLength(count);
    expect(signals).toBe(count * 2);
    expect(listeners).toBe(0);
    expect(f.counters).toStrictEqual({
      starts: count, closes: count, spawns: count, stops: count, live: 0, peak: batch.length,
    });
    const pre = percentiles(timing.pre), response = percentiles(latency);
    return {
      preCall: pre.p50, preP95: pre.p95, preP99: pre.p99,
      latency: response.p50, latencyP95: response.p95, latencyP99: response.p99,
      start: us(start / count), close: us(close / count), audit: us(audit / count),
      startMs: start, wallMs: wall, startsPerSecond: count * 1000 / start, cyclesPerSecond: count * 1000 / wall,
      signals, listeners, ...f.counters,
      heapKiB: Math.round((after.heapUsed - before.heapUsed) / 1024),
      rssKiB: Math.round((after.rss - before.rss) / 1024),
    };
  } finally { await f.dispose(); }
}

// 只测当前检出的产品。单独启用，避免回归用例先预热异常输入。
if (process.env.COSYEE_START_COST === 'current') {
  it('current 远端启动成本，串行与并发批次均回收会话和进程', async () => {
    for (const kib of [8, 47] as const) {
      const spec = payload(kib);
      expect(Buffer.byteLength(JSON.stringify(spec))).toBe(kib * 1024);
      for (const width of [1, 32]) {
        const batch = Array.from({ length: width }, (_, i) => ({
          ...spec, sessionId: 's' + String(i).padStart(4, '0'),
        }));
        const count = kib === 8 ? 128 : 64;
        await measure(batch, 64);
        const data = await measure(batch, count);
        console.log('start-cost', JSON.stringify({ name: 'current', kib, width, count, ...data }));
      }
    }
  });
} else {
  const badFunction = { code: 'INVALID_ARGUMENT', message: '驱动启动参数不能包含函数' };
  const badSignal = { code: 'INVALID_ARGUMENT', message: '驱动启动参数不能包含取消信号' };

  describe('远端启动的完整参数检查', () => {
    it('并发传送 8/47 KiB，独立与共享 schema 完整到达，信号分离并在关闭前解除监听', async () => {
      // 同一技能会话不能重复启动，三份用等长的不同编号。
      const sent = [payload(8), payload(47), payload(47, true)].map((spec, i) => ({ ...spec, sessionId: 's000' + i }));
      const expected = structuredClone(sent), got: DriverStart[] = [];
      const f = await open(spec => got.push(spec));
      try {
        expect(sent.map(s => Buffer.byteLength(JSON.stringify(s)))).toEqual([8192, 48128, 48128]);
        const started = Promise.all(sent.map(s => f.driver.start(s, noop)));
        await expect(started).resolves.toHaveLength(3);
        const sessions = await started;
        expect(got).toStrictEqual(expected);
        expect(sent).toStrictEqual(expected);
        expect(f.timing.pre).toHaveLength(3);
        expect(new Set([...f.local, ...f.remote]).size).toBe(6);
        expect(listenerCount(f.local) + listenerCount(f.remote)).toBe(0);
        await Promise.all(sessions.map(s => s.close()));
        expect(f.counters).toStrictEqual({ starts: 3, closes: 3, spawns: 3, stops: 3, live: 0, peak: 3 });
      } finally { await f.dispose(); }
    });

    it('每次重新检查已成功的同一输入，最后一个工具的深层数组也在 RPC 前拒绝', async () => {
      const f = await open();
      const data = payload(47), schema = data.resources.cosyeeTools[63].inputSchema;
      try {
        await (await f.driver.start(data, noop)).close();
        schema.extra = [null, false, { list: [0, '', noop] }];
        await expect(f.driver.start(data, noop)).rejects.toMatchObject(badFunction);
        schema.extra = [[new AbortController().signal]];
        await expect(f.driver.start(data, noop)).rejects.toMatchObject(badSignal);
        expect(f.timing.pre).toHaveLength(1);
        expect(f.counters.starts).toBe(1);
        delete schema.extra;
        await (await f.driver.start(data, noop)).close();
        expect(f.counters.stops).toBe(2);
      } finally { await f.dispose(); }
    });

    it('枚举继承字段和无原型对象，保留数组迭代顺序，不能用 toJSON 隐藏非法值', async () => {
      const f = await open();
      const signal = new AbortController().signal;
      let serialized = 0;
      const mask = () => { serialized++; return {}; };
      const callable = Object.assign(() => {}, payload(8));
      const hidden = Object.defineProperty({ nested: signal }, 'toJSON', { value: mask });
      const custom = [1, 2];
      Object.defineProperty(custom, Symbol.iterator, { value: function* () { yield signal; } });
      const inherited = Object.create({ get extra() { return noop; } });
      const bare = Object.assign(Object.create(null), { extra: [noop] });
      try {
        await expect(f.driver.start(callable, noop)).rejects.toMatchObject(badFunction);
        for (const [extra, failure] of [
          [inherited, badFunction], [bare, badFunction], [custom, badSignal],
          [{ toJSON: mask }, badFunction], [hidden, badSignal],
        ] as const) {
          const request = { ...payload(8), extra };
          await expect(f.driver.start(request, noop)).rejects.toMatchObject(failure);
        }
        expect(serialized).toBe(0);
        expect(f.timing.pre).toHaveLength(0);
      } finally { await f.dispose(); }
    });

    it('共享节点和环只读一次，按深度优先顺序保留第一个错误与 getter 抛错', async () => {
      const f = await open();
      const reads: string[] = [];
      const leaf = { get value() { reads.push('leaf'); return null; } };
      const cycle: { self?: object; leaf: object } = { leaf };
      cycle.self = cycle;
      const sentinel = new Error('getter');
      const last = { get value(): never { reads.push('last'); throw sentinel; } };
      const first = new Proxy({ value: new AbortController().signal }, {
        get(target, key, receiver) { reads.push(String(key)); return Reflect.get(target, key, receiver); },
      });
      try {
        const request = { ...payload(8), extra: [cycle, leaf, { first }, last, noop] };
        await expect(f.driver.start(request, noop)).rejects.toMatchObject(badSignal);
        expect(reads).toEqual(['leaf', 'value']);
        const throwing = { ...payload(8), extra: [last, noop] };
        await expect(f.driver.start(throwing, noop)).rejects.toBe(sentinel);
        expect(reads).toEqual(['leaf', 'value', 'last']);
        expect(f.timing.pre).toHaveLength(0);
      } finally { await f.dispose(); }
    });

    it('getter 同步重入同账号启动，内层不能借用外层已访问集合', async () => {
      const f = await open();
      let inside = false, nested: Promise<unknown> | undefined;
      const extra = {
        get value(): unknown {
          if (inside) return noop;
          if (!nested) {
            inside = true;
            const request = { ...payload(8), sessionId: 'inner', extra };
            nested = f.driver.start(request, noop).catch(error => error);
            inside = false;
          }
          return 'outer';
        },
      };
      try {
        const outer = { ...payload(8), extra };
        const active = await f.driver.start(outer, noop);
        expect(await nested).toMatchObject(badFunction);
        expect(f.timing.pre).toHaveLength(1);
        await active.close();
        expect(f.counters.stops).toBe(1);
      } finally { await f.dispose(); }
    });

    it('入口同步读取 getter，拒绝前不进入启动作用域或发送 RPC', async () => {
      const f = await open();
      const scopes: (AbortSignal | undefined)[] = [];
      const data = { ...payload(8), get extra() { scopes.push(currentStartSignal()); return noop; } };
      try {
        const result = f.driver.start(data, noop).catch(error => error);
        const atReturn = scopes.slice();
        expect(await result).toMatchObject(badFunction);
        expect(atReturn).toStrictEqual([undefined]);
        expect(scopes).toStrictEqual(atReturn);
        expect(f.timing.pre).toHaveLength(0);
      } finally { await f.dispose(); }
    });

    it('释放后的入口先报关闭，不能提前触碰 getter', async () => {
      const f = await open();
      await f.dispose();
      let reads = 0;
      const data = { ...payload(8), get extra() { reads++; return noop; } };
      await expect(f.driver.start(data, noop)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
      expect(reads).toBe(0);
      expect(f.timing.pre).toHaveLength(0);
    });
  });
}
