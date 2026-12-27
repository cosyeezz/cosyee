// 运行监控：记录每次工具调用（主会话和委派子代理）的耗时与状态，按规则发出信号。
// 记录写到 <dir>/<会话 id>.jsonl（调用结束时追加完整记录，委派任务结束记录也追加进同一个文件）。
// 这里只负责记录和检测，信号怎么升级为问题由调用方决定。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JobRecord, MonitorStats, MonitorToolStat, OrphanProcess, ToolCallRecord, ToolCallStatus } from '@cosyee/shared';
import { isSafeId } from '../engine/shared/pathIds.js';
import { scheduler } from '../scheduler/index.js';

export type MonitorSignal =
  /** 超过 slowCallMs，每条调用一次 */
  | { type: 'slow'; call: ToolCallRecord }
  /** 超过 severeCallMs，每条调用一次 */
  | { type: 'stuck'; call: ToolCallRecord }
  /** 同一条命令执行次数达到 repeatCount */
  | { type: 'repeat_cmd'; calls: ToolCallRecord[] }
  /** 同一工具以同一错误连续失败 3 次 */
  | { type: 'retry_loop'; calls: ToolCallRecord[] }
  /** 以超时错误结束 */
  | { type: 'timeout'; call: ToolCallRecord }
  /** 新委派与同会话里刚结束的任务高度相似；prevAgent 为先前任务的子代理 */
  | { type: 'redelegated'; sessionId: string; jobId: string; prevJobId: string; prevAgent?: string; conversationId?: string };

export interface MonitorOptions {
  /** <数据目录>/monitor */
  dir: string;
  config: () => {
    slowCallMs: number;
    severeCallMs: number;
    repeatCount: number;
    /** Bash 类工具的阈值；缺省时用 slowCallMs / severeCallMs */
    shellSlowMs?: number;
    shellSevereMs?: number;
  };
  now?: () => number;
  onSignal?: (s: MonitorSignal) => void;
  /** 是否开启运行监控（关闭时不记录、不落盘、不发信号；默认 true） */
  enabled?: () => boolean;
}

/** 每个会话保留的记录条数 */
const MAX_RECORDS = 2000;
/** 超出这么多条才重写一次文件，避免之后每次追加都重写 */
const TRIM_SLACK = 200;
const SUMMARY_MAX = 300;
const ERROR_MAX = 500;
const RECENT_MAX = 50;
/** 主会话的重复检测、重复委派检测的时间窗口 */
const WINDOW_MS = 30 * 60_000;
const RETRY_COUNT = 3;
const ERROR_SIG_CHARS = 120;
const PROMPT_CHARS = 400;
const SIMILARITY = 0.8;
const DAY_MS = 24 * 60 * 60_000;
let nextMonitorId = 0;
const EXPIRE_DAYS = 30;
/** 命令行类工具：前台约 2 分钟就超时，用单独的阈值 */
export const SHELL_TOOL_RE = /^(?:Bash|Shell|PowerShell|Cmd|run_command|execute_command)$/i;
const TIMEOUT_RE = /timed? ?out|超时/i;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/** 会修改文件内容的写工具（跨主会话与委派后端；成功写入后重置该作用域内其他命令的重复计数） */
const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'delete',
  'edit_file',
  'write_file',
  'write_to_file',
  'replace',
  'replace_file_content',
  'multi_replace_file_content',
  'replace_in_file',
  'str_replace',
  'str_replace_editor',
  'apply_patch',
  'patch',
  'create_file',
  'delete_file',
  'fs_write',
  'file_edit',
  'file_write',
]);

export function isWriteTool(tool: string): boolean {
  return WRITE_TOOLS.has(tool.trim().toLowerCase());
}

interface Open {
  rec: ToolCallRecord;
  slowSent: boolean;
  stuckSent: boolean;
}

/** 一个检测范围（委派任务，或主会话）的重复 / 重试状态 */
interface Scope {
  /** true = 主会话：只看最近 WINDOW_MS */
  windowed: boolean;
  /** tool + 规范化命令 → 最近几次执行 */
  repeats: Map<string, ToolCallRecord[]>;
  /** tool → 当前的连续同错误失败 */
  streaks: Map<string, { sig: string; calls: ToolCallRecord[] }>;
  /** 已经发过信号的 key */
  fired: Set<string>;
}

