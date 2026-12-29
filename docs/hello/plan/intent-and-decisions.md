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

主会话内置 MCP（`cosyee`）新增 `confirm_intent` / `record_decision` 两个常驻工具，同时为计划卡（`ExitPlanMode`）增加倒计时自动批准；进入计划模式不再确认，直接进入：

- **倒计时设置（`shared/src/protocol.ts` / `workspaces.ts` / `http.ts`）**：`PromptCountdownSettings { intentSeconds, planSeconds }` 默认 60 / 180，允许 10–1800 整数或 0（不倒计时），经 `Bootstrap.promptCountdown` 下发、`GET/POST /api/prompt-countdown` 读写，变更广播 `{ t: 'promptCountdown', value }`。设置页已无此项，只在 `PromptBar` 上改。
- **当前卡重新计时（`prompt.retime`）**：`ClientMsg` `{ t: 'prompt.retime', sessionId, id, seconds }` → `manager` 转 `retimePrompt(id, seconds)`（`engine/host/mainEngine.ts`）：仅待处理 intent / 非 stale plan，seconds 为 0 或 10–1800 整数；清手动暂停、保留卡内 hold，按新秒数从头计时，0 即停表。到期回调抽成 `intentExpire` / `planExpire`，因为原本 0 秒的卡没有 countdown entry，retime 时要能重建 onExpire。
- **意图确认（`confirm_intent`）**：runner extra 工具调用后生成 `PendingPrompt`（`kind: 'intent'`，仅内存不落 `PromptStore`）并挂起等待；支持 `PromptReply`（`intentConfirm` / `intentCorrect`）、`ClientMsg` `{ t: 'prompt.hold', sessionId, id, hold, manual? }` 暂停/恢复倒计时（`holdPrompt` 将停表原因拆为 `cardHeld` 与 `paused` 两路，任一为真即停表，非 `manual` 的 `hold=false` 不清除手动暂停；停表时 `PendingPrompt` 带 `paused` / `remainingMs` 以跨刷新/多端保持）、到点自动 `timeout`、中断/退出/shutdown 自动 `cancelled`。`corrected` 不再自动向 `DecisionStore` 记原话。
- **纪要追加与历史解析**：追加逐个非空行保存，不用历史标题解析器筛选输入。`notes/markdown.ts` 用 `+ <!--cosyee:fact:v1:长度--> ` 标识标题形事实（如冒号结尾）和必要的旧格式边界，按 UTF-16 长度校验，只拆一层，忽略纯空白帧。只解文件开头或空行隔开的独立段头 `<!--cosyee:append:v2-->` 后紧随的一帧，整理仅在已读条目仍是当前条目的逐条精确前缀时合并并发追加；续行或子项改写已读条目报冲突。保留段头前的空行条件与尾部字节，写前复核新核心、分界和新增条目逐条一致；历史同形续行与 `+ **追加** ` 仍按旧规则读取，整理时字面行用普通列表前缀隔离。普通追加中任意位置的 `#数字` 都作字面工单，前置反斜杠由 n 个变成 2n+1 个；整理候选保留转义，真实编号只经 `refs` 提交。`parseDecisionsMarkdown` 按最浅缩进分条，子项用分号连接，普通续行用空格连接。独立标题并入下一条，末尾标题丢弃。没有列表时每个非空行一条。
- **位置与迁移**：`DecisionStore.notes`（`NotesStore`）把正文 `notes.md` 和详情 `<编号>.md` 放在 `<项目>/.cosyee/notes/<sessionId>/`。Git 工作树取主仓库；未知、网络路径、项目不可写或目录链接退到 `<stateDir>/notes/<sessionId>/`。`notes-index/<sessionId>.json` 记实际位置和上次提醒字数，重启后冷读不依赖进程。旧 `<stateDir>/decisions/` 的 `.md`、`.json` 只读带入，不再写归档。软删除、恢复和清理幽灵会话不删纪要；永久删除时在丢弃 cwd 前清理目录、索引、旧文件及归档。
- **主会话仅追加**：`notes/prompts.ts` 的 `RECORD_NOTE_TOOL` 是唯一声明，MCP 的 `RECORD_DECISION_TOOL` 只补加载元数据。`appTools` 分发时复核授权并拒绝子代理；Manager 的 `DecisionHost` 和仅有 `DecisionStore` 的宿主都只接受 `record_decision(text)`，拒绝 `all`（包括混传），不提示改文件。保存且回读核实后只回「已记录，继续」，不按字数提醒、不代表已整理。决定改变也追加，写明取代了什么。已有详情行尾 `#3` 对应 `3.md`。显式分支只复制已核实的发布版本，未知来源不能视为空目录；跨机只能导入不依赖编号详情的独立正文，不能继承本机发布凭据。快照固定的详情有有效凭据但身份或版本漂移时提交返回 `conflict`，缺凭据仍为 `restricted`。跨机见 [会话间消息](../collab/session-send.md)。
- **能力和接手**：默认目录也复用 `RECORD_NOTE_TOOL`。资源解析以能力偏好和登记过滤后的清单为准；禁用时不提供工具、推荐或私有位置。新宿主启动末段和压缩后共用 `notesLocation`，只在接手时读完核心原件，按最新明确决定和核实状态继续，不重复委派。应有记录缺失时说明缺口，暂停依赖它的操作，不跨任务寻找。同步落盘后回读异常与写入结果未知分别提示，先核对原件，不重复追加。
- **读与刷新**：`GET /api/sessions/:id/decisions` 返回列表，`/decisions/archive` 只读旧归档；`archivedCount` 是归档有而当前没有的去重文本数。`/notes/:n` 只收 1–9 位、无前导零的正整数，返回 `{ text }`，缺文件为 `null`。追加后广播 `{ t: 'decisions', sessionId, items, archived }`；新链路轮末给订阅者刷新，涵盖直接编辑。`SessionDock` 按会话稳定传入 `loadDetail`，点编号才取详情。
- **计划卡倒计时与 EnterPlanMode 直接进入**：`onCanUseTool` 处理 `ExitPlanMode` 且 `planSeconds > 0` 时附带 `seconds / deadline / held`，到点自动走 `runner.reply(id, { kind: 'approve' })` 并触发 `onPlanAutoApproved`（向 `PlanRecord` / `PlanBrief` 写入 `auto: true` 区分超时自动批准与手动批准）+ `onMode('auto')`；进入计划模式不再确认，`onCanUseTool` 处理 `EnterPlanMode` 时直接 `allow` 并 `enterPlanMode()`。
- **主提示词与工具登记**：`buildArgs` 中 `intentTools` 默认跟随 `Boolean(opts.delegate)`（runner 与 `manager.appPromptParts` 为 `true`）；`confirm_intent` / `record_decision` 已登记到 `OVERRIDABLE_TOOLS`、`COSYEE_DEFS` 与 `evolve/apply.ts` 的 `ownToolBaseDefs`。
- **前端**：
  - 流内审批块（`web/src/ui/prompt/PromptBlock.tsx` + `Steps.tsx` / `TurnView.tsx` / `flowContext.ts`）：`confirm_intent` 与 `ExitPlanMode` 不再在输入框上方弹卡，直接挂在对应 `ToolStep`（`PendingPrompt.toolUseId === step.id`，经 `FlowMetaContext` 传递 `pendingPrompts` 与 `planBrief`）取代原 `PlanBody` 和通用工具行；待处理时用 `.cz-beam` 流光边框标出并强制展开所在轮次，处理后停流光并显示结果徽标（已确认/超时自动确认/已纠正/已批准/超时自动批准/已打回修改/已转新会话执行/重启前未确认）；正文用会话正文字号与 `--text` 不限高，纠正/修改意见在块底引用一次；最后一轮已处理块保持展开，非最后一轮默认折叠，轮次收起时在状态行下方显示一行折叠块头。
  - 操作条与弹窗卡（`web/src/ui/prompt/PromptBar.tsx` / `PromptPanel.tsx`）：`PromptBar` 位于输入框上方，带 2px 顶边进度线、可点定位流内块的倒计时标签、手动暂停/继续按钮（发 `prompt.hold { manual: true }`）、主按钮（「对，继续」/「批准并执行」），计划另有「选择账号 ▾」/「新会话执行」（窄容器 `<600px` 分两行并将「选择账号」收进 `DropdownMenu`「更多」），重启前未确认的 `stale` 计划不显示进度线和暂停；`PromptPanel` 仅渲染 `question` / `compact`；`Composer` 已去掉 `planReview` 流光与光晕。
  - 暂停倒计时：`intent` / `plan` 在输入框打字不再暂停倒计时（`wantPromptAutoHold` 按卡内操作、划词回复框打开或未发送引用暂停，关闭且无引用后恢复，手动暂停独立），`compact` 仍随输入框有字暂停；输入框发送在队首为 `intent` / `plan` 时仍转 `intentCorrect` / `revise`。
  - 纪要活动面板（`web/src/ui/flow/DecisionPanel.tsx` + `SessionDock.tsx`）：不再固定在输入框上方，并入会话流末尾 `SessionDock` 活动区随内容滚动；面板始终默认收起（`live` 固定 `false`），当前活动轮调用 `record_decision` 时只让标题流光、`DecisionIcon` 书写动效并显示「正在记录纪要 … 共 N 条」，不自动展开；标题「已记录 N 条纪要」，有归档时追加「 · 已归档 M 条」（`core/decisions` 拉纪要时并行拉归档计数，WS `decisions` 带 `archived` 更新，`pendingArchived` 暂存未加载会话的计数避免影响 `hasDecisions`）。列表按顺序显示 `#序号`、第一句（`decisionTitle`，截到首句标点或换行）与时间，点击在行内展开全文 Markdown，底部「纠正」按钮通过 `MainApp` 的 `onReply('纪要：' + text, '')` 放进引用并聚焦输入框；M > 0 时列表底部另有「查看归档 ▸」，点击请求 `api.decisionArchive(sessionId)` 只读按版本列出已不在当前纪要中的条目（无纠正按钮、不回写纪要），会话切换 / 卸载时作废在途请求并复位展开状态。
  - 倒计时时长（`PromptBar` 的 `.cz-prompt-bar__span` 下拉，stale 卡不显示）：预设 不自动 / 30 秒 / 1、2、3、5、10 分钟，当前值不在预设里时补一项；选中后 `MainApp.onPromptRetime` 先 `api.setPromptCountdown` 存全局（intent→`intentSeconds`，plan→`planSeconds`），成功再发 `prompt.retime` 让当前卡生效。原设置页「确认倒计时」（`PromptCountdownSection`）已删除。
