---
paths:
  - web/src/ui/servers/
  - web/src/ui/icons/ServerActionIcon.tsx
  - client/src-tauri/src/titlebar.js
  - client/src-tauri/src/localremote.rs
  - docs/local-remote-ownership.md
---

## 概要

- **归属规则**（docs/local-remote-ownership.md「已定方案」）：选中的机器（当前页面所在服务器）用工具箱操作；其他机器在服务器下拉里用行尾图标操作。
- **入口**：
  - 桌面端由标题栏 `#c` 派发可取消事件 `cosyee:servers-menu`（detail 为按钮矩形）。页面 `preventDefault` 后由 React 渲染下拉，并用 `cosyee:servers-menu-state` 回报开关状态。
  - 旧版远程页面不认这个事件，标题栏退回自己原来的菜单。远程页面的 React 是远端服务器下发的构建，可能比本机客户端旧。
  - 网页端没有标题栏时，工作台顶栏左侧显示当前机器名按钮作为入口。
  - 挂载在 `MainApp.tsx`：`toggleServers` / `serverAnchor`，懒加载 `ui/servers/ServerMenu.tsx`。和工具箱等弹层互斥，不关停靠的内置浏览器。
- **数据**（`serverMenuUtil.ts` 的 `buildRows`）：
  - 设备：同源 `tailnetDevices` + `tailnetCred`（同一个 tailnet，B 的视角够用）。
  - 已保存服务器：`window.__cosyeeServers`，由 Rust 注入。
  - 协同节点：`collabPeers`。
  - 链路：经 `reqRemote` 调 `GET /api/evolve/network`，取 A 看到的链路；`direct` 显示「直连」，`derp` / `peer-relay` 显示「中继」，`idle` 显示「空闲」。
  - 本机判定：`__cosyeePeers` 里 `me` 的 IP；网页无桥时用 `device.self`。
  - 分组：默认只列在线机器；离线的收在「离线 N 台」下；匹配不到设备的已保存服务器放「手动添加」，只能切换。
- **行尾功能**（`featsFor`）：
  - 选中行、离线行、手动添加行：没有功能图标。
  - A 行（远程页面上）：只有安卓。
  - 装了 Cosyee 的机器：远程连接、安卓、发文件。
  - 其他设备：只有远程连接。
- **各功能的实现**：
  - 远程连接：`remoteCheck`，ready 就连接；connect 返回 `guide === 'accessibility'` 时在卡片内显示辅助功能授权引导（`AccessibilityGuide`：打开系统设置 / 重试连接 / 关闭），否则关闭卡片并把 `message` 显示成 toast；缺凭据时在行下补填。
  - 安卓：C 用本机服务端代读的 `androidRemoteAvds` / `androidRemoteStart`，投屏走 `androidMirror`；A 用经桥的 `androidLocalState` / `localAndroidStart`。
  - 发文件：本机页面用 `transferSend`；远程页面用桥的 `sendFiles`，即 Tauri `local_send_files`：原生多选框，从 A 流式发出。
  - ⋯：IP / 域名 / 地址复制、改名、密钥过期、删除设备。
- **切换与管理**：切换调 `window.__cosyeeGoServer(url)`（带 cz-carry），没有时用 `location.href`。「管理服务器…」调 `__cosyeeOpenServerList`。
- **图标**：行尾四个图标是 Phosphor Regular（MIT）的 monitor / android-logo / paper-plane-tilt / dots-three，单独放在 `ServerActionIcon.tsx`，不混进 Icon.tsx 的 16 网格描边集。
- **标题栏**：已去掉「文件传输」「跨机协同」按钮。有标题栏时，工具箱隐藏这两项的「显示在顶栏」开关。
- **标题栏语音用量 `#s`**：显隐跟随 `placement.speech`，红点跟随 `toolbox-state` 的 `speechDot`。点按派发可取消的 `cosyee:speech`，页面收到就切换面板；旧页面不认时退回 `cosyee:speech-usage`，只打开面板。
- **预览**：`?dev=server-menu`（正式组件 + mock，11 个场景，`?scene=`；`guide` 场景演示辅助功能授权引导）。

## 踩坑

- **网页无桥时安卓整体置灰**：B 的 `/api/android/remote/*` 只允许本机请求，手机浏览器经 B 列不了 C 的模拟器。这偏离了「只置灰远程连接和投屏」。
- **点远程连接只打开 Windows App、不进书签，也没有提示**
  - 症状：Mac 连 Windows 时，卡片一闪就关，Windows App 停在书签列表。
  - 根因：重新构建 Cosyee.app 后 ad-hoc 签名变了，辅助功能授权失效，connect 返回「双击书签」降级提示；`RemoteCard` 原来丢掉了这个 message。
  - 修复：connect 在 `guide: 'accessibility'` 时不再当普通成功处理，`RemoteCard` 留在卡片内渲染 `AccessibilityGuide`（「打开辅助功能设置」调 `remoteAction(id, 'open-accessibility')` 同步打开系统设置 → 辅助功能，「重试连接」重新 `remoteConnect`，成功且无 guide 才关闭并 toast message）。授权失效时要在辅助功能里删掉 Cosyee 重新添加，再重启 Cosyee（见 remote-desktop.md）。
- **代读 C 的模拟器不带令牌**：C 开了 authToken 时，列表返回 error，启动返回 403。沿用投屏共享的访问方式，不放宽鉴权。
