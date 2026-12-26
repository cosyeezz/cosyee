import { mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { fault, type EgressBindings, type EngineAdapter, type HostServices } from '../contract.js';
import { RuntimePlacement } from '../runtime/placement.js';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import { hostBindings, openPlacementOrBlocked, openProcessPlacement, parsePlacement, shutdownVmWithTimeout } from './processPlacement.js';

// 绝不碰这台电脑上真实的发行版：本文件一律使用假虚拟机。
const fakeVm = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('./virtualPlacement.js', async original => {
  const real = await original<typeof import('./virtualPlacement.js')>();
  return { ...real, placementVm: (home: string) => fakeVm.current ?? real.placementVm(home) };
});

const account = { machine: 'local', type: 'codex', accountId: 'a' };
function topology(): Configuration {
  return { version: 1, nodes: [], subscriptions: [],
    namespaces: [{ id: 'n', nodeId: 'node', name: 'first' }],
    bindings: [{ kind: 'account', type: 'codex', accountId: 'a', namespaceId: 'n' }] };
}

it('accepts only explicit process modes and pinned versions', () => {
  expect(parsePlacement('direct').mode).toBe('direct');
  expect(parsePlacement('wsl2:1.2.3:4.5.6')).toEqual({ mode: 'wsl2', codex: '1.2.3', pi: '4.5.6' });
  for (const invalid of ['', 'direct ', 'wsl2', 'wsl2:1.2.3:latest', 'wsl2:0.1.2:4.5.6;echo']) {
    expect(() => parsePlacement(invalid)).toThrow();
  }
});
it('holds the topology lock until close and releases it on read failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-process-placement-'));
  const topologyFile = join(root, 'network-topology.json');
  const first = await openProcessPlacement(root, 'direct');
  try {
    expect(first.routing.bindings.namespaceOf(account)).toBeNull();
    await expect(first.piGuest()).rejects.toBeDefined();
    await expect(openProcessPlacement(root, 'direct')).rejects.toMatchObject({ reason: 'held' });
  } finally {
    await Promise.all([first.close(), first.close()]);
  }
  await writeFile(topologyFile, '{', { flag: 'wx' });
  await expect(openProcessPlacement(root, 'direct')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  await unlink(topologyFile);
  const next = await openProcessPlacement(root, 'direct');
  await next.close();
  await rmdir(root);
});

