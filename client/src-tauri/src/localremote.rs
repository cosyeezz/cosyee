// 本机远程连接转发（仅桌面端）：
// 标题栏切换到远程 Cosyee 服务器后，主窗口加载的是远程页面；工具箱 Tailscale 面板里的
// 「远程连接」（check / credential / connect / action）和安卓模拟器面板的跨机投屏接口
// 需要在用户面前的本机执行（拉起 mstsc / Windows App / RustDesk / SSH / scrcpy、读写本机凭据或安装本机 scrcpy），
// 因此由 titlebar.js 暴露 window.__cosyeeLocalRemote，经本命令直接请求本机 127.0.0.1:7878（不带 Origin）。
use std::net::SocketAddr;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{Runtime, State, Url, WebviewWindow};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::local::PORT;
use crate::Servers;

const MAX_BODY: usize = 64 * 1024;
const MAX_RESPONSE: usize = 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT_SHORT: Duration = Duration::from_secs(15);
const READ_TIMEOUT_LONG: Duration = Duration::from_secs(60);

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct LocalRemoteReply {
    pub status: u16,
    pub body: String,
}

fn is_valid_node_id(node_id: &str) -> bool {
    !node_id.is_empty()
        && node_id.len() <= 128
        && !node_id.contains("..")
        && node_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn is_valid_mirror_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn valid_name(name: &str, max: usize) -> bool {
    !name.is_empty() && name.len() <= max && name.bytes().all(|b|
        b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RemoteStart {
    machine: String,
    avd: String,
}

fn is_valid_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// 校验方法、路径与请求体大小；返回规范化后的 (method, op)。
pub(crate) fn validate_request(
    method: &str,
    path: &str,
    body: Option<&str>,
) -> Result<(&'static str, &'static str), String> {
    if body.is_some_and(|b| b.len() > MAX_BODY) {
        return Err("请求体超过 64KB 上限".into());
    }
    let m = method.to_ascii_uppercase();
    match (m.as_str(), path) {
        ("GET", "/api/remote/outgoing") => return Ok(("GET", "remote_outgoing")),
        ("GET", "/api/remote/host/sessions") => return Ok(("GET", "remote_host_sessions")),
        _ => {}
    }
    if path.starts_with("/api/remote/host/") {
        return Err("请求路径不在允许范围内".into());
    }
    if let Some(rest) = path.strip_prefix("/api/remote/") {
        let Some((node_id, op)) = rest.split_once('/') else {
            return Err("请求路径不在允许范围内".into());
        };
        if !is_valid_node_id(node_id) {
            return Err("nodeId 不合法".into());
        }
        return match (m.as_str(), op) {
            ("GET", "check") => Ok(("GET", "check")),
            ("POST", "credential") => Ok(("POST", "credential")),
            ("DELETE", "credential") => Ok(("DELETE", "credential")),
            ("POST", "connect") => Ok(("POST", "connect")),
            ("POST", "action") => Ok(("POST", "action")),
            _ => Err("不支持的请求方法或操作".into()),
        };
    }
    match (m.as_str(), path) {
        ("GET", "/api/evolve/network") => Ok(("GET", "evolve_network")),
        ("GET", "/api/transfer/targets") => Ok(("GET", "transfer_targets")),
        ("GET", p) if p.strip_prefix("/api/android/remote/avds?machine=")
            .is_some_and(|machine| valid_name(machine, 63)) => Ok(("GET", "android_remote_avds")),
        ("POST", p) if p.strip_prefix("/api/android/avd/")
            .and_then(|p| p.strip_suffix("/start"))
            .is_some_and(|avd| valid_name(avd, 100)) => Ok(("POST", "android_avd_start")),
        ("POST", "/api/android/remote/start") => {
            let args: RemoteStart = serde_json::from_str(body.unwrap_or(""))
                .map_err(|_| "需要包含 machine 和 avd 的 JSON 对象")?;
            if valid_name(&args.machine, 63) && valid_name(&args.avd, 100) {
                Ok(("POST", "android_remote_start"))
            } else {
                Err("machine 或 avd 不合法".into())
            }
        }
        ("GET", "/api/android/state") => Ok(("GET", "android_state")),
        ("GET", "/api/android/remote") => Ok(("GET", "android_remote")),
        ("GET", "/api/android/remote/mirror") => Ok(("GET", "android_mirrors")),
        ("POST", "/api/android/remote/mirror") => Ok(("POST", "android_mirror")),
        ("POST", "/api/components/android/parts/scrcpy/install") => {
            Ok(("POST", "android_scrcpy_install"))
        }
        ("DELETE", p) => {
            if let Some(id) = p.strip_prefix("/api/android/remote/mirror/") {
                if is_valid_mirror_id(id) {
                    return Ok(("DELETE", "android_stop_mirror"));
                }
                return Err("mirror id 不合法".into());
            }
            Err("请求路径不在允许范围内".into())
        }
        ("GET", p) => {
            if let Some(from) = p.strip_prefix("/api/components/android/log?from=") {
                if is_valid_digits(from) {
                    return Ok(("GET", "android_log"));
                }
                return Err("from 参数不合法".into());
            }
            Err("请求路径不在允许范围内".into())
        }
        _ => Err("请求路径不在允许范围内".into()),
    }
}

/// 主机是不是 Tailscale 网内地址：100.64.0.0/10、fd7a:115c:a1e0::/48 或 *.ts.net
fn is_tailnet_host(url: &Url) -> bool {
    let Some(host) = url.host_str() else { return false };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            let o = ip.octets();
            o[0] == 100 && (o[1] & 0xc0) == 64
        }
        Ok(std::net::IpAddr::V6(ip)) => {
            let s = ip.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
        Err(_) => host.trim_end_matches('.').to_ascii_lowercase().ends_with(".ts.net"),
    }
}

/// 校验调用窗口当前 URL 的 origin：在已保存的服务器列表中（列表中的 127.0.0.1 同样合法），
/// 或是 tailnet 内的机器（标题栏下拉直接切过去的 Cosyee 不一定加进了列表）。
pub(crate) fn validate_origin(page_url: &Url, servers_json: &str) -> Result<(), String> {
    if !matches!(page_url.scheme(), "http" | "https") {
        return Err("仅允许从已配置的 Cosyee 服务器页面调用".into());
    }
    let page_origin = page_url.origin();
    if !page_origin.is_tuple() {
        return Err("当前页面来源无效".into());
    }
    if is_tailnet_host(page_url) {
        return Ok(());
    }
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(servers_json) else {
        return Err(format!("请先将 {} 添加到桌面客户端的服务器列表，再刷新投屏列表", page_origin.ascii_serialization()));
    };
    let matched = items.iter().any(|item| {
        let Some(raw) = item.get("url").and_then(Value::as_str) else {
            return false;
        };
        let Ok(u) = Url::parse(raw.trim()) else {
            return false;
        };
        matches!(u.scheme(), "http" | "https") && u.origin() == page_origin
    });
    if matched {
        Ok(())
    } else {
        Err(format!("请先将 {} 添加到桌面客户端的服务器列表，再刷新投屏列表", page_origin.ascii_serialization()))
    }
}

fn read_timeout_for(op: &str) -> Duration {
    match op {
        "connect"
        | "action"
        | "android_remote_start"
        | "android_avd_start"
        | "android_remote_avds"
        | "android_state"
        | "android_remote"
        | "android_mirrors"
        | "android_mirror"
        | "android_stop_mirror"
        | "android_scrcpy_install"
        | "android_log" => READ_TIMEOUT_LONG,
        _ => READ_TIMEOUT_SHORT,
    }
}

/// 构造发往本机 127.0.0.1:7878 的 HTTP 请求：固定 Host，不带 Origin，仅 POST 携带 JSON body。
fn build_request(method: &str, path: &str, body: Option<&str>) -> Vec<u8> {
    if method == "POST" {
        let payload = body.unwrap_or("");
        format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nContent-Type: application/json\r\n\
             Accept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
            payload.len()
        )
        .into_bytes()
    } else {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nAccept: application/json\r\n\
             Content-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .into_bytes()
    }
}

fn decode_chunked(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = data.windows(2).position(|w| w == b"\r\n")?;
        let size_line = std::str::from_utf8(&data[..line_end]).ok()?;
        let size_hex = size_line.split(';').next()?.trim();
        let size = usize::from_str_radix(size_hex, 16).ok()?;
        data = &data[line_end + 2..];
        if size == 0 {
            // 结束块后至少有 \r\n（无 trailer）或 ...\r\n\r\n
            if data.starts_with(b"\r\n") || data.windows(4).any(|w| w == b"\r\n\r\n") {
                return Some(out);
            }
            return None;
        }
        if data.len() < size + 2 || &data[size..size + 2] != b"\r\n" {
            return None;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
}

/// 解析 HTTP/1.x 响应；ended=false 时只有在按 Content-Length 或 chunked 收全后才返回。
fn parse_response(raw: &[u8], ended: bool) -> Option<(u16, Vec<u8>)> {
    let head_end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..head_end]).ok()?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next()?;
    if !status_line.starts_with("HTTP/1.") {
        return None;
    }
    let status = status_line.split(' ').nth(1)?.parse::<u16>().ok()?;
    let mut length: Option<usize> = None;
    let mut chunked = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                length = v.trim().parse::<usize>().ok();
            } else if k.eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
            {
                chunked = true;
            }
        }
    }
    let body = &raw[head_end + 4..];
    if chunked {
        return decode_chunked(body).map(|b| (status, b));
    }
    match length {
        Some(n) => body.get(..n).map(|b| (status, b.to_vec())),
        None => ended.then(|| (status, body.to_vec())),
    }
}

