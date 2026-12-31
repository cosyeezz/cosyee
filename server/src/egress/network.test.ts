import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EgressInfo, TopologyExit } from '@cosyee/shared';
import { EngineFault, type VmHost } from '../engine/contract.js';
import { directConfig, GATEWAY, gatewayConfig, vmGateways, type Outbound } from './gateway.js';
import { changedSpaces, NamespaceNetworks } from './network.js';
import type { Gateway, GatewayDriver } from './gateway.js';
import type { NodeEntry, ProxySpec } from './nodes.js';
import type { Configuration } from './store.js';

const node = (id: string, port = 1080): NodeEntry => ({
  id, name: '节点' + id, source: 'manual',
  proxy: { type: 'socks5', server: '203.0.113.' + port, port, udp: true },
});

function config(ns: { id: string; nodeId: string | null }[], nodes = [node('n1'), node('n2', 1081)]): Configuration {
  return {
    version: 1, nodes, subscriptions: [], bindings: [],
    namespaces: ns.map((n, i) => ({ id: n.id, name: '出口' + (i + 1), nodeId: n.nodeId })),
  };
}

interface FakeGateway extends Gateway {
  stopped: boolean;
  crash(): void;
  verify: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

function fakeDriver(options: { verify?: (proxy: Outbound) => Promise<TopologyExit> } = {}) {
  const starts: { netns: string; proxy: Outbound }[] = [];
  const gateways: FakeGateway[] = [];
  const removed: string[] = [];
  const events: string[] = [];
  const browserVerified: string[] = [];
  let verifyBrowser = async (_netns: string) => {};
  let created = 0;
  let failStart = false;
  let verify = options.verify ?? (async () => ({ ip: '198.51.100.1', country: 'US', checkedAt: 100 }));
  const driver: GatewayDriver = {
    async hold() { return { release() {} }; },
    async create() {
      created++;
      events.push('create');
      return `/run/netns/ce-${created.toString(16).padStart(24, '0')}`;
    },
    async start(netns, proxy) {
      events.push('start');
      if (failStart) throw new Error('start failed');
      starts.push({ netns, proxy });
      let resolveExit!: () => void;
      const exited = new Promise<void>(resolve => { resolveExit = resolve; });
      const gw: FakeGateway = {
        exited, stopped: false,
        crash() { resolveExit(); },
        verify: vi.fn(async () => verify(proxy)),
        stop: vi.fn(async () => { gw.stopped = true; events.push('stop'); resolveExit(); }),
      };
      gateways.push(gw);
      return gw;
    },
    async remove(netns) {
      events.push('remove');
      removed.push(netns);
    },
    async verifyBrowser(netns) {
      browserVerified.push(netns);
      await verifyBrowser(netns);
    },
  };
  return {
    driver, starts, gateways, removed, events, browserVerified,
    setVerify(fn: (proxy: Outbound) => Promise<TopologyExit>) { verify = fn; },
    setBrowserVerify(fn: (netns: string) => Promise<void>) { verifyBrowser = fn; },
    setFailStart(value: boolean) { failStart = value; },
  };
}

async function faultOf(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(EngineFault);
    return e as EngineFault;
  }
  throw new Error('预期失败但没有抛出');
}

