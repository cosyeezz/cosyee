// 安卓模拟器组件的安装：SDK 套件（platform-tools / emulator / platform / Google Play 系统镜像，走腾讯镜像）
// 以及两个可选部件 scrcpy（GitHub release）和 Android Studio（Google 官方）。
// 套件装到标准 SDK 目录，与 Android Studio 共用；只升级不降级；有模拟器或投屏在运行时不动文件。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ComponentPart, ComponentStatus } from '@cosyee/shared';
import { readTextLimited } from '../delegate/cliCommon.js';
import { errText, fetchJsonLimited, LogBuffer } from '../components/common.js';
import { HttpError } from '../workspaces.js';
import { runProcess } from '../video/proc.js';
import { downloadFile, extractArchive, replaceDir, singleTopDir, type Runner } from './download.js';
import { hostId, minEmulatorFor, packageXml, pickSuite, REPO_URL, SYSIMG_URL, type Suite, type SuiteItem } from './repo.js';
import { adbPath, compareVersions, exeName, findOnPath, hostAbi, installedSystemImages, packageDir, readPackageRevision, type SdkEnv } from './sdk.js';

export const MIRROR_HOSTS = ['mirrors.cloud.tencent.com'] as const;
export const GITHUB_HOSTS = ['github.com', 'githubusercontent.com'] as const;
export const STUDIO_HOSTS = ['gvt1.com', 'dl.google.com'] as const;

export const SCRCPY_RELEASE_API = 'https://api.github.com/repos/Genymobile/scrcpy/releases/latest';
export const STUDIO_RELEASES_URL = 'https://jb.gg/android-studio-releases-list.xml';

const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 60_000;
const SUITE_TIMEOUT_MS = 3 * 60 * 60_000;
const PART_TIMEOUT_MS = 2 * 60 * 60_000;
const TMP_DIR = '.cosyee-tmp';
const VERSION_FILE = '.cosyee-version';

type Job = NonNullable<ComponentStatus['job']>;
export type PartId = 'scrcpy' | 'studio';
export const PART_IDS: readonly PartId[] = ['scrcpy', 'studio'];

export interface InstallerOpts {
  /** cosyeeHome()：scrcpy 装在 <home>/scrcpy */
  home: string;
  env: SdkEnv;
  arch?: string;
  root: () => string;
  /** 正在运行的模拟器 + 投屏数；>0 时不装套件 */
  busy: () => Promise<number>;
  runner?: Runner;
  fetch?: typeof fetch;
  now?: () => number;
}

// ---------- scrcpy release ----------

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
  sha256: string | null;
}

export interface ScrcpyRelease {
  version: string;
  asset: ReleaseAsset;
}

/** scrcpy 官方包的文件名后缀：macos-aarch64 / macos-x86_64 / win64 / winarm64 / linux-x86_64 */
export function scrcpyAssetKey(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'darwin') return arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64';
  if (platform === 'win32') return arch === 'arm64' ? 'winarm64' : arch === 'ia32' ? 'win32' : 'win64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x86_64';
  return null;
}

export function parseScrcpyRelease(data: unknown, platform: NodeJS.Platform, arch: string): ScrcpyRelease {
  const d = (data ?? {}) as { tag_name?: unknown; assets?: unknown };
  const tag = typeof d.tag_name === 'string' ? d.tag_name.trim() : '';
  const version = tag.replace(/^v/, '');
  if (!/^\d+(\.\d+){1,3}$/.test(version)) throw new Error('scrcpy 最新版本号读不出来');
  const key = scrcpyAssetKey(platform, arch);
  if (!key) throw new Error(`scrcpy 没有本机平台（${platform}-${arch}）的官方包`);
  const assets = Array.isArray(d.assets) ? d.assets : [];
  for (const raw of assets) {
    const a = raw as { name?: unknown; browser_download_url?: unknown; size?: unknown; digest?: unknown };
    if (typeof a.name !== 'string' || typeof a.browser_download_url !== 'string') continue;
    if (a.name !== `scrcpy-${key}-${tag}.tar.gz` && a.name !== `scrcpy-${key}-${tag}.zip`) continue;
    const digest = typeof a.digest === 'string' ? /^sha256:([0-9a-f]{64})$/i.exec(a.digest)?.[1]?.toLowerCase() ?? null : null;
    return {
      version,
      asset: { name: a.name, url: a.browser_download_url, size: typeof a.size === 'number' ? a.size : 0, sha256: digest },
    };
  }
  throw new Error(`scrcpy ${version} 没有 ${key} 的安装包`);
}

