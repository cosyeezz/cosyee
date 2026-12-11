---
paths:
  - server/src/browser/chrome.ts
  - server/src/browser/cdpConn.ts
  - server/src/browser/winHelper.ts
  - server/src/browser/win-window.ps1
  - server/src/browser/relay.ts
  - server/src/browser/cast.ts
  - server/src/browser/manager.ts
  - server/src/browser/cdpTab.ts
---

## 概要

- 服务端直接启动并管理真实有界面 Chrome（`chrome.ts`），Linux 无 `DISPLAY`/`WAYLAND_DISPLAY` 时兜底 `--headless=new`；运行状态持久化到 `<dataDir>/chrome/<profileId>.json`（0600），服务重启自动校验 PID 与 `/json/version` 并接管运行中的 Chrome。
- 常驻浏览器级 CDP 连接（`cdpConn.ts`）：`Target.attachToTarget({ flatten: true })`、64 MB maxPayload，绝不调用 `Runtime.enable`（避免触发反爬检测）。
- Windows 后台窗口助手（`winHelper.ts` + `win-window.ps1`）：每个身份独占一个常驻 PowerShell 子进程（ASCII JSON 协议），负责在有界面模式下把 Chrome 藏到透明后台（`WS_EX_LAYERED` alpha=0 + `WS_EX_TRANSPARENT` + `WS_EX_TOOLWINDOW` + `WS_EX_NOACTIVATE` + `ITaskbarList::DeleteTab`），以及前台切换、最小化监听、焦点保护（`stoleFocus` 事件）；Chrome 换 PID 时可重新 `manage` 新 PID。构建脚本（`server/scripts/bundle.mjs`、`desktop/scripts/build.mjs`）同步打包 `win-window.ps1`。
- 本机回环 CDP 中转（`relay.ts`）：WebSocket 路径 `/api/browser/cdp/<token>/<profile>/<caller>`（在 `server.ts` `upgrade` 中先于全局 `authToken` 校验拦截，自校验回环地址与 32 字节随机 token）。职责：
  - `Input.dispatchMouseEvent`（`mousePressed` / 按住拖动）补 `force: 0.5`；
  - 短路 `Emulation.setUserAgentOverride`、`Network.setUserAgentOverride`，以及非无界面模式下的 `Emulation.setDeviceMetricsOverride`，直接返回 `{}`；
  - 「我来操作」（`userControl=true`）期间拦截 `Input.*`（放行 `mouseReleased` / `keyUp`）并返回 CDP error；
  - 子代理（`caller !== 'main'`）创建标签强制改写 `newWindow: true, background: true` 并登记 `onChildTargetCreated`；主会话创建前串行激活主标签使新标签落在主窗口；
  - 256 KB 以上消息透传、maxPayload 64 MB；`onCommand` 驱动 `ai.active` 3 秒活跃状态。
- 服务端直连推流与不可见原生界面（`cast.ts`）：支持 `/api/browser/stream?profile=&view=full|state`（`state` 不启动 screencast）。`full` 走 `Page.startScreencast`（JPEG q80 + ack 节流），同时接管原生 `<select>`、`javascriptDialog`、隐藏/无界面下的 `fileChooser`（配合 `POST /api/browser/file` 上传到 `<dataDir>/uploads/<id>/`，上限 200 MB，1h 清理）、`Fetch.enable(Document, handleAuthRequests)`（凭据绝不写日志）、`window.open` 弹窗追踪；本机抓取（`POST /api/browser/pick-mode`）前台高亮点选后推 `cosyee_picked` 并恢复前后台状态。
- 编排与接口（`manager.ts`、`http.ts`、`server.ts`）：
  - `GET /api/browser` 返回 `headless` 及每个身份的 `display`（`'closed'|'hidden'|'front'|'normal'|'headless'`）与 `owner`（`'ai'|'user'`）；`POST /api/browser/profiles/:id/stop` 停止 Chrome 时保持现有推流连接不自动拉起；
  - `POST /api/browser/display`（onlyLocal）、`POST /api/browser/control`、`POST /api/browser/pick-mode`（onlyLocal）、`POST /api/browser/file`、`GET /api/browser/agent/cdp?profile=&caller=`（200 纯文本 ws 地址，用户操作中等待满 30 秒返回 409 纯文本提示）。

## 踩坑

- `relay.ts` 必须在每条命令处理时动态读取 `opts.getProfile(profileId)`，不能缓存建连时的快照，否则同一条 WebSocket 连接中途切换 `userControl` 不会即时生效。
- `chrome.ts` 在 `headlessHost=true` 且进程未启动时，`display()` 必须返回 `'closed'` 而非 `'headless'`。
- Windows 有界面 Chrome 启动需 `windowsHide: false`，先在屏幕外启动设透明再移回工作区，可避免首次弹出白框闪屏或抢焦点；关闭前须先清保活窗与子窗再 `Browser.close`。
- `web/src/ui/browser/input.ts` 拖动鼠标时只发 `button` 不发 `buttons`，`cast.ts` 需根据按下状态推导 `heldButtons` 并补 `force: 0.5`。
