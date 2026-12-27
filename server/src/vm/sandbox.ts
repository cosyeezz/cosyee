import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import { connect as tcp } from 'node:net';
import { resolve, win32 } from 'node:path';
import { Duplex } from 'node:stream';
import {
  EngineFault, fault, type GuestInstall, type Link, type NamespaceNetwork, type SandboxHandle,
  type SandboxHost, type SandboxMount, type VmHost, type VmUseTracker,
} from '../engine/contract.ts';
import { ensureBrowserRuntime } from './browserRuntime.ts';
import { locateEngineHost } from './engineHost.ts';
import { deployHost } from './install.ts';
import { CliManager } from './cliManager.js';
import { drvfs } from './paths.ts';
import { serveRead, type IsolatedProject } from './readonly.ts';

export type NextBridge = (signal: AbortSignal) => Promise<Duplex>;
type Open = Parameters<SandboxHost['open']>[0];
type BrowserOpen = Parameters<NonNullable<SandboxHost['openBrowser']>>[0];
export interface SandboxOptions {
  vm: VmHost;
  vmUse: VmUseTracker & Partial<Pick<import('./lifecycle.js').VmLifecycle, 'policy' | 'refreshPolicy'>>;
  network: NamespaceNetwork;
  machine: string;
  /** Directory produced by bundleHost; defaults to locateEngineHost(). */
  bundle?: string;
  connect(nextBridge: NextBridge): Link;
  guestInstall(type: string): Promise<GuestInstall>;
  report(message: string): void;
  /** Omit unless the OS broker can enforce the full IsolatedProject contract. */
  isolate?(root: string): Promise<IsolatedProject>;
}

const blocked = () => fault('EGRESS_BLOCKED', '隔离网络不可用，无法启动沙箱');
const unavailable = () => fault('ENGINE_UNAVAILABLE', '虚拟机沙箱启动失败');
const invalid = () => fault('INVALID_ARGUMENT', '不安全的沙箱挂载路径');
const invalidBrowser = () => fault('INVALID_ARGUMENT', '浏览器沙箱参数无效');

function validateBrowserSpec(spec: BrowserOpen) {
  if (!spec || typeof spec !== 'object') throw invalidBrowser();
  const { key, namespaceId, netns, dataDir } = spec;
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(key)
    || typeof namespaceId !== 'string' || !namespaceId || namespaceId.length > 256
    || netns !== '/run/netns/browser-' + key
    || dataDir !== '/var/lib/cosyee/browser/' + key) throw invalidBrowser();
}

const prepareBrowser = String.raw`
set -eu
if ! id -u browser >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir /home/browser --shell /usr/sbin/nologin browser || true
fi
uid=$(id -u browser)
gid=$(id -g browser)
test "$uid" -ne 0
if test "$uid" -ge 1001 && test "$uid" -le 1253; then exit 1; fi
test "$gid" -ne 0
dir=$1
if test -L "$dir"; then exit 1; fi
if test ! -e "$dir"; then
  parent=$(dirname "$dir")
  if test ! -e "$parent"; then
    install -d -m 755 "$parent"
  fi
  install -d -m 700 -o "$uid" -g "$gid" "$dir"
  created=created
else
  test -d "$dir"
  chown "$uid:$gid" "$dir"
  chmod 700 "$dir"
  created=existing
fi
printf '%s %s %s\n' "$uid" "$gid" "$created"
`;

const MAX_SLOTS = 253;
const slots = new Map<string, Set<number>>();

async function netnsIdentity(vm: VmHost, net: string) {
  // Both /run/netns/<name> (bind mount) and /proc/<pid>/ns/net resolve to the
  // same nsfs inode for one live network namespace, regardless of spelling.
  const result = await vm.exec(['stat', '-Lc', '%i', '--', net]);
  const inode = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9]+$/.test(inode)) throw blocked();
  return inode;
}

function acquireSlot(net: string) {
  let used = slots.get(net);
  if (!used) {
    used = new Set();
    slots.set(net, used);
  }
  for (let slot = 1; slot <= MAX_SLOTS; slot++) {
    if (!used.has(slot)) {
      used.add(slot);
      return slot;
    }
  }
  if (used.size === 0) slots.delete(net);
  throw fault('ENGINE_UNAVAILABLE', '同一网络命名空间的沙箱数量已达上限');
}

function releaseSlot(net: string, slot: number) {
  const used = slots.get(net);
  if (!used) return;
  used.delete(slot);
  if (used.size === 0) slots.delete(net);
}

