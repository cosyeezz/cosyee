// 服务端 rebuild 编排：校验源码目录 → 调本机客户端暂存编译 → 落盘 restart.json → 响应后排空并切换重启 → 启动后回报结果。
import crypto from 'node:crypto';
import { notifySession } from '../session/coordinator/notice.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DrainBeginOptions, DrainReport } from '../session/coordinator/drain.js';
import { writeJsonAtomicSync } from '../state.js';
import {
  ManageClient,
  ManageUnavailableError,
  type ClientJob,
  type ManageClientOptions,
} from './client.js';

export const RESTART_FILE_NAME = 'restart.json';
export const RESTART_TTL_MS = 30 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_BUILD_TIMEOUT_MS = 18 * 60 * 1000;
const DEFAULT_STATUS_TIMEOUT_MS = 5000;
const DEFAULT_ROLLBACK_QUERY_TIMEOUT_MS = 1500;
const MAX_LOG_BUFFER_LINES = 400;
const FAILURE_LOG_TAIL_LINES = 40;
const MAX_POLL_NET_ERRORS = 3;

export type RebuildStage =
  | 'not-source-repo'
  | 'unavailable'
  | 'busy'
  | 'pull-failed'
  | 'install-failed'
  | 'build-failed'
  | 'draining';

export interface RebuildInput {
  sessionId?: string;
  cwd?: string;
}

export interface RebuildResult {
  ok: boolean;
  stage?: RebuildStage;
  message: string;
}

export interface RestartRecord {
  id: string;
  initiator?: string;
  cwd?: string;
  startedAt: number;
  fromBuild: string;
}

function parseRestartRecord(raw: string): RestartRecord | null {
  try {
    const value = JSON.parse(raw);
    if (typeof value?.id !== 'string' || !Number.isFinite(value.startedAt) ||
        typeof value.fromBuild !== 'string' || !value.fromBuild) return null;
    return {
      id: value.id,
      ...(typeof value.initiator === 'string' && value.initiator ? { initiator: value.initiator } : {}),
      ...(typeof value.cwd === 'string' && value.cwd ? { cwd: value.cwd } : {}),
      startedAt: value.startedAt,
      fromBuild: value.fromBuild,
    };
  } catch {
    return null;
  }
}

/**
 * 老客户端把关闭时的 503 当作进程已退出，此时旧服务仍可能持有端口和状态库。
 * 只在编译切换时等待同一端口的旧实例。记录仍留给 prepareStartup 判定成功或回退。
 */
export async function waitForPreviousServer(stateDir: string, port: number, shutdownGraceMs: number): Promise<void> {
  let pid: number;
  try {
    const record = parseRestartRecord(fs.readFileSync(path.join(stateDir, RESTART_FILE_NAME), 'utf8'));
    if (!record) return;
    const age = Date.now() - record.startedAt;
    if (age < 0 || age > RESTART_TTL_MS) return;
    const previous = JSON.parse(fs.readFileSync(path.join(stateDir, 'agent-api.json'), 'utf8'));
    if (previous?.url !== `http://127.0.0.1:${port}`) return;
    pid = previous.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  } catch {
    return;
  }

  // 不延长原服务自身的退出保护窗口。启动前还没有监听器，等待用的 timer 必须保持引用。
  const deadline = performance.now() + shutdownGraceMs;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0); // 只检查进程是否存在，不发送终止信号
    } catch {
      return;
    }
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
}

export interface RebuildDrain {
  readonly active: boolean;
  begin(reason: string, opts?: DrainBeginOptions): Promise<DrainReport>;
  cancel(): void;
}

export interface RebuildManager {
  knownCwd(id: string): string | undefined;
  coordinator: Pick<import('../session/types.js').Coordinator, 'run'> & { recovery: { hasPendingResume(id: string): boolean } };
}

export interface RebuildOrchestratorOptions {
  /** 服务运行的源码仓库根目录；非源码运行为 null */
  sourceRepo: string | null;
  /** 状态目录（用于读写 restart.json） */
  stateDir: string;
  /** 本机客户端管理接口（可传入自定义 ManageClient 或配置项） */
  client?: ManageClient | ManageClientOptions;
  /** 排空控制器（可在构造时传，也可后续 attach） */
  drain?: RebuildDrain;
  /** 会话管理器（可在构造时传，也可后续 attach） */
  manager?: RebuildManager;
  /** 当前运行版本标识（测试可注入）；默认按入口 bundle/文件计算内容哈希 */
  buildId?: string | (() => string);
  /** 当前时间（测试可注入），默认 Date.now */
  now?: () => number;
  /** 轮询间隔毫秒，默认 1000 */
  pollIntervalMs?: number;
  /** 单次编译轮询上限毫秒，默认 18 分钟 */
  buildTimeoutMs?: number;
  /** 启动回退原因查询超时毫秒，默认 1500 */
  rollbackQueryTimeoutMs?: number;
  /** 响应后异步调度函数，默认 setImmediate */
  schedule?: (fn: () => void) => void;
  /** 路径比较是否大小写不敏感（默认 Windows 为 true） */
  caseInsensitivePaths?: boolean;
}

