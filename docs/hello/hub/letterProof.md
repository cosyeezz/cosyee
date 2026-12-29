---
paths:
  - server/src/hub/letterProof.ts
  - server/src/hub/letterProof.test.ts
---

## 概要

`createVerifiedLetter(deps)` 返回 `HubRoleDeps.verifiedLetter`，运行总装按实例接入 `letterScope`，不自行签发回合证明。`execution()` 取当前执行不可改写的原始登记，`currentTurn()` 独立读仍获授权的主会话及回合。两者都不能取自模型参数。核对操作号、原任务版本和唯一负责人后，仅登记明确 `letterId: null` 代表无关联；未知、歧义、回合结束均拒绝。

`store.bySession`、`letterById` 和 `entryAt` 必须来自同一任务库，按唯一键点查，信状态取实时列。首次结信要求调用版本等于当前任务版本，原信可早于调用，但创建版本须为正安全整数且不晚于调用版本。只认同任务、同角色、同会话且实时 `accepted` 的原信。按信件创建版本点查日志，核对任务号、版本及两位固定负责人；缺证拒绝。核验不改信，只有业务提交事务成功才将该信改为 `handled`。生产不能用全量信件或历史扫描替代点查。

## 踩坑

重试时原信可能已处理，任务也可能继续推进。旧调用按调用版本加一点查日志，有关联时要求原信已 `handled`，核对 `HubApi` 的会话操作号编码、角色和原信关联；再由 `HubApi.submit` 核对完整命令指纹。不以 handled 单独证明重放，也不能丢掉原信后当新操作提交。

## 关键变更

适配器不接收工具参数、不推测最近受理信，不缓存回合授权。缺少宿主执行证据或同库点查端口时不启用。