async function removeCreatedDirs(dirs: readonly string[]) {
  for (const dir of [...dirs].reverse()) {
    try { await rmdir(dir); } catch { /* Best effort: pre-existing or non-empty. */ }
  }
}

async function prepareTracked(mount: SandboxMount) {
  const { guest, mode } = mount;
  if (!/^\/[^/]+/.test(guest) || guest.split('/').slice(1).some(part => !part || part === '.' || part === '..')
    || /[\\\0\r\n]/.test(guest) || /^\/(usr|bin|sbin|lib(?:64)?|etc|proc|dev|sys|engine|cli|ipc|start\.json|run)(\/|$)/.test(guest)
    || !['ro', 'rw'].includes(mode)) throw invalid();
  drvfs.toGuest(mount.host);
  const host = win32.normalize(mount.host);
  const created: string[] = [];
  try {
    if (mount.create) {
      const missing: string[] = [];
      let current = host;
      while (true) {
        const info = await lstat(current).catch(err => {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw err;
        });
        if (info) break;
        missing.push(current);
        const parent = win32.dirname(current);
        if (parent === current) throw invalid();
        current = parent;
      }
      if (!missing.length) await mkdir(host, { recursive: true });
      else {
        for (const dir of missing.reverse()) {
          try {
            await mkdir(dir);
            created.push(dir);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          }
        }
      }
    }
    const info = await lstat(host);
    if ((!info.isDirectory() && !info.isFile()) || (info.isFile() && info.nlink > 1)
      || resolve(await realpath(host)).toLowerCase() !== resolve(host).toLowerCase()) throw invalid();
    return { mount: { host, guest, mode, file: info.isFile() }, created };
  } catch (err) {
    await removeCreatedDirs(created);
    throw err;
  }
}

export async function prepare(mount: SandboxMount) {
  return (await prepareTracked(mount)).mount;
}

/** A bridge owns one carrier only. The supervisor and the logical Link outlive it. */
export function bridgeFactory(vm: VmHost, script: string, id: string) {
  const live = new Set<Duplex>();
  let closed = false;
  const nextBridge: NextBridge = async signal => {
    if (closed || signal.aborted) throw fault('CANCELLED', '沙箱桥接已取消');
    const task = vm.spawn(['python3', '-I', script, 'bridge', id]);
    const { stdin, stdout, stderr } = task.child;
    stderr?.resume();
    if (!stdin || !stdout) {
      await task.stop();
      throw unavailable();
    }
    const io = Duplex.from({ readable: stdout, writable: stdin });
    const abort = () => io.destroy();
    live.add(io);
    io.on('error', abort);
    signal.addEventListener('abort', abort, { once: true });
    io.once('close', () => {
      signal.removeEventListener('abort', abort);
      live.delete(io);
      stdin.destroy();
      stdout.destroy();
    });
    void task.exited.then(abort);
    return io;
  };
  return { nextBridge, close() { closed = true; for (const io of live) io.destroy(); } };
}

export function loopback(link: Link, ports: number[], skillPort?: number,
  dial: (port: number) => Duplex & { setTimeout(ms: number, cb: () => void): void } =
    port => tcp({ host: '127.0.0.1', port, allowHalfOpen: true })) {
  const sockets = new Map<Duplex, number>();
  let grants = 0;
  function grant(port: number) {
    if (port !== skillPort) throw fault('UNSUPPORTED', '技能接口端口与沙箱不符');
    grants++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--grants !== 0) return;
      for (const [socket, target] of sockets) if (target === skillPort) socket.destroy();
      if (link.state !== 'closed') void link.call('vm.skillListener', false).catch(() => {});
    };
  }
  const off = link.onStream('vm.loopback', (stream, port) => {
    if (typeof port !== 'number' || (port === skillPort ? !grants : !ports.includes(port)) || sockets.size >= 64) {
      stream.destroy(); return;
    }
    const socket = dial(port);
    sockets.set(socket, port);
    socket.setTimeout(300_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    stream.on('error', () => socket.destroy());
    stream.once('close', () => socket.destroy());
    socket.once('close', () => { sockets.delete(socket); stream.destroy(); });
    stream.pipe(socket).pipe(stream);
  });
  return Object.assign(() => { off(); for (const socket of sockets.keys()) socket.destroy(); }, { grant });
}

