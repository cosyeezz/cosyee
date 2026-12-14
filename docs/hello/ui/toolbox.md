---
paths:
  - web/src/ui/toolbox/
  - web/src/core/toolbox/
  - client/src-tauri/src/titlebar.js
  - client/src-tauri/src/toolbox.js
  - client/dev/
---

## 概要

工具箱有两套实现，按运行环境二选一：

- **客户端工具箱模式**（桌面客户端，外壳暴露 `window.__cosyeeToolbox`，version ≥ 1）：注册能力、按钮渲染、下拉、放进顶栏 / 移回工具箱、排序和布局保存都由客户端负责，网页只负责登记工具和响应点击。**加新工具只改网页，不用发客户端。**
- **网页工具箱**（普通浏览器、移动端、旧客户端）：React `ToolboxMenu` 加上 localStorage 布局，跟以前一样。

### 工具定义
- 唯一来源是 `web/src/core/toolbox/registry.ts` 的 `TOOL_DEFS`（id / name / iconName），两套工具箱都读它。新增工具要做的事：在这里加一项（`clientToolbox.test.ts` 里写死了工具总数，要同步改），`prefs.ts` 的 `ToolboxToolId` / `TOOLBOX_TOOL_IDS` 加 id，`MainApp.tsx` 里接好 `toolBtn`、`handleSelectToolboxTool`、面板挂载，并把打开态传给 `useClientToolbox` 的 `active`，同时更新同步状态的 effect 依赖。
- 现有工具（`TOOL_DEFS` 顺序）：vault（保险箱，shield）、browser、checkin、tailnet、speech、files、design、collab、android、address、tasks（定时任务面板 → ../scheduler/ui.md）、chromeext（Chrome 扩展安装与配对 → ../tabs/install.md）。
- 桌面默认顶栏为 vault、browser、speech，手机默认留空。网页与客户端分别按 topbar、menu 首次出现的位置把 twofa、mail、login 合并到 vault。旧 `cz-toolbox` 中四项任一为 true 就置顶保险箱。

### 客户端工具箱模式
- 接口由 `client/src-tauri/src/toolbox.js` 实现：`lib.rs` 的 `shell_script()` 把它拼在 `titlebar.js` 前面一起注入，桌面端非 HOME 页才暴露。
  - `register(tools, {initialLayout})` 是覆盖式登记。ToolDesc 为 `{id, label, icon(svg 外层 HTML), onSelect, defaultTopbar}`。
  - `setState(id, {active, dot: 'warn'|'info'|null})`。
- `icon` 先用 DOMParser 按白名单清洗（只保留几何、描边、填充属性，去掉 `on*` 和 `href`）。id 必须符合 `/^[a-z0-9-]{1,32}$/`，最多 32 个工具。
- 网页侧在 `web/src/core/toolbox/clientToolbox.ts`：
  - `useClientToolbox` 一次性 register，图标用 createRoot+flushSync 渲染后取 outerHTML 并缓存，打开态变化时调 setState。
  - 启用后不挂载 `ToolboxMenu`，也不派发 `cosyee:toolbox-state`。
- 布局存在 `client-start.json` 的 `toolbox: {topbar, menu}` 里（`config.rs` 的 `set_toolbox_at` 负责校验：id 合法、去重、topbar ≤ 5、各 ≤ 64）。
  - 读写命令是 `toolbox_layout_get` / `toolbox_layout_set`，只在桌面编译，`remote.json` 和 `default.json` 都已授权。
  - 所有服务器共用这一份布局；当前页面没登记的 id 照样保存、只是不显示。
  - 客户端配置里还没有布局时，采用网页登记时附带的 `initialLayout`（网页原来的 `cz-toolbox-layout`）。
  - 没有 `__TAURI__` 时（验证页）退回 localStorage `cz-client-toolbox-layout`。
- 标题栏只固定保留 GitHub(`#g`) 和工具箱入口(`#x`)，`.tools` 在有工具登记后才显示。`#x` 点开的是 Shadow DOM 里客户端自己的下拉。入口上的提示点只汇总不在顶栏的工具的 `dot`。
- **兼容层**：旧网页不会调用 register。如果 3 秒内没有 register，且收到过 `cosyee:browser-ready` 或 `cosyee:toolbox-state`，`toolbox.js` 就用内置的兼容工具表代为登记。
  - 点击时派发旧事件：`cosyee:vault`、`cosyee:browser`、`cosyee:<id>`；speech 先派发可取消的 `cosyee:speech`，没被取消再派发 `cosyee:speech-usage`。
  - 按钮状态跟随各 `*-state` 和 `toolbox-state` 的 placement / order / dot。
  - 兼容层下 `#x` 仍派发 `cosyee:toolbox`，打开旧网页自己的 ToolboxMenu。之后一旦有 register，兼容层就停用。
- 验证页：`node client/dev/serve-harness.mjs --port 4179`。`/` 是注册模式，`/?compat=1` 模拟旧网页。

### 网页工具箱
- 下拉菜单 `web/src/ui/toolbox/ToolboxMenu.tsx`：上方是「顶栏」托盘（最多 `TOOLBOX_MAX_TOPBAR` = 5 个，空位画虚线），下方是 3 列格子。同一个工具只出现在一处。
- 布局存 localStorage `cz-toolbox-layout`，格式 `{topbar, menu}`，读写在 `prefs.ts`。新键没有 `topbar` 数组时（键不存在或内容损坏），从旧键 `cz-toolbox` 迁移。
- 主界面顶栏 `MainApp.tsx` 的 `topActions` 只在没有客户端标题栏时渲染，按 `toolLayout.topbar` 排序，后面是 GitHub 和工具箱按钮。
- `isFixed`：只在旧客户端标题栏下，files 和 collab 不能放进托盘。
- 窄屏（`AppShell.css`）：工具箱入口和右栏按钮用 sticky 钉在最右。

### 两套工具箱共用的交互
- 鼠标移动超过 4px，或触屏长按 280ms，开始拖动。
- hitTest 用 offsetLeft/offsetTop，FLIP 动画用 WAAPI。
- 右键、ContextMenu 键、Shift+F10 打开菜单（打开 / 放进顶栏 / 移出顶栏，顶栏满时禁用）。
- 方向键移动焦点，Esc 或点击外部关闭。

## 踩坑

- 拖动时 hitTest 必须用 `offsetLeft/offsetTop`。用 getBoundingClientRect 会读到 FLIP 动画中途的位置，占位会来回跳。
- 触屏长按会同时触发 contextmenu。所以 1.5 秒内有非鼠标的 pointerdown 时不弹菜单，交给拖动处理。
- `cosyee-ui shot` 的 state 会冻结计时器，长按和延时 pointerup 都不会发生，验收拖动要用 `cosyee-ui rec`。
- 外壳脚本运行时 `documentElement` 可能还没就绪，`__cosyeeToolbox` 的调用会先排队，等 `build()` 之后再重放。

## 关键变更

- 用托盘取代每行的「放进顶栏」开关：用户要求不用图钉、改为拖动，并且同一工具不能重复出现。
- 工具箱改由客户端提供注册能力：以前每加一个工具都要改 titlebar.js 里的四处并发客户端。用户定了注册能力和放进顶栏都由客户端维护，网页只登记；窗口置顶、移动、扫码等其他桥接不在这次范围内。标题栏脚本没有改成从服务端下发，因为服务器离线时窗口按钮也会跟着坏。
