// tailnet 节点名单：给标题栏的服务器切换下拉显示 Tailscale 机器名（别名）、复制 IP 用。
// 内置 Tailscale 在运行就问它（GET /peers）；否则读系统 Tailscale 的 `tailscale status --json`。
// 两边都拿不到时返回空列表，下拉照常只显示地址。
use serde::{Deserialize, Serialize};

use crate::tailnet::{self, component::{PeerInfo, SelfNode}};

/// 注入给标题栏的一项：机器名 + 它的 Tailscale 地址；me 表示这台设备自己。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Peer {
    pub name: String,
    pub dns: String,
    pub ips: Vec<String>,
    pub me: bool,
}

/// 统一内网机器列表项（不含本机，`isSelf` 恒为 false）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DetailedPeer {
    pub name: String,
    #[serde(rename = "hostName")]
    pub host_name: String,
    #[serde(rename = "dnsName")]
    pub dns_name: String,
    pub ip: String,
    pub os: String,
    pub online: bool,
    #[serde(rename = "lastSeen")]
    pub last_seen: Option<String>,
    #[serde(rename = "isSelf")]
    pub is_self: bool,
}

/// Tailscale 管理后台显示的机器名就是 MagicDNS 全名的第一段；没有 MagicDNS 时退回系统主机名。
fn short_name(dns: &str, host: &str) -> String {
    let first = dns.trim_end_matches('.').split('.').next().unwrap_or("");
    if first.is_empty() { host.to_string() } else { first.to_string() }
}

fn peer(dns: &str, host: &str, ips: Vec<String>, me: bool) -> Option<Peer> {
    let name = short_name(dns, host);
    if name.is_empty() || ips.is_empty() {
        return None;
    }
    Some(Peer { name, dns: dns.trim_end_matches('.').to_string(), ips, me })
}

fn from_builtin(me: Option<SelfNode>, peers: Vec<SelfNode>) -> Vec<Peer> {
    me.into_iter()
        .map(|n| (n, true))
        .chain(peers.into_iter().map(|n| (n, false)))
        .filter_map(|(n, me)| peer(&n.dns_name, &n.name, n.ips, me))
        .collect()
}

/// 优先选 IPv4（如 100.x），否则回退第一项。
pub fn pick_primary_ip(ips: &[String]) -> Option<String> {
    ips.iter()
        .find(|ip| !ip.contains(':'))
        .or_else(|| ips.first())
        .cloned()
}

#[derive(Deserialize)]
struct CliNode {
    #[serde(default, rename = "HostName")]
    host: Option<String>,
    #[serde(default, rename = "DNSName")]
    dns: Option<String>,
    #[serde(default, rename = "TailscaleIPs")]
    ips: Option<Vec<String>>,
    #[serde(default, rename = "OS")]
    os: Option<String>,
    #[serde(default, rename = "Online")]
    online: Option<bool>,
    #[serde(default, rename = "LastSeen")]
    last_seen: Option<String>,
}

#[derive(Deserialize)]
struct CliStatus {
    #[serde(default, rename = "BackendState")]
    backend_state: Option<String>,
    #[serde(default, rename = "Self")]
    me: Option<CliNode>,
    #[serde(default, rename = "Peer")]
    peers: Option<std::collections::BTreeMap<String, CliNode>>,
}

fn parse_cli(json: &str) -> Vec<Peer> {
    let Ok(st) = serde_json::from_str::<CliStatus>(json) else {
        return Vec::new();
    };
    let node = |n: CliNode, me| peer(n.dns.as_deref().unwrap_or(""), n.host.as_deref().unwrap_or(""), n.ips.unwrap_or_default(), me);
    let mut out: Vec<Peer> = st.me.and_then(|n| node(n, true)).into_iter().collect();
    out.extend(st.peers.unwrap_or_default().into_values().filter_map(|n| node(n, false)));
    out
}

fn clean_last_seen(s: Option<String>) -> Option<String> {
    s.map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty() && !v.starts_with("0001-01-01"))
}

fn parse_cli_detailed(json: &str) -> Vec<DetailedPeer> {
    let Ok(st) = serde_json::from_str::<CliStatus>(json) else {
        return Vec::new();
    };
    st.peers
        .unwrap_or_default()
        .into_values()
        .filter_map(|n| {
            let ips = n.ips.unwrap_or_default();
            let ip = pick_primary_ip(&ips)?;
            let dns = n.dns.as_deref().unwrap_or("");
            let dns_name = dns.trim().trim_end_matches('.').to_string();
            let host = n.host.as_deref().unwrap_or("");
            let name = short_name(&dns_name, host);
            if name.is_empty() {
                return None;
            }
            let host_name = if host.is_empty() { name.clone() } else { host.to_string() };
            Some(DetailedPeer {
                name,
                host_name,
                dns_name,
                ip,
                os: n.os.unwrap_or_default(),
                online: n.online.unwrap_or(false),
                last_seen: clean_last_seen(n.last_seen),
                is_self: false,
            })
        })
        .collect()
}

