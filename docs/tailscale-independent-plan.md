# Tailscale 独立运行 + 守护进程托管 + 关闭弹窗实施方案

> 调研依据：委派调研（守护进程、Tailscale 启停登录、窗口关闭、服务端启动）的 file:line 结果，已逐条核对关键位置。
> 已拍板（用户）：关闭弹窗提供「关闭 Tailscale」「保持运行」两个按钮，默认「保持运行」，带「记住选择」；关闭客户端后守护进程保留，弹窗只管 Tailscale。
> 我决定的其余项见「设计决定」。

## 目标

1. 宿主机客户端没开，远程仍能连上本机（守护进程 7879 与服务端 7878 都不依赖客户端窗口）。
2. Tailscale 由客户端控制启停和登录，但进程独立运行，客户端退出不带走它（除非用户选「关闭 Tailscale」）。
3. Tailscale 启动后 10 秒仍未 Running，卡片和远程页面都给出登录链接。
4. 关闭主窗口时弹窗让用户选择是否关闭 Tailscale，可记住选择。

## 非目标（本期不做）

- Linux 开机自启守护进程。现在 Linux 没有自启机制（[daemon.rs:723-727](F:/Cosyee/client/src-tauri/src/daemon.rs:723)），系统级 Tailscale 在 Linux 也不支持（[system.rs:80-84](F:/Cosyee/client/src-tauri/src/tailnet/system.rs:80)）。留作后续。
- auth key 无人值守登录。本期只做「10 秒后取登录链接，由用户打开」。

## 现状（已核实）

- 守护进程是同一个客户端可执行文件加 `--daemon`，监听 7879，不随客户端退出而结束（[daemon.rs:581-609](F:/Cosyee/client/src-tauri/src/daemon.rs:581)）。
- 守护进程只在客户端启动时拉起（[daemon.rs:629-646](F:/Cosyee/client/src-tauri/src/daemon.rs:629)）。开机自启只有 Windows 的 HKCU Run 键（[daemon.rs:658-674](F:/Cosyee/client/src-tauri/src/daemon.rs:658)）和 macOS 的 LaunchAgent（[daemon.rs:676-721](F:/Cosyee/client/src-tauri/src/daemon.rs:676)）。
- 服务端 7878 由客户端拉起，作为独立进程运行（[local.rs:502-551](F:/Cosyee/client/src-tauri/src/local.rs:502)）。远端可通过守护进程的 Start 路由拉起它（[manage.rs:536-537](F:/Cosyee/client/src-tauri/src/manage.rs:536)）。
- Tailscale 有两种形态：系统级 `tailscaled` 服务，以及内置 tsnet 组件（[system.rs:1-10](F:/Cosyee/client/src-tauri/src/tailnet/system.rs:1)）。Windows 服务已配置为自动启动，并授权已登录用户启停（[system.rs:448-460](F:/Cosyee/client/src-tauri/src/tailnet/system.rs:448)）。
- 启动时只做一次无提权尝试拉起服务（[system.rs:957-995](F:/Cosyee/client/src-tauri/src/tailnet/system.rs:957)）。
- 登录等待上限是 45 秒（[system.rs:1228](F:/Cosyee/client/src-tauri/src/tailnet/system.rs:1228)），不是 10 秒。卡片在「连接中」时不渲染任何按钮（[index.html:4617-4635](F:/Cosyee/client/ui/index.html:4617)）。
- 主窗口关闭只做浏览器窗口清理（[lib.rs:361-370](F:/Cosyee/client/src-tauri/src/lib.rs:361)），没有关闭确认，也没有拦截 `CloseRequested`。

## 设计决定（我定的）

**D1 控制器归属：单一所有者。** Tailscale 的启停、登录、10 秒计时由一个控制器模块负责。守护进程在跑时，控制器在守护进程内，GUI 只通过 7879 访问它。守护进程没跑时，控制器在 GUI 进程内。两边不同时运行控制器，避免重复执行 `tailscale login`。

**D2 10 秒规则：计时从「发起启动」开始。** 发起启动或守护进程发现 Tailscale 非 Running 后开始计时。Running 则取消计时。10 秒后仍非 Running（无论是 Starting 还是 NeedsLogin），就执行 `tailscale login` 取 AuthURL，并同时在卡片和远程页面显示链接。卡片文字仍显示真实状态（例如「正在连接，已超过 10 秒」），不再无限停在「正在连接…」。

