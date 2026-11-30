// 远程管理守护进程（可执行文件带 --daemon 运行：不建窗口、不初始化 webview），监听 7879，把请求交给 manage::dispatch。
// 后半部分是图形客户端这边和它打交道的代码：拉起、让它退出、开机自启。
//
// 访问控制：只接受本机和 Tailscale 网段来的连接。本机的浏览器页面也在这个范围里，所以另外
// 拒绝带 Origin 的请求、要求写操作用 application/json（挡住跨站请求）；本机发来的连接还限制 Host
// （挡住 DNS 重绑定）。别的 tailnet 设备不限 Host：headscale 自定义域名、MagicDNS 都能用。
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, Semaphore};

use crate::manage::{self, ApiErr, Ctx};
use crate::{config, gh, local, remote};

pub const PORT: u16 = remote::DAEMON_PORT;
const MAX_HEAD: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CONNECTIONS: u32 = 32;

/// 本机和 Tailscale 网段（100.64.0.0/10、fd7a:115c:a1e0::/48）
pub fn allowed_source(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback() || o[0] == 100 && (64..128).contains(&o[1])
        }
        IpAddr::V6(v6) => v6.is_loopback() || v6.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
    }
}

/// 本机发来的连接要严格检查 Host。除了回环地址，来源和被连接的地址相同也是本机
/// （网页的域名被重绑定到本机的 tailnet 地址时就是这样）；拿不到本端地址时按本机处理。
fn needs_strict_host(peer: IpAddr, local: Option<IpAddr>) -> bool {
    let peer = peer.to_canonical();
    peer.is_loopback() || local.is_none_or(|l| l.to_canonical() == peer)
}

/// 本机连接的 Host 只认 IP、localhost、不带点的机器名、*.ts.net、*.local：别的域名可能是被解析到本机的外部网站
fn allowed_host(host: &str) -> bool {
    let port_ok = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    let name = if let Some(rest) = host.strip_prefix('[') {
        return rest.split_once(']').is_some_and(|(ip, tail)| {
            ip.parse::<Ipv6Addr>().is_ok() && (tail.is_empty() || tail.strip_prefix(':').is_some_and(port_ok))
        });
    } else {
        match host.split_once(':') {
            Some((name, port)) if port_ok(port) => name,
            Some(_) => return host.parse::<Ipv6Addr>().is_ok(),
            None => host,
        }
    };
    if name.parse::<Ipv4Addr>().is_ok() {
        return true;
    }
    let name = name.trim_end_matches('.').to_ascii_lowercase();
    !name.is_empty() && (!name.contains('.') || name.ends_with(".ts.net") || name.ends_with(".local"))
}

#[derive(Debug, PartialEq, Eq)]
struct Head {
    method: String,
    path: String,
    content_length: usize,
}

