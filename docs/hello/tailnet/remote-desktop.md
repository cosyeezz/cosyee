---
paths:
  - server/src/tailnet/remote.ts
  - server/src/tailnet/remote.test.ts
  - shared/src/remote.ts
  - web/src/ui/tailnet/TailnetPanel.tsx
  - web/src/ui/tailnet/AccessibilityGuide.tsx
  - web/src/core/api.ts
  - server/src/http.ts
  - client/src-tauri/src/localremote.rs
  - client/src-tauri/src/titlebar.js
---

## 概要

工具箱 Tailscale 面板设备行「⋯」菜单里的「远程连接」入口，另有服务器下拉行尾的快捷图标（凭据齐了直接连，缺东西转到面板卡片，见 server-menu.md）。它只负责拉起系统客户端或官方客户端，远程桌面画面不由 Cosyee 自己绘制。

- **服务端**：`server/src/tailnet/remote.ts` 中的 `RemoteDesktop`，通过 `TailnetNodes.findById(nodeId)` 找到节点。
  - 路由：`http.ts` 的 `remoteRoutes` 处理 `/api/remote/:nodeId/(check|credential|connect|action|rdp)`。`action` 里 `install-client / update-client / setup-ssh-key / install-host` 走后台任务，`open-accessibility` 同步执行（只 Mac 可用），直接返回结果。
  - 类型定义在 `shared/src/remote.ts`（`RemoteCheck`、`RemoteResult.guide` 等）。
- **连接方式**：`pickMethod(本机 OS, 目标 OS)` 决定。

  | 方向 | 方式 | 拉起与凭据 |
  | --- | --- | --- |
  | Win→Win | rdp | `mstsc.exe /v:host:3389`，凭据为 `TERMSRV/<ip>` 通用凭据 |
  | Mac→Win | rdp | 保存凭据时用 `Windows App --script bookmark write` 写入书签「<名> (Cosyee)」（含密码）；连接时 `open -a "Windows App"` 后用 osascript JXA（`WINDOWS_APP_JXA`）经 System Events 按下书签；书签不在界面上且没有远程会话窗口时，先从应用菜单退出 Windows App 再打开一次。没有辅助功能权限时 connect 返回 `guide: 'accessibility'`，前端显示授权引导卡片（「打开辅助功能设置」调 `open-accessibility` 动作同步打开系统设置 → 辅助功能，「重试连接」重新 connect，「关闭」收起），不自动关闭；找不到书签时提示用户双击书签；没有书签时退回打开 .rdp |
  | Win→Mac | rustdesk | `rustdesk.exe --connect ip:21118 --password`，密码存在凭据管理器 `Cosyee/RustDesk/<nodeId>` |
  | Mac→Mac | vnc | `open vnc://`，密码由钥匙串记住 |
  | →Linux | ssh | 发起端是 Windows / macOS 时生成 .cmd 或 .command 脚本，在终端里打开；发起端是 Linux 时不自动开终端，返回要手动执行的 ssh 命令（`openTerminal`）。可一键生成 ed25519 密钥并推送到 authorized_keys |
- **凭据规则**：「没有就弹窗写入，有就直接用」。
  - `check` 返回 `ready` 时，前端 `startRemote` 直接调用 connect；否则展开 `cz-tn-cred` 卡片。卡片列出缺失项、安装或更新按钮、对方机器上要执行的命令，以及账号密码表单。
  - 保存凭据后会重新 check，`ready` 为真就自动连接。
- **凭据存放**：
  - Windows 凭据通过 PowerShell P/Invoke 调用 `CredWriteW`/`CredReadW`/`CredDeleteW`（函数 `winCred`）。
  - 密码只经 stdin 传入，op、target、user 经环境变量传入。
  - `~/.cosyee/remote-desktop.json` 只记录设备、账号和书签 ID，不存密码。
- **权限边界**：
  - `check` 和 `.rdp` 下载对远程页面开放，用于手机复制地址、下载 .rdp。
  - credential、connect、action 只允许本机调用（`fromLocal`），否则返回 403。
  - 桌面客户端切换到远程服务器页面后，远程连接（`check / credential / connect / action`）以及安卓模拟器面板的本机投屏与本机 scrcpy 安装/日志（`/api/android/state`、`/api/android/remote`、`/api/android/remote/mirror`、`DELETE /api/android/remote/mirror/:id`、`/api/components/android/parts/scrcpy/install`、`/api/components/android/log?from=<数字>`），以及服务器下拉用到的 `GET /api/evolve/network`、`GET /api/transfer/targets`、`GET /api/android/remote/avds?machine=`、`POST /api/android/remote/start`、`POST /api/android/avd/<name>/start`，经 `titlebar.js` 注入的 `window.__cosyeeLocalRemote` 调 Tauri 命令 `local_remote`（`client/src-tauri/src/localremote.rs`）转发到本机 `127.0.0.1:7878`（不带 Origin）；命令内部按标题栏服务器列表（`set_servers`）校验调用页面 origin，并对路径、方法和 64KB 请求体做白名单限制。
  - 发文件不走 `local_remote`（64KB JSON 体装不下文件）：桥上的 `sendFiles(target, peer)` 调 Tauri 命令 `local_send_files`，同样校验 origin，在本机弹原生多选框，逐个流式 POST 本机 `/api/transfer/send`，从本机经 Taildrop 发出。
  - 被控端开启远程桌面或屏幕共享只在本机行显示 `hostStatus`；对方机器只显示指引命令，不提供远程开启。
