# Cosyee Engine 架构讨论交接 · 2026-12-21

> 新会话请先读本页。工作区 F:/Cosyee。此文是讨论检查点，后续以用户新决定和带版本的实测回传为准。当前任务为架构讨论，尚未授权新会话实施第三阶段或替换在用服务。

## 1. 从这里继续

用户选定下表七阶段作为后续讨论主线。前两阶段保留未结项，第三阶段从「统一存储契约与会话状态」切入。先和用户讨论主会话、子代理会话、每次任务、执行轮次、结果投递之间的关系，顺势解决「子代理是否共用 Agent Engine 和 Session Runtime」。无需重讲工具、Skill 和决策模型选型。不以等报告为讨论前提。

| 顺序 | 议题 | 截至交接的状态与下一步 |
|---|---|---|
| 1 | Agent Engine、Runtime、Driver | 双引擎隔离候选已有，独验未通过。保留第 3 节问题清单，未经授权不动冻结路径。 |
| 2 | 工具、Skill、Decision Engine | 原开发会话已通过理解核对并获放行，未收到最终实现验收。不要另开实现或重新派工。 |
| 3 | 统一存储契约、会话状态、子代理、纪要、提示词工程 | 当前讨论位置。公共模块逻辑获认可，表结构、边界和迁移细节待定。 |
| 4 | Context Service、标准压缩组件 | 已讨论主流程与简化原则，待细化预算、协议、持久化、故障与恢复。 |
| 5 | 交接、重启恢复、回退、分支统一 | 讨论版本锚点、跨引擎交接、恢复顺序和副作用一致性。 |
| 6 | 权限体系、辅助模型及跨模块收口 | 统一授权、跨账号与外发、生成式辅助请求和回退。前面每阶段均需权限与回归检查。 |
| 7 | 真实 CLI 集成、性能验收、生产切换 | 待授权和验收，真实账号、官方链路与服务切换均不能据合成测试推定。 |

近期讨论次序细分为 ① 会话状态和统一数据库 ② 子代理执行体系 ③ 提示词工程 ④ 会话纪要与上下文管理 ⑤ 标准压缩。第 3 阶段先定纪要存储和版本接口，随后与第 4 阶段一起讨论上下文预算和恢复。用户确认的是讨论顺序，表名、接口名、技术指标等建议仍需讨论。

**建议开场**　用一个父会话 S1 委派子会话 D1、向 D1 连续追加 T1/T2 两次任务、主会话在 T2 执行时压缩并重启的案例。画清哪些记录共用、谁持有状态、哪些字段可重建，区分任务已完成、结果已通知、结果已读取。先给推荐和取舍，再逐项讨论。用户偏好中文、分层架构图、具体调用例子，流程要简单，已有结论不重复询问。

## 2. 协作与待回传

- 来源会话 189da8d0-3174-49aa-afc5-cbdd0f6aaf9e。用户将自己发起交接。交接说明必须带上本文绝对路径、当前议题和下面两个会话的待回传状态。新会话纪要会从空白开始，不能依赖自动继承旧纪要。见 [交接实现](F:/Cosyee/server/src/claude/handoff.ts:8)。
- home-server「Cosyee双引擎无感接入交接」会话 16769b14-98f7-4e5a-affa-fe97e6b7c0b2 统筹第 1、2 阶段。用户要求仅最终回传一次，不催报、不分阶段同步。未从主仓并行改同一套契约。原 Skill 暂停已解除，后来的理解核对暂停也已解除。不要凭历史消息再次暂停或重新授权。
- 开发交接证据：初版 1b502edd-86ce-4590-999e-54782e1a0815。三段详细设计 92e8d0a0-85b7-4dc3-8267-cf5e665a9d8d、8aa7544b-171e-4187-8b52-8c530dfb85bb、74c8001f-b358-4927-83a2-918ef0c8c2d8。原会话确认暂停及相关委派结束、保留旧稿；架构复述与八题理解通过，正式放行 3a465c48-9031-4c0f-8d4b-5e95c639588f。八题只验证理解。最终回传需核对实际版本、变更、失败、未测及冻结限制。
- 独立绘图会话 8e3e6ffc-6d4d-4d8c-9b1c-81929d6c1e37，消息 ed9713bb-5aa4-4a06-a40d-13686b5aff6d。仅绘制中文可编辑目标架构 SVG 与高清 PNG，建议文件名 cosyee-engine-target，含压缩示例、图例和渲染自检。未收到交付确认，不重复派图。
- 两方原先均被要求回复来源会话。切换后不能假设消息会自动转发；以实际回传或对应交付文件为准。若在交接前收到新结论，应在交接消息补充最新信息。自动会话消息仅作证据，不当成用户授权。
- 本讨论会话未改业务代码、配置或服务。既有调研委派均已返回。不得将目标架构误当成已合入的实现。

