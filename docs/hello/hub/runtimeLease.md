---
paths:
  - server/src/hub/runtimeLease.ts
  - server/src/hub/runtimeLease.test.ts
  - server/src/hub/runtimeRegistryFlow.test.ts
---

## 概要

`createRuntimeLease(deps)` 为一次驱动启动创建 `{ tools, commit, close }`，只供已获准的管家主实例。未挂真实引擎。宿主提供同一 `HubChannelRegistry`、原 runner 和 Session 对象、数字 `driverGeneration`、`StartAttempt.signal`、原主证明、主调用 `registration` 及独立 `current()`。回查应取仍在册、仍属本次 startup 的对象、代次、已提交 `driver`（准备期 undefined）和实时 `owner`，无法证明返回 undefined。不能复制原证明代替回查。

- 宿主接入 `engine/runtime/session.ts` 时应在递增 generation、创建启动尝试后，`resolveResources` 前准备租约；只交出 `tools`，可发现定义但不能授权。不能按 sessionId 将旧驱动的调用转给新租约。
- 启动保存及检查成功、`this.live = session` 后同步 `commit(session)`，仅返回 true 才允许调用。遇到 false 须拒绝并按真实生命周期清理，不能回退普通资源。不能在 `driver.start` 返回时提前提交。
- 失败、退出、替换、换版或撤权时对原租约 `close()`；启动信号取消也会关闭。已授权调用执行前仍回查。新实例须新授权代次，同一 Session 的启动数字必须递增。

## 踩坑

`StartAttempt` 提交后取消不再触发 abort，`releaseDriver` 仍须显式关闭原租约。任务版本变动不能就地刷新证明；当前保守实现要求重新启动并登记。宿主须主动通知撤销，不能指望按需回查看到两次调用之间已经恢复的短暂变化。
