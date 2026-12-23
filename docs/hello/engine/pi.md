---
paths:
  - server/src/engine/pi/
  - server/src/engine/adapters/pi/
  - server/src/engine/adapters/acp/rpc.ts
  - server/src/delegate/piRpc.ts
  - server/src/engine/kit/plan.ts
  - server/src/accounts/pi.ts
  - server/src/accounts/pi-status.ts
  - server/src/delegate/piBackend.ts
  - server/src/delegate/piLevels.ts
---

## 概要
- Pi 主会话沿用 PiEngine 的 RPC 和扩展桥。委派和 Codex 主会话共用 appDelegateContext，按本轮账号目录、角色和已登记的后端选择子代理。缺少账号来源时拒绝派发。cancel 只通知对应调用，不占用原请求的回复编号。四种组合的宿主测试见 server/src/engine/host/codexPi.test.ts，子后端为测试替身。
- 主会话 --no-extensions 会一起关闭内置搜索。宿主用 -e 加载同一包的 dist/extensions/tool-search/index.js。NativeHostTools 经原桥注册，受支持的非核心项先登记为 deferred。原生 tool_search 或统一发现命中后由扩展回报活动集。缺搜索、更新或盘点能力时暂不发低频定义。回执只代表驱动报告的状态。详见 [工具](tooling.md) 和 [统一目录](capabilities.md)。

以下路径相对 server/src。

