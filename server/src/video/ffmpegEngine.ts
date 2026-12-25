// ffmpeg（含 ffprobe）的状态、检查最新版、托管安装与按需确保可用。
// 安装 / 更新 = 查 BtbN/FFmpeg-Builds 最新 release → 下载当前平台压缩包 → 校验 checksums.sha256
// → 系统 tar 解压取 bin/ffmpeg[.exe] 与 bin/ffprobe[.exe] → 试运行 → 原子替换到 <数据目录>/ffmpeg/bin。
// 系统 PATH 里已有的 ffmpeg/ffprobe 或 COSYEE_FFMPEG 指定的程序视为 custom，只显示不安装 / 不更新。
// macOS 没有 BtbN 预编译包：只认系统 PATH（提示 brew install ffmpeg）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchJsonLimited, LogBuffer } from '../components/common.js';
import {
  defaultStatFile,
  lastNonEmptyLine,
  readTextLimited,
  sanitizeLogLine,
} from '../cli/command.js';
import { CliVersionProbe } from '../cli/manager.js';
import { writeFileAtomic } from '../kiro/sanitize.js';
import { cosyeeHome } from '../paths.js';
import { VideoFailure } from './api.js';
import { type ProcResult, type RunProcessOpts, runProcess } from './proc.js';

export const FFMPEG_RELEASE_API = 'https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest';
const RELEASE_MAX_BYTES = 4 * 1024 * 1024;
const ARCHIVE_MAX_BYTES = 350 * 1024 * 1024;
const SUMS_MAX_BYTES = 1024 * 1024;
const INSTALL_TIMEOUT_MS = 20 * 60_000;
const VERSION_TIMEOUT_MS = 10_000;
const STALE_TMP_MS = 60 * 60_000;

const FFMPEG_NUM_VER_RE = /^(\d{1,4})\.(\d{1,4})(?:\.(\d{1,4}))?$/;
const WIN64_ASSET_RE = /^ffmpeg-n(\d+\.\d+)-latest-win64-gpl-\d+\.\d+\.zip$/;
const LINUX64_ASSET_RE = /^ffmpeg-n(\d+\.\d+)-latest-linux64-gpl-\d+\.\d+\.tar\.xz$/;
const LINUXARM64_ASSET_RE = /^ffmpeg-n(\d+\.\d+)-latest-linuxarm64-gpl-\d+\.\d+\.tar\.xz$/;
const ANY_RELEASE_ASSET_RE = /^ffmpeg-n(\d+\.\d+)-latest-(?:win64|linux64|linuxarm64)-gpl-\d+\.\d+\.(?:zip|tar\.xz)$/;

export type FfmpegSource = 'env' | 'managed' | 'path';

export interface FfmpegPair {
  ffmpeg: string;
  ffprobe: string;
}

export interface FfmpegLocation extends FfmpegPair {
  source: FfmpegSource;
  /** 不归本程序管理（环境变量指定或系统 PATH 安装），不安装也不更新 */
  custom: boolean;
}

export interface ResolveFfmpegOptions {
  env?: NodeJS.ProcessEnv;
  rootDir?: string;
  platform?: NodeJS.Platform;
}

export type FfmpegProcessRunner = (cmd: string, args: string[], opts?: RunProcessOpts) => Promise<ProcResult>;

export interface FfmpegEngineOptions {
  /** 托管安装目录，默认 <数据目录>/ffmpeg */
  rootDir?: () => string;
  env?: () => NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  /** 执行外部进程（ffmpeg/ffprobe -version 与解压用的 tar），默认走 proc.ts 的 runProcess */
  runProcess?: FfmpegProcessRunner;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => number;
}

export interface FfmpegJob {
  kind: 'install' | 'update';
  state: 'running' | 'failed';
  error: string | null;
}

export interface FfmpegEngineStatus {
  installed: boolean;
  custom: boolean;
  source: FfmpegSource | null;
  path: string | null;
  ffprobePath: string | null;
  version: string | null;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  job: FfmpegJob | null;
}

export interface FfmpegReleaseAsset {
  name: string;
  url: string;
  size: number | null;
  sha256: string | null;
}

export interface FfmpegRelease {
  version: string;
  assets: FfmpegReleaseAsset[];
}

export type FfmpegProgressCallback = (pct: number | null, detail: string) => void;

export function ffmpegExeName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

export function ffprobeExeName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
}

