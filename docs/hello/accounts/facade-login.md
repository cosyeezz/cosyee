---
paths:
  - shared/src/manage.ts
  - server/src/accounts/types.ts
  - server/src/accounts/facade.ts
  - server/src/accounts/loginFlow.ts
  - server/src/accounts/loginStaging.ts
  - server/src/accounts/adapters/
  - server/src/accounts/database.ts
---

# 账号门面、登录流程与暂存清理

## 概要

- **共用与服务端类型**：对外类型与无环境依赖常量统一位于 `shared/src/manage.ts`（经 `shared/src/index.ts` 导出），包含 8 种 `AccountKind`、`ACCOUNT_KIND_FAMILY`、`ACCOUNT_KIND_ENGINE`、`ACCOUNT_KIND_CONTINUITY`、`AccountPlace`、`Route`、`AccountCapabilities`、`AccountActionPayloadMap`、`LoginFlowStatus/View/Summary/Event`、`LoginInProgressInfo`、`RouteChangeResult`（含 `duplicate` 分支）、`RouteChangeOptions` 等；`server/src/accounts/types.ts` 仅保留服务端适配器契约（含 `defaultAccountDir()`）与 `resolveSupportedPlaces`（唯一读取 7b `ROUTE_HOST_ONLY_ENGINES`），无转出、无两份定义。
- **适配器**：`server/src/accounts/adapters/` 为七类账号（含 `api` 子适配器）提供薄封装，统一要求必填依赖（`inspectDir`、`beginLogin`、`remove`、`setActive`、`setLabel`、`test`、`models`、动作回调及有额度类型的 `fetchRawQuota`），并实现 `defaultAccountDir()`（`claude` / `codex` 返回真实默认目录，其余类型明确报错），不保留「尚未装配」默认值。
- **统一门面**：`server/src/accounts/facade.ts` 提供 `createAccountFacade`（`db`、`routeResolver`、`vmLifecycle`、`checkUsage`、`onDelegateDefaultChanged`、`purgeAccount`、`checkRoute`、`readNetworkBinding`、`setNetworkBinding`、`clearNetworkBinding` 及全量适配器全部必填）：
  - `remove` / `setActive` / `setLabel` 委托适配器调用原管理器方法，不绕过直接写库；
  - `setDisabled` 实现最终停用规则（默认账号不可停用，写库后触发 `onDelegateDefaultChanged`）；
  - `checkRemoval` 仅因 `usage.running > 0` 或同账号存在进行中的重登/换位置流程阻止移除/换位置，`boundSessions` 保留返回给界面确认而不阻止；
  - **统一被替换账号核对**：`verifyAccountForTransition` 收口所有原账号、恢复候选与目标处重复账号的核对（活跃/可恢复状态、位置、身份匹配、运行占用、进行中流程互斥），返回 `ok` / `busy` / `changed`；`setRoute` 恢复旧登录、改用已有账号及 `finalizeCommit` 写绑定后/写库前全部走这一处核对；`expectedIdentity` 传 `undefined` 不核对、传 `null` 表示当初没有身份（中途有了算 `changed`）；
  - **统一网络绑定读写与撤回**：`withNetworkBindingRollback`（定义于 `loginFlow.ts`，由 `facade.ts` 复用）在每次写网络绑定前先经 `readNetworkBinding` 读取原始绑定（读坏/不可读直接拒绝且绝不写或清空）；读完原绑定、写新绑定前必须经必填的 `beforeWrite` 再核对一次关闭状态与账号，不通过就一个字都不写；写入或后续写库失败时，原已绑定则还原原绑定、原无绑定才清空；还原失败记日志并抛含「网络出口未能恢复，请检查」的错误；
  - `setRoute` 先查目标处同类型同身份的可见活跃账号：未传 `onDuplicate: 'use-existing'` 时直接返回 `{ status: 'duplicate', existingAccountId, existingPlace }`（不启 VM、不建目录）；传入后拒绝把默认账号切到已停用目标，否则走单事务 `replaceMoved`；同账号并发 `setRoute`（含虚拟机内改出口）统一由 `activeRouteChanges` 互斥，虚拟机内改出口允许运行中账号修改且阻止并发重登，写绑定后若账号被删/换位置则撤回绑定；`resolveAccountDir` 对默认账号取 `defaultAccountDir()`、非默认账号缺 `dir` 直接报错，绝不回落到 `rootDir`；
  - **关闭保护**：`dispose()` 幂等（重复调用返回同一 Promise），一旦开始即拒绝新的 `setRoute`、登录启动与交互操作，并通过 `disposeAbort` 中止进行中的 VM 申请；等待进行中的 `setRoute` 与 `commitPromise` 均受 `cleanupTimeoutMs` 上限保护，超限后醒来的提交/恢复绝不写库（新目录带标记留给启动清理，VM 占用归零）；
  - `listLogins()` 仅返回脱敏摘要 `LoginFlowSummary[]`（不含 `url`、`userCode`、`prompt`、`emailHint`），完整视图仅由 `getLogin(flowId)` 返回。
