import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIRECT_NAMESPACE_ID, type AccountRef } from '@cosyee/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TopologyStore } from '../../egress/store.js';
import { VmRegistry } from '../../vm/instances.js';
import { unregisterVm } from '../../vm/vm.js';
import type { VmHost } from '../contract.js';
import { VM_SETTING, type PlacementSources, type ProcessPlacement } from './processPlacement.js';
import { createClaudeAdapter } from '../../accounts/adapters/index.js';
import { openVmFleet } from './vmFleet.js';

// 新机的登记标识由 VmRegistry 生成；所有实例都在宿主边界截断，不调用发行版管理命令。
vi.mock('../../vm/vm.js', () => ({
  createVmHost: vi.fn((): VmHost => {
    const unexpected = () => { throw new Error('路由测试不应启动或执行虚拟机命令'); };
    return {
      status: async () => ({ kind: 'wsl2', state: 'stopped', version: '1' }),
      ensure: vi.fn(unexpected), exec: unexpected, spawn: unexpected,
      stop: async () => {}, drain: async () => {}, onState: () => () => {},
      paths: { toGuest: p => p, toHost: p => p },
    };
  }),
  unregisterVm: vi.fn(async () => {}),
  isInstallRequiredError: () => false,
}));

const account = (accountId: string): AccountRef => ({ machine: 'local', type: 'codex', accountId });
const host = account('host');
const direct = account('direct');
const first = account('first');
const second = account('second');
const distro = 'cosyee-engine-test-fleet';
let home: string;
let placement: ProcessPlacement | undefined;

beforeEach(async () => {
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', distro);
  home = await mkdtemp(join(tmpdir(), 'cosyee-engine-test-fleet-'));
  vi.stubEnv('COSYEE_HOME', home);
});

