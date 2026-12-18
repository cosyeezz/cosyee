import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EngineFault, fault, type DriverProcess, type VmHost, type VmStatus } from '../engine/contract.ts';
import { drvfs } from './paths.ts';

export { ensureBrowserRuntime } from './browserRuntime.ts';

type Options = NonNullable<Parameters<VmHost['exec']>[1]>;
export interface WslOptions {
  name: string;
  disk: string;
  /** Local release assets. Both must match the pinned digests. */
  rootfs: string;
  node: string;
  python?: string;
}
export const ubuntuDigest = 'bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e';
export const nodeDigest = 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17';
const version = '1-node24.24.0';
const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const wsl = join(system, 'wsl.exe');
const failure = (message: string) => fault('ENGINE_UNAVAILABLE', message);

export const wslConf = '[boot]\nsystemd=false\n[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n';
const prepareImage = String.raw`
import hashlib, sys, tarfile, io
with open(sys.argv[1], 'rb') as f, tarfile.open(sys.argv[2], 'x') as out:
    if hashlib.file_digest(f, 'sha256').hexdigest() != sys.argv[3]:
        raise ValueError()
    f.seek(0)
    with tarfile.open(fileobj=f, mode='r:gz') as src:
        for item in src:
            if item.name.removeprefix('./') not in ['etc/wsl.conf', 'etc/wsl-distribution.conf']:
                out.addfile(item, src.extractfile(item) if item.isfile() else None)
    cfg = tarfile.TarInfo('etc/wsl.conf')
    data = sys.argv[4].encode()
    cfg.size = len(data)
    out.addfile(cfg, io.BytesIO(data))
`;

const provision = `
export DEBIAN_FRONTEND=noninteractive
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
  if (result.code) throw failure(message);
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
    const step = (state: VmStatus['state'], progress: number) => publish({ kind: 'wsl2', state, progress });
    try {
      if (signal?.aborted) throw fault('CANCELLED', '虚拟机启动已取消');
      const before = await inspect();
      if (before === 'missing') {
        step('installing', 0);
        const tmp = await mkdtemp(join(tmpdir(), 'engine-image-'));
        const image = join(tmp, 'import.tar');
        try {
          await checked(options.python ?? 'python.exe', ['-I', '-c', prepareImage, options.rootfs, image, ubuntuDigest, wslConf],
            '镜像校验或预处理失败，需要 Python 3.11 及以上版本', { signal, timeoutMs: 240_000 });
          step('installing', .25);
          await mkdir(disk, { recursive: true });
          const prior = await readFile(marker, 'utf8').catch(e => {
            if (e.code === 'ENOENT') return '';
            throw e;
          });
          if (prior && prior !== name) throw failure('同名发行版不属于当前引擎，已拒绝操作');
          if (!prior) await writeFile(marker, name, { flag: 'wx' });
          await checked(wsl, ['--import', name, disk, image, '--version', '2'], '导入专用发行版失败', { timeoutMs: 300_000 });
          if (await inspect() === 'missing') throw failure('专用发行版未注册');
        } finally {
          await rm(image, { force: true });
          await rm(tmp, { recursive: true });
        }
      }
      owned = true;
      step('starting', .5);
      const config = await checked(wsl, [...argv, 'cat', '/etc/wsl.conf'], '无法读取隔离配置', { signal });
      if (config !== wslConf) throw failure('发行版挂载或互操作配置不符合要求');
      const installed = await run(wsl, [...argv, 'cat', '/opt/engine/version'], { signal });
      if (installed.stdout.trim() !== version) {
        step('installing', .6);
        await checked(wsl, [...argv, '/bin/bash', '-ec', provision], '虚拟机基础组件安装失败', { signal, timeoutMs: 360_000 });
        step('installing', .85);
        const node = await readFile(options.node);
        if (createHash('sha256').update(node).digest('hex') !== nodeDigest) throw failure('Node 安装包校验失败');
        await checked(wsl, [...argv, '/bin/bash', '-ec', `tar -xJf - --no-same-owner --strip-components=1 -C /usr/local
test "$(node -v)" = v24.24.0
echo ${version} > /opt/engine/version`], '虚拟机 Node 安装失败', { input: node, signal, timeoutMs: 120_000 });
      }
      await checked(wsl, [...argv, 'install', '-d', '-m', '711', '/run/engine'], '虚拟机初始化失败', { signal });
      publish({ kind: 'wsl2', state: 'running', version, progress: 1 });
    } catch (cause) {
      const err = cause instanceof EngineFault ? cause : failure('无法准备专用虚拟机');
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
      } catch {
        return { kind: 'wsl2', state: 'fault', reason: '无法核实专用 WSL2 发行版状态' };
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
