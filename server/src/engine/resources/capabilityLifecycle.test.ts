import { expect, it, onTestFinished, vi } from 'vitest';
import { resolvedTools, type DriverContext, type DriverSession, type DriverStart,
  type EngineDriver, type ResolvedResources } from '../contract.js';
import { starts } from '../shared/startScope.js';
import { testDriverStart } from '../testing/specFixture.js';
import { capabilityDriver } from './capabilityDriver.js';
import { approvalPolicy, invokeCapability } from './invocation.js';

function resources(names = ['demo'], only?: string[]): ResolvedResources {
  return {
    revision: 'initial', tools: only ? { only } : {}, skills: [], cosyeeTools: [],
    mcp: names.map(name => ({ name, transport: 'http', url: `https://fixture.invalid/${name}` })),
  };
}

async function fixture(options: { status?: number; cancel?: AbortController; output?: string } = {}) {
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (typeof init?.body !== 'string') throw Error('未知测试请求');
    const source = new URL(String(url)).pathname.slice(1);
    const { id, method, params } = JSON.parse(init.body);
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        if (options.status) return new Response(null, { status: options.status });
        return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: source, version: '1' } });
      case 'notifications/initialized': return new Response(null, { status: 202 });
      case 'tools/list':
        options.cancel?.abort();
        return reply({ tools: [{ name: source === 'a' ? 'b__echo' : 'echo', description: source,
          inputSchema: { type: 'object' } }] });
      case 'tools/call':
        calls.push(`${source}:${params.name}`);
        return reply({ content: [{ type: 'text', text: options.output ?? source }] });
      default: throw Error(`未知 MCP 方法 ${method}`);
    }
  };
  const cwd = process.cwd();
  const ctx: DriverContext = {
    machine: 'local', platform: process.platform, workDir: cwd, log: vi.fn(), spawn: vi.fn(), fetch,
    host: { call: async () => true, callTool: vi.fn(), api: vi.fn() },
  };
  const session: DriverSession = {
    native: null, prompt: vi.fn(), interrupt: vi.fn(), reply: vi.fn(), close: vi.fn(),
    async inventory() { return { tools: [], mcp: [] }; },
    async configure() { return { tools: { effective: 'now' }, mcp: { effective: 'now' } }; },
  };
  const start = vi.fn(async (_start: DriverStart) => session);
  const inner: EngineDriver = {
    probe: vi.fn(), models: vi.fn(), inventory: vi.fn(), start, release: vi.fn(), dispose: vi.fn(),
  };
  const driver = await capabilityDriver(ctx, async () => inner);
  onTestFinished(() => driver.dispose());
  const open = (r = resources()) => driver.start(testDriverStart('pi', {
    sessionId: 'fixture', capabilityEpoch: 'epoch', cwd, account: { accountId: 'a', home: cwd, env: {} },
    systemPrompt: '', resources: r,
  }), vi.fn());
  const launch = () => start.mock.calls.at(-1)![0];
  const call = (name: string, toolUseId: string) => invokeCapability(launch().resources, ctx.host, {
    sessionId: 'fixture', turnId: 'turn', toolUseId, name, args: {},
  });
  return { open, launch, start, calls, call, driver, inner, configure:vi.spyOn(session, 'configure') };
}

it('空闲清单仅公开过滤后的策略，私有审批仍能识别原始禁用项且不启动服务', async () => {
  const f = await fixture();
  const r = resources();
  r.tools.disable = ['mcp__demo__echo'];
  vi.mocked(f.inner.inventory).mockResolvedValue({tools:[],mcp:[]});
  const cwd = process.cwd();
  const seen = await f.driver.inventory({accountId:'a',home:cwd,env:{}},{cwd,resources:r});
  const snapshot = vi.mocked(f.inner.inventory).mock.calls[0][1].resources;
  expect(snapshot.mcp).toEqual([]);
  expect(snapshot.tools.disable).toEqual([]);
  expect(approvalPolicy(snapshot).disable).toEqual(['mcp__demo__echo']);
  expect(seen.mcp).toMatchObject([{name:'demo',state:'unknown'}]);
  expect(f.start).not.toHaveBeenCalled();
});

