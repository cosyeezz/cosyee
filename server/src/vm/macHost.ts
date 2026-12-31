import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix as path } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// 上游负责校验资产、授权共享目录，独占 privateDir；socketPath 必须是其中的新路径。
export interface MacHostOptions {
  vfkit: string;
  kernel: string;
  initrd: string;
  cmdline: string;
  privateDir: string;
  disk?: string;
  nat?: boolean;
  onExit?(): void;
  cloudInit?: { userData: string; metaData: string };
  vsockPort: number;
  socketPath: string;
  probe(options: { signal: AbortSignal; timeoutMs?: number }): Promise<void>;
  readyTimeoutMs?: number;
}

export interface MacHostPlan {
  revision: string;
  shares: readonly { tag: string; hostPath: string; readOnly: boolean }[];
}

type LaunchOptions = MacHostOptions & Pick<MacHostPlan, 'shares'>;

function absolute(value: string): string {
  if (!path.isAbsolute(value) || path.normalize(value) !== value || /[,\0\r\n]/.test(value)) {
    throw new Error('虚拟机路径无效');
  }
  return value;
}

// vfkit StringSlice 自行解析 CSV；双引号是 argv 中的实际字符，不是 shell 转义。
function seedPath(value: string, name: 'user-data' | 'meta-data'): string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.normalize(value) !== value ||
      value.endsWith('/') || path.basename(value) !== name || /["\x00-\x1f]/.test(value)) {
    throw new Error('NoCloud 文件路径无效');
  }
  return value.includes(',') ? `"${value}"` : value;
}

function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent.toLowerCase(), child.toLowerCase());
  return rel !== '..' && !rel.startsWith('../');
}

export function buildVfkitArgs(o: LaunchOptions): string[] {
  absolute(o.vfkit);
  if (!Number.isInteger(o.vsockPort) || o.vsockPort < 1 || o.vsockPort >= 0xffffffff) {
    throw new Error('vsock 端口无效');
  }
  if (absolute(o.privateDir) === '/' || path.dirname(absolute(o.socketPath)) !== o.privateDir ||
      o.socketPath.endsWith('/') || Buffer.byteLength(o.socketPath) >= 104) {
    throw new Error('虚拟机 socket 必须位于私有目录且路径不能过长');
  }
  const args = [
    '--cpus', '4', '--memory', '2048', '--kernel', absolute(o.kernel),
    '--initrd', absolute(o.initrd), '--kernel-cmdline', o.cmdline,
    '--device', 'virtio-rng',
    '--device', `virtio-vsock,port=${o.vsockPort},socketURL=${o.socketPath},connect`,
  ];
  // 仅给客体管理面提供 VZ NAT；账号进程的出口仍由客体 netns 决定。
  if (o.nat) args.push('--device', 'virtio-net,nat');
  if (o.disk !== undefined) args.push('--device', `virtio-blk,path=${absolute(o.disk)}`);
  if (o.cloudInit !== undefined) {
    const user = seedPath(o.cloudInit.userData, 'user-data');
    const meta = seedPath(o.cloudInit.metaData, 'meta-data');
    args.push('--cloud-init', `${user},${meta}`);
  }
  const tags = new Set<string>();
  for (const share of o.shares) {
    const { tag, hostPath } = share;
    if (!/^[a-zA-Z0-9_.-]{1,36}$/.test(tag) || tags.has(tag)) throw new Error('共享标签无效或重复');
    tags.add(tag);
    // vfkit v0.6.4 普通共享固定可写，不能用客体 mount 选项替代宿主强制只读。
    if (share.readOnly !== false) throw new Error('当前 vfkit 不支持只读共享，拒绝以可写方式挂载');
    if (contains(absolute(hostPath), homedir()) || contains(hostPath, o.privateDir) || contains(o.privateDir, hostPath)) {
      throw new Error('禁止共享宿主主目录、虚拟机私有目录或其上级目录');
    }
    args.push('--device', `virtio-fs,sharedDir=${hostPath},mountTag=${tag}`);
  }
  return args;
}