it('虚拟机模式与本机模式启动时不自动打开虚拟机，退出经由 VmLifecycle 关闭运行中的虚拟机', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-auto-'));
  const setting = 'wsl2:1.2.3:4.5.6';
  let state: 'stopped' | 'running' = 'stopped';
  const listeners = new Set<(s: { kind: 'wsl2'; state: 'stopped' | 'running'; version: string }) => void>();
  const ensure = vi.fn(async () => {
    state = 'running';
    for (const cb of listeners) cb({ kind: 'wsl2', state, version: '1' });
  });
  const stop = vi.fn(async () => {
    state = 'stopped';
    for (const cb of listeners) cb({ kind: 'wsl2', state, version: '1' });
  });
  fakeVm.current = {
    status: async () => ({ kind: 'wsl2', state, version: '1' }), ensure, stop,
    drain: async () => {},
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: () => { throw new Error('未使用'); },
    paths: { toGuest: (p: string) => p, toHost: (p: string) => p },
    onState: (cb: (s: { kind: 'wsl2'; state: 'stopped' | 'running'; version: string }) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
  try {
    const first = await openProcessPlacement(root, setting);
    await new Promise(r => setTimeout(r, 30));
    expect(ensure).not.toHaveBeenCalled();
    expect(first.vmLifecycle.activeUses()).toBe(0);

    // 按需启动一次后，关闭服务会通过 VmLifecycle 停机并归零占用
    const lease = await first.vmLifecycle.acquire({ kind: 'session', id: 's1' }, { start: true });
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(first.vmLifecycle.activeUses()).toBe(1);
    lease.release();
    await first.close();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(first.vmLifecycle.activeUses()).toBe(0);
    expect(state).toBe('stopped');

    const direct = await openProcessPlacement(root, 'direct');
    await new Promise(r => setTimeout(r, 30));
    await direct.close();
    expect(ensure).toHaveBeenCalledTimes(1);
  } finally {
    fakeVm.current = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

it('shutdownVmWithTimeout 在超时或 shutdown 抛错时只记日志不中断退出', async () => {
  const logs: string[] = [];
  await expect(shutdownVmWithTimeout(
    { shutdown: async () => { throw new Error('shutdown boom'); } },
    50,
    msg => logs.push(msg),
  )).resolves.toBeUndefined();
  expect(logs.some(m => m.includes('失败'))).toBe(true);

  logs.length = 0;
  await expect(shutdownVmWithTimeout(
    { shutdown: () => new Promise<void>(() => {}) },
    20,
    msg => logs.push(msg),
  )).resolves.toBeUndefined();
  expect(logs.some(m => m.includes('超过'))).toBe(true);
});

const nodeProxy = { type: 'socks5' as const, server: '203.0.113.9', port: 1080, username: 'u', password: 'SECRET_PASSWORD_99' };
const bound = (): Configuration => ({ ...topology(),
  nodes: [{ id: 'node', name: '节点一', source: 'manual', proxy: nodeProxy }],
  bindings: [...topology().bindings, { kind: 'browser', profileId: 'p1', namespaceId: 'n' }] });

it('本机模式只拒绝选了节点的账号，直连和没设的照常在本机运行', () => {
  const at = new Map<string, string>([['a', 'n'], ['b', 'direct']]);
  const live = { namespaceOf: ref => at.get(ref.accountId) ?? null, info: () => ({ mode: 'proxy', state: 'ok' }), onChange: () => () => {} } as EgressBindings;
  const bindings = hostBindings(live);
  const ref = (accountId: string) => ({ ...account, accountId });
  expect(bindings.namespaceOf(ref('a'))).toBe('');
  expect(bindings.info(ref('a'))).toMatchObject({ state: 'blocked', reason: expect.stringContaining('虚拟机与网络') });
  for (const id of ['b', 'c']) {
    expect(bindings.namespaceOf(ref(id))).toBeNull();
    expect(bindings.info(ref(id))).toEqual({ mode: 'direct', state: 'ok' });
  }
  at.delete('a');
  expect(bindings.namespaceOf(ref('a'))).toBeNull();
  expect(() => bindings.namespaceOf({ ...account, machine: 'peer' })).toThrow();
});

/** 用真的放置层发一次请求和启动一次进程，数本机实际收到几次 */
async function tryHost(bindings: EgressBindings, ref = account) {
  const fetch = vi.fn(async () => new Response('ok'));
  const spawn = vi.fn(() => { throw fault('UNSUPPORTED', '到了本机启动器'); });
  const placement = new RuntimePlacement({ machine: 'local', bindings, fetch, spawn }, () => ({}) as EngineAdapter, () => ({}) as HostServices);
  const errors = await Promise.all([placement.fetch(ref, 'https://example.com/'), placement.spawn(ref, 'x', [])]
    .map(p => p.then(() => undefined, e => e as Error & { code: string })));
  return { errors, calls: fetch.mock.calls.length + spawn.mock.calls.length };
}

it('本机模式留着节点绑定也能启动，解绑后立刻恢复，不用重启', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-bound-'));
  try {
    await new TopologyStore(root).write(bound());
    const opened = await openPlacementOrBlocked(root, 'direct');
    try {
      expect(opened.problem).toBeUndefined();
      const { topology: service, routing: { bindings } } = opened.placement;
      const before = await tryHost(bindings);
      expect(before.calls).toBe(0);
      for (const e of before.errors) expect(e).toMatchObject({ code: 'EGRESS_BLOCKED' });
      expect((await tryHost(bindings, { ...account, accountId: 'other' })).calls).toBe(2);

      const changed = vi.fn();
      bindings.onChange(changed);
      const version = (await service!.view()).version;
      const changes = [{ op: 'bind' as const, member: { kind: 'account' as const, type: 'codex', accountId: 'a' }, namespaceId: null }];
      const { token } = await service!.preview({ version, changes });
      await service!.apply({ version, changes, token });
      expect(changed).toHaveBeenCalledWith([account]);
      expect((await tryHost(bindings)).calls).toBe(2);
    } finally { await opened.placement.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['direct', 'wsl2'] as const)('%s：被另一个进程占用时照常返回，只能查看，不碰本机也不碰虚拟机', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-held-'));
  const store = new TopologyStore(root);
  await store.write(bound());
  const release = await store.hold();
  try {
    const { problem, placement, mode: at } = await openPlacementOrBlocked(root, mode);
    expect(at).toBe(mode);
    expect(problem).toContain('另一个 Cosyee');
    const { errors, calls } = await tryHost(placement.routing.bindings);
    expect(calls).toBe(0);
    for (const e of errors) expect(e).toMatchObject({ code: 'EGRESS_BLOCKED', message: problem });
    expect((await placement.topology!.view()).members.length).toBe(2);
    expect(await placement.topology!.handle('POST', '/api/engine/topology/vm', { action: 'install' })).toMatchObject({ status: 403 });
    await expect(placement.vm.ensure()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await placement.close();
    // 占用者的锁不受影响
    await expect(new TopologyStore(root).hold()).rejects.toMatchObject({ reason: 'held' });
  } finally {
    await release();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['direct', 'wsl2'] as const)('%s：网络配置损坏时照常返回，写明文件位置，不改文件', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-corrupt-'));
  const file = join(root, 'network-topology.json');
  const raw = Buffer.from('{bad-json-SECRET', 'utf8');
  try {
    await writeFile(file, raw);
    const { problem, placement } = await openPlacementOrBlocked(root, mode);
    expect(problem).toContain(file);
    expect(problem).not.toContain('SECRET');
    expect(placement.topology).toBeUndefined();
    expect((await tryHost(placement.routing.bindings)).calls).toBe(0);
    await placement.close();
    expect(await readFile(file)).toEqual(raw);
    // 放开了占用，修好后可以正常打开
    await unlink(file);
    const next = await openPlacementOrBlocked(root, 'direct');
    expect(next.problem).toBeUndefined();
    await next.placement.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('虚拟机名写错时照常返回，网络配置仍可查看', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-name-'));
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', 'bad name;echo');
  try {
    const { problem, placement } = await openPlacementOrBlocked(root, 'wsl2');
    expect(problem).toMatch(/^虚拟机打不开/);
    // 页面靠 blocked 区分“不能运行”和“本机模式”
    expect(await placement.topology!.view()).toMatchObject({ readOnly: true, blocked: problem, vm: { state: 'unsupported', reason: problem } });
    expect((await tryHost(placement.routing.bindings)).calls).toBe(0);
    await placement.close();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
