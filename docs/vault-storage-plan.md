# 通用加密存储 vault：存储层方案

本次只做存储层，并把现有 2FA 和邮箱登录信息迁进来。memo（账号密码备忘）、Chrome 标签页扩展、2FA 的域名对应和扩展自动填写不在本次范围内，但存储层要能直接加新类别。与 `docs/vault-plan.md`（旧方案）冲突的地方，以本文为准。

## 一、威胁模型

只防以下三类：

1. 只有 GitHub 账号或令牌泄露：仓库里只有密文，数据密钥从不上传。
2. 远端被误删、回退或写坏：本地保存完整数据，按状态合并，自动覆盖修复；每天另做一次本机快照。
3. 笔记本在关机状态下丢失：vault.db 和快照里的字段值都是密文。Windows 上的数据密钥由 DPAPI 保护，绑定 Windows 登录凭据。

tailnet 被攻破视为防不住，不为此增加复杂度。Linux 上的密钥是 0600 权限的文件，磁盘被拿走时等同明文，这是用户已接受的代价。

## 二、现状（已核实）

| 事实 | 证据 |
|---|---|
| 2FA 有两个仓库：`cosyee-2fa-vault/vault.json`（v2 整份快照密文）和 `cosyee-2fa-key/key.txt`（密钥明文） | `server/src/twofa/index.ts:52-55` |
| 2FA 本地数据在 `2fa.db`，种子明文；`TwoFaDb` 提供条目、分组、标签的增删改查和乐观锁（version） | `server/src/twofa/db.ts:190-` |
| 同步 `syncLocked`：拉取 → 解密 → 合并 → 推送，SHA 冲突重试 3 次 | `server/src/twofa/index.ts:402` |
| GitHub 令牌优先读 `GH_TOKEN`/`GITHUB_TOKEN`，否则执行 `gh auth token`；gh 未安装或未登录时给出提示 | `server/src/twofa/github.ts:101-140` |
| 邮箱：`<数据目录>/mail/key` + `accounts.json`，只把密码加密 | `server/src/mail/store.ts:70-120` |
| 跨机信箱：发件箱按对端 FIFO 投递、无限退避；收件 `POST /api/collab/mail` 校验来源 IP；`mail_in`/`mail_out` 明文落盘 | `server/src/collab/mailbox.ts:13-134`、`server/src/http.ts:2528` |
| `tailscale whois --json <ip>` 返回 `Node`（含 `Tags`、`Sharer`）和 `UserProfile.LoginName`；CLI 可能在 stdout 前输出版本不一致的 Warning 行，解析时要先跳到第一个 `{` | 本机实测 |
| `tailscale status --json`：`Self.UserID` 加上 `User[UserID].LoginName` 就是本机登录名 | 本机实测 |
| 侧栏左下角头像现在显示模型账号的首字母头像 | `web/src/ui/sidebar/AccountMenu.tsx:1009`、`avatar.ts` |

## 三、模块结构

新建目录 `server/src/vault/`：

| 文件 | 职责 |
|---|---|
| `crypto.ts` | 信封加解密、`kid`、恢复码编解码、X25519 封装（用于加入时下发密钥） |
| `keystore.ts` | 数据密钥的本机存储：Windows 用 DPAPI（PowerShell `ProtectedData`，CurrentUser 作用域），其他平台用 0600 文件 |
| `hlc.ts` | 混合逻辑时钟 |
| `db.ts` | `VaultDb`：node:sqlite 表结构，字段值加密落盘，提供历史、回收站、快照 |
| `merge.ts` | 字段级合并、墓碑、自然键去重、计数器合并（纯函数） |
| `categories.ts` | 类别注册表 |
| `remote.ts` | GitHub 同步：防抖合并推送、SHA 冲突重试、远端修复 |
| `peers.ts` | whois 来源核对，以及 `vault.change`、`vault.key.request`、`vault.key.grant` 三种邮件的收发 |
| `service.ts` | `VaultService`：状态机（未启用 / 等待密钥 / 已启用）、对外 API、变更事件、失败提醒 |
| `routes.ts` | `/api/vault/*` HTTP 接口 |

GitHub 客户端（`twofa/github.ts`）直接复用，新增少量方法（如 `getRepo` 时判断仓库为空）。

## 四、密钥

