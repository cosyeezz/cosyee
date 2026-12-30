# 契约设计笔记（主代理，定稿前的依据）

> 现状：历史设计记录；旧引擎、旧委派后端类、旧进程池与旧翻译执行器已全部删除，现行实现统一位于 `server/src/engine/**`。

盘点结果改变了草案的几处。以下是写契约时必须落实的点，依据见 `research/`。

## 两层接口

- **第一层：契约**（`EngineRegistry`、`Engine`、`EngineSession`）。只给上层用。本机由会话运行时实现，其他机器由远程注册中心的代理对象实现。
- **第二层：引擎作者实现**，拆成两半（定稿见 `server/src/engine/contract.ts`）：
  - `EngineAdapter`：永远在宿主机 Cosyee 进程里。账号列表、默认账号、登录目录位置（`site()` → `AccountSite`）、原生历史、迁移、旧会话认领、宿主侧反向调用。
  - `EngineDriver` / `DriverSession`：在 CLI 所在位置。直连时在 Cosyee 进程里，走代理时在虚拟机的引擎宿主程序里加载同一份代码。不含排队、序号、续传、去重。
- 运行时始终在宿主机（会话归属的机器）：绑定、队列、事件序号、待答提问、历史写入都在宿主机，虚拟机崩溃不丢。虚拟机里只有驱动和 CLI。
- 第三层（运行时内部，主代理定）：`ResourceResolver`、`Placement`、`AccountGate`、`VmHost`、`NamespaceNetwork`、`SandboxHost`、`Link`。
- 两层共用一套传输帧。链路层自带“未确认的帧重发”，桥接进程断开重连后不丢事件、不重复。

## 消息与回合

- 现状有四种投递：插入当前轮（`next`）、排到下一轮（`later`）、抢发已排队的一条（`sendNow`）、撤回（`cancelQueued`）。前两种是 `send` 的模式，后两种是对已排队消息的操作。
- 排队统一由运行时做并落盘，适配器只收到“开始一轮”或“插话”。
- `send` 按 `messageId` 幂等，返回受理结果（已开始、已排队、已插话、重复）。
- 回合不一定由用户发起：Claude 的后台任务结束后会自动续轮。所以回合开始和结束都由适配器发事件，不能用“一次调用等于一轮”表达。
- 每回合只有一个终态：完成、中断、失败。失败带错误码和可重试时间，供现有的限额重试和换号建议使用。

## 配置生效

- 只分“立即／下一轮”不够。每个字段分别返回：立即生效、下一轮生效、下次启动进程生效、失败原因。
- 工具禁用有两步：立即拦截执行；模型工具表里移除要等重启进程。验收以“模型看不到”为准，运行时应在空闲时自动重启进程，使它尽快达成。
- 系统提示词：Codex、Agy 委派侧在恢复会话时没有重传，合并后必须重传。

## 状态读取

- 现有上层大量同步读 Runner 属性（状态、阶段、队列、待答、后台任务数）。新做法：事件加一个共用的纯函数把事件折叠成会话状态，上层和前端各自持有镜像，同步读镜像。
- 游标失效时先发快照：会话状态，加当前回合已产生的消息。

## 历史

- 草案漏了历史读取。需要：分页读会话历史、读单个工具调用详情、读原生子代理过程。冷会话读历史不得启动 CLI。
- Claude 用 CLI 自己的记录；其他引擎由运行时写宿主机转录。

## 提问与卡片

- 引擎交互请求只保留提问。意图确认、重要决定和交付由[管家](../architecture/fleet.md)编排；保险箱、浏览器接管等卡片也属于宿主，不进引擎契约。
- 倒计时、暂停、重设由上层做，到期后上层调用答复。

## 一问一答

- 翻译、标题、邮件 AI 等用临时会话：不进列表、不留历史、默认关掉全部工具。账号走代理时它们同样走出口。

## 虚拟机带来的要求

- 路径映射：项目目录、附件目录、生成的插件目录都要能在宿主机路径与虚拟机路径之间互转。事件里的虚拟机路径不改写，在打开文件时转换。
- Skill 和系统提示词里含有宿主机绝对路径和 `node` 命令（例如问题上报脚本），必须按运行位置重新渲染。
- Skill 脚本会访问宿主机上的 Cosyee HTTP 接口。虚拟机里需要一个本地入口，经反向通道转发，只放行该会话令牌允许的接口。
- 进程退出必须结束整棵进程树。现有非 Windows 分支只结束直接子进程，虚拟机里要用进程组或 cgroup。

