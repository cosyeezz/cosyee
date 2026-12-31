import { fileAccountSites } from '../engine/host/claudeAccounts.js';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, type AddressInfo } from 'node:net';
import { memoryLink } from '../vm/testkit.js';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TOPOLOGY_ROUTES, type AccountRef, type EngineVmStatus, type TopologyChange, type TopologyImpact,
  type TopologyView,
} from '@cosyee/shared';
import {
  EngineFault, fault, type AccountGate, type BrowserProfileLookup, type EngineAdapter, type EngineSessionLookup,
  type HostServices, type VmHost,
} from '../engine/contract.js';
import { createGuestDriver } from '../accounts/guestTestDriver.js';
import { createAccountFacade } from '../accounts/facade.js';
import { createClaudeAdapter, createAgyAdapter, createKiroAdapter, type ClaudeAdapterDeps } from '../accounts/adapters/index.js';
import type { AdapterLoginContext, AdapterLoginOutcome } from '../accounts/types.js';
import { AccountSites } from '../engine/adapters/claude/accounts.js';
import { loginSandbox } from '../accounts/loginSandbox.js';
import { isolatedAccountsRoot } from '../accounts/isolated.js';
import { AccountDatabase } from '../accounts/database.js';
import { createRouteResolver } from '../accounts/route.js';
import { withNetworkBindingRollback } from '../accounts/loginFlow.js';
import { sanitize } from '../workspaces.js';
import { RuntimeGate } from '../engine/runtime/gate.js';
import { RuntimePlacement } from '../engine/runtime/placement.js';
import type { SandboxOptions } from '../engine/runtime/sandbox.js';
import type { Gateway, GatewayDriver, Outbound } from './gateway.js';
import type { TopologyOptions } from './topology.js';
import { acquireLock } from './lock.js';
import { TopologyStore } from './store.js';
import { LineService } from './lines.js';
import type { LineChange } from '@cosyee/shared';
import { TopologyService, type TopologyAccount } from './topology.js';

const NODE_SECRET = 'NODE_SECRET_111';
const LEGACY_SECRET = 'LEGACY_SECRET_222';
const SUB_SECRET = 'SUB_SECRET_333';
const LEGACY_URL = 'https://sub.example/api?token=' + SUB_SECRET;

const refOf = (type: string, accountId: string): AccountRef => ({ machine: 'local', type, accountId });
const account = (type: string, accountId: string, extra: Partial<TopologyAccount> = {}): TopologyAccount => ({
  ref: refOf(type, accountId), label: `${type}-${accountId}`, groupLabel: type, state: 'ready', isDefault: false, ...extra,
});

interface FakeGateway extends Gateway {
  verify: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

function makeGatewayDriver() {
  const starts: { netns: string; proxy: Outbound }[] = [];
  const gateways: FakeGateway[] = [];
  const removed: string[] = [];
  let created = 0;
  let failure: 'start' | 'verify' | null = null;
  const driver: GatewayDriver = {
    async hold() { return { release() {} }; },
    async create() {
      created++;
      return `/run/netns/ce-${created.toString(16).padStart(24, '0')}`;
    },
    async start(netns, proxy) {
      if (failure === 'start') throw new Error('start failed');
      let resolveExit!: () => void;
      const exited = new Promise<void>(resolve => { resolveExit = resolve; });
      const gw: FakeGateway = {
        exited,
        verify: vi.fn(async () => {
          if (failure === 'verify') throw new Error('verify failed');
          return { ip: '198.51.100.1', country: 'US', checkedAt: 111 };
        }),
        stop: vi.fn(async () => { resolveExit(); }),
      };
      starts.push({ netns, proxy });
      gateways.push(gw);
      return gw;
    },
    async remove(netns) { removed.push(netns); },
  };
  return { driver, starts, gateways, removed, setFailure(v: 'start' | 'verify' | null) { failure = v; } };
}

interface GateFake {
  gate: AccountGate;
  holders: Map<string, { label: string; sessionId?: string }[]>;
  calls: { ref: AccountRef; reason: string }[];
  order: string[];
}

const refKey = (ref: AccountRef) => `${ref.machine}:${ref.type}:${ref.accountId}`;

function makeGate(): GateFake {
  const holders = new Map<string, { label: string; sessionId?: string }[]>();
  const calls: { ref: AccountRef; reason: string }[] = [];
  const order: string[] = [];
  const gate: AccountGate = {
    async enter() { return () => {}; },
    holders(account) { return [...(holders.get(refKey(account)) ?? [])]; },
    async exclusive<T>(account: AccountRef, reason: string, fn: () => Promise<T>) {
      calls.push({ ref: account, reason });
      order.push(`exclusive:${account.type}:${account.accountId}`);
      return fn();
    },
  };
  return { gate, holders, calls, order };
}

function makeBrowsers(profiles: { profileId: string; label: string; tabs: number }[], order: string[]) {
  const stopped: string[] = [];
  const listeners = new Set<() => void>();
  const byProfiles = vi.fn(async (ids: string[]): Promise<TopologyImpact['browsers']> => profiles
    .filter(p => ids.includes(p.profileId))
    .map(({ profileId, label, tabs }) => ({ profileId, label, tabs, effect: 'stop' })));
  const browsers: BrowserProfileLookup = {
    async list() { return profiles.map(p => ({ ...p })); },
    byProfiles,
    async stop(profileId) { stopped.push(profileId); order.push(`browser-stop:${profileId}`); },
    onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return { browsers, stopped, byProfiles, profiles, notify() { for (const cb of listeners) cb(); } };
}

type SessionFixture = { sessionId: string; title?: string; kind: string; type: string; accountId: string; running: boolean };

function makeSessions(sessions: SessionFixture[]) {
  const byAccounts = vi.fn(async (accounts: AccountRef[]): Promise<TopologyImpact['sessions']> => {
    const keys = new Set(accounts.map(refKey));
    return sessions
      .filter(s => keys.has(refKey(refOf(s.type, s.accountId))))
      .map(s => ({
        ...s, kind: s.kind as TopologyImpact['sessions'][number]['kind'],
        effect: 'stop' as const,
      }));
  });
  const api: EngineSessionLookup = { byAccounts };
  return { api, byAccounts, sessions };
}

function makeVm(initial: EngineVmStatus = { kind: 'wsl2', state: 'running', version: '1' }) {
  let status = { ...initial };
  const listeners = new Set<(s: EngineVmStatus) => void>();
  const ensure = vi.fn(async (o?: { onProgress?: (s: EngineVmStatus) => void; install?: boolean }) => {
    const current = await vm.status();
    if (o?.install === false && (current.state === 'missing' || !current.version)) {
      throw fault('ENGINE_UNAVAILABLE', '需要安装虚拟机', { detail: { installRequired: true } });
    }
    o?.onProgress?.({ ...status, state: 'installing', progress: 0.5 });
    status = { ...status, state: 'running' };
  });
  const stop = vi.fn(async () => {
    status = { ...status, state: 'stopped' };
    for (const cb of [...listeners]) cb({ ...status });
  });
  const vm: VmHost = {
    async status() { return { ...status }; },
    ensure,
    exec: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })),
    spawn: vi.fn(() => { throw new Error('未使用'); }),
    paths: { toGuest: p => p, toHost: p => p },
    stop,
    async drain() {},
    onState(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return {
    vm, ensure, stop,
    setStatus(next: EngineVmStatus) {
      status = { ...next };
      for (const cb of [...listeners]) cb({ ...status });
    },
  };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function faultOf(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(EngineFault);
    return e as EngineFault;
  }
  throw new Error('预期失败但没有抛出');
}

const baselineV0: TopologyChange[] = [
  { op: 'node.add', id: 'n1', uri: `socks5://acctuser:${NODE_SECRET}@203.0.113.1:1080#N1` },
  { op: 'node.add', id: 'n2', uri: 'socks5://user:pass2@203.0.113.2:1080#N2' },
  { op: 'namespace.create', id: 'ns1', name: '出口一', nodeId: 'n1' },
  { op: 'namespace.create', id: 'ns2', name: '出口二', nodeId: 'n2' },
];

describe('TopologyService', () => {
  let homes: string[] = [];
  let services: TopologyService[] = [];

  beforeEach(() => {
    homes = [];
    services = [];
  });
  afterEach(async () => {
    for (const s of services.splice(0).reverse()) await s.close().catch(() => {});
    for (const h of homes.splice(0)) {
      if (!h.startsWith(path.join(tmpdir(), 'cosyee-egress-topo-'))) throw Error('unexpected path');
      console.log('cleanup', h);
      await rm(h, { recursive: true, force: true });
    }
  });

  async function tempHome() {
    const home = await mkdtemp(path.join(tmpdir(), 'cosyee-egress-topo-'));
    homes.push(home);
    return home;
  }

  interface SetupOptions {
    accounts?: TopologyAccount[];
    profiles?: { profileId: string; label: string; tabs: number }[];
    sessions?: SessionFixture[];
    vmStatus?: EngineVmStatus;
    legacy?: TopologyOptions['legacy'];
    fetch?: typeof fetch;
    push?: TopologyOptions['push'];
    gate?: AccountGate;
    beforeOpen?: (home: string) => Promise<void>;
  }

  async function setup(options: SetupOptions = {}) {
    const home = await tempHome();
    await options.beforeOpen?.(home);
    const accounts = options.accounts ?? [];
    const gateFake = makeGate();
    const browserFake = makeBrowsers(options.profiles ?? [], gateFake.order);
    const sessionFake = makeSessions(options.sessions ?? []);
    const vmFake = makeVm(options.vmStatus);
    const gatewayFake = makeGatewayDriver();
    const service = await TopologyService.open({
      machine: 'local',
      home,
      accounts: async () => accounts,
      sessions: sessionFake.api,
      browsers: browserFake.browsers,
      gate: options.gate ?? gateFake.gate,
      vm: vmFake.vm,
      subscriptionFetch: options.fetch ?? (async () => { throw new Error('不应联网'); }) as unknown as typeof fetch,
      gateways: gatewayFake.driver,
      legacy: options.legacy,
      push: options.push,
    });
    const store = new TopologyStore(home, 'global');
    service.lines = new LineService(store, await store.read(), service, () => new Map(), () => true);
    services.push(service);
    return { home, service, accounts, gateFake, browserFake, sessionFake, vmFake, gatewayFake };
  }

  async function applyChanges(service: TopologyService, version: number, changes: TopologyChange[]) {
    const lines = changes.filter((c): c is LineChange => /^(node|subscription|legacy)\./.test(c.op));
    if (lines.length) {
      const library = service.lines!;
      const request = { version: library.config.version, changes: lines };
      const impact = await library.preview(request);
      await library.apply({ ...request, token: impact.token });
      changes = changes.filter(c => !lines.includes(c as LineChange));
      if (!changes.length) return { impact, view: await service.view() };
    }
    const impact = await service.preview({ version, changes });
    const view = await service.apply({ version, changes, token: impact.token });
    return { impact, view };
  }

  const direct = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
  const node = { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' } as const;
  const ref = refOf('claude', 'pending');
  const member = { kind: 'account', type: ref.type, accountId: ref.accountId } as const;
  const fileDb = (home: string) => new AccountDatabase({ file: path.join(home, 'accounts.sqlite'),
    legacy: { raw: {}, sanitized: sanitize({}), groupsFile: path.join(home, 'groups.json') } });

  it.each(['成功', '失败', '取消', '超时', '虚拟机停止', '关停', '端口占用'])('客体临时登录：%s，不建立宿主监听并回收沙箱', async mode => {
    const { service: s, home } = await setup();
    const db = fileDb(home);
    const probe = createServer();
    const listen = (port: number) => new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => { probe.off('error', reject); resolve(); });
    });
    const closeProbe = () => new Promise<void>(resolve => probe.close(() => resolve()));
    await listen(0);
    const port = (probe.address() as AddressInfo).port;
    if (mode !== '端口占用') await closeProbe();
    vi.stubEnv('COSYEE_HOME', home);
    const links = memoryLink();
    const off = vi.fn();
    const watch = links.a.onState.bind(links.a);
    links.a.onState = cb => { const remove = watch(cb); return () => { off(); remove(); }; };
    const close = vi.fn(async () => { links.a.close(); });
    let exit!: () => void;
    const exited = new Promise<void>(resolve => { exit = resolve; });
    const spawn = vi.fn(async () => ({ exited }));
    const login = loginSandbox('local', { network: s.network, host: { open: async () => ({ link: links.a, close }) },
      connect: async () => ({ spawn }) } as unknown as SandboxOptions,
      new AccountSites({ ...fileAccountSites(), machine: 'local', accounts: {} as never }), async () => ({ guestInstall: async () => ({}) }) as EngineAdapter);
    const driver = createGuestDriver(db);
    driver.hooks.start = async (id, signal) => { await login.start('claude', id, signal); };
    const adapter = createClaudeAdapter({ isDirProtected: () => false } as unknown as ClaudeAdapterDeps);
    const execution = adapter.vmLogin('oauth')!;
    adapter.vmLogin = () => ({ ...execution, port: mode === '端口占用' ? port : null });
    const release = vi.fn();
    const facade = createAccountFacade({ db, adapters: { claude: adapter } as never, loginTargets: s.loginTargets, management: {} as never, updateLimit: vi.fn(),
      guest: driver.guest, vmLifecycle: { acquire: async () => ({ release }) } as never, routeResolver: createRouteResolver({ placeOf: () => undefined, bindings: s.bindings }),
      checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
      onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: s.checkRoute, readNetworkBinding: s.readNetworkBinding,
      setNetworkBinding: s.setNetworkBinding, clearNetworkBinding: s.clearNetworkBinding, loginTimeoutMs: mode === '超时' ? 500 : 5000 });
    try {
      const { flowId } = facade.startLogin({ kind: 'claude', label: 'Test', route: direct });
      const status = () => facade.getLogin(flowId)?.status;
      if (mode === '端口占用') {
        await vi.waitFor(() => expect(status()).toBe('failed'));
        expect(facade.getLogin(flowId)?.error).toContain('虚拟机登录不能使用本机浏览器或本机回调');
        expect(spawn).not.toHaveBeenCalled();
        await closeProbe();
      } else {
        await vi.waitFor(() => expect(status()).toBe('waiting'));
        expect(spawn).toHaveBeenCalledOnce();
        await listen(port);
        await closeProbe();
        if (mode === '虚拟机停止') {
          links.b.close();
          expect(off).not.toHaveBeenCalled();
          await listen(port);
          await closeProbe();
          driver.logins[0]!.finish(1);
        } else if (mode === '成功') driver.logins[0]!.finish();
        else if (mode === '失败') driver.logins[0]!.finish(1);
        else if (mode === '关停') await facade.dispose();
        else if (mode === '取消') await facade.cancelLogin(flowId);
        if (mode !== '关停') await vi.waitFor(() => expect(status()).toBe(mode === '成功' ? 'done' : 'failed'));
      }
      await listen(port);
      exit();
      await facade.dispose();
      expect(close).toHaveBeenCalledTimes(mode === '端口占用' ? 0 : 1);
      expect(release).toHaveBeenCalledTimes(mode === '端口占用' ? 0 : 1);
      expect(off).not.toHaveBeenCalled();
    } finally {
      exit(); links.a.close();
      if (probe.listening) await closeProbe();
      await facade.dispose(); vi.unstubAllEnvs(); db.close();
    }
  });

