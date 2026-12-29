import { expect, it, onTestFinished, vi } from 'vitest';
import type { CosyeeToolCall, CosyeeToolResult, CosyeeToolSpec } from '../contract.js';
import { testResourceRequest } from '../testing/specFixture.js';
import { createAppTools, runnerTools, type AppHubTools, type AppToolContext } from './appTools.js';

const bare = 'hub_expand';
const sdk = 'mcp__cosyee__hub_expand';
const spec: CosyeeToolSpec = {
  name: bare, description: '扩大范围', category: 'task',
  inputSchema: { type: 'object', properties: { reason: { type: 'string' } }, additionalProperties: false },
};
const reply: CosyeeToolResult = { content: [{ type: 'text', text: 'recorded' }] };

async function fixture(ordinary = false, delegateJobs?: AppToolContext['init']['delegateJobs']) {
  const sessionId = 'synthetic', accountId = 'test', cwd = process.cwd();
  const execute = vi.fn(() => reply);
  const definitions = vi.fn<AppHubTools['definitions']>(() => delegateJobs
    ? ['delegate', 'delegate_send', 'delegate_stop', 'delegate_result', 'delegate_agents'].map(name => ({ ...spec, name }))
    : [spec, { ...spec, name: 'session_send' }]);
  const authorize = vi.fn<AppHubTools['authorize']>(() => ({ authorizedMain: true as const, operationId: 'original', execute }));
  const sessionSend = vi.fn(async () => ({ ok: false as const, error: 'not sent' }));
  const deny = vi.fn<() => string[]>(() => []);
  const tools = createAppTools();
  const context: AppToolContext = {
    engine: 'claude', accountId, onNativeId: vi.fn(), deny, hub: ordinary ? undefined : { definitions, authorize },
    init: { sessionId, delegateJobs, cwd, isNew: true, account: { id: accountId, dir: cwd }, sessionSend,
      config: { model: 'test', effort: 'medium', permissionMode: 'auto' },
      hooks: { onEvent: vi.fn(), onStatus: vi.fn(), onSettings: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn() },
    },
  };
  const execution = ordinary ? runnerTools({ kind: 'ordinary', current: () => true }, () => true) : undefined;
  onTestFinished(tools.register(context, execution));
  const request = testResourceRequest({ type: 'claude', accountId, sessionId, cwd, kind: 'chat', ephemeral: false, unattended: false });
  request.spec.policy.discovery = { externalMcp: false, skills: false, accountConfig: false };
  const { resources } = await tools.resources.resolve(request);
  const call = (patch: Partial<CosyeeToolCall> = {}) => tools.callTool({
    sessionId, turnId: 'turn', toolUseId: 'use', subagent: false, name: bare, args: { reason: 'scope' }, ...patch,
  });
  return { resources, execute, definitions, authorize, sessionSend, call, deny, context, status: tools.inspect(sessionId) };
}

it.each([bare, sdk])('管家主会话通过 SDK 注册和宿主实际分发 %s', async name => {
  const f = await fixture();
  expect(f.resources.cosyeeTools.map(t => t.name)).toEqual([bare]);
  expect(f.status?.tools).toMatchObject([{ id: sdk, permission: 'write', enabled: true }]);
  expect(await f.call({ name })).toEqual(reply);
  expect(f.authorize).toHaveBeenCalledWith({ sessionId: 'synthetic', accountId: 'test', name: bare, turnId: 'turn', toolUseId: 'use' });
  expect(f.execute).toHaveBeenCalledWith({ reason: 'scope' }, expect.any(AbortSignal));
});

it('普通主会话不能调用任一管家名称，原有工具仍可分发', async () => {
  const f = await fixture(true);
  for (const name of [bare, sdk]) await expect(f.call({ name })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await f.call({ name: 'session_send', args: { message: 'test' } });
  expect(f.sessionSend).toHaveBeenCalledOnce();
});

it('管家拒绝普通兜底、非标准前缀、子会话、身份缺失和参数冒用', async () => {
  const f = await fixture();
  for (const patch of [
    { name: 'session_send' }, { name: 'mcp_cosyee_hub_expand' }, { name: 'mcp__other__hub_expand' },
    { subagent: true }, { subagent: undefined }, { turnId: undefined }, { toolUseId: undefined },
    { args: { reason: 'scope', operationId: 'forged' } }, { args: { reason: { sessionId: 'other' } } },
  ]) await expect(f.call(patch)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(f.sessionSend).not.toHaveBeenCalled();
  expect(f.authorize).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});

it('启动清单不能替代执行前复核，未知来源、缺原操作号、撤权和计划模式均关闭', async () => {
  const f = await fixture();
  f.authorize.mockReturnValueOnce(undefined).mockReturnValueOnce({ authorizedMain: true, operationId: ' ', execute: f.execute });
  for (let i = 0; i < 2; i++) await expect(f.call()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  f.definitions.mockReturnValueOnce([]);
  await expect(f.call()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  for (const name of [sdk, bare]) {
    f.deny.mockReturnValue([name]);
    await expect(f.call()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  }
  f.deny.mockReturnValue([]);
  f.context.init.config.permissionMode = 'plan';
  await expect(f.call()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(f.authorize).toHaveBeenCalledTimes(2);
  expect(f.execute).not.toHaveBeenCalled();
});

it('四项经主调用授权且不直调任务表；普通会话仍走原任务表', async () => {
  const { DelegateJobs } = await import('../../delegate/jobs.js');
  const jobs = new DelegateJobs();
  onTestFinished(() => jobs.forget());
  const native = vi.spyOn(jobs, 'callTool').mockResolvedValue(reply);
  const hub = await fixture(false, jobs);
  const names = ['delegate', 'delegate_send', 'delegate_result', 'delegate_stop'];
  for (const name of names) {
    expect(await hub.call({ name: 'mcp__cosyee__' + name })).toEqual(reply);
    expect(hub.execute).toHaveBeenLastCalledWith({ reason: 'scope' }, expect.any(AbortSignal), expect.objectContaining({ jobs }));
  }
  hub.authorize.mockReturnValueOnce(undefined);
  await expect(hub.call({ name: 'delegate' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(hub.call({ name: 'delegate_agents' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(native).not.toHaveBeenCalled();
  const ordinary = await fixture(true, jobs);
  for (const name of names) expect(await ordinary.call({ name })).toEqual(reply);
  expect(native).toHaveBeenCalledTimes(4);
});
