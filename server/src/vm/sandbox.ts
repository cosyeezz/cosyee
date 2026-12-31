import type { VmDirectory } from '@cosyee/shared';
import { randomUUID } from 'node:crypto';
import { cosyeeHome } from '../paths.js';
import { checkDirectoryAccess, overlapsHost, validateDirectories } from './directories.js';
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
import { drvfs, macPaths } from './paths.ts';
import { sameMacGrants, type MacMountPlan } from './macMounts.ts';
import { serveRead, type IsolatedProject } from './readonly.ts';

export type NextBridge = (signal: AbortSignal) => Promise<Duplex>;
type Open = Parameters<SandboxHost['open']>[0];
type BrowserOpen = Parameters<NonNullable<SandboxHost['openBrowser']>>[0];
export interface SandboxOptions {
  vm: VmHost;
  directories?: () => VmDirectory[];
  /** Return only the running VM's boot plan, not pending authorizations. */
  macMounts?(): MacMountPlan;
  /** Capture the owning VM generation before acquire; never look up a replacement on failure. */
  macGeneration?(): string | number;
  /** Required with macMounts. The sandbox alone settles this synchronous hold. */
  holdMacGeneration?(generation: string | number): (outcome: 'clean' | 'uncertain') => void;
  onMacCleanupUncertain?(generation: string | number, error: EngineFault): void | Promise<void>;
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

const stale = () => fault('CONFLICT', '共享目录授权已变化，请排空会话并重建虚拟机');

function macCleanup(options: SandboxOptions, revoked: AbortSignal, generation: string | number | undefined) {
  const notify = options.onMacCleanupUncertain;
  if (generation === undefined || !options.holdMacGeneration) throw unavailable();
  const settle = options.holdMacGeneration(generation);
  if (typeof settle !== 'function') throw unavailable();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reject!: (error: EngineFault) => void;
  const failed = new Promise<never>((_, fail) => { reject = fail; });
  const state = {
    generation, failed, closing: undefined as Promise<void> | undefined, failure: undefined as EngineFault | undefined,
    finish() {
      state.clear();
      settle('clean');
    },
    fail(cause: unknown) {
      if (state.failure) return state.failure;
      const error = Object.assign(fault('ENGINE_UNAVAILABLE', '沙箱回收未确认，不能重用或重建虚拟机',
        { cause, detail: { cleanupUncertain: true } }), { cleanupUncertain: true });
      state.failure = error;
      state.clear();
      // Block the owner synchronously, before observers or the asynchronous notification can run.
      settle('uncertain');
      reject(error);
      if (notify) {
        void Promise.resolve().then(() => notify(generation, error)).catch(() => {});
      }
      return error;
    },
    start() {
      if (!timer && !state.failure) timer = setTimeout(() => state.fail(unavailable()), 30_000);
    },
    clear() {
      clearTimeout(timer);
      revoked.removeEventListener('abort', state.start);
    },
  };
  revoked.addEventListener('abort', state.start, { once: true });
  return state;
}

type MacCleanup = ReturnType<typeof macCleanup>;

// A cached driver can start after mount() returns. Recheck at dispatch, not just at host.open().
function guardedLink(link: Link, current: () => void): Link {
  return {
    get id() { return link.id; },
    get state() {
      // Placement retries a closed site once, after awaiting release of the original handle.
      if (link.state !== 'closed') {
        try { current(); } catch { return 'closed'; }
      }
      return link.state;
    },
    async call<T>(method: string, params: unknown, options?: Parameters<Link['call']>[2]) {
      if ((method.startsWith('driver.') && method !== 'driver.dispose' && method !== 'driver.release')
        || method === 'vm.spawn' || method === 'vm.fetch' || method === 'session.prompt') current();
      return link.call<T>(method, params, options);
    },
    handle: link.handle.bind(link), emit: link.emit.bind(link), on: link.on.bind(link),
    openStream: link.openStream.bind(link), onStream: link.onStream.bind(link),
    onState: link.onState.bind(link), close: link.close.bind(link),
  };
}

async function openSandbox(o: SandboxOptions, manager: CliManager, spec: Open, forget: () => void,
  current: () => MacMountPlan | undefined, revoked: AbortSignal, mac?: MacCleanup): Promise<SandboxHandle> {
  const { vm, vmUse, network } = o;
  const ports = [...new Set(spec.site.loopback ?? [])];
  // nft 按沙箱 uid 在启动时预留；实际宿主连接只在技能授权存续期间允许。
  if (spec.skillPort !== undefined && !ports.includes(spec.skillPort)) ports.push(spec.skillPort);
  if (spec.site.mounts.length > 256 || ports.length > 64) throw invalid();
  if (ports.some(p => !Number.isInteger(p) || p <= 0 || p > 65535)) throw fault('INVALID_ARGUMENT', '回环端口无效');
  const id = randomUUID();
  const start = spec.startVm !== false;
  let closeOnReleaseError: (() => Promise<void>) | undefined;
  let bootReleased = false;
  const bootLease = await vmUse.acquire(
    { kind: start ? 'session' : 'background', id: 'sandbox-open:' + id },
    { start },
  );
  try {
  current();
  const { netns } = await network.ensure(spec.namespaceId, { startVm: start });
  current();
  if (!netns || network.state(spec.namespaceId) !== 'ok') throw blocked();
  const net = netns.includes('/') ? netns : '/run/netns/' + netns;
  if (!/^\/(?:proc\/[1-9]\d*\/ns\/net|run\/netns\/[a-zA-Z0-9_.-]+)$/.test(net)
    || net.split('/').some(part => part === '.' || part === '..')) throw blocked();
  const key = await netnsIdentity(vm, net);
  current();
  const cli = await manager.open(spec.type, net, spec.updateCli ?? start, spec.onCliUpdate);
  current();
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
    const plan = current();
    const track = async (item: SandboxMount, account: boolean) => plan
      ? { mount: await plan.prepare(spec.key, item, account), created: [] as string[] }
      : prepareTracked(item);
    const dirs = o.directories ? await validateDirectories(o.directories(), cosyeeHome()) : [];
    if (dirs.length + spec.site.mounts.length > 256 || dirs.some(dir =>
      spec.site.mounts.some(item => overlapsHost(dir.host, item.host)))) throw invalid();
    current();
    const prepared = await Promise.allSettled([
      ...spec.site.mounts.map(item => track(item, true)),
      ...dirs.map(({ host, guest, readOnly }) => track({ host, guest, mode: readOnly ? 'ro' : 'rw' }, false)),
    ]);
    if (mac) current();
    const rejected = prepared.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (rejected) {
      await removeCreatedDirs(prepared.flatMap(item => item.status === 'fulfilled' ? item.value.created : []));
      throw rejected.reason;
    }
    const mounts = prepared.map(item => (item as PromiseFulfilledResult<Awaited<ReturnType<typeof prepareTracked>>>).value.mount);
    createdInitial = prepared.flatMap(item =>
      item.status === 'fulfilled' ? item.value.created : []);
    const { guestAccount, home } = spec.site;
    const overlapsAccount = (guest: string) => guestAccount !== undefined &&
      (guest === home || guest.startsWith(home + '/') || home.startsWith(guest + '/'));
    const nested = spec.site.mounts.filter(m => overlapsAccount(m.guest));
    if (nested.length) {
      if (!guestAccount || !('engine' in guestAccount)) throw invalid();
      const { guestSessionMounts } = await import('../accounts/guestSessions.js');
      const allowed = await guestSessionMounts(guestAccount);
      if (nested.some(m => !allowed.some(a => m.guest === a.guest && m.host === a.host && m.mode === a.mode))) throw invalid();
    }
    if (guestAccount !== undefined && (!/^\/home\/[\w.-]+(?:\/[\w.-]+)*$/.test(home)
      || home.split('/').some(p => p === '.' || p === '..') || dirs.some(m => overlapsAccount(m.guest)))) throw invalid();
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
    const input = JSON.stringify({ netns: net, mounts, cliRoot: cli.root, start,
      ...(guestAccount !== undefined ? { guestAccount, accountHome: home } : {}) }) + '\n';
    if (Buffer.byteLength(input) > 2 ** 20) throw invalid();
    current();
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
      if (closing) return closing;
      if (mac) {
        // Publish the same cleanup outcome to pending opens, live handles and every drain.
        // Stop first to unblock link calls; a mount must never await its own queue tail.
        const finish = Promise.resolve().then(async () => {
          cleanup.forEach(fn => fn());
          link?.close();
          stdin?.end();
          const stopped = Promise.resolve().then(() => proc.stop({ graceMs: 300 }));
          const detached = tail.then(() => Promise.all([...projects.values()].map(view => view.close())));
          await Promise.all([stopped, detached]);
        });
        mac.start();
        closing = mac.closing = Promise.race([finish, mac.failed]).then(() => {
          if (mac.failure) throw mac.failure;
          release();
          // A failed open awaits this close before its finally releases the boot lease.
          // Leave forget/clean to the outer rejection handler in that case.
          if (bootReleased) forget();
        }, err => { throw mac.fail(err); });
        return closing;
      }
      return closing = Promise.resolve().then(async () => {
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

    if (mac) closeOnReleaseError = close;
    try {
    if (!stdin || !stdout) throw unavailable();
    current();
    const ready = new Promise<void>((ok, fail) => {
      const cancel = () => { fail(stale()); void close().catch(() => {}); };
      revoked.addEventListener('abort', cancel);
      cleanup.push(() => revoked.removeEventListener('abort', cancel));
      const timer = setTimeout(() => fail(unavailable()), 45_000);
      const read = () => {
        const marker = stdout.read(3) as Buffer | null;
        if (!marker) return;
        stdout.off('readable', read);
        if (marker.toString() !== 'OK\n') { fail(unavailable()); return; }
        try {
          current();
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
    current();
    if (!link || closing) throw unavailable();
    const handle: SandboxHandle = {
      link: o.directories ? guardedLink(link, current) : link, close, grantSkillPort: grantSkillPort && (port => { current(); return grantSkillPort!(port); }),
      mount(batch) {
        const result = tail.then(async () => {
          current();
          if (closing) throw fault('SESSION_CLOSED', '沙箱已关闭');
          if (network.state(spec.namespaceId) !== 'ok') throw blocked();
          if (batch.length > 256) throw fault('INVALID_ARGUMENT', '沙箱挂载数量超限');
          const additions: Awaited<ReturnType<typeof prepare>>[] = [];
          const created: string[] = [];
          let keepCreated = false;
          try {
            for (const item of batch) {
              if (o.directories && !plan && drvfs.toGuest(item.host) === item.guest) {
                checkDirectoryAccess(item.host, cosyeeHome(), true);
                // A second writable alias must not undo an explicit read-only grant (or vice versa).
                if (dirs.some(dir => dir.readOnly !== (item.mode === 'ro') && overlapsHost(dir.host, item.host))
                  || spec.site.mounts.some(site => overlapsHost(site.host, item.host))) throw invalid();
              }
              const preparedItem = await track(item, false);
              current();
              const mount = preparedItem.mount;
              created.push(...preparedItem.created);
              if (overlapsAccount(item.guest)) throw invalid();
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
              current();
              const result = await vm.exec([...launch, 'mount', id], { input: JSON.stringify(additions) });
              current();
              if (result.code !== 0) throw invalid();
            } catch {
              if (mac) void close().catch(() => {});
              else await close();
              if (revoked.aborted) throw stale();
              throw fault('ENGINE_UNAVAILABLE', '挂载失败，已关闭沙箱');
            }
            keepCreated = true;
            for (const mount of additions) {
              active.set(mount.guest, mount);
              if (!o.isolate || mount.file || (plan ? macPaths : drvfs).toGuest(mount.host) !== mount.guest) continue;
              try {
                const grant = await o.isolate(mount.host);
                if (closing && !mac) await grant.close();
                else projects.set(mount.guest, grant);
              } catch (err) {
                if (mac) {
                  // No grant handle means we cannot prove that the broker rolled back.
                  const failure = mac.fail(err);
                  void close().catch(() => {});
                  throw failure;
                }
                o.report('项目无法隔离，已回退虚拟机内执行');
              }
              current();
            }
          } finally {
            if (!keepCreated) await removeCreatedDirs(created);
          }
        });
        tail = result.catch(() => {});
        // The caller can await cleanup, but the tail awaited by close() must not.
        return mac ? result.catch(async err => { await closing; throw err; }) : result;
      },
    };
    return handle;
    } catch (err) {
      await close();
      throw err;
    }
  } catch (err) {
    if (mac?.failure) throw mac.failure;
    release();
    await removeCreatedDirs(createdInitial);
    throw err;
  }
  } finally {
    // A throwing release must not send an already live sandbox through the clean-open failure path.
    try {
      bootLease.release();
      bootReleased = true;
    } catch (err) {
      if (!mac) throw err;
      const failure = mac.fail(err);
      void closeOnReleaseError?.().catch(() => {});
      throw failure;
    }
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

export function createSandboxHost(options: SandboxOptions): SandboxHost & {
  cliManager: CliManager;
  /** Call before changing devices. Only a matching boot plan can admit changed keys again. */
  drainMacMounts(next: MacMountPlan): Promise<void>;
} {
  const cliManager = new CliManager(options.vm, options.vmUse, options.guestInstall);
  let desired: { generation?: string | number; plan: MacMountPlan } | undefined;
  function running(key: string) {
    const plan = options.macMounts?.();
    if (!plan && (options.macMounts || process.platform === 'darwin')) throw unavailable();
    if (desired && desired.generation === options.macGeneration?.()
      && (!plan || !sameMacGrants(plan, desired.plan, key))) throw stale();
    return plan;
  }
  const live = new Map<string, { generation?: string | number; identity: string; directories?: string; handle: Promise<SandboxHandle>;
    current(): MacMountPlan | undefined; revoke(): Promise<void> }>();
  const browserLive = new Map<string, { identity: string; handle: Promise<SandboxHandle> }>();
  return {
    cliManager,
    async drainMacMounts(next) {
      if (!options.macMounts) throw unavailable();
      const generation = options.macGeneration?.();
      desired = { generation, plan: next };
      const drains: Promise<void>[] = [];
      for (const entry of live.values()) {
        if (entry.generation !== generation) continue;
        try { entry.current(); } catch { drains.push(entry.revoke()); }
      }
      const results = await Promise.allSettled(drains);
      const failed = results.find(r => r.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
    async open(spec) {
      const generation = options.macGeneration?.();
      const key = JSON.stringify([generation, spec.namespaceId, spec.key]);
      const identity = JSON.stringify([spec.type, spec.site, spec.skillPort]);
      const prior = live.get(key);
      if (prior && options.directories && prior.directories !== JSON.stringify(options.directories())) {
        await prior.revoke();
        return this.open(spec);
      }
      if (prior) {
        prior.current();
        if (identity !== prior.identity) throw fault('CONFLICT', '账号挂载已变化，请先关闭旧沙箱');
        const existing = await prior.handle;
        prior.current();
        return existing;
      }
      const initial = running(spec.key);
      const directoryIdentity = JSON.stringify(options.directories?.());
      const revoked = new AbortController();
      const mac = initial ? macCleanup(options, revoked.signal, generation) : undefined;
      const current = () => {
        if (mac?.failure) throw mac.failure;
        if (revoked.signal.aborted) throw stale();
        if (mac?.closing) throw fault('SESSION_CLOSED', '沙箱已关闭');
        try {
          if (options.directories && JSON.stringify(options.directories()) !== directoryIdentity) throw stale();
          if (mac && mac.generation !== options.macGeneration?.()) throw stale();
          const plan = running(spec.key);
          if (initial && (!plan || !sameMacGrants(initial, plan, spec.key))) throw stale();
          return plan;
        } catch (err) {
          revoked.abort();
          throw err;
        }
      };
      const forget = () => {
        if (mac?.failure) return;
        if (live.get(key)?.handle !== handle) return;
        live.delete(key);
        mac?.finish();
      };
      // Keep the underlying acquire alive so its finally releases a late lease. The public
      // handle and all drains race the same deadline, including pre-spawn preparation.
      const opening: Promise<SandboxHandle> = openSandbox(options, cliManager, spec, forget, current, revoked.signal, mac);
      const handle: Promise<SandboxHandle> = (mac ? Promise.race([opening, mac.failed]) : opening).catch(err => {
        if (mac?.failure) throw mac.failure;
        forget();
        throw err instanceof EngineFault ? err : unavailable();
      });
      live.set(key, { generation, identity, directories: directoryIdentity, handle, current, async revoke() {
        revoked.abort();
        // An internal close can finish before the opening lease is released. Wait for
        // the public verdict here, never from close() itself (open may await close).
        let active: SandboxHandle;
        try { active = await handle; }
        catch {
          if (mac?.failure) throw mac.failure;
          return mac?.closing;
        }
        await active.close();
      } });
      const opened = await handle;
      current();
      return opened;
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