async function openSandbox(o: SandboxOptions, manager: CliManager, spec: Open, forget: () => void): Promise<SandboxHandle> {
  const { vm, vmUse, network } = o;
  const ports = [...new Set(spec.site.loopback ?? [])];
  // nft 按沙箱 uid 在启动时预留；实际宿主连接只在技能授权存续期间允许。
  if (spec.skillPort !== undefined && !ports.includes(spec.skillPort)) ports.push(spec.skillPort);
  if (spec.site.mounts.length > 256 || ports.length > 64) throw invalid();
  if (ports.some(p => !Number.isInteger(p) || p <= 0 || p > 65535)) throw fault('INVALID_ARGUMENT', '回环端口无效');
  const id = randomUUID();
  const start = spec.startVm !== false;
  const bootLease = await vmUse.acquire(
    { kind: start ? 'session' : 'background', id: 'sandbox-open:' + id },
    { start },
  );
  try {
  const { netns } = await network.ensure(spec.namespaceId, { startVm: start });
  if (!netns || network.state(spec.namespaceId) !== 'ok') throw blocked();
  const net = netns.includes('/') ? netns : '/run/netns/' + netns;
  if (!/^\/(?:proc\/[1-9]\d*\/ns\/net|run\/netns\/[a-zA-Z0-9_.-]+)$/.test(net)
    || net.split('/').some(part => part === '.' || part === '..')) throw blocked();
  const key = await netnsIdentity(vm, net);
  const cli = await manager.open(spec.type, net, spec.updateCli ?? start, spec.onCliUpdate);
  const host = await deployHost(vm, o.bundle ?? locateEngineHost());
  const launch = ['unshare', '--mount', '--propagation', 'private', '--', 'python3', '-I', host + '/sandbox.py'];
  let slot = 0;
  let createdInitial: string[] = [];
  const release = () => {
    if (!slot) return;
    const held = slot;
    slot = 0;
    releaseSlot(key, held);
  };
  try {
    const prepared = await Promise.allSettled(spec.site.mounts.map(prepareTracked));
    const rejected = prepared.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (rejected) {
      await removeCreatedDirs(prepared.flatMap(item => item.status === 'fulfilled' ? item.value.created : []));
      throw rejected.reason;
    }
    const mounts = prepared.map(item => (item as PromiseFulfilledResult<Awaited<ReturnType<typeof prepareTracked>>>).value.mount);
    createdInitial = prepared.flatMap(item =>
      item.status === 'fulfilled' ? item.value.created : []);
    const active = new Map(mounts.map(m => [m.guest, m]));
    if (active.size !== mounts.length || mounts.some(m => mounts.some(n => m.guest.startsWith(n.guest + '/'))))
      throw invalid();
    if (!o.isolate) o.report('宿主机无法保证只读、禁联网和路径隔离，搜索和 Git 查询将由虚拟机执行');
    if (network.state(spec.namespaceId) !== 'ok') throw blocked();
    slot = acquireSlot(key);
    const uid = 1000 + slot;
    const start = {
      machine: o.machine, type: spec.type, cli: { command: cli.command, version: cli.version },
      ports, skillPort: spec.skillPort, env: spec.site.env, unset: spec.site.unset, accelerate: !!o.isolate,
      uid, gid: uid, loopbackAddress: `127.0.0.${slot + 1}`,
    };
    const input = JSON.stringify({ netns: net, mounts, cliRoot: cli.root, start }) + '\n';
    if (Buffer.byteLength(input) > 2 ** 20) throw invalid();
    const proc = vm.spawn([...launch, 'start', id]);
    const { stdin, stdout, stderr } = proc.child;
    stderr?.resume();
    const projects = new Map<string, IsolatedProject>();
    const cleanup: (() => void)[] = [];
    let link: Link | undefined;
    let grantSkillPort: SandboxHandle['grantSkillPort'];
    let closing: Promise<void> | undefined;
    let tail = Promise.resolve();

    function close(): Promise<void> {
      return closing ??= Promise.resolve().then(async () => {
        cleanup.forEach(fn => fn());
        link?.close();
        stdin?.end();
        try { await proc.stop({ graceMs: 300 }); }
        finally {
          await Promise.allSettled([...projects.values()].map(view => view.close()));
          forget();
          release();
        }
      });
    }

    try {
    if (!stdin || !stdout) throw unavailable();
    const ready = new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(unavailable()), 45_000);
      const read = () => {
        const marker = stdout.read(3) as Buffer | null;
        if (!marker) return;
        stdout.off('readable', read);
        if (marker.toString() !== 'OK\n') { fail(unavailable()); return; }
        try {
          const bridges = bridgeFactory(vm, host + '/sandbox.py', id);
          cleanup.push(bridges.close);
          link = o.connect(bridges.nextBridge);
          const bridge = loopback(link, ports, spec.skillPort);
          grantSkillPort = bridge.grant;
          cleanup.push(bridge, serveRead(link, projects));
          cleanup.push(link.on('vm.ready', () => { clearTimeout(timer); ok(); }));
          cleanup.push(link.onState(state => {
            if (state === 'closed') { fail(unavailable()); void close().catch(() => {}); }
          }));
        } catch { fail(unavailable()); }
      };
      cleanup.push(() => { clearTimeout(timer); stdout.off('readable', read); });
      stdout.on('readable', read);
      void proc.exited.then(() => { fail(unavailable()); void close().catch(() => {}); });
    });
    stdin.write(input);
    await ready;
    if (!link || closing) throw unavailable();
    const handle: SandboxHandle = {
      link, close, grantSkillPort,
      mount(batch) {
        const result = tail.then(async () => {
          if (closing) throw fault('SESSION_CLOSED', '沙箱已关闭');
          if (network.state(spec.namespaceId) !== 'ok') throw blocked();
          if (batch.length > 256) throw fault('INVALID_ARGUMENT', '沙箱挂载数量超限');
          const additions: Awaited<ReturnType<typeof prepare>>[] = [];
          const created: string[] = [];
          let keepCreated = false;
          try {
            for (const item of batch) {
              const preparedItem = await prepareTracked(item);
              const mount = preparedItem.mount;
              created.push(...preparedItem.created);
              const prev = active.get(item.guest) ?? additions.find(m => m.guest === mount.guest);
              if (prev) {
                if (prev.host !== mount.host || prev.mode !== mount.mode) throw fault('CONFLICT', '沙箱挂载目标已被使用');
              } else {
                if ([...active.values(), ...additions].some(m =>
                  mount.guest.startsWith(m.guest + '/') || m.guest.startsWith(mount.guest + '/')))
                  throw fault('CONFLICT', '沙箱挂载路径重叠');
                additions.push(mount);
              }
            }
            if (!additions.length) return;
            if (active.size + additions.length > 256) throw fault('INVALID_ARGUMENT', '沙箱挂载数量超限');
            try {
              await link!.call('vm.mountpoints', {
                items: additions.map(mount => ({ guest: mount.guest, file: mount.file })),
              });
              const result = await vm.exec([...launch, 'mount', id], { input: JSON.stringify(additions) });
              if (result.code !== 0) throw invalid();
            } catch {
              await close();
              throw fault('ENGINE_UNAVAILABLE', '挂载失败，已关闭沙箱');
            }
            keepCreated = true;
            for (const mount of additions) {
              active.set(mount.guest, mount);
              if (!o.isolate || mount.file || drvfs.toGuest(mount.host) !== mount.guest) continue;
              try {
                const grant = await o.isolate(mount.host);
                if (closing) await grant.close();
                else projects.set(mount.guest, grant);
              } catch { o.report('项目无法隔离，已回退虚拟机内执行'); }
            }
          } finally {
            if (!keepCreated) await removeCreatedDirs(created);
          }
        });
        tail = result.catch(() => {});
        return result;
      },
    };
    return handle;
    } catch (err) {
      await close();
      throw err;
    }
  } catch (err) {
    release();
    await removeCreatedDirs(createdInitial);
    throw err;
  }
  } finally {
    bootLease.release();
  }
}

