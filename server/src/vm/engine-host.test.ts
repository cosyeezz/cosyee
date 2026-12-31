import { spawnSync } from 'node:child_process';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DriverSession, EngineDriver } from '../engine/contract.ts';
import { bundleHost, dependencies, unusedAllowlistEntries } from '../../../engine-host/bundle.ts';
import { bindDriver } from '../../../engine-host/host.ts';
import { listenLoopback, serveLogin } from '../../../engine-host/ports.ts';
import { memoryLink, tempDir, transportPair, waitFor } from './testkit.ts';

describe('引擎宿主驱动协议代理', () => {
  function fakeDriver() {
    const calls: string[] = [];
    const events: unknown[] = [];
    let disposed = 0;
    let closed = 0;
    const driver = {
      async probe(...args: unknown[]) { calls.push('probe:' + JSON.stringify(args)); return { models: ['m'], marker: this === driver }; },
      async models(...args: unknown[]) { calls.push('models:' + JSON.stringify(args)); return [{ id: 'm' }]; },
      async start(spec: unknown, emit: (event: unknown) => void) {
        calls.push('start');
        const session = {
          native: { kind: 'uuid', id: 'native-1' },
          async prompt(text: string) { calls.push('prompt:' + text); emit({ kind: 'assistant', text: 'answer:' + text }); return { accepted: true }; },
          async close() { calls.push('close'); closed++; return 'closed-ok'; },
          async interrupt() { calls.push('interrupt'); return true; },
        };
        (session as unknown as { emit: (event: unknown) => void }).emit = emit;
        return session;
      },
      async dispose() { calls.push('dispose'); disposed++; },
    };
    return {
      driver: driver as unknown as EngineDriver,
      calls, events, sessionEvents: [],
      get disposed() { return disposed; },
      get closed() { return closed; },
    };
  }

  it('代理驱动/会话方法、事件、冲突/关闭语义和清理', async () => {
    const pair = transportPair();
    const fake = fakeDriver();
    const cleanup = await bindDriver(pair.server, fake.driver);
    await pair.open();
    try {
      const received: unknown[] = [];
      pair.client.on('driver.event', event => received.push(event));
      await expect(pair.client.call('driver.probe', { args: [1, 'x'] }))
        .resolves.toEqual({ models: ['m'], marker: true });
      await expect(pair.client.call('driver.models', { args: [] })).resolves.toEqual([{ id: 'm' }]);
      await expect(pair.client.call('driver.quota', { args: [] }))
        .rejects.toMatchObject({ code: 'UNSUPPORTED' });

      const started = await pair.client.call('driver.start', {
        id: 's1', spec: { cwd: '/storage', systemPrompt: 'sys' },
      }) as { native: unknown; methods: string[] };
      expect(started.native).toEqual({ kind: 'uuid', id: 'native-1' });
      expect(started.methods).toEqual(expect.arrayContaining(['prompt', 'interrupt', 'close']));
      expect(started.methods).not.toContain('steer');
      await expect(pair.client.call('driver.start', { id: 's1', spec: {} }))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(pair.client.call('session.steer', { id: 's1', args: ['x'] }))
        .rejects.toMatchObject({ code: 'UNSUPPORTED' });
      await expect(pair.client.call('session.prompt', { id: 's1', args: ['hello'] }))
        .resolves.toEqual({ accepted: true });
      await waitFor(() => received.length >= 1);
      expect(received).toEqual([{ id: 's1', event: { kind: 'assistant', text: 'answer:hello' } }]);
      await expect(pair.client.call('session.close', { id: 'missing', args: [] })).resolves.toBeUndefined();
      await expect(pair.client.call('session.interrupt', { id: 's1', args: [] })).resolves.toBe(true);
      await expect(pair.client.call('session.close', { id: 's1', args: [] })).resolves.toBe('closed-ok');
      await expect(pair.client.call('session.prompt', { id: 's1', args: ['x'] }))
        .rejects.toMatchObject({ code: 'SESSION_CLOSED' });
      expect(fake.closed).toBe(1);
      expect(fake.calls).toEqual(expect.arrayContaining(['probe:[1,"x"]', 'start', 'prompt:hello', 'close']));
    } finally {
      await cleanup();
      expect(fake.disposed).toBe(1);
      await pair.close();
    }
  });

  it('start 事件在会话已退出时不再登记，cleanup 关闭活动会话', async () => {
    const pair = transportPair();
    const fake = fakeDriver();
    let finishSession!: (event: unknown) => void;
    const original = fake.driver.start.bind(fake.driver);
    (fake.driver as { start: unknown }).start = async (spec: unknown, emit: (e: unknown) => void) => {
      const session = await original(spec as never, emit);
      finishSession = emit;
      return session;
    };
    const cleanup = await bindDriver(pair.server, fake.driver);
    await pair.open();
    try {
      await pair.client.call('driver.start', { id: 's2', spec: {} });
      finishSession({ kind: 'exit', code: 0 });
      await expect(pair.client.call('session.close', { id: 's2', args: [] })).resolves.toBeUndefined();

      await pair.client.call('driver.start', { id: 's3', spec: {} });
      await pair.client.call('session.close', { id: 's3', args: [] }).catch(() => {});
      await cleanup();
      expect(fake.closed).toBeGreaterThanOrEqual(1);
    } finally { await pair.close(); }
  });
});

