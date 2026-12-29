---
paths:
  - server/src/claude/decisionStore.ts
  - server/src/notes/
  - server/src/engine/host/decisions.ts
  - server/src/engine/host/appResources.ts
  - server/src/engine/host/appTools.ts
  - server/src/engine/host/mainEngine.ts
  - server/src/engine/adapters/claude/session.ts
  - web/src/core/api.ts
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
  - web/src/ui/prompt/PromptBlock.tsx
  - web/src/ui/prompt/PromptBar.tsx
  - web/src/ui/flow/Steps.tsx
  - web/src/ui/flow/TurnView.tsx
  - web/src/ui/flow/flowContext.ts
  - web/src/ui/flow/DecisionPanel.tsx
  - web/src/ui/flow/SessionDock.tsx
  - web/src/core/decisions.ts
  - server/src/engine/runtime/session.ts
  - web/src/app/MainApp.tsx
---

## 概要

流内卡片标题为「意图识别」和「执行计划」，底部操作条保留「意图确认」。点击引用时通过 REVEAL_PROMPT 展开历史轮和目标卡片，下一帧定位并闪烁。

主会话内置 MCP（`cosyee`）提供 `confirm_intent` / `record_decision` 两个常驻工具。意图确认仍支持倒计时；计划模式和计划审批卡已退场。

