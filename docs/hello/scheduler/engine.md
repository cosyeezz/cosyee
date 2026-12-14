---
paths:
  - server/src/scheduler/
  - shared/src/schedule.ts
  - shared/src/protocol.ts
  - server/src/server.ts
---

## 概要

- **5 段标准 cron 解析**（`server/src/scheduler/cron.ts`）：本地时区解析分/时/日/月/周（支持 `*` `,` `-` `/`、周 0/7 归一化为周日、日与周同时受限按 Vixie cron「或」语义），导出 `parseCron`、`nextCronTime`、`nextCronTimes`，处理月末和闰年，跳过春季跳时中不存在的本地时刻。秋季回拨一小时时，比较重复小时内的候选时间戳，取严格晚于 `after` 的最早一次。洛杉矶子进程测试核对两个 01:30 及回拨后的 01:00。
- **统一调度引擎**（`server/src/scheduler/types.ts`、`engine.ts`、`index.ts`）：
  - 进程级单例 `scheduler = new Scheduler()`，内部用索引维护的最小堆与单一 `setTimeout`（单次等待上限 60s，`unref()`）驱动；无任务时不持有活跃定时器。
  - 全局 timer 函数（`setTimeout`/`clearTimeout`）均在调用时从 `globalThis` 获取，且同步 `run` 回调同步完成，确保单测 `vi.useFakeTimers()` + `vi.advanceTimersByTime()` 直接生效。
  - 支持 `interval`/`cron`/`once`/`delay`/`nextAt` 五种排程、`overlap`（`skip`/`coalesce`）、`timeoutMs` abort、指数退避与回落、6 条车道（`process`/`network`/`disk`/`memory`/`user`/`agent`）FIFO 排队、`upsertKeyed` 聚合、`observe` 只读观测、20 条环形历史、`onChange`（≤1 次/秒节流）与可注入持久化接口 `SchedulerPersist`（默认内存实现 `MemorySchedulerPersist`）。
- **共享契约与接线**（`shared/src/schedule.ts`、`shared/src/protocol.ts`、`server/src/server.ts`）：定义内部任务快照/历史与用户定时任务完整契约；`ServerMsg` 新增 `schedule.changed` 与 `schedule.notify`；`server.ts` 在 `collabMailbox.start()` 后调用 `scheduler.start()`，`stop()` 开头调用 `await scheduler.shutdown({ timeoutMs: 3000 })`。
