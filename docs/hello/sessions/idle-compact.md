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
  - server/src/compactFlow.test.ts
  - shared/src/idleCompact.ts
  - shared/src/idleCompact.test.ts
  - web/src/ui/context/ContextPanel.tsx
  - web/src/ui/flow/ConversationView.tsx
  - web/src/ui/prompt/PromptPanel.tsx
  - web/src/dev/compact-card.tsx
---

# 主会话压缩与闲置预整理

`SessionCoordinator.run` 接收 `compact`。手动 `/compact` 保留原消息编号、配置和重点，入口和应用配置后、启动前都检查占用；已有压缩时拒绝外部重复请求，不追加重点；有 `target` 时执行借号压缩，到点触发还须核对触发时的停止记录。

## 概要
- 未接生产：`shouldPrepareIdle` 要求一小时缓存证据、空闲满 50 分钟未满一小时和未尝试等条件；`shouldRemindExpired` 独立看缓存最后写入时间。`ForwardingStore.resolve` 用户解除转交，系统不转交，链成环、目标已删除或绑定打不开时留在原会话。接线时在同一写事务内先跨会话判重，再解析关系。
- 主会话压缩由 `CompressionHost`（`claude/compressionHost.ts`）、`session/coordinator/compaction.ts` 与 `engine/host/mainEngine.ts` 协同管理，内置委派子代理另走自己的压缩机制。
- 手动 `/compact`、模型调用 `request_compaction` 和上下文阈值入口共用整理与收尾。七引擎（含 Pi）都可按 `triggerWindowSources` 认可的用量来源触发阈值压缩，原生自压缩另行上报。Claude 保留 `PreCompact`。
- `mainEngine.ts` 的 `compactBlocked` 检查 Claude 常驻后台任务、Agy 和 DSH 活跃后台任务。手动压缩会提示先结束后台命令，模型和阈值入口由 `allowed` 拦截。
- 闲置预压缩看门狗与 `claude/idleCompact.ts` 已移除，缓存过期预压缩与发送前三选一压缩卡也已去掉。全局设置 `state.json` 的 `idleCompact`（`shared/src/idleCompact.ts`、`POST /api/idle-compact`、`ContextPanel.tsx` 的 `IdleCompactRow`）暂时保留，当前不生效。
- 整理期间原生抢先压完，进入 `inject`，有在跑回合时等轮末再带回，不重复发命令。`mainEngine.deliver` 优先放行原队列或已有续接；没有接手方、记录要求 `resume` 且未暂挂或排空时，才尝试发送「继续」。
- WS queue 快照附 compression，含触发来源、阶段、可用的用量或错误。会话重连随队列恢复，已有历史压缩分隔线时省略重复的完成提示。调试页 `?dev=compression`。

- **统一压缩前清单（`engine/host/decisions.ts` / `engine/host/appTools.ts`）**：
  - 首次 `request_compaction` 返回 `PRECOMPACT_PROMPT`，`appTools.ts` 同次就登记压缩请求并提交 focus；流程中再次调用可更新非空重点。宿主手动整理通过 `compactContext(before)` 登记清单。
  - 压缩后 `mainEngine.ts` 的 `contextText` 汇总引擎后台任务和运行中、恢复中的委派。七种引擎都只列本会话未读结果编号，同行正文或队列已有的编号不再列出，不改变已读状态。
  - 运行时 `CompactionWatchdog` 收到原生 running 后默认保护 10 分钟；协调器独立整理轮超时 10 分钟，每次压缩命令上限 11 分钟。未收到完成信号先核对完成证据，最多尝试 3 次。
  - 手动 `/compact [focus]` 由 `session/coordinator/compaction.ts` 的 `Compaction` 持久记录推进（`manual`，`waiting → check → compact → inject`）。运行中可插话就插入整理提示，否则等待轮末。流程中再发外部手动压缩直接拒绝，不追加重点；整理期间引擎已压缩则直接进入带回阶段。
  - 每次发原生压缩命令前，同一次 `compactions.data` 阶段写入保存 `snapshot`（引擎、账号编号、模型、强度、原生编号、队列/后台/委派/未读编号、纪要路径）。重启和注入不从快照恢复已读结果或结束任务。命令阶段已有原生编号而当前缺失时不重压；轮换引擎仅在这个阶段按摘要证据核对，缺 previousNativeId 时取快照编号。进入 `inject` 同次写入压完后的 `completedBinding`，所有引擎（含 Agy）恢复前均核对引擎、账号、最新原生编号；缺失或不符时清记录、报失败并原样放行，既不重压也不带回。借号切回只允许账号不同。
  - 额度压缩（见 [额度压缩](../accounts/quota.md)）经 `startQuotaCompact` 跳过清单轮，由 `quotaCompacts` 单独收尾，不走普通压缩的自动续接和队列投递。
  - `cleanCompactFocus` 在 `decisions.ts` 折叠空白。压缩后仅用 `renderNotes` 给非空纪要原文加上【纪要】标题，不追加旧归档路径；旧归档只读，见 [plan/intent-and-decisions](../plan/intent-and-decisions.md)。
- Pi、Codex、Agy 统一由压缩流程的消息载体带回纪要，不再每轮请求宿主提醒。Agy 不再注册用于拉取提醒的 PreInvocation。
- **压缩后带回**：`compactContext(after)` 从 `notes.md` 取原文。Claude 自主压缩走 `SessionStart(compact)` 钩子；宿主流程进行中或待注入时该钩子的压缩上下文返回空，由暂扣消息、自动续接或下一条普通消息携带。重复投递只释放本次新占的载体标记。配置变更重建不补发。
- **前端状态行与历史回放（`reducer/core.ts` / `live.ts` / `history.ts` / `format.ts` / `ConversationView.tsx`）**：`origin: 'compact-check'`（历史按 `COMPACT_CHECK_PREFIX` 识别）记 `note = 'compact-check'`，渲染成分隔线而不进用户消息气泡；进行中状态行显示「压缩 1/2：整理纪要」，随后的 `/compact` 显示「压缩 2/2：生成摘要」，未经清单的直接压缩仍显示「正在压缩上下文…」。历史里的旧 `idle-check` 轮仍按 `IDLE_CHECK_PREFIX` 渲染为分隔线。清单轮收到主线程边界后标记 `compacted`，即使压缩进度还在，也恢复展示步骤和普通状态行；历史带服务端元数据时也要标记。

## 踩坑
- `CompressionHost` 只管理进度、计时观测和广播，实际推进和超时判断见协调器与运行时。发起压缩流程、进入 `check` 或 `compact` 时写库失败即放弃，不发原生命令；普通压缩解除占用、发布失败并放行暂存，额度压缩仍单独收尾。追加重点、续接标记和压完后的 `inject`（含引擎自压缩）写失败只记日志，按内存继续。重启时若磁盘仍是 `compact`，按 `callAt` 核对完成证据。清库失败时同一实例恢复只重试清除，不重做已结束的记录；新记录写成功即覆盖。
- 压缩成功不代表配置重建已经完成。`mainEngine` 仍检查在跑回合、排队消息、卡片与后台任务，等空闲再重建。
