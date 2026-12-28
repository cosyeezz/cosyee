---
paths:
  - server/src/claude/idleCompact.ts
  - server/src/claude/idleCompact.test.ts
  - server/src/claude/compactChecklist.ts
  - server/src/claude/compactCost.ts
  - server/src/claude/manager.ts
  - server/src/claude/runner.ts
  - server/src/claude/compactAdvisor.ts
  - server/src/claude/compressionHost.ts
  - server/src/engine/kit/core.ts
  - web/src/core/reducer/live.ts
  - web/src/core/reducer/history.ts
  - web/src/ui/flow/format.ts
  - server/src/claude/compressionHost.test.ts
  - web/src/ui/flow/CompressionStatus.tsx
  - server/src/compactFlow.test.ts
  - server/src/compactChecklistCost.test.ts
  - shared/src/idleCompact.ts
  - shared/src/idleCompact.test.ts
  - web/src/ui/context/ContextPanel.tsx
  - web/src/ui/flow/ConversationView.tsx
  - web/src/ui/prompt/PromptPanel.tsx
  - web/src/dev/compact-card.tsx
---

# 闲置预压缩

## 概要
- 主会话压缩由 CompressionHost 按会话管理。四种引擎经 CompressionPort 上报用量、请求、取消和压缩边界。Manager 负责消息暂存、空闲检查及实际投递，内置委派子代理另走自己的压缩机制。
- 手动、工具、阈值、发送前和闲置入口共用清单和收尾。CC 保留 PreCompact，codex 在安全轮末触发，agy 还可在工具间隙主动暂停，pi 由原生决定自动压缩。未知缓存 TTL 不猜测过期时间，仍支持 resetPending。仅确认压缩边界后才允许模型请求自动续跑。
- AGY 主动暂停的 threshold 流程单独标记 pausedTask：只回收尚未交给驱动的排队消息，不重播已提交的追加。等压缩边界和成功轮末都确认后优先投递暂存消息，否则发一次继续。用户停止（含等待暂停确认时）、压缩超时或失败不续跑，追加以 held/paused 保留，只能撤回编辑；重连、冷启动或重启恢复都不得自动投递。压缩后投递抛错时保留未发送的部分。自然结束的 threshold 不发继续。AGY 若在同一 prompt 内已恢复工作，收到 resumed_in_turn 边界就停止五分钟压缩计时、结算成功并恢复通知投递，不发额外继续，不等业务轮末。此前的压缩已结算，不挡住同轮恢复后新用量再次触发的主动暂停或自然轮末压缩。
- 整理轮被 CLI 抢先压缩时，主线程边界立即结束流程，按序放行暂存消息，模型继续当前轮；有待重建的配置留到下次空闲。`/compact` 轮有排队消息时在 result、派发下一条之前收尾；没有排队消息仍在轮末先重建再投递。关闭时保留磁盘队列，排空、暂存或交接转为 `held/restart`，额度压缩独立收尾。
- 模型请求被同轮自动压缩满足后，最后一次边界之后主线程用过工具就不再补发「继续」；只有文字或纪要操作仍续接。整理轮抢先完成则不补发；之后的新请求另算。抢先压缩的摘要不含尚未发出的 focus，纪要不受影响。
- WS queue 快照附 compression，含触发来源、阶段、可用的用量或错误。会话重连随队列恢复，已有历史压缩分隔线时省略重复的完成提示。调试页 ?dev=compression。
- 目的：主会话停下等用户回复超过 1 小时，提示缓存已失效，下一次请求要为整段上下文付无缓存费用。会话空闲到「最后一次模型响应后 50 分钟」时，宿主代发一条系统消息，让模型判断原任务是否还会继续；会继续就整理要点（必要时写文件）并调用 `request_compaction`，否则回复「无需压缩」。
- 设置（全局，`state.json` 的 `idleCompact`）：`{ enabled, minTokens }`，默认开启、50000，阈值范围 10000–1000000。常量与 `sanitizeIdleCompact` 在 `shared/src/idleCompact.ts`；接口 `POST /api/idle-compact`（`server/src/http.ts`）→ `Manager.setIdleCompact`；随 `ContextUsage.idleCompact` 推送；面板行是 `ContextPanel.tsx` 的 `IdleCompactRow`，MainApp 的 `setIdleCompact` 乐观更新。
- 调度（纯逻辑）：`server/src/claude/idleCompact.ts` 的 `IdleCompactWatch`，注入 now / setTimer，便于测试，活动计时在调度面板只读登记。触发时刻 = `advisor.lastAssistantAt + ttlMs - IDLE_LEAD_MS`（10 分钟），只在 `ttlMs === 1 小时` 时调度。
- 接线（`manager.ts`）：`onRunnerTurnEnd` 步骤 3 常规收尾处 `idleWatch.schedule`；`sendToRunner` 开头对非 `idle-check` 的发送 `idleWatch.cancel`；`fireIdleCheck` 以 `origin: 'idle-check', source: 'system'` 发消息；`idleQuiescent` 做到点校验（runner 空闲、无压缩流水线 / 排空 / 暂存、无待回应提问或计划卡、队列无待发）；到点还要满足已开启、`used >= minTokens`、距上次响应不足一个 TTL、本空闲期未检查过。每个空闲期最多检查一次，有新消息才重置。
- 看门狗回合结束：模型请求了压缩 → `CompactFlow.origin = 'idle'`，仍发 `/compact <focus>`（origin `compact-request`）；压缩完成后不发 `AUTO_CONTINUE_TEXT`。`idleTurns` 按回合精确消费标记。
- 前端：`origin: 'idle-check'` 的轮 `note = 'idle-check'`（`web/src/core/reducer/core.ts`，历史回放按 `IDLE_CHECK_PREFIX` 识别），`ConversationView` 渲染成分隔线「缓存即将过期，已请模型判断是否预先压缩」，不进用户消息导航（MainApp 过滤 `!t.note`）。