- **倒计时设置（`shared/src/protocol.ts` / `workspaces.ts` / `http.ts`）**：`PromptCountdownSettings { intentSeconds, planSeconds }` 默认 60 / 180，允许 10–1800 整数或 0（不倒计时），经 `Bootstrap.promptCountdown` 下发、`GET/POST /api/prompt-countdown` 读写，变更广播 `{ t: 'promptCountdown', value }`。`planSeconds` 仅为兼容保留，管理器向主引擎传入 0；`PromptBar` 只改 `intentSeconds`。
- **当前卡重新计时（`prompt.retime`）**：仅待处理且未在答复中的 `intent` 可重设。`engine/consumers/cards.ts` 接受 0 或 10–1800 的整数秒，清除手动暂停、保留自动暂停状态，按新时长重新计时，0 即停表。
- **意图确认（`confirm_intent`）**：runner extra 工具调用后生成 `PendingPrompt`（`kind: 'intent'`，仅内存不落 `PromptStore`）并挂起等待；支持 `PromptReply`（`intentConfirm` / `intentCorrect`）、`ClientMsg` `{ t: 'prompt.hold', sessionId, id, hold, manual? }` 暂停/恢复倒计时（`holdPrompt` 将停表原因拆为 `cardHeld` 与 `paused` 两路，任一为真即停表，非 `manual` 的 `hold=false` 不清除手动暂停；停表时 `PendingPrompt` 带 `paused` / `remainingMs` 以跨刷新/多端保持）、到点自动 `timeout`、中断/退出/shutdown 自动 `cancelled`。`corrected` 不再自动向 `DecisionStore` 记原话。
- **纪要解析**：只记决定性信息，一行一条。`parseDecisionsMarkdown` 按最浅缩进分条，子项用分号连接，普通续行用空格连接。独立标题并入下一条，末尾标题丢弃。没有列表时每个非空行一条。
- **位置与迁移**：`DecisionStore.notes`（`NotesStore`）把正文 `notes.md` 和详情 `<编号>.md` 放在 `<项目>/.cosyee/notes/<sessionId>/`。Git 工作树取主仓库；未知、网络路径、项目不可写或目录链接退到 `<stateDir>/notes/<sessionId>/`。`notes-index/<sessionId>.json` 记实际位置和上次提醒字数，重启后冷读不依赖进程。旧 `<stateDir>/decisions/` 的 `.md`、`.json` 只读带入，不再写归档。软删除、恢复和清理幽灵会话不删纪要；永久删除时在丢弃 cwd 前清理目录、索引、旧文件及归档。
- **追加与整理**：主会话用 `notesPrompt(dir)` 和 `RECORD_NOTE_TOOL`，子代理不放。Manager 持有 `DecisionHost`。`record_decision(text)` 只追加，返回「已记录，继续」；传 `all` 报错并指向实际文件。按非空白字数超过 2,000 提醒，以后每增 500 再提醒。整理直接编辑文件，行尾 `#3` 对应 `3.md`。不限制条数、字数，也不拦截清空或大幅缩短。分支和本机交接复制整个纪要目录，不共享后续修改；跨机见 [会话间消息](../collab/session-send.md)。
- **读与刷新**：`GET /api/sessions/:id/decisions` 返回列表，`/decisions/archive` 只读旧归档；`archivedCount` 是归档有而当前没有的去重文本数。`/notes/:n` 只收 1–9 位、无前导零的正整数，返回 `{ text }`，缺文件为 `null`。追加后广播 `{ t: 'decisions', sessionId, items, archived }`；新链路轮末给订阅者刷新，涵盖直接编辑。`SessionDock` 按会话稳定传入 `loadDetail`，点编号才取详情。
- **旧计划请求**：`engine/consumers/cards.ts` 不再为 `plan` 注册倒计时，不接受暂停、改时长或审批答复。`engine/host/mainEngine.ts` 不再接入自动批准回调，不会因到期批准计划或切回 `auto`。尚未处理的旧计划仍会阻止继续发送，不能把网页隐藏卡片当作已批准。
- **主提示词与工具登记**：`buildArgs` 中 `intentTools` 默认跟随 `Boolean(opts.delegate)`（runner 与 `manager.appPromptParts` 为 `true`）；`confirm_intent` / `record_decision` 已登记到 `OVERRIDABLE_TOOLS`、`COSYEE_DEFS` 与 `evolve/apply.ts` 的 `ownToolBaseDefs`。
- **前端**：
  - 网页流内块（`web/src/ui/prompt/PromptBlock.tsx`、`Steps.tsx`、`TurnView.tsx`）：`confirm_intent` 仍可处理；旧 `ExitPlanMode` 只读展示计划正文、路径和已有结果，无结果时显示历史或过期状态，不生成可审批入口。
  - `MainApp` 先过滤 `plan` 再取队首，`PromptBar` 只处理意图，`PromptPanel` 保留 `question` / `compact`。旧计划无批准、换号批准、新会话执行、修改或倒计时入口。`web/src/core/promptReply.ts` 在生成请求号前拦截 `approve` / `revise`，包括迟到回调，不发送、不加入重连队列；与管家交付卡的 `/api/hub/action` 无关。
  - `intent` 仅在有未发送引用或划词回复框打开时自动暂停（`hasQuotes || selectionReplyOpen`），手动暂停独立，`compact` 随输入暂停。队首 `intent` 时输入转 `intentCorrect`，不再将普通发送转为旧计划 `revise`。
  - 纪要活动面板（`web/src/ui/flow/DecisionPanel.tsx` + `SessionDock.tsx`）：不再固定在输入框上方，并入会话流末尾 `SessionDock` 活动区随内容滚动；面板始终默认收起（`live` 固定 `false`），当前活动轮调用 `record_decision` 时只让标题流光、`DecisionIcon` 书写动效并显示「正在记录纪要 … 共 N 条」，不自动展开；标题「已记录 N 条纪要」，有归档时追加「 · 已归档 M 条」（`core/decisions` 拉纪要时并行拉归档计数，WS `decisions` 带 `archived` 更新，`pendingArchived` 暂存未加载会话的计数避免影响 `hasDecisions`）。列表按顺序显示 `#序号`、第一句（`decisionTitle`，截到首句标点或换行）与时间，点击在行内展开全文 Markdown，底部「纠正」按钮通过 `MainApp` 的 `onReply('纪要：' + text, '')` 放进引用并聚焦输入框；M > 0 时列表底部另有「查看归档 ▸」，点击请求 `api.decisionArchive(sessionId)` 只读按版本列出已不在当前纪要中的条目（无纠正按钮、不回写纪要），会话切换 / 卸载时作废在途请求并复位展开状态。
  - `PromptBar` 的意图倒计时下拉通过 `MainApp.onPromptRetime` 先保存 `intentSeconds`，成功再发 `prompt.retime`。网页不再对旧计划发暂停或改时长请求。
