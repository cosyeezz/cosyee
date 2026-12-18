---
paths:
  - server/src/delegate/compact.ts
  - server/src/delegate/jobs.ts
  - server/src/delegate/backend.ts
  - server/src/delegate/acpPool.ts
  - server/src/delegate/agyAcp.ts
  - server/src/accounts/agy-tool-guard-script.ts
  - server/src/accounts/agy-env.ts
  - server/src/delegate/codebuddyAcp.ts
  - server/src/delegate/kirocliAcp.ts
  - server/src/delegate/usage/kirocliUsage.ts
  - server/src/delegate/dshAcp.ts
  - server/src/delegate/dshPatch.ts
  - server/src/accounts/dsh-env.ts
  - server/src/delegate/claudeBackend.ts
  - server/src/delegate/codexAppServer.ts
  - server/src/delegate/codexEvents.ts
  - server/src/delegate/codexProtocol.ts
  - server/src/delegate/piBackend.ts
  - server/src/delegate/piEvents.ts
  - server/src/accounts/pi-env.ts
  - server/src/delegate/record.ts
  - shared/src/protocol.ts
  - web/src/core/reducer/live.ts
  - web/src/core/reducer/history.ts
---

## 概要

委派子代理统一由宿主控制自动压缩（等工具结束中断 → 交接轮 → 后端按需压缩 → 带交接笔记续接），各后端原生自动压缩退居窗口 90% 兜底。

- **阈值与提示词**（`server/src/delegate/compact.ts:4-34`）：`delegateCompactTokens()` 默认 `DELEGATE_AUTO_COMPACT_TOKENS = 190_000`，可用环境变量 `COSYEE_DELEGATE_COMPACT_TOKENS`（≥1000 整数，测试/验证用）覆盖；`nativeCompactTokens(window)` 返回 `max(190000, floor(window * 0.9))`；`COMPACT_HANDOFF_PROMPT` 与 `compactResumePrompt(note, compacted)` 定义交接与续接提示。
- **宿主编排**（`server/src/delegate/jobs.ts`）：
  - **触发与去重**（`jobs.ts:3670-3687`）。上下文达到阈值且后端支持压缩时，`compactFiredThisItem` 保证一个队列项只触发一次。交接轮不触发，也不清除 `compactAwaitDrop`，避免 agy 回放用量导致重复中断。
  - **中断与交接**。`scheduleCompactInterrupt` 等工具结束或 `steerWaitMs` 超时，`fireCompactInterrupt` 中断本轮并标记 `compactAborted`。交接回复存入 `job.compactNote`，不进入最终结果。交接和压缩期间 `compacting` 屏蔽 steer，排空可取消正在压缩的请求。
  - **失败处理**（`jobs.ts:4034-4041, 4122-4221`）。交接轮失败会结束当前任务并报错。交接成功后调用 `runner.compact()`，即使压缩失败也用 `compactNote` 续接，并停用该任务后续宿主压缩。
  - **过程事件与前端**：`DELEGATE_COMPACT_SUBTYPE = 'cosyee_delegate_compact'`（`shared/src/protocol.ts:2629-2734`，phase：`triggered`/`handoff`/`compacting`/`compacted`/`failed`/`resumed`，`formatDelegateCompactStep` 格式化）；`record.ts:363-375` 落盘，`web/src/core/reducer/live.ts:151-159` 与 `history.ts:344-348` 渲染为步骤文本。