type Rejection = (u16, &'static str);

/// 解析并检查请求头（不含结尾空行）
fn parse_head(head: &str, strict_host: bool) -> Result<Head, Rejection> {
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let (Some(method), Some(path), Some(version), None) = (first.next(), first.next(), first.next(), first.next())
    else {
        return Err((400, "请求格式不对"));
    };
    if !version.starts_with("HTTP/1.") {
        return Err((400, "请求格式不对"));
    }
    let mut host = None;
    let mut length: Option<usize> = None;
    let mut json_body = false;
    for line in lines {
        let (name, value) = line.split_once(':').ok_or((400, "请求格式不对"))?;
        let value = value.trim();
        match name.to_ascii_lowercase().as_str() {
            "origin" => return Err((403, "拒绝访问：不接受网页发来的请求")),
            "host" if host.replace(value).is_some() => return Err((400, "请求格式不对")),
            "content-length" => {
                let n = value.parse().map_err(|_| (400, "请求长度无效"))?;
                if length.replace(n).is_some_and(|old| old != n) {
                    return Err((400, "请求长度无效"));
                }
            }
            "transfer-encoding" => return Err((400, "不支持分块请求")),
            "content-type" => {
                let kind = value.split(';').next().unwrap_or("").trim();
                json_body = kind.eq_ignore_ascii_case("application/json");
            }
            _ => {}
        }
    }
    if strict_host && !host.is_some_and(allowed_host) {
        return Err((403, "拒绝访问：在本机访问远程管理请用 localhost 或 IP"));
    }
    if !matches!(method, "GET" | "PUT" | "POST") {
        return Err((405, "不支持的请求方法"));
    }
    if !path.starts_with("/manage/v1/") {
        return Err((404, "没有这个接口"));
    }
    if method != "GET" && !json_body {
        return Err((415, "需要 Content-Type: application/json"));
    }
    let content_length = length.unwrap_or(0);
    if content_length > MAX_BODY {
        return Err((413, "请求内容太大"));
    }
    Ok(Head { method: method.into(), path: path.into(), content_length })
}

struct Request {
    method: String,
    path: String,
    body: Option<Value>,
}

/// Err(None)：连接断了或没发完整，不用回应
async fn read_request(stream: &mut (impl AsyncRead + Unpin), strict_host: bool) -> Result<Request, Option<Rejection>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if buf.len() > MAX_HEAD {
            return Err(Some((431, "请求头太大")));
        }
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return Err(None),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    if head_end > MAX_HEAD {
        return Err(Some((431, "请求头太大")));
    }
    let head = std::str::from_utf8(&buf[..head_end]).map_err(|_| Some((400, "请求格式不对")))?;
    let head = parse_head(head, strict_host).map_err(Some)?;
    let mut body = buf.split_off(head_end + 4);
    while body.len() < head.content_length {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return Err(None),
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }
    body.truncate(head.content_length);
    let body = if body.is_empty() {
        None
    } else {
        Some(serde_json::from_slice(&body).map_err(|_| Some((400, "请求内容不是有效的 JSON")))?)
    };
    Ok(Request { method: head.method, path: head.path, body })
}

fn response_bytes(status: u16, body: &Value) -> Vec<u8> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        s if s < 500 => "Error",
        _ => "Internal Server Error",
    };
    let body = body.to_string();
    format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

/// 连接的来源
#[derive(Clone, Copy)]
pub(crate) struct Peer {
    /// 回环连接（只有它能让守护进程退出）
    pub loopback: bool,
    /// 要不要检查 Host
    pub strict_host: bool,
}

/// 一个连接只处理一个请求
pub(crate) async fn serve_connection(mut stream: impl AsyncRead + AsyncWrite + Unpin, peer: Peer) {
    let (status, body) = match tokio::time::timeout(IO_TIMEOUT, read_request(&mut stream, peer.strict_host)).await {
        Err(_) | Ok(Err(None)) => return,
        Ok(Err(Some((status, message)))) => {
            let kind = if status == 404 { "notfound" } else { "invalid" };
            let body = if status == 403 { json!({ "error": message }) } else { json!({ "error": message, "kind": kind }) };
            (status, body)
        }
        Ok(Ok(r)) => match manage::dispatch(&r.method, &r.path, r.body, Ctx { daemon: true, loopback: peer.loopback }).await {
            Ok(v) => (200, v),
            Err(e) => (e.status, e.body()),
        },
    };
    let _ = tokio::time::timeout(IO_TIMEOUT, async {
        stream.write_all(&response_bytes(status, &body)).await?;
        stream.shutdown().await
    })
    .await;
}

// ───────────── 退出 ─────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Exit {
    /// 手头的安装 / 编译做完再退（关闭远程管理时）
    Graceful,
    /// 马上退（客户端要更新自己）
    Now,
}

static EXIT: Mutex<Option<Exit>> = Mutex::new(None);

/// 当前请求的回应发出去之后守护进程退出
pub fn request_exit(kind: Exit) {
    let mut exit = EXIT.lock().unwrap_or_else(|e| e.into_inner());
    *exit = (*exit).max(Some(kind));
}

fn pending_exit() -> Option<Exit> {
    *EXIT.lock().unwrap_or_else(|e| e.into_inner())
}

// ───────────── 监听 ─────────────

fn bind(addr: SocketAddr) -> std::io::Result<std::net::TcpListener> {
    use socket2::{Domain, Protocol, Socket, Type};
    // socket2 建出的套接字不会被子进程继承：守护进程启动的服务端不能占着 7879
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))?;
    if addr.is_ipv6() {
        socket.set_only_v6(true)?;
    }
    // Windows 上 SO_REUSEADDR 允许抢占别人正在监听的端口，只在 unix 开（用来跳过 TIME_WAIT）
    #[cfg(unix)]
    socket.set_reuse_address(true)?;
    socket.bind(&addr.into())?;
    socket.listen(64)?;
    socket.set_nonblocking(true)?;
    Ok(socket.into())
}

