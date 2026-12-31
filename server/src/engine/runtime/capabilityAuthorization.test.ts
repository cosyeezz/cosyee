import { expect, it, onTestFinished, vi } from 'vitest';
import { resolvedTools, type DriverContext, type DriverStart, type ResolvedResources } from '../contract.js';
import { invokeCapability } from '../resources/invocation.js';
import { demoMcp, fakeAdapter } from './fake-adapter.js';
import { createHostTestRegistry } from './testing.js';

async function activeTurn() {
  const f = fakeAdapter();
  const demo = demoMcp({});
  const resources = demo.resources!;
  let policy!: ResolvedResources;
  const resolve = vi.fn(async (...args: Parameters<typeof resources.resolve>) => {
    const launch = await resources.resolve(...args);
    policy = structuredClone(launch.resources);
    return launch;
  });
  const invocationPolicy = vi.fn(async () => structuredClone(policy));
  const revoke = () => { policy.tools = { disable: ['mcp__demo__echo'] }; };
  const dispatched = vi.fn();
  let host!: DriverContext['host'];
  let start!: DriverStart;
  const create = f.adapter.createDriver;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    return { ...driver, async start(spec, emit) {
      host = ctx.host;
      start = spec;
      return driver.start(spec, emit);
    } };
  };
  const registry = createHostTestRegistry([f.adapter], {
    ...demo, resources: { ...resources, resolve, invocationPolicy },
    async fetch(url, init) {
      if (typeof init?.body === 'string' && JSON.parse(init.body).method === 'tools/call') dispatched();
      return demo.fetch!(url, init);
    },
  });
  onTestFinished(async () => {
    f.release('hold');
    await registry.dispose();
  });
  f.script([{ kind: 'gate', id: 'hold' }]);
  const session = await (await registry.get(f.type)).open({ cwd: f.cwd });
  await session.send({ messageId: 'message', content: [{ type: 'text', text: '回显' }] });
  await vi.waitFor(() => expect(session.state().turn?.turnId).toBeTruthy(), { interval: 5 });
  const turn = session.state().turn!.turnId;
  const tools = resolvedTools(start.resources);
  expect(tools).toHaveLength(1);
  resolve.mockClear();
  const call = (turnId = turn, signal?: AbortSignal, toolUseId = 'use') => invokeCapability(start.resources, host, {
    sessionId: start.sessionId, turnId, toolUseId, name: tools[0].name, args: { text: 'echo' },
  }, {signal});
  return { call, dispatched, revoke, policy, resolve, invocationPolicy };
}

it('当前轮次经 capability.active 前后复核并回显，不重新 resolve 启动资源', async () => {
  const f = await activeTurn();
  expect(await f.call()).toMatchObject({ content: [{ type: 'text', text: '{"text":"echo"}' }] });
  expect(f.dispatched).toHaveBeenCalledOnce();
  expect(f.invocationPolicy).toHaveBeenCalledTimes(2);
  expect(f.resolve).not.toHaveBeenCalled();
});

it.runIf(process.env.COSYEE_CAPABILITY_BENCH === '1')('测量宿主双向复核与模拟回显的分项耗时', async () => {
  const f = await activeTurn();
  const samples: number[] = [], checks: number[] = [];
  const check = f.invocationPolicy.getMockImplementation()!;
  let policyMs = 0;
  f.invocationPolicy.mockImplementation(async () => {
    const start = performance.now();
    try { return await check(); } finally { policyMs += performance.now() - start; }
  });
  for (let i = 0; i < 220; i++) {
    policyMs = 0;
    const start = performance.now();
    const result = await f.call(undefined,undefined,`bench-${i}`);
    const elapsed = performance.now() - start;
    expect(result.isError).not.toBe(true);
    if (i >= 20) { samples.push(elapsed); checks.push(policyMs); }
  }
  expect(f.invocationPolicy).toHaveBeenCalledTimes(440);
  expect(f.dispatched).toHaveBeenCalledTimes(220);
  const stats = (values: number[]) => {
    values.sort((a,b) => a-b);
    return {p50:values[99],p95:values[189]};
  };
  console.info('capability-bench-ms', JSON.stringify({node:process.version,n:samples.length,
    registryWithFakeHttp:stats(samples),twoInMemoryPolicyReads:stats(checks)}));
});

it('错误轮次在读取实时策略前拒绝，不发送外部调用', async () => {
  const f = await activeTurn();
  expect(await f.call('wrong-turn')).toMatchObject({ isError: true });
  expect(f.dispatched).not.toHaveBeenCalled();
  expect(f.invocationPolicy).not.toHaveBeenCalled();
  expect(f.resolve).not.toHaveBeenCalled();
});

it.each(['撤权', '同名来源变更'])('%s 后拒绝发送外部调用', async change => {
  const f = await activeTurn();
  if (change === '撤权') f.revoke();
  else f.policy.mcp = [{ name: 'demo', transport: 'http', url: 'http://changed.invalid/mcp' }];
  expect(await f.call()).toMatchObject({ isError: true });
  expect(f.dispatched).not.toHaveBeenCalled();
  expect(f.invocationPolicy).toHaveBeenCalledOnce();
  expect(f.resolve).not.toHaveBeenCalled();
});

it.each([0,1])('复核挂起时取消，不等待迟到的授权或重放调用（已发出 %i 次）', async count => {
  const f = await activeTurn();
  const abort = new AbortController();
  if (count) f.invocationPolicy.mockResolvedValueOnce(f.policy);
  let release!: (policy: ResolvedResources) => void;
  f.invocationPolicy.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = f.call(undefined,abort.signal);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'), {interval:5});
  abort.abort();
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('echo');
  if (count) expect(JSON.stringify(result)).toContain('不要自动重试');
  release(f.policy);
  await new Promise(resolve => setImmediate(resolve));
  expect(f.dispatched).toHaveBeenCalledTimes(count);
});

it('外部调用中撤权，复核拒绝返回回显内容', async () => {
  const f = await activeTurn();
  f.dispatched.mockImplementationOnce(f.revoke);
  const result = await f.call();
  expect(f.dispatched).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ isError: true });
  expect(JSON.stringify(result)).not.toContain('echo');
  expect(f.invocationPolicy).toHaveBeenCalledTimes(2);
  expect(f.resolve).not.toHaveBeenCalled();
});
