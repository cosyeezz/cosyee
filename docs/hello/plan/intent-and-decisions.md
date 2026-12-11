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
  - web/src/ui/composer/DecisionStrip.tsx
  - web/src/core/decisions.ts
  - web/src/ui/context/PromptCountdownSection.tsx
  - web/src/app/MainApp.tsx
---

## 概要

主会话内置 MCP（`cosyee`）新增 `confirm_intent` / `record_decision` 两个常驻工具，同时为计划卡（`ExitPlanMode`）增加倒计时自动批准；进入计划模式不再确认，直接进入：

- **倒计时设置（`shared/src/protocol.ts` / `workspaces.ts` / `http.ts`）**：`PromptCountdownSettings { intentSeconds, planSeconds }` 默认 60 / 180，允许 10–1800 整数或 0（不倒计时），经 `Bootstrap.promptCountdown` 下发、`GET/POST /api/prompt-countdown` 读写，变更广播 `{ t: 'promptCountdown', value }`。
- **意图确认（`confirm_intent`）**：runner extra 工具调用后生成 `PendingPrompt`（`kind: 'intent'`，仅内存不落 `PromptStore`）并挂起等待；支持 `PromptReply`（`intentConfirm` / `intentCorrect`）、`ClientMsg` `{ t: 'prompt.hold', sessionId, id, hold }` 暂停/恢复倒计时、到点自动 `timeout`、中断/退出/shutdown 自动 `cancelled`。`corrected` 不再自动向 `DecisionStore` 记原话。
- **纪要（`record_decision` / `DecisionStore`）**：落盘于 `<stateDir>/decisions/<sessionId>.md`（每条一行 `- 文本`，原子写，单条 ≤1000 字，每会话上限 200 条；旧 `.json` 只读兼容，过滤被 `replaces` 指到的条目，首次写入写 `.md` 并删 `.json`）；类型精简为 `Decision { text, at }`。工具参数 `text`（批量追加，一行一条，复用 `parseDecisionsMarkdown`，整批校验不过不写）/ `all`（整份替换，空串清空）互斥，返回 `已记录 N 条。接着写回复，不必提及记录。` / `已整理为 N 条。`；REST 仅保留 `GET /api/sessions/:id/decisions`（变更广播 `{ t: 'decisions', sessionId, items }`）；`onCompactHook`（`delegate-compact`）通过 `renderDecisions(items)` 将列表重注入压缩后上下文（标题【纪要】），交接新建会话时通过 `DecisionStore.copy` 复制并按 `renderDecisions(items, 'handoff')` 经 `pendingNote` 注入首轮；压缩前清单（`compactChecklist.ts`）与交接指令（`buildHandoffInstruction`）均会附上当前纪要供模型整理。
- **计划卡倒计时与 EnterPlanMode 直接进入**：`onCanUseTool` 处理 `ExitPlanMode` 且 `planSeconds > 0` 时附带 `seconds / deadline / held`，到点自动走 `runner.reply(id, { kind: 'approve' })` 并触发 `onPlanAutoApproved` + `onMode('auto')`；进入计划模式不再确认，`onCanUseTool` 处理 `EnterPlanMode` 时直接 `allow` 并 `enterPlanMode()`。
- **主提示词与工具登记**：`buildArgs` 中 `intentTools` 默认跟随 `Boolean(opts.delegate)`（runner 与 `manager.appPromptParts` 为 `true`）；`confirm_intent` / `record_decision` 已登记到 `OVERRIDABLE_TOOLS`、`COSYEE_DEFS` 与 `evolve/apply.ts` 的 `ownToolBaseDefs`。
- **前端**：
  - 意图卡、计划卡与压缩卡（`web/src/ui/prompt/PromptPanel.tsx`）：`IntentCard` 标题「我的理解对吗？」，按钮「对，继续」发 `intentConfirm`；纠正不在卡内输入，`MainApp` 在队首是 intent 时把主输入框发出的内容转成 `intentCorrect{text}`（placeholder「纠正理解：直接说哪里不对」）。`CompactCard`（`kind: 'compact'`）标题「缓存已过期，压缩前选一下」，展示估算费用与三按钮（「先整理再压缩」「直接压缩」「新会话执行」），等待中主输入框发送仍走正常 `sendText` 进入 `held`。`Countdown` 按 `deadline` 显示「N 秒后自动确认 / m:ss后自动批准 / 自动整理并压缩」，`held` 时显示「输入中，已暂停」。
  - 暂停倒计时：`Composer` 的 `onEmptyChange` 报输入框是否为空，`PlanCard` 的 `onCardHold` 报选账号 / 操作进行中；`MainApp` 合成 `wantHold`，只在队首卡片或 `wantHold` 变化时发 `prompt.hold`，避免与服务端回推互相覆盖。
  - 纪要横条（`web/src/ui/composer/DecisionStrip.tsx`）：输入框上方只读展示（已移除右侧上下文面板 `DecisionsSection`）；胶囊显示序号 + 第一句（`decisionTitle`，截到首句标点或换行，最多 40 字），点开浮层以 Markdown 展示全文与时间，底部「纠正」按钮通过 `MainApp` 的 `onReply('纪要：' + text, '')` 放进引用并聚焦输入框。
  - 倒计时设置（`web/src/ui/context/PromptCountdownSection.tsx`）：「全局设置」组「确认倒计时」，意图确认 / 计划批准两行秒数，0 表示不倒计时。
