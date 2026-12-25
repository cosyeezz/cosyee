// Kiro CLI（kiro-cli）本体的版本检查、升级 / 安装、日志与常驻进程管理。对标 codebuddyCli.ts（公共部分在 cli/manager.ts 与 cli/command.ts）。
// - 检查：kiro-cli update --check（"Update available: 3.6.0 → 3.7.1" / "You are on the current version (3.7.1)"），不用自己查网络；
// - 升级：kiro-cli update（非交互，3.7.1 实测 2.35.1 → 3.7.1），完成后 retireAll() 让常驻进程换新版；
// - 安装：官方脚本（Windows：irm https://cli.kiro.dev/install.ps1 | iex；macOS / Linux：curl -fsSL https://cli.kiro.dev/install | bash）。
import { HttpError } from '../workspaces.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KiroCliStatus } from '@cosyee/shared';
import {
  type CliCommandRunner,
  type CliFileStat,
  compareSemver,
  defaultStatFile,
  errMsg,
  hasNewerRelease,
  isStrictSemver,
  lastNonEmptyLine,
  officialScriptCommand,
  sanitizeLogLine,
} from '../cli/command.js';
import {
  type CliJobKind,
  CliManager,
  type CliPool,
  CliVersionProbe,
  DOWNLOAD_JOB_TIMEOUT_MS,
  customProgramError,
  fetchContentLength,
  poolUsage,
  stopPool,
} from '../cli/manager.js';
import { fetchJsonLimited } from '../components/common.js';
import { type KiroCliInfo, parseKiroCliVersion, resolveKiroCliInfo } from './kirocli.js';

export const KIROCLI_INSTALL_PS1_URL = 'https://cli.kiro.dev/install.ps1';
/** 官方安装包清单（每个包带 size） */
export const KIROCLI_MANIFEST_URL = 'https://prod.download.cli.kiro.dev/stable/latest/manifest.json';
export const KIROCLI_INSTALL_SH_URL = 'https://cli.kiro.dev/install';

const VERSION_TIMEOUT_MS = 8_000;
const CHECK_TIMEOUT_MS = 30_000;

export type KiroCliPool = CliPool;

export interface KiroCliOptions {
  /** 虚拟机模式：返回固定安装的版本，不查本机、不联网、不能升级；本机模式返回 null */
  guestVersion?: () => string | null;
  pool?: KiroCliPool;
  resolveKiroCli?: (env?: NodeJS.ProcessEnv) => KiroCliInfo | null;
  env?: () => NodeJS.ProcessEnv;
  statFile?: (filePath: string) => CliFileStat | null;
  runCommand?: CliCommandRunner;
  platform?: NodeJS.Platform;
  /** CPU 架构（测试可注入）；默认 process.arch */
  arch?: string;
  /** HTTP 请求（查安装包大小）；默认 globalThis.fetch */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  versionTimeoutMs?: number;
  checkTimeoutMs?: number;
  jobTimeoutMs?: number;
  logMaxLines?: number;
  /** 安装 / 升级成功后的钩子 */
  onUpdated?: () => void;
  /** 状态变化回调 */
  onChanged?: () => void;
}

