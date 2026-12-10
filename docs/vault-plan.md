# 保险箱整合方案（账号密码备忘 + 2FA + 加密同步层）

## 目标

把三块需求合成一个模块：
- 账号密码 / 纯备忘条目（会话 A「账号密码备忘功能」的设计，用户已认可）；
- 现有 2FA 模块 `server/src/twofa`；
- 会话 B「谷歌浏览器标签页堆积」需要的通用加密同步能力（tabs 扩展只在这里定同步层接口和两条约束，tabs 自己的实施方案见 `docs/tabs-plan.md`，由 B 会话编写）。
- 邮箱 IMAP 授权码（`server/src/mail`，现在只存本机、不同步）也接入同一个同步层（用户在「Chrome 标签页整理扩展设计」会话里新定，下称 C 会话）。

已定（三方讨论一致，2026-12-10 按用户新定的存储方案修订）：
- 通用加密同步层 `server/src/syncrepo/` 统一承载 2FA、tabs、邮箱凭据和账号密码。信任根改为「设备持有的密钥」：一把统一的数据密钥 K_data 按设备各封装一份，GitHub 上只有密文。原来明文放在 `cosyee-2fa-key` 仓库里的 K_sync 作废（D13–D17、第五节）。
- 新建两个私有仓库：`cosyee-vault` 存密文数据，`cosyee-vault-keys` 存设备名单和封装后的密钥。旧的两个仓库要等全部设备升级完、并问过用户后再删（D7、4.2）。
- 账号密码放进现有 2FA 模块和 `2fa.db`，存储分表、界面统一。
- 模型通过 4 个延迟加载的 MCP 工具录入和查找条目，拿不到秘密值。唯一例外是用户已接受的拍照录入。

**待用户定**：账号密码备忘（memo）和主密码密钥 K_memo 是否还在本期范围内，由 C 会话问用户。本文先保留 memo 的全部设计（D1–D5、D8–D12、5.7–5.9、第七到九节、P1–P6），并在相关处标注「待定」。信任根改了以后，K_memo 这一层的作用跟着变了，见 D2 的补充。

下文每个关键选择按「备选 / 选择 / 原因」写。

## 一、现状核实

| 事实 | 证据 |
|---|---|
| 本地 SQLite 里 2FA 种子是明文 | `server/src/twofa/db.ts:223` `secret TEXT NOT NULL`，`rowToEntry`（db.ts:96）原样返回 |
| 本地同步密钥是明文 Base64 文件 `dataHome()/2fa/key` | `server/src/twofa/index.ts:223` `keyPath()`、`:300` `writeLocalKey`；目录见 `server/src/server.ts:1560` |
| 远端两个私有仓库：`cosyee-2fa-vault/vault.json`（密文）和 `cosyee-2fa-key/key.txt`（密钥） | `index.ts:52-57` |
| 整份快照一次加密，信封 `{format:'cosyee-2fa-vault', v:2, iv, ct}`，没有 AAD | `server/src/twofa/crypto.ts:46-60` |
| 2 秒防抖 + 每小时定时同步，SHA 冲突重试 3 次 | `index.ts:59-61`、`:403-507` |
| 本地全空时自动探测同名私有仓库，连密钥一起恢复 | `index.ts:321-343` |
| 按 id 逐行合并：updatedAt 新者胜，平局比 version，再平局取远端；删除走 deletedAt 墓碑 | `server/src/twofa/merge.ts:22-30` |
| `GET /api/2fa/data` 把全部种子发给前端，前端自己算 TOTP | `index.ts:511-519`、`web/src/core/twofa/totp.ts` |
| agent 令牌只能访问 `/api/2fa/agent/*` 等前缀 | `server/src/http.ts:3810` |
| 正式发布的客户端只有 Tauri（`client/src-tauri`）：release 流水线只跑 `npx tauri build`。Electron（`desktop/`）只能本地 `npm run pack:desktop` 打包，不在发布流水线里 | `.github/workflows/release.yml:125`、`:169`；`package.json:21` |
| Tauri 客户端用 `node server.mjs` 拉起独立的服务端进程（入口 `server/src/index.ts`），**没有界面令牌**：`authToken` 为空时跳过令牌校验，只校验 Host 和 Origin；不带 Origin 头的请求直接放行。默认绑定 Tailscale 模式，本机和 tailnet 内的设备都能访问。也就是说，本机任何进程（包括模型的 shell 里一条 curl）都能调用所有非 agent 接口 | `client/src-tauri/src/local.rs:1-6`；`server/src/index.ts:15`；`server/src/http.ts:3779-3786`；`server/src/security.ts:141-142` |
| Electron 版的界面令牌明文存在 `userData/config.json`，不走环境变量，claude 子进程不会继承，但同一 Windows 用户的 shell 可以直接读这个文件 | `desktop/src/config.ts:92`、`desktop/src/main.ts:141`、`server/src/desktop-entry.ts:4` |
| Tauri 主窗口加载的是服务端网页（远程页面），只能调用 `capabilities/remote.json` 里列出的命令；现在没有剪贴板命令，网页复制走 `navigator.clipboard` 或 `execCommand('copy')`。Rust 侧已依赖 `windows` 0.62 | `client/src-tauri/capabilities/remote.json`；`client/src-tauri/src/titlebar.js:712-715`；`client/src-tauri/Cargo.toml` |
| cosyee MCP 工具在 runner 里注册，`_meta: {'anthropic/alwaysLoad': true}` 表示直接加载；不加就是延迟加载（例：`delegate_agents`） | `server/src/delegate/mcp.ts:17`、`:173-183`；`server/src/claude/runner.ts:1189` |
| 用户消息的图片附件以路径形式出现（`kind:'img'`） | `shared/src/view.ts:112-118` |
| 邮箱凭据只存本机：`dataHome()` 下的邮箱目录里有随机 256 位密钥文件 `key`（0600）和 `accounts.json`，密码或授权码用 AES-256-GCM 加密成 `{iv, tag, data}`，不同步。账号记录只有 `createdAt`，没有 updatedAt / version / deletedAt；`proxy` 字段是各机器自己的代理配置 | `server/src/mail/store.ts:1`、`:80-109`、`:202`；`server/src/mail/crypto.ts:17` |
| GitHub 令牌：优先读环境变量 `GH_TOKEN` / `GITHUB_TOKEN`，否则执行 `gh auth token`（不带 `--user`，取的是 gh 当前活动账号）。sync_state 记录首次配置时的 `ghLogin` | `server/src/twofa/github.ts:101-130`；`index.ts:340` |
| 服务端 Node v24.19；server 只有 3 个依赖，没有原生模块；应急脚本 `scripts/cosyee-2fa-decrypt.mjs` 承诺零依赖、Node 18+ 可跑 | `server/package.json:14-18`、`index.ts:120` |

## 二、总体架构

