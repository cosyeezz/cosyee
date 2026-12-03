---
paths:
  - client/src-tauri/src/tailnet/system.rs
  - client/src-tauri/src/tailnet/mod.rs
  - client/src-tauri/src/tailnet/controller.rs
---

## 概要

桌面端系统级 Tailscale 的安装/更新、卸载、启停与登录流程位于 `client/src-tauri/src/tailnet/system.rs`，通过 `TailnetManager::log` 输出中文过程与报错日志（前端由已注册的 `tailnet_log` 命令按 `from` 增量拉取）。

- **提权脚本分步进度（`run_elevated` / `extract_progress_lines`）**：
  - `run_elevated(script, work, on_progress)` 复用非阻塞 `run_capture_polling`，在等待提权进程期间每约 300ms 读取 `work/progress.txt` 新增完整行并转发给回调（接入 `mgr.log`），进程结束或超时后再以 `flush = true` 收尾读一次。
  - `extract_progress_lines(bytes, offset, flush)` 为跨平台纯函数：按字节偏移增量消费，`flush = false` 时只取到最后一个 `\n` 避免半行截断，`flush = true` 时吐出无换行尾行；每行自动去除 UTF-8 BOM（`\u{feff}`）并过滤空行。
  - Windows 脚本（`windows_install_script` / `windows_start_service_script` / `windows_uninstall_script`）定义 `Step` 函数用 `Add-Content -Encoding utf8` 写进度，并在 `catch` 中追加失败原因；macOS 脚本（`macos_install_script` / `macos_start_service_script` / `macos_uninstall_script`）定义 `step` 函数用 `printf '%s\n' >> "$PROGRESS"` 写进度，并通过 `trap EXIT` 记录非零退出码。
- **安装/更新、启动与登录过程日志**：
  - `install_or_upgrade_blocking` 委托内部函数 `install_or_upgrade_inner`，出口统一记录「安装/更新失败：{e}」（避免重复打印）；开头记录开始安装/更新及当前版本，清单校验通过后记录「当前版本 → 目标版本」，`wait_daemon_status` 前后记录等待就绪与超时提示。
  - `ensure_running_blocking`（委托 `ensure_running_inner`）、`controller::start`、`tailnet_unified_start` 覆盖本地启停、需要管理员权限提权、通过守护进程 7879 启动、等待服务就绪/连接及所有失败原因。
  - `login_and_open` 覆盖登录前自动拉起服务、获取登录链接、已登录免认证、打开系统浏览器成功或失败及全部错误路径。
- **Windows 文件占用清理与重试**：
  - 安装与卸载提权前先调用 `kill_active_login_if_any()` 终止本应用活跃的 `tailscale login` 子进程。
  - Windows 安装/卸载脚本定义 `$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()`，在 `Stop-Service` 之后、文件复制/删除之前执行 `Stop-DirProcesses`（结束所有 `ExecutablePath` 以 `$dirPrefix` 开头的进程并写 progress）。
  - Windows 安装脚本通过 `Copy-WithRetry` 复制每个程序文件：失败最多重试 5 次、间隔 1 秒、每次重试前再次调用 `Stop-DirProcesses` 并写 progress；最终失败时调用 `Get-DirProcessNames` 在报错里附上仍占用的进程名与 PID。
  - macOS 使用 `install -m 0755 ... .new && mv -f` 原子替换 inode，不会因运行中进程报错，且 `/usr/local/bin` 含其他系统程序，不按目录批量 kill。

## 踩坑

- **Windows 升级时 `Copy-Item` 报 `tailscale.exe` 被占用**：仅 `Stop-Service` 只能停 `tailscaled.exe`，本应用活跃的 `ActiveLogin` 子进程或后台 CLI 查询可能仍持有目录内 `tailscale.exe` 句柄 → 提权前 `kill_active_login_if_any()`，脚本在 `Stop-Service` 后执行 `Stop-DirProcesses`，且 `Copy-WithRetry` 最多重试 5 次（每次间隔 1 秒并再次清进程），仍失败则列出占用进程名。
- **PowerShell 5.1 写 UTF-8 带 BOM 及轮询半行截断**：`Add-Content -Encoding utf8` 会写入 BOM，且每 300ms 轮询可能读到未写完的行 → `extract_progress_lines` 按 `\n` 边界推进字节偏移、去 `\u{feff}`，进程退出后再 `flush = true` 收尾。
- **目录前缀误杀兄弟目录**：匹配进程 `ExecutablePath` 或服务 `PathName` 若直接用 `$dir` 前缀会误匹配 `tailscale-evil` 等目录 → 统一拼末尾反斜杠 `$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()`。

## 关键变更

- 系统级安装/更新、卸载、启动与登录全流程接入 `TailnetManager::log` 与提权脚本 `progress.txt` 增量转发，同时补齐 Windows 占用进程清理与 `Copy-WithRetry` 重试机制，让用户通过 `tailnet_log` 实时看到每一步进度和失败根因。