describe('打包依赖清单与宿主打包', () => {
  function meta(extra: string[], imports: { path: string; external?: boolean }[] = []) {
    const inputs: Record<string, unknown> = {};
    for (const name of extra) inputs[name.replaceAll('/', '\\')] = { bytes: 0, imports: [] };
    if (imports.length) {
      inputs['engine-host/entry.ts'] = {
        bytes: 0,
        imports: imports.map(dep => ({ path: dep.path, kind: 'import-statement', external: !!dep.external })),
      };
    }
    return { inputs, outputs: {} } as never;
  }

  it('按白名单拒绝越界依赖并标注引入方，拒绝外部非允许依赖并规范化排序清单', () => {
    for (const bad of [
      'server/src/claude/manager.ts',
      'server/src/paths.ts',
      'server/src/capabilities/mcpSource.ts',
      'server/src/capabilities/preferences.ts',
      'server/src/capabilities/service.ts',
      'server/src/delegate/jobs.ts',
      'server/src/workspaces.ts',
      'server/src/sessions/index.ts',
      'server/src/http.ts',
      'server/src/engine/host/index.ts',
      'server/src/engine/consumers/chat.ts',
      'server/src/engine/runtime/store.ts',
      'server/src/engine/runtime/deliveryReceipts.ts',
      'server/src/session/store.ts',
      'node:sqlite',
      'server/src/sqlite/store.ts',
      'server/src/proxy/index.ts',
      'node_modules/lodash/index.js',
      'C:/engine/server/src/claude/manager.ts',
    ]) {
      expect(() => dependencies(meta([], [{ path: bad }])), bad).toThrowError(/越界依赖.*引入方: engine-host\/entry\.ts/);
    }
    expect(() => dependencies(meta([], [{ path: 'ws', external: true }]))).toThrowError(/缺少依赖/);
    expect(() => dependencies(meta([], [{ path: 'node:sqlite', external: true }]))).toThrowError(/越界依赖/);
    expect(dependencies(meta(['engine-host/b.ts', 'server/src/browser/caller.ts'], [
      { path: 'node:fs', external: true }, { path: 'bufferutil', external: true },
      { path: 'utf-8-validate', external: true }, { path: 'server/src/engine/contract.ts' },
    ]))).toEqual([
      'bufferutil', 'engine-host/b.ts', 'engine-host/entry.ts', 'node:fs',
      'server/src/browser/caller.ts', 'server/src/engine/contract.ts', 'utf-8-validate',
    ]);
  });

  it('bundleHost 真实打包出宿主、依赖清单和沙箱脚本', async () => {
    const dir = await tempDir('cosyee-bundle-');
    try {
      const driverPath = join(dir.path, 'driver.ts');
      await writeFile(driverPath, `
        export async function createDriver(ctx: any) {
          return {
            async probe() { return { ok: true, machine: ctx.machine, marker: 'driver-marker-913' }; },
            async dispose() {},
          };
        }
      `);
      const out = join(dir.path, 'out');
      const transport = fileURLToPath(new URL('../engine/transport/index.ts', import.meta.url));
      const manifest = await bundleHost(out, transport, { fake: driverPath });
      expect(manifest.some(name => /claude\/manager|delegate\/jobs|workspaces\.ts|sessions\/|node:sqlite|sqlite/.test(name))).toBe(false);
      expect(manifest.some(name => name.endsWith('server/src/engine/transport/index.ts'))).toBe(true);
      expect(manifest.some(name => name.endsWith('server/src/browser/vm/guest.ts'))).toBe(true);
      expect(manifest.some(name => name.endsWith('engine-host/browser-guest.ts'))).toBe(true);
      const host = await readFile(join(out, 'host.mjs'), 'utf8');
      expect(host).toContain('driver-marker-913');
      const guest = await readFile(join(out, 'browser-guest.mjs'), 'utf8');
      expect(guest.length).toBeGreaterThan(1000);
      expect(guest).toContain('browser.start');
      expect(guest).toContain('/ipc/host');
      const listed = JSON.parse(await readFile(join(out, 'dependencies.json'), 'utf8')) as string[];
      expect(listed).toEqual(manifest);
      expect(new Set(listed).size).toBe(listed.length);
      expect(listed).toEqual([...listed].sort());
      for (const file of ['sandbox.py', 'guard.py', 'wrapper.py', 'account_store.py', 'account-auth.json'])
        expect((await readFile(join(out, file), 'utf8')).length).toBeGreaterThan(100);
    } finally { await dir.remove(); }
  });

  it('bundleHost 用真实 drivers 打包无越界依赖且不含宿主代理代码', async () => {
    const dir = await tempDir('cosyee-bundle-real-');
    try {
      const out = join(dir.path, 'out');
      const transport = fileURLToPath(new URL('../engine/transport/index.ts', import.meta.url));
      const drivers = fileURLToPath(new URL('../../../engine-host/drivers.ts', import.meta.url));
      const manifest = await bundleHost(out, transport, drivers);
      for (const expected of [
        'engine-host/drivers.ts', 'engine-host/browser-guest.ts',
        'server/src/engine/resources/capabilityDriver.ts',
        'server/src/engine/adapters/claude/driver.ts', 'server/src/engine/adapters/agy/driver.ts',
        'server/src/engine/adapters/codex/driver.ts', 'server/src/engine/adapters/pi/driver.ts',
      ]) expect(manifest.some(name => name.endsWith(expected)), expected).toBe(true);
      expect(manifest.filter(name => /server\/src\/proxy\//.test(name))).toEqual([]);
      expect(manifest.some(name => /proxy\/(settings|service)\.ts$/.test(name))).toBe(false);
      expect(unusedAllowlistEntries(manifest)).toEqual({
        engineFiles: [],
        serverFiles: [],
        builtins: [],
        packages: [],
      });
      const host = await readFile(join(out, 'host.mjs'), 'utf8');
      for (const forbidden of ['withProxyChildEnv', 'proxyEnvValues', 'getProxyRuntime', 'onProxyRuntimeChange',
        'delegateEnv', 'delegateMeta', 'isBackendDirect', 'cleanEnv', 'claudeEnv', 'apiFlagEnv',
        'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'])
        expect(host.includes(forbidden), forbidden).toBe(false);
    } finally { await dir.remove(); }
  });
});

describe('宿主机端口与 wrapper 协议监听', () => {
  async function echoServer() {
    let connections = 0;
    let closed = 0;
    const accepted = new Set<Socket>();
    const server = createServer(socket => {
      connections++;
      accepted.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => { closed++; accepted.delete(socket); });
      socket.pipe(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return {
      port: (server.address() as AddressInfo).port,
      connections: () => connections,
      closed: () => closed,
      close: () => new Promise<void>((resolve) => {
        for (const socket of [...accepted]) socket.destroy();
        server.close(() => resolve());
      }),
    };
  }

  it('listenLoopback 在 127.0.0.1 监听并打开 vm.loopback 流双向转发', async () => {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const links = memoryLink();
    let portSeen: unknown;
    const off = links.a.onStream('vm.loopback', (stream: Duplex, meta) => {
      portSeen = meta;
      stream.on('data', data => stream.write(data));
    });
    const stop = await listenLoopback(links.b, port);
    const socket = await new Promise<Socket>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port }, () => resolve(socket));
      socket.once('error', reject);
    });
    try {
      const got = new Promise<string>(resolve => socket.once('data', data => resolve(data.toString())));
      socket.write('ping');
      expect(await got).toBe('ping');
      expect(portSeen).toBe(port);
    } finally {
      socket.destroy();
      stop();
      off();
    }
  });

  it('listenLoopback 可在指定的回环地址监听', async () => {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const links = memoryLink();
    const off = links.a.onStream('vm.loopback', (stream: Duplex) => {
      stream.on('data', data => stream.write(data));
    });
    const stop = await listenLoopback(links.b, port, '127.0.0.2');
    const socket = await new Promise<Socket>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.2', port }, () => resolve(socket));
      socket.once('error', reject);
    });
    try {
      const got = new Promise<string>(resolve => socket.once('data', data => resolve(data.toString())));
      socket.write('pong');
      expect(await got).toBe('pong');
    } finally {
      socket.destroy();
      stop();
      off();
    }
  });

  it.runIf(process.platform !== 'win32')('serveWrappers 读取换行分隔 JSON 并转发 vm.read 字节流', async () => {
    const { serveWrappers } = await import('../../../engine-host/ports.ts');
    const links = memoryLink();
    const stop = await serveWrappers(links.b);
    links.a.onStream('vm.read', (stream, meta) => {
      stream.write(Buffer.from([1, 0, 0, 0, 2, 0x6f, 0x6b, 3, 0, 0, 0, 0]));
      stream.end();
    });
    try {
      const result = await new Promise<string>((resolve, reject) => {
        const socket = connect('/ipc/read');
        socket.once('error', reject);
        let data = '';
        socket.on('data', chunk => { data += chunk.toString(); });
        socket.on('end', () => resolve(data));
        socket.write(JSON.stringify({ tool: 'rg', args: ['x'], cwd: '/p' }) + '\n');
      });
      expect(result).toContain('ok');
      stop();
    } catch (err) {
      stop();
      throw err;
    }
  });

  it('serveLogin 只转发允许端口，双向传输并在清理时断开连接', async () => {
    const allowed = await echoServer();
    const other = await echoServer();
    const links = memoryLink();
    const stop = serveLogin(links.b, [allowed.port]);
    try {
      const stream = await links.a.openStream('vm.login', allowed.port);
      const got = new Promise<Buffer>(resolve => stream.once('data', c => resolve(Buffer.from(c))));
      stream.write('ping');
      expect((await got).toString()).toBe('ping');
      await waitFor(() => allowed.connections() === 1);

      for (const meta of [other.port, 'port', allowed.port + 0.5]) {
        const bad = await links.a.openStream('vm.login', meta);
        bad.on('error', () => {});
        const rejected = new Promise<void>(resolve => bad.once('close', () => resolve()));
        await rejected;
      }
      expect(other.connections()).toBe(0);

      stop();
      await waitFor(() => stream.destroyed && allowed.closed() === 1);
      await expect(links.a.openStream('vm.login', allowed.port)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    } finally {
      stop();
      await allowed.close();
      await other.close();
    }
  });

  it('serveLogin 限制 64 个并发转发连接', async () => {
    const echo = await echoServer();
    const links = memoryLink();
    const stop = serveLogin(links.b, [echo.port]);
    const streams: Duplex[] = [];
    try {
      for (let i = 0; i < 64; i++) streams.push(await links.a.openStream('vm.login', echo.port));
      await waitFor(() => echo.connections() === 64);
      const extra = await links.a.openStream('vm.login', echo.port);
      extra.on('error', () => {});
      const rejected = new Promise<void>(resolve => extra.once('close', () => resolve()));
      await rejected;
      expect(echo.connections()).toBe(64);
    } finally {
      stop();
      for (const stream of streams) stream.destroy();
      await echo.close();
    }
  });
});