- **统一压缩前清单（`compactChecklist.ts` / `runner.ts` / `manager.ts`）**：
  - `precompactChecklist(items, tasks)` 生成【压缩前清单】（先整理纪要再用 `record_decision(all=…)` 写回，再调 `request_compaction` 写 focus；整理规则：保留用户的要求和选择、否决的方案及理由、拿到的 id、实测结论、仍未解决的问题；删除进度类（某步完成、某任务在跑）、已结束任务的中间状态、被后来决定取代的旧条目（合并为最新一条）；一条只讲一件事，脱离对话也能看懂；提示旧版本会自动归档，有改动就写回、没有就跳过），`cleanCompactFocus` 在拼 `/compact <focus>` 前把 `\s+` 折成单空格。
  - `MainEngine.compactTasks()` 列出在跑的委派，Claude 另列 CLI 后台任务。任务编号、用途和结束后动作只写入 focus，不进纪要。`SessionStart(compact)` 追加仍在跑和压缩期间刚结束的命令、已知输出路径。`task_updated` 可能早于带输出路径的 `task_notification`，按 task_id 合并。
  - `Runner` 按压缩周期（上次 `compact_boundary` 之后）用 `checklistIssued` 保证清单最多下发一次（`compact_boundary` 和中断重置）：首次调 `request_compaction` 返回清单 +「完成后以一行状态结束本轮」，再调返回短文案且以最后一次 focus 为准。
  - `PreCompact(auto)` hook（`PRECOMPACT_HOOK_ID`，仅主会话注册）：首次到达自动压缩线时返回 `{ decision: 'block', reason: 'host will compact after checklist' }`，清单 pending note 每周期只追加一次；若 CLI 重试时用量没有前进则立即放行，避免 hook 无限重试；到放行线后也放行 `{}`。`compact_boundary` 清标记并移除未送达的这条 note。
  - 压缩状态进入 `compact` 后由宿主启动 5 分钟看门狗；超时只中断当前回合，保留流水线到统一收尾，暂存消息按失败路径继续投递，避免永久停在「压缩中」。
  - 手动 `/compact [focus]`：空闲时走 `CompactFlow` 两段（`stage: 'check' → 'compact'`，`origin: 'manual'`），清单轮结束后把用户 focus 拼在模型 focus 后；运行中先入 `pendingManualCompacts`，等模型停下和已投递队列处理完，不等后台命令或委派。等待期间若主线程已自动压缩，无 focus 的请求直接出队，有 focus 的保留等待，轮末仍走两段。清单轮失败或被中断时不卡住，释放并投递暂存的 `held` 消息。
  - `idleCheckText` 去掉自带整理说明，统一交给清单；看门狗回合仍走 `origin: 'idle'`（不续接）。
  - 压缩后注入纪要（cc `buildCompactNote`、agy/codex/pi 压缩后 pending note、pi `instructions`）把 `DecisionStore.archivePath(sessionId)` 传给 `renderDecisions`，归档文件存在时末尾附「整理前的完整纪要已归档在 <绝对路径>，确认缺信息时可读取。」；归档文件格式与防误删规则见 plan/intent-and-decisions。
