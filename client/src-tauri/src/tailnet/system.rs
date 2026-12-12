// 宿主机系统级 tailscaled（替代官方桌面客户端）：一次提权完成安装 / 升级 / 卸载，检测官方客户端，
// 安装后接管本机唯一节点（不再启动 tsnet 组件）。
//
// 平台布局（与 server/src/tailnet/cli.ts builtinTailscalePath 一致）：
//   Windows  %ProgramFiles%\Cosyee\tailscale\{tailscaled.exe, tailscale.exe, wintun.dll, version.txt}
//            服务名写死为 Tailscale（开源 tailscaled 的约定），默认 UDP 41641，状态在 %ProgramData%\Tailscale
//   macOS    /usr/local/bin/tailscaled（带 CLI），软链 /usr/local/bin/tailscale；
//            launchd com.tailscale.tailscaled（自写 plist，带 --port 41641），状态在 /Library/Tailscale
// 纯逻辑（脚本拼接、输出解析、冲突判定）不按平台条件编译，便于在任一平台单测；
// 因此另一平台那一半在本平台编译时用不到，统一放行 dead_code。
#![allow(dead_code)]
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;

pub const UDP_PORT: u16 = 41641;
pub const FIREWALL_RULE: &str = "Cosyee Tailscale UDP 41641";
/// 对端中继（peer relay）固定端口；开不开中继由用户在工具箱里决定，防火墙在安装时一并放行
pub const RELAY_PORT: u16 = 41642;
pub const FIREWALL_RULE_RELAY: &str = "Cosyee Tailscale Relay UDP 41642";
pub const LAUNCHD_LABEL: &str = "com.tailscale.tailscaled";
pub const LAUNCHD_PLIST: &str = "/Library/LaunchDaemons/com.tailscale.tailscaled.plist";
pub const MAC_BIN_DIR: &str = "/usr/local/bin";
pub const MAC_VERSION_FILE: &str = "/usr/local/share/cosyee-tailscale/version";
pub const MAC_STATE_DIR: &str = "/Library/Tailscale";
pub const WIN_SERVICE: &str = "Tailscale";
/// Windows 服务 SDDL 追加项：允许已认证用户（AU）启动（RP）、停止（WP）、查询状态（LC）、读取控制（RC）。
pub const WIN_SERVICE_USER_ACE: &str = "(A;;RPWPLCRC;;;AU)";

/// 系统组件的落盘布局。
#[derive(Debug, Clone)]
pub struct Layout {
    pub dir: PathBuf,
    pub daemon: PathBuf,
    pub cli: PathBuf,
    pub version_file: PathBuf,
}

pub fn windows_layout(program_files: &Path) -> Layout {
    // 显式用反斜杠拼接，脚本内容与宿主平台无关（单测在 macOS 上也能比对）
    let base = program_files.to_string_lossy();
    let dir = format!("{}\\Cosyee\\tailscale", base.trim_end_matches(['\\', '/']));
    let f = |name: &str| PathBuf::from(format!("{dir}\\{name}"));
    Layout {
        daemon: f("tailscaled.exe"),
        cli: f("tailscale.exe"),
        version_file: f("version.txt"),
        dir: PathBuf::from(dir),
    }
}

pub fn macos_layout() -> Layout {
    let dir = PathBuf::from(MAC_BIN_DIR);
    Layout {
        daemon: dir.join("tailscaled"),
        cli: dir.join("tailscale"),
        version_file: PathBuf::from(MAC_VERSION_FILE),
        dir,
    }
}

/// 当前平台的布局；不支持的平台返回 None。
pub fn layout() -> Option<Layout> {
    #[cfg(windows)]
    {
        let pf = std::env::var_os("ProgramFiles")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
        Some(windows_layout(&pf))
    }
    #[cfg(target_os = "macos")]
    {
        Some(macos_layout())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        None
    }
}

/// 某平台需要从 manifest 下载的资产：(manifest 键, 安装后的文件名)。
pub fn asset_plan(platform_key: &str) -> Option<Vec<(&'static str, &'static str)>> {
    match platform_key {
        "windows-x64" => Some(vec![
            ("system-windows-x64", "tailscaled.exe"),
            ("system-cli-windows-x64", "tailscale.exe"),
            ("system-wintun-windows-x64", "wintun.dll"),
        ]),
        "macos-universal" => Some(vec![("system-macos-universal", "tailscaled")]),
        _ => None,
    }
}

/// 已安装的系统组件版本（读版本文件，且守护程序和命令行都存在）。
pub fn installed_version(l: &Layout) -> Option<String> {
    if !l.daemon.exists() || !l.cli.exists() {
        return None;
    }
    let v = std::fs::read_to_string(&l.version_file).ok()?;
    let v = v.trim().to_string();
    (!v.is_empty()).then_some(v)
}

/// 从 `tailscaled --version` / `tailscale --version` 输出中提取 cosyee 版本号
/// （例如 `long version: 1.106.1-cosyee1.2.1` → `1.2.1`）。
fn parse_cosyee_version(output: &str) -> Option<String> {
    let extract = |line: &str| -> Option<String> {
        let lower = line.to_ascii_lowercase();
        let idx = lower.find("-cosyee")?;
        let rest = &line[idx + "-cosyee".len()..];
        let rest = rest.trim_start_matches(['-', 'v', 'V']);
        let ver: String = rest
            .chars()
            .take_while(|c| !c.is_whitespace() && !matches!(c, '+' | '(' | ')' | ',' | ';'))
            .collect();
        if ver.bytes().next().is_some_and(|b| b.is_ascii_digit()) {
            Some(ver)
        } else {
            None
        }
    };
    output
        .lines()
        .find(|l| l.to_ascii_lowercase().contains("long version"))
        .and_then(extract)
        .or_else(|| output.lines().find_map(extract))
}

/// 有新版或已安装的任一二进制版本与 version.txt 不一致时需要升级。
fn upgrade_needed(
    installed: Option<&str>,
    latest: Option<&str>,
    daemon_cosyee_ver: Option<&str>,
    cli_cosyee_ver: Option<&str>,
) -> bool {
    let Some(cur) = installed else {
        return false;
    };
    manifest_update_available(cur, latest)
        || [daemon_cosyee_ver, cli_cosyee_ver].into_iter().flatten().any(|v| v != cur)
}

fn manifest_update_available(current: &str, latest: Option<&str>) -> bool {
    latest.is_some_and(|latest| manifest::is_newer_version(latest, current))
}

fn binary_cosyee_version(bin: &Path) -> Option<String> {
    if !bin.exists() {
        return None;
    }
    let out = run_capture(Command::new(bin).arg("--version"), Duration::from_secs(2))?;
    if !out.status.success() {
        return None;
    }
    parse_cosyee_version(&String::from_utf8_lossy(&out.stdout))
}

/// 判断已安装的系统级组件是否需要升级：有更新版本，或检测到本地二进制与 version.txt 版本不一致。
pub fn needs_upgrade(l: &Layout, installed: Option<&str>, latest: Option<&str>) -> bool {
    let mut versions = (None, None);
    if cfg!(windows) && installed.is_some_and(|cur| !manifest_update_available(cur, latest)) {
        versions = (binary_cosyee_version(&l.daemon), binary_cosyee_version(&l.cli));
    }
    upgrade_needed(installed, latest, versions.0.as_deref(), versions.1.as_deref())
}

/// 优先使用本机布局里的 CLI，不存在时回退到 find_cli()。
pub fn resolve_cli(l: &Layout) -> Option<PathBuf> {
    if l.cli.exists() {
        Some(l.cli.clone())
    } else {
        find_cli()
    }
}

// ───────────────────── 官方客户端检测 ─────────────────────

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct OfficialClient {
    /// app / service / homebrew / manual
    pub kind: String,
    pub label: String,
    pub running: bool,
    /// 停掉它的做法（中文）
    pub advice: String,
}

/// 解析 `sc qc Tailscale` 输出里的 BINARY_PATH_NAME（字段名不随系统语言变化）。
pub fn parse_sc_binary_path(text: &str) -> Option<String> {
    text.lines().find_map(|l| {
        let t = l.trim();
        let rest = t.strip_prefix("BINARY_PATH_NAME")?;
        let v = rest.trim_start().strip_prefix(':')?.trim();
        (!v.is_empty()).then(|| v.to_string())
    })
}

/// `sc query` 输出里 STATE 是否为 RUNNING。
pub fn parse_sc_running(text: &str) -> bool {
    text.lines().any(|l| {
        let t = l.trim();
        t.starts_with("STATE") && t.contains("RUNNING")
    })
}

/// 服务程序路径是否在我们的安装目录下（大小写不敏感，容忍引号）。
pub fn service_path_is_ours(bin_path: &str, our_dir: &Path) -> bool {
    let p = bin_path.trim().trim_matches('"').to_ascii_lowercase().replace('/', "\\");
    let d = our_dir.to_string_lossy().to_ascii_lowercase().replace('/', "\\");
    let d = d.trim_end_matches('\\');
    p.starts_with(&format!("{d}\\")) || p.starts_with(&format!("\"{d}\\"))
}

/// Windows 判定：tasklist 是否含官方 GUI；Tailscale 服务是否不是我们的。
pub fn windows_official(
    tasklist_out: &str,
    sc_qc_out: Option<&str>,
    sc_query_out: Option<&str>,
    our_dir: &Path,
) -> Vec<OfficialClient> {
    let mut out = Vec::new();
    let gui_running = tasklist_out.to_ascii_lowercase().contains("tailscale-ipn.exe");
    let foreign_service = sc_qc_out
        .and_then(parse_sc_binary_path)
        .filter(|p| !service_path_is_ours(p, our_dir));
    if let Some(path) = foreign_service {
        out.push(OfficialClient {
            kind: "service".into(),
            label: format!("官方 Tailscale 服务（{path}）"),
            running: sc_query_out.map(parse_sc_running).unwrap_or(false),
            advice: "在官方托盘图标里退出，然后在「设置 → 应用」里卸载 Tailscale；节点状态会被内置版沿用".into(),
        });
    }
    if gui_running {
        out.push(OfficialClient {
            kind: "app".into(),
            label: "官方 Tailscale 托盘程序（tailscale-ipn.exe）".into(),
            running: true,
            advice: "在托盘图标菜单里选 Exit 退出".into(),
        });
    }
    out
}

/// macOS 判定：`ps -axo comm=` 的进程路径 + 是否装了 App / homebrew plist / 非我们的 launchd plist。
pub fn macos_official(
    ps_out: &str,
    app_installed: bool,
    homebrew_plist: bool,
    our_plist_foreign: bool,
) -> Vec<OfficialClient> {
    let procs: Vec<&str> = ps_out.lines().map(str::trim).collect();
    let app_running = procs.iter().any(|p| {
        p.starts_with("/Applications/Tailscale.app/")
            || p.contains("io.tailscale.ipn.macsys")
            || p.contains("io.tailscale.ipn.macos")
    });
    let brew_running = procs.iter().any(|p| {
        p.ends_with("/tailscaled") && (p.starts_with("/opt/homebrew/") || p.starts_with("/usr/local/Cellar/"))
    });
    let mut out = Vec::new();
    if app_installed || app_running {
        out.push(OfficialClient {
            kind: "app".into(),
            label: "官方 Tailscale App（/Applications/Tailscale.app）".into(),
            running: app_running,
            advice: "在菜单栏图标里退出，并在「系统设置 → 通用 → 登录项与扩展」里关掉 Tailscale；App Store 版的节点状态迁移不了，内置版会是新节点".into(),
        });
    }
    if homebrew_plist || brew_running {
        out.push(OfficialClient {
            kind: "homebrew".into(),
            label: "Homebrew 安装的 tailscaled（homebrew.mxcl.tailscale）".into(),
            running: brew_running,
            advice: "执行 `sudo brew services stop tailscale`；节点状态在 /Library/Tailscale，内置版会沿用".into(),
        });
    }
    if our_plist_foreign {
        out.push(OfficialClient {
            kind: "manual".into(),
            label: format!("其他程序注册的 {LAUNCHD_LABEL}"),
            running: false,
            advice: format!("执行 `sudo launchctl bootout system/{LAUNCHD_LABEL}`，确认不再需要后再安装"),
        });
    }
    out
}

/// 是否有正在运行的冲突客户端（安装前必须停掉；只提醒，不替用户卸载）。
pub fn blocking_conflicts(list: &[OfficialClient]) -> Vec<&OfficialClient> {
    list.iter()
        .filter(|c| c.running || c.kind == "service" || c.kind == "manual")
        .collect()
}

pub fn conflict_message(list: &[&OfficialClient]) -> String {
    let mut s = String::from("检测到正在使用的官方 Tailscale，两者不能同时运行。请先停掉：");
    for c in list {
        s.push_str(&format!("\n· {}：{}", c.label, c.advice));
    }
    s
}

pub fn detect_official(l: &Layout) -> Vec<OfficialClient> {
    #[cfg(windows)]
    {
        let tasklist = run_capture(
            Command::new("tasklist").args(["/FI", "IMAGENAME eq tailscale-ipn.exe", "/NH", "/FO", "CSV"]),
            Duration::from_secs(5),
        )
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
        let qc = run_capture(Command::new("sc").args(["qc", WIN_SERVICE]), Duration::from_secs(5))
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
        let query = run_capture(Command::new("sc").args(["query", WIN_SERVICE]), Duration::from_secs(5))
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
        windows_official(&tasklist, qc.as_deref(), query.as_deref(), &l.dir)
    }
    #[cfg(target_os = "macos")]
    {
        let ps = run_capture(Command::new("ps").args(["-axo", "comm="]), Duration::from_secs(5))
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .unwrap_or_default();
        let app = Path::new("/Applications/Tailscale.app").exists();
        let brew = Path::new("/Library/LaunchDaemons/homebrew.mxcl.tailscale.plist").exists();
        let foreign = installed_version(l).is_none()
            && std::fs::read_to_string(LAUNCHD_PLIST)
                .map(|t| !t.contains(&format!("{MAC_BIN_DIR}/tailscaled")))
                .unwrap_or(false);
        macos_official(&ps, app, brew, foreign)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = l;
        Vec::new()
    }
}

// ───────────────────── 运行状态 ─────────────────────

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct DaemonStatus {
    #[serde(rename = "backendState")]
    pub backend_state: String,
    pub name: String,
    #[serde(rename = "dnsName")]
    pub dns_name: Option<String>,
    pub ips: Vec<String>,
    pub tailnet: Option<String>,
    #[serde(rename = "authURL")]
    pub auth_url: Option<String>,
}

/// 解析 `tailscale status --json`。
pub fn parse_status_json(text: &str) -> Option<DaemonStatus> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    let s = |x: &serde_json::Value| x.as_str().map(str::to_string);
    let me = &v["Self"];
    let name = s(&me["HostName"]).unwrap_or_default();
    let dns_name = s(&me["DNSName"])
        .map(|d| d.trim_end_matches('.').to_string())
        .filter(|d| !d.is_empty());
    let ips = me["TailscaleIPs"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    Some(DaemonStatus {
        backend_state: s(&v["BackendState"]).unwrap_or_default(),
        name,
        dns_name,
        ips,
        tailnet: s(&v["CurrentTailnet"]["Name"]).filter(|x| !x.is_empty()),
        auth_url: s(&v["AuthURL"]).filter(|x| !x.is_empty()),
    })
}

/// 守护进程连得上时返回状态；连不上（没运行）返回 None。
pub fn daemon_status(l: &Layout) -> Option<DaemonStatus> {
    let cli = resolve_cli(l)?;
    let out = run_capture(
        Command::new(&cli).args(["status", "--json"]),
        Duration::from_secs(4),
    )?;
    parse_status_json(&String::from_utf8_lossy(&out.stdout))
}

/// 轮询等待守护进程就绪，判定服务未运行前重试若干次。
pub fn wait_daemon_status(l: &Layout, attempts: usize, interval: Duration) -> Option<DaemonStatus> {
    let attempts = attempts.max(1);
    for i in 0..attempts {
        if let Some(st) = daemon_status(l) {
            return Some(st);
        }
        if i + 1 < attempts {
            std::thread::sleep(interval);
        }
    }
    None
}

