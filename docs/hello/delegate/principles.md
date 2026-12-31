---
paths:
  - server/src/delegate/
  - server/src/claude/manager.ts
  - server/src/uiDesign/assets/SKILL.md
  - server/src/uiDesign/assets/references/static-ui.md
  - server/src/engine/host/appTools.ts
  - server/src/engine/host/delegatePolicy.ts
  - server/src/engine/host/delegateBackend.ts
  - server/src/engine/runtime/common.ts
  - server/src/engine/runtime/operations.ts
  - server/src/engine/adapters/codex/pool.ts
  - server/src/agentCommand.ts
  - server/src/agentApiCli.ts
  - server/src/browser/cli.ts
---

## 概要

- `agentSchemas.ts` 是 AgentList、AgentStart、AgentAppend、AgentCancel、AgentResult 的参数定义，`mcp.ts` 按可用角色和通道生成工具。提示词的 `delegateGuidance.ts` 直接引用无运行时依赖的 schema，不能反向加载 MCP、角色或纪要目录，避免初始化循环。`appResources.ts` 按会话下发，`appTools.ts` 和 `agentRoute.ts` 在执行时重新区分委派与独立信箱。

- 一次后端尝试由 `attempt.ts` 的 `RunAttempt` 持有控制器、实际账号、模型、用量点数与工具集合，重试时重新创建；`runOptions.ts` 只组装运行数据。`browserCaller.ts` 的 `AttemptBrowserCaller` 补登记进程调用方，异步归还完成才注销。`usage.ts` 的 `handleUsage` 供普通请求和压缩共用，先记账再核对代次；压缩只更新最近上下文，不统计峰值或触发提醒。

主会话固定只走 Cosyee 委派（原生子代理模式已移除）：永久禁止原生子代理工具，只允许 主会话获准使用的五项 Agent 工具；无可用路线时说明原因，不回退原生。分工由提示词约定，不新增工具拦截。用户明确分工优先。主代理可直接定位、局部修改和常规验证，也可只委派一步。耗时且可独立并行的工作、独立复核优先委派。

- `AgentList({})` 返回可用角色、目标资源和容量，不查任务进度。`AgentStart` 默认按 `type` 异步委派，必传 `description`、`prompt`；收到 `accepted` 后保留 `session_id` 和 `task_id`。独立会话须显式 `mode: independent`，见 [会话间消息](../collab/session-send.md)。
- `AgentAppend` 对运行中的子会话必须提供原 `task_id`，结束后省略任务号才会发起新工作。`AgentCancel` 同时核验两个编号，取消请求不证明停止或回滚。终态通知不含正文，凭 `result_id` 调 `AgentResult`，按返回的 `offset` 读到 `eof`。

- 深度调研必须委派：用户要求深入调研、系统追踪跨模块调用链或交叉核实多条线索时，先交给启用的调研角色，途中升级带上已有线索。连续搜索只提醒判断深度。无可用调研角色只报告该部分受阻，继续独立工作。research 只读，逐项交回相对路径、起止行、关联和未知项。implement 按方案实现并自测。verify 独立审查和实测回归，列明未测项，性能敏感时给出条件、规模、基线、目标和前后数据。主代理审关键 diff 与证据决定交付或整改。
- `appResources.ts` 从 DelegateJobs.eligibleAgents 获取角色，工具枚举、指引和角色说明使用同一授权事实。`renderGuidance` 按实际角色名和职责生成分工，不从静态模板补角色。`resume.ts` 按保存的精确角色名重新查询并复用 `permittedAgent`，角色已删除、停用、无能力证明或与只读范围冲突时中断，不用占位定义续跑。跨机恢复同样保存角色名，机器另由信箱和路由记录定位。
- Evolve 同步保留用户定制。guidanceTemplate 和 agentPromptText 分别校验分节与主段深度调研要求、角色职责和只读限制，不兼容、损坏或缺失时按文件回退出厂，通过既有 reporter 按版本去重提示，不写回用户文件。修改出厂提示词时同步 assets/prompts 和 texts.ts 常量。

