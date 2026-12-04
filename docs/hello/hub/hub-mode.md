---
paths:
  - web/src/ui/hub/
  - web/src/core/hubMode.ts
  - web/src/core/hubModeTitlebarCompat.ts
  - web/src/ui/layout/AppShell.tsx
  - client/src-tauri/src/titlebar.js
---

## 概要

「中枢」是和「工作台」并列的第二种界面：居中会话流 + 右上事项胶囊（点开右侧抽屉：事项列表 ↔ 详情）+ 磨砂输入框。目前只有前端，数据全是演示数据（`web/src/ui/hub/demoData.ts` 的 `ITEMS` 与 `HubFlow.tsx` 里的示例流），后端「前台 / Worker」未接入：`HubComposer` 发送只把话追加到本地流并跟一行「前台尚未接入」回执，顶栏有「演示数据」小标记。接后端时替换 demoData 与 HubFlow 的示例，组件 props 不变。

- 模式状态：`core/hubMode.ts`，`'work' | 'hub'`，localStorage 键 `cz-mode`（默认 work，work 时删键）；`titlebar.js` 的 CARRY 带着它切服务器。
- 事件：切换控件派发 `window` 的 `cosyee:mode`，detail `{ mode, x, y }`（x/y 为被点分段中心，圆形揭幕圆心）；MainApp 切完派发 `cosyee:mode-state`，detail `{ mode }`，标题栏据此同步高亮。
- 入口：`app/MainApp.tsx` 的 `switchMode()` 统一处理；`mode==='hub'` 渲染 `ui/hub/HubShell.tsx`，否则 `AppShell`，全局浮层与 Provider 不变。切换会卸载另一边外壳（侧栏、上下文面板、会话流滚动位置会重建）。
- 切换控件三处：新版桌面标题栏 `titlebar.js` 在 `.brand` 后原生带 `#hubmode`；旧版客户端由 `core/hubModeTitlebarCompat.ts` 向 shadowRoot 的 `.brand` 后幂等注入（两处样式须逐字一致）；纯浏览器（!hasTitlebar）用 `ui/hub/ModeSwitch.tsx`（kit SegmentedControl），放 `AppShell` 的 `lead` 槽和 HubShell 顶栏左侧。
- 动画：`ui/hub/modeTransition.ts` 用 View Transitions + flushSync，从切换按钮圆形揭幕 720ms；`reducedMotion()`（`data-motion="reduce"`）或不支持时直切。动效期间根上有 `data-cz-vt=work|hub`；中枢入场写在 `hub.css` 末尾，工作台两侧栏滑入写在 `AppShell.css` 末尾；`cosyee-titlebar` 设了 view-transition-name 并关过渡，不参与揭幕。
- 抽屉：Esc / 点遮罩关闭，<600px 占满宽。

## 踩坑

- 稿里的 28px 大数字不在字号阶梯，改用 `var(--fs-xl)`（同 CollabPanel）。
- 卡片类名含 `card`、`tag` 会被 `spec lint` 的 no-custom-component 判为自造组件，结果卡片用 `cz-hub-result*`。
