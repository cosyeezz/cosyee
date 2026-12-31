---
paths:
  - server/src/accounts/guestEngines.ts
  - server/src/accounts/guestClaude.ts
  - server/src/accounts/guestCodex.ts
  - server/src/accounts/guestKiro.ts
  - server/src/kiro/vmLogin.ts
  - server/src/accounts/kirocli-env.ts
  - server/src/accounts/account-state.ts
  - server/src/accounts/guestLogin.ts
  - server/src/accounts/guestStore.ts
  - server/src/accounts/guestSessions.ts
  - server/src/accounts/loginSandbox.ts
  - server/src/vm/accountClient.ts
  - server/src/vm/accountProtocol.ts
  - engine-host/account-auth.json
  - engine-host/account_store.py
  - engine-host/sandbox.py
---
# 虚拟机账号仓库：引擎接入接口

## Kiro CLI

`kind=kiro` 属于 Claude 家族，但仓库引擎为 `kiro`、运行名为 `kirocli`，不能给 Claude 用。仅 Google、GitHub、Builder ID 和企业设备授权；客体 `whoami` 返回邮箱哈希，不能核实时拒绝发布。官方 CLI 自行刷新。`listKiroAccounts(true)` 给 CLI 会话根及引用，默认列表只给本机代理。VM 不使用 kiro.rs 余额、模型映射或宿主令牌；模型走 CLI。

`KIRO_HOME=/home/self/.kiro` 仅挂宿主 `sessions`、`session-index`、`cosyee-session-prompts` 子目录。重登用空白暂存，提交独占 live 和 stage 后把库和 WAL/journal 复制到私有快照，重建 SHM，只替换 `auth_kv`，保留历史表。不要直接打开与 live 硬链接的候选库。旧隔离目录不作为认证来源。

## 概要

仅 `place=vm` 且有声明的账号使用本接口。`kind=claude/api` 共用 `engine=claude`，Codex 设备码和 API 共用 `engine=codex`。`account-state.ts` 的增量投影与启动快照一样，不向旧目录列表插入 guest 行。本机仍走原目录接口。约束见[管理中心](../../architecture/manage-center.md) §3、4、7。

- `AccountRecord.guest = {vmId, engine, accountId, generation}`；`generation` 是仓库回执代次，不是账号库的采集代次。`dir=null` 不能解释为本机默认账号；先分支 `guest`，不得传给本机读文件函数。旧 VM 行没有 `guest`，需重新授权，不导入。首次客体提交成功并发布 SQL 后，仅对确认归属的旧目录逐个删除清单中的认证文件，保留会话和其他文件。旧路径随发布事务登记到 guest_cleanup，失败留待启动或 recover 重试。
- `guestStores(db, resolve).store(vmId).begin(accountId, engine)` 返回 `source={txId}`、`put(name, bytes)`、`commit(metadata)`、`rollback()`。宿主先登记事务；登录目标持有 txId，独占沙箱退出并关闭挂载后才能提交。正式 `AccountSite.guestAccount` 只传 `{engine,accountId}`，`home` 是客体挂载点。不得把宿主目录、认证值或登录 URL 放进 site、命令行、日志和异常。
- `guestEngines` 描述登录方式、挂载点、探测程序及来自 `account-auth.json` 的清单。浏览器授权只回传身份摘要，与本机 `localHash` 的 UUID 优先、邮箱后备规则一致，参与跨位置查重。API 不查重，`put` 文件名受清单约束，密钥只通过二进制请求体写入暂存区，空白编辑复用客体原件；改变地址须重填。客体驱动在启动 CLI 时才读取密钥。
- 账号库 `guest_intents` 只接受白名单投影。先准备非敏感元数据，再提交客体，最后同一 SQLite 事务发布引用并删除意图。启动及 VM 进入 running 后用 `recover`、`inspect(txId)` 对账：已提交且代次一致才补登记，未提交回滚。运行中的事务不由恢复器接管。移除时同事务登记 `purge`，停机保留意图；删除整机不为清理开机。
- 身份走 `placement.vmProbe`，额度与模型走原驱动桥，测试走 `runAccountTest(startVm:false)`。后台探测不启动 VM；不可用时保留样本。探测只允许返回有界、白名单化数据，不新增读凭据协议。

## 接入下一种引擎

清单存在不代表已接入。核实 `engine-host/account-auth.json` 的 files/put、重登合并规则；新增 `server/src/accounts/guest<Engine>.ts`，按 `GuestEngine` 提供 engine、home、sessions、site、probe、hostIdentity 和 method。仓库键与运行名不同时同时核对 ACCOUNT_KIND_ENGINE 及 account_store.py 的 bind 映射（kiro → kirocli）。`guestSessionRoot(ref)` 推导原宿主会话根；`guestRuntimeSite` 只挂载 sessions 声明的非认证子目录，登录 tx 不挂载。ACP/通用 CLI 账号源传 guest 引用和 api 标记，不在宿主打开认证文件。`browser.url` 提取页面，`interactive.authorize` 处理设备码或回调、经 show 展示，`put.write` 只通过 tx.put 发送原件。按 kind 在 guestEngines.ts 汇总，未登记不切换。SQL 和协调器按 familyOfKind(engine) 隔离，同名 ID 不共享意图或引用。登录沙箱沿用 adapters/<engine>.ts 的 vmLogin 命令和端口。

在账号管理器与引擎适配器中接通运行 site、身份、采集、模型、测试、历史与清理后再注册声明。新增 managerLogin.<engine>.test.ts，验证取消、关闭、丢回执、离线删除、旧账号、同身份冲突及哨兵不落盘。

- Kiro：SQLite 主库及 WAL/SHM 一致性、令牌刷新和代理链。
- Agy：OAuth 与 ACP 状态配套、语言服务器和额度鉴权。
- Codex：设备码与 API、会话子目录分离已接入，见[运行和验证](../engine/codex.md)。
- Pi：多提供方凭据、模型映射与能力快照联动。
- CodeBuddy：深层认证文件、登出标记与关联主账号。
- DSH：YAML 与账号描述文件配套、钱包绑定和来源复核。

## 验证入口

`server/src/accounts/guestStore.test.ts` 覆盖回执、恢复、离线清理和 site；`managerLogin.claude.test.ts` 覆盖门面授权、取消、重登和 API 留空；`server/src/vm/test_account_store.py` 只在专用测试客体执行。模拟 site 测试不证明内核 ID 映射已生效。
