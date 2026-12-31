---
paths:
  - server/src/hub/projectOwners.ts
  - server/src/hub/projectOwners.test.ts
---

## 概要

`createProjectOwners` 为受控生产宿主提供 `TaskOwnerOptions.current` 和 `provesAbsent`。主程序固定数据库绝对路径、工作空间、账号和授权代次，提供实时登记树 `tree(taskId)`，以及核实实际账号和受控引擎通道就绪的 `live()`。关闭宿主时调用 `close()` 释放独立连接。

`current(uuid)` 经独立 `HubStore.bySession` 查最新任务，在宿主回调后从同库只读连接复核创建操作、首版和最新双主、两个角色占号、工作空间及任务阶段。仅分析到交付阶段允许出证。普通会话、缺树、通道未就绪或读取异常均不出证。已登记的账号、代次、双主或树路径冲突以及明确撤权返回 `revoked`。

## 踩坑

任务日志不是引擎完整历史，无法排除在途请求。`provesAbsent` 恒为 `false`，不能凭未查到消息重发。

## 关键变更

首次 `prepareTask` 在写入 `hub_task_owners` 前已需要 UUID 证明，故该证明不能替代持久登记。重启仍须经 `createTaskOwners.restoreTask` 核实原登记和物理树摘要；缺登记不补建。当前树必须来自宿主实时授权源，不能按客户端路径重签。
