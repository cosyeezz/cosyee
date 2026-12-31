---
paths:
  - server/src/session/coordinator/idlePrep.ts
  - server/src/session/forwarding.ts
  - server/src/claude/manager.ts
  - server/src/claude/compactAdvisor.ts
  - server/src/claude/compressionHost.ts
  - server/src/session/coordinator/compaction.ts
  - server/src/engine/runtime/compactionWatchdog.ts
  - server/src/engine/host/mainEngine.ts
  - server/src/engine/host/decisions.ts
  - web/src/core/reducer/live.ts
  - web/src/core/reducer/history.ts
  - web/src/ui/flow/format.ts
  - server/src/claude/compressionHost.test.ts
  - web/src/ui/flow/CompressionStatus.tsx
  - web/src/ui/flow/dividers.ts
  - web/src/ui/flow/TurnView.tsx
  - web/src/dev/compression.tsx
  - server/src/compactFlow.test.ts
  - shared/src/idleCompact.ts
  - shared/src/idleCompact.test.ts
  - web/src/ui/context/ContextPanel.tsx
  - web/src/ui/flow/ConversationView.tsx
  - web/src/ui/prompt/PromptPanel.tsx
  - web/src/dev/compact-card.tsx
---

# 主会话压缩与闲置预整理

`SessionCoordinator.run` 接收 `compact`。手动 `/compact` 保留原消息编号和配置，不传重点，入口和应用配置后、启动前都检查占用；已有压缩时拒绝外部重复请求，不追加重点；有 `target` 时执行借号压缩，到点触发还须核对触发时的停止记录。

## 概要
- 未接生产：`shouldPrepareIdle` 要求一小时缓存证据、空闲满 50 分钟未满一小时和未尝试等条件；`shouldRemindExpired` 独立看缓存最后写入时间。`ForwardingStore.resolve` 用户解除转交，系统不转交，链成环、目标已删除或绑定打不开时留在原会话。接线时在同一写事务内先跨会话判重，再解析关系。
- 主会话压缩由 `CompressionHost`（`claude/compressionHost.ts`）、`session/coordinator/compaction.ts` 与 `engine/host/mainEngine.ts` 协同管理，内置委派子代理另走自己的压缩机制。
- 手动 `/compact`、模型调用 `request_compaction` 和普通宿主阈值压缩共用原生压缩与收尾，不触发、不等待纪要整理，也不为整理调用旧模型。七引擎（含 Pi）都可按 `triggerWindowSources` 认可的用量来源触发阈值压缩，原生自压缩另行上报。Claude 保留 `PreCompact`。
- 阈值例外：`COSYEE_CONTEXT_HANDOFF_SESSIONS` 默认关闭，只认逗号分隔的会话编号，`*` 和交接偏好不算授权。显式授权且账号服务可用时，`mainEngine.ts` 仍记录用量，但暂停宿主阈值压缩。达到交接线后，Manager 在当前运行器成功且未中断的轮末、无冲突且有绑定账号时经协调器发起交接。每段只尝试一次；失败、拒绝或取消后，后续用量上报恢复普通阈值判断，不立即补压或重试交接。
- `mainEngine.ts` 的 `compactBlocked` 检查 Claude 常驻后台任务、Agy 和 DSH 活跃后台任务。手动压缩会提示先结束后台命令，模型和普通阈值压缩入口由 `allowed` 拦截。
- 闲置预压缩看门狗与 `claude/idleCompact.ts` 已移除，缓存过期预压缩与发送前三选一压缩卡也已去掉。全局设置 `state.json` 的 `idleCompact`（`shared/src/idleCompact.ts`、`POST /api/idle-compact`、`ContextPanel.tsx` 的 `IdleCompactRow`）暂时保留，当前不生效。
- 等待安全点期间原生抢先压完，进入 `inject`，有在跑回合时等轮末再续接，不重复发命令。`mainEngine.deliver` 优先放行原队列或已有续接；没有接手方、记录要求 `resume` 且未暂挂或排空时，才尝试发送「继续」。
- WS queue 快照附 compression，含触发来源、阶段、可用的用量或错误。会话重连随队列恢复。`CompressionStatus` 只显示单行当前阶段，成功后外部不保留完成卡或次数。`dividers.ts` 将压缩边界放进执行过程，展开才显示前后用量；Claude 优先使用 `compact_metadata.pre_tokens`，缺失才取开始时的快照；完成前已可能收到压缩后的 context，不可用当前用量回填前值。调试页 `?dev=compression`，折叠回放 `?dev=compression&history`。

