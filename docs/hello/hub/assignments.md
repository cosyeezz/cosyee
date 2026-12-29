---
paths:
  - server/src/hub/assignments.ts
  - server/src/hub/assignments.test.ts
---

## 概要

`HubAssignments` 只登记架构师实施许可下的委派，不创建或调度任务。宿主先开 `HubStore`，再用同一 `hub.sqlite` 文件、同一个 store 和内部 `AssignmentPort` 构造，退出分别关闭。`hub_assignments` 引用原任务日志版本和负责人；不改任务 revision、投递回执或验收。没有宿主接线时不开启。

- 宿主在原 `DelegateJobs` 分配 `conversationId` 后、实际启动前调用 `bind`。只有 `created` 表示首次登记；`existing` 不得重派。登记后崩溃而原委派未落盘，保持未知。`lookup` 仅查受管理的原父实例，不能创建会话。`permits` 从宿主实际调用身份和资源登记核对原工作树、父子许可交集和只读限制；scope 是稳定精确资源编号集合，不是自然语言需求、请求路径或可直接执行的权限。
- 重启先恢复原实例的登记和待投通知，`reconcile(ownerId, after)` 按原架构师分页（每页最多 100，下一页传末条 conversationId），只对照原 `list()`，不重跑。宿主须在恢复执行、续聊或追加的实际执行点调用 `checkResume`，异步等待后重查。复用 `canImplement`，同时严格绑定任务 revision、需求、契约、原范围；未查证或换版不放行，不给原编号自动续权。不能只在工具入口检查。
- `onFinish` 或重启后 `pendingNotifications()` 中的原通知对象交 `notify(ownerId, n)`。宿主 `notifyParent` 按原父、委派编号和 resultId 幂等接收带原版本的结果引用，仅明确受理后对原实例签收。未查证保留待投。迟到结果不代表当前许可、接线或验收。

## 踩坑

- `toolUseId` 随续聊变化，不能做持久关联。`hasPendingNotification` 按对象引用判断，不能重建通知。无 resultId 的旧通知不签收。
- `bind` 和 `checkResume` 在一次同步检查中固定同一 `jobs` 视图。查号后、授权前后换实例均拒绝，即使新实例的父会话、任务和委派编号相同。不能将旧实例查到的编号与新实例的许可拼接。
- `DelegateJobs` 自身有恢复路径，单独调用对账不能拦截它。宿主未覆盖实际执行点时不能上线。

## 关键变更

独立登记避免并行委派互相推进任务版本；运行状态和待投通知仍以原委派系统为准。
