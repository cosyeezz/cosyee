---
paths:
  - web/src/app/useSessionAccount.tsx
  - web/src/ui/header/SwitchAccountDialog.tsx
  - web/src/ui/sidebar/SessionRowMenu.tsx
  - web/src/ui/prompt/PromptPanel.tsx
  - web/src/ui/composer/DraftAccountPicker.tsx
  - web/src/app/useDraftModelMemory.ts
  - web/src/app/MainApp.tsx
  - server/src/workspaces.ts
  - server/src/claude/manager.ts
  - server/src/claude/accountAlign.ts
  - server/src/codebuddy/gateway.ts
  - web/src/ui/sidebar/SessionCard.tsx
  - server/src/http.ts
---

## 概要

- 三个入口共用切换框 `SwitchAccountDialog`，实例与开关状态各自独立：会话行 ⋯ / 右键菜单「切换账号」子面板（`SessionRowMenu` 生成项、`Menu.tsx` 的 `SubPanel` 定位，数据来自 `useSessionAccount.rowAccount`）；额度用尽提示条 `stopSwitch`（固定单次）；计划审批卡在 `PromptPanel` 直接渲染并传 `pickOnly`，账号与额度来自 `useSessionAccount.planAccounts`。
- 计划卡选好账号后：当前窗口执行 = `MainApp` 调 `switchSessionAccount(…, 'pin', …, wait)` 切到该账号并固定，再批准；新会话执行 = plan-handoff 带 `account`，新会话 `setPin` 固定，原会话账号不变。
- 新会话底栏「选择账号」：`DraftAccountPicker` 放在工作空间按钮右侧（`MainApp` 的 `footLeft`，只在草稿时显示），点开复用 `SwitchAccountDialog pickOnly`，数据来自 `useSessionAccount.draftAccounts`（全部账号，选全局当前账号也会固定）。所选账号按草稿 id 记在 `MainApp.draftAcct`，`dispatchSend` 在 `isNew` 时随 ws `send` 带 `account`；服务端 `Manager.send` 先 `validateTarget` 再 `setPin(…,'pin')`，校验不过回 error 不发消息。
- 草稿的模型菜单跟着底栏账号走：`MainApp` 用 `draftModelAccount`（`useDraftModelMemory.ts`）算模型来源账号 = 草稿选的账号 ?? 会话账号（全局当前账号），`modelMap / modelAccount / modelList` 都按它；额度、计费仍用 `sessionAccount`。已开始的会话不变。
- 记忆存 `~/.cosyee/state.json`（多客户端共享，不用 localStorage），bootstrap 下发 `accountConfigs` / `lastDraftAccount`：
  - `accountConfigs[账号 id] = {model, effort}`：`onConfigChange` 调 `POST /api/defaults {model,effort,account}`，account 为当前模型来源账号（全局 `defaults` 照写）。
  - `lastDraftAccount`：`POST /api/sessions/:id/draft-account` 成功后记下，传 null（清掉选择）时删除。
- 恢复规则（`useDraftModelMemory`，只在草稿生效）：有效账号变了（底栏选账号 / 未选时全局当前账号变 / 新建会话 `draftEpoch` 递增）→ 有记忆选回记忆的 model + effort（权限模式等保留）；没有记忆时当前模型不在该账号可选模型里（如映射账号没这个别名）就先回落到全局 `defaults` 的模型（该账号可用时），再不行取菜单第一项，否则不动（记忆模型失效时同样回落）；CLI 列表没拉到且无映射时判断不了，不动；列表后到时再兜底一次。新草稿首次出现时用 `draftPreselect` 预选 `lastDraftAccount`（已删除 / 停用 / 未登录忽略，`draftInitRef` 保证每个草稿只处理一次、不循环请求）：与全局当前账号不同则走和底栏手动选同一个 `applyDraftAccount` → `setDraftAccount`，预热进程与上下文面板也换到该账号，服务端记下的仍是同一账号；相同则只设前端 `draftAcct`。
- 接口 `POST /api/sessions/:id/account`（http.ts）：已有切换返回 202/409，同账号直接 200，`wait:true` 等完成再 200，否则后台执行返回 202。
- 切号后模型配置对齐：`Manager.alignConfigToAccount(id, accountId)`（纯逻辑在 `claude/accountAlign.ts`）。当前 `config.model` 在目标账号不可用（映射账号 = 映射里配过的别名 / extra；订阅账号 = 内置别名 / `claude-*` / CLI 模型表；没配映射的 API 账号一律可用）时依次取 `accountConfigs[账号]` → 全局 `defaults` → 第一个可用模型（优先 sonnet），强度夹取到模型支持档位，写回 `configs` 并广播 `session.config`（前端更新输入框 / 缓存 / 会话行）。`switchSessionAccount` 在 resume 前显式调用；其余续跑 / 重试 / 重启恢复 / 计划交接都经 `sendToRunner` 开头的 `alignedForSend` 统一对齐。
- 主流程在 `manager.ts`：校验目标账号 → 广播 waiting → `drainSession` 排空到安全点 → 再校验（失败则取消并广播 failed）→ `setPin`、写切换日志、`resumeSession`；异常回滚 pin。强制停止走 `forceSessionSwitch`（`drainSession({force:true})`），提示条在 `AccountSwitchNotice`。

## 踩坑

- 并行模式恒为固定：服务端强制 `effectiveMode='pin'`，确认框在并行模式下不显示单次 / 固定分段（c442b85）。
- 换账号排空时遇到 `awaitingBackground` 不强制中断后台命令，仍受总超时约束（c442b85）。
- 前端回落到过期摘要 → `useSessionAccount` 用 `liveSeen` 记住本次订阅收到过切换事件，done / cancelled 后不再读 `accountSwitching` 摘要（c442b85）。
- plan-handoff 必须先 `validateTarget` 再改任何状态，失败时原会话不受影响（4236b73）。
- 并行模式切回切换模式整页刷新 → 当前账号不变却走了 reload → 服务端 `setMode('switch')` 改推 `notify:'refresh'`，前端 `onChanged` 重读账号列表（8944cca）。
- 子面板与父面板留 4px 间隙、不压父面板边框，指针跨过间隙子面板不关（`Menu.tsx`）。
- 切号只换账号不换模型 → 旧账号专属的映射别名 / 自定义型号（如 CodeBuddy 的 glm-5.2）发给订阅账号，反之亦然，界面显示 ≠ 实际调用 → 根因是会话 `config.model` 不随账号变；修复：切号必须对齐模型配置（`alignConfigToAccount`，所有「换账号用旧 config 续跑」的路径都经 `sendToRunner` 对齐）。
- 单会话切换完成后前端 `current.account` 滞后 → http 路由只在同步分支 `notifySidebar`，202 异步分支切完不通知 → 改由 `switchSessionAccount` 完成时服务端统一 `notifySidebar()`，前端收到 `account-switch` done 就地改会话行 account，再由 `sidebar.changed` 对齐。
- CodeBuddy 网关回显请求里的模型名（别名 / claude-*），映射账号下界面永远显示别名 → 网关响应与记账改用 `resolveModel` 解析后的上游模型 id（`gateway.ts` 的 `modelName = native.model.id`）；CLI 不依赖响应 model 回显请求名（第三方网关本就返回各自的模型名），上下文窗口按 CLI 自己的 `--model` 判断。会话悬浮卡片在映射账号上也显示映射后的真实模型（`mappedModelText`）。
