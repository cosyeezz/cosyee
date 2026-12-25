# Engine v2 能力清单与验收口径

> 现状：旧主会话引擎、各家旧委派后端类、旧进程池（`AcpPool`/旧 `CodexPool`）与旧翻译执行器均已删除，主会话、七种委派、账号测试与纯文本任务统一走 `server/src/engine/**`。下表“主会话现状 / 委派现状”列保留改造前的盘点基线。

本文以 `shared/src/engine/contract.ts` 为唯一 ID 和契约依据；盘点事实来自 `docs/engine-v2/research/`，计划规则来自 `docs/engine-v2/plan.md` 第三节和 `contract-notes.md`。引用写作 `文件名:行号`，research 文件均位于 `docs/engine-v2/research/`。

契约共定义 9 项必备能力、12 项可选能力。`plan.md` 第三节的可选原始列表只有 7 项，契约补充了 `effort / quota / login / subagents / background`（`shared/src/engine/contract.ts:62-93`；`docs/engine-v2/plan.md:79`）。按契约，`models` 负责模型列举和会话中切换，`effort` 单独作为可选思考强度能力。

能力规则：

- 每个能力用 `CapabilityDecl { id, version, disabledReason? }` 声明；`disabledReason` 有值时，调用方按不支持处理并显示原因（`shared/src/engine/contract.ts:99-104`）。
- 新增能力先作为可选项加入；旧字段只增不改；调用方不认识的能力 ID 直接忽略（`docs/engine-v2/plan.md:81`；`shared/src/engine/contract.ts:4-5,97`）。
- 扩展操作定义在 `CapabilityOps`，只追加新键，不改变已有操作；实际扩展入口是 `invoke(cap, op, payload)`，不支持时返回 `UNSUPPORTED`（`shared/src/engine/contract.ts:106-115,260-271`；`docs/engine-v2/plan.md:81`）。
- 当前整体契约版本为 `ENGINE_CONTRACT_VERSION = 1`；能力版本由每个 `CapabilityDecl.version` 单独携带（`shared/src/engine/contract.ts:10,99-104`）。
- 工具策略以 `ToolPolicy` 的 `only / disable / disableCategories` 为准；三者同时出现时先按 `only` 圈定，再去掉 `disable` 和 `disableCategories`。分类禁用示例必须使用契约的 `disableCategories: ['edit']`；`contract-notes.md:95` 的 `disabledCategories: ['write']` 是旧写法，不作为实现依据（`shared/src/engine/contract.ts:210-215`；`docs/engine-v2/contract-notes.md:95`）。
- 权限一律放行，不单独列为能力 ID；引擎仍弹权限请求时由适配器自动放行（`docs/engine-v2/plan.md:47`）。无人答复的委派和自动化会话通过 `unattended` 标记，提问类和计划类工具必须从模型工具表移除（`shared/src/engine/contract.ts:262-263`）。

## 1. 能力 ID、含义与验收口径

| 类别 | ID | 含义 | 怎样算做到（验收口径） |
|---|---|---|---|
| 必备 | `session` | 会话生命周期与事件流：打开、继续、发送、中断、关闭、流式事件、断线续传、历史读取 | 能打开并拿到实际账号；`send` 按 `messageId` 幂等；中断生效；关闭释放运行实例；断线后能按 `epoch/seq` 续传，游标失效先收到快照；冷会话读历史不启动 CLI；旧会话能续接且账号、模型、历史不丢（`shared/src/engine/contract.ts:248-295,340-360,508-582`；`docs/engine-v2/contract-notes.md:12-33`） |
| 必备 | `queue` | 排队、取消排队、立即发送；引擎不支持时由运行时实现 | 排队项落盘并可恢复；取消返回原文；立即发送会中断当前回合并执行目标消息；重复 `messageId` 不重复执行；队列变化可被上层重放（`shared/src/engine/contract.ts:274-295,362-369`；`docs/engine-v2/research/04-events-history.md:187-199`；`docs/engine-v2/contract-notes.md:14-18`） |
| 必备 | `tools` | 列举工具，按名称或类别禁用，禁用后模型看不到 | 以实际发给模型的请求工具表验收：`only` 白名单外、`disable` 名单内、`disableCategories` 分类内的可禁用工具必须不在模型工具表中；不能禁用的工具返回 `locked` 及原因；做不到时必须返回 `UNSUPPORTED`，不能只写“执行时拦截”而宣称模型看不到（`shared/src/engine/contract.ts:194-215`；`docs/engine-v2/contract-notes.md:23,94-96`） |
| 必备 | `skills` | 列举 Skill，设置三种模式，覆盖用户和项目目录中的 Skill | `on` 出现在模型可见清单并可使用；`user-invocable-only` 模型默认看不到，只有用户点名才加载；`off` 模型看不到且点名不加载；来源、目录和默认规则（内置默认 `on`，部分内置及新发现外部 Skill 默认手动）保持正确（`shared/src/engine/contract.ts:217-242`；`docs/engine-v2/plan.md:69-77`；`docs/engine-v2/research/01-claude.md:236-246`） |
| 必备 | `mcp` | 列举、接入、移除 MCP 服务，包括 Cosyee 自己的工具 | 列出服务状态和 `toolIds`；按 `ResourcePolicy.mcp.add/remove` 接入或移除并报告实际生效时机；Cosyee 自己的工具可经桥调用；被移除或禁用的服务工具从模型工具表中消失；连接失败、待认证、禁用状态真实回报（`shared/src/engine/contract.ts:225-242`；`docs/engine-v2/plan.md:63`） |
| 必备 | `system-prompt` | 追加系统提示词，继续会话时仍然有效 | 追加在引擎自带提示词之后；能在模型请求中看到；首次、继续、重启进程和重新打开会话后都生效，不丢失也不重复；变更经 `configure` 返回 `effective` 时机（`shared/src/engine/contract.ts:256-257,299-320`；`docs/engine-v2/contract-notes.md:24`） |
| 必备 | `models` | 按账号列举模型，并在会话中切换模型 | 列出模型 ID、名称、上下文窗口、图片能力、默认值；`configure({model})` 返回 `now / next-turn / next-start` 和实际采用值；后续回合确实使用新模型；不可用模型返回结构化错误，不悄悄换账号或换模型（`shared/src/engine/contract.ts:146-157,299-320`） |
| 必备 | `accounts` | 列举账号、状态、额度，以及会话换账号 | 账号引用包含真实机器、引擎类型、账号 ID，不含凭据和目录；不传账号时按默认规则选择并返回实际账号；显式账号不可用时报错，不换号；换账号先停旧进程、迁移原生历史、验证目标可打开，再提交绑定，失败保持原绑定（`shared/src/engine/contract.ts:134-172,299-308`；`docs/engine-v2/plan.md:39-51`） |
| 必备 | `usage` | 每轮消耗与上下文占用；没有数据返回未知 | 每次模型请求产生 `EngineUsage`，区分输入、输出、缓存读写、推理和引擎自报 `amounts`；同一 `requestId` 后到覆盖先到；会话上下文给出已用、窗口、百分比、估算标记和时间；缺失写 `null`，不写 0（`shared/src/engine/contract.ts:174-178,415-423,479-496`；`docs/engine-v2/contract-notes.md:105`） |
| 可选 | `steer` | 向当前回合插话 | 消息进入正在运行的回合并在安全边界生效；受理结果区分开始、排队、插话；空闲时等同 `queue`；不支持时隐藏入口并返回 `UNSUPPORTED`（`shared/src/engine/contract.ts:76-78,274-295`；`docs/engine-v2/plan.md:79`） |
| 可选 | `rewind` | 回退到指定用户消息并回填原文 | 目标消息及之后内容退出当前上下文，返回可回填文本；不把“回退会话”说成“回退工作区文件”，除非有证据并明确声明（`shared/src/engine/contract.ts:107-110`；`docs/engine-v2/research/01-claude.md:37`；`docs/engine-v2/research/02-codex-agy.md:39`） |
| 可选 | `fork` | 整会话或在指定历史点分叉 | 返回独立新会话 ID、来源关系和原生定位；源会话不被修改；历史锚点、账号和工具快照正确；支持整会话时，带不支持的历史点参数必须返回明确能力错误（`shared/src/engine/contract.ts:109`；`docs/engine-v2/research/02-codex-agy.md:40,78`） |
| 可选 | `compact` | 手动压缩，可带重点 | `compact.start` 立即返回受理结果，过程通过 `compaction` 事件报告运行、完成或失败；支持的重点参数确实传入；压缩后边界和上下文占用更新；失败不伪装成功（`shared/src/engine/contract.ts:110-111,469-475`；`docs/engine-v2/research/02-codex-agy.md:41,79`） |
| 可选 | `images` | 图片输入 | 图片路径或内容在目标运行位置正确解析并传给模型；按模型和引擎能力声明是否支持；实际模型能看到图片；超限、格式不支持或能力不足返回结构化错误（`shared/src/engine/contract.ts:268-272,146-157`；`docs/engine-v2/research/03-pi-codebuddy-dsh-kiro.md:38,71,91,128,165`） |
| 可选 | `ask` | 原生或经 Cosyee 工具提问 | 提问产生带 `requestId` 的卡片；用户答复或跳过能回到等待中的引擎，失效或重复答复返回 `stale`；无人答复会话的提问工具从模型工具表移除；拿不到原生报文时改用 Cosyee 提问工具（`shared/src/engine/contract.ts:372-403`；`docs/engine-v2/contract-notes.md:36-39,104`） |
| 可选 | `plan` | 计划模式及计划审批 | 进入和退出计划模式，计划请求可通过 `approve` 或 `revise` 答复，实际权限模式同步；原生不支持时可用 Cosyee 计划工具，但必须验证模型侧工具可见性（`shared/src/engine/contract.ts:112`；`docs/engine-v2/contract-notes.md:36-39,104`） |
| 可选 | `effort` | 思考强度或推理强度 | 模型列表返回可用档位；`configure({effort})` 返回实际生效值和时机；不支持的档位被拒绝或就近调整并回报实际值；模型没有档位时不声明该能力（`shared/src/engine/contract.ts:146-156,299-320`；`docs/engine-v2/research/03-pi-codebuddy-dsh-kiro.md:176`） |
| 可选 | `quota` | 查询账号额度窗口 | 返回账号、窗口、已用百分比或剩余量、重置时间和采集时间；数值带单位（token、credit、美元等）；失败或未知返回 `null` 或未知，不冒充零消耗；请求走实际账号的出口（`shared/src/engine/contract.ts:159-178`；`docs/engine-v2/contract-notes.md:105`） |
| 可选 | `login` | 账号登录流程 | 登录在账号所属运行位置发起并完成，账号状态变为可用或待认证；同一账号只保留一份登录态；登录过程中的浏览器、回调和临时文件不污染其他账号（`shared/src/engine/contract.ts:88`；`docs/engine-v2/plan.md:34-38,178`；`docs/engine-v2/research/06-consumers.md:42-58`） |
| 可选 | `subagents` | 原生子代理过程可读 | 能按工具调用 ID 分页读取原生子代理历史并关联父会话；宿主委派任务不计入原生子代理能力（`shared/src/engine/contract.ts:89-90,113`；`docs/engine-v2/contract-notes.md:33`） |
| 可选 | `background` | 原生后台任务可观察、可停止 | 报告原生后台任务状态、等待关系和结束；`background.stop` 可停止任务；回合和关闭时状态收敛；宿主委派任务不能冒充原生后台任务（`shared/src/engine/contract.ts:90-91,114,405-413`） |

## 2. 七种引擎 × 21 项能力

表格中“主会话现状”和“委派现状”只写研究文件中有证据的内容；没有证据的写“未知”。目标标签为合并后声明状态：`支持`、`不支持`、`待实测`。`待实测` 表示合并后先不声明或暂不开放入口，实测通过后再声明。

负责组按题目约定：Claude 适配器为 B，Codex/Agy 为 C，Pi/CodeBuddy/dsh/Kiro CLI 为 D，工具、Skill、MCP、系统提示词资源为 E。队列、事件游标、断线续传等通用运行时共性另归 A 组（`docs/engine-v2/plan.md:127-131`）。表中资源类行写作“E + 适配器组”。

### 2.1 Claude