  it.each(['成功', '失败', '取消', '超时', '重试', '关停', '启动取消', '本机'])('真实门面在%s后撤销登录能力', async mode => {
    const { service: s, home, gatewayFake } = await setup();
    const db = fileDb(home);
    const release = vi.fn();
    const acquire = vi.fn(async () => ({ release }));
    const driver = createGuestDriver(db);
    driver.hooks.start = async (_, signal) => {
      if (mode === '启动取消') await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    };
    let ctx!: AdapterLoginContext;
    let fail!: (error: Error) => void;
    const done = new Promise<AdapterLoginOutcome>((_, reject) => { fail = reject; });
    const adapter = createClaudeAdapter({ isDirProtected: () => false, rootDir: () => path.join(home, 'stage'),
      async beginLogin(input: AdapterLoginContext) {
        ctx = input;
        return { done, cancel() { fail(new Error('取消')); } };
      } } as unknown as ClaudeAdapterDeps);
    const facade = createAccountFacade({ db, adapters: { claude: adapter } as never, loginTargets: s.loginTargets, management: {} as never, updateLimit: vi.fn(),
      guest: driver.guest, vmLifecycle: { acquire } as never, routeResolver: createRouteResolver({ placeOf: () => undefined, bindings: s.bindings }),
      checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] }),
      onDelegateDefaultChanged: vi.fn(), purgeAccount: vi.fn(), checkRoute: s.checkRoute, readNetworkBinding: s.readNetworkBinding,
      setNetworkBinding: s.setNetworkBinding, clearNetworkBinding: s.clearNetworkBinding, loginTimeoutMs: mode === '超时' ? 250 : 5000 });
    try {
      const host = mode === '本机';
      if (mode === '重试') gatewayFake.setFailure('verify');
      const { flowId } = facade.startLogin({ kind: 'claude', label: 'Test', route: host ? { place: 'host' } : direct });
      if (mode === '重试') {
        await vi.waitFor(() => expect(facade.getLogin(flowId)?.status).toBe('node-down'));
        expect(release).toHaveBeenCalledOnce();
        gatewayFake.setFailure(null);
        await facade.retryLogin(flowId);
      }
      await vi.waitFor(() => expect(host ? ctx : driver.logins[0]).toBeDefined(), { interval: 5 });
      const { accountId, signal } = host ? ctx : driver.logins[0]!;
      const key = refOf('claude', accountId);
      const profile = `login-claude-${accountId}`;
      const active = s.loginTargets.lookup(key)!;
      expect(active.dir).toBe(host ? ctx.dir : undefined);
      if (!host) expect(active.guest?.txId).toBe([...driver.staged.keys()][0]);
      expect(active.signal).toBe(signal);
      if (!host) expect(s.browserEgress.namespaceOf(profile)).toBe(active.namespaceId);
      if (mode === '关停') await facade.dispose();
      else if (mode === '成功') {
        driver.hooks.commit = () => {
          if (!s.bindings.namespaceOf(key) || s.loginTargets.lookup(key)) throw new Error('转正顺序错误');
        };
        driver.logins[0]!.finish();
        await vi.waitFor(() => expect(facade.getLogin(flowId)?.status).toBe('done'));
      } else if (mode === '失败' || mode === '超时') {
        if (mode === '失败') driver.logins[0]!.finish(1);
        await vi.waitFor(() => expect(facade.getLogin(flowId)?.status).toBe('failed'));
      } else await facade.cancelLogin(flowId);
      expect(s.loginTargets.lookup(key)).toBeUndefined();
      expect(s.browserEgress.namespaceOf(profile)).toBeNull();
      expect(active.lifetime.aborted).toBe(true);
      expect(release).toHaveBeenCalledTimes(host ? 0 : mode === '重试' ? 2 : 1);
      if (host) { expect(acquire).not.toHaveBeenCalled(); expect(gatewayFake.starts).toHaveLength(0); }
    } finally { await facade.dispose(); db.close(); }
  });

  it.each([
    ['claude', createClaudeAdapter, '/cli/bin/claude', 'CLAUDE_CONFIG_DIR'],
    ['agy', createAgyAdapter, 'agy', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'],
    ['kirocli', createKiroAdapter, '/cli/bin/kiro-cli', 'KIRO_HOME'],
  ] as const)('%s 暂存登录只挂目标目录，浏览器与进程共享隔离出口', async (type, create, command, variable) => {
    const { service: s, home, gatewayFake } = await setup();
    const db = fileDb(home);
    vi.stubEnv('COSYEE_HOME', home);
    try {
      await applyChanges(s, 0, baselineV0);
      const id = 'pending';
      const target = refOf(type, id);
      const dir = path.join(isolatedAccountsRoot(type), id);
      await mkdir(dir, { recursive: true });
      const signal = new AbortController().signal;
      const close = vi.fn(async () => {});
      const open = vi.fn(async () => ({ close }));
      const spawn = vi.fn(async () => ({}));
      const adapter = { guestInstall: async () => ({}) } as EngineAdapter;
      const login = loginSandbox('local', { network: s.network, host: { open }, connect: async () => ({ spawn }) } as unknown as SandboxOptions,
        new AccountSites({ ...fileAccountSites(), machine: 'local', accounts: {} as never }), async () => adapter);
      const start = () => login.start(type, id, signal);
      await expect(start()).rejects.toThrow();
      const execution = create({} as never).vmLogin(undefined)!;
      const read = new AbortController();
      execution.profile = async (_, __, place) => {
        await place.spawn(target, 'read-profile', [], { signal: read.signal });
        return null;
      };
      const input = { ...target, execution, dir, generation: 1, flowId: 'f', attempt: 1, route: node, signal };
      const release = s.loginTargets.register(input);
      const profile = `login-${type}-${id}`;
      const ns = s.browserEgress.namespaceOf(profile)!;
      await s.network.ensure(ns);
      await start();
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ namespaceId: ns, key: `${type}:${id}:1:1`, startVm: false, updateCli: true,
        site: expect.objectContaining({ mounts: [expect.objectContaining({ host: dir })] }) }));
      expect(spawn).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledWith(command, expect.any(Array), expect.objectContaining({
        env: expect.objectContaining({ [variable]: expect.any(String) }),
      }));
      expect(s.bindings.namespaceOf(target)).toBeNull();
      expect(() => createRouteResolver({ placeOf: () => db.placeOf({ family: 'claude', id }), bindings: s.bindings }).routeOf(target)).toThrow();
      await expect(s.preview({ version: 1, changes: [{ op: 'assign', member: { ...member, type }, direct: true }] })).rejects.toThrow();
      expect((await new TopologyStore(home).read()).bindings).toEqual([]);
      await login.profile(type, id);
      const reading = (spawn.mock.lastCall as unknown as [string, string[], { signal: AbortSignal }])[2].signal;
      expect(reading.aborted).toBe(false);
      release();
      expect(reading.aborted).toBe(true);
      expect(read.signal.aborted).toBe(false);
      expect(close).toHaveBeenCalledOnce();
      await expect(start()).rejects.toThrow();
      expect(s.browserEgress.namespaceOf(profile)).toBeNull();
      const abort = new AbortController();
      s.loginTargets.register({ ...input, attempt: 2, signal: abort.signal });
      release();
      expect(s.loginTargets.lookup(target)?.attempt).toBe(2);
      abort.abort();
      expect(s.loginTargets.lookup(target)).toBeUndefined();
      await vi.waitFor(() => expect(gatewayFake.removed).toHaveLength(1));
    } finally { vi.unstubAllEnvs(); db.close(); }
  });

  it('仅提交许可可写暂存成员；崩溃重开后孤儿绑定不可运行，可核对解除', async () => {
    const { service: s, home } = await setup();
    const expected = await s.readNetworkBinding(ref);
    expect(expected).toEqual({ status: 'none' });
    await s.clearNetworkBinding(ref, { expected });
    await expect(s.setNetworkBinding(ref, direct, { expected: await s.readNetworkBinding(ref) })).rejects.toThrow();
    fileDb(home).close();
    await s.loginTargets.committing(ref, async permit => s.setNetworkBinding(ref, direct, { expected: await s.readNetworkBinding(ref), permit }));
    await s.close();
    const db = fileDb(home);
    try {
      const reopened = await TopologyService.open({ machine: 'local', home, accounts: async () => [], sessions: makeSessions([]).api,
        subscriptionFetch: async () => { throw new Error('不应联网'); },
        browsers: makeBrowsers([], []).browsers, gate: makeGate().gate, vm: makeVm().vm, gateways: makeGatewayDriver().driver });
      services.push(reopened);
      const route = createRouteResolver({ placeOf: r => db.placeOf({ family: 'claude', id: r.accountId }), bindings: reopened.bindings });
      expect(() => route.routeOf(ref)).toThrow();
      const orphan = await reopened.readNetworkBinding(ref);
      expect(orphan).toEqual({ status: 'bound', route: direct });
      await reopened.clearNetworkBinding(ref, { expected: orphan });
      expect(await reopened.readNetworkBinding(ref)).toEqual({ status: 'none' });
    } finally { db.close(); }
  });

  it('同节点多组写库失败后还原原组，拒绝过时清除和覆盖', async () => {
    const { service: s, home } = await setup({ accounts: [account('claude', 'pending'), account('claude', 'other')] });
    await applyChanges(s, 0, [...baselineV0, { op: 'namespace.create', id: 'same', name: '原分组', nodeId: 'n1' },
      { op: 'bind', member, namespaceId: 'same' }, { op: 'bind', member: { ...member, accountId: 'other' }, namespaceId: 'same' }]);
    const stale = await s.readNetworkBinding(ref);
    expect(stale).toEqual({ status: 'bound', route: node });
    const db = fileDb(home);
    try {
      await expect(withNetworkBindingRollback(s, ref, direct, () => {}, () => {
        expect(s.bindings.namespaceOf(ref)).not.toBe('same');
        db.write([{ op: 'place', key: { family: 'claude', id: 'pending' }, place: 'vm' }]);
        throw new Error('模拟写库失败');
      })).rejects.toThrow();
    } finally { db.close(); }
    expect(s.bindings.namespaceOf(ref)).toBe('same');
    expect(s.bindings.namespaceOf(refOf('claude', 'other'))).toBe('same');
    await expect(s.clearNetworkBinding(ref, { expected: stale })).rejects.toMatchObject({ code: 'CONFLICT' });
    await writeFile(path.join(home, 'network-topology.json'), '{');
    expect(await s.readNetworkBinding(ref)).toMatchObject({ status: 'unreadable' });
  });

  it('绑定已被清理解除时回滚视为成功，保留原始错误', async () => {
    const { service: s } = await setup({ accounts: [account('claude', 'pending')] });
    await applyChanges(s, 0, baselineV0);
    await expect(withNetworkBindingRollback(s, ref, direct, () => {}, async () => {
      await s.clearNetworkBinding(ref, { expected: await s.readNetworkBinding(ref) });
      throw new Error('原始登录错误');
    })).rejects.toThrow('原始登录错误');
    expect(await s.readNetworkBinding(ref)).toEqual({ status: 'none' });
  });

  it.each([false, true])('提交失败前其他账号改过拓扑，仍恢复本账号原线路，原来已绑定=%s', async bound => {
    const other = refOf('claude', 'other');
    const { service: s } = await setup({ accounts: [account('claude', 'pending'), account('claude', 'other')] });
    await applyChanges(s, 0, [...baselineV0, ...(bound ? [{ op: 'assign' as const, member, nodeId: 'n1' }] : [])]);
    await expect(withNetworkBindingRollback(s, ref, direct, () => {}, async () => {
      await s.setNetworkBinding(other, direct, { expected: await s.readNetworkBinding(other) });
      throw new Error('原始登录错误');
    })).rejects.toThrow('原始登录错误');
    expect(await s.readNetworkBinding(ref)).toEqual(bound ? { status: 'bound', route: node } : { status: 'none' });
    expect(await s.readNetworkBinding(other)).toEqual({ status: 'bound', route: direct });
  });

  it('落盘失败不污染旧值，补偿冲突不覆盖并明确报警', async () => {
    const { service: s } = await setup({ accounts: [account('claude', 'pending')] });
    await applyChanges(s, 0, baselineV0);
    const log = vi.fn();
    const ops = { ...s, log };
    const fail = vi.spyOn(TopologyStore.prototype, 'write').mockRejectedValueOnce(new Error('写入失败'));
    try {
      await expect(withNetworkBindingRollback(ops, ref, direct, () => {}, () => {})).rejects.toThrow('保存失败');
      expect(await s.readNetworkBinding(ref)).toEqual({ status: 'none' });
    } finally { fail.mockRestore(); }
    await expect(withNetworkBindingRollback(ops, ref, direct, () => {}, async () => {
      await s.setNetworkBinding(ref, node, { expected: await s.readNetworkBinding(ref) });
      throw new Error('写库失败');
    })).rejects.toThrow('未能恢复');
    expect(log.mock.calls).toEqual([['[network-binding] rollback-failed']]);
    expect(await s.readNetworkBinding(ref)).toEqual({ status: 'bound', route: node });
  });

  it('落盘准备期间才开始的会话不会被停掉，改绑报冲突且原出口不变', async () => {
    const gate = new RuntimeGate();
    const { service: s } = await setup({ accounts: [account('claude', 'pending')], gate });
    await applyChanges(s, 0, [...baselineV0, { op: 'assign', member, nodeId: 'n1' }]);
    const stop = vi.fn(async () => {});
    const write = TopologyStore.prototype.write;
    const late = vi.spyOn(TopologyStore.prototype, 'write').mockImplementationOnce(function (this: TopologyStore, next, around) {
      return write.call(this, next, async commit => {
        await gate.enter(ref, { label: '新会话', sessionId: 's1', stop });
        await around!(commit);
      });
    });
    try {
      await expect(s.setNetworkBinding(ref, direct, { expected: await s.readNetworkBinding(ref) })).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally { late.mockRestore(); }
    expect(stop).not.toHaveBeenCalled();
    expect(gate.holders(ref)).toHaveLength(1);
    expect(await s.readNetworkBinding(ref)).toEqual({ status: 'bound', route: node });
  });

  it.each(['create', 'start'] as const)('核验卡在 %s 时取消，返回后网关和临时出口各回收一次', async step => {
    const { service: s, gatewayFake } = await setup();
    await applyChanges(s, 0, baselineV0);
    let resume!: () => void;
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const real = gatewayFake.driver[step].bind(gatewayFake.driver) as (...a: unknown[]) => Promise<unknown>;
    const entered = vi.fn();
    vi.spyOn(gatewayFake.driver, step).mockImplementationOnce((async (...a: unknown[]) => {
      entered();
      await blocked;
      return real(...a);
    }) as never);
    const abort = new AbortController();
    const pending = s.checkRoute(node, abort.signal);
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce(), { interval: 5 });
    abort.abort();
    resume();
    expect(await pending).toMatchObject({ ok: false, reason: '已取消核验' });
    expect(gatewayFake.removed).toHaveLength(1);
    expect(gatewayFake.gateways).toHaveLength(step === 'start' ? 1 : 0);
    for (const gw of gatewayFake.gateways) {
      expect(gw.stop).toHaveBeenCalledOnce();
      expect(gw.verify).not.toHaveBeenCalled();
    }
  });

  it('出口核验不启动虚拟机、不自动直连，失败与取消均清理', async () => {
    const { service: s, gatewayFake, vmFake } = await setup();
    const abort = new AbortController();
    const check = (r: Parameters<typeof s.checkRoute>[0]) => s.checkRoute(r, abort.signal);
    expect(await check({ place: 'host' })).toEqual({ ok: true });
    expect(await check(node)).toMatchObject({ ok: false, code: 'config-broken' });
    expect(await check({ place: 'vm', via: 'unset' })).toMatchObject({ ok: false, code: 'unset' });
    expect(gatewayFake.starts).toHaveLength(0);
    await applyChanges(s, 0, baselineV0);
    expect(await check(direct)).toEqual({ ok: true });
    gatewayFake.setFailure('verify');
    expect(await check(node)).toMatchObject({ ok: false, code: 'node-down' });
    const pending = check(node);
    abort.abort();
    expect(await pending).toMatchObject({ ok: false, reason: '已取消核验' });
    expect(gatewayFake.removed).toHaveLength(3);
    expect(vmFake.ensure).not.toHaveBeenCalled();
  });

  it('视图与公开数据不含节点密钥、订阅地址，旧代理只读导入', async () => {
    const env = await setup({
      accounts: [account('claude', 'a1')],
      beforeOpen: async home => {
        const dir = path.join(home, 'proxy');
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 'settings.json'), JSON.stringify({
          kernel: { subscriptions: [{ id: 'old-sub', name: `订阅 ${SUB_SECRET}`, updatedAt: 100 }] },
        }));
        await writeFile(path.join(dir, 'subscriptions.json'), JSON.stringify({
          'old-sub': {
            url: LEGACY_URL,
            body: `proxies:\n  - name: "旧节点 ${LEGACY_SECRET}"\n    type: socks5\n    server: 198.51.100.9\n    port: 1080\n    username: u\n    password: ${LEGACY_SECRET}\n`,
          },
        }));
      },
    });
    const { service, home } = env;
    await applyChanges(service, 0, baselineV0);
    const before = await service.view();
    expect(before.version).toBe(1);
    expect(before.nodes).toHaveLength(2);
    expect(before.nodes[0]).toMatchObject({ id: 'n1', name: 'N1', protocol: 'socks5', address: '203.0.113.1:1080' });
    expect(before.importable).toEqual({ subscriptions: 1, nodes: 1 });
    const serialized = JSON.stringify(before);
    expect(serialized).not.toContain(NODE_SECRET);
    expect(serialized).not.toContain('acctuser');
    expect(serialized).not.toContain(LEGACY_SECRET);
    expect(serialized).not.toContain(SUB_SECRET);
    expect(serialized).not.toContain(LEGACY_URL);
    expect(before.members[0]).toMatchObject({ namespaceId: null });

    const settingsBefore = await readFile(path.join(home, 'proxy', 'settings.json'), 'utf8');
    const subsBefore = await readFile(path.join(home, 'proxy', 'subscriptions.json'), 'utf8');
    const imported = await applyChanges(service, 1, [{ op: 'legacy.import' }]);
    expect(imported.impact.moves).toEqual([]);
    expect(imported.view.version).toBe(1);
    expect(imported.view.importable).toEqual({ subscriptions: 0, nodes: 0 });
    expect(imported.view.subscriptions).toHaveLength(1);
    expect(imported.view.subscriptions[0]).toMatchObject({ name: '订阅 ***', nodeCount: 1 });
    expect(imported.view.nodes.find(n => n.source === 'imported')).toMatchObject({
      name: '旧节点 ***', protocol: 'socks5', address: '198.51.100.9:1080',
    });
    const afterSerialized = JSON.stringify(imported.view);
    expect(afterSerialized).not.toContain(LEGACY_SECRET);
    expect(afterSerialized).not.toContain(SUB_SECRET);
    expect(afterSerialized).not.toContain(LEGACY_URL);
    expect(await readFile(path.join(home, 'proxy', 'settings.json'), 'utf8')).toBe(settingsBefore);
    expect(await readFile(path.join(home, 'proxy', 'subscriptions.json'), 'utf8')).toBe(subsBefore);
    expect((await readdir(path.join(home, 'proxy'))).sort()).toEqual(['settings.json', 'subscriptions.json']);

    expect(service.browserEgress.info('p1')).toEqual({ mode: 'direct', state: 'ok' });
    expect(service.bindings.info(refOf('claude', 'a1'))).toEqual({ mode: 'direct', state: 'ok' });
  });

  it('绑定移动带上共用登录态成员，展示受影响会话并通知变化', async () => {
    const env = await setup({
      accounts: [
        account('claude', 'a1', { loginId: 'shared-1' }),
        account('kiro-cli', 'a2', { loginId: 'shared-1' }),
        account('claude', 'b1'),
      ],
      profiles: [{ profileId: 'p1', label: '浏览器', tabs: 2 }],
      sessions: [
        { sessionId: 's1', title: '一', kind: 'chat', type: 'claude', accountId: 'a1', running: true },
        { sessionId: 's2', title: '二', kind: 'chat', type: 'kiro-cli', accountId: 'a2', running: true },
      ],
    });
    const { service } = env;
    await applyChanges(service, 0, baselineV0);
    const changes: TopologyChange[] = [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns1' },
    ];
    const impact = await service.preview({ version: 1, changes });
    expect(impact.blocked).toBeUndefined();
    expect(impact.warnings).toEqual([]);
    expect(impact.moves).toEqual([
      { member: { kind: 'account', type: 'claude', accountId: 'a1' }, label: 'claude-a1', from: null, to: 'ns1', linked: false },
      { member: { kind: 'account', type: 'kiro-cli', accountId: 'a2' }, label: 'kiro-cli-a2', from: null, to: 'ns1', linked: true },
    ]);
    expect(impact.sessions).toEqual([
      { effect: 'stop', sessionId: 's1', title: '一', kind: 'chat', type: 'claude', accountId: 'a1', running: true },
      { effect: 'stop', sessionId: 's2', title: '二', kind: 'chat', type: 'kiro-cli', accountId: 'a2', running: true },
    ]);
    expect(impact.browsers).toEqual([]);
    expect((await service.view()).version).toBe(1);

    const events: AccountRef[][] = [];
    const off = service.bindings.onChange(refs => events.push(refs));
    const view = await service.apply({ version: 1, changes, token: impact.token });
    off();
    expect(view.version).toBe(2);
    expect(view.members.find(m => m.member.kind === 'account' && m.member.accountId === 'a1')!.namespaceId).toBe('ns1');
    expect(view.members.find(m => m.member.kind === 'account' && m.member.accountId === 'a2')!.namespaceId).toBe('ns1');
    expect(service.bindings.namespaceOf(refOf('claude', 'a1'))).toBe('ns1');
    expect(service.bindings.namespaceOf(refOf('kiro-cli', 'a2'))).toBe('ns1');
    expect(service.bindings.info(refOf('claude', 'a1'))).toMatchObject({ mode: 'proxy', label: '出口一', state: 'idle' });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual(expect.arrayContaining([refOf('claude', 'a1'), refOf('kiro-cli', 'a2')]));
  });

  it('预览令牌只能使用一次，拒绝错误请求、过期令牌并限制保留数量', async () => {
    const env = await setup({ accounts: [account('claude', 'b1')] });
    const { service } = env;
    await applyChanges(service, 0, baselineV0);
    const rename = (name: string): TopologyChange[] => [{ op: 'namespace.rename', id: 'ns1', name }];

    const wrongToken = await faultOf(() => service.apply({ version: 1, changes: rename('A'), token: 'wrong' }));
    expect(wrongToken.code).toBe('CONFLICT');

    const first = await service.preview({ version: 1, changes: rename('A') });
    const mismatch = await faultOf(() => service.apply({ version: 1, changes: rename('B'), token: first.token }));
    expect(mismatch.code).toBe('CONFLICT');
    const consumed = await faultOf(() => service.apply({ version: 1, changes: rename('A'), token: first.token }));
    expect(consumed.code).toBe('CONFLICT');

    const applied = await service.preview({ version: 1, changes: rename('A') });
    const view = await service.apply({ version: 1, changes: rename('A'), token: applied.token });
    expect(view.version).toBe(2);
    expect(view.namespaces[0].name).toBe('A');
    const replay = await faultOf(() => service.apply({ version: 1, changes: rename('A'), token: applied.token }));
    expect(replay.code).toBe('CONFLICT');

    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const expiring = await service.preview({ version: 2, changes: rename('过期') });
      now.mockReturnValue(1_000_000 + 120_001);
      const expired = await faultOf(() => service.apply({ version: 2, changes: rename('过期'), token: expiring.token }));
      expect(expired.code).toBe('CONFLICT');
    } finally {
      now.mockRestore();
    }

    const tokens: string[] = [];
    for (let i = 0; i < 9; i++) {
      tokens.push((await service.preview({ version: 2, changes: rename('名' + i) })).token);
    }
    const evicted = await faultOf(() => service.apply({ version: 2, changes: rename('名0'), token: tokens[0] }));
    expect(evicted.code).toBe('CONFLICT');
    const latest = await service.apply({ version: 2, changes: rename('名8'), token: tokens[8] });
    expect(latest.version).toBe(3);
    expect(latest.namespaces[0].name).toBe('名8');
  });

  it('影响范围变化时 409 返回新预览令牌，确认后可继续应用', async () => {
    const env = await setup({
      accounts: [account('claude', 'b1')],
      sessions: [{ sessionId: 's1', kind: 'chat', type: 'claude', accountId: 'b1', running: true }],
    });
    const { service, gateFake } = env;
    await applyChanges(service, 0, baselineV0);
    await applyChanges(service, 1, [{ op: 'namespace.rename', id: 'ns1', name: '新名' }]);
    const changes: TopologyChange[] = [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'b1' }, namespaceId: 'ns2' },
    ];
    const preview = await service.preview({ version: 2, changes });
    gateFake.holders.set(refKey(refOf('claude', 'b1')), [{ label: '正在进行的登录' }]);
    const conflict = await service.handle('POST', TOPOLOGY_ROUTES.apply, { version: 2, changes, token: preview.token });
    expect(conflict.status).toBe(409);
    const body = conflict.body as { error: { code: string; message: string }; view: TopologyView; impact: TopologyImpact };
    expect(body.error.code).toBe('CONFLICT');
    expect(body.error.message).toBe('拓扑或影响范围已变化，请重新确认');
    expect(body.view.version).toBe(2);
    expect(body.impact.token).not.toBe(preview.token);
    expect(body.impact.moves).toHaveLength(1);
    expect(body.impact.moves[0]).toMatchObject({ from: null, to: 'ns2' });
    const retried = await service.handle('POST', TOPOLOGY_ROUTES.apply, {
      version: 2, changes, token: body.impact.token,
    });
    expect(retried.status).toBe(200);
    expect((retried.body as TopologyView).version).toBe(3);
    expect(service.bindings.namespaceOf(refOf('claude', 'b1'))).toBe('ns2');
  });

  it('换节点保留会话并重连，移动成员和浏览器前先停占用者', async () => {
    const env = await setup({
      accounts: [
        account('claude', 'a1', { loginId: 'shared-1' }),
        account('kiro-cli', 'a2', { loginId: 'shared-1' }),
        account('claude', 'b1'),
      ],
      profiles: [{ profileId: 'p1', label: '浏览器', tabs: 1 }],
      sessions: [
        { sessionId: 's1', kind: 'chat', type: 'claude', accountId: 'a1', running: true },
        { sessionId: 's2', kind: 'chat', type: 'kiro-cli', accountId: 'a2', running: true },
        { sessionId: 's3', kind: 'chat', type: 'claude', accountId: 'b1', running: true },
      ],
    });
    const { service, gateFake, browserFake, gatewayFake } = env;
    await applyChanges(service, 0, baselineV0);
    await applyChanges(service, 1, [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns1' },
    ]);
    await applyChanges(service, 2, [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'b1' }, namespaceId: 'ns1' },
      { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns1' },
    ]);
    const first = await service.network.ensure('ns1');
    expect(first.netns).toBe(gatewayFake.starts[0].netns);

    const accountEvents: AccountRef[][] = [];
    const browserEvents: string[][] = [];
    const gateCallsBefore = gateFake.calls.length;
    const browserStopsBefore = browserFake.stopped.length;
    const offAccount = service.bindings.onChange(refs => accountEvents.push(refs));
    const offBrowsers = service.browserEgress.onChange(ids => browserEvents.push(ids));
    const nodeChange: TopologyChange[] = [{ op: 'namespace.node', id: 'ns1', nodeId: 'n2' }];
    await expect(service.preview({ version: 3, changes: nodeChange })).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    const before = service.lineSource().config;
    const updated = structuredClone(before);
    updated.nodes[0].proxy.server = '203.0.113.2';
    const impact = await service.lineImpact(updated);
    expect(impact.sessions.map(s => [s.sessionId, s.effect])).toEqual([
      ['s1', 'reconnect'], ['s2', 'reconnect'], ['s3', 'reconnect'],
    ]);
    expect(impact.browsers).toEqual([{ profileId: 'p1', label: '浏览器', tabs: 1, effect: 'reconnect' }]);
    await service.switchLines(updated, before, async publish => publish());
    expect((await service.view()).version).toBe(3);
    const second = await service.network.ensure('ns1');
    expect(second.netns).toBe(first.netns);
    expect(gatewayFake.starts).toHaveLength(2);
    expect(gatewayFake.starts[1].netns).toBe(first.netns);
    expect(gatewayFake.starts[1].proxy).toMatchObject({ server: '203.0.113.2', port: 1080 });
    expect(gatewayFake.gateways[0].stop).toHaveBeenCalled();
    expect(gateFake.calls).toHaveLength(gateCallsBefore);
    expect(browserFake.stopped).toHaveLength(browserStopsBefore);
    expect(service.network.state('ns1')).toBe('ok');
    expect(accountEvents.at(-1)).toEqual(expect.arrayContaining([
      refOf('claude', 'a1'), refOf('kiro-cli', 'a2'), refOf('claude', 'b1'),
    ]));
    // 登录用的浏览器跟着 Claude 账号一起收到变化
    expect(browserEvents.at(-1)).toEqual(['p1']); // 正式绑定不再通知独立的登录身份

    const moveB1: TopologyChange[] = [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'b1' }, namespaceId: 'ns2' },
    ];
    await expect(service.preview({ version: 3, changes: moveB1 })).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    expect(service.bindings.namespaceOf(refOf('claude', 'b1'))).toBe('ns1');

    expect(service.browserEgress.namespaceOf('login-claude-b1')).toBeNull();
    const release = service.loginTargets.register({ ...refOf('claude', 'b1'), execution: createClaudeAdapter({} as never).vmLogin('oauth'), flowId: 'f', attempt: 1, generation: 2,
      dir: 'test', signal: new AbortController().signal, route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' } });
    const loginId = service.browserEgress.namespaceOf('login-claude-b1')!;
    expect(service.network.view(loginId).nodeId).toBe('n1');
    expect(service.bindings.namespaceOf(refOf('claude', 'b1'))).toBe('ns1');
    release();
    expect(service.browserEgress.info('login-claude-b1').state).toBe('blocked');
    expect(service.browserEgress.namespaceOf('login-claude-b1')).toBeNull();
    expect(service.browserEgress.namespaceOf('login-claude-none')).toBeNull();
    expect(browserEvents.at(-1)).toEqual(['login-claude-b1']);
    // 同编号的其他类型不会借用 Claude 的出口
    for (const id of ['login-agy-b1', 'login-kirocli-b1', 'login-codex-b1']) expect(service.browserEgress.namespaceOf(id)).toBeNull();
    browserFake.profiles.push({ profileId: 'login-claude-b1', label: '登录', tabs: 1 });
    expect((await service.view()).members.some(m => m.member.kind === 'browser' && m.member.profileId.startsWith('login-'))).toBe(false);
    browserFake.profiles.pop();

    const moveBrowser: TopologyChange[] = [
      { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns2' },
    ];
    const browserImpact = await service.preview({ version: 3, changes: moveBrowser });
    expect(browserImpact.browsers).toEqual([{ profileId: 'p1', label: '浏览器', tabs: 1, effect: 'stop' }]);
    expect(browserImpact.moves).toEqual([
      { member: { kind: 'browser', profileId: 'p1' }, label: '浏览器', from: 'ns1', to: 'ns2', linked: false },
    ]);
    await service.apply({ version: 3, changes: moveBrowser, token: browserImpact.token });
    expect(browserFake.stopped.slice(browserStopsBefore)).toEqual(['p1']);
    expect(service.browserEgress.namespaceOf('p1')).toBe('ns2');
    expect(browserEvents.at(-1)).toEqual(['p1']);

    const moveShared: TopologyChange[] = [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns2' },
    ];
    await expect(service.preview({ version: 4, changes: moveShared })).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    expect(service.bindings.namespaceOf(refOf('claude', 'a1'))).toBe('ns1');
    expect(service.bindings.namespaceOf(refOf('kiro-cli', 'a2'))).toBe('ns1');
    offAccount();
    offBrowsers();
  });

  it('首次绑定等占用会话真正退出后才生效，期间新会话排队，排空失败则绑定不变', async () => {
    const gate = new RuntimeGate();
    const { service } = await setup({ accounts: [account('claude', 'a1')], gate });
    await applyChanges(service, 0, baselineV0);
    const ref = refOf('claude', 'a1');
    const member = { kind: 'account', type: 'claude', accountId: 'a1' } as const;
    await applyChanges(service, 1, [{ op: 'namespace.rename', id: 'ns1', name: '新名' }]);
    const unbind: TopologyChange[] = [{ op: 'bind', member, namespaceId: 'ns1' }];

    // 停不下来：绑定和版本都保持原样，门闩放开。
    const leaveBroken = await gate.enter(ref, { label: '卡住的会话', async stop() { throw new Error('stop failed'); } });
    const failed = await service.preview({ version: 2, changes: unbind });
    await expect(service.apply({ version: 2, changes: unbind, token: failed.token })).rejects.toThrow();
    expect(service.bindings.namespaceOf(ref)).toBeNull();
    expect((await service.view()).version).toBe(2);
    leaveBroken();

    let exit!: () => void;
    const exited = new Promise<void>(resolve => { exit = resolve; });
    const stop = vi.fn(() => exited);
    const leave = await gate.enter(ref, { label: '运行中的会话', sessionId: 's1', stop });
    const impact = await service.preview({ version: 2, changes: unbind });
    let applied = false;
    const applying = service.apply({ version: 2, changes: unbind, token: impact.token }).then(view => { applied = true; return view; });
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    let seen: string | null | undefined;
    const entering = gate.enter(ref, { label: '新会话', async stop() {} }).then(done => {
      seen = service.bindings.namespaceOf(ref);
      return done;
    });
    for (let i = 0; i < 5; i++) await flush();
    expect(applied).toBe(false);
    expect(seen).toBeUndefined();
    expect(service.bindings.namespaceOf(ref)).toBeNull();

    exit();
    leave();
    expect((await applying).version).toBe(3);
    const done = await entering;
    // 排队的会话进来时看到的已经是新绑定，不会用旧出口开工
    expect(seen).toBe('ns1');
    done();
  });

  it('锁定成员不能绑定，虚拟机不支持时限制所有成员', async () => {
    const env = await setup({
      accounts: [account('claude', 'a1')],
      profiles: [{ profileId: 'p1', label: '浏览器', tabs: 0 }],
      vmStatus: { kind: 'wsl2', state: 'unsupported', reason: '本机不支持虚拟机' },
    });
    const { service } = env;
    await applyChanges(service, 0, baselineV0);
    const accountChange: TopologyChange[] = [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns1' },
    ];
    const accountImpact = await service.preview({ version: 1, changes: accountChange });
    expect(accountImpact.blocked).toBe('本机不支持虚拟机');
    const browserChange: TopologyChange[] = [
      { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns1' },
    ];
    expect((await service.preview({ version: 1, changes: browserChange })).blocked).toBe('本机不支持虚拟机');

    env.vmFake.setStatus({ kind: 'wsl2', state: 'running', version: '1' });
    env.accounts[0].locked = '账号已锁定';
    const locked = await service.preview({ version: 1, changes: accountChange });
    expect(locked.blocked).toBe('账号已锁定');
    const rejected = await faultOf(() => service.apply({ version: 1, changes: accountChange, token: locked.token }));
    expect(rejected.code).toBe('INVALID_ARGUMENT');
  });

  it('无节点 Namespace 的账号和浏览器出口均为 proxy blocked，绝不回落 direct', async () => {
    const env = await setup({
      accounts: [account('claude', 'a1')],
      profiles: [{ profileId: 'p1', label: '浏览器', tabs: 1 }],
    });
    const { service } = env;
    await applyChanges(service, 0, baselineV0);
    await applyChanges(service, 1, [
      { op: 'namespace.create', id: 'ns0', name: '无节点', nodeId: null },
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns0' },
      { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns0' },
    ]);
    const expected = { mode: 'proxy', label: '无节点', state: 'blocked', reason: '没有可用节点，已断网' };
    expect(service.bindings.info(refOf('claude', 'a1'))).toEqual(expected);
    expect(service.browserEgress.info('p1')).toEqual(expected);
  });

  const A1 = { kind: 'account', type: 'claude', accountId: 'a1' } as const;

  it('没配置、节点、直连三种状态各走各的，搬空后直连分组自动删除', async () => {
    const { service, gatewayFake } = await setup({
      accounts: [account('claude', 'a1')], profiles: [{ profileId: 'p1', label: '浏览器', tabs: 0 }],
    });
    await applyChanges(service, 0, baselineV0);
    const { view, impact } = await applyChanges(service, 1, [
      { op: 'assign', member: A1, direct: true }, { op: 'assign', member: { kind: 'browser', profileId: 'p1' }, direct: true },
    ]);
    expect(view.namespaces.filter(n => n.kind === 'direct')).toEqual([
      expect.objectContaining({ id: 'direct', name: '直连', nodeId: null, state: 'idle' })]);
    expect(impact.warnings).toEqual([]);
    const direct = { mode: 'direct', placement: 'vm', label: '直连', state: 'idle' };
    expect(service.bindings.info(refOf('claude', 'a1'))).toEqual(direct);
    expect(service.browserEgress.info('p1')).toEqual(direct);
    await service.network.ensure('direct');
    expect(gatewayFake.starts.map(s => s.proxy)).toEqual(['direct']);

    const accountRef = refOf('claude', 'a1');
    await service.clearNetworkBinding(accountRef, { expected: await service.readNetworkBinding(accountRef) });
    await applyChanges(service, 3, [{ op: 'assign', member: { kind: 'browser', profileId: 'p1' }, nodeId: null }]);
    expect(service.bindings.namespaceOf(accountRef)).toBeNull();
    expect(service.browserEgress.namespaceOf('p1')).toBeNull();
    expect((await service.view()).namespaces.map(n => n.id)).toEqual(['ns1', 'ns2']);
    expect(gatewayFake.gateways[0].stop).toHaveBeenCalled();
    expect(gatewayFake.removed).toHaveLength(1);
  });

  it('节点故障或被删后不出现直连，直连故障也不换节点', async () => {
    const { service, gatewayFake } = await setup({ accounts: [account('claude', 'a1'), account('claude', 'a2')] });
    await applyChanges(service, 0, baselineV0);
    await applyChanges(service, 1, [{ op: 'assign', member: A1, nodeId: 'n1' },
      { op: 'assign', member: { ...A1, accountId: 'a2' }, direct: true }]);
    gatewayFake.setFailure('verify');
    await faultOf(() => service.network.ensure('ns1'));
    expect(gatewayFake.starts.map(s => s.proxy)).not.toContain('direct');
    gatewayFake.starts.length = 0;
    await faultOf(() => service.network.ensure('direct'));
    expect(gatewayFake.starts.map(s => s.proxy)).toEqual(['direct']);
    expect(service.bindings.info(refOf('claude', 'a2'))).toEqual(
      { mode: 'direct', placement: 'vm', label: '直连', state: 'fault', reason: '本机网络不通，已断网' });
    gatewayFake.setFailure(null);
    gatewayFake.starts.length = 0;
    await applyChanges(service, 2, [{ op: 'node.remove', id: 'n1', force: true }]);
    expect(service.bindings.info(refOf('claude', 'a1'))).toMatchObject({ mode: 'proxy', state: 'blocked' });
    await faultOf(() => service.network.ensure('ns1'));
    expect(gatewayFake.starts.map(s => s.proxy)).not.toContain('direct');
  });

  it('直连分组不能改名、删除、挂节点或冒名新建，参数含糊时拒绝', async () => {
    const { service } = await setup({ accounts: [account('claude', 'a1')] });
    await applyChanges(service, 0, baselineV0);
    await applyChanges(service, 1, [{ op: 'assign', member: A1, direct: true }]);
    for (const change of [
      { op: 'namespace.rename', id: 'direct', name: 'x' }, { op: 'namespace.remove', id: 'direct' },
      { op: 'namespace.node', id: 'direct', nodeId: 'n1' }, { op: 'namespace.create', id: 'direct', name: 'x', nodeId: 'n1' },
      { op: 'assign', member: A1, direct: true, nodeId: 'n1' }, { op: 'assign', member: A1, direct: false },
      { op: 'assign', member: A1 },
    ]) {
      const fixed = ['namespace.node', 'namespace.remove', 'assign'].includes(change.op);
      expect((await faultOf(() => service.preview({ version: 2, changes: [change as TopologyChange] }))).code)
        .toBe(fixed ? 'ACCOUNT_ROUTE_FIXED' : 'INVALID_ARGUMENT');
    }
  });

  it('只能直连的账号不能绑节点，虚拟机不可用时仍能选直连', async () => {
    const reason = '还不能在虚拟机里运行，只能直连';
    const { service } = await setup({ accounts: [account('dsh', 'd1', { directOnly: reason })],
      vmStatus: { kind: 'none', state: 'unsupported', reason: '本机不支持虚拟机' } });
    await applyChanges(service, 0, baselineV0);
    const member = { kind: 'account', type: 'dsh', accountId: 'd1' } as const;
    for (const change of [{ op: 'assign', member, nodeId: 'n1' }, { op: 'bind', member, namespaceId: 'ns1' }] as TopologyChange[]) {
      const impact = await service.preview({ version: 1, changes: [change] });
      expect(impact.blocked).toBe(reason);
      await faultOf(() => service.apply({ version: 1, changes: [change], token: impact.token }));
    }
    const { view } = await applyChanges(service, 1, [{ op: 'assign', member, direct: true }]);
    expect(view.members.find(m => m.label === 'dsh-d1')).toMatchObject({ namespaceId: 'direct', directOnly: reason });
  });

  it('网关故障时账号和浏览器出口均为 proxy fault，绝不回落 direct', async () => {
    const env = await setup({
      accounts: [account('claude', 'a1')],
      profiles: [{ profileId: 'p1', label: '浏览器', tabs: 1 }],
    });
    const { service, gatewayFake } = env;
    await applyChanges(service, 0, baselineV0);
    await applyChanges(service, 1, [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns1' },
      { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns1' },
    ]);
    gatewayFake.setFailure('start');
    const failure = await faultOf(() => service.network.ensure('ns1'));
    expect(failure.code).toBe('EGRESS_BLOCKED');
    const expected = { mode: 'proxy', label: '出口一', state: 'fault', reason: '网关或节点故障，已断网' };
    expect(service.bindings.info(refOf('claude', 'a1'))).toEqual(expected);
    expect(service.browserEgress.info('p1')).toEqual(expected);
  });

  it('VM 停止后账号和浏览器出口均为 proxy fault，绝不回落 direct', async () => {
    const env = await setup({
      accounts: [account('claude', 'a1')],
      profiles: [{ profileId: 'p1', label: '浏览器', tabs: 1 }],
    });
    const { service, vmFake } = env;
    await applyChanges(service, 0, baselineV0);
    await applyChanges(service, 1, [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns1' },
      { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns1' },
    ]);
    vmFake.setStatus({ kind: 'wsl2', state: 'stopped', version: '1' });
    const expected = { mode: 'proxy', label: '出口一', state: 'fault', reason: '网关或节点故障，已断网' };
    expect(service.bindings.info(refOf('claude', 'a1'))).toEqual(expected);
    expect(service.browserEgress.info('p1')).toEqual(expected);
  });

  it('节点测速、虚拟机操作、状态推送与错误信息不回显密钥', async () => {
    const pushes: { t: string; view: TopologyView }[] = [];
    const env = await setup({
      accounts: [account('claude', 'a1')],
      push: event => { pushes.push(event as { t: string; view: TopologyView }); },
      fetch: (async () => { throw new Error('fetch failed ' + LEGACY_URL); }) as unknown as typeof fetch,
    });
    const { service, gatewayFake, vmFake } = env;
    await applyChanges(service, 0, baselineV0);

    const view = await service.handle('GET', TOPOLOGY_ROUTES.view);
    expect(view.status).toBe(200);
    expect((view.body as TopologyView).version).toBe(1);

    service.lines = undefined;
    await service.lifecycle.start();
    const tested = await service.handle('POST', TOPOLOGY_ROUTES.test, { nodeId: 'n1' });
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({
      id: 'n1', state: 'ok', exit: { ip: '198.51.100.1', country: 'US', checkedAt: 111 },
    });
    expect(typeof (tested.body as { latencyMs: number }).latencyMs).toBe('number');
    expect(gatewayFake.starts).toHaveLength(1);
    expect(gatewayFake.gateways[0].stop).toHaveBeenCalled();
    expect(gatewayFake.removed).toHaveLength(1);

    gatewayFake.setFailure('verify');
    const failed = await service.handle('POST', TOPOLOGY_ROUTES.test, { nodeId: 'n2' });
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ id: 'n2', state: 'failed', latencyMs: null, error: '节点出口核验失败' });
    gatewayFake.setFailure(null);
    for (const nodeId of ['missing', 'bad id!']) {
      expect((await service.handle('POST', TOPOLOGY_ROUTES.test, { nodeId })).status).toBe(400);
    }

    const badNode = await service.handle('POST', TOPOLOGY_ROUTES.preview, {
      version: 1, changes: [{ op: 'node.add', id: 'n3', uri: 'not-a-node ' + LEGACY_SECRET }],
    });
    expect(badNode.status).toBe(400);
    expect(JSON.stringify(badNode.body)).not.toContain(LEGACY_SECRET);
    const badSub = await service.handle('POST', TOPOLOGY_ROUTES.preview, {
      version: 1, changes: [{ op: 'subscription.add', id: 's1', url: LEGACY_URL }],
    });
    expect(badSub.status).toBe(400);
    expect(JSON.stringify(badSub.body)).not.toContain(SUB_SECRET);
    expect(JSON.stringify(badSub.body)).not.toContain(LEGACY_URL);

    const stopped = await service.handle('POST', TOPOLOGY_ROUTES.vm, { action: 'stop' });
    expect(stopped.status).toBe(200);
    expect((stopped.body as { state: string }).state).toBe('stopped');
    expect(vmFake.stop).toHaveBeenCalled();
    const started = await service.handle('POST', TOPOLOGY_ROUTES.vm, { action: 'start' });
    expect(started.status).toBe(200);
    expect((started.body as { state: string }).state).toBe('running');
    expect(vmFake.ensure).toHaveBeenCalled();
    await flush();
    expect(pushes.some(p => p.t === 'engine.topology' && p.view.machine === 'local')).toBe(true);
    expect((await service.handle('POST', TOPOLOGY_ROUTES.vm, { action: 'bad' })).status).toBe(400);
    expect((await service.handle('POST', '/api/engine/unknown', {})).status).toBe(400);
    expect((await service.handle('POST', TOPOLOGY_ROUTES.preview)).status).toBe(400);

    await applyChanges(service, 1, [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns1' },
    ]);
    const netns = (await service.network.ensure('ns1')).netns;
    await service.close();
    expect(gatewayFake.gateways.at(-1)!.stop).toHaveBeenCalled();
    expect(gatewayFake.removed).toContain(netns);
    expect(service.network.state('ns1')).toBe('blocked');
  });

  it('配置损坏时阻止启动', async () => {
    const home = await tempHome();
    await writeFile(path.join(home, 'network-topology.json'), '{bad json');
    const gateFake = makeGate();
    const browserFake = makeBrowsers([], gateFake.order);
    const vmFake = makeVm();
    const e = await faultOf(() => TopologyService.open({
      machine: 'local', home,
      accounts: async () => [], sessions: makeSessions([]).api, browsers: browserFake.browsers,
      gate: gateFake.gate, vm: vmFake.vm,
      subscriptionFetch: (async () => { throw new Error('不应联网'); }) as unknown as typeof fetch,
      gateways: makeGatewayDriver().driver,
    }));
    expect(e.code).toBe('EGRESS_BLOCKED');
  });

  it('readOnly 下拒绝改绑账号，允许解除浏览器绑定，混合批次及启停虚拟机均 403', async () => {
    const home = await tempHome();
    const store = new TopologyStore(home);
    await store.write({
      version: 1,
      nodes: [
        { id: 'n1', name: 'N1', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.1', port: 1080 } },
        { id: 'n2', name: 'N2', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.2', port: 1080 } },
      ],
      subscriptions: [{ id: 's1', name: 'S1', url: 'https://sub.example/list', nodeCount: 0 }],
      namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
      bindings: [
        { kind: 'account', type: 'claude', accountId: 'a1', namespaceId: 'ns1' },
        { kind: 'account', type: 'kiro-cli', accountId: 'a2', namespaceId: 'ns1' },
        { kind: 'browser', profileId: 'p2', namespaceId: 'ns1' },
        { kind: 'browser', profileId: 'p1', namespaceId: 'ns1' },
      ],
    });
    const gateFake = makeGate();
    const browserFake = makeBrowsers([{ profileId: 'p1', label: '主浏览器', tabs: 0 }], gateFake.order);
    const vmFake = makeVm();
    const service = await TopologyService.open({
      machine: 'local', home, readOnly: true,
      accounts: async () => [
        account('claude', 'a1', { loginId: 'shared-1' }),
        account('kiro-cli', 'a2', { loginId: 'shared-1' }),
        account('codex', 'a3'),
      ],
      sessions: makeSessions([]).api, browsers: browserFake.browsers,
      gate: gateFake.gate, vm: vmFake.vm,
      subscriptionFetch: (async () => { throw new Error('不应联网'); }) as unknown as typeof fetch,
      gateways: makeGatewayDriver().driver,
    }, store);
    services.push(service);

    const viewRes = await service.handle('GET', TOPOLOGY_ROUTES.view);
    expect(viewRes.status).toBe(200);
    const view = viewRes.body as TopologyView;
    expect(view.readOnly).toBe(true);
    expect(view.members.find(m => m.member.kind === 'account' && m.member.accountId === 'a1')?.unbindOnly).toBe(true);
    expect(view.members.find(m => m.member.kind === 'account' && m.member.accountId === 'a3')?.unbindOnly).toBeUndefined();
    expect(view.members.find(m => m.member.kind === 'browser' && m.member.profileId === 'p1')?.unbindOnly).toBe(true);

    const diskBefore = await readFile(store.file, 'utf8');
    // 会产生或改动对应关系的 op、混合批次、启停虚拟机全部 403 且磁盘不变
    const forbiddenChanges: TopologyChange[][] = [
      [{ op: 'namespace.create', id: 'ns2', name: '新组', nodeId: 'n1' }],
      [{ op: 'namespace.rename', id: 'ns1', name: '改名' }],
      [{ op: 'namespace.remove', id: 'ns1' }],
      [{ op: 'namespace.node', id: 'ns1', nodeId: 'n2' }],
      [{ op: 'bind', member: { kind: 'account', type: 'codex', accountId: 'a3' }, namespaceId: 'ns1' }],
      [{ op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns1' }],
      [{ op: 'assign', member: { kind: 'account', type: 'codex', accountId: 'a3' }, nodeId: 'n1' }],
      [
        { op: 'assign', member: { kind: 'account', type: 'claude', accountId: 'a1' }, nodeId: null },
        { op: 'assign', member: { kind: 'account', type: 'codex', accountId: 'a3' }, nodeId: 'n2' },
      ],
      [
        { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: null },
        { op: 'namespace.rename', id: 'ns1', name: '混入' },
      ],
      [
        { op: 'node.rename', id: 'n1', name: 'N1X' },
        { op: 'bind', member: { kind: 'account', type: 'codex', accountId: 'a3' }, namespaceId: 'ns1' },
      ],
      [],
      [
        { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: null },
        { op: 'bind', member: { kind: 'account', type: 'codex', accountId: 'a3' }, namespaceId: 'ns1' },
      ],
    ];
    for (const changes of forbiddenChanges) {
      expect((await service.handle('POST', TOPOLOGY_ROUTES.preview, { version: 1, changes })).status).toBe(403);
      expect((await service.handle('POST', TOPOLOGY_ROUTES.apply, { version: 1, changes, token: 't' })).status).toBe(403);
    }
    for (const action of ['start', 'stop', 'other', undefined]) {
      expect((await service.handle('POST', TOPOLOGY_ROUTES.vm, { action })).status).toBe(403);
    }
    expect(vmFake.ensure).not.toHaveBeenCalled();
    expect(await readFile(store.file, 'utf8')).toBe(diskBefore);

    const unbindAcct: TopologyChange[] = [
      { op: 'bind', member: { kind: 'browser', profileId: 'p2' }, namespaceId: null },
    ];
    const pre1 = await service.handle('POST', TOPOLOGY_ROUTES.preview, { version: 1, changes: unbindAcct });
    expect(pre1.status).toBe(200);
    const impact1 = pre1.body as TopologyImpact;
    expect(impact1.blocked).toBeUndefined();
    expect(impact1.warnings).toContain('解除后该浏览器走本机网络');

    // 配置页的“不使用节点”与解除绑定等价
    const clear = await service.handle('POST', TOPOLOGY_ROUTES.preview, {
      version: 1, changes: [{ op: 'assign', member: { kind: 'account', type: 'claude', accountId: 'a1' }, nodeId: null }],
    });
    expect(clear).toMatchObject({ status: 409, body: { error: { code: 'ACCOUNT_ROUTE_FIXED' } } });

    // 写锁被外部占用时不写入
    const held = await acquireLock(store.file + '.lock', 'other');
    try {
      const locked = await service.handle('POST', TOPOLOGY_ROUTES.apply, { version: 1, changes: unbindAcct, token: impact1.token });
      expect(locked.status).toBe(409);
      expect(await readFile(store.file, 'utf8')).toBe(diskBefore);
    } finally {
      await held.release();
    }

    // 令牌用过一次后失效，重新预览并应用成功，版本加一
    const replayUsed = await service.handle('POST', TOPOLOGY_ROUTES.apply, { version: 1, changes: unbindAcct, token: impact1.token });
    expect(replayUsed.status).toBe(409);

    const pre1b = await service.handle('POST', TOPOLOGY_ROUTES.preview, { version: 1, changes: unbindAcct });
    expect(pre1b.status).toBe(200);
    const token1b = (pre1b.body as TopologyImpact).token;
    const app1 = await service.handle('POST', TOPOLOGY_ROUTES.apply, { version: 1, changes: unbindAcct, token: token1b });
    expect(app1.status).toBe(200);
    expect((app1.body as TopologyView).version).toBe(2);
    // 令牌一次有效
    expect((await service.handle('POST', TOPOLOGY_ROUTES.apply, { version: 2, changes: unbindAcct, token: token1b })).status).toBe(409);
    // 版本过期返回 409
    expect((await service.handle('POST', TOPOLOGY_ROUTES.preview, { version: 1, changes: unbindAcct })).status).toBe(409);

    // 浏览器解除：预览带“解除后该浏览器走本机网络”，应用后版本加一并落盘确认
    const unbindBrowser: TopologyChange[] = [
      { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: null },
    ];
    const pre2 = await service.handle('POST', TOPOLOGY_ROUTES.preview, { version: 2, changes: unbindBrowser });
    expect(pre2.status).toBe(200);
    const impact2 = pre2.body as TopologyImpact;
    expect(impact2.warnings).toContain('解除后该浏览器走本机网络');
    const app2 = await service.handle('POST', TOPOLOGY_ROUTES.apply, { version: 2, changes: unbindBrowser, token: impact2.token });
    expect(app2.status).toBe(200);
    expect((app2.body as TopologyView).version).toBe(3);

    const reread = await new TopologyStore(home).read();
    expect(reread.version).toBe(3);
    expect(reread.bindings.map(b => b.kind)).toEqual(['account', 'account']);
  });

  describe('虚拟机启停统一经由 VmLifecycle', () => {
    const off: EngineVmStatus = { kind: 'wsl2', state: 'stopped', version: '1' };
    const act = (service: TopologyService, action: string) => service.handle('POST', TOPOLOGY_ROUTES.vm, { action });

    it('打开拓扑不自动启动虚拟机，手动 start / install / stop 经由 lifecycle', async () => {
      const { service, vmFake } = await setup({ vmStatus: off });
      expect(vmFake.ensure).not.toHaveBeenCalled();

      expect((await act(service, 'start')).status).toBe(200);
      expect(vmFake.ensure).toHaveBeenCalledTimes(1);
      expect((await service.view()).vm.state).toBe('running');

      expect((await act(service, 'stop')).status).toBe(200);
      expect(vmFake.stop).toHaveBeenCalledTimes(1);
      expect((await service.view()).vm.state).toBe('stopped');

      expect((await act(service, 'bad')).status).toBe(400);
    });

    it('手动启动失败返回 503 且不改变已停机状态', async () => {
      const { service, vmFake } = await setup({ vmStatus: off });
      vmFake.ensure.mockRejectedValueOnce(new Error('boom'));
      expect((await act(service, 'start')).status).toBe(503);
      expect((await service.view()).vm.state).toBe('stopped');
    });

    it('只读配置不自动打开虚拟机，且只允许 install 动作', async () => {
      const home = await tempHome();
      const fake = makeVm(off);
      const service = await TopologyService.open({
        machine: 'local', home, readOnly: true, accounts: async () => [], sessions: makeSessions([]).api,
        browsers: makeBrowsers([], []).browsers, gate: makeGate().gate, vm: fake.vm,
        subscriptionFetch: fetch, gateways: makeGatewayDriver().driver,
      });
      services.push(service);
      expect(fake.ensure).not.toHaveBeenCalled();
      expect((await act(service, 'install')).status).toBe(200);
      expect(fake.ensure).toHaveBeenCalledTimes(1);
    });
  });

  describe('只读配置下管理虚拟机和节点', () => {
    async function open(vm: ReturnType<typeof makeVm>) {
      const home = await tempHome();
      const gateways = makeGatewayDriver();
      const service = await TopologyService.open({
        machine: 'local', home, readOnly: true, accounts: async () => [account('codex', 'a1')],
        sessions: makeSessions([]).api, browsers: makeBrowsers([], []).browsers, gate: makeGate().gate, vm: vm.vm,
        subscriptionFetch: (async () => new Response('socks5://203.0.113.9:1080#S9')) as unknown as typeof fetch,
        gateways: gateways.driver,
      });
      services.push(service);
      const store = new TopologyStore(home, 'global');
      const library = new LineService(store, await store.read(), service, () => new Map(), () => true);
      const change = async (...changes: LineChange[]) => {
        const request = { version: library.config.version, changes };
        return library.apply({ ...request, token: (await library.preview(request)).token });
      };
      return { home, service, gateways, change };
    }

    it('节点和订阅的增删改都能用，始终不产生绑定', async () => {
      const { home, change } = await open(makeVm({ kind: 'wsl2', state: 'missing' }));
      await change({ op: 'node.add', id: 'n1', uri: 'socks5://203.0.113.3:1080#N1' });
      expect((await change({ op: 'node.rename', id: 'n1', name: '新名' })).nodes[0].name).toBe('新名');
      await change({ op: 'subscription.add', id: 's1', url: 'https://sub.example/list' });
      expect((await change({ op: 'subscription.refresh', id: 's1' })).nodes).toHaveLength(2);
      await change({ op: 'subscription.remove', id: 's1' });
      expect((await change({ op: 'node.remove', id: 'n1' })).nodes).toEqual([]);
      const saved = await new TopologyStore(home).read();
      expect(saved.bindings).toEqual([]);
      expect(saved.namespaces).toEqual([]);
    });

    it('安装走 VmLifecycle；失败返回真实原因且不停机，需要重启不算失败', async () => {
      const fake = makeVm({ kind: 'wsl2', state: 'missing' });
      const { service } = await open(fake);
      const install = () => service.handle('POST', TOPOLOGY_ROUTES.vm, { action: 'install' });
      expect(await install()).toMatchObject({ status: 200, body: { state: 'running' } });
      expect(fake.stop).not.toHaveBeenCalled();

      // 停掉后再测安装失败路径
      await service.lifecycle.stop();
      expect(fake.stop).toHaveBeenCalledTimes(1);

      const status = vi.spyOn(fake.vm, 'status');
      fake.ensure.mockRejectedValue(new Error('internal D:/secret'));
      status.mockResolvedValue({ kind: 'wsl2', state: 'fault', reason: '已取消管理员确认，WSL 组件没有安装' });
      expect(await install()).toMatchObject({ status: 503, body: { error: { message: '已取消管理员确认，WSL 组件没有安装' } } });
      status.mockResolvedValue({ kind: 'wsl2', state: 'fault' });
      const generic = await install();
      expect(generic.status).toBe(503);
      expect(JSON.stringify(generic.body)).not.toContain('secret');
      expect(fake.stop).toHaveBeenCalledTimes(1);
      status.mockResolvedValue({ kind: 'wsl2', state: 'missing', needs: 'restart', reason: '重启' });
      expect(await install()).toMatchObject({ status: 200, body: { needs: 'restart' } });
    });

    it('测速持有 node-test 占用，全部测完归零；没装好时提示先安装', async () => {
      const fake = makeVm({ kind: 'wsl2', state: 'missing' });
      const { service, gateways, change } = await open(fake);
      await change({ op: 'node.add', id: 'n1', uri: 'socks5://203.0.113.3:1080#N1' },
        { op: 'node.add', id: 'n2', uri: 'socks5://203.0.113.4:1080#N2' });
      const test = (nodeId: string) => service.handle('POST', TOPOLOGY_ROUTES.test, { nodeId });
      const status = vi.spyOn(fake.vm, 'status');
      for (const vm of [{ state: 'missing' }, { state: 'stopped' }] as const) {
        status.mockResolvedValue({ kind: 'wsl2', ...vm });
        expect(await test('n1')).toMatchObject({ status: 503 });
        expect(fake.ensure).not.toHaveBeenCalled();
      }
      expect((await service.view()).nodes[0].state).not.toBe('failed');
      expect(service.lifecycle.activeUses()).toBe(0);
      fake.stop.mockClear();

      status.mockRestore();
      fake.setStatus({ kind: 'wsl2', state: 'stopped', version: '1' });
      await service.lifecycle.start();
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const start = gateways.driver.start;
      gateways.driver.start = async (netns, proxy) => {
        if (proxy !== 'direct' && proxy.server === '203.0.113.4') await hold;
        return start(netns, proxy);
      };
      const slow = test('n2');
      expect(await test('n1')).toMatchObject({ status: 200, body: { state: 'ok' } });
      // n2 仍在测速，占用大于 0
      expect(service.lifecycle.activeUses()).toBeGreaterThan(0);
      expect(fake.stop).not.toHaveBeenCalled();
      release();
      expect(await slow).toMatchObject({ status: 200, body: { state: 'ok' } });
      expect(service.lifecycle.activeUses()).toBe(0);
    });
  });

  it('账号与浏览器已删除的残留绑定在只读和可写配置下均可见且可解除，禁止绑定到 Namespace', async () => {
    for (const readOnly of [true, false]) {
      const home = await tempHome();
      const store = new TopologyStore(home);
      await store.write({
        version: 1,
        nodes: [{ id: 'n1', name: 'N1', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.1', port: 1080 } }],
        subscriptions: [],
        namespaces: [
          { id: 'ns1', name: '出口一', nodeId: 'n1' },
          { id: 'ns2', name: '出口二', nodeId: 'n1' },
        ],
        bindings: [
          { kind: 'account', type: 'codex', accountId: 'gone-a', namespaceId: 'ns1' },
          { kind: 'browser', profileId: 'gone-b', namespaceId: 'ns1' },
        ],
      });
      const gateFake = makeGate();
      const browserFake = makeBrowsers([], gateFake.order);
      const service = await TopologyService.open({
        machine: 'local', home, readOnly,
        accounts: async () => [],
        sessions: makeSessions([]).api, browsers: browserFake.browsers,
        gate: gateFake.gate, vm: makeVm().vm,
        subscriptionFetch: (async () => { throw new Error('不应联网'); }) as unknown as typeof fetch,
        gateways: makeGatewayDriver().driver,
      }, store);
      services.push(service);

      const view = await service.view();
      expect(view.members).toEqual(expect.arrayContaining([
        expect.objectContaining({ member: { kind: 'account', type: 'codex', accountId: 'gone-a' }, missing: true, unbindOnly: true }),
        expect.objectContaining({ member: { kind: 'browser', profileId: 'gone-b' }, missing: true, unbindOnly: true }),
      ]));

      // 不能把残留绑定改绑到其他 Namespace（只读 403，可写 400）
      const bindGone = await service.handle('POST', TOPOLOGY_ROUTES.preview, {
        version: 1,
        changes: [{ op: 'bind', member: { kind: 'account', type: 'codex', accountId: 'gone-a' }, namespaceId: 'ns2' }],
      });
      expect(bindGone.status).toBe(readOnly ? 403 : 409);

      // 残留账号通过删除流程内部清除，浏览器仍可解除。
      const unbind: TopologyChange[] = [
        { op: 'bind', member: { kind: 'browser', profileId: 'gone-b' }, namespaceId: null },
      ];
      const pre = await service.handle('POST', TOPOLOGY_ROUTES.preview, { version: 1, changes: unbind });
      expect(pre.status).toBe(200);
      const impact = pre.body as TopologyImpact;
      // 虚拟机账号解除绑定后会被阻断，不会走本机网络
      expect(impact.warnings).toEqual(['解除后该浏览器走本机网络']);
      const app = await service.handle('POST', TOPOLOGY_ROUTES.apply, { version: 1, changes: unbind, token: impact.token });
      expect(app.status).toBe(200);
      const orphan = refOf('codex', 'gone-a');
      await service.clearNetworkBinding(orphan, { expected: await service.readNetworkBinding(orphan) });
      expect((await new TopologyStore(home).read()).bindings).toEqual([]);
    }
  });

  it('主动关闭虚拟机后出口回到 idle，RuntimePlacement.prepare 会重建并重新核验；核验失败仍阻断，missing 与异常退出仍是 fault', async () => {
    const env = await setup({
      accounts: [account('claude', 'a1')],
      profiles: [{ profileId: 'p1', label: '浏览器', tabs: 1 }],
    });
    const { service, vmFake, gatewayFake } = env;
    await applyChanges(service, 0, baselineV0);
    await applyChanges(service, 1, [
      { op: 'bind', member: { kind: 'account', type: 'claude', accountId: 'a1' }, namespaceId: 'ns1' },
      { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: 'ns1' },
    ]);

    const ref = refOf('claude', 'a1');
    const placement = new RuntimePlacement(
      {
        machine: 'local',
        bindings: service.bindings,
        route: { routeOf: () => ({ place: 'vm', via: 'node', nodeId: 'n1' }), onChange: service.bindings.onChange },
        sandbox: { network: service.network, host: { open: async () => { throw Error('不得创建账号沙箱'); } } } as unknown as SandboxOptions,
      },
      () => ({} as EngineAdapter),
      () => ({} as HostServices),
    );

    // 首次 prepare 启动网关并核验通过
    expect(await placement.prepare(ref)).toEqual({ mode: 'vm', namespaceId: 'ns1' });
    expect(service.bindings.info(ref)).toMatchObject({ mode: 'proxy', label: '出口一', state: 'ok' });
    const firstNetns = gatewayFake.starts[0].netns;

    // 主动关闭虚拟机：出口回到 idle（不是 fault），文案按现有定义无 reason
    const stopped = await service.handle('POST', TOPOLOGY_ROUTES.vm, { action: 'stop' });
    expect(stopped.status).toBe(200);
    expect(service.bindings.info(ref)).toEqual({ mode: 'proxy', label: '出口一', state: 'idle', reason: undefined });
    expect(service.browserEgress.info('p1')).toEqual({ mode: 'proxy', label: '出口一', state: 'idle', reason: undefined });

    // 再次 prepare：从 idle 触发 network.ensure 重建新 netns 并重新核验
    expect(await placement.prepare(ref)).toEqual({ mode: 'vm', namespaceId: 'ns1' });
    expect(gatewayFake.starts).toHaveLength(2);
    expect(gatewayFake.starts[1].netns).not.toBe(firstNetns);
    expect(service.bindings.info(ref)).toMatchObject({ mode: 'proxy', state: 'ok' });

    // 主动关闭后若下次核验失败，仍阻断并标记 fault
    const done = service.beginIntentionalStop();
    try { await vmFake.vm.stop(); } finally { done(); }
    expect(service.bindings.info(ref).state).toBe('idle');
    gatewayFake.setFailure('verify');
    await expect(placement.prepare(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(service.bindings.info(ref)).toMatchObject({ mode: 'proxy', state: 'fault' });

    // 恢复核验后，异常退出（未经过主动停机）和 missing 仍标为 fault，prepare 不会重连
    gatewayFake.setFailure(null);
    const done2 = service.beginIntentionalStop();
    try { await vmFake.vm.stop(); } finally { done2(); }
    expect(await placement.prepare(ref)).toEqual({ mode: 'vm', namespaceId: 'ns1' });

    vmFake.setStatus({ kind: 'wsl2', state: 'stopped', version: '1' });
    expect(service.bindings.info(ref)).toMatchObject({ mode: 'proxy', state: 'fault' });
    const startsBeforeCrash = gatewayFake.starts.length;
    await expect(placement.prepare(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(gatewayFake.starts).toHaveLength(startsBeforeCrash);

    vmFake.setStatus({ kind: 'wsl2', state: 'running', version: '1' });
    expect(await placement.prepare(ref)).toEqual({ mode: 'vm', namespaceId: 'ns1' });
    vmFake.setStatus({ kind: 'wsl2', state: 'missing' });
    expect(service.bindings.info(ref)).toMatchObject({ mode: 'proxy', state: 'fault' });
    const startsBeforeMissing = gatewayFake.starts.length;
    await expect(placement.prepare(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(gatewayFake.starts).toHaveLength(startsBeforeMissing);
  });
});