- **数据密钥 K**：32 字节随机数，所有设备共用，不上传 GitHub，也不从本机信息派生。
- **kid**：`HMAC-SHA256(K, "cosyee-vault-kid")` 的前 8 字节，十六进制。写进每个信封，用来区分「密钥不对」（绝不覆盖远端）和「密文损坏」（用本地数据覆盖）。
- **恢复码**：就是 K 本身，用 RFC 4648 Base32 无填充编码（52 个字符），每 4 个字符一组、用 `-` 连接，共 13 组，末尾再加一组 4 个字符的校验码（`SHA-256(K)` 的 Base32 前 4 个字符）。输入时忽略大小写、空格和 `-`。首次设置时只显示这一次，用户勾选「已离线保存」后才会写入本机并创建仓库。
- **本机存储**：
  - Windows：`<数据目录>/vault/key.dpapi`，内容是 DPAPI 加密后的 K。通过 `powershell -NoProfile -NonInteractive` 调用 `[Security.Cryptography.ProtectedData]::Protect/Unprotect`，经 stdin 传 Base64，只在启动时调用一次。不引入原生依赖。
  - 其他平台：`<数据目录>/vault/key`，0600 权限，所在目录 0700。

## 五、本地存储 vault.db

位置：`<数据目录>/vault/vault.db`（WAL）。数据目录与 `twofa`、`mail` 相同（`server.ts` 的 `dataHome()`）。

```sql
records(cat TEXT, id TEXT, body BLOB,        -- 加密的行状态 JSON：{f:{字段:[值,hlc]}, c:{计数字段:{设备:n}}, l:{本地字段:值}}
        del TEXT,                            -- 墓碑 HLC，NULL 表示未删除
        nk TEXT,                             -- 自然键的 HMAC（HKDF 派生子密钥），用于去重查询
        rev INTEGER, updated TEXT,           -- 本地修订号（作乐观锁 version）、最大 HLC
        PRIMARY KEY(cat, id))
history(cat, id, seq, body BLOB, at TEXT)    -- 每条记录最多 10 个旧版本（加密的整行快照）
sync_files(file PRIMARY KEY, remote_sha, dirty, last_ok_at, last_error, fail_since)
meta(k PRIMARY KEY, v)                        -- device_id、hlc 高水位、迁移标记、上次快照日期等
```

- **加密**：`body` 用 K 做 AES-256-GCM，AAD 为 `vault|<cat>|<id>`。进程启动后把全部行解密进内存缓存（数据量是几十到几百条），写入时同时更新内存和数据库。读操作不访问磁盘。
- **历史**：本地修改或合并覆盖某条记录时，把旧的整行状态写进 `history`，每条记录最多保留 10 个。历史只在本机保存，不同步。
- **回收站**：带 `del` 的记录就是回收站里的记录。30 天后清空字段，只保留墓碑（id 和 del），墓碑永久保留并同步，防止已删除的记录被旧数据复活。可以恢复：恢复时用新的 HLC 重写全部字段。
- **快照**：启动时检查一次，之后每 6 小时检查一次；当天还没有快照就执行 `VACUUM INTO '<数据目录>/vault/snapshots/vault-YYYY-MM-DD.db'`，删除 30 天前的快照。快照里的字段同样是密文。
- **计数**：类别声明的计数字段，按 `c[字段][设备 id] = n` 记录，合并时每台设备取较大值，显示时相加。

## 六、类别

```ts
interface VaultCategory {
  cat: string;                 // '2fa.entry'
  file: string;                // 远端文件名（不带扩展名），多个类别可以放在同一个文件里
  naturalKey?(fields): string | null;
  counters?: string[];         // 计数字段
  localFields?: string[];      // 只在本机保存的字段：不进远端、不参与合并
}
```

| 类别 | 文件 | 自然键 | 说明 |
|---|---|---|---|
| `2fa.entry` | `2fa` | `issuer|account|secret`（去掉首尾空白并转小写，secret 为规范化后的 Base32） | 计数字段 `uses`；`lastUsedAt` 作为普通字段 |
| `2fa.group` | `2fa` | — | |
| `2fa.tag` | `2fa` | — | |
| `mail.account` | `mail` | 邮箱地址（小写） | `proxy` 是本机字段 |

以后加新类别，只需要注册一条记录；tabs 类别以「规范化后的网址」作为自然键。

## 七、合并规则（`merge.ts`）

