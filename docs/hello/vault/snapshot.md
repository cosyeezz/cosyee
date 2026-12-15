---
paths:
  - web/src/ui/vault/memo/SnapshotSettings.tsx
  - shared/src/snapshot.ts
  - server/src/vault/snapshotContract.ts
  - server/src/vault/snapshotCrypto.ts
  - server/src/vault/snapshotRemote.ts
  - server/src/vault/snapshotService.ts
---

## 概要

隐私设置的 SnapshotSettings 单列分片同步和整库备份时间。远端默认关闭，目录核验并确认本机字段随密文上传后方可开启。恢复点按来源、设备和快照 ID 定位，预检显示数量差异与库外依赖。

隐私整库加密快照与灾难恢复子系统（与日常分片同步解耦，远端备份默认关闭）：

- `shared/src/snapshot.ts`：定义前后端共享的快照配置、状态、预检、另机演练、恢复会话及 `POST /api/vault/snapshots` 请求体联合类型 `SnapshotRequest`。
- `server/src/vault/snapshotContract.ts`：定义备份服务与 `VaultService` 之间的对接契约 `VaultRestoreHost` / `SnapshotVaultLike`，约束 `databaseForSnapshot`、`getSnapshotContext`、`pauseForRestore`、`reopenAfterRestore`、`resumeAfterRestore`、`abortRestore`、`previewRemoteDiff`、`applyRestoreResolution`。
- `server/src/vault/snapshotCrypto.ts`：以 32 字节数据密钥 K 经 HKDF-SHA256 按用途派生独立备份加密密钥与清单 HMAC 密钥，执行分块 AES-256-GCM 认证加密（`CVS1`）与整库明文 SHA-256 校验；任意设备仅凭恢复码即可离线解密验证。
- `server/src/vault/snapshotRemote.ts`：定义独立私有备份存储接口 `SnapshotRemoteStore` 与目录实现 `DirectorySnapshotStore`，提供回读校验后再发布 `complete.json` 的上传流程、未完成/缺块过滤、以及每设备 7 日 + 4 周（至少保留 1 个可用版本）的保留策略 `selectSnapshotsToPrune`。
- `server/src/vault/snapshotService.ts`：导出 `createSnapshotService(vault, opts)`，返回 `{ start(), stop(), request(input) }`，实现 `VACUUM INTO` 一致性副本生成与只读完整性/版本/解密校验、隔离预检、另机演练（`drill`）、整库切换与离线复核、失败自动回退及手动撤销。

## 踩坑

- **WAL 模式下直接复制 `vault.db` 会丢表或读到半截状态**：生成快照和计数时必须通过只读连接执行 `VACUUM INTO` 产出一致性副本；切换整库文件前必须清理目标路径的 `-wal` / `-shm` 并将隔离副本切回 `DELETE` 日志模式，防止混用旧日志。
- **`vault_items.body.t` 的标志位可能为 `1` 或 `true`**：统计账号与规则数时需同时兼容 `v[0] === 1 || v[0] === true`，避免只判断 `=== true` 导致账号计数为 0。

## 关键变更

- 远端整库备份默认关闭（`local_only`），开启前强制要求用户确认本机字段与历史会随整库密文离开本机并核验目标可写性与容量；目录型远端仅允许位于白名单根目录（默认 `<vaultDir>/remote-backups`），禁止 `..` 路径穿越、符号链接逃逸及指向隐私库内部目录；远端上传失败仅单独记录告警，不阻断本地快照和日常分片同步。
- 整库恢复强制执行「隔离预检（签发 10 分钟单次 `previewToken`）+ `confirm: true` 二次确认」，锁定态全部快照接口返回 403；先在隔离目录完成解密、完整性、schema=2 与全行解密校验，失败不触碰原库；切换前通过 `VACUUM INTO` 留存零 WAL 可回退副本并记录 SHA-256，在隔离副本上保留目标设备 `device_id`、清空 `sync_files` 游标与全部条目本机字段 `l`，确保恢复后无自动远端覆盖且无继承的在线状态；`offline_review` 状态持久化跨重启生效，异密钥跨重启回退需重新提供原库恢复码。
- 离线复核确认（`restore.complete`）强制要求当前进程内同一 `offline_review` 会话先成功执行只读远端差异预览（`restore.remoteDiff` 返回非空差异）；未预览、预览失败/返回空或进程重启后均拒绝确认，须重新预览；`restore` / `restore.complete` / `restore.rollback` 共享并发互斥锁，防止并发重复完成或回退；`restore.rollback` 不依赖差异预览，离线复核期间始终可用。