| 能力 | 主会话现状 | 委派现状 | 目标 | 依据（research 文件:行号） | 负责组 |
|---|---|---|---|---|---|
| `session` | `Runner` 长驻 stream-json；打开、继续、发送、流式输出、中断、历史、断线重连快照均有；当前 WS 无 `epoch/seq` 游标（`01-claude.md:12-16`） | 独立 `ClaudeBackend` 经 `jobs` 按轮封装，长驻交互、卡片和热配置不在同一路径；逐项差异 01 未展开（`06-consumers.md:23,74,121-128`） | 支持；以主会话 `Runner` 为合并底座，补游标、统一关闭、快照和冷历史不启动 CLI | `01-claude.md:12-16,212-221`；`06-consumers.md:23,121-128`；`contract-notes.md:54-56` | B |
| `queue` | `next` 插话、`later` 下一轮、撤回、`sendNow`、磁盘暂存恢复；先落盘再写 stdin（`01-claude.md:17-19`） | `jobs` 任务队列，插话等待工具结束或超时后取消续发，排空时保存任务（`06-consumers.md:110`） | 支持；运行时统一队列、落盘和 `messageId` 幂等，保留四种投递语义 | `01-claude.md:17-19`；`04-events-history.md:187-199`；`06-consumers.md:110` | B |
| `tools` | 可列举、按名禁用、锁定和热 gate；无类别禁用入口；热禁用不保证工具定义已从模型侧移除（`01-claude.md:20-21,233-234,269`） | 智能体工具白名单和禁用项拼成 CLI 参数；通用只读字段未证实强制执行（`06-consumers.md:88-89`） | 支持；补齐 `only / disable / disableCategories`，以实际模型请求工具表验收；不能隐藏的项标记锁定或返回 `UNSUPPORTED` | `01-claude.md:20-21,233-234,269-275`；`06-consumers.md:88-89` | E + B |
| `skills` | 全局 `skillOverrides` 三态；发现用户、项目、插件和内置 Skill；支持点名展开；无每会话 Skill 覆盖（`01-claude.md:22-23,240-246`） | 01 未覆盖委派 Skill 三态；委派有 Skill 正文注入路径（`06-consumers.md:23,89-90`） | 支持；按 `ResourcePolicy.skills` 支持每会话覆盖；三态以模型请求和点名加载结果验收 | `01-claude.md:22-23,236-246`；`06-consumers.md:23,89-90` | E + B |
| `mcp` | SDK MCP `cosyee` 经 `--mcp-config` 和 `initialize` 注册，工具调用走 CLI 的 `mcp_message` 控制请求；同步用户和项目 `.claude.json`；可切换已配置服务，无通用增删接口（`01-claude.md:24-26,254-260`） | 委派侧 MCP 配置由 `jobs` 传入；Cosyee 工具桥是否接入未在 01 单独盘点（`06-consumers.md:92`） | 支持；统一 HostServices 桥和 `ResourcePolicy.mcp.add/remove`，返回实际生效时机 | `01-claude.md:24-26,250-260`；`06-consumers.md:92` | E + B |
| `system-prompt` | 启动 `--append-system-prompt` 拼装，恢复会话重带；hooks 用 `additionalContext` 追加；当前会话配置没有任意 `systemPrompt` 字段（`01-claude.md:27-28,220`） | 启动参数传系统提示；续接是否重新带提示由驱动处理，01 未验证（`06-consumers.md:90`） | 支持；`OpenSession.systemPrompt` 追加并在继续、重启时重新生效，历史不丢失不重复 | `01-claude.md:27-28,220`；`06-consumers.md:90`；`contract-notes.md:24` | E + B |
| `models` | 按账号列模型和档位；会话中热切模型和强度（`01-claude.md:29-30`） | 按任务、路线和续接配置选模型；无公开在线切换入口（`06-consumers.md:74,91,110`） | 支持；统一 `models` 和 `configure`，返回下一轮或下次启动生效及实际模型 | `01-claude.md:29-30`；`06-consumers.md:74,91` | B |
| `accounts` | 账号列举、登录状态、额度、草稿绑定、会话换号和交接；换号需要排空、迁移和回滚（`01-claude.md:31-33`） | 按路线或任务绑定选号，迁移后继续，失败可摘要降级（`06-consumers.md:69,109`） | 支持；显式账号不可用报错不换号；换号做成事务，保留原绑定失败回滚 | `01-claude.md:31-33`；`06-consumers.md:60-74,109` | B |
| `usage` | 主线程和子代理 token、缓存、估算成本、上下文占用；缺失数据不映射为零（`01-claude.md:34-35`） | 逐请求账本、回合汇总、子代理成本，按后端、账号和父会话归因（`06-consumers.md:105,113`） | 支持；统一 `EngineUsage` 和上下文事件，缺失为 `null`，同一请求 ID 幂等覆盖 | `01-claude.md:34-35`；`04-events-history.md:215-225`；`06-consumers.md:105,113` | B |
| `steer` | 原生 `next` 插话，在工具边界合入当前回合（`01-claude.md:36`） | `jobs` 等待工具结束或超时后中断当前回合再发送，不等于原生插话（`06-consumers.md:110`） | 支持；主路径保留原生插话，委派走运行时兼容语义并如实报告 | `01-claude.md:36`；`06-consumers.md:110` | B |
| `rewind` | `rewind_conversation` 回退并返回回填文本；未承诺回滚工作区文件（`01-claude.md:37`） | 01 未覆盖委派回退；未知 | 支持；回退会话和回填，不声明工作区文件回滚 | `01-claude.md:37` | B |
| `fork` | 宿主复制并原子落盘 JSONL，支持整会话和指定历史点分叉（`01-claude.md:38`） | 01 未覆盖委派分叉；未知 | 支持；保留源会话、子会话关系和历史锚点 | `01-claude.md:38` | B |
| `compact` | 手动 `/compact` 带重点、模型请求压缩、自动压缩、压缩窗口，压缩前后提醒和暂存（`01-claude.md:39-40`） | 委派存在一次性 `/compact` 进程路径（`06-consumers.md:112`） | 支持；统一 `compact` 操作、重点、边界和用量事件 | `01-claude.md:39-40`；`06-consumers.md:112` | B |
| `images` | 上传、粘贴、文件引用；以 `@"绝对路径"` 文本交给 CLI；跨运行位置需要资产和路径映射（`01-claude.md:41,274`） | 01 未覆盖委派图片；未知 | 支持；在目标运行位置解析图片，按模型声明图片能力 | `01-claude.md:41,274`；`04-events-history.md:153` | B |
| `ask` | 原生 `AskUserQuestion` 卡片、跳过、失效；另有宿主意图确认工具（`01-claude.md:42-43`） | 委派提问路径未单独盘点；无人答复会话应移除提问工具（`plan.md:48`） | 支持；原生问答映射到请求和答复；`unattended` 会话从模型工具表移除提问工具 | `01-claude.md:42-43`；`04-events-history.md:178,181-185`；`plan.md:48` | B + E |
| `plan` | 进入和退出计划模式、计划审批卡、权限模式切换和计划交接（`01-claude.md:44`） | 01 未覆盖委派计划流程；未知 | 支持；保留计划状态、审批卡和实际权限模式同步 | `01-claude.md:44`；`04-events-history.md:178,183` | B + E |
| `effort` | 启动传 `--effort`，热推强度和 Ultracode，读取设置确认实际值（`01-claude.md:30`） | 按任务配置传强度；在线切换未证明（`06-consumers.md:91`） | 支持；按模型档位校验并回报实际值 | `01-claude.md:30`；`06-consumers.md:91` | B |
| `quota` | 账号额度服务读取订阅、API、Kiro、CodeBuddy 等窗口；失败可为空（`01-claude.md:31`） | 委派有按账号额度、路由和槽位策略（`06-consumers.md:57,67,69`） | 支持；统一 `QuotaInfo` 和 `UsageAmount`，失败为未知 | `01-claude.md:31`；`06-consumers.md:57,67` | B |
| `login` | 账号服务驱动 CLI 登录、状态和测试（`01-claude.md:31`；`06-consumers.md:48`） | 登录不属委派运行，共用账号服务（`06-consumers.md:48`） | 支持；登录在账号所属运行位置完成，登录态保持一份 | `01-claude.md:31`；`06-consumers.md:48` | B |
| `subagents` | 原生子代理过程可从历史和转写读取；后台任务可观察（`01-claude.md:14,45-46`） | 原生子代理被策略禁用，改用宿主委派任务（`06-consumers.md:23,155`） | 支持原生子代理历史；宿主委派不计入本能力 | `01-claude.md:14,45-46`；`06-consumers.md:23,155` | B |
| `background` | 原生后台 shell、子代理和 Monitor 可观察并触发续轮；未找到统一查询和停止接口（`01-claude.md:45-46,273`） | 宿主 `DelegateJobs` 任务状态可观察和取消（`06-consumers.md:112`） | 待实测；先保留观察和续轮，停止接口未证实前不声明完整 `background` | `01-claude.md:45-46,273`；`06-consumers.md:112` | B |

### 2.2 Codex

| 能力 | 主会话现状 | 委派现状 | 目标 | 依据（research 文件:行号） | 负责组 |
|---|---|---|---|---|---|
| `session` | 每个会话独立 `CodexProc`，`thread/start` 后绑定线程；`thread/resume` 恢复；事件经 shaper 转为统一形状；支持中断和关闭；历史读宿主转录和原生轮次（`02-codex-agy.md:31-36`） | `CodexPool` 取得进程槽位和线程租约；支持多线程复用、文本专用池、TTL 回收；事件转为委派记录格式（`02-codex-agy.md:31-36,106`） | 支持；统一打开、继续、关闭、租约和事件流，保留文本池和进程池策略 | `02-codex-agy.md:31-36,105-107` | C |
| `queue` | 宿主队列支持 `next/later`、撤回、立即发送和磁盘恢复；`next` 在适当时机转为插话（`02-codex-agy.md:37`；`04-events-history.md:193-197`） | 池槽 FIFO 和任务限额队列，语义与用户消息队列不同（`02-codex-agy.md:37,75`） | 支持；消息队列和池容量队列分开，统一落盘和幂等 | `02-codex-agy.md:37,75`；`04-events-history.md:187-199` | C |
| `tools` | 静态工具目录、桥目录、`mcpServerStatus/list`；外部 MCP 用启动配置 `disabled_tools` 移除；Cosyee 桥裁剪注册表并动态 gate；部分原生工具被产品锁定，模型可强启 `multi_agent_v2`（`02-codex-agy.md:46-47`） | 普通池按启动参数关闭功能，文本池隔离 MCP；模型强启工具无法删除，线程上限只限制执行；锁定工具不能禁用（`02-codex-agy.md:47,106`） | 支持；可禁用项以模型实际工具表验收；强启或锁定项必须标明原因，不能完整隐藏时返回 `UNSUPPORTED` | `02-codex-agy.md:46-47,106,180`；`contract-notes.md:57` | E + C |
| `skills` | 宿主发现 Cosyee、用户和项目 `.claude/skills` 及安装插件；`on` 进提示并通过桥加载，手动按点名展开，`off` 从宿主路径移除；原生 Skill 与三态映射未确认（`02-codex-agy.md:48`） | 按请求、代理配置和自动规则注入选定内容并过滤 `off`；默认关闭部分原生和内置 Skill 指令（`02-codex-agy.md:48`） | 支持；共用宿主发现和三态解析；原生 Skill 可见性待实测 | `02-codex-agy.md:48,180` | E + C |
| `mcp` | 主会话有专用 HTTP MCP Cosyee 桥，带 gate 和超时；外部 MCP 启动时加载并有状态列表，无主会话实时增删（`02-codex-agy.md:49-50`） | 普通委派走外部 MCP 配置同步，没有主会话同一套 Cosyee 桥；冷启动和恢复重新解析，热绑定不刷新（`02-codex-agy.md:49-50`） | 支持；统一桥和资源配置，`add/remove` 通过重载或新世代进程生效 | `02-codex-agy.md:49-50,181` | E + C |
| `system-prompt` | `thread/start` 和 `thread/resume` 都带重新计算的 `developerInstructions`（`02-codex-agy.md:51`） | `start` 下发系统或开发者提示，`resume` 路径未再次传；依赖原生线程已有行为（`02-codex-agy.md:51,179`） | 支持；委派恢复会话也必须重传系统提示，并验证覆盖和继承效果 | `02-codex-agy.md:51,179`；`contract-notes.md:24` | E + C |
| `models` | 按账号查询模型；`turn/start` 按轮传模型，当前轮热切未实现（`02-codex-agy.md:52,54`） | `model/list` 分页、按账号和可执行文件缓存，投递前校正模型（`02-codex-agy.md:52`） | 支持；统一分页、缓存、过期和下一轮生效，回报实际模型 | `02-codex-agy.md:52,54` | C |
| `accounts` | 隔离 `CODEX_HOME`，支持 ChatGPT、设备流、API Key 和文件存储账号（`02-codex-agy.md:55`） | 按账号选进程池，以同一账号环境启动（`02-codex-agy.md:55`） | 支持；账号目录留在所在运行位置，宿主只传账号引用 | `02-codex-agy.md:55` | C |
| `usage` | 解析 `last` 和 `total`，输入含缓存、输出含推理，按原生 ID 去重；上下文取 `last.totalTokens` 和窗口（`02-codex-agy.md:58-59`） | 同源解析，另用累计基线差计算任务轮合计（`02-codex-agy.md:58-59`） | 支持；统一分项、轮合计和上下文，区分累计值与增量 | `02-codex-agy.md:58-59` | C |
| `steer` | `turn/steer` 带目标轮和客户端消息 ID；隐藏提醒优先 `thread/inject_items`（`02-codex-agy.md:38`） | 常规委派以一次 `run` 为单位，没有运行中插话接口（`02-codex-agy.md:38`） | 支持；保留原生插话，并验证目标轮和幂等键 | `02-codex-agy.md:38` | C |
| `rewind` | `thread/revert`，用原生轮次和客户端 ID 对齐，宿主转录先暂改，失败恢复；工作区文件回滚未确认（`02-codex-agy.md:39`） | 无回退入口（`02-codex-agy.md:39`） | 支持；只声明会话回退，不声明工作区回滚 | `02-codex-agy.md:39,183` | C |
| `fork` | 支持整线程和按 `lastTurnId` 分叉，独立 worker 释放写锁（`02-codex-agy.md:40`） | 无委派分叉接口（`02-codex-agy.md:40`） | 支持；保留来源、历史锚点和写锁释放 | `02-codex-agy.md:40` | C |
| `compact` | `/compact [focus]`，重点先注入再 `thread/compact/start`；成功后记边界并安排纪要（`02-codex-agy.md:41`） | 同一 RPC，拒绝忙线程，记录前后状态，当前忽略重点（`02-codex-agy.md:41`） | 支持；合并状态机，保留重点、取消、超时和成功落边界 | `02-codex-agy.md:41` | C |
| `images` | `localImage` 传绝对路径（`02-codex-agy.md:42`） | 转为 base64 数据 URL（`02-codex-agy.md:42`） | 支持；契约用附件引用，适配器按目标运行位置解析 | `02-codex-agy.md:42` | C |
| `ask` | 原生 `requestUserInput` 和 MCP elicitation；原生 `request_user_input` 默认被启动配置关闭；另有宿主 `AskUserQuestion` 桥（`02-codex-agy.md:43`） | 第一选项或占位值自动答，保持任务推进；elicitation 拒绝（`02-codex-agy.md:43`） | 支持；人工会话映射提问卡，无人答复会话语义改为移除提问工具；验证原生工具是否默认可见 | `02-codex-agy.md:43`；`plan.md:48` | C + E |
| `plan` | 宿主计划卡配合 `turn/start` 只读和工具 gate，批准后退出计划模式（`02-codex-agy.md:45`） | 记录原生计划更新；普通 `turn/start` 明确传全访问沙箱和 `approvalPolicy: never`，覆盖只读设置（`02-codex-agy.md:45,107`） | 支持；委派若承诺只读必须在实际 `turn/start` 传递并验证 | `02-codex-agy.md:45,107` | C + E |
| `effort` | 后续轮 `turn/start` 传所选强度（`02-codex-agy.md:53`） | 按模型检查强度，校正不支持值并记录实际值（`02-codex-agy.md:53`） | 支持；共用校验，回报请求值和实际值 | `02-codex-agy.md:53` | C |
| `quota` | 配额服务消费账号查询和额度更新；API Key 无订阅额度读数（`02-codex-agy.md:56`） | `account/read`、`account/rateLimits/read` 和 `rateLimits/updated`（`02-codex-agy.md:56`） | 支持；共用按账号缓存，区分未知、过期和不适用 | `02-codex-agy.md:56` | C |
| `login` | 账号管理支持 ChatGPT、设备流、API Key 和文件存储（`02-codex-agy.md:55`；`06-consumers.md:51`） | 共用同一账号环境和账号服务（`02-codex-agy.md:55`） | 支持；登录在账号所属运行位置进行 | `02-codex-agy.md:55`；`06-consumers.md:51` | C |
| `subagents` | 存在多代理相关工具，但没有原生子代理过程读取接口；宿主委派任务单独存在（`02-codex-agy.md:47,61`） | 宿主 `DelegateJobs` 管理后台任务，不是原生子代理历史（`02-codex-agy.md:61`） | 待实测；原生过程不可读前不声明 | `02-codex-agy.md:47,61` | C |
| `background` | 仅消费宿主委派进度；原生后台功能未接为契约任务状态（`02-codex-agy.md:61`） | `DelegateJobs` 管理任务生命周期，属宿主任务（`02-codex-agy.md:61`） | 待实测；宿主任务不冒充原生后台任务 | `02-codex-agy.md:61` | C |