## 各引擎合并时最容易丢的行为

| 引擎 | 底座 | 必须保留 |
|---|---|---|
| Claude | `Runner` | 四种投递、后台任务续轮、空闲回收、热改工具与 Skill、压缩前后提醒、交接 |
| Codex | 委派侧 `CodexProc` / `CodexPool` | 主会话：提问、工具可见性、插话、回退、按轮分叉、压缩重点；委派：多线程复用、文本专用池、超时排空、用量基线 |
| Agy | 委派侧 `AcpProc` / `AcpPool` | 主会话：提问、专用 hook、并发 prompt 插话、模式同步；委派：模型档位映射、白名单、同 ID 重试、单任务进程隔离 |

- Agy 原生工具的禁用目前只在执行时拦截，没有证据证明模型看不到。C 组必须实测并找到移除办法，做不到要汇报。
- agy 查额度的临时令牌副本可以去掉：先用同账号在线 ACP 进程的本地服务查，没有在线进程时用同账号短探针，两条链路仓库里已有。

## 测试基线（改造前）

- 类型检查、前端构建、服务端打包通过。服务端 4841 例，前端 2165 例。
- 与改造无关的旧失败 5 例：`browser/cast.test.ts:174`、`browser/manager.test.ts:58`、`mail/routing.test.ts:514` 和 `:950`（Windows 文件权限）、`web designSpec.test.ts:29`（邮件面板样式）。
- 换端口才会出现的 3 例：`http.test.ts:130`、`security.test.ts:23`、`:32`，它们写死了 5273。
- 测试临时目录不能放在工作树里，否则另有 16 例因识别到仓库而失败。

## 第二批盘点带来的补充（03、04、06、07）

### 事件与历史
- 前端渲染只认 CC 形状的帧（`ServerMsg.event.e`）。`EngineEvent` 的 `message` 原样携带它，前端 reducer 不重写。
- Kit 合成的中断帧（`stop_reason:"aborted"` 且 `is_error:true`）会被前端当成错误显示。回合结果一律以 `turn.end` 为准，不再靠猜帧。
- 原始 `result` 到达后引擎可能还在处理排队或后台任务，`turn.end` 只在引擎真正收尾时发一次。
- 现在的补发只有当前回合的内存缓冲，满 10 万帧后保留最早的、丢新的，且没有截断标记。新实现按条数和字节双上限淘汰最旧的，游标落在范围外就发快照。
- 现在恢复排队消息时“先从磁盘删、再交给引擎”，中间退出会丢消息。新实现先交付、确认后再删，靠 `messageId` 去重。
- 停止原因、重试时间、换号建议（`StopInfo`）归上层，引擎只在 `turn.end.error` 里给错误码和可重试时间。
- 非 Claude 的历史不保存插话标记和失败、中断结果。运行时要补存回合记录，让重开后的样子与实时一致。
- 历史接口沿用现有形状（`version / entries / hasMore / range / meta`），前端 `fromHistory` 直接可用。

### 账号选择
- Engine 只实现“没传账号用默认账号”的规则；委派的路线链、候选排序、并发槽位、额度用尽后换号都是委派服务的策略，由它选好账号再显式传给 Engine。
- 续接时原账号不可用：Engine 报错，不再像现在这样悄悄换成全局默认账号。换号是上层的显式操作（`configure({account})`），由适配器迁移原生历史，失败则保持原绑定。
- 自动化现在指定坏账号会降级到默认账号，改为报错。

