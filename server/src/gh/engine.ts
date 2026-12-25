// gh（GitHub CLI）的状态、检查最新版和托管安装。
// 安装 / 更新 = 查 cli/cli 最新 release → 下载当前平台的压缩包 → 校验 SHA256 → 在临时目录解包并试运行
// → 换掉 <cosyee 目录>/gh/bin 里的程序，版本号写进 <cosyee 目录>/gh/version。
// 系统里装的 gh 和 COSYEE_GH 指定的程序只显示，不安装 / 更新。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchJsonLimited, LogBuffer } from '../components/common.js';
import {
  type CliCommandRunner,
  compareSemver,
  defaultRunCommand,
  defaultStatFile,
  isStrictSemver,
  lastNonEmptyLine,
  readTextLimited,
  sanitizeLogLine,
} from '../cli/command.js';
import { CliVersionProbe } from '../cli/manager.js';
import { writeFileAtomic } from '../kiro/sanitize.js';
import { type GhSource, ghExeName, ghRootDir, isRegularFile, managedGhPath, resolveGh } from './locate.js';

export const GH_RELEASE_API = 'https://api.github.com/repos/cli/cli/releases/latest';
const RELEASE_MAX_BYTES = 4 * 1024 * 1024;
const ARCHIVE_MAX_BYTES = 200 * 1024 * 1024;
const SUMS_MAX_BYTES = 1024 * 1024;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const VERSION_TIMEOUT_MS = 10_000;
/** 超过这么久的 tmp-* 才算遗留（服务端和命令行入口可能同时在装，不能删别人正在用的） */
const STALE_TMP_MS = 60 * 60_000;

export interface GhEngineOptions {
  /** 托管安装目录，默认 <cosyee 目录>/gh */
  rootDir?: () => string;
  env?: () => NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  /** 执行外部命令（gh --version 与解压用的 tar） */
  runCommand?: CliCommandRunner;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => number;
}

export interface GhJob {
  kind: 'install' | 'update';
  state: 'running' | 'failed';
  error: string | null;
}

export interface GhEngineStatus {
  installed: boolean;
  custom: boolean;
  source: GhSource | null;
  path: string | null;
  version: string | null;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  job: GhJob | null;
}

export interface GhReleaseAsset {
  name: string;
  url: string;
  size: number | null;
  /** GitHub API 给的摘要（小写 hex）；老数据没有 */
  sha256: string | null;
}

export interface GhRelease {
  version: string;
  assets: GhReleaseAsset[];
}

/** 当前平台对应的 release 资产名；没有预编译包的平台返回 null */
export function ghAssetName(version: string, platform: NodeJS.Platform, arch: string): string | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  const cpu = arch === 'x64' ? 'amd64' : 'arm64';
  if (platform === 'win32') return `gh_${version}_windows_${cpu}.zip`;
  if (platform === 'darwin') return `gh_${version}_macOS_universal.zip`;
  if (platform === 'linux') return `gh_${version}_linux_${cpu}.tar.gz`;
  return null;
}

/** 从 `gh --version` 的输出（`gh version 2.63.2 (2024-12-05)`）里取版本号 */
export function parseGhVersion(output: string): string | null {
  return /\bgh version v?(\d{1,9}\.\d{1,9}\.\d{1,9})(?![\d.])/.exec(output)?.[1] ?? null;
}

/** 解析 GitHub release JSON */
export function parseGhRelease(data: unknown): GhRelease {
  const o = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const version = typeof o.tag_name === 'string' ? o.tag_name.trim().replace(/^v/, '') : '';
  if (!isStrictSemver(version)) throw new Error('检查最新版本失败：版本号格式不对');
  const assets: GhReleaseAsset[] = [];
  for (const a of Array.isArray(o.assets) ? o.assets : []) {
    if (!a || typeof a !== 'object') continue;
    const r = a as Record<string, unknown>;
    if (typeof r.name !== 'string' || typeof r.browser_download_url !== 'string') continue;
    const digest = typeof r.digest === 'string' ? /^sha256:([0-9a-fA-F]{64})$/.exec(r.digest)?.[1] : undefined;
    assets.push({
      name: r.name,
      url: r.browser_download_url,
      size: typeof r.size === 'number' && r.size > 0 ? r.size : null,
      sha256: digest?.toLowerCase() ?? null,
    });
  }
  return { version, assets };
}

