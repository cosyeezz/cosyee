---
paths:
  - server/src/state.ts
  - server/src/stops.ts
  - shared/src/protocol.ts
  - web/src/ui/sidebar/SessionRow.tsx
  - web/src/ui/sidebar/PinnedRail.tsx
  - web/src/ui/sidebar/SessionCard.tsx
  - web/src/ui/kit/SessionAvatar.tsx
  - web/src/ui/kit/SessionAvatar.css
  - web/src/ui/kit/portraits/
---

## 概要

- 类型：`SessionDot`（shared/src/protocol.ts），服务端 `DotState.dot(id)`（server/src/state.ts）计算，随 `SessionSummary.dot` 下发。
- 优先级：attention（待回应提问 / 计划审阅）> waiting（等后台）> running（执行中）> error（出错停下）/ retry（等待自动重试）> unread（已完成未查看）；null 为空闲。
- error / retry 来自停止记录 `StopStore`（state.json 的 stops）。waiting、retrying、compacting 显示 retry，运行中优先显示 running。gave_up、stopped 显示 error。
  - `DotState` 内部 `stopMarks` 镜像 stops：构造时从 state.json 载入，运行时由 manager 订阅 `stops.onChange` 调 `dots.setStop`，变化后发 `sessions.changed`。
  - 查看会话（viewed / subscribe）只清 unread，不清 error / retry；停止记录被清除（用户发消息、回退、删除、重试成功）后才消失。
- 前端主会话头像：侧栏行、置顶、搜索与收起置顶栏复用同一枚方形卡通头像，根节点是 `<span class="ui-avatar ui-session-avatar">`（`web/src/ui/kit/SessionAvatar.tsx`，四套手写 SVG 原稿在 `web/src/ui/kit/portraits/`，按项目图标资产以 URL 引用）。多个直接子 SVG 同格（CSS grid）叠放，第一层永远是 `<svg class="portrait" width={size} height={size}>`，每层 SVG 都显式提供相同的 `width`/`height`；常规 28px、收起栏根加 `is-compact` 时为 22px。根节点 `role="img"`，带 `data-engine="claude|agy|pi|codex"` 与 `data-state="idle|attention|waiting|running|error|retry|unread"`；可访问名格式为「引擎名，状态文案」，收起栏行按钮的可访问名同时保留行名称。引擎取有效值 `s.engine ?? s.config?.engine ?? 'claude'`（web/src/app/useSessionAccount.tsx:61-63），头像组件对缺失或未知引擎值回退 Claude；dot 为 null 时 `data-state="idle"`。旧状态点 `.cz-sidebar__dot--*` / `.cz-prail__dot--*` 与标题后的非 Claude 类型胶囊 `.cz-sidebar__engine` 已移除，跨机 / 互动 / 计划 / 常驻后台标记、时间与行菜单保持不变。
- 悬停详情卡（`SessionCard.tsx`）保持原样：仍用 `cz-scard__dot--*` + 状态文字及「引擎」事实行展示引擎与状态；会话流计划点仍为 `cz-flow__plan-dot--*`。颜色 token `--dot-error`（= --danger）、`--dot-retry`（= --warn）。
- 状态点非 null 时会话自动置顶（manager `wireStatusPins`），所以出错未处理的会话会一直留在置顶区。

- 状态点清除后，`Pins` 按最早的置顶到期时间排程，触发后清理已满 15 分钟的条目并更新侧栏。

## 踩坑

- 新增 dot 取值时 `PinnedRail.tsx` 的 `STATUS` 是穷举 Record，漏写会类型报错；`SessionAvatar.tsx` 的 `labels` / `marks` 与 `SessionAvatar.css` 也要补对应表情、角标和动效，否则状态不可辨。
- 头像动效只在 `prefers-reduced-motion: no-preference` 下播放，按会话 id 哈希错开相位；`[data-motion="reduce"]` 下全部停掉。每个状态在静止时也靠轮廓、表情和角标区分，空闲行只有一次轻微回落，不持续播放。CSS 动画作用在各 SVG 根层上，不驱动内部 SVG 子元素逐帧布局；根 span 用 grid 叠放多层 SVG，且每层都显式写 `width`/`height`，避免逐帧重排和尺寸缺失造成的布局跳动。

## 关键变更

- 出错停下原先只标蓝点，用户一点开就消失，未处理的出错会话无从辨认；改为由停止记录驱动、查看不清除的 error / retry 状态点。
