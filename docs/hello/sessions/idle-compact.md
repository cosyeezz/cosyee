---
paths:
  - server/src/claude/compactChecklist.ts
  - server/src/claude/manager.ts
  - server/src/claude/compactAdvisor.ts
  - server/src/claude/compressionHost.ts
  - server/src/engine/consumers/compaction.ts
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

## 概要
- 主会话压缩由 `CompressionHost`（`claude/compressionHost.ts`）、`engine/consumers/compaction.ts` 与 `engine/host/mainEngine.ts` 协同管理，内置委派子代理另走自己的压缩机制。
- 手动 `/compact`、模型调用 `request_compaction` 和上下文阈值入口共用清单和收尾。Claude 保留 `PreCompact`；Agy / Codex 在安全轮末触发；Pi 由原生决定自动压缩。仅确认压缩边界后才允许模型请求自动续跑。
- Claude 有常驻后台命令时，手动、模型请求和到线压缩都会拒绝并说明原因（见 `engine/host/mainEngine.ts`、`engine/adapters/claude/session.ts`），靠 CLI 自动压缩兜底。
- 闲置预压缩看门狗与 `claude/idleCompact.ts` 已移除，缓存过期预压缩与发送前三选一压缩卡也已去掉。全局设置 `state.json` 的 `idleCompact`（`shared/src/idleCompact.ts`、`POST /api/idle-compact`、`ContextPanel.tsx` 的 `IdleCompactRow`）暂时保留，当前不生效。
- 整理轮被 CLI 抢先压缩时，主线程边界立即结束流程，按序放行暂存消息，模型继续当前轮；有待重建的配置留到下次空闲。`/compact` 轮有排队消息时在 result、派发下一条之前收尾；没有排队消息仍在轮末先重建再投递。关闭时保留磁盘队列，排空、暂存或交接转为 `held/restart`，额度压缩独立收尾。
- 模型请求被同轮自动压缩满足后，最后一次边界之后主线程用过工具就不再补发「继续」；只有文字或纪要操作仍续接。整理轮抢先完成则不补发；之后的新请求另算。抢先压缩的摘要不含尚未发出的 focus，纪要不受影响。
- WS queue 快照附 compression，含触发来源、阶段、可用的用量或错误。会话重连随队列恢复，已有历史压缩分隔线时省略重复的完成提示。调试页 `?dev=compression`。

- **统一压缩前清单（`compactChecklist.ts` / `engine/host/decisions.ts` / `manager.ts`）**：
  - `DecisionHost` 使用 `PRECOMPACT_PROMPT`，首次 `request_compaction` 让压缩端口登记清单，再次调用才提交 focus。宿主手动清单同步登记状态，`compactContext(after)` 从 `notes.md` 取原文。
  - `MainEngine.compactTasks()` 列出在跑的委派，Claude 另列 CLI 后台任务。任务编号、用途和结束后动作只写入 focus，不进纪要。`SessionStart(compact)` 追加仍在跑和压缩期间刚结束的命令、已知输出路径。`task_updated` 可能早于带输出路径的 `task_notification`，按 task_id 合并。
  - 压缩状态进入 `compact` 后由宿主看门狗（`engine/runtime/compactionWatchdog.ts`）保护 5 分钟；超时只中断当前回合，保留流水线到统一收尾，暂存消息按失败路径继续投递，避免永久停在「压缩中」。
  - 手动 `/compact [focus]`：空闲时走 `CompactFlow` 两段（`stage: 'check' → 'compact'`，`origin: 'manual'`），清单轮结束后把用户 focus 拼在模型 focus 后；运行中先入 `pendingManualCompacts`，等模型停下和已投递队列处理完，不等后台委派。等待期间若主线程已自动压缩，无 focus 的请求直接出队，有 focus 的保留等待，轮末仍走两段。清单轮失败或被中断时不卡住，释放并投递暂存的 `held` 消息。
  - 额度压缩（见 [额度压缩](../accounts/quota.md)）经 `startDirectCompact` 从 `stage: 'compact'` 开始，跳过清单轮并由 `quotaCompacts` 单独收尾，跳过普通压缩的自动续接和队列投递。
  - 压缩后注入纪要把 `DecisionStore.archivePath(sessionId)` 传给 `renderDecisions`，归档文件存在时末尾附只读归档路径提示；旧归档只读，不再写入，见 [plan/intent-and-decisions](../plan/intent-and-decisions.md)。
