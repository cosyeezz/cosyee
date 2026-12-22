---
paths:
  - server/src/engine/adapters/agy/
  - server/src/engine/agy/
  - server/src/accounts/agy-env.ts
  - server/src/engine/kit/plan.ts
  - server/src/systemPrompt/assemble.ts
  - server/src/claude/manager.ts
  - server/src/server.ts
  - docs/engine-v2/wiring/C.md
---

## 概要
- 主会话 ACP 不再传 eagerMcpServers。tools/list 仅给核心桥工具附加 antigravity/alwaysLoad，其余走 call_mcp_tool。调用时继续解包内层名称检查实时权限。

以下路径相对 server/src。

- Antigravity CLI 由 AgyEngine 单独启动 `agy acp`，传账号目录参数和环境。Acp 通过管道处理响应、session/update 和反向请求（engine/agy/acp.ts:15）。initialize 后按有无原生 id 调 session/load 或 session/new，只接收已连接且 id 相符的更新（engine/agy/index.ts:168）。配置和写入串行，session/prompt 不等上条响应即可插话，中断发 session/cancel（engine/agy/index.ts:247、engine/agy/index.ts:289）。
- new/load 后将原生 sessionId 登记为 `config/cosyee-main-hooks/<UUID>.json`，内容为本地 hook URL 与宿主 sessionId。目录首次准备时清残留，断连或关闭按 URL 注销，防止旧进程删新登记（accounts/agy-env.ts:233、engine/agy/index.ts:200、engine/agy/index.ts:356）。
- CLI 独立构造 hook 环境。脚本按环境变量与 stdin 的 `conversationId` 查表，[委派守卫](../delegate/agy.md)先放行已登记会话，主 hook（`cosyeeMain.PreToolUse` matcher `'.*'`）再转发。agy 1.5.30 协议下缺省 `decision`（如 `{}`）视为默认放行、仅显式 `deny` 拦截；受管主会话（含 `COSYEE_SESSION_ID` 或命中登记文件）的 PreToolUse 采取 fail-closed，网关未达、转发失败或结果缺 `decision` 时返回 `deny`（`Cosyee permission gateway unavailable.`），非受管会话或其他事件回 `{}`（accounts/agy-env.ts:264-325、engine/agy/fake.mjs:15-17）。
- 桥以 bare 列名并固定排除 `AskUserQuestion`（agy 走内置 `ask_question`），CLI 拼 `mcp_cosyee_工具名`，提示词同步使用该前缀；拼接后限 128 字符和 `[A-Za-z0-9_-]`。重建时按 `bootProfile` 真实释放已停用桥工具定义，`startInputSources` 跟踪 `disabledTools`、`disabledAgents`（单份已停用角色名单）、`systemPrompt`、`account`、`model`（engine/agy/bridge.ts:34-58、engine/agy/index.ts:114-122、systemPrompt/assemble.ts:165）。无可用路线时 ctx 返回 `unavailable` 占位后端与 `routeUnavailableReason`，不再退回任意 agy 后端，只读管理与已有任务照常。
- ACP `session/request_permission` 与 `PreToolUse` 共用 `gate`。`denyNative` 永久拦截 9 项宿主封禁原生工具（`invoke_subagent`、`define_subagent`、`manage_subagents`、`send_message`、`swarm`、`run_workflow`、`enter_plan_mode`、`exit_plan_mode`、`submit_plan`），不再有原生/委派模式分支，固定走 Cosyee 委派规则；对 Lazy MCP 入口 `call_mcp_tool`（`server === 'cosyee'`）经 `unwrapLazyCosyeeCall` 解包内层真实工具名后再做实时门控。计划模式叠加 [kit](kit.md) 只读规则（engine/agy/hookCli.ts:9-28、66-69，engine/agy/index.ts:165）。
- 模型按账号从 AcpPool 获取完整 id，另选思考强度（server.ts:883）。启动模型被拒时取 currentModelId，后续 set_mode、set_model、set_config_option 仅更新已确认项，进程仍在时可继续对话（engine/agy/index.ts:267）。
- 冷启动时，agy 可能以 end_turn 返回模型未就绪警告（如 MODEL_PLACEHOLDER_M437）。Turn 暂存可疑开头，整轮只有诊断且未用工具、未输出思考、未取消、无 RPC 错误时，按 5/20/60 秒退避。每次重新下发模式、模型和强度，将原输入与插话按顺序合并，只重发 prompt。中断或关闭会清除计时器，重试耗尽或不宜重放时按 fatal 收尾。
- usage_update（engine/agy/turn.ts:101）用量达到 firstThreshold 后标记宿主压缩，成功轮末再检查执行条件。`finishIfQuiet` 核验 `gotResult`、`reason === 'end_turn'` 且结果非空、不以 `⚠` 开头，才发 `compactEnd`、`markCompacted` 并把 renderDecisions 纪要入队，下次 PreInvocation 注入一次（engine/agy/index.ts:439-446、engine/agy/turn.ts:67、engine/agy/hookCli.ts:71）。
- 右栏上下文：agy 不支持 get_context_usage，onContext 把最近一次 used/window 按会话缓存在 Manager.engineContext，fetchContext 用它拼出占用与百分比（claude/manager.ts:4519）。只存内存，服务重启后等下一轮 usage_update 才有数；历史重放不触发 onContext。
- 右栏工具：四引擎现已统一开放工具管理（见 [kit](kit.md)），冷启动免拉进程由 `buildStaticEngineContext` 组装，运行期合并 `staticEngineTools('agy')` 与桥 `tools/list`。7 项 CLI 固定内置（`ask_question`、`update_steps`、`schedule`、`list_resources`、`read_resource`、`generate_image`、`call_mcp_tool`）标 `fixed_builtin`（UI 标「CLI 固定内置」）不可停用；9 项冲突原生工具标 `host_blocked`（UI 标「宿主已接管」）永久封禁（shared/src/lockedTools.ts:109-134、claude/manager.ts:4553-4601）。

