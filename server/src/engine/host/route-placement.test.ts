import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_NAMESPACE_ID, type AccountRef, type EngineModel, type EngineVmStatus } from '@cosyee/shared';
import { createRouteResolver, type AccountPlace } from '../../accounts/route.js';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import { createVmLifecycle, type VmLifecycle } from '../../vm/lifecycle.js';
import { fault, type EngineAdapter, type EngineDriver, type HostServices, type Link, type VmHost } from '../contract.js';
import { RuntimeRegistry } from '../runtime/index.js';
import { RuntimePlacement } from '../runtime/placement.js';
import { fitEffort } from './oneshotRunner.js';
import { openPlacementOrBlocked } from './processPlacement.js';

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
    const registry = new RuntimeRegistry({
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

    const registry = new RuntimeRegistry({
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
});
