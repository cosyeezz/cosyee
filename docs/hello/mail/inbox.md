---
paths:
  - shared/src/mail.ts
  - server/src/mail/
  - server/src/http.ts
  - server/src/server.ts
  - web/src/ui/mail/
  - web/src/ui/popout/
  - client/src-tauri/src/panelwin.rs
---

## 概要

- 定位：通用 IMAP（应用密码 / 授权码，以及 Outlook 的微软 OAuth2 设备码登录）多账号聚合只读阅读器。支持标已读/未读、附件下载，不发信。
- 类型契约：`shared/src/mail.ts` 定义 `MailAccount`、`MailAccountInput`、`MailPreset`、`MailSummary`、`MailListResponse`、`MailMessage`、`MailTestResult` 等前后端共用类型。
- 存储与加密（`server/src/mail/crypto.ts`、`store.ts`、`vaultStore.ts`）：
  - `MailAccountStore` 抽象接口由本地 `MailStore` 与 `VaultMailStore` 共同实现；vault 未启用时使用本地 `MailStore`，目录 `<根>/mail/`（根同 `checkin`，优先 `path.dirname(opts.stateFile)` 否则 `cosyeeHome()`），文件 `key`（32 字节 Base64，0600）与 `accounts.json`（密码以 AES-256-GCM 加密为 `{ iv, tag, data }`）。
  - vault 启用后（`vault.onEnabled`），`MailService` 自动将 `accounts.json` 备份为 `accounts.json.pre-vault`，解出明文迁入 vault `mail` 类型条目（`mail.password` 经字段级密封 🔒，IMAP 登录时通过 `revealParam` 取用，`proxy` 存本机字段 `l.proxy` 不同步，幂等记录 `meta.migrated_mail`）并切换至 `VaultMailStore`；`vault.onChange(kind, ids, origin)` 收到远端条目变更时清理受影响账号缓存并关闭旧 IMAP 连接。
  - 账号列表与 agent 接口永不返回 `password` / `secret` 及网页凭据明文；网页密码与恢复码只经本人会话专用的 `POST /api/mail/accounts/:id/reveal` 按需返回（详见 credentials.md）；更新账号时 `password` 留空保持原密码不变。颜色未传时按 `MAIL_COLOR_PALETTE` 顺序分配。
- 微软 OAuth2（`server/src/mail/oauth.ts`、`remote/mail-oauth.json`）：
  - `MsOAuthManager` 实现设备码登录（`POST /oauth2/v2.0/devicecode` + 轮询 `/token`，支持 `authorization_pending`/`slow_down`/`expired_token`/`authorization_declined`/`bad_verification_code`，内存任务 15 分钟过期）、拿到 token 后先用 `accessToken` 连 IMAP 校验、到期前 5 分钟自动刷新并轮换回写 `refreshToken`（vault 键 `mail.refreshToken`，老存储同 AES-256-GCM 加密）、遇 `invalid_grant` 置 `needsReauth`；
  - `client_id`/`tenant` 优先级：设置覆盖（`getMsOverride`）> 远程 `remote/mail-oauth.json`（5s 超时，成功缓存 24h / 失败冷却 1h）> 内置常量；HTTP(S) 代理走 `HttpsProxyAgent`。
- IMAP 连接池（`server/src/mail/imap.ts`）：
  - `ImapPool` 为每账号维护懒连接 `ImapFlow`（`logger: false`，发 `clientInfo` 兼容 163），`oauth-ms` 账号用 `auth: { user, accessToken }` 并在 token 快过期时自动重连；由 `mail.imap.idle` 按账号排程空闲退出，断线下次请求重连，同账号操作通过 `getMailboxLock` 串行；支持注入 `factory` 供单测使用假客户端。
  - 预设 `MAIL_PRESETS` 均带 `guide` 分步接入指引；`formatImapError` 读取 `response`/`responseText` 并对 Outlook 未开 IMAP 与 OAuth 认证失败输出中文指引；`inlineCidImages` 支持带/不带引号、CSS `url(cid:...)`、`background="cid:..."`、尖括号及大小写不敏感匹配。
  - 代理：`proxy: 'auto'` 调 `defaultProxyUrl(process.env, await readSystemProxy(process.platform))`，非空传给 `imapflow` 的 `proxy` 选项（`imapflow` 内置支持 `http://` 与 `socks5://`）；`'none'` 直连；其他字符串原样传。
  - 消息 ID 格式 `${accountId}:${uidValidity}:${uid}`；`uidValidity` 变更时清该账号缓存，读取/标记时 `uidValidity` 不符返回 404。