- 上下文只给干活所需的基本信息；主会话的编排类规则、记忆不带给子代理。
- 瘦身是「减负不减能力」：影响能力的 skill / MCP / 工具保留，只去掉纯噪声（重复规则、坏 hooks、无头下无意义的交互/定时/推送类）；能力类改按需加载而不是删。
- 委派使用主会话明确授权的技能。正文来源限内置插件及管理包、`~/.agents/skills/` 与当前项目的 `.agents/skills/`。扫描到的原生目录不会传给子代理。子代理执行前及重启恢复时以主会话绑定的项目、账号、策略和文档版本复核。没有许可既不探测文件存在性，也不以空技能继续。自动附带的知识技能仍遵循专用规则。Codex 委派使用独立目录。详见 [技能](../engine/skills.md)。
- 工具用各后端自带，只禁编排 / 交互 / 定时类；MCP 只同步主代理有的（不给编排 MCP）；拿不到用户 MCP 的后端（独立账号目录）要补上。内置 skill 自包含，脚本自己发现本机服务；子代理可操作内置浏览器。
- 工具、MCP、skill 关联考虑：传入的 skill 依赖的工具或 MCP 子代理必须有。
- 内置命令由 `agentCommand` 统一生成。PATH 有 Node 时用 `node "<绝对路径>.mjs"`，否则保留 sh 包装。Windows PowerShell 直接打开无扩展名脚本会弹出应用选择器，批处理还会拆开参数中的 &。生成时把 agent-api.json、项目分节资源目录等路径写入脚本，显式环境变量优先。委派展开 hello 的 bang 行时校验插件路径并直接传参给 Node。Codex 事件按实际 shell 标为 PowerShell、Cmd 或 Bash。
- hello 自动注入：research / verify / implement 在工作区有 `docs/hello/index.md` 且 hello 开关开着时自动带上 `cosyee:hello`（`format.ts` `AUTO_HELLO_AGENTS`、`agentResolution.ts` `resolveSkills`），找不到时静默跳过。只读子代理不改知识库，在报告末尾写 `## 知识库不符`；宿主在 `AgentResult` 末页的 note追加提醒（`helloMismatchNote`），存档原文不改，由主会话核实后更新。
- `job.ts` 的 `JobTable` 独占会话内任务数组，落盘和通知直接读 `all`。`conversationId` 标识子会话，`taskId` 标识一次工作，界面调用先查 `toolUseId` 再查别名；新建和恢复共用 `initialJob`，每次启动用 `resetRun` 换代，暂停、结束和停止共用 `clearRun`。后端会话编号另由持久化映射维护。
- 执行循环：`turn.ts` 的 `runTurns` 取队列项、准备提示和路线、逐次尝试、判断结果、重试或交接。每次发送前检查占用并按需复核技能；正常返回和抛错都先区分失效、排空和打断，额度更新核对原租约。`finally` 等异步浏览器清理结束后再清本次控制器和计时器。
- 排空与孤儿检查：`drain.ts` 的 `DelegateDrain` 管观察名单、报告、超时和排队放行。正常落定等刷盘，取消则放行并通知恢复，关闭只放行。暂停在唤醒等待者前保留 `job.queue` 中尚未发送的追加，普通启动提示和内部压缩消息不入追加队列，终态后续聊的首条例外。已取出但尚未交给后端的追加仍计入快照和未送达统计，暂停时按合并前的原项放回队首。已交给后端的追加只在没有会话时放回，已经显示过的原文不重复显示。`orphans.ts` 的 `OrphanChecks` 在结束监控前取独占进程，两次快照返回后先检查关闭和删除状态，再复核独占；关闭后不新增计时器、不再上报。只上报脱离进程树的残留，不杀进程。
- `finish.ts` 的 `DelegateFinish` 管关闭标志、静默停止去重、自然结束、停止和暂停。完成、出错和停止在唤醒等待者前清掉排队标记、控制器和仍显示的排队提示。停止、强制暂停可延迟归还名额，账号占用仍等后端退出。关闭先刷盘，静默停止保留运行状态供重启恢复。
- 重启扫描先由 `DelegateRecorder.isControlledOwner` 检查引擎 `managed_sessions` 和委派库 `controlled_owners`，受控任务不能进入普通会话恢复或补投；不再另开 Hub 数据库接管历史任务。
- `resume.ts` 的 `DelegateResume` 管重启恢复和取消排空后的续跑。空闲续接和恢复都用当前获准角色构造执行提示，不回退到历史角色。批量置为恢复中后再逐个读记录，每次等待后先核对本次恢复令牌，再复查关闭、任务状态和排空。暂停立即作废旧执行代，恢复等待期间旧回调不能抢跑或重新暂停任务；远端区分接回旧轮和投递待发输入（见[跨机信箱](../collab/mailbox.md)）。无会话重跑前重新授权并读取技能，指定账号不匹配则中断。所有续跑都经 `DelegateExecution.start`。本地有 `pendingInitial` 先发本代原文，否则有会话发恢复提示、无会话重跑原任务；再按启动时的队列发送追加，包括等待读记录或上下文时新收到的消息。中断、停止或出错时用 `unsent_messages` 列出未送达的追加，静默关闭除外。
- `Manager.recoverInterruptedDelegates` 启动扫描普通会话的 `running/resuming/paused` 和待投通知，不等用户打开。跳过受管归属，已有任务表只查补投，不重复启动。仅未读不重投，见[通知与显示](send-display.md)。
- `AgentStart` 和 `AgentAppend` 返回受理前严格刷盘；失败只表示保存未确认，先核对，不盲目重提。终态后 `AgentAppend` 沿用子会话但换 `taskId`；恢复和同代追加不换号。`pendingInitial` 标记本代首条仍待发送，正文取 `prompt`，后续按 `followUps` 原序恢复；`visible: false` 表示已展示，不等于已送达。
- `pendingFollowUps(job, true)` 保留排队、已取出未交付及本地已交付但仍等新会话编号的输入。换号迁移尚无新会话时仍保留在途输入；迁移绑定和队列快照同事务更新，取得新会话号再一并登记、移出。`saveTail` 串行提交异步快照，防旧写覆盖新状态。后端执行与本地落盘不是同一事务，崩溃恢复不保证恰好执行一次。
- 委派模块拆分：`jobs.ts` 负责装配、公开入口和变化推送节流；`tools.ts` 校验参数与权限并返回异步受理回执，`format.ts` 的 `formatOutcome` 负责返回文字；`updates.ts` 的 `RunNotices` 处理运行提醒和长任务上报；`execute.ts` 的 `DelegateExecution` 同步换代、发路线事件，再依次等前代收尾、浏览器清理、记录、排空和名额。排队和运行分别计时，远端不设运行上限；计时器先核对代次。`job.ts` 的 `clearTimers` 注销看门狗。`routing.ts` 的 `DelegateRouting` 负责选账号、名额、账号占用和换号，工具直接通过 `ToolHost.routing` 查询；`runDefaults` 供选账号和执行共用。`DelegateJobs.callTool` 转调 `tools.ts` 的 `DelegateTools`，后者负责五工具分发、参数校验和执行，通过 `ToolHost` 现查排空、收尾、关闭状态，续聊读盘后复查任务；`jobTypes.ts` 定义共用类型和活跃状态判断，`agentResolution.ts` 供工具和重启恢复共用角色、技能解析及 hello 索引缓存，`server.ts` 从这里引入 `setDelegatePluginDir`；`format.ts` 放文案常量、结果/统计/进度格式化与编号校验；`toolSummary.ts` 放 ACP 工具更新的标题、摘要与错误提取；`persistence.ts`（`DelegatePersistence`）拥有写盘防抖定时器、编号缓存 `idMap`、结果缓存 `results`、已存标记 `savedResults` 与保存失败重试状态，经窄接口与 `DelegateJobs` 交互；`store.ts` 负责 SQLite 存储及快照/索引 JSON 解析，`record.ts` 负责过程记录与旧目录只读回读。