- **后端接口与 ACP 池**：`DelegateBackend.compact?`（`backend.ts:107-137`）返回 `{ ok, before?, after?, detail? }`，失败返回 `ok:false` 不抛错（取消可抛）。`AcpFlavor.compactSession` + `AcpCompactContext`（`acpPool.ts:203-229, 2140-2154`）提供 `request`、`onSessionUpdate`、`lastContextTokens`、可 await 的 `closeSession()`（释放跨进程会话写锁）和 `spawnSpecFor(extraArgs)`（另起临时进程）。
- **各后端压缩与原生兜底**：
  - **agy**（`agyAcp.ts:77-87, 154-193`、`agy-env.ts:94-180`、`agy-tool-guard-script.ts`）：去掉 `--agent delegate` 改默认 agent，改用 `PreToolUse` 白名单 hook（`cosyee-tool-guard.mjs` 合并进 `<geminiDir>/config/hooks.json`）限制工具；空闲发 `/compact`，这一轮 `end_turn` 即判成功；`/compact` 期间的 `usage_update` 是摘要请求本身的用量（实测大于压缩前），只在小于 before 时作为 after 报告；移除无效的 `AGY_CLI_AUTO_COMPACT_OVERRIDE`。
  - **codebuddy**（`codebuddyAcp.ts:108-152, 266-318`）：原生兜底去掉 `CODEBUDDY_AUTO_COMPACT_WINDOW`/`CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE` 沿用 CLI 默认（窗口 92%）；`preparePromptText` 不给 `/compact` 加系统提示前缀；空闲发 `/compact`，以 `_meta['codebuddy.ai/isCompactInternal'] === true`（或用量回落）判定，宽限 150ms 等 `usage_update`；该用量同样可能是摘要请求本身的，没回落就不报 after。
  - **kirocli**（`kirocliAcp.ts:57-60, 189-203, 500-599`、`kirocliUsage.ts:59-78, 147-152`）：发 `_kiro/session/compact`（可带 `value: instructions`），等 `session_info_update` 的 `_meta.kiro.kind === 'summarization_completed'`，由 `context_usage` 估算 `after`；原生兜底百分比夹在 `[1, 80]`。
  - **dsh**（`dshAcp.ts:236-450`、`dshPatch.ts:12, 113-257`、`dsh-env.ts:46-54`）：无内置压缩 RPC → `closeSession()` 释放锁 → 写低阈值临时 patch（`cosyee.compact.<tag>.patch.yml`，追加在正常 patch 之后）→ 另起进程 `initialize → session/resume(同 cwd) → session/prompt("ok")` 触发 `compaction-basic` → `session/close`；接本机 CodeBuddy 网关（`/codebuddy`）时注入 `dshCodeBuddyGatewayModels()` 的 deepseek 模型目录以正确推算窗口。
  - **claude**（`claudeBackend.ts:98-105, 454, 483-508, 1148-1365`）：另起 `-p --resume <sid>` 且不带 `--disable-slash-commands`，stdin 写 `/compact [instructions]`，只认主线程（无 `parent_tool_use_id`）的 `system/compact_boundary`；原生兜底为 `nativeCompactTokens(win) + CLAUDE_COMPACT_BUFFER`。
  - **codex**（`codexAppServer.ts:1527-1676`）。空闲时调 `thread/compact/start`，`contextCompaction` 标记失败或拒绝则失败。没有该 item 时用 `turn/completed` 判断。取消或超时调 `interruptCompact`。
  - **pi**（`piBackend.ts:705-854`、`pi-env.ts:59-95`）。另起同会话 RPC 进程发 `compact`，等非 `willRetry` 的 `compaction_end`。按模型写 `reserveTokens = window - nativeCompactTokens(window)`，窗口未知或过小时清除覆盖。

## 踩坑

- agy 1.5.25 ACP 下 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 不生效，且非默认 agent（`--agent delegate`）拿不到 `/compact` → 去掉 `--agent delegate` 改默认 agent + `PreToolUse` 白名单 hook（hook 脚本内嵌在 `agy-tool-guard-script.ts`，不放 `delegate/assets`——那里是出厂文本目录，`texts.test.ts` 会校验；脚本须始终退出码 0 输出合法 JSON，因 agy 对非 0 退出码非组织 hook 采用 fail-open）。
- Git Bash 下传 `/compact` 会被 MSYS 路径转换 → 需设 `MSYS_NO_PATHCONV=1`。
- Claude 在 `--disable-slash-commands` 下发 `/compact` 返回 `unavailable_headless` → 压缩专用进程通过 `allowSlashCommands` 去掉该参数。
- dsh 存在跨进程会话写锁（`SessionAlreadyOwnedError`），`--patch` 可重复叠加但同类插件 `config` 整块替换 → 先 `await closeSession()` 释放锁，再用独立文件名追加 `--patch` 覆盖 `compaction-basic` 阈值。
- Kiro CLI 自动压缩百分比上限为 80，超过时 `session/new` 直接报错 → 原生兜底夹在 `KIROCLI_MAX_COMPACT_PERCENT = 80`。
- Codex `thread/compacted` 在 0.174 已废弃不发，且轮内调用 `thread/compact/start` 会把当前 turn 变成 `interrupted` → 仅空闲调用，允许 `turn/completed` 兜底。

## 关键变更

- 2026-12 统一委派宿主自动压缩。各 CLI 的原生压缩可控性差异大，宿主默认在 19 万 token 时安排交接和压缩，由后端原生压缩兜底。
- 实机端到端验证（2026-12-07，低阈值 + 便宜模型）：claude、codebuddy、agy、dsh（经本机 CodeBuddy 网关）均触发压缩并靠交接笔记续接完成；codex 成功路径（无额度）、kirocli、pi（本机无账号）只有 mock 单测。