- 核心服务（`server/src/mail/service.ts`、`cache.ts`、`sync.ts`、`ai.ts`、`digest.ts`）：
  - 本地 SQLite 缓存（`cache.ts`，`<mailDir>/cache.db` WAL 模式）：`messages`（含 AI 分类/摘要/重要度/验证码/事实与失败重试计数，建 `idx_messages_date`）、`bodies`（300MB 或 2000 封 LRU 淘汰）、`sync_state`、`notices`（保留最近 50 条）、`archived_messages`（纯本地归档墓碑 `(account_id, uid_validity, uid)` 含主题/发件人/时间快照）、`digests` 与 `digest_entries`（定期整理，保留最近 60 份）。`uidValidity` 变更清理账号数据与旧墓碑，删除账号级联清理；数据库打不开时整体退回内存模式。
  - 本地归档与批量（`cache.ts`、`sync.ts`、`service.ts`）：归档纯本地不动 IMAP，事务写墓碑并删 `messages`/`bodies`/`notices`；首次/增量/`fetchOlder` 构造前过滤 + `upsertMessages` 双保险，排除 `newIds`/`listPendingAi`/IMAP 搜索补充（含 agent 列表），`readMessage`/`getAttachment` 遇归档返回 410 且不写 `bodies`；`sync.ts` 保持 `uid_next` 单调递增、`service.ts` `hasMore` 计入「活跃+归档」数量防无限 `fetchOlder`。批量 `batchMessages` 支持 `ids` 或 `filter` + `dryRun`，`seen`/`unseen` 按账号分组在单次 `withMailboxLock` 传 UID 数组。
  - 定期整理（`digest.ts` `MailDigest`、`assets/references/ai-digest.md`）：`MailSettings.digest` 配置频率（`off`/`daily`/`weekly`）、北京时间时分/周几与路线；由 `mail.digest` 动态排期，复用 `checkin/time.ts` 北京时间工具，启动时若最近一个应完成周期缺失则由 `mail.digest.catchup` 延迟 2 分钟补做一次；生成前先 `ai.flush()`，排除 `promo`/`spam`（仅计数），按重要度与时间截 200 封，只用已有单封摘要（无则用 `snippet` 标「未整理」），不读正文，超 40 封按批 map-reduce 汇总，复用 `MailAi.runText`（换号/超时/记账本 `mail` 层），生成后广播 WS `mail.digest`；`getDigest` 实时按墓碑标记条目 `archived`。
  - 后台增量同步（`sync.ts`，`MailSync`）：`mail.sync` 串行同步各账号，在一轮结束后按配置间隔排期；首次拉最近 200 封及 2KB snippet，后续按 `uidNext:*` 增量拉新并用 CONDSTORE `changedSince`（或最近 200 封）刷新 flags；新邮件后台并发 2 预取正文并投递 `MailAi`；同步完成广播 `mail.synced`。IMAP 空闲断开时间动态设为 `max(5 分钟, 同步间隔 + 1 分钟)`。
  - 失败重试：同一封邮件失败两次后停止同步重试。开启整理时可用 `POST /api/mail/messages/:id/retriage`（`api.mailRetriage(id)`）重置并投递未归档邮件，返回 `{ ok: true }` 表示已入队。保存设置改变 `ai.route` 或 `ai.enabled` 时重置最近 7 天内最多 200 封未归档失败邮件的次数，启用状态下立即投递。每批模型整理结束按账号广播 `mail.synced`（`added: 0`），可重新拉取列表和详情。
  - 智能整理与通知（`ai.ts`，`MailAi`）：每批 ≤10 封、并发 ≤2，提示词由 `assets/references/ai-triage.md` 热读取并有内置兜底。自动路线走 `createClaudeOneShot(haiku)`；指定路线支持 `MAIL_AI_BACKENDS` 的全部 7 个后端，通过文本运行器传系统提示、原始邮件 JSON 和思考强度。每次尝试后清理运行器，只有被 `delegateQuota` 认出额度用尽时才换号，每批每个账号最多试一次，候选用完保留最后的模型错误。Claude 每次 60 秒，高于 low 档时 120 秒，其余后端每次 120 秒。取消和超时都结束本批模型调用。
  - 整理与选中翻译使用同一套工具限制，邮件有独立 ACP 池。用量按请求 id 去重写入账本的 `mail` 层，账号类型依次取运行器上报、账号解析和后端默认规则。模型关闭、整批调用失败或单封结果缺失时，本地验证码仍入库。列表和详情在未整理时返回 `localCodes`，失败原因见 `aiError`，成功后使用 `ai.codes`。24 小时内命中通知时按 `messageId` 去重，写库并广播 `mail.notify`。
  - 列表与正文：`listMessages` 走本地缓存分页、`category` 筛选（`all` 排除 `promo`/`spam`，`filtered` = `promo`+`spam`）、返回 `counts`/`syncedAt`；`q` 先查本地（主题/发件人/摘要片段/AI 摘要 LIKE）再由 IMAP 搜索补充（每账号最新 50 封；补充项按 `cache.matchesCategory` 过滤，未缓存的只在 `all` 出现），搜索时 `counts` 为该关键词的本地匹配数（`getCounts(ids, q)`）；前端 MailPanel 在列表顶部显示搜索状态条（搜索中 / 「q」的结果 · N 封 / 清除搜索）、高亮命中词、Esc 先清空搜索；`readMessage` 命中 `bodies` 直接返回。
  - 设置：存在 `state.json` 的 `mail` 字段（`workspaces.ts` `sanitizeMailSettings` / `getMailSettings` / `setMailSettings`）。
