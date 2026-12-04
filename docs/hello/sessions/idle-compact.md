---
paths:
  - server/src/claude/idleCompact.ts
  - server/src/claude/idleCompact.test.ts
  - server/src/claude/manager.ts
  - server/src/claude/compactAdvisor.ts
  - server/src/compactFlow.test.ts
  - shared/src/idleCompact.ts
  - shared/src/idleCompact.test.ts
  - web/src/ui/context/ContextPanel.tsx
  - web/src/ui/flow/ConversationView.tsx
---

# 闲置预压缩

## 概要
- 目的：主会话停下等用户回复超过 1 小时，提示缓存已失效，下一次请求要为整段上下文付无缓存费用。会话空闲到「最后一次模型响应后 50 分钟」时，宿主代发一条系统消息，让模型判断原任务是否还会继续；会继续就整理要点（必要时写文件）并调用 `request_compaction`，否则回复「无需压缩」。
- 设置（全局，`state.json` 的 `idleCompact`）：`{ enabled, minTokens }`，默认开启、50000，阈值范围 10000–1000000。常量与 `sanitizeIdleCompact` 在 `shared/src/idleCompact.ts`；接口 `POST /api/idle-compact`（`server/src/http.ts`）→ `Manager.setIdleCompact`；随 `ContextUsage.idleCompact` 推送；面板行是 `ContextPanel.tsx` 的 `IdleCompactRow`，MainApp 的 `setIdleCompact` 乐观更新。
- 调度（纯逻辑）：`server/src/claude/idleCompact.ts` 的 `IdleCompactWatch`，注入 now / setTimer，便于测试。触发时刻 = `advisor.lastAssistantAt + ttlMs - IDLE_LEAD_MS`（10 分钟），只在 `ttlMs === 1 小时` 时调度。
- 接线（`manager.ts`）：`onRunnerTurnEnd` 步骤 3 常规收尾处 `idleWatch.schedule`；`sendToRunner` 开头对非 `idle-check` 的发送 `idleWatch.cancel`；`fireIdleCheck` 以 `origin: 'idle-check', source: 'system'` 发消息；`idleQuiescent` 做到点校验（runner 空闲、无压缩流水线 / 排空 / 暂存、无待回应提问或计划卡、队列无待发）；到点还要满足已开启、`used >= minTokens`、距上次响应不足一个 TTL、本空闲期未检查过。每个空闲期最多检查一次，有新消息才重置。
- 看门狗回合结束：模型请求了压缩 → `CompactFlow.origin = 'idle'`，仍发 `/compact <focus>`（origin `compact-request`）；压缩完成后不发 `AUTO_CONTINUE_TEXT`。`idleTurns` 按回合精确消费标记。
- 前端：`origin: 'idle-check'` 的轮 `note = 'idle-check'`（`web/src/core/reducer/core.ts`，历史回放按 `IDLE_CHECK_PREFIX` 识别），`ConversationView` 渲染成分隔线「缓存即将过期，已请模型判断是否预先压缩」，不进用户消息导航（MainApp 过滤 `!t.note`）。

## 关键变更
- 为何只对 1h TTL 生效：5 分钟 TTL 的缓存在 50 分钟时早已过期，此时压缩省不了钱；`ttlMs` 由 `usage.cache_creation` 推断，服务重启后顾问为空（lastAt=0）自然不调度，所以定时器不持久化。
- 为何压缩后不续接：这是宿主在用户不在场时发起的，任务本身没有要推进的内容（消息里明确说不要继续推进任务），续接会让模型在无人确认时自行开工；用户回来后的第一条消息自然接着压缩后的摘要。现有 `request` 来源才发续接，`idle` 不发。
- 为何回合安静收尾：看门狗回合与其压缩回合都不是用户意图，不改未读点（`dots.turnFinished`）、不置顶排序（`pins.touch`）、不通知跨机委派方、不起标题；`fetchContext` 照常以刷新面板占用。用户在回合中插话会把标记置为非安静，避免吞掉用户回合的收尾。
