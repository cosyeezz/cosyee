---
paths:
  - shared/src/mail.ts
  - server/src/mail/routing.ts
  - server/src/mail/routingStore.ts
  - server/src/http.ts
  - server/src/server.ts
  - web/src/ui/mail/mailClient.ts
  - web/src/core/api.ts
  - web/src/ui/mail/MailAccounts.tsx
  - web/src/ui/mail/routing/
  - web/src/ui/mail/MailPanel.css
---

## 概要

- **定位**：自定义域名邮箱转发管理（Cloudflare Email Routing），挂在「管理邮箱」页最下方「自定义域名邮箱」区块；别名只在此处渲染，不进 MailRail、useMailData 的 aggregates / 账号筛选，也不进 `cosyee:mail` CLI。
- **数据源**：Cloudflare 为唯一数据源，不落本地别名库；本地只保存 API Token 与各域名默认转发邮箱（`defaultTo`，仅用于新建别名预填，单别名改转发走规则更新）：未启用保险箱时存为 0600 权限文件，启用 vault 后字段级加密；Token 不回显。不自动改 DNS/SPF，异常只提示。
- **共享类型**（`shared/src/mail.ts`）：`MailRoutingDestination`、`MailRoutingAlias`（`id/prefix/address/to/enabled/tag`，`tag` 取 CF rule `name`）、`MailRoutingDomain`、`MailRoutingOverview`（`configured/tokenValid/error/domains`）、`MailAliasInput`、`MailAliasPatch`。
- **服务端**（`server/src/mail/routing.ts` `MailRouting`、`routingStore.ts`）：
  - Token 通过 `GET /user/tokens/verify` 校验后保存（未启用 vault 为 0600 文件，启用后为 vault 字段级加密），任何响应不回显；`overview()` 列 zones（per_page=50），每 zone 拉 `/zones/{id}/email/routing` 与 `/rules?per_page=100`（排除 catch-all），按 account 合并 `/accounts/{id}/email/routing/addresses` 为 destinations；子请求 403/404（无权限 zone / address）跳过或记空，token 失效（列 zones 或任一 routing/rules/addresses 子请求返回 401）统一返回 `configured:true, tokenValid:false, error`。
  - 校验：前缀 `^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$`（转小写），保留前缀 `postmaster, abuse, admin, hostmaster, webmaster, mailer-daemon, noreply`；目的邮箱格式；同域重复报错。创建目的邮箱未验证时先 `POST addresses` 触发验证邮件并提示；更新转发目标同样要求已验证。请求走全局 fetch（自动走代理），不另建 agent。
- **HTTP 路由**（`server/src/http.ts` `mailRoutes`，沿用锁校验，不进 `AGENT_ROUTE_PREFIXES`）：
  - `GET /api/mail/routing` → overview
  - `PUT /api/mail/routing/token { apiToken }` → 校验保存并返回 overview
  - `DELETE /api/mail/routing/token` → `{ ok: true }`
  - `PUT /api/mail/routing/domains/:zoneId/default { email }` → `{ ok: true }`
  - `POST /api/mail/routing/domains/:zoneId/aliases` → `MailRoutingAlias`
  - `PATCH /api/mail/routing/domains/:zoneId/aliases/:ruleId` → `MailRoutingAlias`
  - `DELETE /api/mail/routing/domains/:zoneId/aliases/:ruleId` → `{ ok: true }`
