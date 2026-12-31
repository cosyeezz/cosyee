import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { withVmStart } from '../../vm/startScope.js';
import { LoginTargets } from '../../accounts/loginTargets.js';
import { loginSandbox } from '../../accounts/loginSandbox.js';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountRef, EgressInfo } from '@cosyee/shared';
import {
  fault, type DriverContext, type DriverStart, type EgressBindings, type EngineDriver, type Link,
  type SandboxHost,
} from '../contract.js';
import { forwardFetch } from './forward.js';
import { createEngineRegistry, type RuntimeRegistry, type SandboxClient } from './index.js';
import { fakeAdapter } from './fake-adapter.js';
import { memoryPair } from './fake-link.js';
import { testMailbox } from '../testing/mailbox.js';
import { createTestResources } from './testing.js';
import { NamespaceNetworks } from '../../egress/network.js';
import { memoryLink, waitFor } from '../../vm/testkit.js';

const machine = 'local';
const ref = { machine, type: 'scripted', accountId: 'a' };
const cwd = join(tmpdir(), 'project');
const paths = { toGuest: (p: string) => '/guest/' + p.slice(tmpdir().length).replaceAll('\\', '/'),
  toHost: (p: string) => p.startsWith('/guest/') ? join(tmpdir(), p.slice(7)) : null };
const cleanups: RuntimeRegistry[] = [];
const clientSockets: Socket[] = [];
const serverCleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const registry of cleanups.splice(0)) await registry.dispose();
  for (const socket of clientSockets.splice(0)) socket.destroy();
  await Promise.all(serverCleanups.splice(0).map(close => close()));
});

function setup(pair: readonly Link[] = memoryPair()) {
  const f = fakeAdapter();
  let namespaceId: string | null = 'space';
  let info: EgressInfo = { mode: 'proxy', state: 'ok' };
  let ensureNetwork = async (_id: string, _o?: { startVm?: boolean }) => { change('ok'); return { netns: 'test' }; };
  const listeners = new Set<(refs: AccountRef[]) => void>();
  const bindings: EgressBindings = {
    namespaceOf: () => namespaceId,
    info: () => info,
    onChange(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  function change(state: EgressInfo['state'], id: string | null = namespaceId) {
    namespaceId = id;
    info = { mode: id === null ? 'direct' : 'proxy', state };
    for (const listener of listeners) listener([ref]);
  }
  const [link, guest] = pair;
  const mount = vi.fn(async () => {});
  const close = vi.fn(async () => { link.close(); });
  const open = vi.fn<SandboxHost['open']>(async () => ({ link, mount, close }));
  const hostFetch = vi.fn<typeof fetch>(async () => new Response('host'));
  const hostSpawn = vi.fn<DriverContext['spawn']>(() => { throw fault('INTERNAL', '误用直连'); });
  const vmFetch = vi.fn<typeof fetch>(async () => new Response('vm'));
  const vmSpawn = vi.fn<NonNullable<SandboxClient['spawn']>>(async () => { throw fault('CANCELLED', '模拟取消'); });
  const adapter = f.adapter;
  const create = adapter.createDriver;
  const hostDriver = vi.spyOn(adapter, 'createDriver');
  const site = vi.spyOn(adapter, 'site').mockImplementation(async (_, where) => ({
    home: where === 'host' ? tmpdir() : '/home/user', env: {}, mounts: [], loopback: [1234],
  }));
  adapter.guestInstall = async () => ({ kind: 'npm', package: 'fake', version: '1', bin: 'fake' });
  const extra = { host: join(tmpdir(), 'history'), guest: '/history', mode: 'rw' as const };
  adapter.projectMounts = async () => [extra];
  const resources = createTestResources();
  const resource = { host: join(tmpdir(), 'skill'), guest: '/skill', mode: 'ro' as const };
  const resolve = resources.resolve;
  resources.resolve = async (o) => ({ ...await resolve(o), mounts: [resource] });
  const starts: DriverStart[] = [];
  const release = vi.fn<EngineDriver['release']>(async () => {});
  const registry: RuntimeRegistry = createEngineRegistry({ machine, bindings, database: ':memory:', resources,
    createMailbox: testMailbox(() => registry),
    route: {
      routeOf: () => namespaceId === null
        ? { place: 'host' }
        : namespaceId === 'direct'
          ? { place: 'vm', via: 'direct' }
          : namespaceId
            ? { place: 'vm', via: 'node', nodeId: namespaceId }
            : { place: 'vm', via: 'unset' },
      onChange: bindings.onChange,
    },
    spawn: hostSpawn, fetch: hostFetch, sandbox: {
      host: { open }, paths, vmUse: { acquire: async () => ({ release() {} }) },
      network: { ensure: (id, o) => ensureNetwork(id, o) },
      async connect(_link, host) {
        const driver = await create({ host, workDir: '/work', log() {}, platform: 'linux', machine,
          spawn: hostSpawn, fetch: vmFetch });
        const start = driver.start;
        driver.start = (spec, emit) => { starts.push(spec); return start(spec, emit); };
        driver.release = release;
        return { driver, fetch: vmFetch, spawn: vmSpawn };
      },
    },
  });
  cleanups.push(registry);
  registry.register(adapter);
  return { ...f, registry, change, setEnsure(fn: typeof ensureNetwork) { ensureNetwork = fn; }, open, mount, close, site, hostFetch, hostSpawn, hostDriver, vmFetch, vmSpawn,
    release, starts, guest, extra, resource, p: registry.placement };
}

it('后台作用域不能由内层开机请求放宽，停机止于租约，运行时网络和沙箱也不申请开机', async () => {
  const { registry, p, change, open } = setup();
  const sandbox = registry.options.sandbox!;
  const stage = sandbox.host.stageBootMounts = vi.fn(async () => () => {});
  const acquire = vi.spyOn(sandbox.vmUse, 'acquire').mockRejectedValueOnce(fault('vm_not_running', '虚拟机未运行'));
  const ensure = vi.spyOn(sandbox.network!, 'ensure');
  const read = () => withVmStart(false, () => withVmStart(true, () => p.driver(ref, { startVm: true })));
  change('idle');
  await expect(read()).rejects.toMatchObject({ code: 'vm_not_running' });
  expect(open).not.toHaveBeenCalled();
  expect(ensure).not.toHaveBeenCalled();
  await read();
  expect(acquire.mock.calls.map(([, opts]) => opts.start)).toEqual([false, false]);
  expect(stage).not.toHaveBeenCalled();
  expect(ensure).toHaveBeenCalledWith('space', { startVm: false });
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ startVm: false }));
});

