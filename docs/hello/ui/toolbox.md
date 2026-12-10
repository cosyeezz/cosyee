---
paths:
  - web/src/ui/toolbox/
  - web/src/core/toolbox/
  - client/src-tauri/src/titlebar.js
---

## 概要

- 工具箱下拉菜单 `web/src/ui/toolbox/ToolboxMenu.tsx`：上方「顶栏」托盘（最多 `TOOLBOX_MAX_TOPBAR` = 5 个，空位虚线），下方 3 列格子放其余工具。同一个工具只出现在一处。
- 布局存在 localStorage `cz-toolbox-layout`，格式 `{topbar: ToolId[], menu: ToolId[]}`：`topbar` 是顶栏顺序，`menu` 是格子顺序（含全部工具，渲染时去掉在顶栏里的）。读写和归一化在 `web/src/core/toolbox/prefs.ts`（`useToolboxLayout`、`normalizeToolboxLayout`）。旧键 `cz-toolbox`（各工具 true/false）只在新键不存在时迁移一次。
- 拖动用 pointer 事件：鼠标移动超过 4px 开始拖，触屏长按 280ms 开始拖。拖影挂在 `document.body`（浮层有 backdrop-filter，fixed 子元素会以浮层为定位基准）。换位动画是 FLIP（`useFlip`，WAAPI）。
- 键盘和读屏：方向键在托盘和格子之间移动；右键、ContextMenu 键或 Shift+F10 打开项目 `Menu`，里面有「打开」「放进顶栏 / 移出顶栏」。
- 主界面顶栏 `MainApp.tsx` 的 `topActions` 按 `toolLayout.topbar` 顺序渲染，后面依次是 GitHub 和工具箱按钮。
- 桌面客户端标题栏（`hasTitlebar`）由 `client/src-tauri/src/titlebar.js` 自绘，原生按钮固定为 twofa(`#t`)、browser(`#b`)、checkin(`#k`)、tailnet(`#n`)、design(`#d`)、android(`#a`)、speech(`#s`)、mail(`#l`)、address(`#r`)，外加 GitHub(`#g`) 与工具箱(`#x`)。网页通过 `cosyee:toolbox-state` 事件把 `placement` 和 `order` 发给 `titlebar.js`：`placement` 决定各按钮 `hidden`，`order` 依次插到 GitHub 按钮前，`byId` 里有的才参与排序。新增工具进标题栏时三处都要加（图标表 `I`、`.tools` HTML、`applyToolboxState` 的 placement 与 byId）。邮件按钮点按派发 `cosyee:mail`、测试地址派发 `cosyee:address`，打开态分别由页面 `cosyee:mail-state` / `cosyee:address-state` 回报。旧客户端没有这些按钮，忽略 `order`。
- 托盘里的文件传输、跨机协同在客户端下仍按 `isFixed` 留在格子里（标题栏早先的 `#f`/`#o` 按钮已移除，文案「标题栏已有入口」实际已不准确；文件名发送入口改在服务器下拉里）。
- 窄屏（`AppShell.css`）：工具箱入口和右栏按钮 `position: sticky` 钉在顶栏最右侧，右侧区域至少留两个按钮宽；放不下时服务器名先缩成图标。

## 踩坑

- 拖动中 hitTest 改用 `offsetLeft/offsetTop`。用 getBoundingClientRect 会读到 FLIP 动画中的位置，导致占位来回跳。
- 触屏长按会同时触发 contextmenu。`openCtx` 发现 1.5 秒内有非鼠标的 pointerdown 时不弹菜单，交给拖动处理。
- `cosyee-ui shot` 的 state 里计时器会被冻结，长按和延时 pointerup 都不会发生。验收拖动要用 `cosyee-ui rec`。

## 关键变更

- 托盘取代每行的「放进顶栏」开关：用户要求不用图钉、改为拖动，并且不能重复出现。
- 新增「测试地址」工具（`address`，定位针图标）：与邮件面板同构，`prefs.ts` → `ToolboxMenu.tsx` → `MainApp.tsx`（`toolBtn`/`activeTool`/面板挂载）→ `titlebar.js` 四处登记；面板本体在 `web/src/ui/address/`。