- **登录流程与暂存**：
  - `server/src/accounts/loginStaging.ts` 统一分配带 `.cosyee-login-staging` 标记的最终目录、成功清除标记、失败丢弃与启动清理；`verifyStagingMarker` 校验普通文件非符号链接、≤4096 字节、合法 JSON、`version === 1`、`family` 与可选 `flowId` 归属；`verifyStagingForRemoval` 统一收口 `discardStagingDir` / `discardStagingDirSync` 与 `cleanupStagingDirs` 的归属判断（紧挨删除前二次核对 `dev`/`ino`、标记、活跃列表与账号表含墓碑，异步重试每轮均重新核对），且删除时经 `removeDirContentsThenMarkerSync` 先删其余内容、最后删 `.cosyee-login-staging` 与空目录；`activeDirs` 与 `activeStagingDirs()` 均经 `pathKey(path.resolve(...))` 规范化，兼容 Windows 盘符大小写差异。
  - `server/src/accounts/loginFlow.ts` 维护全局内存进行中登录表：
    - 同一账号已有进行中 `relogin` / `relocate` 流程或 `setRoute` 时拒绝再开，抛 `LoginInProgressFault`（经 `getLoginInProgressInfo` 取 `{ code: 'login-in-progress', flowId, message }`）；换位置自提交时排除自身 `flowId`；
    - 换位置登录成功后核对身份一致性（双方均有 `identityHash` 且不同时直接失败并清理暂存目录）；若目标处在此期间已出现同身份可见活跃账号则转 `duplicate`，选「改用本次新登录」时经 `commitAccount({ ..., replaces })` 在同一事务同时替换原账号（排第一）与目标处重复账号；若待替换账号仅暂时被占用（`busy`），撤回网络绑定、复位提交锁并释放 VM 占用，保持 `duplicate`、保留暂存目录/标记/登录结果并抛可重试 `CONFLICT`，仅 `changed` 才进入 `failed`；提交期间用户取消时先等提交，提交成功以成功为准，没提交成（含 `busy` 退回）就执行取消；并发的第二次确认拿到可重试的 `CONFLICT`；
    - 换位置流程 `updateRoute` 以数据库 `placeOf` 为准拒绝改回原账号所在位置（提示取消换位置），仍允许同目标位置切换出口；
    - 进程结束状态收口为唯一 `processConfirmedEnded` 标志与 `activeCleanupPromise`（防重复调 `cleanup()`）：`beginLogin` 起置 `false`，仅 `cancel`/`cleanup` 确认结束置 `true`（超时或抛错均保持 `false` 且不吞错，迟到成功可改回 `true`）；所有失败收尾仅在 `processConfirmedEnded === true` 时才带 `requireFlowId: flow.flowId` 删暂存目录，否则保留带标记目录留待启动清理；`updateRoute`/`retry` 若上一轮进程未确认结束则脱离旧 `stagedDir` 不复用不删；
    - 进入 `need-vm`、`install-failed`、`restart`、`node-down`、`duplicate` 时立即释放 `VmLease`，重试时重新申请；`updateRoute` 先同步切状态并递增 `runToken` 再异步清目录，晚到 `vmLifecycle.acquire` 只释放局部 `lease` 不覆盖新尝试；
    - VM 提交先走 `withNetworkBindingRollback` 再写库；写库后删暂存标记失败仅记 `warning` 并保持 `done`，绝不回退 `failed`；
    - `sanitizeLoginMessage` 统一脱敏事件、列表、单流程、`error`、`warning`、登录提示与抛错（抹除独立 `Bearer`/`Basic`、Windows 盘符/UNC/`\\wsl$`/Unix 家与系统路径、密钥前缀、JWT、`password`/`token`/`secret`/`cookie`/`session` 键值与 JSON 写法、自定义协议回调地址，先抹再截断 240 字，不误抹状态码/区域/节点名/日期）。
- **数据库迁移与换位置**：
  - `server/src/accounts/database.ts` 新增可空列 `moved_to`、`byIdentityAll`、`resolveMovedTo`（覆盖软移除与隐藏默认账号，防成环/悬空），以及原子操作 `restore`、`replaceMoved`（支持 `claude`/`codex` 本机 `default` 隐藏记 `moved_to` 与迁回恢复）。
  - `setRoute` 在旧账号 `place` 为空且选 `host` 时落库写回 `'host'`。

## 踩坑

- 架构规则 R4 扫描 `===`/`!==`/`case` 与引擎名字面量的比较，适配器 `ownsRecord` 与 `database.ts` 必须通过 `familyOfKind(kind)` 或 `localFamilies.includes(...)` 比较而非硬编码字面量。
- 架构规则 R6 禁止通过已有生产文件转出来掩盖未接入的新文件，本段未接入生产的 12 个文件（`accounts/route.ts`、`accounts/types.ts`、`accounts/facade.ts`、`accounts/loginFlow.ts` 及 `accounts/adapters/*`）如实登记在 `server/src/architecture/exceptions.json`（原因 `"等块 8a 第二段装配"`）。
- `AccountDatabase.transaction(false, ...)` 捕获异常后会统一包装成通用提示，`resolveMovedTo` 需在事务内返回判别结果并在事务外抛出具体的成环/缺失错误。

## 关键变更

- 块 8a 第一段仅落地适配器、门面、登录流程、暂存与数据库 `moved_to`，不改 `http.ts` / `server.ts` 路由，旧路由依赖的 `createPending` / `createPendingKiro` 及 `http.ts` 旧停用逻辑留至第二段统一删除。
