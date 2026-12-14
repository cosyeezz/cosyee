// 各子代理 CLI（agy / codex / codebuddy / dsh / kirocli / pi）管理类的公共部分：
// 版本号比较、日志脱敏与缓冲、执行外部命令、版本探测缓存、检查最新版与安装 / 升级任务状态机。
// 注意：components/common.ts 在运行时依赖本模块（经 agyCli.ts 的转导出），这里不要反过来 import 它或任何子类，
// 否则循环依赖会让子类在 CliManager 初始化之前就执行 extends。
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RunningError } from '../accounts/index.js';
import { isFile, killTree, spawnSpec } from '../claude/bin.js';
import { HttpError } from '../workspaces.js';

const JOB_TIMEOUT_MS = 10 * 60_000;
/** 要下载几百 MB 安装包的升级（kiro-cli / agy）：慢线路上 10 分钟下不完，且不能续传 */
export const DOWNLOAD_JOB_TIMEOUT_MS = 45 * 60_000;
const LOG_MAX_LINES = 2000;
const LOG_LINE_MAX_CHARS = 2000;
const OUTPUT_CAPTURE_MAX = 64 * 1024;

const STRICT_SEMVER_RE = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;

export interface CliCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CliCommandOpts {
  versionBackend?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}

export type CliCommandRunner = (cmd: string, args: string[], opts: CliCommandOpts) => Promise<CliCommandResult>;

/** 常驻进程池（管理类只用到这几个方法） */
export interface CliPool {
  stats(): { processes: number; sessions: number; busy: number };
  runningCount(accountId?: string): number;
  retireAll(): void;
  stopAll(force?: boolean): { stopped: boolean; running: number };
}

export type CliJobKind = 'install' | 'update';

export interface CliJob {
  kind: CliJobKind;
  state: 'running' | 'failed';
  error: string | null;
}

export interface CliFileStat {
  mtimeMs: number;
  size: number;
}

// ───────────── 版本号与文本 ─────────────

/** 严格校验版本号形如 x.y.z */
export function isStrictSemver(v: string): boolean {
  return STRICT_SEMVER_RE.test(v);
}

/** 语义化版本比较（a > b 返回 1，相等返回 0，a < b 返回 -1）；非法输入按 0 处理 */
export function compareSemver(a: string, b: string): number {
  const ma = STRICT_SEMVER_RE.exec(a.trim());
  const mb = STRICT_SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

/** 本机版本去掉预发布 / 构建后缀（如 0.144.6-alpha.1）后是否低于 latest；任一缺失或不是 x.y.z 都算否 */
export function hasNewerRelease(current: string | null, latest: string | null): boolean {
  const base = current ? current.split(/[-+]/)[0]! : null;
  return Boolean(base && latest && isStrictSemver(base) && compareSemver(latest, base) > 0);
}

/** 去掉 ANSI / OSC 转义序列与回车符 */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

/** 清理单行日志：去 ANSI、遮掉令牌 / Bearer / 密钥 / 邮箱，限制长度 */
export function sanitizeLogLine(raw: string): string {
  let s = stripAnsi(raw);
  // Bearer 令牌
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  // JWT
  s = s.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]');
  // Google OAuth access / refresh token
  s = s.replace(/\bya29\.[A-Za-z0-9._-]{10,}/g, '[REDACTED]');
  s = s.replace(/\b1\/\/[A-Za-z0-9._-]{20,}/g, '[REDACTED]');
  // OpenAI API Key（sk-... / sk-proj-... / sk-svcacct-... / sk-admin-...）
  s = s.replace(/\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED]');
  // URL 查询参数中的敏感字段
  s = s.replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|key|secret|code)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
  // 键值对形式的 token / secret / key / authorization
  s = s.replace(
    /\b((?:access|refresh|id|auth|api|session|oauth)?[_-]?(?:token|secret|key|password|authorization))\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1$2[REDACTED]',
  );
  // 邮箱
  s = s.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');
  if (s.length > LOG_LINE_MAX_CHARS) s = s.slice(0, LOG_LINE_MAX_CHARS) + '…';
  return s;
}

export function lastNonEmptyLine(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = sanitizeLogLine(lines[i]!).trim();
    if (cleaned) return cleaned;
  }
  return null;
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ───────────── 文件、进程与网络 ─────────────

