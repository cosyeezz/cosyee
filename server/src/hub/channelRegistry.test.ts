import { expect, it, vi } from 'vitest';
import type { AppHubTools } from '../engine/host/appTools.js';
import { HubChannelRegistry } from './channelRegistry.js';
import { HubError } from './contract.js';

type Source = Parameters<HubChannelRegistry['register']>[0];
function source(sessionId = 'main'): Source {
  const original: Source['original'] = { kind: 'owner', authorizedMain: true, role: 'analyst', taskId: 1,
    revision: 1, workspaceId: 'local', sessionId, accountId: 'account', generation: Symbol() };
  return { original, current: () => original, registration: () => undefined };
}
const ref = { sessionId: 'main', accountId: 'account', turnId: 'turn', toolUseId: 'use', name: 'hub_baseline' };
const signal = new AbortController().signal;
function fixture() {
  const registry = new HubChannelRegistry();
  const execute = vi.fn(() => ({ content: [] }));
  const channel: AppHubTools = {
    definitions: () => [{ name: ref.name, description: '登记', category: 'task', inputSchema: {} }],
    authorize: () => ({ authorizedMain: true, operationId: 'stable', execute }),
  };
  const bind = vi.fn((_source: Source) => channel);
  return { registry, execute, bind, channel };
}

it('单实例撤销同时截断清单、授权、已授权执行和底层证明，不能复用代次', async () => {
  const { registry, execute, bind } = fixture();
  const first = source();
  expect(() => registry.register(first)).toThrow(HubError);
  registry.attachChannel(bind);
  const { tools, detach } = registry.register(first);
  const bound = bind.mock.calls[0][0];
  expect(bound.current()).toEqual(first.original);
  expect(tools.definitions('main')).toHaveLength(1);
  const grant = tools.authorize(ref)!;
  expect(grant.operationId).toBe('stable');
  expect(await grant.execute({}, signal)).toEqual({ content: [] });
  detach();
  detach();
  expect(bound.current()).toBeUndefined();
  expect(tools.definitions('main')).toEqual([]);
  expect(tools.authorize(ref)).toBeUndefined();
  expect((await grant.execute({}, signal)).isError).toBe(true);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(() => registry.register({ ...first, original: { ...first.original } })).toThrow(HubError);
});

it('撤绑定令所有旧注册永久失效，重挂同一工厂也不自动恢复', async () => {
  const { registry, execute, bind } = fixture();
  const close = registry.attachChannel(bind);
  expect(() => registry.attachChannel(bind)).toThrow(HubError);
  const first = source();
  const old = registry.register(first);
  const other = registry.register(source('other'));
  const grant = old.tools.authorize(ref)!;
  close();
  registry.attachChannel(bind);
  expect(() => registry.register(first)).toThrow(HubError);
  const fresh = registry.register(source());
  close();
  old.detach();
  expect(old.tools.authorize(ref)).toBeUndefined();
  expect(other.tools.definitions('other')).toEqual([]);
  expect((await grant.execute({}, signal)).isError).toBe(true);
  expect(execute).not.toHaveBeenCalled();
  expect(fresh.tools.authorize(ref)).toBeDefined();
});

it('同会话先撤后绑，迟到 detach 不误删新实例，其他会话不受影响', async () => {
  const { registry, channel, bind } = fixture();
  registry.attachChannel(bind);
  const old = registry.register(source());
  const grant = old.tools.authorize(ref)!;
  const other = registry.register(source('other'));
  let during: ReturnType<AppHubTools['authorize']> = grant;
  bind.mockImplementationOnce(() => { during = old.tools.authorize(ref); return channel; });
  const fresh = registry.register(source());
  expect(during).toBeUndefined();
  old.detach();
  expect((await grant.execute({}, signal)).isError).toBe(true);
  expect(fresh.tools.authorize(ref)).toBeDefined();
  expect(other.tools.authorize(ref)).toBeUndefined();
  expect(other.tools.authorize({ ...ref, sessionId: 'other' })).toBeDefined();
});

it('绑定失败不复活旧实例，重入替换后外层清理不能撤销内层', () => {
  const { registry, bind, channel } = fixture();
  registry.attachChannel(bind);
  const old = registry.register(source());
  const broken = source();
  bind.mockImplementationOnce(() => { throw new Error('private'); });
  expect(() => registry.register(broken)).toThrow(HubError);
  expect(() => registry.register(broken)).toThrow(HubError);
  expect(old.tools.authorize(ref)).toBeUndefined();
  let inner: AppHubTools | undefined;
  bind.mockImplementationOnce(() => { inner = registry.register(source()).tools; return channel; });
  expect(() => registry.register(source())).toThrow(HubError);
  expect(inner?.authorize(ref)).toBeDefined();
});

it('缺少主身份、普通会话、撤权或代次不符一律不交工厂', () => {
  const { registry, bind } = fixture();
  registry.attachChannel(bind);
  const first = source();
  const ordinary = { ...first.original, kind: 'ordinary' as const };
  expect(() => registry.register({ ...first, original: ordinary as unknown as Source['original'] })).toThrow(HubError);
  for (const live of [undefined, ordinary, { ...first.original, authorizedMain: false }, source().original]) {
    expect(() => registry.register({ ...first, current: () => live })).toThrow(HubError);
  }
  expect(bind).not.toHaveBeenCalled();
});