### 2.3 Agy

| 能力 | 主会话现状 | 委派现状 | 目标 | 依据（research 文件:行号） | 负责组 |
|---|---|---|---|---|---|
| `session` | 独立 ACP 会话，`session/new` 和 `session/load`，流式更新，`session/cancel`，关闭进程；历史写宿主转录（`02-codex-agy.md:69-74`） | `AcpProc` 池，`session/load` 和活动轮隔离，事件进记录器，关闭支持逻辑会话和 TTL 回收（`02-codex-agy.md:70-74`） | 支持；统一 ACP 传输、逻辑关闭和进程回收 | `02-codex-agy.md:69-74,108-109` | C |
| `queue` | 宿主 `EngineCore` 队列，支持 `next/later`、撤回和立即发送（`02-codex-agy.md:75`；`04-events-history.md:193-197`） | 池槽 FIFO 和任务限额（`02-codex-agy.md:75`） | 支持；统一消息队列和任务容量队列 | `02-codex-agy.md:75`；`04-events-history.md:187-199` | C |
| `tools` | **engine-v2 已实现**：自定义 Agent 显式 `tools: [...]` 白名单由模型工具表裁剪原生工具（`agents.ts`、`driver.ts`）；主会话 9 项去宿主封禁、委派 5 项、无人值守去 `ask_question`；桥工具另按策略裁剪，hook 只作执行时兜底。`manage_task` 与 MCP meta 工具会被 agy 自动加入（抓包：`agy-acp-evidence.md` §2.1、§2.2；伪造模型响应：§5.4、§5.7、§5.8；`docs/engine-v2/wiring/C.md`） | 同主会话：默认 5 项白名单（`read_file/write_file/edit_file/run_command/search_web`），恢复策略变化走摘要迁移，执行前 hook 兜底（§2.2、§2.5 抓包；§5.8 伪造模型响应） | 支持；`tools` 不再标 `disabledReason`；三白名单+ToolPolicy 顺序 `only → unattended → locked → disable/disableCategories`；不支持的工具名/MCP 按名裁剪返回 `UNSUPPORTED`/`INVALID_ARGUMENT`；`manage_task` 不能去掉 | §2.1-2.4（抓包）、§5.4、§5.7、§5.8（伪造模型响应）；`C.md` | E + C |
| `skills` | 宿主发现和三态；`on` 进提示和桥，手动点名展开，`off` 不通过宿主加载；Agy 原生 Skill 三态未确认（`02-codex-agy.md:86`） | 按显式、代理配置或自动挑选注入，拒绝 `off`（`02-codex-agy.md:86`） | 支持；统一宿主三态，原生 Skill 可见性待实测 | `02-codex-agy.md:86,180` | E + C |
| `mcp` | **engine-v2 已实现**：`session/new/load` 传 loopback HTTP Cosyee 桥和外部 `mcpServers`；外部 MCP 只支持整服保留/移除（`only` 未覆盖整服或 `disableCategories` 含 `other` 时不传该服；HTTP 服务先 `tools/list` 校验整服覆盖，stdio 无法枚举）；按名 `disable` 和部分 `only` 返回 `UNSUPPORTED`；不使用全局 `mcp_config.json`（§2.3、§2.4、§5.5、§5.8；`C.md`） | 与主会话共用同一 `agyMcpServers` 整服裁剪和桥配置；无热增删，变更在下次启动/进程重载生效（§2.3、§5.5） | 支持整服级配置和桥工具；按名裁剪、stdio 枚举或热增删不支持时明确返回 `UNSUPPORTED`，不靠 hook 冒充模型不可见 | §2.3、§2.4、§5.5、§5.8；`C.md` | E + C |
| `system-prompt` | `session/new` 和 `session/load` 都带 `_meta.antigravity.systemPrompt.append`（`protocol.ts:210-214`）；交互/无人值守 `initialize` 能力分别声明（§5.6；`C.md`） | 委派新建与恢复（load）同样重传追加提示；恢复策略不一致时迁移新建并注入摘要 | 支持；新建、恢复、重启进程都重放追加提示 | §2.5、§5.6、§5.8；`C.md` | E + C |
| `models` | 按账号探测模型，有限时、缓存和静态回退；生命周期内可 `session/set_model`，设置成功后回报实际值（`02-codex-agy.md:90,92`） | ACP raw 和分组变体映射实际模型 ID，恢复和重试后重新应用（`02-codex-agy.md:90,92`） | 支持；按提示词边界应用，进行中切换边界待实测 | `02-codex-agy.md:90,92,182` | C |
| `accounts` | `agy-accounts/<id>`，启动带目录参数，登录走 ACP `--login`，支持手动授权码（`02-codex-agy.md:93`） | 同一账号环境和池隔离（`02-codex-agy.md:93`） | 支持；账号目录在所属运行位置解析 | `02-codex-agy.md:93` | C |
| `usage` | `PromptResponse.usage` 给本轮合计，`usage_update` 给上下文占用（`02-codex-agy.md:96-97`） | 同源合计，逐请求先估算再按 ID 合并，分摊标记为估算或分配；精确逐请求分项不总能获得（`02-codex-agy.md:96`） | 支持；区分实际、估算和分摊，避免轮合计重复计费 | `02-codex-agy.md:96-97` | C |
| `steer` | 同一会话发第二个 `session/prompt`，原轮和插话都安静后收尾，支持并发（`02-codex-agy.md:76`） | 每任务只保留一个活动 prompt，无运行中插话入口（`02-codex-agy.md:76`） | 支持；用 fake 和 Linux 实机验证乱序响应和取消 | `02-codex-agy.md:76` | C |
| `rewind` | 无适配器回退实现；原生回退未确认（`02-codex-agy.md:77`） | 无委派回退入口（`02-codex-agy.md:77`） | 不支持；历史保留原样 | `02-codex-agy.md:77` | C |
| `fork` | `session/fork` 支持整会话分叉并登记宿主分支（`02-codex-agy.md:78`） | 无入口（`02-codex-agy.md:78`） | 支持整会话分叉；带指定历史点参数时返回明确能力错误 | `02-codex-agy.md:78` | C |
| `compact` | **engine-v2 已实现**：自定义 Agent 会话无 `/compact`，手动压缩改为宿主在原会话内发摘要请求，成功后换新原生会话并回注摘要（失败/取消不换）；agy 自带自动压缩照常工作，配置阈值通过 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 传入；宿主自动压缩默认关闭；同会话内 `usage_update.used` 回落 ≥50% 发 `compaction`（`phase:'done', trigger:'auto', beforeTokens/afterTokens`）观测事件（§2.6 抓包；§5.7 伪造模型响应；`C.md`） | 同样走宿主摘要/换会话；自动压缩阈值随进程传递；摘要迁移用于旧会话策略不一致 | 支持；手动压缩走宿主摘要与换会话，保留 agy 自带自动压缩并观测；默认会话 `/compact` 真实摘要因账号 429 未验（§2.6、§2.8 抓包） | §2.6（抓包）、§5.2、§5.7、§5.8（伪造模型响应）；`C.md` | C |
| `images` | 把 `@"路径"` 的图片读成 ACP base64 图片（`02-codex-agy.md:80`） | 直接附结构化 ACP 图片（`02-codex-agy.md:80`） | 支持；在目标运行位置解析附件 | `02-codex-agy.md:80` | C |
| `ask` | **engine-v2 已实现**：交互会话 `initialize` 声明 `elicitation.form`，`ask_question` 走 `elicitation/create` 表单，`Bridge.elicit` 按 5.10 节映射：选项回 `q<n>` 的 `const`、自由文本只回 `q<n>_other`（绝不写 `q<n>`）、选项+补充文本两者都回、多题只答部分时只传已答字段、取消/跳过/无有效回答回 `cancel`（伪造模型响应：§5.6、§5.10；`C.md`） | 委派白名单默认不含 `ask_question`；无人值守不声明 elicitation 并去掉提问工具，agy 降级为文本问题而非等待（§2.7 抓包；§5.6 伪造模型响应） | 支持交互问答上述 schema 与取消；无人答复会话移除提问工具；多选/空选项等未实测原生形态留给实机 | §5.6、§5.10（伪造模型响应）；`C.md` | C + E |
| `plan` | `session/set_mode` 同步计划/自动模式并走 Cosyee 计划工具和审批卡；原生计划工具已不在自定义 Agent 白名单，hook 仍兜底（§2.2、§5.4；`C.md`） | 委派白名单只含 5 项基础工具，无原生计划工具；委派只读模式映射仍未声明 | 支持主路径模式同步和审批；委派不声明计划工具，只读映射待实测 | §2.2、§5.4；`C.md` | C + E |
| `effort` | `session/set_config_option` 的 `thought_level`，主界面固定 low、medium、high、xhigh（`02-codex-agy.md:91`） | 按模型原生变体拼模型 ID，恢复或重试后强制重设（`02-codex-agy.md:91`） | 支持；档位以模型发现结果为准；CLI 帮助中的 none、max 是否可用待实测 | `02-codex-agy.md:91,182` | C |
| `quota` | `/usage` 通过临时令牌副本执行 `agy usage --json`（`02-codex-agy.md:94`） | 可查同账号在线 ACP 的本地语言服务，或起同账号短探针（`02-codex-agy.md:94,154-171`） | 支持；合并为运行位置内的账号额度服务，优先在线进程，去掉临时令牌副本；字段一致性待实测 | `02-codex-agy.md:94,168-171,185`；`plan.md:37` | C |
| `login` | ACP `--login`，支持手动授权码（`02-codex-agy.md:93`；`06-consumers.md:50`） | 共用账号服务和池环境（`02-codex-agy.md:93`） | 支持；登录在账号所属运行位置完成 | `02-codex-agy.md:93`；`06-consumers.md:50` | C |
| `subagents` | 主会话策略封禁 `invoke_subagent`、`define_subagent`、`manage_subagents`、`swarm` 等工具，无原生过程读取接线（`02-codex-agy.md:85`） | 委派靠任务封装和 hook 白名单，无原生子代理历史（`02-codex-agy.md:87`） | 不支持；不声明原生子代理过程可读 | `02-codex-agy.md:85,87` | C |
| `background` | 500 毫秒轮询的是宿主后台任务；原生 `schedule` 存在，但没有 ACP 后台状态契约（`02-codex-agy.md:99`） | `DelegateJobs` 管理任务状态和容量（`02-codex-agy.md:99`） | 待实测；先统一宿主任务，原生 `schedule` 的观察和停止另行验证 | `02-codex-agy.md:99,183` | C |

补充（Agy `unattended`）：engine-v2 已放开无人值守，不再因无法隐藏提问工具返回 `UNSUPPORTED`。有效策略由 `resources.tools.unattended` 与 `DriverStart.unattended` 归一并按 `only → unattended → locked → disable/disableCategories` 顺序应用；无人值守 Agent 白名单移除 `ask_question`，`initialize` 不声明 `elicitation`，委派本身默认 5 项白名单也不含 `ask_question`（§5.6；`C.md`）。

### 2.4 Pi

