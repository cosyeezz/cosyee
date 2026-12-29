---
paths:
  - server/src/hub/assignmentPort.ts
  - server/src/hub/assignmentPort.test.ts
---

## 概要

`createAssignmentPort(host)` 交给 `HubAssignments`，未提供可信宿主时不返回实例、不授权、不投递。只读对账用已有 `DelegateJobs.list()` 的 conversationId 和 state，不加载、恢复、重派或开新会话。每个实例保持稳定视图；换实例后旧视图失效。`AssignmentPort.permits(task, assignment, expected)` 的第三参必须是最初 `lookup` 返回的 `jobs` 视图。适配器先比对视图，再调用宿主原有的 `permits(parent, task, assignment)`，返回前复核底层实例。

宿主待接：

- `current(ownerId)` 从管理器已授权的原架构师登记取 taskId、sessionId 和已有 DelegateJobs 实例。`permits` 核对实际发起人、隔离树、具体资源和父子权限；不能只凭任务状态。
- `onFinish` 和重启补投从原 `pendingNotifications()` 取原对象，交 `HubAssignments.notify(ownerId, n)`，同一通知不能再走普通投递、移交或签收路径。
- `inspect` 须按原父、委派、许可版本、范围、状态和 resultId 核实同义受理。仅证明未受理、无在途且独占投递时返回 absent，才允许 `submit` 幂等提交原引用；提交前由宿主再次确认原实例。返回或抛错均复查，未知保留待投。通知正文不作为证明，签收不是验收。

## 踩坑

- `claude/manager.ts` 中 `peekJobs` 可转 `jobsFor` 创建实例，`DelegateJobs` 构造时调用 `resume.restore()`。不能用于只读查询。
- `deliverNotification` 遇到同号在途也会返回 true，且可能自行签收。不能用它的布尔返回值证明受理。`ackNotification` 还会按 resultId 匹配，故必须核对原对象、唯一编号及原实例。

## 关键变更

适配器不注册回调或后台任务。管理器尚需提供上述四项能力和排他接线；未核实前不开放真实入口。