- **压缩请求与恢复（`engine/host/decisions.ts` / `engine/host/appTools.ts`）**：
  - `request_compaction` 不接受参数；受理不等于完成，阻塞时返回原因。
  - `mainEngine.ts` 以 `invoke('compact', 'start', {})` 无参直调原生入口。压缩成功后不主动插话，仅在下一次正常投递（非系统且原文不以 `/` 开头）时按需同步活跃委派和未读结果编号，不改变已读状态。
  - 运行时 `CompactionWatchdog` 和协调器按连续 10 分钟无有效进度超时，`progressBytes` 严格增长才续期。未收到完成信号先核对完成证据，最多尝试 3 次。
  - 手动 `/compact` 由 `session/coordinator/compaction.ts` 的 `Compaction` 持久记录推进（`manual`，`waiting → compact → inject`）。空闲直接压缩，运行中等轮末，不插话。历史 `check` 按 `waiting` 恢复，不重发清单。
  - 每次发原生压缩命令前随阶段保存 `callBinding`（引擎、账号、原生编号）和 `callAt`；`snapshot` 仅兼容旧记录。命令阶段已有原生编号而当前缺失时不重压；轮换引擎仅在这个阶段按摘要证据核对，缺 previousNativeId 时取快照编号。进入 `inject` 同次写入压完后的 `completedBinding`，所有引擎（含 Agy）恢复前均核对引擎、账号、最新原生编号；缺失或不符时清记录、报失败并原样放行，既不重压也不带回。借号切回只允许账号不同。
  - 额度压缩（见 [额度压缩](../accounts/quota.md)）经 `startQuotaCompact` 发起，由 `quotaCompacts` 单独收尾，不走普通压缩的自动续接和队列投递。
- **纪要独立于压缩**：不通过消息或 Claude `SessionStart(compact)` 回注纪要或路径。单句追加和按需整理见 [纪要](../plan/intent-and-decisions.md)。
- **前端状态行与历史回放（`reducer/core.ts` / `live.ts` / `history.ts` / `format.ts` / `ConversationView.tsx`）**：`origin: 'compact-check'`（历史按 `COMPACT_CHECK_PREFIX` 识别）记 `note = 'compact-check'`，不进用户消息气泡，进行中显示「压缩前检查」；新流程不生成清单轮，直接压缩显示「压缩中」。历史里的旧 `idle-check` 轮仍按 `IDLE_CHECK_PREFIX` 渲染为分隔线。清单轮收到主线程边界后标记 `compacted`，即使压缩进度还在，也恢复展示步骤和普通状态行；历史带服务端元数据时也要标记。

## 踩坑
- `CompressionHost` 只管理进度、计时观测和广播，实际推进和超时判断见协调器与运行时。新流程不进入 `check`，旧 `check` 按 `waiting` 恢复。发起压缩流程或进入 `compact` 时写库失败即放弃，不发原生命令；普通压缩解除占用、发布失败并放行暂存，额度压缩仍单独收尾。续接标记和压完后的 `inject`（含引擎自压缩）写失败只记日志，按内存继续。重启时若磁盘仍是 `compact`，按 `callAt` 核对完成证据。清库失败时同一实例恢复只重试清除，不重做已结束的记录；新记录写成功即覆盖。
- 空闲压缩通过 `onCompression` 通知终态、唤醒等待者，不合成 `onTurnEnd`；只有真实轮末才转报。内部阶段 `inject` 只用于解扣和续接对账，不代表待注入内容。成功收尾时 `done()` 清除本次压缩记录，清库失败单独重试，不等下一条消息消费。普通压缩投递中不重复续接；重载先核对绑定，已收尾只解遗留暂扣。自压缩已单独上报，额度压缩仍由专用流程处理。写标记失败时只能保证本实例去重；落盘与外部通知不是原子操作。
- 压缩成功不代表配置重建已经完成。`mainEngine` 仍检查在跑回合、排队消息、卡片与后台任务，等空闲再重建。