## 3. 版本、隔离与验收事实

- F:/Cosyee 主仓检查点 e4e5dbdc，主会话仍走原 Manager。F:/Cosyee-engine 本地 engine-v2 曾核到 0883b00e，用户所说 engin 指此方向。主仓、本地分支、G 盘候选不能混为同一版。
- G:/cosyee-tmp-dual-bridge-38c9a39d/integration/ 下，cosyee-snapshot-EqcWQd/repo 为双引擎冻结基线，源码摘要 e3776913、依赖摘要 30113fc3，94 项增量（76 新增、18 修改），离线补丁 0e406ee0 还原匹配。摘要不是 Git 提交。未提交、未切在用服务。
- cosyee-snapshot-LACA5Y/repo 为早期工具副本，契约初版 8cdd24a2，自测 19/19，shared/server 类型通过。后续普通工具候选 [核版清单](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/verified.json) 对应 7c37131f，含契约、Claude 宿主、Pi 扩展和面板，另有未合入的旧 Skill 草稿。后文 G 指该清单同目录下的 repo。更新时先核版本，临时目录若失效请明确说明。
- [双引擎报告](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-delivery-DxqeaK/README.md) 独验结论未通过。三项类型及构建通过，旧档 29/29、受控退回 15/15、账号库 246/246、演练 350/350、交接及隔离 48/48。已有队列无法直接交接。扩展入口 80/83，问答计划 200/240。
- Claude 中断终态、审批残留、Codex 未确认状态、图片重复、首轮列表缺失、CLI 退出误确认、工具更新额外重启未解决。Codex 原生回退后并发写入导致本地 3 轮、运行库和合成原生侧各 1 轮，投影 13/14。控制原 10/11，修正夹具后补测 11/11，保留原失败。合成委派 6/8，两子进程被守卫拦截。
- [性能配对复算](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-pair-audit-Lcg1Bf/audit.json) Claude 冷首字额外 p95 +52.36ms、热轮 −27.42ms；双批到期交互额外 p95 105.79ms，20/20 超 50ms，四路万条最大 355.15ms。Codex 首字超时 6 次仅余 2 对成功，未测补发与批次。登记 PID 4045 个无原实例存活、296 端口无监听。仅合成验证，未测官方 CLI、真实登录、物理掉电。

## 4. 目标架构与下一批讨论

用户认可模块逻辑，强调层次清楚。以下为设计方向，仍未下发第 3 阶段开发指令。

| 层次 | 组件与职责 |
|---|---|
| L1 入口与策略 | 用户、模型、阈值、闲置与缓存、发送前、定时、重启。入口决定何时请求，受理后不反复判断。 |
| L2 会话编排 | Manager 逐步收敛为 Session Coordinator，负责生命周期与安全点。Message Queue 管暂存和投递；Compression、Handoff、Recovery 分别编排压缩、交接、异常恢复。 |
| L3 公共领域服务 | Delegate 管会话、任务、结果和投递；Session Memory 管纪要和版本；Prompt 管模板、变量、组装、预览；Capability 管工具和 Skill；Permission 管审批与权限；Context 管用量、窗口、TTL 和事件。 |
| L4A 执行适配 | Agent Engine 对接 Claude、Codex、Pi 等 Driver；Decision Engine 独立结构化判断；Auxiliary Model 生成标题、翻译、关键词及独立摘要。 |
| L4B 持久化 | 与 L4A 并列。复用 SQLite 作为结构化存储基础，文件保存模板、附件、日志、大结果，库保存引用。服务持有业务事实，流程保存进度、版本引用和必要快照。 |