/// 去除文本里的 ANSI 转义序列（CSI / OSC / 双字节 ESC）。
pub fn strip_ansi(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'[' => {
                    // CSI: ESC [ ... <0x40..=0x7E>
                    i += 1;
                    while i < bytes.len() {
                        let b = bytes[i];
                        i += 1;
                        if (0x40..=0x7E).contains(&b) {
                            break;
                        }
                    }
                }
                b']' => {
                    // OSC: ESC ] ... (BEL | ESC \)
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                _ => {
                    // 其它双字节转义序列
                    i += 1;
                }
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 从 `tailscale login` 的输出里取出登录链接（先去 ANSI 转义，再剥离引号/括号/尾随标点）。
pub fn extract_auth_url(text: &str) -> Option<String> {
    let clean = strip_ansi(text);
    const LEAD_TRIM: &[char] = &['"', '\'', '`', '(', '[', '<', '{', '（', '【', '「'];
    const TRAIL_TRIM: &[char] = &[
        '"', '\'', '`', ')', ']', '>', '}', '）', '】', '」',
        '.', ',', ';', ':', '!', '?', '。', '，', '；', '：',
    ];
    clean.split_whitespace().find_map(|raw| {
        let trimmed = raw.trim_start_matches(LEAD_TRIM).trim_end_matches(TRAIL_TRIM);
        let candidate = trimmed
            .find("https://")
            .map(|idx| &trimmed[idx..])
            .unwrap_or(trimmed)
            .trim_end_matches(TRAIL_TRIM);
        (candidate.starts_with("https://") && candidate.contains("tailscale"))
            .then(|| candidate.to_string())
    })
}

// ───────────────────── 安装 / 卸载脚本 ─────────────────────

/// PowerShell 单引号字符串字面量。
pub fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// POSIX sh 单引号字符串字面量。
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// AppleScript 双引号字符串字面量。
pub fn applescript_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// 将 ACE 插入 SDDL 的 DACL（`D:...`）末尾、SACL（`S:...`）之前；已存在或非 `D:` 开头时返回 None。
pub fn append_sddl_ace(sddl: &str, ace: &str) -> Option<String> {
    let trimmed = sddl.trim();
    if !trimmed.starts_with("D:") {
        return None;
    }
    if trimmed.to_ascii_uppercase().contains(&ace.to_ascii_uppercase()) {
        return None;
    }
    let next = match trimmed.find("S:") {
        Some(idx) if idx > 0 => format!("{}{}{}", &trimmed[..idx], ace, &trimmed[idx..]),
        _ => format!("{trimmed}{ace}"),
    };
    Some(next)
}

/// PowerShell 片段：将 Tailscale 服务设为自动启动，并追加允许已认证用户启停/查询的 SDDL ACE（不破坏原有 ACE）。
fn windows_service_config_snippet(svc_quoted: &str) -> String {
    let ace = ps_quote(WIN_SERVICE_USER_ACE);
    format!(
        r#"  Step '配置系统服务自动启动与权限'
  Set-Service -Name {svc_quoted} -StartupType Automatic
  $sddl = ((& sc.exe sdshow {svc_quoted} 2>$null) | Where-Object {{ $_ -and $_.Trim() -ne '' }} | Select-Object -First 1)
  if ($sddl) {{
    $sddl = $sddl.Trim()
    $ace = {ace}
    if ($sddl.StartsWith('D:') -and $sddl.IndexOf($ace, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {{
      $sIdx = $sddl.IndexOf('S:')
      $newSddl = if ($sIdx -gt 0) {{ $sddl.Insert($sIdx, $ace) }} else {{ $sddl + $ace }}
      & sc.exe sdset {svc_quoted} $newSddl | Out-Null
      if ($LASTEXITCODE -ne 0) {{ throw "设置 Tailscale 服务权限失败（退出码 $LASTEXITCODE）" }}
    }}
  }}
  Step '已配置系统服务自动启动与权限'
"#
    )
}

/// PowerShell 片段：创建 `%ProgramData%\Cosyee\tailscale` 并授予 BUILTIN\Users（S-1-5-32-545）修改权限，
/// 使普通用户切换 bypass-tun 开关时无需 UAC。
fn windows_bypass_tun_dir_snippet() -> &'static str {
    r#"  Step '配置 bypass-tun 目录权限'
  $cfgDir = Join-Path $env:ProgramData 'Cosyee\tailscale'
  foreach ($p in @((Split-Path -Parent $cfgDir), $cfgDir)) {
    $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "bypass-tun 配置目录包含重解析点：$p"
    }
  }
  New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null
  & icacls.exe $cfgDir /grant '*S-1-5-32-545:(OI)(CI)M' /L | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "设置 $cfgDir 权限失败（退出码 $LASTEXITCODE）" }
  Step '已配置 bypass-tun 目录权限'
"#
}

fn windows_old_file_cleanup() -> &'static str {
    r#"function Remove-StaleOldFiles {
  Get-ChildItem -LiteralPath $dir -Filter '*.old*' -File -Force -ErrorAction SilentlyContinue |
    ForEach-Object {
      if ($_.Name -match '^(.*)\.old(?:\.\d+)?$') {
        $original = Join-Path $dir $Matches[1]
        if (Test-Path -LiteralPath $original -PathType Leaf) {
          try {
            Remove-Item -Force -LiteralPath $_.FullName -ErrorAction Stop
            Step "已清理 $($_.Name)"
          } catch {
            Step "暂留旧备份：$($_.Exception.Message)"
          }
        } else {
          Step "保留 $($_.Name)，目标文件缺失"
        }
      }
    }
}
"#
}

/// PowerShell 片段：结束 / 查询 ExecutablePath 位于 `$dirPrefix`（末尾含 `\`）下的所有进程，避免误杀同前缀其他目录。
fn windows_dir_process_helpers() -> &'static str {
    r#"function Stop-DirProcesses {
  $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($dirPrefix)
  })
  foreach ($p in $procs) {
    Step "结束占用进程 $($p.Name)（PID $($p.ProcessId)）"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if ($procs.Count -gt 0) {
    Start-Sleep -Milliseconds 300
  }
}
function Get-DirProcessNames {
  $names = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($dirPrefix)
  } | ForEach-Object { "$($_.Name) (PID $($_.ProcessId))" })
  return ($names -join ', ')
}
"#
}

/// Windows 安装 / 升级脚本：逐个备份并替换文件，服务启动后写入版本号。
/// 后续步骤失败时恢复旧文件并尝试启动旧服务。
pub fn windows_install_script(
    staged: &[(PathBuf, &str)],
    l: &Layout,
    version: &str,
    done_file: &Path,
    progress_file: &Path,
) -> String {
    let dir = ps_quote(&l.dir.to_string_lossy());
    let done = ps_quote(&done_file.to_string_lossy());
    let progress = ps_quote(&progress_file.to_string_lossy());
    let svc = ps_quote(WIN_SERVICE);
    let svc_cfg = windows_service_config_snippet(&svc);
    let bypass_dir_cfg = windows_bypass_tun_dir_snippet();
    let old_file_cleanup = windows_old_file_cleanup();
    let proc_helpers = windows_dir_process_helpers();
    let rule = ps_quote(FIREWALL_RULE);
    let relay_rule = ps_quote(FIREWALL_RULE_RELAY);
    let mut copies = String::new();
    for (src, name) in staged {
        copies.push_str(&format!(
            "  Step {}\n  Copy-WithRetry -src {} -dst (Join-Path $dir {}) -name {}\n",
            ps_quote(&format!("复制 {name}")),
            ps_quote(&src.to_string_lossy()),
            ps_quote(name),
            ps_quote(name)
        ));
    }
    format!(
        r#"$ErrorActionPreference = 'Stop'
$done = {done}
$progress = {progress}
$dir = {dir}
$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()
$versionFile = Join-Path $dir 'version.txt'
$script:backups = @()
$script:copied = @()
$ownedService = $false
$startAttempted = $false
function Step([string]$m) {{ Add-Content -LiteralPath $progress -Value $m -Encoding utf8 -ErrorAction SilentlyContinue }}
{proc_helpers}{old_file_cleanup}function Pick-BackupPath([string]$dst) {{
  $bak = "$dst.old"
  for ($n = 1; Test-Path -LiteralPath $bak; $n++) {{
    if (Test-Path -LiteralPath $bak -PathType Leaf) {{
      Remove-Item -Force -LiteralPath $bak -ErrorAction SilentlyContinue
    }}
    if (-not (Test-Path -LiteralPath $bak)) {{ break }}
    $bak = "$dst.old.$n"
  }}
  return $bak
}}
function Invoke-FileStep([string]$name, [scriptblock]$action) {{
  $maxRetries = 5
  for ($attempt = 0; $attempt -le $maxRetries; $attempt++) {{
    try {{
      & $action
      Step "${{name}}成功"
      return
    }} catch {{
      if ($attempt -ge $maxRetries) {{
        $holders = Get-DirProcessNames
        if ($holders) {{
          throw "$name 失败（已重试 $maxRetries 次，仍被占用：$holders）：$($_.Exception.Message)"
        }}
        throw "$name 失败（已重试 $maxRetries 次）：$($_.Exception.Message)"
      }}
      $next = $attempt + 1
      Step "$name 受阻，正在清理占用进程并重试（$next/$maxRetries）..."
      Start-Sleep -Seconds 1
      Stop-DirProcesses
    }}
  }}
}}
function Backup-Target([string]$dst, [string]$name) {{
  if (Test-Path -LiteralPath $dst) {{
    $bak = Pick-BackupPath $dst
    Invoke-FileStep "备份 $name" {{
      Rename-Item -LiteralPath $dst -NewName (Split-Path -Leaf $bak)
    }}
    $script:backups += @{{ Orig = $dst; Backup = $bak }}
  }}
}}
function Copy-WithRetry([string]$src, [string]$dst, [string]$name) {{
  Backup-Target $dst $name
  # 复制失败时也可能留下不完整的目标文件。
  $script:copied += $dst
  Invoke-FileStep "复制 $name" {{
    Copy-Item -Force -LiteralPath $src -Destination $dst
  }}
}}
try {{
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Step '检查现有 Tailscale 服务'
  $svc = Get-Service -Name {svc} -ErrorAction SilentlyContinue
  if ($svc) {{
    $path = (Get-CimInstance Win32_Service -Filter "Name='{WIN_SERVICE}'").PathName
    if (-not $path.Trim('"').ToLower().StartsWith($dirPrefix)) {{
      throw "Tailscale 服务属于官方客户端（$path），请先卸载官方客户端"
    }}
    $ownedService = $true
  }}
  Step '清理上次残留的旧备份文件'
  Remove-StaleOldFiles
  if ($svc) {{
    if ($svc.Status -ne 'Stopped') {{
      Step '停止 Tailscale 服务'
      Stop-Service -Name {svc} -Force
      $svc.WaitForStatus('Stopped', '00:00:30')
      Step 'Tailscale 服务已停止'
    }}
  }}
  Step '结束占用目录的残留进程'
  Stop-DirProcesses
{copies}  if (-not $svc) {{
    Step '注册系统服务'
    & (Join-Path $dir 'tailscaled.exe') install-system-daemon
    if ($LASTEXITCODE -ne 0) {{ throw "install-system-daemon 失败（退出码 $LASTEXITCODE）" }}
    $ownedService = $true
    Step '已注册系统服务'
  }}
{svc_cfg}{bypass_dir_cfg}  Step '配置防火墙规则'
  if (-not (Get-NetFirewallRule -DisplayName {rule} -ErrorAction SilentlyContinue)) {{
    New-NetFirewallRule -DisplayName {rule} -Direction Inbound -Action Allow -Protocol UDP -LocalPort {UDP_PORT} | Out-Null
  }}
  if (-not (Get-NetFirewallRule -DisplayName {relay_rule} -ErrorAction SilentlyContinue)) {{
    New-NetFirewallRule -DisplayName {relay_rule} -Direction Inbound -Action Allow -Protocol UDP -LocalPort {RELAY_PORT} | Out-Null
  }}
  Step '已配置防火墙规则'
  Step '启动 Tailscale 服务'
  $startAttempted = $true
  Start-Service -Name {svc}
  Step 'Tailscale 服务已启动'
  Backup-Target $versionFile 'version.txt'
  $script:copied += $versionFile
  Set-Content -LiteralPath $versionFile -Value {ver} -Encoding ascii
  Step '已写入 version.txt'
  Set-Content -LiteralPath $done -Value 'ok' -Encoding utf8
}} catch {{
  $errMsg = $_.Exception.Message
  Step ('执行失败：' + $errMsg)
  $rollbackErrors = @()
  if ($startAttempted) {{
    try {{
      Stop-Service -Name {svc} -Force
      (Get-Service -Name {svc}).WaitForStatus('Stopped', '00:00:30')
    }} catch {{
      $rollbackErrors += "回滚前停止服务失败：$($_.Exception.Message)"
    }}
  }}
  if ($script:copied.Count -gt 0 -or $script:backups.Count -gt 0) {{
    Step '安装/升级失败，正在回滚文件...'
    foreach ($p in $script:copied) {{
      try {{
        Invoke-FileStep "移除新文件 $p" {{
          if (Test-Path -LiteralPath $p) {{ Remove-Item -Force -LiteralPath $p }}
        }}
      }} catch {{
        $rollbackErrors += $_.Exception.Message
      }}
    }}
    foreach ($b in $script:backups) {{
      try {{
        Invoke-FileStep "恢复 $($b.Orig)" {{
          Rename-Item -LiteralPath $b.Backup -NewName (Split-Path -Leaf $b.Orig)
        }}
      }} catch {{
        $rollbackErrors += $_.Exception.Message
      }}
    }}
  }}
  if ($ownedService) {{
    Step '尝试恢复启动 Tailscale 服务'
    try {{
      Start-Service -Name {svc}
      Step 'Tailscale 服务已恢复启动'
    }} catch {{
      $rollbackErrors += "恢复启动 Tailscale 服务失败：$($_.Exception.Message)"
    }}
  }}
  foreach ($failure in $rollbackErrors) {{ Step $failure }}
  if ($rollbackErrors.Count -gt 0) {{ $errMsg += '；' + ($rollbackErrors -join '；') }}
  Set-Content -LiteralPath $done -Value ('error: ' + $errMsg) -Encoding utf8
  return
}}
Step '清理旧备份文件'
Remove-StaleOldFiles
"#,
        ver = ps_quote(version),
    )
}

/// Windows 提权启动与修复脚本：清理残留 *.old* → 校验服务归属（若缺失则注册）→ 设自动启动与普通用户启停 ACE → 配 bypass-tun 目录权限 → 启动服务。
pub fn windows_start_service_script(l: &Layout, done_file: &Path, progress_file: &Path) -> String {
    let dir = ps_quote(&l.dir.to_string_lossy());
    let done = ps_quote(&done_file.to_string_lossy());
    let progress = ps_quote(&progress_file.to_string_lossy());
    let svc = ps_quote(WIN_SERVICE);
    let svc_cfg = windows_service_config_snippet(&svc);
    let bypass_dir_cfg = windows_bypass_tun_dir_snippet();
    let old_file_cleanup = windows_old_file_cleanup();
    format!(
        r#"$ErrorActionPreference = 'Stop'
$done = {done}
$progress = {progress}
$dir = {dir}
$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()
$ownedService = $false
function Step([string]$m) {{ Add-Content -LiteralPath $progress -Value $m -Encoding utf8 -ErrorAction SilentlyContinue }}
{old_file_cleanup}try {{
  Step '检查 Tailscale 服务状态'
  $svc = Get-Service -Name {svc} -ErrorAction SilentlyContinue
  if ($svc) {{
    $path = (Get-CimInstance Win32_Service -Filter "Name='{WIN_SERVICE}'").PathName
    if (-not $path.Trim('"').ToLower().StartsWith($dirPrefix)) {{
      throw "Tailscale 服务属于官方客户端（$path），请先卸载官方客户端"
    }}
    $ownedService = $true
  }}
  Step '清理残留的旧备份文件'
  Remove-StaleOldFiles
  if (-not $svc) {{
    Step '注册系统服务'
    & (Join-Path $dir 'tailscaled.exe') install-system-daemon
    if ($LASTEXITCODE -ne 0) {{ throw "install-system-daemon 失败（退出码 $LASTEXITCODE）" }}
    $ownedService = $true
    Step '已注册系统服务'
  }}
{svc_cfg}{bypass_dir_cfg}  Step '启动 Tailscale 服务'
  Start-Service -Name {svc}
  Step 'Tailscale 服务已启动'
  Set-Content -LiteralPath $done -Value 'ok' -Encoding utf8
}} catch {{
  $errMsg = $_.Exception.Message
  Step ('执行失败：' + $errMsg)
  if ($ownedService) {{
    try {{
      Start-Service -Name {svc}
      Step 'Tailscale 服务已恢复启动'
    }} catch {{
      $detail = "恢复启动 Tailscale 服务失败：$($_.Exception.Message)"
      Step $detail
      $errMsg += '；' + $detail
    }}
  }}
  Set-Content -LiteralPath $done -Value ('error: ' + $errMsg) -Encoding utf8
}}
"#
    )
}

