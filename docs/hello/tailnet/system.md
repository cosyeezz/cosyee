---
paths:
  - client/src-tauri/src/tailnet/system.rs
  - server/src/tailnet/directApply.ts
  - server/src/tailnet/directApplyMac.py
  - server/src/tailnet/directApplyInstall.py
  - client/src-tauri/src/tailnet/mod.rs
  - client/src-tauri/src/tailnet/controller.rs
  - client/src-tauri/src/manage.rs
  - tailnet/scripts/build.mjs
  - tailnet/system/patch
  - tailnet/system/go.mod
  - tailnet/system/go.sum
  - tailnet/VERSION
  - .github/workflows/tailnet-upstream.yml
  - .github/workflows/tailnet.yml
---

## 概要

### macOS 直连修复助手：单独授权、安装与卸载

`server/src/tailnet/directApply.ts` 的 `applyDirectEndpoint` 只接收本轮对端实收、保端口的公网 IPv4:10240–65535。停止临时探测后调用；调用者负责双向验收后 `commit()`，否则 `rollback()`。Windows 尚无可验证的恢复路径，直接拒绝。Mac 服务安装授权不等于允许日后免密重启，故不随安装或升级自动授权。

1. 管理员须先确认系统级 LaunchDaemon 正在运行，plist 为 `system.rs` 模板（允许已有匹配端口的 `TS_DEBUG_PRETENDPOINT`）。按 `/usr/local/share/cosyee-tailscale/version` 和 `/usr/local/bin/tailscaled --version` 首行精确配对：`1.3.2` + `1.106.5`（8164e046，本次 Mac 实测该调试项直连约 5 ms，不要求品牌后缀），或 `1.3.4` + `1.106.8-cosyee1.3.4`（仍需独立验证）。不可交叉匹配。须从可信发布物取得对应守护进程 SHA-256，不能只对本机未知文件求哈希。依赖可信的 `/usr/bin/python3`（3.9+，目标机为 3.9.6）、Apple 命令行工具、默认 sudoers 包含 `/private/etc/sudoers.d`。避免并发安装、升级、手工编辑服务。

   部署前只读核对：`/bin/ls -lde / /usr /usr/local /usr/local/bin /usr/local/bin/tailscaled /usr/local/share /usr/local/share/cosyee-tailscale /usr/local/share/cosyee-tailscale/version /Library /Library/LaunchDaemons /Library/LaunchDaemons/com.tailscale.tailscaled.plist /Library/PrivilegedHelperTools /private /private/etc /private/etc/sudoers.d`。助手目录可由安装器新建。各级须 root 所有、非软链、无组写或其他人写权限、无 allow ACL；文件必须为单硬链接普通文件，plist 另须 `root:wheel 0644`。尤其留意 Homebrew 管理的 `/usr/local/bin`、`/usr/local/share`，即使二进制本身安全，父目录不合格也拒绝。不要递归改权或绕过检查。可用 `/usr/bin/python3 -ISB /可信目录/directApplyMac_test.py` 在同目录运行模拟测试，无需安装。
2. 审核并将 `directApplyInstall.py` 与 `directApplyMac.py` 放进同一个仅管理员可写的可信目录。**仅明确同意该本地账号下任何进程都可调整此服务的端口、公布公网地址并重启它时**，由管理员手动执行 `sudo /usr/bin/python3 -IS /可信目录/directApplyInstall.py install 本地短用户名 已验证的64位小写SHA256`。脚本独占创建 `/Library/PrivilegedHelperTools/com.cosyee.direct-apply`、同名 `.sha256` 和 `/private/etc/sudoers.d/cosyee-direct-apply`，仅授权固定无参数助手，不授权解释器、launchctl 或通用命令。升级后旧指纹失效，重新验明兼容性再卸装。
3. 退出优化任务后，管理员执行 `sudo /usr/bin/python3 -IS /可信目录/directApplyInstall.py uninstall` 撤权并移除助手，不撤销已提交的端点。未提交时独立进程从修改前起计时 30 秒，断管或超时恢复原字节并重载服务。若提示状态未知或存在 `/Library/LaunchDaemons/.cosyee-direct-backup`，停止重试；由管理员确认无在途进程，比较备份与当前 plist、检查服务状态及其他直连。强杀、停电或恢复失败不保证自动恢复，不盲删备份或覆盖其他修改。

### 系统服务

桌面端系统级 Tailscale 的安装/更新、卸载、启停与登录流程位于 `client/src-tauri/src/tailnet/system.rs`，通过 `TailnetManager::log` 输出中文过程与报错日志（前端由已注册的 `tailnet_log` 命令按 `from` 增量拉取）。

