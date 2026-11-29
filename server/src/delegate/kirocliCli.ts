// Kiro CLI（kiro-cli）本体的版本检查、升级 / 安装、日志与常驻进程管理。对标 codebuddyCli.ts。
// - 检查：kiro-cli update --check（"Update available: 3.6.0 → 3.7.1" / "You are on the current version (3.7.1)"），不用自己查网络；
// - 升级：kiro-cli update（非交互，3.7.1 实测 2.35.1 → 3.7.1），完成后 retireAll() 让常驻进程换新版；
// - 安装：官方脚本（Windows：irm https://cli.kiro.dev/install.ps1 | iex；macOS / Linux：curl -fsSL https://cli.kiro.dev/install | bash）。
import fs from 'node:fs';
import type { KiroCliStatus } from '@cosyee/shared';
import { RunningError } from '../accounts/index.js';
import { HttpError } from '../workspaces.js';
import {
  type AgyCommandRunner,
  compareSemver,
  defaultRunCommand,
  isStrictSemver,
  lastNonEmptyLine,
  sanitizeLogLine,
} from './agyCli.js';
import { type KiroCliInfo, parseKiroCliVersion, resolveKiroCliInfo } from './kirocli.js';

export const KIROCLI_INSTALL_PS1_URL = 'https://cli.kiro.dev/install.ps1';
export const KIROCLI_INSTALL_SH_URL = 'https://cli.kiro.dev/install';

const VERSION_TIMEOUT_MS = 8_000;
const CHECK_TIMEOUT_MS = 30_000;
const JOB_TIMEOUT_MS = 10 * 60_000;
const LOG_MAX_LINES = 2000;

export interface KiroCliPool {
  stats(): { processes: number; sessions: number; busy: number };
  runningCount(accountId?: string): number;
  retireAll(): void;
  stopAll(force?: boolean): { stopped: boolean; running: number };
}

export interface KiroCliOptions {
  pool?: KiroCliPool;
  resolveKiroCli?: (env?: NodeJS.ProcessEnv) => KiroCliInfo | null;
  env?: () => NodeJS.ProcessEnv;
  statFile?: (filePath: string) => { mtimeMs: number; size: number } | null;
  runCommand?: AgyCommandRunner;
  platform?: NodeJS.Platform;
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

function defaultStatFile(filePath: string): { mtimeMs: number; size: number } | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface VersionCache {
  path: string;
  mtimeMs: number;
  size: number;
  version: string;
}

export class KiroCli {
  private readonly pool?: KiroCliPool;
  private readonly resolveFn: (env?: NodeJS.ProcessEnv) => KiroCliInfo | null;
  private readonly envFn: () => NodeJS.ProcessEnv;
  private readonly statFileFn: (filePath: string) => { mtimeMs: number; size: number } | null;
  private readonly runCmd: AgyCommandRunner;
  private readonly platform: NodeJS.Platform;
  private readonly nowFn: () => number;
  private readonly versionTimeoutMs: number;
  private readonly checkTimeoutMs: number;
  private readonly jobTimeoutMs: number;
  private readonly logMax: number;
  private readonly onUpdated?: () => void;
  private readonly onChanged?: () => void;

  private versionCache: VersionCache | null = null;
  private versionInflight: Promise<string | null> | null = null;
  private versionSeq = 0;
  private versionAbort: AbortController | null = null;

  private latest: string | null = null;
  private checkedAt: number | null = null;
  private checkError: string | null = null;
  private checkInflight: Promise<void> | null = null;

  private job: KiroCliStatus['job'] = null;
  private jobPromise: Promise<void> | null = null;
  private jobTimer: ReturnType<typeof setTimeout> | null = null;

  private logLines: string[] = [];
  private logBase = 0;
  private disposed = false;

  constructor(opts: KiroCliOptions = {}) {
    this.pool = opts.pool;
    this.resolveFn = opts.resolveKiroCli ?? resolveKiroCliInfo;
    this.envFn = opts.env ?? (() => process.env);
    this.statFileFn = opts.statFile ?? defaultStatFile;
    this.runCmd = opts.runCommand ?? defaultRunCommand;
    this.platform = opts.platform ?? process.platform;
    this.nowFn = opts.now ?? Date.now;
    this.versionTimeoutMs = opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.jobTimeoutMs = opts.jobTimeoutMs ?? JOB_TIMEOUT_MS;
    this.logMax = opts.logMaxLines ?? LOG_MAX_LINES;
    this.onUpdated = opts.onUpdated;
    this.onChanged = opts.onChanged;
  }

  private isCustom(env: NodeJS.ProcessEnv, info?: KiroCliInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_KIROCLI?.trim());
  }

  private notify(): void {
    if (this.disposed) return;
    try {
      this.onChanged?.();
    } catch { /* 回调异常不影响主流程 */ }
  }

