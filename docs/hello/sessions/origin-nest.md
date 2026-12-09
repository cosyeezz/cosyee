---
paths:
  - web/src/ui/sidebar/Sidebar.tsx
  - web/src/ui/sidebar/SessionRow.tsx
  - web/src/ui/sidebar/sidebarUtil.ts
  - web/src/ui/sidebar/Sidebar.css
  - web/src/mock/shell.ts
  - shared/src/protocol.ts
  - server/src/server.ts
  - server/src/workspaces.ts
  - server/src/trash.ts
  - shared/src/sessionOrigins.ts
  - web/src/ui/sidebar/DeletedSection.tsx
---

## 概要

计划模式「新会话执行」、账号「交给新会话」和本机 `session_send` 新建会话都会记录原会话，侧栏把已加载的原会话收在接续会话下。

- **数据**：`SessionSummary.origin = { sessionId, kind: 'plan' | 'handoff' | 'send' }`。来源分别存放在 `StateStore` 的 `planOrigins`、`handoffOrigins`、`sendOrigins`，以新会话 id 为键，读取按此顺序取首个有效值。旧摘要只有 `planFrom` 时仍可归并。普通跨机新建、发给已有会话和旧会话不补记 send 来源。
- **软链接归并**：`nestAcross(lists)` 跨置顶区和工作空间分组计算，每条接续行都可显示同一个原会话，原位置隐藏。每条链由近到远按 id 去重，成环的会话单独平铺。来源不在已加载列表里时停下。搜索平铺。
- **运行状态**：来自 `DotState.isRunning(id)` 的 `SessionSummary.running` 覆盖启动、执行和后台任务。send 边在原会话运行时断开，空闲后重新归并。plan 和 handoff 边照常归并。运行状态独立于橙色状态点刷新。
- **侧栏呈现**：`Sidebar` 保留原始 `g.sessions`，展开状态按接续会话 id 存在内存。共享的原会话各自高亮，自动打开第一条包含选中会话的链。每个列表的 `LiquidCapsule` 贴到第一处可见选中行，其余副本使用静态选中背景。
- **级联软删除**：单删和 `delete-many` 从所选会话向来源展开，沿链跨工作空间、按 id 去重。遇到运行中的 send 来源即停。组内有运行中的所选会话或 plan/handoff 来源时，单删返回 409，批量跳过整组。组头「删除全部」护住置顶行下的原会话，即使它同时在组内接续行下。其余组内接续行可连带删除其他工作空间里的原会话。确认时通过 `delete-preview` 统计连带数量，覆盖尚未加载的来源，界面按服务器返回的已删除 id 切换当前会话。
- **回收站**：`DeletedSession.origin` 保留来源，`DeletedSection` 使用同一个归并函数，忽略运行状态。搜索平铺。恢复和永久删除接续行时会连带处理已删除的来源链，批量操作对共享来源去重。永久删除成功后经 `Manager.forgetSession` 清理来源记录。
- **预览**：`/?dev=shell` 有交接与计划的混合链、两个接续会话共享一个 send 来源、运行中平铺的 send 来源，以及回收站接续组。

## 踩坑

- 不要在 `groups` 里直接改 `g.sessions` 去掉原会话：整组删除和空组判断都依赖完整列表。
- 计划「新会话执行」和「交给新会话」开出的新会话会自动置顶（`pins.ts` 的 `autoPin`），空闲 15 分钟才回工作空间列表。只在组内归并的话，正在用的接续会话几乎永远折叠不上，所以必须跨置顶区和组一起算。
- **幽灵会话（无 jsonl 却一直挂在侧栏、删不掉、发消息报 No conversation found）**：首启进程早退未写出 `<id>.jsonl`，但 `drafts` 已删、`Runner.initArgs.isNew` 已被置为 `false`，后续一律 `--resume` 失败被记入 `stops(fatal)`；`stops` 播种出 `error` 状态点导致 `pins` 认为运行中而永不过期，`/api/pins` 返回占位行，删除接口查不到文件报 404 或跳过。修复：抽统一清理 `StateStore.clearSessionState` 并由 `Manager.forgetSession` / `Trash.clearPurged` 复用，清除 `state.json` 里全部以会话 id 为键的记录；单删 / `delete-many` 对无文件、无活 runner、非草稿、非回收站且有残留状态的幽灵会话直接清理并返回成功；`Runner.spawn` 通过 `Sessions.locateSync` 检查文件是否存在，不存在时回退 `--session-id`；`Manager` 启动时扫描 `stops` 与 `autoPinned` 自动清理幽灵记录（`cwd` 目录不存在时跳过）。
