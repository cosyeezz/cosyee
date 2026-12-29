---
paths:
  - server/src/hub/roleChannel.ts
  - server/src/hub/roleChannel.test.ts
---

## 概要

`createRoleChannel(deps): AppHubTools` 仅供管理器已认定的管家主会话。预制适配器，未挂真实引擎。签发时固定 `workspaceGrant` 的 symbol；列工具、授权和执行均重核，撤权重授须重建通道。`original` 固定本次主会话证明和账号；`current()` 从运行实例另读，执行时必须含当前主回合。`store`、`workspaces` 和 `tools`（`createHubRoleTools` 返回值）须同源。清单经 `classifyOwnerSession` 核验后按角色提供，失败不回退。

`registration(ref)` 只查仍有效的宿主主调用原始登记，含不可复用 `callGeneration`、稳定 `operationId`、明确的 `letterId` 或 null；不能复制驱动引用充当证明。授权与执行均核对回合、账号、会话代次、任务及版本等。`withLetter(origin, run)` 同步为 `createVerifiedLetter` 设置 execution，运行一次，finally 恢复；不得从工具参数推断原信。执行异常只返回固定文案。

调用版本必须是任务当前版本，原信则可早于调用版本。首次结信时 `createVerifiedLetter` 只认本任务、本角色、本会话实时 `accepted` 的原信，按信件创建版本点查日志，核对任务、版本及两位固定负责人。连续来信分回合逐封处理，每次升版后重新取得通道证明。旧调用仅能在对账时核对调用版本的下一条日志，关联信必须已 `handled`，不能借重放首次结信。

## 踩坑

业务换版后旧通道连重试也不再放行；原操作结果不明由宿主按原号对账，不能用新版覆盖旧调用。继续操作须取得新证明和新调用登记。宿主不能给普通或子会话安装此通道。
