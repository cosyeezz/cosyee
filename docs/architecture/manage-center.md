# 管理中心契约

「管理」弹窗改版的统一约定。前后端各块都以本文为准；与 `network-isolation.md` 冲突时以本文为准，并同步改掉那里的旧说法。

## 1. 页签

左侧一级页签，顺序固定：用户、代理节点、虚拟机、模型配置、账号、用量。打开方式不变，旧入口参数 `accounts|nodes|vm` 继续有效，新增 `user|models|usage`。

- 外框尺寸只由视口决定，不随页签、内容、加载状态变化。各页在自己的区域内滚动。
- 弹层分级：一级弹窗 → 二级内容（同框内推进，左上角返回）→ 菜单或确认框。Esc、遮罩、关闭按钮每次只退一级，焦点回到触发处。任何内层关闭都不能带走外层。例外：有输入的表单和进行中的登录点遮罩不关，只能用 Esc 或关闭按钮退出；没有输入的确认框用 `dismiss="outside"`。
- 选中态只用底色和字重，不画边线、描边或底线。

## 2. 线路（全局）

- 节点和订阅只有一份，存在服务根目录，所有虚拟机共用。虚拟机里不再有「管理线路」。
- 虚拟机各自只保存分组和绑定。两条线路、两台虚拟机，不需要任何额外配置就能得到四种组合。
- 接口 `/api/engine/lines`：
  - `GET` → `LinesView { version, nodes: LineNode[], subscriptions: LineSubscription[], readOnly?, blocked? }`
  - `LineNode = TopologyNode & { expiresAt?, stale?: boolean, usedBy: LineUse[] }`；`LineSubscription = TopologySubscription & { usedBy: LineUse[] }`
  - `LineUse = { vmId, vmName, member: TopologyMember, label }`
  - `POST /preview`、`/apply`：沿用 `TopologyRequest`/`TopologyApply` 的版本加令牌流程，只接受 `node.*`、`subscription.*`、`legacy.import`。
  - `POST /test { nodeId, vmId? }`：测延迟和出口国家。
- 虚拟机拓扑接口不再接受 `node.*`、`subscription.*`、`legacy.import`；视图里的 `nodes` 仍返回，来源是全局线路。
- 国家：`region` 为 ISO 3166-1 两位大写代码。添加后先按节点名（国旗 emoji、中英文国名、常见城市和代码）识别，随后自动实测，`exit.country` 覆盖名称识别结果。实测只使用正在运行的虚拟机；没有就保留名称识别，不为此启动虚拟机。
- 到期：订阅节点继承所属订阅的 `expiresAt`；手动节点没有到期信息时不显示，不编造。到期即阻断正式和临时登录出口、停止运行中的网关，提示「线路已过期」。仍允许刷新订阅；续期刷新后原绑定恢复可用。
- 被账号使用的线路：
  - 删除默认拒绝，返回占用它的账号；`force: true` 才删除，这些账号变为不可联网，原因「线路已删除」。
  - 不支持换成别的线路（去掉 `replaceWith`）。
  - 刷新订阅后消失的在用线路保留并标 `stale`，继续按原配置使用；没人用的直接移除。
- 任何情况下都不会自动改走别的线路或直连。

## 3. 账号

- 位置在登录时选定：本机直连，或某台虚拟机加（直连｜某条线路）。必须显式选择，没有默认直连。
- 登录成功后位置和线路固定。换线接口、拓扑的 `bind`/`assign`/`namespace.node`/`namespace.remove` 对已绑定的账号一律拒绝，错误码 `ACCOUNT_ROUTE_FIXED`。浏览器身份不受此限制。
- 例外：原线路已删除或所属订阅已过期。这时重新登录可在同一台虚拟机里另选线路或直连。
- 重新登录沿用原位置和线路，界面不出现选择。
- 授权类登录（OAuth、设备码、订阅登录、导入的登录态）全局唯一：同一身份已在别处登录时直接拒绝，错误码 `ACCOUNT_ALREADY_AUTHORIZED`，附 `{ family, accountId, label, route }`，不提供「改用新的」。同一账号自身重新登录和首次选机迁移来源不算重复。客体提交前在 SQLite 写事务内按引擎预占身份，Claude 与 Kiro 分开。本机和虚拟机都不能抢占未结算身份；提示相应虚拟机及开机自动核对。
- API 类（api/apiKey、kiro/apiKey、codex/apiKey、pi/apiKey、pi/custom、dsh/apiKey）不查重，可在多处使用同一个密钥。
- 登录结果和账号视图带 `authClass: 'oauth' | 'api'`。
- 删除虚拟机即删除其中全部账号，同一次确认里列明。

