# v2 目标架构对照清单

2026-12-23 建立。依据是 [v2 总图](cosyee-engine-target-v2.svg) 和 [压缩与主子协作时序](cosyee-engine-target-v2-flow.svg)，以及 [README](F:/Cosyee/docs/architecture/README.md) 的“分层与责任”一节。用途：后续实现对照这份清单开发，最终验收时逐条核对，见[实施方案](F:/Cosyee/docs/architecture/stage4-7-plan.md)第四批末尾。开发期间“现状”一栏在 engine-next 的 `docs/engine-v2/target/` 副本里维护，本文件是实现副本。

**现状**一栏只能填以下四种：按图实现、部分实现、未实现、不在本阶段范围。“位置”写仓库相对路径和行号。“说明”写偏差原因：本方案有意推迟的，引用方案原文；属于实现偏差的，写明差在哪里。位置相对 `server/src/`；按图实现是静态对照，不等于实测验收。新增或调整模块时同步更新，最终逐条核对并在上线清单列明偏差。

### 偏差判定

- **计划推迟**只认方案明文。方案第 20–25 行列出“Go supervisor、搜索计时”和“新的跨机授权、正文导出、自动过期”，不能据此把下表的结构差异一律认作有意推迟。
- **已完成清理与接线**：新引擎/新用量开关、旧主会话执行器、旧用量写入、七家旧委派后端类、旧进程池（`AcpPool`/旧 `CodexPool`）与旧翻译执行器均已删除；六家账号连通性测试、新用量账本（A13）与统一文本工厂（A16）已接进 `server.ts`。清理旧入口不等于完成统一编排（A1 仍分散）。
- **未安排**：下表其余未明确排期的结构差异按目标图保留，不因旧实现改变目标，也不由此新增开发范围。
- **实际回归**：B4/B8 中 Claude 相对 main 的未读引用遗漏已修复。其余引擎未增加回注；未满足目标图的部分仍标“部分实现”。

## 总图

