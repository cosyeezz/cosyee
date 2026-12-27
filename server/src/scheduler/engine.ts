// 统一定时任务调度引擎：
// - 单一 setTimeout 驱动最小堆堆顶，单次等待上限 60s（防休眠/时钟跳变漂移），unref()
// - 全局 timer 函数在调用时从 globalThis 获取，确保单测 vi.useFakeTimers() 生效
// - 车道并发控制（FIFO 排队）、overlap(skip/coalesce)、timeout abort、指数退避、环形历史缓冲
import { nextCronTime, parseCron, type ParsedCron } from './cron.js';
import type {
  InternalJob,
  JobBackoff,
  JobCtx,
  JobLane,
  JobSchedule,
  JobSnapshot,
  ObserveEntry,
  RunRecord,
  SchedulerOptions,
  SchedulerPersist,
  SchedulerPersistState,
  ShutdownOptions,
} from './types.js';

export const DEFAULT_LANE_LIMITS: Readonly<Record<JobLane, number>> = {
  process: 2,
  network: 4,
  disk: 2,
  memory: Infinity,
  user: 3,
  agent: 1,
};

export const DEFAULT_MAX_WAIT_MS = 60_000;
export const DEFAULT_CHANGE_THROTTLE_MS = 1_000;
const HISTORY_LIMIT = 20;

/** 默认的内存持久化实现（进程重启后清空；生产环境由上层注入 SQLite 实现） */
export class MemorySchedulerPersist implements SchedulerPersist {
  private readonly paused = new Set<string>();
  private readonly nextAt = new Map<string, number>();

  load(): SchedulerPersistState {
    return {
      paused: new Set(this.paused),
      nextAt: new Map(this.nextAt),
    };
  }

  savePaused(id: string, paused: boolean): void {
    if (paused) this.paused.add(id);
    else this.paused.delete(id);
  }

  saveNextAt(id: string, at: number | null): void {
    if (at === null) this.nextAt.delete(id);
    else this.nextAt.set(id, at);
  }
}

interface JobEntry {
  readonly id: string;
  readonly baseId: string;
  readonly key?: string;
  job: InternalJob;
  parsedCron: ParsedCron | null;
  paused: boolean;
  running: boolean;
  queued: boolean;
  /** null 表示没有待合并请求，多个请求中手动触发优先。 */
  coalesceManual: boolean | null;
  nextAt: number | null;
  lastRunAt: number | null;
  lastDurationMs: number | null;
  lastError: string | null;
  runCount: number;
  skipCount: number;
  attempt: number;
  history: RunRecord[];
  /** 在最小堆中的索引，-1 表示不在堆中 */
  heapIndex: number;
  /** 堆同时间戳时的稳定排序序号 */
  seq: number;
}

interface LaneQueueItem {
  manual: boolean;
  entry: JobEntry;
  resolve: () => void;
}

interface LaneState {
  limit: number;
  active: number;
  queue: LaneQueueItem[];
}

/** 基于索引维护的最小堆，支持 O(log n) 插入、弹出、更新与按引用删除 */
class JobMinHeap {
  private readonly items: JobEntry[] = [];

  get size(): number {
    return this.items.length;
  }

  peek(): JobEntry | undefined {
    return this.items[0];
  }

  push(item: JobEntry): void {
    if (item.heapIndex !== -1) {
      this.update(item);
      return;
    }
    item.heapIndex = this.items.length;
    this.items.push(item);
    this.siftUp(item.heapIndex);
  }