| 能力 | 主会话现状 | 委派现状 | 目标 | 依据（research 文件:行号） | 负责组 |
|---|---|---|---|---|---|
| `session` | 主 `PiEngine` 启动 RPC 长驻，保存原生 JSONL 路径，支持流式、中断、关闭、历史投影（`03-pi-codebuddy-dsh-kiro.md:26-32`） | `PiBackend` 每轮短进程，保存 `dlg_* → UUID/账号/cwd`，有独立事件转译和进程回收（`03-pi-codebuddy-dsh-kiro.md:26-32`） | 支持；以主会话 driver 为基础合并，同时兼容路径和 UUID 两种旧定位 | `03-pi-codebuddy-dsh-kiro.md:26-32,194-196` | D |
| `queue` | `EngineCore` 和 `QueueStore` 支持暂存、撤回和续投（`03-pi-codebuddy-dsh-kiro.md:33`） | `job.queue` 持久化任务队列（`03-pi-codebuddy-dsh-kiro.md:33`） | 支持；运行时统一队列和 `messageId` 幂等 | `03-pi-codebuddy-dsh-kiro.md:33` | D |
| `tools` | 启动 `--exclude-tools` 隐藏部分原生工具，桥按 `tools/list` 过滤并运行时 gate；重启前旧定义可能仍在模型侧；锁定多个内置工具（`03-pi-codebuddy-dsh-kiro.md:42-43`） | 固定参数组白名单，`readOnly` 仍保留写工具（`03-pi-codebuddy-dsh-kiro.md:43`） | 支持；资源变更在安全边界重载；验收模型工具定义；只读白名单必须真正移除写工具或返回 `UNSUPPORTED` | `03-pi-codebuddy-dsh-kiro.md:42-43,197` | E + D |
| `skills` | 两套都关闭 Pi 原生 Skill 发现；主会话从宿主内置、用户、项目、插件发现并三态控制；委派按名称注入正文并校验 MCP 依赖（`03-pi-codebuddy-dsh-kiro.md:44`） | 按名称注入宿主 Skill，三态由宿主负责（`03-pi-codebuddy-dsh-kiro.md:44`） | 支持；共用宿主发现、默认规则、点名授权和运行位置路径 | `03-pi-codebuddy-dsh-kiro.md:44,197` | E + D |
| `mcp` | 主会话加载 Pi 扩展，通过回环 WebSocket 使用 Cosyee `engineMcp`；外部 MCP 显式关闭，无切换入口（`03-pi-codebuddy-dsh-kiro.md:45-46`） | 委派不加载同一桥；MCP 同步跳过 Pi（`03-pi-codebuddy-dsh-kiro.md:45-46`） | 支持；命令和权限收口到 HostServices，外部 MCP 按会话配置，变更在空闲时重载 | `03-pi-codebuddy-dsh-kiro.md:45-46,197` | E + D |
| `system-prompt` | 启动生成追加提示文件，包含宿主拼装和三处 `CLAUDE.md`，继续时重启仍带；进程存活期间沿用启动配置（`03-pi-codebuddy-dsh-kiro.md:47`） | 每轮优先写最新提示，未传则复用旧提示文件（`03-pi-codebuddy-dsh-kiro.md:47`） | 支持；统一持久化提示版本，继续和重建从同一有效策略生成 | `03-pi-codebuddy-dsh-kiro.md:47` | E + D |
| `models` | 主会话用 `get_available_models`（`03-pi-codebuddy-dsh-kiro.md:48`） | 委派按账号探测、按 provider 筛选，有 TTL 和同账号请求去重（`03-pi-codebuddy-dsh-kiro.md:48`） | 支持；复用账号探针，保留 provider 与模型复合 ID、窗口和档位 | `03-pi-codebuddy-dsh-kiro.md:48` | D |
| `accounts` | `PI_CODING_AGENT_DIR` 指向账号目录，历史另放 `pi-sessions`（`03-pi-codebuddy-dsh-kiro.md:51`） | 共用账号管理，委派迁移复制原生 sessions 和可选提示文件（`03-pi-codebuddy-dsh-kiro.md:51,53`） | 支持；整份账号目录映射，主历史和账号目录一起保持稳定定位 | `03-pi-codebuddy-dsh-kiro.md:51,53` | D |
| `usage` | `message_end` 的 assistant usage 进入适配器；上下文优先 `get_session_stats.contextUsage`，缺失时可能呈 0（`03-pi-codebuddy-dsh-kiro.md:54-55`） | 委派还收压缩用量，上下文由状态和用量推导（`03-pi-codebuddy-dsh-kiro.md:54-55`） | 支持；统一请求 ID，区分模型调用、压缩和整轮；未知写 `null` | `03-pi-codebuddy-dsh-kiro.md:54-55` | D |
| `steer` | 主会话原生发 `steer`（`03-pi-codebuddy-dsh-kiro.md:34`） | 有进行中工具时先等或超时，然后取消当前 prompt 再发（`03-pi-codebuddy-dsh-kiro.md:34`） | 支持；底层统一 `steer`，按场景保留工具执行期间投递规则 | `03-pi-codebuddy-dsh-kiro.md:34` | D |
| `rewind` | 对齐宿主用户 UUID 与 Pi 分叉候选，替换原生分支并同步宿主历史，失败回滚（`03-pi-codebuddy-dsh-kiro.md:35`） | 无对外回退入口（`03-pi-codebuddy-dsh-kiro.md:35`） | 支持；复用主实现，处理原生文件、历史投影和排队一致性 | `03-pi-codebuddy-dsh-kiro.md:35` | D |
| `fork` | 原生分叉候选和 `fork`，另有文件克隆路径（`03-pi-codebuddy-dsh-kiro.md:36`） | 无对外分叉入口（`03-pi-codebuddy-dsh-kiro.md:36`） | 支持；返回新逻辑 ID 和定位，保留父子关系 | `03-pi-codebuddy-dsh-kiro.md:36` | D |
| `compact` | 支持 `compact(customInstructions)`、`/compact` 重点和扩展自动压缩（`03-pi-codebuddy-dsh-kiro.md:37`） | 委派为压缩另开短进程，等 `compaction_end` 并归集用量（`03-pi-codebuddy-dsh-kiro.md:37`） | 支持；共用空闲检查、重点、完成事件和压缩用量 | `03-pi-codebuddy-dsh-kiro.md:37` | D |
| `images` | 识别 `@"文件"` 并读成 base64 附件（`03-pi-codebuddy-dsh-kiro.md:38`） | `prompt` 只传文字（`03-pi-codebuddy-dsh-kiro.md:38`） | 支持；以主会话能力合并，宿主解析附件并校验大小、类型和路径 | `03-pi-codebuddy-dsh-kiro.md:38` | D |
| `ask` | 扩展 UI 请求会被取消；主会话另有 Cosyee `AskUserQuestion` 卡片（`03-pi-codebuddy-dsh-kiro.md:39`） | 委派无宿主提问桥（`03-pi-codebuddy-dsh-kiro.md:39`） | 支持经 Cosyee 提问工具；原生 UI 请求类型全量待实测 | `03-pi-codebuddy-dsh-kiro.md:39,299` | D + E |
| `plan` | 宿主 Cosyee 计划工具、卡片和 gate，支持批准或继续修改（`03-pi-codebuddy-dsh-kiro.md:41`） | 委派使用角色提示（`03-pi-codebuddy-dsh-kiro.md:41`） | 支持；保留宿主计划状态，按会话用途决定是否暴露入口 | `03-pi-codebuddy-dsh-kiro.md:41` | D + E |
| `effort` | 主会话用 `set_thinking_level`（`03-pi-codebuddy-dsh-kiro.md:49`） | 委派按模型档位拟合，启动时选择并从 `get_state` 读实际值（`03-pi-codebuddy-dsh-kiro.md:49`） | 支持；共用档位拟合，回报实际值 | `03-pi-codebuddy-dsh-kiro.md:49` | D |
| `quota` | Pi 账号额度返回 `null`，没有统一额度接口证据（`03-pi-codebuddy-dsh-kiro.md:52`） | 一致（`03-pi-codebuddy-dsh-kiro.md:52`） | 不支持；不声明额度能力，接口返回未知或空 | `03-pi-codebuddy-dsh-kiro.md:52` | D |
| `login` | Pi 使用账号目录登录（`03-pi-codebuddy-dsh-kiro.md:51`；`06-consumers.md:52`） | 共用账号管理（`03-pi-codebuddy-dsh-kiro.md:51`） | 支持；登录和账号目录在同一账号运行位置 | `03-pi-codebuddy-dsh-kiro.md:51`；`06-consumers.md:52` | D |
| `subagents` | 仅见宿主委派任务统计，没有原生子代理过程读取（`03-pi-codebuddy-dsh-kiro.md:57`） | 委派本身由任务系统运行，非原生子代理历史（`03-pi-codebuddy-dsh-kiro.md:57`） | 不支持；不声明原生子代理过程可读 | `03-pi-codebuddy-dsh-kiro.md:57` | D |
| `background` | 主桥轮询的是 Cosyee 委派任务；未见 Pi 原生后台任务生命周期对外接线（`03-pi-codebuddy-dsh-kiro.md:57`） | 宿主任务状态存在（`03-pi-codebuddy-dsh-kiro.md:57`） | 不支持；暂不声明原生后台任务，宿主委派另计 | `03-pi-codebuddy-dsh-kiro.md:57` | D |

### 2.5 CodeBuddy

CodeBuddy 目前只有委派 ACP 路径，没有主会话实现（`03-pi-codebuddy-dsh-kiro.md:12,59-73,77-110`）。下表主会话列注明“无”。

| 能力 | 主会话现状 | 委派现状 | 目标 | 依据（research 文件:行号） | 负责组 |
|---|---|---|---|---|---|
| `session` | 无 | ACP `session/new` 和 `session/load`；一进程一 prompt；流式事件；取消后等 3 秒收尾；有关闭和历史记录；加载回放语义待核（`03-pi-codebuddy-dsh-kiro.md:65-73,79-85`） | 支持；拆出 `open/load/send/close`，补可恢复事件流和统一历史 | `03-pi-codebuddy-dsh-kiro.md:65-85,205` | D |
| `queue` | 无 | `job.queue` 持久化，立即发送等待工具结束或超时后取消续发（`03-pi-codebuddy-dsh-kiro.md:69,86`） | 支持；运行时统一队列和持久化 | `03-pi-codebuddy-dsh-kiro.md:69,86` | D |
| `tools` | 无 | 写入账号共享 `.codebuddy/settings.json` 的 `permissions.deny`；旧 `--disallowedTools` 实测无效；写失败仍启动；有固定禁用目录但无完整有效工具列表（`03-pi-codebuddy-dsh-kiro.md:95-96`） | 支持；改为按会话隔离配置，验证 `--tools` 和模型侧隐藏；写配置失败必须报错，不能静默继续 | `03-pi-codebuddy-dsh-kiro.md:95-96,207`；`contract-notes.md:101` | E + D |
| `skills` | 无 | deny `Skill` 并按名称注入宿主正文；原生用户、项目、插件索引是否全关未证（`03-pi-codebuddy-dsh-kiro.md:97`） | 支持；宿主实现三态，先证明原生发现已关闭或模型不可见 | `03-pi-codebuddy-dsh-kiro.md:97,301` | E + D |
| `mcp` | 无 | ACP 新建和恢复传外部 MCP，来源为父会话配置和项目 `.mcp.json`；Cosyee 桥未接；帮助有 `--mcp-config` 和 `--strict-mcp-config`，热增删未知（`03-pi-codebuddy-dsh-kiro.md:72,98-99`） | 支持；按角色挂宿主桥，外部 MCP 走资源配置和重载验证 | `03-pi-codebuddy-dsh-kiro.md:72,98-99,206` | E + D |
| `system-prompt` | 无 | 首条用户文本前缀模拟；项目记录 ACP `systemPrompt/_meta` 被忽略，继续靠旧历史（`03-pi-codebuddy-dsh-kiro.md:100`） | 支持；必须找到启动级追加或可验证的会话提示机制；做不到时明确标记限制，不得假装续接仍有效 | `03-pi-codebuddy-dsh-kiro.md:100,303` | E + D |
| `models` | 无 | 按账号探测模型和档位；续接主动再设一次模型；`session/set_model` 有续接兜底（`03-pi-codebuddy-dsh-kiro.md:81,101,103`） | 支持；保留续接后重设模型，暴露完整 `configure` 并回报实际值 | `03-pi-codebuddy-dsh-kiro.md:81,101-103`；`contract-notes.md:101` | D |
| `accounts` | 无 | 独立假 home、平台凭据目录、`.codebuddy` 配置；登录走 ACP `authenticate`（`03-pi-codebuddy-dsh-kiro.md:104`） | 支持；跨系统映射同一账号目录，每会话运行配置隔离 | `03-pi-codebuddy-dsh-kiro.md:104` | D |
| `usage` | 无 | 按调用解析输入、输出、缓存、推理和 credits；合并只带 cost 的后续帧，有 hydrate race 防护（`03-pi-codebuddy-dsh-kiro.md:107`） | 支持；保留成本帧合并和竞态防护，按调用去重 | `03-pi-codebuddy-dsh-kiro.md:107` | D |
| `steer` | 无 | 立即发送走取消后续发；原生 ACP steer 未证（`03-pi-codebuddy-dsh-kiro.md:87`） | 待实测；不声明原生插话，暂按取消续发并如实报告 | `03-pi-codebuddy-dsh-kiro.md:87,302` | D |
| `rewind` | 无 | 当前 flavor 无入口，ACP 是否支持未知（`03-pi-codebuddy-dsh-kiro.md:88`） | 待实测；未证前不声明 | `03-pi-codebuddy-dsh-kiro.md:88,302` | D |
| `fork` | 无 | 无入口；帮助有 `--fork-session` 随 resume/continue，ACP 未知（`03-pi-codebuddy-dsh-kiro.md:89`） | 待实测；验证新 ID、历史复制和资源策略继承后再声明 | `03-pi-codebuddy-dsh-kiro.md:89,302` | D |
| `compact` | 无 | `/compact`，通过压缩标记或上下文回落判断（`03-pi-codebuddy-dsh-kiro.md:90`） | 支持；单独标记压缩轮并验证成功和用量 | `03-pi-codebuddy-dsh-kiro.md:90` | D |
| `images` | 无 | 普通委派只传文本；ACP 握手有 `promptCapabilities.image` 但目标和模型能力待确认（`03-pi-codebuddy-dsh-kiro.md:71,91`） | 待实测；按握手和模型能力开放 | `03-pi-codebuddy-dsh-kiro.md:71,91,302` | D |
| `ask` | 无 | CLI 有 `AskUserQuestion` 但委派 deny；未接反向请求返回 `-32601`，无用户卡片；ACP 请求种类和应答 schema 未证（`03-pi-codebuddy-dsh-kiro.md:92`） | 待实测；先抓实际报文；拿不到就隐藏原生提问工具，改接 Cosyee 提问工具 | `03-pi-codebuddy-dsh-kiro.md:92,300`；`contract-notes.md:104` | D + E |
| `plan` | 无 | 计划工具被 deny，旧会话也设回 `fullAccess`；原生 ACP 计划审批未知（`03-pi-codebuddy-dsh-kiro.md:94`） | 待实测；原生不支持时改用 Cosyee 计划工具并验证模型可见性 | `03-pi-codebuddy-dsh-kiro.md:94,300` | D + E |
| `effort` | 无 | `thought_level`，按模型 `effortOptions` 匹配，失败告警（`03-pi-codebuddy-dsh-kiro.md:102`） | 支持；返回实际值，缺档时报告可用选项 | `03-pi-codebuddy-dsh-kiro.md:102` | D |
| `quota` | 无 | 宿主查询账号 credits/checkin，另有 transcript 观测的额度状态（`03-pi-codebuddy-dsh-kiro.md:105`） | 支持；按实际账号和出口查询，标注来源和时间 | `03-pi-codebuddy-dsh-kiro.md:105`；`06-consumers.md:53,169` | D |
| `login` | 无 | 登录走 ACP `authenticate`，有独立账号目录（`03-pi-codebuddy-dsh-kiro.md:104`；`06-consumers.md:53`） | 支持；登录在账号所属运行位置完成 | `03-pi-codebuddy-dsh-kiro.md:104`；`06-consumers.md:53` | D |
| `subagents` | 无 | Agent/Team 工具在委派被 deny；无原生子代理历史接线（`03-pi-codebuddy-dsh-kiro.md:96,110`） | 不支持；不声明原生子代理过程可读 | `03-pi-codebuddy-dsh-kiro.md:96` | D |
| `background` | 无 | 任务和定时工具被委派隐藏；CLI 有后台相关参数，但 ACP 生命周期未知（`03-pi-codebuddy-dsh-kiro.md:110`） | 待实测；先报告宿主任务，验证 CLI 原生任务后再声明 | `03-pi-codebuddy-dsh-kiro.md:110,302` | D |

