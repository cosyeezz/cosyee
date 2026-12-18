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
  - web/src/ui/prompt/PromptBlock.tsx
  - web/src/ui/prompt/PromptBar.tsx
  - web/src/ui/flow/Steps.tsx
  - web/src/ui/flow/TurnView.tsx
  - web/src/ui/flow/flowContext.ts
  - web/src/ui/flow/DecisionPanel.tsx
  - web/src/ui/flow/SessionDock.tsx
  - web/src/core/decisions.ts
  - server/src/engine/kit/core.ts
  - web/src/app/MainApp.tsx
---

## 概要

流内卡片标题为「意图识别」和「执行计划」，底部操作条保留「意图确认」。点击引用时通过 REVEAL_PROMPT 展开历史轮和目标卡片，下一帧定位并闪烁。

主会话内置 MCP（`cosyee`）新增 `confirm_intent` / `record_decision` 两个常驻工具，同时为计划卡（`ExitPlanMode`）增加倒计时自动批准；进入计划模式不再确认，直接进入：

- **倒计时设置（`shared/src/protocol.ts` / `workspaces.ts` / `http.ts`）**：`PromptCountdownSettings { intentSeconds, planSeconds }` 默认 60 / 180，允许 10–1800 整数或 0（不倒计时），经 `Bootstrap.promptCountdown` 下发、`GET/POST /api/prompt-countdown` 读写，变更广播 `{ t: 'promptCountdown', value }`。设置页已无此项，只在 `PromptBar` 上改。
- **当前卡重新计时（`prompt.retime`）**：`ClientMsg` `{ t: 'prompt.retime', sessionId, id, seconds }` → `manager` 转 `retimePrompt(id, seconds)`（`runner.ts` 与 `engine/kit/core.ts` 同语义）：仅待处理 intent / 非 stale plan，seconds 为 0 或 10–1800 整数；清手动暂停、保留卡内 hold，按新秒数从头计时，0 即停表。到期回调抽成 `intentExpire` / `planExpire`，因为原本 0 秒的卡没有 countdown entry，retime 时要能重建 onExpire。
- **意图确认（`confirm_intent`）**：runner extra 工具调用后生成 `PendingPrompt`（`kind: 'intent'`，仅内存不落 `PromptStore`）并挂起等待；支持 `PromptReply`（`intentConfirm` / `intentCorrect`）、`ClientMsg` `{ t: 'prompt.hold', sessionId, id, hold, manual? }` 暂停/恢复倒计时（`holdPrompt` 将停表原因拆为 `cardHeld` 与 `paused` 两路，任一为真即停表，非 `manual` 的 `hold=false` 不清除手动暂停；停表时 `PendingPrompt` 带 `paused` / `remainingMs` 以跨刷新/多端保持）、到点自动 `timeout`、中断/退出/shutdown 自动 `cancelled`。`corrected` 不再自动向 `DecisionStore` 记原话。
- **纪要解析**：只记决定性信息，一行一条。`parseDecisionsMarkdown` 按最浅缩进分条，子项用分号连接，普通续行用空格连接。独立标题并入下一条，末尾标题丢弃。没有列表时每个非空行一条。
- **纪要（`record_decision` / `DecisionStore`）**：落盘于 `<stateDir>/decisions/<sessionId>.md`（每条一行 `- 文本`，原子写，单条 ≤1000 字，每会话上限 200 条；旧 `.json` 只读兼容，过滤被 `replaces` 指到的条目，首次写入写 `.md` 并删 `.json`）；类型精简为 `Decision { text, at }`，归档版本类型 `DecisionArchiveVersion { version, at, from, to, items }`。工具参数 `text`（批量追加，一行一条，复用 `parseDecisionsMarkdown`，整批校验不过不写）/ `all`（整份替换）互斥，返回 `已记录 N 条。接着写回复，不必提及记录。` / `已整理为 N 条。`；防误删拒绝时 `replaceAll` 返回 `{ ok: false, error }`，cc 的 `Runner.handleRecordDecision` 与 `EngineCore.recordDecision` 调用方按工具错误（`isError: true`）回给模型，不广播。REST 保留 `GET /api/sessions/:id/decisions`（变更广播 `{ t: 'decisions', sessionId, items, archived? }`），新增 `GET /api/sessions/:id/decisions/archive` 返回 `{ archivedCount, versions }`（`Manager.decisionArchiveOf`）。`renderDecisions(items, archivePath?)` 将列表重注入压缩后上下文（标题【纪要】），传了归档路径且归档文件存在时末尾追加「整理前的完整纪要已归档在 <绝对路径>，确认缺信息时可读取。」；调用点有 cc `onCompactHook` / `buildCompactNote`、`agy`/`codex`/`pi` 压缩后的 pending note 与 `pi` 的压缩指令。交接时原会话将仍有效的内容整理进说明第 5 项，原纪要保留（不复制归档），新会话纪要从空白开始，首轮通过 `HANDOFF_DECISIONS_NOTE` 提醒只记新决定；压缩前清单（`compactChecklist.ts`）与交接指令（`buildHandoffInstruction`）均会附上当前纪要供模型整理。
- **纪要归档与防误删**：`DecisionStore.replaceAll` 在旧纪要非空且新列表内容（按顺序的文本）变化时，先把旧列表整份追加到 `<stateDir>/decisions/<sessionId>.archive.md`：一节标题 `## 第 N 版 · <ISO 时间> · <旧条数> → <新条数>`（N 取已有最大版号 + 1），下面是旧纪要全文每行 `- 文本`，版本间空行分隔，原子写。整份替换的拦截：旧非空时新列表为空拒绝；旧 ≥ 8 条且 `新条数 × 4 < 旧条数`（严格少于 1/4，8→2、44→11 允许，8→1、44→10 拒绝）拒绝；拒绝不改原纪要、不归档，错误文案带「删得过多，未替换」和保留提示（请保留用户要求、决定、id、实测结论后重新整理）。追加（`text`）、内容未变、被拒绝的替换都不归档。`archivedCount` = 各归档版本里出现过、但不在当前纪要中的不重复文本条数。`delete(sessionId)` 同时删归档文件；交接新会话不复制归档。
- **计划卡倒计时与 EnterPlanMode 直接进入**：`onCanUseTool` 处理 `ExitPlanMode` 且 `planSeconds > 0` 时附带 `seconds / deadline / held`，到点自动走 `runner.reply(id, { kind: 'approve' })` 并触发 `onPlanAutoApproved`（向 `PlanRecord` / `PlanBrief` 写入 `auto: true` 区分超时自动批准与手动批准）+ `onMode('auto')`；进入计划模式不再确认，`onCanUseTool` 处理 `EnterPlanMode` 时直接 `allow` 并 `enterPlanMode()`。
- **主提示词与工具登记**：`buildArgs` 中 `intentTools` 默认跟随 `Boolean(opts.delegate)`（runner 与 `manager.appPromptParts` 为 `true`）；`confirm_intent` / `record_decision` 已登记到 `OVERRIDABLE_TOOLS`、`COSYEE_DEFS` 与 `evolve/apply.ts` 的 `ownToolBaseDefs`。
- **前端**：
  - 流内审批块（`web/src/ui/prompt/PromptBlock.tsx` + `Steps.tsx` / `TurnView.tsx` / `flowContext.ts`）：`confirm_intent` 与 `ExitPlanMode` 不再在输入框上方弹卡，直接挂在对应 `ToolStep`（`PendingPrompt.toolUseId === step.id`，经 `FlowMetaContext` 传递 `pendingPrompts` 与 `planBrief`）取代原 `PlanBody` 和通用工具行；待处理时用 `.cz-beam` 流光边框标出并强制展开所在轮次，处理后停流光并显示结果徽标（已确认/超时自动确认/已纠正/已批准/超时自动批准/已打回修改/已转新会话执行/重启前未确认）；正文用会话正文字号与 `--text` 不限高，纠正/修改意见在块底引用一次；最后一轮已处理块保持展开，非最后一轮默认折叠，轮次收起时在状态行下方显示一行折叠块头。
  - 操作条与弹窗卡（`web/src/ui/prompt/PromptBar.tsx` / `PromptPanel.tsx`）：`PromptBar` 位于输入框上方，带 2px 顶边进度线、可点定位流内块的倒计时标签、手动暂停/继续按钮（发 `prompt.hold { manual: true }`）、主按钮（「对，继续」/「批准并执行」），计划另有「选择账号 ▾」/「新会话执行」（窄容器 `<600px` 分两行并将「选择账号」收进 `DropdownMenu`「更多」），重启前未确认的 `stale` 计划不显示进度线和暂停；`PromptPanel` 仅渲染 `question` / `compact`；`Composer` 已去掉 `planReview` 流光与光晕。
  - 暂停倒计时：`intent` / `plan` 在输入框打字不再暂停倒计时（`wantPromptAutoHold` 按卡内操作、划词回复框打开或未发送引用暂停，关闭且无引用后恢复，手动暂停独立），`compact` 仍随输入框有字暂停；输入框发送在队首为 `intent` / `plan` 时仍转 `intentCorrect` / `revise`。
  - 纪要活动面板（`web/src/ui/flow/DecisionPanel.tsx` + `SessionDock.tsx`）：不再固定在输入框上方，并入会话流末尾 `SessionDock` 活动区随内容滚动；面板始终默认收起（`live` 固定 `false`），当前活动轮调用 `record_decision` 时只让标题流光、`DecisionIcon` 书写动效并显示「正在记录纪要 … 共 N 条」，不自动展开；标题「已记录 N 条纪要」，有归档时追加「 · 已归档 M 条」（`core/decisions` 拉纪要时并行拉归档计数，WS `decisions` 带 `archived` 更新，`pendingArchived` 暂存未加载会话的计数避免影响 `hasDecisions`）。列表按顺序显示 `#序号`、第一句（`decisionTitle`，截到首句标点或换行）与时间，点击在行内展开全文 Markdown，底部「纠正」按钮通过 `MainApp` 的 `onReply('纪要：' + text, '')` 放进引用并聚焦输入框；M > 0 时列表底部另有「查看归档 ▸」，点击请求 `api.decisionArchive(sessionId)` 只读按版本列出已不在当前纪要中的条目（无纠正按钮、不回写纪要），会话切换 / 卸载时作废在途请求并复位展开状态。
  - 倒计时时长（`PromptBar` 的 `.cz-prompt-bar__span` 下拉，stale 卡不显示）：预设 不自动 / 30 秒 / 1、2、3、5、10 分钟，当前值不在预设里时补一项；选中后 `MainApp.onPromptRetime` 先 `api.setPromptCountdown` 存全局（intent→`intentSeconds`，plan→`planSeconds`），成功再发 `prompt.retime` 让当前卡生效。原设置页「确认倒计时」（`PromptCountdownSection`）已删除。