  pop(): JobEntry | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0]!;
    const last = this.items.pop()!;
    top.heapIndex = -1;
    if (this.items.length > 0) {
      this.items[0] = last;
      last.heapIndex = 0;
      this.siftDown(0);
    }
    return top;
  }

  remove(item: JobEntry): void {
    const idx = item.heapIndex;
    if (idx === -1) return;
    const last = this.items.pop()!;
    item.heapIndex = -1;
    if (idx < this.items.length) {
      this.items[idx] = last;
      last.heapIndex = idx;
      this.siftUp(idx);
      this.siftDown(last.heapIndex);
    }
  }

  update(item: JobEntry): void {
    const idx = item.heapIndex;
    if (idx === -1) return;
    this.siftUp(idx);
    this.siftDown(item.heapIndex);
  }

  clear(): void {
    for (const item of this.items) item.heapIndex = -1;
    this.items.length = 0;
  }

  private less(a: JobEntry, b: JobEntry): boolean {
    const at = a.nextAt ?? Infinity;
    const bt = b.nextAt ?? Infinity;
    if (at !== bt) return at < bt;
    return a.seq < b.seq;
  }

  private siftUp(idx: number): void {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (!this.less(this.items[idx]!, this.items[parent]!)) break;
      this.swap(idx, parent);
      idx = parent;
    }
  }

  private siftDown(idx: number): void {
    const len = this.items.length;
    while (true) {
      let smallest = idx;
      const left = idx * 2 + 1;
      const right = left + 1;
      if (left < len && this.less(this.items[left]!, this.items[smallest]!)) smallest = left;
      if (right < len && this.less(this.items[right]!, this.items[smallest]!)) smallest = right;
      if (smallest === idx) break;
      this.swap(idx, smallest);
      idx = smallest;
    }
  }

  private swap(i: number, j: number): void {
    const a = this.items[i]!;
    const b = this.items[j]!;
    this.items[i] = b;
    this.items[j] = a;
    b.heapIndex = i;
    a.heapIndex = j;
  }
}

function validateSchedule(schedule: JobSchedule): ParsedCron | null {
  if (schedule.kind === 'cron') {
    return parseCron(schedule.expr);
  }
  if (schedule.kind === 'interval') {
    if (!Number.isFinite(schedule.everyMs) || schedule.everyMs <= 0) {
      throw new Error(`interval 周期 everyMs 必须是正数，实际为: ${String(schedule.everyMs)}`);
    }
    if (schedule.jitterMs !== undefined && (!Number.isFinite(schedule.jitterMs) || schedule.jitterMs < 0)) {
      throw new Error(`interval 抖动 jitterMs 不能为负数，实际为: ${String(schedule.jitterMs)}`);
    }
  } else if (schedule.kind === 'once') {
    if (!Number.isFinite(schedule.at)) {
      throw new Error(`once 触发时间 at 非法: ${String(schedule.at)}`);
    }
  } else if (schedule.kind === 'delay') {
    if (!Number.isFinite(schedule.delayMs) || schedule.delayMs < 0) {
      throw new Error(`delay 延迟 delayMs 不能为负数，实际为: ${String(schedule.delayMs)}`);
    }
  }
  return null;
}

