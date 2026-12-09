---
paths:
  - server/src/toolkit/assets/mobile/
  - server/src/toolkit/assets/scripts/mobile/
  - server/src/android/share.ts
  - server/src/android/service.ts
---

## 概要

- 实体手机用 toolkit 的 devices.py 探测。android-connect.py 在 Windows / macOS / Linux 支持 --detach，返回 scrcpy PID 与日志；Windows 用 winget、macOS 用 brew 补工具，Linux 提示手动安装。

- 被投屏端 B：面板「允许其他设备投屏本机模拟器」开关（`POST /api/android/share`），只在 Tailscale 绑定模式下对端可达。`GET /api/android/share` 返回在跑的设备、adb 版本，以及一个临时预留的转发端口（27183–27199，每次查询预留一会儿，避免并发投屏撞端口）。
- 隧道 `WS /api/android/share/tunnel?port=N`：N 只能是 5037 或转发端口段；N=5037 时检查每条连接的第一条 adb 请求，拒绝 `host:kill`，免得对方 adb 版本不同把 B 的 adb server 杀掉。
- 投屏端 A：`POST /api/android/remote/mirror {machine,serial}` 在本机开两个本地端口转发到 B 的 5037 和转发端口，再用 `ADB_SERVER_SOCKET=tcp:127.0.0.1:<本地>` 和 `--tunnel-host/--tunnel-port` 拉起独立 scrcpy 窗口（标题「机器名 · AVD」），不嵌入 Cosyee。`DELETE /api/android/remote/mirror/:id` 结束 scrcpy 并关转发。
- `GET /api/android/remote` 并发查各对端；对端没这个接口时显示「对方的 Cosyee 版本不支持安卓投屏」；两边 platform-tools 版本不同时面板提示。

## 踩坑

- **自己连自己**：本机在列表里标 `self`，同样经 Tailscale IP 走隧道，可以用来自测。

## 关键变更

- 实测：本机经隧道投屏 emulator-5554，scrcpy 窗口出现，停止后进程退出，本机 adb server 未受影响。