- **配置变更重建不补发（`manager.maybeResetRunner`）**：压缩后带回内容由旧进程的 `SessionStart(compact)` hook 送达，CLI 把它作为 `hook_additional_context` 写进会话 jsonl，`--resume` 重建后仍在上下文里（实测 2026-12）；重建时再补发会让【纪要】出现两份，所以不补发。
- **前端状态行与历史回放（`reducer/core.ts` / `live.ts` / `history.ts` / `format.ts` / `ConversationView.tsx`）**：`origin: 'compact-check'`（历史按 `COMPACT_CHECK_PREFIX` 识别）记 `note = 'compact-check'`，渲染成分隔线而不进用户消息气泡；进行中状态行显示「压缩 1/2：整理纪要」，随后的 `/compact` 显示「压缩 2/2：生成摘要」，未经清单的直接压缩仍显示「正在压缩上下文…」。历史里的旧 `idle-check` 轮仍按 `IDLE_CHECK_PREFIX` 渲染为分隔线。清单轮收到主线程边界后标记 `compacted`，即使压缩进度还在，也恢复展示步骤和普通状态行；历史带服务端元数据时也要标记。

## 踩坑
- 模型请求后只续接：同轮更早的边界被误当成已满足。Claude 和 kit 在收到请求时清掉本轮边界标记，只认之后的边界。
- 清单后不发压缩或误超时：CLI 2.1.354 被 PreCompact 拦下仍会发 `compacting → null`。原生压缩和整理轮内的自动压缩都受五分钟保护；无 `compact_result` 的 null 由 `CompressionHost.blocked` 撤销计时并退回 check，明确失败只停计时；成功的 null 早于边界，不可当拦截。超时中断后的迟到边界留到轮末收尾。缺少 null 且换号排空、暂存或交接时也要撤掉计时，保留请求到下一正常轮末。无请求的 check 正常结束直接清除，不发布 done。排查用 `[compact 会话前8位]`，不记重点或命令。
- 压缩流程中或手动压缩排队时，后台任务保留跟踪但不阻止轮末，已有队列和换号排空除外。模型请求压缩后，只有请求之后收到边界且主线程已用工具继续工作，才恢复等待后台任务；只回文字或记录纪要就停时，立即续接，留到续接轮再等。有 awaited 时不重建、不空闲回收。
- 提前收尾后 CLI 可能直接从 limbo 续轮，中间不经过宿主轮末。收到新请求时清除旧的 `settledTurns` 标记，否则新请求被自动压缩满足后会漏发「继续」。
- `settleWaiting` 可能同步触发轮末并启动清单轮，必须等手动压缩登记、落盘、广播全部完成后再调用，否则会重新写回已出队的请求。

## 关键变更
- 为何只对 1h TTL 生效：5 分钟 TTL 的缓存在 50 分钟时早已过期，此时压缩省不了钱；`ttlMs` 由 `usage.cache_creation` 推断，服务重启后顾问为空（lastAt=0）自然不调度，所以定时器不持久化。
- 为何压缩后不续接：这是宿主在用户不在场时发起的，任务本身没有要推进的内容（消息里明确说不要继续推进任务），续接会让模型在无人确认时自行开工；用户回来后的第一条消息自然接着压缩后的摘要。现有 `request` 来源才发续接，`idle` 不发。
- 为何回合安静收尾：看门狗回合与其压缩回合都不是用户意图，不改未读点（`dots.turnFinished`）、不置顶排序（`pins.touch`）、不通知跨机委派方、不起标题；`fetchContext` 照常以刷新面板占用。用户在回合中插话会把标记置为非安静，避免吞掉用户回合的收尾。