fn parse_cli_peer_info(json: &str) -> Option<(Option<String>, Vec<PeerInfo>)> {
    let st = serde_json::from_str::<CliStatus>(json).ok()?;
    let state = st.backend_state.filter(|s| !s.is_empty());
    let peers = st
        .peers
        .unwrap_or_default()
        .into_values()
        .filter_map(|n| {
            let ips = n.ips.unwrap_or_default();
            if ips.is_empty() {
                return None;
            }
            let dns_clean = n.dns.as_deref().unwrap_or("").trim_end_matches('.').to_string();
            let host = n.host.unwrap_or_default();
            let short = short_name(&dns_clean, &host);
            let name = if host.is_empty() { short.clone() } else { host };
            if name.is_empty() && short.is_empty() {
                return None;
            }
            Some(PeerInfo {
                name,
                dns_name: dns_clean,
                short_name: short,
                ips,
                os: n.os.unwrap_or_default(),
                online: n.online.unwrap_or(false),
                last_seen: clean_last_seen(n.last_seen),
            })
        })
        .collect();
    Some((state, peers))
}

fn detailed_from_peer_info(peers: Vec<PeerInfo>) -> Vec<DetailedPeer> {
    peers
        .into_iter()
        .filter_map(|p| {
            let ip = pick_primary_ip(&p.ips)?;
            let dns_name = p.dns_name.trim().trim_end_matches('.').to_string();
            let name = if !p.short_name.is_empty() {
                p.short_name.clone()
            } else {
                short_name(&dns_name, &p.name)
            };
            if name.is_empty() {
                return None;
            }
            let host_name = if p.name.is_empty() { name.clone() } else { p.name };
            Some(DetailedPeer {
                name,
                host_name,
                dns_name,
                ip,
                os: p.os,
                online: p.online,
                last_seen: clean_last_seen(p.last_seen),
                is_self: false,
            })
        })
        .collect()
}

/// 系统 Tailscale 的命令行（优先 Cosyee 内置系统级，其次官方客户端 / homebrew / PATH）。
fn cli_path() -> std::path::PathBuf {
    #[cfg(not(target_os = "android"))]
    if let Some(p) = tailnet::system::find_cli() {
        return p;
    }
    let cands: Vec<std::path::PathBuf> = if cfg!(windows) {
        let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
        vec![std::path::Path::new(&pf).join("Tailscale").join("tailscale.exe")]
    } else if cfg!(target_os = "macos") {
        ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"]
            .iter()
            .map(Into::into)
            .collect()
    } else {
        Vec::new()
    };
    cands.into_iter().find(|p| p.exists()).unwrap_or_else(|| "tailscale".into())
}