export function ffmpegRootDir(): string {
  return path.join(cosyeeHome(), 'ffmpeg');
}

export function managedFfmpegPaths(rootDir: string, platform: NodeJS.Platform): FfmpegPair {
  return {
    ffmpeg: path.join(rootDir, 'bin', ffmpegExeName(platform)),
    ffprobe: path.join(rootDir, 'bin', ffprobeExeName(platform)),
  };
}

function isRegularFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isRunnable(p: string, platform: NodeJS.Platform): boolean {
  if (!isRegularFile(p)) return false;
  if (platform === 'win32') return true;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExeOnPath(exe: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  for (const raw of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const dir = platform === 'win32' ? raw.trim().replace(/^"|"$/g, '') : raw;
    if (!dir || !path.isAbsolute(dir)) continue;
    const p = path.join(dir, exe);
    if (isRunnable(p, platform)) return p;
  }
  return null;
}

/** 按约定顺序解析 ffmpeg + ffprobe：COSYEE_FFMPEG → 托管安装 → 系统 PATH */
export function resolveFfmpeg(opts: ResolveFfmpegOptions = {}): FfmpegLocation | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const probeExe = ffprobeExeName(platform);

  const custom = env.COSYEE_FFMPEG?.trim();
  if (custom) {
    const sibling = path.join(path.dirname(custom), probeExe);
    const ffprobe = isRunnable(sibling, platform) ? sibling : (findExeOnPath(probeExe, env, platform) ?? sibling);
    return { ffmpeg: custom, ffprobe, source: 'env', custom: true };
  }

  const managed = managedFfmpegPaths(opts.rootDir ?? ffmpegRootDir(), platform);
  if (isRegularFile(managed.ffmpeg) && isRegularFile(managed.ffprobe)) {
    return { ...managed, source: 'managed', custom: false };
  }

  const sysFfmpeg = findExeOnPath(ffmpegExeName(platform), env, platform);
  if (!sysFfmpeg) return null;
  const sibling = path.join(path.dirname(sysFfmpeg), probeExe);
  const sysFfprobe = isRunnable(sibling, platform) ? sibling : findExeOnPath(probeExe, env, platform);
  if (!sysFfprobe) return null;
  return { ffmpeg: sysFfmpeg, ffprobe: sysFfprobe, source: 'path', custom: true };
}

/** 校验形如 7.1 或 7.1.1 的 ffmpeg 数字版本号 */
export function isFfmpegVersion(v: string): boolean {
  return FFMPEG_NUM_VER_RE.test(v.trim());
}

/** 比较 ffmpeg 版本号（a > b 返回 1，相等 0，a < b 返回 -1；非法按 0 处理） */
export function compareFfmpegVersion(a: string, b: string): number {
  const ma = FFMPEG_NUM_VER_RE.exec(a.trim());
  const mb = FFMPEG_NUM_VER_RE.exec(b.trim());
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const na = ma[i] ? Number(ma[i]) : 0;
    const nb = mb[i] ? Number(mb[i]) : 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

/** 解析 `ffmpeg -version` 首行的版本号（如 `ffmpeg version n7.1.1-14-gabc Copyright ...` → `7.1.1`） */
export function parseFfmpegVersion(output: string): string | null {
  const firstLine = output.split(/\r?\n/)[0] ?? '';
  const m = /\bffmpeg\s+version\s+n?(\d{1,4}\.\d{1,4}(?:\.\d{1,4})?)(?![\d.])/i.exec(firstLine);
  return m ? m[1]! : null;
}

/** 按平台和架构从 BtbN release 资产中匹配最新的 GPL 构建包；macOS 返回 null */
export function matchFfmpegAsset(
  assets: FfmpegReleaseAsset[],
  platform: NodeJS.Platform,
  arch: string,
): FfmpegReleaseAsset | null {
  let re: RegExp | null = null;
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    re = WIN64_ASSET_RE;
  } else if (platform === 'linux' && arch === 'x64') {
    re = LINUX64_ASSET_RE;
  } else if (platform === 'linux' && arch === 'arm64') {
    re = LINUXARM64_ASSET_RE;
  }
  if (!re) return null;

  let best: { asset: FfmpegReleaseAsset; version: string } | null = null;
  for (const asset of assets) {
    const m = re.exec(asset.name);
    if (!m) continue;
    const ver = m[1]!;
    if (!best || compareFfmpegVersion(ver, best.version) > 0) {
      best = { asset, version: ver };
    }
  }
  return best?.asset ?? null;
}

