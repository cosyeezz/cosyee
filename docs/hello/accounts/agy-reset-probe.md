---
paths:
  - server/src/accounts/agy.ts
  - server/src/accounts/agy-reset-probe.ts
  - server/src/http.ts
  - shared/src/protocol.ts
  - web/src/ui/sidebar/AccountManager.tsx
  - web/src/ui/sidebar/AccountManagerRow.tsx
---

## 概要

- **测试连通性（`AgyAccounts.testAccount` / `POST /api/agy-accounts/test`）**：不复用 `probeDir` 的 TTL 缓存，按同账号并发去重，允许对 `disabled` 账号执行。起一次性 `agy acp`（复用 `probeDir` 的 spawn 与清理，结束后杀进程并清 `conversations/<sid>.db*` 与 `brain/<sid>`），执行 `initialize` → `session/new` → 选模型 → `session/set_model` → `session/prompt`（固定英文短问候 `Hi! Please reply with just "OK".`，超时 60s），回复含 `agyQuotaError` / `agyUpstreamError` 算失败；进程存活期间调用 `readStatus` 回读最新额度并更新 `list` 缓存，返回 `{ ok, model, ms, reply(截断 200 字), error, quota }`。
- **模型选择规则（`pickAgyTestModel`）**：只考虑 Gemini 组模型（`id` 以 `gemini-` 开头且不含 `orchestrator`），用 `findPrice(BUILTIN_PRICES)` 按 `input + output` 最低选基础模型，强度取最低档（`low`）；都查不到价格时退回 `gemini-4-hydrogen-low`，再不行用 `currentModelId`。
- **窗口固定语义与重置探测（`AgyResetProbeScheduler` / `POST /api/agy-accounts/reset-probe`）**：Gemini 额度窗口只有发出真实模型请求后才开始计时（`resetsAt` 固定），未开始计时的窗口每次读取 `resetsAt` 会随读取时刻漂移。**目标窗口规则**：Gemini 组有 `5h` 桶时用 `5h`，否则（如 Starter 计划只有 `weekly` 桶）用 `weekly`；发送后的检测里只要 `5h` 桶出现就立即切换为 `5h` 作目标。每账号独立开关（默认关，持久化在 `<accountDir>/cosyee-reset-probe.json`，进程重启 `init()` 重算计划）：
  - 判定已固定：同窗口两次读取（间隔 ≥ 50s）`resetsAt` 差值 ≤ 30s；首次开启只有一次读数时，`5h` 按 `resetsAt ≤ 读取时刻 + 5h − 2min`、`weekly` 按 `resetsAt ≤ 读取时刻 + 7d − 2min` 判已固定。
  - 调度节奏：目标窗口已固定且在未来 → 定时到 `resetsAt + 10s` 发一次 `testAccount`；无目标桶 / 未固定 / 已过期 → 立即发一次。发完后每 1 分钟读一次额度，某次确认已固定则按新 `resetsAt + 10s` 排下一轮；连续 3 次未固定或测试失败 → 进入 `warn` 告警（按目标窗口提示「5h 窗口未固定」或「周窗口未固定」）并停止本账号调度（开关保持开启，用户再点测试或重新开关恢复）。Gemini `weekly` 已用 ≥ 100% 时不发请求，等到 `weekly.resetsAt` 再重算。
- **手动探测（`AgyResetProbeScheduler.runNow` / `AgyAccounts.runResetProbe` / `POST /api/agy-accounts/reset-probe/run`）**：不依赖「重置探测」开关，调用后立即返回更新后的 `AgyResetProbeStatus`（进入 `sending` → `testAccount` → `checking` 每分钟 `readQuota` 最多 3 次，与自动探测共用固定判定与 5h 出现即切换目标窗口逻辑）；同账号已在 `sending` / `checking` 时直接返回当前状态不重复发送。结束后记录 `lastRun`（`{ at, ok, window, resetsAt? | error? }`）：开关开启时固定成功按现有逻辑排下一轮 `waiting`、失败/未固定进 `warn`；开关关闭时回 `idle` 并保留 `lastRun` 供界面展示。手动探测进行中切换开关不打断本轮检测，结束后按最新开关状态决定去向。
- **前端**：`AgyAccountEntry.resetProbe`（含 `window: '5h' | 'weekly'` 与 `lastRun?`）随 `GET /api/agy-accounts` 下发，服务端每次状态推进通过既有 `onChanged` → `agy.changed` → `version` 推送刷新列表（无需额外轮询）；管理账号 agy 行展开区常显「手动探测」按钮（`⋯` 菜单也有同名项，以及「测试连通性」和勾选式「重置探测」），进行中按钮禁用并显示「探测中…」，行内展示「已发送请求…」「检测 5h 窗口 / 周窗口 n/3…」「…已固定 · 重置 HH:MM（跨天带月/日）」或「探测失败：原因」/ 未固定告警。

## 踩坑

- `readStatus` 必须在杀掉 `agy acp` 进程之前调用，因为内置 language server 随 `agy acp` 一起退出。