### 出口
- **适配器整体放进账号的沙箱里运行**：每个“Namespace + 账号”一个引擎宿主进程，与该账号的 CLI 在同一个网络命名空间和挂载空间。这样工具桥用的本机回环地址、登录回调、查额度请求都不用特殊处理，适配器代码也不知道代理的存在。
- 宿主机替账号发的 HTTP 请求（CodeBuddy 网关、WorkBuddy 签到与余额、Kiro 登录与 OIDC、dsh 登录与余额、API 模型目录）统一走 `Placement.fetch`，绑定了 Namespace 时由沙箱里的引擎宿主代发。
- CodeBuddy 网关会在额度或认证失败时换成别的账号。Claude 的 API 映射指定了 CodeBuddy 账号时必须严格用该账号，失败就返回错误；共享入口从候选池选，每次尝试都按选中的账号重新取出口。
- 进化流程自带的 Python 评测脚本和委派探测脚本会直接启动 CLI，要改走 Engine。用户自己写的脚本和终端命令不归 Engine 管。
- kiro.rs（已查证，`research/11-kiro-rs.md`）：v0.9.11 账号级 `proxyUrl` 支持 HTTP/HTTPS/SOCKS5，显式代理失败不回落直连；但首次登录与重登、版本检查、自更新、远程计数走启动时的全局代理，后台代理轮换默认开启（可能改代理或写临时直连），同组多凭据会重选，两个进程共用凭据文件不安全。**定案：每个 Namespace 跑一个 kiro.rs 实例，每个账号一组、恰好一条凭据；迁移凭据前旧实例先失去写权。** Cosyee 首次 OIDC 登录（`loginOidc()`）现在走宿主机直连，要改走 `Placement.fetch`。Kiro CLI 拿到短期令牌后自己出网，它的出网清单未证实。

### 只读与工具白名单
- 委派的 `readOnly / agentReadOnly` 现在没有任何引擎真正执行，只靠提示词。新契约用 `ToolPolicy.only`（白名单）和 `ToolPolicy.disableCategories: ['edit']` 表达，适配器做不到就报 `UNSUPPORTED`，不许假装成功。
- 有执行命令能力的只读智能体仍可能用命令写文件，这一点靠提示词，界面和文档写明。

### 各小引擎
- 原生会话定位要带类型：Pi 主会话用文件路径、委派用 UUID；旧记录两种都要能恢复。不得把宿主机绝对路径当作虚拟机路径。
- 一个原生会话同一时刻只能有一个写入者，切换账号或出口时先停旧进程、等退出，再开新进程。
- CodeBuddy：续接后要再设一次模型；取消后等 3 秒收尾；工具禁用写的是账号共享配置，要改成按会话。
- dsh：资源策略靠启动补丁；用量会迟到修正，账本要接受同 ID 覆盖；压缩要先关会话、另开进程。
- Kiro CLI：恢复顺序是加载 → 切回 Cosyee agent → 设模型 → 确认资源；没有思考强度选项；用量单位是 credits，没有 token 分项。
- 提问请求：CodeBuddy、dsh、Kiro CLI 的原生提问格式没有实录，D 组先抓实际报文；拿不到就隐藏原生提问工具，改接 Cosyee 的提问工具。
- 用量单位不统一（token、credits、美元），契约按“数值 + 单位 + 是否估算”表达，缺失写 `null`，不写 0。

### 独立宿主程序与依赖
- `kit/core`、`kit/validate` 目前从 `claude/runner` 导入值，会把 Manager、委派、SQLite 全带进来。新适配器只能依赖 `shared`、契约、适配器工具包和各 CLI 的定位、协议模块；用打包后的依赖清单做测试，出现 `claude/manager`、`delegate/jobs`、`workspaces`、`sessions`、`node:sqlite` 就失败。
- 可直接复用的假 CLI：Agy `fake.mjs`、Codex `fake-app-server.mjs`、Pi `fake-pi.mjs`、Claude `Runner` 测试的假 stdin、ACP 的 `PassThrough` 假进程。
- dsh 当前版本要求 Node `^24.22.3 || >=26.13.1`，本机是 24.19.0，所以本机 dsh 暂不可用；虚拟机里要装满足要求的 Node。

## 登录态（R4 盘点 + S2 实测，`research/05-credentials.md`、`10-vm-spike-s2.md`）

### 共用原则
- 每个账号的登录态只存一份，在它登录的那台机器上。虚拟机按账号映射**整个登录目录**，不复制、不单独绑定凭据文件。
- 一个账号同一时刻只有一处在写：切换出口、重新登录、删除账号前，`AccountGate.exclusive()` 先排空全部占用者（会话、登录、查额度、查模型、代发请求）。
- `flock` / `fcntl` 在 Windows 与虚拟机之间不互斥（S1）；建目录抢锁和临时文件 + 原子替换跨系统可靠（S1、S2）。