  /** 同步返回已缓存的版本号；缓存缺失或文件变了返回 null 并后台预读 */
  cachedVersion(): string | null {
    const info = this.resolveFn(this.envFn());
    if (!info) return null;
    const st = this.statFileFn(info.execPath);
    const c = this.versionCache;
    if (c && c.path === info.execPath && ((st && c.mtimeMs === st.mtimeMs && c.size === st.size) || (!st && c.mtimeMs === -1))) {
      return c.version;
    }
    if (!this.disposed && !this.versionInflight) {
      void this.readVersion(info.execPath).then((v) => {
        if (v) this.notify();
      });
    }
    return null;
  }

  /** 本机是否装了 kiro-cli（同步，不读版本） */
  installed(): boolean {
    return this.resolveFn(this.envFn()) !== null;
  }

  prefetchVersion(): void {
    if (this.disposed) return;
    const info = this.resolveFn(this.envFn());
    if (!info) return;
    void this.readVersion(info.execPath).then((v) => {
      if (v) this.notify();
    });
  }

  private async readVersion(execPath: string, force = false): Promise<string | null> {
    const st = this.statFileFn(execPath);
    const c = this.versionCache;
    if (!force && c && c.path === execPath && ((st && c.mtimeMs === st.mtimeMs && c.size === st.size) || (!st && c.mtimeMs === -1))) {
      return c.version;
    }
    if (!force && this.versionInflight) return this.versionInflight;
    const seq = ++this.versionSeq;
    const p = (async (): Promise<string | null> => {
      const ac = new AbortController();
      this.versionAbort = ac;
      const timer = setTimeout(() => ac.abort(), this.versionTimeoutMs);
      timer.unref?.();
      try {
        const res = await this.runCmd(execPath, ['--version'], { env: this.envFn(), signal: ac.signal });
        if (res.code !== 0) return null;
        const parsed = parseKiroCliVersion(res.stdout) ?? parseKiroCliVersion(res.stderr);
        if (parsed && this.versionSeq === seq) {
          this.versionCache = { path: execPath, mtimeMs: st ? st.mtimeMs : -1, size: st ? st.size : -1, version: parsed };
        }
        return parsed;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        if (this.versionAbort === ac) this.versionAbort = null;
      }
    })();
    this.versionInflight = p;
    try {
      return await p;
    } finally {
      if (this.versionInflight === p) this.versionInflight = null;
    }
  }

  restoreCheck(latest: string, at: number): void {
    if (this.checkedAt !== null || !isStrictSemver(latest)) return;
    this.latest = latest;
    this.checkedAt = at;
    this.checkError = null;
  }