- **HLC**：字符串 `<13 位毫秒时间>-<4 位十六进制计数>-<设备 id>`，可以直接按字典序比较。本地写入时取 `max(墙钟, 高水位)` 生成；收到远端数据时推进高水位。
- **字段**：同一个字段取 HLC 大的一方的值，被覆盖的旧值进历史（以整行旧状态的形式）。
- **删除与修改**：记录的 `del` 大于所有字段的 HLC 时，记录视为已删除；删除后又有更新的修改，记录会复活。两端的 `del` 取较大值。
- **自然键去重**：合并后，如果两条未删除的记录 id 不同、自然键相同，就保留 id 字典序较小的那条，把另一条的字段按 HLC 合进来，另一条打上墓碑并记 `mergedInto`。每台设备都按同样的规则处理，结果收敛到一致。
- **计数**：每台设备取较大值。
- **幂等**：合并满足交换律、结合律和幂等，所以重复投递、乱序投递以及 GitHub 回退都会收敛到同一结果。这一条有单测覆盖。

## 八、远端（GitHub）

- **仓库**：`<gh 登录名>/cosyee-vault`，私有。仓库存在但是公开的，就中止并报错。仓库被删除时自动重建成私有仓库，再用本地数据全量写回。
- **文件**：`2fa.json`、`mail.json`（每个 `file` 一个），加上明文的 `README.md` 和 `decrypt.mjs`（README、decrypt.mjs 缺失或过期时补齐）。
- **信封**：`{format:'cosyee-vault', v:1, file, kid, iv, ct}`，AAD 为 `cosyee-vault|1|<file>|<kid>`。明文是 `{schema:1, cats:{<cat>:[{id, f, c, del}]}}`，不包含本机字段和历史。
- **提交信息**：固定写 `sync <file>`，不带时间、路径、邮箱或条目名。committer 由 GitHub 按令牌身份填写。
- **同步流程**（每个文件单独串行处理）：GET → 解密 → 合并进本地 → 远端和合并结果不同就带 SHA 写回 → 遇到 409/422 冲突时重新执行，最多 3 次。
  - 远端文件不存在：把本地数据推上去。
  - 远端 JSON 损坏，或 kid 相同但 GCM 校验失败：视为写坏，用本地数据覆盖，同时记一条事件。
  - kid 不同：报「远端密钥与本机不一致」，不覆盖远端。
  - 回退：合并后的结果包含本地多出来的数据，会自然写回。
- **调度**：本地修改后防抖 2 秒推送；每小时定时同步一次；启动时同步一次；收到 `vault.change` 合并后只更新本地，不立即推送，由发出变更的设备负责推送，定时同步兜底。
- **令牌**：复用 `GitHubClient`（`gh auth token`，收到 401 时重新获取一次）。gh 没安装时返回 `gh_missing` 和安装提示，没登录时返回 `gh_logged_out` 和登录提示。
- **大小保护**：加密后的文件超过 900 KB 就拒绝写入，记到 `last_error`。

## 九、跨机实时同步与新设备加入

### 9.1 来源核对（所有 `vault.*` 邮件）

在 `POST /api/collab/mail` 原有的 IP 校验之后，再对 `vault.*` 类型做一次 whois 核对：

1. `remoteAddress` 必须是 tailnet 地址。回环地址一律拒绝：经 `tailscale serve` 反代进来的请求就是回环地址，无法核对来源。本机发给本机的邮件走 `receiveLocal`，不经过这一步。
2. 执行 `tailscale whois --json <ip>`：`UserProfile.LoginName` 必须和本机登录名一致（本机登录名取自 `status --json` 的 `Self.UserID` 对应的 `User[...]`），`Node.Tags` 必须为空，`Node.Sharer` 必须为空或 0。
3. 不通过时返回 403。核对结果按 IP 缓存 60 秒。

发件方只把 `vault.*` 邮件发给同时满足两个条件的对端：`/api/collab/info` 返回 `vault: 1`，并且按对端 IP 做 whois 核对通过。

### 9.2 `vault.change`

- 载荷：`{file, kid, iv, ct}`。用 K 加密变更行（格式同远端文件的明文，只包含这次改动的行），AAD 为 `vault-mail|<file>|<kid>`。因为 `mail_in` 和 `mail_out` 是明文落盘，载荷里不出现任何明文。
- 本地修改后防抖 500 毫秒，按文件批量发给每个合格的对端。
- 接收方：kid 不同就丢弃并记错误；相同就合并进 vault.db，有变化时通知界面。
- 发件箱里的 `vault.*` 邮件只保留 7 天，超过 7 天直接标记为失败、不再重试，之后靠 GitHub 补齐。`mailbox.ts` 的投递循环按类型前缀判断过期。

### 9.3 加入（`vault.key.request` / `vault.key.grant`）