### Claude（S2 已实测，CLI 2.1.351）
- 凭据目录与配置目录分开：`CLAUDE_SECURESTORAGE_CONFIG_DIR` 指向账号登录目录的绑定位置（整目录，含 `.credentials.json` 与锁）；`CLAUDE_CONFIG_DIR` 指向虚拟机本地临时配置目录（只放完成引导标记），虚拟机里不留凭据副本。
- 刷新锁是凭据目录下的 `.oauth_refresh.lock`：建空目录，删除即释放；Linux 版约 60 秒旧锁失效（Windows 阈值未测）；写回是临时文件加原子替换。Windows 与虚拟机双向持锁互斥、同毫秒并发刷新只写回一次，均已实测。
- 刷新后对端的热进程不用重启继续对话；同一个原生会话可在两边交替 `--resume`。
- 账号目录里 `projects/` 等是指向 `~/.claude` 的 junction，`settings.json`、`CLAUDE.md`、`history.jsonl` 是 symlink，虚拟机挂载命名空间里要逐项重建。默认账号用 `~/.claude`，它的 `~/.claude.json` 在目录外。子代理目录 `~/.claude-subagents/<id>` 用 `CLAUDE_SECURESTORAGE_CONFIG_DIR` 指向主账号凭据目录。API 型账号是 `cosyee-api.json` + 环境变量。
- 原生记录里的 cwd 在虚拟机里是 `/mnt/f/...`，会话索引读历史时转换回宿主路径（`EngineSessionInfo.paths`）。
- **macOS**：钥匙串方案推荐「乙」（钥匙串是唯一来源、宿主 CLI 刷新、虚拟机只经 `CLAUDE_CODE_OAUTH_TOKEN` 拿短期访问令牌），但验证机没有已登录账号，三种做法都没实测（`research/12-macos.md`）。按方案：**macOS 上的 Claude 先只支持直连，绑定 Namespace 时明确提示不支持**，等有已登录账号的 Mac 补测乙方案后再开放。`claude setup-token` 是一年期只能推理的令牌，会关掉远程控制等功能，不采用。

### 其他引擎（R4 盘点，未实测虚拟机共用）
| 引擎 | 登录目录 | 锁与刷新 | 虚拟机注意 |
|---|---|---|---|
| Codex | `~/.cosyee/codex-accounts/<id>`（`CODEX_HOME`） | `auth.json.lock`、`auth.lock`，协议未知 | 整目录映射 |
| Agy | `~/.cosyee/agy-accounts/<id>` | CLI 自管，协议未知 | 共享 `config/` 含宿主 Node 绝对路径，要重新生成；先去掉查额度的令牌副本 |
| Pi | `PI_CODING_AGENT_DIR` | 未知 | 整目录映射 |
| CodeBuddy | 假 home | 建目录锁 `.<凭据名>.workbuddy.lock`（10 秒过期、5 秒续期、等 15 秒），剩 5 分钟刷新，临时文件 + 改名 | Windows `AppData/Local/CodeBuddyExtension/Data/Public/auth` 映射到 Linux `.local/share/CodeBuddyExtension/Data/Public/auth`，`.codebuddy` 另挂 |
| dsh | `DSH_HOME`（`.credentials.yaml`、`cosyee-account.json`） | 未知 | `cosyee.patch.yml` 按运行位置重新生成；虚拟机要装满足要求的 Node |
| Kiro CLI | `KIRO_HOME` + `KIRO_TEST_DB_PATH` | 凭据由 kiro.rs 统一刷新，CLI 经 ACP 回调取短期令牌（剩 5 分钟刷新、低于 3 分钟拒发） | 与 Claude 的 Kiro 账号共用登录态（`EngineAccountInfo.loginId` 相同），出口必须一致、绑定时一起移动 |

- 要去掉的登录态副本：Claude 子代理空间（`accounts/subagent-space.ts:472-563`）、agy 查额度（`usage.ts:279-303`，改用在线语言服务器或同账号短探针）、委派探测脚本复制 Agy 与 CodeBuddy 凭据（`delegateProbe/assets/scripts/probe.mjs:445-469`、`:544-573`）。
- 重登统一走 `replaceAuthFiles`（`server/src/accounts/fs.ts:98-155`，改名换入，有短暂缺文件窗口），由 `AccountGate.exclusive()` 保护。
- 登录回调：Codex 固定端口 1455；dsh 动态端口；Claude 支持粘贴授权码；Agy 设 `SSH_CONNECTION` 避免自动开浏览器；Kiro 设备码；Pi、CodeBuddy 内部端口未知。新账号第一次登录仍走直连（账号页这次不改）。

