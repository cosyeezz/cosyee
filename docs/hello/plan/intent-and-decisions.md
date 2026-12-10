---
paths:
  - server/src/claude/decisionStore.ts
  - server/src/claude/runner.ts
  - server/src/claude/manager.ts
  - server/src/delegate/mcp.ts
  - server/src/delegate/texts.ts
  - server/src/context.ts
  - server/src/evolve/apply.ts
  - server/src/workspaces.ts
  - server/src/http.ts
  - server/src/server.ts
  - shared/src/protocol.ts
  - web/src/ui/prompt/PromptPanel.tsx
  - web/src/ui/context/DecisionsSection.tsx
  - web/src/ui/context/PromptCountdownSection.tsx
  - web/src/app/MainApp.tsx
---

## 概要

主会话内置 MCP（`cosyee`）新增 `confirm_intent` / `record_decision` 两个常驻工具，同时为计划卡（`ExitPlanMode`）增加倒计时自动批准、为已通过意图确认的本轮 `EnterPlanMode` 增加免弹卡自动进入：

- **倒计时设置（`shared/src/protocol.ts` / `workspaces.ts` / `http.ts`）**：`PromptCountdownSettings { intentSeconds, planSeconds }` 默认 60 / 180，允许 10–1800 整数或 0（不倒计时），经 `Bootstrap.promptCountdown` 下发、`GET/POST /api/prompt-countdown` 读写，变更广播 `{ t: 'promptCountdown', value }`。
- **意图确认（`confirm_intent`）**：runner extra 工具调用后生成 `PendingPrompt`（`kind: 'intent'`，仅内存不落 `PromptStore`）并挂起等待；支持 `PromptReply`（`intentConfirm` / `intentCorrect`）、`ClientMsg` `{ t: 'prompt.hold', sessionId, id, hold }` 暂停/恢复倒计时、到点自动 `timeout`、中断/退出/shutdown 自动 `cancelled`。`corrected` 时自动向 `DecisionStore` 记一条 `source: 'correction'`（截 500 字，理由「意图确认时用户纠正」）。任何 `confirmed` / `timeout` / `corrected` 均置 `intentPassedThisTurn = true`，新用户消息真正进入对话（`send` 非 compact 命令或 `startQueued`）时清零。
- **讨论定稿（`record_decision` / `DecisionStore`）**：落盘于 `<stateDir>/decisions/<sessionId>.json`（原子写，每会话上限 200 条，结论 ≤1000 字，理由 ≤300 字，支持 `replaces` 校验）；REST `GET/POST /api/sessions/:id/decisions`、`PUT/DELETE /api/sessions/:id/decisions/:n`，变更广播 `{ t: 'decisions', sessionId, items }`；`onCompactHook`（`delegate-compact`）通过纯函数 `renderDecisions(items)` 将未被取代的条目重注入压缩后上下文。提示词与工具描述要求「先 record_decision 再写回复」、工具返回 `已记录 #N。接着写回复，不必提及记录。`——否则正文会被其后的工具调用挤进步骤，交付只剩一句「已记录」。
- **计划卡倒计时与 EnterPlanMode 免弹卡**：`onCanUseTool` 处理 `ExitPlanMode` 且 `planSeconds > 0` 时附带 `seconds / deadline / held`，到点自动走 `runner.reply(id, { kind: 'approve' })` 并触发 `onPlanAutoApproved` + `onMode('auto')`；`onCanUseTool` 处理 `EnterPlanMode` 且 `intentPassedThisTurn === true` 时直接 `allow` 并 `enterPlanMode()`。
- **主提示词与工具登记**：`buildArgs` 中 `intentTools` 默认跟随 `Boolean(opts.delegate)`（runner 与 `manager.appPromptParts` 为 `true`）；`confirm_intent` / `record_decision` 已登记到 `OVERRIDABLE_TOOLS`、`COSYEE_DEFS` 与 `evolve/apply.ts` 的 `ownToolBaseDefs`。
- **前端**：
  - 意图卡与计划卡（`web/src/ui/prompt/PromptPanel.tsx`）：`IntentCard` 标题「我的理解对吗？」，按钮「对，继续」发 `intentConfirm`；纠正不在卡内输入，`MainApp` 在队首是 intent 时把主输入框发出的内容转成 `intentCorrect{text}`（placeholder「纠正理解：直接说哪里不对」）。`Countdown` 按 `deadline` 显示「N 秒后自动确认 / m:ss后自动批准」，`held` 时显示「输入中，已暂停」。
  - 暂停倒计时：`Composer` 的 `onEmptyChange` 报输入框是否为空，`PlanCard` 的 `onCardHold` 报选账号 / 操作进行中；`MainApp` 合成 `wantHold`，只在队首卡片或 `wantHold` 变化时发 `prompt.hold`，避免与服务端回推互相覆盖。
  - 讨论定稿面板（`web/src/ui/context/DecisionsSection.tsx`）：右侧上下文面板「本会话」组第一项「讨论定稿」，先 `api.decisions` 拉取，再跟 ws `decisions` 推送；条目显示编号、来源（模型 / 纠正 / 手动）、取代关系，可编辑、删除（`ConfirmActionButton`）、手动添加。
  - 倒计时设置（`web/src/ui/context/PromptCountdownSection.tsx`）：「全局设置」组「确认倒计时」，意图确认 / 计划批准两行秒数，0 表示不倒计时。