## 只读约定与宿主拦截边界

委派、只读智能体和定时任务的只读状态通过 `ResourcePolicy.readOnly` 标记表达（不再改写为 `tools.disableCategories: ['edit']`，避免 CodeBuddy、Kiro、DSH 因无法校验原生工具类别过滤而启动失败）。宿主在能力范围内尽力拦截写入，不保证拦住原生工具或命令写入：

- 宿主桥（非 Claude 委派）：`readOnly: true` 时自动过滤 `category === 'edit'` 的宿主桥工具；Claude 委派沿用既有行为不额外拦工具；Claude 定时任务只读仍由 `scheduler/spec.ts` 拒绝。
- 提示词：仅当本次为只读时随本轮消息（不进 `systemPrompt`）附带只读说明，同一条只读提示每轮只出现一次，正文已有只读说明的内置只读智能体（如 `Explore`/`Plan`/`research`/`ui-review`）不重复追加；由只读切换为可写的那一轮附带解除说明。
- 复用与失败保护：复用会话时按本次状态重新下发 `readOnly`（`true`/`false`），由只读改可写时 Codex 触发重启以放开宿主桥写入工具（只限委派和定时任务会话；主会话重开启动时停用的工具不重启，否则会报“工具权限尚未生效”甚至被误关）；外部 HTTP 入口传入 `readOnly` 会直接剥离且不覆盖会话已有标记；启动/重启失败或开轮前取消时，仅在还原为更严格（`true`）或已确认消息从未投递、已撤回（`withdrawn`）或已结束时才回滚 `readOnly`，撤回未确认（`unknown`/`pending`/仍在队列或暂扣中）一律保留 `readOnly`。看门狗超时不能等还原：还原排在挂起的启动后面，要靠随后的关闭会话取消启动才能执行，所以先返回超时，还原并入 `trackClosing`，下次续接等它写完。
- 用户/账号/智能体显式配置的 `tools.only` / `disable` / `disableCategories` 仍按既有规则由各引擎校验。不要新增「禁止子代理派下级」类限制。
- 委派策略合成与 `delegateTuning` 续接：`engine/host/delegatePolicy.ts` 的 `delegateResourcePolicy` 统一计算委派 `ResourcePolicy`（`GenericDelegateBackend.resourcesFor` 与权限对照测试共用）。复用会话时即使 `delegateTuning` 已清空也显式传 `tuning: {}`，`runtime/common.ts` 的 `mergePolicy` 按键存在性清空或覆盖（仅键缺省时继承旧值）；`runtime/operations.ts` 的 `configure` 同步落盘 `tuning`，内容实际变化且有运行中驱动时直接置 `s.restart = true`（不看 `enforced`）；落盘失败还原内存（含 `revision`），若驱动已收到改动则立即用会话记录的 `activeResources` 收回驱动资源权限并置 `s.restart = true`（先单独退权限再单独退模型，模型退不回不连累权限；抛错或返回字段错误都只记警告，仍抛原写库错误）；`runtime/session.ts` 仅在 `startFor()` 统一按 `restart && !busy && !unknown.size` 开轮前重建（驱动正在启动时又改设置会记 `launchStale`，接管后转成 `restart`；重建时旧进程已停而新进程启动失败则不再保留 `restart`，下次必定按已保存设置冷启动；记录和队列都没变时，暂扣消息的受信续发资格跟到新进程，且先让换进程期间提交的撤回、换号、新消息执行完再续发，期间暂停则作废（`Session.reload` 是唯一一处；期间预热、再改设置、到达系统消息、撤回后面的消息都不用掉资格）；忙时不打断本轮、结束后由 `pump` 调 `start()` 重建）；重启失败先回滚写库再改内存，回滚写库也失败时保持内存与库一致，两种情况均抛原重启错误。Codex 的 `codexDisabledFeatures` 用 `Map`（`CODEX_FEATURE_TOOLS`）结合 `isLockedTool(t, 'codex')` 忽略关闭锁定工具（`shell_tool`/`view_image`）的 `deny` 项，Agy 的 `agyDelegateEffectiveTools` 同样过滤锁定工具。

## 踩坑

- CodeBuddy 只读会话拒绝并行 Bash 后整轮挂死、进程被毒化 → 取消所有子代理权限限制（2026-11-28）。

## 关键变更

- 2026-11-29 ~ 11-30 用户定：子代理黑盒、skills 全关按名注入、工具用自带只禁编排类。原因：各 CLI 默认加载大量 skills / 插件 / MCP / hooks 稀释上下文，主会话编排规则对子代理是噪声甚至误导。
- 2026-12-03 hello 自动注入从仅 research 扩到 verify / implement，写入规范改为「改了功能就同步维护」。原因：上线后 128 个会话无一次主动调用、知识库无新增——description 只写排查故障，implement 拿不到 hello，「仅主会话可写」的规范主会话又读不到。