## engine-v2 适配器（自定义 Agent 白名单）

engine-v2 的 Agy 适配器位于 `server/src/engine/adapters/agy/`，方案与定案见 [C.md](../../engine-v2/wiring/C.md)：

- 工具裁剪：`agents.ts` 按策略生成 `<geminiDir>/config/agents/cosyee-<hash>.md`，显式 `tools: [...]` 白名单并设 `excludeDefaultComponents: false`，启动带 `--agent`；主会话 9 项（读取/写/编辑/命令/搜索/`manage_task`/`ask_question`/`update_steps`/`schedule`，再去宿主封禁）、委派 5 项、无人值守去掉 `ask_question`；`manage_task` 和 MCP meta 工具由 agy 自动加入，不能写进白名单。策略按 `only → unattended → locked → disable/disableCategories` 映射；不再用 `disableBuiltInTools`（`agy-acp-evidence.md` §2.1-2.4、§5.4）。
- 文件与恢复：Agent 文件按规范化策略 sha256 命名，复用、内容相同不重写、只增不删；原生会话 `extra.agent` 记录 Agent 名。恢复时 `session/load` 的 `--agent` 被静默忽略且沿用旧会话快照，记录缺失或不一致时 `driver.ts` 的 `migrateLegacy` 回放旧会话、用空工具摘要 Agent 生成摘要并新建原生会话（§2.5、§5.8）。
- 压缩与观测：自定义 Agent 无 `/compact`（§2.6），手动压缩由 `driver.ts` 在原会话发宿主摘要请求后换新原生会话并回注摘要；agy 自带自动压缩照常工作，阈值经 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 传给进程（§5.7）；同一原生会话内 `usage_update.used` 回落 ≥50% 时发 `compaction` 事件 `{ phase:'done', trigger:'auto', beforeTokens, afterTokens }`（契约无来源字段）。
- 回退检测与兜底：每进程 `--log-file` 写 Cosyee 管理目录，`protocol.ts` 扫描日志，出现 `Agent "..." not found, falling back to default` 或空回合伴 `unknown component` 立即报错终止；写入前按 15 个已知原生工具校验；`hooks.ts` 保留为执行时兜底。
- 外部 MCP：`agyMcpServers` 只支持整服保留/移除（`only` 覆盖整服全部工具、HTTP 预枚举；`disableCategories` 含 `other` 整服移除；按名 `disable`、部分 `only`、stdio `only` 返回 `UNSUPPORTED`），不使用全局 `mcp_config.json`（§2.3、§5.5）。
- 提问：交互会话 `initialize` 声明 `elicitation.form`，`ask_question` 走 `elicitation/create`；`common/resources.ts` 的 `Bridge.elicit` 按 5.10 节映射选项回 `q<n>` 的 const、自由文本只回 `q<n>_other`、选项+补充文本两者都回、多题部分作答只传已答字段、取消/跳过回 `cancel`（§5.6、§5.10）。关键文件还有 `compact.ts`、`usage.ts`、`protocol.ts`、`driver.test.ts`、`fake.mjs`。

## 踩坑

- 受管主会话在 hook 网关异常时可能绕过工具门控 → agy 1.5.30 对缺省 `decision`（`{}`）默认放行 → 主 hook 在受管 `PreToolUse` 改为 fail-closed 返回 `deny`，非受管会话与非 `PreToolUse` 事件仍回 `{}`（accounts/agy-env.ts:265-298、engine/agy/fake.mjs:15-17）。
- 右栏显示 `0 / 0 0%` 和「15 个工具 · 15 已停用」→ 接入时 onContext 只用于压缩判断，空工具数组又与 Claude 停用名单合并 → 已统一按引擎过滤 `disabledTools` 并用静态/实测目录组装（claude/manager.ts:4553-4601）。
- 旧会话恢复不能只靠启动 `--agent` 或改/删 agent 文件：agy 沿用会话内保存的旧工具白名单 → 必须比对 `extra.agent` 并迁移摘要新开；旧会话没有可回放历史时只发 notice 建空会话（§2.5、§5.8）。
- `elicitation/create` 的自由文本只能放 `q<n>_other`，写进 `q<n>` 会被 agy 静默当成 `User Skipped`；两题各题 `const` 独立从 `"1"` 编号（§5.10）。

## 关键变更

- 2026-12-17（未提交）：engine-v2 Agy 适配器落地自定义 Agent 显式工具白名单/策略迁移、宿主摘要压缩与自动压缩观测、日志回退检测、外部 MCP 整服裁剪和 5.10 节 elicitation 映射；方案见 [C.md](../../engine-v2/wiring/C.md)（`adapters/agy/{agents,driver,protocol,compact,hooks,usage}.ts`、`common/resources.ts`）。
- a451bf63 让计划模式只额外拦写类和危险命令，避免 `cosyee/ExitPlanMode` 也被拦，导致无法提交审批（engine/kit/plan.ts:7）。
