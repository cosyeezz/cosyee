---
paths:
  - server/src/accounts/guestEngines.ts
  - server/src/accounts/record-kind.ts
  - server/src/accounts/guestClaude.ts
  - server/src/accounts/guestCodex.ts
  - server/src/accounts/guestCodeBuddy.ts
  - server/src/accounts/guestAgy.ts
  - server/src/accounts/guestPi.ts
  - server/src/accounts/guestDsh.ts
  - server/src/accounts/guestKiro.ts
  - server/src/kiro/vmLogin.ts
  - server/src/accounts/kirocli-env.ts
  - server/src/accounts/account-state.ts
  - server/src/accounts/guestLogin.ts
  - server/src/accounts/guestStore.ts
  - server/src/accounts/guestSessions.ts
  - server/src/accounts/loginSandbox.ts
  - server/src/vm/startScope.ts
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
- `hasExecutionSource` 对所有 VM 账号都要求匹配的 guest 引用；仅有旧目录或默认 ID 不可执行。宿主 `resolveApi` 对 VM 行返回 null。
- `guestStores(db, resolve).store(vmId).begin(accountId, engine)` 返回 `source={txId}`、`put(name, bytes)`、`commit(metadata)`、`rollback()`。宿主先登记事务；登录目标持有 txId，独占沙箱退出并关闭挂载后才能提交。正式 `AccountSite.guestAccount` 只传 `{engine,accountId}`，`home` 是客体挂载点。不得把宿主目录、认证值或登录 URL 放进 site、命令行、日志和异常。
- `guestEngines` 描述登录方式、挂载点、探测程序及来自 `account-auth.json` 的清单。浏览器授权只回传身份摘要，与本机 `localHash` 的 UUID 优先、邮箱后备规则一致，参与跨位置查重。API 不查重。协议不支持批量 `import` 或 `verified` 状态；`put` 逐文件校验清单、大小和 SHA-256，密钥只通过二进制请求体写入暂存区，空白编辑复用客体原件；改变地址须重填。客体驱动在启动 CLI 时才读取密钥。
- 未绑定旧目录首次显式选 VM（含旧库 `place=vm` 但缺 `vm_id`）用新 ID 全新登录，不把原目录或认证文件交给客体。`origin` 只记原 ID 和代次；正常发布和恢复补登记均在同一事务校验代次及未绑定状态、写入新引用、标记旧行 `moved_to` 并登记清理。旧行在发布前不变。清理只认标准根目录及实际归属，拒绝链接和非普通文件；Claude、Codex 也核对本机账号根目录。
- 账号库 `guest_intents` 只接受白名单投影。`prepareGuest` 在 SQLite 即时写事务中核对同引擎已授权账号和未结算意图，把身份摘要写入元数据完成预占；再提交客体，最后同一事务发布引用并删除意图。重登排除自身，迁移排除来源，Kiro 与 Claude 分开。启动及 VM 进入 running 后用 `recover`、`inspect(txId)` 对账：已提交且代次一致才补登记，未提交回滚。运行中的事务不由恢复器接管。移除时同事务把未结算登录替换为新 txId 的 `purge`（即使尚无仓库引用），清除元数据，迟到提交不能发布；停机保留意图。删除来源账号会同时把由它发起、尚未结算的换机登录改为 `purge`。核对时逐个意图处理，单个失败不阻塞其他账号，途中新产生的清理在同一轮完成；恢复或清理从未登记的账号时，一并解除已写入的线路绑定。正在提交的登录由 `withNetworkBindingRollback` 回滚线路：其他账号同时改动拓扑时重新读取再恢复，只撤销本次写入的线路，绑定已被改成别的线路就不覆盖并报警。整机注销成功才按 VM 清意图，再删注册项，不为清理开机。
- 身份走 `placement.vmProbe`，额度与模型走原驱动桥，测试走 `runAccountTest(startVm:false)`。后台探测不启动 VM；不可用时保留样本。探测只允许返回有界、白名单化数据，不新增读凭据协议。

## 会话、采集与辅助任务