- HTTP 与 Agent 接口（`server/src/http.ts` `mailRoutes`）：
  - 管理/前端：`GET /api/mail/presets`、`GET/POST /api/mail/accounts`、`POST /api/mail/accounts/test`、`PUT/DELETE /api/mail/accounts/:id`、`POST /api/mail/oauth/start`、`GET /api/mail/oauth/:jobId`、`GET /api/mail/messages`（支持 `category`/`before`）、`POST /api/mail/messages/batch`、`GET /api/mail/archived`、`GET /api/mail/digests`、`GET /api/mail/digests/:id`、`POST /api/mail/digests/run`、`GET /api/mail/messages/:id`、`GET /api/mail/messages/:id/attachments/:index`、`POST /api/mail/messages/:id/seen`、`GET /api/mail/notices`、`POST /api/mail/notices/read`、`POST /api/mail/sync`、`GET/POST /api/mail/settings`。
  - Agent（`AGENT_ROUTE_PREFIXES` 已加 `'/api/mail/agent/'`）：`GET /api/mail/agent/accounts|list|read`。
- 内置技能 `cosyee:mail`（`server/src/mail/skill.ts`、`assets/SKILL.md`）：
  - 生成 `bin/cosyee-mail`、`bin/cosyee-mail.mjs`（零依赖）、`skills/mail/SKILL.md`。支持 `accounts`、`list`、`read <id>`（无 text 时 HTML 粗转纯文本，超 20000 字截断）。默认开启（已登记 `BUILTIN_SKILLS`、`ASSET_DIRS`、`SKILL_DIR_BY_NAME`、`EVOLVE_SKILL_DIRS`）。
