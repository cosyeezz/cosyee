// 远程管理客户端（桌面和手机都用）：把管理接口请求发到另一台主机的守护进程 http://<host>:7879/manage/v1。
// 连接方式和 probe 命令一样分流：内置 Tailscale 开着时走它的 SOCKS5，否则直连。
use std::net::Ipv6Addr;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const DAEMON_PORT: u16 = 7879;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_RESPONSE: usize = 16 * 1024 * 1024;
const OFFLINE: &str = "这台主机没有开启远程管理（或不在线）";

/// 和本机命令 manage 的错误同一个形状；status 0 表示没拿到对方的回应
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct RemoteErr {
    pub status: u16,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running: Option<u64>,
}

impl RemoteErr {
    fn new(status: u16, kind: Option<&str>, error: impl Into<String>) -> Self {
        RemoteErr { status, error: error.into(), kind: kind.map(str::to_string), running: None }
    }
    fn offline() -> Self {
        Self::new(0, Some("offline"), OFFLINE)
    }
    fn invalid(error: &str) -> Self {
        Self::new(400, Some("invalid"), error)
    }
}

/// 返回 (用来连接的地址, Host 头)。只接受机器名或 IP，不带端口和路径。
fn normalize_host(host: &str) -> Result<(String, String), RemoteErr> {
    let bad = || RemoteErr::invalid("主机地址无效（只填机器名或 IP）");
    let h = host.trim();
    let inner = match h.strip_prefix('[') {
        Some(rest) => rest.strip_suffix(']').filter(|ip| ip.contains(':')).ok_or_else(bad)?,
        None => h,
    };
    if inner.contains(':') {
        inner.parse::<Ipv6Addr>().map_err(|_| bad())?;
        return Ok((inner.to_string(), format!("[{inner}]:{DAEMON_PORT}")));
    }
    let ok = !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !ok {
        return Err(bad());
    }
    Ok((inner.to_string(), format!("{inner}:{DAEMON_PORT}")))
}

/// 空格、非 ASCII 等做百分号编码；已经编码过的内容保持原样
fn encode_path(path: &str) -> Result<String, RemoteErr> {
    if !path.starts_with('/') || path.chars().any(|c| c.is_control()) {
        return Err(RemoteErr::invalid("接口路径无效"));
    }
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        if b.is_ascii_graphic() && !matches!(b, b'"' | b'<' | b'>' | b'#') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    Ok(out)
}

/// 耗时任务（安装、编译）只是发起，进度靠轮询；这里给的是那些要当场联网或跑子进程的接口
fn timeout_for(method: &str, path: &str) -> Duration {
    let path = path.split('?').next().unwrap_or(path);
    let component = |op: &str| path.starts_with("/components/") && path.ends_with(op);
    let secs = match path {
        "/check" => 100,
        "/gh/repos" => 60,
        "/gh/login" if method == "GET" => 10,
        "/start" | "/stop" | "/config" | "/gh/login" | "/gh/branches" | "/gh/status" | "/gh/logout"
        | "/source/inspect" | "/source/origin" => 30,
        "/tailnet/rename" | "/tailnet/relay" => 20,
        _ if component("/check") || component("/update") || component("/service") => 40,
        _ => 10,
    };
    Duration::from_secs(secs)
}

/// path 是 /manage/v1 之后的部分
pub(crate) fn request_bytes(method: &str, host_header: &str, path: &str, body: Option<&Value>) -> Vec<u8> {
    let body = body.filter(|b| !b.is_null()).map(Value::to_string).unwrap_or_default();
    format!(
        "{method} /manage/v1{path} HTTP/1.1\r\nHost: {host_header}\r\nContent-Type: application/json\r\n\
         Accept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

/// 解析回应。ended=false 时只有按 Content-Length 收全了才返回结果。
pub(crate) fn parse_response(raw: &[u8], ended: bool) -> Option<(u16, Vec<u8>)> {
    let head_end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..head_end]).ok()?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next()?;
    if !status_line.starts_with("HTTP/1.") {
        return None;
    }
    let status = status_line.split(' ').nth(1)?.parse().ok()?;
    let length = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok());
    let body = &raw[head_end + 4..];
    match length {
        Some(n) => body.get(..n).map(|b| (status, b.to_vec())),
        None => ended.then(|| (status, body.to_vec())),
    }
}

fn decode_reply(status: u16, body: &[u8]) -> Result<Value, RemoteErr> {
    let value = serde_json::from_slice::<Value>(body);
    if (200..300).contains(&status) {
        return value.map_err(|_| RemoteErr::new(status, None, "远程主机返回的数据无法解析"));
    }
    let value = value.unwrap_or(Value::Null);
    let text = |k: &str| value.get(k).and_then(Value::as_str);
    Err(RemoteErr {
        status,
        error: text("error").map(str::to_string).unwrap_or_else(|| format!("远程主机返回错误（HTTP {status}）")),
        kind: text("kind").map(str::to_string),
        running: value.get("running").and_then(Value::as_u64),
    })
}