| 编号 | 层 | 模块 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|---|
| A1 | L1 | 触发入口 | UI/API、用户操作、模型工具、上下文阈值、缓存与闲置、发送前检查、定时、重启，都经同一个编排接口；受理后不再重复检查触发条件 | 部分实现 | claude/manager.ts:2552,4557；features.ts:11 | 旧主会话分支与开关已删除，但各类触发入口仍分散在 Manager、调度与 HTTP 路由，未收敛为单一编排接口。 |
| A2 | L1 | UI/API 查询 | UI/API 只经 Session 读取汇总状态 | 部分实现 | sessions.ts:477；session/store.ts:128；server.ts:413,417 | 生产使用旧 `sessions.ts` 与 `session/store.ts`（统一会话绑定/配置/来源存储），尚未建 `session/index.ts` 汇总门面；UI/API 列表与详情仍分散直读 Manager 与旧查询。 |
| A3 | L2 | Session | 汇总各领域服务的状态，对外提供统一视图；Session 长期保留，与 CLI 不是一一对应 | 部分实现 | sessions.ts:477；session/store.ts:128；server.ts:413,417 | `session/index.ts` 尚未建立；生产由 `sessions.ts` 读转录、`session/store.ts` 管绑定/配置/来源，各领域状态尚未收敛为统一 Session 视图。 |
| A4 | L2 | 会话协调器 Coordinator | 由 Manager 收敛而来，负责生命周期、安全点、压缩、交接、恢复 | 部分实现 | claude/manager.ts:820；engine/host/mainEngine.ts:124；engine/runtime/session.ts:80 | 已有 Manager、MainEngine、Runtime Session 分别承担生命周期、安全点、压缩与交接；缺单一独立协调器收口。 |
| A5 | L2 | 信箱 Mailbox | 统一调度消息，安全点期间暂存，之后释放 | 部分实现 | engine/runtime/heldQueue.ts:52；engine/host/mainEngine.ts:280,339-340；collab/mailbox.ts:8 | 已有安全点暂存/释放（`HeldQueue`）和跨机信箱；缺全链路统一的本地+跨机信箱调度层。 |
| A6 | L3 | 主子委派 | 主子会话结构相同，委派关系记在 SQLite，底层 Agent 不感知主子身份 | 部分实现 | delegate/phase3-jobs.ts:48；engine/spec.ts；delegate/store.ts:100-144 | 委派关系已持久化，运行层、资源层、用量账本与七引擎适配器已改由单一映射函数 `buildSessionSpec` 生成的 `SessionSpec` 驱动，底层驱动不再按 `kind` 感知主子身份（仅 `claude/history.ts` 保留旧持久化目录回退）；协议和压缩工具已部分归位，名单与主会话能力分别来自 `MAIN_ENGINES` 和 `ADAPTER_DECLARATIONS`。窗口策略待宿主接线；`Phase3Jobs` 未接生产。 |
| A7 | L3 | 会话纪要 | 由所属服务维护；压缩、交接、重启恢复都复用它，不另存副本 | 按图实现 | notes/store.ts:31；engine/host/decisions.ts:86-93 | 纪要由所属服务保存，压缩后重读；整理能力差异见 B5。 |
| A8 | L3 | 提示词 | 独立服务 | 部分实现 | systemPrompt/assemble.ts:13；claude/promptStore.ts:1 | 提示词装配与存储分开，未统一版本表。 |
| A9 | L3 | 能力 | 独立服务 | 按图实现 | capabilities/service.ts:31 | 独立能力服务。 |
| A10 | L3 | 权限 | 独立服务 | 部分实现 | toolProfiles.ts:81；capabilities/service.ts:31 | 工具权限与能力判断分散。 |
| A11 | L3 | 当前占用 Context | 与 Usage、Account 分开 | 按图实现 | engine/runtime/session.ts:339-368 | 当前上下文由运行时单独维护。 |
| A12 | L3 | 官方额度 Account | 与 Context、Usage 分开 | 部分实现 | usageService/facts.ts:10；usageService/intake.ts:22 | 官方额度事实仍向用量投影，未完全分离。 |
| A13 | L3 | 请求计量 Usage | 计量后分流：明细进存储，另出长期汇总 | 按图实现 | autoUsageBooks.ts:19；server.ts:2609；usageService/ledger.ts:94 | 已去掉开关与 adopt，生产唯一写入新账本 `usage-v2`，旧账本后台只读导入；打不开时报「用量账本不可用」不阻塞主链路。 |
| A14 | L4 | Agent Engine | 内部由 Runtime 接 Driver，Driver 接 CLI；Runtime 管输入、轮次、事件、用量和执行状态的持久化 | 按图实现 | engine/host/assemble.ts:101；engine/runtime/store.ts:128；engine/runtime/session.ts:80 | 旧主会话执行器与七家旧委派后端类已删除，全部经统一 Runtime + Driver 运行。 |
| A15 | L4 | 决策引擎 Decision Engine | 独立判断，生成交给辅助模型 | 按图实现 | decisionEngine/service.ts:54 | 决策职责独立，辅助生成接线见 A16。 |
| A16 | L4 | 辅助模型 | 承担生成 | 按图实现 | translate/auxiliaryText.ts:54；translate/engineText.ts:43；server.ts:971,1245,2556 | 生产已接入 `createEngineTextFactory` 与 `runAuxiliaryText`，旧翻译执行器（`translate/{claude,codex,pi,acp}Runner.ts`）已删除，文本任务一律拒绝工具权限请求。 |
| A17 | L4 | 存储 Storage | 与执行适配并列：全局库、会话库、文件、可选归档 | 部分实现 | storage/v1/index.ts:1-4；autoUsageBooks.ts:19 | 已有 `storage/v1` 异步存储并承载 `usage-v2`；缺全局配置、会话、账号、协作、调度等物理库统一接入。 |
| A18 | L4 | Usage 明细冷热库 | 热库保留滚动 24 小时，再按月转入冷库，冷热合计保留 90 天；汇总库长期保留 | 按图实现 | usageService/ledger.ts:94；usageService/copyArchive.ts:41；usageService/partitions.ts:8 | 新账本已默认启用，具备 24 小时热库、按月冷库复制与长期汇总路径；生产仍只复制不清热，物理清理未启用。 |
| A19 | 旁路 | 可观测性 Observability | 横跨各层采集，包括健康概览、异常提醒、AI 诊断；不能成为执行的关键依赖 | 部分实现 | observability/query.ts:55-68；engine/host/evolveMonitor.ts:25 | 诊断仍是固定模拟；主会话工具监控只保留结构摘要和错误类别。 |
| A20 | 跨层 | 切换引擎类型 | 保留 Session ID；在安全点整理并持久化交接内容，目标确认接收后才切换绑定，失败时保留原绑定和交接记录 | 部分实现 | claude/manager.ts:5027-5081；engine/host/application.ts:206-226 | 已结束回合也受保护，旧实例退出后仅空草稿可改绑；有历史禁止原号换引擎，交接另建 ID，缺目标显式确认；本批未安排完整同号交接。 |