1. 新设备的 gh 已登录，远端 `cosyee-vault` 已有数据，本机还没有 K：状态变为「等待密钥」。生成一次性 X25519 密钥对（私钥只在内存里），向所有合格的对端广播 `vault.key.request {pub, kid}`（kid 从远端文件读出），每 60 秒重发一次，最多重发 30 分钟。
2. 在线的老设备收到请求（9.1 已核对来源），检查 kid 和自己的 K 一致，就自动回复 `vault.key.grant {epub, iv, ct, kid}`：用 ECDH(老设备一次性私钥, 新设备公钥) 经 HKDF-SHA256 派生封装密钥，再用 AES-256-GCM 加密 K，AAD 为 `vault-grant|<kid>|<新设备 pub>`。邮件落盘的只是封装后的结果。
3. 新设备核对 grant 的来源，解开得到 K，检查 kid 一致后，写入本机密钥库，状态变为「已启用」，然后执行迁移和首次同步。
4. 没有老设备在线时，界面上可以粘贴恢复码，校验码和 kid 都对上才接受。

## 十、状态机与接口

状态：`gh_missing` / `gh_logged_out` / `disabled`（远端没有 vault）/ `awaiting_key`（远端有 vault、本机没有 K）/ `enabled`。

| 接口 | 说明 |
|---|---|
| `GET /api/vault/status` | 状态、gh 登录名和头像 URL、各文件同步情况、`failingSince`、`alert`（连续失败满 24 小时） |
| `POST /api/vault/setup/begin` | 只在 `disabled` 时可用：生成 K，返回恢复码（K 先只放在内存里，10 分钟内有效） |
| `POST /api/vault/setup/confirm` | 带 `{saved: true}`：K 写入本机、创建仓库、上传 README 和 decrypt.mjs、迁移、首次同步 |
| `POST /api/vault/join/recovery` | `{code}`：用恢复码加入 |
| `POST /api/vault/sync` | 立即同步 |
| `GET /api/vault/trash`、`POST /api/vault/trash/:cat/:id/restore` | 回收站（第一版只提供接口，不做界面） |
| `GET /api/vault/history/:cat/:id` | 历史版本（只返回字段名和时间，不返回秘密值） |
| `GET /api/vault/avatar` | 服务端代理并缓存 gh 头像，避免前端直连外网 |

数据或状态变化时，通过 WS 广播 `vault.changed`。2FA 仍然广播原有的 `2fa.changed`，邮箱的变化通知 `MailService` 重建对应账号的连接。

## 十一、提醒

- 某个文件从第一次同步失败起记 `fail_since`，成功后清空。任何文件连续失败满 24 小时，`status.alert` 为真：侧栏头像右上角显示红点，并在第一次满足条件时通过现有的通知通道（实现前确认具体是哪条）发一条通知，同一次连续失败只发一次。
- gh 未登录导致的失败同样计时。

## 十二、迁移

**触发时机**：本机第一次进入 `enabled` 状态时（首台设备设置，或其他设备加入）。在这之前，2FA 和邮箱的行为与现在完全一样。

**2FA**：
1. `PRAGMA wal_checkpoint(TRUNCATE)` 之后，把 `2fa.db` 复制成 `2fa.db.pre-vault`。
2. 读出本地快照（包括墓碑）。如果配置过旧同步，再用旧密钥（本地 key 文件，或 key 仓库里的密钥）把旧仓库的 `vault.json` 拉下来合并一次，然后转成 vault 行：字段 HLC 取各行的 `updatedAt`，设备 id 取 `legacy`。usage 计数写进本机的计数字段。
3. 写入 vault.db，按自然键去重，然后推送。`meta.migrated_2fa` 记下时间。
4. `TwoFaService` 从此改用 vault 后端，旧仓库不再写入（只读保留，等用户确认后手动删除）。旧的 `sync_state` 保持不动，作为回退。
5. 接口不变：`/api/2fa/*`、`TwoFaDataResponse`、agent 接口（`code`、`list`）、乐观锁 409，内置浏览器自动填写依赖的 `cosyee-2fa code` 也不变。`sync` 字段改为映射 vault 的同步状态（`repo` 显示 `cosyee-vault`，`keyRepo` 不再返回）。`agentSetup` 改为：已启用时立即同步并返回结果；远端有 vault 时触发加入流程；两者都不是时返回提示，引导用户到界面上完成首次设置（因为恢复码必须由用户本人确认）。