/// Windows 卸载脚本：只卸载程序路径在我们目录下的服务，停止服务后结束目录残留进程再删文件。
pub fn windows_uninstall_script(
    l: &Layout,
    keep_state: bool,
    done_file: &Path,
    progress_file: &Path,
) -> String {
    let dir = ps_quote(&l.dir.to_string_lossy());
    let done = ps_quote(&done_file.to_string_lossy());
    let progress = ps_quote(&progress_file.to_string_lossy());
    let svc = ps_quote(WIN_SERVICE);
    let proc_helpers = windows_dir_process_helpers();
    let rule = ps_quote(FIREWALL_RULE);
    let relay_rule = ps_quote(FIREWALL_RULE_RELAY);
    let state = if keep_state {
        String::new()
    } else {
        "  Step '清除登录状态'\n  Remove-Item -Recurse -Force -LiteralPath (Join-Path $env:ProgramData 'Tailscale') -ErrorAction SilentlyContinue\n".into()
    };
    format!(
        r#"$ErrorActionPreference = 'Stop'
$done = {done}
$progress = {progress}
$dir = {dir}
$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()
function Step([string]$m) {{ Add-Content -LiteralPath $progress -Value $m -Encoding utf8 -ErrorAction SilentlyContinue }}
{proc_helpers}try {{
  $path = (Get-CimInstance Win32_Service -Filter "Name='{WIN_SERVICE}'").PathName
  if ($path) {{
    if (-not $path.Trim('"').ToLower().StartsWith($dirPrefix)) {{
      throw "Tailscale 服务不是 Cosyee 安装的（$path），不会卸载它"
    }}
    $svc = Get-Service -Name {svc} -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -ne 'Stopped') {{
      Step '停止 Tailscale 服务'
      Stop-Service -Name {svc} -Force -ErrorAction SilentlyContinue
      try {{ $svc.WaitForStatus('Stopped', '00:00:30') }} catch {{}}
    }}
    Step '卸载 Tailscale 系统服务'
    & (Join-Path $dir 'tailscaled.exe') uninstall-system-daemon
  }}
  Step '结束占用目录的残留进程'
  Stop-DirProcesses
  Step '清理防火墙规则'
  Get-NetFirewallRule -DisplayName {rule} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  Get-NetFirewallRule -DisplayName {relay_rule} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  Step '删除程序文件'
  Remove-Item -Recurse -Force -LiteralPath $dir -ErrorAction SilentlyContinue
{state}  Set-Content -LiteralPath $done -Value 'ok' -Encoding utf8
}} catch {{
  Step ('执行失败：' + $_.Exception.Message)
  Set-Content -LiteralPath $done -Value ('error: ' + $_.Exception.Message) -Encoding utf8
}}
"#
    )
}

pub fn macos_plist() -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{MAC_BIN_DIR}/tailscaled</string>
    <string>--port</string>
    <string>{UDP_PORT}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
"#
    )
}

/// macOS 安装 / 升级脚本（root 执行）：停旧服务 → 原子替换程序 → 软链 CLI → 写 plist → 启动 →
/// 把当前用户设为 operator（tailscaled 只给 root 和 admin 组写权限，非管理员账号否则无法登录）。
/// 说明：macOS / Unix 通过 `install ... .new && mv -f` 原子替换 inode，不因运行中进程阻止覆盖（不同于 Windows 文件锁），
/// 且提权前 Rust 侧已调用 `kill_active_login()` 终止本应用的活跃登录子进程；`/usr/local/bin` 含其他系统程序，不按目录批量 kill。
pub fn macos_install_script(staged: &Path, version: &str, operator: &str, progress_file: &Path) -> String {
    let progress = sh_quote(&progress_file.to_string_lossy());
    let op = if operator.is_empty() {
        String::new()
    } else {
        format!(
            "step '配置当前用户操作权限'\n\
             i=0; while [ ! -S /var/run/tailscaled.socket ] && [ $i -lt 40 ]; do sleep 0.25; i=$((i+1)); done\n\
             {MAC_BIN_DIR}/tailscale set --operator={} >/dev/null 2>&1 || true\n",
            sh_quote(operator)
        )
    };
    let bin = format!("{MAC_BIN_DIR}/tailscaled");
    format!(
        r#"set -e
PROGRESS={progress}
step() {{ printf '%s\n' "$1" >> "$PROGRESS" 2>/dev/null || true; }}
trap 'rc=$?; if [ "$rc" -ne 0 ]; then step "执行失败（退出码 $rc）"; fi' EXIT
step '停止旧版 Tailscale 服务'
launchctl bootout system/{LAUNCHD_LABEL} 2>/dev/null || true
mkdir -p {MAC_BIN_DIR} "$(dirname {vf})"
step '复制 tailscaled'
install -m 0755 {src} {bin}.new
mv -f {bin}.new {bin}
if [ ! -e {cli} ] || [ -L {cli} ]; then ln -sfn tailscaled {cli}; fi
step '写入版本信息与系统服务配置'
printf '%s\n' {ver} > {vf}
cat > {plist} <<'COSYEE_PLIST'
{body}COSYEE_PLIST
chown root:wheel {plist}
chmod 644 {plist}
step '启动 Tailscale 服务'
launchctl bootstrap system {plist}
{op}"#,
        src = sh_quote(&staged.to_string_lossy()),
        cli = format!("{MAC_BIN_DIR}/tailscale"),
        ver = sh_quote(version),
        vf = MAC_VERSION_FILE,
        plist = LAUNCHD_PLIST,
        body = macos_plist(),
    )
}

pub fn macos_uninstall_script(keep_state: bool, progress_file: &Path) -> String {
    let progress = sh_quote(&progress_file.to_string_lossy());
    let state = if keep_state {
        String::new()
    } else {
        format!("step '清除登录状态'\nrm -rf {MAC_STATE_DIR}\n")
    };
    format!(
        r#"PROGRESS={progress}
step() {{ printf '%s\n' "$1" >> "$PROGRESS" 2>/dev/null || true; }}
step '停止并卸载 Tailscale 服务'
launchctl bootout system/{LAUNCHD_LABEL} 2>/dev/null || true
rm -f {LAUNCHD_PLIST}
step '删除程序文件'
if [ -L {MAC_BIN_DIR}/tailscale ] && [ "$(readlink {MAC_BIN_DIR}/tailscale)" = "tailscaled" ]; then rm -f {MAC_BIN_DIR}/tailscale; fi
rm -f {MAC_BIN_DIR}/tailscaled
rm -rf "$(dirname {MAC_VERSION_FILE})"
{state}"#
    )
}

/// macOS 提权启动脚本：确保 launchd plist 已载入并拉起守护进程。
pub fn macos_start_service_script(progress_file: &Path) -> String {
    let progress = sh_quote(&progress_file.to_string_lossy());
    format!(
        r#"set -e
PROGRESS={progress}
step() {{ printf '%s\n' "$1" >> "$PROGRESS" 2>/dev/null || true; }}
trap 'rc=$?; if [ "$rc" -ne 0 ]; then step "执行失败（退出码 $rc）"; fi' EXIT
step '载入 Tailscale 服务配置'
if [ -f {LAUNCHD_PLIST} ]; then
  launchctl bootstrap system {LAUNCHD_PLIST} 2>/dev/null || true
fi
step '启动 Tailscale 服务'
launchctl kickstart -k system/{LAUNCHD_LABEL}
"#
    )
}

// ───────────────────── 提权执行 ─────────────────────

const PROGRESS_FILE: &str = "progress.txt";

/// 从 progress.txt 原始字节中按字节偏移提取新增的非空行，返回 `(新增行, 新偏移)`。
/// `flush` 为 false 时只消费以 `\n` 结尾的完整行，避免读到写入一半的行；
/// `flush` 为 true（进程结束收尾）时把末尾无换行的残留内容一并输出。
pub(crate) fn extract_progress_lines(bytes: &[u8], offset: usize, flush: bool) -> (Vec<String>, usize) {
    if offset >= bytes.len() {
        return (Vec::new(), offset.min(bytes.len()));
    }
    let slice = &bytes[offset..];
    let consume_len = if flush {
        slice.len()
    } else {
        match slice.iter().rposition(|&b| b == b'\n') {
            Some(pos) => pos + 1,
            None => return (Vec::new(), offset),
        }
    };
    let chunk = String::from_utf8_lossy(&slice[..consume_len]);
    let lines = chunk
        .lines()
        .map(|line| line.trim_start_matches('\u{feff}').trim())
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect();
    (lines, offset + consume_len)
}

fn spawn_capture(cmd: &mut Command) -> std::io::Result<Child> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
}

fn wait_capture(
    mut child: Child,
    timeout: Duration,
    poll_interval: Option<Duration>,
    mut on_poll: impl FnMut(),
) -> Option<Output> {
    use std::io::Read;
    let mut so = child.stdout.take()?;
    let mut se = child.stderr.take()?;
    let t1 = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = so.read_to_end(&mut b);
        b
    });
    let t2 = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = se.read_to_end(&mut b);
        b
    });
    let deadline = std::time::Instant::now() + timeout;
    let mut last_poll = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if std::time::Instant::now() < deadline => {
                if let Some(iv) = poll_interval {
                    if last_poll.elapsed() >= iv {
                        on_poll();
                        last_poll = std::time::Instant::now();
                    }
                }
                std::thread::sleep(Duration::from_millis(30))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    Some(Output {
        status,
        stdout: t1.join().unwrap_or_default(),
        stderr: t2.join().unwrap_or_default(),
    })
}

/// 带超时运行命令并收集输出（Windows 下不弹窗）；超时或起不来返回 None。
pub fn run_capture(cmd: &mut Command, timeout: Duration) -> Option<Output> {
    wait_capture(spawn_capture(cmd).ok()?, timeout, None, || {})
}

/// 本次提权用的临时目录（脚本、结果文件、下载暂存），用完由调用方删除。
pub fn work_dir(base: &Path) -> Result<PathBuf, String> {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let d = base.join(format!("system-{}-{ms}", std::process::id()));
    std::fs::create_dir_all(&d).map_err(|e| format!("创建临时目录失败：{e}"))?;
    Ok(d)
}

/// 以管理员身份执行脚本。Windows 走 UAC（PowerShell Start-Process -Verb RunAs），macOS 走 osascript 密码框。
/// 执行期间每约 300ms 轮询 `work/progress.txt` 新增行并回调 `on_progress`，结束后再收尾读取一次。
pub fn run_elevated(script: &str, work: &Path, on_progress: impl FnMut(&str)) -> Result<(), String> {
    run_elevated_inner(script, work, on_progress, None)
}

#[allow(unused_variables, unused_mut)]
fn run_elevated_inner(
    script: &str,
    work: &Path,
    mut on_progress: impl FnMut(&str),
    mut auto: Option<&mut AutoUpgrade>,
) -> Result<(), String> {
    // 脚本已写好才占位。授权进程启动失败时恢复可重试状态，启动后即使中途退出也不再弹。
    let mut launch = |cmd: &mut Command| -> Result<Child, String> {
        if let Some(a) = auto.as_deref_mut() {
            a.result = "pending".into();
            if let Err(e) = save_attempt(&auto_upgrade_path(), a) {
                a.result = "preparing".into();
                return Err(e.to_string());
            }
        }
        spawn_capture(cmd).map_err(|e| {
            if let Some(a) = auto.as_deref_mut() {
                a.result = "preparing".into();
            }
            format!("启动管理员授权进程失败：{e}")
        })
    };
    let progress_path = work.join(PROGRESS_FILE);
    let mut offset = 0usize;
    let mut drain_progress = |flush: bool| {
        if let Ok(bytes) = std::fs::read(&progress_path) {
            let (lines, next) = extract_progress_lines(&bytes, offset, flush);
            offset = next;
            for line in lines {
                on_progress(&line);
            }
        }
    };

    #[cfg(windows)]
    {
        let ps1 = work.join("run.ps1");
        let done = work.join("done.txt");
        // Windows PowerShell 5.1 只在有 BOM 时按 UTF-8 读脚本
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(script.as_bytes());
        std::fs::write(&ps1, bytes).map_err(|e| format!("写入安装脚本失败：{e}"))?;
        let inner = format!(
            "-NoProfile -ExecutionPolicy Bypass -File \"{}\"",
            ps1.to_string_lossy()
        );
        let outer = format!(
            "Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList {}",
            ps_quote(&inner)
        );
        let out = wait_capture(
            launch(Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", &outer]))?,
            Duration::from_secs(600),
            Some(Duration::from_millis(300)),
            || drain_progress(false),
        );
        drain_progress(true);
        let out = out.ok_or("等待管理员授权超时")?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            if err.contains("canceled") || err.contains("取消") || err.contains("1223") {
                return Err("已取消管理员授权".into());
            }
            return Err(format!("提权执行失败：{}", err.trim()));
        }
        let res = std::fs::read_to_string(&done).unwrap_or_default();
        let res = res.trim_start_matches('\u{feff}').trim();
        if res == "ok" {
            Ok(())
        } else if let Some(e) = res.strip_prefix("error:") {
            Err(e.trim().to_string())
        } else {
            Err("安装脚本没有返回结果（可能被安全软件拦截）".into())
        }
    }
    #[cfg(target_os = "macos")]
    {
        let sh = work.join("run.sh");
        std::fs::write(&sh, script).map_err(|e| format!("写入安装脚本失败：{e}"))?;
        let cmd = format!("/bin/sh {}", sh_quote(&sh.to_string_lossy()));
        let apple = format!(
            "do shell script {} with prompt {} with administrator privileges",
            applescript_quote(&cmd),
            applescript_quote("Cosyee 需要管理员权限来安装或更新系统级 Tailscale。")
        );
        let out = wait_capture(
            launch(Command::new("osascript").args(["-e", &apple]))?,
            Duration::from_secs(600),
            Some(Duration::from_millis(300)),
            || drain_progress(false),
        );
        drain_progress(true);
        let out = out.ok_or("等待管理员授权超时")?;
        if out.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-128") {
            return Err("已取消管理员授权".into());
        }
        Err(format!("提权执行失败：{}", err.trim()))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (&mut drain_progress, &progress_path);
        Err("当前平台不支持系统级 Tailscale".into())
    }
}

struct ActiveLogin {
    gen: u64,
    child: Child,
}

static ACTIVE_LOGIN: Mutex<Option<ActiveLogin>> = Mutex::new(None);
static LOGIN_GEN: AtomicU64 = AtomicU64::new(0);
static SYSTEM_INSTALL_BUSY: AtomicBool = AtomicBool::new(false);
static AUTO_START_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static AUTO_START_NEEDS_ELEVATION: AtomicBool = AtomicBool::new(false);
static LAST_AUTO_START_MS: AtomicU64 = AtomicU64::new(0);
const AUTO_START_COOLDOWN_MS: u64 = 30_000;

/// 无提权启动系统服务的判定结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnsureRunningOutcome {
    /// 服务已在运行，或无提权启动成功并就绪。
    Running,
    /// 未安装系统级 Tailscale。
    NotInstalled,
    /// 权限不足（老安装未授权 ACE / macOS 需要管理员权限），需用户手动点击「启动」提权修复。
    NeedsElevation(String),
    /// 其它失败。
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ScStartClass {
    Started,
    NeedsElevation(String),
    Failed(String),
}

/// 分类 Windows `sc.exe start Tailscale` 的返回结果（纯函数，便于跨平台单测）。
fn classify_win_sc_start(code: Option<i32>, stdout: &str, stderr: &str) -> ScStartClass {
    let combined = format!("{stdout}\n{stderr}");
    // 0 = 成功触发启动，1056 = ERROR_SERVICE_ALREADY_RUNNING
    if matches!(code, Some(0) | Some(1056)) {
        return ScStartClass::Started;
    }
    let upper = combined.to_ascii_uppercase();
    // 5 = ERROR_ACCESS_DENIED，1058 = ERROR_SERVICE_DISABLED，1060 = ERROR_SERVICE_DOES_NOT_EXIST
    if matches!(code, Some(5) | Some(1058) | Some(1060))
        || upper.contains("FAILED 5")
        || upper.contains("ACCESS IS DENIED")
        || combined.contains("拒绝访问")
        || upper.contains("FAILED 1058")
        || upper.contains("FAILED 1060")
    {
        return ScStartClass::NeedsElevation("需要管理员权限启动并授权 Tailscale 服务".into());
    }
    let detail = combined.trim();
    ScStartClass::Failed(if detail.is_empty() {
        format!("启动 Tailscale 服务失败（退出码 {:?}）", code)
    } else {
        format!("启动 Tailscale 服务失败：{detail}")
    })
}

#[cfg(windows)]
fn start_windows_service_unprivileged() -> ScStartClass {
    match run_capture(
        Command::new("sc.exe").args(["start", WIN_SERVICE]),
        Duration::from_secs(10),
    ) {
        Some(out) => classify_win_sc_start(
            out.status.code(),
            &String::from_utf8_lossy(&out.stdout),
            &String::from_utf8_lossy(&out.stderr),
        ),
        None => ScStartClass::Failed("调用 sc.exe start 超时或失败".into()),
    }
}

/// 分类 macOS `launchctl kickstart system/...` 的返回结果（纯函数，便于跨平台单测）。
fn classify_macos_kickstart(success: bool, stdout: &str, stderr: &str) -> ScStartClass {
    if success {
        return ScStartClass::Started;
    }
    let combined = format!("{stdout}\n{stderr}");
    let lower = combined.to_ascii_lowercase();
    if lower.contains("operation not permitted")
        || lower.contains("permission denied")
        || lower.contains("not privileged")
        || lower.contains("could not find service")
        || lower.contains("150:")
        || lower.contains("113:")
    {
        return ScStartClass::NeedsElevation("需要管理员权限启动 Tailscale 服务".into());
    }
    let detail = combined.trim();
    ScStartClass::Failed(if detail.is_empty() {
        "启动 Tailscale 服务失败".into()
    } else {
        format!("启动 Tailscale 服务失败：{detail}")
    })
}