```
           界面（web，含手机经 tailnet）              会话里的模型
   统一面板 / 录入卡片 / 查看卡片 / 解锁框        memo_create/search/show/update（MCP，进程内）
                 │  /api/vault/*（解锁会话令牌）                    │
                 ▼                                              ▼
 ┌──────────────────────── server/src/twofa（TwoFaService）───────────────────────┐
 │ entries（2FA，不变）  items（账号密码/备忘，新）  drafts / audit（新）           │
 │ secretRules.ts（关键词识别）  search.ts（跨两表搜索）  memoKey.ts（K_memo 解锁） │
 └─────────────────────────────────┬───────────────────────────────────────────────┘
                                   ▼
               server/src/syncrepo（通用加密同步层，新）
   设备密钥（本机 DPAPI / 0600）→ 解开本设备的 wrap → K_data（只在进程内存）
     命名空间：2fa → 2fa.json   mail → mail.json（server/src/mail 接入）
               memo（待定）→ memo.json + memo-key.json + memo-att/*   tabs → tabs/<hmac16>/*（B 会话接入）
                                   ▼
   GitHub：cosyee-vault（全部数据密文）   cosyee-vault-keys（设备名单、wrap 文件、加入请求、重置标记）
   旧仓库 cosyee-2fa-vault / cosyee-2fa-key：过渡期继续镜像 2FA，全部设备升级并经用户同意后删除
```

密钥：
- **K_dev（每台设备一对 X25519 密钥）**：私钥在本机，Windows 用 DPAPI 加密后落盘，Linux 用 0600 文件；公钥写进设备名单。只用来解开本设备那份 K_data 封装。
- **K_data**：统一的 32 字节数据密钥，加密 `cosyee-vault` 里所有文件和设备名单，取代原来的 K_sync。它只以封装形式存在 keys 仓库里，运行时只存在服务端进程内存里。
- **K_rec（恢复密钥，X25519）**：首次设置时生成，私钥让用户离线保存，公钥写进名单。全部设备丢失时用它恢复。
- **K_memo（待定）**：只加密账号密码的秘密字段和照片附件，由主密码派生的 KEK 包裹，解锁后只存在服务端进程内存里。

## 三、关键选择

### D1 账号密码条目放在哪
- 备选：①新建独立模块和独立库；②在 entries 表加 type 列，三种条目共用一张表；③同一个 `2fa.db` 新建 items 表，界面统一展示。
- 选择：③。
- 原因：entries 的 secret / algorithm / digits 都是必填，硬塞进去要放宽约束，还会改动 vault.json 的结构。那样其他机器上的旧版客户端和 `decrypt.mjs` 都会受影响。①则要重做标签、分组、同步配置和 GitHub 登录。③只新增表，tags / groups 两张表共用，2FA 数据和远端格式一行都不动。

### D2 秘密字段怎么加密
- 备选：①整份 memo.json 都用 K_memo 加密；②全部用 K_sync（和 2FA 同级）；③外层用 K_sync，秘密字段在行内再用 K_memo 单独加密。
- 选择：③。
- 原因：①锁定时没法合并、同步和搜索，memo_search 必须先解锁，模型搜索和 tabs 排除名单都会失效。②在 GitHub 被攻破时会把密码和 2FA 种子一起泄露，攻击者两个因素都拿到。③锁定时元数据照常同步和搜索；本地 SQLite 和远端都只存秘密字段的密文，偷走本地磁盘或攻破 GitHub 都拿不到密码。
- 代价：标题、网址、账号、正文在 GitHub 被攻破时会泄露，这和现有 2FA 的 issuer / account 是同一级别。
- 补充（信任根改为设备密钥后）：K_data 不在 GitHub 上，只泄露 GitHub 账号已经解不开任何数据，③原来的主要理由「GitHub 被攻破时保住密码」不再成立。K_memo 剩下的作用是：①本机其他代码和 tailnet 上的设备能调用接口、读到 K_data 层的数据，但拿不到密码，因为 reveal 要求解锁会话令牌（D10）；②被吊销或丢失的设备即使解开了 K_data，也拿不到密码；③模型调用工具时永远碰不到密码明文。memo 是否保留、K_memo 是否保留，由 C 会话问用户。如果去掉 K_memo，秘密字段和 2FA 种子一样只受 K_data 保护，第 5.7–5.8 节和 D4、D5、D10 整体删除。

### D3 正文算不算秘密字段
- 备选：①正文整体算秘密；②正文算非秘密，命中关键词时只提示；③正文算非秘密，命中关键词时默认自动挪进秘密字段，用户可以撤销。
- 选择：③（A 提出的条件）。
- 原因：①会让正文没法搜索，模型也没法根据正文判断候选条目。②里用户最常见的写法是「账号 xxx 密码 abc123」顺手写在一段话里，只提示的话多数人会忽略，密码就以 K_sync 级别留在正文里。③保存时把命中的值移进秘密字段，正文里替换成占位符 `{{secret:<fieldId>}}`（界面渲染为「●密码」），卡片上提示「已移出 1 处，点此撤销」。memo_search 回传给模型的正文片段再过一遍同一套规则打码。

### D4 主密码 KDF
- 备选：①Argon2id；②scrypt；③PBKDF2。
- 选择：②scrypt，N=2^17、r=8、p=1，salt 16 字节。
- 原因：Node 的 `crypto.argon2` 从 24.7 才有，而且是实验性 API；不用它就要引入原生依赖，打包和跨平台都更麻烦。`decrypt.mjs` 承诺零依赖、Node 18+ 可跑，scrypt 在 `node:crypto` 里一直是稳定 API。scrypt 和 Argon2id 都是内存困难型算法，PBKDF2 不是，抗 GPU 弱得多。信封里记录 kdf 名称和参数，以后可以换。
- 实现注意：128·N·r = 128 MB，超过 `crypto.scrypt` 默认 maxmem 32 MB，服务端和 `decrypt.mjs` 都要显式传 `maxmem: 256 * 1024 * 1024`，并加单元测试覆盖（不传时会报错）。

### D5 解锁状态缓存
- 备选：①每次查看都输主密码；②解锁后 K_memo 存进程内存，闲置自动锁；③DPAPI 加密后落盘，「记住本机」；④Windows Hello。
- 选择：第一阶段做②，闲置 15 分钟自动锁（可设置），服务重启也锁。解锁状态按客户端会话区分，见 D10：哪个页面输了主密码，哪个页面才算解锁。①作为可选的「严格模式」设置，默认关闭。④放到后续阶段（P6，只做 Tauri 客户端），实现前先调研。不做③。
- 原因：模型的 Bash / PowerShell 工具和服务端以同一个 Windows 用户身份运行，DPAPI 数据一条 PowerShell 命令就能解开，③等于把 K_memo 交给本机任何代码。设备私钥 K_dev 用 DPAPI（D14）并不矛盾：K_dev 只保护 K_data，K_data 本来就在本机服务端内存里、本机代码可以经接口间接读到它保护的数据；K_memo 要防的恰恰是本机代码。②里 K_memo 只在内存里，一般的读文件拿不到。④可以每次要求用户本人确认（对固定挑战签名再派生 KEK），这才是模型绕不过去的用户在场校验。

