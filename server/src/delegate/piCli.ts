// Pi（@earendil-works/pi-coding-agent）本体的版本检查、安装 / 升级与日志。
// 对标 codexCli.ts：版本号直接读包里的 package.json（不起进程）；安装 / 升级只走 npm（用 npm 的绝对路径启动）。
// Pi 每次委派一个短进程，没有常驻池：升级不需要回收进程，执行中的委派继续用旧文件跑完。
import type { PiCliStatus } from '@cosyee/shared';
import { fetchJsonLimited, pickString } from '../components/common.js';
import { HttpError } from '../workspaces.js';
import { compareSemver, defaultRunCommand, isStrictSemver, lastNonEmptyLine, sanitizeLogLine, type AgyCommandRunner } from './agyCli.js';
import { defaultFindNpm } from './codexCli.js';
import { PI_PACKAGE, probePiVersion, resolvePiInfo, type PiInfo } from './pi.js';

export const PI_NPM_LATEST_URL = `https://registry.npmjs.org/${PI_PACKAGE}/latest`;

const CHECK_TIMEOUT_MS = 15_000;
const JOB_TIMEOUT_MS = 10 * 60_000;
const MANIFEST_MAX_BYTES = 256 * 1024;
const LOG_MAX_LINES = 2000;

export interface PiCliOptions {
  resolvePi?: (env?: NodeJS.ProcessEnv) => PiInfo | null;
  env?: () => NodeJS.ProcessEnv;
  runCommand?: AgyCommandRunner;
  fetch?: typeof globalThis.fetch;
  findNpm?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  /** 读版本号；默认读 package.json，读不到跑 --version */
  version?: (info: PiInfo, env: NodeJS.ProcessEnv) => string | null;
  /** 正在执行的委派进程数 */
  processes?: () => number;
  platform?: NodeJS.Platform;
  now?: () => number;
  checkTimeoutMs?: number;
  jobTimeoutMs?: number;
  logMaxLines?: number;
  /** 安装 / 升级成功后（丢模型缓存等） */
  onUpdated?: () => void;
  onChanged?: () => void;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class PiCli {
  private readonly resolveFn: (env?: NodeJS.ProcessEnv) => PiInfo | null;
  private readonly envFn: () => NodeJS.ProcessEnv;
  private readonly runCmd: AgyCommandRunner;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly findNpmFn: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  private readonly versionFn: (info: PiInfo, env: NodeJS.ProcessEnv) => string | null;
  private readonly processesFn: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly nowFn: () => number;
  private readonly checkTimeoutMs: number;
  private readonly jobTimeoutMs: number;
  private readonly logMax: number;
  private readonly onUpdated?: () => void;
  private readonly onChanged?: () => void;

  private latest: string | null = null;
  private checkedAt: number | null = null;
  private checkError: string | null = null;
  private checkInflight: Promise<void> | null = null;
  private job: PiCliStatus['job'] = null;
  private jobPromise: Promise<void> | null = null;
  private jobTimer: ReturnType<typeof setTimeout> | null = null;
  private logLines: string[] = [];
  private logBase = 0;
  private disposed = false;

  constructor(o: PiCliOptions = {}) {
    this.resolveFn = o.resolvePi ?? ((env) => resolvePiInfo(env));
    this.envFn = o.env ?? (() => process.env);
    this.runCmd = o.runCommand ?? defaultRunCommand;
    this.fetchFn = o.fetch ?? globalThis.fetch;
    this.findNpmFn = o.findNpm ?? defaultFindNpm;
    this.versionFn = o.version ?? ((info, env) => probePiVersion(info, env));
    this.processesFn = o.processes ?? (() => 0);
    this.platform = o.platform ?? process.platform;
    this.nowFn = o.now ?? Date.now;
    this.checkTimeoutMs = o.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.jobTimeoutMs = o.jobTimeoutMs ?? JOB_TIMEOUT_MS;
    this.logMax = o.logMaxLines ?? LOG_MAX_LINES;
    this.onUpdated = o.onUpdated;
    this.onChanged = o.onChanged;
  }

  private notify(): void {
    if (this.disposed) return;
    try {
      this.onChanged?.();
    } catch { /* ignore */ }
  }

  private isCustom(env: NodeJS.ProcessEnv, info: PiInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_PI?.trim());
  }

