---
paths:
  - server/src/claude/runner.ts
  - server/src/claude/manager.ts
  - server/src/claude/promptStore.ts
  - shared/src/protocol.ts
  - web/src/core/sessionConfig.ts
  - web/src/ui/prompt/PromptPanel.tsx
  - web/src/ui/context/toolCatalog.ts
---

## 概要

主会话在 `auto`（CLI `bypassPermissions`）下，模型主动调用 `EnterPlanMode` 时的确认与模式同步链路：

- **系统提示（`assemble.ts` / `runner.ts`）**：`assembleMainPrompt` 的【工作方式】块（`WORK_PROMPT`）按 `planMode = !isDenied(extraSettings, 'EnterPlanMode')` 与 `intentTools` 开关拼接计划模式与方案格式行，经 `buildArgs` 传入 `--append-system-prompt`。指导模型：改代码/配置工作（含修复）直接进入计划模式写方案（几行以内的小改跳过），不为澄清而进入，方案被打回还在讨论时先文字讨论再重新提交。
- **PreToolUse 钩子（`runner.ts`）**：启动时注册匹配 `EnterPlanMode` 的 `ENTER_PLAN_HOOK_ID`（`enter-plan-confirm`）。主线程在非 `plan` 模式、未排空且未被 gate 拦截时，返回 `permissionDecision: 'ask'`，促使 CLI 在 `bypassPermissions` 下发出 `can_use_tool`；子代理、已是 `plan`、排空中或被 gate 停用时返回 `{}` 不干预。
- **确认与状态同步（`runner.ts` / `promptStore.ts` / `manager.ts`）**：
  - `onCanUseTool` 将 `EnterPlanMode` 转为 `PendingPrompt` 的 `kind: 'enterPlan'`，持久化到 `PromptStore`（重启后恢复为 `stale: true` 并由 `formatStalePromptReply` 续接）。
  - 用户确认（`PromptReply` `{ kind: 'enterPlan' }`）：`runner.reply` 返回 `allow`，设置 `applied.permissionMode = 'plan'`、`handoffNoted = true`、`addPendingNote(HANDOFF_BLOCK)`（同轮 `PostToolUse` 注入交接要求），并触发 `hooks.onMode('plan')`。
  - 用户拒绝（`{ kind: 'declinePlan', feedback? }`）：返回 `deny` 与英文提示让模型继续普通文字讨论；带 `feedback` 时原话附在拒绝消息里（含 `@"路径"` 时提示模型自己读）；stale 时 `feedback` 直接作为续接消息。主会话中断时与其它待回应请求一样自动拒绝。
  - `manager` 收到 `onMode`（或 stale `enterPlan` 确认）后更新 `configs` 并向订阅客户端广播 `{ t: 'mode', sessionId, permissionMode }`，同时 `changed(cwd)` 广播 `sessions.changed`，让会话列表 / 阶段会话摘要里的 `config` 同步刷新。
  - **模式兜底同步**：`runner.handleMessage` 读取 CLI 主线程 `system/status.permissionMode`（`syncCliMode`），与 `applied` 不一致时同步：`plan` 走 `enterPlanMode()`，其它值（`bypassPermissions` / `default` / `acceptEdits`）在当前为 plan 时切回 auto 并 `onMode('auto')`。自己发起的 `set_permission_mode`（`applyConfig` 与批准计划后的切换）期间用 `modeRequests` 计数屏蔽回显；带 `parent_tool_use_id` 的子代理 status 忽略。
  - **订阅快照补发 mode**：`manager.subscribe` 在 `status` 之后补发 `{ t: 'mode' }`（取 `configs` 或 runner 配置，无记录不发），刷新 / 重连 / 第二个窗口 / 重新打开会话时恢复输入框模式标签。
- **前端（`MainApp.tsx` / `sessionConfig.ts` / `PromptPanel.tsx`）**：
  - `MainApp` 收到 `t: 'mode'` 调用 `applyServerMode` 更新当前会话输入框 `config` 或其它会话的 `configs.current` 缓存（不回发 `t: 'config'`）。
  - `PromptPanel` 复用计划卡/提问卡样式渲染 `EnterPlanCard`（「进入计划模式？」+ 可选说明 +「继续讨论」/「进入计划模式」），600px 以下沿用 `.cz-prompt__btns` 等分不换行。
  - 同计划审批卡：确认卡在队首时，主输入框发出的内容 = 继续讨论（`MainApp` 的 `enterPlanId` 拦截 `onSend`，发 `declinePlan` + `feedback`），输入框进入 `planReview` 高亮并换占位文字。

## 关键变更

- 实测 Claude CLI 2.1.335 在 `--permission-mode bypassPermissions --permission-prompt-tool stdio` 下，`PreToolUse` 返回 `permissionDecision: 'ask'` 会稳定触发 `can_use_tool`，因此采用 `can_use_tool` 统一纳入 `PendingPrompt` 生命周期（含中断拒答、磁盘持久化与重启后 stale 恢复），无需在 `PreToolUse` 里手动挂起 `control_response`。