it('仅前台开机申请本次账号挂载，同一 key 打开，换线时撤销并拒绝旧请求', async () => {
  const { registry, p, change, open, hostFetch } = setup();
  const release = vi.fn();
  const stage = vi.fn<NonNullable<SandboxHost['stageBootMounts']>>(async () => release);
  registry.options.sandbox!.host.stageBootMounts = stage;
  change('idle');
  await p.prepare(ref, { startVm: false });
  expect(stage).not.toHaveBeenCalled();
  change('idle');
  await p.prepare(ref);
  await p.driver(ref);
  expect(stage).toHaveBeenCalledWith(open.mock.calls[0]![0].key, []);
  expect(release).toHaveBeenCalledOnce();
  change('idle');
  stage.mockImplementationOnce(async () => { change('idle', 'changed'); return release; });
  await expect(p.prepare(ref)).rejects.toThrow();
  expect(release).toHaveBeenCalledTimes(2);
  expect(hostFetch).not.toHaveBeenCalled();
});

it('同 namespace 跨机隔离安装、网络、后台占用与已缓存驱动，不回退根机', async () => {
  const { registry, p, change, open, hostFetch } = setup();
  const root = registry.options.sandbox!;
  const selectedOpen = vi.fn(root.host.open);
  const guestInstall = vi.fn(async () => ({ kind: 'npm' as const, package: 'selected', version: '1', bin: 'selected' }));
  const acquire = vi.fn(root.vmUse.acquire);
  const ensure = vi.fn(root.network!.ensure);
  const selected = { ...root, guestInstall, host: { open: selectedOpen }, vmUse: { acquire }, network: { ensure } };
  const rootOpen = vi.fn(async () => { throw Error('误用根机'); });
  root.host.open = rootOpen;
  let vmId: string | undefined = 'second';
  registry.options.route.routeOf = () => ({ place: 'vm', via: 'node', nodeId: 'shared', vmId });
  registry.options.forVm = id => id === 'second' ? { sandbox: selected } : {};
  change('idle');
  expect(await (await p.vmFetch(ref, 'https://example.invalid')).text()).toBe('vm');
  expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ kind: 'background' }), expect.objectContaining({ start: false }));
  expect(ensure).toHaveBeenCalledWith('space', { startVm: false });
  expect(guestInstall).toHaveBeenCalledWith(ref.type);
  expect(selectedOpen).toHaveBeenCalledWith(expect.objectContaining({ startVm: false }));
  const previous = p.resolve(ref);
  await p.driver(ref);
  expect(open).toHaveBeenCalledTimes(1);
  vmId = 'missing';
  expect(() => p.check(ref, previous)).toThrow();
  await expect(p.driver(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  vmId = undefined;
  await expect(p.driver(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  expect(rootOpen).not.toHaveBeenCalled();
  expect(hostFetch).not.toHaveBeenCalled();
});

it('未入库的临时登录按目标实例查网络与安装，不查根机适配器', async () => {
  const home = await mkdtemp(join(tmpdir(), 'login-routing-'));
  vi.stubEnv('COSYEE_HOME', home);
  const controller = new AbortController();
  try {
    const { registry, vmFetch, close } = setup();
    const root = registry.options.sandbox!;
    const loginTargets = new LoginTargets(() => {});
    const network = Object.assign(Object.create(NamespaceNetworks.prototype), { loginTargets });
    const account = { machine, type: 'pi', accountId: 'temporary' };
    loginTargets.register({ ...account, flowId: 'flow', attempt: 1, generation: 1, signal: controller.signal,
      dir: join(home, 'engine-isolated', 'accounts', 'pi', account.accountId),
      route: { place: 'vm', vmId: 'second', via: 'direct' },
      execution: { browser: 'none', command: 'pi', port: null, args: () => [],
        site: () => ({ home: '/home/user', env: {}, mounts: [] }) } });
    const guestInstall = vi.fn(async () => ({ kind: 'npm' as const, package: 'selected', version: '1', bin: 'pi' }));
    const select = vi.fn(() => ({ sandbox: { ...root, network, guestInstall } }));
    const login = loginSandbox(machine, undefined, {} as never, async () => { throw Error('误用根机'); }, select);
    await login.fetch('pi', account.accountId, 'https://example.invalid', {});
    expect(select).toHaveBeenCalledWith(account);
    expect(guestInstall).toHaveBeenCalledWith('pi');
    expect(vmFetch).toHaveBeenCalledOnce();
    controller.abort();
    expect(close).toHaveBeenCalledOnce();
    await expect(login.fetch('pi', account.accountId, 'https://example.invalid', {})).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  } finally {
    controller.abort();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

async function echoServer() {
  let connections = 0;
  let closed = 0;
  const accepted = new Set<Socket>();
  const server = createServer((socket) => {
    connections++;
    accepted.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => {
      closed++;
      accepted.delete(socket);
    });
    socket.pipe(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  serverCleanups.push(async () => {
    for (const socket of [...accepted]) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, connections: () => connections, closed: () => closed };
}

async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function connectTcp(port: number) {
  const socket = connect({ host: '127.0.0.1', port });
  clientSockets.push(socket);
  socket.on('error', () => {});
  await new Promise<void>((resolve, reject) => {
    const fail = (err: Error) => { socket.off('connect', ok); reject(err); };
    const ok = () => { socket.off('error', fail); resolve(); };
    socket.once('error', fail);
    socket.once('connect', ok);
  });
  return socket;
}

function forwardTo(stream: Duplex, port: number) {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
  clientSockets.push(socket);
  socket.on('error', () => stream.destroy());
  stream.on('error', () => socket.destroy());
  stream.once('close', () => socket.destroy());
  socket.once('close', () => stream.destroy());
  stream.pipe(socket).pipe(stream);
}

function nextData(socket: Socket) {
  return new Promise<string>((resolve) => {
    socket.once('data', (chunk) => resolve(chunk.toString()));
  });
}

describe('账号放置', () => {
  it('响应体读取出错与取消同时发生只释放一次', async () => {
    const release = vi.fn();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { source = c; } });
    const response = await forwardFetch({ enter: async () => release }, ref, undefined, async () => new Response(body));
    const reader = response.body!.getReader();
    const pending = reader.read();
    source.error(new Error('断流'));
    await expect(reader.cancel()).rejects.toThrow('断流');
    expect((await pending).done).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(['read', 'cancel'])('后台响应体 %s 前保持租约，结束后只释放一次', async action => {
    const f = setup();
    const release = vi.fn();
    f.registry.options.sandbox!.vmUse.acquire = async () => ({ release });
    const response = await f.p.vmFetch(ref, 'https://example.invalid/');
    expect(release).not.toHaveBeenCalled();
    if (action === 'read') expect(await response.text()).toBe('vm');
    else await response.body!.cancel();
    expect(release).toHaveBeenCalledOnce();
  });

  it('后台探测进程退出前保持租约，退出后只释放一次', async () => {
    const f = setup();
    const release = vi.fn();
    const sandbox = f.registry.options.sandbox!;
    sandbox.vmUse.acquire = async () => ({ release });
    const connect = sandbox.connect!;
    let exit!: () => void;
    const exited = new Promise<{ code: number; signal: null }>(resolve => {
      exit = () => resolve({ code: 0, signal: null });
    });
    sandbox.connect = async (...args) => ({ ...await connect(...args),
      backgroundSpawn: async () => ({ child: {} as never, pid: 1, exited, stop: async () => exit() }),
    });
    const proc = await f.p.vmProbe(ref, 'fake', []);
    expect(release).not.toHaveBeenCalled();
    exit();
    await proc.exited;
    expect(release).toHaveBeenCalledOnce();
  });

  it('本机账号在申请租约前拒绝后台请求和探测', async () => {
    const f = setup();
    f.change('ok', null);
    const acquire = vi.spyOn(f.registry.options.sandbox!.vmUse, 'acquire');
    await expect(f.p.vmFetch(ref, 'https://example.invalid/')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    await expect(f.p.vmProbe(ref, 'fake', [])).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(acquire).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.vmFetch).not.toHaveBeenCalled();
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
    expect(f.vmSpawn).not.toHaveBeenCalled();
  });

  it('后台占用期间更换出口即拒绝，释放占用且不访问新旧网络', async () => {
    const f = setup();
    const release = vi.fn();
    f.registry.options.sandbox!.vmUse.acquire = async () => {
      f.change('ok', 'other');
      return { release };
    };
    await expect(f.p.vmFetch(ref, 'https://example.invalid/')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(release).toHaveBeenCalledOnce();
    expect(f.vmFetch).not.toHaveBeenCalled();
    expect(f.hostFetch).not.toHaveBeenCalled();
  });

  it('后台沙箱缺少网络时不借用本机请求', async () => {
    const f = setup();
    const sandbox = f.registry.options.sandbox!;
    const connect = sandbox.connect!;
    sandbox.connect = async (...args) => ({ ...await connect(...args), fetch: undefined });
    await expect(f.p.vmFetch(ref, 'https://example.invalid/')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(f.hostFetch).not.toHaveBeenCalled();
  });

  it.each(['blocked', 'fault', 'applying'] as const)('%s 拒绝全部出口并且不启动直连', async (state) => {
    const f = setup();
    const port = await freePort();
    // 正在切换节点时出口层拒绝建立网关
    f.setEnsure(async () => { throw fault('EGRESS_BLOCKED', '网络不可用，已断网'); });
    f.change(state);
    const engine = await f.registry.get(ref.type);
    for (const work of [
      () => engine.open({ cwd }), () => engine.quota(), () => engine.models(), () => f.p.driver(ref),
      () => f.p.fetch(ref, 'https://fake.invalid'), () => f.p.spawn(ref, 'fake', []), () => f.p.mount(ref, []),
      () => f.p.forwardLogin(ref, port),
    ]) await expect(work()).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(f.open).not.toHaveBeenCalled();
    expect(f.hostDriver).not.toHaveBeenCalled();
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
    expect(f.registry.gate.holders(ref)).toEqual([]);
  });

  it('未预热的虚拟机会话清单也按客体解析，文件和图片映射而正文不改写', async () => {
    const f = setup();
    const engine = await f.registry.get(ref.type);
    const s = await engine.open({ cwd });
    const mcp = vi.fn(async () => []);
    Object.assign(f.registry.resources, { liveInventoryOnly: true, mcp });
    await engine.mcp({ sessionId: s.sessionId });
    expect(mcp).toHaveBeenCalledWith(expect.objectContaining({ paths }), null);
    const file = join(cwd, 'file'), image = join(cwd, 'image.png');
    await s.send({ messageId: 'mixed', content: [
      { type: 'file', path: file }, { type: 'image', path: image }, { type: 'text', text: image },
    ] });
    expect(f.lastRequest()?.messages[0].content).toEqual([
      { type: 'file', path: paths.toGuest(file) }, { type: 'image', path: paths.toGuest(image) }, { type: 'text', text: image },
    ]);
  });

  it('资源已声明只读挂载项目目录时，不再追加可写挂载', async () => {
    const f = setup();
    const readonly = { host: cwd, guest: paths.toGuest(cwd), mode: 'ro' as const };
    await f.p.mount(ref, [readonly], cwd);
    expect(f.mount).toHaveBeenLastCalledWith([f.extra, readonly]);
    await f.p.mount(ref, [f.resource], cwd);
    expect(f.mount).toHaveBeenLastCalledWith([{ ...readonly, mode: 'rw' }, f.extra, f.resource]);
  });

  it('idle 启动核验，复用账号沙箱，挂项目及资源，历史保留宿主路径', async () => {
    const f = setup();
    f.change('idle');
    const engine = await f.registry.get(ref.type);
    const [s] = await Promise.all([engine.open({ cwd }), engine.quota()]);
    expect((await s.info()).paths).toContainEqual({ host: cwd, guest: paths.toGuest(cwd) });
    expect(f.open).toHaveBeenCalledTimes(1);
    expect(f.site).toHaveBeenCalledWith('a', 'sandbox');
    expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ namespaceId: 'space', type: ref.type,
      site: expect.objectContaining({ loopback: [1234] }) }));
    const file = join(cwd, 'file');
    await s.send({ messageId: 'one', content: [{ type: 'file', path: file }] });
    expect(f.mount).toHaveBeenCalledWith([{ host: cwd, guest: paths.toGuest(cwd), mode: 'rw' }, f.extra, f.resource]);
    expect(f.starts[0]).toMatchObject({ cwd: paths.toGuest(cwd), account: { home: '/home/user' } });
    expect(f.lastRequest()?.messages[0].content).toEqual([{ type: 'file', path: paths.toGuest(file) }]);
    expect((await s.history()).entries[0]).toMatchObject({ content: [{ path: file }] });
    expect((await s.info()).paths).toContainEqual({ host: cwd, guest: paths.toGuest(cwd) });
    expect(await (await f.p.fetch(ref, 'https://fake.invalid')).text()).toBe('vm');
    await expect(f.p.spawn(ref, 'fake', [])).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.vmSpawn).toHaveBeenCalledOnce();
    expect(f.hostDriver).not.toHaveBeenCalled();
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
    f.change('fault');
    expect(s.state().egress.state).toBe('fault');
    await expect(s.send({ messageId: 'two', content: [{ type: 'text', text: 'x' }] }))
      .rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    await f.registry.gate.exclusive(ref, '移出', async () => {
      expect(f.release).toHaveBeenCalledOnce();
      expect(f.close).toHaveBeenCalledOnce();
      f.change('ok', null);
    });
    await s.warm();
    expect(f.hostDriver).toHaveBeenCalledOnce();
    expect((await s.info()).paths).toBeUndefined();
  });

  it('后台读取正在建立网关时，真实发送等同一次结果，不被拒绝', async () => {
    const f = setup();
    let created!: (netns: string) => void;
    const create = vi.fn((_o?: { startVm?: boolean }) => new Promise<string>(resolve => { created = resolve; }));
    const networks = new NamespaceNetworks({
      hold: async () => ({ release() {} }), create, remove: async () => {},
      start: async () => ({
        exited: new Promise<void>(() => {}), stop: async () => {},
        verify: async () => ({ ip: '198.51.100.1', country: 'US', checkedAt: 1 }),
      }),
    }, () => ({
      version: 1, subscriptions: [], bindings: [],
      nodes: [{ id: 'n1', name: '节点', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.9', port: 1080 } }],
      namespaces: [{ id: 'space', name: '出口', nodeId: 'n1' }],
    }));
    networks.onState((_id, state) => { f.change(state); });
    f.setEnsure((id, o) => networks.ensure(id, o));
    f.change('idle');
    try {
      const engine = await f.registry.get(ref.type);
      const read = networks.ensure('space', { startVm: false });
      await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      expect(networks.state('space')).toBe('applying');
      const sent = engine.open({ cwd }).then(s => s.send({ messageId: 'one', content: [{ type: 'text', text: 'x' }] }));
      const early = await Promise.race([sent.then(() => 'sent', e => e), new Promise(r => setTimeout(r, 50, 'waiting'))]);
      expect(early).toBe('waiting');
      created('/run/netns/ce-one');
      await read;
      await sent;
      expect(f.starts).toHaveLength(1);
      expect(create).toHaveBeenCalledOnce();
      expect(f.hostSpawn).not.toHaveBeenCalled();
    } finally { await networks.close(); }
  });

  it('命令行待更新时后台读取保留旧值，同时加入的真实发送自己打开', async () => {
    const f = setup();
    const engine = await f.registry.get(ref.type);
    const stale = fault('vm_not_running', '虚拟机命令行待更新');
    f.open.mockRejectedValueOnce(stale);
    expect(await engine.modelsIfAvailable()).toBeNull();
    f.open.mockRejectedValueOnce(stale);
    expect(await engine.quota()).toBeNull();
    let reject!: (e: Error) => void;
    f.open.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
    const read = engine.modelsIfAvailable();
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledTimes(3));
    const acquire = vi.spyOn(f.registry.options.sandbox!.vmUse, 'acquire');
    const sent = engine.open({ cwd }).then(s => s.send({ messageId: 'one', content: [{ type: 'text', text: 'x' }] }));
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ id: expect.stringContaining('site-join:') }), { start: true }));
    reject(stale);
    expect(await read).toBeNull();
    await sent;
    expect(f.starts).toHaveLength(1);
    expect(f.open.mock.calls.map(([o]) => o.startVm)).toEqual([false, false, false, undefined]);
  });

  it('真实发送正在更新命令行时，后台读取不等待；不更新时共用同一沙箱', async () => {
    const f = setup();
    const engine = await f.registry.get(ref.type);
    const real = f.open.getMockImplementation()!;
    let update!: () => void;
    let ready!: () => void;
    f.open.mockImplementationOnce(async spec => {
      update = spec.onCliUpdate!;
      await new Promise<void>(done => { ready = done; });
      return real(spec);
    });
    const sent = engine.open({ cwd }).then(s => s.send({ messageId: 'one', content: [{ type: 'text', text: 'x' }] }));
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledOnce());
    // 只是普通打开时读取照旧等同一沙箱，开始更新后立即按读不到返回。
    const before = engine.modelsIfAvailable();
    expect(await Promise.race([before.then(() => 'done'), new Promise(r => setTimeout(r, 30, 'waiting'))])).toBe('waiting');
    update();
    expect(await before).toBeNull();
    expect(await engine.quota()).toBeNull();
    ready();
    await sent;
    expect(f.starts).toHaveLength(1);
    expect(await engine.modelsIfAvailable()).not.toBeNull();
    expect(f.open).toHaveBeenCalledOnce();
  });

  it('虚拟机直连进沙箱；本机目标不受残留虚拟机出口信息影响，未选网络阻断', async () => {
    const f = setup();
    const direct = { mode: 'direct', placement: 'vm', state: 'ok' } as const;
    const info = vi.spyOn(f.p.options.bindings, 'info').mockReturnValue(direct);
    f.change('ok', 'direct');
    await f.p.driver(ref);
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.hostDriver).not.toHaveBeenCalled();
    // 没有标记的直连只能在本机，不能配虚拟机目标。
    info.mockReturnValue({ mode: 'direct', state: 'ok' });
    expect(() => f.p.check(ref)).toThrowError(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
    const routeOf = vi.spyOn(f.p.options.route, 'routeOf').mockReturnValue({ place: 'host' });
    expect(f.p.check(ref)).toEqual({ mode: 'host' });
    // 本机目标由 RouteResolver 直接放行，无视残留的虚拟机出口信息。
    info.mockReturnValue(direct);
    expect(f.p.check(ref)).toEqual({ mode: 'host' });
    routeOf.mockReturnValue({ place: 'vm', via: 'unset' });
    expect(() => f.p.check(ref)).toThrowError(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
  });

  it('直连切到沙箱后旧驱动仍禁止直连', async () => {
    const f = setup();
    f.change('ok', null);
    await f.p.driver(ref);
    const [ctx] = f.hostDriver.mock.calls[0];
    await f.registry.gate.exclusive(ref, '绑定', async () => f.change('ok', 'space'));
    await f.p.driver(ref);
    expect(() => ctx.fetch('https://fake.invalid')).toThrowError(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
    expect(() => ctx.spawn('fake', [])).toThrowError(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
  });

  it('打开沙箱失败、核验未通过或绑定中途改变均阻断', async () => {
    const f = setup();
    f.open.mockRejectedValueOnce(new Error('offline'));
    await expect(f.p.driver(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED', message: '沙箱或网络出口不可用' });
    f.open.mockRejectedValueOnce(fault('VM_CLI_REQUIRED', '虚拟机命令行需要安装'));
    await expect(f.p.driver(ref)).rejects.toMatchObject({
      code: 'VM_CLI_REQUIRED', error: { detail: { setup: { need: 'vm', type: ref.type } } },
    });
    f.open.mockRejectedValueOnce(fault('ENGINE_UNAVAILABLE', '虚拟机 CLI 安装或校验失败'));
    await expect(f.p.driver(ref)).rejects.toMatchObject({
      code: 'EGRESS_BLOCKED', message: '沙箱或网络出口不可用：虚拟机 CLI 安装或校验失败',
    });
    f.change('idle');
    f.registry.options.sandbox!.network = undefined;
    await expect(f.p.driver(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    f.change('ok');
    f.open.mockImplementationOnce(async () => {
      f.change('ok', 'another');
      return { link: f.guest, mount: f.mount, close: f.close };
    });
    await expect(f.p.driver(ref)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.hostDriver).not.toHaveBeenCalled();
  });

  it('默认 Link 驱动失联收尾一次，未接入的沙箱代发不走宿主机', async () => {
    const f = setup();
    f.registry.options.sandbox!.connect = undefined;
    for (const name of ['init', 'release', 'dispose']) f.guest.handle('driver.' + name, async () => {});
    f.guest.handle('driver.probe', async () => ({ available: true }));
    f.guest.handle('driver.models', async () => [{ id: 'one', label: 'one', efforts: [] }]);
    f.guest.handle('driver.start', async () => ({ native: null }));
    f.guest.handle('session.prompt', async (p) => {
      const { id, args: [turn] } = p as { id: string; args: [{ turnId: string }] };
      f.guest.emit('driver.event', { id, event: { kind: 'turn.start', data: {
        turnId: turn.turnId, messageIds: ['one'], startedBy: 'message', startedAt: Date.now(),
      } } });
    });
    const s = await (await f.registry.get(ref.type)).open({ cwd });
    await expect(f.p.fetch(ref, 'https://fake.invalid')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    await expect(f.p.spawn(ref, 'fake', [])).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    const cursor = await s.info();
    await s.send({ messageId: 'one', content: [{ type: 'text', text: 'hi' }] });
    f.guest.close();
    expect(s.state().lastTurn).toMatchObject({ outcome: 'error', error: { code: 'TRANSPORT_LOST' } });
    let ends = 0;
    for await (const e of s.events({ epoch: cursor.epoch, seq: cursor.lastSeq })) {
      if (e.kind === 'turn.end') ends++;
      if (e.kind === 'closed') break;
    }
    expect(ends).toBe(1);
    expect(f.hostDriver).not.toHaveBeenCalled();
    expect(f.hostFetch).not.toHaveBeenCalled();
    expect(f.hostSpawn).not.toHaveBeenCalled();
  });
});

describe('登录回环转发', () => {
  it('虚拟机登录把宿主 127.0.0.1 端口双向转发到沙箱同号端口，释放后关闭端口和连接', async () => {
    const links = memoryLink();
    const f = setup([links.a, links.b]);
    const echo = await echoServer();
    const port = await freePort();
    const metas: unknown[] = [];
    const off = f.guest.onStream('vm.login', (stream, meta) => {
      metas.push(meta);
      forwardTo(stream, echo.port);
    });
    const stop = await f.p.forwardLogin(ref, port);
    const client = await connectTcp(port);
    const first = nextData(client);
    client.write('hello');
    expect(await first).toBe('hello');
    const second = nextData(client);
    client.write('world');
    expect(await second).toBe('world');
    expect(metas).toEqual([port]);
    expect(echo.connections()).toBe(1);
    let closed = false;
    client.once('close', () => { closed = true; });
    await stop();
    await waitFor(() => closed && echo.closed() === 1);
    await expect(connectTcp(port)).rejects.toThrow();
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', resolve);
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await Promise.all([stop(), stop()]);
    off();
  });

  it('宿主登录回调端口被占用时报告 CONFLICT，不换端口', async () => {
    const links = memoryLink();
    const f = setup([links.a, links.b]);
    const port = await freePort();
    const blocker = createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(port, '127.0.0.1', resolve);
    });
    try {
      await expect(f.p.forwardLogin(ref, port)).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('重复申请同一端口报 CONFLICT，释放后可重新申请', async () => {
    const links = memoryLink();
    const f = setup([links.a, links.b]);
    const echo = await echoServer();
    const port = await freePort();
    const off = f.guest.onStream('vm.login', (stream) => forwardTo(stream, echo.port));
    const stop = await f.p.forwardLogin(ref, port);
    await expect(f.p.forwardLogin(ref, port)).rejects.toMatchObject({ code: 'CONFLICT' });
    await stop();
    const second = await f.p.forwardLogin(ref, port);
    const client = await connectTcp(port);
    const got = nextData(client);
    client.write('again');
    expect(await got).toBe('again');
    await second();
    off();
  });

  it('直连放置的登录转发是无操作，不监听端口', async () => {
    const f = setup();
    f.change('ok', null);
    const port = await freePort();
    const stop = await f.p.forwardLogin(ref, port);
    await expect(connectTcp(port)).rejects.toThrow();
    expect(f.open).not.toHaveBeenCalled();
    await stop();
    await stop();
  });

  it('登录端口无效时拒绝且不创建沙箱', async () => {
    const f = setup();
    for (const port of [0, -1, 65536, 1.5, Number.NaN]) {
      await expect(f.p.forwardLogin(ref, port)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(f.open).not.toHaveBeenCalled();
  });

  it('打开沙箱失败时拒绝且不占用登录端口', async () => {
    const links = memoryLink();
    const f = setup([links.a, links.b]);
    const port = await freePort();
    f.open.mockRejectedValueOnce(new Error('offline'));
    await expect(f.p.forwardLogin(ref, port)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', resolve);
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  });

  it('releaseAccount 关闭登录监听、活跃连接和沙箱', async () => {
    const links = memoryLink();
    const f = setup([links.a, links.b]);
    const echo = await echoServer();
    const port = await freePort();
    const off = f.guest.onStream('vm.login', (stream) => forwardTo(stream, echo.port));
    const stop = await f.p.forwardLogin(ref, port);
    const client = await connectTcp(port);
    const got = nextData(client);
    client.write('ping');
    expect(await got).toBe('ping');
    let closed = false;
    client.once('close', () => { closed = true; });
    await f.p.releaseAccount(ref);
    await waitFor(() => closed && echo.closed() === 1);
    await expect(connectTcp(port)).rejects.toThrow();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalled();
    await stop();
    off();
  });

  it('release 按引擎类型关闭登录监听、活跃连接和沙箱', async () => {
    const links = memoryLink();
    const f = setup([links.a, links.b]);
    const echo = await echoServer();
    const port = await freePort();
    const off = f.guest.onStream('vm.login', (stream) => forwardTo(stream, echo.port));
    const stop = await f.p.forwardLogin(ref, port);
    const client = await connectTcp(port);
    const got = nextData(client);
    client.write('ping');
    expect(await got).toBe('ping');
    let closed = false;
    client.once('close', () => { closed = true; });
    await f.p.release('scripted');
    await waitFor(() => closed && echo.closed() === 1);
    await expect(connectTcp(port)).rejects.toThrow();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalled();
    await stop();
    off();
  });
});
