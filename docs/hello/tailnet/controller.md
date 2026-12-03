---
paths:
  - client/src-tauri/src/tailnet/controller.rs
  - client/src-tauri/src/daemon.rs
  - client/src-tauri/src/manage.rs
  - client/src-tauri/src/tailnet/mod.rs
  - client/src-tauri/src/config.rs
  - client/src-tauri/src/lib.rs
  - client/ui/index.html
  - server/src/tailnet/nodes.ts
  - server/src/tailnet/api.ts
  - web/src/ui/tailnet/TailnetPanel.tsx
---

## 概要

`client/src-tauri/src/tailnet/controller.rs` 是桌面端 Tailscale 控制器（`#[cfg(not(target_os = "android"))]`），负责 10 秒登录链接规则的状态机、单一所有者判定、启停与登录操作，并在 P2 阶段接入守护进程、7879 管理路由与 GUI。

- `CtlState`：`Stopped` / `Starting { since: Instant }` / `Running` / `NeedsLogin { auth_url: Option<String> }` / `Error(String)`；`CtlSnapshot` 序列化为 `{ state, connectingSecs, authUrl, error }`。
- `LOGIN_AFTER`：常量 10 秒。
- `next_state` 与 `next_state_for_daemon`：纯函数。`daemon_status` 为 `None`（tailscaled 未运行 / 已停）时直接返回 `Stopped`，不开始计时也不触发 `start_login`；为 `Some` 时 Running 取消计时，非 Running 首次从 `now` 起计时，满 `login_after`（`>=`）转 `NeedsLogin` 并保留或更新 `auth_url`。
- 单一所有者规则：`Owner::{Daemon, Local}` 与纯函数 `resolve_owner(daemon_online: bool)`。GUI 通过 `daemon::daemon_running()`（排除自身回环端口）探测 7879：守护进程在线时只读 `GET /manage/v1/tailnet/controller/status`，不本地跑 `tick`；不在线时 GUI 进程内跑 `tick_stored`。
- 守护进程托管（`daemon.rs`）：`serve()` 绑定 7879 后每约 1 秒执行 `controller::tick_daemon_once`（不主动拉起 Tailscale）；同时按 `should_autostart_server(cfg.remote, server_port_listening())` 在远程管理开启且 7878 未占用时后台调 `local::request_start` 拉起服务端。
- 管理路由（`manage.rs`）：新增 `GET /tailnet/controller/status`、`POST /tailnet/start`（发起启动即入 `Starting` 开始 10 秒计时，本机回环允许提权、远端禁止）、`POST /tailnet/stop`（调 `controller::stop_managed`）、`POST /tailnet/login`（调 `system::start_login` 并写回状态）。
- GUI 接入（`tailnet/mod.rs`）：`UnifiedStatus` 新增 `connectingSecs`（`connecting_secs: Option<u64>`），`tailnet_unified_status` 按单一所有者合并 `connectingSecs` / `authUrl` / `error`；`tailnet_unified_start` 在守护进程在线时走 `POST /tailnet/start`，否则本地调 `controller::start`。
- 关闭主窗口拦截与偏好（P3，`config.rs` / `lib.rs` / `index.html`）：`client-start.json` 新增 `close_tailscale: "ask" | "keep" | "stop"`（缺失或非法值回落 `"ask"`）。桌面端注册 `get_close_pref` / `set_close_pref` / `window_close_decide` 命令；主窗口 `CloseRequested` 由纯函数 `decide_close_action(confirmed, pref)` 判定放行（已确认或 `keep`）、后台停止后关窗（`stop`）或发 `close-confirm` 事件由 `index.html` 弹窗（`ask`，若主窗口在服务端页面则先切回 `index.html?list=1&close=1`）。停止 Tailscale 优先走 `POST 127.0.0.1:7879/manage/v1/tailnet/stop`，守护进程不在线时本地调 `controller::stop_managed()`，绝不向守护进程发退出指令；停止失败不静默关窗，弹窗展示错误并允许保持或重试。
- 远程页面登录链接（P4b，`server/src/tailnet/nodes.ts`、`api.ts`、`web/src/ui/tailnet/TailnetPanel.tsx`）：`TailnetNodes.controllerStatus()` 以 1500ms 短超时（2 秒短缓存，`force=true` 绕过）请求 `GET 127.0.0.1:7879/manage/v1/tailnet/controller/status`，不可达或非法响应返回 `null` 不阻塞主流程；`nodes.overview()` 与 `api.mergedDevices()` 分别在 `/api/tailnet/status` 与 `/api/tailnet/devices` 响应中附加 `controller` 字段；`TailnetPanel.tsx` 通过 `controllerAuthUrl()` 在 `starting && connectingSecs >= 10` 或 `needs_login` 且 `authUrl` 为有效 `http(s)` 链接时展示链接文本与「打开登录」外链，`running` 或 `authUrl` 为空时不显示。
- 卡片 10 秒登录链接展示（P4a，`client/ui/index.html`）：`tsRender` 依据后端 `connectingSecs`（不做前端自行计时）判定超时；`connecting` 且 `connectingSecs >= 10` 时状态文字显示「正在连接，已超过 10 秒」，`connectingSecs < 10` 或为 `null` 保持「正在连接…」。`ts-auth` 框新增「打开登录」按钮（调用 `plugin:opener|open_url`，失败回退 `window.open`）；`connecting` 且 `connectingSecs < 10` 时隐藏 `ts-auth`，满 10 秒（或 `connectingSecs` 为 `null` 且后端已有 `authUrl`）且 `authUrl` 非空时展示链接与按钮，`authUrl` 为空不显示空框；`tsNeedsPoll` 在 `connecting` 期间以 2s 间隔持续轮询直到 `connected`。

## 踩坑

- `system::run_cli` 仅用于 `tailscale` 子命令且为模块私有，Windows `sc.exe stop` 应复用公开的 `system::run_capture` 与 `system::WIN_SERVICE`。
- `GET /manage/v1/tailnet/status` 已被 `Route::TailnetStatus`（`system::node_status()`，`server/src/tailnet/nodes.ts` 消费）占用，控制器状态路由放在 `GET /manage/v1/tailnet/controller/status` 以保持兼容。
- `daemon_status` 返回 `None` 时若继续当作 `"Stopped"` 进 `next_state` 会误启 10 秒计时并在到点时调 `start_login` 拉起用户主动关闭的 Tailscale；需在 `next_state_for_daemon` / `tick` 前置短路返回 `Stopped`。

## 关键变更

- P1 阶段独立落盘控制器与纯函数单测。
- P2 阶段修正 `tick` 在 `daemon_status == None` 时的误计时缺陷，接入守护进程 1 秒循环、7879 控制器路由、GUI 单一所有者与守护进程自动拉起 7878 服务端。
- P3 阶段落地主窗口 `CloseRequested` 拦截、`close_tailscale` 偏好存取、`index.html` 关闭确认弹窗与「关闭窗口时」设置项。
- P4b 阶段在服务端 `/api/tailnet/status` 与 `/api/tailnet/devices` 透传 7879 控制器状态，远程页面 `TailnetPanel` 超过 10 秒或 `needs_login` 时展示登录链接。
- P4a 阶段接入 `index.html` Tailscale 卡片 `connectingSecs >= 10` 提示、`ts-auth`「打开登录」按钮与 10 秒前抑制空/旧链接展示。
