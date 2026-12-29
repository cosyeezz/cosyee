---
paths:
  - server/src/hub/owner.ts
  - server/src/hub/owner.test.ts
  - server/src/claude/manager.ts
  - server/src/hub/ownerManager.test.ts
---

## 概要

`Manager.hubOwnerPort(store, gate)` 内部装配 `createOwnerPort`，供 `HubDispatch` 使用。没有宿主 `OwnerGate` 时禁用，不创建、不查询、不投递。当前没有生产闸门接线。角色提示、计划模式和纯策略函数都不是执行点证明。

`authorize` 必须同步复核当前任务、固定负责人、已选本机 Claude 账号和真实授权目录；返回 `create` 前独占预留 UUID，登记创建结果后只准 `resume`，重启后不能凭同名目录认领已有会话。宿主须在实际执行、原生工具、委派和恢复路径持续约束权限。管理器另查绑定、运行实例、历史记录和信箱开场信息，拒绝换号或目录冲突。不经用户首发偏好和斜杠命令入口。

`ensureOwner` 先按当前任务核对任务号、版本、工作空间、双主 UUID 和角色，才传 `ensure`；同会话建稿期间拒绝同步重入。查询、投递只传 `existing`，仅接受 `resume`，未创建不查信箱、不推断 `absent`。内部 `OwnerGrant` 携带的工作树与代次不经 `OwnerPort` 返回。

## 踩坑

- `submitInternal` 抛错也可能已经入箱；用原会话和原信号查 `messageState`。受理不等于业务处理。未决、另号重发、核验失败均保留 `unknown`；只有宿主另证历史完整、无在途且信箱未见原号才返回 `absent`。
- `createDraft` 的账号参数不等于 Claude 绑定，须单独绑定并回读。部分创建、重启后没有目录证据等情形不换号、不猜测恢复。

## 关键变更

仅预制内部适配和合成测试，不表示真实引擎权限或投递已经验证。
