---
paths:
  - server/src/accounts/types.ts
  - server/src/accounts/facade.ts
  - server/src/accounts/loginFlow.ts
  - server/src/accounts/loginStaging.ts
  - server/src/accounts/adapters/
  - server/src/accounts/database.ts
---

# 账号门面、登录流程与暂存清理

## 概要

- **类型与能力**：`server/src/accounts/types.ts` 定义 8 种对外 `AccountKind`（`claude`、`api`、`kiro`、`agy`、`codex`、`pi`、`codebuddy`、`dsh`），`ACCOUNT_KIND_FAMILY` 唯一维护 `api`/`kiro` 归属 `claude` 存储族的映射；`resolveSupportedPlaces` 唯一读取 7b 的 `ROUTE_HOST_ONLY_ENGINES`（`server/src/accounts/route.ts`）。`AccountCapabilities` 完整声明各类型登录方式及结构化字段 `fields`、`canMoveLocalDefault`（仅 `claude`/`codex`）与强类型动作 `AccountActionPayloadMap`。
- **适配器**：`server/src/accounts/adapters/` 为七类账号（含 `api` 子适配器）提供薄封装，统一要求必填依赖（`inspectDir`、`beginLogin`、`remove`、`setActive`、`setLabel`、`test`、`models`、动作回调及有额度类型的 `fetchRawQuota`），不保留「尚未装配」默认值。
- **统一门面**：`server/src/accounts/facade.ts` 提供 `createAccountFacade`（`checkUsage`、`onDelegateDefaultChanged` 及全量适配器必填）：
  - `remove` / `setActive` / `setLabel` 委托适配器调用原管理器方法，不绕过直接写库；
  - `setDisabled` 实现最终停用规则（默认账号不可停用，写库后触发 `onDelegateDefaultChanged`）；
  - `checkRemoval` 仅因 `usage.running > 0` 阻止移除/换位置，`boundSessions` 保留返回给界面确认而不阻止；
  - `listLogins()` 仅返回脱敏摘要 `LoginFlowSummary[]`（不含 `url`、`userCode`、`prompt`、`emailHint`），完整视图仅由 `getLogin(flowId)` 返回。
- **登录流程与暂存**：
  - `server/src/accounts/loginStaging.ts` 统一分配带 `.cosyee-login-staging` 标记的最终目录、成功清除标记、失败丢弃与启动清理。
  - 启动清理 `cleanupStagingDirs` 必须同时满足三条件才删：解析链接后的真实路径在账号根内且不穿过符号链接/junction、存在 `.cosyee-login-staging` 标记文件、账号表（含墓碑）未登记且非活跃登录。
  - `server/src/accounts/loginFlow.ts` 维护全局内存进行中登录表：
    - 进入 `need-vm`、`install-failed`、`restart`、`node-down`、`duplicate` 时立即释放 `VmLease`，重试时重新申请；
    - VM 提交先 `setNetworkBinding` 再写库；写库后删暂存标记失败仅记 `warning` 并保持 `done`，绝不回退 `failed`；
    - 提交锁 `committing` / `commitPromise` 保证终态只进一次、提交中取消/超时不破坏已提交状态、并发 `resolveDuplicate` 共用提交；
    - 取消/关闭等待 `beginLogin` 与 `handle.cancel()/cleanup()` 受 `cleanupTimeoutMs` 上限保护，超时仍释放 `VmLease` 并保留带标记目录留待下次启动清理；
    - 重登跨重试/换出口保留 `existingDir`，禁止在 `updateRoute` 跨位置切换。
- **数据库迁移与换位置**：
  - `server/src/accounts/database.ts` 新增可空列 `moved_to`、`byIdentityAll`、`resolveMovedTo`（覆盖软移除与隐藏默认账号，防成环/悬空），以及原子操作 `restore`、`replaceMoved`（支持 `claude`/`codex` 本机 `default` 隐藏记 `moved_to` 与迁回恢复）。
  - `setRoute` 在旧账号 `place` 为空且选 `host` 时落库写回 `'host'`。

## 踩坑

- 架构规则 R4 扫描 `===`/`!==`/`case` 与引擎名字面量的比较，适配器 `ownsRecord` 与 `database.ts` 必须通过 `familyOfKind(kind)` 或 `localFamilies.includes(...)` 比较而非硬编码字面量。
- 架构规则 R6 禁止通过已有生产文件转出来掩盖未接入的新文件，本段新增的 11 个文件如实登记在 `server/src/architecture/exceptions.json`（原因 `"等块 8a 第二段装配"`）。
- `AccountDatabase.transaction(false, ...)` 捕获异常后会统一包装成通用提示，`resolveMovedTo` 需在事务内返回判别结果并在事务外抛出具体的成环/缺失错误。

## 关键变更

- 块 8a 第一段仅落地适配器、门面、登录流程、暂存与数据库 `moved_to`，不改 `http.ts` / `server.ts` 路由，旧路由依赖的 `createPending` / `createPendingKiro` 及 `http.ts` 旧停用逻辑留至第二段统一删除。
