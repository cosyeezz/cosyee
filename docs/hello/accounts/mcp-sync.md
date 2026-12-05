---
paths:
  - server/src/accounts/index.ts
  - server/src/accounts/mcp-sync.ts
  - server/src/claude/manager.ts
---

## 概要

- 各账号配置目录的 MCP 配置与主文件（默认账号）双向同步：`Accounts.sync(dir)` → `syncMcp(主文件, 账号文件, 快照)`，错误吞掉下次再同步。
- 默认账号有进程在跑时 `sync` 不写主文件（避免与它的 CLI 写入冲突），把 dir 记入 `pendingSync`；默认账号进程数归零时补做。
- 进程数归零钩子：runner 退出 / 空闲回收 → `Manager.noteAccountProcessesGone` → `accounts.onProcessesIdle(账号)`；仍有进程则不动。默认账号归零 → 补做 `pendingSync`；其它账号归零 → 对该账号 `sync`，把它运行期间改过的 MCP 配置同步回主文件。
- `init()` 对所有当前无进程、目录存在的账号 `prepare` 一次（补链接 + 同步），目录没了的不重建。

## 踩坑

- 只在启动时同步 active 账号 → 并行运行的账号与主文件漂移、默认账号忙时的同步永久丢失 → 记 `pendingSync` 并在进程归零时补做。

## 关键变更

- 取消切换模式后多个账号长期并行运行，不再有「切号时顺带同步」的时机，所以改为按进程数归零触发，且 init 覆盖所有账号。