## 虚拟机验证结论（第 0 步③）
- **S1 网络隔离通过**（`research/09-vm-spike-s1.md`）：停节点或网关后目的端直连包 0；换节点互不影响；逃逸尝试全部阻断；通信 P95 0.4 毫秒；补发一万条 53 毫秒。
- **S2 真实账号通过**（`research/10-vm-spike-s2.md`）：见上「Claude」。首字中位虚拟机 939 毫秒对 Windows 1484 毫秒；停节点/网关期间直连包 0，恢复后重试成功。
- **项目目录性能**：DrvFS 约慢 20 倍（git status 57→1165 毫秒，rg 46→911 毫秒），超过 3 倍报告线。S3（`research/13-vm-spike-s3.md`）定：保留默认挂载和单一 Windows 工作树，不改 `.wslconfig`；rg、git status、git diff 由宿主机受限只读、禁联网进程代跑，24 KiB 分块流控，搜索 1.45 倍、枚举 1.65 倍、status 1.38 倍；普通读 1000 文件仍 3.77 倍（第三方 CLI 任意读不受益）。隔离做不到时回退虚拟机内执行并报告超线。归 H 组。
- **macOS**（`research/12-macos.md`）：vfkit + Alpine 可用，vsock P50 0.08 毫秒；virtiofs 宿主到虚拟机有 0.5–0.95 秒缓存不一致，git status 慢约 90 倍，项目不放共享目录做频繁 git。

## 契约收尾时新定（已提交 `7ae4f74d`）
- `EngineAccountInfo.loginId`：相同表示共用一份登录态（如 Claude 的 Kiro 账号和 Kiro CLI 账号），出口必须一致，绑定时一起移动。
- `EgressInfo.state` 增加 `idle`（网关未启动，启动并核验后才放行），`label` 为 Namespace 名称，增加 `reason`。
- `EngineSessionInfo.paths`：虚拟机路径与宿主路径对照，打开文件时转换。
- 拓扑页契约 `shared/src/engine/topology.ts`：成员（账号或浏览器身份）、Namespace、节点、订阅、虚拟机状态；改动先 `preview` 得到受影响会话与浏览器，再带 token `apply`，版本冲突回 409。节点密钥只写不读。旧代理节点和订阅只读导入。存储 `~/.cosyee/network-topology.json`。
- 页面 HTTP 契约 `shared/src/engine/api.ts`：引擎列表、账号、模型、额度、工具、Skill、MCP、资源策略、会话信息与配置、上下文、可选操作。发送、排队、中断、答复和事件推送沿用现有 WebSocket 消息，只加 `seq/epoch` 游标。

## 契约增补（2026-12-17，版本 1 只增）

