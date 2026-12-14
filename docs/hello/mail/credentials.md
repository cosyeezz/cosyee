---
paths:
  - shared/src/mail.ts
  - server/src/mail/store.ts
  - server/src/mail/vaultStore.ts
  - server/src/mail/service.ts
  - server/src/http.ts
  - server/src/browser/manager.ts
  - server/src/twofa/index.ts
  - web/src/ui/mail/MailAccounts.tsx
  - web/src/ui/mail/mailGroup.ts
  - web/src/ui/mail/useAccountOtp.ts
  - web/src/ui/mail/MailReader.tsx
  - web/src/ui/kit/SecretField.tsx
  - web/src/ui/twofa/CountdownRing.tsx
  - web/src/ui/twofa/useTwoFactorTab.ts
  - web/src/ui/twofa/TwoFactorList.tsx
---

## 概要

- **凭据模型与存储**（`shared/src/mail.ts`、`server/src/vault/types.ts`、`server/src/mail/types.ts`、`store.ts`、`vaultStore.ts`、`service.ts`）：
  - 每个邮箱账号除 IMAP 密码外，可保存两项加密凭据 `webPassword`（网页登录密码）与 `recoveryCodes`（恢复码），以及明文元数据 `webUsername`（网页登录用户名，缺省不改，空串或 null 清除，修改不重测 IMAP）、`webLoginUrl`（网页登录页地址）、`profile`（绑定的浏览器身份，空串解绑，默认 `'default'`）、`otpItemId`（关联 2FA 条目 id）、`auxEmails`（辅助邮箱列表，规范化去空白保序去重）、`recoveryEmail`（恢复邮箱）、`keepLogin`（是否开启浏览器保持登录）。对外 `MailAccount` 仅返回 `hasWebPassword` / `hasRecoveryCodes` 布尔标记与明文元数据，不返回明文凭据。
  - `MailAccountInput` 更新语义：`webPassword` / `recoveryCodes` 缺省或空串表示不改，`null` 表示清除。
  - 存储双实现：`MailAccountStore` 新增 `revealField(id, field)`。vault 模式下 `mail` 内置类型扩展 `mail.webPassword`🔒 / `mail.recoveryCodes`🔒（走 `secrets` 通道做 `vf1:` 字段级密封）与 `mail.webUsername` / `mail.webLoginUrl` / `mail.otpItemId` / `mail.auxEmails`（JSON 串）/ `mail.recoveryEmail` / `mail.keepLogin`；本地 `MailStore` 将 `{ password?, recoveryCodes? }` 经 AES-256-GCM 加密存为 `StoredMailAccount.webSecret`。
  - 迁移与更新：`MailService.migrateAndSwitchToVault` 补迁 `refreshToken`、`webPassword`、`recoveryCodes` 与上述明文元数据；`updateAccount` 的 `connChanged` 仅判断 IMAP 连接参数与 IMAP 密码，不含网页凭据和元数据，修改网页登录信息不触发重测连接与清缓存。
- **仅限本人会话的接口与填表**（`server/src/http.ts`、`server/src/browser/manager.ts`、`server/src/twofa/index.ts`）：
  - 以下三个接口均走 `assertVaultSessionOnly` 鉴权且不进 `AGENT_ROUTE_PREFIXES`，AI / agent token 调用一律返回 403：
    - `POST /api/mail/accounts/:id/reveal`：字段白名单 `MailRevealField = 'webPassword' | 'recoveryCodes'`，按需解密返回 `{ value }`，未保存返回 404。
    - `POST /api/mail/accounts/:id/fill`：字段白名单 `MailFillField = 'webPassword' | 'otp'`，服务端取网页密码或关联 2FA 当前动态码后调 `BrowserManager.insertTextAtFocus(text, profile)`，直连 CDP `Input.insertText` 插入内置浏览器当前活动标签页的聚焦 `input`/`textarea`；浏览器未运行、无聚焦可编辑输入框或焦点在 `iframe` 内均返回 409 且绝不自动启动 Chrome，日志与错误信息不含敏感值。
    - `GET /api/2fa/entries/:id/code`：调用 `TwoFaService.getCode(id)` 计算当前 TOTP（`{ code, remaining, period }`），不计入使用次数。
  - 邮件技能接口 `/api/mail/agent/*`（`accounts`/`list`/`read`）复用 `listAccounts()`，不输出任何新敏感字段。
- **前端交互与复用组件**（`web/src/ui/mail/`、`web/src/ui/kit/SecretField.tsx`、`web/src/ui/twofa/`）：
  - `MailAccounts.tsx`：按服务商分组（`mailGroup.ts` 的 `groupMailAccounts` / `matchMailProvider`：`host` 匹配 `presets`，未命中且 `authType === 'oauth-ms'` 归 Outlook，其余归「自定义 IMAP」；组序跟 `presets`、自定义在末、空组不输出；`Fold` + `useFoldOpen('mail-group:' + id, true)` 默认展开）；密码复制、查看与恢复码查看经保险箱 gate.withUnlock 按需读取，旧标签卸载后取消重试和复制、关联 2FA 时展示复制动态码 + `CountdownRing`、更多菜单（查看密码 / 打开登录页按绑定身份打开 / 填入浏览器 · 密码或动态码传目标身份 / 查看与复制恢复码）；编辑表单「网页登录」折叠区支持通过 `BrowserProfilePicker` 绑定浏览器身份（展开时按需拉取 2FA 列表）。
  - `web/src/ui/kit/SecretField.tsx`：密文字段展示组件，默认掩码，点击眼睛按需调用 `onReveal` 显示并 30 秒自动收起，支持按需复制与多行展示。
  - `web/src/ui/twofa/CountdownRing.tsx`：从 `TwoFactorPanel.tsx` 抽出，用 `rAF` 更新 `stroke-dashoffset`，供 2FA 面板、`MailAccounts` 与 `MailReader` 复用。
  - `web/src/ui/mail/useAccountOtp.ts`：按需获取并随 TOTP 周期自动刷新动态码（失败 10 秒重试），供 `MailAccounts` 与 `MailReader`（阅读页展示「该邮箱动态码」条）复用。
  - `web/src/ui/twofa/useTwoFactorTab.ts`：反查邮箱列表（`mailAccounts` prop 或 `api.mailAccounts()`），在 2FA 条目行显示关联邮箱标签。

## 踩坑

- `mail` 条目通过明文字段 `otpItemId` 引用 2FA 条目，绝不把 `login`/`otp` 类型叠加到 `mail` 条目上；否则 vault 按 `otp → mail → login` 顺序做自然键去重时会吞并条目。
- `BrowserSession.insertTextAtFocus` 必须先用 `Runtime.evaluate` 校验 `document.activeElement` 是非禁用/非只读的文本型 `INPUT`/`TEXTAREA`；焦点在 `IFRAME`/`FRAME` 内时无法直接跨帧插入，返回 409 提示用户复制后手动粘贴。

## 关键变更

- 不提供 AI 填密码命令：AI 持有完整 CDP 能力可直接读取页面输入框的值，技术上挡不住 AI 读出已填入的密码；因此查看凭据与填入浏览器均限定仅本人会话手动点按钮触发，不向 agent 开放。
