---
paths:
  - server/src/engine/pi/
  - server/src/engine/kit/plan.ts
  - server/src/accounts/pi.ts
---

## 概要
- 主会话的 --no-extensions 同时关闭内置搜索，须另用 -e 加载同一包 dist/extensions/tool-search/index.js。非核心桥工具以 deferred 注册，激活 tool_search，搜索后回报激活集。无搜索入口时退回直接激活，避免工具失联。

以下路径相对 server/src。

- PiEngine 用 PiRpcProcess 驱动 pi coding agent。启动参数为 `--mode rpc --session-dir <目录> --session <文件> -e <扩展路径> --no-skills --no-extensions --no-mcp --no-approve --append-system-prompt <文件>`，重建时按 `effectiveDisabled` 对非锁定内置可选工具（如 `ls`）追加 `--exclude-tools` 真实卸载；环境变量除 `PI_CODING_AGENT_DIR`、`COSYEE_SESSION_ID` 外，还传入 `COSYEE_PI_CANONICAL_TOOLS` 与 `COSYEE_PI_BOOT_ACTIVE_NATIVE`（engine/pi/index.ts:237-279）。
- extensionPath 解析 ext/cosyee-pi.mjs。PiBridge 在回环地址监听，用 COSYEE_PI_WS 和 COSYEE_PI_TOKEN 传连接信息。扩展在 `session_start` 经 WS 拉按 `bootProfile` 过滤的 `tools/list`、逐项 `registerTool`、调 `setActiveTools` 按 `canonicalOrder` 固定激活集顺序并回报 `ready`，转发请求结果和进度（engine/pi/bridge.ts:58、engine/pi/ext/cosyee-pi.mjs:188-250）。
- 运行期工具门控与缓存保序：`tool_call` 请求宿主 `gate` 固定拦截 `subagent`/`invoke_subagent`/`define_subagent` 并按实时禁用集、排空、计划模式和常规权限判定，与桥 `tools/call` 形成双重门控，宿主失联时阻止执行并置 `gateAlert`；`bootProfile`/实时 `profile` 的 `disabledAgents` 为单份名单。`before_provider_request` 经 `reorderProviderPayload` 对 10 类 Provider 协议（OpenAI Chat/Responses/Codex/Azure/Mistral、Anthropic Messages、Google Gemini/Vertex/Interactions、AWS Bedrock Converse、pi-messages）按启动顺序原位稳定重排工具定义，并将 Anthropic 末尾工具的 `cache_control` 迁移至新末尾，保证运行期停用/恢复工具不破坏云端 Prompt Cache 前缀（engine/pi/ext/cosyee-pi.mjs:48-146、253-267，engine/pi/bridge.ts:133-161）。tool_result 可追加搜索结果。
- set_model 拆分 provider/model。PiEvents 转换原生事件，CcShaper 与 TranscriptStore 负责展示和历史（engine/pi/index.ts:225、engine/pi/events.ts:12、engine/pi/index.ts:104）。账号无额度查询，quota 为 null，仍按错误识别限流（accounts/pi.ts:341、engine/pi/events.ts:8、engine/pi/index.ts:290）。
- 普通发送的 /compact 走 compact RPC，合并指令和用户 focus。成功且未中止的 compaction_end 才触发 compactEnd，将决策纪要排入待注入队列（engine/pi/index.ts:267、engine/pi/events.ts:86、engine/pi/index.ts:299）。
- 上下文占用：`piCapabilities.controlRequests` 包含 `get_context_usage`，`PiEngine.request` 调 `get_session_stats` 读取 `contextUsage.tokens / contextWindow`（缺窗口回退 `usage.window()`，缺 `contextUsage` 回退本进程最近一次 `usage` 事件，压缩或切会话后清空；两者均缺返回 `0/0`）。`emit` 收到 `usage` 事件同时经 `onContext` 写入 `Manager.engineContext`，`Manager.fetchContext` 在 `get_context_usage` 查询失败时回退该缓存（engine/pi/index.ts:56、310、392，claude/manager.ts:3930、4402）。
- 整会话分支调用 clone，指定消息则按用户消息顺序对齐 get_fork_messages 的 entryId 后 fork。回退也用分叉文件，检查路径确实切换（engine/pi/index.ts:379、engine/pi/index.ts:394、engine/pi/index.ts:430）。

## 踩坑

- pi 主会话右栏上下文占用恒为 `0/0` → `piCapabilities.controlRequests` 漏声明 `get_context_usage` 导致 `Manager.fetchContext` 跳过查询，且创建 pi 引擎未传 `onContext` → 声明 `get_context_usage`、接线 `onContext` 并在 `request`/`fetchContext` 兜底缺失值与 RPC 失败（engine/pi/index.ts:56、392，claude/manager.ts:3930、4402）。

- 自动压缩忽略定制指令 → 只改 event.customInstructions 不生效 → 3317519c 的 session_before_compact 在没有显式指令时调用 SDK，返回完整 compaction（engine/pi/ext/cosyee-pi.mjs:83）。

## 关键变更

- 3317519c 分开 RPC 和 WS。前者处理会话命令，后者让显式加载的扩展复用宿主工具和权限检查（engine/pi/index.ts:187、engine/pi/bridge.ts:157）。