- 正式 Claude 的认证挂载和 `CLAUDE_SECURESTORAGE_CONFIG_DIR` 保持 `/home/self/.claude`，运行目录 `CLAUDE_CONFIG_DIR` 是同级 `.claude-session`。只把宿主共享 `projects/<宿主 cwd 编码>` 读写挂到运行目录的 `projects/<客体 cwd 编码>`，不放宽认证挂载保护。历史、恢复、压缩、分叉、删除和换号接续共用项目文件；运行目录其余内容（如 `todos`、`shell-snapshots`、`file-history`）没有独立持久挂载，不保证跨沙箱保留。挂载点按目标文件系统身份创建。
- 模型、清单、账本、委派默认按账号引用判断，不靠个人目录存在性。API 分组用库中非敏感映射。客体只扫描项目技能与代理，不借宿主个人目录或其 cwd 缓存。执行前核对账号、VM 和引擎映射，不向客体传预期仓库代次，也不逐次比对仓库回执。代次用于发布、恢复与额度绑定；旧 VM 不从宿主取证。
- 探测按操作重建白名单字段。停机手动刷新不启动 VM，保留旧观测；只有明确的 `vm_not_running` 回执显示“虚拟机未运行”，其他失败不展示内部错误。
- 辅助文本默认禁止开机，候选先过滤停机 VM；模型缓存区分开机许可。手动翻译可显式授权，后台标题、邮件、触发评估、预热和定时任务不授权。`withVmStart` 约束查询、会话、续接和重试，嵌套不能放宽；普通交互不改变。

## 接入下一种引擎

清单存在不代表已接入。核实 `engine-host/account-auth.json` 的 files/put、重登合并规则；新增 `server/src/accounts/guest<Engine>.ts`，按 `GuestEngine` 提供 engine、home、sessions、site、probe、hostIdentity 和 method。仓库键与运行名不同时同时核对 ACCOUNT_KIND_ENGINE 及 account_store.py 的 bind 映射（kiro → kirocli）。`guestSessionRoot(ref)` 推导原宿主会话根；`guestRuntimeSite` 只挂载 sessions 声明的非认证子目录（首次运行前会话根可能还不存在，迁入会话时由 `directory()` 建好），登录 tx 不挂载。ACP/通用 CLI 账号源传 guest 引用和 api 标记，不在宿主打开认证文件。`browser.url` 提取页面，`interactive.authorize` 处理设备码或回调、经 show 展示，`put.write` 只通过 tx.put 发送原件。按 kind 在 guestEngines.ts 汇总，未登记不切换。SQL 和协调器按 familyOfKind(engine) 隔离，同名 ID 不共享意图或引用。登录沙箱沿用 adapters/<engine>.ts 的 vmLogin 命令和端口。

在账号管理器与引擎适配器中接通运行 site、身份、采集、模型、测试、历史与清理后再注册声明。新增 managerLogin.<engine>.test.ts，验证取消、关闭、丢回执、离线删除、旧账号、同身份冲突及哨兵不落盘。

- Kiro：SQLite 主库及 WAL/SHM 一致性、令牌刷新和代理链。
- Agy：已接入，仅 OAuth，见[虚拟机账号](../engine/agy.md)。重登时不带旧 ACP 状态，避免新令牌配旧状态。
- CodeBuddy：网页登录只在空事务中运行，避免 authenticate 登出原账号。客体校验深层 info 和登出标记，`project.identity` 仅放行登录状态、UID 摘要、昵称和类型。登录不挂宿主目录，运行仅挂 `.codebuddy/projects`；旧账号重登成功后按宿主平台清理 info 及两个登出标记。宿主网关只枚举本机账号。验证见 `managerLogin.codebuddy.test.ts` 和 `vmCodeBuddy.test.ts`。
- Codex：设备码与 API、会话子目录分离已接入，见[运行和验证](../engine/codex.md)。
- Pi：API 和自定义接口通过 `put(pi-login.json)` 传单个提供方的补丁，登录探测在暂存区合并并删除补丁；OAuth 助手写入当前提供方。`auth.json`、可能含请求头的 `models.json` 及备份、能力快照只进客体。运行只挂 `sessions`，历史导入和压缩检查取 `sessionHome` 而非宿主执行位置。模型管理走 `vmProbe`，不在宿主准备配置。
- DSH：仅允许 API Key 登录，`.credentials.yaml` 与 `cosyee-account.json` 在同一暂存区提交；不开放本机浏览器回调。只有官方接口在客体读取余额，`guestQuota` 返回币种和金额，宿主按账号代次复核。自定义接口不请求官方余额。余额失败沿用旧样本并按失败期限退避，停机不写失败。没有客体引用的旧 VM 行不展示已登录或余额。会话只挂 `sessions`。

## 验证入口

`server/src/accounts/guestStore.test.ts` 覆盖回执、恢复、离线清理和 site；`managerLogin.claude.test.ts` 覆盖门面授权、取消、重登和 API 留空；`server/src/vm/test_account_store.py` 只在专用测试客体执行。模拟 site 测试不证明内核 ID 映射已生效。
