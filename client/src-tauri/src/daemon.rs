// 远程管理守护进程（可执行文件带 --daemon 运行：不建窗口、不初始化 webview），监听 7879，把请求交给 manage::dispatch。
// 后半部分是图形客户端这边和它打交道的代码：拉起、让它退出、开机自启。
//
// 访问控制：只接受本机和 Tailscale 网段来的连接。本机的浏览器页面也在这个范围里，所以另外
// 拒绝带 Origin 的请求、要求写操作用 application/json（挡住跨站请求）；本机发来的连接还限制 Host
// （挡住 DNS 重绑定）。别的 tailnet 设备不限 Host：headscale 自定义域名、MagicDNS 都能用。
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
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

/// 仅允许本机回环来源（127.0.0.0/8、::1 及对应的 IPv4-mapped IPv6）
pub fn allowed_loopback_source(ip: IpAddr) -> bool {
    ip.to_canonical().is_loopback()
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
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Peer {
    /// 是否由独立守护进程（--daemon）收到
    pub daemon: bool,
    /// 回环连接（只有它能让守护进程退出）
    pub loopback: bool,
    /// 要不要检查 Host
    pub strict_host: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ServeMode {
    /// 远程管理守护进程（--daemon）：允许本机和 Tailscale 网段
    Daemon,
    /// GUI 进程内置回环管理端口：只允许回环来源，严格校验 Host
    LoopbackOnly,
}

fn peer_for(mode: ServeMode, peer_ip: IpAddr, local_ip: Option<IpAddr>) -> Option<Peer> {
    match mode {
        ServeMode::Daemon => {
            if !allowed_source(peer_ip) {
                return None;
            }
            Some(Peer {
                daemon: true,
                loopback: peer_ip.to_canonical().is_loopback(),
                strict_host: needs_strict_host(peer_ip, local_ip),
            })
        }
        ServeMode::LoopbackOnly => {
            if !allowed_loopback_source(peer_ip) {
                return None;
            }
            Some(Peer {
                daemon: false,
                loopback: true,
                strict_host: true,
            })
        }
    }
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
        Ok(Ok(r)) => match manage::dispatch(&r.method, &r.path, r.body, Ctx { daemon: peer.daemon, loopback: peer.loopback }).await {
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

fn bind_loopback(port: u16) -> std::io::Result<std::net::TcpListener> {
    bind((Ipv4Addr::LOCALHOST, port).into())
}

/// 端口交接时重试绑定回环监听套接字：遇到 AddrInUse 按给定间隔重试，其它错误或 should_continue 返回 false 时立刻停止。
fn bind_with_retry<T>(
    max_attempts: usize,
    delay: Duration,
    mut should_continue: impl FnMut() -> bool,
    mut try_bind: impl FnMut() -> std::io::Result<T>,
) -> Result<Option<T>, std::io::Error> {
    for attempt in 0..max_attempts {
        if !should_continue() {
            return Ok(None);
        }
        match try_bind() {
            Ok(v) => return Ok(Some(v)),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && attempt + 1 < max_attempts => {
                if !delay.is_zero() {
                    std::thread::sleep(delay);
                }
            }
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

async fn accept_loop(
    listener: TcpListener,
    mode: ServeMode,
    slots: Arc<Semaphore>,
    exit: Option<mpsc::UnboundedSender<()>>,
) {
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(200)).await;
            continue;
        };
        // 来源不在允许范围的直接断开
        let Some(from) = peer_for(mode, peer.ip(), stream.local_addr().ok().map(|a| a.ip())) else {
            continue;
        };
        // 并发太多时丢掉新连接
        let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
        let exit = exit.clone();
        tauri::async_runtime::spawn(async move {
            serve_connection(stream, from).await;
            drop(slot);
            if let Some(exit) = exit {
                if pending_exit().is_some() {
                    let _ = exit.send(());
                }
            }
        });
    }
}

/// 纯函数：守护进程启动后是否应自动拉起服务端（7878）。
/// - 远程管理未开 → false（跳过）
/// - 7878 已占用 → false（跳过）
/// - 远程管理已开且 7878 未占用 → true（拉起）
pub fn should_autostart_server(remote_enabled: bool, server_port_busy: bool) -> bool {
    remote_enabled && !server_port_busy
}

fn server_port_listening() -> bool {
    let addr: SocketAddr = (Ipv4Addr::LOCALHOST, local::PORT).into();
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

fn maybe_autostart_server() {
    let cfg = config::load();
    if !should_autostart_server(cfg.remote, server_port_listening()) {
        return;
    }
    let tailnet = cfg.tailnet.unwrap_or(true);
    if let Err(e) = local::request_start(Some(tailnet)) {
        local::log(format!("守护进程自动拉起服务端失败：{e:?}"));
    }
}

async fn serve() -> Result<(), String> {
    let listeners = bind_all(PORT)?;
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS as usize));
    let (exit_tx, mut exit_rx) = mpsc::unbounded_channel();
    let mut accepting = Vec::new();
    for listener in listeners {
        let listener = TcpListener::from_std(listener).map_err(|e| e.to_string())?;
        accepting.push(tauri::async_runtime::spawn(accept_loop(
            listener,
            ServeMode::Daemon,
            slots.clone(),
            Some(exit_tx.clone()),
        )));
    }
    crate::tailnet::system::start_auto_upgrade_checks();
    // 稳定运行时减少 CLI 调用，连接和登录阶段保持秒级反馈。
    let ctl_task = tauri::async_runtime::spawn(async {
        use crate::tailnet::controller::{current_state, tick_daemon_once, CtlState};
        loop {
            let _ = tauri::async_runtime::spawn_blocking(tick_daemon_once).await;
            let secs = if matches!(current_state(), CtlState::Running) { 5 } else { 1 };
            tokio::time::sleep(Duration::from_secs(secs)).await;
        }
    });
    // 守护进程启动后，若远程管理已开且 7878 未监听，则后台拉起服务端
    std::thread::spawn(maybe_autostart_server);
    let _ = exit_rx.recv().await;
    // 停止监听（端口立即空出来），在途的请求给一点时间把回应发完
    ctl_task.abort();
    let _ = ctl_task.await;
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

/// 在当前进程内提供只接受回环来源的管理 HTTP 服务（绑定 127.0.0.1:7879，Ctx { daemon: false, loopback: true }）。
/// 收到 stop_rx 信号后立即停止监听并释放端口。
pub async fn serve_loopback_only(
    listener: std::net::TcpListener,
    mut stop_rx: tokio::sync::oneshot::Receiver<()>,
) -> Result<(), String> {
    let listener = TcpListener::from_std(listener).map_err(|e| e.to_string())?;
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS as usize));
    let task = tauri::async_runtime::spawn(accept_loop(listener, ServeMode::LoopbackOnly, slots, None));
    let _ = (&mut stop_rx).await;
    task.abort();
    let _ = task.await;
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

struct LoopbackHandle {
    stop_tx: Option<tokio::sync::oneshot::Sender<()>>,
    done_rx: std::sync::mpsc::Receiver<()>,
}

static LOOPBACK: Mutex<Option<LoopbackHandle>> = Mutex::new(None);
/// 每次停掉回环端口或发起新一轮交接重试都递增，避免并发开关 remote 时旧重试抢占端口
static LOOPBACK_EPOCH: AtomicU64 = AtomicU64::new(0);

const HANDOVER_RETRY_ATTEMPTS: usize = 50;
const HANDOVER_RETRY_DELAY: Duration = Duration::from_millis(100);

fn loopback() -> SocketAddr {
    (Ipv4Addr::LOCALHOST, PORT).into()
}

/// 7879 端口上有没有东西在监听（不论是外部守护进程还是当前 GUI 的回环服务）
fn port_listening() -> bool {
    std::net::TcpStream::connect_timeout(&loopback(), Duration::from_millis(300)).is_ok()
}

/// 当前 GUI 进程自己是否正在监听回环管理端口
pub fn loopback_running() -> bool {
    LOOPBACK.lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

/// 7879 上有没有外部守护进程在监听（当前 GUI 自己的回环服务不算）
pub fn daemon_running() -> bool {
    !loopback_running() && port_listening()
}

fn install_loopback(listener: std::net::TcpListener, expected_epoch: u64) -> bool {
    let mut slot = LOOPBACK.lock().unwrap_or_else(|e| e.into_inner());
    if LOOPBACK_EPOCH.load(Ordering::SeqCst) != expected_epoch || slot.is_some() {
        return false;
    }
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = serve_loopback_only(listener, stop_rx).await {
            local::log(format!("本机管理端口异常退出：{e}"));
        }
        let _ = done_tx.send(());
    });
    *slot = Some(LoopbackHandle { stop_tx: Some(stop_tx), done_rx });
    true
}

/// 在当前 GUI 进程内同步绑定并启动回环管理端口（127.0.0.1:7879）
pub fn start_loopback() -> std::io::Result<bool> {
    if loopback_running() {
        return Ok(false);
    }
    let epoch = LOOPBACK_EPOCH.load(Ordering::SeqCst);
    let listener = bind_loopback(PORT)?;
    Ok(install_loopback(listener, epoch))
}

/// 停掉当前 GUI 进程的回环管理端口并等待端口释放（开启远程管理或客户端自更新前调用）
pub fn stop_loopback() {
    LOOPBACK_EPOCH.fetch_add(1, Ordering::SeqCst);
    let handle = LOOPBACK.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(mut h) = handle {
        if let Some(tx) = h.stop_tx.take() {
            let _ = tx.send(());
        }
        let _ = h.done_rx.recv_timeout(Duration::from_secs(2));
    }
}

/// 关闭远程管理后，在后台等待守护进程让出 7879 端口并重新拉起 GUI 回环管理端口
pub fn start_loopback_async() {
    let epoch = LOOPBACK_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    if loopback_running() {
        return;
    }
    std::thread::spawn(move || {
        let result = bind_with_retry(
            HANDOVER_RETRY_ATTEMPTS,
            HANDOVER_RETRY_DELAY,
            || LOOPBACK_EPOCH.load(Ordering::SeqCst) == epoch && !config::load().remote && !loopback_running(),
            || bind_loopback(PORT),
        );
        match result {
            Ok(Some(listener)) => {
                install_loopback(listener, epoch);
            }
            Ok(None) => {}
            Err(e) => {
                local::log(format!("关闭远程管理后无法重新监听本机管理端口 {PORT}：{e}"));
            }
        }
    });
}

/// 向本机守护进程发请求（可自定义超时）
fn local_request_timeout(
    method: &str,
    path: &str,
    body: Option<&Value>,
    timeout: Duration,
) -> Result<(u16, Value), String> {
    let fail = |e: std::io::Error| format!("无法联系本机的远程管理：{e}");
    let mut s = std::net::TcpStream::connect_timeout(&loopback(), Duration::from_millis(500)).map_err(fail)?;
    s.set_read_timeout(Some(timeout)).map_err(fail)?;
    s.set_write_timeout(Some(timeout)).map_err(fail)?;
    s.write_all(&remote::request_bytes(method, &format!("127.0.0.1:{PORT}"), path, body)).map_err(fail)?;
    let mut raw = Vec::new();
    let read = s.take(MAX_BODY as u64).read_to_end(&mut raw);
    match remote::parse_response(&raw, true) {
        Some((status, body)) => Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null))),
        None => Err(read.map_or_else(fail, |_| "本机的远程管理没有回应".into())),
    }
}