/** SHA256SUMS.txt：`<hash>  <file>` 每行一个 */
export function sha256From(sums: string, file: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (m && m[2] === file) return m[1]!.toLowerCase();
  }
  return null;
}

// ---------- Android Studio ----------

export interface StudioRelease {
  /** 2026.2.3.6 */
  version: string;
  /** 不带 AI- 前缀的 build 号，用于比较 */
  build: string;
  name: string;
  url: string;
  sha256: string;
}

const xmlText = (xml: string, tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1]?.trim() ?? null;

/** Mac 用 dmg，Windows 用 zip（免安装、不要管理员权限） */
export function studioFileSuffix(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'darwin') return arch === 'arm64' ? '-mac_arm.dmg' : '-mac.dmg';
  if (platform === 'win32') return '-windows.zip';
  return null;
}

/** JetBrains 维护的 Android Studio 发布列表里取第一个正式版（列表按时间倒序） */
export function parseStudioReleases(xml: string, platform: NodeJS.Platform, arch: string): StudioRelease {
  const suffix = studioFileSuffix(platform, arch);
  if (!suffix) throw new Error(`Android Studio 没有本机平台（${platform}）的安装包`);
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const item = m[1]!;
    if (xmlText(item, 'channel') !== 'Release') continue;
    const version = xmlText(item, 'version');
    const build = xmlText(item, 'build');
    if (!version || !build) continue;
    for (const d of item.matchAll(/<download>([\s\S]*?)<\/download>/g)) {
      const link = xmlText(d[1]!, 'link');
      const sum = xmlText(d[1]!, 'checksum');
      if (link && sum && link.endsWith(suffix) && /^[0-9a-f]{64}$/i.test(sum)) {
        return { version, build: build.replace(/^AI-/, ''), name: xmlText(item, 'name') ?? version, url: link, sha256: sum.toLowerCase() };
      }
    }
  }
  throw new Error('Android Studio 发布列表里没有本机可用的正式版');
}

export interface StudioLocation {
  dir: string;
  /** Cosyee 管理的位置（~/Applications、%LOCALAPPDATA%\Programs）；其它位置只显示 */
  managed: boolean;
}

export function studioManagedDir(e: SdkEnv): string | null {
  if (e.platform === 'darwin') return path.join(e.home, 'Applications', 'Android Studio.app');
  if (e.platform === 'win32') {
    const local = e.env.LOCALAPPDATA?.trim() || path.win32.join(e.home, 'AppData', 'Local');
    return path.win32.join(local, 'Programs', 'android-studio');
  }
  return null;
}

export function findStudio(e: SdkEnv, exists: (p: string) => boolean = fs.existsSync): StudioLocation | null {
  const managed = studioManagedDir(e);
  if (managed && exists(managed)) return { dir: managed, managed: true };
  const others: string[] = [];
  if (e.platform === 'darwin') others.push('/Applications/Android Studio.app');
  if (e.platform === 'win32') {
    const pf = e.env.ProgramFiles?.trim() || 'C:\\Program Files';
    others.push(path.win32.join(pf, 'Android', 'Android Studio'));
  }
  const hit = others.find((p) => exists(p));
  return hit ? { dir: hit, managed: false } : null;
}

/** 读安装目录的 product-info.json：显示版本和 build 号 */
export function readStudioInfo(loc: StudioLocation, platform: NodeJS.Platform): { version: string | null; build: string | null } {
  const file = platform === 'darwin' ? path.join(loc.dir, 'Contents', 'Resources', 'product-info.json') : path.join(loc.dir, 'product-info.json');
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown; buildNumber?: unknown };
    return {
      version: typeof j.version === 'string' ? j.version : null,
      build: typeof j.buildNumber === 'string' ? j.buildNumber.replace(/^AI-/, '') : null,
    };
  } catch {
    return { version: null, build: null };
  }
}

