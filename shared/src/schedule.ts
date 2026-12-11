// 统一定时任务调度器的前后端共享类型：内部任务快照/历史，以及用户定时任务契约。
import type { Effort } from './protocol.ts';

// ───────────── 内部调度任务（管理面板只读/控制） ─────────────

export type ScheduleJobGroup =
  | 'account'
  | 'session'
  | 'delegate'
  | 'mail'
  | 'collab'
  | 'vault'
  | 'browser'
  | 'tailnet'
  | 'infra'
  | 'user';

export type ScheduleJobLane =
  | 'process'
  | 'network'
  | 'disk'
  | 'memory'
  | 'user'
  | 'agent';

export type ScheduleJobCost = 'low' | 'medium' | 'high';

export type ScheduleJobKind = 'internal' | 'observe';

/** 内部任务或只读观测条目的当前快照（用于管理面板展示） */
export interface ScheduleJobSnapshot {
  /** 实际注册 ID（keyed 任务为 `${baseId}:${key}`） */
  id: string;
  /** 基础任务 ID（面板按 baseId 聚合 keyed 任务） */
  baseId: string;
  /** keyed 任务的实例键；非 keyed 任务省略 */
  key?: string;
  /** 归属模块标识（供 disposeOwner 批量注销） */
  owner: string;
  /** 面向用户的任务名称 */
  title: string;
  group: ScheduleJobGroup;
  lane: ScheduleJobLane;
  cost: ScheduleJobCost;
  /** 关键任务不可暂停 */
  critical: boolean;
  paused: boolean;
  enabled: boolean;
  running: boolean;
  /** 下次计划执行时间戳（ms）；null 表示挂起、已完成或只读观测条目 */
  nextAt: number | null;
  lastRunAt: number | null;
  lastDurationMs: number | null;
  lastError: string | null;
  runCount: number;
  skipCount: number;
  /** 当前连续失败退避次数（成功后清零） */
  attempt: number;
  kind: ScheduleJobKind;
  /** 仅 observe 条目：附加说明（如强实时轮询原因） */
  note?: string;
  /** 仅 observe 条目：外部轮询周期（ms） */
  intervalMs?: number;
}

export type ScheduleRunRecordStatus = 'ok' | 'error' | 'timeout' | 'skipped';

/** 内部任务单次执行记录（每任务环形缓冲最近 20 条） */
export interface ScheduleRunRecord {
  startedAt: number;
  endedAt: number;
  status: ScheduleRunRecordStatus;
  error?: string;
}

// ───────────── 用户定时任务契约 ─────────────

export type ScheduleTrigger =
  | { type: 'cron'; expr: string }
  | { type: 'interval'; everyMs: number; jitterMs?: number }
  | { type: 'once'; at: number };

/** 允许执行的时间窗口（本地时区）；start/end 格式为 'HH:MM'，days 为 0-6（0=周日） */
export interface ScheduleWindow {
  start: string;
  end: string;
  days?: number[];
}

/** 自动停止条件（任一满足即停用任务） */
export interface ScheduleStop {
  onSuccess?: boolean;
  maxRuns?: number;
  until?: number;
  maxConsecutiveFailures?: number;
}

/** 执行结果判定方式 */
export type ScheduleJudge =
  | { type: 'exit' }
  | { type: 'match'; pattern: string; flags?: string }
  | { type: 'report' }
  | { type: 'change' };

export type ScheduleNotifyEvent = 'success' | 'attention' | 'stopped' | 'failure';
export type ScheduleNotifyChannel = 'app' | 'session' | 'system';

export interface ScheduleNotify {
  on: ScheduleNotifyEvent[];
  channels: ScheduleNotifyChannel[];
  sessionId?: string;
}

export interface ScheduleVaultRef {
  itemId: string;
  key: string;
  env: string;
}

export type ScheduleTaskPayload =
  | {
      kind: 'script';
      shell: 'pwsh' | 'bash';
      command: string;
      cwd?: string;
      env?: Record<string, string>;
      vaultRefs?: ScheduleVaultRef[];
    }
  | {
      kind: 'remind';
      sessionId: string;
      text: string;
    }
  | {
      kind: 'agent';
      prompt: string;
      cwd: string;
      backend: string;
      account?: string;
      model?: string;
      effort?: Effort;
      session: 'new' | 'reuse';
      sessionId?: string;
      readOnly?: boolean;
      maxRunsPerDay?: number;
    };

export interface ScheduleTaskSpec {
  name: string;
  enabled: boolean;
  trigger: ScheduleTrigger;
  window?: ScheduleWindow;
  stop: ScheduleStop;
  missed: 'skip' | 'once';
  timeoutMs?: number;
  backoff?: boolean;
  judge: ScheduleJudge;
  notify: ScheduleNotify;
  machine?: string;
  payload: ScheduleTaskPayload;
  originSessionId?: string;
}

export type ScheduleRunStatus =
  | 'ok'
  | 'fail'
  | 'attention'
  | 'timeout'
  | 'skipped'
  | 'cancelled'
  | 'pending_remote'
  | 'running';

export interface ScheduleTaskState {
  nextAt: number | null;
  lastRunAt?: number;
  runCount: number;
  consecutiveFailures: number;
  lastStatus?: ScheduleRunStatus;
  lastFingerprint?: string;
  stoppedReason?: string;
}

export interface ScheduleTask {
  id: string;
  spec: ScheduleTaskSpec;
  state: ScheduleTaskState;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleTaskRun {
  id: string;
  taskId: string;
  startedAt: number;
  endedAt?: number;
  status: ScheduleRunStatus;
  summary?: string;
  output?: string;
  sessionId?: string;
  changed?: boolean;
  machine?: string;
}