/// 无提权尝试启动系统级 tailscaled（不弹 UAC）。
pub fn try_start_service_unprivileged(l: &Layout) -> EnsureRunningOutcome {
    if installed_version(l).is_none() {
        return EnsureRunningOutcome::NotInstalled;
    }
    if daemon_status(l).is_some() {
        return EnsureRunningOutcome::Running;
    }

    #[cfg(windows)]
    let cls = start_windows_service_unprivileged();

    #[cfg(target_os = "macos")]
    let cls = match run_capture(
        Command::new("launchctl").args(["kickstart", &format!("system/{LAUNCHD_LABEL}")]),
        Duration::from_secs(10),
    ) {
        Some(out) => classify_macos_kickstart(
            out.status.success(),
            &String::from_utf8_lossy(&out.stdout),
            &String::from_utf8_lossy(&out.stderr),
        ),
        None => ScStartClass::Failed("调用 launchctl kickstart 超时或失败".into()),
    };

    #[cfg(not(any(windows, target_os = "macos")))]
    let cls = ScStartClass::Failed("当前平台不支持系统级 Tailscale".into());

    match cls {
        ScStartClass::Started => {
            if wait_daemon_status(l, 20, Duration::from_millis(400)).is_some() {
                EnsureRunningOutcome::Running
            } else {
                EnsureRunningOutcome::Failed("Tailscale 服务已触发启动，但守护进程尚未就绪".into())
            }
        }
        ScStartClass::NeedsElevation(msg) => EnsureRunningOutcome::NeedsElevation(msg),
        ScStartClass::Failed(msg) => EnsureRunningOutcome::Failed(msg),
    }
}

pub fn is_auto_starting() -> bool {
    AUTO_START_IN_FLIGHT.load(Ordering::SeqCst)
}

pub fn clear_auto_start_elevation_flag() {
    AUTO_START_NEEDS_ELEVATION.store(false, Ordering::SeqCst);
    LAST_AUTO_START_MS.store(0, Ordering::SeqCst);
}

struct AutoStartGuard;
impl Drop for AutoStartGuard {
    fn drop(&mut self) {
        AUTO_START_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

/// 后台非阻塞尝试无提权拉起系统级 tailscaled（用于启动期和 stopped 态）；
/// 已有权限不足记录、正在安装/启动或冷却期内则直接跳过，绝不自动弹 UAC。
pub fn maybe_spawn_unprivileged_start(mgr: &Arc<TailnetManager>) {
    if AUTO_START_NEEDS_ELEVATION.load(Ordering::SeqCst)
        || SYSTEM_INSTALL_BUSY.load(Ordering::SeqCst)
    {
        return;
    }
    let Some(l) = layout() else {
        return;
    };
    if installed_version(&l).is_none() {
        return;
    }
    let now = super::now_millis();
    let last = LAST_AUTO_START_MS.load(Ordering::SeqCst);
    if last != 0 && now.saturating_sub(last) < AUTO_START_COOLDOWN_MS {
        return;
    }
    if AUTO_START_IN_FLIGHT.swap(true, Ordering::SeqCst) {
        return;
    }
    let mgr_bg = mgr.clone();
    std::thread::spawn(move || {
        let _g = AutoStartGuard;
        #[cfg(windows)]
        let Ok(_sys_guard) = take_system_install_busy() else { return };
        LAST_AUTO_START_MS.store(now, Ordering::SeqCst);
        match try_start_service_unprivileged(&l) {
            EnsureRunningOutcome::Running => {
                AUTO_START_NEEDS_ELEVATION.store(false, Ordering::SeqCst);
                mgr_bg.log("系统级 Tailscale 服务已自动启动");
            }
            EnsureRunningOutcome::NeedsElevation(msg) => {
                AUTO_START_NEEDS_ELEVATION.store(true, Ordering::SeqCst);
                mgr_bg.log(format!("无提权启动系统级 Tailscale 服务被拒（等待用户点击「启动」）：{msg}"));
            }
            EnsureRunningOutcome::Failed(msg) => {
                mgr_bg.log(format!("自动启动系统级 Tailscale 服务失败：{msg}"));
            }
            EnsureRunningOutcome::NotInstalled => {}
        }
    });
}

/// 确保系统级 tailscaled 正在运行：先无提权尝试；若失败且 `allow_elevate` 为 true，则一次提权启动并补齐自动启动与 ACE。
pub fn ensure_running_blocking(
    mgr: Option<&Arc<TailnetManager>>,
    allow_elevate: bool,
) -> Result<(), String> {
    let log = |msg: &str| {
        if let Some(m) = mgr {
            m.log(msg);
        }
    };
    let res = ensure_running_inner(mgr, allow_elevate, &log);
    if let Err(ref e) = res {
        log(&format!("启动系统级 Tailscale 服务失败：{e}"));
    }
    res
}

fn ensure_running_inner(
    mgr: Option<&Arc<TailnetManager>>,
    allow_elevate: bool,
    log: &dyn Fn(&str),
) -> Result<(), String> {
    let (_, l) = support()?;
    if installed_version(&l).is_none() {
        return Err("系统级 Tailscale 未安装".into());
    }
    if daemon_status(&l).is_some() {
        clear_auto_start_elevation_flag();
        log("系统级 Tailscale 服务已在运行");
        return Ok(());
    }
    #[cfg(windows)]
    let _sys_guard = take_system_install_busy()?;
    log("正在尝试启动系统级 Tailscale 服务...");
    match try_start_service_unprivileged(&l) {
        EnsureRunningOutcome::Running => {
            clear_auto_start_elevation_flag();
            log("系统级 Tailscale 服务已启动");
            return Ok(());
        }
        EnsureRunningOutcome::NotInstalled => {
            return Err("系统级 Tailscale 未安装".into());
        }
        EnsureRunningOutcome::NeedsElevation(msg) => {
            if !allow_elevate {
                AUTO_START_NEEDS_ELEVATION.store(true, Ordering::SeqCst);
                return Err(msg);
            }
            log(&format!("启动服务需要管理员权限（{msg}），准备请求提权..."));
        }
        EnsureRunningOutcome::Failed(msg) => {
            if !allow_elevate {
                return Err(msg);
            }
            log(&format!("无提权启动未成功，将尝试提权启动：{msg}"));
        }
    }

    #[cfg(not(windows))]
    let _sys_guard = take_system_install_busy()?;
    if daemon_status(&l).is_some() {
        clear_auto_start_elevation_flag();
        log("系统级 Tailscale 服务已在运行");
        return Ok(());
    }
    let work_base = mgr
        .map(|m| m.install_dir.join("system"))
        .unwrap_or_else(|| std::env::temp_dir().join("cosyee-tailnet-system"));
    let work = work_dir(&work_base)?;
    let log_path = cfg!(windows).then(|| install_log_path(mgr));
    let log = |line: &str| {
        log(line);
        if let Some(path) = &log_path {
            append_install_log_with_limit(path, line, INSTALL_LOG_MAX_BYTES);
        }
    };
    log("请在弹出的系统授权框里确认启动系统级 Tailscale 服务（只需一次）...");
    let progress = work.join(PROGRESS_FILE);
    let script = if cfg!(windows) {
        windows_start_service_script(&l, &work.join("done.txt"), &progress)
    } else {
        macos_start_service_script(&progress)
    };
    let r = run_elevated(&script, &work, &log);
    let _ = std::fs::remove_dir_all(&work);
    r?;
    log("等待 Tailscale 服务就绪...");
    if wait_daemon_status(&l, 40, Duration::from_millis(500)).is_none() {
        return Err("系统级 Tailscale 服务已启动，但守护进程尚未就绪，请稍后重试".into());
    }
    clear_auto_start_elevation_flag();
    log("系统级 Tailscale 服务已启动并完成权限配置");
    Ok(())
}

/// 同一时间只允许一个 `tailscale login` 子进程；启动新登录/登出/安装/卸载/超时前杀掉旧进程。
/// 返回 `true` 表示确实终止了一个活跃登录子进程。
pub fn kill_active_login_if_any() -> bool {
    let old = ACTIVE_LOGIN.lock().ok().and_then(|mut g| g.take());
    if let Some(mut active) = old {
        let _ = active.child.kill();
        let _ = active.child.wait();
        true
    } else {
        false
    }
}

/// 同一时间只允许一个 `tailscale login` 子进程；启动新登录/登出/超时前杀掉旧进程。
pub fn kill_active_login() {
    let _ = kill_active_login_if_any();
}

fn finish_active_login(gen: u64, kill_if_running: bool) {
    let old = ACTIVE_LOGIN.lock().ok().and_then(|mut g| {
        if g.as_ref().is_some_and(|a| a.gen == gen) {
            g.take()
        } else {
            None
        }
    });
    if let Some(mut active) = old {
        if kill_if_running {
            let _ = active.child.kill();
        }
        let _ = active.child.wait();
    }
}

/// 拿到登录链接后，后台看护 login 子进程直到认证结束或超时（最多 10 分钟），避免僵尸/孤儿进程堆积。
fn spawn_login_reaper(gen: u64) {
    std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_secs(600);
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let done = {
                let Ok(mut g) = ACTIVE_LOGIN.lock() else {
                    return;
                };
                match g.as_mut() {
                    Some(a) if a.gen == gen => match a.child.try_wait() {
                        Ok(Some(_)) | Err(_) => {
                            *g = None;
                            true
                        }
                        Ok(None) => false,
                    },
                    _ => true,
                }
            };
            if done {
                return;
            }
            if std::time::Instant::now() >= deadline {
                finish_active_login(gen, true);
                return;
            }
        }
    });
}

/// 启动交互登录：后台跑 `tailscale login`，从输出里取登录链接（Windows 加 --unattended，注销后仍保持连接）。
/// 同一时间只允许一个 login 子进程，重新登录或超时时自动 kill 旧进程。
pub fn start_login(l: &Layout) -> Result<Option<String>, String> {
    use std::io::{BufRead, BufReader};
    let cli = resolve_cli(l)
        .ok_or_else(|| "找不到 tailscale 命令行程序，请重新安装系统级 Tailscale".to_string())?;
    kill_active_login();

    let mut cmd = Command::new(&cli);
    cmd.arg("login");
    if cfg!(windows) {
        cmd.arg("--unattended");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法运行 tailscale login：{e}"))?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    for pipe in [
        child.stdout.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
        child.stderr.take().map(|p| Box::new(p) as Box<dyn std::io::Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        let tx = tx.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                let _ = tx.send(line);
            }
        });
    }
    drop(tx);

    let gen = LOGIN_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    if let Ok(mut g) = ACTIVE_LOGIN.lock() {
        if let Some(mut prev) = g.replace(ActiveLogin { gen, child }) {
            let _ = prev.child.kill();
            let _ = prev.child.wait();
        }
    }

    let mut out: Vec<String> = Vec::new();
    let mut exited = false;
    let began = std::time::Instant::now();
    let deadline = began + LOGIN_WAIT;
    let mut next_poll = began + Duration::from_secs(3);
    while let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) {
        match rx.recv_timeout(left.min(Duration::from_millis(500))) {
            Ok(line) => {
                if let Some(u) = extract_auth_url(&line) {
                    spawn_login_reaper(gen);
                    return Ok(Some(u));
                }
                let t = strip_ansi(&line);
                let t = t.trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
            }
            // 两个管道都关了：login 已结束（已登录时直接返回；出错时错误在 out 里）
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                exited = true;
                break;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
        // 输出里没给链接时，守护进程状态里也可能已经有了
        if std::time::Instant::now() >= next_poll {
            next_poll = std::time::Instant::now() + Duration::from_secs(3);
            if let Some(u) = daemon_status(l).and_then(|s| s.auth_url) {
                spawn_login_reaper(gen);
                return Ok(Some(u));
            }
        }
    }
    let st = daemon_status(l);
    let outcome = login_outcome(st.as_ref(), exited, &out);
    match &outcome {
        Ok(Some(_)) => spawn_login_reaper(gen),
        _ => finish_active_login(gen, !exited),
    }
    outcome
}

/// 登出系统级 Tailscale 账号。
pub fn logout(l: &Layout) -> Result<(), String> {
    kill_active_login();
    let cli = resolve_cli(l)
        .ok_or_else(|| "找不到 tailscale 命令行程序，请重新安装系统级 Tailscale".to_string())?;
    run_cli(&cli, &["logout"], Duration::from_secs(15)).map(|_| ())
}

/// `tailscale login` 等多久还没拿到链接就算失败（控制服务器慢时第一次要十几秒）
const LOGIN_WAIT: Duration = Duration::from_secs(45);

/// 没从输出里拿到链接时的结论：有链接 → 返回；已连上 → 无需登录；否则报错（带上命令的输出）。
pub fn login_outcome(st: Option<&DaemonStatus>, exited: bool, out: &[String]) -> Result<Option<String>, String> {
    if let Some(u) = st.and_then(|s| s.auth_url.clone()) {
        return Ok(Some(u));
    }
    if st.is_some_and(|s| s.backend_state == "Running") {
        return Ok(None);
    }
    let state = st.map(|s| s.backend_state.as_str()).filter(|s| !s.is_empty()).unwrap_or("未知");
    let joined_lower = out.join("\n").to_ascii_lowercase();
    if joined_lower.contains("profile access denied") || joined_lower.contains("profiles access denied") {
        return Err(format!(
            "登录权限被拒绝（状态 {state}，Access denied: profile access denied）：Windows 系统级 Tailscale 按用户隔离配置且需要管理员权限。请以管理员身份运行 Cosyee 后重试，或在管理员终端执行 `tailscale login --unattended`；若旧配置归属其他 Windows 用户，请先卸载系统级 Tailscale 并清除登录状态后重装"
        ));
    }
    let tail: Vec<&str> = out.iter().rev().take(3).rev().map(String::as_str).collect();
    let detail = if tail.is_empty() { String::new() } else { format!("：{}", tail.join(" / ")) };
    if exited {
        Err(format!("登录失败（状态 {state}）{detail}"))
    } else {
        Err(format!(
            "{} 秒内没拿到登录链接（状态 {state}）{detail}。多半是系统服务连不上 Tailscale 控制服务器（controlplane.tailscale.com）",
            LOGIN_WAIT.as_secs()
        ))
    }
}

// ───────────────────── 节点管理（7879 /manage/v1/tailnet/*） ─────────────────────
// 工具箱「Tailscale」经 tailnet 调对方机器的这些接口：改名、重新连接、开关对端中继与绕开代理 TUN。
// 只操作本机 tailscaled 的偏好，不需要管理员权限（macOS 安装时已设 operator，Windows 允许已登录用户写）。

/// 本机可用的 tailscale 命令行：内置版优先，其次官方客户端 / homebrew。
pub fn cli_candidates() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = layout().map(|l| vec![l.cli]).unwrap_or_default();
    #[cfg(windows)]
    {
        let pf = std::env::var_os("ProgramFiles")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
        v.push(pf.join("Tailscale").join("tailscale.exe"));
    }
    #[cfg(target_os = "macos")]
    {
        v.push(PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale"));
        v.push(PathBuf::from("/opt/homebrew/bin/tailscale"));
    }
    v
}

pub fn find_cli() -> Option<PathBuf> {
    cli_candidates().into_iter().find(|p| p.exists())
}

/// 机器名只允许 DNS 标签：字母数字和连字符，1-63 位，首尾不是连字符。
pub fn valid_hostname(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty()
        && b.len() <= 63
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-')
        && b[0] != b'-'
        && b[b.len() - 1] != b'-'
}

/// 从 `tailscale debug prefs` 读中继端口；没开返回 None。
pub fn parse_relay_port(prefs_json: &str) -> Option<u16> {
    let v: serde_json::Value = serde_json::from_str(prefs_json).ok()?;
    v.get("RelayServerPort")?.as_u64().and_then(|p| u16::try_from(p).ok())
}

/// 跑一条 tailscale 子命令，成功返回 stdout，失败返回 stderr 第一行。
fn run_cli(cli: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let out = run_capture(Command::new(cli).args(args), timeout)
        .ok_or_else(|| format!("tailscale {} 超时或无法运行", args.first().unwrap_or(&"")))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    let first = err.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    Err(if first.is_empty() { format!("tailscale {} 失败", args[0]) } else { first.to_string() })
}

fn need_cli() -> Result<PathBuf, String> {
    find_cli().ok_or_else(|| "这台机器没有安装 Tailscale".to_string())
}

pub const BYPASS_TUN_NEED_REINSTALL_MSG: &str = "需要重新安装 Tailscale 组件以启用开关";

/// 给定 ProgramData 根目录，返回 `%ProgramData%\Cosyee\tailscale` 目录路径。
pub fn bypass_tun_dir(program_data: &Path) -> PathBuf {
    program_data.join("Cosyee").join("tailscale")
}

/// 给定 ProgramData 根目录，返回 `%ProgramData%\Cosyee\tailscale\bypass-tun` 开关文件路径。
pub fn bypass_tun_path(program_data: &Path) -> PathBuf {
    bypass_tun_dir(program_data).join("bypass-tun")
}

