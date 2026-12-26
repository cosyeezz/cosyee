---
paths:
  - web/src/core/browserCards.ts
  - web/src/ui/browser/BrowserPanel.tsx
  - web/src/ui/browser/ProfileMenu.tsx
  - web/src/ui/browser/BrowserStrip.tsx
  - web/src/ui/browser/useBrowserStream.ts
  - web/src/ui/browser/BrowserView.tsx
  - web/src/ui/flow/BrowserCard.tsx
  - server/src/browser/chrome.ts
  - server/src/browser/cdpConn.ts
  - server/src/browser/winHelper.ts
  - server/src/browser/win-window.ps1
  - server/src/browser/relay.ts
  - server/src/browser/cast.ts
  - server/src/browser/manager.ts
  - server/src/browser/cdpTab.ts
  - server/src/browser/facade.ts
  - server/src/browser/vm/entry.ts
  - server/src/browser/vm/manager.ts
  - server/src/vm/browserRuntime.ts
  - server/src/vm/sandbox.ts
---

## 按身份选择浏览器

- 未绑定身份走本机；绑定分组的身份（包括虚拟机直连）走客体。登录身份跟随账号。`ProcessPlacement.browser` 提供与引擎共用的 `{ vm, network, sandbox, browserEgress }`，门面同时作为拓扑的浏览器身份来源。`VmBrowserEntry` 把已鉴权的浏览器 HTTP、面板 WS 和代理命令送入 `BrowserFacade`（`requireVm`）与 `VmBrowserManager`。缺依赖、未绑定、出口未核验或中断都不能启动本机 Chrome；本机管理器仍为未绑定身份提供下文的原流程。面板请求携带身份提示，服务逐请求分流，启动时再按实际身份检查绑定。
- 状态订阅不启动；首次打开 `openBrowserSandbox` 先 `ensureBrowserRuntime` 安装/校验 Chrome，进度走沙箱 report 和 WS `cosyee_state.progress`，失败走 `cosyee_error`。按身份共享客体进程，按页订阅，切页重绑，隐藏或断开停止取帧。旧 CDP、文件上传、登录保活等不支持，不能回退。实机入口见 `browser/vm/runtime.wsl.test.ts`（专用发行版与合成网络）。

## 概要

- 跨身份标签页：GET /api/browser/profile-tabs 走普通会话鉴权与 assertVaultUnlocked，返回 { profiles: BrowserProfileTabs[] }。BrowserManager.allTabs 只读已实例化且运行中的 tabsMessage().tabs 缓存，避开会启动 Chrome 的 listTabs / agentListTabs。缓存可能延迟数秒，服务重启后尚未接管的身份显示未运行。

- 主会话操作的页签由服务端通过 ChromeProcess.cdp() 临时附着，注入橙色内发光、全屏防误触遮罩和「⏸ 接管任务」按钮；AI 回合运行期间一直保持，点击按钮或回合结束/页签移交后移除，AI 自己的 CDP 输入由中转钩子临时放行。网页与卡片共用 takeOver，暂停页签并打断运行中的主会话。包装脚本 handoff 则保留步骤，让 AI 自行结束本轮。
- 会话流浏览器卡片：`useSessionStream` 打开会话时拉取 HTTP 快照，收到 `browser_cards` 后忽略迟到的 HTTP 响应。`groupBrowserCards` 优先匹配原轮 userId，缺失或失配按 startedAt 兜底，合并插话后显示在答复前。接管暂停页签并打断回合，继续先归还控制再直接 sendText，避免被确认卡截获。本机调出 Chrome，远程和无界面主机切换面板身份与页签，独立窗口接收 focus 消息。

