---
paths:
  - web/src/app/useSessionAccount.tsx
  - web/src/ui/header/SwitchAccountDialog.tsx
  - web/src/ui/sidebar/SessionRowMenu.tsx
  - web/src/ui/prompt/PromptPanel.tsx
  - web/src/ui/composer/DraftAccountPicker.tsx
  - server/src/claude/manager.ts
  - server/src/http.ts
---

## 概要

- 三个入口共用切换框 `SwitchAccountDialog`，实例与开关状态各自独立：会话行 ⋯ / 右键菜单「切换账号」子面板（`SessionRowMenu` 生成项、`Menu.tsx` 的 `SubPanel` 定位，数据来自 `useSessionAccount.rowAccount`）；额度用尽提示条 `stopSwitch`（固定单次）；计划审批卡在 `PromptPanel` 直接渲染并传 `pickOnly`，账号与额度来自 `useSessionAccount.planAccounts`。
- 计划卡选好账号后：当前窗口执行 = `MainApp` 调 `switchSessionAccount(…, 'pin', …, wait)` 切到该账号并固定，再批准；新会话执行 = plan-handoff 带 `account`，新会话 `setPin` 固定，原会话账号不变。
- 新会话底栏「选择账号」：`DraftAccountPicker` 放在工作空间按钮右侧（`MainApp` 的 `footLeft`，只在草稿时显示），点开复用 `SwitchAccountDialog pickOnly`，数据来自 `useSessionAccount.draftAccounts`（全部账号，选全局当前账号也会固定）。所选账号按草稿 id 记在 `MainApp.draftAcct`，`dispatchSend` 在 `isNew` 时随 ws `send` 带 `account`；服务端 `Manager.send` 先 `validateTarget` 再 `setPin(…,'pin')`，校验不过回 error 不发消息。
- 接口 `POST /api/sessions/:id/account`（http.ts）：已有切换返回 202/409，同账号直接 200，`wait:true` 等完成再 200，否则后台执行返回 202。
- 主流程在 `manager.ts`：校验目标账号 → 广播 waiting → `drainSession` 排空到安全点 → 再校验（失败则取消并广播 failed）→ `setPin`、写切换日志、`resumeSession`；异常回滚 pin。强制停止走 `forceSessionSwitch`（`drainSession({force:true})`），提示条在 `AccountSwitchNotice`。

## 踩坑

- 并行模式恒为固定：服务端强制 `effectiveMode='pin'`，确认框在并行模式下不显示单次 / 固定分段（c442b85）。
- 换账号排空时遇到 `awaitingBackground` 不强制中断后台命令，仍受总超时约束（c442b85）。
- 前端回落到过期摘要 → `useSessionAccount` 用 `liveSeen` 记住本次订阅收到过切换事件，done / cancelled 后不再读 `accountSwitching` 摘要（c442b85）。
- plan-handoff 必须先 `validateTarget` 再改任何状态，失败时原会话不受影响（4236b73）。
- 并行模式切回切换模式整页刷新 → 当前账号不变却走了 reload → 服务端 `setMode('switch')` 改推 `notify:'refresh'`，前端 `onChanged` 重读账号列表（8944cca）。
- 子面板与父面板留 4px 间隙、不压父面板边框，指针跨过间隙子面板不关（`Menu.tsx`）。
