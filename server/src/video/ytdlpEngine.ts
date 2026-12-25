// yt-dlp 的状态、检查最新版、托管安装与按需确保可用。
// 安装 / 更新 = 查 yt-dlp/yt-dlp 最新 release → 下载当前平台裸可执行文件 → 校验 SHA2-256SUMS → 试运行
// → 原子替换 <数据目录>/yt-dlp/bin/yt-dlp[.exe]，版本号写进 <数据目录>/yt-dlp/version。
// 系统 PATH 里已有的 yt-dlp 或 COSYEE_YTDLP 指定的程序视为 custom，只显示不安装 / 不更新。
// 不在运行中自更新。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchJsonLimited, LogBuffer } from '../components/common.js';
import {
  defaultStatFile,
  readTextLimited,
  sanitizeLogLine,
} from '../cli/command.js';
import { CliVersionProbe } from '../cli/manager.js';
import { writeFileAtomic } from '../kiro/sanitize.js';
import { cosyeeHome } from '../paths.js';
import { VideoFailure } from './api.js';
import { type ProcResult, type RunProcessOpts, runProcess } from './proc.js';

export const YTDLP_RELEASE_API = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const RELEASE_MAX_BYTES = 4 * 1024 * 1024;
const BINARY_MAX_BYTES = 200 * 1024 * 1024;
const SUMS_MAX_BYTES = 1024 * 1024;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const VERSION_TIMEOUT_MS = 10_000;
const STALE_TMP_MS = 60 * 60_000;
const YTDLP_VERSION_RE = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:\.(\d{1,9}))?$/;

export type YtdlpSource = 'env' | 'managed' | 'path';

export interface YtdlpLocation {
  path: string;
  source: YtdlpSource;
  /** 不归本程序管理（环境变量指定或系统 PATH 安装），不安装也不更新 */
  custom: boolean;
}

export interface ResolveYtdlpOptions {
  env?: NodeJS.ProcessEnv;
  rootDir?: string;
  platform?: NodeJS.Platform;
}

export type YtdlpProcessRunner = (cmd: string, args: string[], opts?: RunProcessOpts) => Promise<ProcResult>;

export interface YtdlpEngineOptions {
  /** 托管安装目录，默认 <数据目录>/yt-dlp */
  rootDir?: () => string;
  env?: () => NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  /** 执行外部进程（yt-dlp --version），默认走 proc.ts 的 runProcess */
  runProcess?: YtdlpProcessRunner;
  platform?: NodeJS.Platform;
  arch?: string;
  now?: () => number;
}

export interface YtdlpJob {
  kind: 'install' | 'update';
  state: 'running' | 'failed';
  error: string | null;
}

export interface YtdlpEngineStatus {
  installed: boolean;
  custom: boolean;
  source: YtdlpSource | null;
  path: string | null;
  version: string | null;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  job: YtdlpJob | null;
}

export interface YtdlpReleaseAsset {
  name: string;
  url: string;
  size: number | null;
  sha256: string | null;
}

export interface YtdlpRelease {
  version: string;
  assets: YtdlpReleaseAsset[];
}

export type ProgressCallback = (pct: number | null, detail: string) => void;

export function ytdlpExeName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
}

export function ytdlpRootDir(): string {
  return path.join(cosyeeHome(), 'yt-dlp');
}

export function managedYtdlpPath(rootDir: string, platform: NodeJS.Platform): string {
  return path.join(rootDir, 'bin', ytdlpExeName(platform));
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

/** 在 PATH 里找 yt-dlp；忽略相对目录 */
function findOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const exe = ytdlpExeName(platform);
  for (const raw of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const dir = platform === 'win32' ? raw.trim().replace(/^"|"$/g, '') : raw;
    if (!dir || !path.isAbsolute(dir)) continue;
    const p = path.join(dir, exe);
    if (isRunnable(p, platform)) return p;
  }
  return null;
}

