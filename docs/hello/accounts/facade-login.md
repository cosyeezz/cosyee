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
- **统一门面**：`server/src/accounts/facade.ts` 提供 `createAccountFacade`（`db`、`routeResolver`、`vmLifecycle`、`checkUsage`、`onDelegateDefaultChanged`、`purgeAccount`、`checkRoute`、`setNetworkBinding`、`clearNetworkBinding` 及全量适配器全部必填）：
  - `remove` / `setActive` / `setLabel` 委托适配器调用原管理器方法，不绕过直接写库；
  - `setDisabled` 实现最终停用规则（默认账号不可停用，写库后触发 `onDelegateDefaultChanged`）；
  - `checkRemoval` 仅因 `usage.running > 0` 或同账号存在进行中的重登/换位置流程阻止移除/换位置，`boundSessions` 保留返回给界面确认而不阻止；
  - `setRoute` 先查目标处同类型同身份的可见活跃账号：未传 `onDuplicate: 'use-existing'` 时直接返回 `{ status: 'duplicate', existingAccountId, existingPlace }`（不启 VM、不建目录）；传入后拒绝把默认账号切到已停用目标，否则走单事务 `replaceMoved`；同账号并发 `setRoute` 互斥；恢复旧登录等异步（启 VM、检查目录、写网络绑定）后与写库前均重查原账号与候选状态，不通过直接拒绝且自动回滚网络绑定；`resolveAccountDir` 对默认账号取 `defaultAccountDir()`、非默认账号缺 `dir` 直接报错，绝不回落到 `rootDir`；VM 写库失败自动回滚/清除网络绑定；
  - `listLogins()` 仅返回脱敏摘要 `LoginFlowSummary[]`（不含 `url`、`userCode`、`prompt`、`emailHint`），完整视图仅由 `getLogin(flowId)` 返回。
- **登录流程与暂存**：
  - `server/src/accounts/loginStaging.ts` 统一分配带 `.cosyee-login-staging` 标记的最终目录、成功清除标记、失败丢弃与启动清理；`activeDirs` 与 `activeStagingDirs()` 均经 `pathKey(path.resolve(...))` 规范化，兼容 Windows 盘符大小写差异。
  - 启动清理 `cleanupStagingDirs` 必须同时满足三条件才删：解析链接后的真实路径在账号根内且不穿过符号链接/junction、存在 `.cosyee-login-staging` 标记文件、账号表（含墓碑）未登记且非活跃登录。
  - `server/src/accounts/loginFlow.ts` 维护全局内存进行中登录表：
    - 同一账号已有进行中 `relogin` / `relocate` 流程时拒绝再开，抛 `LoginInProgressFault`（经 `getLoginInProgressInfo` 取 `{ code: 'login-in-progress', flowId, message }`）；换位置自提交时排除自身 `flowId`；
    - 换位置登录成功后核对身份一致性（双方均有 `identityHash` 且不同时直接失败并清理暂存目录）；若目标处在此期间已出现同身份可见活跃账号则转 `duplicate`，选「改用本次新登录」时经 `commitAccount({ ..., replaces })` 在同一事务同时替换原账号（排第一）与目标处重复账号（`preserveTargetAttributes: true` 保留原账号属性并合并默认/委派默认，且任一方为默认账号时不把新账号停用），提交前与 `setNetworkBinding` 后均对全部待替换账号复查占用；
    - 换位置流程 `updateRoute` 以数据库 `placeOf` 为准拒绝改回原账号所在位置（提示取消换位置），仍允许同目标位置切换出口；
    - 进入 `need-vm`、`install-failed`、`restart`、`node-down`、`duplicate` 时立即释放 `VmLease`，重试时重新申请；`updateRoute` 先同步切状态并递增 `runToken` 再异步清目录，晚到 `vmLifecycle.acquire` 只释放局部 `lease` 不覆盖新尝试；
    - VM 提交先 `setNetworkBinding` 再写库，写库失败回滚/清除网络绑定；写库后删暂存标记失败仅记 `warning` 并保持 `done`，绝不回退 `failed`；
    - 每次 `await`（含登录后受 `cleanupTimeoutMs` 限制的 `cleanupHandleBounded`）后都复查取消/过期，且 `finalizeCommit` 与 `resolveDuplicate` 均拦截已进入 `failPromise` / `disposed` 的流程；
    - `cleanupHandleBounded` 独立限时调用 `cancel` 与 `cleanup`（`cancel` 抛错或超时仍调 `cleanup`），任一未确认结束则保留带标记目录留待启动清理；`dispose()` 等待进行中的 `commitPromise` 同样受 `cleanupTimeoutMs` 保护，超时不删目录、不改正在进行的提交。
- **数据库迁移与换位置**：
  - `server/src/accounts/database.ts` 新增可空列 `moved_to`、`byIdentityAll`、`resolveMovedTo`（覆盖软移除与隐藏默认账号，防成环/悬空），以及原子操作 `restore`、`replaceMoved`（支持 `claude`/`codex` 本机 `default` 隐藏记 `moved_to` 与迁回恢复）。
  - `setRoute` 在旧账号 `place` 为空且选 `host` 时落库写回 `'host'`。

## 踩坑

- 架构规则 R4 扫描 `===`/`!==`/`case` 与引擎名字面量的比较，适配器 `ownsRecord` 与 `database.ts` 必须通过 `familyOfKind(kind)` 或 `localFamilies.includes(...)` 比较而非硬编码字面量。
- 架构规则 R6 禁止通过已有生产文件转出来掩盖未接入的新文件，本段未接入生产的 12 个文件（`accounts/route.ts`、`accounts/types.ts`、`accounts/facade.ts`、`accounts/loginFlow.ts` 及 `accounts/adapters/*`）如实登记在 `server/src/architecture/exceptions.json`（原因 `"等块 8a 第二段装配"`）。
- `AccountDatabase.transaction(false, ...)` 捕获异常后会统一包装成通用提示，`resolveMovedTo` 需在事务内返回判别结果并在事务外抛出具体的成环/缺失错误。

## 关键变更

- 块 8a 第一段仅落地适配器、门面、登录流程、暂存与数据库 `moved_to`，不改 `http.ts` / `server.ts` 路由，旧路由依赖的 `createPending` / `createPendingKiro` 及 `http.ts` 旧停用逻辑留至第二段统一删除。
