// DeepSeek Harness（dsh）本体的版本检查、安装 / 升级、日志与常驻进程管理。
// 对标 codebuddyCli.ts。差异：
// - 版本直接读包里的 package.json（dsh 是纯 node 包，不用起进程）；
// - dsh 目前只发预发布版（npm 的 latest tag 就是 0.2.2-rc.x），版本比较按 semver 预发布规则；
// - dsh 要求 Node.js >= 24.9，状态里带 nodeError 提示。
// 只走 npm 渠道（npm i -g @deepseek-ai/dsh@latest）；npm 用绝对路径启动（见 defaultFindNpm）。
import type { DshCliStatus } from '@cosyee/shared';
import { RunningError } from '../accounts/index.js';
import { fetchJsonLimited, pickString } from '../components/common.js';
import { HttpError } from '../workspaces.js';
import { type AgyCommandRunner, defaultRunCommand, lastNonEmptyLine, sanitizeLogLine } from './agyCli.js';
import { defaultFindNpm } from './codexCli.js';
import { DSH_PACKAGE, type DshInfo, dshNodeError, readDshVersion, resetDshResolveCache, resolveDshInfo } from './dsh.js';

export const DSH_NPM_LATEST_URL = 'https://registry.npmjs.org/@deepseek-ai/dsh/latest';

const CHECK_TIMEOUT_MS = 15_000;
const JOB_TIMEOUT_MS = 10 * 60_000;
const MANIFEST_MAX_BYTES = 256 * 1024;
const LOG_MAX_LINES = 2000;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isDshVersion(v: string | null | undefined): v is string {
  return typeof v === 'string' && SEMVER_RE.test(v.trim());
}

