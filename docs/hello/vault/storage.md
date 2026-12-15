---
paths:
  - server/src/vault/
  - shared/src/vault.ts
  - server/src/twofa/
  - server/src/mail/
  - scripts/cosyee-vault-decrypt.mjs
  - server/src/claude/manager.ts
  - server/src/engine/kit/mcpBridge.ts
  - server/src/http.ts
  - server/src/server.ts
---

# 通用加密存储 vault（第二版：类型模型）

## 概要

提供零原生依赖的通用加密存储层（`server/src/vault/`），以「类型模型」管理多类型敏感数据（内置 `login` / `otp` / `note` / `mail`，支持自定义类型与条目多类型叠加），提供两层加密（整行加密 + 字段级密封）、分片远端同步（GitHub 私有仓库 `cosyee-vault`）与 tailnet 跨机实时同步。

- **类型模型与标签定义**（`types.ts`、`db.ts`）：
  - 本地 `<dataHome>/vault/vault.db`（WAL，`meta.schema === '2'`，非 2 或含旧 `records` 表启动报 `VaultSchemaError` 进入 `error` 状态不做自动转换），表结构为 `vault_types`、`vault_items`、`vault_tags`（含 `rev` 乐观锁列）、`history`、`sync_files`、`meta`。
  - 内置类型 `login`（`login.url`/`login.username`/`login.password`🔒）、`otp`（别名 `2FA`/`TOTP`/`两步验证`；`otp.seed`🔒/`otp.algorithm`/`otp.digits`/`otp.period`）、`note`（无类型参数，正文在基础字段 `f.note`）、`mail`（`mail.address`/`mail.host`/`mail.port`/`mail.secure`/`mail.user`/`mail.password`🔒/`mail.mailbox`/`mail.webPassword`🔒/`mail.recoveryCodes`🔒/`mail.webLoginUrl`/`mail.otpItemId`/`mail.auxEmails`/`mail.recoveryEmail`/`mail.keepLogin`）；每次启动按参数并集升级，禁止删参数或改 key，未知参数 `kind` 按 `text` 处理。
  - `vault_tags` 存放普通标签（`kind='tag'`）与分组树（`kind='group'`），字段按 HLC 合并、删除走墓碑，随 `types.json` 同步；分组路径用 `/` 拼接，段内 `\`→`\\`、`/`→`\/`（`joinTagPath`/`splitTagPath`）。
- **加密与字段级密封**（`crypto.ts`、`fieldcrypt.ts`、`keystore.ts`）：
  - 32 字节随机数据密钥 `K`（永不上传 GitHub），`kid = HMAC-SHA256(K, "cosyee-vault-kid")` 前 8 字节十六进制；恢复码为 14 组 × 4（Base32 + 4 字符 `SHA-256(K)` 校验码）。Windows 经 DPAPI 存 `key.dpapi`，其他平台存 0600 `key`。
  - 两层加密：SQLite 行 `body` 用 `K` 做 AES-256-GCM 加密；敏感参数（`secret` 与 `otp-seed`）与敏感自定义字段写入前另以 `K_field = HKDF-SHA256(K, info="cosyee-vault-field")` 密封为 `"vf1:" + base64url(iv‖ct‖tag)`，AAD 绑定 `vault-field|<itemId>|<fieldKey>`。内存缓存、历史、信箱载荷与远端密文里均只存密封串，列表/详情接口对 🔒 只返回 `{ has: boolean }`，仅 `VaultService.revealParam(id, key)` 能解封。
- **合并与自然键去重**（`hlc.ts`、`merge.ts`）：
  - HLC `<13位毫秒>-<4位hex计数>-<deviceId>` 字典序可比；条目 `f`/`p`/`x`/`u` 逐键 LWW，`t`/`g` 逐元素 0/1 LWW，计数器每设备取大求和，`l` 本机字段不同步；类型 `params` 按并集收敛；删除与复活按 `del` 与内容最大 HLC 比较。
  - 自然键去重按 `otp → mail → login` 顺序，`nk` 存 HKDF 子密钥 HMAC；`otp` 键不同而 `login` 键相同绝不合并；合入规范条目时重密封 `vf1:` 绑定新 `itemId`。
- `vault.sync` 每小时同步远端，`vault.snapshot` 每 6 小时检查每日快照和回收站。新设备立即发出密钥请求，之后由 `vault.key.request` 每 60 秒重试，首次达到 30 分钟时停止。`twofa.sync` 每小时同步旧仓库，迁移至保险箱时注销。
- **分片远端同步与 24h 通知门闩**（`remote.ts`、`service.ts`）：
  - 私有仓库 `<login>/cosyee-vault` 布局：`manifest.json`（明文 `{ format: 'cosyee-vault', schema: 2, shards: 16 }`）+ `types.json` + `items-00.json`…`items-15.json`（分片号 = `SHA-256(id)[0] mod shards`，空分片不建文件）+ `README.md` + `decrypt.mjs`。
  - 同步先 `listContents` 只拉 SHA 变化或本地标脏的文件，提交信息 `sync <file>`；保留 SHA 冲突重试 3 次、损坏覆盖、不同 `kid` 报错不覆盖、900 KB 上限、仓库重建、公开仓库中止。
  - 任一文件（含 `gh` 未登录）连续失败满 24h 置 `alert: true`；服务端用 `meta.alert_notified_since` 门闩保证同一次连续失败只在首次满足时广播 `{ t: 'vault.changed', alert: true, notify: true }`，恢复成功后清门闩。
- **跨机同步与协议版本**（`peers.ts`、`server/src/collab/peers.ts`、`server/src/http.ts`）：
  - `/api/collab/info` 与 `CollabPeers.selfPeer` 的 `vault` 升为 `2`；`vault.*` 邮件与密钥下发只面向 `vault === 2` 的对端；`vault.change` 按文件（`types` / `items-NN`）打包并用 `K` 加密（AAD `vault-mail|<file>|<kid>`）；`vault.*` 发件箱 7 天过期。
  - `TailscaleWhoisVerifier` 校验同 `LoginName`、`Node.Tags` 为空、`Node.Sharer` 为空/0、拒绝回环地址，按 IP 缓存 60s。
- **鉴权与路由**（`routes.ts`、`server/src/http.ts`）：
  - 备忘录沿用 `note` 和 `f.note`。`u.source`（session/manual/photo）与 `u.pendingSecrets`（敏感参数键数组）独立按 HLC 合并，写入非空秘密时移除对应待填键。列表支持 `source`、`pending=1`，标题、标签、正文和公开参数支持全拼及首字母，拼音缓存随记录替换失效。
  - `GET/POST /api/vault/settings` 分开配置 organize/search，默认开启，route 为 null 表示自动。VaultService 未注入 StateStore 的 getVaultSettings/setVaultSettings 时只在内存保留设置。
  - 本机主密码由 `master/set` 设置、`master/reset` 用恢复码重置。本地 meta 存算法、盐和校验值（Argon2id，旧运行时回退 scrypt）。连续失败五次暂停一分钟。`unlock` 验证成功后才保存有效的 `autoLock`（默认 15 分钟，整数 1–1440 分钟或 1–24 小时），普通设置接口忽略该字段。会话从解锁起固定计时，读取不续期。同源界面凭令牌向 `unlock/handoff` 申请 30 秒一次码，另一窗口用 `unlock/redeem` 换独立令牌，共享到期时间。解锁、锁定、到期广播 `vault.lock`。`unlock/status` 按请求头判断解锁状态，`lock`、改密或再次解锁使旧令牌失效。已有本地库但无法读取时拒绝访问。启用主密码后，条目、附件、类型、标签、回收站、历史、邮箱视图与登录态管理另查 `x-cosyee-vault-unlock`，缺失或无效返回 403 和 `vault_locked`。内部 revealParam 不受 HTTP 鉴权影响。
  - `/api/vault/*` 绝不加入 `AGENT_ROUTE_PREFIXES`。`http.ts` 令牌闸门给 `req` 打 `authKind: 'session' | 'agent'`；`POST /api/vault/items/:id/reveal` 及任何写入 🔒 值的请求要求 `authKind === 'session'`、无 `x-cosyee-agent-token` 且 `Sec-Fetch-Site: same-origin`，否则 403。
  - `GET /api/vault/items?type=&tag=&q=` 的 `q` 覆盖标题、备注、标签、非敏感参数及类型名/别名（搜 `2FA` 命中 `otp` 条目）。
  - **备忘固定项 OTP**（`pinOtp.ts`、`db.ts`、`routes.ts`）：`PATCH` 写 `u['pins.<id>']` 支持 `{ label, text: '', at, otp: { sync, input? } }`，`input` 仅接受 Base32 或单个 `otpauth://totp/...`（带 `input` 时触发同源会话鉴权，省略则沿用已存配置，无则报错）。配置 JSON 以 `vf1:` 密封存入保留敏感自定义字段 `x['__pin_otp.<id>']`，与 `u['pins.<id>']`（仅持久化 `{ label, text: '', at, otp: { sync, period } }`，绝不落盘 `input`）同事务同 HLC 原子写入与合并；视图 `custom`、搜索、历史与 `revealParam` 均屏蔽该保留键且禁止外部直改，取消固定或切回文本时原子打墓碑清理。新增受解锁保护接口 `GET /api/vault/items/:id/pins/:pinId/code`（复用 `generateTotp` 返回 `{ code, period }`）与 `GET /api/vault/pin-otps`（只列有效未删除且 `sync: true` 的 `{ itemId, id, label, period, title }`），均不回传种子。
  - **账号分组多条目**（`accountGroup.ts`、`db.ts`、`routes.ts`）：`PATCH /api/vault/items/:id/account-group` 写 `u['accounts.<rowId>']`（仅含 `alias`/`account`/`url`/`profile`/`fields`/`order`/`hasPassword`/`hasOtp`/`otpPeriod`），密码与动态码配置经 `vf1:` 字段密封分别存入保留自定义字段 `x['__account_pw.<rowId>']` 与 `x['__account_otp.<rowId>']`（复用 `parsePinOtpInput` 与 `generateTotp`），写入敏感字段或继承旧密码时触发同源会话鉴权；视图、历史与 `revealParam` 屏蔽保留键并禁止外部直改，删除条目（`null`）同 HLC 原子打墓碑清理密文。首行与旧 `login.*` 字段双向同步（旧单账号迁移支持服务端原地重密封 `login.password`，编辑旧表单同步更新主行），且保留全部旧 `pins.*` 原文。新增受解锁保护接口 `GET /api/vault/items/:id/accounts/:rowId/code` 算码，以及同源会话鉴权接口 `POST /api/vault/items/:id/accounts/:rowId/reveal` 解封单行密码。
- **2FA 与邮箱接入迁移**（`server/src/twofa/vaultStore.ts`、`twofa/index.ts`、`server/src/mail/vaultStore.ts`、`mail/service.ts`）：
  - 2FA：`VaultTwoFaStore` 实现 `TwoFaStore`（接口不变），条目映射为 `login`+`otp`（`otp.seed` 🔒），分组存 `vault_tags(kind='group')`、标签存 `vault_tags(kind='tag')` 并保留原 `id`/颜色/排序/`version`（`rev`）；分组改名/移动通过 `renameTag` 级联改写子孙分组与条目，孤立路径标签在 2FA 视图放根目录但保留在条目上。迁移前备份 `2fa.db.pre-vault`、只读拉取旧仓库一次合并后停写、普通标签与分组路径同名改名为 `<名>（标签）`、HLC 用 `updatedAt` + `legacy`、`initialRev` 承接原 `version`，完成后 `dedupeLocalItems()` 并写 `meta.migrated_2fa`。新增 session-only 接口 `GET /api/2fa/entries/:id/code`（`TwoFaService.getCode`，不计使用次数），`TwoFactorTab` 反显关联邮箱。
  - 邮箱：`VaultMailStore` 实现 `MailAccountStore`（接口不变），条目类型 `mail`，`mail.password` / `mail.webPassword` / `mail.recoveryCodes` 🔒 仅服务端 `revealParam` 取用，`otpItemId` 引用 2FA 条目（不叠加 `login`/`otp` 类型避免自然键去重吞条目），`proxy` 存本机字段 `l.proxy`。迁移前备份 `accounts.json.pre-vault`、写 `meta.migrated_mail`；`onChange(kind, ids, origin)` 收到远端变更时清缓存关连接。
- **应急解密脚本**（`scripts/cosyee-vault-decrypt.mjs`）：零依赖 Node 18+，支持 `manifest.json` / `types.json` / `items-NN.json` 多文件解密，自动解封 `vf1:` 密封串并为 `otp` 条目输出 `otpauth://` 与当前 TOTP 验证码，同时兼容旧版 `cosyee-2fa-vault` v2。

- **备忘录会话卡片**（vault/mcp.ts、claude/manager.ts）：Claude、Pi、Codex 等待 vault_request_secret 回复，agy 立即返回，下一轮只注入卡片 ID 和成功或取消状态。订阅和变更时 vault_cards 按 sessionId 发送完整快照。POST /api/vault/secret-requests/:cardId/reply?sessionId=… 要求同源界面会话、已解锁且卡片在该会话待填。values 为完整字段映射，null 表示取消。AI 整理、提交草稿与搜索走 /api/vault/ai/，共用同源解锁检查。
- **备忘录照片附件**（`attachments.ts`、`service.ts`、`routes.ts`）：同源界面会话解锁后向 `POST /api/vault/items/:id/attachments` 发送原始图片流（JPEG、PNG、WebP、HEIC，最多 8 MiB）。`u.photo` 保存返回的 `{id,mime,size}`。同源界面会话用 `GET /api/vault/attachments/:id` 读取原图。替换或删除条目立即清理本地分块并同步墓碑。
  - `vault_blobs` 存加密元数据，`vault_blob_chunks` 存每块最多 400 KiB 明文的 AES-GCM 密文。GitHub 使用 `blobs/<id>/meta.json` 和从 0 编号的 `.bin`，跨机复用 `vault.change` 按文件投递。保留同目录分块，运行 `node scripts/cosyee-vault-decrypt.mjs blobs/<id>/meta.json --out photo.jpg`，输入恢复码，校验后写入新文件。

## 踩坑

- `tailscale` CLI 在客户端与守护进程版本不一致时会在 JSON 前输出 `Warning:` 行，解析前必须定位到第一个 `{`。
- `VaultService` 在 `VITEST` 环境下默认不自动探测本机 `gh`（除非同时注入 `fetch` 与 `getToken`），避免单测触碰真实环境。
- `VaultRemote.syncAll` 跳过 SHA 未变化的分片时，若该文件之前存在过期 `fail_since`/`last_error`，必须显式清理（`markFileSyncOk`），否则 24h 失败告警门闩在恢复后不会重置。
- 2FA 祖先分组改名触发子孙分组 `renameTag` 改写路径，以及 `bumpUsage` 更新计数器/`lastUsedAt` 时，必须保持子孙分组与条目的 `rev` 不变（`keepRev: true`），否则会破坏 2FA 客户端持有的乐观锁 `version`。

## 关键变更

- 第二版从「类别模型」重写为「类型模型」，引入字段级密封（`vf1:`）、`vault_tags` 独立同步、`manifest + types + 16 分片` 远端布局及 `vault: 2` 跨机协议隔离，不兼容第一版 `schema=1` 本地库。
