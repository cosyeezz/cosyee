---
paths:
  - web/src/ui/hub/
  - web/src/core/hubMode.ts
  - web/src/core/hubModeTitlebarCompat.ts
  - web/src/ui/layout/AppShell.tsx
  - client/src-tauri/src/titlebar.js
---

## 概要

「管家」是和「工作台」并列的第二种界面：居中会话流 + 右上任务胶囊（点开右侧抽屉：任务列表 ↔ 详情）+ 磨砂输入框。目前只有前端、不含任何演示数据：`HubShell` 的 `items` / `flow` / `workspaces` / `onSend` / `onReply` / `onPick` / `onAction` / `onOpenSession` 全由 props 传入（类型在 `web/src/ui/hub/types.ts`：`HubItem`、`ItemReport` 固定字段交付报告、`FlowEntry`），MainApp 暂不传，界面显示空态，输入框显示「管家尚未接入」不可发送。接后端时由 MainApp 传这些 props 即可。

### 任务协作界面

机制总图：`docs/architecture/cosyee-fleet-tasks.svg`（同名 png）。后台推进程序还没有，界面组件已就绪，都只按 props 渲染；正式接入只需 MainApp 给 `HubShell` 传 props，不用改组件。

- 对话里的卡（`HubFlow.tsx` 按 `FlowEntry.kind` 分发，外框 `PanelFrame.tsx`）：`MatchPanel` 交给谁、`IntentPanel` 意图确认（两者有倒计时，`useCountdown.ts` 到点只触发一次）、`DecidePanel` 必须用户决定（无倒计时）、`DeliverPanel` 交付（合并 / 合并并提交 / 继续修改 / 放弃，放弃要再确认）。条目有 `settled` 时收成一行。按钮都经 `onAction(HubAction)` 传出。
- 发给谁：`HubComposer.tsx`，`onSend(text, SendTarget)`，目标为自动匹配 / 回复某任务 / 在某工作空间新建；发完由 `HubShell` 改回自动匹配。
- 任务详情：`HubItem.task` 有值时用 `TaskDetailPanel.tsx`（进度 `StageRail` + `BlockList`、架构 `ModuleMap` + 修订、成员与消息），否则是旧的交付报告。
- 工作空间：`WorkspaceDialog.tsx`。角色、阶段、状态的显示名集中在 `types.ts` 的 `*_LABEL` / `STAGES`。
- 演示：`?dev=fleet-demo&scene=0..17&speed=1|4&theme=dark|light`。`web/src/dev/fleet-demo.tsx` 是页面，`dev/fleet/data.ts` 是模拟数据，`engine.ts` 是纯函数回放，`scenes.ts` 是 18 个场景脚本。测试：`dev/fleet/scenes.test.ts`、`ui/hub/task.test.tsx`。

### 模式切换

- 模式状态：`core/hubMode.ts`，`'work' | 'hub'`，localStorage 键 `cz-mode`（默认 work，work 时删键）；`titlebar.js` 的 CARRY 带着它切服务器。
- 事件：切换控件派发 `window` 的 `cosyee:mode`，detail `{ mode, x, y }`（x/y 为被点分段中心，圆形揭幕圆心）；MainApp 切完派发 `cosyee:mode-state`，detail `{ mode }`，标题栏据此同步高亮。
- 入口：`app/MainApp.tsx` 的 `switchMode()` 统一处理；`mode==='hub'` 渲染 `ui/hub/HubShell.tsx`，否则 `AppShell`，全局浮层与 Provider 不变。切换会卸载另一边外壳（侧栏、上下文面板、会话流滚动位置会重建）。
- 切换控件三处：新版桌面标题栏 `titlebar.js` 在 `.brand` 后原生带 `#hubmode`；旧版客户端由 `core/hubModeTitlebarCompat.ts` 向 shadowRoot 的 `.brand` 后幂等注入（两处样式须逐字一致）；纯浏览器（!hasTitlebar）用 `ui/hub/ModeSwitch.tsx`（kit SegmentedControl），放 `AppShell` 的 `lead` 槽和 HubShell 顶栏左侧。
- 动画：`ui/hub/modeTransition.ts` 用 View Transitions + flushSync；`reducedMotion()`（`data-motion="reduce"`）或不支持时直切。动效期间根上有 `data-cz-vt=work|hub`。
  - 进管家（约 3.3s，每次切换都播）：旧画面迎面穿过、新画面从景深浮出（`modeTransition.css`）；`ui/hub/entryFx.ts` 在回调里挂全屏叠层 `.cz-hx-layer`（独立 view-transition-name，不被快照遮住），星流冲出→刹停→吸回核心，光丝汇聚点亮，冲击波+点阵，核心拉成横条落成输入框（输入框亮边绕一圈、占位字逐字打出、发送键弹出），标题对焦、胶囊扫光。再次切换会先取消上一段。
    - 性能：星流、光丝、辉光、冲击波、点阵画在同一张 canvas 上（一个 rAF；光丝、辉光用预渲染贴图，冲击波与点阵按原缓动在 JS 里算，不再用 DOM 宽高 / mask 动画逐帧重绘大面积）。小屏按面积减粒子。手机（`(max-width: 760px), (pointer: coarse)`，`entryFx.ts` 的 `LITE_QUERY` 与 `modeTransition.css` 的媒体查询须一致）：canvas 分辨率上限 1.5 倍，过渡快照只缩放和淡入淡出、不做 blur/brightness，入场期间 `.cz-hub` 带 `cz-hx-entering`、关掉输入框与胶囊的 backdrop-filter。
    - 测量（2026-12-04，模拟 390×844@3x、CPU 4x）：主要是渲染开销，不是重复加载——重复进入与首次进入的回调耗时相近（40–80ms），掉帧集中在点亮段；回工作台的回调 210–300ms 是重新挂载 AppShell（若要再省，需在 MainApp 里保留两种外壳实例、用隐藏代替卸载）。预览页 `?dev=hub-entry`（未入库的方向稿目录 `web/src/dev/`）。
  - 回工作台：从切换按钮圆形揭幕 720ms，两侧栏滑入写在 `AppShell.css` 末尾。
  - `cosyee-titlebar` 设了 view-transition-name 并关过渡，不参与动画。
- 抽屉：Esc / 点遮罩关闭，<600px 占满宽。

## 踩坑

- 稿里的 28px 大数字不在字号阶梯，改用 `var(--fs-xl)`（同 CollabPanel）。
- 演示页的深浅色只认网址里的 `theme`，截图检查时 `--themes light` 要配 `&theme=light`，否则测到的还是深色。
- 卡片类名含 `card`、`tag` 会被 `spec lint` 的 no-custom-component 判为自造组件，结果卡片用 `cz-hub-result*`。