**邮箱**：
1. 把 `accounts.json` 复制成 `accounts.json.pre-vault`，`key` 文件原样保留。
2. 解出全部账号后写入 `mail.account`（密码作为普通字段，由 vault 加密落盘），`proxy` 作为本机字段。
3. 之后 `MailStore` 的读写都改走 vault，对外接口不变。

**回退**：旧文件全部保留。确认无误后再由用户决定是否清理，这个清理功能不做自动执行。

**实现方式**：`TwoFaService` 和 `MailStore` 内部抽出存储接口，分别有旧实现（现有代码，不改动）和 vault 实现，启动时以及进入 `enabled` 时切换到 vault 实现。

## 十三、应急脚本

`scripts/cosyee-2fa-decrypt.mjs` 改名为 `scripts/cosyee-vault-decrypt.mjs`，同时保留对旧格式的兼容：

- `node decrypt.mjs <文件.json>`：提示输入恢复码（也可以用 `--code`），解出这个文件里的全部行并打印。2FA 条目额外输出 `otpauth://` 链接和当前验证码。
- 遇到旧的 v2 文件时，仍然接受 Base64 密钥文件。
- 零依赖，Node 18 及以上可运行。仓库里的 `decrypt.mjs` 由设置流程上传，并在每次同步时检查是否需要更新。

## 十四、界面（第一版最小化）

- 侧栏左下角头像：头像图换成 gh 头像（取不到时仍用首字母头像），主行显示 gh 登录名，副行显示原来的模型账号名，点开仍是原来的账户菜单。同步告警时头像右上角显示红点。
- 账户菜单里加一节「保险箱」：显示状态和最近同步时间，以及按状态出现的「启用 / 输入恢复码 / 立即同步」入口。启用流程是一个对话框：显示恢复码（可复制），勾选「我已离线保存」后才能确认。
- 2FA 面板原来的「同步」卡片改为显示 vault 的同步状态，配置入口指向上面的启用流程。

## 十五、测试与验证

单测（vitest）：
- 信封和 kid、恢复码编解码和校验码、X25519 封装。
- HLC。
- 合并：字段 LWW、删除与修改、复活、自然键去重收敛、计数器、交换律 / 结合律 / 幂等（随机化测试）。
- VaultDb：加密落盘（数据库文件里找不到明文）、历史保留 10 个、回收站 30 天后清空字段、快照保留 30 天。
- 远端：假 GitHub 覆盖冲突重试、文件丢失、回退、损坏后覆盖、kid 不同时不覆盖、仓库被删后重建、提交信息固定、900 KB 限制。
- 信箱：whois 核对（不同登录名、带标签、共享节点、回环地址都被拒绝）、`vault.*` 邮件 7 天过期。
- 迁移：用现有测试数据迁移后，`/api/2fa/*` 和 agent 接口的结果和迁移前一致；现有 `twofa`、`mail` 测试全部通过。

集成验证：在同一进程里起两个实例（各自独立的数据目录），共用一个假 GitHub 和假 whois，走真实的 HTTP 信箱：
- A 首次设置。B 自动发出加入请求，A 核对后下发密钥，B 迁移自己的旧数据。
- A 修改、B 删除、并发修改同一字段，两端收敛一致，GitHub 上也一致。
- B 离线期间 A 的修改，在 B 上线后经信箱或 GitHub 补齐。
- 远端回退后能自动修复。
- whois 不通过的加入请求被拒绝。

再起两个真实的服务端进程（各自独立的 COSYEE_HOME，GitHub 用假服务），用 curl 走一遍加入和同步。不在用户真实的 GitHub 上创建测试仓库。

## 十六、第一版不做

版本号防回退、吊销设备 / 更换密钥、对 GitHub 账号的额外核对、多账号绑定、通用性扩展（访问权限配置表、跨类搜索等）、回收站和历史版本的界面、旧仓库和旧文件的自动清理。

## 十七、风险

- 迁移完成前，旧的 `2fa.db` 和 `accounts.json.pre-vault` 仍然是明文或本机密钥加密的。它们作为回退保留，所以「关机丢失」这一条要等清理之后才算完全满足。
- 还没升级的设备会继续写旧仓库。它升级时会把自己的本地数据和旧仓库合并进来，但两次升级之间在旧版本上做的修改，只有在那台设备升级时才会进入 vault。
- 每次启动调用 DPAPI 时会起一次 PowerShell（约 0.5 到 1 秒），只在启动时发生一次。
- 恢复码就是数据密钥本身，泄露后等于全部泄露。第一版不支持更换密钥。
