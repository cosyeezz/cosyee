---
paths:
  - server/src/accounts/api-config.ts
  - server/src/accounts/index.ts
  - server/src/http.ts
  - shared/src/protocol.ts
  - web/src/ui/sidebar/AccountManager.tsx
  - web/src/ui/sidebar/AccountMenu.tsx
  - web/src/ui/sidebar/AccountCard.tsx
  - web/src/ui/sidebar/ApiAccountDialog.tsx
  - web/src/ui/sidebar/accountParts.tsx
---
## 概要
- 普通 API、Kiro、CodeBuddy 主账号都是「API 接入账号」，同存于 `cosyee-api.json`（`ApiConfig`）。前端 `isApiAccess(a)` 判断是否 API 接入；`claudeKind` 仍区分 kiro 以保留专属按钮。账号管理面板与下拉菜单把它们合并为一个「API」分区 / 分组，Kiro 引擎状态（`KiroEngineNote`）在有 Kiro 账号时照常显示在该分区底部。
- 添加：API 分区标题右侧并排两个入口——「登录 Kiro」（`p.onAdd('kiro')`，打开 KiroAccountDialog 走 kiro.rs 登录）与「添加 API 账号」（ApiAccountDialog，API Key 表单）。合并分区时只留了后者，Kiro 新增入口一度丢失（只剩已登录账号的「重新登录」和 `?add=kiro` 深链）；对话框顶部的「添加方式」切换段（`AddKindSeg`）已无调用方，从 KiroAccountDialog 移除。
- 类型标签 `ApiConfig.tag`（小写字母数字 - _，≤16）：`normalizeApiTag` 校验，`effectiveApiTag(cfg)` 取生效值。没有 tag 字段时按来源推断：kiro 元数据 → `kiro`，codebuddy 元数据 → `wb`，普通 API 无；写成空字符串 = 用户明确清空，不再推断。下发为 `AccountEntry.apiTag`。
- `Accounts.apiTagOf(id): string | null` 原供主会话同类型自动换号用；自动换号已移除（见 quota.md），目前服务端没有调用方。tag 只用于展示与组映射，不进入委派分组 `DelegateAccountGroup` 与默认委派账号逻辑。
- 编辑：普通 API 在 ApiAccountDialog 里改备注 + 类型（`saveApi` 的 `tag`，不传 = 沿用，空 = 清空）。Kiro / CodeBuddy 主账号的 baseUrl / apiKey 由 Cosyee 托管不可改（`saveApi` 拒绝），只改备注（`/api/accounts/label`）与类型（`POST /api/accounts/api-tag {account, tag}` → `Accounts.setApiTag`，卡片「类型」按钮），不动凭据所以不要求空闲。
- 「用作主代理」：`addCodeBuddyMain` 创建时 baseUrl = 网关实际端口、apiKey = 内部 cbk_ Key、备注取 CodeBuddy 账号备注 / 昵称、tag = `wb`；已存在则复用，不覆盖用户改过的备注与类型。
- 分组：相同 tag 的账号一组，API 分区按 tag 分小组（无 tag 放「未分组」），组映射见 model-map.md。
## 踩坑
- 浏览器不可读取网关共享 Key 的安全边界不动；Kiro 的 apiKey 是 kiro.rs 客户端 Key，CodeBuddy 的是内部 cbk_ Key，手改会断。
- `modelsCustom` 解析：Kiro / CodeBuddy 按落盘标记，普通 API 有映射即视为单独配置。
