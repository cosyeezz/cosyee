import { expect, it, vi } from 'vitest';
import type { CosyeeToolCall, HostServices, ResolvedResources } from '../contract.js';
import { invokeCapability } from '../resources/invocation.js';
import { randomUUID } from 'node:crypto';
import { AGENT_HOST_TOOL_NAMES, bindAgentTools } from '../shared/agentToolNames.js';
import { Session } from './session.js';
import { fakeAdapter } from './fake-adapter.js';
import { createHostTestRegistry } from './testing.js';

const snapshot = (): ResolvedResources => ({
  revision: 'same-content', tools: {}, skills: [], mcp: [],
  cosyeeTools: AGENT_HOST_TOOL_NAMES.map(name => ({ name, category: 'agent', description: name, inputSchema: {} })),
});

it.each([['pi', ''], ['agy', 'mcp_cosyee_'], ['claude', 'mcp__cosyee__']])('%s 实际回调携带绑定版本，同配置重建后旧回调失效', async (type, prefix) => {
  const session: Session = Object.assign(Object.create(Session.prototype), {
    spec: { account: { type } }, registry: { isCurrent: () => true }, live: {}, stream: { state: { turn: { turnId: 'turn' } } },
  });
  const start = () => {
    const r = snapshot(), version = randomUUID();
    r.agentBinding = bindAgentTools(type, r.cosyeeTools, version);
    return session.activeResources = session.bindAgentResources(r, true, version);
  };
  const old = start();
  const callTool = vi.fn<HostServices['callTool']>(async call => {
    if (!session.acceptsAgentCall(call)) throw new Error('stale');
    return { content: [] };
  });
  const call = (name: string): CosyeeToolCall => ({ sessionId: 's', turnId: 'turn', name, args: { agentRegistration: { version: 'fake' } } });
  for (const name of AGENT_HOST_TOOL_NAMES) {
    await invokeCapability(old, { callTool }, call(name), {});
    expect(callTool.mock.calls.at(-1)![0].agentRegistration).toEqual({ version: old.agentBinding!.version, actual: prefix + name });
    expect(session.acceptsAgentCall(call(name))).toBe(false);
    const valid = callTool.mock.calls.at(-1)![0];
    expect(session.acceptsAgentCall({ ...valid, turnId: 'previous' })).toBe(false);
    expect(session.acceptsAgentCall({ ...valid, subagent: true })).toBe(false);
  }
  expect(() => session.bindAgentResources(snapshot())).toThrow('登记与本次绑定不一致');
  const changed = structuredClone(old);
  changed.agentBinding!.entries[0]!.actual = 'AgentResult';
  expect(() => session.bindAgentResources(changed)).toThrow('登记与本次绑定不一致');
  const next = start();
  expect(() => session.bindAgentResources(old)).toThrow('登记与本次绑定不一致');
  expect(next.agentBinding!.version).not.toBe(old.agentBinding!.version);
  await expect(invokeCapability(old, { callTool }, call('AgentStart'), {})).rejects.toThrow('stale');
  await invokeCapability(next, { callTool }, call('AgentStart'), {});
  expect(session.acceptsAgentCall({ ...call('AgentCancel'), agentRegistration: callTool.mock.calls.at(-1)![0].agentRegistration })).toBe(false);
});

it.each(['pi', 'agy', 'claude'])('%s 受理真实回合后，驱动快照能调用，缺凭据、错误回合和子代理均不能触达宿主', async type => {
  const f = fakeAdapter('local', true, type);
  const create = f.adapter.createDriver;
  let host!: Pick<HostServices, 'callTool'>;
  let resources!: ResolvedResources;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    host = ctx.host;
    return { ...driver, async start(launch, emit) {
      resources = launch.resources;
      return driver.start(launch, emit);
    } };
  };
  const callTool = vi.fn<HostServices['callTool']>(async () => ({ content: [] }));
  const definitions = snapshot().cosyeeTools;
  const registry = createHostTestRegistry([f.adapter], { callTool, mcp: [], cosyeeTools: definitions });
  try {
    f.script([{ kind: 'gate', id: 'hold' }]);
    const s = await (await registry.get(type)).open({ cwd: f.cwd });
    await s.send({ messageId: 'trigger', content: [{ type: 'text', text: '开始' }] });
    await vi.waitFor(() => expect(s.state().turn?.turnId).toBeTruthy(), { interval: 5 });
    const call = { sessionId: s.sessionId, turnId: s.state().turn!.turnId, name: 'AgentList', args: {} };
    const missing = await invokeCapability(snapshot(), host, { ...call, agentRegistration: { version: resources.agentBinding!.version, actual: 'AgentList' } }, {});
    expect(missing.isError).toBe(true);
    expect(callTool).not.toHaveBeenCalled();
    await invokeCapability(resources, host, call, {});
    await expect(host.callTool(call, {})).rejects.toThrow();
    await expect(invokeCapability(resources, host, { ...call, turnId: 'old' }, {})).rejects.toThrow();
    await expect(invokeCapability(resources, host, { ...call, subagent: true }, {})).rejects.toThrow();
    expect(callTool).toHaveBeenCalledOnce();
    // 在同一真实运行回合撤回宿主提供的定义，驱动仍持有启动时的工具闭包。
    const removed = definitions.splice(0);
    await s.configure({ resources: { tools: {} } });
    await expect(invokeCapability(resources, host, call, {})).rejects.toThrow();
    expect(callTool).toHaveBeenCalledOnce();
    definitions.push(...removed);
    await s.configure({ resources: { tools: {} } });
    await invokeCapability(resources, host, call, {});
    expect(callTool).toHaveBeenCalledTimes(2);
  } finally { f.release('hold'); await registry.dispose(); }
});

it.each(['unknown', 'claude'])('登记缺失或物理名冲突不发出回调：%s', async type => {
  const session: Session = Object.assign(Object.create(Session.prototype), { spec: { account: { type } } });
  const resources = snapshot();
  resources.cosyeeTools.push({ ...resources.cosyeeTools[0]!, name: 'mcp__cosyee__AgentStart' });
  const version = randomUUID();
  resources.agentBinding = bindAgentTools(type, resources.cosyeeTools, version);
  const bound = session.bindAgentResources(resources, true, version);
  expect(bound.cosyeeTools.some(t => t.name === 'AgentStart')).toBe(false);
  const callTool = vi.fn<HostServices['callTool']>();
  const result = await invokeCapability(bound, { callTool }, { sessionId: 's', name: 'AgentStart', args: {} }, {});
  expect(result.isError).toBe(true);
  expect(callTool).not.toHaveBeenCalled();
});
