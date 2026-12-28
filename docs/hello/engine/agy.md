---
paths:
  - server/src/engine/agy/
  - server/src/accounts/agy-env.ts
  - server/src/engine/kit/plan.ts
  - server/src/systemPrompt/assemble.ts
  - server/src/claude/manager.ts
  - server/src/server.ts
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
- 主会话 usage_update 达到 firstThreshold（窗口 65% 与 15 万取小值）后，除自然轮末外还检查工具安全点。等历史落盘、并行工具结束、无交互卡和前台委派后才发内部 session/cancel；独立后台委派继续运行，其他未知或持久后台工作仍阻止暂停；等待确认时拦截新工具。仅驱动确认暂停且未被用户中断，才由 pausedForCompact 转入宿主清单，不能把普通 cancelled 当成暂停。`finishIfQuiet` 核验 `gotResult`、`reason === 'end_turn'` 且结果非空、不以 `⚠` 开头，才发 `compactEnd`、`markCompacted` 并把 renderDecisions 纪要入队，下次 PreInvocation 注入一次（engine/agy/index.ts:439-446、engine/agy/turn.ts:67、engine/agy/hookCli.ts:71）。
- 右栏上下文：agy 不支持 get_context_usage，onContext 把最近一次 used/window 按会话缓存在 Manager.engineContext，fetchContext 用它拼出占用与百分比（claude/manager.ts:4519）。只存内存，服务重启后等下一轮 usage_update 才有数；历史重放不触发 onContext。
- 右栏工具：四引擎现已统一开放工具管理（见 [kit](kit.md)），冷启动免拉进程由 `buildStaticEngineContext` 组装，运行期合并 `staticEngineTools('agy')` 与桥 `tools/list`。7 项 CLI 固定内置（`ask_question`、`update_steps`、`schedule`、`list_resources`、`read_resource`、`generate_image`、`call_mcp_tool`）标 `fixed_builtin`（UI 标「CLI 固定内置」）不可停用；9 项冲突原生工具标 `host_blocked`（UI 标「宿主已接管」）永久封禁（shared/src/lockedTools.ts:109-134、claude/manager.ts:4553-4601）。

## 踩坑

- 受管主会话在 hook 网关异常时可能绕过工具门控 → agy 1.5.30 对缺省 `decision`（`{}`）默认放行 → 主 hook 在受管 `PreToolUse` 改为 fail-closed 返回 `deny`，非受管会话与非 `PreToolUse` 事件仍回 `{}`（accounts/agy-env.ts:265-298、engine/agy/fake.mjs:15-17）。
- 用量已降却显示压缩超时：AGY 能在同一 ACP prompt 内压缩并恢复工具。只在明确压缩轮、同模型同窗口、真实 usage_update 较压缩前下降至少 40% 且减少至少 32000、并有业务工具时，提前发一次带 resumed_in_turn 和 post_tokens 的 compact_boundary。账本分摊值和摘要请求峰值不能作为判据。没有复合信号仍走原轮末确认。
- 同轮第二次越线：恢复业务后退出压缩态并清掉旧用量资格，仍保留上次已压缩的历史标记。忽略压缩前基线和摘要用量回放；新的真实用量越线后，工具间隙和自然轮末均能再次触发。不能把“本轮曾压缩”当成“仍在压缩”。
- 长工具轮超过阈值仍不压缩：原先仅成功轮末消费 due，轮中追加会延长同一轮。安全点与取消竞态测试见 engine/agy/compactPause.test.ts；压缩后队列和续跑测试见 engine/manager.test.ts。
- 右栏显示 `0 / 0 0%` 和「15 个工具 · 15 已停用」→ 接入时 onContext 只用于压缩判断，空工具数组又与 Claude 停用名单合并 → 已统一按引擎过滤 `disabledTools` 并用静态/实测目录组装（claude/manager.ts:4553-4601）。

## 关键变更

- a451bf63 让计划模式只额外拦写类和危险命令，避免 `cosyee/ExitPlanMode` 也被拦，导致无法提交审批（engine/kit/plan.ts:7）。