### D6 2FA 种子要不要升级到主密码保护
- 备选：①升级到 K_memo；②保持 K_sync。
- 选择：②，2FA 种子只受 K_data 保护（原 K_sync 级别）。
- 原因：密码受主密码保护、2FA 种子不受时，本机代码或丢失设备最多拿到第二因素，凑不齐两个因素。而且 ① 会让 `cosyee-2fa code` 无人值守取码、在内置浏览器里自动填验证码这些现有能力在锁定时全部失效。本地种子明文和前端拿到全部种子这两个问题记进风险（第十二节），作为可选的后续加固，不在本方案里改。

### D7 同步层是否通用化、文件怎么分
- 备选：①继续只用一个 vault.json，把 memo 和 tabs 都塞进去；②每个命名空间建一个新仓库；③沿用 `cosyee-2fa-vault` 仓库，按命名空间分文件。
- 选择：③，并把加解密、GitHub 客户端、按行合并和调度抽到 `server/src/syncrepo/`。
- 原因：①会让 tabs 每天几十次的改动和 2FA 抢同一个文件，同步频繁冲突、每次全量重传；旧版客户端也不认识新字段。②要改换机自动发现（`index.ts:321` 按固定仓库名探测）和 setup 流程，还要用户多授权仓库。③只加文件，旧版客户端只读写 vault.json，会忽略新文件。vault.json 保持 v2 信封不迁移；新文件用 v3 信封。

### D8 用户消息里的照片怎么进条目
- 备选：①模型只看图整理非秘密字段，密码由用户在卡片里手抄；②模型可以把从照片里识别出的秘密值回填到草稿。
- 选择：②，但有条件（A 提出）：memo_create 带 `source_attachment` 时才接受 `secrets_from_image`。附件必须是本会话近期用户消息里的图片附件，只能用一次。识别出的值只进服务端草稿，用户在卡片里核对后才落库，工具结果不回传这些值。
- 原因：用户选了「让模型看原图」，模型已经看过密码，再禁止回填只会让用户手抄一遍，安全性没有提高。绑定会话和一次性使用，是为了防止随便一次调用都带上附件 id 来绕过「不接受秘密字段」的规则。

### D9 照片尺寸
- 备选：长边 1600px / 2000px / 原图。
- 选择：长边 2000px，JPEG 质量 0.85，压缩后上限 5 MB。
- 原因：1600px 时手写小字和密保卡上的小字可能看不清（A 的意见）；原图动辄 5–10 MB，每张都会永久留在 git 历史里。

### D10 查看秘密值的接口
- 备选：①解锁后全局生效，任何调用方都能取明文；②再加界面点击后签发的一次性确认码（A 最初的提议）；③解锁时签发「解锁会话令牌」，只存在输入主密码的那个页面的 JS 内存里，读取秘密值的接口必须带上它。
- 选择：③。令牌是 32 字节随机数，放在请求头 `x-cosyee-vault-session` 里；不写 cookie、localStorage 或磁盘，刷新页面后要重新解锁。每个令牌闲置 15 分钟失效；所有令牌都失效后，服务端清零 K_memo。每次查看、复制、填充都记一条审计（只记条目、字段、时间、来源，不记值）。
- 原因：Tauri 版服务端根本没有界面令牌，本机任何进程都能调用接口（第一节）。所以①意味着用户在界面上解锁后的 15 分钟内，模型的 shell 一条 curl 就能取走明文。②的确认码也是普通接口签发的，本地代码可以自己申请、自己兑换，挡不住。③里的令牌只有知道主密码的人才能拿到，本地代码就算拿到界面访问权限，也拿不到解锁会话令牌。剩下的攻击面是 dump 网页或服务端进程的内存、往 Cosyee 网页注入脚本，见第十二节。这样也满足 A 提出的「每次查看都要用户在界面上操作」：令牌只在用户解锁过的那个页面里。
- 解锁接口本身的保护（A 补充）：解锁接口同样对本机任何进程和 tailnet 设备开放，所以要加两项保护，细节见 5.2。①防暴力尝试：按全局计数退避，不按来源计数，因为本机进程可以伪造来源。②防内存耗尽：所有 KDF 计算走全局单并发队列，排队超过 3 个就拒绝。

### D11 拼音首字母搜索放在哪
- 备选：①前端算；②服务端保存时预先算好，存进搜索列。
- 选择：②，服务端引入纯 JS 库 `pinyin-pro`（esbuild 打进 bundle，不是原生模块）。
- 原因：A 要求界面搜索和 memo_search 走同一个接口，规则只能实现一份。前端也就不用为每台设备下载拼音字典。

### D12 自动填密码走哪条路
- 备选：①模型用 browser skill 的 `fill <ref> <密码>`；②服务端经 CDP 直接写入内置浏览器，模型只传条目 id 和输入框 ref；③系统 Chrome 扩展填充。
- 选择：②，放在后续阶段。第一版不做③。
- 原因：①会让密码进入模型上下文。③要让本机接口能把密码交给扩展，就得防住任意网页和其他扩展调用这个接口，攻击面大很多（B 的意见）。②复用现有内置浏览器的 CDP 通道，写入前可以校验当前页面域名。

## 四、数据模型与迁移

### 4.1 新表（都在 `dataHome()/2fa/2fa.db`）

`items`（账号密码 / 纯备忘）：

| 列 | 说明 | 加密层 |
|---|---|---|
| `id` TEXT PK | uuid | — |
| `kind` | `'login'` / `'note'` | — |
| `title` | 必填 | K_sync |
| `body` | 必填，自由正文，可含 `{{secret:<fieldId>}}` 占位符 | K_sync |
| `aliases` JSON | 口语化别名，如「招行卡」「公司邮箱」 | K_sync |
| `urls` JSON | 网址列表，非秘密，锁定时可读（tabs 排除名单要用） | K_sync |
| `account` | 账号 | K_sync |
| `fields` JSON | 非秘密自定义字段 `[{id,label,value}]`，密保问题的「问题」放这里 | K_sync |
| `secrets` JSON | `[{id, label, type:'password'\|'pin'\|'qa_answer'\|'recovery'\|'custom', iv, ct, updatedAt, history:[{hid, iv, ct, replacedAt}]}]` | 值用 K_memo，AAD = `item:<id>:field:<fieldId>`（history 用 `:h:<hid>`） |
| `attachments` JSON | `[{id, mime, size, sha256, createdAt, deletedAt}]`，文件本体另存 | 文件用 K_memo |
| `links` JSON | 关联的 2FA entry id 列表 | K_sync |
| `tags` JSON、`group_id` | 共用现有 tags / groups 表 | K_sync |
| `search_text` | 服务端预先算好的小写拼接串：标题、别名、网址域名、账号、标签名、打码后的正文、拼音全拼和首字母 | 本地列，不同步 |
| `pinned`、`sort`、`created_at`、`updated_at`、`deleted_at`、`version` | 同 entries | K_sync |

