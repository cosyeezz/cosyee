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
  - vault 启用后（`vault.onEnabled`），`MailService` 自动将 `accounts.json` 备份为 `accounts.json.pre-vault`，解出明文迁入 vault `mail` 类型条目（`mail.password` 经字段级密封 🔒，IMAP 登录时通过 `revealParam` 取用，忽略旧代理字段，幂等记录 `meta.migrated_mail`）并切换至 `VaultMailStore`；`vault.onChange(kind, ids, origin)` 收到远端条目变更时清理受影响账号缓存并关闭旧 IMAP 连接。
  - 账号列表与 agent 接口永不返回 `password` / `secret` 及网页凭据明文；网页密码与恢复码只经本人会话专用的 `POST /api/mail/accounts/:id/reveal` 按需返回（详见 credentials.md）；更新账号时 `password` 留空保持原密码不变。颜色未传时按 `MAIL_COLOR_PALETTE` 顺序分配。
- 微软 OAuth2（`server/src/mail/oauth.ts`、`remote/mail-oauth.json`）：
  - `MsOAuthManager` 实现设备码登录（`POST /oauth2/v2.0/devicecode` + 轮询 `/token`，支持 `authorization_pending`/`slow_down`/`expired_token`/`authorization_declined`/`bad_verification_code`，内存任务 15 分钟过期）、拿到 token 后先用 `accessToken` 连 IMAP 校验、到期前 5 分钟自动刷新并轮换回写 `refreshToken`（vault 键 `mail.refreshToken`，老存储同 AES-256-GCM 加密）、遇 `invalid_grant` 置 `needsReauth`；
  - `client_id`/`tenant` 优先级：设置覆盖（`getMsOverride`）> 远程 `remote/mail-oauth.json`（5s 超时，成功缓存 24h / 失败冷却 1h）> 内置常量；OAuth 请求走全局 fetch。
- IMAP 连接池（`server/src/mail/imap.ts`）：
  - `ImapPool` 为每账号维护懒连接 `ImapFlow`（`logger: false`，发 `clientInfo` 兼容 163），`oauth-ms` 账号用 `auth: { user, accessToken }` 并在 token 快过期时自动重连；由 `mail.imap.idle` 按账号排程空闲退出，断线下次请求重连，同账号操作通过 `getMailboxLock` 串行；支持注入 `factory` 供单测使用假客户端。
  - 预设 `MAIL_PRESETS` 均带 `guide` 分步接入指引，iCloud 按 icloud.com、me.com、mac.com 匹配，使用完整邮箱地址与 App 专用密码；`formatImapError` 读取 `response`/`responseText` 并对 Outlook 未开 IMAP 与 OAuth 认证失败输出中文指引；`inlineCidImages` 支持带/不带引号、CSS `url(cid:...)`、`background="cid:..."`、尖括号及大小写不敏感匹配。
  - IMAP 连接通过 gatewayUrl() 使用内置网关。旧账号 proxy 字段读取时忽略，不允许按账号直连或覆盖上游。
  - 消息 ID 格式 `${accountId}:${uidValidity}:${uid}`；`uidValidity` 变更时清该账号缓存，读取/标记时 `uidValidity` 不符返回 404。