- PiEngine 用 PiRpcProcess 驱动 pi coding agent。启动前 `ensurePiAgentDir` / `ensurePiCustomCapabilities`，写 prompt 文件、临时模型重载扩展 `cosyee-reload-<uuid>.mjs` 与重载标记路径，并记录账号 `models.json` 的 sha256 指纹；启动参数为 `--mode rpc --session-dir <目录> --session <文件> [-e <内置搜索扩展>] -e <扩展路径> -e <reloadFile> --no-skills --no-extensions --no-mcp --no-approve --append-system-prompt <文件>`，重建时按 `effectiveDisabled` 对非锁定内置可选工具（如 `ls`）追加 `--exclude-tools` 真实卸载；环境变量除 `PI_CODING_AGENT_DIR`、`COSYEE_SESSION_ID`、`COSYEE_PI_WS`/`COSYEE_PI_TOKEN` 外，还传入 `COSYEE_PI_RELOAD_MARKER`（重载扩展写结果标记的路径）、`COSYEE_PI_CANONICAL_TOOLS` 与 `COSYEE_PI_BOOT_ACTIVE_NATIVE`（engine/pi/index.ts:257-295）。启动后 `state()` 调 `get_state` 取 model / thinkingLevel / sessionFile，思考档位按 `none/off→off` 归一，并更新 usage 模型窗口（engine/pi/index.ts:298-305）。
- extensionPath 解析 ext/cosyee-pi.mjs。PiBridge 在回环地址监听，用 COSYEE_PI_WS 和 COSYEE_PI_TOKEN 传连接信息。扩展在 session_start 通过 WS 拉取 bootProfile 允许的 tools/list。nativeVisibility 先检查重名，再注册和排序，ready 报告登记清单，activeTools 报告当前版本的激活集。toolPolicy 调整状态不重开会话，回执错误时保留宿主门控并显示告警。
- 运行期工具门控与缓存保序：`tool_call` 请求宿主 `gate` 固定拦截 `subagent`/`invoke_subagent`/`define_subagent` 并按实时禁用集、排空、计划模式和常规权限判定，与桥 `tools/call` 形成双重门控，宿主失联时阻止执行并置 `gateAlert`；`bootProfile`/实时 `profile` 的 `disabledAgents` 为单份名单。`before_provider_request` 经 `reorderProviderPayload` 对 10 类 Provider 协议（OpenAI Chat/Responses/Codex/Azure/Mistral、Anthropic Messages、Google Gemini/Vertex/Interactions、AWS Bedrock Converse、pi-messages）按启动顺序原位稳定重排工具定义，并将 Anthropic 末尾工具的 `cache_control` 迁移至新末尾，保证运行期停用/恢复工具不破坏云端 Prompt Cache 前缀（engine/pi/ext/cosyee-pi.mjs:48-146、253-267，engine/pi/bridge.ts:133-161）。tool_result 可追加搜索结果。
- set_model 拆分 provider/model。PiEvents 转换原生事件，CcShaper 与 TranscriptStore 负责展示和历史（engine/pi/index.ts:225、engine/pi/events.ts:12、engine/pi/index.ts:104）。账号无额度查询，quota 为 null，仍按错误识别限流（accounts/pi.ts:341、engine/pi/events.ts:8、engine/pi/index.ts:290）。
- 普通发送的 /compact 走 compact RPC，合并指令和用户 focus。成功且未中止的 compaction_end 才触发 compactEnd，将决策纪要排入待注入队列（engine/pi/index.ts:267、engine/pi/events.ts:86、engine/pi/index.ts:299）。
- 上下文占用：`piCapabilities.controlRequests` 包含 `get_context_usage`，`PiEngine.request` 调 `get_session_stats` 读取 `contextUsage.tokens / contextWindow`（缺窗口回退 `usage.window()`，缺 `contextUsage` 回退本进程最近一次 `usage` 事件，压缩或切会话后清空；两者均缺返回 `0/0`）。`emit` 收到 `usage` 事件同时经 `onContext` 写入 `Manager.engineContext`，`Manager.fetchContext` 在 `get_context_usage` 查询失败时回退该缓存（engine/pi/index.ts:56、310、392，claude/manager.ts:3930、4402）。
- 思考强度、动态交集与回读：`PiEngine.configure` 把 Cosyee 档位经 `effortToPiLevel` 归一映射（none/off→off，不再设固定白名单，最终由合并后的 levels 是否包含目标档位判断，不支持则报错）。基础档位优先取 RPC `get_available_thinking_levels`，旧版无该命令或失败才用模型元数据 `supportedPiLevels` 兜底（不补固定档位）；再与该账号 `pi-capabilities.json` 中该模型的声明经 `mergePiCapabilities` 合并：声明档位按上游顺序与实际支持档位取交集作为 levels，未命中的声明档位去重后进入 unsupportedEfforts；声明 levels 为空视为非推理模型，仅在实际支持时保留 off（none）基线；defaultEffort 仅在对应档位实际支持时保留；effortDescriptions 按 none/off 归一（engine/pi/index.ts:324-360，delegate/piLevels.ts:141-165、240-282）。模型或档位变化后调 `set_model` / `set_thinking_level`，再调 `get_state` 回读实际 provider / model / thinkingLevel / sessionFile / contextWindow，未采用目标模型或档位就报错；成功后更新内存实际值与 usage 窗口，`onSettings` 上报实际 provider/id 与归一后的 none 档位（engine/pi/index.ts:361-397）。
- 空闲模型配置热重载：Pi 1.10 的 session.reload 不会重读 models.json，RPC 也没有单独的模型重载命令；主会话启动时在会话目录生成 `cosyee-reload-<uuid>.mjs` 作为额外 `-e` 扩展加载，并用 `COSYEE_PI_RELOAD_MARKER` 指定结果文件。该扩展注册命令 `cosyee-reload-models`，调用 `ctx.modelRegistry.refresh({allowNetwork:false})` 后把 `{ok,error}` 写入标记文件（Pi 扩展命令错误不会作为 RPC 失败返回，engine/pi/index.ts:263-285，delegate/piLevels.ts:320-351）。PiEngine 启动时用 `piModelsRevision` 记下账号 models.json 的 sha256 指纹；每次 `configure`（启动配置 / 空闲发送前）比较指纹：变化且不在 streaming 时先经 `get_commands` 确认命令存在，再 RPC `prompt` 发 `/cosyee-reload-models`，校验 `marker.ok === true` 后更新指纹并继续重新同步模型，不重启进程；命令缺失、结果非 handled、标记失败或错误时抛「请重新打开会话」；streaming 时返回 pending，不重载，需要切换未支持档位时提示等待本轮结束或重新打开会话（engine/pi/index.ts:417-451，delegate/piLevels.ts:129-139）。
- PiBackend 模型解析：`loadModels` 在探测进程前 `ensurePiCustomCapabilities`（refresh=true 时强制刷新，绕过能力 TTL），探测进程不加 `--offline` 以顺带刷新 Pi 在线模型目录；并行请求 `get_available_models` 与 `get_state`，再对当前模型短超时（500ms）请求 `get_available_thinking_levels`（旧版无该命令时退回模型元数据）；`parsePiModels` / `parsePiModelList` 对当前模型在状态未返回模型或状态模型与当前模型一致时用 RPC 档位覆盖基础支持集，再与账号能力声明取交集，模型列表的 `efforts` 保持声明顺序并 `off→none`，透传 `defaultEffort` / `effortDescriptions` / `unsupportedEfforts`，只有 off 时 efforts 为空，不补固定四档；`toPiModelList` 的 current 仅在模型可选且当前档位受支持时回报（delegate/piBackend.ts:66-133、433-511，delegate/piLevels.ts:284-317）。`models({refresh})` 绕过 10 分钟 TTL；普通加载与强刷各自维护 inflight（强刷不复用普通加载，普通加载等待进行中的强刷），并用按账号记录的请求标记保证迟到的普通加载不会覆盖强刷缓存；空模型列表报错且不写缓存（delegate/piBackend.ts:433-511）。
- 自定义接口模型管理（accounts/pi-status.ts）：管理入口见[账号与引擎](../accounts/engine.md)。不再截断前 50 个模型。预览不写盘，保存失效该账号 PiBackend 缓存。自动模式显式刷新会同步上游增删，失败或空目录不覆盖已有列表；指定或无范围记录的旧账号强刷只更新能力。普通 `GET /models` 与同源 `GET /models?client_version=1` 能力目录（保留 baseUrl 路径前缀、固定 client_version=1；禁重定向、只向同源发 Key、15s 超时、4MB 响应上限，按白名单字段解析）按模型 id 合并：`pi-capabilities.json` 快照存 `{version, baseUrl, checkedAt?, range?, models: {id: {levels, defaultEffort?, effortDescriptions?}}}`，`models.json` 只为对应模型更新 `reasoning` / `thinkingLevelMap`（上游声明 ∩ Pi 原生档位构建，none/off→off，ultra/persistent 等未知档不写入）；已有模型其它字段与旧能力保留，普通全量 / 指定范围记作 `range: auto / specified`。`preparePiCustomModels` 用于登录/重登时按 ids 合并模型与能力并双文件原子替换（失败回滚）；`ensurePiCustomCapabilities` 只在自定义账号有 API Key 且有模型时工作：15 分钟 TTL（失败缓存 60s，refresh=true 绕过），同目录并发合并，写前重读确认地址与凭据未变；旧账号无能力快照时首次成功写入前单次备份 `models.json` 到 `models.json.bak`（不覆盖，失败中止）。普通后台能力补全失败不影响已有列表使用。读取时 `readPiCapabilities` 优先快照，缺失项从 `models.json` 的 `reasoning` / `thinkingLevelMap` 推导；上游声明但 Pi 当前不支持的档位在模型合并时进入 unsupportedEfforts，空 efforts / 空模型表不补固定四档（accounts/pi-status.ts:645-1115，delegate/piLevels.ts:202-282）。
- 整会话分支调用 clone，指定消息则按用户消息顺序对齐 get_fork_messages 的 entryId 后 fork。回退也用分叉文件，检查路径确实切换（engine/pi/index.ts:379、engine/pi/index.ts:394、engine/pi/index.ts:430）。

