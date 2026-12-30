# v2 目标架构对照清单

2026-12-23 建立，2026-12-28 同步目标。依据：[V2 总图](cosyee-engine-target-v2.svg) · [上下文更新与主子协作](cosyee-engine-target-v2-flow.svg) · [纪要生命周期](cosyee-engine-target-v2-notes.svg) · [提示词工程](cosyee-engine-target-v2-prompts.svg) · [委派机制](cosyee-engine-target-v2-delegation.svg) · [分层与责任](../../architecture/README.md#分层与责任) · [上下文工程](../../architecture/usage-and-context.md#上下文工程)。本页是[目标清单](../../architecture/target-v2-checklist.md)的实现副本，保留原有静态对照与证据；原补核只涵盖 E、F 所涉的部分提示词与委派接线，未运行引擎。A、B 组的状态和位置保留原静态核查范围，不覆盖目标中的新增细节；B2、B10 的“按图实现”仅指原压缩路径。C3 已由新号交接改为同号接续，C9、D 组另核后台整理和纪要生命周期。[按位置读纪要](../../architecture/usage-and-context.md#记忆注入与恢复)、[在办委派](../../architecture/delegation.md#按主会话恢复委派)和[交接后的来信](../../architecture/sessions-and-prompts.md#交接后的来信)另核 D4、F6、C10、C11，不由 A5、B8 的旧证据推定。新增目标不代表已排期或已接入。

**现状**未核查时标“待核”。核查后填按图实现、部分实现、未实现或不在本阶段范围。“位置”写仓库相对路径和行号。“说明”写偏差原因：本方案有意推迟的，引用方案原文；属于实现偏差的，写明差在哪里。位置相对 `server/src/`；按图实现是静态对照，不等于实测验收。新增或调整模块时同步更新，最终逐条核对并在上线清单列明偏差。

> **历史位置回查**：A1–A20、B1–B10 保留原核查时的路径和行号，不代表当前工作树。已移除或行号超出当前文件的旧引用，可在 `7ced6103` 查 `sessions.ts`、`engine/runtime/heldQueue.ts`、`engine/consumers/compaction.ts`，在 `2b3a4954` 查 `delegate/phase3-jobs.ts`、`delegate/jobs.ts`。这些版本仅用于回查原证据，不能据此判断现行实现。

### 偏差判定

- **计划推迟**只认方案明文。[原阶段方案](../../architecture/stage4-7-plan.md#这次不做)列出“Go supervisor、搜索计时”和“新的跨机授权、正文导出、自动过期”，不能据此把下表的结构差异一律认作有意推迟。
- **已完成清理与接线**：新引擎/新用量开关、旧主会话执行器、旧用量写入、七家旧委派后端类、旧进程池（`AcpPool`/旧 `CodexPool`）与旧翻译执行器均已删除；六家账号连通性测试、新用量账本（A13）与统一文本工厂（A16）已接进 `server.ts`。清理旧入口不等于完成统一编排（A1 仍分散）。
- **未安排**：下表其余未明确排期的结构差异按目标图保留，不因旧实现改变目标，也不由此新增开发范围。
- **实际回归**：B4/B8 中 Claude 相对 main 的未读引用遗漏已修复。其余引擎未增加回注；未满足目标图的部分仍标“部分实现”。

## 管家任务协作

[方案与现状对照](../../architecture/fleet.md) · [流程图](cosyee-fleet-tasks.svg) · [G1–G5 目标](../../architecture/target-v2-checklist.md#管家任务协作)。以下仅为本地静态核对，未运行验证。

| 编号 | 状态 | 当前证据与缺口 |
|---|---|---|
| G1 | 部分实现 | `web/src/app/MainApp.tsx` 已有 HubShell，未接任务发送与数据；入口和存量迁移待改。 |
| G2 | 待接入 | 本地 engine-next 无 `server/src/hub`。独立 fleet 第一轮不能证明双主会话交接；简单修复仍由架构师负责。 |
| G3 | 待接入 | 缺少架构交付、原分析员按版本复审、退回修订与防止过期放行的证据。 |
| G4 | 待接入 | 需证明架构师自主开发或委派、集成和实际接线；记录更新不自动派单，不按模块增开主会话。 |
| G5 | 待验证 | 补架构师统筹测试、分析员仅审核证据、返工复测、恢复原会话与委派、用户明确合并确认的证据。 |

## 总图

| 编号 | 层 | 模块 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|---|
| A1 | L1 | 统一入口 | 用户、模型、用量、闲置、发送、定时和恢复事件转交同一编排接口，不重复判断策略 | 部分实现 | claude/manager.ts:2552,4557；features.ts:11 | 旧主会话分支与开关已删除，但各类触发入口仍分散在 Manager、调度与 HTTP 路由，未收敛为单一编排接口。 |
| A2 | L1 | UI/API 查询 | UI/API 只经 Sessions 查询历史和汇总状态 | 部分实现 | sessions.ts:477；session/store.ts:128；server.ts:413,417 | 生产使用旧 `sessions.ts` 与 `session/store.ts`（统一会话绑定/配置/来源存储），尚未建 `session/index.ts` 汇总门面；UI/API 列表与详情仍分散直读 Manager 与旧查询。 |
| A3 | L2 | Sessions | 查询分段历史，汇总状态；Cosyee 会话长期保留，与 CLI 不是一一对应 | 部分实现 | sessions.ts:477；session/store.ts:128；server.ts:413,417 | `session/index.ts` 尚未建立；生产由 `sessions.ts` 读转录、`session/store.ts` 管绑定/配置/来源，各领域状态尚未收敛为统一 Session 视图。 |
| A4 | L2 | 会话协调器 Coordinator | 负责生命周期、安全点、上下文更新、绑定管理、重试与恢复 | 部分实现 | claude/manager.ts:820；engine/host/mainEngine.ts:124；engine/runtime/session.ts:80 | 已有 Manager、MainEngine、Runtime Session 分别承担生命周期、安全点、压缩与交接；缺单一独立协调器收口。 |
| A5 | L2 | 信箱 Mailbox | 同号暂扣、按序投递、保存回执；成功异号交接后的来信另核 C10、C11 | 部分实现 | engine/runtime/heldQueue.ts:52；engine/host/mainEngine.ts:280,339-340；collab/mailbox.ts:8 | 已有安全点暂存/释放（`HeldQueue`）和跨机信箱；缺全链路统一的本地+跨机信箱调度层。 |
| A6 | L3 | 主子委派 | 主子两层共用执行底座、分别授权，关系记在 SQLite，底层 Agent 不按主子分支 | 部分实现 | delegate/phase3-jobs.ts:48；engine/spec.ts；delegate/store.ts:100-144 | 委派关系已持久化，运行层、资源层、用量账本与七引擎适配器已改由单一映射函数 `buildSessionSpec` 生成的 `SessionSpec` 驱动，底层驱动不再按 `kind` 感知主子身份（仅 `claude/history.ts` 保留旧持久化目录回退）；协议和压缩工具已部分归位，名单与主会话能力分别来自 `MAIN_ENGINES` 和 `ADAPTER_DECLARATIONS`。窗口策略待宿主接线；`Phase3Jobs` 未接生产。 |
| A7 | L3 | 长程任务支持 · 纪要 | 纪要服务唯一维护核心纪要与详情，同号复用原目录 | 按图实现 | notes/store.ts:31；engine/host/decisions.ts:86-93 | 纪要由所属服务保存，压缩后重读；整理能力差异见 B5。 |
| A8 | L3 | 提示词工程 | 按业务能力聚合定义与声明，Prompt Service 统一注册、编辑管理、按场景装配注入和追溯 | 部分实现 | systemPrompt/assemble.ts:13；claude/promptStore.ts:1 | 有提示词分段装配；PromptStore 存交互请求和附送提示，并非模板库。能力聚合与运行预览见 E 组。 |
| A9 | L3 | 工具与技能 | 独立管理工具、MCP 与技能的目录、发现和加载 | 按图实现 | capabilities/service.ts:31 | 独立能力服务。 |
| A10 | L3 | 调用授权 | 独立处理授权、审批及执行前复核，目录可见不等于获准调用 | 部分实现 | toolProfiles.ts:81；capabilities/service.ts:31 | 工具权限与能力判断分散。 |
| A11 | L3 | 上下文感知 · 当前占用 | 与 Usage、Account 分开 | 按图实现 | engine/runtime/session.ts:339-368 | 当前上下文由运行时单独维护。 |
| A12 | L3 | 额度观测 Account | 观测账号余量和重置时间，与上下文占用、请求计量分开 | 部分实现 | usageService/facts.ts:10；usageService/intake.ts:22 | 账号额度事实仍向用量投影，未完全分离。 |
| A13 | L3 | 请求计量 Usage | 计量后分流：明细进存储，另出长期汇总 | 按图实现 | autoUsageBooks.ts:19；server.ts:2609；usageService/ledger.ts:94 | 已去掉开关与 adopt，生产唯一写入新账本 `usage-v2`，旧账本后台只读导入；打不开时报「用量账本不可用」不阻塞主链路。 |
| A14 | L4 | Agent Engine | 内部由 Runtime 接 Driver，Driver 接 CLI；Runtime 管输入、轮次、事件、用量和执行状态的持久化 | 按图实现 | engine/host/assemble.ts:101；engine/runtime/store.ts:128；engine/runtime/session.ts:80 | 旧主会话执行器与七家旧委派后端类已删除，全部经统一 Runtime + Driver 运行。 |
| A15 | L4 | 决策引擎 Decision Engine | 独立通过 API 做结构化判断，不承担文本生成 | 按图实现 | decisionEngine/service.ts:54 | 决策职责独立，辅助生成接线见 A16。 |
| A16 | L4 | CLI 辅助模型 | 经 Agent Engine 的 CLI 路径独立生成标题、翻译或关键词，不是第三种引擎 | 按图实现 | translate/auxiliaryText.ts:54；translate/engineText.ts:43；server.ts:971,1245,2556 | 生产已接入 `createEngineTextFactory` 与 `runAuxiliaryText`，旧翻译执行器（`translate/{claude,codex,pi,acp}Runner.ts`）已删除，文本任务一律拒绝工具权限请求。 |
| A17 | L4 | 存储 Storage | 与执行适配并列：全局库、会话库、文件、可选归档 | 部分实现 | storage/v1/index.ts:1-4；autoUsageBooks.ts:19 | 已有 `storage/v1` 异步存储并承载 `usage-v2`；缺全局配置、会话、账号、协作、调度等物理库统一接入。 |
| A18 | L4 | Usage 明细冷热库 | 热库保留滚动 24 小时，再按月转入冷库，冷热合计保留 90 天；汇总库长期保留 | 按图实现 | usageService/ledger.ts:94；usageService/copyArchive.ts:41；usageService/partitions.ts:8 | 新账本已默认启用，具备 24 小时热库、按月冷库复制与长期汇总路径；生产仍只复制不清热，物理清理未启用。 |
| A19 | 旁路 | 可观测性 Observability | 横跨各层采集，包括健康概览、异常提醒、AI 诊断；不能成为执行的关键依赖 | 部分实现 | observability/query.ts:55-68；engine/host/evolveMonitor.ts:25 | 诊断仍是固定模拟；主会话工具监控只保留结构摘要和错误类别。 |
| A20 | 跨层 | 同号切换绑定 | 换账号、模型或引擎直接重建，持久化意图，核实目标和原版本后切换；失败保留原绑定与记录 | 部分实现 | claude/manager.ts:5027-5081；engine/host/application.ts:206-226 | 已结束回合也受保护，旧实例退出后仅空草稿可改绑；有历史禁止原号换引擎，交接另建 ID，缺目标显式确认；原批次未安排完整同号切换。 |
| A21 | L3 | 上下文策略 | 结合窗口、余量、缓存与原生阈值决定时机及更新策略，不触发整理，由 L2 执行 | 待核 | | |
| A22 | L3 | 上下文构建 | 组合纪要位置与先读要求、有效对话和实时状态，不另建总控、历史库或队列 | 待核 | | |
| A23 | L4 | 原生执行 | 按能力新建原生会话、安全复用进程或执行原生压缩，返回可核实的结果 | 待核 | | |

<a id="压缩与主子协作时序"></a>

## 上下文更新与主子协作时序

| 编号 | 步骤 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|
| B1 | 委派与通知 | S1 委派 T1，D1 执行完后 R1 存库，以摘要通知 S1；S1 向同一 D1 追加 T2 | 按图实现 | delegate/jobs.ts:4875-4906；delegate/store.ts:83-144 | 结果与通知分开持久化，按引用取回。 |
| B2 | 受理落库 | 上下文更新请求先落库再处理 | 按图实现 | engine/consumers/compaction.ts:110-145；engine/host/mainEngine.ts:293-355 | 先保存受理状态再推进。 |
| B3 | 安全点 | 只等主会话的安全点，不等子会话；新消息进信箱暂存 | 按图实现 | engine/consumers/compaction.ts:145-206；engine/runtime/heldQueue.ts:52；engine/host/mainEngine.ts:677-683 | 主会话安全点暂扣输入，不等待子任务完成。 |
| B4 | 读取状态 | 核对 T2 进行中、R1 未读；接力重点仅用于原生分支 | 部分实现 | engine/host/mainEngine.ts:237-251；delegate/jobs.ts:1300-1305 | Claude 在重建上下文时读取本会话已送达未读引用，保留运行中与恢复中清单；未单独在整理前做完整快照，另三家维持原行为。 |
| B5 | 核对绑定与策略 | 保留用户指定重点，核对绑定、权限及目标配置；两路均不触发、不等待整理 | 待核 | notes/prompts.ts:5；claude/handoff.ts:8 | 原核查见整理与交接提示分开；不据此推定已验证指定重点或失败恢复。 |
| B6 | 快照落库 | 快照落库之后才执行 CLI 原生压缩 | 部分实现 | engine/consumers/compaction.ts:289-300、343-350 | 压缩前已存最小阶段记录，不是完整快照。 |
| B7 | CLI 原生压缩 | 同次阈值事件已有原生压缩完成证据则只恢复，不重复压缩或重建；独立换绑仍须重建 | 部分实现 | engine/host/mainEngine.ts:303-307 | Agy 仍用宿主轮换兜底，非全引擎原生压缩。 |
| B8 | 恢复上下文 | 提供原纪要位置，按 S1 重查委派。T2 终态且 R2 已保存，按授权带回仍未读的 R1、R2 引用；T2 未结束则带回在办状态 | 部分实现 | engine/host/mainEngine.ts:201；engine/host/mainCompaction.test.ts:96-134；delegate/store.ts:100-144 | Claude 在重建上下文时按未读 `result_id` 回注引用（不带正文、不重复通知）；其他引擎未新增回注。 |
| B9 | 恢复调度 | 恢复调度，信箱释放暂存的消息 | 按图实现 | engine/host/mainEngine.ts:262-286；engine/consumers/compaction.ts:388-406 | 恢复时释放暂存消息，交接或停止时延后。 |
| B10 | 子会话不受影响 | S1 同号重建或原生压缩期间，D1 仍归 S1 并继续执行；R2 存库后以引用交给 S1 | 按图实现 | delegate/jobs.ts:1262-1279、4875-4906；engine/consumers/compaction.ts:145-206 | 子任务独立推进并保存结果；压缩后引用可发现性另见 B8。 |

## 上下文工程新增验收

| 编号 | 场景 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|
| C1 | 统一受理 | 手动、模型、阈值共用入口；原生阈值前安排安全点，同次阈值事件已压只恢复 | 待核 | | |
| C2 | 同号重建 | 配置相同也新开 CLI 会话，换账号、模型或引擎必须重建；核实在途写入和身份隔离，目标不可用时保留消息，不循环重建 | 待核 | | |
| C3 | 同号接续 | 重建保留 S1、历史、原信箱及纪要目录；原位按序放行，不转发、不复制、不等 D1；旧模型不可用也能恢复 | 待核 | | |
| C4 | 纪要与详情 | 最新分界仅在整理成功后移动，并发追加不丢；每累计 20 次工具调用，随正常结果提醒，发出清零，后台整理独立触发 | 待核 | | |
| C5 | 有效对话 | 优先保留未完成请求，过滤重复限额等运行事件，不误删用户引文，不静默截断或重放历史 | 待核 | | |
| C6 | 恢复与投递 | 首个可控有效输入带回纪要位置、必要背景与最新任务事实，已受理不重投、无任务不开轮；纪要异常、目标失败、投递不明可恢复 | 待核 | | |
| C7 | 连续切换与重启 | 分段核对回执与写入结果，只补缺失步骤，不重复注入或产生重复副作用 | 待核 | | |
| C8 | 默认切换条件 | 七引擎对照首包、费用、占用、重复探索和连续性，通过后才默认重建，仍可选原生压缩 | 待核 | | |
| C9 | 后台整理 | 有效新增独立判断；按原件合并触发，无新增或受限跳过，回执未知先对账 | 待核 | | |
| C10 | 异号交接后来信 | A → B → C 均成功，发往 A、B、C 的协作消息各只到 C；不唤醒 A、B，保留发送方、原目标、消息 ID 和投递模式，回执可查实际目标 | 待核 | | |
| C11 | 寻址边界与重启 | 失败、取消、新建和分支不建转发；交接边界按回执去重，未知先对账。循环、断链、无权或目标不可用时不误投、不唤醒旧模型 | 待核 | | |

## 纪要生命周期

| 编号 | 场景 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|
| D1 | 平时直接追加 | 主会话只向 `notes.md` 追加正文，一行一条，不先分类、去重、拆详情或编号；未整理也有效。子代理只回报结果，提醒不自动写入 | 待核 | | |
| D2 | 整理时按需关联 | 整理时统一归并，无需详情只留正文；需拆详情时先保存本会话的 `3.md`，成功才在核心行尾附 `#3`，失败保留原始依据。编号不随行序变化，不是任务或结果 ID | 待核 | | |
| D3 | 展示与回查 | 用户点编号、模型按需读取同一详情；无编号仅展示正文，缺失不跨会话找，原始依据按权限另查 | 待核 | | |
| D4 | 整理与接续 | 整理只替换已读范围，成功才移线，失败保留原文，并发新增仍在；接手只给原路径和先读要求，不附正文；模型先读含追加的核心全文，详情按需取 | 待核 | | |
| D5 | 会话边界 | 新任务独立、显式分支复制、回退不回退纪要；软删除可恢复，永久删除只清本会话纪要与详情 | 待核 | | |
| D6 | [Context Fork](../../architecture/context-fork.md) | 同回合、独立请求；分叉后立即追加任务并发送，不改系统和工具定义，禁止执行工具；不切主绑定、不建子代理 | 待核 | | |
| D7 | 候选与恢复 | 仅服务校验并发布。详情失败、并发纠正、迟到回执、发布中断与重复恢复后，无丢失或悬空新引用 | 待核 | | |
| D8 | [接手者复用](../../architecture/notes-prompts.md) | 隐去原对话，能复用高成本调查且不误报未验结论；简单决定不强拆详情。七引擎分别核对同点前缀、缓存、费用、延迟与能力限制 | 待核 | | |

## 提示词工程

[注册与注入契约](../../architecture/prompt-engineering.md#注册与注入契约) · [验收](../../architecture/prompt-engineering.md#验收)

| 编号 | 场景 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|
| E1 | 按能力维护 | 一个能力可见全部规则、角色、工具与参数文案、模板、提醒和注入声明；改一处，各出口一致 | 部分实现 | systemPrompt/runtime.ts:99-101；delegate/texts.ts:581-608；evolve/targets.ts:40-48 | 已有组装、委派模板和可编辑目标，未见按能力统一注册全套定义。 |
| E2 | 运行预览 | 按请求位置反查能力、模板、版本、条件与跳过原因；预览不消费事件，区分计划和实际受理 | 部分实现 | systemPrompt/preview.ts:56-117；systemPrompt/assemble.ts:125-137 | 已有预览和来源分段，不能由此证明实际请求与触发条件可追溯。 |
| E3 | 变量与授权 | 变量白名单、共享片段、顺序与去重统一处理；缺项分可选与必需，不猜工具名，文案不能改权限 | 待核 | | |
| E4 | 事件与接续 | 搜索只报计数，命中才随结果提醒；切换引擎或重连不重发已受理事件，回执未知先核对 | 待核 | | |
| E5 | 版本与缓存 | 出厂与用户副本三方合并、历史回退、分层覆盖；稳定公共前缀不含动态私有值，撤权立即生效 | 待核 | | |

## 委派机制

[五工具契约](../../architecture/delegation.md#五工具契约) · [现状差距](../../architecture/delegation.md#现状差距) · [验收](../../architecture/delegation.md#验收)

| 编号 | 场景 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|
| F1 | 工具与映射 | 五个逻辑工具真实下发、可分发，换引擎后注册、指引与调用同源；禁用原生委派并逐引擎验证 | 部分实现 | engine/tools/registry.ts:305-314；engine/host/appResources.ts:37-42、101-129；engine/host/appTools.ts:286-295；engine/host/appTools.test.ts:569-581 | 五名已登记并有原生禁用策略，但仍下发和分发旧工具，测试源码要求五项不可用；禁用效果未实测。 |
| F2 | 角色与资源 | 角色事实派生主指引、AgentList、AgentStart 动态枚举与子指引；能力交集、路径、技能和资源真实一致 | 部分实现 | delegate/agents.ts:47-125；delegate/texts.ts:581-608；systemPrompt/assemble.ts:36-41 | 已有角色和分工指引，核心分工仍按固定角色拼接。 |
| F3 | 分层授权 | 禁用角色或撤权后旧请求被拒；子代理不能再委派，不能借独立会话或跨会话指令绕过 | 待核 | | |
| F4 | 异步与控制 | AgentList 不轮询；AgentStart 仅异步；AgentAppend 按会话纠偏或排队，迟到纠偏不跨任务；AgentCancel 不把请求当终态 | 待核 | | |
| F5 | 结果与恢复 | 轻量通知与空闲唤醒；AgentResult 按终态结果 ID 和 offset 读到末页才清该项未读；验收独立，重启不重做 | 待核 | | |
| F6 | 自动恢复在办委派 | 旧模型无法整理时，程序按 S1 查任务表，按子会话归组注入任务 ID、目标、状态和必要补充；投递前复核变化、权限与未读引用。用原代理续接，不重派、不重发通知 | 待核 | | |