- 历史版本：每个秘密字段保留最近 10 个旧值。合并时 history 按 `hid` 取并集，所以两台机器并发改同一个密码时，被覆盖的那个值仍留在历史里，不会丢。
- `sync_files`：`path` PK、`ns`、`remote_sha`、`dirty`、`last_sync_at`、`last_error`（见第六节）。
- `vault_drafts`：`id`、`session_id`、`payload` JSON（非秘密字段 + K_memo 加密的 `secrets_from_image`）、`source_attachment`、`created_at`、`expires_at`（24 小时）。草稿只在本机，不同步。
- `vault_meta`：单行，存本机解锁设置（闲置分钟数、严格模式）。memo-key.json 同步下来后在本地缓存一份。
- `vault_audit`：`at`、`item_id`、`field_id`、`action`（reveal / copy / fill）、`origin`（ui / mcp-show），不记值，保留 90 天。
- 附件本体：本地 `dataHome()/2fa/attachments/<attId>.bin`（K_memo 加密，AAD = `att:<attId>`）。

### 4.2 迁移（现有 2FA 数据不能丢）

1. 启动建表前先检查 items 表是否存在；不存在说明是首次升级，先 `PRAGMA wal_checkpoint(TRUNCATE)`，再把 `2fa.db` 复制成 `2fa.db.bak-<yyyymmdd>`，然后才建表。
2. 新表全部用 `CREATE TABLE IF NOT EXISTS`，写在 `TwoFaDb.initSchema`（`db.ts:217`）里，按 `migrateEntrySort`（`db.ts:279`）的幂等写法。entries / groups / tags / usage 表不改。
3. `sync_state.remote_sha` 迁移成 `sync_files` 中 `vault.json` 那一行；`sync_state` 继续保存 repo / keyRepo / ghLogin 配置，不删除旧列。
4. 远端 vault.json 不迁移、格式不变。旧版客户端会忽略新文件。旧版客户端如果删除了一个 memo 条目还在用的标签，条目里留下的是失效的标签 id，界面直接忽略。
5. 验收：用升级前的 `2fa.db` 副本启动新版，entries / groups / tags 逐行和升级前一致，与远端同步一次后 vault.json 能用旧版 `decrypt.mjs` 解开。

## 五、加密与密钥管理

### 5.1 memo-key.json（存放在 vault 仓库，本地也缓存一份）

```json
{
  "format": "cosyee-vault-key", "v": 1, "kid": "memo",
  "kdf": { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "<b64>" },
  "byPassword": { "iv": "<b64>", "ct": "<b64>" },
  "byRecovery": { "iv": "<b64>", "ct": "<b64>" },
  "updatedAt": "...", "version": 1
}
```

- KEK = scrypt(主密码, salt)。`byPassword` = AES-256-GCM(KEK, K_memo)，AAD = `cosyee-vault-key|memo|password`。
- 恢复密钥：随机 32 字节，按 Base32 每 4 位一组显示，只在设置主密码时显示一次，让用户离线保存（和 SKILL.md 里提醒离线保存 GitHub 恢复码同一个道理）。`byRecovery` = AES-256-GCM(恢复密钥, K_memo)。恢复密钥本身不经过 KDF，因为它是 256 位随机数。
- 这个文件不放 `cosyee-2fa-key` 仓库。它本身靠主密码保护，和 K_sync 放在一起没有意义。
- 改主密码：只重新包裹 K_memo，`version + 1`，数据不用重新加密。用恢复密钥解锁后必须设新主密码。
- 首次设置：先拉远端 memo-key.json；已存在就要求输入原主密码解锁，不再新建。PUT 不带 sha 时如果返回冲突，就重新拉取后改走解锁流程。这样可以避免两台机器各自生成一把 K_memo。

### 5.2 解锁状态（`server/src/twofa/memoKey.ts`）
- `unlock(password)` 校验成功后，K_memo 只保存在进程内存的 Buffer 里，并签发一个解锁会话令牌返回给这个页面（D10）。读秘密值、落库秘密值、填充都要求带有效令牌；其他页面和设备要自己输主密码解锁。闲置计时器到期（默认 15 分钟，每次查看、录入时重置）或调用 `lock()` 时用 `fill(0)` 清零。服务重启后处于锁定状态。
- 失败退避：连续失败次数全局计数（不按来源 IP 或客户端区分），持久化在 `vault_meta` 里，重启不清零。前 5 次不限制，从第 6 次起每次失败后的锁定时间翻倍（1 秒、2 秒、4 秒……），上限 15 分钟；锁定期间的请求直接返回 429 和剩余秒数，不跑 KDF。成功解锁后计数清零。主密码、恢复密钥、Windows Hello 三种解锁方式共用这个计数。每次失败写一条审计（`action:"unlock_fail"`，记时间、方式、来源，不记输入内容），界面解锁框和设置页显示「最近 N 次解锁失败」及时间。
- KDF 并发：所有 scrypt 计算（解锁、设置主密码、改主密码）都进 `memoKey.ts` 里的全局单并发队列，同一时间最多跑一个；排队超过 3 个的新请求直接返回 503「解锁请求过多」，不入队。原因：每次 scrypt 占 128 MB，不排队的话，并发请求可以把服务端内存撑爆。
- 严格模式：不缓存 K_memo，每次查看、复制、落库都要求输入主密码，用完立即清零。
- 手机经 tailnet 访问时一样在网页里输入主密码，传输由 WireGuard 加密。
- 主密码、K_memo、恢复密钥都不写日志，不进 WS 广播，不进任何工具结果。

### 5.3 秘密值识别规则（`server/src/twofa/secretRules.ts`，一份实现三处共用）
- 规则：标签关键词（密码、口令、pwd、pass、password、PIN、密保、安全问题答案、恢复码、recovery、backup code、私钥、助记词、seed、CVV、安全码），后面跟分隔符（`：:=` 、「是」、空格），值取到空白或句末为止。只按关键词识别，不靠「像不像密码」这种启发式猜测，避免误报。
- 用在三处：①保存时扫描正文，命中就自动挪进秘密字段（D3）；②memo_create / memo_update 入参校验，命中就拒绝；③memo_search 回传的正文片段打码。
- 单测：中英文混写、全角冒号、一行多个、URL 里的 `pass=` 不误报。

## 六、同步层 `server/src/syncrepo/`（与 B 会话已对齐的接口）