以下全部为可选字段、可选方法、注释或等价类型整理，不改变既有调用形状：
- `ToolPolicy.unattended?: true`（`shared/src/engine/contract.ts`）：解析器写入最终策略，驱动不得只凭 only/disable/disableCategories 推断无人值守；判断顺序为 only → unattended 移除 ask（不受 locked 豁免）→ locked → disable/disableCategories。`server/src/engine/resources/tools.ts` 保留 `EffectiveToolPolicy = ToolPolicy` 别名。
- `ResolvedResources.disabledSkills?: { id; name }[]`（`server/src/engine/contract.ts`）：解析器把所有最终为 off 的 Skill 显式列出，`skills` 不再包含它们；驱动所有启动路径（含 Claude 普通/压缩/恢复进程）都要写入 `off`，避免沿用驱动默认值。该列表进入 resources revision。
- `REQUIRED_CAPS` 注释：每个引擎都必须声明；暂不支持或版本受限时用 `CapabilityDecl.disabledReason` 声明，接口测试跳过依赖用例，缺声明才是失败。
- `Placement.forwardLogin?(account, port)`（`server/src/engine/contract.ts`）：把宿主 `127.0.0.1:port` 转发到沙箱内同号端口并返回撤销函数；方向与 `AccountSite.loopback`（沙箱 → 宿主）相反，不可混用，Codex ChatGPT 登录固定用 1455。`AccountSite.loopback` 注释补充同 Namespace 多沙箱同号端口由沙箱宿主按槽位隔离、端口列表 open 后冻结。
- `EngineAccountInfo.groupLabel? / icon? / locked?`（`shared/src/engine/contract.ts`）：拓扑页分组显示名、与 BrandIcon BrandKind 对齐的图标名、锁定的可读原因（有值时不能改绑定或出口）。`server/src/egress/topology.ts` 的 `TopologyAccount` 保留必填 `groupLabel` 与局部 `kiroId`，其余继承契约。
- `ServerMsg` 增加 `engine.topology` 整份视图帧（`shared/src/protocol.ts`，type-only 引入 `TopologyView`）；`server/src/egress/topology.ts` 的 `TopologyOptions.push` 改引用 `Extract<ServerMsg, { t: 'engine.topology' }>`。
- WebSocket 会话游标：`ClientMsg.subscribe` 增加可选 `after?: { epoch; seq }`；`ServerMsg` 的会话事件/快照帧增加可选 `epoch?`、`seq?`（`shared/src/protocol.ts`）。`server/src/engine/consumers/bridge.ts` 的 `BridgeMsg` 直接复用 `ServerMsg`，只保留局部 `machine?` 与旧顶层 `epoch/seq` 兼容字段，既有游标与失效快照行为不变。
- `ResourceResolver.mcp? / skillContent?`（`server/src/engine/contract.ts`）：前者提供完整 MCP 清单供界面合并，`engine.mcp()` 优先调用并传入 `(request, seen)`，缺省回退 `seen?.mcp ?? []`；后者按 id 读取正文，source 由宿主判定（model 只能读 on，user 可点名普通/手动项，off 始终拒绝）。
- `EngineSessionInfo.resources?: ResourcePolicy`（`shared/src/engine/contract.ts`）：会话显式配置的资源策略；`{}` 表示显式空覆盖，缺省表示旧会话或未知。`session.ts` 与冷会话列表区分 undefined 与 `{}`，`store` 直接持久化。
- 浏览器专用入口：`NamespaceNetwork.attachBrowser?` 与 `SandboxHost.openBrowser?`（`server/src/engine/contract.ts`）；`server/src/browser/vm/network.ts` 的 `BrowserNetwork`/`BrowserSandboxHost` 用 `NonNullable<...>` 保持本地实现必填，禁止用账号沙箱或父 netns 代替。
- Kiro 地址类型去重：`KiroEndpoint` / `KiroEndpoints` 移入 `server/src/engine/contract.ts`（`egress/kiro.ts` 导入）；注释明确只在 `AccountGate` 占用期内调用、每次按当前位置刷新、不得跨迁移缓存。`adapters/kirocli/index.ts` 同名局部类型改为 `KiroAccess` / `KiroAccessProvider`。
- `EngineAdapter.login?(accountId, { signal?, mode? })`（`server/src/engine/contract.ts`）：统一交互式登录入口，账号闸门、界面与完成后刷新由账号服务负责；未知 mode 报 `INVALID_ARGUMENT` 或 `UNSUPPORTED`。Claude `AccountSites.login` 对齐新签名并对任何 mode 报 `UNSUPPORTED`；Codex 的 `spawnLogin` 暂保留局部扩展，等待第 2 步注入 Placement 后再统一包装（不改 Agy）。
- 仅补注释：`HostServices.call` 说明 op 由引擎约定、未知报 `UNSUPPORTED` 及 Claude `compactContext` 入参/返回；`EngineSession.unqueue` 说明原文由调用方先从 `state().queue` 读取；`EngineVmStatus` 说明 `kind='none'` 时 `state='unsupported'` 且给 `reason`；`TOPOLOGY_ROUTES.vm` 说明生命周期操作不经拓扑预览与令牌、停止可能中断会话。
- 接口一致性测试清理：`server/src/engine/conformance/suite.ts` 的 `afterEach` 与 `afterAll` 幂等释放所有夹具；Vitest 动态 `ctx.skip()` 跳过 `afterEach` 后由 `afterAll` 兜底，不遗留临时目录。

保持内部、不提升为契约的项及理由：
- 驱动侧内部协议：只服务宿主↔驱动的实现细节，升级应可随引擎版本内部调整。
- `SandboxClient` / `withSandboxIO` 组合：属于宿主机沙箱适配实现，不是引擎作者接口。
- `LinkOptions` / `AcceptingLink`：当前仅 H 组局部接线使用，接口形状尚未稳定。
- 远程 `connectRemote` / `exposeRegistry`：远程注册中心传输细节，主接口 `EngineRegistry` 已覆盖语义。
- 浏览器 `release(actor)` 与 `VmBrowserOptions`：K 组实现内部生命周期与选项，浏览器契约只暴露必要入口。
- `engine-host` 进构建流程：属于第 2 步打包与接线，不影响第 1 步契约冻结。
