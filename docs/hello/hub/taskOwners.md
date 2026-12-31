---
paths:
  - server/src/hub/taskOwners.ts
  - server/src/hub/taskOwners.test.ts
---

## 概要

`createTaskOwners({ databasePath, authority, accountId, generation, config, current, provesAbsent })` 使用与 `HubStore` 同一受信 SQLite 文件。仅在任务树准备成功后调用 `prepareTask(task)`；已受理或结果未知的原信只可在树恢复成功后调用 `restoreTask(task)`，缺登记时不补建。`gate` 交给 `openManagerOwnerGate`，关闭时调用 `close()`。

`current(sessionId)` 同步独立核实本机 Claude 主调用、工具、委派及恢复隔离，返回 `{ isolated: true, accountId, generation }`。未知返回 `undefined`，明确撤权返回 `'revoked'`。代次须由宿主独立提供，不从任务或待恢复记录推导。`provesAbsent` 仍须独立证明历史完整、独占写入、无在途请求。

## 踩坑

任务推进不能冻结原版本。激活时核对首版、最新日志和双主占号；运行时两种证明按任务索引读取最新版本，不改变原角色、账号和树。重开重新核对授权与物理目录摘要，不持久化 symbol。明确换代、换号或换树使双主登记永久失权，不允许重新准备覆盖。

## 关键变更

登记只固定归属，不是建稿回执。创建预留、确认和原会话续接仍由管理器门与 `OwnerLedger` 核验。