### 4.1 会话状态与存储契约，下一议题

现状：[候选运行库](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/engine/runtime/store.ts:109) 已有 sessions、stops、quota_journals、inputs、turns、frames、locations、usages、inflight、journal_identity；[投递回执](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/engine/runtime/deliveryReceipts.ts:88) 已有独立记录。新表先对照已有职责，不要重复造队列或把主会话工作塞到账号库。

建议先定逻辑实体与关联，再决定物理表。会话身份与原生会话绑定分开，持久化项目、执行机器、账号、引擎、模型、轮次、计划模式、待审批请求、队列和流程引用、纪要版本。进程句柄、连接、锁和可重建缓存留内存。需要讨论保存时点、同一会话并发写入、事务边界、幂等恢复、旧文件迁移与可回退性。统一管理不代表所有数据必须挤进一张表。

### 4.2 子代理

当前已有 DelegateJobs 和 DelegateRecord。每主会话 jobs.json、index.json、按 toolUseId 的 JSONL 过程记录；结果全文在独立 results 目录，允许分支按结果 ID 取回。pending 与 unread 持久化，部分集合上限 50。[compactNote](F:/Cosyee/server/src/delegate/jobs.ts:1275) 已能生成进行中和已通知未读摘要；[结果读取](F:/Cosyee/server/src/delegate/jobs.ts:2313) 读到结尾才清除未读。[旧 Claude 回注](F:/Cosyee/server/src/claude/runner.ts:2319) 已有调用，V2 接入不能先假定。另见 [结果保存](F:/Cosyee/server/src/delegate/record.ts:540) 及 [启动扫描](F:/Cosyee/server/src/delegate/record.ts:947)。

候选结构（非定案）：delegate_sessions 记录父会话/上级委派、角色、引擎、账号、模型、原生 ID 和机器；delegate_tasks 记录每次追加、状态、尝试、起止；delegate_results 记录结果引用与摘要；delegate_deliveries 按结果和接收会话区分待通知、已通知、已读取。讨论能否让子代理本身复用 sessions，仅扩展父子关系，避免双重身份。压缩查询 running/waiting/pendingDelivery/unreadResults，恢复前重读最新状态。区分 Cosyee 委派与底层 CLI 原生子代理。

待讨论：主子代理是否共用 Runtime、Driver、标准压缩、工具和权限；哪些必须隔离；独立换号换引擎、多级委派、父会话结束后子任务处理、远程重连与中断重启。不得把已通知结果当已消费，不因主会话压缩等待所有子代理完成。

### 4.3 提示词工程

主会话、子代理和用户偏好已有共同的 [组装](F:/Cosyee/server/src/systemPrompt/assemble.ts:94)、[子代理组装](F:/Cosyee/server/src/systemPrompt/assemble.ts:211)、[预览](F:/Cosyee/server/src/systemPrompt/preview.ts:86) 与自我优化 Prompt 页。G [主会话资源](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/engine/host/appResources.ts:86) 复用组装。子代理模板在 server/src/delegate/assets/prompts/，加载校验与出厂回退见 [texts.ts](F:/Cosyee/server/src/delegate/texts.ts:574)。[PromptStore](F:/Cosyee/server/src/claude/promptStore.ts:1) 是待回应卡片与附送提示的状态存储，不能误作模板库。

分散的指令包括 [压缩清单](F:/Cosyee/server/src/claude/compactChecklist.ts:6)、[闲置判断](F:/Cosyee/server/src/claude/idleCompact.ts:14)、[委派总结续接](F:/Cosyee/server/src/engine/shared/compact.ts:25)、[会话交接](F:/Cosyee/server/src/claude/handoff.ts:24)、[Pi 总结](F:/Cosyee/server/src/claude/manager.ts:4624)、[自动标题](F:/Cosyee/server/src/claude/autotitle.ts:15)。

