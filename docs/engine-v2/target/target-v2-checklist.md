# v2 目标架构对照清单

2026-12-23 建立。依据是 [v2 总图](cosyee-engine-target-v2.svg) 和 [压缩与主子协作时序](cosyee-engine-target-v2-flow.svg)，以及 [README](F:/Cosyee/docs/architecture/README.md) 的“分层与责任”一节。用途：后续实现对照这份清单开发，最终验收时逐条核对，见[实施方案](F:/Cosyee/docs/architecture/stage4-7-plan.md)第四批末尾。开发期间“现状”一栏在 engine-next 的 `docs/engine-v2/target/` 副本里维护，本文件是实现副本。

**现状**一栏只能填以下四种：按图实现、部分实现、未实现、不在本阶段范围。“位置”写仓库相对路径和行号。“说明”写偏差原因：本方案有意推迟的，引用方案原文；属于实现偏差的，写明差在哪里。代码基线 `c6d1c64a`，位置相对 `server/src/`；按图实现是静态对照，不等于实测验收。新增或调整模块时同步更新，最终逐条核对并在上线清单列明偏差。

### 偏差判定

- **计划推迟**只认方案明文。方案第 20–25 行列出“Go supervisor、搜索计时”和“新的跨机授权、正文导出、自动过期”，不能据此把下表的结构差异一律认作有意推迟。
- **已安排未完成**：A1、A13 的旧路径和开关清理属主开发 10（方案第 120 行），A16 一次性调用接线属开发 A5（第 110 行）。清理旧入口不等于完成统一编排。
- **未安排**：下表其余未明确排期的结构差异按目标图保留，不因旧实现改变目标，也不由此新增开发范围。
- **实际回归**：B4/B8 中 Claude 相对 main 的未读引用遗漏已修复。其余引擎未增加回注；未满足目标图的部分仍标“部分实现”。

## 总图