- **安装与更新（`startAction`）**：同一时间只允许一个后台任务，进度通过下一次 check 的 `job` 字段带回，前端每 2 秒轮询。
  - Windows 上的 RustDesk 从 GitHub 下载 MSI 安装。安装前用 GitHub digest 校验 sha256，并要求 Authenticode 状态为 Valid、签发对象 CN=Purslane；校验通过后用 UAC 提权执行 `msiexec /qn`。
  - Mac 上的 Windows App 用官方 .pkg 安装，下载后校验 sha256，并检查 `pkgutil --check-signature` 团队 ID 为 UBF8T346G9。App Store 安装的版本只检测，不更新。
  - Mac 上的 RustDesk 从 GitHub 下载 dmg，安装前 `spctl` 必须判定为 Notarized Developer ID。

## 踩坑

- **Windows 打开 .rdp 每次弹安全警告**
  - 症状：mstsc 打开 Cosyee 生成的 .rdp 时，弹出「Opening Remote Desktop Connection… I understand and allow RDP files to open」。
  - 根因：未签名的 .rdp 一律弹此警告；勾选放行会对所有 .rdp 生效。
  - 修复：Windows 改用 `mstsc /v:host:3389` 直接连接，同样会读取 `TERMSRV/<host>` 凭据。.rdp 文件只用于 Mac 端和下载。
- **Win→Win 存了凭据仍弹密码框**
  - 本机开了 Credential Guard、对方要求 `fPromptForPassword=1`、对方账户只用 Windows Hello 时，系统仍会提示输入密码。
  - check 的 notes 里会写明这些情况。
- **winget 找不到 RustDesk**
  - 症状：安装时报「winget 安装失败（退出码 2316632084）：No package found」。
  - 根因：`RustDesk.RustDesk` 已不在 winget 源里，winget-pkgs 仓库中的 manifests/r/RustDesk 也已删除。
  - 修复：改为从官方发布页下载 MSI，校验后安装。
- **Mac 上用 .rdp 打开不会用书签密码**
  - 症状：`open -a "Windows App" x.rdp` 之后，被控端只出现 TCP 建连和 RDP-Tcp#0，没有 140/4625 认证事件，客户端停在一个弹窗上。
  - 根因：.rdp 和书签互不关联；`--script` 只有 bookmark 的 write/delete/list/export，没有按书签连接的命令。注册的 URL scheme 只有 `ms-rd` 和 `rdp`。
  - `rdp://full%20address=s%3A<ip>%3A3389&username=s%3A<user>` 同样会弹密码框，不复用书签密码。
  - 修复：用辅助功能按下书签直接连接，见下一条。`bookmark list` 每行一条，格式为 `"友好名", UUID`。
- **Mac 上按书签直接连接**
  - 书签网格在主窗口 `splitterGroups[0].groups[0].scrollAreas[0].lists[0].lists[0]`，每格子元素的 AXDescription 是书签友好名，对它执行 AXPress 就会发起连接，并使用书签里存的密码。侧栏 `scrollAreas[0].tables[0]` 第 2 行是「设备」页（Windows App 11.4 实测）。
  - 权限：服务端是 `Cosyee --daemon` 的子进程，辅助功能要授给 Cosyee.app。Cosyee 是 ad-hoc 签名，换版本后旧的授权条目可能失效，需要删掉重新添加，并重启 Cosyee。没有权限时 System Events 报 -1719 或「不允许辅助访问」，`connectMacBookmark` 返回 `{ ok: true, message: '已打开 Windows App，可以先双击…', guide: 'accessibility' }`；前端据此显示授权引导卡片，可用 `open-accessibility` 动作打开系统设置、用「重试连接」重新 connect，不再当成普通成功静默关卡片。
  - 只拨辅助功能开关不管用：重新构建后旧的授权条目指向的签名已变，必须在列表里选中 Cosyee 点「−」删掉，再「+」添加 `/Applications/Cosyee.app`，然后重启 Cosyee。
  - `--script bookmark write` 写入的书签不会出现在已运行的 Windows App 界面里，重启应用后才显示。
  - 首次连接会弹证书确认（自签名证书），在「显示证书」里勾选始终信任后不再询问；bookmark 参数里没有能跳过证书确认的选项。
- **截图看不到安全对话框**
  - CopyFromScreen 截不到 mstsc 的安全提示，PrintWindow 可以截到。
  - CredentialUIBroker 弹出的凭据框用 PrintWindow 和 UIA 都读不到。

## 关键变更

- 所有逻辑都放在 Node 服务端，Tauri 不改核心业务：服务端运行在用户会话里（Mac 上是 LaunchAgent），可以直接拉起 GUI 客户端。
- 桌面客户端切换服务器后远程连接仍走本机 7878（`local_remote` 桥）：远程桌面客户端必须在用户面前的电脑上拉起，并读写本机系统凭据库，而不是在远端服务器上执行。
- 带密码直连（Windows App bookmark、RustDesk `--password`）会让密码短暂出现在本机进程参数里。所有调用都用 execFile，不经过 shell、不写日志，风险说明写在 `PASSWORD_ARG_NOTE`。RustDesk 的 `--password` 是未写入文档的能力，新版本可能变化。