/** 解析 BtbN/FFmpeg-Builds 的 GitHub release JSON */
export function parseFfmpegRelease(data: unknown): FfmpegRelease {
  const o = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const assets: FfmpegReleaseAsset[] = [];
  let highestAssetVer: string | null = null;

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
    const m = ANY_RELEASE_ASSET_RE.exec(r.name);
    if (m && (!highestAssetVer || compareFfmpegVersion(m[1]!, highestAssetVer) > 0)) {
      highestAssetVer = m[1]!;
    }
  }

  let version = highestAssetVer;
  if (!version && typeof o.tag_name === 'string') {
    const tag = o.tag_name.trim().replace(/^[vn]/i, '');
    if (isFfmpegVersion(tag)) version = tag;
  }
  if (!version) throw new Error('检查最新版本失败：未找到有效的 FFmpeg 版本信息');
  return { version, assets };
}

/** 在 checksums.sha256（`<64 位 hex>  <文件名>`）里找指定文件的摘要 */
export function parseFfmpegChecksums(sums: string, fileName: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2] === fileName) return m[1]!.toLowerCase();
  }
  return null;
}

/** 在解压目录中查找 bin/ffmpeg[.exe] 与 bin/ffprobe[.exe]（支持一层顶层目录，不跟随符号链接） */
function findExtractedPair(dir: string, platform: NodeJS.Platform): FfmpegPair | null {
  const ffmpegName = ffmpegExeName(platform);
  const ffprobeName = ffprobeExeName(platform);
  const subdirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const base of [dir, ...subdirs.map((e) => path.join(dir, e.name))]) {
    try {
      const bin = path.join(base, 'bin');
      const ffmpeg = path.join(bin, ffmpegName);
      const ffprobe = path.join(bin, ffprobeName);
      if (
        fs.lstatSync(bin).isDirectory() &&
        fs.lstatSync(ffmpeg).isFile() &&
        fs.lstatSync(ffprobe).isFile()
      ) {
        return { ffmpeg, ffprobe };
      }
    } catch { /* 这一层没有：看下一个 */ }
  }
  return null;
}