  async status(): Promise<KiroCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    const installed = info !== null;
    const version = info ? await this.readVersion(info.execPath) : null;
    const baseVer = version ? version.split(/[-+]/)[0]! : null;
    const updateAvailable = Boolean(
      installed && baseVer && this.latest && isStrictSemver(baseVer) && compareSemver(this.latest, baseVer) > 0,
    );
    const stats = this.pool ? this.pool.stats() : { processes: 0, sessions: 0, busy: 0 };
    return {
      installed,
      custom: this.isCustom(env, info),
      ...(info ? { installKind: info.installKind } : {}),
      version,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      processes: stats.processes,
      busy: this.pool ? this.pool.runningCount() : 0,
      job: this.job ? { ...this.job } : null,
    };
  }

  /** kiro-cli update --check 查最新版；没装时无从检查（安装总是装最新版） */
  async check(): Promise<KiroCliStatus> {
    if (!this.checkInflight) {
      const p = this.doCheck();
      this.checkInflight = p;
      try {
        await p;
      } finally {
        if (this.checkInflight === p) this.checkInflight = null;
      }
    } else {
      await this.checkInflight;
    }
    return this.status();
  }

  private async doCheck(): Promise<void> {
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
      const out = `${res.stdout}\n${res.stderr}`;
      const latest = parseKiroCliUpdateCheck(out);
      this.checkedAt = this.nowFn();
      if (latest && isStrictSemver(latest)) {
        this.latest = latest;
        this.checkError = null;
      } else {
        const detail = lastNonEmptyLine(res.stderr) ?? lastNonEmptyLine(res.stdout);
        this.checkError = `检查最新版本失败${detail ? `: ${sanitizeLogLine(detail)}` : `（退出码 ${res.code}）`}`;
      }
    } catch (e) {
      this.checkedAt = this.nowFn();
      this.checkError = ac.signal.aborted ? '检查最新版本超时' : `检查最新版本失败: ${sanitizeLogLine(errMsg(e))}`;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 后台升级（已装）或安装（没装）；custom 或进行中抛 409 */
  async update(): Promise<KiroCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    if (this.isCustom(env, info)) {
      throw new HttpError(409, '已通过 COSYEE_KIROCLI 指定自定义程序，不支持自动安装或升级');
    }
    if (this.job?.state === 'running') {
      throw new HttpError(409, this.job.kind === 'install' ? '正在安装中，请稍候' : '正在升级中，请稍候');
    }
    const kind: 'install' | 'update' = info ? 'update' : 'install';
    this.job = { kind, state: 'running', error: null };
    this.resetLog();
    this.appendLog(kind === 'install' ? '开始安装 Kiro CLI…' : '开始升级 Kiro CLI…');
    this.notify();
    this.jobPromise = this.runJob(kind, info, env);
    return this.status();
  }

  /** 实际执行的命令（测试可读） */
  jobCommand(kind: 'install' | 'update', info: KiroCliInfo | null): { cmd: string; args: string[] } {
    if (kind === 'update' && info) return { cmd: info.execPath, args: ['update'] };
    if (this.platform === 'win32') {
      return {
        cmd: 'powershell.exe',
        args: [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `& ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing -Uri '${KIROCLI_INSTALL_PS1_URL}')))`,
        ],
      };
    }
    return { cmd: 'bash', args: ['-c', `set -o pipefail; curl -fsSL '${KIROCLI_INSTALL_SH_URL}' | bash`] };
  }

  private async runJob(kind: 'install' | 'update', info: KiroCliInfo | null, env: NodeJS.ProcessEnv): Promise<void> {
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, this.jobTimeoutMs);
    timer.unref?.();
    this.jobTimer = timer;
    const prefix = kind === 'install' ? '安装' : '升级';
    try {
      const { cmd, args } = this.jobCommand(kind, info);
      const res = await this.runCmd(cmd, args, { env, signal: ac.signal, onLine: (line) => this.appendLog(line) });
      if (res.code !== 0) {
        const detail = lastNonEmptyLine(res.stderr) ?? lastNonEmptyLine(res.stdout);
        const error = detail ? `${prefix}失败（退出码 ${res.code}）: ${sanitizeLogLine(detail)}` : `${prefix}失败（退出码 ${res.code}）`;
        this.appendLog(error);
        this.job = { kind, state: 'failed', error };
        return;
      }
      this.versionCache = null;
      const nextInfo = this.resolveFn(this.envFn());
      if (!nextInfo) {
        const error = kind === 'install' ? '安装命令已完成，但未找到 kiro-cli 可执行文件' : '升级后未找到 kiro-cli 可执行文件';
        this.appendLog(error);
        this.job = { kind, state: 'failed', error };
        return;
      }
      const nextVer = await this.readVersion(nextInfo.execPath, true);
      this.appendLog(nextVer ? `完成，当前版本：${nextVer}` : '完成');
      if (nextVer && this.latest && compareSemver(this.latest, nextVer.split(/[-+]/)[0]!) <= 0) this.latest = nextVer;
      this.job = null;
      // 空闲的常驻进程立刻换新版，执行中的任务跑完再退
      this.pool?.retireAll();
      try {
        this.onUpdated?.();
      } catch { /* 回调异常不影响主流程 */ }
    } catch (e) {
      const error = timedOut ? `${prefix}超时，已终止子进程` : `${prefix}失败: ${sanitizeLogLine(errMsg(e))}`;
      this.appendLog(error);
      this.job = { kind, state: 'failed', error };
    } finally {
      clearTimeout(timer);
      if (this.jobTimer === timer) this.jobTimer = null;
      this.notify();
    }
  }

  waitForJob(): Promise<void> {
    return this.jobPromise ?? Promise.resolve();
  }

  log(from = 0): { lines: string[]; next: number } {
    const start = Number.isInteger(from) && from > 0 ? from : 0;
    const next = this.logBase + this.logLines.length;
    if (start >= next) return { lines: [], next };
    const idx = Math.max(0, start - this.logBase);
    return { lines: this.logLines.slice(idx), next };
  }

  private appendLog(rawLine: string): void {
    this.logLines.push(sanitizeLogLine(rawLine));
    if (this.logLines.length > this.logMax) {
      const drop = this.logLines.length - this.logMax;
      this.logLines.splice(0, drop);
      this.logBase += drop;
    }
  }

  private resetLog(): void {
    this.logLines = [];
    this.logBase = 0;
  }

  /** 回收常驻 kiro-cli acp 进程；有执行中任务且未 force 时抛 409 */
  async restart(opts?: { force?: boolean }): Promise<KiroCliStatus> {
    if (this.pool) {
      const res = this.pool.stopAll(Boolean(opts?.force));
      if (!res.stopped) throw new RunningError(res.running, `有 ${res.running} 个委派任务正在执行，重启会中断它们`);
    }
    return this.status();
  }

  dispose(): void {
    this.disposed = true;
    this.versionAbort?.abort();
    if (this.jobTimer) {
      clearTimeout(this.jobTimer);
      this.jobTimer = null;
    }
  }
}