// ---------- 其它 ----------

const fmtMB = (n: number) => `${(n / 1024 / 1024).toFixed(n >= 100 * 1024 * 1024 ? 0 : 1)} MB`;

/** 目录（或最近存在的上级目录）所在磁盘的可用字节数；读不出返回 null */
export function freeBytes(dir: string): number | null {
  let d = path.resolve(dir);
  for (;;) {
    try {
      const s = fs.statfsSync(d);
      return s.bavail * s.bsize;
    } catch {
      const up = path.dirname(d);
      if (up === d) return null;
      d = up;
    }
  }
}

/** 套件里需要下载的包：本地没有或比远端旧（不降级） */
export function suiteToInstall(suite: Suite, root: string): SuiteItem[] {
  return [suite.platformTools, suite.emulator, suite.platform, suite.sysImage].filter((it) => {
    const local = readPackageRevision(packageDir(root, it.pkg.path));
    return !local || compareVersions(local, it.pkg.revision) < 0;
  });
}

interface PartState {
  latest: string | null;
  /** Studio：最新版 build 号 */
  latestBuild?: string | null;
  job: Job | null;
  running: Promise<void> | null;
}

export class AndroidInstaller {
  private readonly o: InstallerOpts;
  private readonly runner: Runner;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly logs = new LogBuffer();
  private suite: Suite | null = null;
  private latest: string | null = null;
  private checkedAt: number | null = null;
  private checkError: string | null = null;
  private checking: Promise<Suite> | null = null;
  private job: Job | null = null;
  private running: Promise<void> | null = null;
  private readonly parts: Record<PartId, PartState> = {
    scrcpy: { latest: null, job: null, running: null },
    studio: { latest: null, latestBuild: null, job: null, running: null },
  };
  private readonly aborts = new Set<AbortController>();

  constructor(o: InstallerOpts) {
    this.o = o;
    this.runner = o.runner ?? runProcess;
    this.fetchFn = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
  }

  private get platform(): NodeJS.Platform {
    return this.o.env.platform;
  }

  private get arch(): string {
    return this.o.arch ?? process.arch;
  }

  // ---------- 状态 ----------

  /** 套件状态：不联网、不抛错 */
  status(): {
    installed: boolean;
    version: string | null;
    latest: string | null;
    updateAvailable: boolean;
    checkedAt: number | null;
    checkError: string | null;
    job: Job | null;
  } {
    const root = this.o.root();
    const has = (p: string) => fs.existsSync(p);
    const emulatorVersion = readPackageRevision(packageDir(root, 'emulator'));
    const toolsVersion = readPackageRevision(packageDir(root, 'platform-tools'));
    const installed =
      has(adbPath(root, this.platform)) &&
      has(path.join(root, 'emulator', exeName('emulator', this.platform))) &&
      installedSystemImages(root).length > 0;
    let updateAvailable = false;
    if (installed && this.suite) {
      const newer = (local: string | null, it: SuiteItem) => !local || compareVersions(it.pkg.revision, local) > 0;
      updateAvailable = newer(emulatorVersion, this.suite.emulator) || newer(toolsVersion, this.suite.platformTools);
    } else if (installed && emulatorVersion && this.latest) {
      updateAvailable = compareVersions(this.latest, emulatorVersion) > 0;
    }
    return {
      installed,
      version: emulatorVersion,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      job: this.job ? { ...this.job } : null,
    };
  }

  scrcpyDir(): string {
    return path.join(this.o.home, 'scrcpy');
  }

  private scrcpyPart(): ComponentPart {
    const st = this.parts.scrcpy;
    const managedExe = path.join(this.scrcpyDir(), exeName('scrcpy', this.platform));
    const base = { id: 'scrcpy', name: 'scrcpy（投屏）', kind: 'dep' as const, latest: st.latest, job: st.job ? { ...st.job } : null };
    if (fs.existsSync(managedExe)) {
      let version: string | null = null;
      try {
        version = fs.readFileSync(path.join(this.scrcpyDir(), VERSION_FILE), 'utf8').trim() || null;
      } catch { /* 没有版本文件 */ }
      return {
        ...base,
        installed: true,
        version,
        updateAvailable: Boolean(version && st.latest && compareVersions(st.latest, version) > 0),
      };
    }
    const sys = findOnPath('scrcpy', this.o.env);
    if (sys) {
      return {
        ...base,
        installed: true,
        version: null,
        updateAvailable: false,
        system: true,
        note: `用的是系统里已装的 ${sys}，由系统包管理器更新`,
      };
    }
    return { ...base, installed: false, version: null, updateAvailable: false, note: '远程投屏需要它' };
  }

