import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path/posix';
import { EngineFault, fault, type VmHost, type VmStatus } from '../engine/contract.ts';
import { planMacMounts, validateMacGrants, type MacGrant, type MacMountPlan } from './macMounts.ts';
import { createMacRuntime, type MacLease, type MacRuntimeOptions } from './macRuntime.ts';
import { macPaths } from './paths.ts';

const version = 'arm64-node24.24.0-mihomo1.19.35';
const unavailable = (message: string) => fault('ENGINE_UNAVAILABLE', message);
const cancelled = () => fault('CANCELLED', '虚拟机操作已取消');
const conflict = () => fault('CONFLICT', '虚拟机正在使用或上次未正常退出，请核实 vfkit 和磁盘归属');
const ownerError = () => unavailable('macOS 虚拟机目录、归属或工作盘异常，已保留原文件');
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

// 只在虚拟机内安装管理依赖；两个固定摘要的归档经当前实例 vsock 传入，不共享缓存目录。
export const initializeMacGuest: NonNullable<MacRuntimeOptions['initialize']> = async (transport, assets, signal) => {
  async function run(script: string, input?: Buffer) {
    const result = await transport.exec(['/bin/bash', '-euc', script], { signal, input, timeoutMs: 360_000 });
    if (result.code !== 0) throw unavailable('虚拟机 ARM64 依赖、网络或隔离能力检查失败，请检查虚拟机网络并重试安装');
  }
  const check = `test "$(uname -m)" = aarch64
ip -4 route show default | grep -q '^default '
modprobe tun
test -c /dev/net/tun
unshare -n -- nft list ruleset >/dev/null
python3 -I -c 'import seccomp'
command -v bwrap >/dev/null
test "$(node -v)" = v24.24.0
mihomo -v | grep -Fq 'v1.19.35 '
mkdir -p /opt/engine /run/engine`;
  const installed = await transport.exec(['cat', '/opt/engine/version'], { signal });
  if (installed.code !== 0 || installed.stdout.trim() !== version) {
    await run(`export DEBIAN_FRONTEND=noninteractive
dpkg --configure -a
apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 update -qq
apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 install -y --no-install-recommends bubblewrap iproute2 nftables python3-seccomp ripgrep git curl ca-certificates xz-utils
apt-get clean`);
    await run('tar -xJf - --no-same-owner --strip-components=1 -C /usr/local', await readFile(assets.nodeArchive, { signal }));
    await run(`tmp=$(mktemp /usr/local/bin/.mihomo.XXXXXXXX)
trap 'rm -f -- "$tmp"' EXIT
gzip -dc > "$tmp"
chmod 755 "$tmp"
mv -fT "$tmp" /usr/local/bin/mihomo`, await readFile(assets.mihomoArchive, { signal }));
  }
  await run(`${check}\necho ${version} > /opt/engine/version`);
};

export interface MacVmHost extends VmHost {
  readonly macGuestId?: string;
  setMacGrants(grants: readonly MacGrant[]): void;
  stageMacGrants(key: string, mounts: readonly MacGrant['mount'][]): () => void;
  macMounts(): MacMountPlan;
  macGeneration(): string;
  holdMacGeneration: ReturnType<typeof createMacRuntime>['holdMacGeneration'];
  onMacCleanupUncertain: ReturnType<typeof createMacRuntime>['onMacCleanupUncertain'];
}

