# 通用加密存储 vault：存储层方案（第二版：类型模型）

第一版（提交 c18f3348，server-v0.1.103）按「类别」分文件存 2FA 和邮箱。用户已定稿改为**类型模型**：两张核心表 `vault_types` / `vault_items`，敏感参数字段级加密，远端按条目 id 分片。本文第五～八节、第十二节按新模型重写，取代第一版的「类别」设计；其余各节（威胁模型、密钥、跨机同步、提醒、应急脚本）沿用第一版。与 `docs/vault-plan.md`（旧方案）冲突的地方，以本文为准。

**作废、不再采用**：①一张宽表加类型字段区分网站 / App / 2FA / 银行卡；②按类别分文件（`2fa.json`、`mail.json`）；③按类别建业务表（`2fa.entry`、`2fa.group`、`2fa.tag`、`mail.account`）。「类别」概念取消，统一用「类型」。

**范围划分**（第十六节详列）：本次 = 表结构 + 类型注册 + 字段级加密 + 分片远端 + 2FA / 邮箱迁进类型模型 + 2FA 现有界面与功能不退化 + 条目 / 类型的后端接口。下次 = 随笔（memo）编辑界面、自定义类型编辑界面、「给当前页面填写」接口、2FA skill 改造、银行卡 / 证件等新内置类型、tabs。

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
| `types.ts`（取代 `categories.ts`） | 内置类型定义、类型注册与按并集升级、自然键 |
| `fieldcrypt.ts` | 敏感参数的字段级密封 / 解封（6.3） |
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
vault_types(key TEXT PRIMARY KEY,
            builtin INTEGER,                 -- 1 = 内置类型（代码定义，启动时写入 / 更新）
            body BLOB,                       -- 加密：{label:[值,hlc], params:{<pkey>:[定义,hlc]}, order:[[pkey…],hlc]}
            del TEXT, rev INTEGER, updated TEXT)
vault_items(id TEXT PRIMARY KEY,
            body BLOB,                       -- 加密的条目状态，见下
            del TEXT,                        -- 墓碑 HLC（deletedAt），NULL = 未删除
            nk TEXT,                         -- 自然键 HMAC（多个时用空格分隔），去重查询用
            shard INTEGER,                   -- 远端分片号
            rev INTEGER, updated TEXT)