#[cfg(windows)]
fn windows_bypass_tun_path() -> PathBuf {
    let pd = std::env::var_os("ProgramData")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    bypass_tun_path(&pd)
}

/// 解析 bypass-tun 开关文件内容：内容（去空白后）为 `"0"` 表示关，文件不存在或其他内容均表示开（默认开）。
pub fn parse_bypass_tun_content(content: Option<&str>) -> bool {
    match content {
        Some(s) => s.trim() != "0",
        None => true,
    }
}

/// 读取指定路径的 bypass-tun 开关状态（文件不存在或读取失败时默认开）。
pub fn read_bypass_tun_at(path: &Path) -> bool {
    let content = std::fs::read_to_string(path).ok();
    parse_bypass_tun_content(content.as_deref())
}

/// 写入或删除 bypass-tun 开关文件（关=写 `"0"`，开=删除文件）。
/// 若父目录不存在则尝试创建，创建或写删因权限不足失败时返回明确提示。
pub fn write_bypass_tun_at(path: &Path, enabled: bool) -> Result<(), String> {
    let dir = path
        .parent()
        .ok_or_else(|| BYPASS_TUN_NEED_REINSTALL_MSG.to_string())?;
    std::fs::create_dir_all(dir).map_err(|_| BYPASS_TUN_NEED_REINSTALL_MSG.to_string())?;
    if enabled {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                Err(BYPASS_TUN_NEED_REINSTALL_MSG.to_string())
            }
            Err(e) => Err(format!("删除 bypass-tun 开关文件失败：{e}")),
        }
    } else {
        std::fs::write(path, "0").map_err(|e| {
            if e.kind() == std::io::ErrorKind::PermissionDenied {
                BYPASS_TUN_NEED_REINSTALL_MSG.to_string()
            } else {
                format!("写入 bypass-tun 开关失败：{e}")
            }
        })
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct NodeStatus {
    /// Cosyee 内置的系统级版本；官方客户端时为 None
    pub builtin: Option<String>,
    /// 找到了可用的命令行
    pub cli: bool,
    pub daemon: Option<DaemonStatus>,
    #[serde(rename = "relayPort")]
    pub relay_port: Option<u16>,
    #[serde(rename = "bypassTun")]
    pub bypass_tun: Option<bool>,
    pub os: &'static str,
}

pub fn node_status() -> NodeStatus {
    let builtin = layout().and_then(|l| installed_version(&l));
    let cli = find_cli();
    let (daemon, relay_port) = match &cli {
        Some(c) => {
            let st = run_capture(Command::new(c).args(["status", "--json"]), Duration::from_secs(4))
                .and_then(|o| parse_status_json(&String::from_utf8_lossy(&o.stdout)));
            let relay = st.as_ref().and_then(|_| {
                run_cli(c, &["debug", "prefs"], Duration::from_secs(4)).ok().and_then(|t| parse_relay_port(&t))
            });
            (st, relay)
        }
        None => (None, None),
    };
    #[cfg(windows)]
    let bypass_tun = Some(read_bypass_tun_at(&windows_bypass_tun_path()));
    #[cfg(not(windows))]
    let bypass_tun = None;
    NodeStatus { builtin, cli: cli.is_some(), daemon, relay_port, bypass_tun, os: std::env::consts::OS }
}

pub fn node_rename(name: &str) -> Result<(), String> {
    let name = name.trim();
    if !valid_hostname(name) {
        return Err("机器名只能用字母、数字和连字符（最多 63 位，首尾不能是连字符）".into());
    }
    let cli = need_cli()?;
    run_cli(&cli, &["set", &format!("--hostname={name}")], Duration::from_secs(15)).map(|_| ())
}

/// 重新连接（down 再 up）。调用方多半正经 tailnet 连着本机，所以先回应、过一会儿在后台执行。
pub fn node_restart() -> Result<(), String> {
    let cli = need_cli()?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(800));
        let _ = run_cli(&cli, &["down"], Duration::from_secs(20));
        std::thread::sleep(Duration::from_secs(1));
        let _ = run_cli(&cli, &["up"], Duration::from_secs(30));
    });
    Ok(())
}

/// 开关对端中继：开时固定用 RELAY_PORT（内置版安装时已放行防火墙），关时清空。
pub fn node_relay(enabled: bool) -> Result<Option<u16>, String> {
    let cli = need_cli()?;
    let arg = if enabled { format!("--relay-server-port={RELAY_PORT}") } else { "--relay-server-port=".to_string() };
    run_cli(&cli, &["set", &arg], Duration::from_secs(15))?;
    Ok(enabled.then_some(RELAY_PORT))
}

#[cfg(windows)]
fn restart_service_unprivileged(l: &Layout) -> Result<(), String> {
    super::controller::stop_windows_service_unprivileged()?;
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let stopped = run_capture(
            Command::new("sc.exe").args(["query", WIN_SERVICE]),
            Duration::from_secs(2),
        )
        .filter(|o| o.status.success())
        .is_some_and(|o| sc_service_stopped(&String::from_utf8_lossy(&o.stdout)));
        if stopped {
            break;
        }
        if std::time::Instant::now() >= deadline {
            return Err("等待 Tailscale 服务停止超时".into());
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    match start_windows_service_unprivileged() {
        ScStartClass::Started => {
            if wait_daemon_status(l, 20, Duration::from_millis(400)).is_some() {
                Ok(())
            } else {
                Err("Tailscale 服务已重启，但守护进程尚未就绪".into())
            }
        }
        ScStartClass::NeedsElevation(msg) | ScStartClass::Failed(msg) => Err(msg),
    }
}

fn sc_service_stopped(output: &str) -> bool {
    output.lines().any(|line| {
        line.split_once(':').is_some_and(|(field, value)| {
            field.trim() == "STATE" && value.split_whitespace().next() == Some("1")
        })
    })
}

/// 开关 Windows「绕开代理 TUN」：写/删 `%ProgramData%\Cosyee\tailscale\bypass-tun`，
/// 优先执行 `tailscale debug rebind` 立即生效；失败时无提权 `sc.exe stop/start Tailscale` 并等待就绪。
pub fn node_bypass_tun(enabled: bool) -> Result<bool, String> {
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("仅 Windows 支持绕开代理 TUN 开关".into())
    }
    #[cfg(windows)]
    {
        let _guard = take_system_install_busy()?;
        let l = layout().ok_or_else(|| "当前平台不支持系统级 Tailscale".to_string())?;
        let service_path = run_capture(
            Command::new("sc.exe").args(["qc", WIN_SERVICE]),
            Duration::from_secs(5),
        )
        .filter(|o| o.status.success())
        .and_then(|o| parse_sc_binary_path(&String::from_utf8_lossy(&o.stdout)));
        if !service_path.is_some_and(|path| service_path_is_ours(&path, &l.dir)) {
            return Err("找不到 Cosyee 安装的 Tailscale 服务".into());
        }
        write_bypass_tun_at(&windows_bypass_tun_path(), enabled)?;
        if run_cli(&l.cli, &["debug", "rebind"], Duration::from_secs(10)).is_err() {
            restart_service_unprivileged(&l)?;
        }
        Ok(enabled)
    }
}

// ───────────────────── Tauri 命令（仅桌面） ─────────────────────

use super::{
    component, manager, manifest, platform_support, take_busy, take_busy_kind, OkResp,
    TailnetManager, BUSY_INSTALLING, BUSY_LOGGING_IN, MANAGER,
};
use std::sync::Arc;

/// 系统级 tailscaled 是否已装（启动时据此跳过 tsnet 组件，保证一机一节点）。
pub fn is_installed() -> bool {
    layout().as_ref().and_then(installed_version).is_some()
}

fn retired_path(mgr: &TailnetManager) -> PathBuf {
    mgr.install_dir.join("retired-nodes.json")
}