```ts
// types.ts
export interface SyncRow { id: string; updatedAt: string; version: number; deletedAt: string | null }

/** v3 信封；AES-256-GCM，AAD = `${format}|${v}|${ns}|${kid}|${path}`，防止把一个文件的密文挪到另一个路径 */
export interface EnvelopeV3 { format: 'cosyee-vault'; v: 3; ns: string; kid: KeyId; iv: string; ct: string }
export type KeyId = 'sync' | 'memo';

export interface MergeOutcome<S> { merged: S; changedLocal: boolean; differsFromRemote: boolean }

export interface SyncNamespace<S = unknown> {
  ns: string;
  prefix: string;              // 'tabs/'，或者就是一个文件 'memo.json'
  kid: KeyId;
  debounceMs: number;          // 2fa/memo 2000，tabs 600000
  intervalMs: number;          // 都是 3600000
  codec: 'v3' | 'legacy-2fa';  // legacy-2fa 只给 vault.json 用，沿用 crypto.ts 的 v2 信封
  exportLocal(path: string): S | null;
  applyMerged(path: string, merged: S): void;
  merge(path: string, local: S | null, remote: S): MergeOutcome<S>;
  onRemoteDiscovered?(paths: string[]): void;
}

export interface FileSyncState {
  path: string; ns: string; remoteSha: string | null; dirty: boolean;
  lastSyncAt: string | null; lastError: string | null;
}

// index.ts
export class SyncRepo {
  constructor(opts: { store: SyncStateStore; keys: KeyRing; gh: GitHubClient; now?: () => Date });
  register(ns: SyncNamespace): void;
  markDirty(ns: string, path: string): void;
  syncNow(ns: string, path?: string): Promise<FileSyncState[]>;
  listRemote(prefix: string): Promise<Array<{ path: string; sha: string }>>;
  status(ns?: string): FileSyncState[];
  nameFor(input: string): string;
}

export interface KeyRing { get(kid: KeyId): Promise<Buffer | null> }   // memo 锁定时返回 null

/** 由 TwoFaDb 实现：仓库配置沿用 sync_state 表，按文件状态存 sync_files 表 */
export interface SyncStateStore {
  repo(): { repo: string | null; keyRepo: string | null };
  getFile(path: string): FileSyncState | null;
  putFile(s: FileSyncState): void;
}

// merge.ts（从 twofa/merge.ts 抽出的通用部分；twofa/merge.ts 改为调用它，行为不变）
export function mergeRows<T extends SyncRow>(local: readonly T[], remote: readonly T[]): T[];
```

行为约定：
1. **每个文件单独处理**：单独串行化、单独记 SHA、SHA 冲突重试 3 次，行为和现在的 `syncLocked`（`index.ts:403`）一样。
2. **脏标记落盘**（B）：`markDirty` 立即把 `dirty=1` 写进 `sync_files`，新文件（比如新月份分片）也在这时登记；同步成功后清零。启动时有脏文件就立即排一次同步，不等整点。原因：tabs 防抖 10 分钟，这期间服务重启的话，只放内存的脏标记会丢。
3. **跳过没变的文件**（B）：`syncNow(ns)` 不传 path 时先调用 `listRemote(prefix)`，远端 SHA 等于本地 `remoteSha` 且本地不脏的文件直接跳过，不 GET、不合并。单文件命名空间（memo.json）用一次 GET 代替。
4. **提交信息不带身份信息**（B）：commit message 只写固定文字 `sync <ns>`（vault.json 保持现有的 `sync 2fa vault <时间>`），不写路径、邮箱、标题、条目名。committer 由 GitHub 按 token 身份填写，不额外传。
5. **大小保护**（B）：写入前检查加密后的大小，超过 900 KB 就拒绝写入，记进 `lastError`。原因：Contents API 的 JSON 读取方式只支持 1 MB 以内的文件。附件 `memo-att/*.bin` 读取走 raw 媒体类型（`accept: application/vnd.github.raw`），压缩后上限 5 MB，超出就在界面上拒绝保存。
6. **文件名不泄露身份**：`nameFor` = HMAC-SHA256(HKDF-SHA256(K_sync, info='cosyee-name-v1'), input) 的前 16 位十六进制。不用裸 sha256，因为邮箱可以猜，别人拿候选邮箱一算就能确认（B）；不直接拿 K_sync 做 HMAC，是为了按用途派生子密钥，不让同一把密钥兼做两件事。
7. **锁定不影响同步**：memo.json 外层是 K_sync，锁定时照常合并、同步；附件文件用 K_memo 整体加密、内容不可变、不需要合并，锁定时也照常上传、下载密文。同步层只有在命名空间真的需要用 memo 密钥解密时才会拿到 null，这时跳过该操作并记进 lastError。
8. **GitHub 客户端**：`twofa/github.ts` 移到 `syncrepo/github.ts`，新增 `listDir(prefix)` 和 `getRaw(path)`；`twofa/index.ts:41` 的导出改为从新位置再导出，外部引用不变。

远端文件一览：

| 路径 | 命名空间 | 信封 / 密钥 | 内容 |
|---|---|---|---|
| `vault.json` | 2fa | v2 / K_sync | 不变 |
| `memo.json` | memo | v3 / K_sync | `{schema:1, items:[…]}`，秘密字段在行内是 K_memo 密文 |
| `memo-key.json` | memo | 明文 JSON，内容是包裹后的 K_memo | 第 5.1 节 |
| `memo-att/<attId>.bin` | memo | K_memo，AAD=`att:<attId>` | 照片，写一次，不再修改 |
| `tabs/<hmac16>/<yyyy-mm>.json`、`tabs/<hmac16>/settings.json` | tabs | v3 / K_sync | 见 `docs/tabs-plan.md` |
| `README.md`、`decrypt.mjs` | — | 明文 | README 补一节「账号密码的恢复」 |

`decrypt.mjs` 扩展：增加 `node decrypt.mjs memo memo.json memo-key.json`，交互输入主密码或恢复密钥后解出全部条目（scrypt 显式传 maxmem），仍然零依赖。

## 七、MCP 工具

注册方式：新文件 `server/src/twofa/mcp.ts` 导出工具定义，在 `server/src/claude/runner.ts:1189` 附近的 extra 工具列表里加进去，写法参照 `server/src/collab/sessionMsg.ts:16`。**不加** `_meta: {'anthropic/alwaysLoad': true}`，延迟加载，写法参照 `delegate_agents`（`server/src/delegate/mcp.ts:173-183`）。

- 只给主会话用：子代理和委派任务调用时直接返回错误，判断方式同 `request_compaction`（`runner.ts:1175`）。原因：A 定的安全边界要求秘密字段不进委派任务，委派任务也不需要录入或查看条目。
- 不提供 memo_delete：删除只能在界面上做，模型误删的代价太高。
- 工具描述里写明：秘密值只能在卡片里录入和查看，工具结果里永远不会出现秘密值。

| 工具 | 入参 | 返回给模型 | annotations |
|---|---|---|---|
| `memo_create` | `kind`、`title`（必填）、`body`（必填）、`aliases`、`urls`、`account`、`tags`（标签名）、`fields`、`secret_slots`（只给出要录入哪些秘密字段，如 `[{label:'登录密码', type:'password'}]`，不带值）、`links`、`source_attachment`（图片附件路径）、`secrets_from_image`（`[{label, type, value}]`，只在有 `source_attachment` 时接受） | `已生成录入卡片，草稿 <draftId>，等待用户在卡片里填写并保存。` | — |
| `memo_search` | `query`（必填）、`kind`（login / note / totp / all）、`limit`（默认 10） | 候选列表：`{kind, id, title, account, urls, aliases, tags, links, snippet}`，snippet 是打码后的正文片段；命中 2FA 时 `kind:'totp'`，只回 issuer / account / 分组路径 | readOnly |
| `memo_show` | `id`（必填）、`field`（可选，要突出显示的秘密字段） | `已在界面展示条目「<标题>」。` | readOnly |
| `memo_update` | `id`、`version`（乐观锁）、只能改非秘密字段，外加 `links` | 更新后的元数据（同 memo_search 的单条格式） | — |

