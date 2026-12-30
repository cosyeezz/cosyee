---
paths:
  - server/src/engine/shared/compact.ts
  - server/src/delegate/jobs.ts
  - server/src/delegate/turn.ts
  - server/src/delegate/compact.ts
  - server/src/delegate/updates.ts
  - server/src/delegate/usage.ts
  - server/src/delegate/backend.ts
  - server/src/engine/host/delegateBackend.ts
  - server/src/engine/adapters/acp/driver.ts
  - server/src/engine/adapters/agy/compact.ts
  - server/src/engine/adapters/agy/hooks.ts
  - server/src/engine/adapters/agy/agents.ts
  - server/src/accounts/agy-env.ts
  - server/src/engine/adapters/codebuddy/protocol.ts
  - server/src/engine/adapters/codebuddy/host.ts
  - server/src/engine/adapters/kirocli/protocol.ts
  - server/src/engine/adapters/kirocli/window.ts
  - server/src/engine/adapters/dsh/profile.ts
  - server/src/engine/shared/gatewayModels.ts
  - server/src/accounts/dsh-env.ts
  - server/src/engine/adapters/claude/session.ts
  - server/src/engine/adapters/codex/driver.ts
  - server/src/engine/adapters/codex/pool.ts
  - server/src/engine/adapters/codex/protocol.ts
  - server/src/engine/adapters/pi/driver.ts
  - server/src/accounts/pi-env.ts
  - server/src/delegate/record.ts
  - shared/src/protocol.ts
  - web/src/core/reducer/live.ts
  - web/src/core/reducer/history.ts
---

## 概要

委派子代理统一由宿主控制自动压缩（等工具结束中断 → 交接轮 → 后端按需压缩 → 带交接笔记续接），各后端原生自动压缩按各自窗口策略兜底。这里的交接笔记只用于委派自身续接。[主会话压缩](../sessions/idle-compact.md)在安全点无参直调原生入口，不等委派整理，不附加纪要或重点，也不主动插话；仅在下一次正常投递时按需同步委派状态。

- **阈值与提示词**（`server/src/engine/shared/compact.ts:4-34`）：`delegateCompactTokens()` 默认 `DELEGATE_AUTO_COMPACT_TOKENS = 190_000`，可用环境变量 `COSYEE_DELEGATE_COMPACT_TOKENS`（≥1000 整数，测试/验证用）覆盖；`nativeCompactTokens(window)` 返回 `max(190000, floor(window * 0.9))`；`COMPACT_HANDOFF_PROMPT` 与 `compactResumePrompt(note, compacted)` 定义交接与续接提示。
- **宿主编排**（`server/src/delegate/turn.ts`）：
  - **触发与去重**（`updates.ts` 的 `RunUpdates.request`）。上下文达到阈值且后端支持压缩时，`compactFiredThisItem` 保证一个队列项只触发一次。交接轮不触发，也不清除 `compactAwaitDrop`，避免 agy 回放用量导致重复中断。
  - **中断与交接**。`scheduleCompactInterrupt` 等工具结束或 `steerWaitMs` 超时，`fireCompactInterrupt` 中断本轮并标记 `compactAborted`。交接回复存入 `job.compactNote`，不进入最终结果。交接和压缩期间 `compacting` 屏蔽 steer，排空可取消正在压缩的请求。
  - **失败处理**（`turn.ts`、`compact.ts`）。交接轮失败会结束当前任务并报错。交接成功后 `beginCompact` 复核绑定、账号占用、后端实例和可用性，不符则报错。`runTurns` 只等待 `runner.compact()` 的原始 Promise；不支持压缩时同步降级。压缩失败仍用 `compactNote` 续接，并停用该任务后续宿主压缩。收尾只清本代压缩标记；发出 `resumed` 后同步安排落盘并取出续接项，不让排空微任务插入。
  - **过程事件与前端**：`DELEGATE_COMPACT_SUBTYPE = 'cosyee_delegate_compact'`（`shared/src/protocol.ts`，phase：`triggered`/`handoff`/`compacting`/`compacted`/`failed`/`resumed`，`formatDelegateCompactStep` 格式化）；`record.ts` 落盘，`web/src/core/reducer/live.ts` 与 `history.ts` 渲染为步骤文本。