**D3 关闭策略。** 「关闭 Tailscale」在系统级模式下执行 `sc stop Tailscale`（Windows 已授权，不需要提权）或 `launchctl` 等价命令；内置组件模式下停止组件进程。弹窗的「关闭 Tailscale」按钮需提示「关闭后，其他设备将无法访问本机」。「保持运行」时不做任何 Tailscale 操作。

**D4 「记住选择」的存放与改法。** 选择存在客户端本地配置里。设置页提供「关闭时询问 / 总是保持 / 总是关闭」，可以重置为每次询问。

**D5 守护进程拉起服务端。** 守护进程启动时，若远程管理已开且服务端 7878 未运行，就自动拉起服务端。这样远端通过 7879 能直接用上，不需要客户端。

**D6 守护进程保留。** 关闭客户端时不发送守护进程退出指令。沿用现有的 detached 行为，并增加测试确认。

## 阶段与文件

**P1 控制器与 10 秒规则（Rust）**
- 新增 `client/src-tauri/src/tailnet/controller.rs`：状态机（Stopped / Starting / Running / NeedsLogin）、10 秒计时、登录链接获取。计时与状态判断写成纯函数，便于单测。
- 复用 `system.rs` 的 `daemon_status`、`start_login`、`try_start_service_unprivileged`。
- 测试：状态迁移、10 秒边界（9.9 秒与 10 秒）、Running 取消计时、单一所有者规则。位置是 `controller.rs` 内的 `#[cfg(test)] mod tests`。

**P2 守护进程托管（Rust）**
- `daemon.rs`：守护进程启动时加载控制器；GUI 连接守护进程时通过新增的 manage 路由读取控制器状态。
- `daemon.rs`：守护进程启动后，若远程管理已开且 7878 未运行，调用服务端拉起逻辑。
- `manage.rs`：新增 Tailscale 状态与启停 / 登录路由（如果已有则复用）。
- 测试：守护进程与 GUI 只能有一个控制器；服务端拉起在 7878 已占用时跳过。

**P3 关闭弹窗与停止（Rust + 前端）**
- `lib.rs:361` 附近：为主窗口注册 `CloseRequested`，按 D4 的设置决定是否阻止关闭并显示弹窗。
- `titlebar.js:520-534`：标题栏关闭按钮走同一个 `CloseRequested` 流程，不另开分支。
- `client/ui/index.html`：新增关闭弹窗，两个按钮加「记住选择」，默认高亮「保持运行」。选择「关闭 Tailscale」时调用 P1 的停止函数。
- 设置页新增「关闭时询问 / 总是保持 / 总是关闭」。

**P4 卡片与远程页面显示登录链接**
- `client/ui/index.html:4617-4648`：「连接中」状态在超过 10 秒后显示登录链接和「打开登录」按钮（`ts-auth` 框复用）。
- `web/src/ui/tailnet/TailnetPanel.tsx`：远程页面同样显示链接。这一项由 `/api/tailnet` 系列接口提供数据，需要 P2 的路由支持。

**P5 验证**
- Rust：`cargo test`（在 `client/src-tauri` 下）。
- TS：根目录 `npm test`（vitest，覆盖 `TailnetPanel.test.tsx` 与新增弹窗测试）。
- 实机（Windows，需要用户配合）：见下方验收。

## 验收标准

1. 客户端未启动、Tailscale 已停止：开机后守护进程和 Tailscale 自动运行（Windows 实机）。另一台设备能通过 7879 连上本机。
2. 关闭主窗口弹出对话框。选「保持运行」：关窗后 `sc query Tailscale` 仍为 RUNNING，守护进程 7879 可连。选「关闭 Tailscale」：Tailscale 变为 STOPPED，守护进程仍在运行。
3. 勾选「记住选择」后再次关闭不弹窗。设置页可以改回「每次询问」。
4. 启动 Tailscale 后 10 秒仍非 Running：卡片和远程页面都出现登录链接。登录完成（Running）后链接消失。
5. `cargo test` 与 `npm test` 通过。

## 风险

- 关闭 Tailscale 后远程断开，用户可能误选。弹窗按钮文案和默认值要明确。
- `sc stop` 在部分机器上可能需要提权。计划里 Windows 已有 SDDL 授权，若实机失败，回退到 UAC 提权并告知用户。
- macOS 的 `launchctl` 停止命令尚未在本机验证，需要实机确认。
- 守护进程与 GUI 两侧的控制器切换可能有竞态。单一所有者规则用于避免它，但切换边界需要测试覆盖。

## 待你审批

确认方案后，我按 P1 → P2 → P3 → P4 → P5 顺序实施。P1 和 P2 是底座，P3 与 P4 可以在 P2 之后并行（分别委派 implement）。审批通过后我再开工。
