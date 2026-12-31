import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { assets, ensureAsset } from './assets.ts';
import { prepareImage, wslConf } from './image.ts';
export { wslConf } from './image.ts';
import { uptime } from 'node:os';
import { join, resolve } from 'node:path';
import { EngineFault, fault, type DriverProcess, type VmHost, type VmStatus } from '../engine/contract.ts';
import { drvfs } from './paths.ts';
import { buildMacVm } from './macVm.ts';

export { ensureBrowserRuntime } from './browserRuntime.ts';

type Options = NonNullable<Parameters<VmHost['exec']>[1]>;
export interface WslOptions {
  name: string;
  disk: string;
  /** 临时实例不允许申请管理员权限或改变 Windows 功能。 */
  forbidComponentInstall?: boolean;
  /** 可选本地覆盖，仍校验固定摘要。 */
  rootfs?: string;
  node?: string;
  /** 可选注入进程执行器（测试用，默认使用 node:child_process.spawn） */
  spawn?: typeof spawn;
  /** 可选注入定时器（测试用，默认使用全局定时器） */
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}
export const ubuntuDigest = assets.rootfs.sha256;
export const nodeDigest = assets.node.sha256;
const version = '1-node24.24.0';
const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const wsl = join(system, 'wsl.exe');
const powershell = join(system, 'WindowsPowerShell/v1.0/powershell.exe');
const failure = (message: string) => fault('ENGINE_UNAVAILABLE', message);

const manual = '也可以在那台电脑上用管理员身份打开终端，运行 wsl --install --no-distribution';
/** 1223 是用户在 Windows 管理员确认窗口点了“否”。用 Process 而不是 Start-Process，后者会丢掉原始错误码。 */
const installComponent = `$cosyInfo = New-Object Diagnostics.ProcessStartInfo '${wsl}', '--install --no-distribution'
$cosyInfo.Verb = 'runas'; $cosyInfo.UseShellExecute = $true
try { $cosyRun = [Diagnostics.Process]::Start($cosyInfo); $cosyRun.WaitForExit(); exit $cosyRun.ExitCode }
catch {
  $cosyError = $_.Exception
  while ($cosyError.InnerException) { $cosyError = $cosyError.InnerException }
  if ($cosyError.NativeErrorCode -eq 1223) { exit 1223 }
  exit 1
}`;
/** WSL 能启动，但 Windows 的虚拟机平台没开、还没重启生效，或者 BIOS 关了虚拟化。 */
const noHypervisor = /HYPERV_NOT_INSTALLED|HCS_E_SERVICE_NOT_AVAILABLE|WSL_E_VIRTUAL_MACHINE_PLATFORM_REQUIRED|WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|0x80370102|0x80370114|0x8007019e/i;

const checkKernel = `mihomo -v | grep -Fq 'v1.19.35 '`;
const installKernel = `
tmp=$(mktemp /usr/local/bin/.mihomo.XXXXXXXX)
trap 'rm -f -- "$tmp"' EXIT
gzip -dc > "$tmp"
chmod 755 "$tmp"
"$tmp" -v | grep -Fq 'v1.19.35 '
mv -fT "$tmp" /usr/local/bin/mihomo
`;

const provision = `
export DEBIAN_FRONTEND=noninteractive
dpkg --configure -a
apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 update -qq
apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 install -y --no-install-recommends bubblewrap iproute2 nftables python3 python3-seccomp ripgrep git curl ca-certificates xz-utils
apt-get clean
mkdir -p /opt/engine /run/engine
`;

const needsRestart: VmStatus = {
  kind: 'wsl2', state: 'missing', needs: 'restart', reason: 'WSL 组件已安装，需要重启电脑，重启后回到这里继续',
};
class RestartNeeded extends EngineFault {
  constructor() { super(failure(needsRestart.reason!).error); }
}
class NoHypervisor extends EngineFault {
  constructor() { super(failure('电脑没有开启虚拟化，请在 BIOS 中开启后重试').error); }
}
export class InstallRequired extends EngineFault {
  constructor(message: string) {
    super(fault('ENGINE_UNAVAILABLE', message, { detail: { installRequired: true } }).error);
  }
}

export function isInstallRequiredError(err: unknown): boolean {
  return err instanceof InstallRequired
    || (err instanceof EngineFault && err.error.detail?.installRequired === true);
}

interface PendingBoot {
  install: boolean;
  controller: AbortController;
  waiters: Set<symbol>;
  cancelReason: 'waiters' | 'stop' | null;
  promise: Promise<void>;
}

interface VmRun {
  holder?: ChildProcess;
  holdRetryTimer?: ReturnType<typeof setTimeout>;
  holdRetries: number;
  holdStartedAt: number;
  checkController?: AbortController;
  checkOp?: Promise<void>;
}

interface ActiveProbe {
  controller: AbortController;
  promise: Promise<VmStatus | null>;
}

const noopError = () => {};

function sameVmStatus(a: VmStatus, b: VmStatus): boolean {
  return (
    a.kind === b.kind &&
    a.state === b.state &&
    a.reason === b.reason &&
    a.version === b.version &&
    a.diskBytes === b.diskBytes &&
    a.memoryBytes === b.memoryBytes &&
    a.progress === b.progress &&
    a.needs === b.needs
  );
}

