---
paths:
  - server/src/delegate/
  - shared/src/usage.ts
---

## 概要

接入第三方 Agent CLI 作委派后端一律完整接入：多账号、登录、登录态/可用性、额度是基础不是可选增强，不提「先最小接入、多账号以后再加」。探测阶段先确认 CLI 能否隔离配置目录/凭据，做不到即阻塞汇报；方案按完整范围出（账号、登录、额度、组件、账本、UI）。

用量统一走 `cosyee_usage` 事件（shared/src/usage.ts）。各后端口径（2026-11-27 实测 agy ACP 1.5.18、codex app-server 0.144.6）：

- agy：`session/update` 的 `usage_update {used,size}` 每次模型请求结束一条，used = 该次 input+cachedRead+output，size = 窗口（1048576）；每轮开头有 used:0。PromptResponse.usage 是本轮合计，output 已含 thought。无逐次拆分（conversations/<sid>.db、日志、ACP _meta 都没有）→ 按前缀缓存先验拆分（首次先验 = 上轮末次 used，第 k 次 = 第 k-1 次 used），标 estimated + allocated。session/new 不给窗口。
- codex：`thread/tokenUsage/updated` 每次请求一条，`last` = 本次、`total` = 累计、`modelContextWindow` = 窗口。inputTokens 已含 cachedInputTokens，无写缓存，output 含 reasoning。rollout 落盘在 `<CODEX_HOME>/sessions/**/rollout-*.jsonl`（token_count 事件）。
- claude 委派：`claude -p` stream-json 与 `~/.claude-subagents/<acct>/projects/...jsonl`、原生 agent jsonl 同构；窗口在 result.modelUsage[model].contextWindow。
- codebuddy：`session/update` 的 `usage_update` 依赖 `_meta.usage` + `_meta["codebuddy.ai/messageId"]` 产出逐次精确点；续接会话（以及崩溃/取消后重新 load 的会话）必须显式调一次 `session/set_model`（目标为 `resume.model`，缺失或不在模型列表时退回账号当前模型，不能因 `session.model` 相同而跳过），`set_model` / `set_config_option` 失败通过 `onWarn` 写入过程记录（`cosyee_delegate_warn`）。
- dsh：`usage_update {used,size}` 只给当前上下文估算值，精确用量在 `$DSH_HOME/sessions/<cwd>/<sid>/session.v4.jsonl.zstd` 的 `assistant/message`；流式期间有 `messageId` 时出 `dsh:<messageId>`，纯工具请求缺 `messageId` 时出 `dsh:<sid>:live:<turnId>:<seq>`（均标 estimated），轮末 `settle()` 按请求顺序把精确值写回同一批 id，多出来的再补 `dsh:<messageId>`，避免执行中沉默且不双计。
- 原生子代理：CLI 转发带 parent_tool_use_id 的 assistant（含 usage），但不转发子代理 stream_event，实时 output_tokens 可能偏小。
- 轮末兜底：`DelegateJobs`（`server/src/delegate/jobs.ts`）在一轮 prompt 结束时若本轮有模型输出或工具调用但零用量点，写入一条 `cosyee_delegate_warn` 进委派过程记录。

## 踩坑

- CodeBuddy 续接后整段零用量点：同账号 transient 重试续接或池内命中旧 `session.model` 时，若跳过 `session/set_model`，CodeBuddy CLI 日志反复报 `no explicit model on history-bearing session (replay hydrate race) — skip usage_update`，导致整段沉默 → 续接与重载一律显式 `session/set_model`（目标缺失或不可用时设账号当前模型），且失败不再静默吞错。
- dsh 纯工具请求运行中无用量点：旧实现在 `usage_update` 缺 `messageId` 时直接丢弃，只靠轮末 `settle()` 补点 → 缺 `messageId` 时也产出带稳定 `dsh:<sid>:live:<turnId>:<seq>` id 的估算点，轮末 `settle()` 按顺序同 id 覆盖。

## 关键变更

- 2026-11-28 用户纠正「多账号是基础，不是以后再加」，integrate-agent-cli 流程要能一次交付完备功能。
