---
paths:
  - server/src/hub/ownerGate.ts
  - server/src/hub/ownerGate.test.ts
---

## 概要

`createOwnerGate(store, workspaces, host)` 为 `Manager.hubOwnerPort` 提供同步闸门。每次按固定 UUID 回查任务，核对独占工作树、原授权和当前代次、已选本机 Claude 账号及执行隔离。`classifyOwnerSession` 再核当前主会话和工作空间授权。没有登记工作树时，分析员也不开通。

`authorize(task, role, purpose?)` 默认 `existing`，只有明确 `ensure` 才能预留 `unused`，同步重入拒绝。装配层须透传第三参。生产门创建和续接都携带原登记的 `tree`、`generation` 两个 symbol，仅供内部宿主复核；同时省略仅兼容旧离线夹具，生产证明缺失不能降级。

## 踩坑

`OwnerAuthority.reserve` 必须独占且按原登记核代次。预留不是创建成功；宿主须独立核验管理器建成结果及归属后才返回 `created`，重启仍须提供原会话证明。部分创建、未知、撤权均拒绝，不凭路径或重复调用推测成功。没有未受理证明，信箱缺记录仍为未知。

## 关键变更

仅预制适配与合成用例。真实宿主须先证明主会话、原生工具、委派及恢复路径持续受控；本模块不接真实账号，不自行启用。
