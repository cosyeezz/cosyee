---
paths:
  - server/src/hub/letterScope.ts
  - server/src/hub/letterScope.test.ts
---

## 概要

`createLetterScope(currentTurn)` 桥接同一宿主的角色通道和原信核验。将同一实例的 `withLetter` 交给 `createRoleChannel`，`execution`、`currentTurn` 交给 `createVerifiedLetter`，后者另接同库 `bySession`、`letterById`、`entryAt` 点查。`currentTurn` 输入必须独立读取仍授权的主回合，未知、撤权或已结束返回 undefined，不能从传入登记反推。

## 踩坑

`withLetter` 仅给宿主通道使用，不能暴露给驱动参数。通道负责重查登记、代次和操作号；作用域核对原会话和实时回合，仅同步执行期间提供冻结的原信登记副本。禁止重入，不跨 await，回调异常也清空。拒绝异步返回不是事务回滚，不能把异步工作放进回调。业务重放和信件状态仍由校信及任务库验证。

## 关键变更

每实例独立闭包，无全局登记或异步上下文继承；只复制必要标量，不暴露账号等登记字段。运行总装为每个通道单独创建作用域；真实主回合仍须由宿主证明。
