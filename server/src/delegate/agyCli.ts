// Antigravity CLI（agy）本体的版本检查、升级 / 安装、日志与常驻进程管理。
// 安装与升级都走官方渠道（已安装运行 agy update，未安装执行官方安装脚本），绝不修改 agy 自身文件。
// 各家 CLI 共用的部分（版本缓存、检查与任务状态机、日志）在 cliCommon.ts。
import fs from 'node:fs';
import path from 'node:path';
import type { AgyCliStatus } from '@cosyee/shared';
import { fetchJsonLimited } from '../components/common.js';
import { HttpError } from '../workspaces.js';
import { resolveAgy } from './agy.js';
import {
  type CliCommandOpts,
  type CliCommandResult,
  type CliCommandRunner,
  type CliFileStat,
  CliManager,
  DOWNLOAD_JOB_TIMEOUT_MS,
  fetchContentLength,
  type CliPool,
  CliVersionProbe,
  compareSemver,
  customProgramError,
  defaultStatFile,
  errMsg,
  isStrictSemver,
  officialScriptCommand,
  poolUsage,
  readTextLimited,
  sanitizeLogLine,
  stopPool,
  stripAnsi,
} from './cliCommon.js';

export {
  compareSemver,
  defaultRunCommand,
  isStrictSemver,
  lastNonEmptyLine,
  readTextLimited,
  sanitizeLogLine,
  stripAnsi,
} from './cliCommon.js';

/** 官方版本清单基准地址（来自 https://antigravity.google/cli/install.ps1 与 install.sh） */
export const MANIFEST_BASE_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
/** 官方安装脚本地址（写死常量，绝不拼接外部输入） */
export const INSTALL_PS1_URL = 'https://antigravity.google/cli/install.ps1';
export const INSTALL_SH_URL = 'https://antigravity.google/cli/install.sh';

const GENERIC_USER_AGENT = 'antigravity-cli-check/1.0';
const VERSION_TIMEOUT_MS = 5_000;
const CHECK_TIMEOUT_MS = 15_000;
const MANIFEST_MAX_BYTES = 64 * 1024;

const EMBEDDED_SEMVER_RE = /(?:^|[\svV])(\d{1,9}\.\d{1,9}\.\d{1,9})(?=$|[\s+-])/;

export type AgyCommandResult = CliCommandResult;
export type AgyCommandOpts = CliCommandOpts;
export type AgyCommandRunner = CliCommandRunner;
export type AgyCliPool = CliPool;

export interface AgyCliOptions {
  /** 虚拟机模式：返回固定安装的版本，不查本机、不联网、不能升级；本机模式返回 null */
  guestVersion?: () => string | null;
  /** 常驻 ACP 进程池；不传则视为无常驻进程 */
  pool?: AgyCliPool;
  /** 定位 agy 可执行文件；默认 resolveAgy */
  resolveAgy?: (env?: NodeJS.ProcessEnv) => string | null;
  /** 环境变量；默认 () => process.env */
  env?: () => NodeJS.ProcessEnv;
  /** 读取文件元信息（判断二进制 mtime / size 是否变化）；默认 fs.statSync */
  statFile?: (filePath: string) => CliFileStat | null;
  /** 执行外部命令（--version / update / install） */
  runCommand?: AgyCommandRunner;
  /** HTTP 请求（查官方 manifest） */
  fetch?: typeof globalThis.fetch;
  /** 系统平台（测试可注入） */
  platform?: NodeJS.Platform;
  /** CPU 架构（测试可注入） */
  arch?: string;
  /** Linux 下是否为 musl libc（测试可注入） */
  isMusl?: () => boolean;
  /** 时钟（测试可注入） */
  now?: () => number;
  /** 读取版本超时（ms），默认 5000 */
  versionTimeoutMs?: number;
  /** 检查最新版超时（ms），默认 15000 */
  checkTimeoutMs?: number;
  /** 安装 / 升级总超时（ms），默认 10 分钟 */
  jobTimeoutMs?: number;
  /** 日志缓冲区最大行数，默认 2000 */
  logMaxLines?: number;
  /** 状态变化回调（安装 / 升级开始或结束时触发） */
  onChanged?: () => void;
}

