---
paths:
  - server/src/hub/workspace.ts
  - server/src/hub/workspace.test.ts
---

## 概要

`HubWorkspaces(local, host?)` 读取现有 `Workspaces.list()`，与宿主 `WorkspaceAuthority.grants()` 的当前显式授权求交集。未接宿主时列表为空、检查拒绝。`list()` 只投影 `view.ts` 的 `Workspace`；`workspaceAllowed(id)` 可直接传给 `HubApi`。宿主分配不可改绑的稳定 ID（字母、数字、下划线、短横线），名称、当前目录和路径都不是 ID。

`workspaceGrant(id)` 返回原授权 symbol 或 false。接入 `Workspaces.guardRoots` 后，普通 `add/setCurrent` 即使命中已有项也要通过宿主 `allowsLocalRoot`。`remove` 移除当前项时先向后、再向前找首个通过全部守卫的根；若都受保护，保留列表、置空当前项。总装释放时调用 `close()` 注销。

`registeredTree(task)` 的调用方须从任务库取得固定任务。模块核对任务号、工作空间和树身份，再将全部本机登记根（包括未授权项）交给宿主 `isolatedFrom` 核验物理隔离。缺少该能力或任一根无法核实就拒绝返回树，不影响普通工作空间列表。

## 踩坑

- 本机列表只有路径和名称，不是管家授权表。宿主必须独立维护登记和当前目录身份，`inspect` 只对已核实的本机规范目录返回身份，拒绝链接、别名和不可查证目录；不能直接回显登记。重启应先重新核实再分配运行时身份。
- 每次查询重读，宿主异常传播，不回退到旧结果。返回值只说明查询时的核验结果，不是持续有效的操作许可，也不负责跨重启恢复登记。执行点仍须重新鉴权、防止检查后替换。
