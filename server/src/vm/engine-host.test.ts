import { spawnSync } from 'node:child_process';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DriverSession, EngineDriver } from '../engine/contract.ts';
import { bundleHost, dependencies } from '../../../engine-host/bundle.ts';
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
      inputs['entry.ts'] = {
        bytes: 0,
        imports: imports.map(dep => ({ path: dep.path, kind: 'import-statement', external: !!dep.external })),
      };
    }
    return { inputs, outputs: {} } as never;
  }

  it('拒绝越界依赖、外部非内置依赖，并规范化排序清单', () => {
    for (const bad of [
      'server/src/claude/manager.ts',
      'server/src/delegate/jobs.ts',
      'server/src/workspaces.ts',
      'server/src/sessions/index.ts',
      'node:sqlite',
      'server/src/sqlite/store.ts',
      'server/src/proxy/index.ts',
      'C:/engine/server/src/claude/manager.ts',
    ]) {
      expect(() => dependencies(meta([bad])), bad).toThrowError(/越界依赖/);
    }
    expect(() => dependencies(meta([], [{ path: 'ws', external: true }]))).toThrowError(/缺少依赖/);
    expect(() => dependencies(meta([], [{ path: 'node:sqlite', external: true }]))).toThrowError(/越界依赖/);
    expect(dependencies(meta(['b.ts', 'a.ts'], [
      { path: 'node:fs', external: true }, { path: 'bufferutil', external: true },
      { path: 'utf-8-validate', external: true }, { path: 'server/src/engine/contract.ts' },
    ]))).toEqual([
      'a.ts', 'b.ts', 'bufferutil', 'entry.ts', 'node:fs',
      'server/src/engine/contract.ts', 'utf-8-validate',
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
      const host = await readFile(join(out, 'host.mjs'), 'utf8');
      expect(host).toContain('driver-marker-913');
      expect(JSON.parse(await readFile(join(out, 'dependencies.json'), 'utf8'))).toEqual(manifest);
      for (const file of ['sandbox.py', 'guard.py', 'wrapper.py'])
        expect((await readFile(join(out, file), 'utf8')).length).toBeGreaterThan(100);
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
});