/** 从 agy --version 等输出中提取 x.y.z 版本号 */
export function parseAgyVersion(raw: string): string | null {
  const cleaned = stripAnsi(raw).trim();
  if (!cleaned) return null;
  if (isStrictSemver(cleaned)) return cleaned;
  const m = EMBEDDED_SEMVER_RE.exec(cleaned);
  return m ? m[1]! : null;
}

function defaultIsMusl(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    if (fs.existsSync('/lib/libc.musl-x86_64.so.1') || fs.existsSync('/lib/libc.musl-aarch64.so.1')) return true;
  } catch { /* 忽略 */ }
  return false;
}

/** 映射为官方 manifest 文件名（不含 .json）；不支持的平台返回 null */
export function manifestPlatform(platform: NodeJS.Platform, arch: string, isMusl = false): string | null {
  const normArch = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
  if (!normArch) return null;
  if (platform === 'win32') return `windows_${normArch}`;
  if (platform === 'darwin') return `darwin_${normArch}`;
  if (platform === 'linux') return isMusl ? `linux_${normArch}_musl` : `linux_${normArch}`;
  return null;
}

export class AgyCli extends CliManager<AgyCliStatus> {
  private readonly pool?: AgyCliPool;
  private readonly guestVersion: () => string | null;
  private readonly resolveAgyFn: (env?: NodeJS.ProcessEnv) => string | null;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly arch: string;
  private readonly isMuslFn: () => boolean;
  private readonly checkTimeoutMs: number;
  private readonly versions: CliVersionProbe;
  private checkAbort: AbortController | null = null;

  constructor(opts: AgyCliOptions = {}) {
    super({ ...opts, jobTimeoutMs: opts.jobTimeoutMs ?? DOWNLOAD_JOB_TIMEOUT_MS });
    this.pool = opts.pool;
    this.guestVersion = opts.guestVersion ?? (() => null);
    this.resolveAgyFn = opts.resolveAgy ?? resolveAgy;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.arch = opts.arch ?? process.arch;
    this.isMuslFn = opts.isMusl ?? defaultIsMusl;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.versions = new CliVersionProbe({
      statFile: opts.statFile ?? defaultStatFile,
      run: (agyPath, signal) => this.runCmd(agyPath, ['--version'], { env: this.envFn(), signal }),
      parse: parseAgyVersion,
      timeoutMs: opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS,
    });
  }

  private isCustom(env: NodeJS.ProcessEnv): boolean {
    return Boolean(env.COSYEE_AGY?.trim());
  }

