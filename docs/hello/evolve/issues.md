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
  - server/src/evolve/helloWsKey.ts
  - server/src/delegate/jobs.ts
  - server/src/delegate/texts.ts
  - server/src/delegate/agents.ts
  - server/src/claude/runnerTypes.ts
  - server/src/engine/host/appResources.ts
  - server/src/engine/host/evolveMonitor.ts
  - server/src/browser/manager.ts
---

## 概要

自我优化的问题清单存在 `<数据目录>/evolve/issues.json`，由 `IssueStore`（`issues.ts`）维护。每次优化结束，每条问题都要有去向，不能一直留在待处理里没人管。

- 开启自我优化时，统一调度器每 30 秒运行 `evolve.monitor` 检查调用时长，每小时运行 `evolve.memory-scan` 扫描记忆收件箱、归档问题和重算变更结论。启用时立即执行一次记忆扫描，关闭自我优化或停止服务时注销任务。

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
- `updateChangeVerdicts`（`apply.ts`）随 `EvolveService.runMemoryScan` 重算验证期和出现率窗口没过完的变更，已回退的跳过：
  - `regressed`：有 regressions；`pending`：验证期未满；
  - 期满：关联对象验证期内活动量 ≥ `VERDICT_MIN_ACTIVITY`（10）为 `effective`，否则 `insufficient`；对象都不计活动量时只看复发，判 `effective`。
- 活动量 `EvolveService.activity(target, from, to)`：`agent:X` = monitor 里 agent=X 的任务数（`jobsSince`）；`skill:Y` = 主会话归因到该 skill 的调用数（`callsSince` + `skillTargetFromSummary`）；`hello:ws` = 该工作区 hello 查询事件数（`helloEvents.since`）；其它对象 null（不计）。
- `rates.before/after`：改动前后各 `RATE_WINDOW_DAYS`（7）天按关联问题的 (对象, 上报点) 统计的 hits 数（同点的其它记录一并计，legacy 不计）与活动量，面板按「每 10 次活动出现几次」显示（`fmtChangeRate`）。
- `replay`：回放评测结论（SKILL.md 第九节，`/evolve replay hello:<ws>` 手动跑：20 个功能提交当题目，每题派带 / 不带项目知识的 research 各一个，B 组传 `no_auto_skills`）。`cosyee-evolve replay-result <changeId|hello:<ws>> <json>` → `POST /api/evolve/replay-result` → `recordReplay`（`apply.ts`，`normalizeReplay` 校验，`hello:<ws>` 取文件在 `@hello/<ws>/` 下最近一次未回退的变更，再跑覆盖）；已解决页 `ChangeCard` 显示两组召回、工具调用、token。

## 监控信号

- Bash 类工具（`SHELL_TOOL_RE`）用 `monitor.shellSlowMs` / `shellSevereMs`（默认 90s / 300s），其他工具用 `slowCallMs` / `severeCallMs`；卡住时调用记录带 `stuck: true`。
- 调用以 error 结束且错误匹配 `/timed? ?out|超时/i` 时发 `timeout` 信号，报 kind `timeout`。
- 委派任务运行超过 `monitor.silentJobMs` 仍无工具调用、无输出时报 `agent:<名字>` 的 `stuck`「子代理长时间无动作」。
- redelegated：先前任务是内置子代理时归 `agent:<先前子代理>`，否则归 `delegate:guidance`。

## 上报入口

- 已没有 report_issue MCP 工具。纳入成长的 skill 页脚（见 growth.md）、主会话与子代理的提示词尾部「## 问题上报」段都运行 evolve 包装脚本 `<数据目录>/claude-plugin/bin/cosyee-evolve report --point <上报点> --<字段> …`（上报点声明制，字段随点而定，如 `exec_issue` 要 `--target --what --evidence`；旧 `--kind` 已不再接受）→ `POST /api/evolve/report`（读 `COSYEE_SESSION_ID`；带 `--job` 时证据前加 `agent=<名字>`）。
- 提示词尾部 exec_issue 段：文字 `execIssueText('sub'|'main', cli)`（`server/src/delegate/texts.ts`，主会话首行 `【问题上报】`，子代理首行 `## 问题上报`）。子代理由 `agentSystemPrompt(agent, evolveCli)` 经 `assembleDelegatePrompt` 在用户偏好之后追加，`DelegateJobs` 的 `evolveEnabled()` 为真且 `currentEvolveWrapper()` 已生成时才传，各后端（claude / codex / pi / acp 系）都吃 `BackendRunOptions.systemPrompt`，所以都有；主会话由 `claude/runnerTypes.ts` 的 `reportPrompt(enabled)` 经 `engine/host/appResources.ts` / `assembleMainPrompt` 追加到 `--append-system-prompt` 末尾，开关变化触发资源修订更新。对象可填 `skill:cosyee:<名>`、`tool:<工具名>`、`delegate:guidance`、`agent:<类型>`（主会话版多后两项说明）；填错由服务端返回可选列表。系统提示词面板的 `app:report` 段对应此文字，通用说明与委派指引里不再有「问题反馈」/ report-issue 句。
- 包装脚本路径：服务端 `currentEvolveWrapper()` 由 `ensureEvolvePlugin` 设置，没设置时不追加上报段。旧版 guidance.md 覆盖里残留的 report-issue 分节与 `{{REPORT_ISSUE}}` 占位符由 `migrateGuidance` 读取时丢掉；含旧分节名（如 `research-first`）的旧格式 guidance.md 由 `guidanceTemplate` 回退出厂默认，沿用 `delegate:guidance` 按文件版本去重上报，保留用户文件。
- hello CLI 的 `miss` 上报 kind `kb_miss`（带 `COSYEE_SESSION_ID`）；老数据里 `hello:` 下标题以「知识库未命中：」开头的 `doc_mismatch` 在 `IssueStore.load` 迁成 `kb_miss` 并重算 key。
- evolve 正文（`assets/SKILL.md`）含 `report --point` / `trace` / `upstream` / `skill-opt` / `trigger-eval` / `stage-result` 命令表、`skill:<target> stage:<key>` 模式分流、第十节「上报点定制」（`@growth/<对象 id>/points.json`）与第十一节「Skill 优化五阶段」（薄适配层，见 skill-opt.md）；审批在 evolve 会话内通过对话完成（`ExitPlanMode` / 用户回复），渲染走通用 `renderSkillDir`，assets 下 `references/` 随之复制，bundle 脚本整目录复制 assets 与 `upstream/`。
- `stripEvolveFooter` 认新「## 上报」与旧「## 问题记录」两种页脚；委派子代理注入 skill 时只去旧版（见 growth.md）。

