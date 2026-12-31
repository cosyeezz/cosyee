import { createServer, type AddressInfo } from 'node:net';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat as fsLstat, link as hardlink, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fault, type AccountSite, type DriverProcess, type GuestInstall, type Link,
  type NamespaceNetwork, type SandboxHandle, type SandboxHost, type VmHost,
} from '../engine/contract.ts';
import { drvfs } from './paths.ts';
import {
  bridgeFactory, createSandboxHost, loopback, prepare, type NextBridge, type SandboxOptions,
} from './sandbox.ts';
import type { IsolatedProject } from './readonly.ts';
import { junction, memoryLink, tempDir, waitFor } from './testkit.ts';

const isWindows = process.platform === 'win32';

function findBash() {
  if (!isWindows) return 'bash';
  for (const [root, ...parts] of [
    [process.env.ProgramFiles, 'Git'],
    [process.env['ProgramFiles(x86)'], 'Git'],
    [process.env.LOCALAPPDATA, 'Programs', 'Git'],
  ] as const) {
    if (!root) continue;
    const candidate = join(root, ...parts, 'bin', 'bash.exe');
    if (existsSync(candidate)) return candidate;
  }
}

describe('bridgeFactory 可重拨桥接', () => {
  function fakeVm() {
    const spawns: { argv: readonly string[]; stdin: PassThrough; stdout: PassThrough; stderr: PassThrough;
      finish: (result?: { code: number | null; signal: NodeJS.Signals | null }) => void;
      stopped: () => boolean; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }[] = [];
    const vm: VmHost = {
      paths: drvfs,
      async status() { return { kind: 'wsl2', state: 'running' }; },
      async ensure() {},
      async exec() { return { code: 0, stdout: '', stderr: '' }; },
      spawn(argv) {
        const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
        let resolveExit!: (result: { code: number | null; signal: NodeJS.Signals | null }) => void;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(r => { resolveExit = r; });
        let done = false, stopped = false;
        const finish = (result: { code: number | null; signal: NodeJS.Signals | null } = { code: 0, signal: null }) => {
          if (done) return;
          done = true;
          resolveExit(result);
        };
        const task: DriverProcess = {
          child: { stdin, stdout, stderr } as unknown as ChildProcess,
          pid: 100 + spawns.length,
          exited,
          async stop() {
            stopped = true;
            stdin.end();
            stdout.end();
            stderr.end();
            finish();
            await exited;
          },
        };
        spawns.push({ argv, stdin, stdout, stderr, finish, stopped: () => stopped, exited });
        return task;
      },
      async stop() {},
      async drain() {},
      onState() { return () => {}; },
    };
    return { vm, spawns };
  }

  it('每次拨号起独立桥进程和 Duplex，close 销毁全部并拒绝后续拨号', async () => {
    const { vm, spawns } = fakeVm();
    const bf = bridgeFactory(vm, '/opt/engine/host-x/sandbox.py', 'sandbox-id');
    const [a, b] = await Promise.all([bf.nextBridge(new AbortController().signal), bf.nextBridge(new AbortController().signal)]);
    expect(a).not.toBe(b);
    expect(spawns.map(s => s.argv)).toEqual([
      ['python3', '-I', '/opt/engine/host-x/sandbox.py', 'bridge', 'sandbox-id'],
      ['python3', '-I', '/opt/engine/host-x/sandbox.py', 'bridge', 'sandbox-id'],
    ]);
    const fromTask = new Promise<Buffer>(resolve => spawns[0].stdin.once('data', c => resolve(Buffer.from(c))));
    a.write('to-vm');
    expect((await fromTask).toString()).toBe('to-vm');
    const fromIo = new Promise<Buffer>(resolve => a.once('data', c => resolve(Buffer.from(c))));
    spawns[0].stdout.write('to-host');
    expect((await fromIo).toString()).toBe('to-host');
    expect(spawns[0].stderr.readableFlowing).toBe(true);
    bf.close();
    expect(a.destroyed).toBe(true);
    expect(b.destroyed).toBe(true);
    await expect(bf.nextBridge(new AbortController().signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('拨号前/后的取消、进程退出和缺少流都会销毁桥', async () => {
    const { vm, spawns } = fakeVm();
    const bf = bridgeFactory(vm, '/sandbox.py', 'id');
    const pre = new AbortController();
    pre.abort();
    await expect(bf.nextBridge(pre.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(spawns).toHaveLength(0);
    const post = new AbortController();
    const io = await bf.nextBridge(post.signal);
    post.abort();
    expect(io.destroyed).toBe(true);
    const io2 = await bf.nextBridge(new AbortController().signal);
    spawns[1].finish({ code: 1, signal: null });
    await waitFor(() => io2.destroyed);
    const missing = fakeVm();
    const badVm = missing.vm;
    badVm.spawn = () => ({
      child: { stdin: null, stdout: null, stderr: null } as unknown as ChildProcess,
      pid: -1, exited: Promise.resolve({ code: -1, signal: null }), stop: vi.fn(async () => {}),
    });
    await expect(bridgeFactory(badVm, '/x', 'id').nextBridge(new AbortController().signal))
      .rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  });
});

describe('loopback 宿主机回环转发', () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  });

  async function echoServer() {
    let connections = 0;
    const server = createServer(socket => {
      connections++;
      socket.on('error', () => {});
      socket.pipe(socket);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return { port: (server.address() as AddressInfo).port, connections: () => connections };
  }

  it('只转发白名单端口，双向传输并在清理时断开连接', async () => {
    const allowed = await echoServer();
    const other = await echoServer();
    const links = memoryLink();
    const stop = loopback(links.b, [allowed.port]);
    const stream = await links.a.openStream('vm.loopback', allowed.port);
    const got = new Promise<Buffer>(resolve => stream.once('data', c => resolve(Buffer.from(c))));
    stream.write('ping');
    expect((await got).toString()).toBe('ping');
    let rejected: boolean | undefined;
    // Use a second live listener so bypassing the whitelist keeps the stream
    // open and fails this wait instead of failing to connect anyway.
    const bad = await links.a.openStream('vm.loopback', other.port);
    bad.on('error', () => {});
    bad.once('close', () => { rejected = true; });
    try {
      await waitFor(() => rejected === true, 3000);
      expect(other.connections()).toBe(0);
    } finally {
      stop();
      stream.destroy();
      bad.destroy();
    }
    await waitFor(() => stream.destroyed);
  });

  it('限制 64 个并发转发连接', async () => {
    const { port, connections } = await echoServer();
    const links = memoryLink();
    const stop = loopback(links.b, [port]);
    const streams = await Promise.all(Array.from({ length: 64 }, () => links.a.openStream('vm.loopback', port)));
    await waitFor(() => connections() === 64);
    let rejected = false;
    const extra = await links.a.openStream('vm.loopback', port);
    extra.on('error', () => {});
    extra.once('close', () => { rejected = true; });
    await waitFor(() => rejected);
    expect(connections()).toBe(64);
    for (const stream of streams) stream.destroy();
    stop();
  });
});

describe.runIf(isWindows)('沙箱挂载校验与生命周期', () => {
  async function fixture(options: {
    isolate?: SandboxOptions['isolate'];
    directories?: SandboxOptions['directories'];
    networkState?: 'ok' | 'blocked';
    mountCode?: number;
    marker?: string;
    ensureError?: Error;
    netns?: string;
    netnsByNamespace?: Record<string, string>;
    netnsInodes?: Record<string, string>;
    spec?: GuestInstall;
    browserUid?: number;
    browserGid?: number;
    browserMode?: 'created' | 'existing';
    browserPrepCode?: number;
    browserPrepStdout?: string;
    browserMarker?: string;
    browserExit?: boolean;
    browserGuest?: boolean;
  } = {}) {
    const root = await tempDir('cosyee-sandbox-');
    const bundle = join(root.path, 'bundle');
    await mkdir(bundle);
    for (const file of ['host.mjs', 'sandbox.py', 'guard.py', 'wrapper.py', 'account_store.py', 'account-auth.json',
      ...(options.browserGuest === false ? [] : ['browser-guest.mjs'])])
      await writeFile(join(bundle, file), `${file}-content`);
    const account = join(root.path, 'account');
    await mkdir(account);
    const project = join(root.path, 'project');
    await mkdir(project);
    const reports: string[] = [];
    const installSpec: GuestInstall = options.spec ?? { kind: 'npm', package: 'fake-cli', version: '1.0.0', bin: 'fake' };
    const installTypes: string[] = [];
    const execs: { argv: readonly string[]; input?: string | Uint8Array }[] = [];
    const startInputs: string[] = [];
    const startProcs: { stop: ReturnType<typeof vi.fn>; stdin: PassThrough; exited: boolean }[] = [];
    const browserInputs: string[] = [];
    const browserProcs: { stop: ReturnType<typeof vi.fn>; stdin: PassThrough; exited: boolean }[] = [];
    const browserSpawns: string[][] = [];
    let networkState = options.networkState ?? 'ok';
    let mountCode = options.mountCode ?? 0;
    const linkPair = { current: undefined as { a: Link; b: Link } | undefined };
    let nextBridgeSeen: NextBridge | undefined;
    const connectCalls: NextBridge[] = [];
    const netnsInodes = new Map<string, string>(Object.entries(options.netnsInodes ?? {}));
    const inodeFor = (path: string) => {
      let inode = netnsInodes.get(path);
      if (!inode) {
        inode = String(4026530000 + netnsInodes.size);
        netnsInodes.set(path, inode);
      }
      return inode;
    };
    const vm: VmHost = {
      paths: drvfs,
      async status() { return { kind: 'wsl2', state: 'running' }; },
      async ensure() { if (options.ensureError) throw options.ensureError; },
      async exec(argv, o) {
        if (argv[0] === 'setsid') argv = argv.slice(2);
        execs.push({ argv, input: o?.input });
        if (argv[3] === 'check-cli') return { code: 0, stdout: '/opt/engine/cli-' + 'a'.repeat(64), stderr: '' };
        if (argv[0] === 'stat' && argv[1] === '-Lc' && argv[2] === '%i') {
          return { code: 0, stdout: inodeFor(argv[argv.length - 1]) + '\n', stderr: '' };
        }
        if (argv[0] === 'bash' && argv[2]?.includes('install.lock')) return { code: 0, stdout: '', stderr: '' };
        if (argv[0] === 'test') return { code: 1, stdout: '', stderr: '' };
        if (argv[0] === 'mktemp') return { code: 0, stdout: '/opt/engine/host.abcd1234\n', stderr: '' };
        if (argv[0] === 'bash' && argv[2]?.startsWith('cat >')) return { code: 0, stdout: '', stderr: '' };
        if (argv[0] === 'bash' && argv[2]?.includes('ln -s ../wrapper.py')) return { code: 0, stdout: '', stderr: '' };
        if (argv[0] === 'rm') return { code: 0, stdout: '', stderr: '' };
        if (argv[0] === 'printenv' && argv[1] === 'WSL_DISTRO_NAME') return { code: 0, stdout: 'test-browser', stderr: '' };
        if (argv[0] === 'sh' && argv.includes('browser-prep')) {
          return {
            code: options.browserPrepCode ?? 0,
            stdout: options.browserPrepStdout ??
              `${options.browserUid ?? 1000} ${options.browserGid ?? 1000} ${options.browserMode ?? 'created'}\n`,
            stderr: '',
          };
        }
        if (argv[0] === 'unshare' && argv.includes('mount')) {
          return { code: mountCode, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      spawn(argv) {
        if (argv[0] === 'unshare' && (argv.includes('start') || argv.includes('browser'))) {
          const browser = argv.includes('browser');
          if (browser) browserSpawns.push([...argv]);
          const inputs = browser ? browserInputs : startInputs;
          const procs = browser ? browserProcs : startProcs;
          const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
          let resolveExit!: (result: { code: number | null; signal: NodeJS.Signals | null }) => void;
          const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(r => { resolveExit = r; });
          let done = false;
          const finish = (result = { code: 0, signal: null as NodeJS.Signals | null }) => {
            if (done) return;
            done = true;
            resolveExit(result);
          };
          let input = '';
          stdin.on('data', chunk => {
            input += Buffer.from(chunk).toString();
            if (input.includes('\n')) {
              inputs.push(input);
              if (browser && options.browserExit) {
                finish({ code: 1, signal: null });
              } else {
                const marker = browser ? options.browserMarker ?? 'OK\n' : options.marker ?? 'OK\n';
                setTimeout(() => { if (!stdout.destroyed) stdout.write(marker); }, 5);
              }
            }
          });
          stdin.on('finish', () => finish());
          const stop = vi.fn(async () => {
            stdin.end();
            stdout.end();
            stderr.end();
            finish();
            await exited;
          });
          const record = { stop, stdin, get exited() { return done; } };
          procs.push(record);
          return {
            child: { stdin, stdout, stderr, pid: 4242 } as unknown as ChildProcess,
            pid: 4242, exited, stop,
          };
        }
        if (argv[0] === 'python3' && argv.includes('bridge')) {
          const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
          return {
            child: { stdin, stdout, stderr, pid: 5000 } as unknown as ChildProcess,
            pid: 5000, exited: new Promise(() => {}), stop: async () => {},
          };
        }
        throw new Error('未知 spawn: ' + argv.join(' '));
      },
      async stop() {},
      async drain() {},
      onState() { return () => {}; },
    };
    const network: NamespaceNetwork = {
      async ensure(namespaceId) {
        if (networkState !== 'ok') throw fault('EGRESS_BLOCKED', '网络不可用');
        return { netns: options.netnsByNamespace?.[namespaceId] ?? options.netns ?? '/run/netns/test' };
      },
      state() { return networkState as 'ok' | 'blocked'; },
      onState() { return () => {}; },
    };
    const connect = (nextBridge: NextBridge) => {
      connectCalls.push(nextBridge);
      nextBridgeSeen = nextBridge;
      const pair = memoryLink();
      pair.b.handle('vm.mountpoints', async () => undefined);
      linkPair.current = pair;
      setTimeout(() => { if (pair.b.state !== 'closed') pair.b.emit('vm.ready', {}); }, 5);
      return pair.a;
    };
    const host = createSandboxHost({
      vm, vmUse: {
        async refreshPolicy() {}, policy: () => ({ resident: false, idleMinutes: 10 }),
        async acquire(_u, o) { if (o.start) await vm.ensure({ signal: o.signal }); return { release() {} }; },
      },
      network, machine: 'local', bundle, connect,
      guestInstall: async type => { installTypes.push(type); return installSpec; },
      report: message => { reports.push(message); },
      isolate: options.isolate, directories: options.directories,
    }) as SandboxHost & { openBrowser: NonNullable<SandboxHost['openBrowser']> };
    async function open(overrides: Partial<Parameters<typeof host.open>[0]> = {}) {
      const spec: Parameters<typeof host.open>[0] = {
        key: 'account-1', namespaceId: 'ns-1', type: 'fake',
        site: {
          home: '/storage', env: { TEST_ENV: '1' }, unset: ['OLD_ENV'], mounts: [
            { host: account, guest: '/storage', mode: 'rw' },
          ],
        },
        ...overrides,
      };
      const handle = await host.open(spec);
      await waitFor(() => startInputs.length > 0);
      return { handle, spec, input: JSON.parse(startInputs.at(-1)!.trim()) as {
        netns: string; mounts: { host: string; guest: string; mode: string; file: boolean }[];
        cliRoot: string; start: Record<string, unknown>;
      } };
    }
    return {
      root, bundle, account, project, vm, network, reports, execs, startInputs, startProcs, linkPair,
      browserInputs, browserProcs, browserSpawns,
      connectCalls, installTypes, installSpec, host, open, ensureLink: () => linkPair.current!,
      setNetwork: (state: 'ok' | 'blocked') => { networkState = state; },
      setMountCode: (code: number) => { mountCode = code; },
      nextBridge: () => nextBridgeSeen,
      cleanup: async () => {
        // 所有打开的沙箱由测试自己关闭；这里只清理临时目录和未关闭的对端。
        await root.remove();
      },
    };
  }

  it('客体账号只传标识，不转换为宿主挂载，拒绝重叠补挂', async () => {
    const f = await fixture();
    try {
      const guestAccount = { txId: 'tx-1' };
      const home = '/home/self/.claude';
      const { input, handle } = await f.open({ type: 'claude', site: { home, env: {}, guestAccount, mounts: [] } });
      try {
        expect(input).toMatchObject({ guestAccount, accountHome: home, mounts: [] });
        await expect(handle.mount([{ host: f.account, guest: home + '/sessions', mode: 'rw' }])).rejects.toBeDefined();
      } finally { await handle.close(); }
    } finally { await f.cleanup(); }
  });

  it('prepare 校验 guest 路径、模式、存在性、硬链接与联接点', async () => {
      const dir = await tempDir('cosyee-prepare-');
    try {
      const ok = await prepare({ host: join(dir.path, 'nested', 'dir'), guest: '/storage', mode: 'ro', create: true });
      expect(ok).toEqual({ host: resolve(join(dir.path, 'nested', 'dir')), guest: '/storage', mode: 'ro', file: false });
      await writeFile(join(dir.path, 'file.txt'), 'x');
      const file = await prepare({ host: join(dir.path, 'file.txt'), guest: '/storage/f', mode: 'rw' });
      expect(file.file).toBe(true);
      const hard = join(dir.path, 'hard.txt');
      await hardlink(join(dir.path, 'file.txt'), hard);
      await expect(prepare({ host: hard, guest: '/storage/f', mode: 'ro' }))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      const target = await tempDir('cosyee-prepare-target-');
      try {
        await mkdir(target.path, { recursive: true });
        const linkPath = join(dir.path, 'linked');
        const remove = await junction(target.path, linkPath);
        try {
          await expect(prepare({ host: linkPath, guest: '/storage/link', mode: 'ro' }))
            .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
        } finally { await remove(); }
      } finally { await target.remove(); }
      await expect(prepare({ host: join(dir.path, 'missing'), guest: '/storage/x', mode: 'ro' }))
        .rejects.toMatchObject({ code: 'ENOENT' });
      const guests: { guest: string; mode: string }[] = [
        { guest: '/etc/passwd', mode: 'ro' },
        { guest: '/usr/local', mode: 'ro' },
        { guest: '/bin/x', mode: 'ro' },
        { guest: '/sbin/x', mode: 'ro' },
        { guest: '/lib', mode: 'ro' },
        { guest: '/lib/x', mode: 'ro' },
        { guest: '/lib64', mode: 'ro' },
        { guest: '/lib64/x', mode: 'ro' },
        { guest: '/proc/x', mode: 'ro' },
        { guest: '/dev/x', mode: 'ro' },
        { guest: '/sys/x', mode: 'ro' },
        { guest: '/engine/x', mode: 'ro' },
        { guest: '/cli/x', mode: 'ro' },
        { guest: '/ipc/x', mode: 'ro' },
        { guest: '/start.json', mode: 'ro' },
        { guest: '/run/x', mode: 'ro' },
        { guest: 'storage', mode: 'ro' },
        { guest: '/storage/', mode: 'ro' },
        { guest: '/storage//x', mode: 'ro' },
        { guest: '/storage/../x', mode: 'ro' },
        { guest: '/storage/./x', mode: 'ro' },
        { guest: '/storage/x\\y', mode: 'ro' },
        { guest: '/storage/x\0y', mode: 'ro' },
        { guest: '/storage/x\ny', mode: 'ro' },
        { guest: '/storage', mode: 'bad' },
      ];
      let fileIndex = 0;
      for (const guard of guests) {
        const file = join(dir.path, `guard-${fileIndex++}.txt`);
        await writeFile(file, 'x');
        await expect(prepare({ host: file, ...guard } as never), JSON.stringify(guard))
          .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: '不安全的沙箱挂载路径' });
      }
      for (const host of ['/home/self/x', 'relative/path', '\\\\server\\share']) {
        await expect(prepare({ host, guest: '/storage', mode: 'ro' } as never), host)
          .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: '只支持本地盘上的绝对路径' });
      }
      expect(ok.guest).toBe('/storage');
      // A create:true mount that later fails validation must remove the
      // directories it just created (including through a junction).
      const rollbackTarget = await tempDir('cosyee-prepare-rollback-');
      try {
        const linkPath = join(dir.path, 'rollback-link');
        const remove = await junction(rollbackTarget.path, linkPath);
        try {
          await expect(prepare({
            host: join(linkPath, 'new', 'deep'), guest: '/storage', mode: 'ro', create: true,
          })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: '不安全的沙箱挂载路径' });
          await expect(fsLstat(join(rollbackTarget.path, 'new'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally { await remove(); }
      } finally { await rollbackTarget.remove(); }
    } finally { await dir.remove(); }
  });

  it('初始挂载失败会回滚本次 create 新建的宿主目录', async () => {
    const f = await fixture();
    try {
      const first = join(f.root.path, 'batch-rollback', 'nested');
      await expect(f.host.open({
        key: 'rollback-1', namespaceId: 'ns-rollback', type: 'fake',
        site: {
          home: '/storage', env: {}, mounts: [
            { host: first, guest: '/storage', mode: 'ro', create: true },
            { host: join(f.root.path, 'never-created'), guest: '/etc/evil', mode: 'ro', create: true },
          ],
        },
      })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(f.startProcs).toHaveLength(0);
      await expect(fsLstat(join(f.root.path, 'batch-rollback'))).rejects.toMatchObject({ code: 'ENOENT' });

      const a = join(f.root.path, 'nested-a');
      const b = join(f.root.path, 'nested-b');
      await expect(f.host.open({
        key: 'rollback-2', namespaceId: 'ns-rollback', type: 'fake',
        site: {
          home: '/storage', env: {}, mounts: [
            { host: a, guest: '/one', mode: 'ro', create: true },
            { host: b, guest: '/one/two', mode: 'ro', create: true },
          ],
        },
      })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(f.startProcs).toHaveLength(0);
      await expect(fsLstat(a)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fsLstat(b)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await f.cleanup(); }
  });

  it('按机附加只读目录，保留工作区补挂，撤销阻断旧驱动并在重开时移除', async () => {
    const dirs: ReturnType<NonNullable<SandboxOptions['directories']>> = [];
    const a = await fixture({ directories: () => dirs });
    const b = await fixture({ directories: () => [] });
    const handles: SandboxHandle[] = [];
    try {
      const host = join(a.root.path, 'extra');
      await mkdir(host);
      dirs.push({ host, guest: '/mnt/extra', readOnly: true });
      const first = await a.open();
      handles.push(first.handle);
      const other = await b.open();
      handles.push(other.handle);
      expect(first.input.mounts).toContainEqual({ host, guest: '/mnt/extra', mode: 'ro', file: false });
      expect(other.input.mounts).toHaveLength(1);
      await first.handle.mount([{ host: a.project, guest: drvfs.toGuest(a.project), mode: 'rw' }]);
      await expect(first.handle.mount([{ host, guest: drvfs.toGuest(host), mode: 'rw' }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      dirs.length = 0;
      await expect(first.handle.link.call('driver.start', {})).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(first.handle.mount([])).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(first.handle.link.state).toBe('closed');
      const next = await a.open();
      handles.push(next.handle);
      expect(next.input.mounts).toHaveLength(1);
    } finally {
      await Promise.all(handles.map(handle => handle.close()));
      await a.cleanup(); await b.cleanup();
    }
  });

  it('无 isolate 时报告回退，启动参数、挂载、补挂和关闭清理正确', async () => {
    const f = await fixture();
    let handle: SandboxHandle | undefined;
    try {
      const opened = await f.open();
      handle = opened.handle;
      expect(f.reports).toContain('宿主机无法保证只读、禁联网和路径隔离，搜索和 Git 查询将由虚拟机执行');
      expect(f.installTypes).toEqual(['fake']);
      const input = opened.input;
      expect(input.netns).toBe('/run/netns/test');
      expect(input.mounts).toEqual([{ host: resolve(f.account), guest: '/storage', mode: 'rw', file: false }]);
      expect(input.cliRoot).toMatch(/^\/opt\/engine\/cli-[a-f0-9]{64}$/);
      expect(input.start).toMatchObject({
        machine: 'local', type: 'fake', cli: { command: '/cli/bin/fake', version: '1.0.0' },
        ports: [], env: { TEST_ENV: '1' }, unset: ['OLD_ENV'], accelerate: false,
      });
      // 安装目录/宿主部署以及启动参数都经过 fake vm.exec，且安装带上沙箱的网络命名空间。
      const installCall = f.execs.find(e => e.argv[0] === 'bash' && e.argv[2]?.includes('install.lock'));
      expect(installCall).toBeTruthy();
      expect(installCall!.argv.slice(5, 9)).toEqual(['fake', 'npm', 'netns', 'test']);
      expect(f.execs.some(e => e.argv[0] === 'mktemp')).toBe(true);
      expect(f.execs.some(e => e.argv[0] === 'bash' && e.argv[2]?.includes('ln -s ../wrapper.py'))).toBe(true);
      expect(f.linkPair.current!.a.state).toBe('open');

      // 运行中补挂项目：写入 mount 输入并记录活动挂载。
      await handle.mount([{ host: f.project, guest: '/mnt/f/project', mode: 'ro' }]);
      const mountCall = f.execs.find(e => e.argv[0] === 'unshare' && e.argv.includes('mount'));
      expect(mountCall).toBeTruthy();
      expect(JSON.parse(mountCall!.input!.toString())).toEqual([
        { host: resolve(f.project), guest: '/mnt/f/project', mode: 'ro', file: false },
      ]);
      // 幂等重挂不重复执行。
      const before = f.execs.filter(e => e.argv[0] === 'unshare' && e.argv.includes('mount')).length;
      await handle.mount([{ host: f.project, guest: '/mnt/f/project', mode: 'ro' }]);
      expect(f.execs.filter(e => e.argv[0] === 'unshare' && e.argv.includes('mount'))).toHaveLength(before);
      // 同目标不同 host 或路径嵌套冲突。
      await expect(handle.mount([{ host: f.account, guest: '/mnt/f/project', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(handle.mount([{ host: f.project, guest: '/storage/sub', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(handle.mount([{ host: f.account, guest: '/storage/sub', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await handle.mount([{ host: f.project, guest: '/project', mode: 'ro' }]);
      await expect(handle.mount([{ host: f.account, guest: '/project/sub', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(handle.mount([{ host: f.project, guest: '/etc/x', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      f.setNetwork('blocked');
      await expect(handle.mount([{ host: f.project, guest: '/blocked', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      f.setNetwork('ok');

      const proc = f.startProcs[0];
      expect(proc.exited).toBe(false);
      await handle.close();
      expect(proc.stop).toHaveBeenCalled();
      expect(f.linkPair.current!.a.state).toBe('closed');
      expect(f.linkPair.current!.b.state).toBe('closed');
      await expect(handle.close()).resolves.toBeUndefined();
    } finally {
      await handle?.close().catch(() => {});
      await f.cleanup();
    }
  });

  it('isolate 启用加速并在补挂时授予项目视图，失败时报告并回退', async () => {
    const grants: { root: string; closed: number }[] = [];
    const isolate = vi.fn(async (root: string): Promise<IsolatedProject> => {
      const grant = { root, closed: 0 };
      grants.push(grant);
      return {
        async acquire() { throw new Error('未使用'); },
        async close() { grant.closed++; },
      };
    });
    const f = await fixture({ isolate });
    let handle: SandboxHandle | undefined;
    try {
      const opened = await f.open({
        site: {
          home: '/storage', env: {}, mounts: [{ host: f.account, guest: '/storage', mode: 'ro' }],
          loopback: [12345, 12345, 23456],
        },
      });
      handle = opened.handle;
      expect(f.reports).toHaveLength(0);
      expect(opened.input.start.accelerate).toBe(true);
      expect(opened.input.start.ports).toEqual([12345, 23456]);
      expect(isolate).not.toHaveBeenCalled();
      const guest = drvfs.toGuest(f.project);
      await handle.mount([{ host: f.project, guest, mode: 'ro' }]);
      expect(isolate).toHaveBeenCalledWith(resolve(f.project));
      expect(grants).toHaveLength(1);
      // 非一一映射 guest 的挂载不交给宿主隔离视图。
      await handle.mount([{ host: f.project, guest: '/renamed', mode: 'ro' }]);
      expect(grants).toHaveLength(1);
      // 使用隔离项目时启动参数和 accelerate 保持真。
      expect(f.startInputs[0]).toContain('"accelerate":true');
      // 隔离失败只报告回退，补挂仍成功。
      isolate.mockRejectedValueOnce(new Error('broker 不可用'));
      const another = join(f.root.path, 'another');
      await mkdir(another);
      await handle.mount([{ host: another, guest: drvfs.toGuest(another), mode: 'ro' }]);
      expect(f.reports).toContain('项目无法隔离，已回退虚拟机内执行');
      await handle.close();
      expect(grants.every(g => g.closed === 1)).toBe(true);
    } finally {
      await handle?.close().catch(() => {});
      await f.cleanup();
    }
  });

  it('挂载/启动失败会关闭沙箱，网络和路径错误在启动前拒绝', async () => {
    const f = await fixture({ mountCode: 1 });
    let handle: SandboxHandle | undefined;
    try {
      const opened = await f.open();
      handle = opened.handle;
      await expect(handle.mount([{ host: f.project, guest: '/project', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect(f.startProcs[0].stop).toHaveBeenCalled();
      expect(f.linkPair.current!.a.state).toBe('closed');
      await expect(handle.mount([{ host: f.project, guest: '/project', mode: 'ro' }]))
        .rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    } finally {
      await handle?.close().catch(() => {});
      await f.cleanup();
    }

    const blocked = await fixture({ networkState: 'blocked' });
    try {
      await expect(blocked.host.open({
        key: 'a', namespaceId: 'ns', type: 'fake',
        site: { home: '/storage', env: {}, mounts: [] },
      })).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      expect(blocked.startProcs).toHaveLength(0);
    } finally { await blocked.cleanup(); }

    const badNet = await fixture({ netns: '../etc/passwd' });
    try {
      await expect(badNet.host.open({
        key: 'a', namespaceId: 'ns', type: 'fake',
        site: { home: '/storage', env: {}, mounts: [] },
      })).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
    } finally { await badNet.cleanup(); }

    for (const netns of [
      '/var/run/netns/test', '/run/netns/../test', '/run/netns/x/../test', '/run/netns/.',
      '/run/other/test', '/proc/self/ns/net', '/proc/0/ns/net', '/proc/12/root/ns/net',
    ]) {
      const bad = await fixture({ netns });
      try {
        await expect(bad.host.open({
          key: 'a', namespaceId: 'ns', type: 'fake',
          site: { home: '/storage', env: {}, mounts: [] },
        }), netns).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
        expect(bad.startProcs).toHaveLength(0);
      } finally { await bad.cleanup(); }
    }

    const procNet = await fixture({ netns: '/proc/4242/ns/net' });
    try {
      const opened = await procNet.open();
      expect(opened.input.netns).toBe('/proc/4242/ns/net');
      const installCall = procNet.execs.find(e => e.argv[0] === 'bash' && e.argv[2]?.includes('install.lock'));
      expect(installCall?.argv.slice(5, 9)).toEqual(['fake', 'npm', 'nsenter', '/proc/4242/ns/net']);
      expect(opened.input.start.uid).toBeGreaterThanOrEqual(1001);
      expect(opened.input.start.loopbackAddress).toMatch(/^127\.0\.0\.\d+$/);
      await opened.handle.close();
    } finally { await procNet.cleanup(); }

    const nested = await fixture();
    try {
      await expect(nested.host.open({
        key: 'a', namespaceId: 'ns', type: 'fake',
        site: {
          home: '/storage', env: {},
          mounts: [
            { host: nested.account, guest: '/storage', mode: 'ro' },
            { host: nested.project, guest: '/storage/sub', mode: 'ro' },
          ],
        },
      })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(nested.startProcs).toHaveLength(0);
    } finally { await nested.cleanup(); }

    const wrong = await fixture({ marker: 'NO\n' });
    try {
      await expect(wrong.host.open({
        key: 'a', namespaceId: 'ns', type: 'fake',
        site: { home: '/storage', env: {}, mounts: [] },
      })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect(wrong.startProcs[0].stop).toHaveBeenCalled();
    } finally { await wrong.cleanup(); }

    const plainError = await fixture({ ensureError: new Error('boom') });
    try {
      await expect(plainError.host.open({
        key: 'a', namespaceId: 'ns', type: 'fake',
        site: { home: '/storage', env: {}, mounts: [] },
      })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    } finally { await plainError.cleanup(); }
  });

  it('createSandboxHost 按 key 复用、identity 变化冲突、失败遗忘、关闭后可重开', async () => {
    const f = await fixture();
    const site: AccountSite = { home: '/storage', env: {}, mounts: [{ host: f.account, guest: '/storage', mode: 'ro' }] };
    const spec = { key: 'k', namespaceId: 'ns', type: 'fake' as const, site };
    const handles: SandboxHandle[] = [];
    try {
      const [first, second] = await Promise.all([f.host.open(spec), f.host.open(spec)]);
      expect(first).toBe(second);
      handles.push(first);
      expect(f.startProcs).toHaveLength(1);
      await waitFor(() => f.startInputs.length === 1);
      await expect(f.host.open({ ...spec, site: { ...site, env: { CHANGED: '1' } } }))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      const otherNs = await f.host.open({ ...spec, namespaceId: 'ns-2' });
      handles.push(otherNs);
      expect(otherNs).not.toBe(first);
      await waitFor(() => f.startProcs.length === 2);
      await first.close();
      const reopened = await f.host.open(spec);
      handles.push(reopened);
      expect(reopened).not.toBe(first);
      await waitFor(() => f.startProcs.length === 3);
      // 关闭后再用相同 key 会创建新沙箱，旧 identity 不再冲突。
      await expect(f.host.open(spec)).resolves.toBe(reopened);
    } finally {
      for (const handle of handles) await handle.close().catch(() => {});
      await f.cleanup();
    }

    const flaky = await fixture({ networkState: 'blocked' });
    try {
      const spec2 = { key: 'k', namespaceId: 'ns', type: 'fake' as const,
        site: { home: '/storage', env: {}, mounts: [] as never[] } };
      await expect(flaky.host.open(spec2)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      flaky.setNetwork('ok');
      const opened = await flaky.host.open(spec2);
      expect(opened).toBeTruthy();
      await opened.close();
    } finally { await flaky.cleanup(); }
  });

  it('同一 namespace 并发沙箱分配独立 uid 与回环地址，关闭后释放槽位', async () => {
    const f = await fixture();
    const handles: SandboxHandle[] = [];
    try {
      const spec = (key: string) => ({
        key, namespaceId: 'ns-shared', type: 'fake' as const,
        site: { home: '/storage', env: {}, mounts: [{ host: f.account, guest: '/storage', mode: 'ro' as const }] },
      });
      const [a, b] = await Promise.all([f.host.open(spec('a')), f.host.open(spec('b'))]);
      handles.push(a, b);
      const inputs = f.startInputs.map(text => JSON.parse(text.trim()).start as Record<string, unknown>);
      expect(inputs).toHaveLength(2);
      const [sa, sb] = inputs;
      expect(typeof sa.uid).toBe('number');
      expect(sa.uid).not.toBe(sb.uid);
      expect(sa.loopbackAddress).not.toBe(sb.loopbackAddress);
      expect(sa.loopbackAddress).toBe(`127.0.0.${Number(sa.uid) - 999}`);
      expect(sb.loopbackAddress).toBe(`127.0.0.${Number(sb.uid) - 999}`);
      const priorUids = inputs.map(item => item.uid);
      await a.close();
      const c = await f.host.open(spec('c'));
      handles.push(c);
      await waitFor(() => f.startInputs.length === 3);
      const sc = JSON.parse(f.startInputs[2].trim()).start as Record<string, unknown>;
      expect(priorUids).toContain(sc.uid);
      expect(sc.loopbackAddress).toBe(`127.0.0.${Number(sc.uid) - 999}`);
    } finally {
      for (const handle of handles) await handle.close().catch(() => {});
      await f.cleanup();
    }
  });

  it('同一 netns 的 /run/netns 与 /proc/<pid>/ns/net 写法按身份共享槽位，不会冲突', async () => {
    const f = await fixture({
      netnsByNamespace: { 'ns-run': '/run/netns/shared', 'ns-proc': '/proc/4242/ns/net' },
      netnsInodes: { '/run/netns/shared': '4026532001', '/proc/4242/ns/net': '4026532001' },
    });
    const handles: SandboxHandle[] = [];
    try {
      const site = {
        home: '/storage', env: {}, mounts: [{ host: f.account, guest: '/storage', mode: 'ro' as const }],
      };
      const [a, b] = await Promise.all([
        f.host.open({ key: 'a', namespaceId: 'ns-run', type: 'fake', site }),
        f.host.open({ key: 'b', namespaceId: 'ns-proc', type: 'fake', site }),
      ]);
      handles.push(a, b);
      await waitFor(() => f.startInputs.length === 2);
      const inputs = f.startInputs.map(text => JSON.parse(text.trim()) as {
        netns: string; start: { uid: number; loopbackAddress: string };
      });
      expect(inputs.map(item => item.netns).sort()).toEqual(['/proc/4242/ns/net', '/run/netns/shared']);
      expect(new Set(inputs.map(item => item.start.uid)).size).toBe(2);
      expect(new Set(inputs.map(item => item.start.loopbackAddress)).size).toBe(2);
      for (const item of inputs) {
        expect(item.start.loopbackAddress).toBe(`127.0.0.${item.start.uid - 999}`);
      }
      const statCalls = f.execs.filter(item => item.argv[0] === 'stat');
      expect(statCalls.map(item => item.argv.at(-1)).sort()).toEqual(['/proc/4242/ns/net', '/run/netns/shared']);
    } finally {
      for (const handle of handles) await handle.close().catch(() => {});
      await f.cleanup();
    }
  });

  it('openBrowser 在副作用前拒绝非法参数', async () => {
    const f = await fixture();
    const key = 'b'.repeat(64);
    const spec = {
      key, namespaceId: 'ns-1',
      netns: '/run/netns/browser-' + key,
      dataDir: '/var/lib/cosyee/browser/' + key,
    };
    try {
      for (const bad of [
        null,
        { ...spec, key: '' },
        { ...spec, key: 'a/b' },
        { ...spec, key: 'a'.repeat(129) },
        { ...spec, netns: '/run/netns/browser-other' },
        { ...spec, dataDir: '/var/lib/cosyee/browser/other' },
        { ...spec, namespaceId: '' },
        { ...spec, namespaceId: 'x'.repeat(257) },
      ]) {
        await expect(f.host.openBrowser(bad as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      }
      expect(f.execs).toHaveLength(0);
      expect(f.browserProcs).toHaveLength(0);
      expect(f.connectCalls).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it('openBrowser 拒绝 key 与 netns/dataDir 一致拼接的非法 key', async () => {
    const f = await fixture();
    try {
      for (const key of ['../x', 'a b', 'a\n', 'ＡＢ', 'a'.repeat(129)]) {
        const spec = {
          key, namespaceId: 'ns-1',
          netns: '/run/netns/browser-' + key,
          dataDir: '/var/lib/cosyee/browser/' + key,
        };
        await expect(f.host.openBrowser(spec), JSON.stringify(key))
          .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      }
      expect(f.execs).toHaveLength(0);
      expect(f.browserProcs).toHaveLength(0);
      expect(f.connectCalls).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it('openBrowser 准备用户与 dataDir、部署 guest 并等待链路打开，关闭幂等且保留 dataDir', async () => {
    const f = await fixture();
    const key = 'c'.repeat(64);
    const spec = {
      key, namespaceId: 'ns-1',
      netns: '/run/netns/browser-' + key,
      dataDir: '/var/lib/cosyee/browser/' + key,
    };
    let handle: SandboxHandle | undefined;
    try {
      handle = await f.host.openBrowser(spec);
      expect(handle.link.state).toBe('open');
      await waitFor(() => f.browserInputs.length === 1);
      expect(JSON.parse(f.browserInputs[0].trim())).toEqual({
        key, netns: spec.netns, dataDir: spec.dataDir, uid: 1000, gid: 1000,
      });
      const prep = f.execs.find(entry => entry.argv[0] === 'sh' && entry.argv.includes('browser-prep'));
      expect(prep).toBeTruthy();
      expect(prep!.argv.at(-1)).toBe(spec.dataDir);
      const runtime = f.execs.find(entry => entry.argv.includes('browser-runtime'));
      expect(runtime).toBeDefined();
      expect(f.execs.indexOf(runtime!)).toBeLessThan(f.execs.indexOf(prep!));
      expect(prep!.argv[3]).toContain('id -u browser');
      expect(prep!.argv[3]).toContain('useradd --system --no-create-home --home-dir /home/browser --shell /usr/sbin/nologin browser');
      const uploads = f.execs.filter(entry => entry.argv[0] === 'bash' && entry.argv[2]?.startsWith('cat >'));
      expect(uploads).toHaveLength(7);
      expect(uploads.map(entry => entry.argv[4])).toEqual(expect.arrayContaining([
        expect.stringMatching(/\/browser-guest\.mjs$/),
      ]));
      expect(f.browserSpawns).toHaveLength(1);
      expect(f.browserSpawns[0].slice(0, 7)).toEqual([
        'unshare', '--mount', '--propagation', 'private', '--', 'python3', '-I',
      ]);
      expect(f.browserSpawns[0][7]).toMatch(/\/sandbox\.py$/);
      expect(f.browserSpawns[0][8]).toBe('browser');
      expect(f.browserSpawns[0][9]).toMatch(/^[0-9a-f-]{36}$/);
      await expect(handle.mount([])).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      const proc = f.browserProcs[0];
      await handle.close();
      expect(proc.stop).toHaveBeenCalledTimes(1);
      expect(handle.link.state).toBe('closed');
      await handle.close();
      expect(proc.stop).toHaveBeenCalledTimes(1);
      expect(f.execs.some(entry => entry.argv[0] === 'rm' && entry.argv.includes(spec.dataDir))).toBe(false);
    } finally {
      await handle?.close().catch(() => {});
      await f.cleanup();
    }
  });

  it('openBrowser 同 key 复用、identity 冲突、关闭后可重开', async () => {
    const f = await fixture();
    const key = 'd'.repeat(64);
    const spec = {
      key, namespaceId: 'ns-1',
      netns: '/run/netns/browser-' + key,
      dataDir: '/var/lib/cosyee/browser/' + key,
    };
    const handles: SandboxHandle[] = [];
    try {
      const [a, b] = await Promise.all([f.host.openBrowser(spec), f.host.openBrowser(spec)]);
      expect(a).toBe(b);
      handles.push(a);
      expect(f.browserProcs).toHaveLength(1);
      await expect(f.host.openBrowser({ ...spec, namespaceId: 'ns-2' }))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await a.close();
      const c = await f.host.openBrowser(spec);
      handles.push(c);
      expect(c).not.toBe(a);
      expect(f.browserProcs).toHaveLength(2);
    } finally {
      for (const handle of handles) await handle.close().catch(() => {});
      await f.cleanup();
    }
  });

  it('openBrowser 拒绝不合规 uid/gid、prepare 失败和异常输出，不部署或启动', async () => {
    const key = 'f'.repeat(64);
    const spec = {
      key, namespaceId: 'ns-1',
      netns: '/run/netns/browser-' + key,
      dataDir: '/var/lib/cosyee/browser/' + key,
    };
    const cases = [
      ['uid=0', { browserUid: 0 }],
      ['uid=1001', { browserUid: 1001 }],
      ['uid=1253', { browserUid: 1253 }],
      ['gid=0', { browserGid: 0 }],
      ['prepare failed', { browserPrepCode: 1 }],
      ['malformed output', { browserPrepStdout: 'bad\n' }],
    ] as const;
    for (const [name, options] of cases) {
      const f = await fixture(options);
      try {
        await expect(f.host.openBrowser(spec), name).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
        expect(f.browserProcs, name).toHaveLength(0);
        expect(f.execs.some(entry => entry.argv[0] === 'bash' && entry.argv[2]?.startsWith('cat >')), name).toBe(false);
      } finally { await f.cleanup(); }
    }
  });

  it('openBrowser 失败时按是否新建 dataDir 清理并遗忘，未就绪或提前退出也清理', async () => {
    const key = 'e'.repeat(64);
    const spec = {
      key, namespaceId: 'ns-1',
      netns: '/run/netns/browser-' + key,
      dataDir: '/var/lib/cosyee/browser/' + key,
    };
    const createdOptions = { browserMarker: 'NO\n' };
    const created = await fixture(createdOptions);
    let createdHandle: SandboxHandle | undefined;
    try {
      await expect(created.host.openBrowser(spec)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect(created.execs.some(entry => entry.argv[0] === 'rm' && entry.argv.includes(spec.dataDir))).toBe(true);
      expect(created.browserProcs[0].stop).toHaveBeenCalledTimes(1);
      createdOptions.browserMarker = 'OK\n';
      createdHandle = await created.host.openBrowser(spec);
      expect(created.browserProcs).toHaveLength(2);
    } finally {
      await createdHandle?.close().catch(() => {});
      await created.cleanup();
    }
    const existingOptions: { browserMode: 'existing'; browserMarker: string } = {
      browserMode: 'existing', browserMarker: 'NO\n',
    };
    const existing = await fixture(existingOptions);
    let existingHandle: SandboxHandle | undefined;
    try {
      await expect(existing.host.openBrowser(spec)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect(existing.execs.some(entry => entry.argv[0] === 'rm' && entry.argv.includes(spec.dataDir))).toBe(false);
      existingOptions.browserMarker = 'OK\n';
      existingHandle = await existing.host.openBrowser(spec);
      expect(existing.browserProcs).toHaveLength(2);
    } finally {
      await existingHandle?.close().catch(() => {});
      await existing.cleanup();
    }
    const broken = await fixture({ browserGuest: false });
    try {
      await expect(broken.host.openBrowser(spec)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect(broken.execs.some(entry => entry.argv[0] === 'rm' && entry.argv.includes(spec.dataDir))).toBe(true);
      expect(broken.browserProcs).toHaveLength(0);
    } finally { await broken.cleanup(); }
    const exitedOptions = { browserExit: true };
    const exited = await fixture(exitedOptions);
    let exitedHandle: SandboxHandle | undefined;
    try {
      await expect(exited.host.openBrowser(spec)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect(exited.browserProcs).toHaveLength(1);
      expect(exited.browserProcs[0].stop).toHaveBeenCalledTimes(1);
      expect(exited.execs.some(entry => entry.argv[0] === 'rm' && entry.argv.includes(spec.dataDir))).toBe(true);
      exitedOptions.browserExit = false;
      exitedHandle = await exited.host.openBrowser(spec);
      expect(exited.browserProcs).toHaveLength(2);
    } finally {
      await exitedHandle?.close().catch(() => {});
      await exited.cleanup();
    }
    const down = await fixture({ ensureError: new Error('down') });
    try {
      await expect(down.host.openBrowser(spec)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
      expect(down.execs).toHaveLength(0);
    } finally { await down.cleanup(); }
  });

  it('prepareBrowser 脚本拒绝非法 uid/gid 与符号链接 dataDir', async () => {
    const f = await fixture();
    let handle: SandboxHandle | undefined;
    try {
      const key = 'a'.repeat(64);
      const spec = {
        key, namespaceId: 'ns-1',
        netns: '/run/netns/browser-' + key,
        dataDir: '/var/lib/cosyee/browser/' + key,
      };
      handle = await f.host.openBrowser(spec);
      await handle.close();
      handle = undefined;
      const prep = f.execs.find(entry => entry.argv[0] === 'sh' && entry.argv.includes('browser-prep'));
      expect(prep).toBeTruthy();
      const script = prep!.argv[3];
      const bash = findBash();
      if (bash) {
        const temp = join(f.root.path, 'prepare-browser');
        await mkdir(temp);
        await writeFile(join(temp, 'prepare.sh'), script.replaceAll('\r\n', '\n'));
        const wrapper = [
          'id() {',
          '  if [ "$1" = "-u" ]; then printf \'%s\\n\' "$FAKE_UID"; else printf \'%s\\n\' "$FAKE_GID"; fi',
          '}',
          'useradd() { :; }',
          'install() { :; }',
          'chown() { :; }',
          'chmod() { :; }',
          'script=$1; shift',
          '. "./$script"',
        ].join('\n') + '\n';
        const run = (uid: number, gid: number, dataDir: string) => spawnSync(
          bash,
          ['-c', wrapper, 'bash', 'prepare.sh', dataDir.replaceAll('\\', '/')],
          {
            cwd: temp, encoding: 'utf8', timeout: 30_000, windowsHide: true,
            env: { ...process.env, FAKE_UID: String(uid), FAKE_GID: String(gid) },
          },
        );
        for (const [name, uid, gid] of [
          ['uid=0', 0, 1000],
          ['uid=1001', 1001, 1000],
          ['uid=1253', 1253, 1000],
          ['gid=0', 1000, 0],
        ] as const) {
          const result = run(uid, gid, join(temp, 'not-created'));
          expect(result.error, name).toBeUndefined();
          expect(result.status, name + ': ' + result.stderr).toBeGreaterThan(0);
          expect(result.stdout, name).toBe('');
        }
        const target = join(temp, 'real-dir');
        await mkdir(target);
        const linked = join(temp, 'linked-dir');
        const removeLink = await junction(target, linked);
        try {
          const result = run(1000, 1000, linked);
          expect(result.error, 'symlink').toBeUndefined();
          expect(result.status, 'symlink: ' + result.stderr).toBeGreaterThan(0);
          expect(result.stdout, 'symlink').toBe('');
        } finally {
          await removeLink();
        }
        const ok = run(1000, 1000, join(temp, 'fresh-dir'));
        expect(ok.error, 'accept').toBeUndefined();
        expect(ok.status, ok.stderr).toBe(0);
        expect(ok.stdout.trim(), ok.stderr).toBe('1000 1000 created');
      }
      expect(script).toContain('test "$uid" -ne 0');
      expect(script).toContain('if test "$uid" -ge 1001 && test "$uid" -le 1253; then exit 1; fi');
      expect(script).toContain('test "$gid" -ne 0');
      expect(script).toContain('if test -L "$dir"; then exit 1; fi');
    } finally {
      await handle?.close().catch(() => {});
      await f.cleanup();
    }
  });
});
