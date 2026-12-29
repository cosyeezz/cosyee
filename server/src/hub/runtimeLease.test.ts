import { expect, it, vi } from 'vitest';
import { HubChannelRegistry } from './channelRegistry.js';
import { HubError } from './contract.js';
import { createRuntimeLease, type RuntimeLeaseDeps } from './runtimeLease.js';

const ref = { sessionId: 'main', accountId: 'account', turnId: 'turn', toolUseId: 'use', name: 'hub_baseline' };
const signal = new AbortController().signal;
function fixture() {
  const registry = new HubChannelRegistry();
  const execute = vi.fn(() => ({ content: [] }));
  const authorize = vi.fn(() => ({ authorizedMain: true as const, operationId: 'stable', execute }));
  const detach = registry.attachChannel(source => ({
    definitions: () => source.current() ? [{ name: ref.name, description: '登记', category: 'task', inputSchema: {} }] : [],
    authorize,
  }));
  function attempt(session = {}, driverGeneration = 1) {
    const runner = {};
    const controller = new AbortController();
    const original: RuntimeLeaseDeps['original'] = { kind: 'owner', authorizedMain: true, generation: Symbol(),
      role: 'analyst', accountId: ref.accountId, sessionId: ref.sessionId, taskId: 1, revision: 1, workspaceId: 'local' };
    const state: NonNullable<ReturnType<RuntimeLeaseDeps['current']>> = {
      runner, session, driverGeneration, owner: { ...original, turnId: ref.turnId },
    };
    const deps: RuntimeLeaseDeps = { runner, session, driverGeneration, registry, original, signal: controller.signal,
      current: () => state, registration: () => undefined };
    const lease = createRuntimeLease(deps);
    function commit() { state.driver = {}; return lease.commit(state.driver); }
    return { ...lease, state, controller, deps, commitDriver: commit };
  }
  return { attempt, detach, execute, authorize };
}

it('资源准备只发现定义；真实 live 提交后才向通道申请授权', async () => {
  const { attempt, authorize, execute } = fixture();
  const lease = attempt();
  expect(lease.tools.definitions(ref.sessionId)).toHaveLength(1);
  expect(lease.tools.authorize(ref)).toBeUndefined();
  expect(authorize).not.toHaveBeenCalled();
  expect(lease.commitDriver()).toBe(true);
  const grant = lease.tools.authorize(ref)!;
  expect(grant.operationId).toBe('stable');
  await grant.execute({}, signal);
  expect(execute).toHaveBeenCalledOnce();
  lease.close();
  expect((await grant.execute({}, signal)).isError).toBe(true);
  expect(execute).toHaveBeenCalledOnce();
});

it('启动失败、取消、错误实例提交和解绑均不能靠迟到提交恢复', () => {
  const { attempt, detach } = fixture();
  const failed = attempt();
  failed.close();
  expect(failed.commitDriver()).toBe(false);
  const cancelled = attempt();
  cancelled.controller.abort();
  expect(cancelled.tools.definitions(ref.sessionId)).toEqual([]);
  expect(cancelled.commitDriver()).toBe(false);
  const wrong = attempt();
  wrong.state.driver = {};
  expect(wrong.commit({})).toBe(false);
  expect(wrong.commit(wrong.state.driver)).toBe(false);
  const stale = attempt();
  detach();
  expect(stale.commitDriver()).toBe(false);
});

it('同 Session 启动代次不可回退或复用，新 Session 可从一开始，旧关闭不误伤', async () => {
  const { attempt, execute } = fixture();
  const session = {};
  const old = attempt(session);
  expect(old.commitDriver()).toBe(true);
  const grant = old.tools.authorize(ref)!;
  const next = attempt(session, 3);
  expect(() => attempt(session, 1)).toThrow(HubError);
  expect(() => attempt(session, 3)).toThrow(HubError);
  expect((await grant.execute({}, signal)).isError).toBe(true);
  old.close();
  expect(next.commitDriver()).toBe(true);
  const replacement = attempt();
  expect(next.tools.authorize(ref)).toBeUndefined();
  next.close();
  expect(replacement.commitDriver()).toBe(true);
  expect(replacement.tools.authorize(ref)).toBeDefined();
  expect(execute).not.toHaveBeenCalled();
});

it('已签授权也须重查原对象、启动代次及主证明，失效不可逆', async () => {
  const { attempt, execute } = fixture();
  for (const field of ['runner', 'session', 'driver', 'driverGeneration', 'revision', 'generation', 'ordinary', 'revoked']) {
    const lease = attempt();
    expect(lease.commitDriver()).toBe(true);
    const grant = lease.tools.authorize(ref)!;
    const { state, deps } = lease;
    const before = { ...state };
    switch (field) {
      case 'driverGeneration': Object.assign(state, { driverGeneration: 2 }); break;
      case 'revision': state.owner = { ...deps.original, revision: 2 }; break;
      case 'generation': state.owner = { ...deps.original, generation: Symbol() }; break;
      case 'ordinary': state.owner = { ...deps.original, kind: 'ordinary' }; break;
      case 'revoked': state.owner = undefined; break;
      default: Object.assign(state, { [field]: {} });
    }
    expect((await grant.execute({}, signal)).isError).toBe(true);
    Object.assign(state, before);
    expect(lease.tools.authorize(ref)).toBeUndefined();
    expect(lease.tools.definitions(ref.sessionId)).toEqual([]);
  }
  expect(execute).not.toHaveBeenCalled();
});

it('同一父重签时实例号不同，旧工具立即失效', () => {
  const { attempt } = fixture();
  const a = attempt();
  expect(a.commitDriver()).toBe(true);
  const b = attempt();
  expect(b.instanceId).not.toBe(a.instanceId);
  expect(a.tools.authorize(ref)).toBeUndefined();
  b.close();
  expect(b.tools.definitions(ref.sessionId)).toEqual([]);
});
