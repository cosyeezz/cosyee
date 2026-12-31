---
paths:
  - client/src-tauri/src/panelwin.rs
  - client/src-tauri/src/titlebar.js
  - web/src/ui/popout/
  - web/src/App.tsx
---

## 概要

- 定位：桌面客户端通用的「面板弹出为独立 OS 窗口」能力（不设 parent，可拖出主窗口与跨屏；网页版与移动端无桥时不显示弹出按钮，保持原模态）。内置浏览器窗口（`browserwin.rs`）独立维护，不走本通道。
- Rust / Tauri 侧（`client/src-tauri/src/panelwin.rs`、`lib.rs`、`build.rs`、`capabilities/remote.json`、`titlebar.js`）：
  - 命令 `panel_window({ name, action: 'open' | 'close', query?, title?, width?, height?, minWidth?, minHeight? })`，仅主窗口 `main` 拥有 `allow-panel-window` 权限；`titlebar.js` 在 `!mobile && !isHome` 下暴露 `window.__cosyeePanelWindow = { open(name, opts?), close(name) }`。
  - `name` 校验 `^[a-z][a-z0-9-]{0,31}$`，窗口 label 固定为 `panel-<name>`（不在任何 `capabilities/*.json` 里，无 Tauri 命令权限），URL 为同源 `/?panel=<name>` 附加校验并编码后的 `query` 参数（禁止覆盖 `panel`）。
  - 尺寸缺省 1100×780、最小 480×360 并夹在合理范围；系统标题栏、`on_navigation` 限同源、外链交 `opener`、Windows 走 `webview_net::apply`、macOS 接 `download::handle`。窗口已存在且同源时仅 `unminimize/show/focus`（不重载，新参数由前端经 BroadcastChannel 处理）。
  - 主窗口 `WindowEvent::Destroyed` 与 `watch_server` 切服务器时分别调用 `panelwin::close_all` / `close_all_if_other_origin`，批量关闭所有 `panel-*` 窗口。
- `web/src/App.tsx` 入口优先处理独立浏览器、旧邮件窗口重定向和独立面板。仅 `import.meta.env.DEV` 为真时注册 `?dev=` 组件预览（含 `composer`、`flow`、`manage`）；生产环境忽略该参数，普通页面仍走 `MainApp` 默认管家入口。
- 前端通用模块（`web/src/ui/popout/`）：
  - `popout.ts`：`hasPanelWindowBridge()`、`panelWindowPage()`（读 `?panel=`）、`openPanelWindow()`、`closePanelWindow()`、偏好 `getPopoutPref/setPopoutPref(name)`（`localStorage['cz-popout-<name>']`）、BroadcastChannel `cosyee-panel-<name>`（`hello/bye/ping/pong/host-bye/open(payload)/open-browser/dock/close/ack`）。
  - `registry.ts`：面板注册表 `PANEL_WINDOW_REGISTRY`（`name` → lazy 组件、标题、默认尺寸）与 `panelWindowDefaultOpts`。
  - `PanelWindowApp.tsx`：独立窗口通用外壳（模块级只连一次守卫 `socket.connect()`、设置标题、挂载后清理额外 query、心跳与 `open(payload)`/`dock`/`close` 协调；主窗口在线时拦截 `cosyee:browser-open` 并经 `open-browser` 转发给主窗口），由 `web/src/App.tsx` 按 `panelWindowPage()` 路由挂载。
  - `usePanelWindowChannel.ts`：主窗口侧 Hook，维护独立窗口存活态（`ALIVE_MS=5s`）、回复 `pong` 与退出 `host-bye`、收到 `open-browser` 调用 `openInPanel` 复用主窗口内置浏览器打开逻辑、响应 `dock`（清偏好 + 回调打开内嵌 + 关窗）与 `close`（不改偏好 + 关窗）、提供 `open/popout/sendOpen/close`。

## 新面板接入步骤

1. **面板支持 window 模式**：组件接受 `mode?: 'modal' | 'window'`、`onPopout?`、`onDock?`；`window` 模式跳过 `useDismiss` / `useFocusTrap`、无遮罩且占满 100% 宽高（保险箱由 `VaultHub.tsx` 的 window 模式处理，回停通过 onPopout 调用 onDock）。
2. **编写薄窗口组件并在注册表登记一行**：实现接收 `PanelWindowProps`（`openEvent` / `onDock` / `onClose`）的组件（如 `MailWindowApp.tsx`），在 `web/src/ui/popout/registry.ts` 的 `PANEL_WINDOW_REGISTRY` 登记 `name`、标题、默认尺寸与 `lazyRetry` 组件。
3. **主窗口接线与偏好持久化**：在 `MainApp.tsx` 使用 `usePanelWindowChannel(name, { onDock })` 与 `getPopoutPref(name)`；在 `client/src-tauri/src/titlebar.js` 的 `CARRY` 列表登记 `'cz-popout-<name>'`（切服务器时带走偏好）。