describe('NamespaceNetworks', () => {
  it('运行中订阅到期立即停网，刷新续期恢复同一出口', async () => {
    vi.useFakeTimers();
    const fake = fakeDriver();
    let cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    cfg.nodes[0].subscriptionId = 'sub';
    cfg.subscriptions = [{ id: 'sub', expiresAt: Date.now() + 500 }] as Configuration['subscriptions'];
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    try {
      await network.ensure('ns1');
      await vi.advanceTimersByTimeAsync(500);
      expect(fake.gateways[0].stopped).toBe(true);
      expect(network.view('ns1').reason).toContain('线路已过期');
      await expect(network.ensure('ns1')).rejects.toThrow('线路已过期');
      const next = { ...cfg, subscriptions: [{ ...cfg.subscriptions[0], expiresAt: Date.now() + 3e9 }] };
      await network.switch(network.lineChanges(cfg, next), async () => { cfg = next; });
      await network.ensure('ns1');
      expect(network.state('ns1')).toBe('ok');
      expect(fake.starts).toHaveLength(2);
    } finally { await network.close(); vi.useRealTimers(); }
  });
  it('已到期但定时器还没执行时切换其他配置，仍会停掉过期出口', async () => {
    vi.useFakeTimers();
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    cfg.nodes[0].subscriptionId = 'sub';
    cfg.subscriptions = [{ id: 'sub', expiresAt: Date.now() + 500 }] as Configuration['subscriptions'];
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    try {
      await network.ensure('ns1');
      vi.setSystemTime(Date.now() + 501);
      await network.switch(new Set(), async () => {});
      expect(fake.gateways[0].stopped).toBe(true);
      expect(network.state('ns1')).toBe('blocked');
    } finally { await network.close(); vi.useRealTimers(); }
  });
  it('扫描途中才过期的线路也会停掉，通知里关停后不再留定时器', async () => {
    vi.useFakeTimers();
    const fake = fakeDriver();
    const cfg = config([{ id: 'later', nodeId: 'n1' }, { id: 'first', nodeId: 'n2' }]);
    const start = Date.now();
    cfg.nodes[0].subscriptionId = 's1'; cfg.nodes[1].subscriptionId = 's2';
    cfg.subscriptions = [{ id: 's1', expiresAt: start + 200 }, { id: 's2', expiresAt: start + 100 },
      { id: 's3', expiresAt: start + 60_000 }] as Configuration['subscriptions'];
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    try {
      await network.ensure('later');
      await network.ensure('first');
      const off = network.onState((id, state) => { if (id === 'first' && state === 'blocked') vi.setSystemTime(start + 250); });
      await vi.advanceTimersByTimeAsync(110);
      expect(fake.gateways.map(g => g.stopped)).toEqual([true, true]);
      off();
      cfg.subscriptions[1].expiresAt = Date.now() + 100;
      await network.switch(new Set(['first']), async () => {});
      await network.ensure('first');
      network.onState((_, state) => { if (state === 'blocked') network.reset(); });
      await vi.advanceTimersByTimeAsync(100);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await network.close(); vi.useRealTimers(); }
  });
  it('临时登录出口到期停止，已过期时拒绝再次登记，手动节点不受影响', async () => {
    vi.useFakeTimers();
    const fake = fakeDriver();
    const cfg = config([{ id: 'manual', nodeId: 'n2' }]);
    cfg.nodes[0].subscriptionId = 'sub';
    cfg.subscriptions = [{ id: 'sub', expiresAt: Date.now() + 100 }] as Configuration['subscriptions'];
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const input = { machine: 'local', type: 'claude', accountId: 'a', generation: 1, attempt: 1, flowId: 'f',
      signal: new AbortController().signal, execution: null, route: { place: 'vm', via: 'node', nodeId: 'n1', vmId: 'legacy' } } as const;
    try {
      const release = network.loginTargets.register(input);
      await network.ensure(network.loginTargets.lookup(input)!.namespaceId);
      await network.ensure('manual');
      await vi.advanceTimersByTimeAsync(100);
      expect(fake.gateways.map(g => g.stopped)).toEqual([true, false]);
      release();
      expect(() => network.loginTargets.register(input)).toThrow('线路已过期');
      expect(network.state('manual')).toBe('ok');
    } finally { await network.close(); vi.useRealTimers(); }
  });
  it('没有节点一律阻断，不创建网络命名空间', async () => {
    const fake = fakeDriver();
    let cfg = config([{ id: 'ns1', nodeId: null }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    expect(network.state('ns1')).toBe('blocked');
    expect(network.view('ns1')).toMatchObject({ id: 'ns1', state: 'blocked', reason: '没有可用节点，已断网' });
    const e = await faultOf(() => network.ensure('ns1'));
    expect(e.code).toBe('EGRESS_BLOCKED');
    expect(fake.events).toEqual([]);
    cfg = config([{ id: 'ns0', nodeId: null }]);
    expect(network.state('missing')).toBe('blocked');
    await network.close();
  });

  it('有节点时进入命名空间启动网关并核验出口', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const states: EgressInfo['state'][] = [];
    network.onState((id, state) => { expect(id).toBe('ns1'); states.push(state); });
    expect(network.state('ns1')).toBe('idle');
    const { netns } = await network.ensure('ns1');
    expect(netns).toBe(fake.starts[0].netns);
    expect(fake.starts[0].proxy).toEqual(cfg.nodes[0].proxy);
    expect(network.state('ns1')).toBe('ok');
    expect(network.view('ns1')).toMatchObject({ state: 'ok', exit: { ip: '198.51.100.1', country: 'US', checkedAt: 100 } });
    expect(states).toEqual(['applying', 'ok']);
    await network.close();
    expect(fake.gateways[0].stopped).toBe(true);
    expect(fake.removed).toEqual([netns]);
    expect(network.state('ns1')).toBe('blocked');
  });

  it('出口核验失败时阻断并关闭网关，重试复用原命名空间', async () => {
    const fake = fakeDriver({ verify: async () => { throw new Error('curl failed'); } });
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const e = await faultOf(() => network.ensure('ns1'));
    expect(e.code).toBe('EGRESS_BLOCKED');
    expect(network.state('ns1')).toBe('fault');
    expect(network.view('ns1').reason).toBe('网关或节点故障，已断网');
    expect(fake.gateways[0].stopped).toBe(true);
    expect(fake.starts).toHaveLength(1);

    fake.setVerify(async () => ({ ip: '198.51.100.2', country: 'JP', checkedAt: 200 }));
    const { netns } = await network.ensure('ns1');
    expect(netns).toBe(fake.starts[0].netns);
    expect(fake.starts).toHaveLength(2);
    expect(fake.starts[1].netns).toBe(netns);
    expect(network.state('ns1')).toBe('ok');
    await network.close();
  });

  describe('连通后的定时核验', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('偶发失败不断开网关，恢复后重新计数；连续三次失败才断网', async () => {
      vi.useFakeTimers();
      const fake = fakeDriver();
      const network = new NamespaceNetworks(fake.driver, () => config([{ id: 'ns1', nodeId: 'n1' }]));
      await network.ensure('ns1');
      const good = async () => ({ ip: '198.51.100.1', country: 'US', checkedAt: 300 });
      const bad = async () => { throw new Error('timeout'); };
      fake.setVerify(bad);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fake.gateways[0].verify).toHaveBeenCalledTimes(3);
      expect(network.state('ns1')).toBe('ok');
      expect(fake.gateways[0].stopped).toBe(false);

      fake.setVerify(good);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(network.view('ns1').exit?.checkedAt).toBe(300);
      fake.setVerify(bad);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(network.state('ns1')).toBe('ok');
      expect(fake.starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(network.state('ns1')).toBe('fault');
      expect(fake.gateways[0].stopped).toBe(true);
      await network.close();
    });

    it('核验期间网关退出，立即断网，不等三次', async () => {
      vi.useFakeTimers();
      const fake = fakeDriver();
      const network = new NamespaceNetworks(fake.driver, () => config([{ id: 'ns1', nodeId: 'n1' }]));
      await network.ensure('ns1');
      fake.setVerify(async () => { fake.gateways[0].crash(); await Promise.resolve(); throw new Error('gone'); });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(network.state('ns1')).toBe('fault');
      await network.close();
    });

    it('自动核验、失败重试和切换节点后的恢复都不启动虚拟机', async () => {
      vi.useFakeTimers();
      const fake = fakeDriver();
      const create = vi.spyOn(fake.driver, 'create').mockRejectedValueOnce(new Error('ip netns add failed'));
      const network = new NamespaceNetworks(fake.driver, () => config([{ id: 'ns1', nodeId: 'n1' }]));
      await faultOf(() => network.ensure('ns1'));
      expect(create.mock.calls).toEqual([[undefined]]);
      create.mockRejectedValueOnce(new Error('ip netns add failed'));
      await vi.advanceTimersByTimeAsync(10_000);
      await network.switch(new Set(['ns1']), async () => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(create.mock.calls.slice(1)).toEqual([[{ startVm: false }], [{ startVm: false }]]);
      expect(network.state('ns1')).toBe('ok');
      await network.close();
    });
  });

  describe('加入正在进行的建立', () => {
    function pending() {
      const fake = fakeDriver();
      const settle: { resolve(netns: string): void; reject(e: Error): void }[] = [];
      const create = vi.spyOn(fake.driver, 'create').mockImplementation(() =>
        new Promise<string>((resolve, reject) => { settle.push({ resolve, reject }); }));
      const network = new NamespaceNetworks(fake.driver, () => config([{ id: 'ns1', nodeId: 'n1' }]));
      return { fake, settle, create, network };
    }

    it('真实使用共用后台建立的结果，不重复建网关', async () => {
      const { fake, settle, create, network } = pending();
      const read = network.ensure('ns1', { startVm: false });
      await vi.waitFor(() => expect(settle).toHaveLength(1));
      const use = network.ensure('ns1', { startVm: true });
      settle[0].resolve('/run/netns/ce-one');
      expect(await Promise.all([read, use])).toEqual([{ netns: '/run/netns/ce-one' }, { netns: '/run/netns/ce-one' }]);
      expect(create).toHaveBeenCalledOnce();
      expect(fake.starts).toHaveLength(1);
      await network.close();
    });

    it('后台建立因虚拟机没运行失败时，真实使用占住虚拟机后再建，后台读取仍报失败', async () => {
      const { fake, settle, create, network } = pending();
      const release = vi.fn();
      const hold = vi.spyOn(fake.driver, 'hold').mockImplementation(async () => ({ release }));
      const read = faultOf(() => network.ensure('ns1', { startVm: false }));
      await vi.waitFor(() => expect(settle).toHaveLength(1));
      const other = faultOf(() => network.ensure('ns1', { startVm: false }));
      const uses = [network.ensure('ns1', { startVm: true }), network.ensure('ns1', { startVm: true })];
      settle[0].reject(new Error('虚拟机未运行'));
      await vi.waitFor(() => expect(settle).toHaveLength(2));
      settle[1].resolve('/run/netns/ce-two');
      expect(await Promise.all(uses)).toEqual([{ netns: '/run/netns/ce-two' }, { netns: '/run/netns/ce-two' }]);
      expect((await read).code).toBe('EGRESS_BLOCKED');
      expect((await other).code).toBe('EGRESS_BLOCKED');
      // 启动虚拟机只由取占用完成，重建本身不再启动；后台读取不取占用
      expect(create.mock.calls).toEqual([[{ startVm: false }], [{ startVm: false }]]);
      expect(hold).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenCalledTimes(2);
      expect(network.state('ns1')).toBe('ok');
      await network.close();
    });

    it('真实使用发起的建立失败时，加入者直接得到同一次失败，不再重建', async () => {
      const { settle, create, network } = pending();
      const both = [1, 2].map(() => faultOf(() => network.ensure('ns1', { startVm: true })));
      await vi.waitFor(() => expect(settle).toHaveLength(1));
      settle[0].reject(new Error('ip netns add failed'));
      expect((await Promise.all(both)).map(e => e.code)).toEqual(['EGRESS_BLOCKED', 'EGRESS_BLOCKED']);
      expect(create).toHaveBeenCalledOnce();
      await network.close();
    });
  });

  it('网关启动失败时阻断并在关闭时清理命名空间', async () => {
    const fake = fakeDriver();
    fake.setFailStart(true);
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const e = await faultOf(() => network.ensure('ns1'));
    expect(e.code).toBe('EGRESS_BLOCKED');
    expect(network.state('ns1')).toBe('fault');
    await network.close();
    expect(fake.removed).toHaveLength(1);
  });

  it('同一 Namespace 换节点保留 netns、停旧网关并用新节点重连，状态不误报故障', async () => {
    const fake = fakeDriver();
    let cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const states: EgressInfo['state'][] = [];
    network.onState((_id, state) => states.push(state));
    const first = await network.ensure('ns1');
    const oldGateway = fake.gateways[0];
    let duringCommit: EgressInfo['state'] = 'idle';
    cfg = config([{ id: 'ns1', nodeId: 'n2' }]);
    await network.switch(new Set(['ns1']), async () => {
      duringCommit = network.state('ns1');
    });
    expect(duringCommit).toBe('applying');
    expect(oldGateway.stopped).toBe(true);
    const again = await network.ensure('ns1');
    expect(again.netns).toBe(first.netns);
    expect(fake.starts).toHaveLength(2);
    expect(fake.starts[1].netns).toBe(first.netns);
    expect(fake.starts[1].proxy).toEqual(cfg.nodes[1].proxy);
    expect(network.state('ns1')).toBe('ok');
    expect(states).not.toContain('fault');
    await network.close();
  });

  it('switch 提交失败时用旧配置恢复网关', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    await network.ensure('ns1');
    await expect(network.switch(new Set(['ns1']), async () => { throw new Error('commit failed'); })).rejects.toThrow('commit failed');
    await network.ensure('ns1');
    expect(fake.starts).toHaveLength(2);
    expect(fake.starts[1].proxy).toEqual(cfg.nodes[0].proxy);
    expect(network.state('ns1')).toBe('ok');
    await network.close();
  });

  it('switch 删除 Namespace 时释放 netns 句柄', async () => {
    const fake = fakeDriver();
    let cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const { netns } = await network.ensure('ns1');
    cfg = config([]);
    await network.switch(new Set(['ns1']), async () => {});
    expect(fake.removed).toEqual([netns]);
    expect(network.state('ns1')).toBe('blocked');
    await network.close();
  });

  it('网关意外退出后标记故障，再次 ensure 会重建网关', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const { netns } = await network.ensure('ns1');
    fake.gateways[0].crash();
    await new Promise(resolve => setImmediate(resolve));
    expect(network.state('ns1')).toBe('fault');
    expect(network.view('ns1').reason).toBe('网关或节点故障，已断网');
    const retried = await network.ensure('ns1');
    expect(retried.netns).toBe(netns);
    expect(fake.starts).toHaveLength(2);
    expect(network.state('ns1')).toBe('ok');
    await network.close();
  });

  it('网关退出后立即 ensure 不会误走快速路径，而是复用 netns 重建网关', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const first = await network.ensure('ns1');
    fake.gateways[0].crash();
    const retried = await network.ensure('ns1');
    expect(retried.netns).toBe(first.netns);
    expect(fake.starts).toHaveLength(2);
    expect(fake.starts[1].netns).toBe(first.netns);
    expect(network.state('ns1')).toBe('ok');
    await network.close();
  });

  it('测速使用临时 netns，成功或失败后都会清理，不影响业务网关', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const business = await network.ensure('ns1');
    const result = await network.test(cfg.nodes[1].proxy);
    expect(result.exit).toMatchObject({ ip: '198.51.100.1' });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(fake.starts).toHaveLength(2);
    const testNetns = fake.starts[1].netns;
    expect(testNetns).not.toBe(business.netns);
    expect(fake.gateways[1].stopped).toBe(true);
    expect(fake.removed).toEqual([testNetns]);
    expect(fake.gateways[0].stopped).toBe(false);
    expect(network.state('ns1')).toBe('ok');

    fake.setVerify(async () => { throw new Error('verify failed'); });
    await expect(network.test(cfg.nodes[1].proxy)).rejects.toThrow('verify failed');
    expect(fake.gateways[2].stopped).toBe(true);
    expect(fake.removed).toHaveLength(2);

    fake.setFailStart(true);
    await expect(network.test(cfg.nodes[1].proxy)).rejects.toThrow('start failed');
    expect(fake.removed).toHaveLength(3);
    await network.close();
  });

  it('虚拟机停止后 reset 清空句柄并通知故障', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const states: EgressInfo['state'][] = [];
    network.onState((_id, state) => states.push(state));
    await network.ensure('ns1');
    network.reset();
    expect(network.state('ns1')).toBe('fault');
    expect(states.at(-1)).toBe('fault');
    expect(fake.gateways[0].stopped).toBe(false);
    await network.close();
    expect(fake.removed).toEqual([]);
  });

  it('reset 把配置里已绑定但从未 ensure 的 Namespace 也标记为故障', async () => {
    const fake = fakeDriver();
    const cfg = config([
      { id: 'ns1', nodeId: 'n1' }, { id: 'ns2', nodeId: 'n2' }, { id: 'ns3', nodeId: 'n2' },
    ]);
    cfg.bindings = [
      { kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'ns2' },
      { kind: 'browser', profileId: 'p1', namespaceId: 'ns3' },
    ];
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const states: [string, EgressInfo['state']][] = [];
    network.onState((id, state) => states.push([id, state]));
    expect(network.state('ns2')).toBe('idle');
    network.reset();
    expect(network.state('ns2')).toBe('fault');
    expect(network.state('ns3')).toBe('fault');
    expect(network.view('ns2')).toMatchObject({ state: 'fault', reason: '网关或节点故障，已断网' });
    expect(network.state('ns1')).toBe('idle');
    expect(states).toContainEqual(['ns2', 'fault']);
    expect(states).toContainEqual(['ns3', 'fault']);
    await network.close();
  });
});