/** 在 checksums.txt（`<64 位 hex>  <文件名>`）里找指定文件的摘要 */
function findSha256(sums: string, fileName: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2] === fileName) return m[1]!.toLowerCase();
  }
  return null;
}

/** 解包结果里的 bin/<exe>：Windows 包直接是 bin/，其它平台外面还套一层目录。不跟随符号链接 */
function findExtractedBinary(dir: string, exe: string): string | null {
  const subdirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const base of [dir, ...subdirs.map((e) => path.join(dir, e.name))]) {
    try {
      const bin = path.join(base, 'bin');
      const file = path.join(bin, exe);
      if (fs.lstatSync(bin).isDirectory() && fs.lstatSync(file).isFile()) return file;
    } catch { /* 这一层没有：看下一个 */ }
  }
  return null;
}

/**
 * 用 staged 换掉 dest。通常一次 rename 原子覆盖；
 * Windows 上正在运行的程序不能被覆盖但可以改名，这时先挪开旧的，换新失败就挪回去。
 */
function replaceFile(staged: string, dest: string): void {
  try {
    fs.renameSync(staged, dest);
    return;
  } catch (e) {
    if (!isRegularFile(dest)) throw e;
  }
  const old = `${dest}.old-${crypto.randomBytes(4).toString('hex')}`;
  fs.renameSync(dest, old);
  try {
    fs.renameSync(staged, dest);
  } catch (e) {
    fs.renameSync(old, dest);
    throw e;
  }
  try { fs.rmSync(old, { force: true }); } catch { /* 还在运行：下次安装时清理 */ }
}

