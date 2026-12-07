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
- **前端**：`AgyAccountEntry.resetProbe`（含 `window: '5h' | 'weekly'`）随 `GET /api/agy-accounts` 下发；管理账号 agy 行 `⋯` 菜单增加「测试连通性」和勾选式「重置探测」（`DropdownMenuCheckboxItem`），行内显示测试中、连通耗时与模型、失败原因、下次探测时间 / 目标窗口固定检测进度与告警文案。

## 踩坑

- `readStatus` 必须在杀掉 `agy acp` 进程之前调用，因为内置 language server 随 `agy acp` 一起退出。
