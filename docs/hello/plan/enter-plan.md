---
paths:
  - server/src/claude/runner.ts
  - server/src/claude/manager.ts
  - server/src/systemPrompt/assemble.ts
  - web/src/core/sessionConfig.ts
  - web/src/ui/context/toolCatalog.ts
---

## 概要

主会话在 `auto`（CLI `bypassPermissions`）下，模型主动调用 `EnterPlanMode` 时不再弹出确认卡，直接放行并同步进入计划模式：

- **系统提示（`assemble.ts` / `runner.ts`）**：`assembleMainPrompt` 的【工作方式】块（`WORK_PROMPT`）按 `planMode = !isDenied(extraSettings, 'EnterPlanMode')` 与 `intentTools` 开关拼接 `planWithIntent` / `planNoIntent` 与方案格式行，经 `buildArgs` 传入 `--append-system-prompt`。指导模型：改代码/配置工作（含修复）直接进入计划模式写方案（几行以内的小改跳过），不为澄清而进入，方案被打回还在讨论时先文字讨论再重新提交。
- **直接放行与状态同步（`runner.ts` / `manager.ts`）**：
  - `onCanUseTool` 收到 `EnterPlanMode` 且当前非 `plan` 时，直接回 `allow`（原样带回 `updatedInput`）并调用 `enterPlanMode()`：设置 `applied.permissionMode = 'plan'`、`handoffNoted = true`、`addPendingNote(HANDOFF_BLOCK)`（同轮 `PostToolUse` 注入交接要求），并触发 `hooks.onMode('plan')`。已是 `plan` 模式时重复调用也直接 `allow`。
  - **模式兜底同步**：`runner.handleMessage` 读取 CLI 主线程 `system/status.permissionMode`（`syncCliMode`），与 `applied` 不一致时同步：`plan` 走 `enterPlanMode()`，其它值（`bypassPermissions` / `default` / `acceptEdits`）在当前为 plan 时切回 auto 并 `onMode('auto')`。即使 CLI 在 `bypassPermissions` 下未发 `can_use_tool` 而直接切换模式，也能通过 `syncCliMode` 兜底同步状态与交接提示。自己发起的 `set_permission_mode`（`applyConfig` 与批准计划后的切换）期间用 `modeRequests` 计数屏蔽回显；带 `parent_tool_use_id` 的子代理 status 忽略。
  - `manager` 收到 `onMode` 后更新 `configs` 并向订阅客户端广播 `{ t: 'mode', sessionId, permissionMode }`，同时 `changed(cwd)` 广播 `sessions.changed`，让会话列表 / 阶段会话摘要里的 `config` 同步刷新。
  - **订阅快照补发 mode**：`manager.subscribe` 在 `status` 之后补发 `{ t: 'mode' }`（取 `configs` 或 runner 配置，无记录不发），刷新 / 重连 / 第二个窗口 / 重新打开会话时恢复输入框模式标签。
- **前端（`MainApp.tsx` / `sessionConfig.ts`）**：
  - `MainApp` 收到 `t: 'mode'` 调用 `applyServerMode` 更新当前会话输入框 `config` 或其它会话的 `configs.current` 缓存（不回发 `t: 'config'`）。