interface DelegatePromptRec {
  jobId: string;
  agent?: string;
  words: Set<string>;
  endedAt?: number;
}

interface CachedFile {
  mtimeMs: number;
  size: number;
  calls: ToolCallRecord[];
  jobs: JobRecord[];
}

const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);

/** 前 400 字的词集：小写、去标点，按空白切词，CJK 逐字成词 */
function promptWords(prompt: string): Set<string> {
  const text = prompt
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const head = [...text].slice(0, PROMPT_CHARS).join('');
  return new Set(head.replace(CJK_RE, ' $& ').split(' ').filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

/** 最近秩百分位；sorted 为升序 */
function percentile(sorted: number[], p: number): number {
  return sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]! : 0;
}

function groupStats(calls: ToolCallRecord[], keyOf: (c: ToolCallRecord) => string): MonitorToolStat[] {
  const groups = new Map<string, { count: number; errors: number; durations: number[] }>();
  for (const c of calls) {
    const key = keyOf(c);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { count: 0, errors: 0, durations: [] }));
    g.count++;
    if (c.status === 'error') g.errors++;
    // 转后台的调用没跑完，耗时不代表执行时间
    if (c.status !== 'backgrounded' && typeof c.durationMs === 'number') g.durations.push(c.durationMs);
  }
  return [...groups]
    .map(([key, g]) => {
      const sorted = g.durations.sort((a, b) => a - b);
      return { key, count: g.count, errors: g.errors, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95) };
    })
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

const backendOf = (c: ToolCallRecord): string => c.backend ?? (c.scope === 'main' ? 'claude' : 'unknown');

export class Monitor {
  /** 运行中的调用；id 需全局唯一 */
  private readonly open = new Map<string, Open>();
  private readonly scopes = new Map<string, Scope>();
  /** 会话 id → 委派过的任务提示词 */
  private readonly delegations = new Map<string, DelegatePromptRec[]>();
  private readonly orphanList = new Map<string, OrphanProcess>();
  /** 会话文件里现有的行数 */
  private readonly lineCounts = new Map<string, number>();
  private readonly cache = new Map<string, CachedFile>();
  private readonly now: () => number;
  private readonly schedulerKey = String(++nextMonitorId);
  private scanJobId: string | null = null;

  constructor(private readonly opts: MonitorOptions) {
    this.now = opts.now ?? Date.now;
    this.cleanupExpired();
  }