/// IPv4 必须成功；IPv6 只有「端口被占」才算失败（系统可能没开 IPv6）
fn bind_all(port: u16) -> Result<Vec<std::net::TcpListener>, String> {
    let fail = |e: std::io::Error| format!("无法监听 {port} 端口：{e}");
    let mut listeners = vec![bind((Ipv4Addr::UNSPECIFIED, port).into()).map_err(fail)?];
    match bind((Ipv6Addr::UNSPECIFIED, port).into()) {
        Ok(l) => listeners.push(l),
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => return Err(fail(e)),
        Err(e) => eprintln!("不监听 IPv6：{e}"),
    }
    Ok(listeners)
}

async fn accept_loop(listener: TcpListener, slots: Arc<Semaphore>, exit: mpsc::UnboundedSender<()>) {
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(200)).await;
            continue;
        };
        // 来源不在允许范围的直接断开
        if !allowed_source(peer.ip()) {
            continue;
        }
        // 并发太多时丢掉新连接
        let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
        let exit = exit.clone();
        let from = Peer {
            loopback: peer.ip().to_canonical().is_loopback(),
            strict_host: needs_strict_host(peer.ip(), stream.local_addr().ok().map(|a| a.ip())),
        };
        tauri::async_runtime::spawn(async move {
            serve_connection(stream, from).await;
            drop(slot);
            if pending_exit().is_some() {
                let _ = exit.send(());
            }
        });
    }
}

async fn serve() -> Result<(), String> {
    let listeners = bind_all(PORT)?;
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS as usize));
    let (exit_tx, mut exit_rx) = mpsc::unbounded_channel();
    let mut accepting = Vec::new();
    for listener in listeners {
        let listener = TcpListener::from_std(listener).map_err(|e| e.to_string())?;
        accepting.push(tauri::async_runtime::spawn(accept_loop(listener, slots.clone(), exit_tx.clone())));
    }
    let _ = exit_rx.recv().await;
    // 停止监听（端口立即空出来），在途的请求给一点时间把回应发完
    for task in accepting {
        task.abort();
        let _ = task.await;
    }
    let drain = if pending_exit() == Some(Exit::Now) { 1 } else { 15 };
    let _ = tokio::time::timeout(Duration::from_secs(drain), slots.acquire_many(MAX_CONNECTIONS)).await;
    if pending_exit() == Some(Exit::Graceful) {
        while local::busy_here() || local::offline_jobs_running() {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
    Ok(())
}

pub fn run() {
    if let Err(e) = tauri::async_runtime::block_on(serve()) {
        // 端口被占（通常是已经有一个守护进程）时直接退出
        eprintln!("{e}");
        std::process::exit(1);
    }
    gh::cancel_login();
}

// ───────────── 图形客户端这边 ─────────────

fn loopback() -> SocketAddr {
    (Ipv4Addr::LOCALHOST, PORT).into()
}

/// 7879 上有没有东西在监听
pub fn daemon_running() -> bool {
    std::net::TcpStream::connect_timeout(&loopback(), Duration::from_millis(300)).is_ok()
}

/// 向本机守护进程发请求
fn local_request(method: &str, path: &str, body: &Value) -> Result<(u16, Value), String> {
    let fail = |e: std::io::Error| format!("无法联系本机的远程管理：{e}");
    let mut s = std::net::TcpStream::connect_timeout(&loopback(), Duration::from_millis(500)).map_err(fail)?;
    s.set_read_timeout(Some(IO_TIMEOUT)).map_err(fail)?;
    s.set_write_timeout(Some(IO_TIMEOUT)).map_err(fail)?;
    s.write_all(&remote::request_bytes(method, &format!("127.0.0.1:{PORT}"), path, Some(body))).map_err(fail)?;
    let mut raw = Vec::new();
    let read = s.take(MAX_BODY as u64).read_to_end(&mut raw);
    match remote::parse_response(&raw, true) {
        Some((status, body)) => Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null))),
        None => Err(read.map_or_else(fail, |_| "本机的远程管理没有回应".into())),
    }
}

