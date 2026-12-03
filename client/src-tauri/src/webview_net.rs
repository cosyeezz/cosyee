//! 所有 WebView 窗口共用的网络参数。
//!
//! - 内置 Tailscale（tsnet）在跑：各窗口统一走它的本地 HTTP 代理（`--proxy-server`）。
//! - Windows 上用系统级 Tailscale 且开着系统代理：WebView2 默认会把 100.x / *.ts.net 也送进系统代理，
//!   代理到不了 tailnet 就会 ERR_CONNECTION_RESET。这里显式带上系统代理，并让 tailnet 地址直连。
//!
//! WebView2 要求同一进程里所有窗口的浏览器参数完全一致，否则第二个窗口创建失败，
//! 所以参数只在第一次用到时算一次并缓存，之后所有窗口都用同一份。
use tauri::{Manager, Runtime, WebviewWindowBuilder};

/// 给窗口构建器套上统一的网络参数（main、内置浏览器、本机管理窗口、扫码覆盖层都要用）。
pub fn apply<'a, R: Runtime, M: Manager<R>>(b: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
    if let Some(url) = crate::tailnet::proxy_url() {
        return b.proxy_url(url);
    }
    #[cfg(windows)]
    if let Some(args) = windows::browser_args() {
        return b.additional_browser_args(&args);
    }
    b
}

/// tailnet 地址：CGNAT 段、Tailscale 的 IPv6 段、MagicDNS 名；`<local>` 覆盖不带点的机器名（如 dane-mac）。
const TAILNET_BYPASS: &[&str] = &["<local>", "100.64.0.0/10", "fd7a:115c:a1e0::/48", "*.ts.net"];

/// WebView2 不传参数时 wry 默认带的开关（去掉迷你菜单和 SmartScreen），自己传参数时要保留。
const WRY_DEFAULT_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// 由系统代理设置拼出 WebView2 参数；`ProxyServer` 的格式（`host:port` 或 `http=...;https=...`）Chromium 直接认。
fn build_args(proxy_server: &str, proxy_override: &str) -> Option<String> {
    let server = proxy_server.trim();
    if server.is_empty() || server.contains(char::is_whitespace) || server.contains('"') {
        return None;
    }
    let mut bypass: Vec<String> = TAILNET_BYPASS.iter().map(|s| s.to_string()).collect();
    for item in proxy_override.split(';').map(str::trim) {
        if item.is_empty() || item.contains(char::is_whitespace) || item.contains('"') {
            continue;
        }
        if !bypass.iter().any(|b| b.eq_ignore_ascii_case(item)) {
            bypass.push(item.to_string());
        }
    }
    Some(format!(
        "{WRY_DEFAULT_ARGS} --proxy-server={server} --proxy-bypass-list={}",
        bypass.join(";")
    ))
}

#[cfg(windows)]
mod windows {
    use std::sync::OnceLock;

    static ARGS: OnceLock<Option<String>> = OnceLock::new();

    pub fn browser_args() -> Option<String> {
        ARGS.get_or_init(read).clone()
    }

    /// 只处理「手动指定代理服务器」；PAC 自动配置交给 WebView2 自己按系统设置走。
    fn read() -> Option<String> {
        use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
        use winreg::RegKey;
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings", KEY_READ)
            .ok()?;
        if !key.get_value::<u32, _>("ProxyEnable").is_ok_and(|v| v == 1) {
            return None;
        }
        let server = key.get_value::<String, _>("ProxyServer").ok()?;
        let over = key.get_value::<String, _>("ProxyOverride").unwrap_or_default();
        super::build_args(&server, &over)
    }
}

#[cfg(test)]
mod tests {
    use super::build_args;

    #[test]
    fn tailnet_always_bypassed_and_system_overrides_kept() {
        let a = build_args("127.0.0.1:10808", "<local>;localhost;127.*;10.*").unwrap();
        assert!(a.starts_with("--disable-features="));
        assert!(a.contains("--proxy-server=127.0.0.1:10808"));
        assert!(a.contains("--proxy-bypass-list=<local>;100.64.0.0/10;fd7a:115c:a1e0::/48;*.ts.net;localhost;127.*;10.*"));
    }

    #[test]
    fn per_protocol_server_passed_through() {
        let a = build_args("http=127.0.0.1:7890;https=127.0.0.1:7890", "").unwrap();
        assert!(a.contains("--proxy-server=http=127.0.0.1:7890;https=127.0.0.1:7890"));
    }

    #[test]
    fn rejects_empty_or_unsafe() {
        assert!(build_args("", "").is_none());
        assert!(build_args("127.0.0.1:1 --foo", "").is_none());
        assert!(build_args("a\"b", "").is_none());
    }
}