  restoreCheck(latest: string, at: number): void {
    if (this.checkedAt !== null || !isStrictSemver(latest)) return;
    this.latest = latest;
    this.checkedAt = at;
    this.checkError = null;
  }

  async status(): Promise<PiCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    const version = info ? this.versionFn(info, env) : null;
    const base = version ? version.split(/[-+]/)[0]! : null;
    const updateAvailable = Boolean(info && base && this.latest && isStrictSemver(base) && compareSemver(this.latest, base) > 0);
    const n = this.processesFn();
    return {
      installed: info !== null,
      custom: this.isCustom(env, info),
      ...(info ? { installKind: info.installKind } : {}),
      version,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      processes: n,
      busy: n,
      job: this.job ? { ...this.job } : null,
    };
  }

  async check(): Promise<PiCliStatus> {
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
    try {
      const data = await fetchJsonLimited(this.fetchFn, PI_NPM_LATEST_URL, { timeoutMs: this.checkTimeoutMs, maxBytes: MANIFEST_MAX_BYTES });
      const v = pickString(data, 'version');
      this.checkedAt = this.nowFn();
      if (!isStrictSemver(v)) {
        this.checkError = '官方版本信息版本号格式无效';
        return;
      }
      this.latest = v;
      this.checkError = null;
    } catch (e) {
      this.checkedAt = this.nowFn();
      const msg = sanitizeLogLine(errMsg(e));
      this.checkError = msg.startsWith('检查最新版本') ? msg : `检查最新版本失败: ${msg}`;
    }
  }

  /** 后台安装（没装）/ 升级（已装）；自定义路径、非 npm 安装或进行中抛 409 */
  async update(): Promise<PiCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    if (this.isCustom(env, info)) throw new HttpError(409, '已通过 COSYEE_PI 指定自定义程序，不支持自动安装或升级');
    if (info && info.installKind !== 'npm') throw new HttpError(409, '本机的 pi 不是通过 npm 安装的，请用原来的方式升级');
    if (this.job?.state === 'running') throw new HttpError(409, this.job.kind === 'install' ? '正在安装中，请稍候' : '正在升级中，请稍候');
    const kind: 'install' | 'update' = info ? 'update' : 'install';
    this.job = { kind, state: 'running', error: null };
    this.logLines = [];
    this.logBase = 0;
    this.appendLog(kind === 'install' ? '开始安装 Pi…' : '开始升级 Pi…');
    this.notify();
    this.jobPromise = this.runJob(kind, env);
    return this.status();
  }

  private async runJob(kind: 'install' | 'update', env: NodeJS.ProcessEnv): Promise<void> {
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
      const npm = this.findNpmFn(env, this.platform);
      if (!npm) {
        const error = `${prefix}失败：找不到 npm（请确认 Node.js 已安装且在 PATH 中）`;
        this.appendLog(error);
        this.job = { kind, state: 'failed', error };
        return;
      }
      const res = await this.runCmd(npm, ['install', '-g', `${PI_PACKAGE}@latest`], { env, signal: ac.signal, onLine: (l) => this.appendLog(l) });
      if (res.code !== 0) {
        const detail = lastNonEmptyLine(res.stderr) ?? lastNonEmptyLine(res.stdout);
        const error = detail ? `${prefix}失败（退出码 ${res.code}）: ${detail}` : `${prefix}失败（退出码 ${res.code}）`;
        this.appendLog(error);
        this.job = { kind, state: 'failed', error };
        return;
      }
      const next = this.resolveFn(this.envFn());
      if (!next) {
        const error = kind === 'install' ? '安装命令已完成，但没找到 pi' : '升级后没找到 pi';
        this.appendLog(error);
        this.job = { kind, state: 'failed', error };
        return;
      }
      const v = this.versionFn(next, this.envFn());
      this.appendLog(v ? `完成，当前版本：${v}` : '完成');
      this.job = null;
      try {
        this.onUpdated?.();
      } catch { /* ignore */ }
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
    return { lines: this.logLines.slice(Math.max(0, start - this.logBase)), next };
  }

  private appendLog(raw: string): void {
    this.logLines.push(sanitizeLogLine(raw));
    if (this.logLines.length > this.logMax) {
      const drop = this.logLines.length - this.logMax;
      this.logLines.splice(0, drop);
      this.logBase += drop;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.jobTimer) {
      clearTimeout(this.jobTimer);
      this.jobTimer = null;
    }
  }
}
