import { mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRouteResolver } from '../../accounts/route.js';
import { fault, type EgressBindings, type EngineAdapter, type HostServices, type RouteResolver } from '../contract.js';
import { RuntimePlacement } from '../runtime/placement.js';
import { TopologyService } from '../../egress/topology.js';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import { closePlacement, openPlacementOrBlocked, openProcessPlacement, parsePlacement, shutdownVmWithTimeout, type AccountPlacesSource } from './processPlacement.js';
import { routeBindings } from './virtualPlacement.js';

// 绝不碰这台电脑上真实的发行版：本文件一律使用假虚拟机。
const fakeVm = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('./virtualPlacement.js', async original => {
  const real = await original<typeof import('./virtualPlacement.js')>();
  return { ...real, placementVm: (home: string) => fakeVm.current ?? real.placementVm(home) };
});

const account = { machine: 'local', type: 'codex', accountId: 'a' };
const vmAccount = { machine: 'local', type: 'claude', accountId: 'a' };
const defaultPlaces: AccountPlacesSource = {
  placeOf: ref => (ref.type === 'codex' ? 'host' : 'vm'),
};
function topology(): Configuration {
  return { version: 1, nodes: [], subscriptions: [],
    namespaces: [{ id: 'n', nodeId: 'node', name: 'first' }],
    bindings: [{ kind: 'account', type: 'claude', accountId: 'a', namespaceId: 'n' }] };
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
  const first = await openProcessPlacement(root, 'direct', { places: defaultPlaces });
  try {
    expect(first.routing.bindings.namespaceOf(account)).toBeNull();
    await expect(openProcessPlacement(root, 'direct', { places: defaultPlaces })).rejects.toMatchObject({ reason: 'held' });
  } finally {
    await Promise.all([first.close(), first.close()]);
  }
  await writeFile(topologyFile, '{', { flag: 'wx' });
  await expect(openProcessPlacement(root, 'direct', { places: defaultPlaces })).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  await unlink(topologyFile);
  const next = await openProcessPlacement(root, 'direct', { places: defaultPlaces });
  await next.close();
  await rmdir(root);
});

it('服务启动时不自动打开虚拟机，退出经由 VmLifecycle 关闭运行中的虚拟机', async () => {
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
    const refs = [vmAccount, { ...vmAccount, accountId: 'host' }];
    const first = await openProcessPlacement(root, setting, {
      places: { placeOf: ref => ref.accountId === 'host' ? 'host' : 'vm' },
      accounts: async () => refs.map(ref => ({ ref, state: 'unknown', label: ref.accountId, groupLabel: ref.type, isDefault: false })),
    });
    await new Promise(r => setTimeout(r, 30));
    expect(ensure).not.toHaveBeenCalled();
    expect(first.vmLifecycle.activeUses()).toBe(0);

    // 按需启动一次后，关闭服务会通过 VmLifecycle 停机并归零占用
    const leaves = await Promise.all(refs.map(ref => first.routing.gate.enter(ref, {
      label: '引擎会话', sessionId: ref.accountId, stop: async () => {},
    })));
    const lease = await first.vmLifecycle.acquire({ kind: 'session', id: 'session:s1' }, { start: true });
    const boot = await first.vmLifecycle.acquire({ kind: 'session', id: 'sandbox-open:b' }, { start: true });
    const view = await first.topology.view();
    expect(view.members.map(m => m.active)).toEqual([1, 1]);
    expect(view.vmSessions).toBe(1);
    boot.release();
    const child = await first.vmLifecycle.acquire({ kind: 'delegate', id: 'delegate:s2' }, { start: true });
    expect((await first.topology.view()).vmSessions).toBe(2);
    child.release();
    leaves.forEach(leave => leave());
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(first.vmLifecycle.activeUses()).toBe(1);
    lease.release();
    expect((await first.topology.view()).vmSessions).toBe(0);
    await first.close();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(first.vmLifecycle.activeUses()).toBe(0);
    expect(state).toBe('stopped');

    const direct = await openProcessPlacement(root, 'direct', { places: defaultPlaces });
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
    { beginShutdown: () => {}, shutdown: async () => { throw new Error('shutdown boom'); } },
    50,
    msg => logs.push(msg),
  )).resolves.toBeUndefined();
  expect(logs.some(m => m.includes('失败'))).toBe(true);

  logs.length = 0;
  await expect(shutdownVmWithTimeout(
    { beginShutdown: () => {}, shutdown: () => new Promise<void>(() => {}) },
    20,
    msg => logs.push(msg),
  )).resolves.toBeUndefined();
  expect(logs.some(m => m.includes('超过'))).toBe(true);
});