校验：
- 所有入参的字符串都过 `secretRules`。memo_create 没带 `source_attachment` 时命中就拒绝，错误信息是「疑似秘密值，请让用户在卡片里填写」；memo_update 一律拒绝。
- `source_attachment` 必须同时满足：是本会话最近 30 分钟内某条用户消息里 `kind:'img'` 的附件（`shared/src/view.ts:112`），并且没有被别的草稿用过。服务端由 runner 提供当前 sessionId 来核对，不信任模型传入的会话标识。
- `secrets_from_image` 的值收到后立即用 K_memo 加密存进草稿；锁定时只放在内存草稿里，等卡片解锁后再落库，不明文落盘。

已知的记录面（写进风险）：工具调用的入参会原样留在 Claude 会话记录（jsonl）里，所以 `secrets_from_image` 的值会和照片本身一起留在会话记录里。这与用户已接受的「照片进一次模型请求和会话记录」是同一类代价。界面渲染工具卡片时这个参数必须打码（`web/src/core/reducer/util.ts:79` 的工具摘要字段不能包含它）；会话翻译、自动标题、evolve 上报这些读取会话内容的地方，要跳过 memo_create 的入参。

## 八、流程

### 8.1 会话录入「记一下 XX 的密码」
1. 模型调用 `memo_create`，预填非秘密字段和 `secret_slots`。
2. 服务端建草稿，界面在这条工具调用的位置渲染录入卡片。草稿存在服务端，刷新页面卡片不丢，24 小时过期。
3. 卡片锁定时先显示主密码输入框；用户填秘密字段后保存，请求 `POST /api/vault/drafts/:id/commit`（带解锁会话令牌），由服务端加密落库。正文命中关键词时按 D3 自动挪走，并提示可撤销。
4. 模型不会收到保存结果，也不需要。用户接着在会话里说话时，模型可以用 memo_search 确认条目存在。

### 8.2 拍照录入
1. 用户在会话里发照片（手机经 `/api/uploads` 上传，或电脑粘贴），模型看原图，调用 `memo_create`：整理标题、正文、标签、口语化别名，带上 `source_attachment` 和识别出的 `secrets_from_image`。
2. 卡片显示识别结果（秘密字段默认遮挡，可点开核对），用户确认后保存。
3. 保存时界面把原图缩到长边 2000px（canvas，JPEG 0.85），上传到 `POST /api/vault/drafts/:id/attachments`，由服务端用 K_memo 加密。
4. 卡片里的「保存后删除原图」默认勾选：原图在 `uploads/` 下时删除（`server/src/uploads.ts:33`，否则它会明文留 7 天）；不在 uploads 下时只提示文件路径，不删除用户自己的文件。

### 8.3 搜索
- 界面简单搜索：统一面板顶部的搜索框，请求 `GET /api/vault/search?q=&kind=&tag=`，匹配 `search_text` 和 entries 的 issuer / account / 备注 / 标签 / 分组路径，支持拼音全拼和首字母，不经过模型。
- 会话搜索：用户描述需求，模型调用 `memo_search`（同一个搜索实现）拿候选，判断后调用 `memo_show` 弹卡片。只有一个候选时模型可以直接 show；多个候选时先问用户。
- 排序：标题或别名完全匹配 > 前缀匹配 > 拼音首字母 > 网址域名 > 其他字段；分数相同时按使用次数。

### 8.4 查看与复制
1. 查看卡片默认遮挡秘密字段。用户点「显示」或「复制」→ `POST /api/vault/reveal {itemId, fieldId}`，请求头带 `x-cosyee-vault-session`（D10），返回明文。没有有效令牌时先弹主密码输入框。
2. 复制后 30 秒清空剪贴板，三种客户端分别处理：
   - **Tauri（正式发布版，主要路径）**：新增 Rust 命令 `clipboard_secret_copy(text, ttlSecs)`，权限 `allow-clipboard-secret` 加进 `capabilities/remote.json`。Rust 端写剪贴板时在 Windows 上设置「不进剪贴板历史和云剪贴板」（`ExcludeClipboardContentFromMonitorProcessing` / `CanIncludeInClipboardHistory=0`，arboard 的 `exclude_from_history`），只在 Rust 内存里保存这个值的哈希；到时间后读一下剪贴板，哈希还相同才清空，避免清掉用户后来复制的东西。计时器在 Rust 侧，页面跳转或关闭也照常清空。
   - 不用官方 `tauri-plugin-clipboard-manager`：它要把读剪贴板的权限开放给远程页面，`remote.json` 匹配的是 `http://*:*`，权限范围太大；它也不能设置「不进剪贴板历史」。
   - **Electron（本地打包版）**：`desktop/src/preload.ts` 暴露同样语义的 `copySecret(text, ttl)`，主进程用 Electron clipboard 实现，同样只在内容没变时清空。
   - **纯浏览器（手机经 tailnet）**：尽力而为，页面在前台时 `navigator.clipboard.writeText('')`，不保证成功，卡片上写明。前端按 Tauri 命令 → Electron preload → 浏览器接口的顺序选择可用的实现。
3. 关联的 2FA 条目在同一张卡片里显示实时验证码，复用现有前端 TOTP。

### 8.5 后续阶段：内置浏览器填充与登录后保存
- 新增 MCP 工具 `memo_fill(id, account_ref, password_ref)`（延迟加载）：服务端校验内置浏览器当前页面的可注册域名（eTLD+1）和条目网址一致、K_memo 已解锁，首次给某个条目加域名组合填充时在界面弹确认（确认请求带解锁会话令牌，模型调用本身不能完成填充），然后经 CDP 直接写入输入框。模型只收到「已填入」。验证码继续走现有的 `cosyee-2fa code` 路径。
- 登录后提示保存：内置浏览器检测到带密码框的表单提交后，在界面弹「保存到保险箱？」卡片，密码由服务端从页面直接读进草稿，不经过模型。

## 九、界面范围