/// 向本机守护进程发请求
fn local_request(method: &str, path: &str, body: &Value) -> Result<(u16, Value), String> {
    local_request_timeout(method, path, Some(body), IO_TIMEOUT)
}

/// 读取守护进程托管的 Tailscale 控制器状态
pub fn tailnet_ctl_status() -> Result<crate::tailnet::controller::CtlSnapshot, String> {
    let (status, body) = local_request_timeout("GET", "/tailnet/controller/status", None, Duration::from_secs(2))?;
    if !(200..300).contains(&status) {
        let msg = body.get("error").and_then(Value::as_str).unwrap_or("读取 Tailscale 控制器状态失败");
        return Err(msg.to_string());
    }
    serde_json::from_value(body).map_err(|e| format!("解析 Tailscale 控制器状态失败：{e}"))
}

/// 通过守护进程启动 Tailscale（并由守护进程开始 10 秒计时）
pub fn tailnet_ctl_start() -> Result<crate::tailnet::controller::CtlSnapshot, String> {
    let (status, body) =
        local_request_timeout("POST", "/tailnet/start", Some(&json!({})), Duration::from_secs(30))?;
    if !(200..300).contains(&status) {
        let msg = body.get("error").and_then(Value::as_str).unwrap_or("通过守护进程启动 Tailscale 失败");
        return Err(msg.to_string());
    }
    serde_json::from_value(body).map_err(|e| format!("解析 Tailscale 启动结果失败：{e}"))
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
    stop_loopback();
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

/// 图形客户端启动时：
/// - 开着远程管理：确保自启项指向当前程序、守护进程在运行
/// - 关着远程管理：7879 未被占用时在 GUI 进程内起只接受回环来源的管理端口
pub fn ensure_on_startup() {
    if config::load().remote {
        for result in [set_autostart(true), ensure_running()] {
            if let Err(e) = result {
                local::log(e);
            }
        }
        return;
    }
    if loopback_running() || port_listening() {
        return;
    }
    if let Err(e) = start_loopback() {
        if e.kind() != std::io::ErrorKind::AddrInUse {
            local::log(format!("无法监听本机管理端口 {PORT}：{e}"));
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
                    serve_connection(stream, Peer { daemon: true, loopback: i < 3, strict_host: i < 3 }).await;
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

    #[test]
    fn loopback_mode_allows_only_loopback_sources() {
        let yes = ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"];
        let no = [
            "100.64.0.0", "100.100.1.1", "100.127.255.255", "fd7a:115c:a1e0::1", "::ffff:100.100.1.1",
            "0.0.0.0", "10.0.0.1", "192.168.1.10", "8.8.8.8", "::", "fe80::1",
        ];
        for ip in yes {
            let addr: IpAddr = ip.parse().unwrap();
            assert!(allowed_loopback_source(addr), "{ip}");
            assert_eq!(
                peer_for(ServeMode::LoopbackOnly, addr, Some(addr)),
                Some(Peer { daemon: false, loopback: true, strict_host: true }),
                "{ip}"
            );
        }
        for ip in no {
            let addr: IpAddr = ip.parse().unwrap();
            assert!(!allowed_loopback_source(addr), "{ip}");
            assert_eq!(peer_for(ServeMode::LoopbackOnly, addr, None), None, "{ip}");
        }
    }

    #[test]
    fn bind_with_retry_handles_handover_races() {
        use std::io::{Error, ErrorKind};

        // 前两次端口被占，第三次绑定成功
        let mut attempts = 0;
        let ok = bind_with_retry(
            5,
            Duration::ZERO,
            || true,
            || {
                attempts += 1;
                if attempts < 3 {
                    Err(Error::new(ErrorKind::AddrInUse, "busy"))
                } else {
                    Ok(42)
                }
            },
        )
        .unwrap();
        assert_eq!(ok, Some(42));
        assert_eq!(attempts, 3);

        // 一直被占：达到上限返回 AddrInUse
        let mut attempts = 0;
        let err = bind_with_retry::<()>(
            3,
            Duration::ZERO,
            || true,
            || {
                attempts += 1;
                Err(Error::new(ErrorKind::AddrInUse, "busy"))
            },
        )
        .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::AddrInUse);
        assert_eq!(attempts, 3);

        // 非 AddrInUse 错误不重试
        let mut attempts = 0;
        let err = bind_with_retry::<()>(
            5,
            Duration::ZERO,
            || true,
            || {
                attempts += 1;
                Err(Error::new(ErrorKind::PermissionDenied, "denied"))
            },
        )
        .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::PermissionDenied);
        assert_eq!(attempts, 1);

        // 中途 should_continue 返回 false（例如重新打开了远程管理）：立即取消重试
        let attempts = std::cell::Cell::new(0usize);
        let cancelled = bind_with_retry::<()>(
            5,
            Duration::ZERO,
            || attempts.get() < 2,
            || {
                attempts.set(attempts.get() + 1);
                Err(Error::new(ErrorKind::AddrInUse, "busy"))
            },
        )
        .unwrap();
        assert_eq!(cancelled, None);
        assert_eq!(attempts.get(), 2);
    }

    #[test]
    fn serve_loopback_only_handles_requests_and_releases_port_on_stop() {
        tauri::async_runtime::block_on(async {
            let std_listener = bind_loopback(0).unwrap();
            let port = std_listener.local_addr().unwrap().port();
            let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();
            let server = tauri::async_runtime::spawn(serve_loopback_only(std_listener, stop_rx));

            // 1. 合法回环 Host（127.0.0.1 / localhost）放行，且 Ctx.daemon = false
            let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.unwrap();
            let st = remote::exchange(stream, "GET", &format!("127.0.0.1:{port}"), "/status", None, Duration::from_secs(10))
                .await
                .unwrap();
            assert_eq!(st["daemon"], false);

            let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.unwrap();
            let log = remote::exchange(stream, "GET", &format!("localhost:{port}"), "/log?from=0", None, Duration::from_secs(10))
                .await
                .unwrap();
            assert!(log["lines"].is_array());

            // 2. 外部域名 Host 被拒（403）
            let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.unwrap();
            let err = remote::exchange(stream, "GET", "evil.example.com:7879", "/status", None, Duration::from_secs(10))
                .await
                .unwrap_err();
            assert_eq!(err.status, 403);

            // 3. 带 Origin 头被拒（403），POST 缺少 JSON Content-Type 被拒（415）
            let raw_call = |req: String| async move {
                let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.unwrap();
                s.write_all(req.as_bytes()).await.unwrap();
                let mut buf = Vec::new();
                s.read_to_end(&mut buf).await.unwrap();
                remote::parse_response(&buf, true).unwrap().0
            };
            let status_origin = raw_call(format!(
                "GET /manage/v1/status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ))
            .await;
            assert_eq!(status_origin, 403);
            let status_ct = raw_call(format!(
                "POST /manage/v1/build-staged HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ))
            .await;
            assert_eq!(status_ct, 415);

            // 4. 停止后立即释放端口，可立刻重新绑定（模拟切到守护进程）
            let _ = stop_tx.send(());
            server.await.unwrap().unwrap();
            let rebound = bind_loopback(port);
            assert!(rebound.is_ok(), "停止后应立即释放端口");
        });
    }

    #[test]
    fn autostart_server_decision() {
        // 7878 已占用 → 跳过
        assert!(!should_autostart_server(true, true));
        // 远程管理未开 → 跳过（无论 7878 是否占用）
        assert!(!should_autostart_server(false, false));
        assert!(!should_autostart_server(false, true));
        // 远程管理已开且 7878 未占用 → 拉起
        assert!(should_autostart_server(true, false));
    }
}