describe('NamespaceNetworks.attachBrowser', () => {
  const key = 'a'.repeat(64);
  const netnsFor = (id = key) => '/run/netns/browser-' + id;
  async function ready(fake = fakeDriver()) {
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const parent = await network.ensure('ns1');
    return { fake, cfg, network, parent };
  }

  it('在身份 netns 用所属 Namespace 节点启动网关并核验，close 幂等且不删 netns', async () => {
    const { fake, cfg, network, parent } = await ready();
    const lease = await network.attachBrowser({
      key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: parent.netns, allowDirect: false,
    });
    expect(lease.verified).toBe(true);
    expect(fake.starts).toHaveLength(2);
    expect(fake.starts[1]).toEqual({ netns: netnsFor(), proxy: cfg.nodes[0].proxy });
    expect(fake.browserVerified).toEqual([netnsFor()]);
    expect(fake.gateways[1].stopped).toBe(false);
    await lease.close();
    expect(fake.gateways[1].stopped).toBe(true);
    expect(fake.gateways[0].stopped).toBe(false);
    expect(fake.removed).toEqual([]);
    await lease.close();
    expect(fake.gateways[1].stop).toHaveBeenCalledTimes(1);
    await network.close();
    expect(fake.gateways[0].stopped).toBe(true);
    expect(fake.removed).toEqual([parent.netns]);
  });

  it('无节点、未就绪、非法参数、缺少核验或核验失败均阻断且不回落直连', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }, { id: 'ns2', nodeId: null }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const spec = (extra: Partial<Parameters<NamespaceNetworks['attachBrowser']>[0]> = {}) => ({
      key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: '/run/netns/ce-000000000000000000000000',
      allowDirect: false as const, ...extra,
    });
    const idle = await faultOf(() => network.attachBrowser(spec()));
    expect(idle).toMatchObject({ code: 'EGRESS_BLOCKED', error: { retryable: true } });
    expect(fake.starts).toEqual([]);

    const parent = await network.ensure('ns1');
    expect(fake.starts).toHaveLength(1);
    const noNode = await faultOf(() => network.attachBrowser(spec({
      namespaceId: 'ns2', parentNetns: parent.netns,
    })));
    expect(noNode).toMatchObject({ code: 'EGRESS_BLOCKED', error: { retryable: true } });
    for (const bad of [
      spec({ parentNetns: parent.netns === netnsFor() ? '/run/netns/other' : netnsFor() }),
      spec({ parentNetns: `/run/netns/ce-${'f'.repeat(24)}` }),
      spec({ netns: '/run/netns/other' }),
      spec({ key: 'bad key', netns: netnsFor('bad key') }),
      spec({ parentNetns: parent.netns, allowDirect: true as unknown as false }),
    ]) {
      const error = await faultOf(() => network.attachBrowser(bad));
      expect(error).toMatchObject({ code: 'EGRESS_BLOCKED', error: { retryable: true } });
    }
    expect(fake.starts).toHaveLength(1);

    const original = fake.driver.verifyBrowser;
    fake.driver.verifyBrowser = undefined;
    const noVerify = await faultOf(() => network.attachBrowser(spec({ parentNetns: parent.netns })));
    expect(noVerify).toMatchObject({ code: 'EGRESS_BLOCKED', error: { retryable: true } });
    expect(fake.starts).toHaveLength(1);
    fake.driver.verifyBrowser = original;

    fake.setBrowserVerify(async () => { throw new Error('隔离核验失败'); });
    const failed = await faultOf(() => network.attachBrowser(spec({ parentNetns: parent.netns })));
    expect(failed).toMatchObject({ code: 'EGRESS_BLOCKED', error: { retryable: true } });
    expect(fake.starts).toHaveLength(2);
    expect(fake.starts[1]).toEqual({ netns: netnsFor(), proxy: cfg.nodes[0].proxy });
    expect(fake.gateways[1].stopped).toBe(true);

    fake.setBrowserVerify(async () => {});
    const lease = await network.attachBrowser(spec({ parentNetns: parent.netns }));
    expect(lease.verified).toBe(true);
    expect(fake.starts).toHaveLength(3);
    expect(fake.gateways[2].stopped).toBe(false);
    await lease.close();
    await network.close();
  });

  it('同 key 重复挂载先停旧网关，旧租约 close 不影响新租约', async () => {
    const { fake, network, parent } = await ready();
    const spec = { key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: parent.netns, allowDirect: false as const };
    const first = await network.attachBrowser(spec);
    const oldGateway = fake.gateways[1];
    const second = await network.attachBrowser(spec);
    expect(oldGateway.stopped).toBe(true);
    const newGateway = fake.gateways[2];
    expect(newGateway.stopped).toBe(false);
    await first.close();
    expect(newGateway.stopped).toBe(false);
    expect(newGateway.stop).not.toHaveBeenCalled();
    await second.close();
    expect(newGateway.stopped).toBe(true);
    await network.close();
  });

  it('lease.close 失败保留租约，重试关闭后可重新挂载', async () => {
    const { fake, network, parent } = await ready();
    const spec = { key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: parent.netns, allowDirect: false as const };
    const first = await network.attachBrowser(spec);
    const gateway = fake.gateways[1];
    gateway.stop.mockRejectedValueOnce(new Error('关闭失败'));
    await expect(first.close()).rejects.toThrow('关闭失败');
    const second = await network.attachBrowser(spec);
    expect(gateway.stopped).toBe(true);
    expect(second.verified).toBe(true);
    expect(fake.starts).toHaveLength(3);
    await second.close();
    await network.close();
  });

  it('Namespace 网关意外退出时立即停止所属浏览器网关', async () => {
    const { fake, network, parent } = await ready();
    const lease = await network.attachBrowser({
      key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: parent.netns, allowDirect: false,
    });
    const browserGateway = fake.gateways[1];
    fake.gateways[0].crash();
    await vi.waitFor(() => expect(browserGateway.stopped).toBe(true));
    expect(network.state('ns1')).toBe('fault');
    await lease.close();
    expect(browserGateway.stop).toHaveBeenCalledTimes(1);
    await network.close();
  });

  it('switch 与 close 停止浏览器网关，reset 只失效句柄且不调用已死 VM 网关 stop', async () => {
    const fake = fakeDriver();
    let cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const parent = await network.ensure('ns1');
    const lease = await network.attachBrowser({
      key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: parent.netns, allowDirect: false,
    });
    const browserGateway = fake.gateways[1];
    cfg = config([{ id: 'ns1', nodeId: 'n2' }]);
    await network.switch(new Set(['ns1']), async () => {});
    expect(browserGateway.stopped).toBe(true);
    expect(fake.gateways[0].stopped).toBe(true);
    await lease.close();
    expect(browserGateway.stop).toHaveBeenCalledTimes(1);
    await network.ensure('ns1');
    expect(network.state('ns1')).toBe('ok');
    await network.close();

    const resetFake = fakeDriver();
    const resetCfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const resetNetwork = new NamespaceNetworks(resetFake.driver, () => resetCfg);
    const resetParent = await resetNetwork.ensure('ns1');
    const resetLease = await resetNetwork.attachBrowser({
      key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: resetParent.netns, allowDirect: false,
    });
    const resetBrowser = resetFake.gateways[1];
    resetNetwork.reset();
    expect(resetNetwork.state('ns1')).toBe('fault');
    expect(resetFake.gateways[0].stopped).toBe(false);
    expect(resetBrowser.stopped).toBe(false);
    await resetLease.close();
    expect(resetBrowser.stop).not.toHaveBeenCalled();
    expect(resetFake.removed).toEqual([]);
    await resetNetwork.close();
    expect(resetFake.removed).toEqual([]);
  });

  it('close 停止活动浏览器网关，只删除父 Namespace netns', async () => {
    const { fake, network, parent } = await ready();
    const lease = await network.attachBrowser({
      key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: parent.netns, allowDirect: false,
    });
    expect(lease.verified).toBe(true);
    const browserGateway = fake.gateways[1];
    await network.close();
    expect(browserGateway.stopped).toBe(true);
    expect(fake.gateways[0].stopped).toBe(true);
    expect(fake.removed).toEqual([parent.netns]);
    await lease.close();
    expect(browserGateway.stop).toHaveBeenCalledTimes(1);
  });

  it('经 vmGateways 在身份 netns 启动非持久 TUN 并通过 VM 执行层核验', async () => {
    const calls: string[][] = [];
    const spawns: { argv: string[]; configs: any[]; exited: () => void }[] = [];
    const exec = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      if (argv[0] === 'nsenter' && argv.includes('sh')) return { code: 0, stdout: 'net:[4242]\n', stderr: '' };
      if (argv[0] === 'nsenter' && argv.some(arg => arg === 'curl' || arg.endsWith('/curl'))) {
        return { code: 0, stdout: 'ip=198.51.100.1\nloc=US\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const spawn = vi.fn((argv: string[]) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let resolveExit!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => { resolveExit = resolve; });
      const configs: any[] = [];
      stdin.on('data', (chunk: Buffer) => {
        configs.push(JSON.parse(chunk.toString().trim()));
        stdout.write('started\n');
      });
      stdin.on('end', () => resolveExit({ code: 0, signal: null }));
      const proc = {
        child: { stdin, stdout, stderr, pid: 123, kill: vi.fn(() => resolveExit({ code: null, signal: 'SIGKILL' })) },
        pid: 123, exited, stop: vi.fn(async () => { resolveExit({ code: null, signal: 'SIGKILL' }); }),
      };
      spawns.push({ argv, configs, exited: () => resolveExit({ code: 0, signal: null }) });
      return proc;
    });
    const vm = { ensure: vi.fn(async () => {}), exec, spawn } as unknown as VmHost;
    const vmUse = { async acquire(_u: unknown, o: { start: boolean }) { if (o.start) await vm.ensure(); return { release() {} }; } };
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(vmGateways(vm, vmUse), () => cfg);
    const parent = await network.ensure('ns1');
    const lease = await network.attachBrowser({
      key, namespaceId: 'ns1', netns: netnsFor(), parentNetns: parent.netns, allowDirect: false,
    });
    expect(lease.verified).toBe(true);
    expect(spawns).toHaveLength(2);
    expect(spawns[0].argv.at(-1)).toBe(parent.netns);
    expect(spawns[1].argv.at(-1)).toBe(netnsFor());
    expect(spawns[1].configs[0]).toMatchObject({
      mode: 'rule', rules: ['MATCH,ONLY'],
      proxies: [expect.objectContaining({ server: '203.0.113.1080', port: 1080, name: 'ONLY' })],
    });
    const verifyCall = calls.find(argv => argv[0] === 'nsenter' && argv.includes('sh'));
    expect(verifyCall).toEqual(expect.arrayContaining(['--net=' + netnsFor(), 'sh', '-eu', '-c']));
    expect(verifyCall!.at(-1)).toContain('tun type tun');
    expect(verifyCall!.at(-1)).toContain('disable_ipv6');
    await lease.close();
    expect(calls.some(argv => argv[0] === 'ip' && argv[1] === 'netns' && argv[2] === 'del'
      && argv[3] === 'browser-' + key)).toBe(false);
    await network.close();
    expect(calls.some(argv => argv[0] === 'ip' && argv[1] === 'netns' && argv[2] === 'del'
      && argv[3] === 'browser-' + key)).toBe(false);
  });
});