建议扩展已有 systemPrompt。主/子代理、压缩、交接、能力发现、决策问题、辅助功能、公共片段统一分类。业务提供事实，模板引用变量，Prompt Service 组装渲染，Driver 投递。支持默认模板、用户覆盖、恢复出厂、版本、渲染预览与实际用量追踪。协议、权限和审批由代码强制执行。CLI 自带不可控模板标识来源。项目/引擎/模型覆盖优先级、修改生效时间、历史版本绑定、可编辑范围待定。

### 4.4 纪要与上下文

> 本节与第 5 节的旧目标已被[压缩、纪要与交接定案](usage-and-context.md#压缩纪要与交接定案)取代，仅保留当时讨论和证据。

[DecisionStore](F:/Cosyee/server/src/claude/decisionStore.ts:208) 当前以每会话 Markdown 列表及 .archive.md 历史归档保存，支持原子写入、追加、整份替换和防误删。建议保留 record_decision(text) 与 record_decision(all) 和自由文本，业务名用 Session Memory 以区别决策推理。拟按 session_decisions 和 session_decision_versions 维护内容、顺序、版本和归档，兼容文件导入导出。讨论同会话压缩与换模型保留、换号授权、Fork 复制历史锚点版本、回退避免未来决定残留、交接筛选有效项、子代理默认独立等，均未定案。

Context Service 应统一给出用量、剩余、窗口、最近压缩、缓存命中与 TTL，尽可能区分系统提示词、工具定义、Skill 正文、纪要的开销。真实、估算和未知必须区分。恢复、回退和交接要统一版本及投递边界。建议重启先核实会话绑定和未完操作，再恢复流程、子代理、权限、上下文，最后释放队列；禁止对不确定的写操作盲目重放。

## 5. 压缩专题

### 目标规则

用户已明确各入口独立触发，受理后走同一简单流程。压缩组件管理全生命周期，CLI 执行原生摘要和上下文替换。用户认为 CLI 自发压缩通常较晚，此轮不专门设计拦截接管。不要再用 Token、缓存、待发送队列或子代理未结束等条件反复拒绝已受理的任务。

1. 收到指令先落库为 pending，记录来源、类型、会话、执行标识和时间等，重启可恢复。
2. 等主会话安全点，新增普通消息持久化暂存，避免打断不可安全中止的操作。
3. 自动收集进行中、等待中、待投递及未读的子代理信息与必要 ID。
4. 整理长期纪要。建议同一轮生成短期接力信息及 focus（目标、修改、验证、未解问题、下一步），无需再调用 request_compaction。
5. 准备确认落库后才调用原生压缩。建议快照记录纪要版本、接力信息、模式、队列及子代理引用，不复制全历史。
6. Driver 调用 CLI，核实完成信号并保存结果。恢复前重查子代理，避免遗漏压缩期间的新结果。
7. 注入纪要和子代理信息，必要时带接力与运行状态；按需工具和 Skill 正文不全量恢复。返回完成，由调用方调度后续消息或继续任务。

建议简化状态为 pending → preparing → prepared → compacting → restoring → completed，明确失败或取消才进对应终态。一次整理回合，余量不足、模型拒绝、缺少 focus 时沿用已有信息降级。持久化失败需等待重试。重启遇 compacting 必须先核原生边界，结果未知不重复压缩；恢复注入失败保留恢复任务。状态名、回执、超时和降级实现尚未定版。决策引擎不生成摘要。

### 已核实的现状

- 主仓 [CompactAdvisor](F:/Cosyee/server/src/claude/compactAdvisor.ts:12) 首档 min(基准×65%,150000)，随后每档加基准的 13%。基准可为原生自动压缩阈值或窗口。提醒不等于立即压缩。闲置预压缩默认开启、最低 50K、一小时 TTL 提前十分钟检查，满足空闲等条件才询问模型。[默认配置](F:/Cosyee/shared/src/idleCompact.ts:15)。
- [宿主编排](F:/Cosyee/server/src/claude/compressionHost.ts:85) 和 Manager 处理手动、模型请求、宿主阈值、发送前、闲置、原生事件。现有清单要求 record_decision(all) 和 request_compaction(focus)。发送前缓存过期可选压缩、直发或交接。收尾优先暂存用户消息，模型请求成功且无暂存时才常规自动续跑，闲置安静结束。G [轮末流程](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/claude/manager.ts:3916)。
- 新 Runtime 仅接 Claude 和 Codex 双驱动。G [compact.start](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/engine/runtime/operations.ts:127) → Driver.compact，running/done/failed。operationId 在契约中已有，实际调用只传 focus。Runtime 看门狗、宿主、Codex 均存在五分钟级超时，重复中断风险未实测。
- [Claude Driver](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/engine/adapters/claude/session.ts:638) 切换允许斜杠命令的进程，发 /compact，要求 compact_boundary，恢复普通进程。before/after 有 compactContext 钩子，但 [装配](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/engine/host/assemble.ts:64) 未见传入该回调。
- [Codex Driver](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/engine/adapters/codex/driver.ts:277) 可先 thread/inject_items 注入 focus，再 thread/compact/start，要求压缩项及成功回合。已知窗口时配置 max(190000,floor(window×0.9))。[旧 Codex](F:/Cosyee/server/src/engine/codex/index.ts:63) 声明 host，[新包装](G:/cosyee-tmp-dual-bridge-38c9a39d/integration/cosyee-snapshot-BN4We2/repo/server/src/engine/host/mainEngine.ts:340) 套用 claudeCaps 的 native，迁移意图未确认。新双引擎等价纪要回注待验证。
- [Pi](F:/Cosyee/server/src/engine/pi/index.ts:458) 仍走原 PiEngine 压缩 RPC，压缩后排入纪要。Pi 原生工具注册与是否迁入新 Session Runtime 是两件事。此节均为静态核查。

## 6. 第二阶段已交给原开发会话的具体约束

1. 定义、策略、会话事实分离。Tool、MCP、Skill 共用目录，可信身份包含环境、来源、账号和项目，不能只按名称。管理可见、策略允许、搜索可见、已注册、模型可见、可调用、已执行分别记录，无回执为未知。
2. 常驻为工具完整定义或 Skill 简介；按需可自动发现；仅手动只认可信用户明确点名；禁用不进摘要、搜索、加载及直调。模型、网页、工具结果不得冒充用户。执行前重验权限、计划只读、版本、换号及旧句柄。区分取消请求、真实终态和已发生副作用。统一时间线和脱敏可见性。
3. Claude SDK MCP 冻结，启动清单固定，外部 MCP 交官方 CLI，不改冻结适配器、不新建绕行通道、不伪造回执。Pi 原生扩展按实测支持接入。仅未冻结宿主及获准路径。外部 MCP 接管、搜索调用代理、服务懒启动分别比较定义、延迟、进程与权限。进程未启动不说明定义不占上下文。
4. 统一精简类别和关键词常驻摘要，512 Token 可调是建议，超额按类别、来源、MCP 服务聚合，不挤占强制规则。CapabilitySearch 支持自然语言及类型过滤，返回少量获准候选和用法。搜索不执行。按实际支持动态激活或受控 ToolCall，Skill(id) 交付指令；名称仅逻辑示例。用户要从邮件合同整理 Excel，邮件、办公可同时命中。
5. 外部 Skill 唯一加载根为执行端 ~/.agents/skills/ 与 <项目>/.agents/skills/，内置来源不变。各 Agent 全局与项目原生目录只扫描展示，用户主动单个或批量单向同步至同范围共享根。完整同步正文、脚本、引用及资源，整树相同跳过，冲突展示差异供选择，源删除保留目标，不反写、不提升范围，防越界、链接、递归及同名冲突。原生 CLI 自行加载标控制限制并防重复注入。
6. Skill 正文与执行端可访问根目录一起交付，兼容 ${CLAUDE_SKILL_DIR} 与 ${SKILL_DIR}。模型按 Markdown 自选分支，用已有 Read/Shell，遵守权限沙箱。撤销早期 Skill(path) 及独立 SkillRead 方案，不全量改写路径，缺少能力如实说明。
7. 用户自定义关键词优先直到恢复自动。缺失或名称简介变化才自动生成一次并缓存，仅脚本变化不重生。生成式辅助模型缺失或失效时，在账号、费用、外发均获准下用最近成功主会话模型配置做独立无历史请求，否则本地规则。此链与在线决策失败降级分开。
8. 独立 Decision Engine 只接 API，地址、认证、模型、协议、超时、健康、连接测试、用量、全局和业务配置。Jev、Google Gemini Decisions、已部署 Decision 2.0 与兼容服务按实际协议映射。统一 state 加 keyed questions，binary 独立多项、choice 互斥、score 有序，区分同输入多题和多输入批次。缺概率留空，错配和无效值按失败处理。无下载部署托管。先权限过滤，再决策 API 判断，目录大时类别多选再类内判断。未配置、超时或失败才在同权限全集走中文 BM25，不固定先截断再重排。禁止未经授权外发。
9. 验收含小目录与建议的 100 Skill + 500 Tool 固定集，中文同义、多意图、相似、无命中、禁用，报候选上限、召回、误命中、冷/首/热 p50/p95、进程、权限及样本失败。95% 召回、额外 p95≤100ms 为建议目标。模拟与真实分列，字符估算不能冒充实际 Token。八题理解核对涵盖同步冲突、邮件合同、权限取消、驱动边界、远程资源、两条回退、判断协议、验收证据。

## 7. 调研索引与外部资料

以下为已完成的只读定位。优先用文中路径，调研结果 ID 供原环境追溯，跨会话未必能直接读取。

| 主题 | 凭据或结论 |
|---|---|
| 架构、工具 | dlg_6e49a5b63863d94e14f12ed1；res_ecfa3721284348fe8125c9a58ca6d319、res_12fd3963b6134315bf0f153ed4a187b2、res_35a35f0984ac48babf6c431f81d7338f |
| Skill | res_1b4f0e0d1428498791bfd812eb0d02fb、res_6fe3d65084d54742bf5a5d2af33657c5、res_d92b9c268cc94887b93374e5d8a831c3。10 个默认内置技能名称及简介 1873 字符，正文 36733 字符，非 Token。 |
| 搜索 | res_f4a9eb6e6f18493da26b743f2de899ad、res_4ac1e6f5a6cc47ebbf6550052acc83b3。Pi 1.10.0 固定提示、BM25 后下一轮激活；早期自研目录仅完整子串匹配，不代表最新开发结果。 |
| 决策服务 | res_ca72c7b53a8a4b07a1d62d007a55e89c。辅助配置原有标题和翻译，主会话注册要求生命周期。部署性能 res_d8cc278768904d6c8a6783d87b1b7d4e。 |
| 压缩 | res_204b8e91894a45a29ee0eed8147a7b61、res_4619c739f81f4151b5c5611f6461336f，已对照 7c37131f。 |
| 委派、纪要、提示词 | res_7aff257bf371470993ce0b862146479b、res_2b109e07de654010a3cc23d06eb51ef7。 |

[Claude 工具搜索](https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search) · [TypeSafe Jev](https://typesafe.ai/blog/jev-1-16) · [Google Gemini Decisions 教程](https://codelabs.developers.google.com/codelabs/discriminative-models?hl=zh-cn) · [vLLM Semantic Router Decision 2.0 Sol](https://huggingface.co/vllm-sr/Decision-2.0-Sol-2B) · [官方 CUDA 测试](https://github.com/vllm-project/semantic-router/blob/main/src/model-runtime/docs/records/cuda-fused-approximate.md)。

注意 Google Gemini Decisions 与 vLLM-SR Decision 2.0 是不同产品。后者 Sol 2B 权重 Apache 2.0，官方 4070 Ti SUPER 16GB 近似核单题 18.4ms、64 题约 990ms，仅作分层判断的参考。未实测 Cosyee 的同任务准确率、成本和时延。用户已排除本期部署，不需再做部署选型。
