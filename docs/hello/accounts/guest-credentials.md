---
paths:
  - server/src/accounts/guestEngines.ts
  - server/src/accounts/guestLogin.ts
  - server/src/accounts/guestStore.ts
  - server/src/accounts/loginSandbox.ts
  - server/src/vm/startScope.ts
  - server/src/vm/accountClient.ts
  - server/src/vm/accountProtocol.ts
  - engine-host/account-auth.json
  - engine-host/account_store.py
  - engine-host/sandbox.py
---
# 虚拟机账号仓库：引擎接入接口

## 概要

仅 `place=vm` 且 `kind=claude/api` 使用本接口，二者的仓库 `engine` 都是 `claude`。本机仍走原目录接口。约束见[管理中心](../../architecture/manage-center.md) §3、4、7。

- `AccountRecord.guest = {vmId, engine, accountId, generation}`；`generation` 是仓库回执代次，不是账号库的采集代次。`dir=null` 不能解释为本机默认账号；先分支 `guest`，不得传给本机读文件函数。旧 VM 行没有 `guest`，需重新授权，不导入。首次客体提交成功并发布 SQL 后，仅对确认归属的旧目录逐个删除清单中的认证文件，保留会话和其他文件。
- `guestStores(db, resolve).store(vmId).begin(accountId)` 返回 `source={txId}`、`put(name, bytes)`、`commit(metadata)`、`rollback()`。宿主先登记事务；登录目标持有 txId，独占沙箱退出并关闭挂载后才能提交。正式 `AccountSite.guestAccount` 只传 `{engine,accountId}`，`home` 是客体挂载点。不得把宿主目录、认证值或登录 URL 放进 site、命令行、日志和异常。
- `guestEngines` 描述登录方式、挂载点、探测程序及来自 `account-auth.json` 的清单。浏览器授权只回传身份摘要，与本机 `localHash` 的 UUID 优先、邮箱后备规则一致，参与跨位置查重。API 不查重，`put` 文件名受清单约束，密钥只通过二进制请求体写入暂存区，空白编辑复用客体原件；改变地址须重填。客体驱动在启动 CLI 时才读取密钥。
- 账号库 `guest_intents` 只接受白名单投影。先准备非敏感元数据，再提交客体，最后同一 SQLite 事务发布引用并删除意图。启动及 VM 进入 running 后用 `recover`、`inspect(txId)` 对账：已提交且代次一致才补登记，未提交回滚。运行中的事务不由恢复器接管。移除时同事务登记 `purge`，停机保留意图；删除整机不为清理开机。
- 身份走 `placement.vmProbe`，额度与模型走原驱动桥，测试走 `runAccountTest(startVm:false)`。后台探测不启动 VM；不可用时保留样本。探测只允许返回有界、白名单化数据，不新增读凭据协议。

## 会话、采集与辅助任务

- 正式 Claude 的认证挂载和 `CLAUDE_SECURESTORAGE_CONFIG_DIR` 保持 `/home/self/.claude`，运行目录 `CLAUDE_CONFIG_DIR` 是同级 `.claude-session`。只把宿主共享 `projects/<宿主 cwd 编码>` 读写挂到运行目录的 `projects/<客体 cwd 编码>`，不放宽认证挂载保护。历史、恢复、压缩、分叉、删除和换号接续共用项目文件；运行目录其余内容（如 `todos`、`shell-snapshots`、`file-history`）没有独立持久挂载，不保证跨沙箱保留。挂载点按目标文件系统身份创建。
- 模型、清单、账本、委派默认按账号引用判断，不靠个人目录存在性。API 分组用库中非敏感映射。客体只扫描项目技能与代理，不借宿主个人目录或其 cwd 缓存。执行前核对账号、VM、引擎映射和仓库代次；旧 VM 不从宿主取证，额度绑定以客体代次为准。
- 探测按操作重建白名单字段。停机手动刷新不启动 VM，保留旧观测；只有明确的 `vm_not_running` 回执显示“虚拟机未运行”，其他失败不展示内部错误。
- 辅助文本默认禁止开机，候选先过滤停机 VM；模型缓存区分开机许可。手动翻译可显式授权，后台标题、邮件、触发评估、预热和定时任务不授权。`withVmStart` 约束查询、会话、续接和重试，嵌套不能放宽；普通交互不改变。

## 接入下一种引擎

清单存在不代表已接入。先核实该引擎的真实认证文件、重登合并规则、home、协议与摘要；再扩展 SQL 引用约束、协调器的 family/engine、登录处理及运行 site，最后切换采集、模型、测试、历史与清理入口。验证取消、关闭、丢回执、离线删除、旧账号、同身份冲突及哨兵不落盘；不能只添加声明就启用。

- Kiro：SQLite 主库及 WAL/SHM 一致性、令牌刷新和代理链。
- Agy：OAuth 与 ACP 状态配套、语言服务器和额度鉴权。
- Codex：订阅与 API 两种认证、回调及会话目录分离。
- Pi：多提供方凭据、模型映射与能力快照联动。
- CodeBuddy：深层认证文件、登出标记与关联主账号。
- DSH：YAML 与账号描述文件配套、钱包绑定和来源复核。

## 验证入口

`server/src/accounts/guestStore.test.ts` 覆盖回执、恢复、离线清理和 site；`managerLogin.claude.test.ts` 覆盖门面授权、取消、重登和 API 留空；`server/src/vm/test_account_store.py` 只在专用测试客体执行。模拟 site 测试不证明内核 ID 映射已生效。
