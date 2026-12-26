# Cosyee 架构索引

2026-12-22 更新。新会话先读[最新交接](handoff-current.md)，再读当前议题对应的专题。以下文件记录目标设计，正式集成和测试范围单独核对。

| 要查什么 | 当前依据 |
|---|---|
| 设计会话的留档规则 | [系统提示词片段](design-system-prompt.md) |
| Session、Agent、委派和提示词 | [会话与协作](sessions-and-prompts.md) |
| SQLite、线程、写入、故障恢复和流式体验 | [存储与性能](storage.md) |
| 请求、费用、上下文、压缩 | [用量与上下文](usage-and-context.md)，含第四阶段定案（纪要、压缩、大结果截短，未实现）、七个引擎截短回查实测、Claude 订阅政策核对 |
| 第四至第七阶段怎么做、谁做、怎么验收 | [实施方案](stage4-7-plan.md) |
| Usage 独立离线开发 | [可复制启动提示词](usage-development-prompt.md) |
| 健康中心、异常提醒、AI 诊断 | [可观测性](observability.md) |
| 原生与隔离两种网络模式、账号出口、回退保证 | [网络模式与隔离出口](network-isolation.md)（2026-12-23 定） |
| v2 目标架构总图 | [可编辑 SVG](cosyee-engine-target-v2.svg) · [高清 PNG](cosyee-engine-target-v2.png) |
| v2 压缩与主子协作 | [可编辑 SVG](cosyee-engine-target-v2-flow.svg) · [高清 PNG](cosyee-engine-target-v2-flow.png) |
| v2 实现对照与验收 | [对照清单](target-v2-checklist.md)，现状以 engine-next 的 `docs/engine-v2/target/` 副本为准 |
| 第三阶段旧图（历史） | [SVG](cosyee-engine-target.svg) · [PNG](cosyee-engine-target.png) |
| 早期决策、工具、Skill、Decision Engine、源码调研和验收证据 | [原始交接](engine-discussion-handoff-2026-12-21.md)，重点看第 3、5、6、7 节 |

## 分层与责任

| 层次 | 职责 |
|---|---|
| L1 入口和策略 | 判断何时发起请求，包括用户操作、模型、阈值、闲置和重启。 |
| L2 会话编排 | Manager 收敛为 Session Coordinator。负责生命周期、安全点、压缩、交接、恢复。Mailbox 统一调度消息。 |
| L3 领域服务 | Delegate、Session Memory、Prompt、Capability、Permission、Context、Usage 各自维护业务事实。Session 对外汇总。 |
| L4 执行和持久化 | Agent Engine 内部有 Runtime 和 Driver。Decision Engine 独立判断，辅助模型承担生成。Storage 与执行层并列。Observability 跨层采集，不能成为关键执行依赖。 |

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
- v2 图展示目标设计，存储、计量、观测及恢复细节以专题为准。实现与性能验收查最新交接。
- [最新交接](handoff-current.md)单独维护协作状态和待办。外部候选路径为本机证据，换机时按版本凭据核对。
