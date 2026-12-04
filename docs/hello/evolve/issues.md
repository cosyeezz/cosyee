---
paths:
  - server/src/evolve/issues.ts
  - server/src/evolve/skill.ts
  - server/src/evolve/assets/SKILL.md
  - shared/src/evolve.ts
  - server/src/evolve/monitor.ts
  - server/src/evolve/service.ts
  - server/src/evolve/apply.ts
  - web/src/ui/evolve/
  - server/src/evolve/jobFeedback.ts
  - server/src/delegate/jobs.ts
---

## 概要

自我优化的问题清单存在 `<数据目录>/evolve/issues.json`，由 `IssueStore`（`issues.ts`）维护。每次优化结束，每条问题都要有去向，不能一直留在待处理里没人管。

## 计数与到期

- 每次出现往 `hits` 追加时间戳（最多 200 条）；`count` 是累计次数，只做展示。
- `summary()` 的对象 `count` 和 `isDue()` 只看最近 `issues.windowDays`（默认 14）天内的 hits；严重问题只有 `lastAt` 在窗口内才算到期，过期的严重问题不会一直挂着。
- 老数据没有 hits，加载时用 `[lastAt]` 补，前 14 天窗口计数会偏低。
- 去重 key 里的路径只留文件名（`normalizeTitle`），不同文件的同类问题不再并成一条。
- 每条问题带 `source`（monitor / report / scan / hello / validation / job）。

## 状态

- `open` 待处理：只有它计入面板角标、`summary()` 和 `isDue()`。
- `verifying` 验证中：evolve apply 的 `issueIds`，或 bug 模式 `resolve --commit`（提交哈希在源码仓库里 `git cat-file -e` 校验，不存在则 400）。只接受 open / watching 的问题。`verifyUntil = now + issues.verifyDays`（默认 7）。期内再出现：转回 open、`history` 记 `{changeId|fixCommit, outcome:'regressed'}`，并经 `onRegression` 把 `{issueId, at}` 写进变更记录的 `regressions`。期满由每小时定时器（`archive()`）转 resolved；期满后定时器没跑到之前再出现，按 resolved 处理，不算这次变更的复发。
- `resolved` 已解决：验证期满，或面板「结束验证」/「标为已解决」手动转入。再出现就重开，同样记 `history`。
- 按条件判定的问题（记忆收件箱）在 apply 改到 `@memory/<ws>` 时由 `resolveCondition('memory:<ws>')` 直接转 resolved，不走验证期。
- `watching` 观察中：优化时判定暂不改（偶发、任务本身重、证据不足）。转入时记 `watchBase = count`、`watchedAt`；再出现 `WATCH_REOPEN_COUNT`（2）次或收到严重上报时自动重开并立即推送；`max(lastAt, watchedAt)` 超过 `archiveDays` 归档。
- `ignored` 已忽略：只由用户在面板上手动操作，再出现只追加证据，不计数、不升级严重、不重开，所以 evolve 不用它收尾。
- `archived` 已归档：`lastAt` 超过 `archiveDays` 的 open 问题（不论次数）、超期的观察中问题、对象已下线（`!isBuiltinTarget`）的问题。归档在加载时和每小时的定时器里执行。再出现就重开。

## 变更效果结论

- 变更记录（`<数据目录>/evolve/changes/<id>.json`）带 `verdict`、`regressions`、`rates`。apply 时写 `pending`；老记录在 `listChanges` 里补 `pending`。
- `updateChangeVerdicts`（`apply.ts`）在每小时定时器（`EvolveService.runMemoryScan`）里重算验证期和出现率窗口没过完的变更，已回退的跳过：
  - `regressed`：有 regressions；`pending`：验证期未满；
  - 期满：关联对象验证期内活动量 ≥ `VERDICT_MIN_ACTIVITY`（10）为 `effective`，否则 `insufficient`；对象都不计活动量时只看复发，判 `effective`。
