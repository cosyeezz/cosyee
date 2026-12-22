---
paths:
  - server/src/storage/
  - server/src/session/
  - server/src/collab/phase3
  - server/src/delegate/phase3
  - server/src/systemPrompt/phase3
  - server/src/phase3/
  - phase3.cjs
---
## 概要

在固定副本根运行 phase3.cjs，参数 storage session mail jobs tools prompt integration perf server。入口依赖上两级 integration 中的守卫和固定凭证。仅用于合成数据，未接入 Manager、正式服务或 CLI。

Storage 提供夹具事务及版本操作。Sessions 是关系唯一写者，通过 relation 为 Phase3Jobs 供数。交接按预期版本和交接标识确认。inspectMail 和 reconcile 只读比较。route 区分旧宿主映射、Runtime 能力和通知时机。createAgentTools 注入 AgentPorts，调用方每次提供可信授权。PromptService 按自然边界装配，实际可见性未知。

PromptService 在 continue 时独立校验角色、引擎、模型和项目，不因授权换代放行。相同授权代次下，静态选项导致正文摘要变化须显式重建；peer 留在动态尾部，工具和技能逐次授权。Sessions.summary 返回前复核 pending、状态和绑定版本，engine.info 的 cwd/model 与配置不一致时拒绝。

Phase3Jobs.turn 按追加记录或可信 JobSources.message 核对任务和尝试，同轮同序重放幂等，跨轮占用由 turn_messages 唯一约束和事务保护。旧夹具已有消息却缺少归属时拒绝打开，不回填。restore 读取结果前和落库前均由 JobSources.legacy 将旧 conversationId/toolUseId 对应到父子会话、任务和尝试；缺映射拒绝。真实消息来源、旧任务映射及外部引擎字段一致性待核。

已组装的会话遇到授权拒绝时，PromptService 清除旧层并保留失效标记，预览和辅助调用不能恢复续用。成功的安全边界组装可替换标记；显式 release 结束该会话的内存生命周期。不要在拒绝路径调用 release。

旧结果映射还必须包含可信 resultId，在读取前及落库前核对。打开旧夹具时，建表和消息归属预检同处保存点，失败回滚结构。该检查不替代正式迁移。

## 踩坑

消息离队且未标记完成时，不能据缺失的 job 重发。任务追加要显式区分纠偏、重试和新要求。取消不等于终止，结果分页按 UTF-16 偏移，越界不能清未读。公共前缀稳定仅指合成请求内容。

## engine-v2 离线兼容边界

- 原 delegate 入口保留前台、续聊指定 agent、技能选项等旧语义。可信适配器只映射能完整表达的参数。映射缺失时由旧入口按原授权处理，执行失败或拒绝后禁止换入口重试。
- deliveryJournal 只记录合成投递证据。唯一投递者提供认证来源及包含目的地的规范化信封。仅首次独立事务提交后执行，成功后记完成。未知保留待核，冲突持久记录，绝不自行重投。
- fixtureWriter 仅约束使用该接口的协作连接。专用连接显式交接，断开后不自动夺权，原始 SQL 仍由宿主隔离。不得用于生产选主。
- PromptService 的 host 由可信装配提供，必须验证真实生命周期事件和调用身份。重启或释放后须重建，禁用合成正文快照。宿主只能记录允许的元数据。
- 旧结果导入只允许无副作用的读取器，可通过 peek 分页读取到末页。不能关闭已读副作用的旧接口暂不接入。
- 此增量没有注册宿主或更改现役队列。隔离验证使用交付目录的守卫入口与目标清单，原固定副本打包脚本不适用于此组合。

### engine-v2 第三轮补充验证

- phase3-offline-host.ts 只用于离线夹具。由装配方独占写入句柄，处理器异常后保留已提交的领取凭证。重开仅查询可信回执，来源、内容或编号不符时拒绝确认。模拟丢回执覆盖关闭与重新打开，进程死亡遗留写者必须由宿主核实后处理。
- 提示适配要求可信授权和释放端口。每次启动先重建，审计只导出序号和阶段状态。旧入口只在执行前选择一次，授权拒绝不回退。
- 消息完成必须独立提交。写者拒绝原生异步回调，仍只允许宿主提供无异步副作用的同步函数。密集轮次检查使用左连接查找缺失归属。
- phase3-supplement.test.ts 与 phase3-bench.test.ts 覆盖合成回执、适配、文件首次打开、双连接锁冲突、双线程写入及登记开销。测试只走交付目录的 round3.cjs 隔离守卫。

### 第四轮宿主接线评审

仅适用于包含完整宿主与 Capability 的 456cf2f9 组合。LocalDualOptions.phase3 可选，默认不注入。装配者通过受信会话上下文提供 scope、AgentPorts 和逐次旧入口许可，订阅登记的中止信号，在释放时取消旧资源。只向非临时、有人值守、携带 Capability 的 Codex/Pi 主聊天提供五工具。旧入口仍走各自原实现，不对执行失败进行别名重试。Agent 工具名称的 read/write 和 mainOnly 分类由 hosted.ts 提供，正式上线前由架构负责人复核同名冲突及角色策略。

- phase3-host.test.ts 使用临时注册表、应用资源解析和合成 AgentPorts。测试不启动正式驱动。Prompt 元数据读取需要独立的实时 permitAudit，正文不对审计开放。
- phase3-lease.ts 只保护临时目录中的协作投递者。宿主在同一库持有唯一投递租约，证据先提交，进程中断后只查回执。Receipt 必须来自已认证的持久处理记录，网络送达不代表已执行。正式 Mailbox 处理器和用户库均未接线。
- 第四轮验证入口为交付副本 round4.cjs。ACP 关闭测试使用独立副本，不向缺少 ACP 全系列的本组合复制驱动。

## 主应用装配边界

- startServer 的进程内 phase3 工厂经 DualApplication 进入宿主，只用于已绑定能力的 Codex 和 Pi 主聊天。默认不提供。不要从 HTTP、恢复记录或模型参数生成工厂。
- 每份绑定必须提供 nativeAgentsDisabled 的实时核验，要求当前驱动实例确已禁用原生委派。仅配置 disable、缺失回执或旧实例状态均不足以确认。不能确认时不得提供绑定，已绑定时拒绝使用。真实实现尚未交付。
- 旧路由仍需 permitLegacy，五工具的授权及原生状态随会话、账号、项目、目录和修订复核。AgentResult 的 authorize 必须可重复查询，读取完成再查一次。写入仍须由真实端口在提交时核实归属与授权，不把调用成功当作投递凭证。