function computeBackoffDelay(backoff: JobBackoff, attempt: number): number {
  const raw = backoff.baseMs * Math.pow(backoff.factor, Math.max(0, attempt - 1));
  const capped = Math.min(backoff.maxMs, Math.max(0, raw));
  let jitterAdd = 0;
  if (backoff.jitter === true) {
    jitterAdd = Math.random() * capped * 0.2;
  } else if (typeof backoff.jitter === 'number' && backoff.jitter > 0) {
    jitterAdd = backoff.jitter <= 1 ? Math.random() * capped * backoff.jitter : Math.random() * backoff.jitter;
  }
  return Math.min(backoff.maxMs, Math.round(capped + jitterAdd));
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function isThenable(v: unknown): v is PromiseLike<void> {
  return v !== null && (typeof v === 'object' || typeof v === 'function') && typeof (v as { then?: unknown }).then === 'function';
}

export class Scheduler {
  private readonly now: () => number;
  private persist: SchedulerPersist;
  private readonly maxWaitMs: number;
  private readonly changeThrottleMs: number;
  private readonly lanes: Record<JobLane, LaneState>;
  private readonly jobs = new Map<string, JobEntry>();
  private readonly observed = new Map<string, ObserveEntry>();
  private readonly heap = new JobMinHeap();
  private readonly listeners = new Set<() => void>();
  private readonly activeControllers = new Map<symbol, AbortController>();
  private readonly activePromises = new Set<Promise<void>>();

  private persistedState: SchedulerPersistState | null = null;
  private started = false;
  private shuttingDown = false;
  get isShuttingDown(): boolean { return this.shuttingDown; }
  private timer: ReturnType<typeof setTimeout> | null = null;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastChangeEmitAt = -Infinity;
  private seqCounter = 0;

  constructor(opts: SchedulerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.persist = opts.persist ?? new MemorySchedulerPersist();
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.changeThrottleMs = opts.changeThrottleMs ?? DEFAULT_CHANGE_THROTTLE_MS;

    const limits: Record<JobLane, number> = {
      ...DEFAULT_LANE_LIMITS,
      ...opts.laneLimits,
    };
    this.lanes = {
      process: { limit: limits.process, active: 0, queue: [] },
      network: { limit: limits.network, active: 0, queue: [] },
      disk: { limit: limits.disk, active: 0, queue: [] },
      memory: { limit: limits.memory, active: 0, queue: [] },
      user: { limit: limits.user, active: 0, queue: [] },
      agent: { limit: limits.agent, active: 0, queue: [] },
    };

    if (opts.autoStart) {
      this.start();
    }
  }

  /** 启动调度器：加载持久化状态并排程所有已注册任务 */
  start(): void {
    if (this.started) return;
    this.shuttingDown = false;
    this.started = true;
    this.persistedState = this.persist.load();
    const now = this.now();

    for (const entry of this.jobs.values()) {
      this.applyPersistedAndSchedule(entry, now);
    }

    this.armTimer();
    this.emitChange();
  }

  setPersist(persist: SchedulerPersist): void {
    // 同进程内可能重复启动服务（如测试）；已启动时换用新适配器并重新加载状态，不再抛错。
    this.persist = persist;
    this.persistedState = this.started ? persist.load() : null;
  }

  /** 测试便捷方法：等同于 start() */
  startForTest(): void {
    this.start();
  }

  /** 注册内部任务（同 id 覆盖）；未 start() 前只记录，start() 后才开始排程 */
  register(job: InternalJob): void {
    this.registerInternal(job, job.id, undefined);
  }

  /**
   * 按 key 注册实例化任务：实际 id = `${job.id}:${key}`，面板按 `baseId = job.id` 聚合。
   * 返回实际注册 ID。
   */
  upsertKeyed(job: InternalJob, key: string): string {
    const actualId = `${job.id}:${key}`;
    this.registerInternal({ ...job, id: actualId }, job.id, key);
    return actualId;
  }

  /** 注销任务（从堆与车道队列中移除） */
  unregister(id: string): boolean {
    const entry = this.jobs.get(id);
    if (!entry) return false;
    this.heap.remove(entry);
    this.removeFromLaneQueue(entry);
    this.jobs.delete(id);
    this.armTimer();
    this.emitChange();
    return true;
  }

  /** 按 owner 批量注销归属任务与观测条目，返回移除数量 */
  disposeOwner(owner: string): number {
    let removed = 0;
    for (const [id, entry] of Array.from(this.jobs.entries())) {
      if (entry.job.owner === owner) {
        this.heap.remove(entry);
        this.removeFromLaneQueue(entry);
        this.jobs.delete(id);
        removed++;
      }
    }
    for (const [id, obs] of Array.from(this.observed.entries())) {
      if (obs.owner === owner) {
        this.observed.delete(id);
        removed++;
      }
    }
    if (removed > 0) {
      this.armTimer();
      this.emitChange();
    }
    return removed;
  }

  /** 唤醒任务：对 nextAt 类型重新计算下次触发时间；对其他挂起任务重新排程 */
  wake(id: string): void {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`任务不存在: ${id}`);
    if (!this.started || entry.paused) return;

    const now = this.now();
    if (entry.job.schedule.kind === 'nextAt') {
      const next = entry.job.schedule.nextAt({
        now,
        lastRunAt: entry.lastRunAt,
        attempt: entry.attempt,
      });
      this.setEntryNextAt(entry, next);
    } else if (entry.nextAt === null) {
      const next = this.computeNextNormal(entry, now);
      this.setEntryNextAt(entry, next);
    }
    this.armTimer();
    this.emitChange();
  }

  /** 修改任务排程并立即重算下一次触发时间 */
  reschedule(id: string, schedule: JobSchedule): void {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`任务不存在: ${id}`);
    const parsedCron = validateSchedule(schedule);
    entry.job = { ...entry.job, schedule };
    entry.parsedCron = parsedCron;

    if (this.started && !entry.paused) {
      const now = this.now();
      const next = this.computeNextNormal(entry, now);
      this.setEntryNextAt(entry, next);
      this.armTimer();
    }
    this.emitChange();
  }

  /** 暂停任务；critical 任务不允许暂停并抛错 */
  pause(id: string): void {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`任务不存在: ${id}`);
    if (entry.job.critical) {
      throw new Error(`关键任务 "${id}" 不允许暂停`);
    }
    if (entry.paused) return;
    entry.paused = true;
    entry.coalesceManual = null;
    this.heap.remove(entry);
    this.removeFromLaneQueue(entry);
    this.persist.savePaused(id, true);
    this.persistedState?.paused.add(id);
    entry.job.onPauseChange?.(true);
    this.armTimer();
    this.emitChange();
  }

  /** 恢复已暂停的任务并重新排程 */
  resume(id: string): void {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`任务不存在: ${id}`);
    if (!entry.paused) return;
    entry.paused = false;
    this.persist.savePaused(id, false);
    this.persistedState?.paused.delete(id);
    entry.job.onPauseChange?.(false);
    if (this.started) {
      const now = this.now();
      const next = this.computeInitialNextAt(entry, now);
      this.setEntryNextAt(entry, next);
      this.armTimer();
    }
    this.emitChange();
  }

  /** 立即触发执行一次（仍受 overlap 与车道并发限制约束） */
  runNow(id: string): Promise<void> {
    const entry = this.jobs.get(id);
    if (!entry) return Promise.reject(new Error(`任务不存在: ${id}`));
    if (this.shuttingDown) return Promise.resolve();
    entry.job.beforeManualRun?.();
    return this.dispatch(entry, true);
  }

  /** 登记不受调度器管理的只读观测条目（如强实时轮询） */
  observe(entry: ObserveEntry): void {
    this.observed.set(entry.id, { ...entry });
    this.emitChange();
  }

  /** 移除只读观测条目 */
  unobserve(id: string): boolean {
    const ok = this.observed.delete(id);
    if (ok) this.emitChange();
    return ok;
  }

  /** 获取所有内部任务与观测条目的当前快照 */
  snapshot(): JobSnapshot[] {
    const out: JobSnapshot[] = [];
    for (const entry of this.jobs.values()) {
      let enabled = true;
      if (entry.job.enabled) {
        try {
          enabled = Boolean(entry.job.enabled());
        } catch {
          enabled = false;
        }
      }
      out.push({
        id: entry.id,
        baseId: entry.baseId,
        ...(entry.key !== undefined ? { key: entry.key } : {}),
        owner: entry.job.owner,
        title: entry.job.title,
        group: entry.job.group,
        lane: entry.job.lane,
        cost: entry.job.cost ?? 'low',
        critical: Boolean(entry.job.critical),
        paused: entry.paused,
        enabled,
        running: entry.running,
        nextAt: entry.paused ? null : entry.nextAt,
        lastRunAt: entry.lastRunAt,
        lastDurationMs: entry.lastDurationMs,
        lastError: entry.lastError,
        runCount: entry.runCount,
        skipCount: entry.skipCount,
        attempt: entry.attempt,
        kind: 'internal',
      });
    }
    for (const obs of this.observed.values()) {
      out.push({
        id: obs.id,
        baseId: obs.id,
        owner: obs.owner ?? 'observe',
        title: obs.title,
        group: obs.group,
        lane: 'memory',
        cost: 'low',
        critical: false,
        paused: false,
        enabled: true,
        running: false,
        nextAt: null,
        lastRunAt: null,
        lastDurationMs: null,
        lastError: null,
        runCount: 0,
        skipCount: 0,
        attempt: 0,
        kind: 'observe',
        ...(obs.note !== undefined ? { note: obs.note } : {}),
        ...(obs.intervalMs !== undefined ? { intervalMs: obs.intervalMs } : {}),
      });
    }
    return out;
  }

  /** 获取单个任务的最近执行历史（最多 20 条，按时间升序） */
  history(id: string): RunRecord[] {
    const entry = this.jobs.get(id);
    if (!entry) return [];
    return entry.history.map((r) => ({ ...r }));
  }

  /** 订阅任务集合或状态变化（节流：默认 ≤1 次/秒），返回取消订阅函数 */
  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0 && this.changeTimer !== null) {
        globalThis.clearTimeout(this.changeTimer);
        this.changeTimer = null;
      }
    };
  }

  /** 停止排程，abort 所有在跑任务，等待其结束或超时 */
  async shutdown(opts: ShutdownOptions = {}): Promise<void> {
    this.shuttingDown = true;
    this.started = false;

    if (this.timer !== null) {
      globalThis.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.changeTimer !== null) {
      globalThis.clearTimeout(this.changeTimer);
      this.changeTimer = null;
    }

    // 清空所有车道排队中的任务
    for (const lane of Object.values(this.lanes)) {
      const pending = lane.queue.splice(0, lane.queue.length);
      for (const item of pending) {
        item.entry.queued = false;
        item.resolve();
      }
    }

    // abort 所有正在执行的任务
    const abortErr = new Error('调度器正在关闭');
    for (const ac of this.activeControllers.values()) {
      ac.abort(abortErr);
    }

    if (this.activePromises.size === 0) return;

    const allDone = Promise.allSettled(Array.from(this.activePromises)).then(() => undefined);
    const timeoutMs = opts.timeoutMs;
    if (timeoutMs === undefined || timeoutMs <= 0) {
      await allDone;
      return;
    }

    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        allDone,
        new Promise<void>((resolve) => {
          waitTimer = globalThis.setTimeout(resolve, timeoutMs);
          waitTimer.unref?.();
        }),
      ]);
    } finally {
      if (waitTimer !== null) {
        globalThis.clearTimeout(waitTimer);
      }
    }
  }

  /** 仅用于诊断/测试：当前是否存在活跃的调度定时器 */
  hasActiveTimer(): boolean {
    return this.timer !== null;
  }

  // ───────────── 内部实现 ─────────────

  private registerInternal(job: InternalJob, baseId: string, key: string | undefined): void {
    const parsedCron = validateSchedule(job.schedule);
    const existing = this.jobs.get(job.id);

    if (existing) {
      // 同 id 覆盖：保留运行态与历史，更新任务定义并重新排程
      this.heap.remove(existing);
      if (existing.job.lane !== job.lane) this.removeFromLaneQueue(existing);
      existing.job = { ...job };
      existing.parsedCron = parsedCron;
      if (job.critical) existing.paused = false;
      if (this.started && !existing.paused) {
        this.applyPersistedAndSchedule(existing, this.now());
        this.armTimer();
      }
      this.emitChange();
      return;
    }

    const entry: JobEntry = {
      id: job.id,
      baseId,
      key,
      job: { ...job },
      parsedCron,
      paused: false,
      running: false,
      queued: false,
      coalesceManual: null,
      nextAt: null,
      lastRunAt: null,
      lastDurationMs: null,
      lastError: null,
      runCount: 0,
      skipCount: 0,
      attempt: 0,
      history: [],
      heapIndex: -1,
      seq: ++this.seqCounter,
    };

    this.jobs.set(entry.id, entry);
    if (this.started) {
      this.applyPersistedAndSchedule(entry, this.now());
      this.armTimer();
    }
    this.emitChange();
  }

  private applyPersistedAndSchedule(entry: JobEntry, now: number): void {
    if (!entry.job.critical && this.persistedState?.paused.has(entry.id)) {
      entry.paused = true;
      entry.job.onPauseChange?.(true);
      this.heap.remove(entry);
      return;
    }
    if (entry.job.initialAt !== undefined) {
      this.setEntryNextAt(entry, entry.job.initialAt);
      return;
    }
    if (entry.job.persistNextAt && this.persistedState?.nextAt.has(entry.id)) {
      const saved = this.persistedState.nextAt.get(entry.id)!;
      this.setEntryNextAt(entry, saved, /* skipPersist */ true);
      return;
    }
    const next = this.computeInitialNextAt(entry, now);
    this.setEntryNextAt(entry, next);
  }

  private computeInitialNextAt(entry: JobEntry, now: number): number | null {
    if (entry.job.runOnStart) {
      return now;
    }
    return this.computeNextNormal(entry, now);
  }

  private computeNextNormal(entry: JobEntry, baseNow: number): number | null {
    const s = entry.job.schedule;
    switch (s.kind) {
      case 'interval': {
        const jitter = s.jitterMs && s.jitterMs > 0 ? Math.round(Math.random() * s.jitterMs) : 0;
        return baseNow + s.everyMs + jitter;
      }
      case 'cron': {
        const parsed = entry.parsedCron ?? parseCron(s.expr);
        return nextCronTime(parsed, baseNow);
      }
      case 'once':
        return s.at;
      case 'delay':
        return baseNow + s.delayMs;
      case 'nextAt':
        return s.nextAt({
          now: baseNow,
          lastRunAt: entry.lastRunAt,
          attempt: entry.attempt,
        });
    }
  }

  private setEntryNextAt(entry: JobEntry, at: number | null, skipPersist = false): void {
    entry.nextAt = at;
    if (at === null || entry.paused || !this.jobs.has(entry.id)) {
      this.heap.remove(entry);
    } else {
      entry.seq = ++this.seqCounter;
      this.heap.push(entry);
    }
    if (!skipPersist && entry.job.persistNextAt) {
      this.persist.saveNextAt(entry.id, at);
      if (at === null) this.persistedState?.nextAt.delete(entry.id);
      else this.persistedState?.nextAt.set(entry.id, at);
    }
  }

  private armTimer(): void {
    if (this.timer !== null) {
      globalThis.clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.started || this.shuttingDown) return;

    const top = this.heap.peek();
    if (!top || top.nextAt === null) return;

    const delay = Math.min(this.maxWaitMs, Math.max(0, top.nextAt - this.now()));
    this.timer = globalThis.setTimeout(() => {
      this.timer = null;
      this.tick();
    }, delay);
    this.timer.unref?.();
  }

  private tick(): void {
    if (!this.started || this.shuttingDown) return;
    const now = this.now();

    while (true) {
      const top = this.heap.peek();
      if (!top || top.nextAt === null || top.nextAt > now) break;

      const entry = this.heap.pop()!;
      entry.nextAt = null;

      if (entry.paused || !this.jobs.has(entry.id)) continue;

      // interval / cron 立即排入下一次常规触发，确保执行耗时超过周期时仍能触发 overlap 检测
      const kind = entry.job.schedule.kind;
      if (kind === 'interval' || kind === 'cron') {
        const next = this.computeNextNormal(entry, now);
        this.setEntryNextAt(entry, next);
      } else if (entry.job.persistNextAt) {
        this.persist.saveNextAt(entry.id, null);
        this.persistedState?.nextAt.delete(entry.id);
      }

      if (entry.job.enabled) {
        let isEnabled = false;
        try {
          isEnabled = Boolean(entry.job.enabled());
        } catch {
          isEnabled = false;
        }
        if (!isEnabled) {
          // enabled() 返回 false 时不执行；nextAt 类型需继续按正常排程计算下次检查
          if (kind === 'nextAt') {
            const next = this.computeNextNormal(entry, now);
            this.setEntryNextAt(entry, next);
          }
          continue;
        }
      }

      void this.dispatch(entry, false);
    }

    this.armTimer();
  }

  private dispatch(entry: JobEntry, manual: boolean): Promise<void> {
    if (this.shuttingDown || !this.jobs.has(entry.id)) return Promise.resolve();

    if (entry.running || entry.queued) {
      const overlap = entry.job.overlap ?? 'skip';
      if (overlap === 'coalesce') {
        entry.coalesceManual = manual || entry.coalesceManual === true;
        this.emitChange();
      } else {
        entry.skipCount++;
        const t = this.now();
        this.pushHistory(entry, { startedAt: t, endedAt: t, status: 'skipped', error: 'overlap' });
        this.emitChange();
      }
      return Promise.resolve();
    }

    const lane = this.lanes[entry.job.lane];
    return new Promise<void>((resolve) => {
      if (lane.active < lane.limit) {
        this.startEntry(entry, manual, resolve);
      } else {
        entry.queued = true;
        lane.queue.push({ entry, manual, resolve });
        this.emitChange();
      }
    });
  }

  private startEntry(entry: JobEntry, manual: boolean, resolveDone: () => void): void {
    const laneName = entry.job.lane;
    const lane = this.lanes[laneName];
    lane.active++;
    entry.queued = false;
    entry.running = true;
    this.emitChange();

    const startedAt = this.now();
    const ac = new AbortController();
    const token = Symbol(entry.id);
    this.activeControllers.set(token, ac);

    let customNextAtSet = false;
    let customNextAt: number | null = null;
    let skippedReason: string | null = null;
    let timedOut = false;

    const ctx: JobCtx = {
      manual,
      now: () => this.now(),
      signal: ac.signal,
      attempt: entry.attempt,
      setNextAt: (at: number | null) => {
        customNextAtSet = true;
        customNextAt = at;
      },
      skip: (reason: string) => {
        skippedReason = reason;
      },
    };

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const release = (): void => {
      this.activeControllers.delete(token);
      entry.running = false;
      lane.active--;
      this.drainLane(laneName);

      if (entry.coalesceManual !== null && !this.shuttingDown && !entry.paused && this.jobs.get(entry.id) === entry) {
        const pendingManual = entry.coalesceManual;
        entry.coalesceManual = null;
        void this.dispatch(entry, pendingManual);
      }

      this.armTimer();
      this.emitChange();
    };

    const finalize = (rawStatus: 'ok' | 'error' | 'timeout', rawError?: string): void => {
      if (timeoutHandle !== null) {
        globalThis.clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }

      const endedAt = this.now();
      const durationMs = Math.max(0, endedAt - startedAt);

      let finalStatus: RunRecord['status'] = rawStatus;
      let errorMsg = rawError;

      if (timedOut) {
        finalStatus = 'timeout';
        errorMsg ??= `任务执行超时 (${entry.job.timeoutMs}ms)`;
        entry.runCount++;
        entry.lastRunAt = startedAt;
        entry.lastDurationMs = durationMs;
        entry.lastError = errorMsg;
        this.pushHistory(entry, { startedAt, endedAt, status: 'timeout', error: errorMsg });
      } else if (rawStatus === 'error') {
        entry.runCount++;
        entry.lastRunAt = startedAt;
        entry.lastDurationMs = durationMs;
        entry.lastError = errorMsg ?? '未知错误';
        this.pushHistory(entry, { startedAt, endedAt, status: 'error', error: entry.lastError });
      } else if (skippedReason !== null) {
        finalStatus = 'skipped';
        entry.skipCount++;
        entry.lastRunAt = startedAt;
        entry.lastDurationMs = durationMs;
        this.pushHistory(entry, { startedAt, endedAt, status: 'skipped', error: skippedReason });
      } else {
        entry.runCount++;
        entry.attempt = 0;
        entry.lastRunAt = startedAt;
        entry.lastDurationMs = durationMs;
        entry.lastError = null;
        this.pushHistory(entry, { startedAt, endedAt, status: 'ok' });
      }

      // 执行结束后的重排逻辑
      if (this.started && !this.shuttingDown && !entry.paused && this.jobs.get(entry.id) === entry) {
        if (customNextAtSet) {
          this.setEntryNextAt(entry, customNextAt);
        } else if ((finalStatus === 'error' || finalStatus === 'timeout') && entry.job.backoff) {
          entry.attempt++;
          if (entry.attempt <= entry.job.backoff.maxAttempts) {
            const delay = computeBackoffDelay(entry.job.backoff, entry.attempt);
            this.setEntryNextAt(entry, endedAt + delay);
          } else {
            entry.attempt = 0;
            const next = this.computeNextNormal(entry, endedAt);
            this.setEntryNextAt(entry, next);
          }
        } else if (entry.job.schedule.kind === 'nextAt' && !manual) {
          const next = this.computeNextNormal(entry, endedAt);
          this.setEntryNextAt(entry, next);
        }
      }

      if (!timedOut) release();
      else {
        this.armTimer();
        this.emitChange();
      }
      resolveDone();
    };

    // 同步调用 run：对于同步回调无需等待微任务，确保 vi.advanceTimersByTime 同步推进即可触发并完成
    let ret: Promise<void> | void;
    try {
      ret = entry.job.run(ctx);
    } catch (err) {
      finalize('error', formatError(err));
      return;
    }

    if (!isThenable(ret)) {
      finalize('ok');
      return;
    }

    const jobPromise = Promise.resolve(ret);
    this.activePromises.add(jobPromise);
    const timeoutMs = entry.job.timeoutMs;
    let graceHandle: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timeoutHandle = globalThis.setTimeout(() => {
        timedOut = true;
        ac.abort(new Error(`任务执行超时 (${timeoutMs}ms)`));
        // 超时只结束调用方的等待，底层任务退出后才释放车道。
        finalize('timeout');
        graceHandle = globalThis.setTimeout(() => {
          console.warn(`[scheduler] 任务 ${entry.id} 超时 30 秒后仍未退出，继续占用车道`);
        }, 30_000);
        graceHandle.unref?.();
      }, timeoutMs);
      timeoutHandle.unref?.();
    }

    const settled = (status: 'ok' | 'error', error?: unknown): void => {
      this.activePromises.delete(jobPromise);
      if (timedOut) {
        globalThis.clearTimeout(graceHandle);
        release();
      } else {
        finalize(status, status === 'error' ? formatError(error) : undefined);
      }
    };
    void jobPromise.then(() => settled('ok'), (err) => settled('error', err));
  }

  private drainLane(laneName: JobLane): void {
    if (this.shuttingDown) return;
    const lane = this.lanes[laneName];
    while (lane.active < lane.limit && lane.queue.length > 0) {
      const next = lane.queue.shift()!;
      if (!this.jobs.has(next.entry.id) || next.entry.paused) {
        next.entry.queued = false;
        next.resolve();
        continue;
      }
      this.startEntry(next.entry, next.manual, next.resolve);
    }
  }

  private removeFromLaneQueue(entry: JobEntry): void {
    if (!entry.queued) return;
    const lane = this.lanes[entry.job.lane];
    for (let i = lane.queue.length - 1; i >= 0; i--) {
      if (lane.queue[i]!.entry === entry) {
        const [removed] = lane.queue.splice(i, 1);
        entry.queued = false;
        removed!.resolve();
      }
    }
  }

  private pushHistory(entry: JobEntry, record: RunRecord): void {
    entry.history.push(record);
    if (entry.history.length > HISTORY_LIMIT) {
      entry.history.splice(0, entry.history.length - HISTORY_LIMIT);
    }
  }

  private emitChange(): void {
    if (this.listeners.size === 0 || this.shuttingDown) return;
    const now = this.now();
    const elapsed = now - this.lastChangeEmitAt;
    if (elapsed >= this.changeThrottleMs) {
      this.flushChange();
      return;
    }
    if (this.changeTimer === null) {
      const wait = Math.max(0, this.changeThrottleMs - elapsed);
      this.changeTimer = globalThis.setTimeout(() => {
        this.changeTimer = null;
        this.flushChange();
      }, wait);
      this.changeTimer.unref?.();
    }
  }

  private flushChange(): void {
    if (this.listeners.size === 0 || this.shuttingDown) return;
    this.lastChangeEmitAt = this.now();
    for (const cb of Array.from(this.listeners)) {
      try {
        cb();
      } catch {
        // 订阅方异常不影响调度引擎
      }
    }
  }
}
