---
paths:
  - server/src/accounts/api-config.ts
  - server/src/accounts/index.ts
  - server/src/kiro/login.ts
  - server/src/kiro/social.ts
  - server/src/http.ts
  - shared/src/protocol.ts
  - web/src/ui/sidebar/AccountManager.tsx
  - web/src/ui/sidebar/AccountMenu.tsx
  - web/src/ui/sidebar/AccountCard.tsx
  - web/src/ui/sidebar/ApiAccountDialog.tsx
  - web/src/ui/sidebar/accountParts.tsx
---
## 概要
- 普通 API、Kiro、CodeBuddy 主账号都登记在 Claude 族。[账号库](account-snapshot.md)管类型、认证方式、安全 `origin`、关联标识、标签和映射。完整地址、密钥和托管绑定细节留在指定目录的 `cosyee-api.json`，不进展示快照或迁移备份。前端按 `claudeKind(a)` 分：有 `a.api` → `api`（普通 API 与 CodeBuddy 主账号），有 `a.kiro` → `kiro`。管理账号面板里 Kiro 是和 Antigravity、CodeBuddy 同级的独立「Kiro」分区（`SECTIONS` 的 `kind: 'kiro'`），kiro.rs / Kiro CLI 引擎状态（`KiroEngineNote`）、「登录 Kiro」入口（`dialog: 'kiro'`）、重复账号计数 `dupCount(data, 'kiro')` 都在这个分区；「API」分区只剩普通 API 与 CodeBuddy 主账号和「添加 API 账号」。悬浮卡片的组名同样区分（`AccountCard` 的 `group`）。
- 添加：Kiro 分区标题右侧「登录 Kiro」（打开 KiroAccountDialog 走 kiro.rs 登录），API 分区「添加 API 账号」（ApiAccountDialog，API Key 表单）。添加时弹窗顶部可切换服务商与接入方式（`AddTargetSeg`，Claude 内再用 `AddKindSeg`，见 account-menu.md）。
- Kiro 登录方式（`KiroLoginMethod`）与官方登录页一致：`google`、`github`、`builderId`、`idc`，另有 IDE / CLI 导入和 API Key。Google / GitHub 由 `kiro/social.ts` 的 `startSocialAuth` 走 PKCE：本机固定端口监听回调，或 `POST /api/kiro/login/:id/callback` 提交粘贴的链接，只认先到的一个；登记的方式以回调里的 `login_option` 为准。拿到令牌后仍走 `KiroAccountAdmin.addAccount / relogin`，不用 kiro.rs 自带的社交登录接口，它会绕过归属核对、查重和回滚。
- 运行时 `joinApiConfig` 核对类型、CodeBuddy 源账号和普通 API 的 `origin`，不符不拼接。托管网关允许端口变化。普通 API 查重只按来源索引缩小候选，仍在原目录比完整地址与密钥。旧官方空地址单独查，不等同于显式填写官方域名，不能拿计费分类代替查重。
- SQLite 登记为订阅的非本机 Claude 账号，若独立目录里出现未登记且能解析为合法配置的 `cosyee-api.json`，登录检查按未登录处理，不能靠残留订阅凭据执行，也不自动改写私有配置。`observeStatus` 只在采集该目标时异步核对。确认冲突后按未登录更新，旧身份和额度失效，近期实测成功也不能兜底。检查或读取暂时失败、解析失败、符号链接等非普通文件都保留原观测，不据此认定已退出。
- 类型标签 `ApiConfig.tag`（小写字母数字 - _，≤16）：`normalizeApiTag` 校验，`effectiveApiTag(cfg)` 取生效值。没有 tag 字段时按来源推断：kiro 元数据 → `kiro`，codebuddy 元数据 → `wb`，普通 API 无；写成空字符串 = 用户明确清空，不再推断。下发为 `AccountEntry.apiTag`。
- `Accounts.apiTagOf(id): string | null` 原供主会话同类型自动换号用；自动换号已移除（见 quota.md），目前服务端没有调用方。tag 只用于展示与组映射，不进入委派分组 `DelegateAccountGroup` 与默认委派账号逻辑。
- `ApiAccountDialog` 新建要求地址和密钥，编辑时地址框留空，保存和取模型时省略地址沿用原值，不把脱敏来源回填为完整路径。填地址就要求重新填密钥。换凭据会换代，同源路径或密钥变化也不能漏。`saveApi` 的 `tag` 不传沿用，空字符串清空。Kiro / CodeBuddy 主账号的 baseUrl / apiKey 由 Cosyee 托管不可改（`saveApi` 拒绝），只改备注（`/api/accounts/label`）与类型（`POST /api/accounts/api-tag {account, tag}` → `Accounts.setApiTag`，卡片「类型」按钮），改标签不动凭据，但若改变生效映射仍须检查运行占用。
- 「用作主代理」：`addCodeBuddyMain` 创建时 baseUrl = 网关实际端口、apiKey = 内部 cbk_ Key、备注取 CodeBuddy 账号备注 / 昵称、tag = `wb`；已存在则复用，不覆盖用户改过的备注与类型。
- 相同 tag 可共享[组映射](model-map.md)，不等同于管理行的同族展示分组。
## 踩坑
- Kiro 套餐明明是 Pro，登录后却是 KIRO FREE、新模型报 `INVALID_MODEL_ID` → 同一邮箱的 Google 与 Builder ID 是两个独立账号，登错了身份 → 对原账号「重新登录」并换成开通套餐时的方式，不要新建。
- 新增登录错误文案要加进 `accountProbeOutput.ts` 的白名单（社交登录用 `KIRO_SOCIAL_ERRORS`），否则界面只显示「Kiro 登录失败」。
- 浏览器不可读取网关共享 Key 的安全边界不动；Kiro 的 apiKey 是 kiro.rs 客户端 Key，CodeBuddy 的是内部 cbk_ Key，手改会断。
- `modelsCustom` 看库中标记。普通 API 表单保存非空映射即单独配置，清空跟随组。旧文件残留的标签和映射不能覆盖新值。