interface PendingStartupNotice {
  id: string;
  initiator: string;
  cwd?: string;
  text: string;
  delivered: boolean;
}

/** 计算当前运行版本标识：结合入口文件与同目录 web/index.html（若有）的内容和元数据做 SHA-256 */
export function computeBuildId(entryPath?: string): string {
  const candidates = [entryPath, process.argv[1], fileURLToPath(import.meta.url)].filter(
    (p): p is string => typeof p === 'string' && p.length > 0,
  );
  for (const p of candidates) {
    try {
      const resolved = path.resolve(p);
      const st = fs.statSync(resolved);
      if (!st.isFile()) continue;
      const hash = crypto.createHash('sha256');
      hash.update(fs.readFileSync(resolved));
      hash.update(`|size:${st.size}|mtime:${Math.trunc(st.mtimeMs)}`);
      const webIndex = path.join(path.dirname(resolved), 'web', 'index.html');
      try {
        const wst = fs.statSync(webIndex);
        if (wst.isFile()) {
          hash.update('|web:');
          hash.update(fs.readFileSync(webIndex));
          hash.update(`|wsize:${wst.size}|wmtime:${Math.trunc(wst.mtimeMs)}`);
        }
      } catch { /* 非打包布局无 web/index.html */ }
      return hash.digest('hex').slice(0, 24);
    } catch { /* 尝试下一个候选 */ }
  }
  return `pid-${process.pid}`;
}