export function defaultStatFile(filePath: string): CliFileStat | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/** 执行外部命令（关闭 stdin、隐藏窗口、不启用 shell，Windows 下自动处理 .cmd/.bat） */
export async function defaultRunCommand(cmd: string, args: string[], opts: CliCommandOpts): Promise<CliCommandResult> {
  if (proxyPending()) await waitProxyReady();
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('操作已取消'));
      return;
    }
    const spec = spawnSpec(cmd, args);
    let proc: ChildProcess;
    try {
      assertProxyReady();
      proc = spawn(spec.command, spec.args, {
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: spec.verbatim,
      });
    } catch (e) {
      reject(e);
      return;
    }

    if (proc.pid && opts.versionBackend) {
      recordChild(proc.pid, 'cli-version', formatSpawnCmd(spec.command, spec.args), { backend: opts.versionBackend, direct: false });
    }
    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';

    const pushChunk = (chunk: string, isErr: boolean) => {
      if (isErr) {
        if (stderr.length < OUTPUT_CAPTURE_MAX) stderr += chunk;
        errBuf += chunk;
        const parts = errBuf.split(/\r?\n/);
        errBuf = parts.pop() ?? '';
        for (const l of parts) opts.onLine?.(l);
      } else {
        if (stdout.length < OUTPUT_CAPTURE_MAX) stdout += chunk;
        outBuf += chunk;
        const parts = outBuf.split(/\r?\n/);
        outBuf = parts.pop() ?? '';
        for (const l of parts) opts.onLine?.(l);
      }
    };

    proc.stdout?.on('data', (d: Buffer | string) => pushChunk(d.toString('utf8'), false));
    proc.stderr?.on('data', (d: Buffer | string) => pushChunk(d.toString('utf8'), true));

    const onAbort = () => {
      if (proc.pid) killTree(proc.pid);
      else try { proc.kill(); } catch { /* 忽略 */ }
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    proc.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    proc.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (outBuf) opts.onLine?.(outBuf);
      if (errBuf) opts.onLine?.(errBuf);
      if (opts.signal?.aborted) {
        reject(new Error('操作已超时或取消'));
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function readTextLimited(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = res.headers?.get?.('content-length');
  if (lenHeader) {
    const n = Number(lenHeader);
    if (Number.isFinite(n) && n > maxBytes) throw new Error('响应体积超出限制');
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('响应体积超出限制');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('响应体积超出限制');
  return text;
}

/**
 * 在 PATH 里找 npm，返回绝对路径；找不到时再看当前 node 所在目录（官方安装包 npm 与 node 放在一起）。
 * 必须用绝对路径启动：Windows 上以带引号的裸名 `"npm.cmd"` 经 cmd.exe 启动时，
 * 批处理里的 %~dp0 会被解析成当前工作目录，npm.cmd 就会去 cwd\node_modules\npm 找 npm-cli.js 而崩溃。
 */
export function defaultFindNpm(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .map((d) => (platform === 'win32' ? d.trim().replace(/^"|"$/g, '') : d.trim()))
    .filter((d) => d && path.isAbsolute(d));
  dirs.push(path.dirname(process.execPath));
  const names = platform === 'win32' ? ['npm.cmd', 'npm.exe'] : ['npm'];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (isFile(p)) return p;
    }
  }
  return null;
}

/** 运行官方安装脚本的命令（Windows 走 PowerShell，其它平台走 bash）；地址必须是写死的常量 */
export function officialScriptCommand(platform: NodeJS.Platform, ps1Url: string, shUrl: string): { cmd: string; args: string[] } {
  if (platform === 'win32') {
    return {
      cmd: 'powershell.exe',
      args: [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `& ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing -Uri '${ps1Url}')))`,
      ],
    };
  }
  return { cmd: 'bash', args: ['-c', `set -o pipefail; curl -fsSL '${shUrl}' | bash`] };
}

// ───────────── 版本缓存 ─────────────

export interface CliVersionProbeOptions {
  statFile: (filePath: string) => CliFileStat | null;
  /** 跑一次版本命令 */
  run: (execPath: string, signal: AbortSignal) => Promise<CliCommandResult>;
  /** 从命令输出里取版本号；取不到返回 null */
  parse: (output: string) => string | null;
  timeoutMs: number;
}

/** 起进程读版本号，按路径 + mtime + size 缓存；并发读取合并成一次 */
export class CliVersionProbe {
  private cache: ({ path: string; version: string } & CliFileStat) | null = null;
  private inflight: Promise<string | null> | null = null;
  private seq = 0;
  private ac: AbortController | null = null;

  constructor(private readonly opts: CliVersionProbeOptions) {}

  get busy(): boolean {
    return this.inflight !== null;
  }

  private hit(execPath: string, st: CliFileStat | null): string | null {
    const c = this.cache;
    if (!c || c.path !== execPath) return null;
    const same = st ? c.mtimeMs === st.mtimeMs && c.size === st.size : c.mtimeMs === -1 && c.size === -1;
    return same ? c.version : null;
  }

  /** 同步查缓存，不起进程 */
  peek(execPath: string): string | null {
    return this.hit(execPath, this.opts.statFile(execPath));
  }

  /** 读版本号；失败返回 null */
  async read(execPath: string, force = false): Promise<string | null> {
    const st = this.opts.statFile(execPath);
    if (!force) {
      const cached = this.hit(execPath, st);
      if (cached !== null) return cached;
      // force（升级刚结束）不复用升级前发起的探测，否则会拿到旧版本号
      if (this.inflight) return this.inflight;
    }

    const seq = ++this.seq;
    const p = (async (): Promise<string | null> => {
      const ac = new AbortController();
      this.ac = ac;
      const timer = setTimeout(() => ac.abort(), this.opts.timeoutMs);
      timer.unref?.();
      try {
        const res = await this.opts.run(execPath, ac.signal);
        if (res.code !== 0) return null;
        const parsed = this.opts.parse(res.stdout) ?? this.opts.parse(res.stderr);
        // 缓存键用探测前的文件信息：探测期间文件被换掉时，下次会因不匹配而重读
        if (parsed && this.seq === seq) {
          this.cache = { path: execPath, mtimeMs: st ? st.mtimeMs : -1, size: st ? st.size : -1, version: parsed };
        }
        return parsed;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        if (this.ac === ac) this.ac = null;
      }
    })();

    this.inflight = p;
    try {
      return await p;
    } finally {
      if (this.inflight === p) this.inflight = null;
    }
  }

  clear(): void {
    this.cache = null;
  }

  abort(): void {
    this.ac?.abort();
  }
}

/**
 * 同步探测版本号的缓存（给不能等异步结果的 availability 一类调用用）：
 * 按 key（一般是可执行文件路径）缓存，成功缓存到 clear()，失败过了 retryMs 才重试。
 */
export function createSyncVersionCache(opts: { retryMs?: number; now?: () => number } = {}): {
  get(key: string, probe: () => string | null): string | null;
  clear(): void;
} {
  const retryMs = opts.retryMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { version: string | null; at: number }>();
  return {
    get(key, probe) {
      const hit = cache.get(key);
      if (hit && (hit.version !== null || now() - hit.at < retryMs)) return hit.version;
      const version = probe();
      cache.set(key, { version, at: now() });
      return version;
    },
    clear: () => cache.clear(),
  };
}

// ───────────── 日志、进程池 ─────────────

/** 带上限的增量日志缓冲（写入时脱敏） */
export class CliLogBuffer {
  private lines: string[] = [];
  private base = 0;

  constructor(private readonly max: number) {}

  append(raw: string): void {
    this.lines.push(sanitizeLogLine(raw));
    if (this.lines.length > this.max) {
      const drop = this.lines.length - this.max;
      this.lines.splice(0, drop);
      this.base += drop;
    }
  }

  reset(): void {
    this.lines = [];
    this.base = 0;
  }

  /** 读取增量日志；超过上限截断头部后 next 仍单调递增 */
  read(from = 0): { lines: string[]; next: number } {
    const start = Number.isInteger(from) && from > 0 ? from : 0;
    const next = this.base + this.lines.length;
    if (start >= next) return { lines: [], next };
    return { lines: this.lines.slice(Math.max(0, start - this.base)), next };
  }
}

/** 状态里的常驻进程数与执行中任务数；没有进程池都是 0 */
export function poolUsage(pool: CliPool | undefined): { processes: number; busy: number } {
  const processes = pool ? pool.stats().processes : 0;
  const busy = pool ? pool.runningCount() : 0;
  return { processes, busy };
}

/** 回收常驻进程；有执行中任务且未 force 时抛 409 RunningError */
export function stopPool(pool: CliPool | undefined, force: boolean): void {
  if (!pool) return;
  const res = pool.stopAll(force);
  if (!res.stopped) {
    throw new RunningError(res.running, `有 ${res.running} 个委派任务正在执行，重启会中断它们`);
  }
}

/** 用环境变量指定了自定义程序时，拒绝安装 / 升级 */
export function customProgramError(envName: string): HttpError {
  return new HttpError(409, `已通过 ${envName} 指定自定义程序，不支持自动安装或升级`);
}

// ───────────── 管理类基类 ─────────────

export interface CliManagerOptions {
  /** 环境变量；默认 () => process.env */
  env?: () => NodeJS.ProcessEnv;
  /** 执行外部命令 */
  runCommand?: CliCommandRunner;
  /** 系统平台（测试可注入） */
  platform?: NodeJS.Platform;
  /** 时钟（测试可注入） */
  now?: () => number;
  /** 安装 / 升级总超时（ms），默认 10 分钟 */
  jobTimeoutMs?: number;
  /** 日志缓冲区最大行数，默认 2000 */
  logMaxLines?: number;
  /** 安装 / 升级成功后的钩子（由子类决定是否调用） */
  onUpdated?: () => void;
  /** 状态变化回调（安装 / 升级开始或结束时触发） */
  onChanged?: () => void;
}

export interface CliJobContext {
  kind: CliJobKind;
  /** 「安装」或「升级」，拼错误信息用 */
  verb: '安装' | '升级';
  /** 执行安装 / 升级命令，输出写进日志；成功返回 null，退出码非 0 返回失败原因 */
  exec(cmd: string, args: string[], opts?: CliExecOpts): Promise<string | null>;
}

export interface CliExecOpts {
  /** 返回正在下载的临时文件路径（还没出现返回 null）；执行期间定时读它的大小，把下载进度写进日志 */
  watchDownload?: () => string | null;
  /** 查安装包总大小（字节）；查不到返回 null。和命令并行执行，查到后进度里带总量、百分比和剩余时间 */
  totalSize?: () => Promise<number | null>;
}

/** HEAD 请求取 Content-Length；任何失败返回 null（只用于显示进度，不影响升级） */
export async function fetchContentLength(
  fetchFn: typeof globalThis.fetch,
  url: string,
  timeoutMs = 8_000,
): Promise<number | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(url, { method: 'HEAD', headers: { 'User-Agent': 'cosyee-update-check/1.0' }, signal: ac.signal });
    if (!res.ok) return null;
    const n = Number(res.headers.get('content-length'));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function formatEta(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} 秒`;
  return `${Math.ceil(seconds / 60)} 分钟`;
}

const PROGRESS_INTERVAL_MS = 5_000;

function formatBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

/** 定时读下载临时文件的大小并回调一行进度；返回停止函数。文件没出现或大小没变时不输出 */
export function watchDownloadProgress(
  watch: () => string | null,
  write: (line: string) => void,
  intervalMs = PROGRESS_INTERVAL_MS,
  now: () => number = Date.now,
  getTotal: () => number | null = () => null,
): () => void {
  let lastSize = -1;
  let lastAt = now();
  let lastPath = '';
  const timer = setInterval(() => {
    try {
      const file = watch();
      if (!file) return;
      const size = fs.statSync(file).size;
      const at = now();
      if (file !== lastPath) {
        lastPath = file;
        lastSize = size;
        lastAt = at;
      } else if (size !== lastSize) {
        const speed = ((size - lastSize) / Math.max(1, at - lastAt)) * 1000;
        const total = getTotal();
        const rate = `${formatBytes(Math.max(0, speed))}/s`;
        if (total && total >= size) {
          const pct = Math.min(100, Math.floor((size / total) * 100));
          const eta = speed > 0 ? `，剩余约 ${formatEta((total - size) / speed)}` : '';
          write(`下载中：${formatBytes(size)} / ${formatBytes(total)}（${pct}%），${rate}${eta}`);
        } else {
          write(`下载中：已下载 ${formatBytes(size)}，${rate}`);
        }
        lastSize = size;
        lastAt = at;
      }
    } catch { /* 文件消失或读取失败：下一轮再试 */ }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** 任务体的结果：字符串是失败原因；函数表示成功，在任务状态清掉之后执行（回收进程、触发钩子） */
export type CliJobOutcome = string | (() => void);

/** 检查最新版、安装 / 升级任务（含超时与日志）、退出清理；S 是子类的状态类型 */
export abstract class CliManager<S> {
  protected readonly envFn: () => NodeJS.ProcessEnv;
  protected readonly runCmd: CliCommandRunner;
  protected readonly platform: NodeJS.Platform;
  protected readonly nowFn: () => number;
  private readonly jobTimeoutMs: number;
  private readonly onUpdated?: () => void;
  private readonly onChanged?: () => void;

  protected latest: string | null = null;
  protected checkedAt: number | null = null;
  protected checkError: string | null = null;
  private checkInflight: Promise<void> | null = null;

  private job: CliJob | null = null;
  private jobPromise: Promise<void> | null = null;
  private jobTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly logs: CliLogBuffer;
  protected disposed = false;

  constructor(opts: CliManagerOptions) {
    this.envFn = opts.env ?? (() => process.env);
    this.runCmd = opts.runCommand ?? defaultRunCommand;
    this.platform = opts.platform ?? process.platform;
    this.nowFn = opts.now ?? Date.now;
    this.jobTimeoutMs = opts.jobTimeoutMs ?? JOB_TIMEOUT_MS;
    this.logs = new CliLogBuffer(opts.logMaxLines ?? LOG_MAX_LINES);
    this.onUpdated = opts.onUpdated;
    this.onChanged = opts.onChanged;
  }

  /** 读取当前状态（不访问网络） */
  abstract status(): Promise<S>;

  /** 查一次最新版并记下结果；不抛错 */
  protected abstract doCheck(): Promise<void>;

  /** 版本号格式是否可以记为最新版 */
  protected isValidLatest(v: string): boolean {
    return isStrictSemver(v);
  }

  protected notify(): void {
    if (this.disposed) return;
    try {
      this.onChanged?.();
    } catch { /* 回调异常不影响主流程 */ }
  }

  protected runUpdatedHook(): void {
    try {
      this.onUpdated?.();
    } catch { /* 回调异常不影响主流程 */ }
  }

  /** 同步返回缓存的版本号；缓存缺失或文件变了返回 null，并在后台预读一次 */
  protected peekVersion(probe: CliVersionProbe, execPath: string): string | null {
    const cached = probe.peek(execPath);
    if (cached !== null) return cached;
    if (!this.disposed && !probe.busy) this.readVersionInBackground(probe, execPath);
    return null;
  }

  /** 后台读版本号，读到就通知状态变化 */
  protected readVersionInBackground(probe: CliVersionProbe, execPath: string): void {
    void probe.read(execPath).then((v) => {
      if (v) this.notify();
    });
  }

  /** 恢复上次检查到的最新版（组件调度器持久化的）；本进程已检查过就不覆盖 */
  restoreCheck(latest: string, at: number): void {
    if (this.checkedAt !== null || !this.isValidLatest(latest)) return;
    this.latest = latest;
    this.checkedAt = at;
    this.checkError = null;
  }

  /** 查询最新版本；并发调用合并成一次，失败记入 checkError，绝不抛错崩溃 */
  async check(): Promise<S> {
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

  protected checkSucceeded(latest: string): void {
    this.latest = latest;
    this.checkedAt = this.nowFn();
    this.checkError = null;
  }

  protected checkFailed(error: string): void {
    this.checkedAt = this.nowFn();
    this.checkError = error;
  }

  /** 从 npm registry 查最新版（codex / codebuddy / dsh / pi）；loadVersion 返回响应里的 version 字段 */
  protected async checkNpmLatest(loadVersion: () => Promise<string>): Promise<void> {
    try {
      const version = await loadVersion();
      if (!this.isValidLatest(version)) {
        this.checkFailed('官方版本信息版本号格式无效');
        return;
      }
      this.checkSucceeded(version);
    } catch (e) {
      const msg = sanitizeLogLine(errMsg(e));
      this.checkFailed(msg.startsWith('检查最新版本') ? msg : `检查最新版本失败: ${msg}`);
    }
  }

  /** 状态里的任务字段（副本） */
  protected jobSnapshot(): CliJob | null {
    return this.job ? { ...this.job } : null;
  }

  protected assertNoRunningJob(): void {
    if (this.job?.state === 'running') {
      throw new HttpError(409, this.job.kind === 'install' ? '正在安装中，请稍候' : '正在升级中，请稍候');
    }
  }

  /** 启动后台安装 / 升级任务并返回当前状态；调用前子类自己做好前置检查 */
  protected startJob(
    kind: CliJobKind,
    startLine: string,
    env: NodeJS.ProcessEnv,
    body: (job: CliJobContext) => Promise<CliJobOutcome>,
  ): Promise<S> {
    this.job = { kind, state: 'running', error: null };
    this.logs.reset();
    this.logs.append(startLine);
    this.notify();
    this.jobPromise = this.runJob(kind, env, body);
    return this.status();
  }

  private async runJob(
    kind: CliJobKind,
    env: NodeJS.ProcessEnv,
    body: (job: CliJobContext) => Promise<CliJobOutcome>,
  ): Promise<void> {
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, this.jobTimeoutMs);
    timer.unref?.();
    this.jobTimer = timer;
    const verb = kind === 'install' ? '安装' : '升级';
    const fail = (error: string) => {
      this.logs.append(error);
      this.job = { kind, state: 'failed', error };
    };

    try {
      const outcome = await body({
        kind,
        verb,
        exec: async (cmd, args, execOpts) => {
          let total: number | null = null;
          if (execOpts?.watchDownload && execOpts.totalSize) {
            void execOpts.totalSize().then(
              (n) => { total = n; },
              () => {},
            );
          }
          const stopWatch = execOpts?.watchDownload
            ? watchDownloadProgress(execOpts.watchDownload, (line) => this.logs.append(line), undefined, undefined, () => total)
            : null;
          let res: CliCommandResult;
          try {
            res = await this.runCmd(cmd, args, { env, signal: ac.signal, onLine: (line) => this.logs.append(line) });
          } finally {
            stopWatch?.();
          }
          if (res.code === 0) return null;
          const detail = lastNonEmptyLine(res.stderr) ?? lastNonEmptyLine(res.stdout);
          return detail ? `${verb}失败（退出码 ${res.code}）: ${detail}` : `${verb}失败（退出码 ${res.code}）`;
        },
      });
      if (typeof outcome === 'string') {
        fail(outcome);
        return;
      }
      this.job = null;
      outcome();
    } catch (e) {
      fail(timedOut ? `${verb}超时，已终止子进程` : `${verb}失败: ${sanitizeLogLine(errMsg(e))}`);
    } finally {
      clearTimeout(timer);
      if (this.jobTimer === timer) this.jobTimer = null;
      this.notify();
    }
  }

  /** 任务体里写一行日志 */
  protected appendLog(line: string): void {
    this.logs.append(line);
  }

  /** 等待当前后台安装 / 升级任务结束（测试用） */
  waitForJob(): Promise<void> {
    return this.jobPromise ?? Promise.resolve();
  }

  /** 读取增量日志 */
  log(from = 0): { lines: string[]; next: number } {
    return this.logs.read(from);
  }

  /** 退出清理时要中止的只读操作（版本探测、版本检查） */
  protected abortReads(): void {}

  /**
   * 服务端退出清理：中止只读操作；不杀正在进行的安装 / 升级子进程树——它们正在下载并替换磁盘上的程序，
   * 中途强杀可能留下半写损坏的文件，影响用户在 Cosyee 之外使用；只清掉超时定时器、停止向外触发回调。
   */
  dispose(): void {
    this.disposed = true;
    this.abortReads();
    if (this.jobTimer) {
      clearTimeout(this.jobTimer);
      this.jobTimer = null;
    }
  }
}