describe('网关配置与变更范围', () => {
  it('changedSpaces 只在 Namespace 的节点或其代理定义变化时返回', () => {
    const before = config([{ id: 'ns1', nodeId: 'n1' }, { id: 'ns2', nodeId: 'n2' }, { id: 'ns3', nodeId: null }]);
    expect(changedSpaces(before, structuredClone(before)).size).toBe(0);
    const renamed = structuredClone(before);
    renamed.namespaces[0].name = '改名';
    expect(changedSpaces(before, renamed).size).toBe(0);
    const switched = structuredClone(before);
    switched.namespaces[0].nodeId = 'n2';
    expect([...changedSpaces(before, switched)]).toEqual(['ns1']);
    const proxyChanged = structuredClone(before);
    proxyChanged.nodes[1].proxy.password = 'changed';
    expect([...changedSpaces(before, proxyChanged)]).toEqual(['ns2']);
    const addedNode = structuredClone(before);
    addedNode.nodes.push(node('n3'));
    expect(changedSpaces(before, addedNode).size).toBe(0);
  });

  it('gatewayConfig 为 REALITY 节点补上 MLKEM 和指纹，已写明的不覆盖', () => {
    const base = { type: 'vless', server: '203.0.113.1', port: 443, uuid: 'u', tls: true };
    expect(gatewayConfig({ ...base, 'reality-opts': { 'public-key': 'pk' } }).proxies[0]).toMatchObject({
      'client-fingerprint': 'chrome', 'reality-opts': { 'public-key': 'pk', 'support-x25519mlkem768': true },
    });
    expect(gatewayConfig({
      ...base, 'client-fingerprint': 'firefox', 'reality-opts': { 'public-key': 'pk', 'support-x25519mlkem768': false },
    }).proxies[0]).toMatchObject({
      'client-fingerprint': 'firefox', 'reality-opts': { 'support-x25519mlkem768': false },
    });
    expect(gatewayConfig(base).proxies[0]).not.toHaveProperty('client-fingerprint');
  });

  it('直连配置没有代理节点，先拒绝本机和元数据地址，并按真实地址判断', () => {
    const cfg = directConfig();
    expect(cfg.proxies).toEqual([]);
    expect(cfg.rules.at(-1)).toBe('MATCH,DIRECT');
    for (const cidr of ['127.0.0.0/8', '0.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4']) {
      expect(cfg.rules.slice(0, -1)).toContain(`IP-CIDR,${cidr},REJECT`);
    }
    // 假地址模式下域名会在拨号时再解析一次，能绕过上面的规则。
    expect(cfg.dns['enhanced-mode']).toBe('normal');
    expect(cfg.dns.nameserver).toEqual(['system']);
    expect(JSON.stringify(gatewayConfig({ type: 'socks5', server: '203.0.113.1', port: 1 }))).not.toContain('DIRECT');
  });

  it('gatewayConfig 固定 mihomo 参数并只带一个代理出站', () => {
    const proxy = {
      type: 'socks5', server: '203.0.113.1', port: 1080, username: 'u', password: 'secret-password',
      name: '上游名', 'dialer-proxy': 'x', rules: ['MATCH,DIRECT'],
    };
    const cfg = gatewayConfig(proxy);
    expect(cfg).toMatchObject({
      mode: 'rule', 'log-level': 'silent', ipv6: false, 'allow-lan': false,
      'find-process-mode': 'off', 'geo-auto-update': false,
      tun: {
        enable: true, device: 'tun0', stack: 'gvisor', mtu: 1500,
        'auto-route': false, 'auto-redirect': false, 'auto-detect-interface': false,
        'dns-hijack': ['any:53', 'tcp://any:53'],
      },
      dns: {
        enable: true, ipv6: false, 'enhanced-mode': 'fake-ip', 'use-hosts': false,
        'use-system-hosts': false, nameserver: ['https://1.1.1.1/dns-query#ONLY'],
        'proxy-server-nameserver': ['system'],
      },
      rules: ['MATCH,ONLY'],
    });
    expect(cfg.proxies).toEqual([{
      type: 'socks5', server: '203.0.113.1', port: 1080, username: 'u', password: 'secret-password', name: 'ONLY',
    }]);
    expect(JSON.stringify(cfg)).not.toContain('dialer-proxy');
    expect(JSON.stringify(cfg)).not.toContain('上游名');
    expect(GATEWAY).toContain('v1.19.35');
    expect(GATEWAY).toContain('CLONE_NEWNET');
    expect(GATEWAY).toContain('disable_ipv6');
    expect(GATEWAY).toContain('/dev/net/tun');
    expect(GATEWAY).toContain('file-descriptor');
    expect(GATEWAY).toContain('CLASH_CONFIG_STRING');
    expect(GATEWAY).toContain('65534');
    expect(GATEWAY).toContain('prctl');
  });
});