export function createVmHost(options: WslOptions, platform = process.platform): VmHost {
  return buildHost(options, platform).host;
}

export async function unregisterVm(options: WslOptions, platform = process.platform): Promise<void> {
  await buildHost(options, platform).unregister();
}

function buildHost(options: WslOptions, platform: NodeJS.Platform) {
  if (!/^cosyee-engine-(?:v2|vm-[a-f0-9]{32}|test-[a-z0-9-]{1,48})$/.test(options.name))
    throw fault('INVALID_ARGUMENT', '仅允许专用引擎发行版');
  if (platform === 'darwin') return buildMacVm(options);
  const { name, disk } = options;
  const spawnFn = options.spawn ?? spawn;
  const setTimer = options.setTimeout ?? setTimeout;
  const clearTimer = options.clearTimeout ?? clearTimeout;
  // WSLENV 可在 Linux 进程启动前注入变量，WSL 自身也可能注入系统代理。两层分别清理。
  const launcherEnv: NodeJS.ProcessEnv = { PATH: system };
  for (const key of ['SystemRoot', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'ProgramData', 'ProgramFiles']) {
    if (process.env[key]) launcherEnv[key] = process.env[key];
  }
  const argv = ['-d', name, '--cd', '/', '-u', 'root', '--exec', '/usr/bin/env', '-i',
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'LANG=C.UTF-8'];
  const marker = join(disk, 'engine-owner');
  /** 完整装好后写入版本，服务重启后据此区分“已停止”和“装到一半”。 */
  const readyFile = join(disk, 'engine-ready');
  /** 装好 WSL 组件但要重启时写入当时的时间，导入成功后删除。 */
  const restartFile = join(disk, 'wsl-restart');
  const listeners = new Set<(s: VmStatus) => void>();
  let current: VmStatus = platform === 'win32' ? { kind: 'wsl2', state: 'missing' } : {
    kind: 'none', state: 'unsupported', reason: '当前平台不支持引擎虚拟机',
  };
  let pending: PendingBoot | undefined;
  let stoppingOp: Promise<void> | undefined;
  let stopEpoch = 0;
  let stopping = false;
  /** 服务退出收尾后置真：不再探测、启动或执行命令，只有显式 stop() 还能停机 */
  let closed = false;
  let component: Promise<boolean> | undefined;
  let currentRun: VmRun | undefined;
  /** 每次 publish() 递增，旧状态探测或旧保活核查不得覆盖之后已发布的状态 */
  let publishVersion = 0;
  let activeProbe: ActiveProbe | undefined;
  const settlingChecks = new Set<Promise<void>>();
  const settlingProbes = new Set<Promise<VmStatus | null>>();

  const createRun = (): VmRun => ({ holdRetries: 0, holdStartedAt: 0 });

  // WSL 的 list/terminate 输出是 UTF-16，--exec 原样透传字节。
  async function run(file: string, args: readonly string[], o: Options = {}) {
    const child = spawnFn(file, args, { windowsHide: true, stdio: 'pipe', env: launcherEnv });
    const out: Buffer[] = [], err: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let problem: EngineFault | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceReject: ((err: EngineFault) => void) | undefined;
    const triggerKill = (reason: EngineFault) => {
      if (settled) return;
      if (!problem) problem = reason;
      child.kill();
      if (killTimer === undefined) {
        killTimer = setTimer(() => {
          killTimer = undefined;
          if (settled) return;
          settled = true;
          forceReject?.(problem ?? reason);
        }, 5_000);
      }
    };
    const cancel = () => {
      if (settled) return;
      triggerKill(fault('CANCELLED', '虚拟机操作已取消'));
    };
    const timeout = setTimer(() => {
      if (settled) return;
      triggerKill(fault('TIMEOUT', '虚拟机命令超时'));
    }, o.timeoutMs ?? 30_000);
    o.signal?.addEventListener('abort', cancel, { once: true });
    if (o.signal?.aborted) cancel();
    const collect = (target: Buffer[]) => (data: Buffer) => {
      if (settled) return;
      bytes += data.length;
      if (bytes <= 8 * 1024 * 1024) target.push(data);
      else { triggerKill(failure('虚拟机命令输出超限')); }
    };
    const onOut = collect(out);
    const onErr = collect(err);
    child.stdout?.on('data', onOut);
    child.stderr?.on('data', onErr);
    child.stdin?.on('error', () => {});
    child.stdin?.end(o.input);
    let onError: (() => void) | undefined;
    let onClose: ((code: number | null) => void) | undefined;
    try {
      const code = await new Promise<number>((resolve, reject) => {
        forceReject = reject;
        onError = () => {
          if (settled) return;
          settled = true;
          reject(failure('无法启动虚拟机管理程序'));
        };
        onClose = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          resolve(exitCode ?? -1);
        };
        child.once('error', onError);
        child.once('close', onClose);
      });
      if (problem) throw problem;
      return { code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
    } finally {
      settled = true;
      forceReject = undefined;
      if (killTimer !== undefined) {
        clearTimer(killTimer);
        killTimer = undefined;
      }
      clearTimer(timeout);
      o.signal?.removeEventListener('abort', cancel);
      child.stdout?.removeListener('data', onOut);
      child.stderr?.removeListener('data', onErr);
      if (onError) {
        child.removeListener('error', onError);
        child.on('error', noopError);
      }
      if (onClose) child.removeListener('close', onClose);
    }
  }

  async function checked(file: string, args: readonly string[], message: string, o?: Options, explain?: (details: string) => EngineFault | undefined) {
    const result = await run(file, args, o);
    if (result.code) {
      const details = (result.stdout + result.stderr).replaceAll('\0', '');
      const known = explain?.(details);
      if (known) throw known;
      if (/no space left|disk full|0x80070070|磁盘空间不足/i.test(details)) throw failure('磁盘空间不足，请释放空间后重试');
      throw failure(message);
    }
    return result.stdout;
  }

  const publish = (s: VmStatus) => {
    publishVersion += 1;
    current = s;
    for (const cb of [...listeners]) {
      try {
        cb({ ...s });
      } catch {
        /* 单个监听者异常不影响其他监听者和状态机 */
      }
    }
    return s;
  };

  function clearRunTimer(runObj: VmRun) {
    if (runObj.holdRetryTimer !== undefined) {
      clearTimer(runObj.holdRetryTimer);
      runObj.holdRetryTimer = undefined;
    }
  }

  function endRun(runObj: VmRun | undefined): Promise<void> {
    if (!runObj) return Promise.resolve();
    if (currentRun === runObj) currentRun = undefined;
    clearRunTimer(runObj);
    runObj.checkController?.abort();
    const oldHolder = runObj.holder;
    runObj.holder = undefined;
    oldHolder?.stdin?.end();
    return runObj.checkOp ? runObj.checkOp.catch(() => {}) : Promise.resolve();
  }

  function scheduleHoldCheck(runObj: VmRun) {
    if (currentRun !== runObj || stopping || current.state !== 'running') return;
    if (Date.now() - runObj.holdStartedAt > 10_000) {
      runObj.holdRetries = 0;
    }
    runObj.holdRetries += 1;
    const delayMs = Math.min(30_000, 500 * (2 ** Math.min(runObj.holdRetries - 1, 6)));
    clearRunTimer(runObj);
    runObj.holdRetryTimer = setTimer(() => {
      runObj.holdRetryTimer = undefined;
      if (currentRun === runObj && !stopping && current.state === 'running' && !runObj.holder) {
        void verifyAfterHoldExit(runObj, true);
      }
    }, delayMs);
  }

  function verifyAfterHoldExit(runObj: VmRun, reattachIfRunning: boolean): Promise<void> {
    if (currentRun !== runObj || runObj.checkOp || stopping || current.state !== 'running') return Promise.resolve();
    const startVersion = publishVersion;
    const ac = new AbortController();
    runObj.checkController = ac;
    let op!: Promise<void>;
    op = (async () => {
      let state: 'missing' | 'running' | 'stopped';
      try {
        state = await inspect(ac.signal);
      } catch {
        // 主动停机或已切到新一次运行，直接结束不重排
        if (currentRun !== runObj || stopping) return;
        // inspect 失败或期间有状态发布：若仍是当前运行且无保活，必须继续退避核查，绝不裸奔。
        if (current.state === 'running' && !runObj.holder) {
          scheduleHoldCheck(runObj);
        }
        return;
      }
      if (currentRun !== runObj || stopping || current.state !== 'running') return;
      if (publishVersion !== startVersion) {
        if (!runObj.holder) {
          scheduleHoldCheck(runObj);
        }
        return;
      }
      if (state !== 'running') {
        void endRun(runObj);
        publish({ kind: 'wsl2', state: 'stopped', version: current.version ?? version });
        return;
      }
      if (reattachIfRunning) {
        hold(runObj);
        return;
      }
      // 虚拟机仍在运行但保活进程退出：先退避，到点再 inspect 核实仍在运行后才重新保活，避免紧密循环或误拉起已停虚拟机。
      scheduleHoldCheck(runObj);
    })().finally(() => {
      settlingChecks.delete(op);
      if (runObj.checkController === ac) runObj.checkController = undefined;
      if (runObj.checkOp === op) runObj.checkOp = undefined;
    });
    runObj.checkOp = op;
    settlingChecks.add(op);
    return op;
  }

  function ensureGuarded(runObj: VmRun) {
    if (currentRun !== runObj || stopping || current.state !== 'running') return;
    if (runObj.holder || runObj.holdRetryTimer !== undefined) return;
    if (runObj.checkOp) {
      void runObj.checkOp.finally(() => {
        if (currentRun === runObj && !stopping && current.state === 'running'
          && !runObj.holder && runObj.holdRetryTimer === undefined && !runObj.checkOp) {
          void verifyAfterHoldExit(runObj, false);
        }
      });
      return;
    }
    void verifyAfterHoldExit(runObj, false);
  }

  /**
   * 发行版里没有进程时，WSL 约 15 秒后会自己把它关掉，所以打开期间留一个进程。
   * cat 读到输入管道关闭就退出：服务异常退出后不会一直占着虚拟机。
   * 非主动关闭时若保活进程退出，会 inspect 核实一次：明确非 running 则结束当前运行并发布 stopped；
   * inspect 抛错或仍在运行则按指数退避（上限 30 秒）再次 inspect 核实后再决定是否重建保活。
   */
  function hold(runObj: VmRun) {
    if (currentRun !== runObj || runObj.holder || stopping) return;
    clearRunTimer(runObj);
    runObj.holdStartedAt = Date.now();
    const child = spawnFn(wsl, [...argv, 'cat'], { windowsHide: true, env: launcherEnv, stdio: ['pipe', 'ignore', 'ignore'] });
    const gone = () => {
      if (runObj.holder !== child) return;
      runObj.holder = undefined;
      if (currentRun !== runObj || stopping || current.state !== 'running') return;
      void verifyAfterHoldExit(runObj, false);
    };
    child.once('error', gone);
    child.once('close', gone);
    child.stdin?.on('error', () => {});
    child.unref?.();
    runObj.holder = child;
  }

  function reconcileProbedStatus(probed: VmStatus) {
    if (pending || stopping || current.state === 'fault') return;
    if (probed.state !== 'running' && currentRun) {
      void endRun(currentRun);
    }
    if (!sameVmStatus(current, probed)) {
      publish(probed);
    }
  }

  async function inspect(signal?: AbortSignal) {
    if (signal?.aborted) throw fault('CANCELLED', '虚拟机操作已取消');
    // 先查注册表中的磁盘位置，不执行可能触发默认发行版启动的探测命令。
    const query = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $cosyKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'; if (-not (Test-Path $cosyKey)) { exit 0 }; Get-ChildItem $cosyKey | Get-ItemProperty | Where-Object DistributionName -eq '${name}' | ForEach-Object { if ($_.Version -ne 2 -or !$_.BasePath) {exit 2}; $_.BasePath }; exit 0`;
    const base = (await checked(powershell,
      ['-NoProfile', '-NonInteractive', '-Command', query], '无法核实发行版位置', { signal })).trim();
    if (signal?.aborted) throw fault('CANCELLED', '虚拟机操作已取消');
    if (!base) return 'missing';
    if (resolve(base.replace(/^\\\\\?\\/, '')).toLowerCase() !== resolve(disk).toLowerCase()
      || (await readFile(marker, 'utf8').catch(() => '')) !== name) throw failure('同名发行版不属于当前引擎，已拒绝操作');
    if (signal?.aborted) throw fault('CANCELLED', '虚拟机操作已取消');
    const list = await checked(wsl, ['--list', '--running', '--quiet'], '无法读取 WSL 状态', { signal });
    if (signal?.aborted) throw fault('CANCELLED', '虚拟机操作已取消');
    return list.replaceAll('\0', '').split(/\s+/).includes(name) ? 'running' : 'stopped';
  }

  /**
   * 只在没有发行版时查，结果留到下次安装；wsl.exe 不存在也算没有组件。
   * 有的系统没装组件时会停在“按任意键安装”，所以查看状态只等 8 秒。
   */
  function hasComponent(installing = false, signal?: AbortSignal) {
    if (installing) component = undefined;
    if (component) return component;
    const probe = run(wsl, ['--status'], { timeoutMs: installing ? 30_000 : 8_000, signal }).then(
      r => r.code === 0,
      err => {
        if (signal?.aborted) {
          if (component === probe) component = undefined;
          throw err;
        }
        return false;
      },
    );
    component = probe;
    return probe;
  }

  /** none：没装过组件；pending：装过，还没重启；done：装过，也重启过了。 */
  async function restart(): Promise<'none' | 'pending' | 'done'> {
    const text = await readFile(restartFile, 'utf8').catch(() => '');
    if (!text) return 'none';
    return Number(text) > Date.now() - uptime() * 1000 ? 'pending' : 'done';
  }

  async function missing(signal?: AbortSignal): Promise<VmStatus> {
    if (await restart() === 'pending') return needsRestart;
    if (await hasComponent(false, signal)) return { kind: 'wsl2', state: 'missing' };
    return { kind: 'wsl2', state: 'missing', needs: 'wsl', reason: '需要先安装 Windows 的 WSL 组件' };
  }

  async function boot(signal?: AbortSignal, install = true) {
    if (current.state === 'unsupported') throw fault('UNSUPPORTED', current.reason!);
    const staleProbe = activeProbe;
    activeProbe = undefined;
    staleProbe?.controller.abort();
    let publishedInBoot = false;
    const step = (state: 'installing' | 'starting', progress: number, reason: string) => {
      publishedInBoot = true;
      return publish({ kind: 'wsl2', state, progress, reason });
    };
    // 下载占总进度中从 start 起的 span 一段。
    function download(spec: typeof assets.node, start: number, span: number, override?: string) {
      const show = (ratio: number) => step('installing', start + span * ratio, `${spec.label} 下载中`);
      show(0);
      return ensureAsset(disk, spec, override, signal, show);
    }
    let installedNow = false;
    async function addComponent() {
      if (options.forbidComponentInstall) throw failure('测试实例要求已启用 WSL2 和虚拟机平台，禁止修改系统组件');
      step('installing', 0, '正在安装 WSL 组件，请在运行 Cosyee 的电脑上确认管理员权限');
      const { code } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', installComponent],
        { signal, timeoutMs: 20 * 60_000 });
      if (code === 1223) throw failure('已取消管理员确认，WSL 组件没有安装');
      installedNow = true;
      return code;
    }
    async function requireRestart(): Promise<never> {
      await writeFile(restartFile, String(Date.now()));
      throw new RestartNeeded();
    }
    /** 退出码在各版本 Windows 上不一致，以装完后 WSL 是否真的可用为准。 */
    async function prepareComponent() {
      const before = await restart();
      if (before === 'pending') throw new RestartNeeded();
      if (await hasComponent(true)) return;
      const code = await addComponent();
      if (await hasComponent(true)) return;
      if (code && code !== 3010) throw failure('WSL 组件没有装上。' + manual);
      if (before === 'done') throw failure('重启后 WSL 组件仍不可用。' + manual + '，查看具体原因');
      await requireRestart();
    }
    async function binary(key: 'node' | 'mihomo', progress: number) {
      const spec = assets[key];
      const path = await download(spec, progress, .05, key === 'node' ? options.node : undefined);
      const data = await readFile(path, { signal });
      if (createHash('sha256').update(data).digest('hex') !== spec.sha256) throw failure(`${spec.label} 安装包校验失败`);
      step('installing', key === 'node' ? .8 : .95, '初始化中');
      return data;
    }
    const prevStatus: VmStatus = { ...current };
    const prevRun = currentRun;
    let before: 'missing' | 'running' | 'stopped' | undefined;
    let startedByUs = false;
    const checkCancelled = () => {
      if (signal?.aborted) throw fault('CANCELLED', '虚拟机操作已取消');
    };
    try {
      checkCancelled();
      before = await inspect(signal);
      checkCancelled();
      if (!install) {
        if (before === 'missing') {
          throw new InstallRequired('虚拟机尚未安装，请先手动安装虚拟机');
        }
        const readyMark = await readFile(readyFile, 'utf8').catch(() => '');
        checkCancelled();
        if (!readyMark) {
          throw new InstallRequired('虚拟机安装未完成，请先手动完成安装');
        }
      }
      if (before === 'missing') {
        await mkdir(disk, { recursive: true });
        checkCancelled();
        const prior = await readFile(marker, 'utf8').catch(e => {
          if (e.code === 'ENOENT') return null;
          throw e;
        });
        checkCancelled();
        if (prior !== null && prior !== name) throw failure('同名发行版不属于当前引擎，已拒绝操作');
        if (await stat(join(disk, 'ext4.vhdx')).catch(e => {
          if (e.code !== 'ENOENT') throw e;
        })) throw failure('发现未注册的虚拟磁盘，请先核实归属、备份并移走 ext4.vhdx 后重试');
        checkCancelled();
        if (prior === null) await writeFile(marker, name, { flag: 'wx' });
        checkCancelled();
        await prepareComponent();
        checkCancelled();
        const rootfs = await download(assets.rootfs, 0, .25, options.rootfs);
        checkCancelled();
        step('installing', .25, '导入中');
        const image = join(disk, `import-${randomUUID()}.tar`);
        try {
          await prepareImage(rootfs, image, signal);
          checkCancelled();
          await checked(wsl, ['--import', name, disk, image, '--version', '2'],
            '导入专用发行版失败，请检查 WSL2 是否可用及磁盘剩余空间后重试', { signal, timeoutMs: 300_000 }, details => {
              if (noHypervisor.test(details)) return new NoHypervisor();
            }).catch(async cause => {
            if (!(cause instanceof NoHypervisor) || await restart() === 'done') throw cause;
            const code = installedNow ? 0 : await addComponent();
            if (code && code !== 3010) throw failure('Windows 的虚拟机平台没有开启。' + manual);
            await requireRestart();
          });
          checkCancelled();
          if (await inspect(signal) === 'missing') throw failure('专用发行版未注册');
          checkCancelled();
          await rm(restartFile, { force: true });
        } finally {
          // 取消时 WSL 可能仍在关闭文件；不要让临时文件清理覆盖原始错误。
          await rm(image, { force: true }).catch(() => {});
        }
      }
      checkCancelled();
      if (before !== 'running') startedByUs = true;
      step('starting', .5, '初始化中');
      checkCancelled();
      const config = await checked(wsl, [...argv, 'cat', '/etc/wsl.conf'], '无法读取隔离配置，发行版可能导入不完整，请检查 WSL2 和磁盘后重试', { signal });
      checkCancelled();
      if (config !== wslConf) throw failure('发行版挂载或互操作配置不符合要求');
      const installed = await run(wsl, [...argv, 'cat', '/opt/engine/version'], { signal });
      checkCancelled();
      if (installed.stdout.trim() !== version) {
        step('installing', .6, '初始化中');
        checkCancelled();
        await checked(wsl, [...argv, '/bin/bash', '-ec', provision], '虚拟机基础组件安装失败，请检查 Ubuntu 软件源连接和磁盘空间后重试', { signal, timeoutMs: 360_000 });
        checkCancelled();
        const node = await binary('node', .75);
        checkCancelled();
        await checked(wsl, [...argv, '/bin/bash', '-ec', `tar -xJf - --no-same-owner --strip-components=1 -C /usr/local
test "$(node -v)" = v24.24.0
echo ${version} > /opt/engine/version`], '虚拟机 Node 安装失败', { input: node, signal, timeoutMs: 120_000 });
        checkCancelled();
      }
      if ((await run(wsl, [...argv, '/bin/bash', '-ec', checkKernel], { signal })).code) {
        checkCancelled();
        const input = await binary('mihomo', .9);
        checkCancelled();
        await checked(wsl, [...argv, '/bin/bash', '-ec', installKernel], '虚拟机 mihomo 安装失败', { input, signal, timeoutMs: 120_000 });
      }
      checkCancelled();
      await checked(wsl, [...argv, 'install', '-d', '-m', '711', '/run/engine'], '虚拟机初始化失败', { signal });
      checkCancelled();
      await writeFile(readyFile, version);
      checkCancelled();
      const nextRun = createRun();
      if (currentRun) void endRun(currentRun);
      currentRun = nextRun;
      hold(nextRun);
      publish({ kind: 'wsl2', state: 'running', version, progress: 1 });
    } catch (cause) {
      if (cause instanceof InstallRequired) {
        throw cause;
      }
      if (cause instanceof RestartNeeded) {
        publish(needsRestart);
        throw cause;
      }
      const isCancelled = Boolean(signal?.aborted) || (cause instanceof EngineFault && cause.code === 'CANCELLED');
      if (isCancelled) {
        const cancelErr = fault('CANCELLED', '虚拟机操作已取消');
        if (startedByUs) {
          void endRun(currentRun);
          try {
            if ((await inspect()) === 'running') {
              await checked(wsl, ['--terminate', name], '取消启动后关闭专用发行版失败');
            }
            const readyVer = prevStatus.version ?? ((await readFile(readyFile, 'utf8').catch(() => '')) || version);
            publish({ kind: 'wsl2', state: 'stopped', version: readyVer });
          } catch (cleanupErr) {
            // 收尾关闭失败：不保留可执行句柄，发布故障，之后 stop() 会重新核实并停机
            const reason = cleanupErr instanceof EngineFault ? cleanupErr.message : '取消启动后关闭专用发行版失败';
            publish({ kind: 'wsl2', state: 'fault', reason });
          }
        } else {
          const hadHealthyRun = Boolean(prevRun && prevStatus.state === 'running');
          if (before === 'running') {
            const readyVer = prevStatus.version ?? ((await readFile(readyFile, 'utf8').catch(() => '')) || version);
            if (hadHealthyRun && prevRun) {
              currentRun = prevRun;
              publish({ kind: 'wsl2', state: 'running', version: readyVer });
              ensureGuarded(prevRun);
            } else {
              void endRun(currentRun);
              publish({ kind: 'wsl2', state: 'running', version: readyVer });
            }
          } else if (before === 'stopped') {
            void endRun(currentRun);
            const readyVer = prevStatus.version ?? ((await readFile(readyFile, 'utf8').catch(() => '')) || version);
            publish({ kind: 'wsl2', state: 'stopped', version: readyVer });
          } else if (publishedInBoot) {
            if (hadHealthyRun && prevRun) {
              currentRun = prevRun;
              publish(prevStatus);
              ensureGuarded(prevRun);
            } else {
              void endRun(currentRun);
              publish(prevStatus);
            }
          }
        }
        throw cancelErr;
      }
      if (startedByUs || prevRun) void endRun(currentRun);
      const code = (cause as NodeJS.ErrnoException)?.code;
      const err = cause instanceof EngineFault ? cause
        : code === 'ENOSPC' ? failure('磁盘空间不足，请释放空间后重试')
        : failure('无法准备专用虚拟机，请检查磁盘空间、目录权限和安装包后重试');
      publish({ kind: 'wsl2', state: 'fault', reason: err.message });
      throw err;
    }
  }
  function ready() {
    if (current.state === 'unsupported') throw fault('UNSUPPORTED', current.reason!);
    if (stopping || closed) throw failure('虚拟机正在关闭');
    if (!currentRun || current.state !== 'running') throw failure('请先启动专用虚拟机');
  }
  const host: VmHost = {
    paths: drvfs,
    knownStatus() {
      if (platform === 'win32' && [marker, readyFile, restartFile, join(disk, 'ext4.vhdx')].some(f => existsSync(f))) return null;
      return { ...current };
    },
    async status() {
      if (platform !== 'win32' || closed || pending || current.state === 'fault') return { ...current };
      if (stoppingOp) {
        await stoppingOp.catch(() => {});
        return { ...current };
      }
      let probe = activeProbe;
      if (!probe) {
        const startVersion = publishVersion;
        const controller = new AbortController();
        const created: ActiveProbe = {
          controller,
          promise: Promise.resolve(null),
        };
        created.promise = (async (): Promise<VmStatus | null> => {
          try {
            const state = await inspect(controller.signal);
            if (controller.signal.aborted || publishVersion !== startVersion) return null;
            const result: VmStatus = state === 'missing'
              ? await missing(controller.signal)
              : await (async () => {
                  const diskBytes = (await stat(join(disk, 'ext4.vhdx')).catch(() => null))?.size;
                  const readyMark = await readFile(readyFile, 'utf8').catch(() => '');
                  return {
                    kind: 'wsl2',
                    state,
                    diskBytes,
                    version: readyMark || (state === 'running' ? current.version : undefined),
                    ...(!readyMark && state === 'stopped' ? { reason: '上次安装没有完成' } : {}),
                  };
                })();
            if (controller.signal.aborted || activeProbe !== created || publishVersion !== startVersion) return null;
            reconcileProbedStatus(result);
            return result;
          } catch (cause) {
            if (controller.signal.aborted || publishVersion !== startVersion) return null;
            return { kind: 'wsl2', state: 'fault', reason: cause instanceof EngineFault ? cause.message : '无法核实专用 WSL2 发行版状态' };
          } finally {
            settlingProbes.delete(created.promise);
            if (activeProbe === created) activeProbe = undefined;
          }
        })();
        settlingProbes.add(created.promise);
        activeProbe = created;
        probe = created;
      }
      const probed = await probe.promise;
      if (!probed) {
        const currentStop = stoppingOp as Promise<void> | undefined;
        if (currentStop) await currentStop.catch(() => {});
        return { ...current };
      }
      return { ...probed };
    },
    async ensure(o = {}) {
      if (o.onProgress) listeners.add(o.onProgress);
      const install = o.install ?? true;
      const entryStopEpoch = stopEpoch;
      const waitStop = (op: Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          if (o.signal?.aborted) {
            reject(fault('CANCELLED', '虚拟机操作已取消'));
            return;
          }
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            reject(fault('CANCELLED', '虚拟机操作已取消'));
          };
          o.signal?.addEventListener('abort', onAbort, { once: true });
          op.then(
            () => {
              if (settled) return;
              settled = true;
              o.signal?.removeEventListener('abort', onAbort);
              resolve();
            },
            () => {
              if (settled) return;
              settled = true;
              o.signal?.removeEventListener('abort', onAbort);
              resolve();
            },
          );
        });
      const waitOp = (op: PendingBoot, joinAsWaiter: boolean) =>
        new Promise<void>((resolve, reject) => {
          if (o.signal?.aborted) {
            reject(fault('CANCELLED', '虚拟机操作已取消'));
            return;
          }
          const token = Symbol('vm-ensure-waiter');
          if (joinAsWaiter) op.waiters.add(token);
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            if (joinAsWaiter) {
              op.waiters.delete(token);
              if (op.waiters.size === 0) {
                if (op.cancelReason === null) op.cancelReason = 'waiters';
                op.controller.abort();
                // 最后一个等待者必须等底层 boot 真正收尾后再拒绝，让上层 drainingStart 等到真实结束。
                void op.promise.then(
                  () => reject(fault('CANCELLED', '虚拟机操作已取消')),
                  () => reject(fault('CANCELLED', '虚拟机操作已取消')),
                );
                return;
              }
            }
            reject(fault('CANCELLED', '虚拟机操作已取消'));
          };
          o.signal?.addEventListener('abort', onAbort, { once: true });
          op.promise.then(
            () => {
              if (settled) return;
              settled = true;
              o.signal?.removeEventListener('abort', onAbort);
              if (joinAsWaiter) op.waiters.delete(token);
              if (o.signal?.aborted || stopEpoch !== entryStopEpoch) {
                reject(fault('CANCELLED', '虚拟机操作已取消'));
                return;
              }
              resolve();
            },
            err => {
              if (settled) return;
              settled = true;
              o.signal?.removeEventListener('abort', onAbort);
              if (joinAsWaiter) op.waiters.delete(token);
              reject(err);
            },
          );
        });
      try {
        while (true) {
          if (o.signal?.aborted || stopEpoch !== entryStopEpoch) {
            throw fault('CANCELLED', '虚拟机操作已取消');
          }
          if (closed) throw fault('ENGINE_UNAVAILABLE', '服务正在退出，无法启动虚拟机');
          if (stoppingOp) {
            await waitStop(stoppingOp);
            continue;
          }
          const active = pending;
          if (active) {
            if (active.cancelReason !== null) {
              await waitOp(active, false).catch(() => {});
              continue;
            }
            // 后到的 install:true 遇先到的 install:false：等先到结束；仅当因需要安装或同批等待者取消失败才重试。
            if (install && !active.install) {
              try {
                await waitOp(active, false);
                return;
              } catch (err) {
                if (o.signal?.aborted || stopEpoch !== entryStopEpoch) {
                  throw fault('CANCELLED', '虚拟机操作已取消');
                }
                if (isInstallRequiredError(err) || active.cancelReason === 'waiters') {
                  continue;
                }
                throw err;
              }
            }
            try {
              await waitOp(active, true);
              return;
            } catch (err) {
              if (o.signal?.aborted || stopEpoch !== entryStopEpoch) {
                throw fault('CANCELLED', '虚拟机操作已取消');
              }
              if (active.cancelReason === 'waiters') {
                continue;
              }
              throw err;
            }
          }
          const controller = new AbortController();
          const op: PendingBoot = {
            install,
            controller,
            waiters: new Set(),
            cancelReason: null,
            promise: Promise.resolve(),
          };
          op.promise = boot(controller.signal, install).finally(() => {
            if (pending === op) pending = undefined;
          });
          op.promise.catch(() => {});
          pending = op;
          await waitOp(op, true);
          return;
        }
      } finally {
        if (o.onProgress) listeners.delete(o.onProgress);
      }
    },
    async exec(cmd, o) {
      ready();
      return run(wsl, [...argv, ...cmd], o);
    },
    spawn(cmd): DriverProcess {
      ready();
      const id = '/run/engine/' + randomUUID();
      const child = spawnFn(wsl, [...argv, 'setsid', '--wait', 'bash', '-ec',
        'echo $$ > "$1"; path=$1; shift; "$@"; status=$?; rm -f -- "$path"; exit $status',
        'engine', id, ...cmd], { windowsHide: true, env: launcherEnv });
      child.stdin?.on('error', () => {});
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        child.once('error', () => resolve({ code: -1, signal: null }));
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      let done = false;
      void exited.then(() => { done = true; });
      return {
        child, pid: child.pid ?? -1, exited,
        async stop(o) {
          if (!done) {
            const seconds = Math.min(30, Math.max(0, o?.graceMs ?? 1500) / 1000);
            await run(wsl, [...argv, 'bash', '-c', `
for i in {1..50}; do test -s "$1" && break; test ! -e "$1" && exit 0; sleep .02; done
read pid < "$1" || exit 0
kill -TERM -- -"$pid" 2>/dev/null && sleep "$2"
kill -KILL -- -"$pid" || :
rm -f -- "$1"`, 'stop', id, String(seconds)], { timeoutMs: 35_000 });
            if (!done) child.kill();
          }
          await exited;
        },
      };
    },
    stop() {
      if (platform !== 'win32') return Promise.resolve();
      stopEpoch += 1;
      if (stoppingOp) return stoppingOp;
      const op = (async () => {
        stopping = true;
        const probeToWait = activeProbe;
        activeProbe = undefined;
        probeToWait?.controller.abort();
        try {
          if (pending) {
            pending.cancelReason = 'stop';
            pending.controller.abort();
            await pending.promise.catch(() => {});
          }
          const hadRun = Boolean(currentRun);
          await endRun(currentRun);
          if (settlingChecks.size > 0) {
            await Promise.allSettled([...settlingChecks]);
          }
          if (probeToWait) {
            await probeToWait.promise.catch(() => {});
          }
          if (settlingProbes.size > 0) {
            await Promise.allSettled([...settlingProbes]);
          }
          // 不区分谁启动的：核实归属后在运行就关。失败时状态不变，下次 stop() 会重新核实。
          const found = await inspect();
          if (found === 'running') {
            await checked(wsl, ['--terminate', name], '停止专用发行版失败');
          }
          const shouldPublish = found === 'missing'
            ? hadRun || current.state === 'running' || current.state === 'fault'
            : current.state !== 'stopped';
          if (shouldPublish) {
            const readyVer = current.version ?? ((await readFile(readyFile, 'utf8').catch(() => '')) || version);
            publish({ kind: 'wsl2', state: 'stopped', version: readyVer });
          }
        } finally {
          stopping = false;
        }
      })().finally(() => {
        if (stoppingOp === op) stoppingOp = undefined;
      });
      stoppingOp = op;
      return op;
    },
    async drain() {
      // 先关入口再收尾：等待期间不会再有新的探测、启动或核查。
      closed = true;
      const probe = activeProbe;
      activeProbe = undefined;
      probe?.controller.abort();
      if (pending) {
        pending.cancelReason = 'stop';
        pending.controller.abort();
        await pending.promise.catch(() => {});
      }
      await endRun(currentRun);
      // 已经开始的停机还会发核实和关闭命令，等它做完才算收尾；失败由停机的调用方处理。
      await Promise.allSettled([...settlingProbes, ...settlingChecks, stoppingOp]);
    },
    onState(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  };
  async function unregister() {
    const image = join(disk, 'ext4.vhdx');
    const state = platform === 'win32' ? await inspect() : 'missing';
    if (state === 'running') throw failure('请先停止虚拟机再删除');
    if (state === 'missing') {
      const orphan = await stat(image).catch(e => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (orphan) throw failure('存在未登记的虚拟机磁盘，已拒绝删除');
      return;
    }
    await checked(wsl, ['--unregister', name], '注销专用发行版失败', { timeoutMs: 120_000 });
  }
  return { host, unregister };
}