/** 按约定顺序解析 yt-dlp：COSYEE_YTDLP → 托管安装 → 系统 PATH */
export function resolveYtdlp(opts: ResolveYtdlpOptions = {}): YtdlpLocation | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const custom = env.COSYEE_YTDLP?.trim();
  if (custom) return { path: custom, source: 'env', custom: true };
  const managed = managedYtdlpPath(opts.rootDir ?? ytdlpRootDir(), platform);
  if (isRegularFile(managed)) return { path: managed, source: 'managed', custom: false };
  const system = findOnPath(env, platform);
  return system ? { path: system, source: 'path', custom: true } : null;
}

/** 当前平台对应的 yt-dlp release 资产名；无预编译包时返回 null */
export function ytdlpAssetName(platform: NodeJS.Platform, arch: string): string | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (platform === 'win32') return 'yt-dlp.exe';
  if (platform === 'darwin') return 'yt-dlp_macos';
  if (platform === 'linux') return arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
  return null;
}

/** 校验 yt-dlp 版本号（如 2025.03.31 或 2025.03.31.232728） */
export function isYtdlpVersion(v: string): boolean {
  return YTDLP_VERSION_RE.test(v.trim());
}

/** 比较 yt-dlp 版本号（a > b 返回 1，相等 0，a < b 返回 -1；非法按 0 处理） */
export function compareYtdlpVersion(a: string, b: string): number {
  const ma = YTDLP_VERSION_RE.exec(a.trim());
  const mb = YTDLP_VERSION_RE.exec(b.trim());
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 4; i++) {
    const na = ma[i] ? Number(ma[i]) : 0;
    const nb = mb[i] ? Number(mb[i]) : 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

/** 从 `yt-dlp --version` 输出中提取版本号 */
export function parseYtdlpVersion(output: string): string | null {
  const m = /\b(\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d{1,9})?)\b/.exec(output);
  return m ? m[1]! : null;
}

/** 解析 GitHub release JSON */
export function parseYtdlpRelease(data: unknown): YtdlpRelease {
  const o = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const version = typeof o.tag_name === 'string' ? o.tag_name.trim().replace(/^v/i, '') : '';
  if (!isYtdlpVersion(version)) throw new Error('检查最新版本失败：版本号格式不对');
  const assets: YtdlpReleaseAsset[] = [];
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

/** 在 SHA2-256SUMS（`<64 位 hex>  <文件名>`）里找指定文件的摘要 */
export function parseYtdlpChecksums(sums: string, fileName: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2] === fileName) return m[1]!.toLowerCase();
  }
  return null;
}

/** 原子替换 dest；Windows 上程序占用时先挪开旧文件，失败回滚 */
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

export class YtdlpEngine {
  private latest: string | null = null;
  private checkedAt: number | null = null;
  private checkError: string | null = null;
  private checking: Promise<YtdlpRelease> | null = null;
  private job: YtdlpJob | null = null;
  private running: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private readonly logs = new LogBuffer();
  private readonly probe: CliVersionProbe;
  private readonly progressListeners = new Set<ProgressCallback>();

  constructor(private readonly opts: YtdlpEngineOptions = {}) {
    this.probe = new CliVersionProbe({
      statFile: defaultStatFile,
      run: (p, signal) => this.run(p, ['--version'], signal),
      parse: parseYtdlpVersion,
      timeoutMs: VERSION_TIMEOUT_MS,
    });
  }