export function buildMacVm({ name, disk }: { name: string; disk: string }) {
  const supported = process.platform === 'darwin' && process.arch === 'arm64' && process.getuid?.() !== undefined;
  const unsupported = 'macOS 虚拟机需要 Apple Silicon、原生 ARM64 服务及可用的 Virtualization.framework';
  const marker = join(disk, 'engine-owner'), ready = join(disk, 'engine-ready'), lock = join(disk, '.running');
  const id = name.match(/^cosyee-engine-(?:vm|test)-([a-f0-9]{32})$/)?.[1];
  const parent = dirname(disk);
  const home = id ? dirname(dirname(parent)) : parent;
  const owner = JSON.stringify([name, disk]);
  let state: VmStatus = supported ? { kind: 'macos', state: 'missing' } : { kind: 'macos', state: 'unsupported', reason: unsupported };
  const listeners = new Set<(s: VmStatus) => void>();
  let runtime: ReturnType<typeof createMacRuntime> | undefined, lease: MacLease | undefined;
  let plan: MacMountPlan | undefined, grants: MacGrant[] = [];
  const staged = new Map<string, { entries: MacGrant[]; users: number }>();
  let held = false, closed = false, installed = false;
  let privateDir: string | undefined, stopping: Promise<void> | undefined;
  let pending: { controller: AbortController; promise: Promise<void>; users: number } | undefined;
  let epoch = 0;

  function publish(next: VmStatus['state'], reason?: string) {
    state = { kind: 'macos', state: next, reason, version: installed ? version : undefined };
    epoch++;
    for (const cb of listeners) { try { cb(state); } catch { /* 监听者不能阻断收尾 */ } }
    return state;
  }
  function validate() {
    if (!supported) throw fault('UNSUPPORTED', unsupported);
    if (!isAbsolute(disk) || normalize(disk) !== disk || basename(disk) !== `${name}.arm64` || /[,\x00-\x1f]/.test(disk) ||
        (id && (basename(parent) !== id || basename(dirname(parent)) !== 'vm-instances')) ||
        (!id && name.startsWith('cosyee-engine-vm-'))) throw ownerError();
  }
  async function inspect() {
    validate();
    const dir = await lstat(disk).catch(err => { if (!missing(err)) throw err; });
    if (!dir) return 'absent';
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) || await realpath(disk) !== disk) throw ownerError();
    const file = await lstat(marker);
    if (!file.isFile() || file.nlink !== 1 || file.size !== Buffer.byteLength(owner) || await readFile(marker, 'utf8') !== owner) throw ownerError();
    if (!held && existsSync(lock)) throw conflict();
    const mark = await readFile(ready, 'utf8').catch(err => { if (!missing(err)) throw err; });
    if (mark === undefined) return 'partial';
    const dirPath = join(disk, 'mac-instance');
    if (!(await lstat(dirPath)).isDirectory() || !(await lstat(join(dirPath, 'root.img'))).isFile() ||
        !(await lstat(join(dirPath, 'instance-id'))).isFile() || await readFile(join(dirPath, 'instance-id'), 'utf8') !== mark) throw ownerError();
    return 'ready';
  }
  async function claim() {
    try { await mkdir(lock, { mode: 0o700 }); } catch { throw conflict(); }
    held = true;
  }
  async function release() {
    if (privateDir) { await rm(privateDir, { recursive: true, force: true }); privateDir = undefined; }
    if (held) { await rmdir(lock); held = false; }
  }
  async function unregister() {
    if (await inspect() === 'absent') return;
    await claim();
    const removed = disk + '.deleting-' + randomUUID();
    try {
      await inspect();
      await rename(disk, removed);
      held = false;
    } finally { if (held) await release(); }
    await rm(removed, { recursive: true });
  }
  async function retire() {
    lease?.release(); lease = undefined;
    await runtime?.shutdown();
    runtime = undefined; plan = undefined;
    await release();
  }
  async function boot(install: boolean, signal: AbortSignal) {
    try {
      if (held) throw conflict();
      const status = await inspect();
      signal.throwIfAborted();
      installed = status === 'ready';
      if (!installed && !install) {
        publish('missing');
        throw fault('ENGINE_UNAVAILABLE', '请先安装 macOS 虚拟机', { detail: { installRequired: true } });
      }
      publish(installed ? 'starting' : 'installing');
      const guestSource = await readFile(new URL('./macGuest.py', import.meta.url), 'utf8').catch(() => {
        throw unavailable('缺少 macGuest.py，无法建立安全的虚拟机通信通道');
      });
      if (status === 'absent') {
        await mkdir(parent, { recursive: true, mode: 0o700 });
        if (await realpath(parent) !== parent) throw ownerError();
        await mkdir(disk, { mode: 0o700 });
        await writeFile(marker, owner, { mode: 0o600, flag: 'wx' });
      }
      await claim();
      await inspect();
      signal.throwIfAborted();
      plan = await planMacMounts([...grants, ...Array.from(staged.values()).flatMap(s => s.entries)], home);
      // Darwin sockaddr_un 最长 103 字节，不能把完整服务路径拼进 socket 名。
      privateDir = await mkdtemp('/private/tmp/cosyee-vm-');
      runtime = createMacRuntime({ disk, privateDir, socketPath: join(privateDir, 'control.sock'), vsockPort: 7001,
        readyTimeoutMs: 180_000, guestSource, initialize: initializeMacGuest,
        onExit: () => { if (!stopping && lease) publish('fault', 'vfkit 已意外退出，请停止并重新启动虚拟机'); },
      });
      lease = await runtime.acquire(plan, signal);
      signal.throwIfAborted();
      if (!installed) await writeFile(ready, lease.instanceId, { mode: 0o600, flag: 'wx' });
      installed = true;
      signal.throwIfAborted();
      if (!runtime.isRunning()) throw unavailable('虚拟机通信通道不可用');
      publish('running');
    } catch (err) {
      if (err instanceof EngineFault && err.error.detail?.installRequired) throw err;
      try { await retire(); } catch (failure) { publish('fault', '虚拟机清理未确认，已保留磁盘锁'); throw failure; }
      if (signal.aborted) { publish(installed ? 'stopped' : 'missing'); throw cancelled(); }
      publish('fault', err instanceof Error ? err.message : 'macOS 虚拟机启动失败');
      throw err;
    }
  }
  async function ensure(o: Parameters<VmHost['ensure']>[0] = {}) {
    validate();
    if (stopping) await stopping;
    if (closed || o.signal?.aborted) throw cancelled();
    if (!pending && lease && state.state === 'running' && runtime?.isRunning()) return;
    if (held && !pending) throw conflict();
    if (!pending) {
      const controller = new AbortController();
      pending = { controller, users: 0, promise: boot(o.install !== false, controller.signal).finally(() => { pending = undefined; }) };
    }
    const task = pending;
    if (task.controller.signal.aborted) throw cancelled();
    task.users++;
    let abort!: () => void;
    const interrupted = new Promise<never>((_, reject) => { abort = () => reject(cancelled()); });
    o.signal?.addEventListener('abort', abort, { once: true });
    const progress = o.onProgress;
    const off = progress ? host.onState(s => progress(s)) : undefined;
    try { await Promise.race([task.promise, interrupted]); }
    finally {
      off?.();
      o.signal?.removeEventListener('abort', abort);
      if (!--task.users && pending === task) { task.controller.abort(); await task.promise.catch(() => {}); }
    }
  }
  function active() {
    validate();
    if (closed || stopping || state.state !== 'running' || !lease || !runtime?.isRunning()) throw unavailable('虚拟机未就绪或通信已中断');
    return lease;
  }
  const host: MacVmHost = {
    paths: macPaths, ensure,
    get macGuestId() { return lease?.instanceId; },
    setMacGrants(next) {
      if (pending || stopping || held || closed) throw conflict();
      grants = next.map(({ key, mount }) => ({ key, mount: { ...mount } }));
    },
    stageMacGrants(key, mounts) {
      validate();
      if (stopping || closed) throw conflict();
      // 已启动的设备表不可变；open 中逐项复核，绝不热插或自动停机。
      if (plan) return () => {};
      const entries = mounts.map(mount => ({ key, mount: { ...mount } }));
      const prior = staged.get(key);
      if (prior && JSON.stringify(prior.entries) !== JSON.stringify(entries)) throw conflict();
      const slot = prior ?? { entries, users: 0 };
      if (!prior) validateMacGrants([...grants, ...Array.from(staged.values()).flatMap(s => s.entries), ...entries], home);
      staged.set(key, slot);
      slot.users++;
      let released = false;
      return () => {
        if (!released && !--slot.users && staged.get(key) === slot) staged.delete(key);
        released = true;
      };
    },
    macMounts() { active(); return plan!; },
    macGeneration() { active(); return runtime!.macGeneration(); },
    holdMacGeneration(owner) { active(); return runtime!.holdMacGeneration(owner); },
    onMacCleanupUncertain(owner, error) { runtime?.onMacCleanupUncertain(owner, error); },
    knownStatus() { return !supported || closed || !existsSync(disk) ? state : null; },
    async status() {
      if (!supported || closed || pending || stopping) return state;
      if (held) return state.state === 'running' && !runtime?.isRunning() ? publish('fault', '虚拟机通信已中断') : state;
      const before = epoch;
      try {
        const result = await inspect();
        if (before !== epoch || closed || pending || stopping) return state;
        installed = result === 'ready';
        return publish(installed ? 'stopped' : 'missing', result === 'partial' ? 'macOS 虚拟机安装未完成' : undefined);
      } catch { return before === epoch && !closed && !pending && !stopping ? publish('fault', '无法核实 macOS 虚拟机磁盘归属或占用') : state; }
    },
    async exec(argv, opts) { return active().exec(argv, opts); },
    spawn(argv) { return active().spawn(argv); },
    stop() {
      if (!supported) return Promise.resolve();
      return stopping ??= Promise.resolve().then(async () => {
        pending?.controller.abort();
        await pending?.promise.catch(() => {});
        if (!held) installed = await inspect() === 'ready';
        await retire();
        publish(installed ? 'stopped' : 'missing');
      }).catch(err => { publish('fault', '无法确认虚拟机已停止'); throw err; }).finally(() => { stopping = undefined; });
    },
    async drain() {
      closed = true;
      pending?.controller.abort();
      await pending?.promise.catch(() => {});
      await stopping;
    },
    onState(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return { host, unregister };
}
