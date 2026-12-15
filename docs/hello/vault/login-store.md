---
paths:
  - server/src/vault/loginStore.ts
  - server/src/vault/loginSites.ts
  - server/src/vault/accountGroup.ts
  - server/src/vault/db.ts
  - server/src/vault/service.ts
  - server/src/vault/remote.ts
  - server/src/vault/routes.ts
---

# 隐私库登录态账号数据层与快照恢复生命周期

## 概要

- `server/src/vault/loginStore.ts`：`createLoginStore(vault)` 提供隐私库驱动的登录态账号数据层接口（`list` / `save` / `writeLocal` / `removeProfile` / `groups` / `saveGroups` / `migrate` / `migrationReport` / `rules` / `appendRule`），以隐私条目与账号组行（`accounts.<rowId>` 或旧单账号 `primary`）为唯一账号来源，禁止把浏览器登录态检查结果或本机身份名写入同步字段；`migrationReport()` 仅返回已持久化的脱敏试算统计与待确认项，不含备份路径。
- `server/src/vault/loginSites.ts`：集中维护 `normalizeSiteId`（站点归并，如 `accounts.google.com` / `myaccount.google.com` → `google`，`mail.google.com` 保持独立，`passport.bilibili.com` → `bilibili.com`，`chat.openai.com` → `chatgpt.com`）、`pickFirstHttpUrl` 与受保护内部条目常量（`__internal:` / `t.__internal` / `loginBind.` / `loginRows`）。
- `server/src/vault/accountGroup.ts`：`AccountRowUiView` 与 `sanitizeAccountUiValue` / `parseAccountRowPatch` 透传并保留账号组行扩展字段（`logicalId`、`revision`、`paused`、`verifiedId` 及未知非敏感键），同时严格屏蔽 `password` / `otp`。
- `server/src/vault/db.ts` & `server/src/vault/routes.ts`：
  - 普通读写接口（`listItems` / `getItem` / `listTrash` / `listSyncedPinOtps` 及 HTTP 路由）默认隐藏并拒绝修改 `__internal:*`、`t.__internal` 与 `loginBind.*`；仅内部调用（`internal: true`）可读写登录分组（`__internal:login-groups`）与不可变规则版本（`__internal:login-rule:<siteId>:<versionId>`）。
  - 普通 `putItem` 在修改或新增 `accounts.*`（即使只传 `profile`、不传 `logicalId`）或旧 `login.*` 时，自动将显式 `profile` 绑定到 `logicalId` 并仅把映射写入本机 `meta.login_profile_map`（同步字段 `profile` 始终置空，跨机不按共享旧名自动配对）；`toItemView` 按本机映射回填 `profile` 供 UI round-trip；同时校验同站唯一性约束（`assertAccountBindingsUnique`）、递增行 `revision` 并作废对应 `l.loginRows[rowId]` 本机结论；仅调整顺序或别名时保持 `rowId`、`logicalId` 与本机结论不变。
  - 新增嵌套事务 `runInTransaction`、`backupTo`、`clearSyncCursors`、`overrideDeviceId`、`promoteItemRevision`、`invalidateAllLocalLoginData`。
- `server/src/vault/service.ts` & `server/src/vault/remote.ts`：实现 `VaultRestoreHost`（`databaseForSnapshot`、`getSnapshotContext`、`pauseForRestore`、`reopenAfterRestore`、`resumeAfterRestore`、`abortRestore`、`applyRestoreResolution`、`previewRemoteDiff`）。暂停与离线复核期间通过 `restore_offline_review` 持久化标志跨重启保持暂停态，阻断后台定时任务、对端同步（`peerBridge`）、普通写入与检查写入；`reopenAfterRestore` 在新库打开与元数据写入成功后才持久化新密钥，异常时关闭新库句柄；`previewRemoteDiff` 只读对比本地与远端实际分片差异（未配远端返回空差异，远端配置存在但查询失败时抛错不冒充零差异）；支持离线复核期间二次 `pauseForRestore({ allowReenterForRollback: true })` 回退，以及 `abortRestore({ restoreKey })` 恢复旧密钥与原库。

## 关键变更

- **每设备独立绑定声明（`u['loginBind.<rowId>.<deviceId>']`）**：避免两台设备离线并发绑定同一账号行时被 LWW 静默覆盖；`buildRows()` 聚合全部设备声明，发现多逻辑身份或同站双账号争用同一逻辑身份时标记 `conflict: true`、附带脱敏 `conflictDetails?: { account, profile, device }[]` 并阻止写入检查结论；解决冲突时写入本机新声明并将其他设备的旧声明键置 `null` 墓碑化。
- **本机身份映射与结论严格隔离**：逻辑身份到本机浏览器实例的映射保存在未同步的 SQLite `meta.login_profile_map`，本机检查结论保存在不同步的 `item.l.loginRows[rowId]`。同步到新设备时不按同名或默认身份自动认领；`removeProfile(profile)` 仅删除本机映射并清空本机结论，保留共享 `logicalId`，防止重建同名浏览器身份时发生误认。
- **规则不可变版本分片并集**：每条站点检测规则版本作为独立受保护内部条目存储（`__internal:login-rule:<siteId>:<versionId>`），同步合并天然取并集，不覆盖已有版本，分叉检测交由检查层处理。
- **旧记录迁移**：`migrate(file, profiles, mail, opts)` 先试算再创建受限权限（`0o700`/`0o600`）双备份（`vault.db` + 旧 `keep-login.json`），随后单事务切换并在失败时回滚；无旧文件时也会为已有隐私账号所有行的显式旧 `profile` 初始化本机绑定（对已有共享 `logicalId` 的行禁止按同名重认）；迁移版本通过后后续调用不再读旧文件或重复备份，直接返回已保存的脱敏报告。

## 踩坑

- **症状**：普通 `vault.putItem` 仅调整多账号行顺序与别名后，该行的本机登录结论意外被清空。
  **根因**：`loginStore.save()` 在未传入 `url` 时把继承自组的 `groupUrl` 写回 `accounts.<rowId>.url`，导致后续普通编辑传回空 `url` 时被 `db.ts` 误判为网站变更。
  **修复**：`save()` 仅在 `input.url !== undefined` 时更新行级 `url`，否则保留原行 `prevRow.url`。
- **症状**：普通 `vault.putItem` 修改已绑定账号的 `account` 字段后，`LoginRow.revision` 未变化，未能拦截迟到的 `writeLocal`。
  **根因**：`buildRows()` 在单设备绑定声明场景下直接用声明里的 `claim.revision` 覆盖了 `entry.baseRevision`。
  **修复**：当 `claim.revision` 与 `entry.baseRevision` 不同时组合为 `${baseRevision}|${claimRev}`，确保普通编辑触发的 `baseRevision` 变化始终反映在行修订号中。
