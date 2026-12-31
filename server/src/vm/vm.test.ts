import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { VmStatus } from '../engine/contract.ts';
import { assets } from './assets.ts';
import { createVmLifecycle } from './lifecycle.ts';
import { createVmHost, wslConf } from './vm.ts';

const base = {
  name: 'cosyee-engine-test-h-unit-none',
  disk: 'D:/vm/does-not-exist',
  rootfs: 'D:/vm/rootfs.tar.gz',
  node: 'D:/vm/node.tar.xz',
};

interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  kill: () => boolean;
  unref: () => FakeChild;
  finish: (code: number, stdout?: string, stderr?: string) => void;
}

function makeFakeChild(): FakeChild {
  const ee = new EventEmitter() as FakeChild;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.killed = false;
  ee.kill = () => {
    ee.killed = true;
    ee.emit('close', 1, null);
    return true;
  };
  ee.unref = () => ee;
  ee.finish = (code: number, stdout = '', stderr = '') => {
    queueMicrotask(() => {
      if (stdout) ee.stdout.emit('data', Buffer.from(stdout));
      if (stderr) ee.stderr.emit('data', Buffer.from(stderr));
      ee.emit('close', code, null);
    });
  };
  return ee;
}

interface SpawnCall {
  file: string;
  args: readonly string[];
}

function createFakeHostEnv(disk: string, name: string, guestVersion = '1-node24.24.0') {
  let registered = true;
  let registryBasePath = disk;
  let running = false;
  let inspectFailCount = 0;
  let terminateFailCount = 0;
  let commandDelayMs = 0;
  let ignoreKill = false;
  let badWslConf = false;
  let lastSpawnedChild: FakeChild | undefined;
  let pauseFirstInspect: (() => void) | null = null;
  let inspectGate: Promise<void> | null = null;
  const calls: SpawnCall[] = [];
  const holders: FakeChild[] = [];
  const openHolders = new Set<FakeChild>();
  let activeHolders = 0;
  let maxActiveHolders = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;
  const pauseHooks: Array<{
    predicate: (file: string, args: readonly string[]) => boolean;
    gate: Promise<void>;
    onHit: () => void;
    onAfterFinish?: () => void;
  }> = [];

  const runWithHooks = (file: string, args: readonly string[], respond: () => void) => {
    const idx = pauseHooks.findIndex(h => h.predicate(file, args));
    if (idx >= 0) {
      const hook = pauseHooks.splice(idx, 1)[0]!;
      hook.onHit();
      void hook.gate.then(() => {
        respond();
        hook.onAfterFinish?.();
      });
      return;
    }
    if (commandDelayMs > 0) {
      globalThis.setTimeout(respond, commandDelayMs);
      return;
    }
    respond();
  };

  const fakeSpawn = ((file: string, args: readonly string[] = []) => {
    calls.push({ file, args: [...args] });
    const child = makeFakeChild();
    lastSpawnedChild = child;
    if (ignoreKill) {
      child.kill = () => {
        child.killed = true;
        return true;
      };
    }

    // 1. PowerShell 注册表核实发行版位置
    if (/powershell\.exe$/i.test(file)) {
      const cmd = args[args.length - 1] ?? '';
      if (cmd.includes('CurrentVersion\\Lxss')) {
        const respond = () => {
          if (child.killed) return;
          if (inspectFailCount > 0) {
            inspectFailCount -= 1;
            child.finish(1, '', 'registry temporary error');
          } else {
            child.finish(0, registered ? `${registryBasePath}\n` : '');
          }
        };
        if (inspectGate) {
          const gate = inspectGate;
          inspectGate = null;
          void gate.then(respond);
        } else {
          runWithHooks(file, args, respond);
        }
      } else {
        // 不应触发管理员安装命令
        child.finish(1, '', 'unexpected powershell invocation');
      }
      return child as unknown as ChildProcess;
    }

    // 2. wsl --list --running --quiet
    if (args[0] === '--list' && args.includes('--running')) {
      const snapshot = running ? `${name}\n` : '';
      runWithHooks(file, args, () => {
        if (child.killed) return;
        child.finish(0, snapshot);
      });
      return child as unknown as ChildProcess;
    }

    // 3. wsl --status
    if (args[0] === '--status') {
      runWithHooks(file, args, () => {
        if (child.killed) return;
        child.finish(0, 'Default Version: 2\n');
      });
      return child as unknown as ChildProcess;
    }

    // 4. wsl --terminate <name>
    if (args[0] === '--terminate') {
      runWithHooks(file, args, () => {
        if (child.killed) return;
        if (terminateFailCount > 0) {
          terminateFailCount -= 1;
          child.finish(1, '', 'terminate failed');
          return;
        }
        running = false;
        for (const h of [...openHolders]) {
          h.emit('close', 1, null);
        }
        child.finish(0);
      });
      return child as unknown as ChildProcess;
    }

    // 5. wsl --exec ...
    const execIdx = args.indexOf('--exec');
    if (execIdx >= 0) {
      expect(args.slice(execIdx + 1, execIdx + 6)).toEqual(['/usr/bin/env', '-i',
        'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'LANG=C.UTF-8']);
      const cmd = args.slice(execIdx + 6);
      if (cmd[0] === 'cat' && cmd.length === 1) {
        // 保活进程：保持打开，等测试手动关闭或 stdin.end()
        holders.push(child);
        openHolders.add(child);
        activeHolders += 1;
        if (activeHolders > maxActiveHolders) maxActiveHolders = activeHolders;
        let closed = false;
        child.once('close', () => {
          if (closed) return;
          closed = true;
          openHolders.delete(child);
          activeHolders -= 1;
        });
        child.stdin.once('finish', () => {
          if (!closed) child.emit('close', 0, null);
        });
        return child as unknown as ChildProcess;
      }
      if (cmd[0] === 'cat' && cmd[1] === '/etc/wsl.conf') {
        running = true;
        runWithHooks(file, args, () => {
          if (child.killed) return;
          child.finish(0, badWslConf ? 'wrong' : wslConf);
        });
        return child as unknown as ChildProcess;
      }
      if (cmd[0] === 'cat' && cmd[1] === '/opt/engine/version') {
        runWithHooks(file, args, () => {
          if (child.killed) return;
          child.finish(0, `${guestVersion}\n`);
        });
        return child as unknown as ChildProcess;
      }
      if (cmd[0] === '/bin/bash' && cmd[1] === '-ec' && cmd[2]?.includes('apt-get')) {
        child.finish(0);
        return child as unknown as ChildProcess;
      }
      const upgrade = cmd[2]?.match(/echo (\S+) > \/opt\/engine\/version/);
      if (cmd[0] === '/bin/bash' && cmd[1] === '-ec' && upgrade) {
        guestVersion = upgrade[1]!;
        child.finish(0);
        return child as unknown as ChildProcess;
      }
      if (cmd[0] === '/bin/bash' && cmd[1] === '-ec' && cmd[2]?.includes('mihomo -v')) {
        runWithHooks(file, args, () => {
          if (child.killed) return;
          child.finish(0, 'Mihomo Meta v1.19.35 \n');
        });
        return child as unknown as ChildProcess;
      }
      if (cmd[0] === 'install' && cmd.includes('/run/engine')) {
        runWithHooks(file, args, () => {
          if (child.killed) return;
          child.finish(0);
        });
        return child as unknown as ChildProcess;
      }
      if (cmd[0] === 'true') {
        runWithHooks(file, args, () => {
          if (child.killed) return;
          child.finish(0, 'ok');
        });
        return child as unknown as ChildProcess;
      }
    }

    child.finish(1, '', `unexpected command: ${file} ${args.join(' ')}`);
    return child as unknown as ChildProcess;
  }) as unknown as typeof import('node:child_process').spawn;

  const fakeSetTimeout = ((fn: () => void, ms?: number) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms: ms ?? 0 });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  }) as unknown as typeof clearTimeout;

  return {
    spawn: fakeSpawn,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    calls,
    holders,
    timers,
    isRunning: () => running,
    activeHolders: () => activeHolders,
    maxActiveHolders: () => maxActiveHolders,
    setRegistered: (v: boolean) => { registered = v; },
    setRegistryBasePath: (v: string) => { registryBasePath = v; },
    setRunning: (v: boolean) => { running = v; },
    setInspectFailCount: (n: number) => { inspectFailCount = n; },
    setTerminateFailCount: (n: number) => { terminateFailCount = n; },
    setCommandDelayMs: (ms: number) => { commandDelayMs = ms; },
    setIgnoreKill: (v: boolean) => { ignoreKill = v; },
    setBadWslConf: (v: boolean) => { badWslConf = v; },
    lastChild: () => lastSpawnedChild,
    runTimersWithMs(ms: number) {
      let ran = 0;
      for (const [id, entry] of [...timers]) {
        if (entry.ms === ms) {
          timers.delete(id);
          entry.fn();
          ran += 1;
        }
      }
      return ran;
    },
    pauseOn(predicate: (file: string, args: readonly string[]) => boolean, onAfterFinish?: () => void) {
      let releaseFn!: () => void;
      let hitFn!: () => void;
      const gate = new Promise<void>(resolve => { releaseFn = resolve; });
      const hit = new Promise<void>(resolve => { hitFn = resolve; });
      pauseHooks.push({ predicate, gate, onHit: hitFn, onAfterFinish });
      return { hit, release: () => releaseFn() };
    },
    blockNextInspect() {
      inspectGate = new Promise<void>(resolve => {
        pauseFirstInspect = resolve;
      });
      return () => {
        const fn = pauseFirstInspect;
        pauseFirstInspect = null;
        fn?.();
      };
    },
    hasHoldRetryTimer() {
      for (const entry of timers.values()) {
        if (entry.ms < 30_000) return true;
      }
      return false;
    },
    runNextHoldTimer() {
      for (const [id, entry] of timers) {
        if (entry.ms < 30_000) {
          timers.delete(id);
          entry.fn();
          return entry.ms;
        }
      }
      return null;
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise(r => setTimeout(r, 5));
  }
}