- **Token 权限**：Cloudflare API Token 需 `Zone:Read`、`Email Routing:Edit`、`Email Routing Addresses:Edit`。
- **前端数据流**：`web/src/ui/mail/mailClient.ts` `MailClient` 与 `defaultClient` 暴露 `routingOverview / routingSaveToken / routingClearToken / routingSetDomainDefault / routingCreateAlias / routingUpdateAlias / routingDeleteAlias`；`web/src/core/api.ts` 对应 `api.mailRouting*`（`req` 自动附带 vault 解锁头）；dev mock 在 `web/src/dev/mail.tsx`（`?scene=empty` 未配置，其余场景含演示域名与别名，Token 填 `bad` 模拟失败，断开后重新连接恢复初始演示 overview）。`web/src/ui/mail/routing/useMailRouting.ts` 负责加载 / 刷新 / busy / 错误与写操作后的局部更新（新建 / 更新 / 删除别名、设置默认转发都直接用服务端返回或入参局部改 overview，不重拉；只有断开 Token 后重拉 overview）；`domainHealth()` 把 `ready/enabled` 判为已生效、`misconfigured` 为配置异常并带 errors 原文、其余为未开启。
- **界面**（`web/src/ui/mail/routing/`，样式追加在 `MailPanel.css` `.cz-routing*` / `.cz-domain-card*` / `.cz-alias-card*`，不复用 memo CSS）：
  - `MailRoutingSection.tsx`：由 `MailAccounts.tsx` 底部挂载（`data` 传入 `accounts/navigate/pickAcct`）。未配置引导卡：权限说明 + `TextField type="password"` +「连接 Cloudflare」+ 错误内联（说明 Token 只保存在本机、启用保险箱时加密存储）；`configured` 但 `tokenValid` 为 false（Token 失效）时显示错误与重新连接表单，并额外提供「断开连接」清除本地 Token；已配置：标题 + 刷新 + 更多菜单（更换 Token / 断开连接确认），每域名一张 `.cz-domain-card`（域名、`StatusDot` 状态、errors 列表、「新建邮箱」、默认转发行可从已验证 destinations 下拉或手填保存、`AliasCard` 网格）。
  - `AliasCard.tsx`：标题 `tag || prefix`，副标题状态点（启用绿 / 停用灰 / 域名异常警示）+ 完整地址 · 转发至 to · 标签；操作「账号」复制地址、「转发至」复制目的邮箱、「打开收件箱」在 `data.accounts` 按 email 不区分大小写匹配 alias.to，命中则 `navigate('inbox')` + `pickAcct(id)`，未配置时置灰 `title="接收邮箱尚未在 Cosyee 邮件中配置"`；更多菜单编辑标签/转发目标（含已验证目的地下拉；别名有多个转发目标时提示保存后只保留所填目标）、停用/启用、删除确认 `Dialog`。
  - `AliasCreateDialog.tsx`：`Dialog` + `TextField`（后缀 `@域名`）+「生成」按钮 + 实时预览 `prefix@domain`、标签、转发至（默认 `domain.defaultTo`，可改或选已验证目的地）；前端校验前缀格式与保留名，服务端错误内联；成功后关闭对话框，并用返回的 `MailRoutingAlias` 局部更新列表（不重拉 overview，域名无默认转发时顺手把本次目的邮箱记为 `defaultTo`）。
  - `nameGen.ts`：静态英文名（60）与姓氏（50）表生成 `first` 或 `first.last` 小写前缀，避开已有前缀与保留名，随机函数可注入（`generatePrefix(existing, { random, attempts })`），`validatePrefix()` 供对话框校验；多次碰撞后追加数字后缀。
  - 转发到已有接收邮箱的邮件照常经 IMAP 同步显示，无需改动 `useMailData` / `MailList`。

## 踩坑

- CF rules 响应 `errors` 为对象数组且可能为空，overview 需把 `errors[].message` 摊平为字符串数组并在界面直出原文。
- catch-all 规则 `matcher.type === 'all'` 不计入别名；`forward` action 的 `value` 兼容 string 或 string[]。
- 未验证的目的邮箱不能直接创建别名：服务端先触发验证邮件再报错，前端必须把服务端错误原样展示。

## 关键变更

- 新增该功能时未做真实 Cloudflare 写操作验证（凭据未配置），以 mock fetch 与界面 mock 验证；真实响应字段以实际调用为准。