fn run_cli_status_json() -> Option<String> {
    let mut c = std::process::Command::new(cli_path());
    c.args(["status", "--json"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    match c.output() {
        Ok(o) if o.status.success() => Some(String::from_utf8_lossy(&o.stdout).into_owned()),
        _ => None,
    }
}

fn from_cli() -> Vec<Peer> {
    run_cli_status_json().map(|s| parse_cli(&s)).unwrap_or_default()
}

/// 供 `tailnet_peers` 在系统级 Tailscale 下复用（返回 state 和 peers）。
pub fn cli_peers_info() -> Option<(Option<String>, Vec<PeerInfo>)> {
    let json = run_cli_status_json()?;
    parse_cli_peer_info(&json)
}

/// 阻塞调用（最多几秒），放在 spawn_blocking 里用。
pub fn list() -> Vec<Peer> {
    match tailnet::builtin_peers() {
        Some((me, peers)) => from_builtin(me, peers),
        None => from_cli(),
    }
}

/// 获取内网其它机器详细列表（排除本机，`isSelf: false`）。
/// Android 走内置组件；桌面端优先系统级 CLI（若未装系统级但内置组件在跑则回退内置组件）。
pub fn list_detailed() -> Vec<DetailedPeer> {
    #[cfg(target_os = "android")]
    {
        tailnet::builtin_peer_infos()
            .map(detailed_from_peer_info)
            .unwrap_or_default()
    }
    #[cfg(not(target_os = "android"))]
    {
        if let Some(json) = run_cli_status_json() {
            return parse_cli_detailed(&json);
        }
        tailnet::builtin_peer_infos()
            .map(detailed_from_peer_info)
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_status() {
        let json = r#"{"Self":{"HostName":"Dane MBP","DNSName":"danedemacbook-pro.tail1.ts.net.","TailscaleIPs":["100.108.140.0","fd7a::1"]},
            "Peer":{"k1":{"HostName":"box","DNSName":"","TailscaleIPs":["100.106.9.14"]},"k2":{"HostName":"gone","TailscaleIPs":null}}}"#;
        let got = parse_cli(json);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0], Peer { name: "danedemacbook-pro".into(), dns: "danedemacbook-pro.tail1.ts.net".into(), ips: vec!["100.108.140.0".into(), "fd7a::1".into()], me: true });
        assert_eq!(got[1].name, "box");
        assert!(!got[1].me);
        assert!(parse_cli("not json").is_empty());
    }

    #[test]
    fn builtin_marks_self() {
        let n = |dns: &str, ip: &str| SelfNode { name: "h".into(), dns_name: dns.into(), ips: vec![ip.into()] };
        let got = from_builtin(Some(n("me.t.ts.net", "100.1.1.1")), vec![n("pc.t.ts.net", "100.2.2.2"), n("", "100.3.3.3")]);
        let names: Vec<_> = got.iter().map(|p| (p.name.as_str(), p.me)).collect();
        assert_eq!(names, [("me", true), ("pc", false), ("h", false)]);
    }

    #[test]
    fn parses_cli_detailed_excludes_self() {
        let json = r#"{
            "BackendState": "Running",
            "Self": {"HostName": "my-pc", "DNSName": "my-pc.tail1.ts.net.", "TailscaleIPs": ["100.64.0.1"], "OS": "windows", "Online": true},
            "Peer": {
                "k1": {"HostName": "Mac Studio", "DNSName": "mac-studio.tail1.ts.net.", "TailscaleIPs": ["fd7a::2", "100.64.0.2"], "OS": "macOS", "Online": true, "LastSeen": "2026-12-02T08:00:00Z"},
                "k2": {"HostName": "linux-box", "DNSName": "", "TailscaleIPs": ["100.64.0.3"], "OS": "linux", "Online": false, "LastSeen": "0001-01-01T00:00:00Z"}
            }
        }"#;
        let got = parse_cli_detailed(json);
        assert_eq!(got.len(), 2);
        assert_eq!(
            got[0],
            DetailedPeer {
                name: "mac-studio".into(),
                host_name: "Mac Studio".into(),
                dns_name: "mac-studio.tail1.ts.net".into(),
                ip: "100.64.0.2".into(),
                os: "macOS".into(),
                online: true,
                last_seen: Some("2026-12-02T08:00:00Z".into()),
                is_self: false,
            }
        );
        assert_eq!(got[1].name, "linux-box");
        assert_eq!(got[1].host_name, "linux-box");
        assert_eq!(got[1].dns_name, "");
        assert_eq!(got[1].ip, "100.64.0.3");
        assert!(!got[1].online);
        assert_eq!(got[1].last_seen, None);
        assert!(!got[1].is_self);

        let serialized = serde_json::to_value(&got[0]).unwrap();
        assert_eq!(serialized["dnsName"], "mac-studio.tail1.ts.net");
    }

    #[test]
    fn detailed_from_peer_info_preserves_clean_dns_name() {
        let got = detailed_from_peer_info(vec![
            PeerInfo {
                name: "Home Server".into(),
                dns_name: "home-server.tail1.ts.net.".into(),
                short_name: "home-server".into(),
                ips: vec!["fd7a::1".into(), "100.64.0.9".into()],
                os: "linux".into(),
                online: true,
                last_seen: None,
            },
            PeerInfo {
                name: "plain-box".into(),
                dns_name: "".into(),
                short_name: "".into(),
                ips: vec!["100.64.0.10".into()],
                os: "windows".into(),
                online: false,
                last_seen: Some("0001-01-01T00:00:00Z".into()),
            },
        ]);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].dns_name, "home-server.tail1.ts.net");
        assert_eq!(got[0].ip, "100.64.0.9");
        assert_eq!(got[1].name, "plain-box");
        assert_eq!(got[1].dns_name, "");
        assert_eq!(got[1].last_seen, None);
        let serialized = serde_json::to_value(&got[1]).unwrap();
        assert_eq!(serialized["dnsName"], "");
    }
}
