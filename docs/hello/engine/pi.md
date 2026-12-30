---
paths:
  - server/src/engine/adapters/pi/
  - server/src/engine/adapters/acp/rpc.ts
  - server/src/engine/host/delegateBackend.ts
  - server/src/accounts/pi.ts
  - server/src/accounts/pi-status.ts
  - server/src/engine/adapters/pi/levels.ts
---

## 概要
- Pi 主会话由 `server/src/engine/adapters/pi/`（`driver.ts`、`extension.ts`、`probe.ts`、`tools.ts`、`cancelClose.ts`）通过 RPC 和扩展桥驱动；委派走统一的 `GenericDelegateBackend`（`server/src/engine/host/delegateBackend.ts`）。委派和 Codex 主会话共用委派上下文，按本轮账号目录、角色和已登记的后端选择子代理。缺少账号来源时拒绝派发。cancel 只通知对应调用，不占用原请求的回复编号。四种组合的宿主测试见 `server/src/engine/host/codexPi.test.ts`，子后端为测试替身。
- 主会话 `--no-extensions` 会一起关闭内置搜索。宿主在 `engine/adapters/pi/driver.ts` 中通过 `-e` 加载同一包的 `dist/extensions/tool-search/index.js` 和内嵌扩展 `engine/adapters/pi/extension.ts`，并经 `engine/adapters/acp/resources.ts` 的 `ToolBridge` 私有管道向扩展提供 `tools/list`。`tool_search` 可用时非核心项按 `deferred` 登记，否则降级为 `direct`；扩展在 `session_start` 与 `tool_search` 后向宿主回报活动集。回执只代表驱动报告的状态。详见 [工具](tooling.md) 和 [统一目录](capabilities.md)。

以下路径相对 server/src。