- 活动量 `EvolveService.activity(target, from, to)`：`agent:X` = monitor 里 agent=X 的任务数（`jobsSince`）；`skill:Y` = 主会话归因到该 skill 的调用数（`callsSince` + `skillTargetFromSummary`）；`hello:ws` = 该工作区 hello 查询事件数（`helloEvents.since`）；其它对象 null（不计）。
- `rates.before/after`：改动前后各 `RATE_WINDOW_DAYS`（7）天关联问题 hits 数与活动量，面板按「每 10 次活动出现几次」显示（`fmtChangeRate`）。
- `replay`：回放评测结论（SKILL.md 第九节，`/evolve replay hello:<ws>` 手动跑：20 个功能提交当题目，每题派带 / 不带项目知识的 research 各一个，B 组传 `no_auto_skills`）。`cosyee-evolve replay-result <changeId|hello:<ws>> <json>` → `POST /api/evolve/replay-result` → `recordReplay`（`apply.ts`，`normalizeReplay` 校验，`hello:<ws>` 取文件在 `@hello/<ws>/` 下最近一次未回退的变更，再跑覆盖）；已解决页 `ChangeCard` 显示两组召回、工具调用、token。

## 监控信号

- Bash 类工具（`SHELL_TOOL_RE`）用 `monitor.shellSlowMs` / `shellSevereMs`（默认 90s / 300s），其他工具用 `slowCallMs` / `severeCallMs`；卡住时调用记录带 `stuck: true`。
- 调用以 error 结束且错误匹配 `/timed? ?out|超时/i` 时发 `timeout` 信号，报 kind `timeout`。
- 委派任务运行超过 `monitor.silentJobMs` 仍无工具调用、无输出时报 `agent:<名字>` 的 `stuck`「子代理长时间无动作」。
- redelegated：先前任务是内置子代理时归 `agent:<先前子代理>`，否则归 `delegate:guidance`。

## 上报入口

- 已没有 report_issue MCP 工具。主会话（委派指引 `report-issue` 分节）和内置 skill 页脚（`evolveFooter`）都改为运行 evolve 包装脚本 `<数据目录>/claude-plugin/bin/cosyee-evolve report --target … --kind … --title …` → `POST /api/evolve/report`（读 `COSYEE_SESSION_ID`；带 `--job` 时证据前加 `agent=<名字>`）。
- 包装脚本路径：服务端 `currentEvolveWrapper()` 由 `ensureEvolvePlugin` 设置，没设置时委派指引不加上报句。旧版 guidance.md 覆盖里 report-issue 分节没有 `{{EVOLVE_CLI}}` 时由 `migrateGuidance` 换成出厂文本。
- hello CLI 的 `miss` 上报 kind `kb_miss`（带 `COSYEE_SESSION_ID`）；老数据里 `hello:` 下标题以「知识库未命中：」开头的 `doc_mismatch` 在 `IssueStore.load` 迁成 `kb_miss` 并重算 key。
- `stripEvolveFooter` 同时认新命令和旧工具名，委派子代理注入 skill 时去掉页脚。

## 子代理质量信号（source=job）

- `DelegateJobs` 每个任务结束（endGen；非用户发起的 stopJob）调用 `onJobResult`，manager 转给 `EvolveService.reportJobResult`：
  - 只读子代理（`allowedInPlanMode`）改了文件 → `out_of_scope` 严重「只读子代理改了文件」；
  - `error` 状态 → `job_error`「任务出错: …」，额度 / 限流 / 鉴权 / 取消（`classifyFailure`、`isErrorReply`）不记；
  - 回答末尾的 `## 问题反馈` 段（system-notes 要求，每行 `- [对象] 问题`，最多 5 条）→ kind `other`，对象是内置的就用它，否则归 `agent:<名字>`；
  - `## 知识库不符` 段 → 任务 cwd 所在主仓库（worktree 归主仓库，`helloWsKeyOf`）的 `hello:<wsKey>` 的 `doc_mismatch`，工作区未登记时不记。
- 只对内置子代理记 out_of_scope / job_error；解析逻辑在 `jobFeedback.ts`。
- claude 后端的系统提示也拼上 `roleText()`（含 system-notes），否则 claude 子代理看不到「问题反馈」要求。

## 优化收尾 triage

- 命令：`cosyee-evolve triage --code <iss…> --watch <iss…>` → `POST /api/evolve/triage`（接受 agent token）。
- `--code` 把层级改成 `code`，状态仍是 open，面板「解决 bug」只认 `status=open && layer=code`（`web/src/ui/evolve/model.ts` `bugIssues`）。
- 只接受 open 问题，两组不能重叠；先全量校验再修改，失败返回 400 和不合格的 id。
- evolve skill 第三节「不改的问题及去向」要求每条写去向，第五节 apply 后执行 triage（没有文件改动也要执行）。

## 踩坑

- 12-02 以前通过 report_issue 上报的问题没有 layer 参数，要改代码的也默认归成文本层，导致「解决 bug」按钮灰掉；用 triage `--code` 修正。