function launch(o: LaunchOptions, args: string[]): ChildProcess {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('仅支持 Apple Silicon Mac');
  const dir = lstatSync(o.privateDir);
  if (realpathSync(o.privateDir) === realpathSync(homedir()) || !dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0 ||
      lstatSync(o.socketPath, { throwIfNoEntry: false })) {
    throw new Error('虚拟机私有目录权限不符或 socket 已存在');
  }
  const home = realpathSync(homedir());
  const root = realpathSync(o.privateDir);
  for (const { hostPath } of o.shares) {
    const real = realpathSync(hostPath);
    if (contains(real, home) || contains(real, root) || contains(root, real)) throw new Error('共享目录与受保护路径冲突');
  }
  const child = spawn(o.vfkit, args, {
    cwd: o.privateDir, stdio: 'ignore', shell: false,
    env: { HOME: o.privateDir, TMPDIR: o.privateDir, PATH: '/usr/bin:/bin' },
  });
  child.once('close', () => {
    if (!child.pid) return;
    try {
      if (lstatSync(o.socketPath, { throwIfNoEntry: false })?.isSocket()) unlinkSync(o.socketPath);
    } catch {
      // 下次启动会拒绝复用残留路径。
    }
  });
  return child;
}

async function waitReady(o: MacHostOptions, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      await o.probe({ signal, timeoutMs: 3_000 });
      return;
    } catch {
      // 客体尚未监听时允许短暂连接失败。
    }
    await delay(200, undefined, { signal });
  }
  signal.throwIfAborted();
}

// 每个实例只托管一个子进程。上层退出时须 await stop()，不按 pid 文件接管外部进程。
export function createMacHost(options: MacHostOptions, startProcess = launch) {
  const o = { ...options, cloudInit: options.cloudInit === undefined ? undefined : { ...options.cloudInit } };
  const timeout = o.readyTimeoutMs ?? 60_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 0x7fffffff) throw new Error('就绪超时无效');
  let current: ReturnType<typeof boot> | undefined;

  function boot(config: LaunchOptions, args: string[], grantKey: string) {
    const child = startProcess(config, args);
    const controller = new AbortController();
    const { signal } = controller;
    let running = false;
    let stopping: Promise<void> | undefined;
    let exited = false;
    const closed = new Promise<void>(resolve => {
      child.on('error', err => {
        controller.abort(err);
        if (running) void stop();
      });
      child.once('exit', (code, sig) => {
        exited = true;
        controller.abort(new Error(`vfkit 已退出：${sig ?? code}`));
      });
      child.once('close', () => {
        exited = true;
        controller.abort(new Error('vfkit 已关闭'));
        if (current?.child === child) current = undefined;
        resolve();
        if (running && !stopping) o.onExit?.();
      });
    });

    function stop(): Promise<void> {
      if (stopping) return stopping;
      stopping = closed;
      controller.abort(new Error('虚拟机启动已取消'));
      if (!exited && child.pid) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => { if (!exited) child.kill('SIGKILL'); }, 3_000);
        void closed.then(() => clearTimeout(timer));
      }
      return closed;
    }

    async function ready() {
      if (signal.aborted) {
        await stop();
        throw signal.reason;
      }
      const timer = setTimeout(() => controller.abort(new Error('虚拟机就绪超时')), timeout);
      const interrupted = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      try {
        await Promise.race([interrupted, waitReady(o, signal)]);
        signal.throwIfAborted();
        running = true;
      } catch (err) {
        await stop();
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    return {
      child, stop, grantKey, ready: Promise.resolve().then(ready),
      running: () => running && !signal.aborted,
      closing: () => signal.aborted,
    };
  }

  // 每次提交完整授权集；只有上层确认空闲并显式停止后，才能换用新集合。
  async function start(plan: MacHostPlan): Promise<void> {
    if (typeof plan?.revision !== 'string' || !plan.revision.trim() || !Array.isArray(plan.shares)) {
      throw new Error('缺少完整的共享授权计划或 revision');
    }
    if (current?.closing()) throw new Error('虚拟机正在关闭');
    const config = { ...o, shares: plan.shares.map(s => ({ ...s })) };
    const args = buildVfkitArgs(config);
    // revision 同时覆盖账号 key、客体路径和挂载模式；物理共享集合独立核对。
    const physical = config.shares.map(s => JSON.stringify([s.tag, s.hostPath, s.readOnly])).sort();
    const grantKey = JSON.stringify([plan.revision, physical]);
    if (current && current.grantKey !== grantKey) {
      throw new Error('共享授权已变更，请等待活跃会话结束并停止虚拟机后重试');
    }
    current ??= boot(config, args, grantKey);
    return current.ready;
  }
  return { start, stop: () => current?.stop() ?? Promise.resolve(), isRunning: () => current?.running() ?? false };
}