### 2.6 dsh（DeepSeek Harness）

dsh 目前只有委派 ACP 路径，没有主会话实现（`03-pi-codebuddy-dsh-kiro.md:12,112-147`）。下表主会话列注明“无”。

| 能力 | 主会话现状 | 委派现状 | 目标 | 依据（research 文件:行号） | 负责组 |
|---|---|---|---|---|---|
| `session` | 无 | ACP `--profile acp --patch`，一进程一 prompt；`session/new` 和 `session/resume`；流式事件；取消；关闭释放 writer；历史读原生 JSONL/zstd 和记录（`03-pi-codebuddy-dsh-kiro.md:116-122`） | 支持；拆出会话生命周期，保留启动补丁、原生 resume 和写租约 | `03-pi-codebuddy-dsh-kiro.md:116-122,205-208` | D |
| `queue` | 无 | `job.queue` 持久化，立即发送等待工具后取消续发（`03-pi-codebuddy-dsh-kiro.md:69,123`） | 支持；运行时统一队列 | `03-pi-codebuddy-dsh-kiro.md:69,123` | D |
| `tools` | 无 | 启动补丁按插件禁用问答、计划、Skill、下级代理等；纯文本配置可禁 shell、fs、web、jobs；未见有效工具列表，同插件逐工具粒度未知（`03-pi-codebuddy-dsh-kiro.md:132-133`） | 支持；建立插件和工具/类别映射，以模型工具表验收；做不到的隐藏边界返回 `UNSUPPORTED` | `03-pi-codebuddy-dsh-kiro.md:132-133,301` | E + D |
| `skills` | 无 | 禁 `skill/skill-filesystem/tool-skill` 插件，并从宿主按名称注入 Skill 正文（`03-pi-codebuddy-dsh-kiro.md:134`） | 支持；保留原生入口关闭，以统一目录实现三态 | `03-pi-codebuddy-dsh-kiro.md:134` | E + D |
| `mcp` | 无 | 外部 MCP 随新建和 resume 传递；Cosyee 桥未接；各传输、resume 应用和热移除待核（`03-pi-codebuddy-dsh-kiro.md:72,135-136`） | 支持；统一桥和资源配置，变更后核对工具定义，必要时重建进程 | `03-pi-codebuddy-dsh-kiro.md:72,135-136` | E + D |
| `system-prompt` | 无 | 仅新会话首条消息拼接，旧会话依赖历史；原生持久追加未知（`03-pi-codebuddy-dsh-kiro.md:137`） | 支持；寻找 session 或 profile 级配置，验证 resume 时有效且可更新 | `03-pi-codebuddy-dsh-kiro.md:137,303` | E + D |
| `models` | 无 | 从 `configOptions` 提取模型和当前值，区分账号路由；`set_config_option model` 目前只在新建会话应用（`03-pi-codebuddy-dsh-kiro.md:138,140`） | 支持；补已加载会话配置和 resume 后核对，返回实际值 | `03-pi-codebuddy-dsh-kiro.md:138,140` | D |
| `accounts` | 无 | `DSH_HOME` 指向账号目录，支持开放平台、API Key、自定义 Base URL，保留凭据、profile、session 和宿主元数据（`03-pi-codebuddy-dsh-kiro.md:141`） | 支持；整份账号目录映射，登录前确定账号和出口 | `03-pi-codebuddy-dsh-kiro.md:141`；`06-consumers.md:55` | D |
| `usage` | 无 | 实时 `usage_update` 先给估算，结束从原生 JSONL/zstd 读精确点并按稳定 ID 覆盖（`03-pi-codebuddy-dsh-kiro.md:144`） | 支持；账本接受同 ID 覆盖，区分估算和精确 | `03-pi-codebuddy-dsh-kiro.md:144`；`contract-notes.md:102` | D |
| `steer` | 无 | 等待工具后取消并续发；原生 ACP 插话未知（`03-pi-codebuddy-dsh-kiro.md:124`） | 待实测；保留取消续发语义，不声明原生插话 | `03-pi-codebuddy-dsh-kiro.md:124,302` | D |
| `rewind` | 无 | flavor 未接，ACP 未知（`03-pi-codebuddy-dsh-kiro.md:125`） | 待实测；未证前不声明 | `03-pi-codebuddy-dsh-kiro.md:125,302` | D |
| `fork` | 无 | 委派关闭原生 subagent fork 类插件，无会话分叉入口，完整会话 fork 未证（`03-pi-codebuddy-dsh-kiro.md:126`） | 待实测；验证原生 ID 和历史边界后再声明 | `03-pi-codebuddy-dsh-kiro.md:126,302` | D |
| `compact` | 无 | 临时 patch 降压缩阈值，原会话 close，另开进程 resume，发 `ok` 触发并检查标记和窗口回落，收用量（`03-pi-codebuddy-dsh-kiro.md:127`） | 支持；显式声明兼容实现的可见性和计费语义，串行化并清理临时配置 | `03-pi-codebuddy-dsh-kiro.md:127,208`；`contract-notes.md:102` | D |
| `images` | 无 | ACP 握手有图片能力字段，普通委派只传文本；目标版本和模型待确认（`03-pi-codebuddy-dsh-kiro.md:71,128`） | 待实测；按握手和模型声明开放 | `03-pi-codebuddy-dsh-kiro.md:71,128,302` | D |
| `ask` | 无 | `user-questions` 插件被关，代码说明原生交互会等待终端；没有用户回答 handler（`03-pi-codebuddy-dsh-kiro.md:129`） | 待实测；验证打开插件后的 ACP 请求，拿不到就隐藏原生提问工具，改接 Cosyee 提问工具 | `03-pi-codebuddy-dsh-kiro.md:129,300`；`contract-notes.md:104` | D + E |
| `plan` | 无 | 禁 `plan-mode`、goal 等交互插件；原生插件有，但 ACP 答复和切换未知（`03-pi-codebuddy-dsh-kiro.md:131`） | 待实测；不可验证时改用 Cosyee 计划工具 | `03-pi-codebuddy-dsh-kiro.md:131,300` | D + E |
| `effort` | 无 | 新会话配 `reasoning_effort`，按选项拟合，失败保持当前（`03-pi-codebuddy-dsh-kiro.md:139`） | 支持；接在线 `configure` 并读取确认值 | `03-pi-codebuddy-dsh-kiro.md:139` | D |
| `quota` | 无 | 开放平台 profile 和 summary，官方 API Key 查 `/user/balance`，自定义 Base URL 没有通用查询（`03-pi-codebuddy-dsh-kiro.md:142`） | 支持；通过 `placement.fetch` 接实际账号；自定义中转额度记为未知 | `03-pi-codebuddy-dsh-kiro.md:142`；`06-consumers.md:55,167` | D |
| `login` | 无 | 开放平台 OAuth、API Key、自定义 Base URL；宿主查询登录状态（`03-pi-codebuddy-dsh-kiro.md:141`；`06-consumers.md:55,268`） | 支持；登录前确定账号和运行位置，所有请求按该账号出口 | `03-pi-codebuddy-dsh-kiro.md:141`；`06-consumers.md:55,268` | D |
| `subagents` | 无 | subagent 和工作流插件在委派被禁，无原生子代理过程读取（`03-pi-codebuddy-dsh-kiro.md:126,147`） | 不支持；不声明原生子代理过程可读 | `03-pi-codebuddy-dsh-kiro.md:126,147` | D |
| `background` | 无 | 有 jobs 插件痕迹，ACP 可观测生命周期未知；委派禁用子代理和工作流（`03-pi-codebuddy-dsh-kiro.md:147`） | 待实测；先接宿主任务事件，核对关闭时残余子进程 | `03-pi-codebuddy-dsh-kiro.md:147,302` | D |

### 2.7 Kiro CLI

Kiro CLI 目前只有委派 ACP 路径，没有主会话实现（`03-pi-codebuddy-dsh-kiro.md:12,149-184`）。下表主会话列注明“无”。