/** 解析 `kiro-cli update --check` 的输出：返回最新版；看不懂返回 null */
export function parseKiroCliUpdateCheck(out: string): string | null {
  const avail = /Update available[^\d]*(\d+\.\d+\.\d+)\D+?(\d+\.\d+\.\d+)/i.exec(out);
  if (avail) return avail[2]!;
  const cur = /(?:on the (?:current|latest) version|up to date)[^\d]*\(?v?(\d+\.\d+\.\d+)/i.exec(out);
  return cur ? cur[1]! : null;
}

export class KiroCli extends CliManager<KiroCliStatus> {
  private readonly pool?: KiroCliPool;
  private readonly guestVersion: () => string | null;
  private readonly resolveFn: (env?: NodeJS.ProcessEnv) => KiroCliInfo | null;
  private readonly checkTimeoutMs: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly arch: string;
  private readonly versions: CliVersionProbe;

  constructor(opts: KiroCliOptions = {}) {
    super({ ...opts, jobTimeoutMs: opts.jobTimeoutMs ?? DOWNLOAD_JOB_TIMEOUT_MS });
    this.pool = opts.pool;
    this.guestVersion = opts.guestVersion ?? (() => null);
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.arch = opts.arch ?? process.arch;
    this.resolveFn = opts.resolveKiroCli ?? resolveKiroCliInfo;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.versions = new CliVersionProbe({
      statFile: opts.statFile ?? defaultStatFile,
      run: (execPath, signal) => this.runCmd(execPath, ['--version'], { env: this.envFn(), signal }),
      parse: parseKiroCliVersion,
      timeoutMs: opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS,
    });
  }

  private isCustom(env: NodeJS.ProcessEnv, info?: KiroCliInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_KIROCLI?.trim());
  }

  /** 同步返回已缓存的版本号；缓存缺失或文件变了返回 null 并后台预读 */
  cachedVersion(): string | null {
    const info = this.resolveFn(this.envFn());
    return info ? this.peekVersion(this.versions, info.execPath) : null;
  }

  /** 本机是否装了 kiro-cli（同步，不读版本） */
  installed(): boolean {
    if (this.guestVersion()) return true;
    return this.resolveFn(this.envFn()) !== null;
  }

  prefetchVersion(): void {
    if (this.guestVersion()) return;
    if (this.disposed) return;
    const info = this.resolveFn(this.envFn());
    if (info) this.readVersionInBackground(this.versions, info.execPath);
  }

  async status(): Promise<KiroCliStatus> {
    const guest = this.guestVersion();
    if (guest) {
      return { installed: true, custom: false, version: guest, latest: null, updateAvailable: false,
        checkedAt: null, checkError: null, processes: 0, busy: 0, job: null };
    }
    const env = this.envFn();
    const info = this.resolveFn(env);
    const installed = info !== null;
    const version = info ? await this.versions.read(info.execPath) : null;
    const updateAvailable = installed && hasNewerRelease(version, this.latest);
    const { processes, busy } = poolUsage(this.pool);
    return {
      installed,
      custom: this.isCustom(env, info),
      ...(info ? { installKind: info.installKind } : {}),
      version,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      processes,
      busy,
      job: this.jobSnapshot(),
    };
  }

  /** kiro-cli update --check 查最新版；没装时无从检查（安装总是装最新版） */
  protected async doCheck(): Promise<void> {
    if (this.guestVersion()) return;
    const env = this.envFn();
    const info = this.resolveFn(env);
    if (!info) {
      this.checkedAt = this.nowFn();
      this.checkError = null;
      return;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.checkTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.runCmd(info.execPath, ['update', '--check'], { env, signal: ac.signal });
      const latest = parseKiroCliUpdateCheck(`${res.stdout}\n${res.stderr}`);
      if (latest && isStrictSemver(latest)) {
        this.checkSucceeded(latest);
      } else {
        const detail = lastNonEmptyLine(res.stderr) ?? lastNonEmptyLine(res.stdout);
        this.checkFailed(`检查最新版本失败${detail ? `: ${detail}` : `（退出码 ${res.code}）`}`);
      }
    } catch (e) {
      this.checkFailed(ac.signal.aborted ? '检查最新版本超时' : `检查最新版本失败: ${sanitizeLogLine(errMsg(e))}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 后台升级（已装）或安装（没装）；custom 或进行中抛 409 */
  async update(): Promise<KiroCliStatus> {
    if (this.guestVersion()) throw new HttpError(409, '虚拟机里的 Kiro CLI 版本随应用更新，不能单独升级');
    const env = this.envFn();
    const info = this.resolveFn(env);
    if (this.isCustom(env, info)) throw customProgramError('COSYEE_KIROCLI');
    this.assertNoRunningJob();
    const kind: CliJobKind = info ? 'update' : 'install';
    return this.startJob(kind, kind === 'install' ? '开始安装 Kiro CLI…' : '开始升级 Kiro CLI…', env, async (job) => {
      const { cmd, args } = this.jobCommand(job.kind, info);
      const startedAt = this.nowFn();
      const failure = await job.exec(cmd, args, { watchDownload: () => findKiroDownload(startedAt), totalSize: () => this.downloadSize() });
      if (failure) return failure;
      this.versions.clear();
      const nextInfo = this.resolveFn(this.envFn());
      if (!nextInfo) {
        return job.kind === 'install' ? '安装命令已完成，但未找到 kiro-cli 可执行文件' : '升级后未找到 kiro-cli 可执行文件';
      }
      const nextVer = await this.versions.read(nextInfo.execPath, true);
      this.appendLog(nextVer ? `完成，当前版本：${nextVer}` : '完成');
      if (nextVer && this.latest && compareSemver(this.latest, nextVer.split(/[-+]/)[0]!) <= 0) this.latest = nextVer;
      return () => {
        // 空闲的常驻进程立刻换新版，执行中的任务跑完再退
        this.pool?.retireAll();
        this.runUpdatedHook();
      };
    });
  }

  /** 实际执行的命令（测试可读） */
  jobCommand(kind: CliJobKind, info: KiroCliInfo | null): { cmd: string; args: string[] } {
    if (kind === 'update' && info) return { cmd: info.execPath, args: ['update'] };
    return officialScriptCommand(this.platform, KIROCLI_INSTALL_PS1_URL, KIROCLI_INSTALL_SH_URL);
  }

  /** 官方清单里本机对应安装包的大小；取不到（含 Windows 的 msi 等不确定的包）返回 null */
  private async downloadSize(): Promise<number | null> {
    try {
      const data = await fetchJsonLimited(this.fetchFn, KIROCLI_MANIFEST_URL, { timeoutMs: 8_000 });
      return pickKiroPackageSize(data, this.platform, this.arch);
    } catch {
      return null;
    }
  }

  /** 回收常驻 kiro-cli acp 进程；有执行中任务且未 force 时抛 409 */
  async restart(opts?: { force?: boolean }): Promise<KiroCliStatus> {
    stopPool(this.pool, Boolean(opts?.force));
    return this.status();
  }

  protected override abortReads(): void {
    this.versions.abort();
  }
}

/** kiro-cli update 把安装包下载到 <tmp>/kiro-cli-updates-<uid>/*.part；取本次任务开始后最新改动的那个 */
export function findKiroDownload(sinceMs: number, tmpDir: string = os.tmpdir()): string | null {
  let best: { file: string; mtimeMs: number } | null = null;
  try {
    for (const d of fs.readdirSync(tmpDir)) {
      if (!d.startsWith('kiro-cli-updates')) continue;
      const dir = path.join(tmpDir, d);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.part')) continue;
        const file = path.join(dir, f);
        const st = fs.statSync(file);
        if (st.mtimeMs >= sinceMs && (!best || st.mtimeMs > best.mtimeMs)) best = { file, mtimeMs: st.mtimeMs };
      }
    }
  } catch { /* 目录还没建好 */ }
  return best?.file ?? null;
}

/** 从官方清单里挑本机对应的 tar.gz 包，返回它的字节数；挑不到返回 null（只用于显示进度） */
export function pickKiroPackageSize(manifest: unknown, platform: NodeJS.Platform, arch: string): number | null {
  const pkgs = manifest && typeof manifest === 'object' ? (manifest as Record<string, unknown>).packages : null;
  if (!Array.isArray(pkgs)) return null;
  const os = platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : null;
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : null;
  if (!os || !cpu) return null;
  const hit = pkgs.find((p) => {
    if (!p || typeof p !== 'object') return false;
    const r = p as Record<string, unknown>;
    if (r.os !== os || r.fileType !== 'tarGz' || typeof r.size !== 'number') return false;
    if (os === 'macos') return r.architecture === 'universal';
    return r.architecture === cpu && typeof r.targetTriple === 'string' && r.targetTriple.endsWith('-gnu');
  }) as Record<string, unknown> | undefined;
  return hit ? (hit.size as number) : null;
}