## 踩坑

- Pi 1.11 可在 `prompt` 回执和 `agent_start` 之前做自动压缩。普通 RPC 30 秒超时会让旧主会话提前放行下一轮（可能报 `Agent is already processing`），v2 则会关闭会话。两条主会话路径仅对尚待确认且收到非手动 `compaction_start` 的 prompt 延长一次等待（10 分钟），不重发；用户主动取消不排在 prompt 后面。v2 自发轮从非手动压缩（没写原因也算）开始占用，直到 `agent_settled`，交接排空在实际中断前复核压缩状态。

- 溢出压缩成功后压缩状态一直停在进行中，换号和交接排空等不到停止，10 分钟后被误判超时并中断 → Pi 只发一次 `compaction_end`，同时带 `result` 和 `willRetry: true`，后者指接着续跑原回合 → v2 驱动仅在没有 `result` 时才把 `willRetry` 当作压缩未结束（engine/adapters/pi/driver.ts）。

- pi 主会话右栏上下文占用恒为 `0/0` → `piCapabilities.controlRequests` 漏声明 `get_context_usage` 导致 `Manager.fetchContext` 跳过查询，且创建 pi 引擎未传 `onContext` → 声明 `get_context_usage`、接线 `onContext` 并在 `request`/`fetchContext` 兜底缺失值与 RPC 失败（engine/pi/index.ts:56、392，claude/manager.ts:3930、4402）。

- 自动压缩忽略定制指令 → 只改 event.customInstructions 不生效 → 3317519c 的 session_before_compact 在没有显式指令时调用 SDK，返回完整 compaction（engine/pi/ext/cosyee-pi.mjs:83）。

## 关键变更

- 3317519c 分开 RPC 和 WS。前者处理会话命令，后者让显式加载的扩展复用宿主工具和权限检查（engine/pi/index.ts:187、engine/pi/bridge.ts:157）。
