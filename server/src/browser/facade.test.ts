import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountRef, BrowserTabOwner, TopologyImpact } from '@cosyee/shared';
import {
  EngineFault, fault, type AccountGate, type BrowserProfileLookup, type EngineSessionLookup,
} from '../engine/contract.js';
import { TopologyService } from '../egress/topology.js';
import {
  BROWSER_CAPABILITY_IDS, BrowserFacade, LOCAL_BROWSER_CAPABILITIES, VM_BROWSER_CAPABILITIES,
  VM_UNSUPPORTED_CAPABILITIES, mapBrowserError,
  type LocalBrowserBackend, type OpenedBrowserSession, type VmBrowserBackend,
} from './facade.js';
import type { BrowserSession as LocalBrowserSession } from './manager.js';
import { VmBrowserManager } from './vm/manager.js';
import type { BrowserSession as VmBrowserSession } from './vm/session.js';
import {
  FakeEgress, FakeNetwork, FakeSandboxHost, FakeVmHost, JPEG, createGuestLink, deferred, sessionActor,
  userActor,
  type SimGuest, type SimGuestOptions,
} from './vm/fakes.js';

const VM_PROFILE = 'cc33dd44';
const VM_ONLY = 'ee55ff66';
const LOCAL_SECOND = 'aa11bb22';
const NS = 'ns-1';
const NS2 = 'ns-2';

interface FakeLocalRow {
  id: string;
  name: string;
  running: boolean;
  tabs: unknown[];
}

class FakeLocal implements LocalBrowserBackend {
  readonly sessionCalls: string[] = [];
  readonly stopCalls: string[] = [];
  readonly fakeSession: LocalBrowserSession;
  stopError: unknown;

  constructor(readonly rows: FakeLocalRow[]) {
    this.fakeSession = {
      profileId: 'local-fake-session',
    } as unknown as LocalBrowserSession;
  }

  allTabs(): readonly FakeLocalRow[] {
    return this.rows;
  }

  async stopProfile(id: string): Promise<void> {
    this.stopCalls.push(id);
    if (this.stopError !== undefined) throw this.stopError;
  }

  session(id = 'default'): LocalBrowserSession {
    this.sessionCalls.push(id);
    return this.fakeSession;
  }
}

function defaultLocalRows(): FakeLocalRow[] {
  return [
    { id: 'default', name: '默认', running: true, tabs: [{}, {}] },
    { id: LOCAL_SECOND, name: '本机', running: false, tabs: [] },
    { id: VM_PROFILE, name: '工作（本机旧名）', running: false, tabs: [] },
  ];
}

function defaultVmProfiles() {
  return [
    { profileId: 'default', label: '默认' },
    { profileId: LOCAL_SECOND, label: '本机' },
    { profileId: VM_PROFILE, label: '工作' },
    { profileId: VM_ONLY, label: '仅虚拟机' },
  ];
}

interface HarnessOptions {
  localRows?: FakeLocalRow[];
  vmProfiles?: { profileId: string; label: string }[];
  guest?: SimGuestOptions | ((index: number) => SimGuestOptions);
  bindVmProfile?: boolean;
  bindVmOnly?: boolean;
}

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* 清理失败不覆盖测试断言 */ }
  }
});

function makeHarness(options: HarnessOptions = {}) {
  const local = new FakeLocal(options.localRows ?? defaultLocalRows());
  const vmHost = new FakeVmHost();
  const network = new FakeNetwork();
  const egress = new FakeEgress();
  const sandbox = new FakeSandboxHost();
  const manageProfiles = options.vmProfiles ?? defaultVmProfiles();
  const sims: SimGuest[] = [];
  const onFailure = vi.fn();
  sandbox.linkImpl = () => {
    const extra = typeof options.guest === 'function' ? options.guest(sims.length) : options.guest;
    const sim = createGuestLink({ pages: [{ targetId: 'tab-a' }], ...extra });
    sims.push(sim);
    return sim.link;
  };
  if (options.bindVmProfile !== false) egress.set(VM_PROFILE, NS);
  if (options.bindVmOnly !== false) egress.set(VM_ONLY, NS);
  const scheduleIdle = vi.fn(() => () => {});
  const authorize = vi.fn(() => true);
  const manager = new VmBrowserManager({
    profiles: () => manageProfiles,
    vm: vmHost,
    vmUse: { async acquire(_use, opts) { if (opts.start) await vmHost.ensure({ signal: opts.signal }); return { release() {} }; } },
    network,
    sandbox,
    egress,
    authorize,
    scheduleIdle,
    onFailure,
  });
  const facade = new BrowserFacade({ local, vm: manager, egress });
  cleanups.push(async () => {
    facade.dispose();
    await manager.dispose();
  });
  return {
    facade, local, manager, vmHost, network, egress, sandbox, sims,
    profiles: manageProfiles, onFailure, scheduleIdle, authorize,
  };
}

function expectVm(opened: OpenedBrowserSession) {
  expect(opened.backend).toBe('vm');
  if (opened.backend !== 'vm') throw new Error('预期走 VM 后端');
  return opened;
}

interface ControlledOpen {
  profileId: string;
  actor: BrowserTabOwner;
  gate: ReturnType<typeof deferred<VmBrowserSession>>;
}

/** 可手动控制每次 open 何时返回的 VM 后端，用于复现 open 挂起期间的改绑时序。 */
class ControlledVm implements VmBrowserBackend {
  readonly stopCalls: string[] = [];
  readonly openCalls: ControlledOpen[] = [];

  async list() { return []; }
  async byProfiles() { return []; }

  async stop(profileId: string): Promise<void> {
    this.stopCalls.push(profileId);
  }

  onChange(_cb: () => void): () => void {
    return () => {};
  }