describe('sandbox.py 校验', () => {
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const sandboxPy = fileURLToPath(new URL('../../../engine-host/sandbox.py', import.meta.url));
  const runPython = (script: string) => {
    const result = spawnSync(py, ['-I', '-B', '-c', script, sandboxPy], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const load = `import importlib.util, sys
spec = importlib.util.spec_from_file_location("sandbox_under_test", sys.argv[1])
sandbox = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sandbox)
`;

  it('guest_parts 独立拒绝所有保留顶层路径与非法路径', () => {
    expect(runPython(load + `
assert sandbox.guest_parts("/storage/a/b") == ["storage", "a", "b"]
for guest in [
    "/usr/x", "/bin/x", "/sbin/x", "/lib", "/lib/x", "/lib64", "/lib64/x",
    "/etc/x", "/proc/x", "/dev/x", "/sys/x", "/engine/x", "/cli/x", "/ipc/x",
    "/start.json", "/run/x", "storage", "/storage/", "/storage//x",
    "/storage/../x", "/storage/./x", "/storage/x\\\\y", "/storage/x\\0y", "/storage/x\\ny",
]:
    try:
        sandbox.guest_parts(guest)
    except ValueError:
        pass
    else:
        raise AssertionError("accepted " + repr(guest))
print("guest_parts ok")
`)).toBe('guest_parts ok');
  });

  it('target 核对 setfsuid/setfsgid 生效、恢复失败抛错且 dup 异常也恢复', () => {
    expect(runPython(load + `
import os
class FakeLibc:
    def __init__(self, deny=()):
        self.fsuid = 0
        self.fsgid = 0
        self.calls = []
        self.deny = set(deny)
    def _set(self, kind, value):
        self.calls.append((kind, value))
        current = self.fsuid if kind == "uid" else self.fsgid
        if (kind, value) in self.deny:
            return current
        if kind == "uid":
            self.fsuid = value
        else:
            self.fsgid = value
        return current
    def setfsuid(self, value):
        return self._set("uid", value)
    def setfsgid(self, value):
        return self._set("gid", value)

real_dup, real_open, real_close = os.dup, os.open, os.close
for name in ("O_PATH", "O_NOFOLLOW", "O_DIRECTORY"):
    if not hasattr(os, name):
        setattr(os, name, 1)
try:
    os.close = lambda fd: None
    for kind in ("uid", "gid"):
        libc = FakeLibc(deny={(kind, 1001)})
        sandbox.libc = libc
        dup_calls = []
        os.dup = lambda fd, calls=dup_calls: calls.append(fd) or 99
        os.open = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("open reached"))
        try:
            sandbox.target(99, {"guest": "/storage", "file": True}, 1001, 1001)
        except OSError:
            pass
        else:
            raise AssertionError("expected setfsuid/setfsgid failure: " + kind)
        assert not dup_calls, (kind, dup_calls)
        assert (libc.fsuid, libc.fsgid) == (0, 0), (kind, libc.fsuid, libc.fsgid)

    libc = FakeLibc()
    sandbox.libc = libc
    os.open = real_open
    os.dup = lambda fd: (_ for _ in ()).throw(RuntimeError("dup boom"))
    try:
        sandbox.target(99, {"guest": "/storage", "file": True}, 1001, 1001)
    except RuntimeError:
        pass
    else:
        raise AssertionError("expected dup failure")
    assert (libc.fsuid, libc.fsgid) == (0, 0), (libc.fsuid, libc.fsgid)

    for kind in ("uid", "gid"):
        libc = FakeLibc(deny={(kind, 0)})
        sandbox.libc = libc
        os.dup = lambda fd: 99
        os.open = lambda *a, **k: (_ for _ in ()).throw(PermissionError("stop"))
        try:
            sandbox.target(99, {"guest": "/storage", "file": True}, 1001, 1001)
        except OSError as error:
            assert error.strerror == "restore setfs" + kind + " failed", str(error)
        else:
            raise AssertionError("expected restore failure: " + kind)
        expected = (1001, 0) if kind == "uid" else (0, 1001)
        assert (libc.fsuid, libc.fsgid) == expected, (kind, libc.fsuid, libc.fsgid)
finally:
    os.dup, os.open, os.close = real_dup, real_open, real_close
print("target fsids ok")
`)).toBe('target fsids ok');
  });

  it('browser 模式校验身份、dataDir 与参数，并只可写绑定 dataDir 和控制 ipc', () => {
    expect(runPython(load + `
import os, stat
key = "a" * 64
def spec(**overrides):
    value = {
        "key": key,
        "netns": "/run/netns/browser-" + key,
        "dataDir": "/var/lib/cosyee/browser/" + key,
        "uid": 1000,
        "gid": 1000,
    }
    value.update(overrides)
    return value

for uid in (999, 1000, 1254):
    sandbox.validate_browser(spec(uid=uid))
for uid in (0, 1001, 1100, 1253, -1, True, "1000"):
    try:
        sandbox.validate_browser(spec(uid=uid))
    except ValueError:
        pass
    else:
        raise AssertionError("accepted uid " + repr(uid))
for gid in (0, -1, True, "1000"):
    try:
        sandbox.validate_browser(spec(gid=gid))
    except ValueError:
        pass
    else:
        raise AssertionError("accepted gid " + repr(gid))
for bad in (
    spec(key=""), spec(key="a" * 129), spec(key="a/b"), spec(key="a b"),
    spec(key=".."), spec(netns="/run/netns/browser-other"),
    spec(dataDir="/var/lib/cosyee/browser/other"),
    spec(dataDir="/var/lib/cosyee/browser/" + key + "/../x"),
    "not-a-dict",
):
    try:
        sandbox.validate_browser(bad)
    except ValueError:
        pass
    else:
        raise AssertionError("accepted spec " + repr(bad))

real_lstat, real_open = os.lstat, os.open
def fake_stat(mode, uid, gid):
    return type("Info", (), {"st_mode": mode, "st_uid": uid, "st_gid": gid})()
os.open = lambda *a, **k: (_ for _ in ()).throw(AssertionError("netns opened"))
try:
    for info in (
        fake_stat(stat.S_IFLNK | 0o700, 1000, 1000),
        fake_stat(stat.S_IFDIR | 0o755, 1000, 1000),
        fake_stat(stat.S_IFDIR | 0o700, 0, 1000),
        fake_stat(stat.S_IFDIR | 0o700, 1000, 0),
    ):
        os.lstat = lambda path, info=info: info
        try:
            sandbox.launch_browser(spec())
        except ValueError:
            pass
        else:
            raise AssertionError("accepted dataDir " + repr(info))
    os.lstat = lambda path: fake_stat(stat.S_IFDIR | 0o700, 1000, 1000)
    try:
        sandbox.launch_browser(spec())
    except AssertionError as error:
        assert str(error) == "netns opened"
    else:
        raise AssertionError("expected netns open")
finally:
    os.lstat, os.open = real_lstat, real_open

args = sandbox.browser_args(
    spec(), "/opt/engine/host-x", "/run/engine/id/ipc", "/mnt/start.json", "/mnt/resolv.conf", "/usr/local/bin/node")
assert args[:6] == ["nsenter", "--net=/run/netns/browser-" + key, "runuser", "-u", "browser", "--"]
assert args[6] == "bwrap"
def has(*seq):
    n = len(seq)
    return any(args[i:i + n] == list(seq) for i in range(len(args) - n + 1))
for flag in ("--unshare-pid", "--unshare-uts", "--unshare-ipc", "--new-session",
             "--die-with-parent", "--clearenv"):
    assert flag in args, flag
assert "--unshare-user" not in args
cap = args.index("--cap-drop")
assert args[cap + 1] == "ALL"
for pair in (
    ("--ro-bind", "/usr", "/usr"), ("--ro-bind", "/etc", "/etc"),
    ("--ro-bind", "/opt", "/opt"), ("--proc", "/proc"), ("--dev", "/dev"),
    ("--tmpfs", "/tmp"), ("--tmpfs", "/run"),
    ("--ro-bind", "/opt/engine/host-x", "/engine"),
    ("--ro-bind", "/mnt/start.json", "/start.json"),
    ("--ro-bind", "/mnt/resolv.conf", os.path.realpath("/etc/resolv.conf")),
):
    assert has(*pair), pair
for name in ("bin", "sbin", "lib", "lib64"):
    assert has("--symlink", "usr/" + name, "/" + name), name
binds = []
i = 0
while i < len(args):
    if args[i] in ("--bind", "--ro-bind"):
        binds.append((args[i], args[i + 1], args[i + 2]))
        i += 3
    else:
        i += 1
writable = [item for item in binds if item[0] == "--bind"]
assert writable == [
    ("--bind", "/run/engine/id/ipc", "/ipc"),
    ("--bind", "/var/lib/cosyee/browser/" + key, "/home/browser"),
], writable
destinations = [item[2] for item in binds]
assert "/mnt" not in destinations
assert "/storage" not in destinations
assert destinations.count("/home/browser") == 1
setenv = {}
i = 0
while i < len(args):
    if args[i] == "--setenv":
        setenv[args[i + 1]] = args[i + 2]
        i += 3
    else:
        i += 1
assert setenv["HOME"] == "/home/browser"
assert setenv["USER"] == "browser"
assert setenv["LANG"] == "C.UTF-8"
assert args[-5:] == ["--chdir", "/home/browser", "--", "/usr/local/bin/node", "/engine/browser-guest.mjs"]
try:
    sandbox.browser_args(spec(uid=0), "/engine", "/ipc", "/start.json", "/resolv.conf", "/usr/local/bin/node")
except ValueError:
    pass
else:
    raise AssertionError("browser_args accepted invalid uid")
print("browser args ok")
`)).toBe('browser args ok');
  });

  it('browser_key 只接受 ASCII 字母、数字、下划线和连字符', () => {
    expect(runPython(load + `
for good in ("a", "abc_-1", "A" * 128):
    assert sandbox.browser_key(good), ascii(good)
for bad in ("", "abc\\n", "测试", "ＡＢ", "../", "a" * 129, "a/b", "a b", "a\\tb", "١٢٣", "é"):
    assert not sandbox.browser_key(bad), ascii(bad)
print("browser_key ok")
`)).toBe('browser_key ok');
  });

  it('launch_browser 拒绝 peercred uid 或 netns inode 不符并清理子进程', () => {
    expect(runPython(load + `
import os, socket, stat, struct, tempfile
from pathlib import Path

key = "b" * 16
spec = {
    "key": key,
    "netns": "/run/netns/browser-" + key,
    "dataDir": "/var/lib/cosyee/browser/" + key,
    "uid": 1000,
    "gid": 1000,
}
fake_dir = type("Info", (), {
    "st_mode": stat.S_IFDIR | 0o700, "st_uid": 1000, "st_gid": 1000,
})()
NET_FD = 4242
TARGET_INO = 4026532001
SELF_INO = 4026531999
state = {"peer_uid": 1000, "child_ino": TARGET_INO, "getsockopt": 0}
class FakeConn:
    def __init__(self, *args, **kwargs):
        pass
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False
    def connect(self, path):
        pass
    def getsockopt(self, level, opt, size):
        assert (level, opt, size) == (FakeSocket.SOL_SOCKET, FakeSocket.SO_PEERCRED, 12)
        state["getsockopt"] += 1
        return struct.pack("3i", 4242, state["peer_uid"], 0)
class FakeSocket:
    AF_UNIX = getattr(socket, "AF_UNIX", 1)
    SOL_SOCKET = getattr(socket, "SOL_SOCKET", 1)
    SO_PEERCRED = getattr(socket, "SO_PEERCRED", 17)
    socket = FakeConn
class FakeChild:
    def __init__(self):
        self.killed = False
        self.waited = False
    def poll(self):
        return -9 if self.killed else None
    def kill(self):
        self.killed = True
    def wait(self):
        self.waited = True
        return 0

real = {
    "lstat": os.lstat, "open": os.open, "fstat": os.fstat, "stat": os.stat,
    "close": os.close, "rename": os.rename, "chown": getattr(os, "chown", None),
}
real_popen = sandbox.subprocess.Popen
real_socket = sandbox.socket
real_browser_args = sandbox.browser_args
real_browser_node = sandbox.browser_node
children = []
closed_net = []
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    scratch = root / "mnt"
    scratch.mkdir()
    run_peer = root / "run-peer"
    run_peer.mkdir()
    run_ns = root / "run-ns"
    run_ns.mkdir()
    sandbox.scratch = scratch
    sandbox.socket = FakeSocket
    sandbox.browser_args = lambda *args, **kwargs: ["fake-browser"]
    sandbox.browser_node = lambda: "/usr/bin/node"
    def fake_popen(*args, **kwargs):
        child = FakeChild()
        children.append(child)
        return child
    sandbox.subprocess.Popen = fake_popen
    os.lstat = lambda path: fake_dir
    os.open = lambda path, flags, *a, **k: NET_FD if path == spec["netns"] else real["open"](path, flags, *a, **k)
    def fake_fstat(fd):
        if fd == NET_FD:
            return type("Stat", (), {"st_ino": TARGET_INO})()
        return real["fstat"](fd)
    os.fstat = fake_fstat
    def fake_stat(path, *a, **k):
        if str(path) == "/proc/self/ns/net":
            return type("Stat", (), {"st_ino": SELF_INO})()
        if str(path) == "/proc/4242/ns/net":
            return type("Stat", (), {"st_ino": state["child_ino"]})()
        if str(path) == "/proc/4242/ns/mnt":
            return type("Stat", (), {"st_ino": 4243})()
        return real["stat"](path, *a, **k)
    os.stat = fake_stat
    def fake_close(fd):
        if fd == NET_FD:
            closed_net.append(fd)
            return None
        return real["close"](fd)
    os.close = fake_close
    os.rename = lambda *a, **k: (_ for _ in ()).throw(AssertionError("host socket renamed"))
    os.chown = lambda *a, **k: None
    try:
        for label, run_dir, peer_uid, child_ino in (
            ("peer uid", run_peer, 1001, TARGET_INO),
            ("netns inode", run_ns, 1000, TARGET_INO + 1),
        ):
            sandbox.run = run_dir
            state.update(peer_uid=peer_uid, child_ino=child_ino, getsockopt=0)
            children.clear()
            closed_net.clear()
            try:
                sandbox.launch_browser(spec)
            except ValueError:
                pass
            else:
                raise AssertionError("accepted " + label)
            assert state["getsockopt"] == 1, label
            assert len(children) == 1 and children[0].killed and children[0].waited, label
            assert closed_net == [NET_FD], (label, closed_net)
    finally:
        os.lstat = real["lstat"]
        os.open = real["open"]
        os.fstat = real["fstat"]
        os.stat = real["stat"]
        os.close = real["close"]
        os.rename = real["rename"]
        if real["chown"] is None:
            del os.chown
        else:
            os.chown = real["chown"]
        sandbox.subprocess.Popen = real_popen
        sandbox.socket = real_socket
        sandbox.browser_args = real_browser_args
        sandbox.browser_node = real_browser_node
print("browser launch checks ok")
`)).toBe('browser launch checks ok');
  });

  it('launch_browser 拒绝在自身 netns 启动浏览器', () => {
    expect(runPython(load + `
import os, stat, tempfile
from pathlib import Path

key = "c" * 16
spec = {
    "key": key,
    "netns": "/run/netns/browser-" + key,
    "dataDir": "/var/lib/cosyee/browser/" + key,
    "uid": 1000,
    "gid": 1000,
}
fake_dir = type("Info", (), {
    "st_mode": stat.S_IFDIR | 0o700, "st_uid": 1000, "st_gid": 1000,
})()
SAME_INO = 4026532001
NET_FD = 4242
closed = []
real_lstat, real_open, real_fstat, real_stat, real_close = os.lstat, os.open, os.fstat, os.stat, os.close
real_chown = getattr(os, "chown", None)
real_popen = sandbox.subprocess.Popen
real_browser_args = sandbox.browser_args
real_browser_node = sandbox.browser_node
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    scratch = root / "mnt"
    scratch.mkdir()
    run_dir = root / "run"
    run_dir.mkdir()
    sandbox.scratch = scratch
    sandbox.run = run_dir
    sandbox.browser_args = lambda *args, **kwargs: ["fake-browser"]
    sandbox.browser_node = lambda: "/usr/bin/node"
    os.lstat = lambda path: fake_dir
    os.open = lambda path, flags, *a, **k: NET_FD if path == spec["netns"] else real_open(path, flags, *a, **k)
    def fake_fstat(fd):
        if fd == NET_FD:
            return type("Stat", (), {"st_ino": SAME_INO})()
        return real_fstat(fd)
    os.fstat = fake_fstat
    def fake_stat(path, *a, **k):
        if str(path) == "/proc/self/ns/net":
            return type("Stat", (), {"st_ino": SAME_INO})()
        return real_stat(path, *a, **k)
    os.stat = fake_stat
    def fake_close(fd):
        if fd == NET_FD:
            closed.append(fd)
            return None
        return real_close(fd)
    os.close = fake_close
    os.chown = lambda *a, **k: None
    def fake_popen(*args, **kwargs):
        raise AssertionError("browser spawned in own netns")
    sandbox.subprocess.Popen = fake_popen
    try:
        try:
            sandbox.launch_browser(spec)
        except ValueError:
            pass
        else:
            raise AssertionError("accepted own netns")
        assert closed == [NET_FD], closed
    finally:
        os.lstat = real_lstat
        os.open = real_open
        os.fstat = real_fstat
        os.stat = real_stat
        os.close = real_close
        if real_chown is None:
            del os.chown
        else:
            os.chown = real_chown
        sandbox.subprocess.Popen = real_popen
        sandbox.browser_args = real_browser_args
        sandbox.browser_node = real_browser_node
print("browser own netns ok")
`)).toBe('browser own netns ok');
  });

  it('冷启动 /run 为空时逐级创建运行目录，各层显式 chmod 不受 umask 影响', () => {
    expect(runPython(load + `
import os, shutil, stat, tempfile
from pathlib import Path
root = Path(tempfile.mkdtemp(prefix="cosyee-sandbox-run-", dir=os.getcwd()))
old_umask = os.umask(0o077)
mode = lambda p: stat.S_IMODE(os.stat(p).st_mode)
try:
    run = root / "run" / "engine" / "id-1"
    assert not run.parent.parent.exists()
    sandbox.prepare_run_dir(run)
    assert run.is_dir() and run.parent.is_dir()
    if os.name == "posix":
        assert mode(run) == 0o711, oct(mode(run))
        assert mode(run.parent) == 0o711, oct(mode(run.parent))
        assert mode(run.parent.parent) == 0o755, oct(mode(run.parent.parent))
    other = root / "run" / "engine" / "id-2"
    sandbox.prepare_run_dir(other)
    assert other.is_dir()
    if os.name == "posix":
        assert mode(other) == 0o711, oct(mode(other))
        assert mode(other.parent) == 0o711, oct(mode(other.parent))
    # /run 已存在时只新建 /run/engine 与运行目录，两层都是 711，已有 /run 不动。
    root2 = root / "existing"
    existing = root2 / "run"
    existing.mkdir(parents=True)
    os.chmod(existing, 0o755)
    third = existing / "engine" / "id-3"
    sandbox.prepare_run_dir(third)
    assert third.is_dir()
    if os.name == "posix":
        assert mode(existing) == 0o755, oct(mode(existing))
        assert mode(third.parent) == 0o711, oct(mode(third.parent))
        assert mode(third) == 0o711, oct(mode(third))
finally:
    os.umask(old_umask)
    shutil.rmtree(root)
print("run dir ok")
`)).toBe('run dir ok');
  });
});