- 服务端直接启动并管理真实有界面 Chrome（`chrome.ts`），Linux 无 `DISPLAY`/`WAYLAND_DISPLAY` 时兜底 `--headless=new`；运行状态持久化到 `<dataDir>/chrome/<profileId>.json`（0600），服务重启由 `tryAdopt()` 校验已保存端口、`/json/version` 返回的 WS 地址一致且 CDP 连接成功后接管运行中的 Chrome（PID 存活检查位于接管后的 Windows 窗口助手初始化分支）。
- 后台标签并发与多窗口展示：`cdpTab.ts` 的 `lockTails` 与 `backgroundTargets` 按规范化 `cdpUrl` 分桶隔离，不同浏览器身份的后台保活/抓页可并行执行互不串扰。点击浏览器入口通过 ProfileMenu 选身份或具体页签，打开期间每 3 秒更新，无法读取页签时保留身份选择。BrowserStrip 只在本机提供悬浮控制入口，切换身份不隐藏其他窗口。`BrowserManagerOptions.onProfileDeleted` 在删除身份并清目录后回调清理关联业务数据。
- 常驻浏览器级 CDP 连接（`cdpConn.ts`）：`Target.attachToTarget({ flatten: true })`、64 MB maxPayload，绝不调用 `Runtime.enable`（避免触发反爬检测）。
- Windows 后台窗口助手（`winHelper.ts` + `win-window.ps1`）：每个身份独占一个常驻 PowerShell 子进程（ASCII JSON 协议），负责在有界面模式下把 Chrome 藏到透明后台（`WS_EX_LAYERED` alpha=0 + `WS_EX_TRANSPARENT` + `WS_EX_TOOLWINDOW` + `WS_EX_NOACTIVATE` + `ITaskbarList::DeleteTab`），以及前台切换、最小化监听、焦点保护（`stoleFocus` 事件）；Chrome 换 PID 时可重新 `manage` 新 PID。构建脚本（`server/scripts/bundle.mjs`、`desktop/scripts/build.mjs`）同步打包 `win-window.ps1`。
- 本机回环 CDP 中转（`relay.ts`）：WebSocket 路径 `/api/browser/cdp/<token>/<profile>/<caller>`（在 `server.ts` `upgrade` 中先于全局 `authToken` 校验拦截，自校验回环地址与 32 字节随机 token）。职责：
  - `Input.dispatchMouseEvent`（`mousePressed` / 按住拖动）补 `force: 0.5`；
  - 短路 `Emulation.setUserAgentOverride`、`Network.setUserAgentOverride`，以及非无界面模式下的 `Emulation.setDeviceMetricsOverride`，直接返回 `{}`；
  - 「接管」按 `targetId` 暂停，拦截 `Input.*`（放行松开事件）、跳转、刷新、历史跳转和关闭；移交封锁只等目标页签的 CDP 回包，最多 2 秒，超时回复 `Target was transferred` 并丢弃迟到回包；
  - 带标识的主会话和委派子代理（`caller !== 'main'`）创建后台标签用 `newWindow: false, background: true`，去掉窗口位置、尺寸及状态参数，按回包登记 `onChildTargetCreated`；仅用户兼容入口 `main` 走 `beforeMainCreate`；
  - WebSocket 消息上限 64 MB；`onCommand` 驱动每个页签 3 秒 AI 活跃状态。