async function openBrowserSandbox(o: SandboxOptions, spec: BrowserOpen, forget: () => void): Promise<SandboxHandle> {
  validateBrowserSpec(spec);
  const { vm, vmUse } = o;
  const report = (message: string) => { o.report(message); spec.onProgress?.(message); };
  let createdDataDir = false;
  const removeDataDir = async () => {
    if (!createdDataDir) return;
    createdDataDir = false;
    try { await vm.exec(['rm', '-rf', '--', spec.dataDir]); } catch { /* Best effort. */ }
  };
  const bootLease = await vmUse.acquire({ kind: 'browser', id: 'browser-open:' + spec.key }, { start: true });
  try {
    report('正在检查虚拟机浏览器，首次安装需要下载运行环境，可能需要几分钟。');
    await ensureBrowserRuntime(vm);
    report('虚拟机浏览器检查通过，正在启动隔离环境。');
    const prepared = await vm.exec(['sh', '-eu', '-c', prepareBrowser, 'browser-prep', spec.dataDir], { timeoutMs: 30_000 });
    const match = /^(\d+) (\d+) (created|existing)$/.exec(prepared.stdout.trim());
    if (prepared.code !== 0 || !match) throw unavailable();
    createdDataDir = match[3] === 'created';
    const uid = Number(match[1]);
    const gid = Number(match[2]);
    if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid <= 0 || gid <= 0 || (uid >= 1001 && uid <= 1253))
      throw unavailable();
    const host = await deployHost(vm, o.bundle ?? locateEngineHost(), { browser: true });
    const id = randomUUID();
    const launch = ['unshare', '--mount', '--propagation', 'private', '--', 'python3', '-I', host + '/sandbox.py'];
    const input = JSON.stringify({ netns: spec.netns, key: spec.key, dataDir: spec.dataDir, uid, gid }) + '\n';
    if (Buffer.byteLength(input) > 2 ** 20) throw invalidBrowser();
    const proc = vm.spawn([...launch, 'browser', id]);
    const { stdin, stdout, stderr } = proc.child;
    stderr?.resume();
    const cleanup: (() => void)[] = [];
    let link: Link | undefined;
    let closing: Promise<void> | undefined;
    function close(): Promise<void> {
      return closing ??= Promise.resolve().then(async () => {
        cleanup.forEach(fn => fn());
        link?.close();
        stdin?.end();
        try { await proc.stop({ graceMs: 300 }); }
        finally { forget(); }
      });
    }
    try {
      if (!stdin || !stdout) throw unavailable();
      const ready = new Promise<void>((ok, fail) => {
        const timer = setTimeout(() => fail(unavailable()), 45_000);
        const read = () => {
          const marker = stdout.read(3) as Buffer | null;
          if (!marker) return;
          stdout.off('readable', read);
          if (marker.toString() !== 'OK\n') { fail(unavailable()); return; }
          try {
            const bridges = bridgeFactory(vm, host + '/sandbox.py', id);
            cleanup.push(bridges.close);
            link = o.connect(bridges.nextBridge);
            cleanup.push(link.onState(state => {
              if (state === 'open') { clearTimeout(timer); ok(); }
              else if (state === 'closed') { fail(unavailable()); void close().catch(() => {}); }
            }));
            if (link.state === 'open') { clearTimeout(timer); ok(); }
            else if (link.state === 'closed') fail(unavailable());
          } catch { fail(unavailable()); }
        };
        cleanup.push(() => { clearTimeout(timer); stdout.off('readable', read); });
        stdout.on('readable', read);
        void proc.exited.then(() => { fail(unavailable()); void close().catch(() => {}); });
      });
      stdin.write(input);
      await ready;
      if (!link || closing) throw unavailable();
      const handle: SandboxHandle = {
        link,
        close,
        async mount() {
          if (closing) throw fault('SESSION_CLOSED', '沙箱已关闭');
          throw fault('UNSUPPORTED', '浏览器沙箱不支持额外挂载');
        },
      };
      return handle;
    } catch (err) {
      await close().catch(() => {});
      throw err;
    }
  } catch (err) {
    await removeDataDir();
    throw err;
  } finally {
    bootLease.release();
  }
}