| 编号 | 层 | 模块 | 目标 | 现状 | 位置 | 说明 |
|---|---|---|---|---|---|---|
| A1 | L1 | 触发入口 | UI/API、用户操作、模型工具、上下文阈值、缓存与闲置、发送前检查、定时、重启，都经同一个编排接口；受理后不再重复检查触发条件 | 部分实现 | claude/manager.ts:5228-5233 | 入口分散，旧分支仍在；方案主开发10安排“删除旧引擎、旧委派、旧用量写入和新引擎开关”，不等于已统一编排。 |
| A2 | L1 | UI/API 查询 | UI/API 只经 Session 读取汇总状态 | 部分实现 | server.ts:425；session/index.ts:23 | 生产仍走旧 sessions，统一查询未接；未安排全面替换。 |
| A3 | L2 | Session | 汇总各领域服务的状态，对外提供统一视图；Session 长期保留，与 CLI 不是一一对应 | 部分实现 | session/index.ts:23；server.ts:425 | 新汇总层存在，未接生产，不能据此认定查询已统一。 |
| A4 | L2 | 会话协调器 Coordinator | 由 Manager 收敛而来，负责生命周期、安全点、压缩、交接、恢复 | 部分实现 | claude/manager.ts:1388；engine/host/mainEngine.ts:209；engine/runtime/session.ts:1158 | 协调分散，未单设统一协调器。 |
| A5 | L2 | 信箱 Mailbox | 统一调度消息，安全点期间暂存，之后释放 | 部分实现 | engine/runtime/heldQueue.ts:52；engine/host/mainEngine.ts:677-683 | 暂存和释放已有，尚非统一信箱。 |
| A6 | L3 | 主子委派 | 主子会话结构相同，委派关系记在 SQLite，底层 Agent 不感知主子身份 | 部分实现 | delegate/phase3-jobs.ts:48；engine/adapters/agy/driver.ts:121；delegate/store.ts:100-144 | 已持久化，Phase3Jobs 未接生产；Claude、Agy 仍感知委派身份。 |
| A7 | L3 | 会话纪要 | 由所属服务维护；压缩、交接、重启恢复都复用它，不另存副本 | 按图实现 | notes/store.ts:31；engine/host/decisions.ts:86-93 | 纪要由所属服务保存，压缩后重读；整理能力差异见 B5。 |
| A8 | L3 | 提示词 | 独立服务 | 部分实现 | systemPrompt/assemble.ts:13；claude/promptStore.ts:1 | 提示词装配与存储分开，未统一版本表。 |
| A9 | L3 | 能力 | 独立服务 | 按图实现 | capabilities/service.ts:31 | 独立能力服务。 |
| A10 | L3 | 权限 | 独立服务 | 部分实现 | toolProfiles.ts:81；capabilities/service.ts:31 | 工具权限与能力判断分散。 |
| A11 | L3 | 当前占用 Context | 与 Usage、Account 分开 | 按图实现 | engine/runtime/session.ts:339-368 | 当前上下文由运行时单独维护。 |
| A12 | L3 | 官方额度 Account | 与 Context、Usage 分开 | 部分实现 | usageService/facts.ts:10；usageService/intake.ts:22 | 官方额度事实仍向用量投影，未完全分离。 |
| A13 | L3 | 请求计量 Usage | 计量后分流：明细进存储，另出长期汇总 | 部分实现 | usageBooks.ts:35；usageService/ledger.ts:12；autoUsageBooks.ts:22-46 | 旧账自动迁入与完成前核验已合入但未接线；生产仍受开关和 adopt 状态制约。 |
| A14 | L4 | Agent Engine | 内部由 Runtime 接 Driver，Driver 接 CLI；Runtime 管输入、轮次、事件、用量和执行状态的持久化 | 按图实现 | engine/host/assemble.ts:90；engine/runtime/store.ts:100；engine/runtime/session.ts:1562 | 新路径由运行时接驱动和存储；旧入口并存见 A1。 |
| A15 | L4 | 决策引擎 Decision Engine | 独立判断，生成交给辅助模型 | 按图实现 | decisionEngine/service.ts:54 | 决策职责独立，辅助生成接线见 A16。 |
| A16 | L4 | 辅助模型 | 承担生成 | 部分实现 | translate/auxiliaryText.ts:54；translate/engineText.ts:42-63 | 路6统一工厂已合入，生产入口仍待切换。 |
| A17 | L4 | 存储 Storage | 与执行适配并列：全局库、会话库、文件、可选归档 | 部分实现 | storage/v1/index.ts:4；usageBooks.ts:35 | 新存储层当前用于用量，其他领域未统一接入。 |
| A18 | L4 | Usage 明细冷热库 | 热库保留滚动 24 小时，再按月转入冷库，冷热合计保留 90 天；汇总库长期保留 | 按图实现 | usageService/ledger.ts:263；usageService/copyArchive.ts:41；usageService/partitions.ts:9 | 仅指开关开启且 adopt 后的明细冷热与月归档路径；不代表已迁入或完成物理清理验收。 |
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
| B8 | 重读并注入 | 重读最新纪要和未读结果的引用（T2 已完成、R1 仍未读）后注入 | 部分实现 | engine/host/mainEngine.ts:237-251；engine/host/mainCompaction.test.ts:96-134；delegate/store.ts:100-144 | 旧 Claude 在 claude/runner.ts:2326 回注引用。新路径曾漏掉编号，摘要也漏编号时模型难以取回；未发现该遗漏删除结果的证据。修复后合成压缩可按未读 result_id 取回，不带正文、不重复通知；其他引擎不新增回注。 |
| B9 | 恢复调度 | 恢复调度，信箱释放暂存的消息 | 按图实现 | engine/host/mainEngine.ts:262-286；engine/consumers/compaction.ts:388-406 | 恢复时释放暂存消息，交接或停止时延后。 |
| B10 | 子会话不受影响 | D1 在主会话压缩期间继续执行，R2 存库后以引用交给主会话 | 按图实现 | delegate/jobs.ts:1262-1279、4875-4906；engine/consumers/compaction.ts:145-206 | 子任务独立推进并保存结果；压缩后引用可发现性另见 B8。 |
