---
paths:
  - server/src/workspaces.ts
  - server/src/http.ts
  - server/src/server.ts
  - server/src/accounts/
  - web/src/ui/sidebar/AccountManager.tsx
  - web/src/ui/sidebar/AccountMenu.tsx
  - web/src/app/useSessionAccount.tsx
---

## 概要

- 停用 = 账号照常保持登录、token 刷新、额度 / 用量查询，管理面板照常显示（「已停用」徽标 +「启用」按钮），但在 Cosyee 里不可选、不能设为新会话默认账号、不当委派默认、不进委派候选池、不能给会话换上。
- 存储：`PersistedState.disabledAccounts: Partial<Record<AccountFamily, string[]>>`（workspaces.ts），`AccountFamily` 定义在 shared/src/protocol.ts；claude 族同时覆盖 Claude 订阅 / API / Kiro（同在 `Accounts` 一个存储）。`sanitizeDisabledAccounts` 只留合法族、合法 id（`ACCOUNT_ID_RE` 或 `default`）并去重。`StateStore.isAccountDisabled / setAccountDisabled`（落盘）/ `clearAccountDisabled`（不落盘，各族 remove 路径随移除一起 save）。
- 列表：各族 `list()` 给停用条目设 `disabled: true`，并且在算 `effectiveDefaultAccount` 之前设好；`effectiveDefaultAccount` 跳过停用账号（配置的默认已停用不认，全停用返回 null），所以停用账号不会被标成委派默认。
- 接口：`POST /api/account-disabled {family,id,disabled}`（http.ts，紧挨 `/api/delegate-default-account`）：账号不在该族 list 里 404；停用当前账号（entry.active）409；停用时清掉它在对应委派组（claude 族按类型查 claude / api / kiro+kirocli）的默认；之后经 `onDelegateDefaultChanged(family)` 广播该族列表变化与 subagents.changed。前端 `api.setAccountDisabled`。
- 闸门（服务端）：
  - 委派候选池 `delegateAccountsForGroup` / `delegateAccounts`（server.ts）跳过停用账号，kirocli 组看 claude 族的 Kiro 账号；accountCandidates、fallbackRoute、续接换账号、buildSubagentState 都从这里取。
  - 链式回退（delegate/routes.md）按 `accountCandidates` 判断类型是否可用：某类型的账号全部停用就等于没有可用账号，该类型在链里被跳过，「账号中途失效」提示的下一个可用类型同理。
  - `Accounts.validateTarget` 返回 400「该账号已停用」：会话换账号（`validateAccountSwitch`）、草稿账号、计划交接、suggestAccount 都经它。
  - `Accounts.resolve` 会话绑定账号已停用时回落新会话默认账号 `active`（绑定记录保留，启用后恢复）。
  - `Accounts.setDefaultAccount`（设新会话默认账号）：400「该账号已停用，先启用再使用」。
  - `/api/delegate-default-account` 与旧接口 `/api/accounts/subagent`（`setSubagentClaude`）拒绝停用账号。
- Web：`AccountManager` 卡片加 `is-disabled`（Sidebar.css，内容变淡、按钮不变淡），隐藏委派默认相关按钮和徽标；非 Claude 族行菜单仍有「切换」项（仅非当前、未停用、已登录的行显示），服务端有五个独立 switch 接口，只有 Claude 族无切换菜单与全局 switch 路由（旧 `/api/accounts/switch` 已 404）；「停用 / 启用」按钮放在「用量」之后（Claude 行中间还有「续期」），当前账号的「停用」禁用。`AccountMenu` 下拉可选列表（mainGroupRows、usableXxx）过滤停用账号；`useSessionAccount` 的 options / planAccounts / draftAccounts / 切换框 targets 用过滤后的 `selectable`，`labelOf` 仍用全量列表。
- 原则：list 不过滤停用账号，额度、探针刷新、Kiro 凭据刷新等遍历全部账号的逻辑不改；只在「选用」入口拦。

## 踩坑

- 管理面板的 `claudeUsable` 决定显示额度 / 重新登录，下拉的 `quotaIds` 决定读哪些额度：两处都不能加停用过滤，否则停用账号的额度和登录态就看不到了。

## 关键变更

- 停用状态放在 Cosyee 自己的 state.json，不动各 CLI 的凭据目录，所以启用后立刻可用，不需要重新登录。
- 取消切换模式后没有「全局切换账号」，停用当前账号（新会话默认账号）仍 409：它是新会话落点，停用后新会话没有可用默认；Claude 族需先把默认改到别的账号（无显式入口，只能在新会话首条消息用别的账号发送触发 `setDefaultAccount`，或移除当前账号自动回落）；非 Claude 族在其他非当前账号行的菜单里点「切换」即可改 active（移除账号不受此限，移除当前账号会自动回落到下一个已登录未停用账号）。
