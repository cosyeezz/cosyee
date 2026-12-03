---
paths:
  - server/src/evolve/issues.ts
  - server/src/evolve/skill.ts
  - server/src/evolve/assets/SKILL.md
  - shared/src/evolve.ts
  - web/src/ui/evolve/
---

## 概要

自我优化的问题清单存在 `<数据目录>/evolve/issues.json`，由 `IssueStore`（`issues.ts`）维护。每次优化结束，每条问题都要有去向，不能一直留在待处理里没人管。

## 状态

- `open` 待处理：只有它计入面板角标、`summary()` 和 `isDue()`。
- `resolved` 已解决：evolve apply 的 `issueIds`，或 bug 模式 `resolve --commit`。再出现就重开。
- `watching` 观察中：优化时判定暂不改（偶发、任务本身重、证据不足）。转入时记 `watchBase = count`、`watchedAt`；再出现 `WATCH_REOPEN_COUNT`（2）次或收到严重上报时自动重开并立即推送；`max(lastAt, watchedAt)` 超过 `archiveDays` 归档。
- `ignored` 已忽略：只由用户在面板上手动操作，再出现只累加、不重开，所以 evolve 不用它收尾。
- `archived` 已归档：只出现过 1 次且超过 `archiveDays` 的 open 问题，或超期的观察中问题。再出现就重开。

## 优化收尾 triage

- 命令：`cosyee-evolve triage --code <iss…> --watch <iss…>` → `POST /api/evolve/triage`（接受 agent token）。
- `--code` 把层级改成 `code`，状态仍是 open，面板「解决 bug」只认 `status=open && layer=code`（`web/src/ui/evolve/model.ts` `bugIssues`）。
- 只接受 open 问题，两组不能重叠；先全量校验再修改，失败返回 400 和不合格的 id。
- evolve skill 第三节「不改的问题及去向」要求每条写去向，第五节 apply 后执行 triage（没有文件改动也要执行）。

## 踩坑

- 12-02 以前通过 report_issue 上报的问题没有 layer 参数，要改代码的也默认归成文本层，导致「解决 bug」按钮灰掉；用 triage `--code` 修正。