/// 让本机守护进程退出；本来就没在运行算成功
pub fn ask_exit() -> Result<(), ApiErr> {
    if !daemon_running() {
        return Ok(());
    }
    let (status, body) = local_request("POST", "/daemon/exit", &json!({})).map_err(ApiErr::internal)?;
    if (200..300).contains(&status) {
        return Ok(());
    }
    let message = body.get("error").and_then(Value::as_str).unwrap_or("远程管理拒绝退出").to_string();
    let busy = body.get("kind").and_then(Value::as_str) == Some("busy");
    Err(if busy { ApiErr::busy(message) } else { ApiErr::new(status, None, message) })
}

/// 让本机守护进程退出，并等它让出端口和程序文件（更新客户端、安装器和卸载器调用 --daemon-stop 时用）
pub fn stop_and_wait() -> Result<(), String> {
    if !daemon_running() {
        return Ok(());
    }
    ask_exit().map_err(|e| format!("无法让远程管理退出：{}", e.error))?;
    for _ in 0..50 {
        if !daemon_running() {
            // 端口先关，进程随后才结束（它最多再花 1 秒发完在途回应）
            std::thread::sleep(Duration::from_millis(1500));
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("远程管理没有按时退出".into())
}

/// 关掉远程管理开关后，让正在运行的守护进程知道（它做完手头的事就退出）
pub fn notify_remote_disabled() {
    if daemon_running() {
        if let Err(e) = local_request("PUT", "/config", &json!({ "remote": false })) {
            local::log(e);
        }
    }
}

fn spawn_daemon() -> Result<(), String> {
    // AppImage 里 current_exe 指向临时挂载点，客户端一退就没了
    let exe = std::env::var_os("APPIMAGE")
        .filter(|_| cfg!(target_os = "linux"))
        .map(std::path::PathBuf::from)
        .map_or_else(std::env::current_exe, Ok)
        .map_err(|e| format!("找不到客户端程序：{e}"))?;
    let mut c = Command::new(exe);
    c.arg("--daemon")
        .current_dir(config::user_home())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0000_0008 | 0x0800_0000); // DETACHED_PROCESS | CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let mut child = c.spawn().map_err(|e| format!("无法启动远程管理：{e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// 没在运行就拉起来，并确认它开始监听了
pub fn ensure_running() -> Result<(), String> {
    if daemon_running() {
        return Ok(());
    }
    spawn_daemon()?;
    for _ in 0..30 {
        std::thread::sleep(Duration::from_millis(100));
        if daemon_running() {
            return Ok(());
        }
    }
    Err(format!("远程管理守护进程没有启动（{PORT} 端口可能被占用）"))
}

/// 图形客户端启动时：开着远程管理就确保自启项指向当前程序、守护进程在运行
pub fn ensure_on_startup() {
    if !config::load().remote {
        return;
    }
    for result in [set_autostart(true), ensure_running()] {
        if let Err(e) = result {
            local::log(e);
        }
    }
}

// ───────────── 开机自启 ─────────────

/// 测试里不碰系统的自启设置；手动实测时设 COSYEE_NO_AUTOSTART=1
pub fn set_autostart(enabled: bool) -> Result<(), String> {
    if cfg!(test) || std::env::var_os("COSYEE_NO_AUTOSTART").is_some_and(|v| v == "1") {
        return Ok(());
    }
    autostart(enabled).map_err(|e| format!("设置开机自启失败：{e}"))
}

#[cfg(windows)]
fn autostart(enabled: bool) -> Result<(), String> {
    use winreg::enums::HKEY_CURRENT_USER;
    const VALUE: &str = "CosyeeDaemon";
    let (key, _) = winreg::RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run")
        .map_err(|e| e.to_string())?;
    if enabled {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        key.set_value(VALUE, &format!("\"{}\" --daemon", exe.display())).map_err(|e| e.to_string())
    } else {
        match key.delete_value(VALUE) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

#[cfg(target_os = "macos")]
fn autostart(enabled: bool) -> Result<(), String> {
    const LABEL: &str = "com.cosyee.daemon";
    let dir = config::user_home().join("Library").join("LaunchAgents");
    let file = dir.join(format!("{LABEL}.plist"));
    if !enabled {
        // 只删文件：bootout 会把正在回应这次请求的守护进程一起杀掉
        return match std::fs::remove_file(&file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        };
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.display().to_string().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    // AbandonProcessGroup：守护进程退出时 launchd 不要连带杀掉它启动的服务端
    let content = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array><string>{exe}</string><string>--daemon</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>AbandonProcessGroup</key><true/>
</dict>
</plist>
"#
    );
    if std::fs::read_to_string(&file).is_ok_and(|old| old == content) {
        return Ok(());
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    config::write_atomic(&file, content.as_bytes()).map_err(|e| e.to_string())?;
    let uid = local::run("id", &["-u"]).ok_or("读取用户编号失败")?;
    let domain = format!("gui/{}", uid.trim());
    let launchctl = |args: &[&str]| Command::new("/bin/launchctl").args(args).output();
    // 之前没加载过时 bootout 会失败，忽略
    let _ = launchctl(&["bootout", &format!("{domain}/{LABEL}")]);
    let out = launchctl(&["bootstrap", &domain, &file.display().to_string()]).map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("launchctl 加载失败：{}", String::from_utf8_lossy(&out.stderr).trim()))
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn autostart(_enabled: bool) -> Result<(), String> {
    // Linux 只在客户端启动时拉起，不做开机自启
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpStream;

    #[test]
    fn only_loopback_and_tailscale_sources_are_allowed() {
        let yes = [
            "127.0.0.1", "127.8.9.10", "::1", "100.64.0.0", "100.101.102.103", "100.127.255.255",
            "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12::5", "::ffff:127.0.0.1", "::ffff:100.100.1.1",
        ];
        let no = [
            "0.0.0.0", "10.0.0.1", "172.16.0.1", "192.168.1.10", "100.63.255.255", "100.128.0.0", "101.64.0.1",
            "8.8.8.8", "::", "fe80::1", "fd7a:115c:a1e1::1", "fd00::1", "2001:db8::1", "::ffff:192.168.1.10",
        ];
        for ip in yes {
            assert!(allowed_source(ip.parse().unwrap()), "{ip}");
        }
        for ip in no {
            assert!(!allowed_source(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn host_header_rejects_foreign_domains() {
        for ok in [
            "127.0.0.1:7879", "localhost", "localhost:7879", "100.64.0.1:7879", "[::1]:7879", "[fd7a:115c:a1e0::1]",
            "::1", "my-pc:7879", "my-pc.tail1234.ts.net:7879", "MY-PC.Tail1234.TS.NET.:7879", "mac.local:7879",
        ] {
            assert!(allowed_host(ok), "{ok}");
        }
        for bad in [
            "", ":7879", "evil.example.com", "evil.example.com:7879", "127.0.0.1.nip.io:7879", "ts.net.evil.com",
            "my-pc:abc", "[::1]x", "[evil]:80", "a.b:1:2",
        ] {
            assert!(!allowed_host(bad), "{bad}");
        }
    }

    fn head(lines: &[&str]) -> Result<Head, Rejection> {
        parse_head(&lines.join("\r\n"), true)
    }

    #[test]
    fn host_is_strict_only_for_connections_from_this_machine() {
        let strict = |peer: &str, local: &str| needs_strict_host(peer.parse().unwrap(), Some(local.parse().unwrap()));
        assert!(strict("127.0.0.1", "127.0.0.1"));
        assert!(strict("::1", "::1"));
        assert!(strict("::ffff:127.0.0.1", "::ffff:127.0.0.1"));
        // 本机连自己的 tailnet 地址
        assert!(strict("100.100.1.1", "100.100.1.1"));
        assert!(strict("fd7a:115c:a1e0::5", "fd7a:115c:a1e0::5"));
        // 别的 tailnet 设备
        assert!(!strict("100.100.2.2", "100.100.1.1"));
        assert!(!strict("fd7a:115c:a1e0::6", "fd7a:115c:a1e0::5"));
        assert!(needs_strict_host("100.100.2.2".parse().unwrap(), None));
    }

    #[test]
    fn tailnet_peers_may_use_any_host_but_other_checks_remain() {
        let remote = |lines: &[&str]| parse_head(&lines.join("\r\n"), false);
        let json = "Content-Type: application/json";
        for host in ["Host: pc.headscale.example.com:7879", "Host: pc.corp.internal", "Host: my-pc.tail1234.ts.net:7879"] {
            assert!(remote(&["GET /manage/v1/status HTTP/1.1", host]).is_ok(), "{host}");
            assert!(remote(&["POST /manage/v1/stop HTTP/1.1", host, json]).is_ok(), "{host}");
        }
        let host = "Host: pc.headscale.example.com:7879";
        let status = |lines: &[&str]| remote(lines).unwrap_err().0;
        assert_eq!(status(&["GET /manage/v1/status HTTP/1.1", host, "Origin: http://pc.headscale.example.com"]), 403);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host]), 415);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host, "Content-Type: text/plain"]), 415);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host, host, json]), 400);
    }

    #[test]
    fn request_head_checks() {
        let host = "Host: 127.0.0.1:7879";
        let json = "Content-Type: application/json; charset=utf-8";
        assert_eq!(
            head(&["GET /manage/v1/status HTTP/1.1", host]),
            Ok(Head { method: "GET".into(), path: "/manage/v1/status".into(), content_length: 0 })
        );
        assert_eq!(head(&["PUT /manage/v1/config HTTP/1.1", host, json, "content-length: 2"]).unwrap().content_length, 2);
        let status = |lines: &[&str]| head(lines).unwrap_err().0;
        assert_eq!(status(&["GET /manage/v1/status HTTP/1.1"]), 403, "没有 Host");
        assert_eq!(status(&["GET /manage/v1/status HTTP/1.1", "Host: evil.example.com"]), 403);
        assert_eq!(status(&["GET /manage/v1/status HTTP/1.1", host, "Origin: http://127.0.0.1:7879"]), 403);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host]), 415);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host, "Content-Type: text/plain"]), 415);
        assert_eq!(status(&["DELETE /manage/v1/config HTTP/1.1", host, json]), 405);
        assert_eq!(status(&["GET /status HTTP/1.1", host]), 404);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host, json, "Transfer-Encoding: chunked"]), 400);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host, json, "Content-Length: 2000000"]), 413);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host, json, "Content-Length: 1", "Content-Length: 2"]), 400);
        assert_eq!(status(&["POST /manage/v1/stop HTTP/1.1", host, host, json]), 400);
        assert_eq!(status(&["GET /manage/v1/status", host]), 400);
        assert_eq!(status(&["GET /manage/v1/status HTTP/1.1", "broken"]), 400);
    }

    /// 真实的 TCP 往返：客户端用 remote.rs，服务端用这里的连接处理（随机端口，只调只读接口）
    #[test]
    fn remote_client_talks_to_connection_handler() {
        tauri::async_runtime::block_on(async {
            let listener = TcpListener::from_std(bind((Ipv4Addr::LOCALHOST, 0).into()).unwrap()).unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tauri::async_runtime::spawn(async move {
                // 前三个按本机连接处理，后两个按别的 tailnet 设备处理
                for i in 0..5 {
                    let (stream, _) = listener.accept().await.unwrap();
                    serve_connection(stream, Peer { loopback: i < 3, strict_host: i < 3 }).await;
                }
            });
            let call = |method: &'static str, path: &'static str, body: Option<Value>| async move {
                let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.unwrap();
                remote::exchange(stream, method, "127.0.0.1", path, body.as_ref(), Duration::from_secs(10)).await
            };
            let listing = call("GET", "/fs/list?path=", None).await.unwrap();
            assert!(listing["home"].is_string());
            let e = call("POST", "/source/inspect", Some(json!({ "path": "不是完整路径" }))).await.unwrap_err();
            assert_eq!((e.status, e.kind.as_deref()), (400, Some("invalid")));
            assert_eq!(e.error, "需要完整路径");
            let e = call("GET", "/nope", None).await.unwrap_err();
            assert_eq!((e.status, e.kind.as_deref()), (404, Some("notfound")));
            let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.unwrap();
            let custom = "pc.headscale.example.com";
            let listing = remote::exchange(stream, "GET", custom, "/fs/list?path=", None, Duration::from_secs(10)).await.unwrap();
            assert!(listing["home"].is_string());
            // 非回环来源仍然不能让守护进程退出
            let e = call("POST", "/daemon/exit", Some(json!({}))).await.unwrap_err();
            assert_eq!(e.status, 403);
            server.await.unwrap();
        });
    }

    #[test]
    fn second_listener_on_same_port_fails() {
        let first = bind((Ipv4Addr::UNSPECIFIED, 0).into()).unwrap();
        let port = first.local_addr().unwrap().port();
        assert!(bind_all(port).is_err());
    }
}