  private root(): string {
    return this.opts.rootDir ? this.opts.rootDir() : ytdlpRootDir();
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

  private run(cmd: string, args: string[], signal: AbortSignal): Promise<ProcResult> {
    return (this.opts.runProcess ?? runProcess)(cmd, args, { env: { ...this.env() }, signal });
  }

  private versionFile(): string {
    return path.join(this.root(), 'version');
  }

  private readVersionFile(): string | null {
    try {
      const v = fs.readFileSync(this.versionFile(), 'utf8').trim().replace(/^v/i, '');
      return isYtdlpVersion(v) ? v : null;
    } catch {
      return null;
    }
  }

  private emitProgress(pct: number | null, detail: string): void {
    for (const fn of this.progressListeners) {
      try { fn(pct, detail); } catch { /* 回调异常不影响安装 */ }
    }
  }

  /** 返回当前可用的 yt-dlp 路径；不存在返回 null */
  async locate(): Promise<string | null> {
    const loc = resolveYtdlp({ env: this.env(), rootDir: this.root(), platform: this.platform() });
    if (!loc) return null;
    if (loc.source === 'env') {
      if (!isRegularFile(loc.path) && (await this.probe.read(loc.path)) === null) return null;
    }
    return loc.path;
  }

  /** 确保 yt-dlp 可用：不存在时自动安装，正在安装时等待同一个任务；失败抛 VideoFailure(COMPONENT_MISSING) */
  async ensure(onProgress?: ProgressCallback, signal?: AbortSignal): Promise<string> {
    const existing = await this.locate();
    if (existing) return existing;
    if (signal?.aborted) {
      throw new VideoFailure('COMPONENT_MISSING', 'yt-dlp 安装已取消');
    }
    if (onProgress) this.progressListeners.add(onProgress);
    try {
      await waitWithSignal(this.install(), signal);
    } catch (e) {
      const msg = sanitizeLogLine(e instanceof Error ? e.message : String(e));
      throw new VideoFailure('COMPONENT_MISSING', `yt-dlp 未就绪：${msg}`, '请检查网络后在「本机组件」中安装或更新 yt-dlp');
    } finally {
      if (onProgress) this.progressListeners.delete(onProgress);
    }
    const located = await this.locate();
    if (!located) {
      throw new VideoFailure('COMPONENT_MISSING', '未找到可用的 yt-dlp 程序', '请在「本机组件」中重新安装 yt-dlp');
    }
    return located;
  }

  /** 当前状态；不访问网络，不抛错 */
  async status(): Promise<YtdlpEngineStatus> {
    const loc = resolveYtdlp({ env: this.env(), rootDir: this.root(), platform: this.platform() });
    let installed = false;
    let version: string | null = null;
    if (loc?.source === 'managed') {
      installed = true;
      version = this.readVersionFile() ?? (await this.probe.read(loc.path));
    } else if (loc) {
      version = await this.probe.read(loc.path);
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
        installed && !custom && !!version && !!this.latest && compareYtdlpVersion(this.latest, version) > 0,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      job: this.job ? { ...this.job } : null,
    };
  }

  /** 查 GitHub 最新 release 并记下版本号；并发调用合并成一次请求 */
  private fetchRelease(): Promise<YtdlpRelease> {
    if (this.checking) return this.checking;
    const p = (async () => {
      try {
        const release = parseYtdlpRelease(
          await fetchJsonLimited(this.fetchFn(), YTDLP_RELEASE_API, { maxBytes: RELEASE_MAX_BYTES }),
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
    if (this.latest !== null || !isYtdlpVersion(latest)) return;
    this.latest = latest;
    this.checkedAt = checkedAt;
  }

  log(from = 0): { lines: string[]; next: number } {
    return this.logs.read(from);
  }

  /** 安装或更新到最新版（同一时间只有一个）；结束才返回，失败抛错 */
  install(): Promise<void> {
    if (this.running) return this.running;
    const loc = resolveYtdlp({ env: this.env(), rootDir: this.root(), platform: this.platform() });
    if (loc?.custom) {
      const why = loc.source === 'env' ? '已通过环境变量指定程序' : '系统里已安装 yt-dlp';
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
    const kind: YtdlpJob['kind'] = loc ? 'update' : 'install';
    this.job = { kind, state: 'running', error: null };
    const p = this.runInstall(ac.signal)
      .then(
        () => {
          this.job = null;
        },
        (e: unknown) => {
          let msg = sanitizeLogLine(e instanceof Error ? e.message : String(e));
          if (ac.signal.aborted) msg = timedOut ? '安装超时，已终止' : '安装已取消';
          this.logs.append(`[yt-dlp] 失败：${msg}`);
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
    const name = ytdlpAssetName(platform, arch);
    if (!name) throw new Error(`当前平台（${platform}-${arch}）没有 yt-dlp 预编译程序`);
    const root = this.root();
    const dest = managedYtdlpPath(root, platform);

    this.logs.append('[yt-dlp] 查询最新版本');
    this.emitProgress(null, '查询 yt-dlp 最新版本');
    const { version, assets } = await this.fetchRelease();
    signal.throwIfAborted();

    if (isRegularFile(dest) && (await this.probe.read(dest, true)) === version) {
      writeFileAtomic(this.versionFile(), version + '\n');
      this.logs.append(`[yt-dlp] 已是最新版 ${version}`);
      this.emitProgress(100, `yt-dlp 已是最新版 ${version}`);
      return;
    }

    const asset = assets.find((a) => a.name === name);
    if (!asset) throw new Error(`${version} 没有适用于当前平台的程序（${name}）`);
    const sumsAsset = assets.find((a) => a.name === 'SHA2-256SUMS');
    if (!asset.sha256 && !sumsAsset) throw new Error('release 没有提供 SHA256 校验值，无法校验');

    fs.mkdirSync(root, { recursive: true });
    this.sweep(root, dest);
    const tmp = path.join(root, `tmp-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(tmp);
    try {
      let expected = asset.sha256;
      if (!expected) {
        this.emitProgress(null, '下载校验文件');
        const res = await this.get(sumsAsset!.url, signal);
        expected = parseYtdlpChecksums(await readTextLimited(res, SUMS_MAX_BYTES), name);
        if (!expected) throw new Error(`SHA2-256SUMS 里没有 ${name} 的校验值`);
      }

      const staged = path.join(tmp, ytdlpExeName(platform));
      this.logs.append(`[yt-dlp] 下载 ${name}${asset.size ? `（${fmtMB(asset.size)}）` : ''}`);
      const sha = await this.download(asset.url, staged, asset.size, signal);
      if (sha !== expected) throw new Error('SHA256 校验失败，文件可能损坏或被篡改');
      this.logs.append('[yt-dlp] SHA256 校验通过');
      this.emitProgress(100, '校验通过，验证程序');

      if (platform !== 'win32') fs.chmodSync(staged, 0o755);

      const probe = await this.run(staged, ['--version'], AbortSignal.any([signal, AbortSignal.timeout(VERSION_TIMEOUT_MS)]));
      if (probe.code !== 0 || !parseYtdlpVersion(probe.stdout)) throw new Error('下载到的 yt-dlp 无法运行');
      signal.throwIfAborted();

      fs.mkdirSync(path.dirname(dest), { recursive: true });
      replaceFile(staged, dest);
      this.probe.clear();
      try {
        writeFileAtomic(this.versionFile(), version + '\n');
      } catch (e) {
        fs.rmSync(this.versionFile(), { force: true });
        throw e;
      }
      this.logs.append(`[yt-dlp] 已安装 ${version}`);
      this.emitProgress(100, `yt-dlp ${version} 已就绪`);
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 下次安装时清理 */ }
    }
  }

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
    if (headerLen > BINARY_MAX_BYTES) throw new Error('文件过大，已放弃下载');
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
        if (bytes > BINARY_MAX_BYTES) {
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
          this.emitProgress(pct, total ? `下载 yt-dlp ${fmtMB(bytes)} / ${fmtMB(total)}` : `下载 yt-dlp ${fmtMB(bytes)}`);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    this.logs.append(`[yt-dlp] 下载完成 ${fmtMB(bytes)}`);
    this.emitProgress(100, `下载完成 ${fmtMB(bytes)}`);
    return hash.digest('hex');
  }

  /** 服务端退出时调用：中止下载与版本探测 */
  dispose(): void {
    this.abort?.abort();
    this.probe.abort();
  }
}