/// 在已经建立的连接上发一个请求并读回应
pub(crate) async fn exchange(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    method: &str,
    host_header: &str,
    path: &str,
    body: Option<&Value>,
    timeout: Duration,
) -> Result<Value, RemoteErr> {
    let mut raw = Vec::new();
    let io = async {
        stream.write_all(&request_bytes(method, host_header, path, body)).await?;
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
    let finished = tokio::time::timeout(timeout, io).await;
    if let Some((status, body)) = parse_response(&raw, matches!(finished, Ok(Ok(())))) {
        return decode_reply(status, &body);
    }
    Err(match finished {
        Err(_) => RemoteErr::new(0, None, "等待远程主机响应超时"),
        // 一个字节都没收到就断了：守护进程拒绝了这个来源，或经代理连不到对方
        _ if raw.is_empty() => RemoteErr::offline(),
        _ => RemoteErr::new(0, None, "远程主机的回应不完整"),
    })
}

#[tauri::command]
pub async fn remote_manage(host: String, method: String, path: String, body: Option<Value>) -> Result<Value, RemoteErr> {
    let (address, host_header) = normalize_host(&host)?;
    let method = method.to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "PUT" | "POST") {
        return Err(RemoteErr::invalid("不支持的请求方法"));
    }
    let path = path.strip_prefix("/manage/v1").filter(|p| p.starts_with('/')).unwrap_or(&path);
    let path = encode_path(path)?;
    let stream = crate::tailnet::dial_tcp(&address, DAEMON_PORT, CONNECT_TIMEOUT)
        .await
        .map_err(|_| RemoteErr::offline())?;
    exchange(stream, &method, &host_header, &path, body.as_ref(), timeout_for(&method, &path)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn host_accepts_names_and_ips_only() {
        assert_eq!(normalize_host(" my-pc ").unwrap(), ("my-pc".into(), "my-pc:7879".into()));
        assert_eq!(normalize_host("100.64.0.1").unwrap().1, "100.64.0.1:7879");
        for v6 in ["fd7a:115c:a1e0::1", "[fd7a:115c:a1e0::1]"] {
            assert_eq!(normalize_host(v6).unwrap(), ("fd7a:115c:a1e0::1".into(), "[fd7a:115c:a1e0::1]:7879".into()));
        }
        for bad in ["", "pc:80", "a/b", "a?b", "a#b", "user@pc", "a b", "pc\r\nX: 1", "[pc]", "[::1", "http://pc"] {
            assert!(normalize_host(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn path_is_encoded_and_cannot_inject_headers() {
        assert_eq!(encode_path("/log?from=3").unwrap(), "/log?from=3");
        assert_eq!(encode_path("/fs/list?path=D%3A%5Ca").unwrap(), "/fs/list?path=D%3A%5Ca");
        assert_eq!(encode_path("/fs/list?path=/a b/中#").unwrap(), "/fs/list?path=/a%20b/%E4%B8%AD%23");
        assert!(encode_path("status").is_err());
        assert!(encode_path("/a\r\nHost: x").is_err());
    }

    #[test]
    fn timeouts_follow_route() {
        let t = |m, p| timeout_for(m, p).as_secs();
        assert_eq!(t("GET", "/status"), 10);
        assert_eq!(t("GET", "/log?from=1"), 10);
        assert_eq!(t("POST", "/start"), 30);
        assert_eq!(t("POST", "/gh/login"), 30);
        assert_eq!(t("GET", "/gh/login"), 10);
        assert_eq!(t("GET", "/gh/branches?repo=a/b"), 30);
        assert_eq!(t("GET", "/gh/repos"), 60);
        assert_eq!(t("POST", "/check"), 100);
        assert_eq!(t("POST", "/components/gh/check"), 40);
        assert_eq!(t("GET", "/components/gh/log?from=0"), 10);
    }

    #[test]
    fn response_parsing_waits_for_full_body() {
        let full = b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\n{\"a\":1}";
        assert_eq!(parse_response(full, false), Some((200, b"{\"a\":1}".to_vec())));
        assert_eq!(parse_response(&full[..full.len() - 1], true), None, "没收全");
        let open = b"HTTP/1.1 200 OK\r\n\r\n{}";
        assert_eq!(parse_response(open, false), None);
        assert_eq!(parse_response(open, true), Some((200, b"{}".to_vec())));
        assert_eq!(parse_response(b"SSH-2.0-x\r\n\r\n", true), None);
    }

    #[test]
    fn error_replies_pass_through() {
        assert_eq!(decode_reply(200, br#"{"ok":true}"#), Ok(json!({ "ok": true })));
        let e = decode_reply(409, "{\"error\":\"忙\",\"kind\":\"busy\",\"running\":2}".as_bytes()).unwrap_err();
        assert_eq!(
            serde_json::to_value(&e).unwrap(),
            json!({ "status": 409, "error": "忙", "kind": "busy", "running": 2 })
        );
        let e = decode_reply(500, b"oops").unwrap_err();
        assert!(e.error.contains("500") && e.kind.is_none());
        assert_eq!(
            serde_json::to_value(RemoteErr::offline()).unwrap(),
            json!({ "status": 0, "kind": "offline", "error": OFFLINE })
        );
    }

    #[test]
    fn silent_disconnect_is_offline_and_silence_times_out() {
        tauri::async_runtime::block_on(async {
            let (client, server) = tokio::io::duplex(1024);
            let task = tauri::async_runtime::spawn(async move {
                let mut server = server;
                let _ = server.read(&mut [0u8; 1024]).await;
                drop(server);
            });
            let e = exchange(client, "GET", "pc:7879", "/status", None, Duration::from_secs(5)).await.unwrap_err();
            assert_eq!(e, RemoteErr::offline());
            task.await.unwrap();

            let (client, _silent) = tokio::io::duplex(1024);
            let e = exchange(client, "GET", "pc:7879", "/status", None, Duration::from_millis(100)).await.unwrap_err();
            assert_eq!((e.status, e.error.as_str()), (0, "等待远程主机响应超时"));
        });
    }
}