it('closePlacement 统一总时限：网关创建卡住与虚拟机启动卡住都在时限内退出并记日志', async () => {
  // 1) 网关创建卡住不返回：总时限覆盖 topology.close() + vmLifecycle.shutdown()
  const root1 = await mkdtemp(join(tmpdir(), 'cosyee-pp-gw-stuck-'));
  try {
    const store = new TopologyStore(root1);
    await store.write(bound());
    const release = await store.hold();
    let gwEntered!: () => void;
    const gwStarted = new Promise<void>(r => { gwEntered = r; });
    const vm = {
      status: async () => ({ kind: 'wsl2' as const, state: 'stopped' as const }),
      ensure: async () => {},
      stop: async () => {},
      drain: async () => {},
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: () => { throw new Error('unused'); },
      paths: { toGuest: (p: string) => p, toHost: (p: string) => p },
      onState: () => () => {},
    };
    const topo = await TopologyService.open({
      machine: 'local',
      home: root1,
      accounts: async () => [],
      sessions: { byAccounts: async () => [] },
      browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} },
      gate: { enter: async () => () => {}, holders: () => [], exclusive: async (_a, _r, fn) => fn() },
      vm,
      subscriptionFetch: fetch,
      gateways: {
        hold: async () => ({ release() {} }), create: () => { gwEntered(); return new Promise<string>(() => {}); },
        start: async () => { throw new Error('unused'); },
        remove: async () => {},
      },
    }, store);
    const ensureReq = topo.network.ensure('n');
    ensureReq.catch(() => {});
    await gwStarted;

    const logs: string[] = [];
    const t0 = Date.now();
    try {
      await closePlacement({ topology: topo, vmLifecycle: topo.lifecycle, timeoutMs: 120, log: m => logs.push(m) });
    } finally {
      await release();
    }
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(400);
    expect(logs.some(m => m.includes('超过'))).toBe(true);
  } finally {
    await rm(root1, { recursive: true, force: true });
  }

  // 2) 虚拟机启动卡住（且忽略 abort signal）：beginShutdown 立刻取消在途按需启动，整段收尾在时限内退出
  const root2 = await mkdtemp(join(tmpdir(), 'cosyee-pp-vm-stuck-'));
  try {
    const store = new TopologyStore(root2);
    await store.write(bound());
    const release = await store.hold();
    let ensureEntered!: () => void;
    const ensureStarted = new Promise<void>(r => { ensureEntered = r; });
    const vm = {
      status: async () => ({ kind: 'wsl2' as const, state: 'stopped' as const }),
      ensure: () => { ensureEntered(); return new Promise<void>(() => {}); },
      stop: async () => {},
      drain: async () => {},
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: () => { throw new Error('unused'); },
      paths: { toGuest: (p: string) => p, toHost: (p: string) => p },
      onState: () => () => {},
    };
    const topo = await TopologyService.open({
      machine: 'local',
      home: root2,
      accounts: async () => [],
      sessions: { byAccounts: async () => [] },
      browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} },
      gate: { enter: async () => () => {}, holders: () => [], exclusive: async (_a, _r, fn) => fn() },
      vm,
      subscriptionFetch: fetch,
    }, store);
    const ensureReq = topo.network.ensure('n');
    let reqError: unknown;
    ensureReq.catch((e: unknown) => { reqError = e; });
    await ensureStarted;

    const logs: string[] = [];
    const t0 = Date.now();
    try {
      await closePlacement({ topology: topo, vmLifecycle: topo.lifecycle, timeoutMs: 120, log: m => logs.push(m) });
    } finally {
      await release();
    }
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(400);
    // 在途的网关启动已被 beginShutdown 立刻打断，拓扑收尾不用等到自己的时限
    expect(reqError).toBeTruthy();
    expect(logs.some(m => m.includes('拓扑收尾超过'))).toBe(false);
    expect(logs.some(m => m.includes('超过'))).toBe(true);
  } finally {
    await rm(root2, { recursive: true, force: true });
  }
});

