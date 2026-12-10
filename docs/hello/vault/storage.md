---
paths:
  - server/src/vault/
  - shared/src/vault.ts
  - server/src/twofa/
  - server/src/mail/
  - scripts/cosyee-vault-decrypt.mjs
  - server/src/http.ts
  - server/src/server.ts
---

# 通用加密存储 vault

## 概要

提供零原生依赖的通用加密存储层（`server/src/vault/`），按类别注册表管理敏感数据（首期注册 `2fa.entry`、`2fa.group`、`2fa.tag`、`mail.account`），支持离线加密落盘、GitHub 单私有仓库（`cosyee-vault`）同步以及 tailnet 跨机实时同步与新设备自动加入。

- **加密与密钥**（`crypto.ts`、`keystore.ts`）：32 字节随机数据密钥 `K`（永不上传 GitHub），`kid = HMAC-SHA256(K, "cosyee-vault-kid")` 前 8 字节十六进制；恢复码为 `K` 的 RFC 4648 Base32（13 组 × 4 + 1 组 `SHA-256(K)` 校验码）。Windows 经 `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass` 调 DPAPI `ProtectedData` 存 `<dataHome>/vault/key.dpapi`（stdin 传 Base64）；其他平台存 0600 权限的 `key`。
- **本地存储**（`db.ts`）：`<dataHome>/vault/vault.db`（WAL），表 `records`/`history`/`sync_files`/`meta`。`body` 用 AES-256-GCM 加密（AAD `vault|<cat>|<id>`），进程启动后全量解密缓存内存，读不碰盘；每条记录保留最近 10 个加密历史快照（接口仅返回变化字段名与时间）；软删除入回收站 30 天后清空字段仅留墓碑；启动及每 6 小时执行 `VACUUM INTO` 每日快照并清理 30 天前快照。
- **合并与时钟**（`hlc.ts`、`merge.ts`、`categories.ts`）：HLC `<13位毫秒>-<4位hex计数>-<deviceId>` 字典序可比；字段 LWW、墓碑/复活、自然键去重（保留较小 `id`，其余合入并标 `mergedInto`）、计数器按设备取大求和；纯函数合并满足交换律、结合律与幂等。
- **远端同步**（`remote.ts`）：私有仓库 `<login>/cosyee-vault`，每个 `file` 单独串行、本地改动防抖 2s、启动与每小时同步、SHA 冲突重试 3 次、远端缺失/回退/同 kid 损坏自动覆盖修复、不同 kid 报错绝不覆盖、仓库被删重建私有、公开仓库中止、提交信息固定 `sync <file>`、单文件 900 KB 限制；任一文件（含 gh 未登录）连续失败满 24h 置 `alert: true`。
- **跨机同步与加入**（`peers.ts`）：`TailscaleWhoisVerifier` 调 `tailscale status --json` 与 `tailscale whois --json <ip>`（跳过 `Warning:` 前缀行从第一个 `{` 解析，按 IP 缓存 60s），校验同 `LoginName`、`Node.Tags` 为空、`Node.Sharer` 为空/0、拒绝回环地址。支持 `vault.change`（500ms 防抖批量加密推送）、`vault.key.request` / `vault.key.grant`（X25519 + HKDF-SHA256 + AES-GCM 封装 `K`）。
- **服务与路由**（`service.ts`、`routes.ts`）：状态机 `gh_missing` / `gh_logged_out` / `disabled` / `awaiting_key` / `enabled` / `error`；暴露 `list/get/put/delete/restore/incrementCounter/listTrash/getHistory/onChange/onEnabled/syncNow` 供上层业务适配；路由 `/api/vault/*` 不加入 agent 令牌白名单，状态/数据变化广播 `{ t: 'vault.changed', alert }`。
- **2FA 与邮箱业务接入（阶段 B）**：
  - `server/src/twofa/store.ts` 抽出 `TwoFaStore` 接口，`TwoFaDb` 与 `VaultTwoFaStore`（`vaultStore.ts`，映射 `2fa.entry`/`2fa.group`/`2fa.tag`，`rev` 作乐观锁 `version`，`uses` 计数器记使用次数）共同实现；`TwoFaService` 订阅 `vault.onEnabled` 自动执行幂等迁移（`checkpoint` → 备份 `2fa.db.pre-vault` → 旧仓库只读拉取一次合并 → 按原 `updatedAt` 的 `hlcOverride` 写入 vault，写 `meta.migrated_2fa` → 切换至 `VaultTwoFaStore` 并停用旧仓库写入），`vault.onChange(origin='remote')` 触发 `2fa.changed` 通知。
  - `server/src/mail/store.ts` 抽出 `MailAccountStore` 接口，`MailStore` 与 `VaultMailStore`（`vaultStore.ts`，类别 `mail.account`，密码存普通字段由 vault 加密，`proxy` 存本机字段 `localFields`）共同实现；`MailService` 在 `vault.onEnabled` 时备份 `accounts.json.pre-vault`、解出明文迁入 vault 并写 `meta.migrated_mail`，收到远端 `mail.account` 变更时清理缓存并关闭对应 IMAP 连接。
  - **应急解密脚本**（`scripts/cosyee-vault-decrypt.mjs`）：零依赖 Node 18+，支持以参数或 stdin 传入 14 组恢复码解密 vault v1 信封并输出明文 JSON，同时兼容旧版 `cosyee-2fa-vault` v2；`VaultRemote` 上传为仓库 `decrypt.mjs`，`server/scripts/bundle.mjs` 与 `desktop/scripts/build.mjs` 打包时同步复制（保留旧脚本）。

## 踩坑

- `tailscale` CLI 在客户端与守护进程版本不一致时会在 JSON 前输出 `Warning:` 行，解析前必须定位到第一个 `{`。
- `VaultService` 在 `VITEST` 环境下默认不自动探测本机 `gh`（除非同时注入 `fetch` 与 `getToken`），避免单测触碰真实环境。

## 关键变更

- 采用单一私有仓库 `cosyee-vault` 且数据密钥不上传，配合跨机 X25519 密钥下发与恢复码兜底，替代旧 2FA 的双仓库方案。
