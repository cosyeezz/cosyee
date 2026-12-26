---
paths:
  - server/src/systemPrompt/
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
- 契约：`shared/src/systemPrompt.ts`（`SpSegment` / `SystemPromptVersion` / `SystemPromptView` / `PromptSegment`）。服务端负责切段并附中文说明，前端只负责展示。
- 拼装纯函数与唯一入口：`server/src/systemPrompt/assemble.ts`（`assembleMainPrompt` / `assembleDelegatePrompt` / `joinPromptSegments`）与 `server/src/systemPrompt/runtime.ts`（`composeMainPrompt`）。子代理按代理正文 → 通用说明 → 用户偏好 → 问题上报拼装（已移除旧 `role.md`）。主会话启动（`appResources.ts`）、预览（`Manager.appPromptParts`）与切段共用 `composeMainPrompt`，一次准备输入并产出带来源标记的 `segments` 与全文 `text`。
- 主会话先拼回复 → 工作方式 → 委派 → 用户偏好 → 跨机委派，后三段按条件加入；自我优化开启且上报文本非空时，各引擎均追加【问题上报】。非 Claude 引擎（codex、codebuddy、agy、pi、dsh、kirocli）追加【引擎工具与记忆】（工具前缀与用法、除 kirocli 外有可见技能时列出清单、读到非空 `MEMORY.md` 时附自动记忆）；启用能力发现时追加 `main:discovery`；pi 和 codex 再依次追加已存在的全局 `CLAUDE.md`、项目根 `CLAUDE.md` 和项目 `.claude/CLAUDE.md` 正文，agy 与 claude 不追加。
- 回复精简（`cavemanLine`）并入【回复】块，主会话在【工作方式】用 `notesPrompt(dir)` 替换 `WORK_PROMPT.decision`，由 `appResources` 准备会话纪要目录，子代理没有该段。各段用 `\n\n` 连接。
- `main:delegate` 固定部分说明用户分工优先、简单定位和小改可直接做、深度调研必须委派。核心角色全关也保留固定部分，无可用调研角色只报告该部分受阻，不回退原生。旧快照停用 delegate 工具时整段不注入。通用【工作方式】只说明小改可跳过计划。分工按 research → verify → implement 的固定顺序列出已启用项，同时启用 research 和 implement 才附两步都委派时的交接要求。四引擎共用 `enabledDelegateCoreAgents` 过滤这三个名称，组装分工时不扫描磁盘代理目录。同名覆盖只改变角色内容，实际委派仍按完整代理列表解析。停用不影响子角色资产预览。
- 主会话：`GET /api/sessions/:id/system-prompt?cwd=` → `mainSystemPromptView`（`server/src/systemPrompt/main.ts`）。数据取自 CLI 会话 jsonl 里的 `api-request-shape` 记录，把 `shape.system[].text` 用 `\n\n` 拼起来。逐行扫描，只解析含该标记的行，按 size+mtime 缓存。同一 shapeHash 只取一次，系统文本相同的只留首版（tools 变化不算新版本）。历史接口的 KEEP_CHAIN 会过滤这类记录，所以这里单独读文件，不改历史过滤。
- 切段：`splitSystemPrompt`（`server/src/systemPrompt/segments.ts`）。先用 `Manager.appPromptParts(id)` 返回的 `PromptSegment[]` 在全文里做精确子串查找，同时试一次换行压成空格的形态（Windows .cmd 转发会压平）。用户偏好找不到时按开头标志「【用户偏好】」「用户全局偏好：」（及旧版独立「回复精简模式」）定位到下一个已知段。余下部分按行首 `# ` 切段，围栏代码块里的不算；第一个标题前的是 `cli:intro`。
- 前端：`SystemPromptCapsule`（`web/src/ui/flow/systemPrompt/SystemPrompt.tsx`）通过 ConversationView 的 `header` 放在会话流最前，还有更早历史没加载时不显示。主会话在 MainApp 挂载，轮数或最后一轮状态变了就重拉；委派在 SubagentOverlay 挂载，只对 run.delegate 显示。抽屉 portal 到 body，右侧把 `version.text` 按 `seg.start` 切块原样显示，左侧是目录，中文说明放在目录项的 title 里。Esc 在捕获阶段处理，只关抽屉、不关子代理浮层。
- 中文说明表：`server/src/systemPrompt/describe.ts`。没收录的 CLI 标题写「暂无中文说明」；中文应用段不附 `descZh`。
- 没有形状记录时 status='reconstructed'，用 `joinPromptSegments` 重拼本应用段。
- 委派：`GET /api/sessions/:id/subagent/:toolUseId/system-prompt` → `delegateSystemPromptView`（`server/src/systemPrompt/delegate.ts`）。新会话首轮在 `jobs.ts` 的 `emitRoute()` 之后发出 `cosyee_delegate_prompt` 事件，各段原文分开存（新记录不再写 `role`，旧记录含 `role` 仍可显示），由 `job.promptRecorded` 保证回退重试也只写一次。`DelegateRecorder.write` 把这条事件落盘，`read()` 把它过滤掉，不进过程渲染；`readPrompt()` 只供接口读取。codebuddy/dsh 的系统提示段 channel='message'。旧记录 status='none'。
- 自我优化 Prompt 页预览：`GET /api/evolve/prompt-preview?view=main|sub|pref` → `server/src/systemPrompt/preview.ts`（`mainPromptPreview` / `delegatePromptPreview` / `globalPreview`），复用 `Manager.appPromptParts`、`agentPromptSegments`（`server/src/delegate/agents.ts`）与 `delegateChannelNote`（`server/src/systemPrompt/delegate.ts`）。
- 主预览与真实启动共用 `runtime.ts:composeMainPrompt`，按会话当前配置、工具策略、能力会话与技能映射生成带来源标记的各段（含能力发现段及 pi / codex 追加的 `CLAUDE.md` 指令文件），保留各引擎工具前缀；预览不模拟 `unattended` 与请求级 `policy`。agy 桥创建时固定 `promptPermissionMode`（缺省 auto），运行中切换权限不改变已发送的计划行；预览沿用该值，桥尚未创建时取当前配置。其他引擎按 EnterPlanMode 是否启用决定计划行，按 `confirm_intent` 与 `record_decision` 是否同时允许决定意图工具段。

## 踩坑
- 通用工具过滤会排除锁定的 delegate。Runner 启动时固定把原生子代理工具加入禁用列表；旧快照显式停用了 delegate 时委派系列工具保持停用，预览与启动参数一致，不再有 native 模式回退。
- 切段用的是**当前**配置，和会话启动时的取值可能不同：精确查找不到的段会留在相邻的 CLI 段里，不报错。