it('虚拟机停机卡死时，关闭服务满 20 秒就退出并释放占用锁', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-close-stuck-'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let state: 'stopped' | 'running' = 'stopped';
  const listeners = new Set<(s: { kind: 'wsl2'; state: 'stopped' | 'running'; version: string }) => void>();
  const stop = vi.fn(() => new Promise<void>(() => {}));
  fakeVm.current = {
    status: async () => ({ kind: 'wsl2', state, version: '1' }), stop,
    ensure: async () => {
      state = 'running';
      for (const cb of listeners) cb({ kind: 'wsl2', state, version: '1' });
    },
    drain: async () => {},
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: () => { throw new Error('未使用'); },
    paths: { toGuest: (p: string) => p, toHost: (p: string) => p },
    onState: (cb: (s: { kind: 'wsl2'; state: 'stopped' | 'running'; version: string }) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
  try {
    const opened = await openProcessPlacement(root, 'wsl2:1.2.3:4.5.6', { places: defaultPlaces });
    (await opened.vmLifecycle.acquire({ kind: 'session', id: 's1' }, { start: true })).release();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let closed = false;
    const closing = opened.close().then(() => { closed = true; });
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(19_000);
    expect(closed).toBe(false);
    await expect(new TopologyStore(root).hold()).rejects.toMatchObject({ reason: 'held' });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await closing;
    expect(warn.mock.calls.some(([m]) => String(m).includes('超过 20000ms'))).toBe(true);
    await (await new TopologyStore(root).hold())();
  } finally {
    vi.useRealTimers();
    fakeVm.current = undefined;
    warn.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

const nodeProxy = { type: 'socks5' as const, server: '203.0.113.9', port: 1080, username: 'u', password: 'SECRET_PASSWORD_99' };
const bound = (): Configuration => ({ ...topology(),
  nodes: [{ id: 'node', name: '节点一', source: 'manual', proxy: nodeProxy }],
  bindings: [...topology().bindings, { kind: 'browser', profileId: 'p1', namespaceId: 'n' }] });

it('RouteResolver 决定运行位置：未选位置留空阻断，选 host 放行，选 vm 走网络绑定', () => {
  const places = new Map<string, 'host' | 'vm' | null>([['a', null], ['b', 'host'], ['c', 'host']]);
  const live = { namespaceOf: () => null, info: () => ({ mode: 'proxy', state: 'ok' }), onChange: () => () => {} } as EgressBindings;
  const route = createRouteResolver({ placeOf: ref => places.get(ref.accountId), bindings: live });
  const bindings = routeBindings(route, { bindings: live });
  const ref = (accountId: string) => ({ ...account, accountId });
  expect(bindings.namespaceOf(ref('a'))).toBe('');
  expect(bindings.info(ref('a'))).toMatchObject({ state: 'blocked', reason: expect.stringContaining('请先选择运行位置') });
  for (const id of ['b', 'c']) {
    expect(bindings.namespaceOf(ref(id))).toBeNull();
    expect(bindings.info(ref(id))).toMatchObject({ mode: 'direct', placement: 'host', state: 'ok' });
  }
  places.set('a', 'host');
  expect(bindings.namespaceOf(ref('a'))).toBeNull();
});

/** 用真的放置层发一次请求和启动一次进程，数本机实际收到几次 */
async function tryHost(bindings: EgressBindings, route: RouteResolver, ref = vmAccount) {
  const fetch = vi.fn(async () => new Response('ok'));
  const spawn = vi.fn(() => { throw fault('UNSUPPORTED', '到了本机启动器'); });
  const placement = new RuntimePlacement({ machine: 'local', bindings, route, fetch, spawn }, () => ({}) as EngineAdapter, () => ({}) as HostServices);
  const errors = await Promise.all([placement.fetch(ref, 'https://example.com/'), placement.spawn(ref, 'x', [])]
    .map(p => p.then(() => undefined, e => e as Error & { code: string })));
  return { errors, calls: fetch.mock.calls.length + spawn.mock.calls.length };
}

it('未选位置的账号在选为本机后立刻恢复，不用重启', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-bound-'));
  try {
    await new TopologyStore(root).write(bound());
    const places = new Map<string, 'host' | 'vm' | null>([['a', null], ['other', 'host']]);
    let notifyPlace: ((refs: (typeof account)[]) => void) | undefined;
    const opened = await openPlacementOrBlocked(root, 'direct', {
      places: {
        placeOf: ref => (places.has(ref.accountId) ? places.get(ref.accountId)! : 'host'),
        onPlaceChange: cb => { notifyPlace = cb; return () => { notifyPlace = undefined; }; },
      },
    });
    try {
      expect(opened.problem).toBeUndefined();
      const { routing: { bindings, route } } = opened.placement;
      const before = await tryHost(bindings, route, account);
      expect(before.calls).toBe(0);
      for (const e of before.errors) expect(e).toMatchObject({ code: 'ACCOUNT_UNAVAILABLE', message: '请先选择运行位置' });
      expect((await tryHost(bindings, route, { ...account, accountId: 'other' })).calls).toBe(2);

      const changed = vi.fn();
      bindings.onChange(changed);
      places.set('a', 'host');
      notifyPlace?.([account]);
      await Promise.resolve();
      expect(changed).toHaveBeenCalledWith([account]);
      expect((await tryHost(bindings, route, account)).calls).toBe(2);
    } finally { await opened.placement.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['direct', 'wsl2'] as const)('%s：被另一个进程占用时照常返回，只能查看，不碰虚拟机，本机账号照常', async mode => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-held-'));
  const store = new TopologyStore(root);
  await store.write(bound());
  const release = await store.hold();
  try {
    const { problem, placement, mode: at } = await openPlacementOrBlocked(root, mode, { places: defaultPlaces });
    expect(at).toBe(mode);
    expect(problem).toContain('另一个 Cosyee');
    const { errors, calls } = await tryHost(placement.routing.bindings, placement.route, vmAccount);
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
    const { problem, placement } = await openPlacementOrBlocked(root, mode, { places: defaultPlaces });
    expect(problem).toContain(file);
    expect(problem).not.toContain('SECRET');
    expect(placement.topology).toBeUndefined();
    expect((await tryHost(placement.routing.bindings, placement.route, vmAccount)).calls).toBe(0);
    await placement.close();
    expect(await readFile(file)).toEqual(raw);
    // 放开了占用，修好后可以正常打开
    await unlink(file);
    const next = await openPlacementOrBlocked(root, 'direct', { places: defaultPlaces });
    expect(next.problem).toBeUndefined();
    await next.placement.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('虚拟机名写错时照常返回，网络配置仍可查看', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-name-'));
  vi.stubEnv('COSYEE_ENGINE_VM_NAME', 'bad name;echo');
  try {
    const { problem, placement } = await openPlacementOrBlocked(root, 'wsl2', { places: defaultPlaces });
    expect(problem).toMatch(/^虚拟机打不开/);
    // 页面靠 blocked 说明只读原因和恢复方法
    expect(await placement.topology!.view()).toMatchObject({ readOnly: true, blocked: problem, vm: { state: 'unsupported', reason: problem } });
    expect((await tryHost(placement.routing.bindings, placement.route, vmAccount)).calls).toBe(0);
    await placement.close();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