  open(profileId: string, actor: BrowserTabOwner): Promise<VmBrowserSession> {
    const gate = deferred<VmBrowserSession>();
    this.openCalls.push({ profileId, actor, gate });
    return gate.promise;
  }
}

function fakeVmSession(): { session: VmBrowserSession; release: ReturnType<typeof vi.fn> } {
  const release = vi.fn();
  const session = { release } as unknown as VmBrowserSession;
  return { session, release };
}

function makeControlledHarness() {
  const local = new FakeLocal(defaultLocalRows());
  const vm = new ControlledVm();
  const egress = new FakeEgress();
  egress.set(VM_PROFILE, NS);
  const facade = new BrowserFacade({ local, vm, egress });
  cleanups.push(() => facade.dispose());

  async function startOpen(actor = userActor()) {
    const index = vm.openCalls.length;
    const opening = facade.open(VM_PROFILE, actor);
    await until(() => vm.openCalls.length === index + 1);
    const { gate } = vm.openCalls[index]!;
    return {
      gate, opening,
      async returnStale() {
        gate.resolve(fakeVmSession().session);
        await expect(opening).rejects.toMatchObject({ code: 'EGRESS_BLOCKED', error: { retryable: true } });
      },
      async fail() {
        const error = fault('ENGINE_UNAVAILABLE', 'VM 启动失败');
        gate.reject(error);
        await expect(opening).rejects.toBe(error);
      },
    };
  }
  return { facade, local, vm, egress, startOpen };
}

