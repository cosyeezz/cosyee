import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { DriverEvent, DriverProcess, DriverStart } from '../contract.js';
import type { Json } from '../adapters/codex/common/rpc.js';
import { createCodexDriver } from '../adapters/codex/driver.js';
import { fakeAdapter } from './fake-adapter.js';
import { RuntimePlacement } from './placement.js';
import { StartAttempt } from './startAttempt.js';
import { testSessionSpec } from '../testing/specFixture.js';

function worker(pid: number, signal?: AbortSignal) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new PassThrough(), { stdin, stdout }) as unknown as DriverProcess['child'];
  let exit!: () => void;
  const exited: DriverProcess['exited'] = new Promise(resolve => {
    exit = () => resolve({ code: 0, signal: null });
  });
  const send = (msg: Json) => stdout.write(JSON.stringify(msg) + '\n');
  const threads: Json[] = [];
  const stop = vi.fn(async () => { exit(); await exited; });
  stdin.on('data', chunk => {
    const msg = JSON.parse(chunk.toString());
    if (msg.id == null) return;
    if (msg.method === 'thread/start') { threads.push(msg); return; }
    const result: Json = {
      initialize: { userAgent: 'test/0.175.0' },
      'turn/start': { turn: { id: 'turn' } },
    };
    send({ id: msg.id, result: result[msg.method] ?? {} });
  });
  return { pid, child, exited, signal, stop, send, threads };
}

async function host() {
  const ref = { machine: 'local', type: 'scripted', accountId: 'a' };
  const workers: ReturnType<typeof worker>[] = [];
  const adapter = fakeAdapter().adapter;
  const create = vi.spyOn(adapter, 'createDriver');
  adapter.site = async () => ({ home: process.cwd(), env: {}, mounts: [], loopback: [] });
  const placement = new RuntimePlacement({
    bindings: {
      namespaceOf: () => null, info: () => ({ mode: 'direct', state: 'ok' }), onChange: () => () => {},
    },
    route: { routeOf: () => ({ place: 'host' }), onChange: () => () => {} },
    spawn: (_command, _args, options) => {
      const proc = worker(workers.length + 1, options?.signal);
      workers.push(proc);
      return proc;
    },
  }, () => adapter, () => ({
    async call() { return []; }, async api() { throw Error(); }, async callTool() { throw Error(); },
  }));
  onTestFinished(() => placement.releaseAccount(ref));
  const { account } = await placement.driver(ref);
  const [ctx] = create.mock.calls[0];
  return { ctx, account, workers };
}

it('宿主启动取消只停止一次独占进程，不接管启动外的进程', async () => {
  const { ctx, workers } = await host();
  const attempt = new StartAttempt();
  const opening = attempt.run(async () => {
    await ctx.spawn('fake', []).exited;
    throw Error('进程退出');
  }, () => {});
  const other = ctx.spawn('fake', []);
  attempt.cancel();
  await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
  await attempt.cleanup;
  expect(workers[0].signal).toBe(attempt.signal);
  expect(workers[0].stop).toHaveBeenCalledTimes(1);
  expect(workers[1].signal).toBeUndefined();
  expect(workers[1].stop).not.toHaveBeenCalled();
  await other.stop();
});

it('宿主 Codex 的 B 提交后取消首租户 A，B 仍能完成一轮，共享进程由池回收', async () => {
  const { ctx, account, workers } = await host();
  const driver = createCodexDriver({ ...ctx, cli: { command: 'fake', version: '0.175.0' } });
  const spec: DriverStart = {
    cwd: process.cwd(), account, sessionId: 'a', systemPrompt: '',
    spec: testSessionSpec('codex', 'delegate', { sessionId: 'a', unattended: false }),
    resources: { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: [] },
  };
  const a = new StartAttempt(), b = new StartAttempt();
  onTestFinished(async () => { a.cancel(); b.cancel(); await driver.dispose(); });
  const opening = a.run(emit => driver.start(spec, emit), () => {});
  const cancelled = expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });
  await tick();
  const w = workers[0];
  expect(w.threads).toHaveLength(1);
  const events: DriverEvent[] = [];
  const pending = b.run(emit => driver.start({ ...spec, sessionId: 'b' }, emit), event => events.push(event));
  await tick();
  expect(workers).toHaveLength(1);
  expect(w.threads).toHaveLength(2);
  w.send({ id: w.threads[1].id, result: { thread: { id: 'b' } } });
  const live = await pending;
  a.cancel();
  await cancelled;
  await a.cleanup;
  await tick();
  expect(w.signal).toBeUndefined();
  expect(w.stop).not.toHaveBeenCalled();
  expect(events.some(e => e.kind === 'exit')).toBe(false);
  w.send({ id: w.threads[0].id, result: { thread: { id: 'late' } } });
  await live.prompt({ turnId: 'p', messages: [{ messageId: 'm', source: 'user', content: [{ type: 'text', text: 'ok' }] }] });
  w.send({ method: 'turn/completed', params: { threadId: 'b', turn: { id: 'turn', status: 'completed' } } });
  expect(events.some(e => e.kind === 'turn.end')).toBe(true);
  await live.close();
  expect(w.stop).not.toHaveBeenCalled();
  await driver.release(account.accountId);
  expect(w.stop).toHaveBeenCalledTimes(1);
});
