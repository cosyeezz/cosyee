---
paths:
  - server/src/claude/handoff.ts
  - server/src/claude/manager.ts
  - server/src/collab/sessionMsg.ts
  - server/src/http.ts
  - server/src/server.ts
  - server/src/workspaces.ts
  - shared/src/protocol.ts
  - shared/src/peerHeader.ts
  - web/src/app/useSessionAccount.tsx
  - web/src/ui/header/HandoffDialog.tsx
  - web/src/ui/header/handoffDefaults.ts
  - web/src/ui/header/modelPick.ts
  - web/src/ui/header/SessionHeader.tsx
  - web/src/ui/flow/StopNotice.tsx
  - web/src/ui/flow/ConversationView.tsx
  - web/src/dev/shell.tsx
  - web/src/dev/flow.tsx
---

## 概要

「整理后交给新会话」：原会话先用「整理用」的账号 / 模型把未完成的工作写成交接说明，再用 `session_send`（不传 `session_id`）新建会话，新会话首轮就用「新会话用」的账号 / 模型继续。

- **入口**：标题下方操作行的「交给新会话」按钮（`SessionHeader` 的 `onHandoff`，在工作目录与终端按钮之后）；停止提示条的「交给新会话…」按钮（`StopNotice` 的 `onHandoff`）。都打开 `HandoffDialog`。
- **交接框** `web/src/ui/header/HandoffDialog.tsx`：两组「整理用 / 新会话用」，每组有账号（带剩余额度，低于 5% 出警告）、模型、思考程度下拉；模型列表按账号取（`onNeedModels` → `loadModels`），下拉选项共用 `modelPick.ts`。会话执行中主按钮置灰并提示「会话正在执行，停下后再交接」；提交失败错误显示在框内、不关框。按钮 [取消][交给新会话]。
- **默认值** `handoffDefaults.ts`：有原账号（会话交接前的账号）的记忆就用记忆；没有时整理 = 原账号 + 会话当前模型 / 思考程度，新会话 = 原账号 + 该账号默认模型（`defaultModelConfig`：`accountConfigs[账号]` → `defaults` → 首项）。记忆里的账号停用 / 未登录时落回原账号。
- **记忆**：服务端 `state.handoffPrefs[原账号] = {organize, target}`（`workspaces.ts` 的 `sanitizeHandoffPrefs` 丢弃已删账号；`StateStore.setHandoffPref`）。手动交接成功后经 `Manager.onHandoffStarted` 写入；到点自动交接不写。`GET /api/handoff-prefs` 返回整张表，前端取当前账号那一条。
- **接线** `useSessionAccount.tsx`：`onHandoff`（当前会话）、`handoffDialog`（框节点，`MainApp` 渲染）、`stopHandoff`（给 `ConversationView` → `StopNotice`：`onOpen / onResetAction / summary`）。打开框时 `accountsQuota({refresh})` 并读 `handoffPrefs`，读到后才渲染框（框内默认值只在打开时算一次）。提交调 `api.handoffSession(id, {organize, target})`。
- **服务端流程** `Manager.handoffSession`（`POST /api/sessions/:id/handoff`，202）：先校验（会话不存在 404、执行中或正在切换账号 409、两组账号 / 模型不可用 400）→ 有 waiting 的 stop 先 `retryCancel`（原请求不再自动重试）→ 原会话切到整理账号 + 模型（同账号只 `applyModelToSession`，不同账号 `switchSessionAccount` 不带 run）→ `pendingHandoffs[原会话] = target`（有效期 `HANDOFF_PENDING_TTL_MS` 30 分钟）→ `sendInternal` 注入 `HANDOFF_INSTRUCTION`（`source:'system'`）→ 清 stop → 记设置。
- **新会话套用**：原会话调 `session_send` 不带 `session_id` 也不带 `machine` 时，`SessionMessenger.send` 调 `Manager.takePendingHandoff` 取出 target 放进 `session.msg` 的 `handoff` 字段；接收方只信本机发来的 `handoff`（跨机消息不能指定本机新会话的账号 / 模型），`deliverSessionMessage` 新建会话时 `applyHandoffTarget` 绑定账号并写模型配置，不可用就 warn 并退回默认配置。来源行后的说明行换成交接文案（`appendSessionMsgFooter(..., {handoff:true})`）。
- **额度到点自动交接**：`StopInfo.onReset?: 'retry' | 'handoff'`。`POST /api/sessions/:id/retry-action {action}`（`Manager.setStopOnReset`）只在 `rate_limit` 且 `waiting` 时允许，否则 400；随 stop 广播并落盘。到点时 `onReset==='handoff'` 走 `executeResetHandoff`：取值 `resetHandoffRequest`（整理 = 原账号交接记忆里的整理组，失效时原账号 + 会话当前模型；新会话 = 原账号 + 该账号默认模型，不取记忆的新会话组），失败时 stop 转 `stopped`，原因「交接失败：…」。
- **停止提示条** `StopNotice.tsx`：
  - rate_limit + waiting + 有 retryAt（且有 `onResetAction`）：一行「已达额度上限 · {倒计时}后重置 · 到点后 [自动重试 / 原账号开新会话继续] [立即重试] [交给新会话…] [取消]」。下拉当前值取 `stop.onReset ?? 'retry'`，改动先本地生效再调 `api.setRetryAction`，失败退回。选「原账号开新会话继续」时下方小字「整理 {账号}·{模型} → 新会话 {账号}·{模型}」，由 `resetHandoffChoices` + `handoffSummaryText` 按服务端同一规则算好传入。
  - stopped / gave_up：[重试][交给新会话…]。非额度的 waiting（请求异常重试）文案不变，只多 [交给新会话…]。retrying 不显示按钮。
  - 原来的「切到 X 继续」（`stopSwitch` / `switchAccount`）已删。提示条 `flex-wrap`，窄屏下拉与按钮折行不溢出。
- **预览**：`/?dev=shell&handoff=1`（无记忆）、`&handoff=saved`（有记忆）、`&handoff=running`（执行中）；`/?dev=flow&stop=rate_limit`（额度倒计时）、`&stop=rate_limit_handoff`（到点交接 + 小字）、`&stop=quota_stopped`（额度停止）。

## 踩坑

- 到点交接的新会话组不取记忆：用户在倒计时条上选的是「原账号开新会话继续」，所以服务端与前端小字都固定原账号 + 默认模型；前端小字必须用 `resetHandoffChoices`，不能直接用 `handoffDefaults`（后者有记忆时新会话组取记忆）。
- 交接框默认值只在挂载时算：prefs 没读到就挂载会用错默认值，所以 `useSessionAccount` 等 `handoffPrefs` 返回后才渲染框。
- `handoff` 字段只在本机新建时生效：带 `session_id` 或 `machine` 的 `session_send` 不消费待交接记录；接收方对跨机来的 `handoff` 直接忽略。

## 关键变更

- 第一批（fcf66b2）：会话绑定账号、换号接口带模型与思考程度、去掉自动换号。
- 第二批：交接框、交接设置记忆、到点自动交接、停止提示条改造、标题栏「交给新会话」按钮。
