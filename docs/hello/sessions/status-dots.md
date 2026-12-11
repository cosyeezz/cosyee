---
paths:
  - server/src/state.ts
  - server/src/stops.ts
  - shared/src/protocol.ts
  - web/src/ui/sidebar/SessionRow.tsx
  - web/src/ui/sidebar/PinnedRail.tsx
  - web/src/ui/sidebar/SessionCard.tsx
---

## 概要

- 类型：`SessionDot`（shared/src/protocol.ts），服务端 `DotState.dot(id)`（server/src/state.ts）计算，随 `SessionSummary.dot` 下发。
- 优先级：attention（橙，待回应提问 / 计划审阅）> waiting（绿空心，等后台）> running（绿）> error（红）/ retry（琥珀空心）> unread（蓝）。
- error / retry 来自停止记录 `StopStore`（state.json 的 stops）：state 为 waiting / retrying → retry；gave_up / stopped（含 fatal、用户取消自动重试、服务重启中断）→ error。
  - `DotState` 内部 `stopMarks` 镜像 stops：构造时从 state.json 载入，运行时由 manager 订阅 `stops.onChange` 调 `dots.setStop`，变化后发 `sessions.changed`。
  - 查看会话（viewed / subscribe）只清 unread，不清 error / retry；停止记录被清除（用户发消息、回退、删除、重试成功）后才消失。
- 前端渲染：`cz-sidebar__dot--*`、`cz-prail__dot--*`、`cz-scard__dot--*`、`cz-flow__plan-dot--*`；颜色 token `--dot-error`（= --danger）、`--dot-retry`（= --warn）。
- 状态点非 null 时会话自动置顶（manager `wireStatusPins`），所以出错未处理的会话会一直留在置顶区。

- 状态点清除后，`Pins` 按最早的置顶到期时间排程，触发后清理已满 15 分钟的条目并更新侧栏。

## 踩坑

- 新增 dot 取值时 `PinnedRail.tsx` 的 `STATUS` 是穷举 Record，漏写会类型报错；各处 CSS 也要补对应修饰类，否则点不显示。

## 关键变更

- 出错停下原先只标蓝点，用户一点开就消失，未处理的出错会话无从辨认；改为由停止记录驱动、查看不清除的 error / retry 状态点。