## 子代理质量信号（source=job）

- `DelegateJobs` 每个任务结束（endGen；非用户发起的 stopJob）调用 `onJobResult`，manager 转给 `EvolveService.reportJobResult`：
  - 只读子代理（`allowedInPlanMode`）改了文件 → `out_of_scope` 严重「只读子代理改了文件」；
  - `error` 状态 → `job_error`「任务出错: …」，额度 / 限流 / 鉴权 / 取消（`classifyFailure`、`isErrorReply`）不记；
  - `done` 状态但整个任务 0 次工具调用（`DelegateJobResultInfo.toolCalls`，结果有正常文本也算）→ `sys.empty_job`，对象 `agent:<类型>`；
  - job 结果不再解析回答里的「## 问题反馈」「## 知识库不符」段，写了也不产生问题（`jobFeedback.ts` 已删；`helloWsKeyOf` 搬到 `helloWsKey.ts`，供 `wsKeyOf` 把 cwd 归到 `hello:<wsKey>`）。
- 只对内置子代理记 sys.out_of_scope / sys.job_error / sys.empty_job。`delegate_result` 末尾的 `helloMismatchNote` 提醒仍在 `delegate/jobs.ts`，与问题清单无关。
- 系统信号一律显式传 `point: 'sys.<kind>'`，`IssueReport.point` 必填，不再按 kind 推；kind 由 `kindOfPoint` 派生用于显示。
- 定位点（anchor）：有 monitor 调用的信号（slow / stuck / timeout / repeat_cmd / retry_loop）用 `anchorFromMonitorCall(call)`，带 `toolUseId`；委派类信号（orphan / long_context / long_job / redelegated / out_of_scope / job_error / empty_job）用 `delegateAnchor`：`{sessionId, taskId: conversationId, source:'delegate'}`，`taskId` 必须是任务自有 id（`dlg_…`，与注入的 `COSYEE_TASK_ID` 一致，不是 `jobId`——jobId 优先取 toolUseId），取不到就只留 sessionId。`conversationId` 由 `jobs.ts` 经 `DelegateJobResultInfo` / `DelegateLongRunInfo` / `OrphanProcess` / `noteDelegateStart` 透传。
- `sys.tab_conflict`：`BrowserSession.refreshChildren`（`browser/manager.ts`）发现主会话活动页属于某子会话、且没有可切回的非子代理页（切不回去）时，按 `targetId|owner` 边沿触发 `onTabConflict`（`BrowserManagerOptions`，server.ts 接到 `EvolveService.reportTabConflict`），记到 `skill:cosyee:browser`；能自动切回属于正常流程不上报。浏览器层拿不到 Cosyee 会话 id，caller / owner / 标签页写在证据 note 里，无 anchor。
- `sys.memory_backlog`（`memoryScan.ts`）、`sys.invalid_override`（覆盖文件校验回调）、`sys.index_overflow`（hello check）、`sys.upstream_invalid`（上游 skill-creator 更新契约校验失败，归 `skill:cosyee:builtin-skill-creator`）同样显式传点；未纳入成长的 skill 系统信号照常记录。

## 优化收尾 triage

- 命令：`cosyee-evolve triage --code <iss…> --watch <iss…>` → `POST /api/evolve/triage`（接受 agent token）。
- `--code` 把层级改成 `code`，状态仍是 open，面板「解决 bug」只认 `status=open && layer=code`（`web/src/ui/evolve/model.ts` `bugIssues`）。
- 只接受 open 问题，两组不能重叠；先全量校验再修改，失败返回 400 和不合格的 id。
- evolve skill 第三节「不改的问题及去向」要求每条写去向，第五节 apply 后执行 triage（没有文件改动也要执行）。

## 踩坑

- 12-02 以前通过 report_issue 上报的问题没有 layer 参数，要改代码的也默认归成文本层，导致「解决 bug」按钮灰掉；用 triage `--code` 修正。