function fmtMB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export class GhEngine {
  private latest: string | null = null;
  private checkedAt: number | null = null;
  private checkError: string | null = null;
  private checking: Promise<GhRelease> | null = null;
  private job: GhJob | null = null;
  private running: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private readonly logs = new LogBuffer();
  private readonly probe: CliVersionProbe;

  constructor(private readonly opts: GhEngineOptions = {}) {
    this.probe = new CliVersionProbe({
      statFile: defaultStatFile,
      run: (p, signal) => this.run(p, ['--version'], signal),
      parse: parseGhVersion,
      timeoutMs: VERSION_TIMEOUT_MS,
    });
  }

  private root(): string {
    return this.opts.rootDir ? this.opts.rootDir() : ghRootDir();
  }

  private env(): NodeJS.ProcessEnv {
    return this.opts.env ? this.opts.env() : process.env;
  }

  private platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private fetchFn(): typeof globalThis.fetch {
    return this.opts.fetch ?? globalThis.fetch;
  }

  private run(cmd: string, args: string[], signal: AbortSignal, onLine?: (l: string) => void) {
    return (this.opts.runCommand ?? defaultRunCommand)(cmd, args, { env: { ...this.env() }, signal, onLine });
  }

  private versionFile(): string {
    return path.join(this.root(), 'version');
  }

  private readVersionFile(): string | null {
    try {
      const v = fs.readFileSync(this.versionFile(), 'utf8').trim().replace(/^v/, '');
      return isStrictSemver(v) ? v : null;
    } catch {
      return null;
    }
  }

  /** 当前状态；不访问网络，不抛错 */
  async status(): Promise<GhEngineStatus> {
    const loc = resolveGh({ env: this.env(), rootDir: this.root(), platform: this.platform() });
    let installed = false;
    let version: string | null = null;
    if (loc?.source === 'managed') {
      installed = true;
      version = this.readVersionFile() ?? (await this.probe.read(loc.path));
    } else if (loc) {
      version = await this.probe.read(loc.path);
      // PATH 里找到的文件已确认存在；COSYEE_GH 指的可能是个不存在的路径
      installed = loc.source === 'path' || version !== null || isRegularFile(loc.path);
    }
    const custom = loc?.custom ?? false;
    return {
      installed,
      custom,
      source: loc?.source ?? null,
      path: loc?.path ?? null,
      version,
      latest: this.latest,
      updateAvailable:
        installed && !custom && !!version && !!this.latest && compareSemver(this.latest, version) > 0,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      job: this.job ? { ...this.job } : null,
    };
  }

  /** 查 GitHub 最新 release 并记下版本号；并发调用合并成一次请求 */
  private fetchRelease(): Promise<GhRelease> {
    if (this.checking) return this.checking;
    const p = (async () => {
      try {
        const release = parseGhRelease(
          await fetchJsonLimited(this.fetchFn(), GH_RELEASE_API, { maxBytes: RELEASE_MAX_BYTES }),
        );
        this.latest = release.version;
        this.checkedAt = this.now();
        this.checkError = null;
        return release;
      } catch (e) {
        this.checkError = sanitizeLogLine(e instanceof Error ? e.message : String(e));
        throw e;
      }
    })();
    this.checking = p;
    const clear = () => {
      if (this.checking === p) this.checking = null;
    };
    p.then(clear, clear);
    return p;
  }

  /** 查最新版；失败抛错 */
  async check(): Promise<void> {
    await this.fetchRelease();
  }

  /** 恢复上次检查的结果（进程重启后） */
  restore(latest: string, checkedAt: number): void {
    if (this.latest !== null || !isStrictSemver(latest)) return;
    this.latest = latest;
    this.checkedAt = checkedAt;
  }

  log(from = 0): { lines: string[]; next: number } {
    return this.logs.read(from);
  }

  /** 安装或更新到最新版（同一时间只有一个）；结束才返回，失败抛错 */
  install(): Promise<void> {
    if (this.running) return this.running;
    const loc = resolveGh({ env: this.env(), rootDir: this.root(), platform: this.platform() });
    if (loc?.custom) {
      const why = loc.source === 'env' ? '已通过 COSYEE_GH 指定程序' : '系统里已安装 gh';
      return Promise.reject(new Error(`${why}，不支持安装 / 更新`));
    }
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, INSTALL_TIMEOUT_MS);
    timer.unref?.();
    this.abort = ac;
    this.logs.reset();
    const kind: GhJob['kind'] = loc ? 'update' : 'install';
    this.job = { kind, state: 'running', error: null };
    const p = this.runInstall(ac.signal)
      .then(
        () => {
          this.job = null;
        },
        (e: unknown) => {
          let msg = sanitizeLogLine(e instanceof Error ? e.message : String(e));
          if (ac.signal.aborted) msg = timedOut ? '安装超时，已终止' : '安装已取消';
          this.logs.append(`[cosyee] 失败：${msg}`);
          this.job = { kind, state: 'failed', error: msg };
          throw new Error(msg);
        },
      )
      .finally(() => {
        clearTimeout(timer);
        this.abort = null;
        this.running = null;
      });
    this.running = p;
    return p;
  }

  private async runInstall(signal: AbortSignal): Promise<void> {
    const platform = this.platform();
    const arch = this.opts.arch ?? process.arch;
    if (!ghAssetName('0.0.0', platform, arch)) throw new Error('当前平台没有 gh 的预编译程序');
    const root = this.root();
    const dest = managedGhPath(root, platform);

    this.logs.append('[cosyee] 查询最新版本');
    const { version, assets } = await this.fetchRelease();
    signal.throwIfAborted();

    // 版本号对得上且程序确实能运行才跳过；程序损坏时重新下载
    if (isRegularFile(dest) && (await this.probe.read(dest, true)) === version) {
      writeFileAtomic(this.versionFile(), version + '\n');
      this.logs.append(`[cosyee] 已是最新版 ${version}`);
      return;
    }

    const name = ghAssetName(version, platform, arch)!;
    const asset = assets.find((a) => a.name === name);
    if (!asset) throw new Error(`${version} 没有适用于当前平台的压缩包（${name}）`);
    const sumsName = `gh_${version}_checksums.txt`;
    const sumsAsset = assets.find((a) => a.name === sumsName);
    if (!asset.sha256 && !sumsAsset) throw new Error('release 没有提供 SHA256 校验值，无法校验');

    fs.mkdirSync(root, { recursive: true });
    this.sweep(root, dest);
    const tmp = path.join(root, `tmp-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(tmp);
    try {
      let expected = asset.sha256;
      if (!expected) {
        const res = await this.get(sumsAsset!.url, signal);
        expected = findSha256(await readTextLimited(res, SUMS_MAX_BYTES), name);
        if (!expected) throw new Error(`${sumsName} 里没有 ${name} 的校验值`);
      }

      const archive = path.join(tmp, name);
      this.logs.append(`[cosyee] 下载 ${name}${asset.size ? `（${fmtMB(asset.size)}）` : ''}`);
      const sha = await this.download(asset.url, archive, signal);
      if (sha !== expected) throw new Error('SHA256 校验失败，文件可能损坏或被篡改');
      this.logs.append('[cosyee] SHA256 校验通过，开始解压');

      const extractDir = path.join(tmp, 'extract');
      fs.mkdirSync(extractDir);
      await this.extract(archive, extractDir, signal);
      const staged = findExtractedBinary(extractDir, ghExeName(platform));
      if (!staged) throw new Error(`压缩包里没有找到 bin/${ghExeName(platform)}`);
      if (platform !== 'win32') fs.chmodSync(staged, 0o755);

      // 换掉旧程序之前先确认新的能运行
      const probe = await this.run(staged, ['--version'], AbortSignal.any([signal, AbortSignal.timeout(VERSION_TIMEOUT_MS)]));
      if (probe.code !== 0 || !parseGhVersion(probe.stdout)) throw new Error('下载到的程序无法运行');
      signal.throwIfAborted();

      fs.mkdirSync(path.dirname(dest), { recursive: true });
      replaceFile(staged, dest);
      this.probe.clear();
      try {
        writeFileAtomic(this.versionFile(), version + '\n');
      } catch (e) {
        // 留着旧版本号会显示错误；删掉后改用 gh --version 读
        fs.rmSync(this.versionFile(), { force: true });
        throw e;
      }
      this.logs.append(`[cosyee] 已安装 ${version}`);
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 下次安装时清理 */ }
    }
  }

  /** 清掉以前中断遗留的临时目录和换下来的旧程序 */
  private sweep(root: string, dest: string): void {
    const remove = (p: string) => {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
    };
    try {
      for (const n of fs.readdirSync(root)) {
        const p = path.join(root, n);
        if (n.startsWith('tmp-') && Date.now() - fs.statSync(p).mtimeMs > STALE_TMP_MS) remove(p);
      }
      const prefix = `${path.basename(dest)}.old-`;
      for (const n of fs.readdirSync(path.dirname(dest))) {
        if (n.startsWith(prefix)) remove(path.join(path.dirname(dest), n));
      }
    } catch { /* 目录还不存在 */ }
  }

  /** 只接受 github.com 的 https 下载地址（之后的跳转由 fetch 处理），只带通用 User-Agent */
  private async get(url: string, signal: AbortSignal): Promise<Response> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error('下载地址无效');
    }
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') throw new Error('下载地址不是 github.com 的 https 链接');
    const res = await this.fetchFn()(url, { headers: { 'user-agent': 'cosyee' }, signal });
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    return res;
  }

  /** 下载到 dest，边写边算 SHA256 */
  private async download(url: string, dest: string, signal: AbortSignal): Promise<string> {
    const res = await this.get(url, signal);
    if (Number(res.headers.get('content-length')) > ARCHIVE_MAX_BYTES) throw new Error('文件过大，已放弃下载');
    if (!res.body) throw new Error('下载失败（响应没有内容）');
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(dest, 'w');
    let bytes = 0;
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > ARCHIVE_MAX_BYTES) {
          await reader.cancel().catch(() => { /* 忽略 */ });
          throw new Error('文件过大，已放弃下载');
        }
        hash.update(value);
        let off = 0;
        while (off < value.length) off += fs.writeSync(fd, value, off, value.length - off);
      }
    } finally {
      fs.closeSync(fd);
    }
    this.logs.append(`[cosyee] 下载完成 ${fmtMB(bytes)}`);
    return hash.digest('hex');
  }

  private async extract(archive: string, outDir: string, signal: AbortSignal): Promise<void> {
    const env = this.env();
    // Windows 用系统自带的 bsdtar（能解 zip），避免 PATH 里 Git 的 GNU tar 不认盘符路径；macOS 的 tar 同样能解 zip
    const tar = this.platform() === 'win32'
      ? path.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
    const flags = archive.endsWith('.zip') ? '-xf' : '-xzf';
    const r = await this.run(tar, [flags, archive, '-C', outDir], signal, (l) => this.logs.append(l));
    if (r.code !== 0) {
      const detail = lastNonEmptyLine(r.stderr);
      throw new Error(detail ? `解压失败: ${detail}` : `解压失败（退出码 ${r.code}）`);
    }
  }

  /** 服务端退出时调用：中止下载（程序是整体换上的，中止不会留下半装的状态） */
  dispose(): void {
    this.abort?.abort();
    this.probe.abort();
  }
}