describe('专用虚拟机宿主安全边界', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it('只接受专用发行版名称', () => {
    for (const bad of ['Ubuntu-22.04', 'Ubuntu', 'cosyee-engine-test-', 'cosyee-engine-test-AbC',
      'cosyee-engine-test-' + 'a'.repeat(49), 'cosyee-engine-test-a/b', 'cosyee-engine-v1',
      'cosyee-engine-test-a_b', 'cosyee-engine-v2 ', '']) {
      expect(() => createVmHost({ ...base, name: bad }, 'linux'), bad)
        .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => createVmHost({ ...base, name: 'cosyee-engine-v2' }, 'linux')).not.toThrow();
    expect(() => createVmHost({ ...base, name: 'cosyee-engine-test-abc-123' }, 'linux')).not.toThrow();
  });

  it('非 Windows 平台返回不支持且不执行命令', async () => {
    const linux = createVmHost(base, 'linux');
    await expect(linux.status()).resolves.toMatchObject({ kind: 'none', state: 'unsupported' });
    await expect(linux.ensure()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(linux.exec(['true'])).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(() => linux.spawn(['true'])).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED' }));
    await expect(linux.stop()).resolves.toBeUndefined();
    const off = linux.onState(() => { throw new Error('不应收到状态'); });
    off();
  });

  it('Darwin 使用 macOS 路径，缺少原生 ARM64 能力不执行命令', async () => {
    const mac = createVmHost(base, 'darwin');
    expect(mac.paths.toGuest('/Users/example/work')).toBe('/Users/example/work');
    if (process.platform !== 'darwin' || process.arch !== 'arm64') {
      await expect(mac.status()).resolves.toMatchObject({ kind: 'macos', state: 'unsupported' });
      await expect(mac.ensure()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      expect((await mac.status()).reason).toContain('Apple Silicon');
    }
  });

  it('wsl.conf 禁用自动挂载、互操作和 Windows 路径', () => {
    expect(wslConf).toContain('[automount]\nenabled=false');
    expect(wslConf).toContain('[interop]\nenabled=false');
    expect(wslConf).toContain('appendWindowsPath=false');
    expect(wslConf).toContain('[boot]\nsystemd=false');
  });

  it('Windows 上未启动时拒绝 exec/spawn，未拥有的发行版不终止（注入假执行器，不调用真实 WSL）', async () => {
    const env = createFakeHostEnv(base.disk, base.name);
    env.setRegistered(false);
    const vm = createVmHost({ ...base, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(() => vm.spawn(['true'])).toThrowError(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
    // 不存在的发行版只读注册表核对，不启动 WSL，也不会误 terminate。
    const status = await vm.status();
    expect(status).toMatchObject({ kind: 'wsl2', state: 'missing' });
    expect(status.diskBytes).toBeUndefined();
    await expect(vm.stop()).resolves.toBeUndefined();
    expect(env.calls.some(c => c.args[0] === '--terminate')).toBe(false);
  });

  it('评审修复 2：createVmHost.stop() 可停掉外部启动的发行版并发布 stopped，归属核对保留', async () => {
    const disk = await mkdtemp(path.join(tmpdir(), 'cosyee-vm-adopt-'));
    dirs.push(disk);
    const name = 'cosyee-engine-test-adopt';
    await writeFile(path.join(disk, 'engine-owner'), name);
    await writeFile(path.join(disk, 'engine-ready'), '1-node24.24.0');

    const env = createFakeHostEnv(disk, name);
    env.setRunning(true);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const seen: VmStatus[] = [];
    vm.onState(s => seen.push(s));

    // 先显示为外部运行，再停机：归属核对通过 -> 执行 terminate 并发布 stopped，显示与实际一致
    expect((await vm.status()).state).toBe('running');
    await vm.stop();
    expect(env.isRunning()).toBe(false);
    expect(env.calls.some(c => c.args[0] === '--terminate' && c.args[1] === name)).toBe(true);
    expect(seen.at(-1)).toMatchObject({ kind: 'wsl2', state: 'stopped' });

    // 归属核对失败（磁盘路径不匹配）时必须拒绝，不得 terminate
    env.setRunning(true);
    env.setRegistryBasePath(path.join(disk, 'other-distro'));
    const callsBefore = env.calls.length;
    await expect(vm.stop()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(env.calls.slice(callsBefore).some(c => c.args.includes('--terminate'))).toBe(false);
  });

  it('评审修复 3：createVmHost.ensure({ install: false }) 遇到 missing 或缺 engine-ready 直接拒绝且不标 fault，不触发导入/管理员权限', async () => {
    const disk = await mkdtemp(path.join(tmpdir(), 'cosyee-vm-noinstall-'));
    dirs.push(disk);
    const name = 'cosyee-engine-test-noinstall';
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const seen: VmStatus[] = [];
    vm.onState(s => seen.push(s));

    // 3a. 发行版不存在 (missing)
    env.setRegistered(false);
    await expect(vm.ensure({ install: false })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(seen.some(s => s.state === 'fault' || s.state === 'installing')).toBe(false);
    expect(env.calls.some(c => c.args.includes('--import'))).toBe(false);
    expect((await vm.status()).state).toBe('missing');

    // 3b. 发行版存在但缺 engine-ready（装到一半）
    await writeFile(path.join(disk, 'engine-owner'), name);
    env.setRegistered(true);
    await expect(vm.ensure({ install: false })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(seen.some(s => s.state === 'fault' || s.state === 'installing')).toBe(false);
    expect((await vm.status()).state).toBe('stopped');

    // 3c. 手动安装失败导致 status() 缓存 fault 后，ensure({ install: false }) 仍必须拒绝且不触发导入
    env.setRegistered(false);
    env.setInspectFailCount(1);
    await expect(vm.ensure({ install: true })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect((await vm.status()).state).toBe('fault');
    const callsBeforeFaultCheck = env.calls.length;
    await expect(vm.ensure({ install: false })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(env.calls.slice(callsBeforeFaultCheck).some(c => c.args.includes('--import'))).toBe(false);

    // 3d. 补齐 engine-ready 后 ensure({ install: false }) 正常启动，exec 可用
    env.setRegistered(true);
    await writeFile(path.join(disk, 'engine-ready'), '1-node24.24.0');
    await vm.ensure({ install: false });
    expect(seen.at(-1)).toMatchObject({ kind: 'wsl2', state: 'running' });
    await expect(vm.exec(['true'])).resolves.toMatchObject({ code: 0, stdout: 'ok' });
    await vm.stop();
  });

  it('ensure({ install: false }) 原地升级运行中的旧版，重复调用不重装', async () => {
    const disk = await mkdtemp(path.join(tmpdir(), 'cosyee-vm-update-'));
    dirs.push(disk);
    const name = 'cosyee-engine-test-update';
    const node = path.join(disk, 'node.tar.xz');
    const ready = path.join(disk, 'engine-ready');
    await writeFile(path.join(disk, 'engine-owner'), name);
    await writeFile(ready, 'old');
    await writeFile(node, 'mock-node');
    const env = createFakeHostEnv(disk, name, 'old');
    env.setRunning(true);
    const vm = createVmHost({ name, disk, node, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const originalHash = assets.node.sha256;
    try {
      assets.node.sha256 = createHash('sha256').update('mock-node').digest('hex');
      await vm.ensure({ install: false });
      expect(await readFile(ready, 'utf8')).toBe('1-node24.24.0');
      await vm.ensure({ install: false });
      const scripts = env.calls.map(c => c.args.at(-1) ?? '');
      expect(scripts.filter(s => s.includes('apt-get'))).toHaveLength(1);
      expect(scripts.filter(s => s.includes('> /opt/engine/version'))).toEqual([
        expect.stringContaining('test "$(node -v)" = v24.24.0\necho 1-node24.24.0 > /opt/engine/version'),
      ]);
      expect(env.calls.some(c => c.args.some(a => ['--import', '--unregister', '--terminate'].includes(a)))).toBe(false);
    } finally {
      assets.node.sha256 = originalHash;
      await vm.drain();
    }
  });

  it('评审修复 7：保活进程非主动退出时核实状态；已退出则清 owned 并发布 stopped 且可重启；仍在运行则退避重新保活', async () => {
    const disk = await mkdtemp(path.join(tmpdir(), 'cosyee-vm-hold-'));
    dirs.push(disk);
    const name = 'cosyee-engine-test-hold';
    await writeFile(path.join(disk, 'engine-owner'), name);
    await writeFile(path.join(disk, 'engine-ready'), '1-node24.24.0');

    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const seen: VmStatus[] = [];
    vm.onState(s => seen.push(s));

    await vm.ensure({ install: false });
    expect(env.holders).toHaveLength(1);
    await expect(vm.exec(['true'])).resolves.toMatchObject({ code: 0 });

    // 7a. 保活进程意外退出但虚拟机仍在运行 -> 不发 stopped，按退避定时器先 inspect 核实后再重新保活（非紧密循环）
    env.holders[0]!.emit('close', 1, null);
    await waitFor(() => env.hasHoldRetryTimer());
    expect(seen.at(-1)?.state).toBe('running');
    expect(env.holders).toHaveLength(1); // 还没立即重建，在等退避定时器
    const delay1 = env.runNextHoldTimer();
    expect(delay1).toBeGreaterThanOrEqual(500);
    await waitFor(() => env.holders.length === 2);

    // 再次快速退出 -> 退避时间递增
    env.holders[1]!.emit('close', 1, null);
    await waitFor(() => env.hasHoldRetryTimer());
    const delay2 = env.runNextHoldTimer();
    expect(delay2).toBeGreaterThan(delay1!);
    await waitFor(() => env.holders.length === 3);

    // 7b. 虚拟机自己退出了 -> inspect 返回 stopped -> 清 owned 并发布 stopped，exec 抛错，之后 ensure 可重启
    env.setRunning(false);
    env.holders[2]!.emit('close', 1, null);
    await waitFor(() => seen.at(-1)?.state === 'stopped');
    expect(seen.at(-1)).toMatchObject({ kind: 'wsl2', state: 'stopped' });
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });

    await vm.ensure({ install: false });
    expect(seen.at(-1)).toMatchObject({ kind: 'wsl2', state: 'running' });
    await expect(vm.exec(['true'])).resolves.toMatchObject({ code: 0 });

    // 7c. 主动 stop 期间保活进程退出不得触发额外 inspect 或重建
    const holdersBeforeStop = env.holders.length;
    await vm.stop();
    await new Promise(r => setTimeout(r, 20));
    expect(env.holders).toHaveLength(holdersBeforeStop);
    expect(env.timers.size).toBe(0);
  });

  it('复核返工 1：verifyAfterHoldExit 遇到 inspect 抛错保留 running/owned 并退避重查；退避到期前虚拟机已停不得盲目拉起 hold；期间 stop 可正常终止', async () => {
    const disk = await mkdtemp(path.join(tmpdir(), 'cosyee-vm-hold-err-'));
    dirs.push(disk);
    const name = 'cosyee-engine-test-holderr';
    await writeFile(path.join(disk, 'engine-owner'), name);
    await writeFile(path.join(disk, 'engine-ready'), '1-node24.24.0');

    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const seen: VmStatus[] = [];
    vm.onState(s => seen.push(s));

    await vm.ensure({ install: false });
    expect(env.holders).toHaveLength(1);

    // 1a. 保活进程退出但 inspect 抛错 -> 不得清 owned、不得发 stopped，挂退避重试
    env.setInspectFailCount(1);
    env.holders[0]!.emit('close', 1, null);
    await waitFor(() => env.hasHoldRetryTimer());
    expect(seen.at(-1)?.state).toBe('running');
    expect(env.holders).toHaveLength(1);
    await expect(vm.exec(['true'])).resolves.toMatchObject({ code: 0 });

    // 退避到期再次查 inspect，此时恢复正常且仍在运行 -> 重建保活进程
    const d1 = env.runNextHoldTimer();
    expect(d1).toBeGreaterThanOrEqual(500);
    await waitFor(() => env.holders.length === 2);

    // 1b. 保活进程退出、inspect 说仍在运行 -> 挂退避，但在退避到期前虚拟机停了 -> 到点先查 inspect 发现已停，不得盲目拉起 hold，发布 stopped
    env.holders[1]!.emit('close', 1, null);
    await waitFor(() => env.hasHoldRetryTimer());
    env.setRunning(false);
    env.runNextHoldTimer();
    await waitFor(() => seen.at(-1)?.state === 'stopped');
    expect(env.holders).toHaveLength(2); // 没有盲目拉起第 3 个 cat

    // 1c. 重启后再次遇到 inspect 抛错挂退避，期间调用 stop() 必须能取消重试并真正终止虚拟机
    await vm.ensure({ install: false });
    expect(env.holders).toHaveLength(3);
    env.setInspectFailCount(1);
    env.holders[2]!.emit('close', 1, null);
    await waitFor(() => env.hasHoldRetryTimer());
    const callsBeforeStop = env.calls.length;
    await vm.stop();
    expect(env.timers.size).toBe(0);
    expect(env.calls.slice(callsBeforeStop).some(c => c.args[0] === '--terminate' && c.args[1] === name)).toBe(true);
    expect(seen.at(-1)).toMatchObject({ kind: 'wsl2', state: 'stopped' });
  });

  it('复核返工 5 & 7：publish 隔离监听者异常；ensure 后到的 install:true 遇先到 install:false 失败会重试，先到者取消不取消后到者', async () => {
    const disk = await mkdtemp(path.join(tmpdir(), 'cosyee-vm-pending-'));
    dirs.push(disk);
    const name = 'cosyee-engine-test-pending';
    await writeFile(path.join(disk, 'engine-owner'), name);
    await writeFile(path.join(disk, 'engine-ready'), '1-node24.24.0');

    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');

    // 5. 监听者抛错不影响后续监听者
    const received: VmStatus[] = [];
    vm.onState(() => { throw new Error('listener boom'); });
    vm.onState(s => received.push(s));

    // 7a. 先到者 signal 取消不得取消后到者
    const releaseInspect = env.blockNextInspect();
    const ac1 = new AbortController();
    const p1 = vm.ensure({ install: false, signal: ac1.signal });
    const p2 = vm.ensure({ install: false });
    await new Promise(r => setTimeout(r, 15));
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' });
    releaseInspect();
    await expect(p2).resolves.toBeUndefined();
    expect(received.at(-1)?.state).toBe('running');
    await vm.stop();

    // 7b. 先到 install:false 因缺 engine-ready 失败，后到 install:true 必须等先到结束并自己再发起一次
    await rm(path.join(disk, 'engine-ready'), { force: true });
    const releaseInspect2 = env.blockNextInspect();
    const firstNoInstall = vm.ensure({ install: false });
    const secondAllowInstall = vm.ensure({ install: true });
    await new Promise(r => setTimeout(r, 15));
    releaseInspect2();
    await expect(firstNoInstall).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await expect(secondAllowInstall).resolves.toBeUndefined();
    expect(received.at(-1)?.state).toBe('running');
    await vm.stop();
  });
});

describe('启动、停止、取消交错不变量（真实 createVmHost + 真实 createVmLifecycle）', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  async function makeReadyDisk(prefix: string, name: string) {
    const disk = await mkdtemp(path.join(tmpdir(), prefix));
    dirs.push(disk);
    await writeFile(path.join(disk, 'engine-owner'), name);
    await writeFile(path.join(disk, 'engine-ready'), '1-node24.24.0');
    return disk;
  }

  it('未拥有且无在途启动时 stop() 同步收尾不抛错且清空 stoppingOp，之后 ensure 能照常启动', async () => {
    const name = 'cosyee-engine-test-idle-stop';
    const disk = await makeReadyDisk('cosyee-vm-idle-stop-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');

    // 没有运行、没有在途启动时 stop() 正常完成
    await expect(vm.stop()).resolves.toBeUndefined();
    expect(env.calls.some(c => c.args[0] === '--terminate')).toBe(false);

    // stoppingOp 已被清理，之后 ensure 能照常启动
    await expect(vm.ensure({ install: false })).resolves.toBeUndefined();
    expect(env.isRunning()).toBe(true);
    expect(env.activeHolders()).toBe(1);
    await vm.stop();
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
  });

  it('问题 A1：inspect 阻塞时两个并发 ensure({ install: false }) 遇到 stop()，全部以 CANCELLED 结束且停机后不再拉起', async () => {
    const name = 'cosyee-engine-test-a1';
    const disk = await makeReadyDisk('cosyee-vm-a1-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');

    const inspectPause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    const p1 = vm.ensure({ install: false });
    const p2 = vm.ensure({ install: false });
    await inspectPause.hit;

    const stopP = vm.stop();
    inspectPause.release();

    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(p2).rejects.toMatchObject({ code: 'CANCELLED' });
    await stopP;

    const callsAfterStop = env.calls.length;
    await new Promise(r => setTimeout(r, 25));
    expect(env.calls.length).toBe(callsAfterStop);
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
    expect((await vm.status()).state).toBe('stopped');
  });

  it('问题 A2：stop() 进行中到来的 ensure() 等停机完成后再启动，并发两次 stop() 合并，最终仅 1 个保活', async () => {
    const name = 'cosyee-engine-test-a2';
    const disk = await makeReadyDisk('cosyee-vm-a2-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');

    await vm.ensure({ install: false });
    expect(env.activeHolders()).toBe(1);

    const termPause = env.pauseOn((_file, args) => args[0] === '--terminate');
    const stop1 = vm.stop();
    const stop2 = vm.stop();
    await termPause.hit;

    const restartP = vm.ensure({ install: false });
    let restartDone = false;
    void restartP.then(() => { restartDone = true; });
    await new Promise(r => setTimeout(r, 15));
    expect(restartDone).toBe(false);

    termPause.release();
    await Promise.all([stop1, stop2]);
    await restartP;

    const terminates = env.calls.filter(c => c.args[0] === '--terminate');
    expect(terminates).toHaveLength(1);
    expect(env.isRunning()).toBe(true);
    expect(env.activeHolders()).toBe(1);
    expect(env.maxActiveHolders()).toBe(1);
    await vm.stop();
    expect(env.activeHolders()).toBe(0);
  });

  it('问题 B：真实 lifecycle 接真实 vm，inspect 阻塞时 shutdown() 返回后未运行、0 保活、两层均为 stopped 且不再发命令', async () => {
    const name = 'cosyee-engine-test-b';
    const disk = await makeReadyDisk('cosyee-vm-b-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lifecycle = createVmLifecycle({
      vm,
      initialPolicy: { idleMinutes: 5, resident: false },
    });

    const inspectPause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    const acq = lifecycle.acquire({ kind: 'session', id: 'test-b' }, { start: true });
    await inspectPause.hit;

    const shutP = lifecycle.shutdown();
    inspectPause.release();

    await expect(acq).rejects.toMatchObject({ code: 'CANCELLED' });
    await shutP;

    const callsAfterShutdown = env.calls.length;
    await new Promise(r => setTimeout(r, 25));
    expect(env.calls.length).toBe(callsAfterShutdown);
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
    expect(lifecycle.status().state).toBe('stopped');
    expect((await vm.status()).state).toBe('stopped');
  });

  it.each([
    ['inspect', (file: string, args: readonly string[]) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true, false],
    ['读取隔离配置(/etc/wsl.conf)', (_file: string, args: readonly string[]) => args.includes('/etc/wsl.conf'), false],
    ['检查/安装 mihomo', (_file: string, args: readonly string[]) => args.some(a => a.includes('mihomo -v')), false],
    ['写就绪标记(engine-ready)之后', (_file: string, args: readonly string[]) => args.includes('/run/engine'), true],
  ] as const)('在 %s 处取消：收尾后未运行、0 保活、状态非 fault、不再发出命令', async (_label, predicate, abortAfterStep) => {
    const name = 'cosyee-engine-test-cancel-pt';
    const disk = await makeReadyDisk('cosyee-vm-cancel-pt-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const states: VmStatus[] = [];
    vm.onState(s => states.push(s));

    const ac = new AbortController();
    const pause = env.pauseOn(
      predicate,
      abortAfterStep ? () => { queueMicrotask(() => ac.abort()); } : undefined,
    );

    const p = vm.ensure({ install: false, signal: ac.signal });
    await pause.hit;
    if (!abortAfterStep) {
      ac.abort();
    }
    pause.release();

    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });

    const callsAfterCancel = env.calls.length;
    await new Promise(r => setTimeout(r, 25));
    expect(env.calls.length).toBe(callsAfterCancel);
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
    expect(states.some(s => s.state === 'fault')).toBe(false);
    expect((await vm.status()).state).toBe('stopped');
  });

  it('启动前虚拟机就在运行时取消：不得将其关掉，恢复 running 状态且不发 --terminate', async () => {
    const name = 'cosyee-engine-test-already-run';
    const disk = await makeReadyDisk('cosyee-vm-already-run-', name);
    const env = createFakeHostEnv(disk, name);
    env.setRunning(true);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');

    const wslConfPause = env.pauseOn((_file, args) => args.includes('/etc/wsl.conf'));
    const ac = new AbortController();
    const p = vm.ensure({ install: false, signal: ac.signal });
    await wslConfPause.hit;
    ac.abort();
    wslConfPause.release();

    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(env.isRunning()).toBe(true);
    expect(env.calls.some(c => c.args[0] === '--terminate')).toBe(false);
    expect((await vm.status()).state).toBe('running');
  });

  it('取消后 status() 不是 fault，且立刻再 ensure() 能成功并只启动一次', async () => {
    const name = 'cosyee-engine-test-retry-after-cancel';
    const disk = await makeReadyDisk('cosyee-vm-retry-cancel-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');

    const wslConfPause = env.pauseOn((_file, args) => args.includes('/etc/wsl.conf'));
    const ac = new AbortController();
    const p1 = vm.ensure({ install: false, signal: ac.signal });
    await wslConfPause.hit;
    ac.abort();
    wslConfPause.release();
    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' });

    const stAfterCancel = await vm.status();
    expect(stAfterCancel.state).toBe('stopped');

    const callsBeforeRetry = env.calls.length;
    await vm.ensure({ install: false });
    const wslConfCalls = env.calls.slice(callsBeforeRetry).filter(c => c.args.includes('/etc/wsl.conf'));
    expect(wslConfCalls).toHaveLength(1);
    expect(env.isRunning()).toBe(true);
    expect(env.activeHolders()).toBe(1);
    await vm.stop();
  });

  it('真实 lifecycle + 真实 vm：手动停止之前在等的 acquire 全部取消，之后新 acquire 能重新启动且只有 1 个保活', async () => {
    const name = 'cosyee-engine-test-lc-manual-stop';
    const disk = await makeReadyDisk('cosyee-vm-lc-manual-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lifecycle = createVmLifecycle({
      vm,
      initialPolicy: { idleMinutes: 5, resident: false },
    });

    const wslConfPause = env.pauseOn((_file, args) => args.includes('/etc/wsl.conf'));
    const a1 = lifecycle.acquire({ kind: 'session', id: 'pre-1' }, { start: true });
    const a2 = lifecycle.acquire({ kind: 'session', id: 'pre-2' }, { start: true });
    await wslConfPause.hit;

    const stopP = lifecycle.stop();
    const a3 = lifecycle.acquire({ kind: 'session', id: 'post-1' }, { start: true });
    wslConfPause.release();

    await expect(a1).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(a2).rejects.toMatchObject({ code: 'CANCELLED' });
    await stopP;

    const lease = await a3;
    expect(env.isRunning()).toBe(true);
    expect(env.activeHolders()).toBe(1);
    expect(env.maxActiveHolders()).toBe(1);
    lease.release();
    await lifecycle.shutdown();
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
  });

  it('失败路径：取消收尾关闭失败发布 fault 且保留 owned 以便之后可停；lifecycle.stop() 中 vm.stop 抛错不改 stopped 且重试后收敛', async () => {
    const name = 'cosyee-engine-test-fail-paths';
    const disk = await makeReadyDisk('cosyee-vm-fail-paths-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lifecycle = createVmLifecycle({
      vm,
      initialPolicy: { idleMinutes: 5, resident: false },
    });

    // 1. 取消收尾时 --terminate 失败 -> 发布 fault 且保留 owned -> 之后 stop() 仍能真正停掉
    const wslConfPause = env.pauseOn((_file, args) => args.includes('/etc/wsl.conf'));
    env.setTerminateFailCount(1);
    const ac = new AbortController();
    const p = vm.ensure({ install: false, signal: ac.signal });
    await wslConfPause.hit;
    ac.abort();
    wslConfPause.release();
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
    expect((await vm.status()).state).toBe('fault');
    expect(env.isRunning()).toBe(true);

    // 2. lifecycle.stop() 时 vm.stop 抛错 -> 状态不改成 stopped，错误照常抛出
    env.setTerminateFailCount(1);
    await expect(lifecycle.stop()).rejects.toThrow();
    expect(lifecycle.status().state).not.toBe('stopped');
    expect(env.isRunning()).toBe(true);

    // 3. 再次 stop() 成功 -> 从 fault 收敛为 stopped
    await lifecycle.stop();
    expect(lifecycle.status().state).toBe('stopped');
    expect((await vm.status()).state).toBe('stopped');
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);

    // 已正常停过，shutdown() 不重复发 --terminate
    const termCount = env.calls.filter(c => c.args[0] === '--terminate').length;
    await lifecycle.shutdown();
    expect(env.calls.filter(c => c.args[0] === '--terminate')).toHaveLength(termCount);
  });

  it('小型随机交错测试（固定种子）：任意时刻最多 1 个保活、shutdown 后不运行、无未处理拒绝', async () => {
    const name = 'cosyee-engine-test-fuzz';
    const disk = await makeReadyDisk('cosyee-vm-fuzz-', name);
    const env = createFakeHostEnv(disk, name);
    env.setCommandDelayMs(1);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lifecycle = createVmLifecycle({
      vm,
      initialPolicy: { idleMinutes: 5, resident: false },
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', onUnhandled);

    // 固定种子 LCG
    let seed = 0x517cc1b7;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const inflight: Promise<unknown>[] = [];
    const leases: Array<{ release: () => void }> = [];
    const controllers: AbortController[] = [];

    try {
      for (let i = 0; i < 40; i++) {
        const r = nextRand();
        if (r < 0.28) {
          const ac = new AbortController();
          controllers.push(ac);
          inflight.push(vm.ensure({ install: false, signal: ac.signal }).catch(() => {}));
        } else if (r < 0.56) {
          const ac = new AbortController();
          controllers.push(ac);
          inflight.push(
            lifecycle.acquire({ kind: 'session', id: `fuzz-${i}` }, { start: true, signal: ac.signal })
              .then(l => { leases.push(l); })
              .catch(() => {}),
          );
        } else if (r < 0.72) {
          if (controllers.length > 0) {
            const idx = Math.floor(nextRand() * controllers.length);
            controllers.splice(idx, 1)[0]!.abort();
          }
        } else if (r < 0.86) {
          if (leases.length > 0) {
            const idx = Math.floor(nextRand() * leases.length);
            leases.splice(idx, 1)[0]!.release();
          }
        } else {
          inflight.push(lifecycle.stop().catch(() => {}));
        }
        expect(env.activeHolders()).toBeLessThanOrEqual(1);
        if (i % 4 === 0) {
          await new Promise(res => setTimeout(res, 2));
        }
      }

      for (const l of leases.splice(0)) l.release();
      await Promise.allSettled(inflight);
      await lifecycle.shutdown();

      const callsAfterShutdown = env.calls.length;
      await new Promise(res => setTimeout(res, 20));
      expect(env.calls.length).toBe(callsAfterShutdown);
      expect(env.maxActiveHolders()).toBeLessThanOrEqual(1);
      expect(env.activeHolders()).toBe(0);
      expect(env.isRunning()).toBe(false);
      expect(lifecycle.status().state).toBe('stopped');
      expect((await vm.status()).state).toBe('stopped');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('返工3-1a：保活退出后的 inspect 重试阻塞期间 stop()/shutdown()，必须取消并等它收尾后才返回，返回后不再发命令', async () => {
    const name = 'cosyee-engine-test-r3-1a';
    const disk = await makeReadyDisk('cosyee-vm-r3-1a-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lifecycle = createVmLifecycle({
      vm,
      initialPolicy: { idleMinutes: 5, resident: true },
    });

    await lifecycle.start();
    expect(env.activeHolders()).toBe(1);

    // 触发保活退出 -> 进入退避 -> 到点触发 verifyAfterHoldExit(true) 并阻塞在其 inspect 上
    env.holders[0]!.emit('close', 1, null);
    await waitFor(() => env.hasHoldRetryTimer());

    const checkPause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    env.runNextHoldTimer();
    await checkPause.hit;

    // 停机必须主动取消并等待在途保活检查收尾；不提前放行 checkPause，验证 shutdown 自身就能取消它
    await lifecycle.shutdown();
    const callsAfterShutdown = env.calls.length;
    // 即使之后外部才放行原阻塞点，也不得再发出后续命令（例如 wsl --list）
    checkPause.release();
    await new Promise(r => setTimeout(r, 25));
    expect(env.calls.length).toBe(callsAfterShutdown);
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
    expect(lifecycle.status().state).toBe('stopped');
  });

  it('返工3-1b：保活检查阻塞时 stop() 后立刻重新启动，旧检查不得清掉新的 owned、不得发布 stopped 或重复保活', async () => {
    const name = 'cosyee-engine-test-r3-1b';
    const disk = await makeReadyDisk('cosyee-vm-r3-1b-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const states: VmStatus[] = [];
    vm.onState(s => states.push(s));

    await vm.ensure({ install: false });
    expect(env.activeHolders()).toBe(1);

    // 保活退出，首次 verifyAfterHoldExit(false) 阻塞在 inspect
    const checkPause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    env.holders[0]!.emit('close', 1, null);
    await checkPause.hit;

    // 停机并立刻重启
    const stopP = vm.stop();
    checkPause.release();
    await stopP;

    const statesBeforeRestart = states.length;
    await vm.ensure({ install: false });
    await new Promise(r => setTimeout(r, 25));

    expect(env.isRunning()).toBe(true);
    expect(env.activeHolders()).toBe(1);
    expect(env.maxActiveHolders()).toBe(1);
    expect(states.slice(statesBeforeRestart).some(s => s.state === 'stopped')).toBe(false);
    await expect(vm.exec(['true'])).resolves.toMatchObject({ code: 0 });
    await vm.stop();
  });

  it('返工3-2：start()、stop()、shutdown() 连续调用不等待，beforeStop 只执行一次，最终状态如实（已安装=stopped，未安装=missing）', async () => {
    // 2a. 已安装
    const name1 = 'cosyee-engine-test-r3-2a';
    const disk1 = await makeReadyDisk('cosyee-vm-r3-2a-', name1);
    const env1 = createFakeHostEnv(disk1, name1);
    const vm1 = createVmHost({ name: name1, disk: disk1, spawn: env1.spawn, setTimeout: env1.setTimeout, clearTimeout: env1.clearTimeout }, 'win32');
    let stops1 = 0;
    const lc1 = createVmLifecycle({
      vm: vm1,
      beforeStop: () => { stops1 += 1; },
    });
    await waitFor(() => !!lc1.status().version);

    const p1Pause = env1.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    const pStart1 = lc1.start().catch(e => e.code);
    const pStop1 = lc1.stop();
    const pExit1 = lc1.shutdown();
    await p1Pause.hit;
    p1Pause.release();
    await Promise.all([pStart1, pStop1, pExit1]);
    expect(stops1).toBe(1);
    expect(env1.isRunning()).toBe(false);
    expect(env1.activeHolders()).toBe(0);
    expect(lc1.status().state).toBe('stopped');

    // 2b. 未安装（missing）
    const name2 = 'cosyee-engine-test-r3-2b';
    const disk2 = await mkdtemp(path.join(tmpdir(), 'cosyee-vm-r3-2b-'));
    dirs.push(disk2);
    const env2 = createFakeHostEnv(disk2, name2);
    env2.setRegistered(false);
    const vm2 = createVmHost({ name: name2, disk: disk2, spawn: env2.spawn, setTimeout: env2.setTimeout, clearTimeout: env2.clearTimeout }, 'win32');
    let stops2 = 0;
    const lc2 = createVmLifecycle({
      vm: vm2,
      beforeStop: () => { stops2 += 1; },
    });
    await waitFor(() => lc2.status().state === 'missing');

    const p2Pause = env2.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    const pStart2 = lc2.start().catch(e => e.code);
    const pStop2 = lc2.stop();
    const pExit2 = lc2.shutdown();
    await p2Pause.hit;
    p2Pause.release();
    await Promise.all([pStart2, pStop2, pExit2]);
    expect(stops2).toBe(1);
    expect(env2.isRunning()).toBe(false);
    expect(env2.activeHolders()).toBe(0);
    expect(lc2.status().state).toBe('missing');
  });

  it('返工3-4a：守住 stopEpoch !== entryStopEpoch（running 事件回调里调 stop() 时 ensure 必须 CANCELLED，不得成功返回）', async () => {
    const name = 'cosyee-engine-test-r3-4a';
    const disk = await makeReadyDisk('cosyee-vm-r3-4a-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');

    let stopTriggered: Promise<void> | null = null;
    vm.onState(s => {
      if (s.state === 'running' && !stopTriggered) {
        stopTriggered = vm.stop();
      }
    });

    await expect(vm.ensure({ install: false })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(stopTriggered).not.toBeNull();
    await stopTriggered;
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
    expect((await vm.status()).state).toBe('stopped');
  });

  it('返工3-4b：守住 lifecycle 两处 await drainingStart（runStop 的 beforeStop 与 shutdown 的 beforeShutdown 均不得早于在途启动收尾）', async () => {
    // 1. runStop 里的 await drainingStart：beforeStop 必须等在途 boot 真正收尾后才调用
    const name1 = 'cosyee-engine-test-r3-4b1';
    const disk1 = await makeReadyDisk('cosyee-vm-r3-4b1-', name1);
    const env1 = createFakeHostEnv(disk1, name1);
    const vm1 = createVmHost({ name: name1, disk: disk1, spawn: env1.spawn, setTimeout: env1.setTimeout, clearTimeout: env1.clearTimeout }, 'win32');
    let beforeStopSawRunning: boolean | null = null;
    let beforeStopCalled = false;
    const lc1 = createVmLifecycle({
      vm: vm1,
      beforeStop: () => {
        beforeStopCalled = true;
        beforeStopSawRunning = env1.isRunning();
      },
    });
    await waitFor(() => !!lc1.status().version);

    // 暂停在 cancel 收尾时的 --terminate，让 drainingStart 挂起
    const wslConfPause1 = env1.pauseOn((_f, args) => args.includes('/etc/wsl.conf'));
    const termPause1 = env1.pauseOn((_f, args) => args[0] === '--terminate');
    const acq1 = lc1.acquire({ kind: 'session', id: 's1' }, { start: true });
    await wslConfPause1.hit;

    const stopP1 = lc1.stop();
    wslConfPause1.release();
    await termPause1.hit;
    await new Promise(r => setTimeout(r, 15));
    // drainingStart 尚未收尾（正卡在 cancel cleanup 的 --terminate），beforeStop 绝不能提前触发
    expect(beforeStopCalled).toBe(false);

    termPause1.release();
    await expect(acq1).rejects.toMatchObject({ code: 'CANCELLED' });
    await stopP1;
    expect(beforeStopCalled).toBe(true);
    expect(beforeStopSawRunning).toBe(false);

    // 2. shutdown 里的 await drainingStart：先通过 waiter abort 产生 drainingStart，再调 shutdown()，beforeShutdown 必须等它收尾
    const name2 = 'cosyee-engine-test-r3-4b2';
    const disk2 = await makeReadyDisk('cosyee-vm-r3-4b2-', name2);
    const env2 = createFakeHostEnv(disk2, name2);
    const vm2 = createVmHost({ name: name2, disk: disk2, spawn: env2.spawn, setTimeout: env2.setTimeout, clearTimeout: env2.clearTimeout }, 'win32');
    let beforeShutdownCalled = false;
    let beforeShutdownSawRunning: boolean | null = null;
    const lc2 = createVmLifecycle({
      vm: vm2,
      beforeShutdown: () => {
        beforeShutdownCalled = true;
        beforeShutdownSawRunning = env2.isRunning();
      },
    });
    await waitFor(() => !!lc2.status().version);

    const wslConfPause2 = env2.pauseOn((_f, args) => args.includes('/etc/wsl.conf'));
    const termPause2 = env2.pauseOn((_f, args) => args[0] === '--terminate');
    const ac2 = new AbortController();
    const acq2 = lc2.acquire({ kind: 'session', id: 's2' }, { start: true, signal: ac2.signal });
    const acq2Check = expect(acq2).rejects.toMatchObject({ code: 'CANCELLED' });
    await wslConfPause2.hit;

    ac2.abort();
    wslConfPause2.release();
    await termPause2.hit;

    const shutP2 = lc2.shutdown();
    await new Promise(r => setTimeout(r, 15));
    // drainingStart 尚未收尾，beforeShutdown 绝不能提前触发
    expect(beforeShutdownCalled).toBe(false);

    termPause2.release();
    await acq2Check;
    await shutP2;
    expect(beforeShutdownCalled).toBe(true);
    expect(beforeShutdownSawRunning).toBe(false);
  });

  it('返工4-反例1（不变量C）：慢 policyStore.read() 期间 start/stop/shutdown，beforeStop 只跑一次且 shutdown 不等策略读盘', async () => {
    const name = 'cosyee-engine-test-r4-slow-policy';
    const disk = await makeReadyDisk('cosyee-vm-r4-slow-policy-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    let beforeStopCount = 0;
    const neverPolicy = new Promise<{ idleMinutes: number; resident: boolean }>(() => {});
    const lc = createVmLifecycle({
      vm,
      policyStore: {
        read: () => neverPolicy,
        write: async () => {},
      },
      beforeStop: () => { beforeStopCount += 1; },
    });

    await lc.start();
    expect(env.isRunning()).toBe(true);
    await lc.stop();
    expect(beforeStopCount).toBe(1);
    expect(env.isRunning()).toBe(false);

    // shutdown 不等待永不完成的 policyStore.read()，且不重复调用 beforeStop
    await lc.shutdown();
    expect(beforeStopCount).toBe(1);
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
    expect(lc.status().state).toBe('stopped');
  });

  it('返工4-反例2（不变量D）：旧运行的保活核查未收尾时，新运行的保活退出立即触发核查且不受旧核查阻塞或干扰', async () => {
    const name = 'cosyee-engine-test-r4-runid';
    const disk = await makeReadyDisk('cosyee-vm-r4-runid-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const states: VmStatus[] = [];
    vm.onState(s => states.push(s));

    // 第一次运行
    await vm.ensure({ install: false });
    expect(env.holders).toHaveLength(1);
    const holder1 = env.holders[0]!;

    // 暂停第一次保活退出触发的 inspect（且忽略 kill，模拟旧核查未收尾）
    env.setIgnoreKill(true);
    const oldCheckPause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    holder1.emit('close', 1, null);
    await oldCheckPause.hit;
    env.setIgnoreKill(false);

    // 不放行旧核查，直接再次 ensure() 建立第二次运行（产生新 VmRun 与新保活）
    await vm.ensure({ install: false });
    expect(env.holders).toHaveLength(2);
    const holder2 = env.holders[1]!;

    // 在旧核查仍处于暂停未收尾时，模拟外部停机并关闭新保活 -> 新运行的 verifyAfterHoldExit 必须立刻执行并收敛到 stopped
    env.setRunning(false);
    const statesBefore = states.length;
    holder2.emit('close', 1, null);
    await waitFor(() => states.slice(statesBefore).some(s => s.state === 'stopped'));
    expect((await vm.status()).state).toBe('stopped');
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(env.activeHolders()).toBe(0);

    // 之后放行旧核查并推进 5 秒兜底：旧核查因不再是当前运行且版本已更新，不得排重试定时器也不得干扰状态
    oldCheckPause.release();
    env.runTimersWithMs(5_000);
    await new Promise(r => setTimeout(r, 15));
    expect(env.hasHoldRetryTimer()).toBe(false);
    expect((await vm.status()).state).toBe('stopped');

    // 再验证一次：旧核查收尾时新运行仍在 running，也不得因旧核查排重试定时器
    await vm.ensure({ install: false });
    const holder3 = env.holders[2]!;
    env.setIgnoreKill(true);
    const oldCheckPause2 = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    holder3.emit('close', 1, null);
    await oldCheckPause2.hit;
    env.setIgnoreKill(false);
    await vm.ensure({ install: false });
    oldCheckPause2.release();
    env.runTimersWithMs(5_000);
    await new Promise(r => setTimeout(r, 15));
    expect(env.hasHoldRetryTimer()).toBe(false);
    expect(env.activeHolders()).toBe(1);
    await vm.stop();
  });

  it('返工4-反例3（不变量B）：外部停机或启动经 status() 必须 publish 同步状态并维持 exec/lease 边界；缺少 engine-ready 时不留旧版本', async () => {
    const name = 'cosyee-engine-test-r4-probe-publish';
    const disk = await makeReadyDisk('cosyee-vm-r4-probe-publish-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lc = createVmLifecycle({ vm, initialPolicy: { idleMinutes: 5, resident: true } });
    await waitFor(() => !!lc.status().version);

    await lc.start();
    const vmEvents: VmStatus[] = [];
    const lcEvents: VmStatus[] = [];
    vm.onState(s => vmEvents.push(s));
    lc.onStatus(s => lcEvents.push(s));

    // 1. 外部停机后调 status()：必须 publish stopped，结束当前运行，两层状态一致，exec 和 acquire(start:false) 都拒绝
    env.setRunning(false);
    const afterExternalStop = await vm.status();
    expect(afterExternalStop.state).toBe('stopped');
    expect(vmEvents.some(s => s.state === 'stopped')).toBe(true);
    expect(lcEvents.some(s => s.state === 'stopped')).toBe(true);
    expect(lc.status().state).toBe('stopped');
    await waitFor(() => env.activeHolders() === 0);
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await expect(lc.acquire({ kind: 'account-test', id: 'q1' }, { start: false })).rejects.toMatchObject({ code: 'vm_not_running' });

    // 2. 清空 engine-ready 后再查 stopped 状态：不应沿用旧 version，应报告安装未完成
    await rm(path.join(disk, 'engine-ready'), { force: true });
    const halfInstalled = await vm.status();
    expect(halfInstalled.state).toBe('stopped');
    expect(halfInstalled.version).toBeUndefined();
    expect(halfInstalled.reason).toBe('上次安装没有完成');

    // 3. 外部启动后调 status()：publish running，但未 ensure 前 exec 和 acquire(start:false) 仍拒绝
    await writeFile(path.join(disk, 'engine-ready'), '1-node24.24.0');
    env.setRunning(true);
    const afterExternalStart = await vm.status();
    expect(afterExternalStart.state).toBe('running');
    expect(lc.status().state).toBe('running');
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await expect(lc.acquire({ kind: 'account-test', id: 'q2' }, { start: false })).rejects.toMatchObject({ code: 'vm_not_running' });

    await lc.shutdown();
    expect(env.isRunning()).toBe(false);
  });

  it('返工4-反例4：并发 status() 合并为单次 inspect，不会乱序覆盖', async () => {
    const name = 'cosyee-engine-test-r4-coalesce';
    const disk = await makeReadyDisk('cosyee-vm-r4-coalesce-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');

    const inspectPause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    const p1 = vm.status();
    const p2 = vm.status();
    const p3 = vm.status();
    await inspectPause.hit;

    const psCallsBeforeRelease = env.calls.filter(c => /powershell\.exe$/i.test(c.file)).length;
    expect(psCallsBeforeRelease).toBe(1);

    inspectPause.release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.state).toBe('stopped');
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(env.calls.filter(c => /powershell\.exe$/i.test(c.file)).length).toBe(1);
  });

  it('返工4-反例5（不变量A）：status() 探测阻塞期间调用 shutdown()，探测被取消并返回停机后状态，退出后 0 后续命令', async () => {
    const name = 'cosyee-engine-test-r4-stop-probe';
    const disk = await makeReadyDisk('cosyee-vm-r4-stop-probe-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lc = createVmLifecycle({ vm, initialPolicy: { idleMinutes: 5, resident: true } });
    await waitFor(() => !!lc.status().version);

    await lc.start();
    // 让探测子进程不立即响应 kill()，验证 shutdown() 必须等在途探测真正收尾后才返回
    env.setIgnoreKill(true);
    const probePause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    const statusP = vm.status();
    await probePause.hit;
    env.setIgnoreKill(false);

    let shutdownDone = false;
    const shutP = lc.shutdown().then(() => { shutdownDone = true; });
    await new Promise(r => setTimeout(r, 20));
    // 在途探测尚未收尾，shutdown() 不得提前返回
    expect(shutdownDone).toBe(false);

    // 触发 5 秒兜底定时器让在途探测结算，随后 shutdown() 才返回，且返回后 0 条后续命令
    expect(env.runTimersWithMs(5_000)).toBeGreaterThanOrEqual(1);
    await shutP;
    expect(shutdownDone).toBe(true);
    const callsAfterShutdown = env.calls.length;
    const statusRes = await statusP;
    expect(statusRes.state).toBe('stopped');

    probePause.release();
    await new Promise(r => setTimeout(r, 20));
    expect(env.calls.length).toBe(callsAfterShutdown);
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
    expect(lc.status().state).toBe('stopped');
  });

  it('返工4-反例6（不变量A）：子进程忽略 kill() 时，5 秒兜底定时器让 run() 结算，stop()/shutdown() 不会永久挂死', async () => {
    const name = 'cosyee-engine-test-r4-killcap';
    const disk = await makeReadyDisk('cosyee-vm-r4-killcap-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lc = createVmLifecycle({ vm, initialPolicy: { idleMinutes: 5, resident: true } });
    await waitFor(() => !!lc.status().version);

    // 启动卡在 inspect，且子进程忽略 kill()（不触发 close）
    env.setIgnoreKill(true);
    const inspectPause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    const startP = lc.start();
    await inspectPause.hit;

    const shutP = lc.shutdown();
    await waitFor(() => [...env.timers.values()].some(t => t.ms === 5_000));
    // 之后后续命令恢复正常 kill 行为
    env.setIgnoreKill(false);
    expect(env.runTimersWithMs(5_000)).toBeGreaterThanOrEqual(1);

    await expect(startP).rejects.toMatchObject({ code: 'CANCELLED' });
    await shutP;
    expect(env.isRunning()).toBe(false);
    expect(env.activeHolders()).toBe(0);
    expect(lc.status().state).toBe('stopped');
  });

  it('返工5-1：取消启动不得恢复无看护运行（故障后取消、启动中保活退出后取消、启动前外部停机后取消）', async () => {
    // 1a. 故障后再启动并取消：不得恢复空占位运行使 exec 成功，且后续 shutdown 仍能关机
    const name1 = 'cosyee-engine-test-r5-1a';
    const disk1 = await makeReadyDisk('cosyee-vm-r5-1a-', name1);
    const env1 = createFakeHostEnv(disk1, name1);
    const vm1 = createVmHost({ name: name1, disk: disk1, spawn: env1.spawn, setTimeout: env1.setTimeout, clearTimeout: env1.clearTimeout }, 'win32');
    const lc1 = createVmLifecycle({ vm: vm1, initialPolicy: { idleMinutes: 5, resident: true } });
    await waitFor(() => !!lc1.status().version);

    env1.setBadWslConf(true);
    await expect(lc1.start()).rejects.toThrow();
    expect(lc1.status().state).toBe('fault');
    expect(env1.isRunning()).toBe(true);

    const confPause1 = env1.pauseOn((_f, args) => args.includes('/etc/wsl.conf'));
    const ac1 = new AbortController();
    const p1 = vm1.ensure({ install: false, signal: ac1.signal });
    await confPause1.hit;
    ac1.abort();
    confPause1.release();
    await expect(p1).rejects.toMatchObject({ code: 'CANCELLED' });
    // 原来不是正常运行，取消后不得允许 exec
    await expect(vm1.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(env1.activeHolders()).toBe(0);
    await lc1.shutdown();
    expect(env1.isRunning()).toBe(false);

    // 1b. 正常运行中再 ensure，期间保活退出后取消：恢复原运行后必须立刻补查（有保活/定时器/在途核查之一）
    const name2 = 'cosyee-engine-test-r5-1b';
    const disk2 = await makeReadyDisk('cosyee-vm-r5-1b-', name2);
    const env2 = createFakeHostEnv(disk2, name2);
    const vm2 = createVmHost({ name: name2, disk: disk2, spawn: env2.spawn, setTimeout: env2.setTimeout, clearTimeout: env2.clearTimeout }, 'win32');
    const lc2 = createVmLifecycle({ vm: vm2, initialPolicy: { idleMinutes: 5, resident: true } });
    await waitFor(() => !!lc2.status().version);
    await lc2.start();
    expect(env2.activeHolders()).toBe(1);

    const confPause2 = env2.pauseOn((_f, args) => args.includes('/etc/wsl.conf'));
    const ac2 = new AbortController();
    const p2 = vm2.ensure({ install: false, signal: ac2.signal });
    await confPause2.hit;
    // 启动期间原保活退出
    env2.holders[0]!.emit('close', 1, null);
    ac2.abort();
    confPause2.release();
    await expect(p2).rejects.toMatchObject({ code: 'CANCELLED' });
    // 取消恢复原运行后，必须立刻补查并排上重试定时器（不得处于无保活无定时器的裸奔状态）
    await waitFor(() => env2.hasHoldRetryTimer() || env2.activeHolders() > 0);
    await lc2.shutdown();
    expect(env2.isRunning()).toBe(false);

    // 1c. 原运行有重试定时器，外部停机后再 ensure 在启动前取消：必须结束原运行（清定时器）且发布 stopped
    const name3 = 'cosyee-engine-test-r5-1c';
    const disk3 = await makeReadyDisk('cosyee-vm-r5-1c-', name3);
    const env3 = createFakeHostEnv(disk3, name3);
    const vm3 = createVmHost({ name: name3, disk: disk3, spawn: env3.spawn, setTimeout: env3.setTimeout, clearTimeout: env3.clearTimeout }, 'win32');
    const lc3 = createVmLifecycle({ vm: vm3, initialPolicy: { idleMinutes: 5, resident: true } });
    await waitFor(() => !!lc3.status().version);
    await lc3.start();
    env3.holders[0]!.emit('close', 1, null);
    await waitFor(() => env3.hasHoldRetryTimer());

    env3.setRunning(false);
    // 暂停在 --list 之后、startedByUs 之前取消
    const listPause3 = env3.pauseOn((_f, args) => args[0] === '--list' && args.includes('--running'));
    const ac3 = new AbortController();
    const p3 = vm3.ensure({ install: false, signal: ac3.signal });
    await listPause3.hit;
    // 放行 --list 让 inspect 返回 'stopped'，随后立刻取消
    listPause3.release();
    // 暂停在下一次不会发生的 /etc/wsl.conf 之前：在微任务中取消
    await new Promise(r => setImmediate(r));
    ac3.abort();
    await expect(p3).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(lc3.status().state).toBe('stopped');
    expect(env3.hasHoldRetryTimer()).toBe(false);
    await expect(vm3.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await lc3.shutdown();
  });

  it('返工5-2：旧 status() 探测晚返回不得盖掉已发布的新状态', async () => {
    const name = 'cosyee-engine-test-r5-2';
    const disk = await makeReadyDisk('cosyee-vm-r5-2-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lc = createVmLifecycle({ vm, initialPolicy: { idleMinutes: 5, resident: true } });
    await waitFor(() => !!lc.status().version);
    await lc.start();

    // 让 status() 卡在 --list（此时虚拟机仍在运行）
    const listPause = env.pauseOn((_f, args) => args[0] === '--list' && args.includes('--running'));
    const oldStatusP = vm.status();
    await listPause.hit;

    // 期间外部停机 + 保活退出 -> 发布 stopped（版本号递增）
    env.setRunning(false);
    env.holders[0]!.emit('close', 1, null);
    await waitFor(() => lc.status().state === 'stopped');

    // 放行旧 --list（返回 running 的过时结果）：不得把 stopped 盖回 running
    listPause.release();
    const oldRes = await oldStatusP;
    expect(oldRes.state).toBe('stopped');
    expect(lc.status().state).toBe('stopped');
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await lc.shutdown();
  });

  it('返工5-3：生命周期停机不管由谁启动都关掉（认领后失败再退出、构造后立即停机再退出、构造后立即启动再退出；确认未运行不发命令）', async () => {
    // 3a. 认领后初始化失败再退出 -> 必须关掉
    const name1 = 'cosyee-engine-test-r5-3a';
    const disk1 = await makeReadyDisk('cosyee-vm-r5-3a-', name1);
    const env1 = createFakeHostEnv(disk1, name1);
    env1.setRunning(true);
    const vm1 = createVmHost({ name: name1, disk: disk1, spawn: env1.spawn, setTimeout: env1.setTimeout, clearTimeout: env1.clearTimeout }, 'win32');
    const lc1 = createVmLifecycle({ vm: vm1 });
    await waitFor(() => lc1.status().state === 'running');
    env1.setBadWslConf(true);
    await expect(lc1.start()).rejects.toThrow();
    await lc1.shutdown();
    expect(env1.isRunning()).toBe(false);

    // 3b. 构造后立即手动停机再退出 -> 必须关掉
    const name2 = 'cosyee-engine-test-r5-3b';
    const disk2 = await makeReadyDisk('cosyee-vm-r5-3b-', name2);
    const env2 = createFakeHostEnv(disk2, name2);
    env2.setRunning(true);
    const vm2 = createVmHost({ name: name2, disk: disk2, spawn: env2.spawn, setTimeout: env2.setTimeout, clearTimeout: env2.clearTimeout }, 'win32');
    const lc2 = createVmLifecycle({ vm: vm2 });
    await lc2.stop();
    await lc2.shutdown();
    expect(env2.isRunning()).toBe(false);

    // 3c. 构造后立即启动再退出 -> 必须关掉
    const name3 = 'cosyee-engine-test-r5-3c';
    const disk3 = await makeReadyDisk('cosyee-vm-r5-3c-', name3);
    const env3 = createFakeHostEnv(disk3, name3);
    env3.setRunning(true);
    const vm3 = createVmHost({ name: name3, disk: disk3, spawn: env3.spawn, setTimeout: env3.setTimeout, clearTimeout: env3.clearTimeout }, 'win32');
    const lc3 = createVmLifecycle({ vm: vm3 });
    const startP3 = lc3.start().catch(() => {});
    await lc3.shutdown();
    await startP3;
    expect(env3.isRunning()).toBe(false);

    // 3d. 探测已完成且确认没在运行、未启动过 -> 退出不发任何命令
    const name4 = 'cosyee-engine-test-r5-3d';
    const disk4 = await makeReadyDisk('cosyee-vm-r5-3d-', name4);
    const env4 = createFakeHostEnv(disk4, name4);
    const vm4 = createVmHost({ name: name4, disk: disk4, spawn: env4.spawn, setTimeout: env4.setTimeout, clearTimeout: env4.clearTimeout }, 'win32');
    const lc4 = createVmLifecycle({ vm: vm4 });
    await waitFor(() => !!lc4.status().version);
    const callsBefore = env4.calls.length;
    await lc4.shutdown();
    expect(env4.calls.length).toBe(callsBefore);
  });

  it('返工5-4：VmHost 必有 drain() 方法，自定义宿主在 shutdown() 时直接调用 vm.drain()', async () => {
    const name = 'cosyee-engine-test-r5-4';
    const disk = await makeReadyDisk('cosyee-vm-r5-4-', name);
    const env = createFakeHostEnv(disk, name);
    const realVm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    expect(typeof realVm.drain).toBe('function');

    let drainCalls = 0;
    const customVm = {
      paths: realVm.paths,
      status: async () => ({ kind: 'wsl2' as const, state: 'stopped' as const }),
      ensure: async () => {},
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: () => { throw new Error('unused'); },
      stop: async () => {},
      drain: async () => { drainCalls += 1; },
      onState: () => () => {},
    };
    const lc = createVmLifecycle({ vm: customVm });
    await new Promise(r => setImmediate(r));
    await lc.shutdown();
    expect(drainCalls).toBe(1);
  });

  it('返工5-5：run() 结算后忽略迟到的输出、错误、取消和超时，不再新建定时器或再次 kill', async () => {
    const name = 'cosyee-engine-test-r5-5';
    const disk = await makeReadyDisk('cosyee-vm-r5-5-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    const lc = createVmLifecycle({ vm, initialPolicy: { idleMinutes: 5, resident: true } });
    await waitFor(() => !!lc.status().version);
    await lc.start();

    env.setIgnoreKill(true);
    const probePause = env.pauseOn((file, args) => /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true);
    const statusP = vm.status();
    await probePause.hit;
    const child = env.lastChild()!;
    env.setIgnoreKill(false);

    const shutP = lc.shutdown();
    await waitFor(() => [...env.timers.values()].some(t => t.ms === 5_000));
    env.runTimersWithMs(5_000);
    await shutP;
    await statusP;

    expect(env.timers.size).toBe(0);
    let extraKills = 0;
    const origKill = child.kill;
    child.kill = () => { extraKills += 1; return origKill(); };

    // 结算后再收到迟到 error 与超限 stdout data：不得再次 kill，也不得新建 5 秒定时器
    child.emit('error', new Error('late error'));
    child.stdout.emit('data', Buffer.alloc(8 * 1024 * 1024 + 1));
    probePause.release();
    await new Promise(r => setTimeout(r, 15));

    expect(extraKills).toBe(0);
    expect(env.timers.size).toBe(0);
  });

  const isRegistryProbe = (file: string, args: readonly string[]) =>
    /powershell\.exe$/i.test(file) && args.at(-1)?.includes('CurrentVersion\\Lxss') === true;

  it('返工6-1：停机等在途启动收尾期间不再接新命令（此时保活可能已退出且没有看护）', async () => {
    const name = 'cosyee-engine-test-r6-1';
    const disk = await makeReadyDisk('cosyee-vm-r6-1-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    await vm.ensure({ install: false });
    expect((await vm.exec(['true'])).code).toBe(0);

    env.setIgnoreKill(true);
    const boot = env.pauseOn(isRegistryProbe);
    const again = vm.ensure({ install: false }).catch(e => e.code);
    await boot.hit;
    env.setIgnoreKill(false);
    const stopped = vm.stop();
    env.holders[0]!.emit('close', 1, null);
    const callsBefore = env.calls.length;
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(() => vm.spawn(['true'])).toThrowError(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
    expect(env.calls.length).toBe(callsBefore);

    env.runTimersWithMs(5_000);
    await stopped;
    expect(await again).toBe('CANCELLED');
    expect(env.isRunning()).toBe(false);
    boot.release();
  });

  it('返工6-2：drain() 等待期间和之后的 status()、ensure()、exec() 都不再发命令', async () => {
    const name = 'cosyee-engine-test-r6-2';
    const disk = await makeReadyDisk('cosyee-vm-r6-2-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    env.setIgnoreKill(true);
    const probe = env.pauseOn(isRegistryProbe);
    const first = vm.status();
    await probe.hit;
    env.setIgnoreKill(false);

    let drained = false;
    const drain = vm.drain().then(() => { drained = true; });
    const callsBefore = env.calls.length;
    await vm.status();
    await expect(vm.ensure({ install: false })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(drained).toBe(false);
    env.runTimersWithMs(5_000);
    await drain;
    await first;
    await vm.status();
    await expect(vm.ensure()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await expect(vm.exec(['true'])).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    probe.release();
    await new Promise(r => setTimeout(r, 15));
    expect(env.calls.length).toBe(callsBefore);
    expect(env.timers.size).toBe(0);
  });

  it('返工7：drain() 等已经开始的停机做完，返回后不再发命令', async () => {
    const name = 'cosyee-engine-test-r7';
    const disk = await makeReadyDisk('cosyee-vm-r7-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    await vm.ensure({ install: false });
    const paused = env.pauseOn(isRegistryProbe);
    const stop = vm.stop();
    await paused.hit;
    let drained = false;
    const drain = vm.drain().then(() => { drained = true; });
    await new Promise(r => setTimeout(r, 15));
    expect(drained).toBe(false);
    paused.release();
    await drain;
    const callsAfter = env.calls.length;
    await stop;
    await new Promise(r => setTimeout(r, 15));
    expect(env.calls.length).toBe(callsAfter);
    expect(env.calls.at(-1)?.args).toContain('--terminate');
    expect(env.timers.size).toBe(0);
  });

  it('返工6-3：drain() 会取消在途的保活核查和在途启动，不只是干等', async () => {
    for (const kind of ['check', 'boot'] as const) {
      const name = `cosyee-engine-test-r6-3-${kind}`;
      const disk = await makeReadyDisk(`cosyee-vm-r6-3-${kind}-`, name);
      const env = createFakeHostEnv(disk, name);
      const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
      if (kind === 'check') await vm.ensure({ install: false });
      const paused = env.pauseOn(isRegistryProbe);
      const boot = kind === 'boot' ? vm.ensure({ install: false }).catch(e => e.code) : undefined;
      if (kind === 'check') env.holders[0]!.emit('close', 1, null);
      await paused.hit;
      const child = env.lastChild()!;
      await vm.drain();
      expect(child.killed).toBe(true);
      if (boot) expect(await boot).toBe('CANCELLED');
      expect(env.activeHolders()).toBe(0);
      expect(env.timers.size).toBe(0);
      paused.release();
    }
  });

  it('返工6-4：保活核查期间已发布新状态时，晚到的“已停止”结果作废并重新核查', async () => {
    const name = 'cosyee-engine-test-r6-4';
    const disk = await makeReadyDisk('cosyee-vm-r6-4-', name);
    const env = createFakeHostEnv(disk, name);
    const vm = createVmHost({ name, disk, spawn: env.spawn, setTimeout: env.setTimeout, clearTimeout: env.clearTimeout }, 'win32');
    await vm.ensure({ install: false });

    // 核查读到“没在运行”的快照后停住；随后虚拟机恢复运行，status() 发布了更新的状态
    env.setRunning(false);
    const list = env.pauseOn((_file, args) => args[0] === '--list');
    env.holders[0]!.emit('close', 1, null);
    await list.hit;
    env.setRunning(true);
    const events: string[] = [];
    vm.onState(s => events.push(s.state));
    await vm.status();
    expect(events).toEqual(['running']);

    list.release();
    await waitFor(() => env.hasHoldRetryTimer());
    expect(events).toEqual(['running']);
    expect((await vm.exec(['true'])).code).toBe(0);
    await vm.stop();
  });
});
