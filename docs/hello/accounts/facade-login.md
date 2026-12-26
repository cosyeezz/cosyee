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

- **类型与能力**：`server/src/accounts/types.ts` 定义 8 种对外 `AccountKind`（`claude`、`api`、`kiro`、`agy`、`codex`、`pi`、`codebuddy`、`dsh`），`ACCOUNT_KIND_FAMILY` 唯一维护 `api`/`kiro` 归属 `claude` 存储族的映射；`resolveSupportedPlaces` 唯一读取 7b 的 `ROUTE_HOST_ONLY_ENGINES`（`server/src/accounts/route.ts`）。
- **适配器**：`server/src/accounts/adapters/` 为七类账号（含 `api` 子适配器）提供薄封装，统一声明 `capabilities()`、`rootDir(place)`、`ownsRecord()`、`inspectDir()`、`beginLogin()`、`fetchRawQuota()`（留给 8c）和类型特有 `runAction()`。
- **统一门面**：`server/src/accounts/facade.ts` 提供 `createAccountFacade`，统一对外能力查询、账号列表/启停/移除检查/移除/清理/测试/模型/分组/默认账号、类型动作校验、登录流程入口与 `setRoute` 换位置。
- **登录流程与暂存**：
  - `server/src/accounts/loginStaging.ts` 统一分配带 `.cosyee-login-staging` 标记的最终目录、成功清除标记、失败丢弃与启动清理。
  - 启动清理 `cleanupStagingDirs` 必须同时满足三条件才删：解析链接后的真实路径在账号根内且不穿过符号链接/junction、存在 `.cosyee-login-staging` 标记文件、账号表（含墓碑）未登记且非活跃登录。
  - `server/src/accounts/loginFlow.ts` 维护全局内存进行中登录表（支持并发、关窗不中断），完整覆盖 `need-vm` / `installing` / `install-failed` / `restart` / `preparing` / `node-down` / `waiting` / `duplicate` / `done` / `failed`；虚拟机占用通过 7b `VmLifecycle.acquire({ kind: 'login', id })` 管理，节点不通停在 `node-down` 绝不自动改直连；日志与广播事件严格脱敏（不含网址、邮箱、授权码、密钥）。
- **数据库迁移与换位置**：
  - `server/src/accounts/database.ts` 新增可空列 `moved_to`（兼容旧库在线 `ALTER TABLE`）、`byIdentityAll`、`resolveMovedTo`（防成环/悬空），以及原子操作 `restore`、`replaceMoved`。
  - 换位置先查目标处同身份已软移除目录并验证有效，有效则单事务恢复并迁移属性，否则走 `relocate` 登录；重复账号确认选“改用这一处”先走移除同款占用检查再单事务替换，旧目录不动。

## 踩坑

- 架构规则 R4 扫描 `===`/`!==`/`case` 与引擎名字面量的比较，适配器 `ownsRecord` 必须通过 `const family = familyOfKind(kind)` 比较变量而非硬编码字面量。
- `AccountDatabase.transaction(false, ...)` 捕获异常后会统一包装成通用提示，`resolveMovedTo` 需在事务内返回判别结果并在事务外抛出具体的成环/缺失错误。

## 关键变更

- 块 8a 第一段仅落地适配器、门面、登录流程、暂存与数据库 `moved_to`，不改 `http.ts` / `server.ts` 路由，旧路由依赖的 `createPending` / `createPendingKiro` 暂保留至第二段随路由切换统一删除。