## 压缩与主子协作时序

| 编号 | 步骤 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|
| B1 | 委派与通知 | S1 委派 T1，D1 执行完后 R1 存库，以摘要通知 S1；S1 再委派 T2 | 按图实现 | delegate/jobs.ts:4875-4906；delegate/store.ts:83-144 | 结果与通知分开持久化，按引用取回。 |
| B2 | 受理落库 | 压缩请求先落库再处理 | 按图实现 | engine/consumers/compaction.ts:110-145；engine/host/mainEngine.ts:293-355 | 先保存受理状态再推进。 |
| B3 | 安全点 | 只等主会话的安全点，不等子会话；新消息进信箱暂存 | 按图实现 | engine/consumers/compaction.ts:145-206；engine/runtime/heldQueue.ts:52；engine/host/mainEngine.ts:677-683 | 主会话安全点暂扣输入，不等待子任务完成。 |
| B4 | 读取状态 | 读会话纪要、接力重点，以及子任务状态（T2 进行中、R1 未读） | 部分实现 | engine/host/mainEngine.ts:237-251；delegate/jobs.ts:1300-1305 | Claude 在重建上下文时读取本会话已送达未读引用，保留运行中与恢复中清单；未单独在整理前做完整快照，另三家维持原行为。 |
| B5 | 整理纪要 | 压缩与交接共用整理能力 | 部分实现 | notes/prompts.ts:5；claude/handoff.ts:8 | 整理与交接提示仍分开，未安排统一。 |
| B6 | 快照落库 | 快照落库之后才执行 CLI 原生压缩 | 部分实现 | engine/consumers/compaction.ts:289-300、343-350 | 压缩前已存最小阶段记录，不是完整快照。 |
| B7 | CLI 原生压缩 | 调用 CLI 自带的压缩，不另扩展 CLI 自发压缩的分支 | 部分实现 | engine/host/mainEngine.ts:303-307 | Agy 仍用宿主轮换兜底，非全引擎原生压缩。 |
| B8 | 重读并注入 | 重读最新纪要和未读结果的引用（T2 已完成、R1 仍未读）后注入 | 部分实现 | engine/host/mainEngine.ts:201；engine/host/mainCompaction.test.ts:96-134；delegate/store.ts:100-144 | Claude 在重建上下文时按未读 `result_id` 回注引用（不带正文、不重复通知）；其他引擎未新增回注。 |
| B9 | 恢复调度 | 恢复调度，信箱释放暂存的消息 | 按图实现 | engine/host/mainEngine.ts:262-286；engine/consumers/compaction.ts:388-406 | 恢复时释放暂存消息，交接或停止时延后。 |
| B10 | 子会话不受影响 | D1 在主会话压缩期间继续执行，R2 存库后以引用交给主会话 | 按图实现 | delegate/jobs.ts:1262-1279、4875-4906；engine/consumers/compaction.ts:145-206 | 子任务独立推进并保存结果；压缩后引用可发现性另见 B8。 |