/// 切换到系统级后被登出的旧 tsnet 节点名（供「Tailscale」工具从后台删除）。
pub fn retired_nodes(mgr: &TailnetManager) -> Vec<String> {
    std::fs::read_to_string(retired_path(mgr))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn add_retired_node(mgr: &TailnetManager, name: &str) {
    let mut list = retired_nodes(mgr);
    if !name.is_empty() && !list.iter().any(|n| n == name) {
        list.push(name.to_string());
    }
    if let Ok(t) = serde_json::to_string(&list) {
        let _ = std::fs::write(retired_path(mgr), t);
    }
}

/// 安装系统级之后停用 tsnet 组件：登出旧节点、停进程、关掉开关。返回旧节点名。
fn retire_tsnet(mgr: &Arc<TailnetManager>) -> Option<String> {
    let mut old = None;
    if let Some(info) = mgr.runner.running_info() {
        old = component::fetch_control_status(&info)
            .ok()
            .and_then(|s| s.self_node)
            .map(|n| n.name);
        match component::trigger_logout(&info) {
            Ok(()) => mgr.log("已登出内置组件的旧节点"),
            Err(e) => mgr.log(format!("登出旧节点失败（不影响系统级）：{e}")),
        }
        mgr.runner.stop();
    }
    if mgr.read_current().is_some() && mgr.read_settings().enabled {
        let _ = mgr.set_enabled_setting(false);
    }
    if let Some(n) = &old {
        add_retired_node(mgr, n);
        mgr.log(format!(
            "本机改由系统级 Tailscale 接入；旧节点 {n} 已登出，可在工具箱「Tailscale」里从后台删除"
        ));
    }
    old
}

#[derive(Serialize)]
pub struct SystemStatusResp {
    pub supported: bool,
    #[serde(rename = "unsupportedReason")]
    pub unsupported_reason: Option<String>,
    pub installed: Option<String>,
    pub latest: Option<String>,
    #[serde(rename = "updateAvailable")]
    pub update_available: bool,
    pub running: bool,
    pub daemon: Option<DaemonStatus>,
    pub official: Vec<OfficialClient>,
    /// 有正在运行的官方客户端（安装会被拒绝）
    pub blocked: bool,
    #[serde(rename = "tsnetActive")]
    pub tsnet_active: bool,
    #[serde(rename = "retiredNodes")]
    pub retired_nodes: Vec<String>,
    pub busy: bool,
}

fn support() -> Result<(&'static str, Layout), String> {
    let (key, reason) = platform_support();
    let key = key.ok_or_else(|| reason.unwrap_or_else(|| "当前平台不支持系统级 Tailscale".into()))?;
    if asset_plan(key).is_none() {
        return Err("当前平台不支持系统级 Tailscale".into());
    }
    let l = layout().ok_or("当前平台不支持系统级 Tailscale")?;
    Ok((key, l))
}

#[tauri::command]
pub async fn tailnet_system_status() -> Result<SystemStatusResp, String> {
    let mgr = manager()?;
    tauri::async_runtime::spawn_blocking(move || {
        let busy = mgr.busy.load(std::sync::atomic::Ordering::SeqCst);
        let tsnet_active = mgr.runner.running_info().is_some();
        let retired = retired_nodes(&mgr);
        let (_, l) = match support() {
            Ok(x) => x,
            Err(e) => {
                return SystemStatusResp {
                    supported: false,
                    unsupported_reason: Some(e),
                    installed: None,
                    latest: None,
                    update_available: false,
                    running: false,
                    daemon: None,
                    official: Vec::new(),
                    blocked: false,
                    tsnet_active,
                    retired_nodes: retired,
                    busy,
                }
            }
        };
        let installed = installed_version(&l);
        let daemon = installed.as_ref().and_then(|_| daemon_status(&l));
        let official = detect_official(&l);
        let blocked = !blocking_conflicts(&official).is_empty();
        let latest = mgr.check_cache.lock().ok().and_then(|c| c.latest.clone());
        let update_available = needs_upgrade(&l, installed.as_deref(), latest.as_deref());
        if update_available {
            schedule_auto_upgrade(latest.as_deref());
        }
        SystemStatusResp {
            supported: true,
            unsupported_reason: None,
            installed,
            latest,
            update_available,
            running: daemon.is_some(),
            daemon,
            official,
            blocked,
            tsnet_active,
            retired_nodes: retired,
            busy,
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct SystemInstallResp {
    pub version: String,
    #[serde(rename = "backendState")]
    pub backend_state: Option<String>,
    #[serde(rename = "retiredNode")]
    pub retired_node: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct VersionInfo {
    pub supported: bool,
    pub installed: Option<String>,
    pub latest: Option<String>,
    #[serde(rename = "updateAvailable")]
    pub update_available: bool,
    pub error: Option<String>,
}

/// 查询本机已装系统级 Tailscale 版本与 manifest 最新版（供远程管理 GET /tailnet/version 使用）。
pub fn version_info(local: bool) -> VersionInfo {
    let (_, l) = match support() {
        Ok(x) => x,
        Err(e) => {
            return VersionInfo {
                supported: false,
                installed: None,
                latest: None,
                update_available: false,
                error: Some(e),
            };
        }
    };
    let installed = installed_version(&l);
    match manifest::fetch_verified_manifest_with_log(|_| {}) {
        Ok(m) => {
            let update_available =
                installed.is_none() || needs_upgrade(&l, installed.as_deref(), Some(&m.version));
            // 远端查询不触发升级，也不更新 GUI 用于自动升级的缓存。
            if local {
                if let Some(mgr) = MANAGER.get() {
                    if let Ok(mut c) = mgr.check_cache.lock() {
                        c.latest = Some(m.version.clone());
                        c.checked_at = Some(super::now_millis());
                    }
                }
                if installed.is_some() && update_available {
                    schedule_auto_upgrade(Some(&m.version));
                }
            }
            VersionInfo {
                supported: true,
                installed,
                latest: Some(m.version),
                update_available,
                error: None,
            }
        }
        Err(e) => {
            let cached = MANAGER
                .get()
                .and_then(|mgr| mgr.check_cache.lock().ok().and_then(|c| c.latest.clone()));
            let update_available = needs_upgrade(&l, installed.as_deref(), cached.as_deref());
            VersionInfo {
                supported: true,
                installed,
                latest: cached,
                update_available,
                error: Some(e),
            }
        }
    }
}

struct SystemBusyGuard {
    lock: Option<std::fs::File>,
}

impl Drop for SystemBusyGuard {
    fn drop(&mut self) {
        drop(self.lock.take());
        SYSTEM_INSTALL_BUSY.store(false, Ordering::SeqCst);
    }
}

fn take_system_install_busy() -> Result<SystemBusyGuard, String> {
    const BUSY: &str = "另一个系统级 Tailscale 操作正在进行";
    if SYSTEM_INSTALL_BUSY.swap(true, Ordering::SeqCst) {
        return Err(BUSY.into());
    }
    let mut guard = SystemBusyGuard { lock: None };
    // 桌面端和 7879 守护进程共用同一把锁，避免并行替换系统文件。
    let dir = crate::config::cosyee_home().join("tailnet");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 Tailscale 操作锁目录失败：{e}"))?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("system.lock"))
        .map_err(|e| format!("打开 Tailscale 操作锁失败：{e}"))?;
    match lock.try_lock() {
        Ok(()) => guard.lock = Some(lock),
        Err(std::fs::TryLockError::WouldBlock) => return Err(BUSY.into()),
        Err(e) => return Err(format!("获取 Tailscale 操作锁失败：{e}")),
    }
    Ok(guard)
}

const INSTALL_LOG_MAX_BYTES: usize = 200 * 1024;
static INSTALL_LOG_LOCK: Mutex<()> = Mutex::new(());

/// 追加一行到安装日志文件，超过 `max_bytes` 时从头部按换行边界截断保留尾部最近内容。
fn append_install_log_with_limit(path: &Path, line: &str, max_bytes: usize) {
    use std::io::Write;
    let _g = INSTALL_LOG_LOCK.lock();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let now = chrono::Utc::now();
    let entry = format!("[{}] {}\n", now.format("%Y-%m-%d %H:%M:%SZ"), line.trim_end());
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = f.write_all(entry.as_bytes());
    }
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() as usize <= max_bytes {
        return;
    }
    let Ok(bytes) = std::fs::read(path) else {
        return;
    };
    if bytes.len() <= max_bytes {
        return;
    }
    let cut = bytes.len() - max_bytes;
    let start = if bytes[cut - 1] == b'\n' {
        cut
    } else {
        bytes[cut..].iter().position(|&b| b == b'\n')
            .map_or(bytes.len(), |p| cut + p + 1)
    };
    let _ = std::fs::write(path, &bytes[start..]);
}

fn install_log_path(mgr: Option<&Arc<TailnetManager>>) -> PathBuf {
    match mgr {
        Some(m) => m.install_dir.join("install.log"),
        None => crate::config::cosyee_home().join("tailnet").join("install.log"),
    }
}

// 和 system.lock 共用目录，GUI 与无 Tauri App 的守护进程都能找到同一份记录。
#[derive(Serialize, serde::Deserialize)]
struct AutoUpgrade {
    version: String,
    at: u64,
    result: String,
}

const AUTO_UPGRADE_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const RETRYABLE: &str = "preflight_failed: ";

fn auto_upgrade_failure(stage: &str, error: &str) -> String {
    if stage == "pending" {
        format!("failed: {error}")
    } else {
        format!("{RETRYABLE}{error}")
    }
}

fn should_auto_upgrade(target: &str, previous: Option<&AutoUpgrade>, now: u64) -> bool {
    let Some(p) = previous else { return true };
    manifest::is_newer_version(target, &p.version)
        || (target == p.version
            && (p.result == "preparing" || p.result.starts_with(RETRYABLE))
            && now.saturating_sub(p.at) >= AUTO_UPGRADE_INTERVAL.as_millis() as u64)
}

fn auto_upgrade_path() -> PathBuf {
    crate::config::cosyee_home().join("tailnet").join("auto-upgrade.json")
}

fn read_attempt(path: &Path) -> std::io::Result<Option<AutoUpgrade>> {
    match std::fs::read(path) {
        Ok(data) => Ok(Some(serde_json::from_slice(&data)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn save_attempt(path: &Path, attempt: &AutoUpgrade) -> std::io::Result<()> {
    crate::config::write_atomic(path, &serde_json::to_vec(attempt)?)
}

// 清单网络请求独立于控制器轮询，启动时及之后每 6 小时检查一次。
pub fn start_auto_upgrade_checks() {
    tauri::async_runtime::spawn(async {
        loop {
            let _ = tauri::async_runtime::spawn_blocking(|| {
                if is_installed() {
                    version_info(true);
                }
            }).await;
            tokio::time::sleep(AUTO_UPGRADE_INTERVAL).await;
        }
    });
}

pub fn schedule_auto_upgrade(latest: Option<&str>) {
    let Some(target) = latest else { return };
    let path = auto_upgrade_path();
    // 从本轮检查计时，后台任务排队不能让下一轮差几毫秒而错过重试。
    let now = super::now_millis();
    if read_attempt(&path).is_ok_and(|p| !should_auto_upgrade(target, p.as_ref(), now)) {
        return;
    }
    let target = target.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = auto_upgrade(&path, &target, now) {
            let log = install_log_path(MANAGER.get());
            append_install_log_with_limit(&log, &format!("自动更新 {target} 失败：{e}"), INSTALL_LOG_MAX_BYTES);
        }
    });
}

fn auto_upgrade(path: &Path, target: &str, now: u64) -> Result<(), String> {
    let _guard = take_system_install_busy()?;
    let previous = read_attempt(path).map_err(|e| e.to_string())?;
    if !should_auto_upgrade(target, previous.as_ref(), now) {
        return Ok(());
    }
    let (_, l) = support()?;
    let Some(cur) = installed_version(&l) else { return Ok(()) };
    if manifest::is_newer_version(&cur, target) || !needs_upgrade(&l, Some(&cur), Some(target)) {
        return Ok(());
    }
    let mut attempt = AutoUpgrade {
        version: target.to_owned(),
        at: now,
        result: "preparing".into(),
    };
    save_attempt(path, &attempt).map_err(|e| e.to_string())?;
    let result = install_locked(MANAGER.get(), Some(&mut attempt));
    attempt.result = match result {
        Ok(_) => "success".into(),
        Err(e) => auto_upgrade_failure(&attempt.result, &e),
    };
    save_attempt(path, &attempt).map_err(|e| e.to_string())
}

/// 安装或升级的核心阻塞流程（Tauri 命令与远程管理 POST /tailnet/upgrade 共用）。
pub fn install_or_upgrade_blocking(mgr: Option<&Arc<TailnetManager>>) -> Result<SystemInstallResp, String> {
    let _guard = take_system_install_busy()?;
    install_locked(mgr, None)
}

fn install_locked(
    mgr: Option<&Arc<TailnetManager>>,
    auto: Option<&mut AutoUpgrade>,
) -> Result<SystemInstallResp, String> {
    let log_path = install_log_path(mgr);
    let log = |msg: &str| {
        if let Some(m) = mgr {
            m.log(msg);
        }
        append_install_log_with_limit(&log_path, msg, INSTALL_LOG_MAX_BYTES);
    };
    let is_upgrade = layout().as_ref().and_then(installed_version).is_some();
    let action = if is_upgrade { "更新" } else { "安装" };
    let res = install_or_upgrade_inner(mgr, &log, auto);
    if let Err(ref e) = res {
        log(&format!("{action}失败：{e}"));
    }
    res
}

fn install_or_upgrade_inner(
    mgr: Option<&Arc<TailnetManager>>,
    log: &dyn Fn(&str),
    auto: Option<&mut AutoUpgrade>,
) -> Result<SystemInstallResp, String> {
    let _mgr_guard = match mgr {
        Some(m) => Some(take_busy_kind(m, BUSY_INSTALLING)?),
        None => None,
    };

    let (key, l) = support()?;
    let plan = asset_plan(key).ok_or("当前平台不支持系统级 Tailscale")?;
    let current = installed_version(&l);
    let action = if current.is_some() { "更新" } else { "安装" };
    match &current {
        Some(cur) => log(&format!("开始更新系统级 Tailscale（当前版本 {cur}）")),
        None => log("开始安装系统级 Tailscale"),
    }

    let official = detect_official(&l);
    let blocking = blocking_conflicts(&official);
    if !blocking.is_empty() {
        return Err(conflict_message(&blocking));
    }

    log("正在获取并校验组件清单（Ed25519）...");
    let m = manifest::fetch_verified_manifest_with_log(|line| log(&line))?;
    if auto.as_ref().is_some_and(|a| a.version != m.version) {
        return Err("组件清单版本已变化，等待下次检查".into());
    }
    match &current {
        Some(cur) => log(&format!("开始更新系统级 Tailscale（{cur} → {}）", m.version)),
        None => log(&format!("开始安装系统级 Tailscale（未安装 → {}）", m.version)),
    }
    if let Some((missing, _)) = plan.iter().find(|(k, _)| !m.assets.contains_key(*k)) {
        return Err(format!("版本 {} 还没有系统级 Tailscale 产物（缺 {missing}）", m.version));
    }
    if let Some(m_mgr) = mgr {
        if let Ok(mut c) = m_mgr.check_cache.lock() {
            c.latest = Some(m.version.clone());
            c.checked_at = Some(super::now_millis());
        }
    }

    let work_base = mgr
        .map(|m| m.install_dir.join("system"))
        .unwrap_or_else(|| std::env::temp_dir().join("cosyee-tailnet-system"));
    let work = work_dir(&work_base)?;
    let progress = work.join(PROGRESS_FILE);
    let result = (|| -> Result<(), String> {
        let mut staged = Vec::new();
        for (k, name) in &plan {
            let file = manifest::download_and_install_asset(
                &work, k, &m.version, &m.assets[*k], |line| log(&line),
            )?;
            staged.push((work.join(file), *name));
        }
        if kill_active_login_if_any() {
            log("已结束进行中的 Tailscale 登录进程");
        }
        log("请在弹出的系统授权框里确认（只需一次）...");
        let script = if cfg!(windows) {
            windows_install_script(&staged, &l, &m.version, &work.join("done.txt"), &progress)
        } else {
            macos_install_script(&staged[0].0, &m.version, &std::env::var("USER").unwrap_or_default(), &progress)
        };
        run_elevated_inner(&script, &work, |line| log(line), auto)
    })();
    let _ = std::fs::remove_dir_all(&work);
    result?;

    // 安装/升级后轮询等守护进程就绪（最多约 30 秒）
    log("等待 Tailscale 服务就绪...");
    let state = wait_daemon_status(&l, 60, Duration::from_millis(500)).map(|s| s.backend_state);
    if state.is_none() {
        log("等待 Tailscale 服务就绪超时（守护进程暂未响应）");
    }
    clear_auto_start_elevation_flag();
    let retired_node = mgr.and_then(retire_tsnet);
    log(&format!("系统级 Tailscale {} 已{action}（UDP {UDP_PORT}）", m.version));
    Ok(SystemInstallResp {
        version: m.version,
        backend_state: state,
        retired_node,
    })
}

/// 远程管理接口（POST /tailnet/upgrade）调用的升级入口：无需 Tauri App 即可执行（daemon 模式同样可用）。
pub fn upgrade_remote() -> Result<SystemInstallResp, String> {
    install_or_upgrade_blocking(MANAGER.get())
}

/// 安装或升级（同一流程）：校验清单 → 下载到暂存目录 → 一次提权替换并启动服务 → 停用 tsnet 组件。
#[tauri::command]
pub async fn tailnet_system_install() -> Result<SystemInstallResp, String> {
    let mgr = manager()?;
    tauri::async_runtime::spawn_blocking(move || install_or_upgrade_blocking(Some(&mgr)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn tailnet_system_uninstall(keep_state: bool) -> Result<OkResp, String> {
    let mgr = manager()?;
    let guard = take_busy(&mgr)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _g = guard;
        #[cfg(windows)]
        let _sys_guard = take_system_install_busy()?;
        let (_, l) = support()?;
        if installed_version(&l).is_none() {
            return Err("系统级 Tailscale 未安装".into());
        }
        let work = work_dir(&mgr.install_dir.join("system"))?;
        let progress = work.join(PROGRESS_FILE);
        let script = if cfg!(windows) {
            windows_uninstall_script(&l, keep_state, &work.join("done.txt"), &progress)
        } else {
            macos_uninstall_script(keep_state, &progress)
        };
        if kill_active_login_if_any() {
            mgr.log("已结束进行中的 Tailscale 登录进程");
        }
        mgr.log("请在弹出的系统授权框里确认卸载...");
        let r = run_elevated(&script, &work, |line| mgr.log(line));
        let _ = std::fs::remove_dir_all(&work);
        if let Err(e) = r {
            mgr.log(format!("卸载系统级 Tailscale 失败：{e}"));
            return Err(e);
        }
        mgr.log(if keep_state {
            "系统级 Tailscale 已卸载（保留了登录状态）"
        } else {
            "系统级 Tailscale 已卸载，登录状态已清除"
        });
        Ok(OkResp { ok: true })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct SystemLoginResp {
    #[serde(rename = "authURL")]
    pub auth_url: Option<String>,
    pub opened: bool,
}

/// 阻塞触发系统级登录并打开浏览器（供 tailnet_system_login 和 tailnet_unified_login 共用）。
pub async fn login_and_open(app: &tauri::AppHandle, mgr: Arc<TailnetManager>) -> Result<SystemLoginResp, String> {
    use tauri_plugin_opener::OpenerExt;
    let mgr_open = mgr.clone();
    let url = tauri::async_runtime::spawn_blocking(move || {
        mgr.log("开始登录系统级 Tailscale...");
        let _guard = take_busy_kind(&mgr, BUSY_LOGGING_IN)
            .inspect_err(|e| mgr.log(format!("系统级 Tailscale 登录失败：{e}")))?;
        let (_, l) = support()
            .inspect_err(|e| mgr.log(format!("系统级 Tailscale 登录失败：{e}")))?;
        if installed_version(&l).is_none() {
            let msg = "系统级 Tailscale 未安装".to_string();
            mgr.log(format!("系统级 Tailscale 登录失败：{msg}"));
            return Err(msg);
        }
        if daemon_status(&l).is_none() {
            mgr.log("登录前检测到系统级 Tailscale 服务未运行，正在尝试启动...");
            ensure_running_blocking(Some(&mgr), true)?;
        }
        mgr.log("正在获取系统级 Tailscale 登录链接...");
        let url = start_login(&l).inspect_err(|e| mgr.log(format!("获取系统级 Tailscale 登录链接失败：{e}")))?;
        if url.is_some() {
            mgr.log("已生成系统级 Tailscale 登录链接");
        } else {
            mgr.log("系统级 Tailscale 已登录，无需重新认证");
        }
        Ok::<_, String>(url)
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut opened = false;
    if let Some(u) = &url {
        match app.opener().open_url(u, None::<&str>) {
            Ok(()) => {
                opened = true;
                mgr_open.log("已打开系统浏览器，请在浏览器中完成 Tailscale 登录");
            }
            Err(e) => {
                mgr_open.log(format!("打开系统浏览器失败（请手动访问链接）：{e}"));
            }
        }
    }
    Ok(SystemLoginResp { auth_url: url, opened })
}

/// 登录：返回登录链接（前端用系统浏览器打开）；已登录时 authURL 为空；opened 指示系统浏览器是否成功拉起。
#[tauri::command]
pub async fn tailnet_system_login(app: tauri::AppHandle) -> Result<SystemLoginResp, String> {
    let mgr = manager()?;
    login_and_open(&app, mgr).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostname_rules() {
        for ok in ["a", "cosyee-win", "Mac-mini-2", &"x".repeat(63)] {
            assert!(valid_hostname(ok), "{ok}");
        }
        for bad in ["", "-a", "a-", "a.b", "a b", "名字", &"x".repeat(64), "a;rm"] {
            assert!(!valid_hostname(bad), "{bad}");
        }
    }

    #[test]
    fn relay_port_from_prefs() {
        assert_eq!(parse_relay_port(r#"{"RelayServerPort":41642,"Hostname":"x"}"#), Some(41642));
        assert_eq!(parse_relay_port(r#"{"Hostname":"x"}"#), None);
        assert_eq!(parse_relay_port(r#"{"RelayServerPort":70000}"#), None);
        assert_eq!(parse_relay_port("not json"), None);
    }

    #[test]
    fn windows_scripts_manage_relay_firewall_rule() {
        let l = win();
        let inst = windows_install_script(
            &[],
            &l,
            "1.2.0",
            Path::new(r"C:\t\done.txt"),
            Path::new(r"C:\t\progress.txt"),
        );
        assert!(inst.contains("'Cosyee Tailscale Relay UDP 41642'"));
        assert!(inst.contains("-LocalPort 41642"));
        let un = windows_uninstall_script(
            &l,
            true,
            Path::new(r"C:\t\done.txt"),
            Path::new(r"C:\t\progress.txt"),
        );
        assert!(un.contains("-DisplayName 'Cosyee Tailscale Relay UDP 41642' -ErrorAction SilentlyContinue | Remove-NetFirewallRule"));
    }

    fn win() -> Layout {
        windows_layout(Path::new(r"C:\Program Files"))
    }

    #[test]
    fn layouts_match_server_cli_paths() {
        // server/src/tailnet/cli.ts builtinTailscalePath
        assert_eq!(win().cli, PathBuf::from(r"C:\Program Files\Cosyee\tailscale\tailscale.exe"));
        assert_eq!(macos_layout().cli, PathBuf::from("/usr/local/bin/tailscale"));
        assert_eq!(macos_layout().daemon, PathBuf::from("/usr/local/bin/tailscaled"));
    }

    #[test]
    fn asset_plan_per_platform() {
        let w = asset_plan("windows-x64").unwrap();
        assert_eq!(w.iter().map(|x| x.1).collect::<Vec<_>>(), ["tailscaled.exe", "tailscale.exe", "wintun.dll"]);
        assert_eq!(asset_plan("macos-universal").unwrap(), vec![("system-macos-universal", "tailscaled")]);
        assert!(asset_plan("android-arm64").is_none());
    }

    #[test]
    fn sc_output_parsing() {
        let qc = "[SC] QueryServiceConfig SUCCESS\r\n\r\nSERVICE_NAME: Tailscale\r\n        TYPE               : 10  WIN32_OWN_PROCESS\r\n        BINARY_PATH_NAME   : \"C:\\Program Files\\Tailscale\\tailscaled.exe\"\r\n";
        assert_eq!(parse_sc_binary_path(qc).as_deref(), Some("\"C:\\Program Files\\Tailscale\\tailscaled.exe\""));
        assert!(parse_sc_running("        STATE              : 4  RUNNING \r\n"));
        assert!(!parse_sc_running("        STATE              : 1  STOPPED \r\n"));
    }

    #[test]
    fn service_ownership() {
        let d = win().dir;
        assert!(service_path_is_ours(r#""C:\Program Files\Cosyee\tailscale\tailscaled.exe""#, &d));
        assert!(service_path_is_ours(r"c:\program files\cosyee\tailscale\tailscaled.exe", &d));
        assert!(!service_path_is_ours(r#""C:\Program Files\Tailscale\tailscaled.exe""#, &d));
        assert!(!service_path_is_ours(r"C:\Program Files\Cosyee\tailscale-evil\x.exe", &d));
    }

    #[test]
    fn windows_official_detection() {
        let d = win().dir;
        let official_qc = "BINARY_PATH_NAME   : \"C:\\Program Files\\Tailscale\\tailscaled.exe\"";
        let ours_qc = "BINARY_PATH_NAME   : \"C:\\Program Files\\Cosyee\\tailscale\\tailscaled.exe\"";
        let running = "STATE              : 4  RUNNING";
        let gui = "\"tailscale-ipn.exe\",\"1234\",\"Console\",\"1\",\"40,000 K\"";
        let none = "INFO: No tasks are running which match the specified criteria.";

        let r = windows_official(gui, Some(official_qc), Some(running), &d);
        assert_eq!(r.iter().map(|c| c.kind.as_str()).collect::<Vec<_>>(), ["service", "app"]);
        assert!(r[0].running);
        assert_eq!(blocking_conflicts(&r).len(), 2);

        // 官方服务已停但仍注册：同名服务冲突，仍要阻止
        let r = windows_official(none, Some(official_qc), Some("STATE : 1  STOPPED"), &d);
        assert_eq!(r.len(), 1);
        assert!(!r[0].running);
        assert_eq!(blocking_conflicts(&r).len(), 1);

        // 我们自己的服务不算冲突
        assert!(windows_official(none, Some(ours_qc), Some(running), &d).is_empty());
        assert!(windows_official(none, None, None, &d).is_empty());
    }

    #[test]
    fn macos_official_detection() {
        let ps = "/sbin/launchd\n/opt/homebrew/opt/tailscale/bin/tailscaled\n/usr/sbin/sshd\n";
        let r = macos_official(ps, false, true, false);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].kind, "homebrew");
        assert!(r[0].running);
        assert_eq!(blocking_conflicts(&r).len(), 1);

        // brew 服务已停：只提醒，不阻止
        let r = macos_official("/sbin/launchd\n", false, true, false);
        assert!(!r[0].running);
        assert!(blocking_conflicts(&r).is_empty());

        // App 在跑（网络扩展进程）
        let ps = "/Applications/Tailscale.app/Contents/MacOS/Tailscale\n/Library/SystemExtensions/X/io.tailscale.ipn.macsys.network-extension.systemextension/Contents/MacOS/io.tailscale.ipn.macsys.network-extension\n";
        let r = macos_official(ps, true, false, false);
        assert_eq!(r[0].kind, "app");
        assert!(r[0].running);

        // 我们自己的 tailscaled 不算
        assert!(macos_official("/usr/local/bin/tailscaled\n", false, false, false).is_empty());
        let msg = conflict_message(&blocking_conflicts(&macos_official(
            "/opt/homebrew/bin/tailscaled\n",
            false,
            false,
            false,
        )));
        assert!(msg.contains("brew services stop tailscale"));
    }

    #[test]
    fn status_json_parsing() {
        let j = r#"{"BackendState":"Running","AuthURL":"","Self":{"HostName":"home-server","TailscaleIPs":["100.64.0.2","fd7a::2"]},"CurrentTailnet":{"Name":"a@b.c"}}"#;
        let s = parse_status_json(j).unwrap();
        assert_eq!(s.backend_state, "Running");
        assert_eq!(s.name, "home-server");
        assert_eq!(s.ips, ["100.64.0.2", "fd7a::2"]);
        assert_eq!(s.tailnet.as_deref(), Some("a@b.c"));
        assert_eq!(s.auth_url, None);
        let s = parse_status_json(r#"{"BackendState":"NeedsLogin","AuthURL":"https://login.tailscale.com/a/xyz","Self":null}"#).unwrap();
        assert_eq!(s.auth_url.as_deref(), Some("https://login.tailscale.com/a/xyz"));
        assert!(parse_status_json("not json").is_none());
    }

    #[test]
    fn auth_url_extraction() {
        assert_eq!(
            extract_auth_url("To authenticate, visit:\n\n\thttps://login.tailscale.com/a/1f2e3d4c.").as_deref(),
            Some("https://login.tailscale.com/a/1f2e3d4c")
        );
        // ANSI 颜色/下划线、引号、括号、尾随标点
        assert_eq!(
            extract_auth_url("\x1b[32mVisit (\x1b[4mhttps://login.tailscale.com/a/abc123\x1b[0m);\x1b[0m").as_deref(),
            Some("https://login.tailscale.com/a/abc123")
        );
        assert_eq!(
            extract_auth_url("Open \"https://login.tailscale.com/a/q9w8e7\",").as_deref(),
            Some("https://login.tailscale.com/a/q9w8e7")
        );
        assert_eq!(
            extract_auth_url("\x1b]8;;https://login.tailscale.com/a/osc\x07<https://login.tailscale.com/a/osc>\x1b]8;;\x07。").as_deref(),
            Some("https://login.tailscale.com/a/osc")
        );
        assert_eq!(extract_auth_url("Success."), None);
    }

    #[test]
    fn installed_version_requires_both_daemon_and_cli() {
        let dir = std::env::temp_dir().join(format!("cosyee-sys-ver-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let l = Layout {
            daemon: dir.join("tailscaled.exe"),
            cli: dir.join("tailscale.exe"),
            version_file: dir.join("version.txt"),
            dir: dir.clone(),
        };
        std::fs::write(&l.version_file, "1.82.0\n").unwrap();
        std::fs::write(&l.daemon, b"d").unwrap();
        // 缺少 tailscale.exe 时应视为未完整安装
        assert_eq!(installed_version(&l), None);
        std::fs::write(&l.cli, b"c").unwrap();
        assert_eq!(installed_version(&l).as_deref(), Some("1.82.0"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn login_outcome_never_claims_logged_in_wrongly() {
        let st = |state: &str, url: Option<&str>| DaemonStatus {
            backend_state: state.into(),
            auth_url: url.map(str::to_string),
            ..Default::default()
        };
        assert_eq!(login_outcome(Some(&st("NeedsLogin", Some("https://login.tailscale.com/a/x"))), true, &[]), Ok(Some("https://login.tailscale.com/a/x".into())));
        assert_eq!(login_outcome(Some(&st("Running", None)), true, &[]), Ok(None));
        let e = login_outcome(Some(&st("NeedsLogin", None)), true, &["Access denied: profile access denied".into()]).unwrap_err();
        assert!(e.contains("NeedsLogin") && e.contains("Access denied") && e.contains("管理员"), "{e}");
        let e = login_outcome(Some(&st("NoState", None)), false, &[]).unwrap_err();
        assert!(e.contains("controlplane.tailscale.com"), "{e}");
        assert!(login_outcome(None, true, &[]).is_err());
    }

    #[test]
    fn quoting() {
        assert_eq!(ps_quote("C:\\it's"), "'C:\\it''s'");
        assert_eq!(sh_quote("/tmp/a'b"), r"'/tmp/a'\''b'");
        assert_eq!(applescript_quote(r#"/bin/sh '/a "b"'"#), r#""/bin/sh '/a \"b\"'""#);
    }

    #[test]
    fn windows_install_script_contents() {
        let l = win();
        let staged = vec![
            (PathBuf::from(r"C:\Users\o'neil\AppData\tmp\tailscaled.exe"), "tailscaled.exe"),
            (PathBuf::from(r"C:\tmp\wintun.dll"), "wintun.dll"),
        ];
        let s = windows_install_script(
            &staged,
            &l,
            "1.2.0",
            Path::new(r"C:\tmp\done.txt"),
            Path::new(r"C:\tmp\progress.txt"),
        );
        // 进度函数与 $dir 前缀匹配（末尾带反斜杠，避免误匹配 tailscale-evil 等兄弟目录）
        assert!(s.contains(r"$progress = 'C:\tmp\progress.txt'"));
        assert!(s.contains("Add-Content -LiteralPath $progress -Value $m -Encoding utf8"));
        assert!(s.contains(r"$dir = 'C:\Program Files\Cosyee\tailscale'"));
        assert!(s.contains(r"$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()"));
        assert!(s.contains("$_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($dirPrefix)"));
        // Copy-WithRetry：最多重试 5 次、间隔 1 秒、重试前清进程、最终失败附仍占用进程名
        assert!(s.contains("Copy-Item -Force -LiteralPath $src -Destination $dst"));
        assert!(s.contains("$maxRetries = 5"));
        assert!(s.contains("Start-Sleep -Seconds 1"));
        assert!(s.contains("Get-DirProcessNames"));
        assert!(s.contains("仍被占用："));
        assert!(s.contains(r"Copy-WithRetry -src 'C:\Users\o''neil\AppData\tmp\tailscaled.exe' -dst (Join-Path $dir 'tailscaled.exe') -name 'tailscaled.exe'"));
        assert!(s.contains("install-system-daemon"));
        assert!(s.contains("-DisplayName 'Cosyee Tailscale UDP 41641' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 41641"));
        assert!(s.contains("-Value '1.2.0'"));
        let (body, remainder) = s.split_once("\n} catch {\n").unwrap();
        let (catch_block, cleanup) = remainder.split_once("\n}\nStep '清理旧备份文件'").unwrap();
        let (_, body) = body.split_once("\ntry {\n").unwrap();
        let clean_stale = body.find("Remove-StaleOldFiles").unwrap();
        let stop = body.find("Stop-Service").unwrap();
        let kill_step = body.find("Step '结束占用目录的残留进程'").unwrap();
        let kill_call = body.find("Stop-DirProcesses").unwrap();
        let copy_first = body.find("Copy-WithRetry").unwrap();
        let copy_last = body.rfind("Copy-WithRetry").unwrap();
        let backup_ver = body.find("Backup-Target $versionFile 'version.txt'").unwrap();
        let write_ver = body.find("Set-Content -LiteralPath $versionFile").unwrap();
        let write_ok = body.find("Set-Content -LiteralPath $done -Value 'ok'").unwrap();
        let auto = body.find("Set-Service -Name 'Tailscale' -StartupType Automatic").unwrap();
        let sdset = body.find("& sc.exe sdset 'Tailscale' $newSddl").unwrap();
        let icacls = body.find("& icacls.exe $cfgDir /grant '*S-1-5-32-545:(OI)(CI)M'").unwrap();
        let start = body.find("Start-Service").unwrap();
        assert!(clean_stale < stop && stop < kill_step && kill_step < kill_call && kill_call < copy_first);
        assert!(copy_last < auto && start < backup_ver && backup_ver < write_ver && write_ver < write_ok);
        assert!(auto < sdset && sdset < icacls && icacls < start);
        assert_eq!(cleanup.trim(), "Remove-StaleOldFiles");
        assert!(s.contains("Rename-Item -LiteralPath $dst -NewName (Split-Path -Leaf $bak)"));
        let fn_body = s.split("function Copy-WithRetry").nth(1).unwrap();
        let backup_pos = fn_body.find("Backup-Target $dst $name").unwrap();
        let copy_item_pos = fn_body.find("Copy-Item -Force -LiteralPath $src -Destination $dst").unwrap();
        assert!(backup_pos < copy_item_pos);
        assert!(s.contains(r#"$bak = "$dst.old""#));
        assert!(s.contains(r#"$bak = "$dst.old.$n""#));
        // catch 块：删除已复制新文件 → 恢复 .old → 尝试 Start-Service → 写 done.txt=error
        let rm_copied = catch_block.find("Remove-Item -Force -LiteralPath $p").unwrap();
        let restore_old = catch_block.find("Rename-Item -LiteralPath $b.Backup").unwrap();
        let restart_svc = catch_block.find("Start-Service -Name 'Tailscale'").unwrap();
        let write_err = catch_block.find("Set-Content -LiteralPath $done -Value ('error: ' + $errMsg)").unwrap();
        assert!(rm_copied < restore_old && restore_old < restart_svc && restart_svc < write_err);
        // 官方服务时拒绝
        assert!(s.contains("请先卸载官方客户端"));
        // 设自动启动与普通用户启停 ACE
        assert!(s.contains("'(A;;RPWPLCRC;;;AU)'"));
        assert!(s.contains("& sc.exe sdshow 'Tailscale'"));
        // catch 块同样记录失败进度
        assert!(catch_block.contains("Step ('执行失败：' + $errMsg)"));
    }

    #[test]
    fn windows_start_service_script_contents() {
        let l = win();
        let s = windows_start_service_script(
            &l,
            Path::new(r"C:\tmp\done.txt"),
            Path::new(r"C:\tmp\progress.txt"),
        );
        assert!(s.contains(r"$progress = 'C:\tmp\progress.txt'"));
        assert!(s.contains(r"$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()"));
        assert!(s.contains("Step '清理残留的旧备份文件'"));
        assert!(s.contains("-Filter '*.old*'"));
        assert!(s.contains("Step '检查 Tailscale 服务状态'"));
        assert!(s.contains("Step '启动 Tailscale 服务'"));
        assert!(s.contains("请先卸载官方客户端"));
        assert!(s.contains("install-system-daemon"));
        assert!(s.contains("Set-Service -Name 'Tailscale' -StartupType Automatic"));
        assert!(s.contains("'(A;;RPWPLCRC;;;AU)'"));
        assert!(s.contains("& sc.exe sdshow 'Tailscale'"));
        assert!(s.contains("& sc.exe sdset 'Tailscale' $newSddl"));
        assert!(s.contains("& icacls.exe $cfgDir /grant '*S-1-5-32-545:(OI)(CI)M'"));
        let auto = s.find("StartupType Automatic").unwrap();
        let sdset = s.find("sc.exe sdset").unwrap();
        let icacls = s.find("icacls.exe $cfgDir").unwrap();
        let start = s.find("Start-Service -Name 'Tailscale'").unwrap();
        assert!(auto < sdset && sdset < icacls && icacls < start);
    }

    #[test]
    fn parses_cosyee_versions() {
        let out_121 = "1.106.1\n  long version: 1.106.1-cosyee1.2.1\n  go version: go1.27.4\n";
        let out_120 = "1.106.1\n  long version: 1.106.1-cosyee1.2.0\n  go version: go1.27.4\n";
        let out_official = "1.82.0\n  tailscale commit: abcdef\n  go version: go1.24.0\n";
        assert_eq!(parse_cosyee_version(out_121).as_deref(), Some("1.2.1"));
        assert_eq!(parse_cosyee_version(out_120).as_deref(), Some("1.2.0"));
        assert_eq!(parse_cosyee_version("1.106.1-cosyee-1.2.3-rc.1"), Some("1.2.3-rc.1".into()));
        assert_eq!(parse_cosyee_version(out_official), None);

    }

    #[test]
    fn auto_upgrade_attempts_each_version_once() {
        assert!(should_auto_upgrade("1.3.0", None, 0));
        for result in [
            "pending".into(),
            "success".into(),
            auto_upgrade_failure("pending", "UAC cancelled"),
            auto_upgrade_failure("pending", "install"),
        ] {
            let previous = AutoUpgrade { version: "1.3.0".into(), at: 1, result };
            assert!(!should_auto_upgrade("1.3.0", Some(&previous), u64::MAX));
            assert!(!should_auto_upgrade("1.2.1", Some(&previous), u64::MAX));
            assert!(should_auto_upgrade("1.3.1", Some(&previous), 1));
        }
    }

    #[test]
    fn auto_upgrade_retries_preflight_only_after_six_hours() {
        let at = 123;
        let next = at + 6 * 60 * 60 * 1000;
        for result in [
            "preparing".into(),
            auto_upgrade_failure("preparing", "download"),
            auto_upgrade_failure("preparing", "timeout"),
            auto_upgrade_failure("preparing", "signature"),
        ] {
            let p = AutoUpgrade { version: "1.3.0".into(), at, result };
            assert!(!should_auto_upgrade("1.3.0", Some(&p), at - 1));
            assert!(!should_auto_upgrade("1.3.0", Some(&p), next - 1));
            assert!(should_auto_upgrade("1.3.0", Some(&p), next));
            assert!(should_auto_upgrade("1.3.1", Some(&p), at));
            assert!(!should_auto_upgrade("1.2.1", Some(&p), next));
        }
    }

    #[test]
    fn needs_upgrade_checks_manifest_and_each_binary() {
        let v120 = Some("1.2.0");
        let v121 = Some("1.2.1");
        let cases = [
            (None, v121, None, None, false),
            (v120, v121, v120, v120, true),
            (v120, Some("1.3.0"), v121, v120, true),
            (v121, v121, v121, v121, false),
            (v121, v120, v121, v121, false),
            (v120, v120, v121, v120, true),
            (v121, v121, v121, v120, true),
            (v120, None, v121, v121, true),
            (v120, None, v121, None, true),
            (v120, None, None, v121, true),
            (v120, None, None, v120, false),
            (v120, None, None, None, false),
        ];
        for (installed, latest, daemon, cli, expected) in cases {
            assert_eq!(upgrade_needed(installed, latest, daemon, cli), expected,
                "installed={installed:?}, latest={latest:?}, daemon={daemon:?}, cli={cli:?}");
        }
        assert!(!needs_upgrade(&win(), None, v121));
        assert!(needs_upgrade(&win(), v120, v121));
    }

    #[test]
    fn sc_stopped_uses_service_state_code() {
        assert!(sc_service_stopped("        STATE : 1  STOPPED"));
        assert!(!sc_service_stopped("        STATE : 3  STOP_PENDING"));
        assert!(!sc_service_stopped("        WIN32_EXIT_CODE : 1  (0x1)"));
    }

    #[test]
    fn install_log_appends_and_rotates() {
        let dir = std::env::temp_dir().join(format!("cosyee-install-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let log_file = dir.join("tailnet").join("install.log");
        for i in 0..40 {
            append_install_log_with_limit(&log_file, &format!("step-{i:02}: {}", "x".repeat(40)), 512);
        }
        let content = std::fs::read_to_string(&log_file).unwrap();
        assert!(content.len() <= 512, "rotated len={}", content.len());
        assert!(content.contains("step-39:"), "latest entry preserved");
        assert!(!content.contains("step-00:"), "oldest entry trimmed");
        assert!(content.starts_with('['), "trimmed on line boundary: {content}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bypass_tun_parse_read_and_write() {
        // 解析规则："0" => false，不存在或其他内容 => true
        assert!(parse_bypass_tun_content(None));
        assert!(!parse_bypass_tun_content(Some("0")));
        assert!(!parse_bypass_tun_content(Some(" 0\r\n")));
        assert!(parse_bypass_tun_content(Some("1")));
        assert!(parse_bypass_tun_content(Some("")));
        assert!(parse_bypass_tun_content(Some("true")));

        let dir = std::env::temp_dir().join(format!("cosyee-bypass-tun-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = bypass_tun_path(&dir);
        assert_eq!(path, dir.join("Cosyee").join("tailscale").join("bypass-tun"));
        // 文件不存在默认开
        assert!(read_bypass_tun_at(&path));
        // 关：自动创建目录并写入 "0"
        write_bypass_tun_at(&path, false).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "0");
        assert!(!read_bypass_tun_at(&path));
        // 开：删除文件，读回为 true
        write_bypass_tun_at(&path, true).unwrap();
        assert!(!path.exists());
        assert!(read_bypass_tun_at(&path));
        // 再次开（幂等）
        write_bypass_tun_at(&path, true).unwrap();
        assert!(read_bypass_tun_at(&path));
        std::fs::write(&path, "file blocks directory creation").unwrap();
        assert_eq!(
            write_bypass_tun_at(&path.join("child"), false),
            Err(BYPASS_TUN_NEED_REINSTALL_MSG.to_string())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn node_status_serializes_bypass_tun() {
        for value in [Some(true), Some(false), None] {
            let json = serde_json::to_value(NodeStatus {
                builtin: None,
                cli: false,
                daemon: None,
                relay_port: None,
                bypass_tun: value,
                os: std::env::consts::OS,
            }).unwrap();
            assert_eq!(json.get("bypassTun"), Some(&serde_json::json!(value)));
        }
    }

    #[test]
    fn sddl_ace_appending_preserves_existing_and_sacl() {
        let with_sacl = "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)";
        let updated = append_sddl_ace(with_sacl, WIN_SERVICE_USER_ACE).unwrap();
        assert_eq!(
            updated,
            "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;RPWPLCRC;;;AU)S:(AU;FA;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;WD)"
        );
        // 幂等：已有相同 ACE（含大小写不敏感）时不再追加
        assert_eq!(append_sddl_ace(&updated, WIN_SERVICE_USER_ACE), None);
        assert_eq!(append_sddl_ace(&updated.to_lowercase(), WIN_SERVICE_USER_ACE), None);

        // 无 S: 段时直接追加在末尾
        let dacl_only = "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)";
        assert_eq!(
            append_sddl_ace(dacl_only, WIN_SERVICE_USER_ACE).as_deref(),
            Some("D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;RPWPLCRC;;;AU)")
        );

        // 非 SDDL 报错文本拒绝修改
        assert_eq!(append_sddl_ace("[SC] OpenService FAILED 1060", WIN_SERVICE_USER_ACE), None);
    }

    #[test]
    fn sc_start_and_kickstart_classification() {
        assert_eq!(classify_win_sc_start(Some(0), "", ""), ScStartClass::Started);
        assert_eq!(classify_win_sc_start(Some(1056), "", ""), ScStartClass::Started);
        assert!(matches!(classify_win_sc_start(Some(5), "[SC] StartService FAILED 5:\nAccess is denied.", ""), ScStartClass::NeedsElevation(_)));
        assert!(matches!(classify_win_sc_start(Some(1058), "", ""), ScStartClass::NeedsElevation(_)));
        assert!(matches!(classify_win_sc_start(Some(1), "", "拒绝访问"), ScStartClass::NeedsElevation(_)));
        assert!(matches!(classify_win_sc_start(Some(1053), "timeout", ""), ScStartClass::Failed(_)));

        assert_eq!(classify_macos_kickstart(true, "", ""), ScStartClass::Started);
        assert!(matches!(classify_macos_kickstart(false, "", "Operation not permitted"), ScStartClass::NeedsElevation(_)));
        assert!(matches!(classify_macos_kickstart(false, "", "Could not find service"), ScStartClass::NeedsElevation(_)));
    }

    #[test]
    fn windows_uninstall_script_contents() {
        let s = windows_uninstall_script(
            &win(),
            true,
            Path::new(r"C:\t\done.txt"),
            Path::new(r"C:\t\progress.txt"),
        );
        assert!(s.contains(r"$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()"));
        assert!(s.contains("$_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($dirPrefix)"));
        assert!(s.contains("uninstall-system-daemon"));
        assert!(s.contains("Remove-NetFirewallRule"));
        assert!(!s.contains("ProgramData"));
        // 顺序：Stop-Service → uninstall-system-daemon → Stop-DirProcesses → Remove-Item
        let (_, body) = s.split_once("\ntry {\n").unwrap();
        let stop = body.find("Stop-Service").unwrap();
        let uninst = body.find("uninstall-system-daemon").unwrap();
        let kill_step = body.find("Step '结束占用目录的残留进程'").unwrap();
        let kill_call = body.find("Stop-DirProcesses").unwrap();
        let remove = body.find("Remove-Item -Recurse -Force -LiteralPath $dir").unwrap();
        assert!(stop < uninst && uninst < kill_step && kill_step < kill_call && kill_call < remove);
        let s = windows_uninstall_script(
            &win(),
            false,
            Path::new(r"C:\t\done.txt"),
            Path::new(r"C:\t\progress.txt"),
        );
        assert!(s.contains("Join-Path $env:ProgramData 'Tailscale'"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_scripts_parse_cleanly_and_dir_prefix_matching() {
        let dir = std::env::temp_dir().join(format!("cosyee-ps-parse-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let l = win();
        let staged = vec![
            (PathBuf::from(r"C:\Users\o'neil\tmp\tailscaled.exe"), "tailscaled.exe"),
            (PathBuf::from(r"C:\tmp\tailscale.exe"), "tailscale.exe"),
        ];
        let done = dir.join("done.txt");
        let progress = dir.join("progress.txt");
        let scripts = [
            ("install.ps1", windows_install_script(&staged, &l, "1.82.0", &done, &progress)),
            ("start.ps1", windows_start_service_script(&l, &done, &progress)),
            ("uninstall.ps1", windows_uninstall_script(&l, false, &done, &progress)),
        ];
        for (name, content) in scripts {
            let p = dir.join(name);
            let mut bytes = vec![0xEF, 0xBB, 0xBF];
            bytes.extend_from_slice(content.as_bytes());
            std::fs::write(&p, bytes).unwrap();
            let check = format!(
                "$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile({}, [ref]$null, [ref]$e); if ($e.Count -gt 0) {{ ($e | ForEach-Object {{ $_.Message }}) -join '; '; exit 1 }}",
                ps_quote(&p.to_string_lossy())
            );
            let out = run_capture(
                Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", &check]),
                Duration::from_secs(15),
            )
            .expect("powershell parse failed to launch");
            assert!(
                out.status.success(),
                "{name} PowerShell 语法错误：{} {}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
        }
        // 验证 $dirPrefix 前缀匹配规则不会误杀同前缀兄弟目录
        let prefix_check = r#"
$dir = 'C:\Program Files\Cosyee\tailscale'
$dirPrefix = ($dir.TrimEnd('\') + '\').ToLower()
$hit1 = 'C:\Program Files\Cosyee\tailscale\tailscale.exe'.ToLower().StartsWith($dirPrefix)
$hit2 = 'c:\program files\cosyee\tailscale\sub\foo.exe'.ToLower().StartsWith($dirPrefix)
$miss1 = 'C:\Program Files\Cosyee\tailscale-evil\tailscale.exe'.ToLower().StartsWith($dirPrefix)
$miss2 = 'C:\Program Files\Tailscale\tailscaled.exe'.ToLower().StartsWith($dirPrefix)
if (-not ($hit1 -and $hit2 -and (-not $miss1) -and (-not $miss2))) { exit 1 }
"#;
        let out = run_capture(
            Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", prefix_check]),
            Duration::from_secs(15),
        )
        .expect("powershell prefix check failed to launch");
        assert!(out.status.success(), "$dirPrefix 前缀匹配断言失败");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_upgrade_rolls_back_copy_and_version_write_failures() {
        let root = work_dir(&std::env::temp_dir()).unwrap();
        for failure in ["copy", "version", "none"] {
            let work = root.join(failure);
            let l = windows_layout(&work.join("programs"));
            std::fs::create_dir_all(&l.dir).unwrap();
            std::fs::create_dir_all(work.join("staged")).unwrap();
            let mut staged = Vec::new();
            for name in ["tailscaled.exe", "tailscale.exe", "wintun.dll"] {
                std::fs::write(l.dir.join(name), format!("old {name}")).unwrap();
                let src = work.join("staged").join(name);
                std::fs::write(&src, format!("new {name}")).unwrap();
                staged.push((src, name));
            }
            std::fs::write(&l.version_file, "1.2.0").unwrap();
            std::fs::write(l.dir.join("tailscaled.exe.old.2"), "stale").unwrap();
            let done = work.join("done.txt");
            let progress = work.join("progress.txt");
            let prelude = format!(r#"
$env:ProgramData = {program_data}
$testServicePath = {service_path}
$testFailure = '{failure}'
function Get-Service {{
  $service = [PSCustomObject]@{{ Status = 'Running' }}
  $service | Add-Member -MemberType ScriptMethod -Name WaitForStatus -Value {{}}
  return $service
}}
function Get-CimInstance {{ if ($args[0] -eq 'Win32_Service') {{ @{{ PathName = $testServicePath }} }} }}
function Stop-Process {{ throw 'unexpected process stop' }}
function Start-Sleep {{}}
function Set-Service {{}}
function Stop-Service {{ Step 'mock service stop' }}
function Start-Service {{ Step 'mock service start' }}
function Get-NetFirewallRule {{ $true }}
function New-NetFirewallRule {{ throw 'unexpected firewall change' }}
function sc.exe {{ $global:LASTEXITCODE = 0; if ($args[0] -eq 'sdshow') {{ 'D:(A;;GA;;;SY)' }} }}
function icacls.exe {{ $global:LASTEXITCODE = 0 }}
function Copy-Item($LiteralPath, $Destination, [switch]$Force) {{
  Microsoft.PowerShell.Management\Copy-Item -LiteralPath $LiteralPath -Destination $Destination -Force:$Force
  if ($testFailure -eq 'copy' -and (Split-Path -Leaf $Destination) -eq 'tailscale.exe') {{
    throw 'injected copy failure'
  }}
}}
function Set-Content($LiteralPath, $Value, $Encoding) {{
  Microsoft.PowerShell.Management\Set-Content -LiteralPath $LiteralPath -Value $Value -Encoding $Encoding
  if ($testFailure -eq 'version' -and (Split-Path -Leaf $LiteralPath) -eq 'version.txt') {{
    throw 'injected version failure'
  }}
}}
"#,
                program_data = ps_quote(&work.join("data").to_string_lossy()),
                service_path = ps_quote(&l.daemon.to_string_lossy()),
            );
            let ps1 = work.join("test.ps1");
            let script = windows_install_script(&staged, &l, "1.2.1", &done, &progress);
            std::fs::write(&ps1, format!("\u{feff}{prelude}{script}")).unwrap();
            let out = run_capture(
                Command::new("powershell.exe")
                    .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
                    .arg(ps1),
                Duration::from_secs(15),
            ).expect("PowerShell failed to launch");
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            let done = std::fs::read_to_string(done).unwrap();
            let done = done.trim_start_matches('\u{feff}').trim();
            let progress = std::fs::read_to_string(progress).unwrap();
            let expected = if failure == "none" {
                assert_eq!(done, "ok", "{progress}");
                assert_eq!(progress.matches("mock service start").count(), 1);
                assert_eq!(std::fs::read_to_string(&l.version_file).unwrap().trim(), "1.2.1");
                "new"
            } else {
                assert!(done.starts_with("error: "), "{done}\n{progress}");
                assert!(done.contains(&format!("injected {failure} failure")), "{done}\n{progress}");
                assert!(progress.contains("Tailscale 服务已恢复启动"), "{progress}");
                assert_eq!(progress.matches("mock service start").count(), if failure == "copy" { 1 } else { 2 });
                assert_eq!(std::fs::read_to_string(&l.version_file).unwrap().trim(), "1.2.0");
                "old"
            };
            for (_, name) in &staged {
                assert_eq!(std::fs::read_to_string(l.dir.join(name)).unwrap(), format!("{expected} {name}"));
            }
            assert!(std::fs::read_dir(&l.dir).unwrap().all(|entry| {
                !entry.unwrap().file_name().to_string_lossy().contains(".old")
            }));
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn extract_progress_lines_incremental_and_bom() {
        // 首次读取带 UTF-8 BOM + CRLF/LF + 空白行
        let mut buf = vec![0xEF, 0xBB, 0xBF];
        buf.extend_from_slice("停止 Tailscale 服务\r\n\n  复制 tailscaled.exe \r\n半行未结束".as_bytes());

        // flush = false：只消费以 \n 结尾的完整行，半行保留给后续读取
        let (lines, off) = extract_progress_lines(&buf, 0, false);
        assert_eq!(lines, vec!["停止 Tailscale 服务", "复制 tailscaled.exe"]);
        assert_eq!(&buf[off..], "半行未结束".as_bytes());

        // 追加补齐换行和新行（含额外 BOM）
        buf.extend_from_slice("完成\n\u{feff}启动 Tailscale 服务\n尾行无换行".as_bytes());
        let (lines2, off2) = extract_progress_lines(&buf, off, false);
        assert_eq!(lines2, vec!["半行未结束完成", "启动 Tailscale 服务"]);
        assert_eq!(&buf[off2..], "尾行无换行".as_bytes());

        // flush = true：进程结束收尾时吐出无换行尾行
        let (lines3, off3) = extract_progress_lines(&buf, off2, true);
        assert_eq!(lines3, vec!["尾行无换行"]);
        assert_eq!(off3, buf.len());

        // 无新增内容或偏移越界时安全返回空
        assert_eq!(extract_progress_lines(&buf, off3, true), (Vec::<String>::new(), buf.len()));
        assert_eq!(extract_progress_lines(&buf, buf.len() + 100, true), (Vec::<String>::new(), buf.len()));
    }

    #[test]
    fn macos_scripts() {
        let p = Path::new("/tmp/cosyee/progress.txt");
        let s = macos_install_script(Path::new("/Users/x/Library/a b/tailscaled"), "1.2.0", "dane", p);
        assert!(s.contains("PROGRESS='/tmp/cosyee/progress.txt'"));
        assert!(s.contains("step '停止旧版 Tailscale 服务'"));
        assert!(s.contains("step '复制 tailscaled'"));
        assert!(s.contains("step '启动 Tailscale 服务'"));
        assert!(s.contains("/usr/local/bin/tailscale set --operator='dane'"));
        assert!(!macos_install_script(Path::new("/t"), "1", "", p).contains("--operator"));
        assert!(s.contains("install -m 0755 '/Users/x/Library/a b/tailscaled' /usr/local/bin/tailscaled.new"));
        assert!(s.contains("<string>--port</string>\n    <string>41641</string>"));
        assert!(s.contains("launchctl bootstrap system /Library/LaunchDaemons/com.tailscale.tailscaled.plist"));
        assert!(s.contains("printf '%s\\n' '1.2.0' > /usr/local/share/cosyee-tailscale/version"));
        // 不覆盖别人放的非软链 tailscale
        assert!(s.contains("if [ ! -e /usr/local/bin/tailscale ] || [ -L /usr/local/bin/tailscale ]"));
        let u = macos_uninstall_script(true, p);
        assert!(u.contains("step '停止并卸载 Tailscale 服务'"));
        assert!(u.contains("rm -f /usr/local/bin/tailscaled"));
        assert!(!u.contains("/Library/Tailscale"));
        assert!(macos_uninstall_script(false, p).contains("rm -rf /Library/Tailscale"));
        let st = macos_start_service_script(p);
        assert!(st.contains("step '启动 Tailscale 服务'"));
        assert!(st.contains("launchctl bootstrap system /Library/LaunchDaemons/com.tailscale.tailscaled.plist"));
        assert!(st.contains("launchctl kickstart -k system/com.tailscale.tailscaled"));
    }

    #[cfg(unix)]
    #[test]
    fn macos_scripts_are_valid_sh() {
        let dir = std::env::temp_dir().join(format!("cosyee-sys-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("progress.txt");
        let cases = [
            ("i.sh", macos_install_script(Path::new("/tmp/a b/tailscaled"), "1.2.0", "o'neil", &p)),
            ("u.sh", macos_uninstall_script(false, &p)),
            ("s.sh", macos_start_service_script(&p)),
        ];
        for (name, body) in cases {
            let f = dir.join(name);
            std::fs::write(&f, body).unwrap();
            let ok = Command::new("sh").arg("-n").arg(&f).status().unwrap().success();
            assert!(ok, "{name} 语法错误");
        }
        #[cfg(target_os = "macos")]
        {
            let f = dir.join("p.plist");
            std::fs::write(&f, macos_plist()).unwrap();
            assert!(Command::new("plutil").arg("-lint").arg(&f).output().unwrap().status.success());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