- 统一面板：在现有 2FA 面板（`web/src/ui/twofa/TwoFactorPanel.tsx`）顶部加类型切换「全部 / 密码 / 2FA / 备忘」，入口不变（标题栏的盾牌钥匙图标）。列表共用现有的分组树、标签和拖动排序。
- 新组件（`web/src/ui/twofa/`）：`VaultItemForm`（录入 / 编辑，秘密字段逐个标记，显示「已移出 N 处，点此撤销」）、`VaultItemCard`（查看，遮挡、显示、复制、历史版本、附件预览）、`VaultUnlock`（主密码 / 恢复密钥）、`VaultSetup`（设置主密码、显示恢复密钥并要求用户确认已保存）、设置页里加闲置时长、严格模式、立即锁定、审计记录。
- 会话里的卡片：`mcp__cosyee__memo_create` 渲染为录入卡片，`mcp__cosyee__memo_show` 渲染为查看卡片，在工具卡片渲染处按工具名分支（参照 delegate 在 `web/src/core/reducer/util.ts:79-110` 的特殊处理）。
- 按用户全局偏好：下拉、日期等用项目组件，不用原生控件；窄屏和触屏都要验收（手机经 tailnet 是主要的拍照录入场景）。
- 前端状态：`web/src/core/twofa/store.ts` 增加 items 和锁定状态；接口加在 `web/src/core/api.ts:730` 附近。`/api/vault/*` 的任何响应都不包含秘密明文，只有 reveal 接口例外。

## 十、与 tabs 扩展的约束（tabs 实施方案另见 `docs/tabs-plan.md`，由 B 会话编写）

1. tabs 按第六节的接口注册命名空间：`ns:'tabs'`、`prefix:'tabs/'`、`kid:'sync'`、`codec:'v3'`、`debounceMs:600000`、`intervalMs:3600000`；按月分片 `tabs/<hmac16>/<yyyy-mm>.json`，设置单独放 `settings.json`。
2. 扩展鉴权：扩展用单独的作用域令牌，像 agent 令牌那样按前缀限制，只能访问 `/api/tabs/ext/*`（AI 搜索也是这个前缀下的 `/api/tabs/ext/ai-search`，由服务端代为新建会话）。首次安装做一次性配对：Cosyee 界面显示 6 位配对码，扩展输入后换取令牌和端口。服务端校验 Origin 等于 `chrome-extension://<已配对扩展 id>`。扩展的 `host_permissions` 只写 `http://127.0.0.1/*`。界面里能看到已配对的扩展并能吊销。**这个令牌永远访问不到 `/api/vault/*`**；以后扩展真要读密码，必须另做设计，不能顺手放开。
3. 排除名单联动在服务端做：tabs 生成标签前查 items.urls 的可注册域名（eTLD+1），命中就不发正文。items.urls 在 K_sync 层，锁定时也能查（D2）；万一查询失败（比如数据库读不到），tabs 一律不发正文。扩展本身拿不到这份域名列表，免得扩展里出现「用户在哪些站有账号」的清单。保险箱对 tabs 提供 `TwoFaService.vaultDomains(): Set<string>`。
4. 风险说明（B 原话）：tabs 数据本质上是浏览记录（网址加标题），用 K_sync 意味着 GitHub 账号被攻破时会连带泄露，这是用户选择「不存正文、无感同步」时接受的代价。

## 十一、分阶段实施清单

每阶段单独提交，验收通过再进入下一阶段。

### P0 同步层抽取（行为不变）
- 新建 `server/src/syncrepo/{types,envelope,github,merge,index}.ts`；`server/src/twofa/github.ts` 移过去，`twofa/index.ts:41` 改为再导出；`twofa/merge.ts` 改用 `mergeRows`。
- `server/src/twofa/index.ts`：`syncLocked` 改为通过 `SyncRepo` 同步 vault.json（`codec:'legacy-2fa'`），保留 `ensureKey` / 自动恢复逻辑作为 `KeyRing.get('sync')` 的实现。
- `server/src/twofa/db.ts`：建 `sync_files` 表，迁移 `remote_sha`，实现 `SyncStateStore`。
- 测试：`server/src/twofa.test.ts` 全部通过且不改断言；新增 `server/src/syncrepo/*.test.ts`，覆盖 v3 信封 AAD（换路径解密失败）、脏标记重启后仍在、未变文件跳过 GET、900 KB 拒写、commit message 固定、`nameFor` 稳定。
- 验收：用旧版生成的 vault.json 双向同步一次，内容和格式（v2）不变，旧版 `decrypt.mjs` 能解开。

### P1 数据、加密与接口（服务端）
- 新建 `server/src/twofa/{items,memoKey,secretRules,search,vaultRoutes}.ts`；`db.ts` 增加第四节的表，首次升级前备份；`index.ts` 注册 memo 命名空间。
- `server/src/http.ts`：在 `twoFaRoutes`（`http.ts:1343`）旁边加 `/api/vault/*`：setup / unlock / lock / status、items 增删改查、search、drafts commit / attachments、reveal（要求解锁会话令牌）、audit、history。这些路由只接受界面令牌，不加进 `AGENT_ROUTE_PREFIXES`（`http.ts:3810`）。
- 依赖：server 加 `pinyin-pro`（npm）。
- `scripts/cosyee-2fa-decrypt.mjs`：增加 memo 子命令；`index.ts` 里的 README 模板补「账号密码的恢复」。
- 测试：scrypt 不传 maxmem 时报错、传了能跑通；包裹和解包、改主密码、恢复密钥；secretRules 规则表；正文自动挪走与撤销；history 并集合并；解锁退避（第 6 次失败起锁定时间翻倍、上限 15 分钟、锁定期间不跑 KDF、计数重启不清零、换来源也不清零、成功后清零）；并发的 KDF 请求被串行化（同一时间只有一个在跑）、排队超过 3 个时返回 503；不带或带过期的解锁会话令牌时 reveal、草稿落库都返回 401，令牌闲置 15 分钟后失效，全部令牌失效后 K_memo 被清零；`/api/vault/*` 带 agent 令牌返回 403；任何非 reveal 接口的响应里都搜不到测试用的明文密码。
- 验收：两台机器（或两个数据目录）各自录入后同步，条目、历史和附件都一致；一台锁定时也能同步元数据；只用 `decrypt.mjs` 加主密码能还原全部条目。

### P2 界面
- 改 `web/src/ui/twofa/TwoFactorPanel.tsx`、`web/src/core/twofa/store.ts`、`web/src/core/twofa/types.ts`、`web/src/core/api.ts`；新增第九节的组件。解锁会话令牌只保存在 store 的内存状态里，不进 localStorage。
- Tauri：`client/src-tauri/src/` 新增 `clipboard.rs`（`clipboard_secret_copy`），在 `lib.rs` 注册命令，`permissions/` 加 `allow-clipboard-secret`，`capabilities/remote.json` 加这条权限，`Cargo.toml` 加 `arboard`。
- Electron：`desktop/src/preload.ts` 和 `desktop/src/main.ts` 加 `copySecret`。
- 按 ui-design skill 先出草图再实现；截图验收覆盖白天 / 黑夜主题、窄屏、触屏。
- 验收：设置主密码 → 新建 → 搜索（含拼音首字母）→ 查看 → 复制，30 秒后剪贴板被清空；闲置 15 分钟后自动锁定；严格模式下每次查看都要求输入主密码。