fn validate_caller<R: Runtime>(window: &WebviewWindow<R>, servers: &Servers) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能在主窗口调用本机远程连接转发".into());
    }
    let page_url = window.url().map_err(|e| format!("无法获取当前页面地址：{e}"))?;
    let servers_json = servers.snapshot();
    validate_origin(&page_url, &servers_json)
}

#[tauri::command]
pub async fn local_remote<R: Runtime>(
    window: WebviewWindow<R>,
    servers: State<'_, Servers>,
    method: String,
    path: String,
    body: Option<String>,
) -> Result<LocalRemoteReply, String> {
    validate_caller(&window, &servers)?;
    let (method, op) = validate_request(&method, &path, body.as_deref())?;

    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    let mut stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| format!("连接本机 Cosyee 服务超时（127.0.0.1:{PORT}）"))?
        .map_err(|e| format!("本机 Cosyee 服务未启动或无法连接（127.0.0.1:{PORT}）：{e}"))?;

    let req_bytes = build_request(method, &path, body.as_deref());
    let read_timeout = read_timeout_for(op);
    let mut raw = Vec::new();
    let io = async {
        stream.write_all(&req_bytes).await?;
        stream.flush().await?;
        let mut chunk = [0u8; 8192];
        loop {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                return Ok::<_, std::io::Error>(());
            }
            raw.extend_from_slice(&chunk[..n]);
            if parse_response(&raw, false).is_some() || raw.len() > MAX_RESPONSE {
                return Ok(());
            }
        }
    };
    let finished = tokio::time::timeout(read_timeout, io).await;
    if raw.len() > MAX_RESPONSE {
        return Err("本机服务返回数据过大".into());
    }
    if let Some((status, resp_body)) = parse_response(&raw, matches!(finished, Ok(Ok(())))) {
        return Ok(LocalRemoteReply {
            status,
            body: String::from_utf8_lossy(&resp_body).into_owned(),
        });
    }
    match finished {
        Err(_) => Err("等待本机 Cosyee 服务响应超时".into()),
        Ok(Err(e)) => Err(format!("与本机 Cosyee 服务通信失败：{e}")),
        Ok(Ok(())) => Err("本机 Cosyee 服务返回了不完整的响应".into()),
    }
}

