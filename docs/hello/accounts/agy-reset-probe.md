---
paths:
  - server/src/accounts/reset-probe.ts
  - server/src/accounts/agy.ts
  - server/src/accounts/agy-reset-probe.ts
  - server/src/accounts/index.ts
  - server/src/accounts/codex.ts
  - server/src/accounts/codebuddy.ts
  - server/src/accounts/dsh.ts
  - server/src/accounts/pi.ts
  - server/src/engine/host/oneshotRunner.ts
  - server/src/http.ts
  - shared/src/protocol.ts
  - web/src/core/api.ts
  - web/src/ui/sidebar/AccountManager.tsx
  - web/src/ui/sidebar/AccountManagerRow.tsx
  - web/src/ui/sidebar/AccountMenu.tsx
---

## 概要

- **通用测试连通性与重置探测调度（`server/src/accounts/reset-probe.ts`）**：
  - 统一协议类型：`AccountTestResult`、`AccountLastTest`、`ResetProbeState`、`ResetProbeWindow`、`ResetProbeLastRun`、`ResetProbeStatus`（`Agy*` 旧名保留为类型别名）。手工 `testAccount(id)` 与重置探测是不同入口。停用账号可走专门的手工诊断占用，不因此开放自动采集、执行或重置探测。同账号测试并发去重（`testing` Map），固定英文短问候 `TEST_PROMPT = 'Hi! Please reply with just "OK".'`、超时 60s、回复截断 200 字、错误码 404（不存在）/ 503（未装 CLI）/ 400（未登录），本次诊断结果与快照的 `lastTest` 分开。只有仍允许写观测的当代目标才更新快照，不承诺停用时的结果落库。
  - **各类型测试路径与最便宜模型规则**：六家账号连通性测试统一经 `runAccountTest`（`server/src/engine/host/oneshotRunner.ts:753`）走新引擎一次性无工具会话执行（本机与虚拟机按 `namespaceOf` 分流，工具权限请求一律拒绝）：
    - **Antigravity（`AgyAccounts.testAccount`）**：`pickAgyTestModel` 取非 orchestrator Gemini 组 `findPrice` 最小 + 最低强度，退回 `gemini-4-hydrogen-low` / `currentModelId`；测试经 `runTest` 委托新引擎，本机测试成功后经共享采集器补采额度，补采失败不改变连通性结果。`safeCleanupProbeSession` 只清理独立状态探测（`readStatus`）自己建的会话，不处理连通性测试。
    - **Claude 订阅 / API Key / Kiro / CodeBuddy 主代理（`Accounts.testAccount`）**：`pickClaudeTestModel` 有映射时按目标模型 `findPrice` 取最小，查不到退回映射 `haiku` 别名 / 首个映射模型 / 默认；无映射按 `fetchCliModels` + `findPrice` 取最小（订阅退回 `haiku`）。
    - **Codex 订阅 / API Key（`CodexAccounts.testAccount`）**：`pickCodexTestModel` 按模型目录 + `findPrice` 最小 + 最低 reasoning effort；订阅测完经 `dual.local.codexRateLimits` 回读额度；一次性测试由引擎发 `thread/start(ephemeral: true)`，不持久化 rollout，管理器不扫描会话目录。
    - **CodeBuddy（`CodeBuddyAccounts.testAccount`）**：`pickCodeBuddyTestModel` 按 `credits` 倍率取最小（免费 0 优先，不走 `findPrice`）+ 最低 effort，保留 `usage.quota` 观测回写（代次不符或缺失不更新当前额度）；只有注入的测试实现返回会话编号，`cleanupCodeBuddySessionFile` 才能删 `.codebuddy/projects/<proj>/<sid>.jsonl`。
    - **DeepSeek（`DshAccounts.testAccount`）**：`pickDshTestModel` 按 `dshModelList` + `findPrice`（如 `deepseek-flash`）+ 最低 effort；只有注入的测试实现返回会话编号，`cleanupDshSessionFile` 才能删 `$DSH_HOME/sessions/` 中本次会话文件。
    - **Pi（`PiAccounts.testAccount`）**：`server.ts` 将引擎模型列表转成探测输入，`pickPiTestModel` 按 `findPrice` 取最小，无价格退回 `currentModelId`，其次首项。
    - 所有会话文件清理前经 `isPathInsideDir` + `realpathSync` 严格校验路径在账号目录内，拒绝 `..` 逃逸与符号链接。