  private studioPart(): ComponentPart {
    const st = this.parts.studio;
    const base = { id: 'studio', name: 'Android Studio（可选）', kind: 'dep' as const, latest: st.latest, job: st.job ? { ...st.job } : null };
    const loc = findStudio(this.o.env);
    if (!loc) {
      return { ...base, installed: false, version: null, updateAvailable: false, note: '约 1.5 GB，从 Google 官方下载，国内可能较慢；只用模拟器不需要装' };
    }
    const info = readStudioInfo(loc, this.platform);
    if (!loc.managed) {
      return { ...base, installed: true, version: info.version, updateAvailable: false, system: true, note: `装在 ${loc.dir}，请在 Android Studio 里更新` };
    }
    return {
      ...base,
      installed: true,
      version: info.version,
      updateAvailable: Boolean(info.build && st.latestBuild && compareVersions(st.latestBuild, info.build) > 0),
    };
  }

  partStatus(): ComponentPart[] {
    const out: ComponentPart[] = [this.scrcpyPart()];
    if (studioFileSuffix(this.platform, this.arch)) out.push(this.studioPart());
    return out;
  }

  log(from = 0): { lines: string[]; next: number } {
    return this.logs.read(from);
  }

  // ---------- 检查 ----------

  private async fetchText(url: string, signal?: AbortSignal): Promise<string> {
    const sig = AbortSignal.any([AbortSignal.timeout(MANIFEST_TIMEOUT_MS), ...(signal ? [signal] : [])]);
    const res = await this.fetchFn(url, { headers: { 'User-Agent': 'cosyee' }, redirect: 'follow', signal: sig });
    if (!res.ok) throw new Error(`读取清单失败（HTTP ${res.status}）：${url}`);
    return readTextLimited(res, MANIFEST_MAX_BYTES);
  }

