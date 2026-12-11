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
- 普通 API、Kiro、CodeBuddy 主账号在服务端都是「API 接入账号」，同存于 `cosyee-api.json`（`ApiConfig`）。前端按 `claudeKind(a)` 分：有 `a.api` → `api`（普通 API 与 CodeBuddy 主账号），有 `a.kiro` → `kiro`。管理账号面板里 Kiro 是和 Antigravity、CodeBuddy 同级的独立「Kiro」分区（`SECTIONS` 的 `kind: 'kiro'`），kiro.rs / Kiro CLI 引擎状态（`KiroEngineNote`）、「登录 Kiro」入口（`dialog: 'kiro'`）、重复账号计数 `dupCount(data, 'kiro')` 都在这个分区；「API」分区只剩普通 API 与 CodeBuddy 主账号和「添加 API 账号」。悬浮卡片的组名同样区分（`AccountCard` 的 `group`）。
- 添加：Kiro 分区标题右侧「登录 Kiro」（打开 KiroAccountDialog 走 kiro.rs 登录），API 分区「添加 API 账号」（ApiAccountDialog，API Key 表单）。添加时弹窗顶部可切换服务商与接入方式（`AddTargetSeg`，Claude 内再用 `AddKindSeg`，见 account-menu.md）。
- 类型标签 `ApiConfig.tag`（小写字母数字 - _，≤16）：`normalizeApiTag` 校验，`effectiveApiTag(cfg)` 取生效值。没有 tag 字段时按来源推断：kiro 元数据 → `kiro`，codebuddy 元数据 → `wb`，普通 API 无；写成空字符串 = 用户明确清空，不再推断。下发为 `AccountEntry.apiTag`。
- `Accounts.apiTagOf(id): string | null` 原供主会话同类型自动换号用；自动换号已移除（见 quota.md），目前服务端没有调用方。tag 只用于展示与组映射，不进入委派分组 `DelegateAccountGroup` 与默认委派账号逻辑。
- 编辑：普通 API 在 ApiAccountDialog 里改备注 + 类型（`saveApi` 的 `tag`，不传 = 沿用，空 = 清空）。Kiro / CodeBuddy 主账号的 baseUrl / apiKey 由 Cosyee 托管不可改（`saveApi` 拒绝），只改备注（`/api/accounts/label`）与类型（`POST /api/accounts/api-tag {account, tag}` → `Accounts.setApiTag`，卡片「类型」按钮），不动凭据所以不要求空闲。
- 「用作主代理」：`addCodeBuddyMain` 创建时 baseUrl = 网关实际端口、apiKey = 内部 cbk_ Key、备注取 CodeBuddy 账号备注 / 昵称、tag = `wb`；已存在则复用，不覆盖用户改过的备注与类型。
- 分组：相同 tag 的账号一组，API 与 Kiro 分区都按 tag 分小组（无 tag 放「未分组」，组头有「模型映射」），组映射见 model-map.md。
## 踩坑
- 浏览器不可读取网关共享 Key 的安全边界不动；Kiro 的 apiKey 是 kiro.rs 客户端 Key，CodeBuddy 的是内部 cbk_ Key，手改会断。
- `modelsCustom` 解析：Kiro / CodeBuddy 按落盘标记，普通 API 有映射即视为单独配置。