- 核心服务（`server/src/mail/service.ts`、`cache.ts`、`sync.ts`、`ai.ts`、`digest.ts`）：
  - 本地 SQLite 缓存（`cache.ts`，`<mailDir>/cache.db` WAL 模式）：`messages`（含 AI 分类/摘要/重要度/验证码/事实与失败重试计数，建 `idx_messages_date`）、`bodies`（300MB 或 2000 封 LRU 淘汰）、`sync_state`、`notices`（保留最近 50 条）、`archived_messages`（纯本地归档墓碑 `(account_id, uid_validity, uid)` 含主题/发件人/时间快照）、`digests` 与 `digest_entries`（定期整理，保留最近 60 份）。`uidValidity` 变更清理账号数据与旧墓碑，删除账号级联清理；数据库打不开时整体退回内存模式。
  - 本地归档与批量（`cache.ts`、`sync.ts`、`service.ts`）：归档纯本地不动 IMAP，事务写墓碑并删 `messages`/`bodies`/`notices`；首次/增量/`fetchOlder` 构造前过滤 + `upsertMessages` 双保险，排除 `newIds`/`listPendingAi`/IMAP 搜索补充（含 agent 列表），`readMessage`/`getAttachment` 遇归档返回 410 且不写 `bodies`；`sync.ts` 保持 `uid_next` 单调递增、`service.ts` `hasMore` 计入「活跃+归档」数量防无限 `fetchOlder`。批量 `batchMessages` 支持 `ids` 或 `filter` + `dryRun`，`seen`/`unseen` 按账号分组在单次 `withMailboxLock` 传 UID 数组。
  - 定期整理（`digest.ts` `MailDigest`、`assets/references/ai-digest.md`）：`MailSettings.digest` 配置频率（`off`/`daily`/`weekly`）、北京时间时分/周几与路线；由 `mail.digest` 动态排期，复用 `checkin/time.ts` 北京时间工具，启动时若最近一个应完成周期缺失则由 `mail.digest.catchup` 延迟 2 分钟补做一次；生成前先 `ai.flush()`，排除 `promo`/`spam`（仅计数），按重要度与时间截 200 封，只用已有单封摘要（无则用 `snippet` 标「未整理」），不读正文，超 40 封按批 map-reduce 汇总，复用 `MailAi.runText`（换号/超时/记账本 `mail` 层），生成后广播 WS `mail.digest`；`getDigest` 实时按墓碑标记条目 `archived`。
  - 后台增量同步（`sync.ts`，`MailSync`）：`mail.sync` 串行同步各账号，在一轮结束后按配置间隔排期；首次拉最近 200 封及 2KB snippet，同一 UIDVALIDITY 下，邮箱非空且上次 UIDNEXT 为正时，若当前 UIDNEXT 缺失、增大或邮件数增加，就从上次 UIDNEXT 拉到 `*`，跳过无效、低于下限或重复的 UID 以及已归档邮件。另用 CONDSTORE `changedSince`（或最近 200 封）刷新 flags；新邮件后台并发 2 预取正文并投递 `MailAi`；同步完成广播 `mail.synced`。IMAP 空闲断开时间动态设为 `max(5 分钟, 同步间隔 + 1 分钟)`。
  - 手动收信：复用已选邮箱时 EXISTS 增加仍可能沿用旧 UIDNEXT。`imap.ts` 在邮箱锁内调用 `mailboxOpen`，同名也重新 SELECT，UIDVALIDITY 换代按首次同步重建。旧版可能已记录增长后的邮件数却漏拉新信，所以同代非空且有旧游标时，即使数量和 UIDNEXT 均未增长也用 `UID FETCH n:* (UID)` 核对，n 为上次 UIDNEXT。忽略低于 n 的末封旧信，命中新 UID 才补拉邮件头和片段。核实失败返回错误并保留游标。同账号并发手动请求共用结果，遇正在进行的定时同步则排在其后核实一次。
  - `POST /api/mail/sync` 带 `wait: true` 等待所选账号（聚合时为全部）的新增数或错误，旧客户端省略时立即响应。`useMailData.ts` 按当前筛选重读列表，丢弃过期响应。推送只触发更新，不能提前结束收信。部分或全部失败会提示，30 秒超时后后台可能仍在同步。 列表或详情到达后，阅读区按邮件 ID 补入验证码，保留正文、附件和已有 AI 结果。重整响应校验当前会话、邮件 ID 和请求序号，防止旧响应覆盖详情。
  - 本地验证码（`localCodes.ts`）：入库先查主题和片段，正文到达逐封检查前 16384 字符，未命中由 `MailAi` 补查完整正文。已分类但无码时只更新 `codes`，触发刷新和通知，不再调用模型。关闭模型仍可本地识别，模型返回时按值去重合并最新缓存，本地结果在前。未整理的详情用 `localCodes`，列表临时标记不写回分类。验证码筛选与计数包含 `code` 及未被过滤的含码邮件。按验证码筛选批量归档时，预览和执行仅匹配原分类 `code`，显式指定 ID 仍按所选邮件归档。
  - 单封 AI 整理重试：同步后每账号从 `listPendingAi` 补投最多 50 封。整理失败累计两次后停止自动补投，IMAP 收信照常。开启整理时可用 `POST /api/mail/messages/:id/retriage`（`api.mailRetriage(id)`）重置并投递未归档邮件，返回 `{ ok: true }` 表示已入队。保存设置改变 `ai.route` 或 `ai.enabled` 时重置最近 7 天内最多 200 封未归档失败邮件的次数，启用状态下立即投递。每批模型整理结束按账号广播 `mail.synced`（`added: 0`），可重新拉取列表和详情。
  - 智能整理与通知（`ai.ts`，`MailAi`）：每批 ≤10 封、并发 ≤2，提示词由 `assets/references/ai-triage.md` 热读取并有内置兜底。自动路线走 `createClaudeOneShot(haiku)`；指定路线支持 `MAIL_AI_BACKENDS` 的全部 7 个后端，通过文本运行器传系统提示、原始邮件 JSON 和思考强度。每次尝试后清理运行器，只有被 `delegateQuota` 认出额度用尽时才换号，每批每个账号最多试一次，候选用完保留最后的模型错误。Claude 每次 60 秒，高于 low 档时 120 秒，其余后端每次 120 秒。取消和超时都结束本批模型调用。
  - 整理与选中翻译使用同一套工具限制，邮件有独立 ACP 池。用量按请求 id 去重写入账本的 `mail` 层，账号类型依次取运行器上报、账号解析和后端默认规则。整理失败原因见 `aiError`。仅通知 24 小时内的邮件。写通知时在同一事务置 `messages.notice_sent`，按邮件持久去重，广播 `mail.notify`。升级时只能为仍在库的通知回填标记，旧版已淘汰的通知可能重发一次。标记不存验证码，通知超出最近 50 条被淘汰后仍有效，随邮件归档、账号清除或 UIDVALIDITY 换代删除。保险箱锁定时每条仅带 `count: 1`，不含通知正文。设主密码后账号列表与更新、邮件与附件、归档、通知和摘要读取需解锁，后台同步和持代理令牌的读取不受影响。
  - 列表与正文：`listMessages` 走本地缓存分页、`category` 筛选（`all` 排除 `promo`/`spam`，`filtered` = `promo`+`spam`）、返回 `counts`/`syncedAt`。面板和 CLI 搜索（`q`）先并行查 IMAP（每账号最新 50 封），再读本地列表和计数，按邮件 ID 合并去重并排除归档。搜索 `counts` 以本地关键词匹配（主题、发件人、片段、AI 摘要）为准。仅对已缓存、仅由 IMAP 命中且符合验证码筛选的邮件，在 `all` 和 `code` 各补计一次。未缓存的命中只在 `all` 显示，不计数。前端 MailList 在列表顶部显示搜索状态条（搜索中 / 「q」的结果 · N 封 / 清除搜索）、高亮命中词、Esc 先清空搜索；`readMessage` 命中 `bodies` 直接返回。
  - 设置：存在 `state.json` 的 `mail` 字段（`workspaces.ts` `sanitizeMailSettings` / `getMailSettings` / `setMailSettings`）。