- 启动前 `ensurePiAgentDir` / `ensurePiCustomCapabilities` 准备账号目录、写提示词文件与模型重载扩展，并记录账号 `models.json` 的 sha256 指纹；启动参数为 `--mode rpc --session-dir <目录> --session <文件> [-e <内置搜索扩展>] -e <扩展路径> --no-skills --no-extensions --no-mcp --no-approve --append-system-prompt <文件>`，并按 `effectiveDisabled` 对非锁定内置可选工具追加 `--exclude-tools`。启动后调 `get_state` 取 model / thinkingLevel / sessionFile，思考档位按 `none/off→off` 归一（engine/adapters/pi/driver.ts、engine/adapters/pi/extension.ts）。
- 扩展在 `session_start` 通过本地 WS 拉取允许的工具清单并按启动顺序原位重排工具定义，保证运行期停用/恢复工具不破坏云端 Prompt Cache 前缀；`tool_call` 请求宿主 `gate` 固定拦截 `subagent`/`invoke_subagent`/`define_subagent` 并按实时禁用集、排空、计划模式和常规权限判定，宿主失联时阻止执行。
- 账号无额度查询，quota 为 null，仍按错误识别限流（accounts/pi.ts）。普通发送的 `/compact` 走 compact RPC，成功且未中止的 `compaction_end` 才触发压缩完成并排入决策纪要。
- 思考强度与回读：把 Cosyee 档位经 `effortToPiLevel` 归一映射（`none/off→off`），基础档位优先取 RPC `get_available_thinking_levels`，旧版无该命令或失败回退模型元数据 `supportedPiLevels`，再与账号 `pi-capabilities.json` 经 `mergePiCapabilities` 取交集，未命中项进入 `unsupportedEfforts`（engine/adapters/pi/levels.ts、engine/adapters/pi/probe.ts）。模型或档位变化后调 `set_model` / `set_thinking_level` 并 `get_state` 回读确认。
- 空闲模型配置热重载：Pi 1.10 的 `session.reload` 不会重读 `models.json`，主会话通过临时重载扩展注册 `/cosyee-reload-models` 命令调 `ctx.modelRegistry.refresh({allowNetwork:false})` 并写结果标记文件；空闲配置变化时经 `get_commands` 确认后重载，不重启进程，失败时提示重新打开会话（engine/adapters/pi/levels.ts）。
- 模型探测（`engine/adapters/pi/probe.ts`、`engine/adapters/pi/levels.ts`）：探测前先 `ensurePiCustomCapabilities`（强刷绕过能力 TTL），并行请求 `get_available_models` 与 `get_state`，再短超时请求 `get_available_thinking_levels`，合并账号能力声明；空模型列表报错且不写缓存。
- 自定义接口模型管理（accounts/pi-status.ts）：管理入口见[账号与引擎](../accounts/engine.md)。不再截断前 50 个模型。预览不写盘，保存失效该账号模型缓存。自动模式显式刷新会同步上游增删，失败或空目录不覆盖已有列表；指定或无范围记录的旧账号强刷只更新能力。普通 `GET /models` 与同源 `GET /models?client_version=1` 能力目录（保留 baseUrl 路径前缀、固定 client_version=1；禁重定向、只向同源发 Key、15s 超时、4MB 响应上限，按白名单字段解析）按模型 id 合并：`pi-capabilities.json` 快照存 `{version, baseUrl, checkedAt?, range?, models: {id: {levels, defaultEffort?, effortDescriptions?}}}`，`models.json` 只为对应模型更新 `reasoning` / `thinkingLevelMap`（上游声明 ∩ Pi 原生档位构建，none/off→off，ultra/persistent 等未知档不写入）；已有模型其它字段与旧能力保留，普通全量 / 指定范围记作 `range: auto / specified`。`preparePiCustomModels` 用于登录/重登时按 ids 合并模型与能力并双文件原子替换（失败回滚）；`ensurePiCustomCapabilities` 只在自定义账号有 API Key 且有模型时工作：15 分钟 TTL（失败缓存 60s，refresh=true 绕过），同目录并发合并，写前重读确认地址与凭据未变；旧账号无能力快照时首次成功写入前单次备份 `models.json` 到 `models.json.bak`（不覆盖，失败中止）。普通后台能力补全失败不影响已有列表使用。读取时 `readPiCapabilities` 优先快照，缺失项从 `models.json` 的 `reasoning` / `thinkingLevelMap` 推导；上游声明但 Pi 当前不支持的档位在模型合并时进入 unsupportedEfforts，空 efforts / 空模型表不补固定四档（accounts/pi-status.ts、engine/adapters/pi/levels.ts）。
- 整会话分支调用 clone，指定消息则按用户消息顺序对齐 `get_fork_messages` 的 entryId 后 fork；回退也用分叉文件（engine/adapters/pi/driver.ts）。

## 踩坑

- 开启快速取消的委派正常结束时同时关闭 RPC 输入与工具扩展管道，避免扩展连接保活导致回退强杀；最多等 150ms 确认退出；未退出仍由进程管理器停止。取消中的 abort、挂起超时和账号释放边界不变。
- Pi 1.11 可在 `prompt` 回执和 `agent_start` 之前做自动压缩。仅对尚待确认且收到非手动 `compaction_start` 的 prompt 延长一次等待（10 分钟），不重发；用户主动取消不排在 prompt 后面。自发轮从非手动压缩（没写原因也算）开始占用，直到 `agent_settled`，交接排空在实际中断前复核压缩状态。
- 溢出压缩成功后压缩状态一直停在进行中，换号和交接排空等不到停止，10 分钟后被误判超时并中断 → Pi 只发一次 `compaction_end`，同时带 `result` 和 `willRetry: true`，后者指接着续跑原回合 → 驱动仅在没有 `result` 时才把 `willRetry` 当作压缩未结束（engine/adapters/pi/driver.ts）。
- 自动压缩忽略定制指令 → 只改 `event.customInstructions` 不生效 → `session_before_compact` 在没有显式指令时调用 SDK，返回完整 compaction（engine/adapters/pi/extension.ts）。

## 关键变更

- 3317519c 分开 RPC 和 WS。前者处理会话命令，后者让显式加载的扩展复用宿主工具和权限检查。