#[derive(Default, Serialize)]
pub struct SendFilesReply {
    canceled: bool,
    sent: Vec<String>,
    failed: Vec<FileFailure>,
}

#[derive(Serialize)]
struct FileFailure {
    name: String,
    error: String,
}

fn send_file(agent: &ureq::Agent, path: &std::path::Path, target: &str, name: &str, peer: &str) -> Result<(), String> {
    let mut url = Url::parse(&format!("http://127.0.0.1:{PORT}/api/transfer/send")).unwrap();
    url.query_pairs_mut().append_pair("target", target).append_pair("name", name).append_pair("peer", peer);
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let length = file.metadata().map_err(|e| e.to_string())?.len();
    let response = agent.post(url.as_str())
        .header("Content-Type", "application/octet-stream")
        .header("Content-Length", length.to_string())
        .send(file).map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("本机服务返回 {}", response.status()));
    }
    Ok(())
}

#[tauri::command]
pub async fn local_send_files<R: Runtime>(
    window: WebviewWindow<R>, servers: State<'_, Servers>, target: String, peer: String,
) -> Result<SendFilesReply, String> {
    use tauri_plugin_dialog::DialogExt;
    validate_caller(&window, &servers)?;
    target.parse::<std::net::IpAddr>().map_err(|_| "target 必须是 IP 地址")?;
    if peer.chars().count() > 128 {
        return Err("peer 超过 128 个字符".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    window.dialog().file().set_parent(&window).set_title("选择要发送的文件")
        .pick_files(move |files| { let _ = tx.send(files); });
    let Some(files) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(SendFilesReply { canceled: true, ..Default::default() });
    };
    tauri::async_runtime::spawn_blocking(move || {
        let agent: ureq::Agent = ureq::Agent::config_builder().proxy(None).max_redirects(0)
            .timeout_connect(Some(CONNECT_TIMEOUT)).build().into();
        let mut reply = SendFilesReply::default();
        for file in files {
            let path = match file.into_path() {
                Ok(path) => path,
                Err(e) => {
                    reply.failed.push(FileFailure { name: String::new(), error: e.to_string() });
                    continue;
                }
            };
            let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
            match send_file(&agent, &path, &target, &name, &peer) {
                Ok(()) => reply.sent.push(name),
                Err(error) => reply.failed.push(FileFailure { name, error }),
            }
        }
        reply
    }).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_menu_routes_validate_names_and_preserve_query() {
        let machine = "M".repeat(63);
        let avd = "a".repeat(100);
        let query = format!("/api/android/remote/avds?machine={machine}");
        let start = format!("/api/android/avd/{avd}/start");
        let body = serde_json::json!({"machine": machine, "avd": avd}).to_string();
        for (method, path, payload, op) in [
            ("GET", "/api/evolve/network", None, "evolve_network"),
            ("GET", "/api/transfer/targets", None, "transfer_targets"),
            ("GET", query.as_str(), None, "android_remote_avds"),
            ("POST", start.as_str(), None, "android_avd_start"),
            ("POST", "/api/android/remote/start", Some(body.as_str()), "android_remote_start"),
        ] {
            assert_eq!(validate_request(method, path, payload).unwrap().1, op);
        }
        assert!(build_request("GET", &query, None).starts_with(format!("GET {query} HTTP/1.1\r\n").as_bytes()));
        for bad in ["", "a/b", "a?b", "%23", "a&b", &"x".repeat(64)] {
            assert!(validate_request("GET", &format!("/api/android/remote/avds?machine={bad}"), None).is_err());
        }
        for bad in ["", "a/b", "%2F", "a b", &"x".repeat(101)] {
            assert!(validate_request("POST", &format!("/api/android/avd/{bad}/start"), None).is_err());
        }
        for bad in ["", "{}", r#"{"machine":1,"avd":"ok"}"#, r#"{"machine":"ok","avd":"a/b"}"#] {
            assert!(validate_request("POST", "/api/android/remote/start", Some(bad)).is_err());
        }
    }

    #[test]
    fn validate_request_allows_whitelisted_method_and_path() {
        assert_eq!(validate_request("GET", "/api/remote/n123ABC_.-:1/check", None).unwrap(), ("GET", "check"));
        assert_eq!(validate_request("get", "/api/remote/100.64.0.1/check", None).unwrap(), ("GET", "check"));
        assert_eq!(
            validate_request("POST", "/api/remote/fd7a:115c:a1e0::1/credential", Some("{\"username\":\"a\"}")).unwrap(),
            ("POST", "credential")
        );
        assert_eq!(validate_request("DELETE", "/api/remote/node-1/credential", None).unwrap(), ("DELETE", "credential"));
        assert_eq!(validate_request("POST", "/api/remote/node_1/connect", None).unwrap(), ("POST", "connect"));
        assert_eq!(
            validate_request("POST", "/api/remote/node.1/action", Some("{\"action\":\"install-client\"}")).unwrap(),
            ("POST", "action")
        );
        let max_node = "a".repeat(128);
        assert!(validate_request("GET", &format!("/api/remote/{max_node}/check"), None).is_ok());
        let max_body = "x".repeat(MAX_BODY);
        assert!(validate_request("POST", "/api/remote/node1/credential", Some(&max_body)).is_ok());
        assert_eq!(validate_request("GET", "/api/remote/outgoing", None).unwrap(), ("GET", "remote_outgoing"));
        assert_eq!(validate_request("get", "/api/remote/outgoing", None).unwrap(), ("GET", "remote_outgoing"));
        assert_eq!(validate_request("GET", "/api/remote/host/sessions", None).unwrap(), ("GET", "remote_host_sessions"));
    }

    #[test]
    fn validate_request_rejects_disallowed_method_op_and_body_size() {
        // rdp 与其他路径不放行
        assert!(validate_request("GET", "/api/remote/node1/rdp", None).is_err());
        assert!(validate_request("GET", "/api/remote/node1/other", None).is_err());
        assert!(validate_request("POST", "/api/remote/outgoing", None).is_err());
        assert!(validate_request("GET", "/api/remote/outgoing?x=1", None).is_err());
        assert!(validate_request("POST", "/api/remote/host/sessions", None).is_err());
        assert!(validate_request("GET", "/api/remote/host/sessions?x=1", None).is_err());
        assert!(validate_request("GET", "/api/remote/host/other", None).is_err());
        assert!(validate_request("GET", "/api/remote/host/check", None).is_err());
        assert!(validate_request("GET", "/api/remote/host/sessions/extra", None).is_err());
        assert!(validate_request("GET", "/api/shutdown", None).is_err());
        assert!(validate_request("POST", "/api/remote/node1/check?a=1", None).is_err());
        assert!(validate_request("GET", "/api/remote/node1/check#frag", None).is_err());
        // 方法组合不匹配
        assert!(validate_request("POST", "/api/remote/node1/check", None).is_err());
        assert!(validate_request("GET", "/api/remote/node1/credential", None).is_err());
        assert!(validate_request("PUT", "/api/remote/node1/credential", None).is_err());
        assert!(validate_request("GET", "/api/remote/node1/connect", None).is_err());
        assert!(validate_request("DELETE", "/api/remote/node1/connect", None).is_err());
        assert!(validate_request("GET", "/api/remote/node1/action", None).is_err());
        // 超过 64KB
        let too_big = "x".repeat(MAX_BODY + 1);
        assert!(validate_request("POST", "/api/remote/node1/credential", Some(&too_big)).is_err());
    }

    #[test]
    fn validate_request_rejects_invalid_node_id() {
        let too_long = "a".repeat(129);
        for bad in [
            "",
            "..",
            "a..b",
            "a%2Fb",
            "a%3Ab",
            "a/b",
            "node id",
            "node?x=1",
            "node#1",
            &too_long,
        ] {
            assert!(
                validate_request("GET", &format!("/api/remote/{bad}/check"), None).is_err(),
                "expected nodeId {bad:?} to be rejected"
            );
        }
    }

    #[test]
    fn validate_origin_matches_saved_servers_including_local() {
        let servers = r#"[
            {"id":"local","name":"本机","url":"http://127.0.0.1:7878"},
            {"id":"mac","name":"Mac","url":"http://100.64.0.2:7878/"},
            {"id":"tls","name":"TLS","url":"https://my-box.ts.net"}
        ]"#;
        // 匹配远程服务器（忽略路径与查询串）
        assert!(validate_origin(&Url::parse("http://100.64.0.2:7878/sessions/1?x=1").unwrap(), servers).is_ok());
        // 匹配隐式默认端口
        assert!(validate_origin(&Url::parse("https://my-box.ts.net:443/").unwrap(), servers).is_ok());
        // 列表里的本机 127.0.0.1 也合法
        assert!(validate_origin(&Url::parse("http://127.0.0.1:7878/").unwrap(), servers).is_ok());
        // 不匹配主机 / 端口 / 协议
        assert!(validate_origin(&Url::parse("http://192.168.1.3:7878/").unwrap(), servers).is_err());
        assert!(validate_origin(&Url::parse("http://127.0.0.1:7879/").unwrap(), servers).is_err());
        assert!(validate_origin(&Url::parse("https://127.0.0.1:7878/").unwrap(), servers).is_err());
        assert!(validate_origin(&Url::parse("https://evil.example.com/").unwrap(), servers).is_err());
        // 非 http/https 页面拒绝
        assert!(validate_origin(&Url::parse("tauri://localhost/index.html").unwrap(), servers).is_err());
        // 空列表或非法 JSON 拒绝
        assert!(validate_origin(&Url::parse("http://192.168.1.2:7878/").unwrap(), "[]").is_err());
        assert!(validate_origin(&Url::parse("http://192.168.1.2:7878/").unwrap(), "not-json").is_err());
    }

    #[test]
    fn validate_origin_allows_tailnet_hosts_without_saved_entry() {
        for ok in [
            "http://100.64.0.3:7878/",
            "http://100.127.255.1:7878/",
            "http://[fd7a:115c:a1e0::1]:7878/",
            "https://home-server.tail9200c4.ts.net/",
            "https://HOME-SERVER.tail9200c4.ts.net./",
        ] {
            assert!(validate_origin(&Url::parse(ok).unwrap(), "[]").is_ok(), "{ok}");
        }
        for bad in ["http://100.128.0.1:7878/", "http://100.63.0.1:7878/", "https://ts.net.evil.com/", "https://evilts.net/"] {
            assert!(validate_origin(&Url::parse(bad).unwrap(), "[]").is_err(), "{bad}");
        }
    }

    #[test]
    fn build_request_omits_origin_and_sets_local_host() {
        let get = String::from_utf8(build_request("GET", "/api/remote/n1/check", Some("ignored"))).unwrap();
        assert!(get.starts_with("GET /api/remote/n1/check HTTP/1.1\r\n"));
        assert!(get.contains(&format!("Host: 127.0.0.1:{PORT}\r\n")));
        assert!(!get.to_ascii_lowercase().contains("origin:"));
        assert!(get.ends_with("Content-Length: 0\r\nConnection: close\r\n\r\n"));

        let post = String::from_utf8(build_request("POST", "/api/remote/n1/action", Some("{\"action\":\"install-client\"}"))).unwrap();
        assert!(post.starts_with("POST /api/remote/n1/action HTTP/1.1\r\n"));
        assert!(post.contains("Content-Type: application/json\r\n"));
        assert!(post.contains("Content-Length: 27\r\n"));
        assert!(!post.to_ascii_lowercase().contains("origin:"));
        assert!(post.ends_with("\r\n\r\n{\"action\":\"install-client\"}"));
    }

    #[test]
    fn parse_response_handles_content_length_eof_and_chunked() {
        let cl = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        assert_eq!(parse_response(cl, false), Some((200, b"{\"ok\":true}".to_vec())));

        let eof = b"HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{\"error\":\"no\"}";
        assert_eq!(parse_response(eof, false), None);
        assert_eq!(parse_response(eof, true), Some((403, b"{\"error\":\"no\"}".to_vec())));

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"ok\"\r\n6\r\n:true}\r\n0\r\n\r\n";
        assert_eq!(parse_response(chunked, false), Some((200, b"{\"ok\":true}".to_vec())));
    }

    #[test]
    fn validate_request_allows_android_whitelist_and_long_timeout() {
        let allowed = [
            ("GET", "/api/android/state", None, ("GET", "android_state")),
            ("GET", "/api/android/remote", None, ("GET", "android_remote")),
            ("GET", "/api/android/remote/mirror", None, ("GET", "android_mirrors")),
            (
                "POST",
                "/api/android/remote/mirror",
                Some("{\"machine\":\"mac\",\"serial\":\"emulator-5554\"}"),
                ("POST", "android_mirror"),
            ),
            (
                "DELETE",
                "/api/android/remote/mirror/550e8400-e29b-41d4-a716-446655440000",
                None,
                ("DELETE", "android_stop_mirror"),
            ),
            (
                "POST",
                "/api/components/android/parts/scrcpy/install",
                None,
                ("POST", "android_scrcpy_install"),
            ),
            ("GET", "/api/components/android/log?from=0", None, ("GET", "android_log")),
            ("GET", "/api/components/android/log?from=12345", None, ("GET", "android_log")),
        ];
        for (method, path, body, expected) in allowed {
            let got = validate_request(method, path, body).unwrap();
            assert_eq!(got, expected);
            assert_eq!(read_timeout_for(got.1), READ_TIMEOUT_LONG);
        }
        let max_id = "a".repeat(64);
        assert!(validate_request("DELETE", &format!("/api/android/remote/mirror/{max_id}"), None).is_ok());
    }

    #[test]
    fn validate_request_rejects_disallowed_android_paths_and_params() {
        let too_long_id = "a".repeat(65);
        for (method, path) in [
            ("POST", "/api/android/state"),
            ("GET", "/api/android/state?x=1"),
            ("POST", "/api/android/avd"),
            ("POST", "/api/android/share"),
            ("POST", "/api/android/share/grant"),
            ("DELETE", "/api/android/avd/Pixel8"),
            ("POST", "/api/android/remote"),
            ("DELETE", "/api/android/remote/mirror"),
            ("DELETE", "/api/android/remote/mirror/"),
            ("DELETE", "/api/android/remote/mirror/bad_id"),
            ("DELETE", "/api/android/remote/mirror/bad.id"),
            ("DELETE", "/api/android/remote/mirror/a/b"),
            ("DELETE", "/api/android/remote/mirror/abc?x=1"),
            ("DELETE", &format!("/api/android/remote/mirror/{too_long_id}")),
            ("GET", "/api/components/android/parts/scrcpy/install"),
            ("POST", "/api/components/android/parts/studio/install"),
            ("POST", "/api/components/android/update"),
            ("GET", "/api/components/android/log"),
            ("GET", "/api/components/android/log?from="),
            ("GET", "/api/components/android/log?from=-1"),
            ("GET", "/api/components/android/log?from=abc"),
            ("GET", "/api/components/android/log?from=0&extra=1"),
            ("GET", "/api/components/android/log?from=0#frag"),
            ("GET", "/api/components/claude/log?from=0"),
            ("POST", "/api/components/android/log?from=0"),
        ] {
            assert!(
                validate_request(method, path, None).is_err(),
                "expected ({method}, {path:?}) to be rejected"
            );
        }
    }
}