  /** 拉腾讯镜像的两份清单并选出套件；并发调用合并 */
  private fetchSuite(signal?: AbortSignal): Promise<Suite> {
    if (this.checking) return this.checking;
    const p = (async () => {
      try {
        const [repo, sys] = await Promise.all([this.fetchText(REPO_URL, signal), this.fetchText(SYSIMG_URL, signal)]);
        const suite = pickSuite(repo, sys, hostId(this.platform, this.arch), hostAbi(this.platform, this.arch));
        this.suite = suite;
        this.latest = suite.emulator.pkg.revision;
        this.checkedAt = this.now();
        this.checkError = null;
        return suite;
      } catch (e) {
        this.checkError = errText(e);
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

  private async fetchScrcpy(): Promise<ScrcpyRelease> {
    const r = parseScrcpyRelease(await fetchJsonLimited(this.fetchFn, SCRCPY_RELEASE_API, { maxBytes: 4 * 1024 * 1024 }), this.platform, this.arch);
    this.parts.scrcpy.latest = r.version;
    return r;
  }

  private async fetchStudio(signal?: AbortSignal): Promise<StudioRelease> {
    const r = parseStudioReleases(await this.fetchText(STUDIO_RELEASES_URL, signal), this.platform, this.arch);
    this.parts.studio.latest = r.version;
    this.parts.studio.latestBuild = r.build;
    return r;
  }

  /** 查套件最新版（失败抛错）；顺带查已装部件的最新版（失败不影响结果） */
  async check(): Promise<void> {
    const extra: Promise<unknown>[] = [];
    for (const p of this.partStatus()) {
      if (!p.installed || p.system) continue;
      extra.push((p.id === 'scrcpy' ? this.fetchScrcpy() : this.fetchStudio()).catch(() => null));
    }
    await Promise.all([this.fetchSuite(), ...extra]);
  }

  restore(latest: string, checkedAt: number): void {
    if (this.latest !== null || !/^\d+(\.\d+)*$/.test(latest)) return;
    this.latest = latest;
    this.checkedAt = checkedAt;
  }

  // ---------- 任务 ----------

  /** 套件正在安装 / 更新（这期间不启动模拟器） */
  suiteBusy(): boolean {
    return this.running !== null;
  }

  private anyRunning(): boolean {
    return Boolean(this.running || this.parts.scrcpy.running || this.parts.studio.running);
  }

  /** 统一的任务外壳：超时、取消、失败原因 */
  private runJob(label: string, timeoutMs: number, fn: (signal: AbortSignal) => Promise<void>, setJob: (j: Job | null) => void, kind: Job['kind']): Promise<void> {
    const ac = new AbortController();
    this.aborts.add(ac);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);
    timer.unref?.();
    this.logs.reset();
    setJob({ kind, state: 'running', error: null });
    return fn(ac.signal)
      .then(
        () => setJob(null),
        (e: unknown) => {
          let msg = errText(e);
          if (ac.signal.aborted) msg = timedOut ? '安装超时，已终止' : '安装已取消';
          this.logs.append(`[${label}] 失败：${msg}`);
          setJob({ kind, state: 'failed', error: msg });
          throw new Error(msg);
        },
      )
      .finally(() => {
        clearTimeout(timer);
        this.aborts.delete(ac);
      });
  }

  /** 安装或更新套件；结束才返回，失败抛错 */
  install(): Promise<void> {
    if (this.running) return this.running;
    if (this.anyRunning()) return Promise.reject(new HttpError(409, '另一个部件正在安装，等它结束再试'));
    const kind: Job['kind'] = this.status().installed ? 'update' : 'install';
    const p = this.runJob('android', SUITE_TIMEOUT_MS, (s) => this.runSuite(s), (j) => (this.job = j), kind).finally(() => {
      this.running = null;
    });
    this.running = p;
    return p;
  }

  private async runSuite(signal: AbortSignal): Promise<void> {
    const busy = await this.o.busy();
    if (busy > 0) throw new Error(`有 ${busy} 个模拟器或投屏在运行，先关掉再安装 / 更新`);
    const root = this.o.root();
    this.logs.append('[android] 读取腾讯镜像的 SDK 清单');
    const suite = await this.fetchSuite(signal);
    signal.throwIfAborted();
    const localEmu = readPackageRevision(packageDir(root, 'emulator'));
    const min = minEmulatorFor(suite.sysImage.pkg);
    if (min && compareVersions(suite.emulator.pkg.revision, min) < 0 && (!localEmu || compareVersions(localEmu, min) < 0)) {
      throw new Error(`系统镜像要求模拟器 ≥ ${min}，镜像里的最新版只有 ${suite.emulator.pkg.revision}`);
    }
    const todo = suiteToInstall(suite, root);
    for (const it of [suite.platformTools, suite.emulator, suite.platform, suite.sysImage]) {
      if (!todo.includes(it)) this.logs.append(`[android] ${it.label} 已是 ${readPackageRevision(packageDir(root, it.pkg.path))}，跳过`);
    }
    if (todo.length === 0) {
      this.logs.append('[android] 全部已是最新');
      return;
    }
    const total = todo.reduce((n, it) => n + it.archive.size, 0);
    const free = freeBytes(root);
    const need = Math.ceil(total * 2.5) + 1024 ** 3;
    if (free !== null && free < need) throw new Error(`磁盘空间不够：需要约 ${fmtMB(need)}，${root} 所在磁盘只剩 ${fmtMB(free)}`);
    this.logs.append(`[android] 需要下载 ${todo.length} 个包，共 ${fmtMB(total)}`);

    const tmp = path.join(root, TMP_DIR);
    // 上次中断留下的残片一律删掉，从 0 下
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    try {
      for (const it of todo) {
        signal.throwIfAborted();
        await this.installPackage(it, root, tmp, signal);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    this.logs.append('[android] 安装完成');
  }

  private progress(label: string) {
    let lastPct = -10;
    return (done: number, total: number | null) => {
      if (!total) return;
      const pct = Math.floor((done / total) * 100);
      if (pct >= lastPct + 10 || done === total) {
        lastPct = pct;
        this.logs.append(`[${label}] 下载 ${pct}%（${fmtMB(done)} / ${fmtMB(total)}）`);
      }
    };
  }

  private async installPackage(it: SuiteItem, root: string, tmp: string, signal: AbortSignal): Promise<void> {
    const local = readPackageRevision(packageDir(root, it.pkg.path));
    this.logs.append(`[android] ${it.label}：${local ? `${local} → ` : ''}${it.pkg.revision}（${fmtMB(it.archive.size)}）`);
    const safe = it.pkg.path.replace(/[^\w.-]+/g, '_');
    const archive = path.join(tmp, `${safe}.zip`);
    await downloadFile(it.url, archive, {
      fetch: this.fetchFn,
      signal,
      algo: 'sha1',
      expect: it.archive.sha1,
      size: it.archive.size,
      hosts: MIRROR_HOSTS,
      onProgress: this.progress('android'),
    });
    this.logs.append(`[android] SHA1 校验通过，解压 ${it.label}`);
    const out = path.join(tmp, `x-${safe}`);
    await extractArchive(archive, out, { runner: this.runner, env: this.o.env.env, platform: this.platform, signal });
    fs.rmSync(archive, { force: true });
    const top = singleTopDir(out);
    fs.writeFileSync(path.join(top, 'package.xml'), packageXml(it.pkg, it.namespaces));
    signal.throwIfAborted();
    if (it.pkg.path === 'platform-tools' && this.platform === 'win32') {
      // Windows 上 adb.exe 在运行时目录换不掉
      const adb = adbPath(root, this.platform);
      if (fs.existsSync(adb)) await this.runner(adb, ['kill-server'], { timeoutMs: 15_000 }).catch(() => null);
    }
    replaceDir(top, packageDir(root, it.pkg.path));
    fs.rmSync(out, { recursive: true, force: true });
    this.logs.append(`[android] ${it.label} ${it.pkg.revision} 已装好`);
  }

  // ---------- 部件 ----------

  private requirePart(id: string): PartId {
    if (!(PART_IDS as readonly string[]).includes(id) || (id === 'studio' && !studioFileSuffix(this.platform, this.arch))) {
      throw new HttpError(404, '没有这个部件');
    }
    return id as PartId;
  }

  /** 发起部件安装，后台跑 */
  installPart(id: string): void {
    const partId = this.requirePart(id);
    const st = this.parts[partId];
    if (st.running) return;
    const cur = this.partStatus().find((p) => p.id === partId)!;
    if (cur.system) throw new HttpError(409, cur.note ?? '用的是系统里已装的，不由 Cosyee 管理');
    if (this.anyRunning()) throw new HttpError(409, '另一个部件正在安装，等它结束再试');
    const run = partId === 'scrcpy' ? (s: AbortSignal) => this.runScrcpy(s) : (s: AbortSignal) => this.runStudio(s);
    const p = this.runJob(partId, PART_TIMEOUT_MS, run, (j) => (st.job = j), cur.installed ? 'update' : 'install').finally(() => {
      st.running = null;
    });
    p.catch(() => { /* 失败原因在 job 里 */ });
    st.running = p;
  }

  async waitPart(id: string): Promise<void> {
    const st = this.parts[this.requirePart(id)];
    await st.running?.catch(() => null);
  }

  private async runScrcpy(signal: AbortSignal): Promise<void> {
    this.logs.append('[scrcpy] 查询最新版本');
    const rel = await this.fetchScrcpy();
    let sha = rel.asset.sha256;
    if (!sha) {
      const sumsUrl = rel.asset.url.replace(/[^/]+$/, 'SHA256SUMS.txt');
      sha = sha256From(await this.fetchText(sumsUrl, signal), rel.asset.name);
      if (!sha) throw new Error('release 没有提供 SHA256 校验值，无法校验');
    }
    const tmp = path.join(this.o.home, `scrcpy.tmp-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const archive = path.join(tmp, rel.asset.name);
      this.logs.append(`[scrcpy] 下载 ${rel.asset.name}（${fmtMB(rel.asset.size)}）`);
      await downloadFile(rel.asset.url, archive, {
        fetch: this.fetchFn,
        signal,
        algo: 'sha256',
        expect: sha,
        size: rel.asset.size || undefined,
        hosts: GITHUB_HOSTS,
        onProgress: this.progress('scrcpy'),
      });
      const out = path.join(tmp, 'x');
      await extractArchive(archive, out, { runner: this.runner, env: this.o.env.env, platform: this.platform, signal });
      const top = singleTopDir(out);
      const exe = path.join(top, exeName('scrcpy', this.platform));
      if (!fs.existsSync(exe)) throw new Error(`压缩包里没有 ${exeName('scrcpy', this.platform)}`);
      const probe = await this.runner(exe, ['--version'], { timeoutMs: 15_000, signal });
      if (probe.code !== 0 || !/scrcpy\s+\d/.test(probe.stdout)) throw new Error('下载到的 scrcpy 无法运行');
      fs.writeFileSync(path.join(top, VERSION_FILE), `${rel.version}\n`);
      replaceDir(top, this.scrcpyDir());
      this.logs.append(`[scrcpy] 已安装 ${rel.version}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  private async runStudio(signal: AbortSignal): Promise<void> {
    const dest = studioManagedDir(this.o.env);
    if (!dest) throw new Error('本机平台不支持安装 Android Studio');
    this.logs.append('[studio] 查询最新正式版');
    const rel = await this.fetchStudio(signal);
    const tmp = path.join(path.dirname(dest), `.cosyee-studio-tmp`);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    const free = freeBytes(tmp);
    if (free !== null && free < 6 * 1024 ** 3) throw new Error(`磁盘空间不够：安装 Android Studio 需要约 6 GB，只剩 ${fmtMB(free)}`);
    try {
      const file = path.join(tmp, path.basename(new URL(rel.url).pathname));
      this.logs.append(`[studio] 下载 ${rel.name}（约 1.5 GB，国内可能较慢）`);
      await downloadFile(rel.url, file, {
        fetch: this.fetchFn,
        signal,
        algo: 'sha256',
        expect: rel.sha256,
        hosts: STUDIO_HOSTS,
        onProgress: this.progress('studio'),
      });
      this.logs.append('[studio] SHA256 校验通过，开始安装');
      if (this.platform === 'darwin') await this.installStudioDmg(file, tmp, dest, signal);
      else {
        const out = path.join(tmp, 'x');
        await extractArchive(file, out, { runner: this.runner, env: this.o.env.env, platform: this.platform, signal });
        fs.rmSync(file, { force: true });
        const top = singleTopDir(out);
        if (!fs.existsSync(path.join(top, 'bin', 'studio64.exe'))) throw new Error('压缩包里没有 bin\\studio64.exe');
        replaceDir(top, dest);
      }
      this.logs.append(`[studio] 已安装 ${rel.version} 到 ${dest}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  private async installStudioDmg(dmg: string, tmp: string, dest: string, signal: AbortSignal): Promise<void> {
    const mnt = path.join(tmp, 'mnt');
    fs.mkdirSync(mnt, { recursive: true });
    const att = await this.runner('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, dmg], { timeoutMs: 5 * 60_000, signal });
    if (att.code !== 0) throw new Error(`挂载 dmg 失败：${att.stderr.trim().slice(0, 200)}`);
    try {
      const app = fs.readdirSync(mnt).find((n) => n.endsWith('.app'));
      if (!app) throw new Error('dmg 里没有 .app');
      const staged = path.join(tmp, app);
      const cp = await this.runner('ditto', [path.join(mnt, app), staged], { timeoutMs: 30 * 60_000, signal });
      if (cp.code !== 0) throw new Error(`拷贝 Android Studio 失败：${cp.stderr.trim().slice(0, 200)}`);
      replaceDir(staged, dest);
    } finally {
      await this.runner('hdiutil', ['detach', mnt, '-force'], { timeoutMs: 60_000 }).catch(() => null);
    }
  }

  dispose(): void {
    for (const ac of this.aborts) ac.abort();
  }
}
