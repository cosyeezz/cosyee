---
paths:
  - server/src/systemPrompt/
  - server/src/delegate/record.ts
  - server/src/delegate/jobs.ts
  - shared/src/systemPrompt.ts
  - web/src/ui/flow/systemPrompt/
---
# 会话系统提示词查看

## 概要
- 契约：`shared/src/systemPrompt.ts`（`SpSegment` / `SystemPromptVersion` / `SystemPromptView`）。服务端负责切段并附中文说明，前端只负责展示。
- 主会话：`GET /api/sessions/:id/system-prompt?cwd=` → `mainSystemPromptView`（`server/src/systemPrompt/main.ts`）。数据取自 CLI 会话 jsonl 里的 `api-request-shape` 记录，把 `shape.system[].text` 用 `\n\n` 拼起来。逐行扫描，只解析含该标记的行，按 size+mtime 缓存。同一 shapeHash 只取一次，系统文本相同的只留首版（tools 变化不算新版本）。历史接口的 KEEP_CHAIN 会过滤这类记录，所以这里单独读文件，不改历史过滤。
- 切段：`splitSystemPrompt`（`server/src/systemPrompt/segments.ts`）。先用 `Manager.appPromptParts(id)` 给出的当前各段（PATH/MODE/委派指引/全局偏好/精简模式/跨机）在全文里做精确子串查找，同时试一次换行压成空格的形态（Windows .cmd 转发会压平）。全局偏好和精简模式找不到时按开头标志「用户全局偏好：」「回复精简模式」定位到下一个已知段。余下部分按行首 `# ` 切段，围栏代码块里的不算；第一个标题前的是 `cli:intro`。
- 前端：`SystemPromptCapsule`（`web/src/ui/flow/systemPrompt/SystemPrompt.tsx`）通过 ConversationView 的 `header` 放在会话流最前，还有更早历史没加载时不显示。主会话在 MainApp 挂载，轮数或最后一轮状态变了就重拉；委派在 SubagentOverlay 挂载，只对 run.delegate 显示。抽屉 portal 到 body，右侧把 `version.text` 按 `seg.start` 切块原样显示，左侧是目录，中文说明放在目录项的 title 里。Esc 在捕获阶段处理，只关抽屉、不关子代理浮层。
- 中文说明表：`server/src/systemPrompt/describe.ts`。没收录的 CLI 标题写「暂无中文说明」。
- 没有形状记录时 status='reconstructed'，按 buildArgs 的顺序用空格重拼本应用段。
- 委派：`GET /api/sessions/:id/subagent/:toolUseId/system-prompt` → `delegateSystemPromptView`（`server/src/systemPrompt/delegate.ts`）。新会话首轮在 `jobs.ts` 的 `emitRoute()` 之后发出 `cosyee_delegate_prompt` 事件，各段原文分开存，由 `job.promptRecorded` 保证回退重试也只写一次。`DelegateRecorder.write` 把这条事件落盘，`read()` 把它过滤掉，不进过程渲染；`readPrompt()` 只供接口读取。codebuddy/dsh 的系统提示段 channel='message'。旧记录 status='none'。

## 踩坑
- 切段用的是**当前**配置，和会话启动时的取值可能不同：精确查找不到的段会留在相邻的 CLI 段里，不报错。