  /** 读取当前状态（不访问网络） */
  async status(): Promise<AgyCliStatus> {
    const guest = this.guestVersion();
    if (guest) {
      return { installed: true, custom: false, version: guest, latest: null, updateAvailable: false,
        checkedAt: null, checkError: null, processes: 0, busy: 0, job: null };
    }
    const env = this.envFn();
    const custom = this.isCustom(env);
    const agyPath = this.resolveAgyFn(env);
    const installed = agyPath !== null;
    const version = agyPath ? await this.versions.read(agyPath) : null;
    const updateAvailable = Boolean(
      installed && version && this.latest && compareSemver(this.latest, version) > 0,
    );
    const { processes, busy } = poolUsage(this.pool);
    return {
      installed,
      custom,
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

  /** 查询官方最新版本清单 */
  protected async doCheck(): Promise<void> {
    if (this.guestVersion()) return;
    const plat = manifestPlatform(this.platform, this.arch, this.isMuslFn());
    if (!plat) {
      this.checkFailed('当前系统平台不支持自动检查版本');
      return;
    }
    const url = `${MANIFEST_BASE_URL}/${plat}.json`;
    const ac = new AbortController();
    this.checkAbort = ac;
    const timer = setTimeout(() => ac.abort(), this.checkTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          'User-Agent': GENERIC_USER_AGENT,
          Accept: 'application/json',
        },
        signal: ac.signal,
      });
      if (!res.ok) {
        this.checkFailed(`检查最新版本失败（HTTP ${res.status}）`);
        return;
      }
      const text = await readTextLimited(res, MANIFEST_MAX_BYTES);
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        this.checkFailed('官方版本清单 JSON 解析失败');
        return;
      }
      const rawVer =
        data && typeof data === 'object' && typeof (data as Record<string, unknown>).version === 'string'
          ? ((data as Record<string, unknown>).version as string).trim()
          : '';
      if (!isStrictSemver(rawVer)) {
        this.checkFailed('官方版本清单版本号格式无效');
        return;
      }
      this.checkSucceeded(rawVer);
    } catch (e) {
      this.checkFailed(ac.signal.aborted ? '检查最新版本超时' : `检查最新版本失败: ${sanitizeLogLine(errMsg(e))}`);
    } finally {
      clearTimeout(timer);
      if (this.checkAbort === ac) this.checkAbort = null;
    }
  }

  /** 启动后台升级（已安装）或安装（未安装）；custom 或进行中抛 409 */
  async update(): Promise<AgyCliStatus> {
    if (this.guestVersion()) throw new HttpError(409, '虚拟机里的 Antigravity 版本随应用更新，不能单独升级');
    const env = this.envFn();
    if (this.isCustom(env)) throw customProgramError('COSYEE_AGY');
    this.assertNoRunningJob();

    const agyPath = this.resolveAgyFn(env);
    const kind = agyPath ? 'update' : 'install';
    return this.startJob(kind, kind === 'install' ? '开始安装 Antigravity CLI…' : '开始升级 Antigravity CLI…', env, async (job) => {
      const { cmd, args } = agyPath
        ? { cmd: agyPath, args: ['update'] }
        : officialScriptCommand(this.platform, INSTALL_PS1_URL, INSTALL_SH_URL);
      // agy update 把安装包下载到可执行文件同目录的 .new.tar.gz
      const tmpFile = agyPath ? path.join(path.dirname(agyPath), '.new.tar.gz') : null;
      const failure = await job.exec(cmd, args, {
        watchDownload: tmpFile ? () => (fs.existsSync(tmpFile) ? tmpFile : null) : undefined,
        totalSize: () => this.downloadSize(),
      });
      if (failure) return failure;

      // 成功后清理版本缓存并重新定位 / 读取版本
      this.versions.clear();
      const nextPath = this.resolveAgyFn(this.envFn());
      if (!nextPath) {
        return job.kind === 'install' ? '安装命令已完成，但未找到 agy 可执行文件' : '升级后未找到 agy 可执行文件';
      }
      const nextVer = await this.versions.read(nextPath, true);
      this.appendLog(nextVer ? `完成，当前版本：${nextVer}` : '完成');
      // 回收空闲常驻进程，执行中的任务不打断（结束后不再复用并自动退出）
      return () => this.pool?.retireAll();
    });
  }

  /** 官方清单里安装包的大小（HEAD 取 Content-Length）；取不到返回 null */
  private async downloadSize(): Promise<number | null> {
    const plat = manifestPlatform(this.platform, this.arch, this.isMuslFn());
    if (!plat) return null;
    try {
      const data = await fetchJsonLimited(this.fetchFn, `${MANIFEST_BASE_URL}/${plat}.json`, { timeoutMs: 8_000, maxBytes: MANIFEST_MAX_BYTES });
      const url = data && typeof data === 'object' ? (data as Record<string, unknown>).url : null;
      return typeof url === 'string' && url.startsWith('https://') ? await fetchContentLength(this.fetchFn, url) : null;
    } catch {
      return null;
    }
  }

  /** 回收常驻 agy acp 进程；有执行中任务且未 force 时抛 409 RunningError */
  async restart(opts?: { force?: boolean }): Promise<AgyCliStatus> {
    stopPool(this.pool, Boolean(opts?.force));
    return this.status();
  }

  protected override abortReads(): void {
    this.checkAbort?.abort();
    this.versions.abort();
  }
}
