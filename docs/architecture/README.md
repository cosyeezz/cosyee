# Cosyee 架构索引

2026-12-30 更新。[压缩、纪要与交接定案](usage-and-context.md#压缩纪要与交接定案)取代旧图中的重点、压后注入、后台整理和按路径读纪要。新会话先读[最新交接](handoff-current.md)，再读对应专题。**Engine V2 有七张图**：管家图看任务从分析到交付，总图看职责，时序图看同一会话如何更新，纪要生命周期图看追加与详情回查，提示词工程、委派机制两张专题图分别展开统一注入和异步协作。[Context Fork](context-fork.md) 和第三阶段旧图仅供追溯，不作为施工或验收依据。图示不代表已接入或已验收。

| 要查什么 | 当前依据 |
|---|---|
| 用户与系统消息去重、输出确认、投递恢复与结果已读 | [统一邮箱](mailbox-delivery.md) |
| 账号模型、完整 ID、展示别名、刷新与委派校验 | [账号模型目录](account-models.md) |
| 管家默认入口、调试模式、分析员与架构师的分工、接线和验收 | [双主代理协作方案](fleet.md) · [可编辑 SVG](cosyee-fleet-tasks.svg) · [高清 PNG](cosyee-fleet-tasks.png) |
| 设计会话的留档规则 | [系统提示词片段](design-system-prompt.md) |
| 会话身份与主子关系 | [会话与协作](sessions-and-prompts.md) · [交接后的来信](sessions-and-prompts.md#交接后的来信) · [贯穿验收场景](sessions-and-prompts.md#贯穿验收场景) |
| 新增或修改能力 | [提示词编写标准](prompt-authoring-standard.md) · [填写模板](prompt-authoring-standard.md#新增能力填写模板) · [评审清单](prompt-authoring-standard.md#评审清单) |
| 按能力维护、按位置注入 | [提示词工程](prompt-engineering.md) · [注册与注入契约](prompt-engineering.md#注册与注入契约) · [现状差距](prompt-engineering.md#现状差距) |
| 角色、五工具、异步通知与结果读取 | [委派机制](delegation.md) · [五工具契约](delegation.md#五工具契约) · [按主会话恢复委派](delegation.md#按主会话恢复委派) · [现状差距](delegation.md#现状差距) |
| SQLite、线程、写入、故障恢复和流式体验 | [存储与性能](storage.md) |
| 请求、费用、上下文占用 | [用量与上下文工程](usage-and-context.md) · [计量分层](usage-and-context.md#用量分层) · [第四阶段历史依据](usage-and-context.md#第四阶段历史依据) |
| 上下文更新与绑定管理 | [主方案](usage-and-context.md#上下文工程) · [场景与身份](usage-and-context.md#场景与身份) · [统一更新流程](usage-and-context.md#统一更新流程) · [接入与验收](usage-and-context.md#接入与验收) |
| 纪要追加、整理、展示与回查 | [纪要生命周期](usage-and-context.md#纪要生命周期) · [纪要系统提示词](usage-and-context.md#纪要系统提示词) · [文件与继承](usage-and-context.md#纪要文件与继承) |
| 第四至第七阶段怎么做、谁做、怎么验收 | [实施方案](stage4-7-plan.md) |
| Usage 独立离线开发 | [可复制启动提示词](usage-development-prompt.md) |
| 健康中心、异常提醒、AI 诊断 | [可观测性](observability.md) |
| 账号管理、多虚拟机、拓扑、目录映射、休眠与强制操作 | [多虚拟机与账号管理](network-isolation.md#多虚拟机与账号管理)（2026-12-30 整改目标） · [账号位置与出口规则](network-isolation.md#账号位置与出口规则) · [回退保证](network-isolation.md#回退保证) |
| v2 目标架构总图 | [可编辑 SVG](cosyee-engine-target-v2.svg) · [高清 PNG](cosyee-engine-target-v2.png) |
| v2 上下文更新与主子协作 | [可编辑 SVG](cosyee-engine-target-v2-flow.svg) · [高清 PNG](cosyee-engine-target-v2-flow.png) |
| [旧后台整理（已取代）](context-fork.md) · [主会话提示词](notes-prompts.md#主会话) | [可编辑 SVG](cosyee-engine-target-v2-fork.svg) · [高清 PNG](cosyee-engine-target-v2-fork.png) |
| 旧纪要生命周期（已取代） | [可编辑 SVG](cosyee-engine-target-v2-notes.svg) · [高清 PNG](cosyee-engine-target-v2-notes.png) |
| v2 提示词工程 | [可编辑 SVG](cosyee-engine-target-v2-prompts.svg) · [高清 PNG](cosyee-engine-target-v2-prompts.png) |
| v2 委派机制 | [可编辑 SVG](cosyee-engine-target-v2-delegation.svg) · [高清 PNG](cosyee-engine-target-v2-delegation.png) |
| v2 实现对照与验收 | [目标清单模板](target-v2-checklist.md) · [实现记录与证据](../engine-v2/target/target-v2-checklist.md) |
| 第三阶段旧图（历史） | [SVG](cosyee-engine-target.svg) · [PNG](cosyee-engine-target.png) |
| 统一能力层、内置资源、MCP 接管与技能交付边界 | [统一能力层与引擎契约重构方案](unified-capabilities.md) |
| 早期决策、工具、Skill、Decision Engine、源码调研和验收证据 | [原始交接](engine-discussion-handoff-2026-12-21.md)，重点看第 3、5、6、7 节 |

## 分层与责任

| 层次 | 职责 |
|---|---|
| L1 统一入口 | 默认由管家单一对话框接收用户消息，调试模式只能从设置打开。事件层接收用户、模型、用量、闲置和恢复等事件，不重复判断策略。 |
| L2 会话与协作 | 管家关联分析员和架构师两个主会话。分析员审核和验收，架构师安排开发、接线与测试。任务表仅记录与支持恢复；Sessions 查历史与状态；Coordinator 负责安全点、上下文更新、绑定管理、重试与恢复；Mailbox 暂扣、投递并记录回执。 |
| L3 领域服务 | 上下文工程归组上下文感知、长程任务支持、提示词工程、上下文策略与上下文构建。主子委派、工具与技能目录、调用授权与审批、额度观测和请求计量各自独立。 |
| L4 执行和持久化 | Agent Engine 经 Runtime、Driver 调用 CLI，主子会话与辅助模型生成都走这条执行路径。决策引擎独立通过 API 做结构化判断。Storage 与执行适配并列。可观测性跨层采集，不阻塞执行。 |

**同号更新只换上下文。** 重建新开 CLI 会话，原生压缩在当前 CLI 会话内完成；两种方式都保留历史、信箱、纪要和子代理归属。交接提供完整纪要、对话原文和历次历史文件路径，程序同步委派状态，不依赖旧模型总结。压缩不附纪要。独立子代理继续执行，同一子会话可先后接收多项委派。

**只有成功交给不同 ID 才需转发。** 其他会话发往旧地址的消息由信箱直接投给最终接手方，不唤醒旧模型。普通新建任务和显式分支不建立转发关系。

**按能力维护，按场景注入。** 委派规则、角色、工具及参数文案、任务和通知等属于同一委派单元。Prompt Service 跨能力统一注册与装配，适配器回传实际工具名，宿主执行时复核。主子共用执行底座，授权不等同。五个逻辑名已登记，不等于已替换旧工具链路。

**容易混淆的职责**：工具与技能目录管有哪些工具、MCP 和技能，以及如何发现和加载；调用授权与审批管谁能在本轮使用、是否需要确认，执行前再次核实。目录可见不等于获准执行。额度观测看账号余量与重置时间，请求计量看实际消耗与费用，上下文感知看当前窗口占用。

已有统一压缩、纪要、大结果截短和新用量账本。压缩与交接的接入条件见[阶段方案](stage4-7-plan.md#上下文工程接入条件2026-12-28)。

## 自动边界检查与例外清单

用静态检查守住分层方向与单点写入，已有历史越界先登记、只减不增：

- **规则（`server/src/architecture.test.ts`，扫描纯函数在 `server/src/architecture/`）**：
  - `R1`：`engine/adapters`、`engine/runtime` 不得引用 `engine/` 以外的 `server/src` 代码（允许的公共旁路单独列在 `server/src/architecture/rules.ts`），类型与值引用分开登记。
  - `R2`：`engine/adapters`、`engine/runtime` 不得按 `SessionKind` 判断分支（基于 TypeScript 声明类型判定，覆盖类型收窄、`includes`、`Set.has` 与下标查表）。
  - `R3`：`http*.ts`、`ws*.ts`、`*Routes.ts` 不得直接引用显式存储模块清单（`sessions.ts`、`engine/runtime/store*`、`engine/runtime/deliveryReceipts.ts`、`engine/runtime/operations.ts`、`engine/sessionEngines.ts`、`claude/queueStore.ts`）。
  - `R4`：`server/src`、`web/src`、`shared/src` 中按七个主引擎名字面量分支判断的次数按文件登记（`engine/adapters/<自己>/` 内不计）。
  - `R5`：同一事实的写入口（会话绑定与配置、state.json 按会话字段、消息队列、账号运行位置）统一收口到各自负责模块，基于类型检查器解析属性符号、别名与 `QueueStore` 类型，非独占写入点登记后只减不增。
  - `R6`：`server/src` 不得新增从真实生产入口不可达的文件（测试、夹具、测试工具除外；待接入接口与分类原因均登记在例外清单中）。
- **虚拟机宿主包白名单（`engine-host/allowlist.ts`、`engine-host/bundle.ts`、`server/src/vm/engine-host.test.ts`）**：`engine-host` 打包除 `engine-host/`、`server/src/engine/{adapters,shared,transport,resources}/`、`shared/src/` 外，仅允许白名单列出的引擎单文件、`server/src/` 文件、Node 内置模块与外部包（禁止 `engine/host/`、`engine/consumers/` 与存储模块进入宿主包）；多出任意一项打包即报错并指出引入方，白名单中已不再使用的条目在单测中报错。
- **例外怎么减**：
  - 实际越界必须恰好等于 `server/src/architecture/exceptions.json` 的登记（按规则与文件排序，不记行号）。多了报错，少了也报错。
  - 清理越界后，运行 `npx tsx server/src/architecture/shrink.ts` 自动缩减清单；该命令只许减少条目，若存在新增越界会拒绝写入（确需新增例外只能手改 `exceptions.json` 并写明原因）。
  - 减少虚拟机宿主包依赖后，从 `engine-host/allowlist.ts` 删除不再使用的条目即可。
- **静态检查边界（以下情形静态扫描查不出，需靠代码复核把关）**：
  - 跨 barrel 再导出绕过 `R1`（`adapters`/`runtime` 经 `engine/` 内中转文件再导出外部模块）；
  - CommonJS `require('./x')` 字面量及非字面量的动态 `import(var)` / `require(var)`；
  - 把 `SessionKind` 赋给显式标注为 `string` 的变量后再比较，绕过 `R2`；
  - `any` 别名、非字面量动态 `string` 键（如 `state[dynamicKey] = ...`）、方法解构或下标调用（如 `const fn = q.upsert; fn(...)` 或 `q['upsert'](...)`），以及超过一层的跨文件传参修改，绕过 `R5`；
  - `session-engines.json` 只识别字面量写入与对属主路径函数 `defaultSessionEnginesFile` 的引用，不做路径拼接/传参的数据流分析；
  - 另起独立接口若未声明 `Record<...>` / 索引签名类型的受追踪字段，或与 `PersistedState` 结构不一致，不在独立接口守卫范围内；
  - `R2`、`R4`、`R5` 在 `exceptions.json` 中按文件计数，**同一文件内删一处旧越界同时加一处同数新越界**时总数不变，静态门禁不会报错，须在变更复核时逐行确认。

## 如何维护

- 每项决定只在一个专题维护正文，索引和交接保留引用。确认后当轮更新，压缩前复查。新决定取代原始交接中相应的待讨论或旧状态。
- 用户确认方向，技术参数以测试和专项设计为依据。设计确认、接口冻结、实现验收、上线授权分别记录。
- v2 图展示目标设计，存储、计量、观测及恢复细节以专题为准。实现对照查带证据的清单，交接保留原阶段状态；实测范围以各专项记录为准。
- [最新交接](handoff-current.md)单独维护协作状态和待办。外部候选路径为本机证据，换机时按版本凭据核对。
