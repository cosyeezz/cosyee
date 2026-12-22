import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { assets, ensureAsset } from './assets.ts';
import { prepareImage, wslConf } from './image.ts';
export { wslConf } from './image.ts';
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
const failure = (message: string) => fault('ENGINE_UNAVAILABLE', message);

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

async function checked(file: string, args: readonly string[], message: string, o?: Options) {
  const result = await run(file, args, o);
  if (result.code) {
    const details = (result.stdout + result.stderr).replaceAll('\0', '');
    if (/no space left|disk full|0x80070070|磁盘空间不足/i.test(details)) throw failure('磁盘空间不足，请释放空间后重试');
    throw failure(message);
  }
  return result.stdout;
}

export function createVmHost(options: WslOptions, platform = process.platform): VmHost {
  if (!/^cosyee-engine-(?:v2|test-[a-z0-9-]{1,48})$/.test(options.name))
    throw fault('INVALID_ARGUMENT', '仅允许专用引擎发行版');
  const { name, disk } = options;
  const argv = ['-d', name, '--cd', '/', '-u', 'root', '--exec'];
  const marker = join(disk, 'engine-owner');
  const listeners = new Set<(s: VmStatus) => void>();
  let current: VmStatus = platform === 'win32' ? { kind: 'wsl2', state: 'missing' } : {
    kind: platform === 'darwin' ? 'macos' : 'none', state: 'unsupported',
    reason: platform === 'darwin' ? 'macOS 暂不支持虚拟机，尚未验证钥匙串登录态共享' : '当前平台不支持引擎虚拟机',
  };
  let pending: Promise<void> | undefined;
  let owned = false;
  const publish = (s: VmStatus) => {
    current = s;
    for (const cb of listeners) cb({ ...s });
    return s;
  };

  async function inspect() {
    // 先查注册表中的磁盘位置，不执行可能触发默认发行版启动的探测命令。
    const query = `[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss -ErrorAction SilentlyContinue | Get-ItemProperty | Where-Object DistributionName -eq '${name}' | ForEach-Object { if ($_.Version -ne 2) {exit 2}; $_.BasePath }`;
    const base = (await checked(join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', query], '无法核实发行版位置')).trim();
    if (!base) return 'missing';
    if (resolve(base.replace(/^\\\\\?\\/, '')).toLowerCase() !== resolve(disk).toLowerCase()
      || (await readFile(marker, 'utf8').catch(() => '')) !== name) throw failure('同名发行版不属于当前引擎，已拒绝操作');
    const list = await checked(wsl, ['--list', '--running', '--quiet'], '无法读取 WSL 状态');
    return list.replaceAll('\0', '').split(/\s+/).includes(name) ? 'running' : 'stopped';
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
        const rootfs = await download(assets.rootfs, 0, .25, options.rootfs);
        step('installing', .25, '导入中');
        const image = join(disk, `import-${randomUUID()}.tar`);
        try {
          await prepareImage(rootfs, image, signal);
          await checked(wsl, ['--import', name, disk, image, '--version', '2'],
            '导入专用发行版失败，请检查 WSL2 是否可用及磁盘剩余空间后重试', { signal, timeoutMs: 300_000 });
          if (await inspect() === 'missing') throw failure('专用发行版未注册');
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
      publish({ kind: 'wsl2', state: 'running', version, progress: 1 });
    } catch (cause) {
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
        const diskBytes = (await stat(join(disk, 'ext4.vhdx')).catch(() => null))?.size;
        return { kind: 'wsl2', state, diskBytes, version: current.version };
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
      if (owned) publish({ kind: 'wsl2', state: 'stopped', version });
      owned = false;
    },
    onState(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  };
}