- **后端接口与引擎适配**：`DelegateBackend.compact?`（`backend.ts:161`）返回 `{ ok, before?, after?, detail? }`，失败返回 `ok:false` 不抛错（取消可抛）。七种委派统一由 `GenericDelegateBackend.compact`（`engine/host/delegateBackend.ts:1158`）转调新引擎对应驱动的 `compact()`。
- **各后端压缩与原生兜底**：
  - **agy**（`engine/adapters/agy/compact.ts`、`engine/adapters/agy/agents.ts`、`engine/adapters/agy/hooks.ts`）：委派采用自定义 Agent 显式工具白名单（`--agent`）；手动压缩在原会话发宿主摘要请求后换新原生会话并回注摘要，默认 agent 场景发 `/compact` 并按回落用量决定是否报告 `after`；原生自动压缩由 `usage_update.used` 回落观测。
  - **codebuddy**（`engine/adapters/acp/driver.ts:691`、`engine/adapters/codebuddy/protocol.ts`、`engine/adapters/codebuddy/host.ts`）：启动环境剥离 `CODEBUDDY_AUTO_COMPACT_WINDOW`，沿用 CLI 默认原生兜底；空闲发 `/compact`，以内部完成标记（`codebuddy/protocol.ts`）或用量回落判定，未回落不报 `after`。
  - **kirocli**（`engine/adapters/acp/driver.ts:729`、`engine/adapters/kirocli/protocol.ts`、`engine/adapters/kirocli/window.ts`）：发 `_kiro/session/compact`（可带 `value: instructions`），等 `session_info_update` 完成信号并按实测持久化的模型窗口估算 `after`；原生兜底固定 `COMPACT_PERCENT = 80`。
  - **dsh**（`engine/adapters/acp/driver.ts:691-731`、`engine/adapters/dsh/profile.ts`、`dsh-env.ts`）：无内置压缩 RPC，关闭当前会话释放写锁后写入低阈值 `compaction-basic` 临时 patch，另起进程恢复同会话发 `"ok"` 触发压缩再关闭；接本机 CodeBuddy 网关（`/codebuddy`）时注入 `dshCodeBuddyGatewayModels()` 的 deepseek 模型目录与 `defaultContextWindow` 以正确推算窗口。
  - **claude**（`engine/adapters/claude/session.ts:990`）：在会话进程中写入 `/compact [instructions]`，只认主线程的 `system/compact_boundary`；原生兜底按窗口计算 `nativeCompactTokens(win) + CLAUDE_COMPACT_BUFFER`。
  - **codex**（`engine/adapters/codex/driver.ts:501`、`engine/adapters/codex/pool.ts`）：空闲时调 `thread/compact/start`，`contextCompaction` 标记失败或拒绝则失败，没有该 item 时用 `turn/completed` 判断；已知窗口模型按 `nativeCompactTokens(window)` 下发原生兜底，未知窗口不设。
  - **pi**（`engine/adapters/pi/driver.ts:515`、`pi-env.ts`）：经 RPC 发 `compact`，等非 `willRetry`（或带 `result`）的 `compaction_end`；按模型写 `reserveTokens = window - nativeCompactTokens(window)`，窗口未知或过小时清除覆盖。

## 踩坑

- agy 1.5.25 ACP 下 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 不生效，且非默认 agent（`--agent delegate`）拿不到 `/compact` → 去掉 `--agent delegate` 改默认 agent + `PreToolUse` 白名单 hook（hook 脚本内嵌在 `engine/adapters/agy/hooks.ts`，不放 `delegate/assets`——那里是出厂文本目录，`texts.test.ts` 会校验；脚本须始终退出码 0 输出合法 JSON，因 agy 对非 0 退出码非组织 hook 采用 fail-open）。
- Git Bash 下传 `/compact` 会被 MSYS 路径转换 → 需设 `MSYS_NO_PATHCONV=1`。
- Claude 在 `--disable-slash-commands` 下发 `/compact` 返回 `unavailable_headless` → 压缩专用进程通过 `allowSlashCommands` 去掉该参数。
- dsh 存在跨进程会话写锁（`SessionAlreadyOwnedError`），`--patch` 可重复叠加但同类插件 `config` 整块替换 → 先 `await closeSession()` 释放锁，再用独立文件名追加 `--patch` 覆盖 `compaction-basic` 阈值。
- Kiro CLI 自动压缩百分比上限为 80，超过时 `session/new` 直接报错 → 原生兜底夹在 `KIROCLI_MAX_COMPACT_PERCENT = 80`。
- Codex `thread/compacted` 在 0.174 已废弃不发，且轮内调用 `thread/compact/start` 会把当前 turn 变成 `interrupted` → 仅空闲调用，允许 `turn/completed` 兜底。

## 关键变更

- 2026-12 统一委派宿主自动压缩。各 CLI 的原生压缩可控性差异大，宿主默认在 19 万 token 时安排交接和压缩，由后端原生压缩兜底。
- 实机端到端验证（2026-12-07，低阈值 + 便宜模型）：claude、codebuddy、agy、dsh（经本机 CodeBuddy 网关）均触发压缩并靠交接笔记续接完成；codex 成功路径（无额度）、kirocli、pi（本机无账号）只有 mock 单测。