describe('网关停止', () => {
  it('停止超时会终止子进程并等待回收后再报错', async () => {
    const events: string[] = [];
    let resolveExit!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => { resolveExit = resolve; });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdin.on('data', () => stdout.write('started\n'));
    const child = { stdin, stdout, stderr, pid: 123, kill: vi.fn(() => resolveExit({ code: null, signal: 'SIGKILL' })) };
    const procStop = vi.fn(async () => {
      events.push('stop');
      await Promise.resolve();
      resolveExit({ code: null, signal: 'SIGKILL' });
      events.push('reclaimed');
    });
    const vm = {
      ensure: vi.fn(async () => {}),
      exec: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
      spawn: vi.fn(() => ({ child, pid: 123, exited, stop: procStop })),
    } as unknown as VmHost;
    const vmUse = { async acquire(_u: unknown, o: { start: boolean }) { if (o.start) await vm.ensure(); return { release() {} }; } };
    const driver = vmGateways(vm, vmUse);
    const gateway = await driver.start('/run/netns/ce-000000000000000000000000', {
      type: 'socks5', server: '203.0.113.1', port: 1080,
    });
    vi.useFakeTimers();
    try {
      const stopping = gateway.stop().then(
        () => { events.push('resolved'); return undefined; },
        (error: unknown) => { events.push('rejected'); return error; },
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const error = await stopping;
      expect(error).toBeInstanceOf(EngineFault);
      expect((error as EngineFault).code).toBe('EGRESS_BLOCKED');
      expect(procStop).toHaveBeenCalledWith({ graceMs: 500 });
      expect(events).toEqual(['stop', 'reclaimed', 'rejected']);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('主动停止复位与故障复位', () => {
  it('reset(idle) 回到待用、作废旧 netns/网关/浏览器租约，下次 ensure 重建并重新核验', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }, { id: 'ns2', nodeId: null }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    const changes: Array<[string, string]> = [];
    network.onState((id, state) => changes.push([id, state]));

    const first = await network.ensure('ns1');
    expect(network.state('ns1')).toBe('ok');
    const browserNetns = '/run/netns/browser-b1';
    const oldLease = await network.attachBrowser({
      key: 'b1', namespaceId: 'ns1', netns: browserNetns, parentNetns: first.netns, allowDirect: false,
    });
    expect(oldLease.verified).toBe(true);

    // 主动停止：回到 idle（无节点的 ns2 仍为 blocked），旧 netns 与旧浏览器租约立即作废
    network.reset('idle');
    expect(network.state('ns1')).toBe('idle');
    expect(network.state('ns2')).toBe('blocked');
    expect(changes.at(-1)).toEqual(['ns1', 'idle']);

    // idle 状态下不能复用旧 parentNetns 挂载浏览器
    await expect(network.attachBrowser({
      key: 'b1', namespaceId: 'ns1', netns: browserNetns, parentNetns: first.netns, allowDirect: false,
    })).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });

    // 再次 ensure 必须新建 netns 和网关并重新核验
    const second = await network.ensure('ns1');
    expect(second.netns).not.toBe(first.netns);
    expect(network.state('ns1')).toBe('ok');
    // 旧 parentNetns 仍不可用于浏览器挂载
    await expect(network.attachBrowser({
      key: 'b1', namespaceId: 'ns1', netns: browserNetns, parentNetns: first.netns, allowDirect: false,
    })).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    // 新 parentNetns 可重新挂载，旧 lease.close() 不影响新租约
    const newLease = await network.attachBrowser({
      key: 'b1', namespaceId: 'ns1', netns: browserNetns, parentNetns: second.netns, allowDirect: false,
    });
    await oldLease.close();
    expect(fake.gateways.at(-1)!.stopped).toBe(false);
    await newLease.close();

    // 主动停止后再启动若核验失败，仍阻断并标为 fault
    network.reset('idle');
    expect(network.state('ns1')).toBe('idle');
    fake.setVerify(async () => { throw new Error('verify failed'); });
    await expect(network.ensure('ns1')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(network.state('ns1')).toBe('fault');

    await network.close();
  });

  it('reset() 默认按故障处理，标为 fault', async () => {
    const fake = fakeDriver();
    const cfg = config([{ id: 'ns1', nodeId: 'n1' }]);
    const network = new NamespaceNetworks(fake.driver, () => cfg);
    await network.ensure('ns1');
    network.reset();
    expect(network.state('ns1')).toBe('fault');
    await network.close();
  });
});