- HTTP 与 Agent 接口（`server/src/http.ts` `mailRoutes`）：
  - 管理/前端：`GET /api/mail/presets`、`GET/POST /api/mail/accounts`、`POST /api/mail/accounts/test`、`PUT/DELETE /api/mail/accounts/:id`、`POST /api/mail/oauth/start`、`GET /api/mail/oauth/:jobId`、`GET /api/mail/messages`（支持 `category`/`before`）、`POST /api/mail/messages/batch`、`GET /api/mail/archived`、`GET /api/mail/digests`、`GET /api/mail/digests/:id`、`POST /api/mail/digests/run`、`GET /api/mail/messages/:id`、`GET /api/mail/messages/:id/attachments/:index`、`POST /api/mail/messages/:id/seen`、`GET /api/mail/notices`、`POST /api/mail/notices/read`、`POST /api/mail/sync`、`GET/POST /api/mail/settings`。
  - Agent（`AGENT_ROUTE_PREFIXES` 已加 `'/api/mail/agent/'`）：`GET /api/mail/agent/accounts|list|read`。CLI 普通 `list` 读 SQLite，未同步账号先等首次同步。`list --refresh` 等目标账号同步后再查列表。非空 `--q` 优先走搜索，即使带 `--refresh` 也不先同步。仅内存回退时搜索直接查 IMAP，普通列表复用 60 秒缓存，刷新或加载更多绕过缓存。