  /** 删除超过 maxAgeDays 天未更新的会话监控 jsonl（启动时自动跑一次） */
  cleanupExpired(maxAgeDays = EXPIRE_DAYS): number {
    let names: string[];
    try {
      names = fs.readdirSync(this.opts.dir);
    } catch {
      return 0;
    }
    const cutoff = this.now() - maxAgeDays * DAY_MS;
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(this.opts.dir, name);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.rmSync(file, { force: true });
          this.cache.delete(file);
          this.lineCounts.delete(file);
          removed++;
        }
      } catch {
        /* 忽略竞态删除或权限错误 */
      }
    }
    return removed;
  }

  private isEnabled(): boolean {
    return this.opts.enabled ? this.opts.enabled() : true;
  }

  /** 关闭自我优化时丢弃内存里尚未结束的追踪，不落盘也不触发信号 */
  discardOpen(): void {
    this.open.clear();
  }

  start(rec: Omit<ToolCallRecord, 'status' | 'startedAt'> & { startedAt?: number }): void {
    if (!this.isEnabled()) return;
    const existing = this.open.get(rec.id);
    if (existing) {
      // 同一调用重复上报开始：只补上之前缺的命令
      if (!existing.rec.summary && rec.summary) existing.rec.summary = clip(rec.summary, SUMMARY_MAX);
      return;
    }
    this.open.set(rec.id, {
      rec: {
        ...rec,
        kind: 'call',
        ...(rec.scope === 'main' && !rec.backend ? { backend: 'claude' } : {}),
        summary: clip(rec.summary ?? '', SUMMARY_MAX),
        startedAt: rec.startedAt ?? this.now(),
        status: 'running',
      },
      slowSent: false,
      stuckSent: false,
    });
  }

  update(id: string, patch: { summary?: string }): void {
    if (!this.isEnabled()) return;
    const o = this.open.get(id);
    if (o && patch.summary) o.rec.summary = clip(patch.summary, SUMMARY_MAX);
  }

  end(id: string, status: Exclude<ToolCallStatus, 'running'>, error?: string, at?: number): void {
    if (!this.isEnabled()) {
      this.open.delete(id);
      return;
    }
    const o = this.open.get(id);
    if (!o) return;
    this.open.delete(id);
    const rec = o.rec;
    const endedAt = at ?? this.now();
    rec.status = status;
    rec.endedAt = endedAt;
    rec.durationMs = Math.max(0, endedAt - rec.startedAt);
    if (error) rec.error = clip(error, ERROR_MAX);
    // 两次扫描之间结束的慢调用在这里补判；转后台的调用不算慢调用
    if (status !== 'backgrounded') this.checkDuration(o, rec.durationMs);
    this.append(rec.sessionId, rec);
    if (status === 'error' && rec.error && TIMEOUT_RE.test(rec.error)) this.emit({ type: 'timeout', call: { ...rec } });
    this.checkPatterns(rec);
  }

  /** 把匹配的运行中调用全部结束。条件全部满足才算匹配；未给出过滤条件时什么也不做 */
  cancelOpen(
    filter: { jobId?: string; sessionId?: string; scope?: ToolCallRecord['scope'] },
    status: Exclude<ToolCallStatus, 'running'> = 'cancelled',
  ): void {
    if (!filter.jobId && !filter.sessionId && !filter.scope) return;
    const enabled = this.isEnabled();
    for (const [id, { rec }] of [...this.open]) {
      if (filter.jobId && rec.jobId !== filter.jobId) continue;
      if (filter.sessionId && rec.sessionId !== filter.sessionId) continue;
      if (filter.scope && rec.scope !== filter.scope) continue;
      if (enabled) this.end(id, status);
      else this.open.delete(id);
    }
  }

  jobEnd(rec: JobRecord): void {
    if (!this.isEnabled()) {
      this.scopes.delete(`job:${rec.jobId}`);
      return;
    }
    this.append(rec.sessionId, { ...rec, ...(rec.error ? { error: clip(rec.error, ERROR_MAX) } : {}) });
    this.scopes.delete(`job:${rec.jobId}`);
    const prev = this.delegations.get(rec.sessionId)?.find((d) => d.jobId === rec.jobId);
    if (prev) prev.endedAt = this.now();
  }

  running(): ToolCallRecord[] {
    return [...this.open.values()].map((o) => ({ ...o.rec })).sort((a, b) => a.startedAt - b.startedAt);
  }

  /** 该任务最早开始的运行中调用（进度提醒用） */
  runningFor(jobId: string): ToolCallRecord | undefined {
    return this.running().find((c) => c.jobId === jobId);
  }

  /** 取指定委派任务最近的 N 次工具调用（含已完成与运行中，按开始时间升序返回最后 limit 条） */
  recentCallsFor(jobId: string, limit = 5, sessionId?: string): ToolCallRecord[] {
    if (!jobId || limit <= 0) return [];
    const file = sessionId ? this.fileOf(sessionId) : null;
    const finished = (file ? this.readFileCalls(file) : this.readCalls()).filter((c) => c.jobId === jobId);
    const running = this.running().filter((c) => c.jobId === jobId);
    const all = [...finished, ...running].sort((a, b) => a.startedAt - b.startedAt);
    return all.slice(-limit);
  }

  tick(): void {
    if (!this.isEnabled()) return;
    const now = this.now();
    for (const o of this.open.values()) this.checkDuration(o, now - o.rec.startedAt);
    this.prune(now);
  }

  startTimer(intervalMs = 30_000): void {
    this.stopTimer();
    this.scanJobId = scheduler.upsertKeyed({
      id: 'evolve.monitor',
      owner: `evolve.monitor:${this.schedulerKey}`,
      title: '扫描自我优化运行信号',
      group: 'infra',
      lane: 'memory',
      cost: 'low',
      enabled: () => this.isEnabled(),
      schedule: { kind: 'interval', everyMs: intervalMs },
      run: () => this.tick(),
    }, this.schedulerKey);
  }

  stopTimer(): void {
    if (this.scanJobId !== null) scheduler.unregister(this.scanJobId);
    this.scanJobId = null;
  }

  noteDelegateStart(sessionId: string, jobId: string, prompt: string, agent?: string, conversationId?: string): void {
    if (!this.isEnabled()) return;
    const now = this.now();
    const words = promptWords(prompt);
    const list = (this.delegations.get(sessionId) ?? []).filter(
      // 同一个任务续跑不和自己比
      (d) => d.jobId !== jobId && (d.endedAt === undefined || now - d.endedAt <= WINDOW_MS),
    );
    let best: { jobId: string; agent?: string; score: number } | null = null;
    for (const d of list) {
      if (d.endedAt === undefined) continue;
      const score = jaccard(words, d.words);
      if (score >= SIMILARITY && (!best || score >= best.score)) best = { jobId: d.jobId, ...(d.agent ? { agent: d.agent } : {}), score };
    }
    list.push({ jobId, words, ...(agent ? { agent } : {}) });
    this.delegations.set(sessionId, list);
    if (best) {
      this.emit({
        type: 'redelegated',
        sessionId,
        jobId,
        prevJobId: best.jobId,
        ...(best.agent ? { prevAgent: best.agent } : {}),
        ...(conversationId ? { conversationId } : {}),
      });
    }
  }

  noteOrphans(o: OrphanProcess): void {
    if (!this.isEnabled()) return;
    if (o.procs.length) this.orphanList.set(o.jobId, { ...o, procs: [...o.procs] });
    else this.orphanList.delete(o.jobId);
  }

  orphans(): OrphanProcess[] {
    return [...this.orphanList.values()].map((o) => ({ ...o, procs: [...o.procs] }));
  }

  clearOrphan(pids: number[]): void {
    const gone = new Set(pids);
    for (const [jobId, o] of [...this.orphanList]) {
      const procs = o.procs.filter((p) => !gone.has(p.pid));
      if (procs.length) this.orphanList.set(jobId, { ...o, procs });
      else this.orphanList.delete(jobId);
    }
  }

  /** 此后结束的工具调用（不含运行中） */
  /** 委派任务的子代理类型：先查内存里的委派记录，再查最近 30 天的任务记录；查不到返回 undefined */
  agentOfJob(jobId: string, sessionId?: string): string | undefined {
    if (!jobId) return undefined;
    const lists = sessionId ? [this.delegations.get(sessionId) ?? []] : [...this.delegations.values()];
    for (const list of lists) {
      const d = list.find((x) => x.jobId === jobId);
      if (d?.agent) return d.agent;
    }
    const jobs = this.jobsSince(this.now() - 30 * 86_400_000);
    for (let i = jobs.length - 1; i >= 0; i--) {
      if (jobs[i]!.jobId === jobId) return jobs[i]!.agent;
    }
    return undefined;
  }

  callsSince(since: number): ToolCallRecord[] {
    return this.readCalls().filter((c) => (c.endedAt ?? c.startedAt) >= since);
  }

  /** 此后结束的委派任务；缺 startedAt 的记录无法定位时间，丢掉 */
  jobsSince(since: number): JobRecord[] {
    return this.readAll().jobs.filter((j) => jobEndAt(j) >= since);
  }

  /** sinceMs 是起始时间戳：只统计此后结束的调用；运行中的调用总是列出 */
  stats(sinceMs?: number): MonitorStats {
    const since = sinceMs ?? 0;
    const finished = this.readCalls().filter((c) => (c.endedAt ?? c.startedAt) >= since);
    const running = this.running();
    return {
      byTool: groupStats(finished, (c) => c.tool),
      byBackend: groupStats(finished, backendOf),
      slow: [...finished, ...running]
        .filter((c) => c.slow)
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, RECENT_MAX),
      errors: finished
        .filter((c) => c.status === 'error')
        .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
        .slice(0, RECENT_MAX),
      orphans: this.orphans(),
      running,
    };
  }

  private emit(s: MonitorSignal): void {
    try {
      this.opts.onSignal?.(s);
    } catch (e) {
      console.warn('[monitor] 处理信号失败:', e instanceof Error ? e.message : e);
    }
  }

  private checkDuration(o: Open, elapsed: number): void {
    const cfg = this.opts.config();
    const shell = SHELL_TOOL_RE.test(o.rec.tool);
    const slowCallMs = shell ? (cfg.shellSlowMs ?? cfg.slowCallMs) : cfg.slowCallMs;
    const severeCallMs = shell ? (cfg.shellSevereMs ?? cfg.severeCallMs) : cfg.severeCallMs;
    if (!o.slowSent && elapsed > slowCallMs) {
      o.slowSent = true;
      o.rec.slow = true;
      this.emit({ type: 'slow', call: { ...o.rec } });
    }
    if (!o.stuckSent && elapsed > severeCallMs) {
      o.stuckSent = true;
      o.rec.stuck = true;
      this.emit({ type: 'stuck', call: { ...o.rec } });
    }
  }

  private scopeOf(rec: ToolCallRecord): Scope {
    const key = rec.jobId ? `job:${rec.jobId}` : `session:${rec.sessionId}`;
    let s = this.scopes.get(key);
    if (!s) this.scopes.set(key, (s = { windowed: !rec.jobId, repeats: new Map(), streaks: new Map(), fired: new Set() }));
    return s;
  }

  private checkPatterns(rec: ToolCallRecord): void {
    const scope = this.scopeOf(rec);
    const cutoff = scope.windowed ? rec.endedAt! - WINDOW_MS : -Infinity;
    const copy = { ...rec };

    const command = rec.summary.replace(/\s+/g, ' ').trim();
    // 写操作不参与判重：反复修改同一文件是正常迭代，写失败的循环由 retry_loop 兜住
    const write = isWriteTool(rec.tool);
    const repeatKey = command && !write ? JSON.stringify(['repeat', rec.tool, command]) : null;
    // 成功写入文件后重置该作用域内的重复计数（改代码后重跑 typecheck/test 不算重复）
    if (write && rec.status === 'ok') scope.repeats.clear();
    if (repeatKey) {
      const need = Math.max(2, this.opts.config().repeatCount);
      const calls = [...(scope.repeats.get(repeatKey) ?? []).filter((c) => c.endedAt! >= cutoff), copy].slice(-need);
      scope.repeats.set(repeatKey, calls);
      if (calls.length >= need && !scope.fired.has(repeatKey)) {
        scope.fired.add(repeatKey);
        this.emit({ type: 'repeat_cmd', calls: [...calls] });
      }
    }

    // 取消和转后台既不算失败也不打断连续失败
    if (rec.status === 'ok') scope.streaks.delete(rec.tool);
    if (rec.status !== 'error') return;
    const sig = (rec.error ?? '').trim().slice(0, ERROR_SIG_CHARS);
    if (!sig) {
      scope.streaks.delete(rec.tool);
      return;
    }
    const prev = scope.streaks.get(rec.tool);
    const kept = prev?.sig === sig ? prev.calls.filter((c) => c.endedAt! >= cutoff) : [];
    const calls = [...kept, copy].slice(-RETRY_COUNT);
    scope.streaks.set(rec.tool, { sig, calls });
    const key = JSON.stringify(['retry', rec.tool, sig]);
    if (calls.length >= RETRY_COUNT && !scope.fired.has(key)) {
      scope.fired.add(key);
      this.emit({ type: 'retry_loop', calls: [...calls] });
    }
  }

  /** 清掉过期的主会话状态和委派提示词，长时间运行时内存不累积 */
  private prune(now: number): void {
    const cutoff = now - WINDOW_MS;
    for (const scope of this.scopes.values()) {
      if (!scope.windowed) continue;
      for (const [key, calls] of scope.repeats) {
        if (calls[calls.length - 1]!.endedAt! < cutoff) scope.repeats.delete(key);
      }
      for (const [tool, streak] of scope.streaks) {
        if (streak.calls[streak.calls.length - 1]!.endedAt! < cutoff) scope.streaks.delete(tool);
      }
    }
    for (const [sessionId, list] of this.delegations) {
      const kept = list.filter((d) => d.endedAt === undefined || d.endedAt >= cutoff);
      if (kept.length) this.delegations.set(sessionId, kept);
      else this.delegations.delete(sessionId);
    }
  }

  private fileOf(sessionId: string): string | null {
    return isSafeId(sessionId) ? path.join(this.opts.dir, `${sessionId}.jsonl`) : null;
  }

  private append(sessionId: string, entry: ToolCallRecord | JobRecord): void {
    const file = this.fileOf(sessionId);
    if (!file) return;
    try {
      let count = this.lineCounts.get(file);
      let prefix = '';
      if (count === undefined) {
        fs.mkdirSync(this.opts.dir, { recursive: true });
        let raw = '';
        try {
          raw = fs.readFileSync(file, 'utf8');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        count = raw.split('\n').filter(Boolean).length;
        // 上次进程中途退出可能留下半行
        if (raw && !raw.endsWith('\n')) prefix = '\n';
      }
      fs.appendFileSync(file, `${prefix}${JSON.stringify(entry)}\n`);
      count++;
      this.lineCounts.set(file, count);
      if (count > MAX_RECORDS + TRIM_SLACK) this.trim(file);
    } catch (e) {
      console.warn('[monitor] 写监控记录失败:', e instanceof Error ? e.message : e);
    }
  }

  private trim(file: string): void {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-MAX_RECORDS);
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, `${lines.join('\n')}\n`);
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    this.lineCounts.set(file, lines.length);
  }

  /** 读单个会话文件里的调用记录；按 mtime + 大小缓存解析结果 */
  private readFileCalls(file: string): ToolCallRecord[] {
    try {
      const st = fs.statSync(file);
      let c = this.cache.get(file);
      if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
        const calls: ToolCallRecord[] = [];
        const jobs: JobRecord[] = [];
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line) continue;
          try {
            const r = JSON.parse(line) as ToolCallRecord | JobRecord | null;
            if (r && r.kind === 'call' && typeof r.tool === 'string' && typeof r.startedAt === 'number') calls.push(r);
            else if (r && r.kind === 'job' && typeof r.agent === 'string' && typeof r.durationMs === 'number') jobs.push(r);
          } catch { /* 跳过坏行 */ }
        }
        this.cache.set(file, (c = { mtimeMs: st.mtimeMs, size: st.size, calls, jobs }));
      }
      return c.calls;
    } catch {
      /* 文件不存在或读的过程中被删 */
      return [];
    }
  }

  /** 所有会话文件里的调用记录；按 mtime + 大小缓存解析结果 */
  private readCalls(): ToolCallRecord[] {
    return this.readAll().calls;
  }

  private readAll(): { calls: ToolCallRecord[]; jobs: JobRecord[] } {
    let names: string[];
    try {
      names = fs.readdirSync(this.opts.dir);
    } catch {
      this.cache.clear();
      return { calls: [], jobs: [] };
    }
    const seen = new Set<string>();
    const calls: ToolCallRecord[] = [];
    const jobs: JobRecord[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(this.opts.dir, name);
      for (const r of this.readFileCalls(file)) calls.push(r);
      const c = this.cache.get(file);
      if (!c) continue;
      seen.add(file);
      for (const j of c.jobs) jobs.push(j);
    }
    for (const file of this.cache.keys()) if (!seen.has(file)) this.cache.delete(file);
    return { calls, jobs };
  }
}

/** 委派任务的结束时间；缺 startedAt 时返回 -Infinity */
export function jobEndAt(j: JobRecord): number {
  return typeof j.startedAt === 'number' ? j.startedAt + j.durationMs : -Infinity;
}