it('无来源启动和热更新都隐藏原始策略与启动证明，不放宽空白名单', async () => {
  const f = await fixture();
  const r = resources([], ['mcp__private__echo']);
  const session = await f.open(r);
  expect(f.launch()).not.toHaveProperty('capabilityEpoch');
  expect(f.launch().resources.tools.only).toEqual([]);
  await session.configure({resources:r});
  expect(f.configure.mock.calls[0][0].resources?.tools.only).toEqual([]);
  expect(r.tools.only).toEqual(['mcp__private__echo']);
});

it('普通版本号不遮蔽清单，响应中的认证值不交付也不重试', async () => {
  const f = await fixture({output:'credential: fixture-only-key'});
  await f.open({...resources(),mcp:[{name:'demo', transport:'http', url:'https://fixture.invalid/demo?version=1',
    headers:{Authorization:'Bearer fixture-only-key'}}]});
  expect(resolvedTools(f.launch().resources).map(t=>t.name)).toEqual(['echo']);
  const result = await f.call('echo','call');
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('fixture-only-key');
  expect(f.calls).toEqual(['demo:echo']);
});

it('tools/list 期间取消 currentStartSignal，启动拒绝且不启动内层驱动', async () => {
  const cancel = new AbortController();
  const f = await fixture({ cancel });
  await expect(starts.run({ signal: cancel.signal }, () => f.open())).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancel.signal.aborted).toBe(true);
  expect(f.start).not.toHaveBeenCalled();
});

it.each([401, 403])('初始化 HTTP %i 在会话清单中标为 needs-auth，不公开工具', async status => {
  const f = await fixture({ status });
  const session = await f.open();
  expect(await session.inventory()).toEqual({ tools: [], mcp: [
    { name: 'demo', source: 'session', state: 'needs-auth', toolIds: [] },
  ] });
  expect(resolvedTools(f.launch().resources)).toEqual([]);
});

it('撤销后重新授权仅在 next-start 生效，旧会话不能恢复调用', async () => {
  const f = await fixture();
  const r = resources();
  const session = await f.open(r);
  const [{ name }] = resolvedTools(f.launch().resources);
  await session.configure({ resources: { ...r, revision: 'off', tools: { disable: ['mcp__demo__echo'] } } });
  expect(await f.call(name, 'off')).toMatchObject({ isError: true });
  const restored = { ...r, revision: 'on' };
  expect(await session.configure({ resources: restored })).toMatchObject({ tools: { effective: 'next-start' } });
  expect(await f.call(name, 'restored')).toMatchObject({ isError: true });
  await session.close();
  await f.open(restored);
  expect(await f.call(name, 'new')).toMatchObject({ content: [{ type: 'text', text: 'demo' }] });
  expect(f.calls).toEqual(['demo:echo']);
});

it('a 的 b__echo 与 a__b 的 echo 拼接同名时仅公开并执行一次 a 来源', async () => {
  const f = await fixture();
  const session = await f.open(resources(['a', 'a__b'], ['mcp__a__b__echo']));
  expect((await session.inventory()).mcp).toContainEqual(expect.objectContaining({name:'a__b', state:'failed', toolIds:[]}));
  const tools = resolvedTools(f.launch().resources);
  expect(tools).toHaveLength(1);
  expect(tools[0].description).toBe('a');
  expect(await f.call(tools[0].name, 'one')).toMatchObject({ content: [{ type: 'text', text: 'a' }] });
  expect(f.calls).toEqual(['a:b__echo']);
});

it('启动时不在白名单的来源或工具重新授权仅在新启动生效', async () => {
  for (const tools of [{only:[]}, {disable:['mcp__demo__echo']}]) {
    const f = await fixture();
    const session = await f.open({...resources(),tools});
    expect(resolvedTools(f.launch().resources)).toEqual([]);
    const receipt = await session.configure({resources: resources()});
    expect([receipt.tools?.effective, receipt.mcp?.effective]).toContain('next-start');
    expect(f.calls).toEqual([]);
  }
});

it('驱动 spec.policy 与 resources.tools 的 only 只含公开名，不泄露外部原名', async () => {
  const f = await fixture();
  const original = 'mcp__demo__echo';
  await f.open(resources(['demo'], [original]));
  const { spec, resources: projected } = f.launch();
  const tools = resolvedTools(projected);
  expect(tools).toHaveLength(1);
  for (const policy of [spec.policy, projected.tools]) {
    expect(policy.only).toEqual([`mcp__cosyee__${tools[0].name}`]);
    expect(JSON.stringify(policy)).not.toContain(original);
  }
});
