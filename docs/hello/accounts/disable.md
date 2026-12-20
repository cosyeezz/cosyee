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

- 停用不注销凭据。管理面板仍显示已有的登录和额度观测（「已停用」徽标 +「启用」按钮），但在 Cosyee 里不可选、不能设为新会话默认账号、不当委派默认、不进委派候选池、不能给会话换上。
- SQLite 按 `(family,id)` 存 `disabled`，Claude 族含订阅、普通 API、Kiro、CodeBuddy 主代理。旧 `PersistedState.disabledAccounts` 仅作迁移与内存兼容。停用、启用各换一次代次，旧请求失效，但不把单纯开关当成身份更换。
- 列表：各族 `list()` 给停用条目设 `disabled: true`，并且在算 `effectiveDefaultAccount` 之前设好；`effectiveDefaultAccount` 跳过停用账号（配置的默认已停用不认，全停用返回 null），所以停用账号不会被标成委派默认。
- `api.setAccountDisabled` 发 `POST /api/account-disabled {family,id,disabled}`。先核登记，再按同一内存投影保护生效当前账号，不额外读凭据。是当前账号或无法确认时拒绝停用（409）。停用与清除该账号所有委派默认在一个事务完成，提交后更新[账号与委派候选](account-snapshot.md)。
- 闸门（服务端）：
  - 运行选路的 `delegateAccountsForGroup` / `delegateAccounts` 跳过停用账号，`kirocli` 组看 Claude 族的 Kiro 账号。界面委派状态另走 `subagentStateAccounts` 的公开候选，也排除停用行，不调运行列表探凭据。
  - 链式回退（delegate/routes.md）按 `accountCandidates` 判断类型是否可用：某类型的账号全部停用就等于没有可用账号，该类型在链里被跳过，「账号中途失效」提示的下一个可用类型同理。
  - `Accounts.validateTarget` 返回 400「该账号已停用」：会话换账号（`validateAccountSwitch`）、草稿账号、计划交接、suggestAccount 都经它。
  - `Accounts.resolve` 保留已停用的原绑定，拒绝投递（409）。只有未绑定才跟随生效默认，须启用并通过校验或[显式换号](session-switch.md)。
  - `Accounts.setDefaultAccount`（设新会话默认账号）：400「该账号已停用，先启用再使用」。
  - `/api/delegate-default-account` 与旧接口 `/api/accounts/subagent`（`setSubagentClaude`）拒绝停用账号。
- Web：`AccountManager` 卡片加 `is-disabled`（Sidebar.css，内容变淡、按钮不变淡），隐藏委派默认相关按钮和徽标；非 Claude 族行菜单仍有「切换」项（仅非当前、未停用、已登录的行显示），服务端有五个独立 switch 接口，只有 Claude 族无切换菜单与全局 switch 路由（旧 `/api/accounts/switch` 已 404）；「停用 / 启用」按钮放在「用量」之后（Claude 行中间还有「续期」），当前账号的「停用」禁用。看板不显示停用账号；`useSessionAccount` 的 options / planAccounts / draftAccounts / 切换框 targets 用过滤后的 `selectable`，`labelOf` 仍用全量列表。
- 停用后取消该键的常规采集和自动重置探测，手动刷新也不能绕过。启用后重新登记该键的采集，先补目标的本地观测。独立的[手工连通性诊断](agy-reset-probe.md)不是采集入口。

## 踩坑

- 不要在共享快照入口删掉停用行，否则管理面板失去启用入口，旧会话也认不出原账号。仍能看到历史数值不等于本次刷新成功。

## 关键变更

- 停用状态只改账号库，不动各 CLI 的凭据目录。启用后是否可用仍取决于实际身份和登录状态。
- 取消切换模式后没有「全局切换账号」，停用当前账号（新会话默认账号）仍 409：它是新会话落点，停用后新会话没有可用默认；Claude 族需先把默认改到别的账号（无显式入口，只能在新会话首条消息用别的账号发送触发 `setDefaultAccount`，或移除当前账号自动回落）；非 Claude 族在其他非当前账号行的菜单里点「切换」即可改 active（移除账号不受此限，移除当前账号后按该族规则另选默认，不改写原会话绑定）。