vault_tags(name TEXT PRIMARY KEY, body BLOB, del TEXT, updated TEXT)   -- 标签定义（颜色、排序、是否作为分组），见 6.5
history(id, seq, body BLOB, at)              -- 每条条目最多 10 个旧版本（加密的整条快照），只在本机
sync_files(file PRIMARY KEY, remote_sha, dirty, last_ok_at, last_error, fail_since)
meta(k PRIMARY KEY, v)                       -- device_id、hlc 高水位、schema、shards、迁移标记、上次快照日期等
```

条目状态（`vault_items.body` 解密后）：

```ts
{
  f: { title:[值,hlc], note:[值,hlc] },               // 基础字段：标题、备注（Markdown；随笔正文写这里）
  t: { <类型 key>: [1|0, hlc] },                      // 类型（多选），按元素各自带 HLC，两端并发增删不丢
  g: { <标签名>: [1|0, hlc] },                        // 标签，同上
  p: { '<类型>.<参数>': [值, hlc] },                  // 参数值，每键单独合并；敏感参数的值是密封串（见第六节 6.3）
  x: { <字段 id>: [{name, value, sensitive}, hlc] },  // 本条目的自定义字段；sensitive=true 时 value 是密封串
  u: { pinned:[…], sort:[…], color:[…] },              // 界面排序 / 显示信息，同步、各自带 HLC
  c: { uses: { <设备 id>: n } },                       // 计数器，每台设备取大、显示求和
  l: { proxy: … },                                     // 本机字段：不进远端、不参与合并
  mergedInto?: string,
}
```

- **两层加密**：整条 `body` 仍用 K 做 AES-256-GCM（AAD `vault|item|<id>`，类型行 `vault|type|<key>`），所以标题、用户名在磁盘上同样是密文；敏感参数在此之上再单独密封一层（6.3），进程内存缓存、历史、信箱载荷、远端明文里都只是密封串。
- **基础字段只有 4 个**：标题、类型、备注、标签。其余一律是参数（`<类型>.<参数>`）或自定义字段。
- **历史**：本地修改或合并覆盖某条条目时，旧的整条状态写进 `history`，每条最多 10 个。不同步。
- **回收站**：带 `del` 的条目就是回收站。30 天后清空字段只留墓碑（id、del），墓碑永久保留并同步。恢复 = 用新 HLC 重写全部字段。不另建回收站表。
- **快照**：同第一版（每天一次 `VACUUM INTO`，保留 30 天）。

## 六、类型

### 6.1 类型定义格式

```ts
interface VaultTypeDef {
  key: string;            // 'login'，创建后不可改
  label: string;          // '账号密码'
  params: VaultParamDef[];
  aliases?: string[];     // 搜索别名（只在内置定义里，例：otp 带 '2FA'、'TOTP'、'两步验证'）
}
interface VaultParamDef {
  key: string;            // 'username'，不可改、不可删
  label: string;
  kind: 'text' | 'longtext' | 'url' | 'date' | 'number' | 'secret' | 'otp-seed';
  sensitive?: boolean;    // 🔒：字段级加密，只有程序内部入口能解密（第十八节）
  multi?: boolean;        // 多值（值为数组）
}
```

参数平铺、不嵌套。`secret` / `otp-seed` 两种 kind 一律视为 sensitive。旧版本遇到不认识的 kind 按 `text` 显示。

### 6.2 内置类型与自定义类型

- 内置类型也存进 `vault_types` 并标 `builtin=1`。程序每次启动用代码里的内置定义按**参数并集**写入 / 更新（新版本可以给内置类型加参数，旧参数永不删除）。
- 用户只能新增参数，不能删参数、不能改 key。自定义类型以行存进 `vault_types`，加密同步、走信箱广播。两台设备同时改同一类型：`params` 按参数 key 取并集，同一参数的 label 按 HLC 取新。
- 本次只做内置类型和自定义类型的后端接口与合并；自定义类型编辑界面下次做。

| key | 名称 | 参数（🔒 = 敏感） | 自然键 |
|---|---|---|---|
| `login` | 账号密码 | `url`（url，多值）、`username`（text）、`password`🔒（secret） | 域名 + 用户名（取 `url` 第一个可解析的主机名，去掉 `www.`，小写；无网址或无用户名时不参与） |
| `otp` | 动态验证码（别名 2FA / TOTP / 两步验证） | `seed`🔒（otp-seed，规范化 Base32）、`algorithm`（text：SHA1/SHA256/SHA512）、`digits`（number）、`period`（number） | 发行方（标题）+ 账号（`login.username`）+ 种子 |
| `note` | 随笔 | 无（正文写在基础字段「备注」） | — |
| `mail` | 邮箱 | `address`（text）、`host`（text）、`port`（number）、`secure`（number，1/0）、`user`（text）、`password`🔒（secret）、`mailbox`（text） | 邮箱地址（小写） |

`mail` 参数按 `server/src/mail/store.ts` 现有字段定：现有代码只有 IMAP，没有 SMTP，所以不加 SMTP 参数；`label` → 标题，`color` → `u.color`，`proxy` → 本机字段 `l.proxy`，`createdAt` 由条目元数据给出。银行卡、证件等以后再加。

### 6.3 字段级加密

- 子密钥 `K_field = HKDF-SHA256(K, info="cosyee-vault-field")`。
- 密封串：`"vf1:" + base64url(iv ‖ ct ‖ tag)`，AES-256-GCM，AAD = `vault-field|<条目 id>|<参数键或自定义字段 id>`。绑定条目和参数，挪到别处解不开。
- 写入：程序收到明文后立刻密封，只在内存里留密封串。读取：只有第十八节列出的内部入口调用 `reveal(id, key)` 解密，用完即弃。
- 自然键需要种子明文时，在写入 / 合并的同一处内部解开计算 HMAC，不缓存明文。

### 6.4 自然键与去重

- 每条条目按所带类型算出 0～N 个自然键（`otp|…`、`login|…`、`mail|…`），各自 HMAC（HKDF 子密钥）后存进 `nk`。
- 去重规则：两条未删除的条目只要有一个自然键相同，就保留 id 字典序较小的那条，另一条的字段、类型、标签、参数按 HLC 合进来，另一条打墓碑并记 `mergedInto`。每台设备按同一规则处理，结果收敛。
- 去重按 `otp` → `mail` → `login` 的顺序做；同时带 otp 和 login 的条目（迁移来的 2FA）先按 otp 键判断，避免「同域名同用户名、但两份不同种子」被误并。【若 otp 键不同而 login 键相同，不合并】

### 6.5 标签定义（2FA 分组与标签颜色的去处）

2FA 的分组是树（`parentId`、`sort`、可以有空分组），标签有颜色。按用户规则「分组路径并入标签」，条目上只存标签名（分组变成路径形式的标签，如 `工作/云服务`）。但分组树的顺序、空分组、标签颜色需要有地方存，否则 2FA 界面会退化。

**已定（Q1）**：加一张同步的附属表 `vault_tags`（标签名 → 颜色、排序、是否作为分组显示，各字段带 HLC，随 `types.json` 一起同步，按字段 HLC 合并、删除走墓碑）。2FA 面板继续看到 `groups` / `tags`，由它和条目标签推出来，接口和界面不变；以后统一的条目界面也能直接用标签颜色。

否决：把这些放进一条「界面偏好」JSON（标签改名、删除要额外维护，容易留脏数据）；放弃分组树 / 标签颜色（界面退化）。

## 七、合并规则（`merge.ts`）

- **HLC**：同第一版（`<13 位毫秒>-<4 位十六进制计数>-<设备 id>`，字典序可比）。
- **条目**：`f`、`p`、`x`、`u` 里每个键各自取 HLC 大的值；`t`、`g` 按元素各自取 HLC 大的 0/1（并发「一边加标签、一边加另一个标签」都保留）；计数器每设备取大；`l` 不参与。
- **类型**：`params` 按参数 key 取并集，同一 key 的定义按 HLC 取新；内置类型不能被同步数据删除参数。
- **删除与复活**：`del` 大于条目内所有 HLC 时视为已删除；之后有更新的修改则复活。两端 `del` 取大。
- **自然键去重**：见 6.4。
- **幂等**：交换律、结合律、幂等，随机化单测覆盖。

## 八、远端（GitHub）

- **仓库**：同第一版（`<gh 登录名>/cosyee-vault`，私有；公开就中止；被删自动重建）。
- **文件布局**：
  - `manifest.json`：明文 `{format:'cosyee-vault', schema:2, shards:16}`，不含任何个人信息。分片数写在这里，以后调整时按它重新分片（本次只实现 16 片，但读取一律以 manifest 为准）。
  - `types.json`：信封，明文为 `{schema:2, types:[…], tags:[…]}`（类型表 + 标签定义）。
  - `items-00.json` … `items-15.json`：信封，明文为 `{schema:2, items:[{id, f, t, g, p, x, u, c, del, mergedInto}]}`，不含 `l` 和历史。分片号 = `SHA-256(id)` 第一个字节 mod 分片数，不按类型分文件（一条条目可以属于多个类型）。空分片不建文件。
  - `README.md`、`decrypt.mjs`：同第一版。
- **信封**：同第一版 `{format:'cosyee-vault', v:1, file, kid, iv, ct}`，AAD `cosyee-vault|1|<file>|<kid>`。
- **同步流程**：先列一次根目录（`listContents`），只拉取 SHA 与 `sync_files.remote_sha` 不同的文件，再对每个文件按第一版流程（GET → 解密 → 合并 → 不同就带 SHA 写回 → 冲突重试 3 次；损坏覆盖、kid 不同报错、900 KB 限制）。提交信息固定 `sync <file>`。
- **调度**：同第一版（本地修改防抖 2 秒、每小时、启动时；收到 `vault.change` 只合并不推送）。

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

### 9.4 第二版的变化

- `vault.change` 载荷按文件（`types` 或 `items-NN`）打包，内容格式同远端明文，只含这次改动的行。敏感参数在载荷里仍是密封串。
- `/api/collab/info` 的 `vault` 字段升为 `2`。只向 `vault: 2` 的对端发 `vault.*` 邮件、只给 `vault: 2` 的对端下发密钥，避免第一版设备按旧格式写入。

## 十、状态机与接口

状态与第一版相同：`gh_missing` / `gh_logged_out` / `disabled` / `awaiting_key` / `enabled` / `error`。

| 接口 | 说明 |
|---|---|
| `GET /api/vault/status`、`POST /api/vault/setup/begin`、`/setup/confirm`、`/join/recovery`、`/sync`、`GET /api/vault/avatar` | 同第一版；`files` 改为 `types` + 各分片 |
| `GET /api/vault/types`、`POST /api/vault/types`、`PATCH /api/vault/types/:key` | 列出类型；新增自定义类型；给类型加参数 / 改名称（不能删参数、不能改 key） |
| `GET /api/vault/items?type=&tag=&q=` | 列条目：基础字段、类型、标签、非敏感参数、自定义字段名。🔒 值只返回「有 / 无」 |
| `POST /api/vault/items`、`PATCH /api/vault/items/:id`、`DELETE /api/vault/items/:id` | 增改删（带 `rev` 乐观锁，冲突 409）；🔒 值只能写入，写入后立即密封 |
| `POST /api/vault/items/:id/reveal` | 界面专用：取单个 🔒 值用于展示 / 复制。要求界面会话（不接受 agent 令牌），见第十八节 |
| `GET /api/vault/tags`、`PUT /api/vault/tags/:name` | 标签定义（颜色、排序、分组） |
| `GET /api/vault/trash`、`POST /api/vault/trash/:id/restore`、`GET /api/vault/history/:id` | 回收站与历史（只给字段名和时间，不给值）；界面下次做 |

`q` 搜索覆盖：标题、备注、标签、非敏感参数、类型名称和别名（搜「2FA」能命中 otp 类型的条目）。

数据或状态变化通过 WS 广播 `vault.changed`；2FA 仍广播 `2fa.changed`；邮箱变化通知 `MailService` 重建对应账号连接。

## 十一、提醒

- 某个文件从第一次同步失败起记 `fail_since`，成功后清空。任何文件连续失败满 24 小时，`status.alert` 为真：侧栏头像右上角显示红点，并在第一次满足条件时通过现有的通知通道（实现前确认具体是哪条）发一条通知，同一次连续失败只发一次。
- gh 未登录导致的失败同样计时。

## 十二、迁移

**触发时机**：同第一版——本机第一次进入 `enabled` 时（首台设备设置，或其他设备加入）。之前 2FA 和邮箱的行为与现在完全一样。

**2FA → 条目**（每个 2FA 条目一条 vault 条目，类型 `login` + `otp`）：

| 2FA 字段 | 去处 |
|---|---|
| `issuer`（发行方） | 标题 |
| `account` | `login.username` |
| `secret` / `algorithm` / `digits` / `period` | `otp.seed`🔒 / `otp.algorithm` / `otp.digits` / `otp.period` |
| `groupId`（分组） | 分组路径（如 `工作/云服务`）作为一个标签；分组树顺序、空分组进 6.5 的标签定义 |
| `tags` | 标签名作为标签；颜色进标签定义 |
| `note` | 备注 |
| `pinned` / `sort` | `u.pinned` / `u.sort`，同步 |
| usage `count` / `lastUsedAt` | 计数器 `c.uses`（本机设备桶）/ 参数外的 `u.lastUsedAt` |
| `createdAt` / `updatedAt` / `deletedAt` | 字段 HLC 取 `updatedAt`（设备 id `legacy`）；墓碑照搬 |

流程同第一版：`2fa.db` 备份为 `2fa.db.pre-vault`；配置过旧同步的，先用旧密钥把旧仓库 `vault.json` 拉下合并一次；写入后按自然键去重并推送；`meta.migrated_2fa` 记时间；旧仓库停写只读保留。

**2FA 接口不退化**：`/api/2fa/*`、`TwoFaDataResponse`（`entries` / `groups` / `tags` / `usage` / `sync`）、乐观锁 409、导入 / 导出、拖动排序、分组增删改移、标签增删改、置顶、使用计数、agent 接口（`list`、`code`）、内置浏览器自动填码全部保持原样。实现方式：`TwoFaStore` 的 vault 实现改为在「带 otp 类型的条目 + 标签定义」上做映射——`groupId` 是分组路径标签的稳定 id，`version` 映射条目 `rev`。前端 2FA 面板代码不需要改。

**邮箱 → 条目**（类型 `mail`）：`accounts.json` 备份为 `accounts.json.pre-vault`；`label` → 标题，`email/host/port/secure/user/password/mailbox` → `mail.*` 参数（password 🔒），`color` → `u.color`，`proxy` → 本机字段。`MailAccountStore` 接口不变。

**第一版 vault 数据**：**已定（Q2）不做兼容**，直接用新布局。核实依据（2026-12-10）：本机没有 `<数据目录>/vault/` 目录；远端 `<gh 登录名>/cosyee-vault` 仓库不存在（`gh api` 返回 404），而设置确认必定建仓库、加入必须远端已有数据，所以任何设备都没完成过启用。第一版设备升级后自然按新流程走；若本地意外存在第一版 `vault.db`（`meta.schema` 不是 2），启动时报 `error` 并提示，不做转换。

**回退**：旧文件全部保留，清理不自动执行。

## 十三、应急脚本

`scripts/cosyee-2fa-decrypt.mjs` 改名为 `scripts/cosyee-vault-decrypt.mjs`，同时保留对旧格式的兼容：

- `node decrypt.mjs <文件.json>`：提示输入恢复码（也可以用 `--code`），解出这个文件（`types.json` 或某个 `items-NN.json`，也可以一次传多个）里的全部行并打印，敏感参数的密封串一并解开。带 otp 类型的条目额外输出 `otpauth://` 链接和当前验证码。
- 遇到旧的 v2 文件时，仍然接受 Base64 密钥文件。
- 零依赖，Node 18 及以上可运行。仓库里的 `decrypt.mjs` 由设置流程上传，并在每次同步时检查是否需要更新。

## 十四、界面

本次（前端改动小，因为 2FA 和邮箱的接口形状不变）：
- 侧栏头像、账户菜单「保险箱」、启用 / 恢复码 / 立即同步对话框：保持第一版，同步状态列表改为「类型表 + N 个分片」汇总显示（不逐个列 16 片）。
- 2FA 面板：功能与布局不变；界面上可见的「2FA」字样改为「动态验证码」（搜索 2FA 仍能搜到）。
- 补做第一版缺的界面验收：亮色 / 暗色 / 窄屏截图。

下次：通用条目列表与编辑（含随笔 Markdown 编辑）、自定义类型编辑、回收站与历史界面。

## 十五、测试与验证

单测（vitest）：
- 第一版已有：信封与 kid、恢复码、X25519 封装、HLC、whois 核对、`vault.*` 7 天过期、远端冲突 / 丢失 / 回退 / 损坏 / kid 不同 / 仓库重建 / 900 KB。
- 类型：内置定义按并集升级（旧库少参数 → 启动后补齐）、不能删参数改 key、并发改同一自定义类型按参数并集收敛、未知 kind 按 text。
- 条目合并：每键 HLC、类型和标签按元素合并、自定义字段、计数器、墓碑与复活、按 otp / login / mail 自然键去重、交换律 / 结合律 / 幂等随机化。
- 字段级加密：直接读 `vault.db` 原始字节和解密后的 `body` 都找不到种子 / 密码明文；密封串换到别的条目或参数下解不开；列表接口不返回 🔒 值；`reveal` 拒绝 agent 令牌。
- 分片：manifest 读取、分片号稳定、空分片不建文件、只拉 SHA 变化的文件。
- 迁移：用现有测试数据迁移后，`/api/2fa/*` 与 agent 接口的返回和迁移前逐字段一致（含分组树、标签颜色、置顶、排序、使用计数）；邮箱接口一致；现有 `twofa`、`mail` 测试全部通过。

集成：同一进程两个实例 + 假 GitHub + 假 whois，走真实 HTTP 信箱：A 设置 → B 自动加入并迁移自己的旧 2FA → 双向修改收敛（含同一条目一边改密码、一边加标签）→ B 离线补齐 → 远端回退修复 → whois 不通过被拒 → `vault: 1` 的对端收不到邮件。

不在真实 GitHub 建测试仓库。真实 DPAPI / tailscale / GitHub / 两台真机的端到端，需要你在真机上点启用后一起看（见风险）。

## 十六、范围

**本次做**：
1. `vault_types` / `vault_items`（+ 标签定义、历史、同步状态、元数据）表结构与合并。
2. 内置类型 login / otp / note / mail 注册与按并集升级；自定义类型的后端增改与同步。
3. 敏感参数与敏感自定义字段的字段级加密，`reveal` 只开放给内部入口。
4. 远端改为 manifest + types + 16 个条目分片。
5. 2FA、邮箱迁进类型模型；2FA 与邮箱现有界面和功能不退化。
6. 条目 / 类型 / 标签的后端接口（为下次界面做准备）。
7. 前端：同步状态汇总、2FA 面板改名「动态验证码」、第一版界面补截图验收。

**下次做**：随笔编辑界面；自定义类型编辑界面；通用条目列表；回收站与历史界面；「给当前页面填写某条目的密码或验证码」接口（先核对当前页面域名与条目网址）；2FA skill 的 `code` 命令改为调用填写接口、不再向模型返回验证码；Chrome 扩展取验证码；银行卡、证件等类型；tabs。

**一直不做（第一版延续）**：版本号防回退、吊销设备 / 换密钥、多 GitHub 账号。

## 十七、风险

- 迁移完成前，旧的 `2fa.db` 和 `accounts.json.pre-vault` 仍然是明文或本机密钥加密的，作为回退保留；「关机丢失」这一条要等清理之后才算完全满足。
- 下次改造 skill 之前，`cosyee-2fa code` 仍会把 6 位验证码返回给模型（种子不会返回）。这是本次明确延后的已知缺口。
- 2FA 面板（界面入口）仍会拿到种子用于在前端算码，这属于「界面展示」入口；`/api/2fa/*` 只接受界面会话，不对 agent 令牌开放种子（实现时核对现有鉴权）。
- 还没升级的设备会继续写旧 2FA 仓库，升级时合并进来。
- 每次启动调用 DPAPI 起一次 PowerShell（约 0.5～1 秒）。
- 恢复码就是数据密钥本身，泄露等于全部泄露，不支持换密钥。

## 十八、敏感值的取值边界

- 能解密 🔒 的内部入口：①界面展示与复制（`/api/vault/items/:id/reveal`、2FA 面板现有数据接口）；②内置浏览器填写（下次的填写接口）；③Chrome 扩展取验证码（下次）；④服务端自身用途（邮箱 IMAP 登录、算 TOTP）。
- MCP 工具、CLI、其它给模型的接口：一律不返回、也不接受 🔒 字段。写入 🔒 值只能走界面。
- 下次的「给当前页面填写」接口：先核对当前页面域名与条目网址（`login.url`）一致，一致才在服务端取值直接填进页面，模型拿不到值；不一致拒绝。
