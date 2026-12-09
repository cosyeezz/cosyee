---
paths:
  - shared/src/android.ts
  - server/src/android/routes.ts
  - server/src/android/service.ts
  - server/src/android/device.ts
  - server/src/server.ts
  - server/src/components/updater.ts
  - client/src-tauri/src/localremote.rs
  - web/src/core/api.ts
  - web/src/ui/android/AndroidPanel.tsx
---

## 概要

工具箱「安卓模拟器」支持本机管理和桌面客户端切到远程服务器（B）后的远程管理与跨机投屏（画面投到用户面前的本机 A）。

- **路由权限（`server/src/android/routes.ts`）**：
  - 管理接口（`GET /api/android/state`、AVD 增删启停克隆备份恢复设置、运行中设备短信/截图/装 APK/打开页面、`POST /api/android/share`、`POST /api/android/share/grant`）对已鉴权的远程页面开放。
  - 本机投屏接口（`GET /api/android/remote`、`GET/POST/DELETE /api/android/remote/mirror`）仍要求 `fromLocal`，防止远程调用在服务器桌面拉起 scrcpy。
  - 组件安装（`server/src/components/updater.ts`）：仅 `id === 'android'` 的 `update` 与 `parts/*/install` 放开远程调用，其它组件和操作保持 `fromLocal` 限制。
- **远程 headless 启动（`device.ts` / `service.ts` / `routes.ts`）**：
  - 远程发起启动时路由传入 `headless: !c.local`，`emulatorArgs` 追加 `-no-window` 且 `windowsHide: true`，不在服务器 B 桌面弹窗。
- **机器名与开机信号（`shared/src/android.ts` / `service.ts` / `device.ts`）**：
  - `AndroidState.machine` 与 `AndroidShareInfo.machine` 同源（`peers.selfName() ?? 短主机名`）。`mirror()` 查找对端时先按名称不区分大小写匹配，未命中时刷新 peers 并支持按 `peer.url` 主机名兜底。
  - `AndroidAvd.booted` 基于 `adb -s <serial> shell getprop sys.boot_completed === '1'`；`AndroidShareDevice.booted?` 由 `shareInfo()` 经 `runningAvdStates()` 判断 adb 状态为 `device` 且 `isBooted` 为真（可选字段兼容旧版对端）。
  - 跨机投屏等开机：前端远程列表对 `booted === false` 标「开机中」并禁用投屏按钮，面板打开且存在开机中远程设备时随 `POLL_MS` 一并刷新远程列表；`mirror()` 遇到 `booted === false` 在建隧道前每 2 秒 `fetchShare(listOnly)` 最多等 60 秒，对无 `booted` 字段的旧版对端若 scrcpy 输出 `state=offline` 同样每 2 秒重试最多 60 秒（可被 control 断开立即打断），超时均抛「还在开机，稍后再投屏」。
- **临时投屏授权（`service.ts` / `server.ts`）**：
  - `POST /api/android/share/grant` 在内存中记录 `grantUntil = now + 2 分钟`（不写盘、不改 `AndroidState.share.enabled`）。
  - `shareAllowed() = shareEnabled() || now < grantUntil`，用于 `shareInfo()`、`peerList()` self 与 WS `/api/android/share/tunnel` 校验；每次 tunnel 接入成功续期 2 分钟。
- **桌面客户端桥（`client/src-tauri/src/localremote.rs`）**：
  - `validate_request` 白名单在原有 `/api/remote/:nodeId/*` 基础上精确放行：`GET /api/android/state`、`GET /api/android/remote`、`GET/POST /api/android/remote/mirror`、`DELETE /api/android/remote/mirror/<id>`（`[A-Za-z0-9-]{1,64}`）、`POST /api/components/android/parts/scrcpy/install`、`GET /api/components/android/log?from=<数字>`，以及服务器下拉用的 `GET /api/android/remote/avds?machine=<[A-Za-z0-9._-]{1,63}>`、`POST /api/android/remote/start`、`POST /api/android/avd/<[A-Za-z0-9._-]{1,100}>/start`（启动本机模拟器），读超时均为 60 秒。
  - 代管另一台机器的模拟器：本机服务端 `GET /api/android/remote/avds` 按投屏同一套机器查找去读目标的 `/api/android/state`；`POST /api/android/remote/start` 先请求目标 `/api/android/share/grant` 再启动（目标按远程请求 headless）。两者只允许本机请求，不带目标令牌；目标开了 authToken 时列表返回 `error`、启动返回目标的 403。
- **前端面板三种模式（`web/src/ui/android/AndroidPanel.tsx` / `web/src/core/api.ts`）**：
  - `local`（本机页面）：全部走相对路径，保持原有行为。
  - `remote-bridge`（远程页面 + `__cosyeeLocalRemote` 桥）：设备管理与 SDK 套件走 B；投屏列表、发起/停止投屏、A 端 scrcpy 检测与安装日志走桥到 A。下方「投屏」区合并 B 的运行设备与 A 发现的共享设备，提供「投屏 / 停止投屏」（未开持久共享时先调 `androidShareGrant`）；点击启动/冷启动/清除数据启动后在后台轮询 `booted`（面板关闭后继续，3 分钟超时）自动投屏。
  - `remote-no-bridge`（远程无桥，如手机浏览器）：管理功能照常；投屏按钮置灰并提示「投屏需要在桌面客户端里打开」，「投屏」栏同样提示，不调用投屏接口。

- 设备管理标题取 B 的 tailnet/devices 中 self.name，读取失败回退 state.machine。关机改名走 B 的管理接口，迁移 AVD、设置、备份和校验文件、日志与镜像影子目录。恢复时以压缩包内唯一 AVD 目录为准。
- 投屏双方需支持会话隧道。每次投屏先建立携带 serial/session 的控制 WS，再接入同一会话的 adb 和视频通道。宿主机按 serial 替换控制连接、关闭前任所有通道，观看端随控制连接关闭结束 scrcpy。本机投屏也走回环隧道。Windows 直接运行 scrcpy.exe，隐藏控制台。缺少默认音频输出时仅重试一次无声投屏。

## 踩坑

- **开机完成不能用 `serial` 出现判定**：`runningAvds()` 在模拟器刚出现在 `adb devices` 时就能拿到 serial，此时系统尚未开机完成，立即拉起 scrcpy 容易失败；因此新增 `AndroidAvd.booted`（`sys.boot_completed === '1'`）作为自动投屏信号。

## 关键变更

- 临时投屏授权仅存内存且不改持久开关：远程用户在自己桌面点一次投屏，不应把服务器 B 的「允许其他设备投屏」永久打开；WS tunnel 接入时自动续期 2 分钟以覆盖 adb + 视频双通道建连。