- 服务端直连推流与不可见原生界面（`cast.ts`）：支持 `/api/browser/stream?profile=&view=full|state`（`state` 不启动 screencast）。前端远程 BrowserPanel 默认 `view=state`，点「查看实时画面」才切 `view=full` 并可收起；本机独立窗口在 bootstrap 确认非远程前也先走 `state`，确认本机后切 `full`。`full` 走 `Page.startScreencast`（JPEG q70 + ack 节流，按可见面板尺寸×dpr（上限 2）传 `maxWidth/maxHeight`，面板变化超 10% 才重启），同时接管原生 `<select>`、`javascriptDialog`、隐藏/无界面下的 `fileChooser`（配合 `POST /api/browser/file` 上传到 `<dataDir>/uploads/<id>/`，上限 200 MB，1h 清理）、`Fetch.enable(Document, handleAuthRequests)`（凭据绝不写日志）、`window.open` 弹窗追踪；本机抓取（`POST /api/browser/pick-mode`）前台高亮点选后推 `cosyee_picked` 并恢复前后台状态。
- 按需推流：`full` 前端连上和 `visibilitychange` 时发 `cast_visible`。`Cast.visibleFullViewerCount()` 为 0（全部切后台/最小化）时 `Page.stopScreencast`，任一回到可见立即重开；帧只发给可见连接。`Fetch` 拦截、dialog/select/file/auth 弹层仍按 `fullViewerCount()` 发给所有 full 连接，面板尺寸跟随也不变。
- 推流减负：前端收帧立即 ack，正在解码时只保留最新一帧；坐标换算用帧 metadata 的 `deviceWidth/Height`（截屏缩放后位图≠页面尺寸）。滚轮按 rAF 合并成一条。左键前的 `<select>` 探测限时 150ms，超时按普通点击派发。`broadcastTabs` 按序列化签名去重，Chrome 退出时清签名。手动鼠标/滚轮事件发送到 Chrome 后不等待 CDP 回包（同一连接保序），避免连续移动和点击被逐条往返拖慢；左键按下仍等待下拉框探测结果后再派发，保持按下/松开顺序。
- 投屏附着与鼠标输入：`ensureAttached` 同目标共享 in-flight 任务，切换目标递增 attachGen，迟到的 `Target.attachToTarget` 回包若已过期立即 `Fetch.disable` 并 detach，保证只保留当前目标的一个 SID。鼠标输入按面板 WebSocket 独立排队（各面板互不阻塞），同手势连续 `mouseMoved` 合并为最新坐标，按下/松开/滚轮保持顺序；面板断开清空其待发队列。
- CDP 建页不能指定窗口 ID。Windows 仅剩保活窗时，并发代理建页先合并恢复一个后台主窗。主窗、保活窗和含用户标签的共享窗不按代理专窗隐藏，用户标签窗口未解析时跳过本轮隐藏。
- `BrowserSession.runningCdpUrl()` 只读运行中实例地址，登录观察不启动浏览器。主窗识别与恢复快照按实例排除已登记的后台核验页。
- Windows 调出和切换窗口时，`chrome.ts` 的 `front(targetId)` 通过 `windowOf(targetId)` 定位所选页签所在的窗口。切换窗口不改变页签归属。
- 推流用 `cosyee_tabs` 带全体可操作页签的归属、暂停和活跃状态，用 `cosyee_state` 带当前查看页状态。虚拟机浏览器准备期间的 `cosyee_state` 只有 `display` 和 `progress`，前端对缺失字段补默认值（`useBrowserStream.ts`），把 `progress` 显示为画面遮罩，收到 `cosyee_tabs` 后清除；断线重连遮罩优先。首个 `full` 面板可传 `session` 选当前会话的页，已有 `full` 时新连接沿用共享画面。面板可发 `session_context` 显式切换，当前页暂停时保留画面。页签轮询在暂停期间继续。可见标签 1 秒轮询和子进程/标签 2 秒轮询在调度面板只读登记。`browser.idle` 按身份排程空闲关闭，`browser.upload.cleanup` 按身份和上传批次排程临时目录清理。
- 编排与接口（`manager.ts`、`http.ts`、`server.ts`）：
  - `GET /api/browser` 返回 `headless` 及每个身份的 `display`（`'closed'|'hidden'|'front'|'normal'|'headless'`）与 `owner`（`'ai'|'user'`）；`POST /api/browser/profiles/:id/stop` 停止 Chrome 时保持现有推流连接不自动拉起；
  - `POST /api/browser/control` 可带 `targetId`，默认当前查看页。`POST /api/browser/tab` 可移交、关闭代理页签，`GET /api/browser/targets` 列出可移交的活跃调用方。`GET /api/browser/agent/cdp?profile=&caller=` 返回纯文本 ws 地址，调用方有页且全部暂停时等待最多 30 秒，超时返回 409，包装脚本退出码为 7。

## 踩坑

- `relay.ts` 每条命令动态读取身份状态。同一条 WebSocket 连接内，归属和暂停变化即时生效。
- `chrome.ts` 在 `headlessHost=true` 且进程未启动时，`display()` 必须返回 `'closed'` 而非 `'headless'`。
- Windows 有界面 Chrome 启动需 `windowsHide: false`，先在屏幕外启动设透明再移回工作区，可避免首次弹出白框闪屏或抢焦点；关闭前须先清保活窗与子窗再 `Browser.close`。
- `web/src/ui/browser/input.ts` 拖动鼠标时只发 `button` 不发 `buttons`，`cast.ts` 需根据按下状态推导 `heldButtons` 并补 `force: 0.5`。
