import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_NAMESPACE_ID, type AccountRef, type EngineModel, type EngineVmStatus } from '@cosyee/shared';
import { createRouteResolver, type AccountPlace } from '../../accounts/route.js';
import type { GatewayDriver } from '../../egress/gateway.js';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import { TopologyService } from '../../egress/topology.js';
import { createVmLifecycle, type VmLifecycle } from '../../vm/lifecycle.js';
import { fault, type EngineAdapter, type EngineDriver, type HostServices, type Link, type VmHost } from '../contract.js';
import { RuntimeGate } from '../runtime/gate.js';
import { testMailbox } from '../testing/mailbox.js';
import { RuntimeRegistry } from '../runtime/index.js';
import { RuntimePlacement } from '../runtime/placement.js';
import { fitEffort } from './oneshotRunner.js';
import { openPlacementOrBlocked } from './processPlacement.js';
import { routeBindings } from './virtualPlacement.js';

const temps: string[] = [];
const lifecycles: VmLifecycle[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(lifecycles.splice(0).map(lc => lc.shutdown().catch(() => {})));
  await Promise.all(temps.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

function makeConfig(): Configuration {
  return {
    version: 1,
    nodes: [{ id: 'node-1', name: '节点一', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.9', port: 1080 } }],
    subscriptions: [],
    namespaces: [{ id: 'ns-1', nodeId: 'node-1', name: '节点组' }],
    bindings: [
      { kind: 'account', type: 'claude', accountId: 'host-acc', namespaceId: 'ns-1' },
      { kind: 'account', type: 'claude', accountId: 'vm-acc', namespaceId: 'ns-1' },
    ],
  };
}

function makeFakeVm(initial: EngineVmStatus = { kind: 'wsl2', state: 'stopped', version: '1' }) {
  let state: EngineVmStatus = { ...initial };
  const listeners = new Set<(s: EngineVmStatus) => void>();
  let ensureCount = 0;
  const set = (next: EngineVmStatus) => {
    state = { ...next };
    for (const cb of [...listeners]) cb({ ...state });
  };
  const vm: VmHost = {
    status: async () => ({ ...state }),
    ensure: async () => { ensureCount++; set({ kind: 'wsl2', state: 'running', version: '1' }); },
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawn: () => { throw fault('UNSUPPORTED', 'stub'); },
    stop: async () => { set({ kind: 'wsl2', state: 'stopped', version: '1' }); },
    drain: async () => {},
    paths: { toGuest: p => p, toHost: p => p },
    onState(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return { vm, set, get ensureCount() { return ensureCount; } };
}

async function tryHostCalls(placement: RuntimePlacement, ref: AccountRef) {
  const results = await Promise.all([
    placement.fetch(ref, 'https://example.com/').then(() => 'ok', e => e),
    placement.spawn(ref, 'echo', []).then(() => 'ok', e => e),
  ]);
  return results;
}

describe('RouteResolver 接入放置层与降级行为', () => {
  it('锁被占用、网络配置损坏、虚拟机名写错时，本机账号照常运行，虚拟机账号与留空账号被正确阻断', async () => {
    const places = new Map<string, AccountPlace | null>([
      ['claude:host-acc', 'host'],
      ['claude:vm-acc', 'vm'],
      ['claude:unset-acc', null],
    ]);
    const placesSource = {
      placeOf: (r: AccountRef) => places.get(`${r.type}:${r.accountId}`),
      onPlaceChange: () => () => {},
    };
    const hostRef: AccountRef = { machine: 'local', type: 'claude', accountId: 'host-acc' };
    const vmRef: AccountRef = { machine: 'local', type: 'claude', accountId: 'vm-acc' };
    const unsetRef: AccountRef = { machine: 'local', type: 'claude', accountId: 'unset-acc' };

    const checkDegraded = async (root: string, expectedProblem: RegExp) => {
      const opened = await openPlacementOrBlocked(root, 'wsl2', { places: placesSource });
      try {
        expect(opened.problem).toMatch(expectedProblem);
        const fetchFn = vi.fn(async () => new Response('ok'));
        const spawnFn = vi.fn(() => { throw fault('UNSUPPORTED', 'reached-host-spawn'); });
        const rt = new RuntimePlacement(
          { ...opened.placement.routing, fetch: fetchFn, spawn: spawnFn },
          () => ({}) as EngineAdapter,
          () => ({}) as HostServices,
        );

        // 本机账号（即使配置里留着旧节点绑定）照常解析到 host 并到达本机 fetch/spawn
        expect(rt.resolve(hostRef)).toEqual({ mode: 'host' });
        await tryHostCalls(rt, hostRef);
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(spawnFn).toHaveBeenCalledTimes(1);

        // 虚拟机账号被阻断并给出降级原因
        expect(() => rt.resolve(vmRef)).toThrow(expectedProblem);

        // 留空账号报“请先选择运行位置”
        expect(() => rt.resolve(unsetRef)).toThrow('请先选择运行位置');
      } finally {
        await opened.placement.close();
      }
    };

    // 1. 锁被另一个 Cosyee 占用
    const rootHeld = await mkdtemp(join(tmpdir(), 'cosyee-rp-held-'));
    temps.push(rootHeld);
    const store = new TopologyStore(rootHeld);
    await store.write(makeConfig());
    const releaseLock = await store.hold();
    try {
      await checkDegraded(rootHeld, /另一个 Cosyee/);
    } finally {
      await releaseLock();
    }

    // 2. 网络配置损坏
    const rootCorrupt = await mkdtemp(join(tmpdir(), 'cosyee-rp-corrupt-'));
    temps.push(rootCorrupt);
    await writeFile(join(rootCorrupt, 'network-topology.json'), '{corrupt');
    await checkDegraded(rootCorrupt, /网络配置读不出/);

    // 3. 虚拟机名写错
    const rootBadVm = await mkdtemp(join(tmpdir(), 'cosyee-rp-badvm-'));
    temps.push(rootBadVm);
    vi.stubEnv('COSYEE_ENGINE_VM_NAME', 'bad name;echo');
    await checkDegraded(rootBadVm, /^虚拟机打不开/);
  });

  it('七类引擎的额度和模型列表读取在虚拟机未运行时启动次数为 0，且返回上次缓存数据', async () => {
    const fake = makeFakeVm({ kind: 'wsl2', state: 'running', version: '1' });
    const lc = createVmLifecycle({ vm: fake.vm });
    lifecycles.push(lc);
    await lc.start();
    const startsBeforeStop = fake.ensureCount;

    const dir = await mkdtemp(join(tmpdir(), 'cosyee-rp-reads-'));
    temps.push(dir);

    const route = createRouteResolver({
      placeOf: () => 'vm',
      hostOnlyEngines: new Set(), // 本测试专门验证任意 7 类若在 VM 中走 driver({ startVm: false }) 都不会拉起 VM
      bindings: { namespaceOf: () => DIRECT_NAMESPACE_ID, onChange: () => () => {} },
    });

    const sampleModels = (type: string): EngineModel[] => [{ id: `${type}-model-1`, label: `${type} Model`, efforts: ['medium'] }];
    const makeDriver = (type: string): EngineDriver => ({
      probe: async () => ({ available: true }),
      start: async () => { throw fault('UNSUPPORTED', 'unused'); },
      models: async () => sampleModels(type),
      quota: async () => [{ id: 'session', label: '5h', usedPercent: 42 }],
      inspect: async () => ({ planType: 'plus', rateLimits: { primary: { usedPercent: 33 } } }),
      inventory: async () => ({ tools: [], skills: [], mcp: [] }),
      release: async () => {},
      dispose: async () => {},
    });

    let openCount = 0;
    const registry: RuntimeRegistry = new RuntimeRegistry({
      createMailbox: testMailbox(() => registry),
      machine: 'local',
      database: join(dir, 'engine.sqlite'),
      resources: {
        resolve: async () => ({ resources: { revision: '1', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] }, systemPrompt: '', mounts: [] }),
        watch: () => () => {},
      } as never,
      route,
      bindings: {
        namespaceOf: () => DIRECT_NAMESPACE_ID,
        info: () => ({ mode: 'direct', placement: 'vm', state: 'ok' }),
        onChange: () => () => {},
      },
      sandbox: {
        paths: fake.vm.paths,
        vmUse: lc,
        host: {
          open: async () => {
            openCount++;
            return {
              link: {
                id: 'l1', state: 'open', call: (async () => ({})) as Link['call'], handle: () => () => {},
                emit: () => {}, on: () => () => {}, openStream: async () => { throw new Error('unused'); },
                onStream: () => () => {}, onState: () => () => {}, close: () => {},
              } as Link,
              mount: async () => {},
              close: async () => {},
            };
          },
        },
        connect: async (_link, _host, ref) => ({ driver: makeDriver(ref.type) }),
      },
    });

    const families = ['claude', 'agy', 'kirocli', 'codex', 'pi', 'dsh', 'codebuddy'] as const;
    for (const type of families) {
      registry.register({
        type,
        capabilities: [{ id: 'quota' }],
        accounts: async () => [{ ref: { machine: 'local', type, accountId: `${type}-1` }, label: type, status: 'ready' }],
        site: async () => ({ home: '/h', env: {} }),
        guestInstall: async () => ({ kind: 'npm', package: '@test/pkg', version: '1.0.0', bin: type }),
        createDriver: async () => makeDriver(type),
      } as unknown as EngineAdapter);
    }

    // 先在虚拟机运行期间读一次，建立缓存
    const cachedModels = new Map<string, EngineModel[]>();
    const cachedQuota = new Map<string, { asOf: number; usedPercent: number | null }>();
    for (const type of families) {
      const eng = await registry.get(type);
      const ref: AccountRef = { machine: 'local', type, accountId: `${type}-1` };
      const models = await eng.models({ account: ref });
      const quota = await eng.quota(ref);
      expect(models).toHaveLength(1);
      expect(quota?.windows[0]?.usedPercent).toBe(42);
      cachedModels.set(type, models);
      cachedQuota.set(type, { asOf: quota!.asOf, usedPercent: quota!.windows[0]!.usedPercent });
    }

    // 停掉虚拟机并清理已缓存沙箱站点
    await lc.stop();
    expect(lc.status().state).toBe('stopped');
    const openCountAfterStop = openCount;

    // 虚拟机未运行时，再次读取 7 类模型列表与额度（含 fresh=true 与 Codex inspect）：
    // 启动次数增量必须为 0，且返回上次缓存数据与原时间戳
    for (const type of families) {
      const eng = await registry.get(type);
      const ref: AccountRef = { machine: 'local', type, accountId: `${type}-1` };
      const models = await eng.models({ account: ref, fresh: true });
      const quota = await eng.quota(ref, { fresh: true });
      expect(models).toEqual(cachedModels.get(type));
      expect(quota?.asOf).toBe(cachedQuota.get(type)!.asOf);
      expect(quota?.windows[0]?.usedPercent).toBe(42);
    }
    // Codex driver({ startVm: false }) 也绝不拉起虚拟机
    await expect(
      registry.placement.driver({ machine: 'local', type: 'codex', accountId: 'codex-1' }, { startVm: false }),
    ).rejects.toMatchObject({ code: 'vm_not_running' });

    expect(fake.ensureCount).toBe(startsBeforeStop);
    expect(openCount).toBe(openCountAfterStop);
    expect(lc.activeUses()).toBe(0);

    await registry.dispose();
  });

  it('读取期间全程持有非活动占用、抛错必放；停机改模型不误报且不启动虚拟机；账号变更后清空额度与模型缓存；定时任务/委派校准强度会按需拉起虚拟机', async () => {
    const fake = makeFakeVm({ kind: 'wsl2', state: 'stopped', version: '1' });
    const lc = createVmLifecycle({ vm: fake.vm });
    lifecycles.push(lc);

    const route = createRouteResolver({
      placeOf: () => 'vm',
      bindings: { namespaceOf: () => DIRECT_NAMESPACE_ID, onChange: () => () => {} },
    });

    let activeUsesDuringQuota = -1;
    let failQuota = false;
    let quotaVal = 42;
    let watchCb: (() => void) | undefined;

    const driver: EngineDriver = {
      probe: async () => ({ available: true }),
      models: async () => [{ id: 'm-1', label: 'M1', efforts: ['low', 'high'], isDefault: true }],
      quota: async () => {
        activeUsesDuringQuota = lc.activeUses();
        if (failQuota) throw new Error('quota boom');
        return [{ id: 'session', label: '5h', usedPercent: quotaVal }];
      },
      start: async () => { throw new Error('unused'); },
      inventory: async () => ({ tools: [], skills: [], mcp: [] }),
      release: async () => {},
      dispose: async () => {},
    };

    const registry: RuntimeRegistry = new RuntimeRegistry({
      createMailbox: testMailbox(() => registry),
      machine: 'local',
      database: ':memory:',
      route,
      resources: {
        policy: async () => ({}),
        setPolicy: async () => {},
        skills: async () => [],
        tools: async () => [],
        mcp: async () => [],
        resolve: async () => ({
          resources: { revision: '1', tools: { only: [] }, skills: [], disabledSkills: [], mcp: [], cosyeeTools: [] },
          mounts: [],
          systemPrompt: '',
        }),
        watch: () => () => {},
      },
      bindings: {
        namespaceOf: () => DIRECT_NAMESPACE_ID,
        info: () => ({ mode: 'direct', placement: 'vm', state: 'ok' }),
        onChange: () => () => {},
      },
      sandbox: {
        paths: fake.vm.paths,
        vmUse: lc,
        host: {
          open: async () => {
            const boot = await lc.acquire({ kind: 'session', id: 'boot' }, { start: true });
            try {
              return {
                link: {
                  id: 'l1',
                  get state() { return lc.status().state === 'running' ? 'open' : 'closed'; },
                  call: (async () => ({})) as Link['call'], handle: () => () => {},
                  emit: () => {}, on: () => () => {}, openStream: async () => { throw new Error('unused'); },
                  onStream: () => () => {}, onState: () => () => {}, close: () => {},
                } as Link,
                mount: async () => {},
                close: async () => {},
              };
            } finally {
              boot.release();
            }
          },
        },
        connect: async () => ({ driver }),
      },
    });

    const ref: AccountRef = { machine: 'local', type: 'claude', accountId: 'vm-a' };
    registry.register({
      type: 'claude',
      label: 'Claude',
      icon: 'claude',
      capabilities: [{ id: 'quota' }, { id: 'effort' }],
      accounts: async () => [{ ref, label: 'vm-a', status: 'ready' }],
      defaultAccount: async () => 'vm-a',
      watchAccounts: (cb: () => void) => { watchCb = cb; return () => { watchCb = undefined; }; },
      site: async () => ({ home: '/h', env: {} }),
      guestInstall: async () => ({ kind: 'npm', package: '@test/pkg', version: '1.0.0', bin: 'claude' }),
      createDriver: async () => driver,
    } as unknown as EngineAdapter);

    const eng = await registry.get('claude');

    // 1. 先打开会话登记，随后停掉虚拟机并清空缓存（模拟重启后未开虚拟机且无模型缓存的场景）
    const session = await eng.open({ cwd: '/w', account: ref });
    await lc.stop();
    watchCb?.();
    const startsBeforeConfigure = fake.ensureCount;
    // 虚拟机停着且无缓存时，改会话模型/强度不得误报“所选模型不可用”，也不得拉起虚拟机
    const cfgRes = await session.configure({ model: 'm-custom', effort: 'high' });
    expect(cfgRes.fields.model?.error).toBeUndefined();
    expect(cfgRes.fields.effort?.error).toBeUndefined();
    expect((await session.info()).model).toBe('m-custom');
    expect((await session.info()).effort).toBe('high');
    expect(fake.ensureCount).toBe(startsBeforeConfigure);
    await session.close();

    // 2. 定时任务/委派 open 前校准强度（fitEffort）：即使虚拟机停着也能按需拉起并校准到一致结果
    const effortFromStopped = await fitEffort(registry, eng, 'vm-a', 'm-1', 'medium', undefined);
    expect(effortFromStopped).toBe('low'); // nearest(['low', 'high'], 'medium')
    expect(fake.ensureCount).toBe(startsBeforeConfigure + 1);

    // 3. 虚拟机运行时读额度：读取期间全程持有非活动占用，结束后释放；抛错也释放
    const q1 = await eng.quota(ref);
    expect(q1?.windows[0]?.usedPercent).toBe(42);
    expect(activeUsesDuringQuota).toBe(1);
    expect(lc.activeUses()).toBe(0);

    failQuota = true;
    await expect(eng.quota(ref)).rejects.toThrow();
    expect(lc.activeUses()).toBe(0);
    failQuota = false;

    // 4. 账号变更（重登/换身份/移除触发 watchAccounts）后，停机读取不得返回旧身份的缓存
    const startsBeforeWatch = fake.ensureCount;
    watchCb?.();
    await lc.stop();
    expect(await eng.quota(ref)).toBeNull();
    expect(await eng.models({ account: ref })).toEqual([]);
    expect(fake.ensureCount).toBe(startsBeforeWatch);

    await registry.dispose();
  });

  it('真实 TopologyService + RouteResolver + RuntimePlacement + LocalEngine：停机重置出口为 idle 不清空已缓存的额度和模型，换位置才作废', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cosyee-rp-real-topo-'));
    temps.push(dir);
    const fake = makeFakeVm({ kind: 'wsl2', state: 'stopped', version: '1' });
    const store = new TopologyStore(dir);
    await store.write(makeConfig());

    const gateways: GatewayDriver = {
      hold: async () => ({ release() {} }),
      create: async () => '/run/netns/ce-0123456789abcdef01234567',
      remove: async () => {},
      start: async () => ({
        exited: new Promise<void>(() => {}),
        stop: async () => {},
        verify: async () => ({ ip: '203.0.113.9', checkedAt: Date.now() }),
      }),
    };

    const topology = await TopologyService.open({
      home: dir,
      machine: 'local',
      gate: new RuntimeGate(),
      vm: fake.vm,
      gateways,
      subscriptionFetch: fetch,
      accounts: async () => [],
      sessions: { byAccounts: async () => [] },
      browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} },
    }, store);
    lifecycles.push(topology.lifecycle);

    const placeListeners = new Set<(refs: AccountRef[]) => void>();
    let accPlace: AccountPlace | null = 'vm';
    const ref: AccountRef = { machine: 'local', type: 'claude', accountId: 'vm-acc' };
    const route = createRouteResolver({
      placeOf: r => (r.accountId === 'vm-acc' ? accPlace : 'host'),
      onPlaceChange: cb => { placeListeners.add(cb); return () => { placeListeners.delete(cb); }; },
      bindings: topology.bindings,
      nodeIdOfNamespace: ns => topology.nodeIdOf(ns),
    });

    const driver: EngineDriver = {
      probe: async () => ({ available: true }),
      models: async () => [{ id: 'real-m1', label: 'Real M1', efforts: ['medium'] }],
      quota: async () => [{ id: 'session', label: '5h', usedPercent: 67 }],
      start: async () => { throw new Error('unused'); },
      inventory: async () => ({ tools: [], skills: [], mcp: [] }),
      release: async () => {},
      dispose: async () => {},
    };

    const registry: RuntimeRegistry = new RuntimeRegistry({
      createMailbox: testMailbox(() => registry),
      machine: 'local',
      database: ':memory:',
      route,
      bindings: routeBindings(route, topology, 'vm'),
      resources: {
        policy: async () => ({}),
        setPolicy: async () => {},
        skills: async () => [],
        tools: async () => [],
        mcp: async () => [],
        resolve: async () => ({
          resources: { revision: '1', tools: { only: [] }, skills: [], disabledSkills: [], mcp: [], cosyeeTools: [] },
          mounts: [],
          systemPrompt: '',
        }),
        watch: () => () => {},
      },
      sandbox: {
        paths: fake.vm.paths,
        vmUse: topology.lifecycle,
        network: topology.network,
        host: {
          open: async () => ({
            link: {
              id: 'l-real',
              get state() { return topology.lifecycle.status().state === 'running' ? 'open' : 'closed'; },
              call: (async () => ({})) as Link['call'], handle: () => () => {},
              emit: () => {}, on: () => () => {}, openStream: async () => { throw new Error('unused'); },
              onStream: () => () => {}, onState: () => () => {}, close: () => {},
            } as Link,
            mount: async () => {},
            close: async () => {},
          }),
        },
        connect: async () => ({ driver }),
      },
    });

    registry.register({
      type: 'claude',
      label: 'Claude',
      icon: 'claude',
      capabilities: [{ id: 'quota' }],
      accounts: async () => [{ ref, label: 'vm-acc', status: 'ready' }],
      defaultAccount: async () => 'vm-acc',
      site: async () => ({ home: '/h', env: {} }),
      guestInstall: async () => ({ kind: 'npm', package: '@test/pkg', version: '1.0.0', bin: 'claude' }),
      createDriver: async () => driver,
    } as unknown as EngineAdapter);

    try {
      const eng = await registry.get('claude');
      // 1. 启动虚拟机并建立网关出口，真实读到模型和额度
      await topology.lifecycle.start();
      await topology.network.ensure('ns-1');
      const m1 = await eng.models({ account: ref });
      const q1 = await eng.quota(ref);
      expect(m1.map(m => m.id)).toEqual(['real-m1']);
      expect(q1?.windows[0]?.usedPercent).toBe(67);

      // 2. 停机：真实触发 vm.onState('stopped') → network.reset('idle') → bindings.onChange → route.onChange → placement.onChange
      const startsBeforeStop = fake.ensureCount;
      await topology.lifecycle.stop();
      expect(topology.lifecycle.status().state).toBe('stopped');
      expect(topology.network.state('ns-1')).toBe('idle');

      // 3. 停机后再读：仍有缓存值且不启动虚拟机
      const m2 = await eng.models({ account: ref });
      const q2 = await eng.quota(ref);
      expect(m2.map(m => m.id)).toEqual(['real-m1']);
      expect(q2?.windows[0]?.usedPercent).toBe(67);
      expect(q2?.asOf).toBe(q1!.asOf);
      expect(fake.ensureCount).toBe(startsBeforeStop);

      // 4. 真正修改运行位置（vm → host）触发 onPlaceChange：旧位置缓存立即作废
      accPlace = 'host';
      for (const cb of placeListeners) cb([ref]);
      await Promise.resolve();
      accPlace = 'vm';
      for (const cb of placeListeners) cb([ref]);
      await Promise.resolve();
      expect(await eng.models({ account: ref })).toEqual([]);
      expect(await eng.quota(ref)).toBeNull();
      expect(fake.ensureCount).toBe(startsBeforeStop);
    } finally {
      await registry.dispose();
      await topology.close();
    }
  });

  it('在途模型与额度查询遇到换身份或换位置时：迟到的旧响应不写回缓存，且新模型查询不并入旧代次在途探测', async () => {
    const fake = makeFakeVm({ kind: 'wsl2', state: 'running', version: '1' });
    const lc = createVmLifecycle({ vm: fake.vm });
    lifecycles.push(lc);
    await lc.start();

    const ref: AccountRef = { machine: 'local', type: 'claude', accountId: 'acc-1' };
    let ns = 'ns-1';
    const bindingListeners = new Set<(refs: AccountRef[]) => void>();
    const route = createRouteResolver({
      placeOf: () => 'vm',
      bindings: {
        namespaceOf: () => ns,
        onChange: cb => { bindingListeners.add(cb); return () => { bindingListeners.delete(cb); }; },
      },
      nodeIdOfNamespace: () => 'node-1',
    });

    type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };
    const defer = <T>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>(r => { resolve = r; });
      return { promise, resolve };
    };

    const modelCalls: Deferred<EngineModel[]>[] = [];
    const quotaCalls: Deferred<{ id: string; label: string; usedPercent: number }[]>[] = [];
    let watchCb: (() => void) | undefined;

    const driver: EngineDriver = {
      probe: async () => ({ available: true }),
      models: () => {
        const d = defer<EngineModel[]>();
        modelCalls.push(d);
        return d.promise;
      },
      quota: () => {
        const d = defer<{ id: string; label: string; usedPercent: number }[]>();
        quotaCalls.push(d);
        return d.promise;
      },
      start: async () => { throw new Error('unused'); },
      inventory: async () => ({ tools: [], skills: [], mcp: [] }),
      release: async () => {},
      dispose: async () => {},
    };

    const registry: RuntimeRegistry = new RuntimeRegistry({
      createMailbox: testMailbox(() => registry),
      machine: 'local',
      database: ':memory:',
      route,
      bindings: {
        namespaceOf: () => ns,
        info: () => ({ mode: 'proxy', label: ns, state: 'ok' }),
        onChange: cb => { bindingListeners.add(cb); return () => { bindingListeners.delete(cb); }; },
      },
      resources: {
        policy: async () => ({}),
        setPolicy: async () => {},
        skills: async () => [],
        tools: async () => [],
        mcp: async () => [],
        resolve: async () => ({
          resources: { revision: '1', tools: { only: [] }, skills: [], disabledSkills: [], mcp: [], cosyeeTools: [] },
          mounts: [],
          systemPrompt: '',
        }),
        watch: () => () => {},
      },
      sandbox: {
        paths: fake.vm.paths,
        vmUse: lc,
        host: {
          open: async () => ({
            link: {
              id: 'l-gen',
              get state() { return lc.status().state === 'running' ? 'open' : 'closed'; },
              call: (async () => ({})) as Link['call'], handle: () => () => {},
              emit: () => {}, on: () => () => {}, openStream: async () => { throw new Error('unused'); },
              onStream: () => () => {}, onState: () => () => {}, close: () => {},
            } as Link,
            mount: async () => {},
            close: async () => {},
          }),
        },
        connect: async () => ({ driver }),
      },
    });

    registry.register({
      type: 'claude',
      label: 'Claude',
      icon: 'claude',
      capabilities: [{ id: 'quota' }],
      accounts: async () => [{ ref, label: 'acc-1', status: 'ready' }],
      defaultAccount: async () => 'acc-1',
      watchAccounts: (cb: () => void) => { watchCb = cb; return () => { watchCb = undefined; }; },
      site: async () => ({ home: '/h', env: {} }),
      guestInstall: async () => ({ kind: 'npm', package: '@test/pkg', version: '1.0.0', bin: 'claude' }),
      createDriver: async () => driver,
    } as unknown as EngineAdapter);

    try {
      const eng = await registry.get('claude');

      // 场景 A：换身份（watchAccounts）期间旧的在途模型与额度请求迟到
      const oldModelsP = eng.models({ account: ref });
      const oldQuotaP = eng.quota(ref);
      await vi.waitFor(() => { expect(modelCalls).toHaveLength(1); expect(quotaCalls).toHaveLength(1); });

      // 换身份
      watchCb?.();

      // 换身份后立刻再查模型：不能并入旧代次的在途探测，必须发起新探测
      const newModelsP = eng.models({ account: ref });
      await vi.waitFor(() => { expect(modelCalls).toHaveLength(2); });

      // 先让新探测返回，再让旧探测迟到返回
      modelCalls[1]!.resolve([{ id: 'new-identity-model', label: 'New', efforts: [] }]);
      await expect(newModelsP).resolves.toEqual([{ id: 'new-identity-model', label: 'New', efforts: [] }]);

      modelCalls[0]!.resolve([{ id: 'old-identity-model', label: 'Old', efforts: [] }]);
      quotaCalls[0]!.resolve([{ id: 'session', label: '5h', usedPercent: 99 }]);
      await oldModelsP;
      await oldQuotaP;

      // 停机核验缓存：模型保留新身份的，额度绝不被旧响应写回
      await lc.stop();
      expect((await eng.models({ account: ref })).map(m => m.id)).toEqual(['new-identity-model']);
      expect(await eng.quota(ref)).toBeNull();

      // 场景 B：换运行位置（ns-1 → ns-2）期间旧的在途模型与额度请求迟到
      await lc.start();
      const ns1ModelsP = eng.models({ account: ref });
      const ns1QuotaP = eng.quota(ref);
      await vi.waitFor(() => { expect(modelCalls).toHaveLength(3); expect(quotaCalls).toHaveLength(2); });

      // 切换到 ns-2（先清掉旧站点使新站点可建，同时发 onChange 推进代次）
      ns = 'ns-2';
      await registry.placement.releaseAccount(ref);
      for (const cb of bindingListeners) cb([ref]);
      await Promise.resolve();

      // 新位置立刻查模型：不得并入旧位置的在途探测
      const ns2ModelsP = eng.models({ account: ref });
      await vi.waitFor(() => { expect(modelCalls).toHaveLength(4); });

      modelCalls[3]!.resolve([{ id: 'ns2-model', label: 'NS2', efforts: [] }]);
      await expect(ns2ModelsP).resolves.toEqual([{ id: 'ns2-model', label: 'NS2', efforts: [] }]);

      // 旧位置迟到返回
      modelCalls[2]!.resolve([{ id: 'ns1-stale-model', label: 'Stale', efforts: [] }]);
      quotaCalls[1]!.resolve([{ id: 'session', label: '5h', usedPercent: 88 }]);
      await ns1ModelsP;
      await ns1QuotaP;

      await lc.stop();
      expect((await eng.models({ account: ref })).map(m => m.id)).toEqual(['ns2-model']);
      expect(await eng.quota(ref)).toBeNull();
    } finally {
      await registry.dispose();
    }
  });
});
