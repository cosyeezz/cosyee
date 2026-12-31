---
paths:
  - server/src/systemPrompt/
  - server/src/promptEngineering/
  - web/src/ui/evolve/PromptTab.tsx
  - web/src/ui/evolve/ExecutionMode.tsx
  - server/src/claude/manager.ts
  - server/src/engine/host/appResources.ts
  - server/src/engine/adapters/
  - server/src/delegate/record.ts
  - server/src/delegate/jobs.ts
  - shared/src/systemPrompt.ts
  - web/src/ui/flow/systemPrompt/
---
# 会话系统提示词查看

## 概要

- `promptEngineering/service.ts` 实现契约 1：注册时校验引用、版本与工具参数，`compose` 按位置、事件、受众、模式、角色和已受理编号筛选，返回 parts/trace/blocked，不读取用户文件或消费事件。`catalog.ts` 显式登记主责、执行策略、委派动态文案、重试与恢复；仅有声明不代表已经投递。
- `GET /api/evolve/prompt-receipt?sessionId=…&messageId=…` 仅读本机已有句柄；`promptEngineering/receiptTrace.ts` 每会话最多 256 条最近尝试，按请求对象与驱动代次关联主责/Ultra 版本与跳过原因，不留正文。`session.ts` 回退本会话历史引用时不补猜装配；消息受理不代表系统段已采用。工具说明由 `toolCatalog.ts` 按传入声明生成，运行、声明预览和实际注册仍需区分。
- 本机 Prompt 主会话可切换全局和当前会话模式。`GET /api/evolve/prompt-catalog` 只读出厂定义，主预览展示声明工具及参数，均不是当前运行授权或实发证据。
- 契约：`shared/src/systemPrompt.ts`（`SpSegment` / `SystemPromptVersion` / `SystemPromptView` / `PromptSegment`）。服务端负责切段并附中文说明，前端只负责展示。
- 拼装纯函数与唯一入口：`server/src/systemPrompt/assemble.ts`（`assembleMainPrompt` / `assembleDelegatePrompt` / `joinPromptSegments`）与 `server/src/systemPrompt/runtime.ts`（`composeMainPrompt`）。子代理按代理正文 → 通用说明 → 用户偏好 → 问题上报拼装（已移除旧 `role.md`）。主会话启动（`appResources.ts`）、预览（`Manager.appPromptParts`）与切段共用 `composeMainPrompt`，一次准备输入并产出带来源标记的 `segments` 与全文 `text`。
- 主会话先拼回复 → 主代理职责 → 工作方式 → 委派 → Ultra → 用户偏好 → 跨机委派，后四段按条件加入。`mainPolicies.ts` 的 `main:delivery` 常驻，要求跨轮检查未交付工作、服从最新暂停/取消且不重复已交付工作；`TASK_CONTINUATION_HINT` 仅随压缩后排队输入按需发送，不常驻、不构成授权；`main:ultra` 只在执行模式为 ultra 且有委派指引和有效角色时注入，默认并行、按结果持续补派，不推高宿主授权或容量；自我优化开启且上报文本非空时，各引擎均追加【问题上报】。非 Claude 引擎（codex、codebuddy、agy、pi、dsh、kirocli）追加【引擎工具与记忆】（工具前缀与用法、除 kirocli 外有可见技能时列出清单、读到非空 `MEMORY.md` 时附自动记忆）；启用能力发现时追加 `main:discovery`；pi 和 codex 再依次追加已存在的全局 `CLAUDE.md`、项目根 `CLAUDE.md` 和项目 `.claude/CLAUDE.md` 正文，agy 与 claude 不追加。
- 回复精简（`cavemanLine`）并入【回复】块，主会话在【工作方式】用 `notesPrompt(dir)` 替换 `WORK_PROMPT.decision`，由 `appResources` 准备会话纪要目录，子代理没有该段。各段用 `\n\n` 连接。
- `main:delegate` 固定部分说明用户分工优先、简单定位和小改可直接做、深度调研必须委派。`runtime.ts` 按 AgentStart、AgentList 权限及有效角色快照拼装分工；`promptEngineering/delegateGuidance.ts` 逐项绑定五种 Agent 工具，Pi 用裸名，撤权工具对应行略去，角色事实不二次替换，显式空授权不回退磁盘角色，整段跳过；缺调研角色但仍有其他角色时，深度调研受阻，不回退原生。
- `GET/POST /api/execution-mode[?sessionId=会话编号]`：POST 传 `{ "mode": "standard" }` 或 `ultra`，仅会话可传 `inherit` 清除覆盖。返回 `global/override/effective`；`workspaces.ts` 的 `StateStore` 在 state.json 保存 `executionMode`（缺省 standard）与 `sessionExecutionModes`，按会话编号而非账号或引擎继承。有效模式进入 `appResources.startInputs`，切换不打断当前轮。压缩完成且有待投递消息或续接时，`mainEngine.deliver` 在安全条件下先重载驱动再放行，首轮即使用新模式；无后续工作的空闲实例走原重建路径。预览有运行实例时复用 `eligibleAgents`，无实例时按磁盘角色和禁用列表估算。
- 主会话：`GET /api/sessions/:id/system-prompt?cwd=` → `mainSystemPromptView`（`server/src/systemPrompt/main.ts`）。数据取自 CLI 会话 jsonl 里的 `api-request-shape` 记录，把 `shape.system[].text` 用 `\n\n` 拼起来。逐行扫描，只解析含该标记的行，按 size+mtime 缓存。同一 shapeHash 只取一次，系统文本相同的只留首版（tools 变化不算新版本）。历史接口的 KEEP_CHAIN 会过滤这类记录，所以这里单独读文件，不改历史过滤。
- 切段：`splitSystemPrompt`（`server/src/systemPrompt/segments.ts`）。先用 `Manager.appPromptParts(id)` 返回的 `PromptSegment[]` 在全文里做精确子串查找，同时试一次换行压成空格的形态（Windows .cmd 转发会压平）。用户偏好找不到时按开头标志「【用户偏好】」「用户全局偏好：」（及旧版独立「回复精简模式」）定位到下一个已知段。余下部分按行首 `# ` 切段，围栏代码块里的不算；第一个标题前的是 `cli:intro`。
- 前端：`SystemPromptCapsule`（`web/src/ui/flow/systemPrompt/SystemPrompt.tsx`）通过 ConversationView 的 `header` 放在会话流最前，还有更早历史没加载时不显示。主会话在 MainApp 挂载，轮数或最后一轮状态变了就重拉；委派在 SubagentOverlay 挂载，只对 run.delegate 显示。抽屉 portal 到 body，右侧把 `version.text` 按 `seg.start` 切块原样显示，左侧是目录，中文说明放在目录项的 title 里。Esc 在捕获阶段处理，只关抽屉、不关子代理浮层。
- 中文说明表：`server/src/systemPrompt/describe.ts`。没收录的 CLI 标题写「暂无中文说明」；中文应用段不附 `descZh`。
- 没有形状记录时 status='reconstructed'，用 `joinPromptSegments` 重拼本应用段。
- 委派：`GET /api/sessions/:id/subagent/:toolUseId/system-prompt` → `delegateSystemPromptView`（`server/src/systemPrompt/delegate.ts`）。新会话首轮在 `jobs.ts` 的 `emitRoute()` 之后发出 `cosyee_delegate_prompt` 事件，各段原文分开存（新记录不再写 `role`，旧记录含 `role` 仍可显示），由 `job.promptRecorded` 保证回退重试也只写一次。`DelegateRecorder.write` 把这条事件落盘，`read()` 把它过滤掉，不进过程渲染；`readPrompt()` 只供接口读取。codebuddy/dsh 的系统提示段 channel='message'。旧记录 status='none'。
- 自我优化 Prompt 页预览：`GET /api/evolve/prompt-preview?view=main|sub|pref` → `server/src/systemPrompt/preview.ts`（`mainPromptPreview` / `delegatePromptPreview` / `globalPreview`），复用 `Manager.appPromptParts`、`agentPromptSegments`（`server/src/delegate/agents.ts`）与 `delegateChannelNote`（`server/src/systemPrompt/delegate.ts`）。
- 主预览与真实启动共用 `runtime.ts:composeMainPrompt`，按会话当前配置、工具策略、能力会话与技能映射生成带来源标记的各段（含能力发现段及 pi / codex 追加的 `CLAUDE.md` 指令文件），保留各引擎工具前缀；预览不模拟 `unattended` 与请求级 `policy`。不再注入执行前确认要求，纪要工具 `record_decision` 独立判断。

## 踩坑
- 通用工具过滤会排除锁定的 delegate。Runner 启动时固定把原生子代理工具加入禁用列表；旧快照显式停用了 delegate 时委派系列工具保持停用，预览与启动参数一致，不再有 native 模式回退。
- 切段用的是**当前**配置，和会话启动时的取值可能不同：精确查找不到的段会留在相邻的 CLI 段里，不报错。