export function createSandboxHost(options: SandboxOptions): SandboxHost & { cliManager: CliManager } {
  const cliManager = new CliManager(options.vm, options.vmUse, options.guestInstall);
  const live = new Map<string, { identity: string; handle: Promise<SandboxHandle> }>();
  const browserLive = new Map<string, { identity: string; handle: Promise<SandboxHandle> }>();
  return {
    cliManager,
    async open(spec) {
      const key = JSON.stringify([spec.namespaceId, spec.key]);
      const identity = JSON.stringify([spec.type, spec.site, spec.skillPort]);
      const prior = live.get(key);
      if (prior) {
        if (identity !== prior.identity) throw fault('CONFLICT', '账号挂载已变化，请先关闭旧沙箱');
        return prior.handle;
      }
      const forget = () => { if (live.get(key)?.handle === handle) live.delete(key); };
      const handle = openSandbox(options, cliManager, spec, forget).catch(err => {
        forget();
        throw err instanceof EngineFault ? err : unavailable();
      });
      live.set(key, { identity, handle });
      return handle;
    },
    async openBrowser(spec) {
      validateBrowserSpec(spec);
      const identity = JSON.stringify([spec.namespaceId, spec.netns, spec.dataDir]);
      const prior = browserLive.get(spec.key);
      if (prior) {
        if (prior.identity !== identity) throw fault('CONFLICT', '浏览器沙箱配置已变化，请先关闭旧沙箱');
        return prior.handle;
      }
      const forget = () => { if (browserLive.get(spec.key)?.handle === handle) browserLive.delete(spec.key); };
      const handle = openBrowserSandbox(options, spec, forget).catch(err => {
        forget();
        throw err instanceof EngineFault ? err : unavailable();
      });
      browserLive.set(spec.key, { identity, handle });
      return handle;
    },
  };
}