| 能力 | 主会话现状 | 委派现状 | 目标 | 依据（research 文件:行号） | 负责组 |
|---|---|---|---|---|---|
| `session` | 无 | ACP `kiro-cli acp --agent-engine v3 --auth-method client`，每轮一个进程槽位；`session/load` 后回 `vibe`，需切回 Cosyee agent 再恢复模型；中断必须发通知；关闭保守一进程一 prompt；历史含 load 回放（`03-pi-codebuddy-dsh-kiro.md:153-159`） | 支持；就绪顺序固定为加载、切回 agent、设模型、确认资源；逻辑关闭和池回收分开 | `03-pi-codebuddy-dsh-kiro.md:153-159,209` | D |
| `queue` | 无 | `job.queue` 持久化，立即发送等待工具后取消续发（`03-pi-codebuddy-dsh-kiro.md:69,160`） | 支持；运行时统一队列 | `03-pi-codebuddy-dsh-kiro.md:69,160` | D |
| `tools` | 无 | 自定义 agent 用 `tools:'*'` 配 `excludedTools`，排除子代理、委派、工作流等；load 后必须恢复自定义 mode；未见按会话获取模型实际工具定义的接口（`03-pi-codebuddy-dsh-kiro.md:169-170`） | 支持；验证星号、通配过滤、静态内置和动态 MCP 合并规则；强制策略恢复失败必须报错 | `03-pi-codebuddy-dsh-kiro.md:169-170,209` | E + D |
| `skills` | 无 | A8 可从宿主注入 Skill 正文；自定义 agent 未配置专门的原生发现关闭入口；原生发现、全关和三态未知（`03-pi-codebuddy-dsh-kiro.md:171`） | 支持；先证明可以关闭额外发现，再接统一三态 | `03-pi-codebuddy-dsh-kiro.md:171,301` | E + D |
| `mcp` | 无 | A8 可传外部 MCP；Cosyee 编排桥未装入该会话；已加载池会话不更新 MCP 参数，重载需复位 mode、模型和隐私配置（`03-pi-codebuddy-dsh-kiro.md:72,172-173`） | 支持；资源变更后重载并验证模型侧工具移除，复位序列完整 | `03-pi-codebuddy-dsh-kiro.md:72,172-173` | E + D |
| `system-prompt` | 无 | `customAgents.prompt` 加按 SID 保存的提示旁档；load 使用最新值或保存值；池命中不重新应用 `_meta`（`03-pi-codebuddy-dsh-kiro.md:174`） | 支持；提示或资源版本变化使池项失效，加载完成确认有效 mode | `03-pi-codebuddy-dsh-kiro.md:174,303` | E + D |
| `models` | 无 | 读取 `configOptions.model` 和 credits 倍率；agent 需带 `model:'auto'` 才有相关选项；新建和 load 后设置模型（`03-pi-codebuddy-dsh-kiro.md:175,177`） | 支持；空闲会话公开配置并确认实际值，先恢复 agent mode | `03-pi-codebuddy-dsh-kiro.md:175,177` | D |
| `accounts` | 无 | `C/kirocli/<id>` 保存 CLI 会话和 SQLite；认证共享 kiro.rs，按 Cosyee 账号映射 credentialId；支持 client auth 和 API Key（`03-pi-codebuddy-dsh-kiro.md:178`） | 支持；CLI 状态目录和共享认证分开挂载，认证走同账号桥 | `03-pi-codebuddy-dsh-kiro.md:178` | D |
| `usage` | 无 | `turn_completion.promptTurnSummaries` 累加 credits，按 turn 和 execution ID 记点；token 分项写 0，源事件没有 token 分项；上下文用 `context_usage.usagePercentage`，可能按默认 100 万窗口估算（`03-pi-codebuddy-dsh-kiro.md:181-182`） | 支持；用量以 credits 为单位，token 缺失写 `null`；上下文标明百分比、估算窗口和来源 | `03-pi-codebuddy-dsh-kiro.md:181-182`；`contract-notes.md:103` | D |
| `steer` | 无 | 立即发送取消后续发；原生 ACP steer 未证（`03-pi-codebuddy-dsh-kiro.md:161`） | 待实测；暂按取消续发并如实声明 | `03-pi-codebuddy-dsh-kiro.md:161,302` | D |
| `rewind` | 无 | 当前 flavor 未接，原生未知（`03-pi-codebuddy-dsh-kiro.md:162`） | 待实测；未证前不声明 | `03-pi-codebuddy-dsh-kiro.md:162,302` | D |
| `fork` | 无 | 当前 flavor 未接，原生未知（`03-pi-codebuddy-dsh-kiro.md:163`） | 待实测；验证原生 ID 和存储复制接口后再声明 | `03-pi-codebuddy-dsh-kiro.md:163,302` | D |
| `compact` | 无 | 使用厂商扩展 RPC `_kiro/session/compact`，可带 instructions，等待 summarization 和 usage；自动阈值配置最高 80%（`03-pi-codebuddy-dsh-kiro.md:164`） | 支持；区分 RPC 受理、压缩完成和占用确认 | `03-pi-codebuddy-dsh-kiro.md:164` | D |
| `images` | 无 | ACP 图片能力待目标版本和模型确认（`03-pi-codebuddy-dsh-kiro.md:71,165`） | 待实测；按握手和模型能力开放 | `03-pi-codebuddy-dsh-kiro.md:71,165,302` | D |
| `ask` | 无 | 额外处理 `_kiro/auth/getAccessToken` 并自动答认证；没有用户提问 adapter；用户提问请求种类和应答未知（`03-pi-codebuddy-dsh-kiro.md:166`） | 待实测；认证请求内部处理；拿不到原生问答报文就隐藏原生提问工具，改接 Cosyee 提问工具 | `03-pi-codebuddy-dsh-kiro.md:166,300`；`contract-notes.md:104` | D + E |
| `plan` | 无 | 自定义 mode 服务于委派，续接复位该 mode；`mode` selector 存在，等价计划审批未知（`03-pi-codebuddy-dsh-kiro.md:168`） | 待实测；原生审批未接时统一用 Cosyee 计划工具并验证模型暴露 | `03-pi-codebuddy-dsh-kiro.md:168,300` | D + E |
| `effort` | 无 | 返回 `efforts:[]`、`effort:null`；当前接入版本没有思考强度选项（`03-pi-codebuddy-dsh-kiro.md:176`） | 不支持；模型能力声明空数组，不显示入口 | `03-pi-codebuddy-dsh-kiro.md:176`；`contract-notes.md:103` | D |
| `quota` | 无 | 宿主向 kiro.rs `/credentials/<id>/balance` 查询实际凭据额度（`03-pi-codebuddy-dsh-kiro.md:179`） | 支持；按真实 Kiro 账号查询，出口绑定到服务最终使用的凭据；依赖按 Namespace 的 kiro.rs 实例 | `03-pi-codebuddy-dsh-kiro.md:179`；`11-kiro-rs.md:56-66` | D |
| `login` | 无 | Kiro CLI 使用 client auth 和 API Key，共享 kiro.rs 认证，账号映射 credentialId（`03-pi-codebuddy-dsh-kiro.md:178`；`06-consumers.md:56,274-278`） | 支持；CLI 状态目录与共享认证分开，登录和刷新走同一账号出口 | `03-pi-codebuddy-dsh-kiro.md:178`；`06-consumers.md:56,274-278` | D |
| `subagents` | 无 | `invoke_sub_agent`、`delegate`、`run_workflow`、`subagent_*` 被排除，未见原生过程读取（`03-pi-codebuddy-dsh-kiro.md:170,184`） | 不支持；不声明原生子代理过程可读 | `03-pi-codebuddy-dsh-kiro.md:170,184` | D |
| `background` | 无 | 委派隐藏原生工作流和 subagent 工具；原生任务独立观察和关闭未知（`03-pi-codebuddy-dsh-kiro.md:184`） | 待实测；先接宿主任务状态，再验证 CLI 后台生命周期 | `03-pi-codebuddy-dsh-kiro.md:184,302` | D |

## 3. 每种引擎合并时必须保留的行为与已知缺口

| 引擎 | 合并时必须保留的行为 | 已知缺口 / 证据缺口 |
|---|---|---|
| Claude（B） | 以主会话 `Runner` 为基准，保留四种投递、后台任务续轮、空闲回收、热改工具和 Skill、压缩前后提醒、交接；保留原生 `AskUserQuestion` 和计划审批；保留 SDK MCP 桥和 hook 上下文注入（`contract-notes.md:54-56`；`01-claude.md:2,17-28,36-46,212-221`） | CLI 版本对 `cancel_async_message`、`interrupt.send_now`、`rewind_conversation`、Ultracode、MCP 和 `skillOverrides` 的实机支持未验证；工具从真实模型请求移除的精确时点未实测；Skill 的 CLI 规则矩阵、外部 MCP 完整发现和开关待实测；无类别禁用、每会话 Skill 覆盖、任意 `systemPrompt`、通用 MCP 增删、原生后台任务停止（`01-claude.md:268-275`）；委派侧交互行为未在 01 展开（`06-consumers.md:23,89-90`） |
| Codex（C） | 复用 `CodexProc` / `CodexPool`；保留主会话提问、计划审批、工具可见性、插话、回退、按轮分叉、压缩重点；保留委派多线程复用、文本专用池、超时排空、换号和用量基线；保留每进程 4 线程、3 进程、文本池隔离、探针、忙线程拒绝和故障后一次恢复（`contract-notes.md:57`；`02-codex-agy.md:16,105-107`） | 原生工具完整隐藏和模型强启 `multi_agent_v2` 的删除未证实；外部 MCP 热增删未知；活跃轮模型、强度和权限约束未实测；回退只证明会话历史，不证明工作区文件回滚；委派恢复会话不重传系统提示；原生 Skill 和三态映射未确认；原生后台任务未接（`02-codex-agy.md:47,50-51,53-54,179-183`） |
| Agy（C） | 复用 `AcpProc` / `AcpPool`；保留主会话 ACP elicitation、专用 hook、并发 prompt 插话和模式同步；保留委派模型档位映射、白名单、同 ID 重试和单任务进程隔离；保留 12 进程、每进程 1 个活跃任务、load 回放过滤、M437 重设和过期回收（`contract-notes.md:58`；`02-codex-agy.md:17,108-109`）。**engine-v2 已落地**：自定义 Agent 显式工具白名单（主 9/委派 5/无人值守去 `ask_question`）、策略哈希 Agent 文件只增不删、恢复策略不一致走摘要迁移、手动压缩宿主摘要+换会话、自动压缩观测、`--log-file` 回退/unknown component 检测、外部 MCP 整服裁剪规则、elicitation 5.10 节映射（`C.md`；`agy-acp-evidence.md` §2.1-2.8、§5.3-5.10） | 真实模型请求因账号 429 未验（hook 真实模型触发、默认会话 `/compact`、真实自动压缩请求后 usage 回落）；自定义 Agent 无 `/compact`；外部 MCP 不支持按名裁剪/stdio 枚举；恢复时 `--agent` 被忽略且改删 Agent 文件不影响旧会话，因此旧会话必须迁移（无历史时只发警告建空会话）；思考强度 `none/max`、进行中模型切换边界、分叉历史点、委派只读映射、原生后台/子代理、Windows hook 引号/VM Node 路径、真实跨账号迁移和额度字段一致性待验；自动压缩观测为 `usage_update.used` 回落 ≥50% 启发式，可能误判（`C.md`；`agy-acp-evidence.md` §2.5-2.8、§5.7-5.8） |
| Pi（D） | 以主会话 driver 为实现基础；保留委派的原生会话两种定位、工具白名单、账号模型探测、provider 筛选、档位拟合、短进程回收、按轮更新提示和压缩用量；保留主会话事件、历史、卡片、计划、图片、原生 steer、回退、分叉、启动工具快照和延迟发现（`03-pi-codebuddy-dsh-kiro.md:12,194-199`） | 外部 MCP 和扩展 UI 请求全量未确认；MCP RPC 热增删未知；原生标题和完整历史接口未知；主进程存活期间提示更新需重启；委派图片只传文字；`readOnly` 未强制执行，仍保留写工具；未发现 Pi 原生额度接口和原生后台任务生命周期对外接线（`03-pi-codebuddy-dsh-kiro.md:38,43,46-47,52,57,299-302`） |
| CodeBuddy（D） | 保留 ACP 传输和池；保留一进程一 prompt、取消后等 3 秒收尾、取消后可 close/load 重试、续接后显式再设模型、账号设置准备、MCP 同步和宿主 Skill 注入（`03-pi-codebuddy-dsh-kiro.md:207`；`contract-notes.md:101`） | 原生提问报文没有实录；ACP 问答和计划应答 schema 未知；工具禁用写在账号共享设置文件，必须改成按会话；旧 `--disallowedTools` 无效，`--tools` 和哪些原生项永远无法隐藏未知；原生 Skill 发现关闭未证；系统提示在 ACP 中被忽略；load 回放、图片、MCP 热增删、后台任务未知；取消和续接已有竞态记录（`03-pi-codebuddy-dsh-kiro.md:80-103,207,300-303`；`contract-notes.md:101,104`） |
| dsh（D） | 保留 ACP 启动补丁、按账号目录、`session/resume`、资源策略按启动补丁生效、压缩前后 writer 管理、用量迟到修正、原生 JSONL/zstd 读取和迁移逻辑（`03-pi-codebuddy-dsh-kiro.md:208`；`contract-notes.md:102`） | 压缩要关闭原会话、另开进程 resume，释放原进程 writer；资源策略是启动 patch，可能无法逐会话热改；实时用量是估算，结束才读精确值并覆盖；插件级禁用与同插件逐工具粒度未证；原生提问插件被关且 ACP 请求/应答未实录；计划插件在委派被禁；系统提示仅在首条拼接，resume 更新未知；旧会话切换模型持久性未知；dsh 当前版本要求 Node `^24.22.3 || >=26.13.1`，本机 24.19.0 暂不可用（`03-pi-codebuddy-dsh-kiro.md:119,121,127-140,208,300-303`；`contract-notes.md:102,110`） |
| Kiro CLI（D） | 保留 ACP 传输和池；保留加载顺序：load、切回 Cosyee agent mode、设模型、确认资源和隐私；保留取消必须发通知、`_kiro/session/compact`、`customAgents.prompt` 旁档、认证 `_kiro/auth/getAccessToken`、关闭 CLI 自带 title LLM、credits 计量和 load 回放旧用量隔离（`03-pi-codebuddy-dsh-kiro.md:209`；`contract-notes.md:103`） | 原生提问报文没有实录，只有认证请求有 adapter；没有思考强度，`efforts:[]`；`excludedTools` 对全部内置工具的模型可见性未知，load 后必须恢复 mode；原生 Skill 发现关闭未知；提示在池命中时不重新应用 `_meta`；历史 load 回放中的旧 `turn_completion` 不能计入新轮；上下文占用是百分比或估算窗口；MCP 已加载池不更新；原生 plan、steer、rewind、fork、图片和后台生命周期未证（`03-pi-codebuddy-dsh-kiro.md:155-184,209,300-303`；`contract-notes.md:103-104`）。`03` 早期把 kiro.rs `proxyUrl` 记为未知，`11-kiro-rs.md:12-13,39-46,56-66` 对 v0.9.11 补充确认了字段、协议支持和无直连重试分支；但仍推荐每 Namespace 一实例，并要求每账号组恰好一条凭据、关闭自动轮换和直连回退，不能只依赖单字段 |

## 4. Skill 三种模式、MCP 注入与系统提示词注入

### 4.1 Skill 三种模式在各引擎的落法

统一目标：宿主负责发现和解析三态，适配器负责让模型实际看见或看不见，并让用户点名真正加载。`on` 出现在模型可见清单并可自行使用；`user-invocable-only` 不进默认模型清单，只有用户点名才加载；`off` 既不进清单也不因点名加载。默认规则保持：内置 Skill 默认 `on`，部分内置和新发现外部 Skill 默认手动（`docs/engine-v2/plan.md:69-77`；`docs/engine-v2/research/01-claude.md:241`）。

| 引擎 | 现在的发现与三态落法 | 目标落法 | 依据 |
|---|---|---|---|
| Claude | 启动用 `--settings.skillOverrides` 下发完整映射，Cosyee 生成插件由 `--plugin-dir` 加载；项目 `<cwd>/.claude/skills` 优先于账号 `skills`；插件读安装清单；句首 `/name` 交 CLI，句中手动项由宿主读正文附 `<skill-content>`；全局 `skillOverrides`，未见每会话持久覆盖；`off` 和插件别名在 CLI 侧的真实行为待验（`01-claude.md:22-23,240-246`） | 保留宿主发现和完整映射；增加 `ResourcePolicy.skills` 每会话覆盖；冷启动、热推和 init 后补推统一版本；以模型实际 Skill 清单和点名加载验收 | `01-claude.md:236-246,270,275` |
| Codex | 宿主发现 Cosyee、用户和项目 `.claude/skills` 及安装插件；`on` 进提示并通过桥加载，手动按点名展开，`off` 从宿主路径移除；委派按请求、代理配置和自动规则注入并过滤 `off`；原生 Skill 与三态一一对应未确认；委派默认关闭部分原生和内置 Skill 指令（`02-codex-agy.md:48`） | 主会话和委派共用宿主发现、默认规则和模式解析；原生 Skill 可见性单独验收，必要时关闭原生发现只走宿主注入 | `02-codex-agy.md:48,180` |
| Agy | 宿主发现和三态；`on` 进提示和桥，手动点名展开，`off` 不通过宿主路径加载；委派按显式、代理配置或自动挑选注入并拒绝 `off`；Agy 原生 Skill 三态未确认，CLI `--disable-slash-commands` 帮助只说明 print 模式（`02-codex-agy.md:86`） | 共用宿主三态；原生 Skill 可见性单列测试；不能证明原生关闭时，至少确保宿主路径按策略加载并记录模型实际可见性 | `02-codex-agy.md:86,180` |
| Pi | 两套入口都关闭 Pi 原生 Skill 发现（`--no-skills`）；主会话从内置、用户、项目和插件发现，`on` 进模型目录，手动按点名加载正文，`off` 排除；委派按名称注入正文并校验 MCP 依赖（`03-pi-codebuddy-dsh-kiro.md:44`） | 保留原生发现关闭，统一宿主目录和点名授权；合并后主会话和委派使用同一 `ResourcePolicy.skills` | `03-pi-codebuddy-dsh-kiro.md:44,197` |
| CodeBuddy | deny `Skill`，另有 A8 从宿主按名称注入正文；原生用户、项目、插件索引是否全部关闭未证（`03-pi-codebuddy-dsh-kiro.md:97`） | 先验证原生发现入口全部关闭；再以宿主目录实现 `on/手动/off`，模型请求中验证可见性 | `03-pi-codebuddy-dsh-kiro.md:97,301` |
| dsh | 禁用 `skill`、`skill-filesystem`、`tool-skill` 插件；另有 A8 从宿主按名称注入正文（`03-pi-codebuddy-dsh-kiro.md:134`） | 保留原生插件关闭，以统一目录和授权实现三态；验收原生 Skill 不绕过策略 | `03-pi-codebuddy-dsh-kiro.md:134` |
| Kiro CLI | A8 可从宿主注入 Skill 正文；自定义 agent 未配置专门的原生发现关闭入口，原生发现、全关和三态未知（`03-pi-codebuddy-dsh-kiro.md:171`） | 先证明可关闭额外发现或让模型不可见；再接统一三态；做不到时隐藏手动/关闭入口并记录限制 | `03-pi-codebuddy-dsh-kiro.md:171,301` |