- **Windows 构建补丁**。`tailnet/scripts/build.mjs` 在 `tailnet/system` 执行 `go run ./patch`，为 Windows `tailscaled` 和 `tailscale` 生成编译用的 Go overlay。`patch/main.go` 用 AST 将上游 `net/netns` 的 `controlC` 声明改名为 `controlCUpstream`，由 `templates/zz_cosyee_bypass_windows.go.tmpl` 包装。启用绕行且选到物理网卡时，非本机 `udp4` 和私网 IPv4 TCP 绑定物理网卡。`templates/zz_cosyee_physical_windows.go.tmpl` 为 UPnP、NAT-PMP、PCP 优先选物理网关。上游签名不匹配会中止构建并阻断发版。1.3.1 起，`magicsock.determineEndpoints` 里的 `netmon.LocalAddresses()` 改调 `CosyeeLocalAddresses`：启用绕行时，不通告第三方 TUN（`cosyeeIsTunnelIface` 或 `IfTypeTunnel`）和无 IPv4 默认网关的 vEthernet/Hyper-V 网卡地址（WSL 等）。带网关的 vEthernet（外部交换机）和选中的物理自身 IP 一律保留。非 Windows 走 `zz_cosyee_endpoints_other.go.tmpl`，保持上游行为。
- **上游升级**。`.github/workflows/tailnet-upstream.yml` 每周一检查 `tailscale.com@latest`，也可手动触发。依赖变化后，Windows 补丁检查、测试、构建产物校验和 macOS 通用构建校验均通过，才递增 `tailnet/VERSION` 的 patch 位、推送 `main`，并带 `expected_sha` 触发 `tailnet.yml`。流程失败会开 Issue。
- **Windows 原子化升级与回滚**。`windows_install_script` 把旧目标改名为 `.old`，占用时退避到 `.old.<n>`。新服务启动后才写 `version.txt`。失败时移除本次写入的目标文件，恢复备份并尝试启动原服务。`needs_upgrade` 在有更新版本，或检测到 Windows 的 `tailscaled.exe`、`tailscale.exe` 中任一可读版本与 `version.txt` 不一致时，标记为待升级。
- **自动升级**。GUI 与 daemon 启动时及每 6 小时调用 `start_auto_upgrade_checks`，状态查询发现 `update_available` 也会触发。两边共用 `system.lock`，持锁复查后写 `COSYEE_HOME\tailnet\auto-upgrade.json`（`{version, at, result}`）。授权进程已启动后，无论拒绝 UAC、安装失败还是成功，同一版本都不再自动弹窗。下载或校验这类授权前失败，6 小时后可重试，出现更高版本立即重试。手动升级不受限制，7879 的 `POST /tailnet/upgrade` 只允许回环访问。daemon 控制器在 `Running` 时每 5 秒轮询一次，其他状态每 1 秒。
- **Windows 绕开代理 TUN 开关**。`%ProgramData%\Cosyee\tailscale\bypass-tun` 写入 `0` 即关闭，支持该补丁的组件（1.3.0 起）文件缺省或删除即开启。服务端按运行版本判断支持情况，自愈只用 `debug rebind`，失败不重启服务。`tailscaled` 缓存开关 5 秒。安装和提权修复脚本为该配置目录授予 `BUILTIN\Users` 修改权限。7879 的 `POST /manage/v1/tailnet/bypass-tun` 由 `manage.rs` 分派到 `node_bypass_tun`，切换后调用安装目录内的 `tailscale.exe debug rebind`，失败时无提权重启服务并等待就绪。
- **提权脚本分步进度（`run_elevated` / `extract_progress_lines`）**：
  - `run_elevated(script, work, on_progress)` 复用非阻塞 `run_capture_polling`，在等待提权进程期间每约 300ms 读取 `work/progress.txt` 新增完整行并转发给回调（接入 `mgr.log`），进程结束或超时后再以 `flush = true` 收尾读一次。
  - `extract_progress_lines(bytes, offset, flush)` 为跨平台纯函数：按字节偏移增量消费，`flush = false` 时只取到最后一个 `\n` 避免半行截断，`flush = true` 时吐出无换行尾行；每行自动去除 UTF-8 BOM（`\u{feff}`）并过滤空行。
  - Windows 脚本（`windows_install_script` / `windows_start_service_script` / `windows_uninstall_script`）定义 `Step` 函数用 `Add-Content -Encoding utf8` 写进度，并在 `catch` 中追加失败原因；macOS 脚本（`macos_install_script` / `macos_start_service_script` / `macos_uninstall_script`）定义 `step` 函数用 `printf '%s\n' >> "$PROGRESS"` 写进度，并通过 `trap EXIT` 记录非零退出码。
- **安装/更新、启动与登录过程日志**：
  - `install_or_upgrade_blocking` 委托内部函数 `install_or_upgrade_inner`，出口统一记录「安装/更新失败：{e}」（避免重复打印）；开头记录开始安装/更新及当前版本，清单校验通过后记录「当前版本 → 目标版本」，`wait_daemon_status` 前后记录等待就绪与超时提示。
  - Windows 安装/更新日志也写入 `tailnet/install.log`，超出 200 KiB 时按行截去较旧内容。桌面端以 Tauri 应用数据目录为基准，独立守护进程使用 `COSYEE_HOME` 对应的数据目录。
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

- 上游升级在推送前确认 `main` 仍是验证时的基线，再用 `expected_sha` 约束发版所用的提交，避免并发更新让发版取到未经此轮校验的提交（`96f038fa`）。
- 升级先改名备份是为了保留旧组件，并在系统仍持有旧二进制句柄时腾出原文件名。将 `version.txt` 延后到服务启动后写入，让升级状态可以通过可读的二进制版本交叉核对（`92900ab8`）。
- 系统级安装/更新、卸载、启动与登录全流程接入 `TailnetManager::log` 与提权脚本 `progress.txt` 增量转发，同时补齐 Windows 占用进程清理与 `Copy-WithRetry` 重试机制，让用户通过 `tailnet_log` 实时看到每一步进度和失败根因。