- 前端：`web/src/ui/mail/`，工具箱 id `'mail'`（`prefs.ts`、`ToolboxMenu.tsx`、`MainApp.tsx` 的 `toggleMail`、事件 `cosyee:mail`），接口方法 `api.mail*`（`web/src/core/api.ts`），类型在 `shared/src/mail.ts`。
  - `MailPanel.tsx`：居中大模态；宽屏三栏（侧栏分类「全部/重要/验证码/账单/订阅/已过滤」含可清理分类旁「一键清理…」+「整理」入口 + 邮箱筛选 + 底部「已归档（N）/管理邮箱/设置」 / 列表 / 正文），≤1023px 侧栏收起：「选择/整理/管理邮箱/设置」移到头部，列表上方是换行的筛选行（邮箱下拉 + 分类芯片 +「已归档」芯片），≤720px 列表与正文两级切换，≤600px 全屏。列表走本地缓存（`counts`/`syncedAt` 显示在标题副行），由 `MailRow.tsx`（`div role="option"` + `.ui-checkbox`，不嵌 `<button>`）渲染，支持悬停复选框/右键/长按/头部「选择」进入多选、`mailSelection.ts` 管 Shift 连选与 Ctrl/⌘+A 全选、Esc 退出、筛选变化清空、选择工具栏（「全选当前筛选结果」走 `filter` 提交）；行右键/更多菜单与侧栏「一键清理…」走 `MailBatchDialog.tsx` 先 `dryRun` 预览命中数再执行。`initialMessageId` 打开定位邮件，`initialDigestId` 打开定位整理。数据源可注入 `MailClient`。
  - `MailArchived.tsx`：本地已归档快照列表（主题/发件人/时间），支持按邮箱筛选、多选与单条「取消归档」及分页。
  - `MailDigests.tsx`：定期整理页，左历史列表（顶部「立即整理」）+ 右详情（概览、重点与分组条目），点击条目直达邮件，已归档条目置灰不可点，每组支持「归档这组」（`mailBatch` `ids`）；≤720px 列表/详情两级切换。
  - `MailReader.tsx`：顶部 AI 卡片（磨砂浮起面，「AI 整理」小标题 + 分类，摘要放大成主角；验证码是整块可点复制的 `CodeTile` 磁贴，复制后转成功色；账单等事实网格；入场上浮错峰 + 磁贴扫光，`data-motion="reduce"` 关闭）。模型没给验证码时用 `localCodes`（小标题「本地识别」）；整理失败显示 `aiError` + 「重新整理」（`MailPanel` 调 `client.retriage`，收到 `mail.synced` 后重读邮件，有 `ai`/`aiError` 才结束转圈，3 分钟超时）；正文放 `sandbox` iframe（不许脚本）+ `srcdoc`，CSP 默认拦远程图片，「显示图片」后放开；固定宽度的邮件由阅读区按容器宽度整体缩放；附件可预览图片或下载。`mailFormat.ts` 管 srcdoc、远程图片判定、日期、分类文案。
  - `MailAccounts.tsx`：账号列表与添加 / 编辑表单（预设下拉、按邮箱后缀自动选预设、分步接入指引与可复制链接、服务器与代理折叠、测试连接，错误原文直出）；Outlook 走设备码块（显示代码 + 打开验证页 + 轮询 `oauth/:jobId`，出现后自动滚入视野），`needsReauth` 账号显示「重新登录」。
  - `MailSettings.tsx`：自动拉取间隔、自动加载远程图片、模型整理开关与路线选择、定期整理（关闭/每天/每周、时间、周几、独立路线选择与「立即整理一次」）。复用 `routeControls.tsx`，可选「自动（Haiku，省额度）」或全部账号类型的模型和思考等级，默认取后端最低档。模型按后端加载，非 Claude 走 `api.delegateModels`。提示词在「自我优化」里调。`MailCopy.tsx` 是带反馈的复制按钮。
  - `MailNotice.tsx`（挂在 `MainApp.tsx`，面板打开时 `suppressed`）：订阅 `mail.notify` 与 `mail.digest`，新通知在顶部居中横幅停留 6 秒（`FLASH_MS`），整理完成横幅点击经 `onOpenDigest` 打开整理页；收起态是贴顶边约 10px 的小拉手（避开标题栏按钮），悬停/键盘聚焦展开为「N 条邮件提醒」胶囊，点开列表最多 10 条，验证码可直接复制，点条目经 `openMailAt` 打开面板定位到该邮件。
  - 独立窗口（仅桌面客户端）：接入通用面板独立窗口能力（详见 `docs/hello/ui/panel-window.md`，`name='mail'`，路由 `/?panel=mail[&message=<id>][&digest=<id>]`，偏好键 `cz-popout-mail`）。`MailWindowApp.tsx` 处理初始 `?message=`/`?digest=` 与主窗口 `open({ messageId, digestId })` 消息；`MailPanel` 支持 `mode="window"`（跳过 `useDismiss`、无遮罩、占满窗口、头部「放回应用内」按钮）；关掉独立窗口不改偏好，只有点「放回应用内」才恢复内嵌；通知浮窗仅在内嵌面板打开时 `suppressed`，点击通知在独立窗口存活时经 `usePanelWindowChannel('mail')` 转发 `open({ messageId, digestId })` 并聚焦。
  - 预览页 `?dev=mail`（`web/src/dev/mail.tsx`，假数据，`scene=ready|empty|error|outlook|notice`、`view=digests|archived|settings`、`select=1`、`notice=pill|digest`、`window=1`、`oauth=done`）。

## 踩坑

- 邮件面板设置页选完账号类型/模型/思考等级后整个面板关闭 → `routeControls` 的 `Menu` portal 到 body 又没登记 `useDismiss` 层，面板的外部点击判定把菜单项当成面板外 → `MailPanel.tsx` 的 `TRIGGERS`（`useDismiss` 的 `ignore`）加 `.cz-menu, .ui-menu, [role="menu"], [data-radix-popper-content-wrapper]`。

- 163 邮箱要求客户端发送 IMAP `ID` 命令，否则拒访 INBOX；构造 `ImapFlow` 时需带 `clientInfo`。
- 个人 Outlook.com 已停用基本认证，必须走 OAuth2（XOAUTH2）并开启「允许设备和应用使用 IMAP」，否则认证通过后仍会报 `User is authenticated but not connected`。[Outlook 转发和 IMAP 设置](https://outlook.live.com/mail/0/options/mail/forwarding)
- 设备码的验证地址取接口返回的 `verificationUri`。直接打开该地址后手动输入代码，拼接 `?otc=` 实测会报 `invalid_request`。
