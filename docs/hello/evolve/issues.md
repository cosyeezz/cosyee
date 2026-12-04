---
paths:
  - server/src/evolve/issues.ts
  - server/src/evolve/skill.ts
  - server/src/evolve/assets/SKILL.md
  - shared/src/evolve.ts
  - server/src/evolve/monitor.ts
  - server/src/evolve/service.ts
  - web/src/ui/evolve/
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
- `resolved` 已解决：evolve apply 的 `issueIds`，或 bug 模式 `resolve --commit`（提交哈希在源码仓库里 `git cat-file -e` 校验，不存在则 400）。只接受 open / watching 的问题。再出现就重开，并把原 `changeId` / `fixCommit` 记进 `history`（`outcome: 'regressed'`）。
- 按条件判定的问题（记忆收件箱）在整理完成时由 `resolveCondition` 直接转 resolved。
- `watching` 观察中：优化时判定暂不改（偶发、任务本身重、证据不足）。转入时记 `watchBase = count`、`watchedAt`；再出现 `WATCH_REOPEN_COUNT`（2）次或收到严重上报时自动重开并立即推送；`max(lastAt, watchedAt)` 超过 `archiveDays` 归档。
- `ignored` 已忽略：只由用户在面板上手动操作，再出现只追加证据，不计数、不升级严重、不重开，所以 evolve 不用它收尾。
- `archived` 已归档：`lastAt` 超过 `archiveDays` 的 open 问题（不论次数）、超期的观察中问题、对象已下线（`!isBuiltinTarget`）的问题。归档在加载时和每小时的定时器里执行。再出现就重开。

## 监控信号

- Bash 类工具（`SHELL_TOOL_RE`）用 `monitor.shellSlowMs` / `shellSevereMs`（默认 90s / 300s），其他工具用 `slowCallMs` / `severeCallMs`；卡住时调用记录带 `stuck: true`。
- 调用以 error 结束且错误匹配 `/timed? ?out|超时/i` 时发 `timeout` 信号，报 kind `timeout`。
- 委派任务运行超过 `monitor.silentJobMs` 仍无工具调用、无输出时报 `agent:<名字>` 的 `stuck`「子代理长时间无动作」。
- redelegated：先前任务是内置子代理时归 `agent:<先前子代理>`，否则归 `delegate:guidance`。

## 优化收尾 triage

- 命令：`cosyee-evolve triage --code <iss…> --watch <iss…>` → `POST /api/evolve/triage`（接受 agent token）。
- `--code` 把层级改成 `code`，状态仍是 open，面板「解决 bug」只认 `status=open && layer=code`（`web/src/ui/evolve/model.ts` `bugIssues`）。
- 只接受 open 问题，两组不能重叠；先全量校验再修改，失败返回 400 和不合格的 id。
- evolve skill 第三节「不改的问题及去向」要求每条写去向，第五节 apply 后执行 triage（没有文件改动也要执行）。

## 踩坑

- 12-02 以前通过 report_issue 上报的问题没有 layer 参数，要改代码的也默认归成文本层，导致「解决 bug」按钮灰掉；用 triage `--code` 修正。