async function until(check: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

describe('BrowserFacade 身份分流与不回退', () => {
  it('未绑定身份只走本机 BrowserManager，不调用 VM', async () => {
    const h = makeHarness();
    const actor = userActor();
    const opened = await h.facade.open('default', actor);
    expect(opened.backend).toBe('local');
    expect(opened.namespaceId).toBeNull();
    expect(opened.session).toBe(h.local.fakeSession);
    expect(h.local.sessionCalls).toEqual(['default']);
    expect(h.vmHost.ensureCalls).toBe(0);
    expect(h.sandbox.openCalls).toEqual([]);

    h.facade.release(actor);
    expect(h.local.sessionCalls).toEqual(['default']);
  });

  it('绑定身份只走 VM 会话，不调用本机会话', async () => {
    const h = makeHarness();
    const opened = expectVm(await h.facade.open(VM_PROFILE, sessionActor()));
    expect(opened.namespaceId).toBe(NS);
    expect(opened.session.count).toBe(1);
    expect(h.local.sessionCalls).toEqual([]);
    expect(h.local.stopCalls).toEqual([]);
    expect(h.sandbox.openCalls).toHaveLength(1);
    expect(h.network.ensureCalls).toEqual([NS]);
    expect(opened.session.list(userActor()).tabs.map(t => t.targetId)).toEqual(['tab-a']);
  });

  it('出口阻断时报 EGRESS_BLOCKED，不调用本机也不 stop 本机', async () => {
    const h = makeHarness();
    h.egress.setInfo(VM_PROFILE, { state: 'blocked' });
    const error = await h.facade.open(VM_PROFILE, userActor()).catch(e => e);
    expect(error).toBeInstanceOf(EngineFault);
    expect((error as EngineFault).code).toBe('EGRESS_BLOCKED');
    expect(h.local.sessionCalls).toEqual([]);
    expect(h.local.stopCalls).toEqual([]);
    expect(h.vmHost.ensureCalls).toBe(0);
  });

  it('VM 启动错误原样传播，不吞掉也不回退本机', async () => {
    const h = makeHarness();
    const internal = fault('ENGINE_UNAVAILABLE', '虚拟机内部错误 secret-detail-123');
    h.vmHost.ensureImpl = async () => { throw internal; };
    const error = await h.facade.open(VM_PROFILE, userActor()).catch(e => e);
    expect(error).toBe(internal);
    expect((error as EngineFault).code).toBe('ENGINE_UNAVAILABLE');
    expect(h.local.sessionCalls).toEqual([]);
    expect(h.local.stopCalls).toEqual([]);
    expect(h.sandbox.openCalls).toEqual([]);
  });

  it('本机身份改绑 Namespace 后先停本机再走 VM，不静默串后端', async () => {
    const h = makeHarness();
    const actor = userActor();
    const first = await h.facade.open(LOCAL_SECOND, actor);
    expect(first.backend).toBe('local');
    expect(h.local.sessionCalls).toEqual([LOCAL_SECOND]);

    h.egress.set(LOCAL_SECOND, NS);
    const second = await h.facade.open(LOCAL_SECOND, actor);
    expect(second.backend).toBe('vm');
    if (second.backend === 'vm') expect(second.namespaceId).toBe(NS);
    expect(h.local.stopCalls).toEqual([LOCAL_SECOND]);
    expect(h.local.sessionCalls).toEqual([LOCAL_SECOND]);
    expect(h.network.ensureCalls).toEqual([NS]);
  });

  it('改绑时旧后端关闭失败会拒绝打开，修复后重试才切到 VM', async () => {
    const h = makeHarness();
    const actor = userActor();
    await h.facade.open(LOCAL_SECOND, actor);

    h.local.stopError = new Error('本机清理内部错误 secret-close');
    h.egress.set(LOCAL_SECOND, NS);
    const blocked = await h.facade.open(LOCAL_SECOND, actor).catch(e => e);
    expect(blocked).toBeInstanceOf(EngineFault);
    expect((blocked as EngineFault).code).toBe('EGRESS_BLOCKED');
    expect((blocked as EngineFault).message).not.toContain('secret-close');
    expect(h.local.stopCalls.length).toBeGreaterThanOrEqual(1);
    expect(h.vmHost.ensureCalls).toBe(0);
    expect(h.sandbox.openCalls).toEqual([]);

    h.local.stopError = undefined;
    const opened = await h.facade.open(LOCAL_SECOND, actor);
    expect(opened.backend).toBe('vm');
    expect(h.local.stopCalls.length).toBeGreaterThanOrEqual(2);
    expect(h.network.ensureCalls).toEqual([NS]);
  });

  it('vm.open 挂起期间改绑，返回过期会话时关闭并抛 EGRESS_BLOCKED', async () => {
    const { facade, local, vm, egress, startOpen } = makeControlledHarness();
    const actor = userActor();
    const { session, release } = fakeVmSession();

    const { opening, gate } = await startOpen(actor);
    egress.set(VM_PROFILE, NS2);
    gate.resolve(session);
    const error = await opening.catch(e => e);
    expect(error).toBeInstanceOf(EngineFault);
    expect((error as EngineFault).code).toBe('EGRESS_BLOCKED');
    expect((error as EngineFault).error.retryable).toBe(true);
    expect(vm.stopCalls).toContain(VM_PROFILE);
    facade.release(actor);
    expect(release).not.toHaveBeenCalled();
    expect(local.sessionCalls).toEqual([]);
  });

  it('vm.open 挂起期间 ABA 改绑（ns1→ns2→ns1）仍拒绝旧会话', async () => {
    const { facade, local, egress, startOpen } = makeControlledHarness();
    const actor = userActor();
    const { session, release } = fakeVmSession();

    const { opening, gate } = await startOpen(actor);
    egress.set(VM_PROFILE, NS2);
    egress.set(VM_PROFILE, NS);
    gate.resolve(session);
    const error = await opening.catch(e => e);
    expect(error).toBeInstanceOf(EngineFault);
    expect((error as EngineFault).code).toBe('EGRESS_BLOCKED');
    facade.release(actor);
    expect(release).not.toHaveBeenCalled();
    expect(local.sessionCalls).toEqual([]);
  });

  it('静默改绑由 open 返回时的 readBinding 补同步，拒绝旧会话', async () => {
    const { facade, egress, startOpen } = makeControlledHarness();
    const a = await startOpen();
    // 只改变查询结果，不触发 onChange。
    vi.spyOn(egress, 'namespaceOf').mockReturnValue(NS2);
    await a.returnStale();
    expect(facade.capabilitiesOf(VM_PROFILE).namespaceId).toBe(NS2);
  });
});

describe('BrowserFacade 合并 lookup 与拓扑注入', () => {
  it('list 合并不重复，按归属取本机或 VM 的标签与页签数', async () => {
    const h = makeHarness();
    expect(await h.facade.list()).toEqual([
      { profileId: 'default', label: '默认', tabs: 2 },
      { profileId: LOCAL_SECOND, label: '本机', tabs: 0 },
      { profileId: VM_PROFILE, label: '工作', tabs: 0 },
      { profileId: VM_ONLY, label: '仅虚拟机', tabs: 0 },
    ]);

    const opened = expectVm(await h.facade.open(VM_PROFILE, sessionActor()));
    expect(opened.session.count).toBe(1);
    expect(await h.facade.list()).toEqual([
      { profileId: 'default', label: '默认', tabs: 2 },
      { profileId: LOCAL_SECOND, label: '本机', tabs: 0 },
      { profileId: VM_PROFILE, label: '工作', tabs: 1 },
      { profileId: VM_ONLY, label: '仅虚拟机', tabs: 0 },
    ]);
  });

  it('byProfiles 只把绑定身份交给 VM，本机只报告运行中的身份', async () => {
    const h = makeHarness({
      localRows: [
        { id: 'default', name: '默认', running: true, tabs: [{}, {}] },
        { id: LOCAL_SECOND, name: '本机', running: true, tabs: [{}, {}, {}] },
        { id: VM_PROFILE, name: '工作（本机旧名）', running: true, tabs: [{}, {}, {}, {}] },
      ],
    });
    expectVm(await h.facade.open(VM_PROFILE, sessionActor()));
    const vmBy = vi.spyOn(h.manager, 'byProfiles');
    const impact: TopologyImpact['browsers'] = await h.facade.byProfiles([
      'default', VM_PROFILE, LOCAL_SECOND, VM_ONLY,
    ]);
    expect(vmBy).toHaveBeenCalledTimes(1);
    expect(vmBy).toHaveBeenCalledWith([VM_PROFILE, VM_ONLY]);
    expect(impact).toEqual([
      { profileId: 'default', label: '默认', tabs: 2, effect: 'stop' },
      { profileId: LOCAL_SECOND, label: '本机', tabs: 3, effect: 'stop' },
      { profileId: VM_PROFILE, label: '工作', tabs: 1, effect: 'stop' },
    ]);
    const vmCalls = vmBy.mock.calls.length;
    expect(await h.facade.byProfiles([LOCAL_SECOND])).toEqual([
      { profileId: LOCAL_SECOND, label: '本机', tabs: 3, effect: 'stop' },
    ]);
    expect(vmBy).toHaveBeenCalledTimes(vmCalls);
  });

  it('stop 只调用当前归属后端', async () => {
    const h = makeHarness();
    expectVm(await h.facade.open(VM_PROFILE, sessionActor()));
    const vmStop = vi.spyOn(h.manager, 'stop');

    await h.facade.stop('default');
    expect(h.local.stopCalls).toEqual(['default']);
    expect(vmStop).not.toHaveBeenCalled();

    await h.facade.stop(VM_PROFILE);
    expect(vmStop).toHaveBeenCalledWith(VM_PROFILE);
    expect(h.local.stopCalls).toEqual(['default']);
    expect(await h.manager.byProfiles([VM_PROFILE])).toEqual([]);
  });

  it('onChange 汇总 VM 与出口绑定变化，可通知与退订', async () => {
    const h = makeHarness();
    const cb = vi.fn();
    const off = h.facade.onChange(cb);
    expectVm(await h.facade.open(VM_PROFILE, sessionActor()));
    expect(cb).toHaveBeenCalled();
    cb.mockClear();

    h.egress.set(LOCAL_SECOND, NS);
    expect(cb).toHaveBeenCalledTimes(1);
    cb.mockClear();

    h.facade.notifyChanged();
    expect(cb).toHaveBeenCalledTimes(1);

    off();
    h.facade.notifyChanged();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('可直接作为 BrowserProfileLookup 注入 TopologyService 并出现在视图中', async () => {
    const h = makeHarness();
    const home = await mkdtemp(path.join(tmpdir(), 'ce-browser-facade-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    await writeFile(path.join(home, 'network-topology.json'), JSON.stringify({
      version: 0,
      namespaces: [{ id: 'ns1', name: '出口一', nodeId: null }],
      nodes: [],
      subscriptions: [],
      bindings: [{ kind: 'browser', profileId: VM_PROFILE, namespaceId: 'ns1' }],
    }));
    const gate: AccountGate = {
      async enter() { return () => {}; },
      holders() { return []; },
      async exclusive<T>(_account: AccountRef, _reason: string, fn: () => Promise<T>): Promise<T> {
        return fn();
      },
    };
    const sessions: EngineSessionLookup = { byAccounts: async () => [] };
    const lookup: BrowserProfileLookup = h.facade;
    const service = await TopologyService.open({
      machine: 'local',
      home,
      accounts: async () => [],
      sessions,
      browsers: lookup,
      gate,
      vm: h.vmHost,
      subscriptionFetch: (async () => { throw new Error('不应联网'); }) as unknown as typeof fetch,
    });
    cleanups.push(() => service.close());

    const view = await service.view();
    const browsers = view.members
      .filter(m => m.member.kind === 'browser')
      .map(m => ({
        profileId: (m.member as { kind: 'browser'; profileId: string }).profileId,
        label: m.label,
        namespaceId: m.namespaceId,
        active: m.active,
      }));
    expect(browsers).toEqual([
      { profileId: 'default', label: '默认', namespaceId: null, active: 2 },
      { profileId: LOCAL_SECOND, label: '本机', namespaceId: null, active: 0 },
      { profileId: VM_PROFILE, label: '工作', namespaceId: 'ns1', active: 0 },
      { profileId: VM_ONLY, label: '仅虚拟机', namespaceId: null, active: 0 },
    ]);
  });
});

describe('BrowserFacade 会话表、release 与绑定变化', () => {
  it('release(actor) 关闭观察者、释放页签并清空表，重复调用幂等', async () => {
    const h = makeHarness();
    const agent = sessionActor('sess-1', '会话 1');
    const user = userActor();
    const opened = expectVm(await h.facade.open(VM_PROFILE, agent));
    const session = opened.session;
    const tabId = await session.create(agent);
    const send = vi.fn();
    const watcher = await h.facade.watch(VM_PROFILE, agent, tabId, send);
    expect(session.busy).toBe(true);
    const releaseSpy = vi.spyOn(session, 'release');

    h.facade.release(agent);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith(agent);
    expect(session.busy).toBe(false);
    const tab = session.list(user).tabs.find(t => t.targetId === tabId);
    expect(tab?.owner.kind).toBe('user');
    expect(tab?.paused).toBe(false);
    await expect(watcher.receive({ type: 'ack', seq: 1 }))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    h.facade.release(agent);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(session.busy).toBe(false);
    expect(h.local.sessionCalls).toEqual([]);
    expect(h.local.stopCalls).toEqual([]);
  });

  it('release 在 vm.open 期间取消同一 actor 的登记，旧会话单独 stop', async () => {
    const { facade, vm, startOpen } = makeControlledHarness();
    const actor = sessionActor();
    const a = await startOpen(actor);
    facade.release({ ...actor, label: '改名后' });
    const stale = fakeVmSession();
    a.gate.resolve(stale.session);
    await expect(a.opening).rejects.toMatchObject({ code: 'SESSION_CLOSED', error: { retryable: false } });
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
    facade.release(actor);
    expect(stale.release).not.toHaveBeenCalled();
    expect(facade['sessions'].size).toBe(0);
    expect(facade['openTokens'].size).toBe(0);
    expect(facade['openingActors'].size).toBe(0);
  });

  it('release 后同一 actor 可以重开，旧代次迟到不会覆盖或停止新会话', async () => {
    const { facade, vm, startOpen } = makeControlledHarness();
    const actor = sessionActor();
    const a = await startOpen(actor);
    facade.release(actor);
    const b = await startOpen(actor);
    const fresh = fakeVmSession();
    b.gate.resolve(fresh.session);
    expect(expectVm(await b.opening).session).toBe(fresh.session);
    a.gate.resolve(fakeVmSession().session);
    await expect(a.opening).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(vm.stopCalls).toEqual([]);
    expect(fresh.release).not.toHaveBeenCalled();
    facade.release(actor);
    expect(fresh.release).toHaveBeenCalledTimes(1);
  });

  it('release 只取消对应 actor，保护同一身份较早发起的其他 actor 的 open', async () => {
    const { facade, vm, startOpen } = makeControlledHarness();
    const a = await startOpen(userActor());
    const actor = sessionActor();
    const b = await startOpen(actor);
    facade.release(actor);
    b.gate.resolve(fakeVmSession().session);
    await expect(b.opening).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(vm.stopCalls).toEqual([]);
    a.gate.resolve(fakeVmSession().session);
    expectVm(await a.opening);
    expect(facade['pendingVmStops'].size).toBe(0);
    expect(vm.stopCalls).toEqual([]);
  });

  it('等待绑定时 release 也能取消 open 和 watch，不启动 VM', async () => {
    const { facade, vmHost } = makeHarness();
    const actor = sessionActor();
    const opening = facade.open(VM_PROFILE, actor);
    const watching = facade.watch(VM_PROFILE, actor, 'tab-a', vi.fn());
    facade.release(actor);
    await expect(opening).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    await expect(watching).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(vmHost.ensureCalls).toBe(0);
  });

  it('watch 等待 open 返回期间表项被释放，不重新登记也不创建底层 watcher', async () => {
    const { facade, vm } = makeControlledHarness();
    const actor = sessionActor();
    const watching = facade.watch(VM_PROFILE, actor, 'tab-a', vi.fn());
    await until(() => vm.openCalls.length === 1);
    const { session, release } = fakeVmSession();
    const watch = vi.fn();
    vm.openCalls[0]!.gate.resolve(Object.assign(session, { watch }));
    // 让 vm.open 的续体先登记，再在 watch 的续体读取表项前释放。
    await Promise.resolve();
    facade.release(actor);
    await expect(watching).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(watch).not.toHaveBeenCalled();
    expect(facade['sessions'].size).toBe(0);
  });

  it('dispose 后 open 在读绑定前就拒绝，两个后端都不启动', async () => {
    const { facade, local, egress, vmHost } = makeHarness();
    facade.dispose();
    const lookup = vi.spyOn(egress, 'namespaceOf');
    for (const id of ['default', VM_PROFILE]) {
      await expect(facade.open(id, userActor())).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(local.sessionCalls).toEqual([]);
    expect(vmHost.ensureCalls).toBe(0);
  });

  it('等待绑定时 dispose 也能取消 open，不返回本机会话也不启动 VM', async () => {
    const { facade, local, vmHost } = makeHarness();
    const actor = sessionActor();
    const localOpening = facade.open('default', actor);
    const vmOpening = facade.open(VM_PROFILE, actor);
    facade.dispose();
    for (const opening of [localOpening, vmOpening]) {
      await expect(opening).rejects.toMatchObject({
        code: 'SESSION_CLOSED', error: { retryable: false },
      });
    }
    expect(local.sessionCalls).toEqual([]);
    expect(vmHost.ensureCalls).toBe(0);
  });

  it.each([false, true])('vm.open 期间 dispose，迟到成功不登记也不 stop（版本已递增 %s）', async bumped => {
    const { facade, vm, egress, startOpen } = makeControlledHarness();
    if (bumped) {
      facade.backendOf(VM_PROFILE);
      egress.set(VM_PROFILE, NS2);
    }
    const a = await startOpen();
    const stops = [...vm.stopCalls];
    expect(stops).toEqual(bumped ? [VM_PROFILE] : []);
    facade.dispose();
    const late = fakeVmSession();
    a.gate.resolve(late.session);
    const result = await a.opening.catch(error => error);
    expect(vm.stopCalls).toEqual(stops);
    expect(late.release).not.toHaveBeenCalled();
    expect(facade['sessions'].size).toBe(0);
    expect(facade['bindings'].size).toBe(0);
    expect(result).toMatchObject({ code: 'SESSION_CLOSED', error: { retryable: false } });
  });

  it('dispose 清空待补停标记，迟到的失败和成功都不能再 stop', async () => {
    const { facade, vm, egress, startOpen } = makeControlledHarness();
    const a = await startOpen();
    egress.set(VM_PROFILE, NS2);
    const b = await startOpen();
    const c = await startOpen();
    await a.returnStale();
    expect(facade['pendingVmStops'].has(VM_PROFILE)).toBe(true);
    facade.dispose();
    expect(facade['pendingVmStops'].size).toBe(0);
    expect(facade['openTokens'].size).toBe(0);
    expect(facade['openingActors'].size).toBe(0);
    await b.fail();
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
    c.gate.resolve(fakeVmSession().session);
    const result = await c.opening.catch(error => error);
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
    expect(result).toMatchObject({ code: 'SESSION_CLOSED' });
    expect(facade['pendingVmStops'].size).toBe(0);
  });

  it('VM 改回未绑定：同步关闭观察者，等待旧 VM 停止后打开本机，不回退旧 VM', async () => {
    const h = makeHarness();
    const agent = sessionActor('sess-2', '会话 2');
    const opened = expectVm(await h.facade.open(VM_PROFILE, agent));
    const oldSession = opened.session;
    const tabId = await oldSession.create(agent);
    const watcher = await h.facade.watch(VM_PROFILE, agent, tabId, vi.fn());

    h.egress.set(VM_PROFILE, null);
    await expect(watcher.receive({ type: 'ack', seq: 1 }))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    const next = await h.facade.open(VM_PROFILE, userActor());
    expect(next.backend).toBe('local');
    expect(next.session).toBe(h.local.fakeSession);
    expect(h.local.sessionCalls).toEqual([VM_PROFILE]);
    expect(h.local.stopCalls).toEqual([]);
    expect(await h.manager.byProfiles([VM_PROFILE])).toEqual([]);
    expect(() => oldSession.list(userActor())).toThrowError();
    expect(h.sims[0]?.stopCalls).toBeGreaterThanOrEqual(1);
  });

  it('Namespace 变化关闭旧 VM 会话与观察者，再在新 Namespace 打开新会话', async () => {
    const h = makeHarness();
    const agent = sessionActor('sess-3', '会话 3');
    const opened = expectVm(await h.facade.open(VM_PROFILE, agent));
    const oldSession = opened.session;
    const tabId = await oldSession.create(agent);
    const watcher = await h.facade.watch(VM_PROFILE, agent, tabId, vi.fn());

    h.egress.set(VM_PROFILE, NS2);
    await expect(watcher.receive({ type: 'ack', seq: 1 }))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    const reopened = expectVm(await h.facade.open(VM_PROFILE, userActor()));
    expect(reopened.namespaceId).toBe(NS2);
    expect(reopened.session).not.toBe(oldSession);
    expect(h.network.ensureCalls).toEqual([NS, NS2]);
    expect(h.sims).toHaveLength(2);
    expect(h.sims[0]?.stopCalls).toBeGreaterThanOrEqual(1);
    expect(() => oldSession.list(userActor())).toThrowError();
    expect(reopened.session.list(userActor()).tabs.map(t => t.targetId)).toEqual(['tab-a']);
  });

  it('旧 open 晚到时不误停新会话，只丢弃自己的句柄', async () => {
    const { facade, vm, egress, startOpen } = makeControlledHarness();
    const actorA = sessionActor('sess-a', '会话 A');
    const actorB = sessionActor('sess-b', '会话 B');
    const stale = fakeVmSession();
    const fresh = fakeVmSession();

    const a = await startOpen(actorA);
    egress.set(VM_PROFILE, NS2);

    const b = await startOpen(actorB);
    b.gate.resolve(fresh.session);
    const openedB = expectVm(await b.opening);
    expect(openedB.namespaceId).toBe(NS2);
    expect(openedB.session).toBe(fresh.session);
    expect(vm.stopCalls).toEqual([VM_PROFILE]);

    a.gate.resolve(stale.session);
    const error = await a.opening.catch(e => e);
    expect(error).toBeInstanceOf(EngineFault);
    expect((error as EngineFault).code).toBe('EGRESS_BLOCKED');
    // 过期 A 的收尾不能 profile 级 stop，否则会把 B 的新会话一起停掉。
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
    expect(stale.release).not.toHaveBeenCalled();

    facade.release(actorB);
    expect(fresh.release).toHaveBeenCalledTimes(1);
    expect(fresh.release).toHaveBeenCalledWith(actorB);
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
  });

  it('无更新 open 或登记会话时，过期 open 返回后必须单独 stop', async () => {
    const { vm, egress, startOpen } = makeControlledHarness();
    const a = await startOpen();
    egress.set(VM_PROFILE, NS2);
    await until(() => vm.stopCalls.length === 1); // 改绑时的 stop 不能算作 A 返回后的清理。
    await a.returnStale();
    expect(vm.stopCalls).toEqual([VM_PROFILE, VM_PROFILE]);
  });

  it('较新的 B 先失败，A 晚到时不受失败令牌阻挡', async () => {
    const { vm, egress, startOpen } = makeControlledHarness();
    const a = await startOpen();
    egress.set(VM_PROFILE, NS2);
    const b = await startOpen();
    await b.fail();
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
    await a.returnStale();
    expect(vm.stopCalls).toEqual([VM_PROFILE, VM_PROFILE]);
  });

  it('过期 open 按序号从大到小返回，C、B 各 stop 一次，A 不误停已登记的新会话', async () => {
    const { facade, vm, egress, startOpen } = makeControlledHarness();
    const a = await startOpen();
    const b = await startOpen();
    const c = await startOpen();
    egress.set(VM_PROFILE, NS2);
    await until(() => vm.stopCalls.length === 1); // 改绑先停一次。
    await c.returnStale();
    expect(vm.stopCalls).toEqual([VM_PROFILE, VM_PROFILE]);
    await b.returnStale();
    expect(vm.stopCalls).toEqual([VM_PROFILE, VM_PROFILE, VM_PROFILE]);
    expect(facade['pendingVmStops'].size).toBe(0);
    expect(facade['sessions'].size).toBe(0);

    // 最早发起的 A 在新会话登记后才返回，此时没有其他在途 open 能阻止 stop。
    const fresh = fakeVmSession();
    const current = await startOpen();
    current.gate.resolve(fresh.session);
    expect(expectVm(await current.opening).session).toBe(fresh.session);
    await a.returnStale();
    expect(vm.stopCalls).toEqual([VM_PROFILE, VM_PROFILE, VM_PROFILE]);
    expect(facade['openTokens'].size).toBe(0);
    expect(facade['pendingVmStops'].size).toBe(0);
    expect(fresh.release).not.toHaveBeenCalled();
  });

  it.each(['B', 'B→C', 'C→B'])('A 先返回，较新的 open 按 %s 失败后只补一次 stop', async order => {
    const { vm, egress, startOpen } = makeControlledHarness();
    const a = await startOpen();
    egress.set(VM_PROFILE, NS2);
    const newer = [await startOpen()]; // B
    if (order !== 'B') newer.push(await startOpen()); // C
    if (order === 'C→B') newer.reverse();
    await a.returnStale();
    for (const request of newer) {
      expect(vm.stopCalls).toEqual([VM_PROFILE]); // 只要还有更新的 open 在途就不能补停。
      await request.fail();
    }
    expect(vm.stopCalls).toEqual([VM_PROFILE, VM_PROFILE]);
    const next = await startOpen();
    await next.fail(); // 后续无关的失败不能再次触发补停。
    expect(vm.stopCalls).toEqual([VM_PROFILE, VM_PROFILE]);
  });

  it('C 先失败，A 返回时仍保护在途的 B，补停报错也保留 B 的原始错误', async () => {
    const { vm, egress, startOpen } = makeControlledHarness();
    const a = await startOpen();
    egress.set(VM_PROFILE, NS2);
    const b = await startOpen();
    const c = await startOpen();
    await c.fail();
    await a.returnStale();
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
    const stop = vi.spyOn(vm, 'stop').mockRejectedValueOnce(new Error('补停失败'));
    await b.fail();
    expect(stop.mock.calls).toEqual([[VM_PROFILE]]);
    const next = await startOpen();
    await next.fail();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('A 先返回，C 失败时保护仍在途的 B，B 登记成功后清除待补 stop', async () => {
    const { facade, vm, egress, startOpen } = makeControlledHarness();
    const a = await startOpen();
    egress.set(VM_PROFILE, NS2);
    const actor = sessionActor('sess-b', '会话 B');
    const b = await startOpen(actor);
    const c = await startOpen();
    await a.returnStale();
    await c.fail();
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
    const fresh = fakeVmSession();
    b.gate.resolve(fresh.session);
    expect(expectVm(await b.opening).session).toBe(fresh.session);
    facade.release(actor);
    expect(fresh.release).toHaveBeenCalledTimes(1);
    const next = await startOpen();
    await next.fail();
    expect(vm.stopCalls).toEqual([VM_PROFILE]);
  });

  it('连接级释放只关本连接的 watcher，其他连接的 watcher 和页签不受影响；release(actor) 行为不变', async () => {
    const h = makeHarness();
    const actor = sessionActor('sess-conn', '连接会话');
    const user = userActor();
    const opened = expectVm(await h.facade.open(VM_PROFILE, actor));
    const session = opened.session;
    const tab1 = await session.create(actor);
    const tab2 = await session.create(actor);
    const watcher1 = await h.facade.watch(VM_PROFILE, actor, tab1, vi.fn());
    const watcher2 = await h.facade.watch(VM_PROFILE, actor, tab2, vi.fn());

    h.facade.releaseWatcher(watcher1);
    h.facade.releaseWatcher(watcher1);
    await expect(watcher1.receive({ type: 'ack', seq: 1 }))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(watcher2.receive({ type: 'ack', seq: 1 })).resolves.toBeUndefined();
    const owned = session.list(actor).tabs;
    expect(owned.map(t => t.targetId).sort()).toEqual([tab1, tab2].sort());
    for (const tab of owned) {
      expect(tab.owner).toMatchObject({ kind: 'session', caller: 'sess-conn' });
      expect(tab.paused).toBe(false);
    }

    watcher2.close();
    await expect(watcher2.receive({ type: 'ack', seq: 1 }))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(session.list(actor).tabs.map(t => t.targetId).sort()).toEqual([tab1, tab2].sort());

    const before = session.list(user).tabs;
    h.facade.release(actor);
    const released = session.list(user).tabs;
    expect(released.map(tab => [tab.targetId, tab.paused])).toEqual(before.map(tab => [tab.targetId, tab.paused]));
    for (const tab of released) {
      expect(tab.owner.kind).toBe('user');
    }
    expect(session.busy).toBe(false);
    expect(h.local.sessionCalls).toEqual([]);
    expect(h.local.stopCalls).toEqual([]);
  });
});

describe('BrowserFacade 错误映射', () => {
  const cases: [string, number][] = [
    ['INVALID_ARGUMENT', 400],
    ['AUTH_REQUIRED', 403],
    ['EGRESS_BLOCKED', 403],
    ['SESSION_NOT_FOUND', 404],
    ['ACCOUNT_NOT_FOUND', 404],
    ['CONFLICT', 409],
    ['SESSION_CLOSED', 409],
    ['ACCOUNT_UNAVAILABLE', 409],
    ['UNSUPPORTED', 422],
    ['MODEL_UNAVAILABLE', 422],
    ['QUOTA_EXCEEDED', 429],
    ['RATE_LIMITED', 429],
    ['TRANSPORT_LOST', 503],
    ['ENGINE_UNAVAILABLE', 503],
    ['TIMEOUT', 504],
    ['INTERNAL', 500],
  ];

  it.each(cases)('%s → HTTP %i，使用固定安全文案且不泄露内部文本', (code, status) => {
    const secret = 'secret-token-' + code + '-xyz';
    const original = fault(code as never, `内部细节 ${secret}`, {
      detail: { token: secret }, cause: new Error('cause ' + secret),
    });
    const mapped = mapBrowserError(original);
    expect(mapped.status).toBe(status);
    expect(mapped.code).toBe(code);
    expect(mapped.message.length).toBeGreaterThan(0);
    expect(mapped.message).not.toContain(secret);
    expect(mapped.message).not.toContain('内部细节');
    expect(mapped.message).not.toContain(original.message);
    expect(JSON.stringify(mapped)).not.toContain(secret);
    expect(mapped.retryable).toBe(false);
  });

  it('保留安全 retryable/retryAt 元数据', () => {
    const mapped = mapBrowserError(fault('EGRESS_BLOCKED', 'secret', { retryable: true, retryAt: 12345 }));
    expect(mapped).toMatchObject({ status: 403, code: 'EGRESS_BLOCKED', retryable: true, retryAt: 12345 });
    expect(mapped.message).not.toContain('secret');
  });

  it('retryAt 为 Infinity 或 NaN 时不透出', () => {
    for (const retryAt of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
      const mapped = mapBrowserError(fault('EGRESS_BLOCKED', 'secret', {
        retryable: true, retryAt,
      }));
      expect(mapped.status).toBe(403);
      expect(mapped.retryable).toBe(true);
      expect('retryAt' in mapped).toBe(false);
      expect(mapped.retryAt).toBeUndefined();
      expect(JSON.parse(JSON.stringify(mapped))).not.toHaveProperty('retryAt');
      expect(mapped.message).not.toContain('secret');
    }
  });

  it('未知错误码、普通 Error 与字符串统一 500 兜底，不泄露文本', () => {
    for (const error of [
      fault('NOT_A_REAL_CODE' as never, '内部 secret-unknown'),
      new Error('内部 secret-error'),
      '内部 secret-string',
      { message: '内部 secret-object' },
      null,
    ]) {
      const mapped = mapBrowserError(error);
      expect(mapped).toEqual({
        status: 500, code: 'INTERNAL', message: '浏览器操作失败', retryable: false,
      });
      expect(JSON.stringify(mapped)).not.toContain('secret');
    }
  });
});

describe('BrowserFacade 能力描述与实际一致', () => {
  it('本机能力表：除 view.window 外均可用，不带 namespaceId', () => {
    const h = makeHarness();
    const caps = h.facade.capabilitiesOf('default');
    expect(caps.backend).toBe('local');
    expect('namespaceId' in caps).toBe(false);
    expect(caps.capabilities).toEqual(LOCAL_BROWSER_CAPABILITIES);
    expect(caps.capabilities['view.window']).toBe(false);
    for (const id of BROWSER_CAPABILITY_IDS) {
      if (id !== 'view.window') expect(caps.capabilities[id]).toBe(true);
    }
    expect(h.facade.backendOf('default')).toBe('local');
    expect(h.facade.backendOf(VM_PROFILE)).toBe('vm');
    expect(h.facade.capabilitiesOf(VM_PROFILE).namespaceId).toBe(NS);
  });

  it('VM 能力表：暂不支持清单正好是全部 false 项，且旧能力清单齐全', () => {
    const h = makeHarness();
    const caps = h.facade.capabilitiesOf(VM_PROFILE);
    expect(caps.backend).toBe('vm');
    expect(caps.namespaceId).toBe(NS);
    expect(caps.capabilities).toEqual(VM_BROWSER_CAPABILITIES);
    expect(Object.keys(caps.capabilities).sort()).toEqual([...BROWSER_CAPABILITY_IDS].sort());

    const unsupported = new Set<string>(VM_UNSUPPORTED_CAPABILITIES);
    for (const id of BROWSER_CAPABILITY_IDS) {
      expect(caps.capabilities[id]).toBe(unsupported.has(id) ? false : true);
    }
    for (const legacy of [
      'pick', 'file-upload', 'marks', 'history', 'keep-login', 'dialog', 'panel.size',
      'session.context', 'window.display', 'cards', 'agent-cdp', 'agent-tabs', 'tabs.metadata',
      'tabs.activate', 'navigation.history', 'hover', 'focus-text', 'takeover.handoff', 'ai-activity',
    ]) {
      expect(unsupported.has(legacy)).toBe(true);
      expect((caps.capabilities as Record<string, boolean>)[legacy]).toBe(false);
    }
  });

  it('VM 实际能力与能力表一致：支持项可执行，旧能力方法不存在', async () => {
    const h = makeHarness();
    const agent = sessionActor('sess-1', '会话 1');
    const other = sessionActor('sess-2', '会话 2');
    const user = userActor();
    const opened = expectVm(await h.facade.open(VM_PROFILE, agent));
    const session = opened.session;

    // tabs.list / tabs.create
    expect(session.list(agent).tabs).toEqual([]);
    const tabId = await session.create(agent);
    expect(session.list(agent).tabs.some(t => t.targetId === tabId)).toBe(true);

    // input.text / input.keyboard / input.mouse / input.navigate
    await session.operate(agent, tabId, { type: 'input_text', text: 'hello' });
    await session.operate(agent, tabId, {
      type: 'input_keyboard', eventType: 'keyDown', key: 'a',
    });
    await session.operate(agent, tabId, {
      type: 'input_mouse', eventType: 'mousePressed', x: 10, y: 10, button: 'left',
    });
    await session.operate(agent, tabId, { type: 'navigate', url: 'https://example.test/' });
    expect(h.sims[0]?.actions.some(a => a.type === 'navigate')).toBe(true);

    // takeover.pause / takeover.give：用户接管操作权，再交还 AI。
    await session.control(user, tabId, 'user');
    await session.control(user, tabId, 'ai');

    // give 移交页签归属，不能用 takeover.give 判断权限。
    await session.give(agent, tabId, other);
    expect(session.list(other).tabs.find(t => t.targetId === tabId)?.owner)
      .toMatchObject({ kind: 'session', caller: 'sess-2' });

    // tabs.close
    await session.operate(other, tabId, { type: 'close' });
    expect(session.list(other).tabs.some(t => t.targetId === tabId)).toBe(false);

    // view.page
    const pageMessages: unknown[] = [];
    const pageWatcher = await h.facade.watch(VM_PROFILE, user, 'tab-a', m => pageMessages.push(m));
    await pageWatcher.receive({ type: 'cast_visible', visible: true });
    expect(pageMessages.some(m => (m as { type?: string }).type === 'frame')).toBe(true);
    pageWatcher.close();

    // view.window（完整窗口只支持用户）
    const windowMessages: unknown[] = [];
    const windowWatcher = await h.facade.watch(VM_PROFILE, user, 'tab-a', m => windowMessages.push(m), true);
    await windowWatcher.receive({ type: 'cast_visible', visible: true });
    const frame = windowMessages.find(m => (m as { type?: string }).type === 'frame') as
      { data?: string; metadata?: { deviceWidth?: number; deviceHeight?: number } } | undefined;
    expect(frame?.data).toBe(JPEG.data);
    expect(frame?.metadata?.deviceWidth).toBe(JPEG.metadata.deviceWidth);
    windowWatcher.close();

    // 旧能力在本包 VM 会话上不存在，与能力表 false 对齐
    for (const missing of ['pick', 'upload', 'marks', 'history', 'keepLogin', 'openWindow', 'takeover']) {
      expect((session as unknown as Record<string, unknown>)[missing]).toBeUndefined();
    }

    h.facade.release(agent);
    h.facade.release(other);
    h.facade.release(user);
  });
});
