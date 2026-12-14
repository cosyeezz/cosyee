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

以下路径相对 server/src。

- Antigravity CLI 由 AgyEngine 单独启动 `agy acp`，传账号目录参数和环境。Acp 通过管道处理响应、session/update 和反向请求（engine/agy/acp.ts:15）。initialize 后按有无原生 id 调 session/load 或 session/new，只接收已连接且 id 相符的更新（engine/agy/index.ts:168）。配置和写入串行，session/prompt 不等上条响应即可插话，中断发 session/cancel（engine/agy/index.ts:247、engine/agy/index.ts:289）。
- new/load 后将原生 sessionId 登记为 `config/cosyee-main-hooks/<UUID>.json`，内容为本地 hook URL 与宿主 sessionId。目录首次准备时清残留，断连或关闭按 URL 注销，防止旧进程删新登记（accounts/agy-env.ts:233、engine/agy/index.ts:200、engine/agy/index.ts:356）。
- CLI 独立构造 hook 环境。脚本按 stdin 的 conversationId 查表，[委派守卫](../delegate/agy.md)先放行已登记会话，主 hook 再转发。未登记或转发失败时 PreToolUse 显式返回 allow，其他事件回空对象（accounts/agy-env.ts:274、accounts/agy-env.ts:312）。
- 桥以 bare 列名，CLI 拼 `mcp_cosyee_工具名`，提示词同步使用该前缀（engine/agy/bridge.ts:40、systemPrompt/assemble.ts:165）。拼接后限 128 字符和 `[A-Za-z0-9_-]`，单个违规可能导致整组工具缺失（engineOnboarding/assets/references/pitfalls.md:23）。
- ACP session/request_permission 与 PreToolUse 共用权限判断。原生子代理和原生提交计划入口被拒，改走 delegate 与 ExitPlanMode。计划模式在常规权限和排空检查之外应用 [kit](kit.md) 的只读规则（engine/agy/index.ts:125、engine/agy/hookCli.ts:9、engine/agy/hookCli.ts:49）。
- 模型按账号从 AcpPool 获取完整 id，另选思考强度（server.ts:883）。启动模型被拒时取 currentModelId，后续 set_mode、set_model、set_config_option 仅更新已确认项，进程仍在时可继续对话（engine/agy/index.ts:203、engine/agy/index.ts:220）。
- 冷启动时，agy 可能以 end_turn 返回模型未就绪警告（如 MODEL_PLACEHOLDER_M437）。Turn 暂存可疑开头，整轮只有诊断且未用工具、未输出思考、未取消、无 RPC 错误时，按 5/20/60 秒退避。每次重新下发模式、模型和强度，将原输入与插话按顺序合并，只重发 prompt。中断或关闭会清除计时器，重试耗尽或不宜重放时按 fatal 收尾。
- usage_update（engine/agy/turn.ts:79）用量达到 firstThreshold 后标记宿主压缩，成功轮末再检查执行条件（claude/manager.ts:3692、claude/manager.ts:3194）。压缩成功才将 renderDecisions 纪要入队，下次 PreInvocation 注入一次（engine/agy/index.ts:319、engine/agy/hookCli.ts:51）。
- 右栏上下文：agy 不支持 get_context_usage，onContext 把最近一次 used/window 按会话缓存在 Manager.engineContext，fetchContext 用它拼出占用与百分比（claude/manager.ts:3887、claude/manager.ts:4380）。只存内存，服务重启后等下一轮 usage_update 才有数；历史重放不触发 onContext。
- 右栏工具：ACP 不暴露 Agy 原生内置工具清单，`AgyEngine` 通过 `initInfo` 与 `turnStart`（`system/init`）仅上报本会话实际注册并放行的 Cosyee 桥工具（`engine/agy/bridge.ts`、`engine/agy/index.ts`）。所有非 Claude 引擎（`agy` / `pi` / `codex`）的 `ContextUsage` 均保持只读（`toolsManaged: false`），不下发 Claude 停用名单、不回退 `known()`，也不把非 Claude 工具写回 `known()`；`fetchContext` 优先读 `initInfo.tools`（经 `ccTool` 归一化）并回退 `initTools`，空列表时前端显示「该引擎不支持工具管理」，非空时显示只读工具列表（claude/manager.ts:4417、web/src/ui/context/tools.ts:101、web/src/ui/context/ContextPanel.tsx:297）。

## 踩坑

- 工具被拒且原因空白 → PreToolUse 返回空对象，CLI 缺 decision 即短路 → 7902daed 补显式决定（accounts/agy-env.ts:288、engine/agy/fake.mjs:15）。
- 右栏显示 `0 / 0 0%` 和「15 个工具 · 15 已停用」→ 接入时 onContext 只用于压缩判断，空工具数组又与 Claude 停用名单合并 → 见概要「右栏上下文 / 右栏工具」两条。

## 关键变更

- a451bf63 让计划模式只额外拦写类和危险命令，避免 `cosyee/ExitPlanMode` 也被拦，导致无法提交审批（engine/kit/plan.ts:7）。