/** 系统自带的 tar：Windows 用 %SystemRoot%\System32\tar.exe（bsdtar，能解 zip） */
function tarBin(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return 'tar';
  return path.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'tar.exe');
}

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

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('操作已取消'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('操作已取消'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

export class FfmpegEngine {
  private latest: string | null = null;
  private checkedAt: number | null = null;
  private checkError: string | null = null;
  private checking: Promise<FfmpegRelease> | null = null;
  private job: FfmpegJob | null = null;
  private running: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private readonly logs = new LogBuffer();
  private readonly probe: CliVersionProbe;
  private readonly progressListeners = new Set<FfmpegProgressCallback>();

  constructor(private readonly opts: FfmpegEngineOptions = {}) {
    this.probe = new CliVersionProbe({
      statFile: defaultStatFile,
      run: (p, signal) => this.run(p, ['-version'], signal),
      parse: parseFfmpegVersion,
      timeoutMs: VERSION_TIMEOUT_MS,
    });
  }

  /** 当前平台是否支持自动下载安装（macOS 无 BtbN 构建，不支持） */
  get installable(): boolean {
    const p = this.platform();
    const a = this.arch();
    if (p === 'win32') return a === 'x64' || a === 'arm64';
    if (p === 'linux') return a === 'x64' || a === 'arm64';
    return false;
  }

  private root(): string {
    return this.opts.rootDir ? this.opts.rootDir() : ffmpegRootDir();
  }

  private env(): NodeJS.ProcessEnv {
    return this.opts.env ? this.opts.env() : process.env;
  }

  private platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

  private arch(): string {
    return this.opts.arch ?? process.arch;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private fetchFn(): typeof globalThis.fetch {
    return this.opts.fetch ?? globalThis.fetch;
  }

  private run(
    cmd: string,
    args: string[],
    signal: AbortSignal,
    onLine?: (stream: 'stdout' | 'stderr', line: string) => void,
  ): Promise<ProcResult> {
    return (this.opts.runProcess ?? runProcess)(cmd, args, { env: { ...this.env() }, signal, onLine });
  }

  private versionFile(): string {
    return path.join(this.root(), 'version');
  }

  private readVersionFile(): string | null {
    try {
      const v = fs.readFileSync(this.versionFile(), 'utf8').trim().replace(/^[vn]/i, '');
      return isFfmpegVersion(v) ? v : null;
    } catch {
      return null;
    }
  }

  private emitProgress(pct: number | null, detail: string): void {
    for (const fn of this.progressListeners) {
      try { fn(pct, detail); } catch { /* 回调异常不影响安装 */ }
    }
  }

  /** 返回当前可用的 ffmpeg 与 ffprobe 路径；任一缺失返回 null */
  async locate(): Promise<FfmpegPair | null> {
    const loc = resolveFfmpeg({ env: this.env(), rootDir: this.root(), platform: this.platform() });
    if (!loc) return null;
    if (loc.source === 'env') {
      const hasFfmpeg = isRegularFile(loc.ffmpeg) || (await this.probe.read(loc.ffmpeg)) !== null;
      const hasFfprobe = isRegularFile(loc.ffprobe);
      if (!hasFfmpeg || !hasFfprobe) return null;
    }
    return { ffmpeg: loc.ffmpeg, ffprobe: loc.ffprobe };
  }

  /** 返回 ffmpeg 所在目录（供 yt-dlp 的 --ffmpeg-location 使用） */
  async binDir(): Promise<string | null> {
    const loc = await this.locate();
    return loc ? path.dirname(loc.ffmpeg) : null;
  }

  /** 确保 ffmpeg 与 ffprobe 可用：不存在时自动安装，正在安装时等待同一个任务；失败抛 VideoFailure(COMPONENT_MISSING) */
  async ensure(onProgress?: FfmpegProgressCallback, signal?: AbortSignal): Promise<FfmpegPair> {
    const existing = await this.locate();
    if (existing) return existing;
    if (this.platform() === 'darwin') {
      throw new VideoFailure(
        'COMPONENT_MISSING',
        '未找到 ffmpeg / ffprobe',
        'macOS 暂不提供自动下载，请在终端运行 brew install ffmpeg 后重试',
      );
    }
    if (signal?.aborted) {
      throw new VideoFailure('COMPONENT_MISSING', 'ffmpeg 安装已取消');
    }
    if (onProgress) this.progressListeners.add(onProgress);
    try {
      await waitWithSignal(this.install(), signal);
    } catch (e) {
      const msg = sanitizeLogLine(e instanceof Error ? e.message : String(e));
      throw new VideoFailure('COMPONENT_MISSING', `ffmpeg 未就绪：${msg}`, '请检查网络后在「本机组件」中安装或更新 FFmpeg');
    } finally {
      if (onProgress) this.progressListeners.delete(onProgress);
    }
    const located = await this.locate();
    if (!located) {
      throw new VideoFailure('COMPONENT_MISSING', '未找到可用的 ffmpeg / ffprobe 程序', '请在「本机组件」中重新安装 FFmpeg');
    }
    return located;
  }

  /** 当前状态；不访问网络，不抛错 */
  async status(): Promise<FfmpegEngineStatus> {
    const loc = resolveFfmpeg({ env: this.env(), rootDir: this.root(), platform: this.platform() });
    let installed = false;
    let version: string | null = null;
    if (loc?.source === 'managed') {
      installed = true;
      version = this.readVersionFile() ?? (await this.probe.read(loc.ffmpeg));
    } else if (loc) {
      version = await this.probe.read(loc.ffmpeg);
      installed = loc.source === 'path' || version !== null || isRegularFile(loc.ffmpeg);
    }
    const custom = loc?.custom ?? false;
    return {
      installed,
      custom,
      source: loc?.source ?? null,
      path: loc?.ffmpeg ?? null,
      ffprobePath: loc?.ffprobe ?? null,
      version,
      latest: this.latest,
      updateAvailable:
        installed && !custom && !!version && !!this.latest && compareFfmpegVersion(this.latest, version) > 0,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      job: this.job ? { ...this.job } : null,
    };
  }

  /** 查 GitHub 最新 release 并记下版本号；并发调用合并成一次请求 */
  private fetchRelease(): Promise<FfmpegRelease> {
    if (this.checking) return this.checking;
    const p = (async () => {
      try {
        const release = parseFfmpegRelease(
          await fetchJsonLimited(this.fetchFn(), FFMPEG_RELEASE_API, { maxBytes: RELEASE_MAX_BYTES }),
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
    if (this.latest !== null || !isFfmpegVersion(latest)) return;
    this.latest = latest;
    this.checkedAt = checkedAt;
  }

  log(from = 0): { lines: string[]; next: number } {
    return this.logs.read(from);
  }

  /** 安装或更新到最新版（同一时间只有一个）；结束才返回，失败抛错 */
  install(): Promise<void> {
    if (this.running) return this.running;
    if (this.platform() === 'darwin') {
      return Promise.reject(new Error('macOS 暂不提供 FFmpeg 预编译包，请运行 brew install ffmpeg 安装'));
    }
    const loc = resolveFfmpeg({ env: this.env(), rootDir: this.root(), platform: this.platform() });
    if (loc?.custom) {
      const why = loc.source === 'env' ? '已通过环境变量指定程序' : '系统里已安装 FFmpeg';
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
    const kind: FfmpegJob['kind'] = loc ? 'update' : 'install';
    this.job = { kind, state: 'running', error: null };
    const p = this.runInstall(ac.signal)
      .then(
        () => {
          this.job = null;
        },
        (e: unknown) => {
          let msg = sanitizeLogLine(e instanceof Error ? e.message : String(e));
          if (ac.signal.aborted) msg = timedOut ? '安装超时，已终止' : '安装已取消';
          this.logs.append(`[ffmpeg] 失败：${msg}`);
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

  /** 等价于 install()，与组件管理语义保持一致 */
  update(): Promise<void> {
    return this.install();
  }

  private async runInstall(signal: AbortSignal): Promise<void> {
    const platform = this.platform();
    const arch = this.arch();
    if (!this.installable) throw new Error(`当前平台（${platform}-${arch}）没有 FFmpeg 预编译包`);
    const root = this.root();
    const dest = managedFfmpegPaths(root, platform);

    this.logs.append('[ffmpeg] 查询最新版本');
    this.emitProgress(null, '查询 FFmpeg 最新版本');
    const { version, assets } = await this.fetchRelease();
    signal.throwIfAborted();

    const asset = matchFfmpegAsset(assets, platform, arch);
    if (!asset) throw new Error(`未找到适用于当前平台（${platform}-${arch}）的 FFmpeg 构建包`);
    const sumsAsset = assets.find((a) => a.name === 'checksums.sha256');
    if (!asset.sha256 && !sumsAsset) throw new Error('release 没有提供 SHA256 校验值，无法校验');

    // 本机已装且版本一致、两个程序都在且能运行则跳过
    if (
      isRegularFile(dest.ffmpeg) &&
      isRegularFile(dest.ffprobe) &&
      this.readVersionFile() === version &&
      (await this.probe.read(dest.ffmpeg, true)) !== null
    ) {
      this.logs.append(`[ffmpeg] 已是最新版 ${version}`);
      this.emitProgress(100, `FFmpeg 已是最新版 ${version}`);
      return;
    }

    fs.mkdirSync(root, { recursive: true });
    this.sweep(root, dest);
    const tmp = path.join(root, `tmp-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(tmp);
    try {
      let expected = asset.sha256;
      if (!expected) {
        this.emitProgress(null, '下载校验文件');
        const res = await this.get(sumsAsset!.url, signal);
        expected = parseFfmpegChecksums(await readTextLimited(res, SUMS_MAX_BYTES), asset.name);
        if (!expected) throw new Error(`checksums.sha256 里没有 ${asset.name} 的校验值`);
      }

      const archive = path.join(tmp, asset.name);
      this.logs.append(`[ffmpeg] 下载 ${asset.name}${asset.size ? `（${fmtMB(asset.size)}）` : ''}`);
      const sha = await this.download(asset.url, archive, asset.size, signal);
      if (sha !== expected) throw new Error('SHA256 校验失败，文件可能损坏或被篡改');
      this.logs.append('[ffmpeg] SHA256 校验通过，开始解压');
      this.emitProgress(null, '解压 FFmpeg');

      const extractDir = path.join(tmp, 'extract');
      fs.mkdirSync(extractDir);
      await this.extract(archive, extractDir, signal);

      const staged = findExtractedPair(extractDir, platform);
      if (!staged) {
        throw new Error(`压缩包里没有找到 bin/${ffmpegExeName(platform)} 或 bin/${ffprobeExeName(platform)}`);
      }
      if (platform !== 'win32') {
        fs.chmodSync(staged.ffmpeg, 0o755);
        fs.chmodSync(staged.ffprobe, 0o755);
      }

      this.emitProgress(null, '验证 FFmpeg 程序');
      const probeSig = AbortSignal.any([signal, AbortSignal.timeout(VERSION_TIMEOUT_MS)]);
      const p1 = await this.run(staged.ffmpeg, ['-version'], probeSig);
      if (p1.code !== 0 || !parseFfmpegVersion(p1.stdout)) throw new Error('下载到的 ffmpeg 无法运行');
      const p2 = await this.run(staged.ffprobe, ['-version'], probeSig);
      if (p2.code !== 0) throw new Error('下载到的 ffprobe 无法运行');
      signal.throwIfAborted();

      fs.mkdirSync(path.dirname(dest.ffmpeg), { recursive: true });
      replaceFile(staged.ffmpeg, dest.ffmpeg);
      replaceFile(staged.ffprobe, dest.ffprobe);
      this.probe.clear();
      try {
        writeFileAtomic(this.versionFile(), version + '\n');
      } catch (e) {
        fs.rmSync(this.versionFile(), { force: true });
        throw e;
      }
      this.logs.append(`[ffmpeg] 已安装 ${version}`);
      this.emitProgress(100, `FFmpeg ${version} 已就绪`);
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 下次安装时清理 */ }
    }
  }

  private sweep(root: string, dest: FfmpegPair): void {
    const remove = (p: string) => {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* 占用时忽略 */ }
    };
    try {
      for (const n of fs.readdirSync(root)) {
        const p = path.join(root, n);
        if (n.startsWith('tmp-') && Date.now() - fs.statSync(p).mtimeMs > STALE_TMP_MS) remove(p);
      }
      const binDir = path.dirname(dest.ffmpeg);
      const prefixes = [`${path.basename(dest.ffmpeg)}.old-`, `${path.basename(dest.ffprobe)}.old-`];
      for (const n of fs.readdirSync(binDir)) {
        if (prefixes.some((pre) => n.startsWith(pre))) remove(path.join(binDir, n));
      }
    } catch { /* 目录还不存在 */ }
  }

  /** 只接受 github.com 的 https 下载地址 */
  private async get(url: string, signal: AbortSignal): Promise<Response> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error('下载地址无效');
    }
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') throw new Error('下载地址不是 github.com 的 https 链接');
    const res = await this.fetchFn()(url, { headers: { 'user-agent': 'video-tools' }, signal });
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    return res;
  }

  /** 下载到 dest，边写边算 SHA256，并通知进度 */
  private async download(url: string, dest: string, fallbackSize: number | null, signal: AbortSignal): Promise<string> {
    const res = await this.get(url, signal);
    const headerLen = Number(res.headers.get('content-length'));
    if (headerLen > ARCHIVE_MAX_BYTES) throw new Error('文件过大，已放弃下载');
    if (!res.body) throw new Error('下载失败（响应没有内容）');
    const total = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : fallbackSize;
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(dest, 'w');
    let bytes = 0;
    let lastEmit = 0;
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
        const now = Date.now();
        if (now - lastEmit >= 200) {
          lastEmit = now;
          const pct = total ? Math.min(99, Math.floor((bytes / total) * 100)) : null;
          this.emitProgress(pct, total ? `下载 FFmpeg ${fmtMB(bytes)} / ${fmtMB(total)}` : `下载 FFmpeg ${fmtMB(bytes)}`);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    this.logs.append(`[ffmpeg] 下载完成 ${fmtMB(bytes)}`);
    this.emitProgress(100, `下载完成 ${fmtMB(bytes)}`);
    return hash.digest('hex');
  }

  private async extract(archive: string, outDir: string, signal: AbortSignal): Promise<void> {
    const tar = tarBin(this.env(), this.platform());
    const r = await this.run(tar, ['-xf', archive, '-C', outDir], signal, (_s, line) => this.logs.append(line));
    if (r.code !== 0) {
      const detail = lastNonEmptyLine(r.stderr);
      throw new Error(detail ? `解压失败: ${detail}` : `解压失败（退出码 ${r.code}）`);
    }
  }

  /** 服务端退出时调用：中止下载与版本探测 */
  dispose(): void {
    this.abort?.abort();
    this.probe.abort();
  }
}
