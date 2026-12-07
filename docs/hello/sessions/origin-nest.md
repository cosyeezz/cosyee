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
- **归并** `nestAcross(lists)`（`sidebarUtil.ts`）：侧栏传入 `[置顶, ...各工作空间组]`，跨列表归并——原会话和接续它的会话绑在一起，不管各自在置顶区还是哪个组，原会话都从原位置移除、挂到接续会话下；原会话自己也有来源时沿链继续往前收（顺序为近 → 远）。一个原会话被多个会话接续时，归给靠前列表里靠前的那个。来源成环时环上的会话照常平铺。原会话已删除或不在已加载的列表里时找不到，不收。`nestOrigins(list)` 是单列表版。
- **侧栏** `Sidebar.tsx`：
  - `pinnedRows` / `nests` 一次算出置顶区和各组的归并结果；`g.sessions` 保持完整，空组判断不受影响。
  - 收在置顶会话下的原会话记在 `underPinned`，组头「删除全部」不带它们（随置顶会话走）；收在组内会话下的原会话照常一起删。
  - 搜索时不归并、平铺显示。
  - `originsOpen` 记录展开了的接续会话，只存在组件状态里，刷新后重置。
  - 选中的会话被收起时，effect 自动展开它所在的那一行。
  - 展开的原会话放在 `.cz-sidebar__origins` 里：缩进，左侧 1px 引导线，入场是短淡入。
- **行** `SessionRow.tsx`：
  - 新增 `originCount / originsOpen / onToggleOrigins / nested` 四个 props。
  - 有原会话的行在 `.cz-sidebar__actions` 里、「⋯」左边多一个 `chevron` 按钮（`aria-expanded`，标签「展开原会话（N）/ 收起原会话」），和「⋯」一样悬停或聚焦时才出现。
  - `.has-origins` 在悬停时把主按钮的 `padding-right` 放宽到 58px，留出两个按钮的位置。
- **预览**：`/?dev=shell` 的 mock 里，s3 由 s7 交接而来，s7 由 s9 计划执行而来；置顶的 p2@attention 由工作空间里的 s6 计划执行而来。

## 踩坑

- 不要在 `groups` 里直接改 `g.sessions` 去掉原会话：整组删除和空组判断都依赖完整列表。
- 计划「新会话执行」和「交给新会话」开出的新会话会自动置顶（`pins.ts` 的 `autoPin`），空闲 15 分钟才回工作空间列表。只在组内归并的话，正在用的接续会话几乎永远折叠不上，所以必须跨置顶区和组一起算。