/** semver 优先级比较（含预发布：1.0.0-rc.1 < 1.0.0；数字标识按数值比） */
export function compareDshVersion(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d) return d > 0 ? 1 : -1;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const xa = pa.split('.');
  const xb = pb.split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const sa = xa[i];
    const sb = xb[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa);
    const nb = /^\d+$/.test(sb);
    if (na && nb) {
      const d = Number(sa) - Number(sb);
      if (d) return d > 0 ? 1 : -1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

export interface DshCliPool {
  stats(): { processes: number; sessions: number; busy: number };
  runningCount(accountId?: string): number;
  retireAll(): void;
  stopAll(force?: boolean): { stopped: boolean; running: number };
}

export interface DshCliOptions {
  pool?: DshCliPool;
  resolveDsh?: (env?: NodeJS.ProcessEnv) => DshInfo | null;
  readVersion?: (binJs: string) => string | null;
  nodeError?: (binJs: string, env: NodeJS.ProcessEnv) => string | null;
  env?: () => NodeJS.ProcessEnv;
  runCommand?: AgyCommandRunner;
  fetch?: typeof globalThis.fetch;
  findNpm?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  platform?: NodeJS.Platform;
  now?: () => number;
  checkTimeoutMs?: number;
  jobTimeoutMs?: number;
  logMaxLines?: number;
  onUpdated?: () => void;
  onChanged?: () => void;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class DshCli {
  private readonly pool?: DshCliPool;
  private readonly resolveFn: (env?: NodeJS.ProcessEnv) => DshInfo | null;
  private readonly readVersionFn: (binJs: string) => string | null;
  private readonly nodeErrorFn: (binJs: string, env: NodeJS.ProcessEnv) => string | null;
  private readonly envFn: () => NodeJS.ProcessEnv;
  private readonly runCmd: AgyCommandRunner;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly findNpmFn: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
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

  private job: DshCliStatus['job'] = null;
  private jobPromise: Promise<void> | null = null;
  private jobTimer: ReturnType<typeof setTimeout> | null = null;

  private logLines: string[] = [];
  private logBase = 0;
  private disposed = false;

  constructor(opts: DshCliOptions = {}) {
    this.pool = opts.pool;
    this.resolveFn = opts.resolveDsh ?? resolveDshInfo;
    this.readVersionFn = opts.readVersion ?? readDshVersion;
    this.nodeErrorFn = opts.nodeError ?? dshNodeError;
    this.envFn = opts.env ?? (() => process.env);
    this.runCmd = opts.runCommand ?? defaultRunCommand;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.findNpmFn = opts.findNpm ?? defaultFindNpm;
    this.platform = opts.platform ?? process.platform;
    this.nowFn = opts.now ?? Date.now;
    this.checkTimeoutMs = opts.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
    this.jobTimeoutMs = opts.jobTimeoutMs ?? JOB_TIMEOUT_MS;
    this.logMax = opts.logMaxLines ?? LOG_MAX_LINES;
    this.onUpdated = opts.onUpdated;
    this.onChanged = opts.onChanged;
  }

  private isCustom(env: NodeJS.ProcessEnv, info?: DshInfo | null): boolean {
    return info?.installKind === 'custom' || Boolean(env.COSYEE_DSH?.trim());
  }

  private notify(): void {
    if (this.disposed) return;
    try {
      this.onChanged?.();
    } catch { /* 回调异常不影响主流程 */ }
  }

  /** 同步读本机版本（读 package.json，不起进程） */
  cachedVersion(): string | null {
    const info = this.resolveFn(this.envFn());
    return info ? this.readVersionFn(info.binJs) : null;
  }

  /** 恢复上次检查到的最新版（组件调度器持久化的）；本进程已检查过就不覆盖 */
  restoreCheck(latest: string, at: number): void {
    if (this.checkedAt !== null || !isDshVersion(latest)) return;
    this.latest = latest;
    this.checkedAt = at;
    this.checkError = null;
  }

  async status(): Promise<DshCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    const installed = info !== null;
    const version = info ? this.readVersionFn(info.binJs) : null;
    const updateAvailable = Boolean(installed && version && this.latest && compareDshVersion(this.latest, version) > 0);
    const stats = this.pool ? this.pool.stats() : { processes: 0, sessions: 0, busy: 0 };
    const busy = this.pool ? this.pool.runningCount() : 0;
    let nodeError: string | null = null;
    if (info) {
      try {
        nodeError = this.nodeErrorFn(info.binJs, env);
      } catch {
        nodeError = null;
      }
    }
    return {
      installed,
      custom: this.isCustom(env, info),
      ...(info ? { installKind: info.installKind } : {}),
      version,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      nodeError,
      processes: stats.processes,
      busy,
      job: this.job ? { ...this.job } : null,
    };
  }

  /** 查 npm 上 latest tag 的版本；失败记入 checkError，绝不抛错 */
  async check(): Promise<DshCliStatus> {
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
      const data = await fetchJsonLimited(this.fetchFn, DSH_NPM_LATEST_URL, { timeoutMs: this.checkTimeoutMs, maxBytes: MANIFEST_MAX_BYTES });
      const rawVer = pickString(data, 'version');
      if (!isDshVersion(rawVer)) {
        this.checkedAt = this.nowFn();
        this.checkError = '官方版本信息版本号格式无效';
        return;
      }
      this.latest = rawVer.trim();
      this.checkedAt = this.nowFn();
      this.checkError = null;
    } catch (e) {
      this.checkedAt = this.nowFn();
      const msg = sanitizeLogLine(errMsg(e));
      this.checkError = msg.startsWith('检查最新版本') ? msg : `检查最新版本失败: ${msg}`;
    }
  }

  /** 启动后台升级（已安装）或安装（未安装）；custom 或进行中抛 409 */
  async update(): Promise<DshCliStatus> {
    const env = this.envFn();
    const info = this.resolveFn(env);
    if (this.isCustom(env, info)) throw new HttpError(409, '已通过 COSYEE_DSH 指定自定义程序，不支持自动安装或升级');
    if (this.job?.state === 'running') throw new HttpError(409, this.job.kind === 'install' ? '正在安装中，请稍候' : '正在升级中，请稍候');
    const kind: 'install' | 'update' = info ? 'update' : 'install';
    this.job = { kind, state: 'running', error: null };
    this.resetLog();
    this.appendLog(kind === 'install' ? '开始安装 DeepSeek Harness…' : '开始升级 DeepSeek Harness…');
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
    const verb = kind === 'install' ? '安装' : '升级';
    try {
      const npmPath = this.findNpmFn(env, this.platform);
      if (!npmPath) {
        const error = `${verb}失败：找不到 npm（DeepSeek Harness 通过 npm 安装，请先安装 Node.js 24.9 以上）`;
        this.appendLog(error);
        this.job = { kind, state: 'failed', error };
        return;
      }
      const res = await this.runCmd(npmPath, ['install', '-g', `${DSH_PACKAGE}@latest`], {
        env,
        signal: ac.signal,
        onLine: (line) => this.appendLog(line),
      });
      if (res.code !== 0) {
        const detail = lastNonEmptyLine(res.stderr) ?? lastNonEmptyLine(res.stdout);
        const error = detail ? `${verb}失败（退出码 ${res.code}）: ${detail}` : `${verb}失败（退出码 ${res.code}）`;
        this.appendLog(error);
        this.job = { kind, state: 'failed', error };
        return;
      }
      resetDshResolveCache();
      const next = this.resolveFn(this.envFn());
      if (!next) {
        const error = kind === 'install' ? '安装命令已完成，但未找到 dsh' : '升级后未找到 dsh';
        this.appendLog(error);
        this.job = { kind, state: 'failed', error };
        return;
      }
      const ver = this.readVersionFn(next.binJs);
      this.appendLog(ver ? `完成，当前版本：${ver}` : '完成');
      const nodeErr = this.nodeErrorFn(next.binJs, this.envFn());
      if (nodeErr) this.appendLog(`注意：${nodeErr}`);
      this.job = null;
      // 回收空闲常驻进程（新版本下次起进程生效），执行中的任务不打断
      this.pool?.retireAll();
      try {
        this.onUpdated?.();
      } catch { /* 回调异常不影响主流程 */ }
    } catch (e) {
      const error = timedOut ? `${verb}超时，已终止子进程` : `${verb}失败: ${sanitizeLogLine(errMsg(e))}`;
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

  /** 回收常驻 dsh 进程；有执行中任务且未 force 时抛 409 RunningError */
  async restart(opts?: { force?: boolean }): Promise<DshCliStatus> {
    if (this.pool) {
      const res = this.pool.stopAll(Boolean(opts?.force));
      if (!res.stopped) throw new RunningError(res.running, `有 ${res.running} 个委派任务正在执行，重启会中断它们`);
    }
    return this.status();
  }

  dispose(): void {
    this.disposed = true;
    if (this.jobTimer) {
      clearTimeout(this.jobTimer);
      this.jobTimer = null;
    }
  }
}
