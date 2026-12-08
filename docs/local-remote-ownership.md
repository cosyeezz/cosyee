# 工具栏入口的本机 / 远程归属梳理

> 状态：问题记录，归属方案待讨论（2026-12-08）。
> 约定：A = 用户面前运行桌面客户端的机器；B = 标题栏切换到的远程服务器（页面 origin 是 B）。
> 依据为静态读代码，未在真实 A→B 环境逐项实测。

## 现状：各入口作用在哪台机器

### 只作用于 A（标题栏 titlebar.js 自带）

| 入口 | 行为 | 证据 |
|---|---|---|
| 服务器面包屑 / 下一台 / 复制 IP / 管理服务器 | 读 A 保存的服务器列表并跳转 | client/src-tauri/src/titlebar.js:408、:426、:680 |
| 菜单：服务器列表 / 重新加载 | 回 A 列表页 / 刷新当前 B 页面 | titlebar.js:635 |
| 菜单：停止本机服务 | 回 A 列表页后停 **A** 的服务 | titlebar.js:635、client/src-tauri/src/local.rs:591 |
| 最小化 / 最大化 / 关闭 | A 的窗口 | titlebar.js:467、:595 |

### 整体作用于 B（页面 API 直连 B）

| 入口 | 作用于 B 的内容 | 例外（作用于 A） | 证据 |
|---|---|---|---|
| 两步验证 | 条目、导入、同步 | 原生扫码截 A 的屏幕（qr_scan_screen） | server/src/http.ts:1343、titlebar.js:26 |
| 内置浏览器 | 浏览器、身份、会话 | 独立窗口开在 A，内容是 B 的浏览器 | http.ts:1193、client/src-tauri/src/browserwin.rs:17 |
| GitHub | 默认用 B 的内置浏览器打开 | 无人接收事件时用 A 的系统浏览器 | titlebar.js:532 |
| 每日签到 | 账号、签到、自动签到设置 | — | http.ts:701 |
| 文件传输 | B 作 Taildrop 发送方，接收目录与历史归 B | 文件从 A 选择后上传到 B | http.ts:1728、web/src/ui/transfer/FilesPanel.tsx:237 |
| 设计系统 | B 的当前会话 / 工作目录 | — | http.ts:1092 |
| 跨机协同 | B 的机器身份、协作工作区、同伴列表 | — | web/src/ui/collab/CollabPanel.tsx:25 |
| 语音用量 | B 的用量、计费、额度校准 | — | http.ts:1037 |

### 混合（经 `window.__cosyeeLocalRemote` → Tauri `local_remote` → A 的 127.0.0.1:7878）

| 入口 | B | A | 证据 |
|---|---|---|---|
| Tailscale | 设备列表、管理、「本机」徽标、.rdp 生成 | 「远程连接」的检测、凭据、拉起客户端 | web/src/core/api.ts:825、server/src/tailnet/remote.ts:717 |
| 安卓模拟器 | AVD / SDK 管理、共享授权、`-no-window` 启动 | 投屏、本机 scrcpy 检测与安装 | api.ts:857、:895、server/src/android/routes.ts:105 |

## Bug

1. **内置浏览器「窗口登录」远程下必 403**：按钮可点，服务端 `onlyLocal` 拦截（server/src/http.ts:1206）。B 未装浏览器时「安装」也报 403（server/src/components/updater.ts:800）。界面没有置灰或说明。
2. **语音用量「显示在顶栏」开关在桌面端无效**：工具箱有开关且会保存（web/src/ui/toolbox/ToolboxMenu.tsx:160），标题栏没有 speech 按钮（titlebar.js:454-465、:568-577）。

## 归属混乱的问题

3. **「本机」一词所指不一**：Tailscale 面板「本机」徽标指 B（web/src/ui/tailnet/TailnetPanel.tsx:1544），同一面板「远程连接」按 A 的视角判断（remote.ts:705），.rdp 又由 B 生成。文件传输、跨机协同里的「本机」是 B；标题栏「停止本机服务」是 A。
4. **界面不标示作用机器**：只有面包屑显示 B 的名字，各工具按钮和面板都看不出操作的是 A 还是 B。
5. **桥失败无回退、无说明**：A 的 7878 没开，或 B 的精确 origin 不在客户端服务器列表里时直接报错，不回退直连 B（client/src-tauri/src/localremote.rs:105、:224；web/src/core/api.ts:114）。
6. **顶栏常驻偏好按 origin 存**：切到 B 后，A 上设好的常驻按钮不会带过去（web/src/core/toolbox/prefs.ts:45）。
7. **网页顶栏与桌面标题栏入口不一致**：网页多「外观」、可常驻「语音用量」，少服务器切换与客户端菜单（web/src/app/MainApp.tsx:2913、:3057、:3071）。

## 待讨论

- 每个工具按什么原则归属 A 或 B，界面如何标示。
- Tailscale、文件传输是否整体改为归属 A。
- 需要用户桌面的动作（登录窗口、拉起客户端、扫码、投屏）是否统一走 A。