function normalizePath(p: string, caseInsensitive: boolean): string {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch { /* 路径不存在时沿用 path.resolve */ }
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

/** 判断 child 是否位于 parent 目录内（含等于 parent） */
export function isPathInside(child: string, parent: string, caseInsensitive = process.platform === 'win32'): boolean {
  if (!child || !parent) return false;
  const normParent = normalizePath(parent, caseInsensitive);
  const normChild = normalizePath(child, caseInsensitive);
  const rel = path.relative(normParent, normChild);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

/** 将客户端 build-staged 的失败 step / error 映射到 CLI 约定的 stage */
export function mapBuildFailureStage(step?: string | null, error?: string | null): 'pull-failed' | 'install-failed' | 'build-failed' {
  const s = (step ?? '').trim();
  if (s) {
    if (s.includes('拉取')) return 'pull-failed';
    if (s.includes('安装依赖')) return 'install-failed';
    if (s.includes('编译')) return 'build-failed';
  }
  const e = (error ?? '').trim();
  if (e) {
    if (/拉取|git\b|fetch|pull|快进|ff-only|未提交|冲突|远端|分支/i.test(e)) return 'pull-failed';
    if (/安装依赖|npm\s+(?:install|ci)|node_modules|依赖安装/i.test(e)) return 'install-failed';
  }
  return 'build-failed';
}

function formatFailureMessage(error: string | null | undefined, lines: string[]): string {
  const base = (error && error.trim()) || '编译失败';
  if (lines.length === 0) return base;
  const tail = lines.slice(-FAILURE_LOG_TAIL_LINES);
  return `${base}\n\n最近日志（末尾 ${tail.length} 行）：\n${tail.map((l) => (l.length > DETAIL_MAX_LINE ? `${l.slice(0, DETAIL_MAX_LINE)}…（截断）` : l)).join('\n')}`;
}

const DETAIL_MAX_LINE = 240;
const DETAIL_MAX_LINES = 24;

/**
 * 精简启动失败原因：打包产物报错时 stderr 会带出整行压缩代码和满屏空格的定位符，
 * 去掉空白/定位符行、单行截断、只留末尾若干行（报错与栈帧在末尾）。
 */
export function compactDetail(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '' && !/^\s*[\^~]+\s*$/.test(l))
    .map((l) => (l.length > DETAIL_MAX_LINE ? `${l.slice(0, DETAIL_MAX_LINE)}…（截断）` : l));
  const tail = lines.length > DETAIL_MAX_LINES ? ['…', ...lines.slice(-DETAIL_MAX_LINES)] : lines;
  return tail.join('\n');
}

function extractRollbackDetail(raw: string): string {
  let trimmed = raw.trim();
  const prefixes = ['新版本启动失败，已回退到上一版：', '新版本启动失败：'];
  for (const prefix of prefixes) {
    if (trimmed.startsWith(prefix)) {
      trimmed = trimmed.slice(prefix.length).trim();
      break;
    }
  }
  return compactDetail(trimmed);
}

function formatRollbackNotice(detail: string | null): string {
  if (!detail) return '新版本启动失败，已回退到上一版（原因见客户端日志）。';
  return `新版本启动失败，已回退到上一版。原因：${detail}`;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export class RebuildOrchestrator {
  private readonly sourceRepo: string | null;
  private readonly restartFile: string;
  private readonly client: ManageClient;
  private drain?: RebuildDrain;
  private manager?: RebuildManager;
  private readonly getBuildId: () => string;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly buildTimeoutMs: number;
  private readonly rollbackQueryTimeoutMs: number;
  private readonly schedule: (fn: () => void) => void;
  private readonly caseInsensitivePaths: boolean;

  private inFlight = false;
  private pendingNotice: PendingStartupNotice | null = null;

  constructor(opts: RebuildOrchestratorOptions) {
    this.sourceRepo = opts.sourceRepo && opts.sourceRepo.trim() ? opts.sourceRepo.trim() : null;
    this.restartFile = path.join(opts.stateDir, RESTART_FILE_NAME);
    this.client = opts.client instanceof ManageClient ? opts.client : new ManageClient(opts.client);
    this.drain = opts.drain;
    this.manager = opts.manager;
    this.getBuildId = typeof opts.buildId === 'function'
      ? opts.buildId
      : typeof opts.buildId === 'string'
        ? () => opts.buildId as string
        : (() => {
            let cached: string | null = null;
            return () => (cached ??= computeBuildId());
          })();
    this.now = opts.now ?? Date.now;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.buildTimeoutMs = opts.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
    this.rollbackQueryTimeoutMs = opts.rollbackQueryTimeoutMs ?? DEFAULT_ROLLBACK_QUERY_TIMEOUT_MS;
    this.schedule = opts.schedule ?? ((fn) => { setImmediate(fn); });
    this.caseInsensitivePaths = opts.caseInsensitivePaths ?? (process.platform === 'win32');
  }

  /** 绑定运行期依赖（用于先 prepareStartup 再构造 Manager / DrainController 的启动顺序） */
  attach(deps: { drain?: RebuildDrain; manager?: RebuildManager }): void {
    if (deps.drain) this.drain = deps.drain;
    if (deps.manager) this.manager = deps.manager;
  }

  /** restart.json 路径（测试可检查） */
  get restartRecordPath(): string {
    return this.restartFile;
  }

  /** 启动阶段（在构造 Manager 前调用）：读取并清理 restart.json，判定成功/回退并准备好回报文案 */
  async prepareStartup(): Promise<void> {
    const record = this.readRestartRecord();
    if (!record) return;

    const age = this.now() - record.startedAt;
    if (!Number.isFinite(age) || age > RESTART_TTL_MS) {
      this.removeRestartRecord();
      return;
    }

    const currentBuild = this.getBuildId();
    let text: string;
    if (currentBuild !== record.fromBuild) {
      text = '编译重启成功，已运行新版本。';
    } else {
      const detail = await this.fetchRollbackReason();
      text = formatRollbackNotice(detail);
    }

    this.removeRestartRecord();
    if (record.initiator) {
      this.pendingNotice = {
        id: record.id,
        initiator: record.initiator,
        ...(record.cwd ? { cwd: record.cwd } : {}),
        text,
        delivered: false,
      };
    }
  }

  /** 供 Manager 续接扩展点（同步）调用：把编译重启结果附在发起会话的续接说明里 */
  resumeExtras(sessionId: string): string[] {
    if (!this.pendingNotice || this.pendingNotice.delivered) return [];
    if (this.pendingNotice.initiator !== sessionId) return [];
    this.pendingNotice.delivered = true;
    return [this.pendingNotice.text];
  }

  /** 启动收尾（构造 Manager 之后调用）：若发起会话没有 inflight 不会被续接，则补发一条内部消息告知结果 */
  async deliverStartupNoticeIfNotResuming(): Promise<void> {
    if (!this.pendingNotice || this.pendingNotice.delivered) return;
    const manager = this.manager;
    if (!manager) return;
    if (manager.coordinator.recovery.hasPendingResume(this.pendingNotice.initiator)) return;
    this.pendingNotice.delivered = true;
    const { id, initiator, text, cwd } = this.pendingNotice;
    await notifySession(manager.coordinator, initiator, text, `restart:${id}`, 'restart', cwd);
  }

  /** 处理 POST /api/toolkit/agent/rebuild */
  async handle(input: RebuildInput): Promise<RebuildResult> {
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
    const rawCwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined;
    const effectiveCwd = rawCwd ?? (sessionId ? this.manager?.knownCwd(sessionId) : undefined);

    // a. 源码目录校验
    if (!this.sourceRepo) {
      return {
        ok: false,
        stage: 'not-source-repo',
        message: '当前服务不是从源码目录运行，无法编译重启。',
      };
    }
    if (!effectiveCwd || !isPathInside(effectiveCwd, this.sourceRepo, this.caseInsensitivePaths)) {
      return {
        ok: false,
        stage: 'not-source-repo',
        message: `当前工作目录不在服务所用源码目录（${this.sourceRepo}）内，无法直接编译重启。改动需先提交并推送到远端仓库，客户端拉取后才会生效。`,
      };
    }

    // b. 并发与排空互斥
    if (this.inFlight || this.drain?.active) {
      return {
        ok: false,
        stage: 'busy',
        message: '已有编译重启或排空流程正在进行中，请稍候再试。',
      };
    }

    this.inFlight = true;
    let handedOffToDrain = false;
    try {
      // c. 探测本机客户端状态
      let prevBuildStartedAt: number | undefined;
      try {
        const status = await this.client.getStatus(DEFAULT_STATUS_TIMEOUT_MS);
        if (status.job?.kind === 'build-staged' && status.job.startedAt !== undefined) {
          prevBuildStartedAt = status.job.startedAt;
        }
      } catch (e) {
        if (e instanceof ManageUnavailableError) {
          return {
            ok: false,
            stage: 'unavailable',
            message: '本机客户端未运行或管理端口不可用。',
          };
        }
        return {
          ok: false,
          stage: 'unavailable',
          message: `本机客户端管理接口不可用：${e instanceof Error ? e.message : String(e)}`,
        };
      }

      // d. 触发 build-staged 并轮询日志直到结束
      const requestedAt = this.now();
      const started = await this.client.postBuildStaged(DEFAULT_STATUS_TIMEOUT_MS);
      if (!started.ok) {
        if (started.unavailable) {
          return {
            ok: false,
            stage: 'unavailable',
            message: '本机客户端未运行或管理端口不可用。',
          };
        }
        if (started.status === 409) {
          return {
            ok: false,
            stage: 'busy',
            message: started.error || '本机客户端当前正忙，无法启动编译。',
          };
        }
        return {
          ok: false,
          stage: 'build-failed',
          message: started.error || `启动编译失败（HTTP ${started.status}）`,
        };
      }

      const pollOutcome = await this.pollBuildStaged(requestedAt, prevBuildStartedAt);
      if (!pollOutcome.ok) return pollOutcome;

      // e. 编译成功 → 原子落盘 restart.json → 响应后再异步排空并切换重启
      const record: RestartRecord = {
        id: crypto.randomUUID(),
        ...(sessionId ? { initiator: sessionId } : {}),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        startedAt: this.now(),
        fromBuild: this.getBuildId(),
      };
      writeJsonAtomicSync(this.restartFile, record, 'restart');
      handedOffToDrain = true;
      this.schedule(() => {
        void this.drainAndRestart(record);
      });
      return {
        ok: true,
        stage: 'draining',
        message: '编译成功，开始排空并切换到新版本。',
      };
    } finally {
      if (!handedOffToDrain) this.inFlight = false;
    }
  }

  private async pollBuildStaged(
    requestedAt: number,
    prevBuildStartedAt: number | undefined,
  ): Promise<RebuildResult> {
    let cursor = 0;
    const lines: string[] = [];
    let netErrors = 0;
    const deadline = this.now() + this.buildTimeoutMs;

    while (true) {
      await sleep(this.pollIntervalMs);
      let logRes;
      try {
        logRes = await this.client.getLog(cursor, DEFAULT_STATUS_TIMEOUT_MS);
        netErrors = 0;
      } catch (e) {
        netErrors++;
        if (netErrors >= MAX_POLL_NET_ERRORS) {
          return {
            ok: false,
            stage: 'unavailable',
            message: `等待编译结果时与本机客户端失去连接：${e instanceof Error ? e.message : String(e)}`,
          };
        }
        continue;
      }

      if (logRes.lines.length > 0) {
        lines.push(...logRes.lines);
        if (lines.length > MAX_LOG_BUFFER_LINES) {
          lines.splice(0, lines.length - MAX_LOG_BUFFER_LINES);
        }
      }
      if (logRes.next > cursor) cursor = logRes.next;

      const job = logRes.job;
      if (job && this.isCurrentBuildJob(job, requestedAt, prevBuildStartedAt)) {
        if (job.state === 'done') {
          return { ok: true, message: '编译完成' };
        }
        if (job.state === 'failed') {
          const stage = mapBuildFailureStage(job.step, job.error);
          return {
            ok: false,
            stage,
            message: formatFailureMessage(job.error, lines),
          };
        }
      }

      if (this.now() >= deadline) {
        return {
          ok: false,
          stage: 'build-failed',
          message: formatFailureMessage('等待编译完成超时', lines),
        };
      }
    }
  }

  private isCurrentBuildJob(
    job: ClientJob,
    requestedAt: number,
    prevBuildStartedAt: number | undefined,
  ): boolean {
    if (job.kind !== 'build-staged') return false;
    if (job.startedAt === undefined) return true;
    // 防止误读发起前就已结束的旧 build-staged 任务
    if (job.state !== 'running') {
      if (prevBuildStartedAt !== undefined && job.startedAt === prevBuildStartedAt) return false;
      if (job.startedAt < requestedAt - 2000) return false;
    }
    return true;
  }

  private async drainAndRestart(record: RestartRecord): Promise<void> {
    if (!this.drain) {
      this.removeRestartRecord();
      this.inFlight = false;
      return;
    }
    try {
      const report = await this.drain.begin('rebuild', {
        ...(record.initiator ? { initiator: record.initiator } : {}),
      });
      if (report.cancelled) {
        this.removeRestartRecord();
        this.inFlight = false;
        return;
      }
    } catch (e) {
      this.drain.cancel();
      this.removeRestartRecord();
      this.inFlight = false;
      if (record.initiator && this.manager) {
        const reason = e instanceof Error ? e.message : String(e);
        await notifySession(this.manager.coordinator,
          record.initiator,
          `编译已完成，但排空过程出错，已取消排空并恢复运行。原因：${reason}`,
          `restart:${record.id}`, 'restart', record.cwd,
        );
      }
      return;
    }

    const res = await this.client.postRestartStaged(DEFAULT_STATUS_TIMEOUT_MS);
    if (res.ok) {
      // 客户端随后会停止本进程并切换到新版本
      return;
    }

    this.drain.cancel();
    this.removeRestartRecord();
    this.inFlight = false;
    if (record.initiator && this.manager) {
      const reason = res.unavailable
        ? `本机客户端不可达（${res.error}）`
        : res.error || `HTTP ${res.status}`;
      await notifySession(this.manager.coordinator,
        record.initiator,
        `编译已完成，但切换重启未执行，已取消排空并恢复运行。原因：${reason}`,
        `restart:${record.id}`, 'restart', record.cwd,
      );
    }
  }

  /** 启动时若检测到版本未变（回退），短超时向客户端查询失败原因 */
  private async fetchRollbackReason(): Promise<string | null> {
    const start = this.now();
    try {
      const status = await this.client.getStatus(this.rollbackQueryTimeoutMs);
      const job = status.job;
      if (job?.kind === 'restart-staged' && job.state === 'failed' && job.error) {
        return extractRollbackDetail(job.error);
      }
      // 客户端在回退启动旧进程时，job 往往仍在 running（要等本进程监听就绪才 finish_job），
      // 但客户端已在启动旧进程前将「新版本启动失败：…」写入日志缓冲，可立即从 log 中提取。
      if (job?.kind === 'restart-staged' && job.state === 'running') {
        const remaining = this.rollbackQueryTimeoutMs - (this.now() - start);
        if (remaining > 50) {
          const log = await this.client.getLog(0, remaining);
          if (log.job?.kind === 'restart-staged' && log.job.state === 'failed' && log.job.error) {
            return extractRollbackDetail(log.job.error);
          }
          for (let i = log.lines.length - 1; i >= 0; i--) {
            const line = log.lines[i]!.trim();
            const idx = line.indexOf('新版本启动失败：');
            if (idx >= 0) {
              const detail = extractRollbackDetail(line.slice(idx));
              if (detail) return detail;
            }
          }
        }
      }
    } catch {
      /* 客户端未运行或超时，降级为默认提示 */
    }
    return null;
  }

  private readRestartRecord(): RestartRecord | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.restartFile, 'utf8');
    } catch {
      return null;
    }
    const record = parseRestartRecord(raw);
    if (!record) this.removeRestartRecord();
    return record;
  }

  private removeRestartRecord(): void {
    try {
      fs.rmSync(this.restartFile, { force: true });
    } catch { /* ignore */ }
  }
}
