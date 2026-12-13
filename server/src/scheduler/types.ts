// 统一调度引擎的类型定义。与 @cosyee/shared 的 Schedule* 契约保持对齐。
import type {
  ScheduleJobCost,
  ScheduleJobGroup,
  ScheduleJobKind,
  ScheduleJobLane,
  ScheduleJobSnapshot,
  ScheduleRunRecord,
  ScheduleRunRecordStatus,
} from '@cosyee/shared';

export type JobGroup = ScheduleJobGroup;
export type JobLane = ScheduleJobLane;
export type JobCost = ScheduleJobCost;
export type JobKind = ScheduleJobKind;
export type JobSnapshot = ScheduleJobSnapshot;
export type RunRecord = ScheduleRunRecord;
export type RunRecordStatus = ScheduleRunRecordStatus;

export type JobOverlap = 'skip' | 'coalesce';

/** `nextAt` 动态排程回调接收的上下文 */
export interface NextAtCtx {
  /** 当前时间戳（ms） */
  now: number;
  /** 上次执行开始时间（ms）；从未执行过为 null */
  lastRunAt: number | null;
  /** 当前连续失败退避次数 */
  attempt: number;
}

/** 内部任务的触发排程定义 */
export type JobSchedule =
  | { kind: 'interval'; everyMs: number; jitterMs?: number }
  | { kind: 'cron'; expr: string }
  | { kind: 'once'; at: number }
  | { kind: 'delay'; delayMs: number }
  | { kind: 'nextAt'; nextAt: (ctx: NextAtCtx) => number | null };

/** 失败指数退避配置 */
export interface JobBackoff {
  /** 首次退避基础延迟（ms） */
  baseMs: number;
  /** 每次退避乘数（如 2） */
  factor: number;
  /** 单次退避上限（ms） */
  maxMs: number;
  /**
   * 抖动：
   * - `true`：默认 20% 正向抖动
   * - `0 < jitter <= 1`：按比例正向抖动（如 0.2 表示 +0%~20%）
   * - `jitter > 1`：最大正向抖动毫秒数（0..jitter ms）
   * 最终延迟不会超过 `maxMs`。
   */
  jitter?: number | boolean;
  /** 最大连续退避次数；超过后重置 attempt=0 并回到正常排程 */
  maxAttempts: number;
}

/** 任务执行函数收到的上下文 */
export interface JobCtx {
  manual?: boolean;
  /** 当前时间戳（ms），与调度器注入时钟一致 */
  now: () => number;
  /** 取消信号（超时或 shutdown 时触发 abort） */
  signal: AbortSignal;
  /** 本次执行前的连续失败次数（首次/正常为 0） */
  attempt: number;
  /** 本次执行结束后覆盖下一次触发时间；传 null 表示挂起直到 wake(id) */
  setNextAt: (at: number | null) => void;
  /** 将本次执行标记为 skipped（计入 skipCount，不视作失败、不触发退避） */
  skip: (reason: string) => void;
}

/** 注册到统一调度器的内部任务定义 */
export interface InternalJob {
  /** 手动触发入队前同步校验，允许路由直接返回冲突。 */
  beforeManualRun?: () => void;
  onPauseChange?: (paused: boolean) => void;
  /** 唯一任务 ID；使用 upsertKeyed 时作为 baseId，实际 ID 为 `${id}:${key}` */
  id: string;
  /** 归属模块标识，用于 disposeOwner(owner) 批量注销 */
  owner: string;
  /** 面向管理面板的展示标题 */
  title: string;
  group: JobGroup;
  lane: JobLane;
  /** 资源开销级别，默认 'low' */
  cost?: JobCost;
  /** 是否关键任务（关键任务拒绝 pause()） */
  critical?: boolean;
  schedule: JobSchedule;
  run: (ctx: JobCtx) => Promise<void> | void;
  /** 重叠触发策略，默认 'skip' */
  overlap?: JobOverlap;
  /** 单次执行超时时间（ms），超时后 abort signal 并记录 timeout */
  timeoutMs?: number;
  /** 失败退避策略；不配置则失败后按正常排程继续 */
  backoff?: JobBackoff;
  /** 动态启用开关；返回 false 时跳过本次检查并按正常排程继续 */
  enabled?: () => boolean;
  /** 是否在启动/注册时立即触发一次 */
  runOnStart?: boolean;
  /** 首次排程的显式时间，null 表示等待手动触发。 */
  initialAt?: number | null;
  /** 是否通过 SchedulerPersist 持久化 nextAt */
  persistNextAt?: boolean;
}

/** 不受调度器托管、仅在管理面板只读展示的外部轮询条目 */
export interface ObserveEntry {
  id: string;
  title: string;
  group: JobGroup;
  note?: string;
  intervalMs?: number;
  owner?: string;
}

/** 持久化加载结果 */
export interface SchedulerPersistState {
  paused: Set<string>;
  nextAt: Map<string, number>;
}

/** 暂停态与 persistNextAt 的可注入持久化接口（S1 默认内存实现，后续可注入 SQLite） */
export interface SchedulerPersist {
  load(): SchedulerPersistState;
  savePaused(id: string, paused: boolean): void;
  saveNextAt(id: string, at: number | null): void;
}

/** 调度器构造选项 */
export interface SchedulerOptions {
  /** 可注入时钟，默认 `() => Date.now()` */
  now?: () => number;
  /** 各车道并发上限（未指定的车道使用默认值） */
  laneLimits?: Partial<Record<JobLane, number>>;
  /** 持久化适配器，默认内存实现 */
  persist?: SchedulerPersist;
  /** 构造时是否立即 start()（便于单测直接使用），默认 false */
  autoStart?: boolean;
  /** 单次 setTimeout 等待上限（ms），默认 60_000 */
  maxWaitMs?: number;
  /** onChange 节流间隔（ms），默认 1_000 */
  changeThrottleMs?: number;
}

/** shutdown 选项 */
export interface ShutdownOptions {
  /** 等待在跑任务结束的最长时间（ms） */
  timeoutMs?: number;
}
