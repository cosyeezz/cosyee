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
---

## 概要

计划模式「新会话执行」和账号「交给新会话」都会从原会话开一个新会话继续，原会话不再继续。侧栏把原会话收在接续它的新会话下面。

- **数据**：`SessionSummary.origin?: { sessionId, kind: 'plan' | 'handoff' }`。计划接续来自 `state.planOrigins`，交接接续来自 `state.handoffOrigins`；两者都由 `server.ts` 的 `planOf` 合成，见 `accounts/handoff`。前端用 `originIdOf`（`sidebarUtil.ts`）取来源，`origin` 优先，没有时退回 `planFrom`（兼容旧数据）。
- **归并** `nestOrigins(list)`（`sidebarUtil.ts`）：只在同一组的列表内归并。原会话从顶层移除，挂到接续它的会话下；原会话自己也有来源时沿链继续往前收（顺序为近 → 远）。一个原会话被多个会话接续时，归给列表里靠前的那个。来源成环时，环上的会话照常平铺。原会话已置顶、已删除或在别的组时找不到，照常单独显示。
- **侧栏** `Sidebar.tsx`：
  - `nests` 按组算出归并结果，`g.sessions` 保持完整，所以组头「删除全部」不会漏掉被收起的原会话。
  - 搜索时不归并、平铺显示。
  - `originsOpen` 记录展开了的接续会话，只存在组件状态里，刷新后重置。
  - 选中的会话被收起时，effect 自动展开它所在的那一行。
  - 展开的原会话放在 `.cz-sidebar__origins` 里：缩进，左侧 1px 引导线，入场是短淡入。
- **行** `SessionRow.tsx`：
  - 新增 `originCount / originsOpen / onToggleOrigins / nested` 四个 props。
  - 有原会话的行在 `.cz-sidebar__actions` 里、「⋯」左边多一个 `chevron` 按钮（`aria-expanded`，标签「展开原会话（N）/ 收起原会话」），和「⋯」一样悬停或聚焦时才出现。
  - `.has-origins` 在悬停时把主按钮的 `padding-right` 放宽到 58px，留出两个按钮的位置。
- **预览**：`/?dev=shell` 的 mock 里，s3 由 s7 交接而来，s7 由 s9 计划执行而来。

## 踩坑

- 不要在 `groups` 里直接改 `g.sessions` 去掉原会话：整组删除和空组判断都依赖完整列表。