### 4.2 MCP 注入方式

目标统一方式：Cosyee 自己的工具由适配器在会话启动时注册到引擎可用的 MCP 通道；工具 handler 通过 HostServices 反向调用宿主机；外部 MCP 走 `ResourcePolicy.mcp.add/remove`，变更通过空闲重载或下次启动生效，并在模型侧验证工具消失。宿主业务请求（额度、登录、签到、共享服务）走 `Placement.fetch`（`docs/engine-v2/plan.md:275-279`；`docs/engine-v2/contract-notes.md:87-91`；`docs/engine-v2/research/02-codex-agy.md:150`）。

| 引擎 | 主会话现状 | 委派现状 | 合并目标 | 依据 |
|---|---|---|---|---|
| Claude | `--mcp-config` 注册 SDK MCP `cosyee`，`initialize.sdkMcpServers` 声明，CLI 发 `control_request` 的 `mcp_message`，Runner 调用宿主 `CosyeeMcp` 并回 `control_response`；用户和项目 `.claude.json` 三方同步；可 `mcp_status` / `mcp_toggle`，无通用 add/remove 接口（`01-claude.md:24-26,254-260`） | 委派侧由 `jobs` 传 `mcpServers`；是否注册同一 Cosyee 桥未在 01 展开（`06-consumers.md:92`） | 保留 SDK MCP 通道和配置同步；增加统一桥和 `ResourcePolicy.mcp` 增删；工具调用归属宿主 | `01-claude.md:250-260`；`06-consumers.md:92` |
| Codex | 专用 HTTP MCP Cosyee 桥，工具执行前有 gate，支持专用审批和 1800 秒超时；外部 MCP 启动加载并有状态列表，无主会话实时 toggle（`02-codex-agy.md:49-50`） | 普通委派同步外部 MCP，没有主会话同一套桥；冷启动和恢复重解析，热绑定不刷新（`02-codex-agy.md:49-50`） | 复用统一桥和 `HostServices`，按用途裁剪工具集合；外部 MCP 变更通过新世代进程或空闲重载生效 | `02-codex-agy.md:49-50,181` |
| Agy | **engine-v2 已实现**：`session/new/load` 带 loopback HTTP Cosyee 桥；外部 MCP 支持 HTTP/stdio 整服保留或移除，不写全局 `mcp_config.json`；`only` 仅覆盖整服全部工具时保留、部分覆盖/按名 `disable`/stdio 无法枚举时返回 `UNSUPPORTED`；`disableCategories` 含 `other` 整服移除；hook 对 `call_mcp_tool` 执行时兜底（§2.3、§2.4、§5.5、§5.8；`C.md`） | 委派共用同一整服裁剪规则和桥；无热增删，随新建/重载生效；未注入外部 MCP 按策略处理（§2.3；`C.md`） | 支持整服级外部 MCP 与桥；按名裁剪/热增删/stdio 枚举做不到时明确 `UNSUPPORTED`；资源变更在空闲重载/下次启动生效 | §2.3、§2.4、§5.5、§5.8；`C.md` |
| Pi | 主会话加载 Pi 扩展，通过回环 WebSocket 使用 Cosyee `engineMcp`；外部 MCP 用 `--no-mcp` 关闭，无 `mcp_toggle`；CLI 帮助有 `pi mcp` 和 `--mcp-config`（`03-pi-codebuddy-dsh-kiro.md:45-46`） | 委派不加载同一桥；MCP 同步跳过 Pi（`03-pi-codebuddy-dsh-kiro.md:45-46`） | 桥改为经 HostServices，按角色给主会话和委派不同清单；外部 MCP 先接会话级配置，空闲重载 | `03-pi-codebuddy-dsh-kiro.md:45-46,197` |
| CodeBuddy | 无主会话 | ACP 新建和恢复传外部 MCP，来源为父会话 Claude 配置和项目 `.mcp.json`，过滤禁用项；Cosyee 编排 MCP 未接入；有 `--mcp-config`、`--strict-mcp-config`（`03-pi-codebuddy-dsh-kiro.md:72,98-99`） | 按角色挂统一宿主桥，外部 MCP 走资源配置，重载后验证模型侧移除 | `03-pi-codebuddy-dsh-kiro.md:72,98-99,206` |
| dsh | 无主会话 | ACP 新建和 resume 都传外部 MCP；Cosyee 编排桥未接；传输、resume 应用和热移除效果待核（`03-pi-codebuddy-dsh-kiro.md:72,135-136`） | 统一桥和资源配置；resume 后核对工具定义，变更后必要时重建进程 | `03-pi-codebuddy-dsh-kiro.md:72,135-136` |
| Kiro CLI | 无主会话 | 有 ACP 外部 MCP 传参通道；Cosyee 编排桥未装入；已加载池会话不更新 MCP 参数，重载需复位 mode、模型和隐私配置（`03-pi-codebuddy-dsh-kiro.md:72,172-173`） | 挂载统一桥，和 `excludedTools` 共存并验证调用授权；MCP 变更后完整重载并复位 | `03-pi-codebuddy-dsh-kiro.md:172-173` |

### 4.3 系统提示词注入方式

契约要求：`OpenSession.systemPrompt` 追加在引擎自带提示词之后；继续会话、重启进程时都要重新生效，不能只在第一次打开时有效（`shared/src/engine/contract.ts:256-257`；`docs/engine-v2/contract-notes.md:24`）。在虚拟机中，提示词里的宿主机绝对路径、`node` 命令和 Skill 脚本路径必须按运行位置重新渲染（`docs/engine-v2/contract-notes.md:45-49`）。

| 引擎 | 主会话现状 | 委派现状与恢复风险 | 合并目标 | 依据 |
|---|---|---|---|---|
| Claude | 启动拼装后经 `--append-system-prompt` 传入，每次 resume 重带；hooks 的 `additionalContext` 用于运行中追加；当前 `SessionConfig` 没有任意 `systemPrompt` 字段（`01-claude.md:27-28,220`） | 启动参数传追加提示；续接是否重新带提示由驱动处理，01 未验证（`06-consumers.md:90`） | 新契约字段统一追加和版本化；恢复、重启进程都重放；热更按 `effective` 返回 | `01-claude.md:27-28,220`；`06-consumers.md:90` |
| Codex | `thread/start` 和 `thread/resume` 都带重新计算的 `developerInstructions`（`02-codex-agy.md:51`） | `start` 发系统/开发者提示，`resume` 路径没有再次传，依赖原生线程行为（`02-codex-agy.md:51,179`） | **必须修复**：委派恢复会话时重传 `developerInstructions`；验证冷恢复、热绑定和提示版本变化 | `02-codex-agy.md:51,179`；`contract-notes.md:24` |
| Agy | `session/new` 和 `session/load` 均带 `_meta.antigravity.systemPrompt.append`（`protocol.ts:210-214`）；自定义 Agent 保留默认系统提示（`excludeDefaultComponents:false`），追加段仍由请求传入（§2.2、§5.7；`C.md`） | 委派 `new` 和恢复 `load` 都重传追加提示（含委派执行提示）；恢复时若策略 Agent 不一致则迁移为新建并注入摘要 | 已修复并覆盖 fake；真实模型下追加是否实际生效因账号 429 未验证，恢复/重启时由 `load` 重传 | §2.5、§5.7-5.8；`C.md` |
| Pi | 启动生成追加提示文件，含宿主拼装和三处 `CLAUDE.md`，继续时重新启动仍带；进程存活期间使用启动配置（`03-pi-codebuddy-dsh-kiro.md:47`） | 每轮优先写最新提示，未传则复用旧提示文件；可更新但和主会话机制不同（`03-pi-codebuddy-dsh-kiro.md:47`） | 统一持久化提示版本，继续、重载和重建从同一有效策略生成 | `03-pi-codebuddy-dsh-kiro.md:47` |
| CodeBuddy | 无主会话 | 首条用户文本前缀模拟系统提示；项目记录 ACP `systemPrompt/_meta` 被忽略，继续依赖旧历史；CLI 帮助有系统提示参数但 ACP 生效待证（`03-pi-codebuddy-dsh-kiro.md:100`） | 必须验证启动级追加能否持久；做不到时明确返回限制或重建会话，不能假装继续会话仍带新提示 | `03-pi-codebuddy-dsh-kiro.md:100,303` |
| dsh | 无主会话 | 仅新会话首条消息拼接，旧会话依赖历史；原生持久追加未知（`03-pi-codebuddy-dsh-kiro.md:137`） | 查找 session/profile 级配置，验证 resume 时有效且可更新；无法持久更新时按启动时重建或返回限制 | `03-pi-codebuddy-dsh-kiro.md:137,303` |
| Kiro CLI | 无主会话 | 用 `customAgents.prompt` 和按 SID 保存的提示旁档；load 使用最新值或保存值；池命中不重新应用 `_meta`（`03-pi-codebuddy-dsh-kiro.md:174`） | 提示或资源版本变化使池项失效；在加载完成并切回 agent mode 后确认有效提示 | `03-pi-codebuddy-dsh-kiro.md:174,303` |

## 5. 待实测清单

以下均为只读调研无法完成、需要运行协议或实机验证的项目。测试应使用隔离数据目录、独立端口和测试账号，不触碰用户会话与真实登录数据；可优先复用现有 fake CLI（Agy `fake.mjs`、Codex `fake-app-server.mjs`、Pi `fake-pi.mjs`、Claude 测试假 stdin、ACP 的 `PassThrough` 假进程）（`docs/engine-v2/contract-notes.md:109`；`docs/engine-v2/README.md:8-14`）。