## 4. 虚拟机

- 列表用 `/api/engine/instances`，默认选中第一台。详情分「概览」「拓扑」两个视图，切换不改变外框。
- `POST /api/engine/instances { action: 'terminal', id }`：在运行 Cosyee 的电脑上打开该虚拟机的终端。虚拟机未运行时返回错误，不自动启动。仅限本机请求；远程访问返回 `UNSUPPORTED`。
- `VmCliStatus` 的 `current|old|fallback` 必带 `version`，并在能取得时带 `latest`。

## 5. 用户

- `GET /api/github/account` → `{ state: 'signed-in' | 'signed-out' | 'env' | 'missing-cli', login?, name?, avatarUrl?, scopes? }`。`env` 表示令牌来自环境变量，不能在这里退出。
- `POST /api/github/login` → `{ id, userCode, verificationUrl, expiresAt }`；`GET /api/github/login/:id` → `{ state: 'pending' | 'done' | 'failed' | 'cancelled' | 'expired', message? }`；`DELETE /api/github/login/:id` 取消。同时只允许一个登录流程。
- `POST /api/github/logout`。
- 令牌不出现在任何响应、日志或错误里。
- 同步和加密沿用隐私库 `/api/vault/*`，不另造一套。

## 6. 用量与模型

- 用量页用 `/api/ledger/summary`。
- 模型配置页用现有账号、模型别名、API 模型接口。
- 界面不再出现分组和标签；移除展示组及按标签共享映射的管理接口；数据库字段、迁移和 `group_models` 的既有运行时效果保留，单账号映射仍可编辑。

## 7. 虚拟机内的账号仓库

- 虚拟机账号的登录信息只存在虚拟机的 `/var/lib/cosyee/accounts/<引擎>/<账号>`。会话文件仍存宿主，供历史、恢复和分叉读取：各引擎只把声明的会话子目录挂进沙箱（Claude 只挂当前项目的 `projects/<项目>`），认证目录单独挂载。没有客体登录信息的虚拟机账号不能执行，需要重新登录；宿主遗留的旧登录文件不导入，重新登录成功后按 `account-auth.json` 清理。实现：`engine-host/account_store.py`；宿主入口：`server/src/vm/accountClient.ts`。没有读取凭据的接口。仅用 `put` 逐文件写入，不提供批量导入。提交结果未确认时保留绑定；核对已提交则补登记，未提交则清除新账号的孤儿绑定。移除时原子替换未结算登录为清理意图；整机注销成功后才清该机全部意图并删除注册项。
- 磁盘上的属主固定。每个沙箱用带 uid 映射的挂载看到自己的 uid，因此同一账号可以并行开多个会话。需要客体内核 5.12 以上，不支持就报错，不退回宿主目录。
- 登录是事务：`begin` 准备暂存目录，登录沙箱用 `{ txId }` 挂载，`commit` 原子换入。重新登录只替换 `account-auth.json` 列出的凭据，会话保留。`commit` 和 `purge` 要求账号没有沙箱在用，否则返回 `busy`；`begin` 不要求。
- 中断后由 `recover` 或下一次操作收尾：要么是旧账号，要么是新账号，没有中间状态。
- 目录内容由沙箱控制。仓库以 root 运行，读写凭据时不跟随任何符号链接。