afterEach(async () => {
  try { await placement?.close(); } finally {
    placement = undefined;
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

function sources(ids: Map<string, string>): PlacementSources {
  return {
    places: {
      placeOf: ref => ref.accountId === host.accountId ? 'host' : ids.has(ref.accountId) ? 'vm' : undefined,
      vmIdOf: ref => ids.get(ref.accountId),
    },
    accounts: async () => [host, ...Array.from(ids.keys(), account)].map(ref => ({
      ref, label: ref.accountId, groupLabel: ref.type, state: 'unknown', isDefault: false,
    })),
  };
}

async function seed(dir: string, nodeId: string, ref: AccountRef, withDirect = false) {
  await new TopologyStore(dir).write({
    version: 1, subscriptions: [],
    nodes: [{ id: nodeId, name: '同名节点', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.1', port: 1080 } }],
    namespaces: [
      { id: 'line', name: '同名线路', nodeId },
      { id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null },
    ],
    bindings: [ref, ...(withDirect ? [direct] : [])].map(a => ({
      kind: 'account', type: a.type, accountId: a.accountId, namespaceId: a === direct ? DIRECT_NAMESPACE_ID : 'line',
    })),
  });
}

it('同服两机隔离同名同编号线路，同机直连与线路并存；改名保留路由，停机拒绝唤醒而不回退', async () => {
  const registry = await VmRegistry.open(home);
  const other = await registry.create('二号');
  await seed(home, 'node-a', first, true);
  await seed(registry.homeFor(other.id), 'node-b', second);
  placement = await openVmFleet(home, VM_SETTING, sources(new Map([
    [first.accountId, 'legacy'], [direct.accountId, 'legacy'], [second.accountId, other.id],
  ])));
  const { fleet, route, routing } = placement;
  const a = fleet!.forAccount(first);
  const b = fleet!.forAccount(second);
  expect(a.vm).not.toBe(b.vm);
  expect(fleet!.forAccount(direct)).toBe(a);
  expect(routing.forAccount!(second)).toBe(b.routing);
  expect(a.topology.bindings.namespaceOf(second)).toBeNull();
  expect(b.topology.bindings.namespaceOf(first)).toBeNull();
  // 新号尚无数据库记录：临时登录和浏览器仍只能使用选中的第二台及其线路。
  const staged = { machine: 'local', type: 'claude', accountId: 'temp1' };
  const release = b.topology.loginTargets.register({ ...staged, execution: createClaudeAdapter({} as never).vmLogin('oauth'),
    flowId: 'login-test', generation: 1, attempt: 1, dir: 'test', signal: new AbortController().signal,
    route: { place: 'vm', vmId: other.id, via: 'node', nodeId: 'node-b' } });
  expect(fleet!.forAccount(staged)).toBe(b);
  const profile = 'login-claude-temp1';
  expect(a.topology.browserEgress.namespaceOf(profile)).toBeNull();
  expect(b.topology.network.view(b.topology.browserEgress.namespaceOf(profile)!).nodeId).toBe('node-b');
  release();
  expect(() => fleet!.forAccount(staged)).toThrow();
  expect(b.topology.browserEgress.namespaceOf(profile)).toBeNull();
  const checkRoutes = () => {
    expect(route.routeOf(first)).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'node-a' });
    expect(route.routeOf(direct)).toEqual({ place: 'vm', vmId: 'legacy', via: 'direct' });
    expect(route.routeOf(second)).toEqual({ place: 'vm', vmId: other.id, via: 'node', nodeId: 'node-b' });
    expect(route.routeOf(host)).toEqual({ place: 'host' });
    expect(routing.bindings.namespaceOf(host)).toBeNull();
    expect(routing.bindings.namespaceOf(direct)).toBe(DIRECT_NAMESPACE_ID);
    expect(routing.bindings.namespaceOf(second)).toBe('line');
  };
  checkRoutes();
  await fleet!.action({ action: 'rename', id: other.id, name: '新名称' });
  expect(await fleet!.list()).toContainEqual(expect.objectContaining({ id: other.id, name: '新名称', distro: other.distro }));
  checkRoutes();
  const stale = (await fleet!.list()).find(vm => vm.id === other.id)!;
  const stop = vi.fn(async () => {});
  await routing.gate.enter(second, { label: '准备中', sessionId: 'pending', stop });
  const force = { action: 'stop', id: other.id, force: true };
  await expect(fleet!.action({ ...force, expected: { accounts: stale.accounts, uses: stale.uses } })).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(stop).not.toHaveBeenCalled();
  const current = (await fleet!.list()).find(vm => vm.id === other.id)!;
  expect(current.uses).toContainEqual({ kind: '准备中', id: 'pending' });
  await fleet!.action({ ...force, expected: { accounts: current.accounts, uses: current.uses } });
  expect(stop).toHaveBeenCalledOnce();
  expect(b.topology.lifecycle.manuallyStopped()).toBe(true);
  expect(a.topology.lifecycle.manuallyStopped()).toBe(false);
  await expect(fleet!.forAccount(second).vmLifecycle.acquire({ kind: 'session', id: 'test' }, { start: true }))
    .rejects.toMatchObject({ code: 'vm_not_running', message: expect.stringContaining('新名称') });
  const probe = vi.spyOn(b.vm, 'status');
  expect(await fleet!.list(second)).toMatchObject([{ id: other.id, manuallyStopped: true, accounts: [{ accountId: second.accountId }] }]);
  expect(await fleet!.list(host)).toEqual([]);
  expect(probe).not.toHaveBeenCalled();
  expect(b.vm.ensure).not.toHaveBeenCalled();
  checkRoutes();
});

it.each(['drain', 'stop', 'preflight'])('强删在 %s 期间新增绑定时不清理原账号、不注销', async phase => {
  await seed(home, 'old-node', first);
  const ids = new Map([[first.accountId, 'legacy']]);
  placement = await openVmFleet(home, VM_SETTING, sources(ids));
  const fleet = placement.fleet!;
  const lifecycle = fleet.forVm('legacy').topology.lifecycle;
  const stop = lifecycle.stop.bind(lifecycle);
  const add = () => { ids.set(second.accountId, 'legacy'); };
  const stopping = vi.spyOn(lifecycle, 'stop').mockImplementation(async () => {
    await stop();
    if (phase === 'stop') add();
  });
  fleet.logins = () => phase === 'drain' ? ['pending'] : [];
  fleet.cancelLogin = async () => add();
  fleet.preflightRemove = () => { if (phase === 'preflight') add(); };
  fleet.removeAccount = vi.fn();
  const [old] = await fleet.list();
  await expect(fleet.action({ action: 'delete', id: 'legacy', force: true,
    expected: { accounts: old!.accounts, uses: old!.uses } })).rejects.toThrow('关联账号已变化');
  expect(stopping).toHaveBeenCalledTimes(phase === 'drain' ? 0 : 1);
  expect(fleet.removeAccount).not.toHaveBeenCalled();
  expect(unregisterVm).not.toHaveBeenCalled();
  expect(fleet.forAccount(first)).toBe(fleet.forVm('legacy'));
});

it('删除最后一台后空表重开不复活旧机，同名新机不继承旧绑定，本机始终可用', async () => {
  await seed(home, 'old-node', first);
  const ids = new Map([[first.accountId, 'legacy']]);
  const input = sources(ids);
  placement = await openVmFleet(home, VM_SETTING, input);
  const fleet = placement.fleet!;
  const [old] = await fleet.list();
  expect(placement.route.routeOf(first)).toMatchObject({ via: 'node', nodeId: 'old-node' });
  fleet.removeAccount = vi.fn(async ref => { ids.delete(ref.accountId); });
  const confirm = { action: 'delete', id: 'legacy', force: true, expected: { accounts: old!.accounts, uses: old!.uses } };
  fleet.preflightRemove = () => { throw new Error('账号占用'); };
  await expect(fleet.action(confirm)).rejects.toThrow('账号占用');
  expect(fleet.removeAccount).not.toHaveBeenCalled();
  delete fleet.preflightRemove;
  const clear = vi.fn().mockImplementationOnce(() => { throw new Error('账号库忙'); });
  fleet.forgetGuestVm = clear;
  await expect(fleet.action(confirm)).rejects.toThrow('账号库忙');
  expect((await fleet.list()).map(v => v.id)).toContain('legacy');
  await fleet.action({ ...confirm, expected: { accounts: [], uses: [] } });
  expect(clear.mock.calls).toEqual([['legacy'], ['legacy']]);
  expect(fleet.removeAccount).toHaveBeenCalledWith(first, 'legacy');
  expect(unregisterVm).toHaveBeenCalledWith(expect.objectContaining({ name: distro }));
  expect(await fleet.list()).toEqual([]);
  expect(placement.route.routeOf(host)).toEqual({ place: 'host' });
  await placement.close();

  // 模拟仍持有旧机编号的引用，不能因根拓扑文件仍在就重新命中它。
  ids.set(first.accountId, 'legacy');
  placement = await openVmFleet(home, VM_SETTING, input);
  const { fleet: reopened, route, routing } = placement;
  expect(await reopened!.list()).toEqual([]);
  expect(() => route.routeOf(first)).toThrow(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
  expect(route.routeOf(host)).toEqual({ place: 'host' });
  await reopened!.action({ action: 'create', id: '', name: old!.name });
  const [replacement] = await reopened!.list();
  expect(replacement!.id).not.toBe(old!.id);
  expect(replacement!.distro).not.toBe(old!.distro);
  expect(replacement!.accounts).toEqual([]);
  expect(() => route.routeOf(first)).toThrow(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
  expect(routing.bindings.namespaceOf(first)).toBe('');
  ids.set(first.accountId, replacement!.id);
  expect(route.routeOf(first)).toEqual({ place: 'vm', vmId: replacement!.id, via: 'unset' });
  expect(route.routeOf(host)).toEqual({ place: 'host' });
});