| 引擎 | 能力 | 要证明什么 | 建议怎么测 | 做不到时的退路 | 依据 |
|---|---|---|---|---|---|
| 全部 | `tools` | 白名单、按名禁用、按类别禁用后模型请求工具表真的没有对应工具；热禁用和重启后移除的时点；锁定项原因 | 用测试账号抓取实际模型请求的工具定义或协议 `tools/list`；分别测启动前策略、会话中策略、重启进程后策略；类别示例用 `disableCategories:['edit']` | 不能移除的项标记 `locked` 并说明原因；策略无法落实返回 `UNSUPPORTED`，不以执行 gate 冒充模型不可见 | `shared/src/engine/contract.ts:194-215,312-320`；`01-claude.md:233-234,269`；`02-codex-agy.md:47,85,180` |
| 全部 | `system-prompt` | 首次、继续、重启后追加提示均实际进入模型请求；Codex 和 Agy 委派恢复不丢提示 | 在隔离环境打开会话并记录首次请求，关闭进程后 resume 再抓请求；分别测提示为空、首次追加、续接更新提示 | 原生 resume 不能重传时，改为重建原生会话并迁移历史，或在结果中标记不支持该字段；不能静默丢失 | `02-codex-agy.md:51,89,179`；`contract-notes.md:24`；`01-claude.md:220` |
| 全部 | `skills` | 三种模式在模型实际清单和点名加载上均正确；外部和新发现 Skill 默认手动；原生 Skill 不绕过关闭 | 隔离目录放用户和项目 Skill 各一，外加插件 Skill；抓模型 Skill 清单、点名展开请求和正文注入；测试队列中句首点名 | 原生入口关不掉时禁用原生发现并只用宿主注入；仍不可控则返回 `UNSUPPORTED` 并隐藏入口 | `03-pi-codebuddy-dsh-kiro.md:44,97,134,171,301`；`01-claude.md:244-246,270` |
| 全部 | `mcp` | Cosyee 桥工具可调用；外部 MCP add/remove 后工具从模型侧消失；连接失败或待认证真实显示 | 用假 MCP 服务抓请求；分别在空闲和忙碌会话增删，验证重载或新世代进程；核对 `EngineMcpInfo.state` 和 `toolIds` | 不支持热增删时标记为下次启动或重载进程生效；不能静默假装移除 | `01-claude.md:254-260`；`02-codex-agy.md:49-50,87-88,181`；`03-pi-codebuddy-dsh-kiro.md:45-46,72,98-99,135-136,172-173` |
| 全部 | `session` / `queue` | `epoch/seq` 无缺口续传、游标失效快照、恢复队列不重复不丢、`messageId` 幂等 | 断网注入：断开期间产生事件和后台完成，按旧游标重连；在写入前、交付后分别杀进程恢复；重复发送同 `messageId` | 游标超出保留范围先发快照；持久交付按先交付确认再删除；无法恢复的旧回合标 interrupted 并保留历史 | `04-events-history.md:127-140,187-199`；`contract-notes.md:12-18,74-79` |
| 全部 | `accounts` | 显式账号不可用报错不换号；默认选择返回实际账号；换账号迁移失败保持原绑定；同账号一个写者 | 用两个测试账号分别停用、删目录、断登录；切换账号时杀进程和损坏目标历史；检查旧进程停止、迁移、回滚 | 不能迁移时返回错误并保留原绑定；摘要新会话只作为调用方显式降级，不在 Engine 内静默换号 | `06-consumers.md:60-74,109`；`contract-notes.md:69,83-85` |
| 全部 | `usage` / `quota` | token、credits、美元等单位不混用；同请求 ID 覆盖；未知写 `null`；额度窗口来源正确 | 用固定协议 fixture 和真实测试请求对照用量；等待迟到修正和压缩用量；检查账本覆盖和上下文占用 | 没有 token 分项就只给 credits 并令 token 为 `null`；没有数据返回未知，不写 0 | `contract-notes.md:105`；`03-pi-codebuddy-dsh-kiro.md:144,181-182`；`04-events-history.md:215-225` |
| 全部 | 虚拟机路径 | 系统提示词、Skill 正文和脚本中的宿主绝对路径在 VM 内重新渲染并可执行；历史目录映射后能继续旧会话 | 在隔离 VM 中用含宿主路径的提示和 Skill 打开、继续、执行脚本；检查历史目录绑定和事件路径 | 路径无法映射时拒绝打开或返回明确错误；不能用宿主绝对路径冒充 VM 路径 | `contract-notes.md:45-49`；`plan.md:326-327`；`README.md:29-30` |
| Claude | `tools` / `tools` 热状态 | 热禁用、重启后真实模型工具定义集合；deferred 和 MCP 工具；锁定项 | 抓取 `api-request-shape.tools` 或等价请求形状，在热推和重建后分别比较 | 无法热移除时标记下次启动；空闲自动重启使模型工具表收敛；不满足返回 `UNSUPPORTED` | `01-claude.md:233-234,269,275` |
| Claude | `rewind` / `steer` / `queue` / `skills` | `cancel_async_message`、`interrupt.send_now`、`rewind_conversation`、`skillOverrides` 在目标 CLI 版本的支持、原子性和失败码 | 隔离环境逐协议发控制请求，覆盖排队、取消、立即发送和句首 Skill | 不支持的协议控制返回 `UNSUPPORTED`；回退保留原会话；Skill 保留宿主展开路径 | `01-claude.md:268-270` |
| Claude | `mcp` / `background` | `.mcp.json` 发现范围、用户/项目/本地优先级、`mcp_toggle` 实际写键；原生后台任务查询和停止 | 构造多来源同名 MCP，检查 `.claude.json` 和模型工具；触发 Bash/Agent/Monitor 后台任务尝试查询和停止 | 外部 MCP 未证前只支持已配置服务开关；后台只保留观察和续轮，不声明停止 | `01-claude.md:271-273` |
| Codex | `system-prompt` / `tools` | 委派 resume 重传 `developerInstructions`；`multi_agent_v2` 强启和产品锁定工具无法从模型侧移除的边界 | 用假 app-server 断言 resume 请求字段；真实 CLI 抓模型工具定义，切换版本和模型测试强启工具 | resume 无法更新时重建会话；强启或锁定工具作为锁定项报告，不能隐藏时返回 `UNSUPPORTED` | `02-codex-agy.md:47,51,179-180`；`contract-notes.md:57` |
| Codex | `mcp` / `ask` / `plan` | MCP 热增删和空闲重载；`request_user_input` 默认关闭时的提问入口；委派只读是否真正传到 `turn/start` | 抓 App Server 请求和响应；构造计划模式和只读委派，检查 `turn/start` 沙箱和审批字段；验证无人答复会话的提问工具 | MCP 变更走进程重载；原生提问不可用时改用 Cosyee 提问工具；只读字段无法传递则拒绝该约束 | `02-codex-agy.md:43,45,50,107,181` |
| Agy | `tools` | 伪造响应下已验证白名单把未列出工具从模型工具表移除、白名单外调用被 agy 拒绝且不进 hook；剩余：真实模型请求下 15/9/5 项工具表的实际可见性、`manage_task`/MCP meta 自动加入后的锁定说明 | 用 fake/隔离抓包断言 `session/new/load` 的 Agent 文件、工具表一致性（已有 `agents.test.ts`、`driver.test.ts`）；真实账号恢复后抓模型请求工具定义 | 工具名未知/宿主封禁写 Agent 直接拒绝；模型工具表无法满足策略时返回 `UNSUPPORTED`，不能宣称模型看不到 | §2.1-2.4、§5.4、§5.7-5.8；`C.md` |
| Agy | `ask` / `plan` / `session` / `effort` | 5.10 节 schema 已覆盖单题/两题/部分作答/选项+补充文本/取消（`driver.test.ts`）；剩余：原生多选/空选项变换、委派只读模式映射、活动 prompt 中 `session/set_model` 边界、`thought_level` `none/max` | 用 fake ACP 覆盖已知 5.10 表单和取消；真实 CLI 构造多选、空选项；按模式/模型切换抓请求，按 CLI 帮助测全部档位 | 未知 elicitation 形态回安全 cancel/回退 Cosyee 提问；只读映射做不到拒绝只读委派；档位只声明模型实际支持项 | §5.6、§5.10；`02-codex-agy.md:76-83,91-92,180,182` |
| Agy | `system-prompt` / `mcp` / `quota` | 真实模型下 `session/load` 追加提示是否生效；外部 MCP 热增删/真实服务连接与工具消失；去掉临时令牌后额度字段和在线/探针一致性 | 隔离环境恢复会话抓系统提示/工具；配置假 MCP 服务检查整服裁剪与重载；对照在线语言服务、短探针和旧 `agy usage --json` 结果 | load 追加无效则策略变化走迁移；不支持的 MCP 裁剪返回 `UNSUPPORTED`；额度不一致保留旧路径并报告 | §2.3、§2.5、§5.7-5.8；`02-codex-agy.md:88-89,94,154-171,185` |
| Pi | `mcp` / `ask` | 外部 MCP 参数和 RPC 热增删；扩展 UI 请求全量和取消；原生标题、完整历史读取 | 用 `fake-pi.mjs` 发各类 `extension_ui_request` 并抓响应；配置假 MCP 观察工具清单变化 | 原生 UI 请求一律取消并改用 Cosyee 提问工具；MCP 变更按空闲重载生效 | `03-pi-codebuddy-dsh-kiro.md:39,46,299` |
| Pi | `session` / `tools` / `system-prompt` | 路径和 UUID 两种旧定位均可恢复；`readOnly` 是否真正禁用写工具；进程存活期间提示更新 | 构造两种历史会话分别打开和续接；用只读策略抓模型工具定义；热更提示后抓请求 | 旧定位无法兼容时保留只读历史并提示摘要新开；只读无法强制则拒绝该策略；提示变更按重启生效 | `03-pi-codebuddy-dsh-kiro.md:28,43,47,195-198` |
| CodeBuddy | `ask` / `plan` / `session` | 原生 `AskUserQuestion` 和 ACP 问答请求格式、答复 schema、取消和超时；计划模式是否可走 ACP | 捕获真实 ACP 报文，覆盖提问、回答、跳过、取消和超时；打开计划模式走审批 | 抓不到原生问答就隐藏原生提问工具，改接 Cosyee 提问工具；计划改用 Cosyee 计划工具 | `03-pi-codebuddy-dsh-kiro.md:92,94,300`；`contract-notes.md:104` |
| CodeBuddy | `tools` / `skills` / `system-prompt` | 按会话隔离工具禁用，模型侧隐藏；原生 Skill 发现全部关闭；ACP 系统提示是否可以持久追加 | 用两个并发会话分别设不同策略，检查是否互相影响；抓模型工具和 Skill 清单；重启/续接后抓系统提示 | 无法隔离账号共享配置就复制隔离配置目录或返回 `UNSUPPORTED`；提示不能持久则限制续接提示更新 | `03-pi-codebuddy-dsh-kiro.md:96-100,207,301,303`；`contract-notes.md:101` |
| CodeBuddy | `session` / `models` / `compact` | 续接后是否必须重设模型；load 回放与实时事件分离；`/compact` 成功标记和用量 | 用假 ACP 断言 resume 后的模型设置；比较 load 回放和实时需求；核对压缩前后上下文和用量 | 模型设置失败时报错，不保留错误模型；回放只进历史；压缩无法确认成功时返回失败 | `03-pi-codebuddy-dsh-kiro.md:80-85,90,101-103` |
| dsh | `ask` / `plan` / `tools` | 打开 `user-questions` 和计划插件后的 ACP 请求；插件级禁用能否细到逐工具；模型实际工具清单 | 用 ACP 假进程和真实 CLI 发问答和计划；按插件和逐工具构造禁用策略，抓模型工具定义 | 原生问答不可用时隐藏原生提问工具，改接 Cosyee 提问工具；计划改用 Cosyee Plan；无法细粒度禁用时返回 `UNSUPPORTED` | `03-pi-codebuddy-dsh-kiro.md:129-133,301`；`contract-notes.md:104` |
| dsh | `compact` / `usage` / `session` | 压缩关闭原会话和另开进程 resume 的 writer 释放；精确用量迟到覆盖；resume 历史回放和旧会话切模型 | 压缩前后检查旧 writer 退出和新进程接手；人为延迟 JSONL 写入观察账本覆盖；切换模型后 resume 再查原生值 | 压缩不能安全释放 writer 就只在空闲串行执行或声明不支持；用量迟到保留估算和精确标记；切模型先只支持新会话并报告 | `03-pi-codebuddy-dsh-kiro.md:121-127,140,144,208`；`contract-notes.md:102` |
| dsh | `system-prompt` / `mcp` / `images` | resume 是否支持原生持久追加提示；MCP 在 resume 是否应用和可移除；图片能力和模型支持 | 假 ACP 断言 new 和 resume 参数；配置假 MCP 检查工具；握手后测试图片块 | 提示走重建或返回限制；MCP 变更重建进程；图片能力不支持则不声明 | `03-pi-codebuddy-dsh-kiro.md:128,136-137,303` |
| Kiro CLI | `ask` / `plan` / `session` | 原生用户提问入口和报文；原生计划和 Cosyee 计划的边界；load 后 mode、模型和资源的就绪顺序 | 用假 ACP 捕获全部反向请求；分别测试用户提问、认证请求、计划模式和续接 | 拿不到问答报文就隐藏原生提问工具，改接 Cosyee 提问工具；计划改用 Cosyee Plan；就绪顺序失败则关闭会话报错 | `03-pi-codebuddy-dsh-kiro.md:155,166,168,209`；`contract-notes.md:104` |
| Kiro CLI | `tools` / `skills` / `system-prompt` | `excludedTools` 对全部内置和动态 MCP 的隐藏范围；原生 Skill 发现是否可关闭；池命中时提示 `_meta` 失效 | 抓模型工具定义和 Skill 清单；修改提示后复用池进程和重载各测一次；核对 agent mode 恢复 | 无法隐藏的内置项标记锁定或 `UNSUPPORTED`；Skill 原生发现关不掉时不声明三态；提示变更强制使池项失效 | `03-pi-codebuddy-dsh-kiro.md:170-174,209,301,303` |
| Kiro CLI | `usage` / `effort` / `rewind` / `fork` / `steer` / `images` / `background` | credits 与 token 缺失口径；没有思考强度；ACP 原生 steer/rewind/fork/图片/后台是否支持；load 回放旧用量不重复 | 用真实和假 ACP 对比 `turn_completion`、上下文百分比和模型选项；逐项发协议探测，暂停在失败分支 | 没有的能力直接不声明；用量只报 credits 且 token 为 `null`；回放旧用量只入历史不计新轮 | `03-pi-codebuddy-dsh-kiro.md:161-165,176,181-182,184,302` |
| Kiro CLI / kiro.rs | `accounts` / `quota` / `login` / 出网 | 按 Namespace 的 kiro.rs 实例是否能覆盖推理、刷新、登录、模型和额度；账号组恰好一条凭据；关闭自动轮换和直连回退；`proxyUrl` 失败是否阻断 | 在隔离 Namespace 建独立实例和账号组，逐条抓取上游连接和 DNS；停网关、停节点、断开代理，检查失败不直连；模拟重登和写回失败 | 单字段或单实例不能证明故障阻断时，保持每 Namespace 一实例并占住网络命名空间；无法证明就停止该接入方案并报告 | `11-kiro-rs.md:2,12-15,39-46,50-51,56-66`；`03-pi-codebuddy-dsh-kiro.md:286-293,305` |
| 全部 | 无人答复会话 | 委派和自动化中提问、计划类工具确实不在模型工具表，而不是只在执行时拒绝 | 打开 `unattended` 会话抓模型工具清单；尝试用提示词诱导调用提问和计划工具，确认模型没有这些工具 | 不能从模型工具表移除时返回 `UNSUPPORTED`，不以提示词约束替代工具隐藏 | `shared/src/engine/contract.ts:262-263`；`plan.md:48`；`contract-notes.md:104` |

以上研究盘点多数为静态源码、CLI 帮助或仓库现有记录。Agy 的 engine-v2 实现补充了隔离目录抓包、伪造模型响应和 fake ACP 测试依据（`docs/engine-v2/wiring/agy-acp-evidence.md` §2、§5；`docs/engine-v2/wiring/C.md`），真实账号模型请求因 429 未验证；其余标为“待实测”的运行时行为仍必须在隔离环境和测试账号中验证后再声明（`01-claude.md:4`；`02-codex-agy.md:21`；`03-pi-codebuddy-dsh-kiro.md:16`；`04-events-history.md:14`）。
