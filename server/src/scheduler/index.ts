// 统一定时任务调度器入口：导出进程级单例 `scheduler`、引擎类、cron 工具及全部类型。
import { Scheduler } from './engine.js';

export { parseCron, nextCronTime, nextCronTimes, type ParsedCron } from './cron.js';
export {
  Scheduler,
  MemorySchedulerPersist,
  DEFAULT_LANE_LIMITS,
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_CHANGE_THROTTLE_MS,
} from './engine.js';
export type {
  InternalJob,
  JobBackoff,
  JobCost,
  JobCtx,
  JobGroup,
  JobKind,
  JobLane,
  JobOverlap,
  JobSchedule,
  JobSnapshot,
  NextAtCtx,
  ObserveEntry,
  RunRecord,
  RunRecordStatus,
  SchedulerOptions,
  SchedulerPersist,
  SchedulerPersistState,
  ShutdownOptions,
} from './types.js';

/** 服务端进程级唯一调度器单例（在 server.ts 启动阶段调用 start()，停服时调用 shutdown()） */
export const scheduler = new Scheduler();