- **发送前压缩卡（`compactCost.ts` / `manager.ts` / `PromptPanel.tsx`）**：
  - 卡片的直接压缩和[额度压缩](../accounts/quota.md)共用 `startDirectCompact`，从 `stage: 'compact'` 开始。额度压缩由 `quotaCompacts` 单独处理回合结束，跳过普通压缩的自动续接和队列投递。
  - 额度借号压缩和发送前「直接压缩」都经 `startDirectCompact` 跳过清单轮，那一次不会整理 / 归档纪要，下次正常压缩再整理。
  - `presend` 拆分：`resetPending` 且缓存未过期 → 直接走「清单轮 → 压缩轮」；缓存已过期 → 仅内存创建 `PendingPrompt(kind: 'compact')`（不落 `PromptStore`，服务重启不恢复，但暂存消息在 `QueueStore` 中以 `heldReason: 'compact'` 落盘保留）。
  - 倒计时复用 `promptCountdown.intentSeconds`，到点默认执行 `check`（「先整理再压缩」）；卡片等待中用户再发消息进入 `held` 按序处理，输入时通过 `prompt.hold` 暂停倒计时。
  - 三个选项：「先整理再压缩」（`check`）、「直接压缩」（`direct`）、「新会话执行」（`handoff`，无多账号能力时隐藏；把 `held` 原文追加到交接指令末尾，交接启动成功后才移除 `held`，失败则报错并恢复直接发送）。
  - 费用估算（`estimateCompactCosts` / `pickSubscriptionUsdPer100`）：订阅账号优先用账本当前窗口 `usdPer100`（session 优先于 weekly）折算百分比，取不到时显示美元并标「按 API 价折算」；API 显示美元；kiro 和未知第三方模型显示「—」。预览页 `/?dev=compact-card`。
- **配置变更重建不补发（`manager.maybeResetRunner`）**：压缩后带回内容由旧进程的 `SessionStart(compact)` hook 送达，CLI 把它作为 `hook_additional_context` 写进会话 jsonl，`--resume` 重建后仍在上下文里（实测 2026-12）；重建时再经 `queueInitNote` 补发会让【纪要】出现两份，所以不补发。
- **前端状态行与历史回放（`reducer/core.ts` / `live.ts` / `history.ts` / `format.ts` / `ConversationView.tsx`）**：`origin: 'compact-check'`（历史按 `COMPACT_CHECK_PREFIX` 识别）记 `note = 'compact-check'`，渲染成分隔线而不进用户消息气泡；进行中状态行显示「压缩 1/2：整理纪要」，随后的 `/compact` 显示「压缩 2/2：生成摘要」，未经清单的直接压缩仍显示「正在压缩上下文…」。清单轮收到主线程边界后标记 `compacted`，即使压缩进度还在，也恢复展示步骤和普通状态行；历史带服务端元数据时也要标记。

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