- **通用窗口重置探测调度器（`ResetProbeScheduler`）**：
  - 适用范围：**Antigravity**（Gemini 组 5h 优先，无 5h 用 weekly；检测中 5h 出现即切换）、**Claude 订阅**（`claudeUsageToSnapshot`：`session` 5h，`resetsAt === null` 视为未固定）、**Codex 订阅**（`codexQuotaToSnapshot`：`primary` 5h，无 `primary` 用 `secondary` weekly，优先用 API 的 `windowMins`）。API Key / Kiro / CodeBuddy / DeepSeek / Pi 不支持探测（调用返回 400）。
  - 调度器按后端和账号登记额度重置探测。等待重置按窗口到期时间排程，检查态每 60 秒执行下一次读取。发起和回写复核账号可用性、原址身份与代次。停用、隐藏、移除或关库后旧定时器不能继续发任务，旧结果不能算到新账号。
  - 三类重置复查都经共享采集，只有完整样本时间推进才算读到新窗口。合并到别人的采集但完整样本时间未推进时，不论对方成败，仍有效才补一次；自己已读、取消、换代或停机不补。
  - Agy 列表一次读取本族账号和观测，用同一行的原址身份判断额度和探测状态。只有读取前修改时间和变更时间都已过去至少 2 秒，且读前后设备、文件号、变更时间、修改时间、大小一致，才缓存有效邮箱。命中时也检查这两个时间，近期改写、时间在未来时重读，文件缺失或为空时清除旧项；不缓存额度。异步任务边界仍直接读取凭据。
  - Agy 启动恢复等待绑定采集器，逐账号复核开关、代次和原身份，单个失败只记匿名警告并跳过。重置复查读存活进程没有额度时，在同一次采集期限内回退到一次性探测；等待代理等异步步骤后、启动前重新核对本轮仍有效，自动复查关闭、移除、换代或停机后不再启动。关闭复查只拦新进程，已发出的读取可能有常规采集在等，结果照常入库。周期采集不回退。测试后补采复用重置复查的 `refreshQuotaNow`，停用账号只诊断，不补采。
  - Agy 的 `resetProbeAt` 独立于额度和 `lastTest.at`。同毫秒阶段变化也能顺序记录，只比较白名单字段，状态变化且成功提交才通知[账号快照](account-snapshot.md)。单次测试成功不等于窗口已固定。
  - 固定判定：两次读取间隔 ≥ 50s 且 `resetsAt` 差 ≤ 30s；首次单读 `resetsAt ≤ readAt + 窗口长度 − 2min`。自动探测开关默认关，持久化在 `<accountDir>/cosyee-reset-probe.json`（Claude 默认账号在 `baseClaudeHome()`），`init()` 启动恢复；外层周窗口 ≥ 100% 时跳过发送等到重置。手动探测 `runNow` 不依赖开关，进行中切开关不打断本轮。
- **路由**：`POST /api/accounts/{test,reset-probe,reset-probe/run}`、`POST /api/agy-accounts/{test,reset-probe,reset-probe/run}`、`POST /api/codex-accounts/{test,reset-probe,reset-probe/run}`、`POST /api/codebuddy-accounts/test`、`POST /api/dsh-accounts/test`、`POST /api/pi-accounts/test`。
- **前端**：`AccountManager.tsx` 抽出共用 `renderProbeBar`；登录可用且认证方式明确的适用账号行 `⋯` 菜单提供「测试连通性」并在行内展示「测试中…」「连通 · Xs · model」或失败原因；Claude 订阅、Antigravity、Codex 订阅行没有单独的「手动探测」入口：它们的「测试连通性」直接调 `reset-probe/run`（发一次请求后每分钟检测窗口是否固定，行内先显示连通结果再显示「检测 X 窗口 n/3…」），另有 `⋯` 勾选式「自动探测」（默认关）及固定结果 / 告警文案；其余账号的「测试连通性」只调 `/test`。行 `⋯` 菜单是 modal 的 Radix 菜单，以 `useDismiss(..., { modal: true })` 登记，开着时点击（目标都是 `<html>`）不会连带关掉管理面板。

## 踩坑

- `agy` 的 `readStatus` 必须在杀掉 `agy acp` 进程之前调用，因为内置 language server 随 `agy acp` 一起退出。