- 内置技能 `cosyee:mail`（`server/src/mail/skill.ts`、`assets/SKILL.md`）：
  - 生成 `bin/cosyee-mail`、`bin/cosyee-mail.mjs`（零依赖）、`skills/mail/SKILL.md`。支持 `accounts`、`list`、`read <id>`（无 text 时 HTML 粗转纯文本，超 20000 字截断）。默认开启（已登记 `BUILTIN_SKILLS`、`ASSET_DIRS`、`SKILL_DIR_BY_NAME`、`EVOLVE_SKILL_DIRS`）。
- 前端：`web/src/ui/mail/`，工具箱 id `'mail'`（`prefs.ts`、`ToolboxMenu.tsx`、`MainApp.tsx` 的 `toggleMail`、事件 `cosyee:mail`），接口方法 `api.mail*`（`web/src/core/api.ts`），类型在 `shared/src/mail.ts`。
  - `MailTab.tsx` 接入 VaultHub，未解锁不挂载，generation 改变时重建。头部收信、设置与未读红点由 `useMailData.ts` 注册，通知按 target.seq 定位 messageId 或 digestId。MailRail 邮箱栏和 MailList 列表在中屏一起进入抽屉。手机列表以两个下拉框组合筛选邮箱与分类，通过「邮箱操作」进入整理、归档、管理邮箱和可用的批量清理。邮箱栏、选项和管理页按邮箱域名加载本地图标。分类含已过滤，验证码、订阅、已过滤可一键清理。搜索防抖 400ms，列表底部显示同步与未读信息。MailDetail 承载正文、整理、归档、邮箱管理和设置。由 `MailRow.tsx`（`div role="option"` + `.ui-checkbox`，不嵌 `<button>`）渲染，支持悬停复选框/右键/长按/头部「选择」进入多选、`mailSelection.ts` 管 Shift 连选与 Ctrl/⌘+A 全选、Esc 退出、筛选变化清空、选择工具栏（「全选当前筛选结果」走 `filter` 提交）；行右键/更多菜单与侧栏「一键清理…」走 `MailBatchDialog.tsx` 先 `dryRun` 预览命中数再执行。`mailClient.ts` 导出可注入的 MailClient。
  - `MailArchived.tsx`：本地已归档快照列表（主题/发件人/时间），支持按邮箱筛选、多选与单条「取消归档」及分页。
  - `MailDigests.tsx`：定期整理页，右栏内历史列表（顶部「立即整理」）和详情（概览、重点与分组条目），点击条目直达邮件，已归档条目置灰不可点，每组支持「归档这组」（`mailBatch` `ids`），列表/详情两级切换。
  - `MailReader.tsx`：顶部 AI 卡片（磨砂浮起面，「AI 整理」小标题 + 分类，摘要放大成主角；验证码是整块可点复制的 `CodeTile` 磁贴，复制后转成功色；账单等事实网格；入场上浮错峰 + 磁贴扫光，`data-motion="reduce"` 关闭）。模型没给验证码时用 `localCodes`（小标题「本地识别」）；整理失败显示 `aiError` + 「重新整理」（`useMailData` 调 `client.retriage`，收到 `mail.synced` 后重读邮件，有 `ai`/`aiError` 才结束转圈，3 分钟超时）；正文放 `sandbox` iframe（不许脚本）+ `srcdoc`，CSP 默认拦远程图片，「显示图片」后放开；固定宽度的邮件由阅读区按容器宽度整体缩放；附件经 api.mailAttachment 用解锁头获取 Blob，令牌不进 URL。切换邮件、上锁或卸载会中止请求并释放预览对象 URL，下载在触发后释放。`mailFormat.ts` 管 srcdoc、远程图片判定、日期、分类文案。
  - `MailAccounts.tsx`：账号列表与添加 / 编辑表单（预设下拉、按邮箱后缀自动选预设、分步接入指引与可复制链接、服务器设置折叠、测试连接，错误原文直出）；Outlook 走设备码块（显示代码 + 打开验证页 + 轮询 `oauth/:jobId`，出现后自动滚入视野），`needsReauth` 账号显示「重新登录」。
  - `MailSettings.tsx`：自动拉取间隔、自动加载远程图片、模型整理开关与路线选择、定期整理（关闭/每天/每周、时间、周几、独立路线选择与「立即整理一次」）。复用 `routeControls.tsx`，可选「自动（Haiku，省额度）」或全部账号类型的模型和思考等级，默认取后端最低档。模型按后端加载，非 Claude 走 `api.delegateModels`。提示词在「自我优化」里调。`MailCopy.tsx` 是带反馈的复制按钮。
  - `MailNotice.tsx`（挂在 `MainApp.tsx`，面板打开时 `suppressed`）：订阅 `mail.notify` 与 `mail.digest`，新通知在顶部居中横幅停留 6 秒（`FLASH_MS`），整理完成横幅点击经 `onOpenDigest` 打开整理页；收起态是贴顶边约 10px 的小拉手（避开标题栏按钮），悬停/键盘聚焦展开为「N 条邮件提醒」胶囊，点开列表最多 10 条，验证码可直接复制，点条目经 `openHub({ tab: 'mail', messageId })`（`onOpen`）打开面板定位到该邮件，整理完成横幅经 `onOpenDigest` 调 `openHub({ tab: 'mail', digestId })`（`MainApp.tsx` 4241-4243）。
  - 桌面独立窗口由保险箱统一处理，`vault/hub/windowTarget.ts` 解析 tab=mail 的 message / digest 参数，旧 `?panel=mail` 由 MailWindowApp 兼容。预览 `?dev=vault-hub-live&tab=mail` 可加 `&messageId=a3:1:998` 看附件，或 `&digestId=dg-daily-1` 看整理。
  - 预览页 `?dev=mail`（`web/src/dev/mail.tsx`，假数据，`scene=ready|empty|error|outlook|notice`、`view=digests|archived|settings`、`select=1`、`notice=pill|digest`、`window=1`、`oauth=done`）。

## 踩坑

- 保险箱由 VaultHub 统一处理 Esc 与遮罩，邮件设置页的菜单会挂到 body，避免重复注册面板外部点击关闭。

- 163 邮箱要求客户端发送 IMAP `ID` 命令，否则拒访 INBOX；构造 `ImapFlow` 时需带 `clientInfo`。
- 个人 Outlook.com 已停用基本认证，必须走 OAuth2（XOAUTH2）并开启「允许设备和应用使用 IMAP」，否则认证通过后仍会报 `User is authenticated but not connected`。[Outlook 转发和 IMAP 设置](https://outlook.live.com/mail/0/options/mail/forwarding)
- 设备码的验证地址取接口返回的 `verificationUri`。直接打开该地址后手动输入代码，拼接 `?otc=` 实测会报 `invalid_request`。
