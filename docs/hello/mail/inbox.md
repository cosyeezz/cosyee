---
paths:
  - shared/src/mail.ts
  - server/src/mail/
  - server/src/http.ts
  - server/src/server.ts
---

## 概要

- 定位：通用 IMAP（应用密码 / 授权码）多账号聚合只读阅读器。支持标已读/未读，不发信、不做 Gmail OAuth、不复用 2FA 保管库、不做后台定时全量同步。
- 类型契约：`shared/src/mail.ts` 定义 `MailAccount`、`MailAccountInput`、`MailPreset`、`MailSummary`、`MailListResponse`、`MailMessage`、`MailTestResult` 等前后端共用类型。
- 存储与加密（`server/src/mail/crypto.ts`、`store.ts`、`vaultStore.ts`）：
  - `MailAccountStore` 抽象接口由本地 `MailStore` 与 `VaultMailStore` 共同实现；vault 未启用时使用本地 `MailStore`，目录 `<根>/mail/`（根同 `checkin`，优先 `path.dirname(opts.stateFile)` 否则 `cosyeeHome()`），文件 `key`（32 字节 Base64，0600）与 `accounts.json`（密码以 AES-256-GCM 加密为 `{ iv, tag, data }`）。
  - vault 启用后（`vault.onEnabled`），`MailService` 自动将 `accounts.json` 备份为 `accounts.json.pre-vault`，解出明文迁入 vault `mail` 类型条目（`mail.password` 经字段级密封 🔒，IMAP 登录时通过 `revealParam` 取用，`proxy` 存本机字段 `l.proxy` 不同步，幂等记录 `meta.migrated_mail`）并切换至 `VaultMailStore`；`vault.onChange(kind, ids, origin)` 收到远端条目变更时清理受影响账号缓存并关闭旧 IMAP 连接。
  - 对外接口永不返回 `password` / `secret`；更新账号时 `password` 留空保持原密码不变。颜色未传时按 `MAIL_COLOR_PALETTE` 顺序分配。
- IMAP 连接池（`server/src/mail/imap.ts`）：
  - `ImapPool` 为每账号维护懒连接 `ImapFlow`（`logger: false`，发 `clientInfo` 兼容 163），空闲 5 分钟自动退出，断线下次请求重连，同账号操作通过 `getMailboxLock` 串行；支持注入 `factory` 供单测使用假客户端。
  - 代理：`proxy: 'auto'` 调 `defaultProxyUrl(process.env, await readSystemProxy(process.platform))`，非空传给 `imapflow` 的 `proxy` 选项（`imapflow` 内置支持 `http://` 与 `socks5://`）；`'none'` 直连；其他字符串原样传。
  - 消息 ID 格式 `${accountId}:${uidValidity}:${uid}`；`uidValidity` 变更时清该账号缓存，读取/标记时 `uidValidity` 不符返回 404。
- 核心服务（`server/src/mail/service.ts`）：
  - 列表：每账号取 INBOX 最新 `window` 封（默认 50，`more=1` 每次 +50，上限 500），缓存 60 秒（`refresh=1` 强刷），同时 `STATUS` 取未读数填 `unread`。聚合按 `date` 倒序分页，单账号失败写入 `errors` 不影响其他账号。
  - 搜索（`q=`）：Gmail（`imap.gmail.com` 或含 `X-GM-EXT-1`）用 `{ gmraw: q }`，其他用 `{ or: [{subject},{from},{body}] }`，取最新 50 封、不入缓存。
  - 正文：`fetchOne(uid, { source: true })` → `mailparser` `simpleParser`；`cid:` 内嵌图转为 `data:` URI 写进 `html`；打开正文自动加 `\Seen` 并同步更新缓存与 `unread`。
- HTTP 与 Agent 接口（`server/src/http.ts` `mailRoutes`）：
  - 管理/前端：`GET /api/mail/presets`、`GET/POST /api/mail/accounts`、`POST /api/mail/accounts/test`、`PUT/DELETE /api/mail/accounts/:id`、`GET /api/mail/messages`、`GET /api/mail/messages/:id`、`POST /api/mail/messages/:id/seen`。
  - Agent（`AGENT_ROUTE_PREFIXES` 已加 `'/api/mail/agent/'`）：`GET /api/mail/agent/accounts|list|read`。
- 内置技能 `cosyee:mail`（`server/src/mail/skill.ts`、`assets/SKILL.md`）：
  - 生成 `bin/cosyee-mail`、`bin/cosyee-mail.mjs`（零依赖）、`skills/mail/SKILL.md`。支持 `accounts`、`list`、`read <id>`（无 text 时 HTML 粗转纯文本，超 20000 字截断）。默认开启（已登记 `BUILTIN_SKILLS`、`ASSET_DIRS`、`SKILL_DIR_BY_NAME`、`EVOLVE_SKILL_DIRS`）。
- 前端：`web/src/ui/mail/`，工具箱 id `'mail'`（`prefs.ts`、`ToolboxMenu.tsx`、`MainApp.tsx` 的 `toggleMail`、事件 `cosyee:mail`），接口方法 `api.mail*`（`web/src/core/api.ts`），类型在 `shared/src/mail.ts`。
  - `MailPanel.tsx`：居中大模态；宽屏三栏（账号筛选 / 列表 / 正文），≤1023px 账号筛选改成列表上方芯片行，≤720px 列表与正文两级切换，≤600px 全屏。数据源可注入 `MailClient`。
  - `MailReader.tsx`：正文放 `sandbox` iframe（不许脚本）+ `srcdoc`，CSP 默认拦远程图片，「显示图片」后放开；无 HTML 时显示纯文本。`mailFormat.ts` 管 srcdoc、远程图片判定、日期。
  - `MailAccounts.tsx`：账号列表与添加 / 编辑表单（预设下拉、按邮箱后缀自动选预设、服务器与代理折叠、测试连接，错误原文直出）。
  - 预览页 `?dev=mail`（`web/src/dev/mail.tsx`，假数据，`scene=ready|empty|error`）。

## 踩坑

- 163 邮箱要求客户端发送 IMAP `ID` 命令，否则拒访 INBOX；构造 `ImapFlow` 时需带 `clientInfo`。
- 个人 Outlook.com 已停用基本认证，应用密码可能无法连接，需在预设 `note` 与 SKILL.md 中明确提示。