### P3 MCP 工具与会话卡片（含拍照录入）
- 新建 `server/src/twofa/mcp.ts`；改 `server/src/claude/runner.ts`（注册、主会话限制、当前会话附件核对）、`web/src/core/reducer/util.ts`（工具卡片和入参打码）、会话卡片组件；读取会话内容的翻译、自动标题、evolve 上报处跳过 memo_create 的入参。
- `server/src/twofa/assets/SKILL.md` 加一节「账号密码」：用 memo_* 工具，绝不在回复里复述照片中的秘密值，绝不用 browser 的 fill 填密码。
- 测试：tools/list 里四个工具都没有 alwaysLoad；子代理调用被拒；没有附件时带秘密值被拒；附件不属于本会话或已被用过时被拒；工具结果里没有秘密值。
- 验收：会话里说「记一下 XX 的密码」→ 卡片 → 保存；拍照 → 卡片显示识别结果 → 保存后原图从 uploads 删除；「GitHub 的验证码」一次找到 2FA 条目。

### P4 内置浏览器填充与登录后保存
- 改 `server/src/browser/`（CDP 写入、表单提交检测）、`server/src/twofa/mcp.ts`（memo_fill）。实现前先由 research 确认 CDP 写入和读取页面密码框的现有通道。
- 验收：域名不匹配时拒绝；首次填充弹确认；会话记录里搜不到密码。

### P5 导入
- 解析 Chrome / Edge CSV、Bitwarden JSON（未加密导出）、KeePass XML 或 CSV，复用 2FA 的「预览 → 选择 → 导入」流程（`index.ts:578-615`）。文件由界面上传给服务端解析，不经过模型；预览不返回密码。导入完成后提示用户删除导出文件。

### P6 Windows Hello 解锁（先调研再定）
- 只做 Tauri 客户端（正式发布版）；Electron 和纯浏览器继续用主密码。
- 预定路径：Rust 命令，不用插件。扩展 `Cargo.toml` 里 `windows` 0.62 的 features（`Security_Credentials`、`Security_Credentials_UI`、`Storage_Streams`、`Foundation`）。设置时 `KeyCredentialManager::RequestCreateAsync("cosyee-vault")` 在 TPM 里生成密钥，再用 `RequestSignAsync` 对服务端给的固定挑战签名；签名经 HKDF 派生 KEK_hello，用来包裹 K_memo。包裹后的结果只存在本机 `vault_meta` 里，不同步。解锁时 Rust 弹出 Hello 验证，重新签同一个挑战，把签名交给页面，页面再发给 `/api/vault/unlock {method:"hello"}`，换取解锁会话令牌。命令权限加进 `remote.json`。
- 调研要回答：KeyCredential 的 RSA 签名是不是确定性的（不是的话就不能用来派生密钥，要改成 TPM 解密一段包裹值）；`RequestSignAsync` 能否从 WebView2 宿主进程弹出验证框；macOS 上对应的 Touch ID 路径（`LocalAuthentication`）是否同期做。调研结论出来后另写方案。

## 十二、风险与威胁模型

### 能防住的
- 秘密值误进模型上下文、日志、委派任务：工具 schema 里没有秘密字段，入参按规则拦截，结果不回传，reveal 只在界面上做（拍照录入除外，见下）。
- GitHub 账号或 token 被攻破：密码、PIN、密保答案、恢复码、照片都是 K_memo 密文，主密码不在 GitHub 上。攻击者能拿到 2FA 种子，但拿不到密码，凑不齐两个因素。
- 本地磁盘被拷走（服务没在运行）：SQLite 里的秘密字段是密文，K_memo 不落盘。

### 防不住的（必须如实告诉用户）
- **本机和 tailnet 上的其他代码**：Tauri 版服务端没有界面令牌，本机任何进程和 tailnet 内的设备都能调用所有非 agent 接口（第一节）。Electron 版有令牌，但令牌明文存在 `userData/config.json`，同一用户的 shell 能读到。所以这些代码都能读元数据、建草稿、锁定保险箱。它们拿不到秘密明文，因为 reveal 和落库要求解锁会话令牌（D10），而令牌只存在用户输过主密码的页面内存里。
- **仍然挡不住的**：①dump 服务端进程内存（解锁期间里面有 K_memo）或 WebView2 / 浏览器进程内存（里面有解锁会话令牌）；②往 Cosyee 网页注入脚本，比如模型输出的渲染出现 XSS，就能读到令牌，所以会话里 memo 卡片的渲染不能用 `dangerouslySetInnerHTML`；③在用户输主密码时记录键盘。这些都需要同一用户身份下的恶意代码，本方案只降低误用和顺手读取，不是强隔离。真正的用户在场校验要等 P6 的 Windows Hello，严格模式可以把暴露窗口缩到单次查看。
- **拍照录入**：照片和 `secrets_from_image` 会进一次模型请求（发给模型服务商）并留在本地会话记录 jsonl 里，删除条目也不会把它们从会话记录里删掉。用户已接受。界面在拍照录入的卡片上写一句提示。
- **现有 2FA 的两个问题（本方案不改）**：本地 `2fa.db` 的种子是明文；`GET /api/2fa/data` 把全部种子发给前端。再加上 Tauri 版没有界面令牌，本机任何进程和 tailnet 内的设备都能直接调这个接口拿到全部种子。可选的后续加固：本地种子也用 K_sync 加密，前端改为向服务端要验证码。
- **tabs**：浏览记录用 K_sync 加密，GitHub 被攻破时会连带泄露（第十节第 4 条）。
- **元数据泄露**：标题、网址、账号、正文（已打码）、标签都在 K_sync 层，GitHub 被攻破时会泄露「在哪些网站有账号」。

### 其他风险
| 风险 | 应对 |
|---|---|
| 主密码和恢复密钥都忘了 | 秘密字段永久无法恢复，元数据还在。设置时要求用户确认已离线保存恢复密钥，README 写明这一点 |
| 两台机器同时首次设置，各生成一把 K_memo | 5.1 节：先拉远端，PUT 冲突时改走解锁流程 |
| 两台机器并发修改同一个密码 | 行级按 updatedAt 覆盖，被覆盖的值保留在 history 里（并集合并） |
| git 历史持续变大 | memo.json 每次改动全量重写，但只有几十 KB；附件只写一次；tabs 按月分片（B）；900 KB 写入保护 |
| scrypt 128 MB 内存 | 只在解锁和改主密码时跑一次；maxmem 显式传 256 MB，有单测 |
| 手机浏览器清不了剪贴板 | 尽力而为，卡片上写明 |
| 旧版客户端删除了 memo 条目还在用的标签 | 界面忽略失效的标签 id，不报错 |
| 关键词规则误报或漏报 | 只按关键词识别；自动挪走可以撤销；漏报时用户可以手动把字段标为秘密 |

## 不在本方案内
- tabs 扩展本身（`chrome-extension/`、`server/src/tabs/`）：见 `docs/tabs-plan.md`。
- 系统 Chrome 里的密码填充。
- DPAPI「记住本机」。
- 本地 2FA 种子加密和前端取码方式的改造（列为可选的后续加固）。
