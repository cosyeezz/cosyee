import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { assets, ensureAsset } from './assets.ts';
import { prepareImage, wslConf } from './image.ts';
export { wslConf } from './image.ts';
import { uptime } from 'node:os';
import { join, resolve } from 'node:path';
import { EngineFault, fault, type DriverProcess, type VmHost, type VmStatus } from '../engine/contract.ts';
import { drvfs } from './paths.ts';

export { ensureBrowserRuntime } from './browserRuntime.ts';

type Options = NonNullable<Parameters<VmHost['exec']>[1]>;
export interface WslOptions {
  name: string;
  disk: string;
  /** 可选本地覆盖，仍校验固定摘要。 */
  rootfs?: string;
  node?: string;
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

// WSL 的 list/terminate 输出是 UTF-16，--exec 原样透传字节。
async function run(file: string, args: readonly string[], o: Options = {}) {
  const child = spawn(file, args, { windowsHide: true, stdio: 'pipe' });
  const out: Buffer[] = [], err: Buffer[] = [];
  let bytes = 0;
  let problem: EngineFault | undefined;
  const cancel = () => { problem = fault('CANCELLED', '虚拟机操作已取消'); child.kill(); };
  const timeout = setTimeout(() => {
    problem = fault('TIMEOUT', '虚拟机命令超时');
    child.kill();
  }, o.timeoutMs ?? 30_000);
  o.signal?.addEventListener('abort', cancel, { once: true });
  if (o.signal?.aborted) cancel();
  const collect = (target: Buffer[]) => (data: Buffer) => {
    bytes += data.length;
    if (bytes <= 8 * 1024 * 1024) target.push(data);
    else { problem = failure('虚拟机命令输出超限'); child.kill(); }
  };
  child.stdout.on('data', collect(out));
  child.stderr.on('data', collect(err));
  child.stdin.on('error', () => {});
  child.stdin.end(o.input);
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.once('error', () => reject(failure('无法启动虚拟机管理程序')));
      child.once('close', code => resolve(code ?? -1));
    });
    if (problem) throw problem;
    return { code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
  } finally {
    clearTimeout(timeout);
    o.signal?.removeEventListener('abort', cancel);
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

const needsRestart: VmStatus = {
  kind: 'wsl2', state: 'missing', needs: 'restart', reason: 'WSL 组件已安装，需要重启电脑，重启后回到这里继续',
};
class RestartNeeded extends EngineFault {
  constructor() { super(failure(needsRestart.reason!).error); }
}
class NoHypervisor extends EngineFault {
  constructor() { super(failure('电脑没有开启虚拟化，请在 BIOS 中开启后重试').error); }
}

export function createVmHost(options: WslOptions, platform = process.platform): VmHost {
  if (!/^cosyee-engine-(?:v2|test-[a-z0-9-]{1,48})$/.test(options.name))
    throw fault('INVALID_ARGUMENT', '仅允许专用引擎发行版');
  const { name, disk } = options;
  const argv = ['-d', name, '--cd', '/', '-u', 'root', '--exec'];
  const marker = join(disk, 'engine-owner');
  /** 完整装好后写入版本，服务重启后据此区分“已停止”和“装到一半”。 */
  const readyFile = join(disk, 'engine-ready');
  /** 装好 WSL 组件但要重启时写入当时的时间，导入成功后删除。 */
  const restartFile = join(disk, 'wsl-restart');
  const listeners = new Set<(s: VmStatus) => void>();
  let current: VmStatus = platform === 'win32' ? { kind: 'wsl2', state: 'missing' } : {
    kind: platform === 'darwin' ? 'macos' : 'none', state: 'unsupported',
    reason: platform === 'darwin' ? 'macOS 暂不支持虚拟机，尚未验证钥匙串登录态共享' : '当前平台不支持引擎虚拟机',
  };
  let pending: Promise<void> | undefined;
  let owned = false;
  let component: Promise<boolean> | undefined;
  let holder: ChildProcess | undefined;
  const publish = (s: VmStatus) => {
    current = s;
    for (const cb of listeners) cb({ ...s });
    return s;
  };

  /**
   * 发行版里没有进程时，WSL 约 15 秒后会自己把它关掉，所以打开期间留一个进程。
   * cat 读到输入管道关闭就退出：服务异常退出后不会一直占着虚拟机。
   */
  function hold() {
    if (holder) return;
    const child = spawn(wsl, [...argv, 'cat'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const gone = () => { if (holder === child) holder = undefined; };
    child.once('error', gone);
    child.once('close', gone);
    child.stdin.on('error', () => {});
    child.unref();
    holder = child;
  }

  async function inspect() {
    // 先查注册表中的磁盘位置，不执行可能触发默认发行版启动的探测命令。
    const query = `[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $cosyKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'; if (-not (Test-Path $cosyKey)) { exit 0 }; Get-ChildItem $cosyKey | Get-ItemProperty | Where-Object DistributionName -eq '${name}' | ForEach-Object { if ($_.Version -ne 2) {exit 2}; $_.BasePath }; exit 0`;
    const base = (await checked(powershell,
      ['-NoProfile', '-NonInteractive', '-Command', query], '无法核实发行版位置')).trim();
    if (!base) return 'missing';
    if (resolve(base.replace(/^\\\\\?\\/, '')).toLowerCase() !== resolve(disk).toLowerCase()
      || (await readFile(marker, 'utf8').catch(() => '')) !== name) throw failure('同名发行版不属于当前引擎，已拒绝操作');
    const list = await checked(wsl, ['--list', '--running', '--quiet'], '无法读取 WSL 状态');
    return list.replaceAll('\0', '').split(/\s+/).includes(name) ? 'running' : 'stopped';
  }

  /**
   * 只在没有发行版时查，结果留到下次安装；wsl.exe 不存在也算没有组件。
   * 有的系统没装组件时会停在“按任意键安装”，所以查看状态只等 8 秒。
   */
  function hasComponent(installing = false) {
    if (installing) component = undefined;
    return component ??= run(wsl, ['--status'], { timeoutMs: installing ? 30_000 : 8_000 }).then(r => r.code === 0, () => false);
  }

  /** none：没装过组件；pending：装过，还没重启；done：装过，也重启过了。 */
  async function restart(): Promise<'none' | 'pending' | 'done'> {
    const text = await readFile(restartFile, 'utf8').catch(() => '');
    if (!text) return 'none';
    return Number(text) > Date.now() - uptime() * 1000 ? 'pending' : 'done';
  }

  async function missing(): Promise<VmStatus> {
    if (await restart() === 'pending') return needsRestart;
    if (await hasComponent()) return { kind: 'wsl2', state: 'missing' };
    return { kind: 'wsl2', state: 'missing', needs: 'wsl', reason: '需要先安装 Windows 的 WSL 组件' };
  }

  async function boot(signal?: AbortSignal) {
    if (current.state === 'unsupported') throw fault('UNSUPPORTED', current.reason!);
    const step = (state: 'installing' | 'starting', progress: number, reason: string) =>
      publish({ kind: 'wsl2', state, progress, reason });
    // 下载占总进度中从 start 起的 span 一段。
    function download(spec: typeof assets.node, start: number, span: number, override?: string) {
      const show = (ratio: number) => step('installing', start + span * ratio, `${spec.label} 下载中`);
      show(0);
      return ensureAsset(disk, spec, override, signal, show);
    }
    let installedNow = false;
    async function addComponent() {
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
    try {
      if (signal?.aborted) throw fault('CANCELLED', '虚拟机启动已取消');
      const before = await inspect();
      if (before === 'missing') {
        await mkdir(disk, { recursive: true });
        const prior = await readFile(marker, 'utf8').catch(e => {
          if (e.code === 'ENOENT') return null;
          throw e;
        });
        if (prior !== null && prior !== name) throw failure('同名发行版不属于当前引擎，已拒绝操作');
        if (await stat(join(disk, 'ext4.vhdx')).catch(e => {
          if (e.code !== 'ENOENT') throw e;
        })) throw failure('发现未注册的虚拟磁盘，请先核实归属、备份并移走 ext4.vhdx 后重试');
        if (prior === null) await writeFile(marker, name, { flag: 'wx' });
        await prepareComponent();
        const rootfs = await download(assets.rootfs, 0, .25, options.rootfs);
        step('installing', .25, '导入中');
        const image = join(disk, `import-${randomUUID()}.tar`);
        try {
          await prepareImage(rootfs, image, signal);
          await checked(wsl, ['--import', name, disk, image, '--version', '2'],
            '导入专用发行版失败，请检查 WSL2 是否可用及磁盘剩余空间后重试', { signal, timeoutMs: 300_000 }, details => {
              if (noHypervisor.test(details)) return new NoHypervisor();
            }).catch(async cause => {
            if (!(cause instanceof NoHypervisor) || await restart() === 'done') throw cause;
            const code = installedNow ? 0 : await addComponent();
            if (code && code !== 3010) throw failure('Windows 的虚拟机平台没有开启。' + manual);
            await requireRestart();
          });
          if (await inspect() === 'missing') throw failure('专用发行版未注册');
          await rm(restartFile, { force: true });
        } finally {
          // 取消时 WSL 可能仍在关闭文件；不要让临时文件清理覆盖原始错误。
          await rm(image, { force: true }).catch(() => {});
        }
      }
      owned = true;
      step('starting', .5, '初始化中');
      const config = await checked(wsl, [...argv, 'cat', '/etc/wsl.conf'], '无法读取隔离配置，发行版可能导入不完整，请检查 WSL2 和磁盘后重试', { signal });
      if (config !== wslConf) throw failure('发行版挂载或互操作配置不符合要求');
      const installed = await run(wsl, [...argv, 'cat', '/opt/engine/version'], { signal });
      if (installed.stdout.trim() !== version) {
        step('installing', .6, '初始化中');
        await checked(wsl, [...argv, '/bin/bash', '-ec', provision], '虚拟机基础组件安装失败，请检查 Ubuntu 软件源连接和磁盘空间后重试', { signal, timeoutMs: 360_000 });
        const node = await binary('node', .75);
        await checked(wsl, [...argv, '/bin/bash', '-ec', `tar -xJf - --no-same-owner --strip-components=1 -C /usr/local
test "$(node -v)" = v24.24.0
echo ${version} > /opt/engine/version`], '虚拟机 Node 安装失败', { input: node, signal, timeoutMs: 120_000 });
      }
      if ((await run(wsl, [...argv, '/bin/bash', '-ec', checkKernel], { signal })).code) {
        const input = await binary('mihomo', .9);
        await checked(wsl, [...argv, '/bin/bash', '-ec', installKernel], '虚拟机 mihomo 安装失败', { input, signal, timeoutMs: 120_000 });
      }
      await checked(wsl, [...argv, 'install', '-d', '-m', '711', '/run/engine'], '虚拟机初始化失败', { signal });
      await writeFile(readyFile, version);
      hold();
      publish({ kind: 'wsl2', state: 'running', version, progress: 1 });
    } catch (cause) {
      if (cause instanceof RestartNeeded) {
        publish(needsRestart);
        throw cause;
      }
      const code = (cause as NodeJS.ErrnoException)?.code;
      const err = signal?.aborted ? fault('CANCELLED', '虚拟机操作已取消') : cause instanceof EngineFault ? cause
        : code === 'ENOSPC' ? failure('磁盘空间不足，请释放空间后重试')
        : failure('无法准备专用虚拟机，请检查磁盘空间、目录权限和安装包后重试');
      publish({ kind: 'wsl2', state: 'fault', reason: err.message });
      throw err;
    }
  }
  function ready() {
    if (current.state === 'unsupported') throw fault('UNSUPPORTED', current.reason!);
    if (!owned || current.state !== 'running') throw failure('请先启动专用虚拟机');
  }
  return {
    paths: drvfs,
    async status() {
      if (platform !== 'win32' || pending || current.state === 'fault') return { ...current };
      try {
        const state = await inspect();
        if (state === 'missing') return await missing();
        const diskBytes = (await stat(join(disk, 'ext4.vhdx')).catch(() => null))?.size;
        const ready = await readFile(readyFile, 'utf8').catch(() => '');
        return { kind: 'wsl2', state, diskBytes, version: current.version ?? (ready || undefined),
          ...(!ready && state === 'stopped' ? { reason: '上次安装没有完成' } : {}) };
      } catch (cause) {
        return { kind: 'wsl2', state: 'fault', reason: cause instanceof EngineFault ? cause.message : '无法核实专用 WSL2 发行版状态' };
      }
    },
    async ensure(o = {}) {
      if (o.onProgress) listeners.add(o.onProgress);
      try {
        pending ??= boot(o.signal).finally(() => { pending = undefined; });
        await pending;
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
      const child = spawn(wsl, [...argv, 'setsid', '--wait', 'bash', '-ec',
        'echo $$ > "$1"; path=$1; shift; "$@"; status=$?; rm -f -- "$path"; exit $status',
        'engine', id, ...cmd], { windowsHide: true });
      child.stdin.on('error', () => {});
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
    async stop() {
      await pending?.catch(() => {});
      if (owned && await inspect() === 'running') await checked(wsl, ['--terminate', name], '停止专用发行版失败');
      holder?.stdin?.end();
      if (owned) publish({ kind: 'wsl2', state: 'stopped', version });
      owned = false;
    },
    onState(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  };
}
