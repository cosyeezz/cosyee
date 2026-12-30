// 「本机服务」（仅桌面端）：在这台电脑上用 npm 安装 / 更新 / 启动 / 停止 Cosyee 服务端。
// 服务端包来自 GitHub 仓库的 server-dist 分支（CI 自动构建），不需要 git、也没有依赖和安装脚本：
//   npm install -g https://codeload.github.com/cosyeezz/cosyee/tar.gz/refs/heads/server-dist
// 启动时直接 `node <npm 全局目录>/cosyee-server/server.mjs`，作为独立后台进程运行（关掉客户端不影响服务）；
// 停止走服务端的 POST /api/shutdown（只接受本机回环，Windows 后台进程收不到信号）。
// 配置成「源码模式」时改用 git 源码编译出的 server.mjs（下载、编译见 source.rs）。
// 安装 / 编译 / 启动 / 停止同时受进程内标志和跨进程文件锁保护：图形客户端和远程管理守护进程共用这套逻辑。
// 这些命令只对客户端自己的本地页面开放：Tauri 不允许远程页面（服务端网页）调用自定义命令。
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

use crate::config::{self, HostConfig, Mode};
use crate::serverjob;
use crate::source;

pub const PACKAGE_URL: &str = "https://codeload.github.com/cosyeezz/cosyee/tar.gz/refs/heads/server-dist";
pub(crate) const PORT: u16 = 7878;

/// 安装日志（页面轮询 local_log 读增量）
static LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());
static BUSY: AtomicBool = AtomicBool::new(false);

pub(crate) fn log(line: impl Into<String>) {
    if let Ok(mut l) = LOG.lock() {
        let line = line.into();
        crate::logs::job_line(&line);
        l.push(line);
    }
}

fn log_line(line: String) {
    log(line);
}

/// 第 from 行之后的日志，以及下一次该从第几行读
pub(crate) fn log_since(from: usize) -> (Vec<String>, usize) {
    LOG.lock()
        .map(|l| (l.get(from..).map(<[String]>::to_vec).unwrap_or_default(), l.len()))
        .unwrap_or_default()
}

/// 当前（或上一个）耗时任务，保留到下一个任务开始
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Job {
    /// "install" | "update" | "build" | "clone" | "start" | "build-staged" | "restart-staged"
    pub kind: &'static str,
    /// "running" | "done" | "failed"
    pub state: &'static str,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<&'static str>,
    #[serde(rename = "startedAt")]
    pub started_at: u64,
    #[serde(rename = "finishedAt", skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

static JOB: Mutex<Option<Job>> = Mutex::new(None);

fn job_slot() -> std::sync::MutexGuard<'static, Option<Job>> {
    JOB.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn current_job() -> Option<Job> {
    job_slot().clone()
}

fn clear_job() {
    *job_slot() = None;
}

fn begin_job(kind: &'static str) {
    clear_log();
    crate::logs::job_start(kind);
    *job_slot() = Some(Job {
        kind,
        state: "running",
        error: None,
        step: None,
        started_at: now_ms(),
        finished_at: None,
    });
}

fn set_step(step: &'static str) {
    log(format!("== {step}"));
    if let Some(j) = job_slot().as_mut() {
        j.step = Some(step);
    }
}

fn finish_job<T>(result: Result<T, String>) -> Result<T, String> {
    // 先让缓存失效，页面看到任务结束时拿到的就是新状态
    crate::manage::invalidate_source_info();
    if let Err(e) = &result {
        log(e.clone());
    }
    crate::logs::job_line(&match &result {
        Ok(_) => "任务结束 state=done".to_string(),
        Err(e) => format!("任务失败 state=failed 原因={e}"),
    });
    if let Some(j) = job_slot().as_mut() {
        j.state = if result.is_ok() { "done" } else { "failed" };
        j.error = result.as_ref().err().cloned();
        j.finished_at = Some(now_ms());
        // 成功后不再显示「正在…」；失败时保留，说明卡在哪一步
        if result.is_ok() {
            j.step = None;
        }
    }
    result
}

/// 构造子进程：Windows 上不弹黑窗口（.cmd 通过 cmd /C 执行）；PATH 每次现拼（见 envpath.rs）。
pub(crate) fn command(program: &str, args: &[&str]) -> Command {
    #[cfg(windows)]
    let mut c = {
        use std::os::windows::process::CommandExt;
        let mut c = if program == "node" {
            Command::new("node")
        } else {
            let mut c = Command::new("cmd");
            c.arg("/D").arg("/C").arg(program);
            c
        };
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        c
    };
    #[cfg(unix)]
    let mut c = Command::new(program);
    // 设在子进程上的 PATH 也用来查找 program 本身
    if let Some(p) = crate::envpath::child_path() {
        c.env("PATH", p);
    }
    c.args(args).stdin(Stdio::null());
    c
}

pub(crate) fn run(program: &str, args: &[&str]) -> Option<String> {
    let out = command(program, args).stderr(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

pub(crate) fn has_claude() -> bool {
    #[cfg(windows)]
    return run("where", &["claude"]).is_some();
    #[cfg(unix)]
    return run("sh", &["-c", "command -v claude"]).is_some();
}

pub(crate) fn npm_root() -> Option<PathBuf> {
    run("npm", &["root", "-g"]).map(|s| PathBuf::from(s.lines().last().unwrap_or("").trim()))
}

pub(crate) fn installed_version(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join("cosyee-server").join("package.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("version")?.as_str().map(str::to_string)
}

/// 发一个最简单的 HTTP/1.0 请求到本机服务端，返回响应全文（不带 Origin，服务端按非浏览器请求处理）。
fn http_local(method: &str, path: &str) -> Option<String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(800)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(3))).ok()?;
    write!(s, "{method} {path} HTTP/1.0\r\nHost: 127.0.0.1:{PORT}\r\nContent-Length: 0\r\n\r\n").ok()?;
    let mut buf = String::new();
    s.read_to_string(&mut buf).ok()?;
    Some(buf)
}

/// 状态行是 200（Node 对 HTTP/1.0 请求也回 HTTP/1.1，只看状态码）
fn is_ok(r: &str) -> bool {
    r.lines().next().is_some_and(|l| l.split(' ').nth(1) == Some("200"))
}

pub(crate) fn running() -> bool {
    http_local("GET", "/api/running").is_some_and(|r| is_ok(&r) && r.contains("\"count\""))
}

pub(crate) fn log_file() -> PathBuf {
    config::cosyee_home().join("server.log")
}

fn tail(path: &Path, lines: usize) -> String {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> impl std::future::Future<Output = Result<T, String>> {
    let h = tauri::async_runtime::spawn_blocking(f);
    async move { h.await.map_err(|e| e.to_string()) }
}

#[tauri::command]
pub async fn local_status() -> Result<crate::manage::Status, String> {
    blocking(|| crate::manage::status(false)).await
}

/// 服务端最新版本清单（与服务端 components/server.ts 的 SERVER_LATEST_URL 相同）
const SERVER_LATEST_URL: &str = "https://raw.githubusercontent.com/cosyeezz/cosyee/server-dist/package.json";

/// 从 package.json 里取 version，只接受 `X.Y.Z` 或 `X.Y.Z-main.N`
fn parse_server_latest(body: &[u8]) -> Result<String, String> {
    let v: serde_json::Value = serde_json::from_slice(body).map_err(|_| "最新版本信息不是有效的 JSON".to_string())?;
    let ver = v.get("version").and_then(|x| x.as_str()).unwrap_or("").trim();
    let (base, main) = match ver.split_once("-main.") {
        Some((b, m)) => (b, Some(m)),
        None => (ver, None),
    };
    let num = |s: &str| !s.is_empty() && s.len() <= 9 && s.bytes().all(|c| c.is_ascii_digit());
    let parts: Vec<&str> = base.strip_prefix('v').unwrap_or(base).split('.').collect();
    if parts.len() == 3 && parts.iter().all(|p| num(p)) && main.is_none_or(num) {
        Ok(ver.to_string())
    } else {
        Err("服务端最新版本号格式无效".into())
    }
}

/// 客户端自己查服务端最新版（走公共 HTTP 客户端，自动支持系统代理），不需要服务端在运行
fn fetch_server_latest() -> Result<String, String> {
    let (agent, _) = crate::http_client::build_external_agent(Some(Duration::from_secs(15)));
    let fail = |e: ureq::Error| crate::http_client::format_github_error("读取最新版本失败", "raw.githubusercontent.com", &e);
    let bytes = crate::via_server::get(&agent, SERVER_LATEST_URL, None)
        .map_err(fail)?
        .body_mut()
        .with_config()
        .limit(256 * 1024)
        .read_to_vec()
        .map_err(fail)?;
    parse_server_latest(&bytes)
}

/// `X.Y.Z[-main.N]` 的可比较形式；同一个 X.Y.Z 下不带 -main 的最旧（与页面和服务端的比较规则一致）
fn version_key(v: &str) -> Option<(u64, u64, u64, i64)> {
    let v = v.trim();
    let v = v.strip_prefix('v').unwrap_or(v);
    let (base, main) = match v.split_once("-main.") {
        Some((b, m)) => (b, m.parse::<i64>().ok()?),
        None => (v, -1),
    };
    let mut it = base.split('.').map(|p| p.parse::<u64>().ok());
    let key = (it.next()??, it.next()??, it.next()??, main);
    it.next().is_none().then_some(key)
}

fn newer_version(latest: &str, current: &str) -> bool {
    matches!((version_key(latest), version_key(current)), (Some(l), Some(c)) if l > c)
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub mode: Mode,
    pub latest: Option<String>,
    pub current: Option<String>,
    pub update_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub behind: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 有没有新版本。查不到（没网、还没下载源码）不算接口出错，原因放在 error 字段里。
pub(crate) fn check_update(cfg: &HostConfig) -> CheckResult {
    let mut r = CheckResult {
        mode: cfg.mode,
        latest: None,
        current: None,
        update_available: false,
        behind: None,
        latest_subject: None,
        error: None,
    };
    match cfg.mode {
        Mode::Package => {
            r.current = npm_root().as_deref().and_then(installed_version);
            match fetch_server_latest() {
                Ok(latest) => {
                    r.update_available = r.current.as_deref().is_some_and(|c| newer_version(&latest, c));
                    r.latest = Some(latest);
                }
                Err(e) => r.error = Some(e),
            }
        }
        Mode::Source => match source::check(&cfg.source) {
            Ok(remote) => {
                r.latest = remote.latest;
                r.current = remote.current;
                r.update_available = remote.update_available;
                r.behind = remote.behind;
                r.latest_subject = remote.subject;
            }
            Err(e) => {
                r.current = source::inspect(&cfg.source.path, &cfg.source.repo).commit;
                r.error = Some(e);
            }
        },
    }
    r
}

/// package 模式返回最新版本号（字符串）；source 模式返回与管理接口 /check 相同的结构
#[tauri::command]
pub async fn server_latest() -> Result<serde_json::Value, String> {
    blocking(|| {
        let cfg = config::load();
        match cfg.mode {
            Mode::Package => fetch_server_latest().map(serde_json::Value::String),
            Mode::Source => serde_json::to_value(check_update(&cfg)).map_err(|e| e.to_string()),
        }
    })
    .await?
}

/// 读安装日志：返回第 from 行之后的内容
#[tauri::command]
pub fn local_log(from: usize) -> Vec<String> {
    log_since(from).0
}

pub(crate) struct BusyGuard {
    _lock: config::ManageLock,
}
impl Drop for BusyGuard {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}

const BUSY_ELSEWHERE: &str = "另一个客户端正在操作本机服务";

/// 本进程是否正在安装 / 启停
pub(crate) fn busy_here() -> bool {
    BUSY.load(Ordering::SeqCst)
}

/// 本进程或另一个客户端进程正在操作本机服务
pub(crate) fn busy() -> bool {
    busy_here() || config::manage_locked_at(&config::cosyee_home())
}

pub(crate) fn take_busy() -> Result<BusyGuard, String> {
    if BUSY.swap(true, Ordering::SeqCst) {
        return Err("另一个操作还在进行".into());
    }
    match config::try_manage_lock_at(&config::cosyee_home()) {
        Ok(Some(lock)) => Ok(BusyGuard { _lock: lock }),
        other => {
            BUSY.store(false, Ordering::SeqCst);
            Err(match other {
                Err(e) => format!("无法使用锁文件 manage.lock：{e}"),
                _ => BUSY_ELSEWHERE.into(),
            })
        }
    }
}

/// 安装（更新）。package：npm install -g（安装和更新是同一个命令）；source：下载或拉取源码后编译。
/// 不负责停启服务（页面自己做）；管理接口的 /install 见 request_install。
#[tauri::command]
pub async fn local_install() -> Result<String, String> {
    let guard = take_busy()?;
    blocking(move || {
        let _g = guard;
        let cfg = config::load();
        begin_job(install_kind(&cfg));
        finish_job(match cfg.mode {
            Mode::Package => install_inner(prepare_package()),
            Mode::Source => compile(&cfg).map(|()| {
                source_label(source::inspect(&cfg.source.path, &cfg.source.repo).commit.as_deref())
            }),
        })
    })
    .await?
}

/// 源码模式下「已安装版本」的显示文字
pub(crate) fn source_label(commit: Option<&str>) -> String {
    format!("源码 · {}", commit.unwrap_or("未知版本"))
}

fn clear_log() {
    if let Ok(mut l) = LOG.lock() {
        l.clear();
    }
}

struct Tarball(PathBuf);

impl Drop for Tarball {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn download_package() -> Result<Tarball, String> {
    let server = crate::via_server::Server::local();
    let mut res = server.request(&server.endpoint(PACKAGE_URL, false),
        Some(crate::http_client::DOWNLOAD_GLOBAL_TIMEOUT), None).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?.as_nanos();
    let path = std::env::temp_dir().join(format!("cosyee-{}-{stamp}.tgz", std::process::id()));
    let mut file = std::fs::File::create_new(&path).map_err(|e| e.to_string())?;
    let tmp = Tarball(path);
    let mut reader = res.body_mut().with_config().limit(1024 * 1024 * 1024).reader();
    let result = std::io::copy(&mut reader, &mut file);
    drop(file);
    result.map_err(|e| e.to_string())?;
    Ok(tmp)
}

fn prepare_package() -> Option<Tarball> {
    download_package().map_err(|e| log(format!("服务端代下载失败（{e}），回退直连"))).ok()
}

fn npm_gateway() -> Option<String> {
    let status = api_get("/api/proxy/status")?;
    if status["mode"].as_str()? == "off" || !status["gatewayRunning"].as_bool()? {
        return None;
    }
    let port = u16::try_from(status["gatewayPort"].as_u64()?).ok()?;
    (port > 0).then(|| format!("http://127.0.0.1:{port}"))
}

fn install_inner(package: Option<Tarball>) -> Result<String, String> {
    let target = package.as_ref().and_then(|p| p.0.to_str()).unwrap_or(PACKAGE_URL);
    let args = ["install", "-g", "--prefer-online", "--no-fund", "--no-audit", target];
    log(format!("> npm {}", args.join(" ")));
    let mut npm = command("npm", &args);
    // 自动更新此时可能已停服，不能给 npm 注入已经关闭的网关。
    if let Some(proxy) = npm_gateway() {
        npm.env("HTTPS_PROXY", &proxy).env("HTTP_PROXY", &proxy);
    }
    let mut child = npm
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法运行 npm（先安装 Node.js 24+）：{e}"))?;
    let err = child.stderr.take().map(|e| {
        std::thread::spawn(move || {
            for line in BufReader::new(e).lines().map_while(Result::ok) {
                log(line);
            }
        })
    });
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            log(line);
        }
    }
    if let Some(t) = err {
        let _ = t.join();
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if !status.success() {
        log(format!("npm 退出码 {}", status.code().unwrap_or(-1)));
        return Err("安装失败，详情见日志".into());
    }
    let v = npm_root().as_deref().and_then(installed_version).ok_or("安装完成，但没找到 cosyee-server 包")?;
    log(format!("已安装 cosyee-server {v}"));
    Ok(v)
}

/// 记下启动参数（只改 tailnet 一项，配置文件里的其它设置原样保留）
fn remember_start(tailnet: bool) {
    if let Err(e) = config::update(|o| {
        o.insert("tailnet".into(), tailnet.into());
    }) {
        log(e);
    }
}

/// 上次由客户端启动服务端时的 tailnet 参数；从没记录过（服务端不是客户端启动的）返回 None。
fn last_start() -> Option<bool> {
    config::load().tailnet
}

/// 按配置的来源找服务端入口
fn configured_entry(cfg: &HostConfig) -> Result<PathBuf, String> {
    match cfg.mode {
        Mode::Package => {
            let entry = npm_root().ok_or("找不到 npm（先安装 Node.js 24+）")?.join("cosyee-server").join("server.mjs");
            entry.exists().then_some(entry).ok_or_else(|| "还没安装服务端".into())
        }
        Mode::Source => {
            let entry = source::server_entry(Path::new(&cfg.source.path));
            entry.exists().then_some(entry).ok_or_else(|| "源码还没编译".into())
        }
    }
}

/// 后台启动服务端。tailnet=true 时监听 Tailscale（手机和其它电脑可连），否则只给本机用。
/// 源码模式下还没编译过（或源码比编译结果新）会先编译。
#[tauri::command]
pub async fn local_start(tailnet: bool) -> Result<(), String> {
    let guard = take_busy()?;
    blocking(move || {
        let _g = guard;
        let cfg = config::load();
        if cfg.mode == Mode::Source && !running() && needs_build(&cfg)? {
            begin_job("build");
            return finish_job(compile_and_start(&cfg, tailnet));
        }
        start_inner(&cfg, tailnet)?;
        clear_job();
        Ok(())
    })
    .await?
}

/// 启动成功后记下这次的启动参数，客户端自动更新服务端时按它重启（客户端重启后也沿用）。
fn start_inner(cfg: &HostConfig, tailnet: bool) -> Result<(), String> {
    // 服务端本来就在跑时不知道它的参数，不覆盖记录
    if running() {
        return Ok(());
    }
    if cfg.mode == Mode::Source {
        source::verify_active(&cfg.source)?;
    }
    start_entry(&configured_entry(cfg)?, tailnet)
}

fn start_entry(entry: &Path, tailnet: bool) -> Result<(), String> {
    if spawn_server(entry, tailnet)? {
        remember_start(tailnet);
    }
    Ok(())
}

fn spawn_server(entry: &Path, tailnet: bool) -> Result<bool, String> {
    if running() {
        return Ok(false);
    }
    crate::logs::job_line(&format!("启动服务端 来源={}", crate::logs::origin()));
    let lf = log_file();
    crate::logs::rotate_server_log(&lf);
    let file = std::fs::File::create(&lf).map_err(|e| format!("无法写日志 {}：{e}", lf.display()))?;
    let file2 = file.try_clone().map_err(|e| e.to_string())?;
    let entry_s = entry.to_string_lossy().into_owned();
    let mut c = command("node", &[&entry_s]);
    c.current_dir(config::user_home())
        .env("COSYEE_HOST", if tailnet { "tailscale" } else { "127.0.0.1" })
        .env("COSYEE_PORT", PORT.to_string())
        .stdout(Stdio::from(file))
        .stderr(Stdio::from(file2));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP：没有窗口，也不跟客户端共享 Ctrl+C
        c.creation_flags(0x0800_0000 | 0x0000_0200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let mut child = c.spawn().map_err(|e| format!("无法启动 node：{e}"))?;
    #[cfg(all(windows, not(test)))]
    crate::priority::background(&child);
    let job_id = match serverjob::attach_current(&child) {
        Ok(id) => Some(id),
        Err(e) => {
            log(format!("警告：绑定服务进程到 Job Object 失败：{e}"));
            None
        }
    };
    let started = Instant::now();
    loop {
        if running() {
            // 回收子进程（服务端退出时不留僵尸进程）；客户端退出不影响服务端。
            // 服务端异常退出（崩溃、被强杀）时清理其 Job Object 中的残留后代；正常退出（0）说明它已自行
            // 清理子进程，只释放句柄，不误杀用户从应用里打开的终端等窗口。按实例 id 避免误清新实例。
            std::thread::spawn(move || {
                let ok = child.wait().map(|st| st.success()).unwrap_or(false);
                if let Some(id) = job_id {
                    if ok {
                        serverjob::release(id);
                    } else {
                        serverjob::terminate_and_clear(id);
                    }
                }
            });
            return Ok(true);
        }
        if let Ok(Some(st)) = child.try_wait() {
            if let Some(id) = job_id {
                serverjob::terminate_and_clear(id);
            }
            return Err(format!("服务端退出了（{st}）：\n{}", tail(&lf, 12)));
        }
        if started.elapsed() > Duration::from_secs(15) {
            if let Some(id) = job_id {
                serverjob::terminate_and_clear(id);
            }
            source::kill_tree(&mut child);
            return Err(format!("等了 15 秒服务端还没响应，已终止：\n{}", tail(&lf, 12)));
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

#[tauri::command]
pub async fn local_stop() -> Result<(), String> {
    let guard = take_busy()?;
    blocking(move || {
        let _g = guard;
        stop_inner()?;
        clear_job();
        Ok(())
    })
    .await?
}

fn stop_inner() -> Result<(), String> {
    crate::logs::job_line(&format!("停止服务端 来源={}", crate::logs::origin()));
    let r = http_local("POST", "/api/shutdown").ok_or("服务端没有运行")?;
    if !is_ok(&r) {
        return Err("这个服务端版本不支持从客户端停止（先更新），或者 7878 端口上是别的程序".into());
    }
    let started = Instant::now();
    while running() {
        if started.elapsed() > Duration::from_secs(15) {
            if serverjob::terminate_current() {
                log("服务端 15 秒内未退出，已通过 Job Object 强制终止整棵进程树");
                // 给内核一点时间释放监听端口，避免紧接着重启时撞端口
                let wait_kill = Instant::now();
                while running() && wait_kill.elapsed() < Duration::from_secs(3) {
                    std::thread::sleep(Duration::from_millis(100));
                }
                return Ok(());
            }
            return Err("服务端 15 秒内没有退出".into());
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    // 正常停止：服务端已自行清理子进程，Job Object 由回收线程按退出码处理
    Ok(())
}

// ───────────── 源码模式的编排，以及管理接口用的启动 / 停止 / 安装 ─────────────

/// 未下载或没有目标分支的可用构建时，启动任务先拉取并编译。
fn needs_build(cfg: &HostConfig) -> Result<bool, String> {
    let info = source::inspect(&cfg.source.path, &cfg.source.repo);
    if !info.exists || info.empty {
        return Ok(true);
    }
    if !info.is_repo {
        return Err("目录不为空且不是 Cosyee 源码：换一个目录".into());
    }
    if !info.is_git && info.branch.is_none() {
        return Err("手工源码目录无法验证指定分支，请使用编译或选择 Git 源码目录".into());
    }
    Ok(!info.built_for(&cfg.source.branch))
}

/// 手工编译只写暂存目录，不替换当前版本；启动路径仍须通过来源校验。
fn compile(cfg: &HostConfig) -> Result<(), String> {
    match build_staged(cfg)? {
        BuildKind::Manual => Ok(()),
        BuildKind::Branch => switch_compiled(cfg),
    }
}

fn switch_compiled(cfg: &HostConfig) -> Result<(), String> {
    let dir = Path::new(&cfg.source.path);
    let proof = source::staged_proof(&cfg.source)?;
    source::swap_staged(dir)?;
    if let Err(e) = source::commit_staged(&cfg.source, proof) {
        source::rollback_staged(dir).map_err(|r| format!("{e}；回退失败：{r}"))?;
        return Err(e);
    }
    Ok(())
}

fn compile_and_start(cfg: &HostConfig, tailnet: bool) -> Result<(), String> {
    build_staged(cfg)?;
    switch_compiled(cfg)?;
    set_step("正在启动服务");
    start_inner(cfg, tailnet)
}

/// 目录不存在或是空的就下载，已经是 Cosyee 源码就拉取最新
fn fetch_source(cfg: &HostConfig) -> Result<Option<String>, String> {
    let info = source::inspect(&cfg.source.path, &cfg.source.repo);
    let target = if !info.exists || info.empty {
        set_step("正在下载源码");
        source::download(&cfg.source, &log_line)?;
        source::downloaded_target(&cfg.source)?
    } else if !info.is_repo {
        return Err("目录不为空且不是 Cosyee 源码：换一个目录".into());
    } else {
        set_step("正在拉取更新");
        if info.origin_mismatch {
            log(format!(
                "注意：源码目录的 origin 是 {}，和设置里的仓库地址不同；按 origin 拉取",
                info.origin.as_deref().unwrap_or("（没有）")
            ));
        }
        source::update(&cfg.source, &log_line)?
    };
    if !source::is_cosyee_repo(Path::new(&cfg.source.path)) {
        return Err("下载的内容不是 Cosyee 源码，检查仓库地址和分支".into());
    }
    source::verify_target(&cfg.source, target.as_deref())?;
    Ok(target)
}

fn install_kind(cfg: &HostConfig) -> &'static str {
    match cfg.mode {
        Mode::Package if cached_npm_root().as_deref().and_then(installed_version).is_some() => "update",
        Mode::Package => "install",
        Mode::Source if std::fs::read_dir(&cfg.source.path).map_or(true, |mut d| d.next().is_none()) => "clone",
        Mode::Source => "update",
    }
}

/// 操作和重启都失败时两条原因都给出来
fn both(operation: Result<(), String>, restart: Result<(), String>) -> Result<(), String> {
    match (operation, restart) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(e), Ok(())) => Err(e),
        (Ok(()), Err(e)) => Err(format!("已完成，但重新启动服务失败：{e}")),
        (Err(a), Err(b)) => Err(format!("{a}；重新启动服务也失败：{b}")),
    }
}

fn restore_package_backup(pkg: &Path, prev: &Path) -> Result<(), String> {
    if pkg.exists() {
        std::fs::remove_dir_all(pkg).map_err(|e| format!("无法删除失败的新包 {}：{e}", pkg.display()))?;
    }
    std::fs::rename(prev, pkg).map_err(|e| format!("无法还原旧包 {}：{e}", prev.display()))
}

/// 停服务 → 备份旧包 → npm 安装 → 原来在跑就启动（新包启动失败自动回退旧包并重启；成功删备份）
fn install_package(cfg: &HostConfig, tailnet: bool) -> Result<(), String> {
    let was_running = running();
    let package = if was_running {
        set_step("正在下载安装包");
        prepare_package()
    } else {
        log("本机服务未运行，回退直连");
        None
    };
    if was_running {
        set_step("正在停止服务");
        stop_inner()?;
    }
    let backup = npm_root().and_then(|root| {
        let pkg = root.join("cosyee-server");
        if !pkg.join("server.mjs").is_file() {
            return None;
        }
        let prev = root.join("cosyee-server.prev");
        let _ = std::fs::remove_dir_all(&prev);
        match source::copy_dir(&pkg, &prev) {
            Ok(()) => Some((pkg, prev)),
            Err(e) => {
                log(format!("备份旧版安装包失败（继续安装）：{e}"));
                None
            }
        }
    });
    set_step("正在安装服务端");
    let installed = install_inner(package).map(|_| ());
    if let Err(install_err) = installed {
        if let Some((pkg, prev)) = &backup {
            match restore_package_backup(pkg, prev) {
                Ok(()) => log("已恢复旧版安装包"),
                Err(e) => log(e),
            }
        }
        if !was_running {
            return Err(install_err);
        }
        set_step("正在启动服务");
        return both(Err(install_err), start_inner(cfg, tailnet));
    }
    if !was_running {
        if let Some((_, prev)) = &backup {
            let _ = std::fs::remove_dir_all(prev);
        }
        return Ok(());
    }
    set_step("正在启动服务");
    match start_inner(cfg, tailnet) {
        Ok(()) => {
            if let Some((_, prev)) = &backup {
                let _ = std::fs::remove_dir_all(prev);
            }
            Ok(())
        }
        Err(start_err) => {
            log(format!("新版本启动失败：{start_err}"));
            let Some((pkg, prev)) = &backup else {
                return Err(format!("已完成，但重新启动服务失败：{start_err}"));
            };
            log("正在回退到上一版…");
            if let Err(rb_err) = restore_package_backup(pkg, prev) {
                return Err(format!("新版本启动失败：{start_err}；回退文件也失败：{rb_err}"));
            }
            match start_entry(&pkg.join("server.mjs"), tailnet) {
                Ok(()) => {
                    log("已回退到上一版并重新启动");
                    Err(format!("新版本启动失败，已回退到上一版：{start_err}"))
                }
                Err(rb_start_err) => {
                    log(format!("回退后启动上一版也失败：{rb_start_err}"));
                    Err(format!("新版本启动失败：{start_err}；回退后启动上一版也失败：{rb_start_err}"))
                }
            }
        }
    }
}

enum BuildKind {
    Manual,
    Branch,
}

/// 拉取源码 → 装依赖 → 暂存编译（不碰正在运行的 dist，也不停服务）
fn build_staged(cfg: &HostConfig) -> Result<BuildKind, String> {
    let target = fetch_source(cfg)?;
    let dir = Path::new(&cfg.source.path);
    set_step("正在安装依赖");
    source::install_deps(dir, &log_line)?;
    set_step("正在编译");
    let manual = target.is_none();
    source::pack_staged(&cfg.source, target, &log_line)?;
    if manual {
        log(format!("手工源码已编译到 {}，无法验证指定分支，不切换或重启服务", source::staged_dir(dir).display()));
        Ok(BuildKind::Manual)
    } else {
        Ok(BuildKind::Branch)
    }
}

/// 切换暂存的新版本并按需启动；切换或启动失败时自动回退/按原版本（或安装包入口）重新启动。
fn activate_verified(
    dir: &Path,
    should_start: bool,
    fallback_entry: Option<PathBuf>,
    verify: impl FnOnce(&Path) -> Result<(), String>,
    mut start_fn: impl FnMut(&Path) -> Result<(), String>,
    commit_fn: impl FnOnce(&Path) -> Result<(), String>,
    log_fn: &dyn Fn(String),
) -> Result<(), String> {
    if let Err(swap_err) = source::swap_staged(dir) {
        if !should_start {
            return Err(swap_err);
        }
        log_fn(format!("切换到新版本失败：{swap_err}"));
        log_fn("正在按原版本重新启动…".into());
        let prev_entry = if source::server_entry(dir).is_file() {
            Ok(source::server_entry(dir))
        } else if let Some(fb) = fallback_entry.filter(|p| p.is_file()) {
            Ok(fb)
        } else {
            Err("没有可启动的原版本".to_string())
        };
        return match prev_entry.and_then(|e| start_fn(&e)) {
            Ok(()) => {
                log_fn("已按原版本重新启动".into());
                Err(format!("切换到新版本失败，已按原版本重新启动：{swap_err}"))
            }
            Err(restart_err) => {
                log_fn(format!("按原版本重新启动也失败：{restart_err}"));
                Err(format!("切换到新版本失败：{swap_err}；按原版本重新启动也失败：{restart_err}"))
            }
        };
    }
    if !should_start {
        return commit_fn(dir);
    }
    let new_entry = source::server_entry(dir);
    match verify(&new_entry).and_then(|()| start_fn(&new_entry)) {
        Ok(()) => commit_fn(dir),
        Err(start_err) => {
            log_fn(format!("新版本启动失败：{start_err}"));
            log_fn("正在回退到上一版…".into());
            if let Err(rb_err) = source::rollback_staged(dir) {
                return Err(format!("新版本启动失败：{start_err}；回退文件也失败：{rb_err}"));
            }
            let prev_entry = if source::server_entry(dir).is_file() {
                Ok(source::server_entry(dir))
            } else if let Some(fb) = fallback_entry.filter(|p| p.is_file()) {
                Ok(fb)
            } else {
                Err("没有可回退的上一版本".to_string())
            };
            match prev_entry.and_then(|e| start_fn(&e)) {
                Ok(()) => {
                    log_fn("已回退到上一版并重新启动".into());
                    Err(format!("新版本启动失败，已回退到上一版：{start_err}"))
                }
                Err(rb_start_err) => {
                    log_fn(format!("回退后启动上一版也失败：{rb_start_err}"));
                    Err(format!("新版本启动失败：{start_err}；回退后启动上一版也失败：{rb_start_err}"))
                }
            }
        }
    }
}

/// 停服务（若在跑）→ swap_staged → 启动（失败回退上一版）→ commit_staged。
fn restart_staged(cfg: &HostConfig, tailnet: bool, start_if_stopped: bool) -> Result<(), String> {
    let dir = Path::new(&cfg.source.path);
    if !source::has_staged(dir) {
        return Err("没有已编译的新版本可供切换（先执行编译）".into());
    }
    let proof = source::staged_proof(&cfg.source)?;
    let was_running = running();
    if was_running {
        set_step("正在停止服务");
        stop_inner()?;
    }
    let should_start = was_running || start_if_stopped;
    set_step(if should_start { "正在切换并启动服务" } else { "正在切换版本" });
    let fallback = configured_entry(&HostConfig { mode: Mode::Package, ..cfg.clone() }).ok();
    let check = proof.clone();
    activate_verified(
        dir,
        should_start,
        fallback,
        |entry| check.verify(&cfg.source, entry),
        |entry| start_entry(entry, tailnet),
        |_| source::commit_staged(&cfg.source, proof),
        &log_line,
    )
}

/// 下载 / 拉取 → 装依赖 → 暂存编译（服务照常运行）→ 停服务 → 切换 → 原来在跑就启动（失败自动回退上一版）。
/// 原来没在跑：只 swap + commit，不启动。
fn install_source(cfg: &HostConfig, tailnet: bool) -> Result<(), String> {
    match build_staged(cfg)? {
        BuildKind::Manual => Ok(()),
        BuildKind::Branch => restart_staged(cfg, tailnet, false),
    }
}

#[derive(Debug)]
pub(crate) enum OpError {
    Busy(String),
    Conflict(String),
    Failed(String),
}

/// 后台跑一个任务；返回时任务状态已经是 running，结束后才释放操作锁
fn spawn_job(kind: &'static str, guard: BusyGuard, f: impl FnOnce() -> Result<(), String> + Send + 'static) {
    begin_job(kind);
    let origin = crate::logs::origin();
    std::thread::spawn(move || {
        let _origin = crate::logs::set_origin(origin);
        let _ = finish_job(f());
        drop(guard);
    });
}

/// 管理接口 /start：需要编译时转到后台，其它情况同步启动
pub(crate) fn request_start(tailnet: Option<bool>) -> Result<(), OpError> {
    let guard = take_busy().map_err(OpError::Busy)?;
    let cfg = config::load();
    let tailnet = tailnet.or(cfg.tailnet).unwrap_or(false);
    if cfg.mode == Mode::Source && !running() && needs_build(&cfg).map_err(OpError::Conflict)? {
        spawn_job("build", guard, move || compile_and_start(&cfg, tailnet));
        return Ok(());
    }
    start_inner(&cfg, tailnet).map_err(OpError::Failed)?;
    clear_job();
    Ok(())
}

/// 管理接口 /stop
pub(crate) fn request_stop() -> Result<(), OpError> {
    let _guard = take_busy().map_err(OpError::Busy)?;
    if !running() {
        return Err(OpError::Conflict("服务端没有运行".into()));
    }
    stop_inner().map_err(OpError::Failed)?;
    clear_job();
    Ok(())
}

/// 管理接口 /install。服务端不是客户端启动的（没记录启动参数）时：远程管理中按 Tailscale 重启，保证还连得上
pub(crate) fn request_install(from_daemon: bool) -> Result<(), OpError> {
    let guard = take_busy().map_err(OpError::Busy)?;
    let cfg = config::load();
    let tailnet = cfg.tailnet.unwrap_or(from_daemon);
    spawn_job(install_kind(&cfg), guard, move || match cfg.mode {
        Mode::Package => install_package(&cfg, tailnet),
        Mode::Source => install_source(&cfg, tailnet),
    });
    Ok(())
}

/// 管理接口 /build-staged：拉取 → 装依赖 → 暂存编译，不停服务
pub(crate) fn request_build_staged() -> Result<(), OpError> {
    let guard = take_busy().map_err(OpError::Busy)?;
    let cfg = config::load();
    if cfg.mode != Mode::Source {
        return Err(OpError::Conflict("当前不是源码模式".into()));
    }
    spawn_job("build-staged", guard, move || build_staged(&cfg).map(|_| ()));
    Ok(())
}

/// 管理接口 /restart-staged：停服务 → 切换暂存版本 → 启动（失败回退上一版）→ 提交
pub(crate) fn request_restart_staged(from_daemon: bool) -> Result<(), OpError> {
    let guard = take_busy().map_err(OpError::Busy)?;
    let cfg = config::load();
    if cfg.mode != Mode::Source {
        return Err(OpError::Conflict("当前不是源码模式".into()));
    }
    if !source::has_staged(Path::new(&cfg.source.path)) {
        return Err(OpError::Conflict("没有已编译的新版本可供切换（先执行编译）".into()));
    }
    let tailnet = cfg.tailnet.unwrap_or(from_daemon);
    spawn_job("restart-staged", guard, move || restart_staged(&cfg, tailnet, true));
    Ok(())
}

// ───────────── 本机服务端扩展接口（kiro.rs / Antigravity CLI） ─────────────

#[derive(Debug, PartialEq, Eq)]
struct HttpResponse {
    status: u16,
    body: String,
}

/// 返回给页面的结构化错误，便于区分服务端未运行、旧版服务端（404）、403、409（带 running 数）等。
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LocalApiError {
    Offline { error: String },
    Unsupported { error: String },
    Forbidden { error: String },
    Conflict { error: String, running: Option<u64> },
    Other { status: Option<u16>, error: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServiceAction {
    Start,
    Stop,
    Restart,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PartLoginAction {
    Status,
    Start,
    Cancel,
}

fn decode_chunked(input: &str) -> Result<String, String> {
    let mut rest = input;
    let mut out = String::new();
    loop {
        let (size_line, after_size) = rest
            .split_once("\r\n")
            .or_else(|| rest.split_once('\n'))
            .ok_or_else(|| "分块响应格式不完整".to_string())?;
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex, 16).map_err(|_| "分块响应长度无效".to_string())?;
        if size == 0 {
            break;
        }
        // 用 get 而不是 split_at：边界落在多字节字符中间时报错，不 panic
        let (Some(chunk), Some(tail)) = (after_size.get(..size), after_size.get(size..)) else {
            return Err("分块响应内容被截断".into());
        };
        out.push_str(chunk);
        rest = tail
            .strip_prefix("\r\n")
            .or_else(|| tail.strip_prefix('\n'))
            .unwrap_or(tail);
    }
    Ok(out)
}

fn parse_http_response(raw: &str) -> Result<HttpResponse, String> {
    let (head, body_raw) = raw
        .split_once("\r\n\r\n")
        .or_else(|| raw.split_once("\n\n"))
        .ok_or_else(|| "服务端响应格式无效".to_string())?;
    let status_line = head.lines().next().ok_or_else(|| "服务端响应缺少状态行".to_string())?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| "无法解析服务端响应状态码".to_string())?;
    let chunked = head.lines().skip(1).any(|line| {
        line.split_once(':')
            .is_some_and(|(k, v)| k.trim().eq_ignore_ascii_case("transfer-encoding") && v.to_ascii_lowercase().contains("chunked"))
    });
    let body = if chunked { decode_chunked(body_raw)? } else { body_raw.to_string() };
    Ok(HttpResponse { status, body })
}

fn decode_api_response(resp: HttpResponse) -> Result<serde_json::Value, LocalApiError> {
    if (200..300).contains(&resp.status) {
        return serde_json::from_str(&resp.body).map_err(|e| LocalApiError::Other {
            status: Some(resp.status),
            error: format!("服务端返回的数据格式无法解析：{e}"),
        });
    }
    let parsed = serde_json::from_str::<serde_json::Value>(&resp.body).ok();
    let msg = parsed
        .as_ref()
        .and_then(|v| v.get("error"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let running = parsed.as_ref().and_then(|v| v.get("running")).and_then(|v| v.as_u64());
    match resp.status {
        404 => Err(LocalApiError::Unsupported {
            error: msg.unwrap_or_else(|| "当前服务端版本不支持该功能，请先更新服务端".into()),
        }),
        403 => Err(LocalApiError::Forbidden {
            error: msg.unwrap_or_else(|| "服务端拒绝了该请求（403）".into()),
        }),
        409 => Err(LocalApiError::Conflict {
            error: msg.unwrap_or_else(|| "当前状态无法执行该操作（409）".into()),
            running,
        }),
        code => Err(LocalApiError::Other {
            status: Some(code),
            error: msg.unwrap_or_else(|| format!("服务端返回错误（HTTP {code}）")),
        }),
    }
}

/// 发 HTTP/1.0 请求到本机服务端，读到 EOF，返回解析后的状态码与响应体。
fn http_local_with_timeout(method: &str, path: &str, timeout: Duration) -> Result<HttpResponse, LocalApiError> {
    http_local_with_body(method, path, None, timeout)
}

/// 同 http_local_with_timeout，可带 JSON 请求体（组件设置等少数写接口用）
fn http_local_with_body(method: &str, path: &str, body: Option<&str>, timeout: Duration) -> Result<HttpResponse, LocalApiError> {
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(800)).map_err(|e| match e.kind() {
        ErrorKind::ConnectionRefused | ErrorKind::TimedOut | ErrorKind::AddrNotAvailable | ErrorKind::NotConnected => {
            LocalApiError::Offline {
                error: "服务端未运行".into(),
            }
        }
        _ => LocalApiError::Offline {
            error: format!("无法连接本机服务端：{e}"),
        },
    })?;
    let _ = s.set_write_timeout(Some(Duration::from_secs(5)));
    let _ = s.set_read_timeout(Some(timeout));
    let body = body.unwrap_or("");
    let ctype = if body.is_empty() { "" } else { "Content-Type: application/json\r\n" };
    write!(
        s,
        "{method} {path} HTTP/1.0\r\nHost: 127.0.0.1:{PORT}\r\nConnection: close\r\n{ctype}Content-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .map_err(|e| LocalApiError::Other {
        status: None,
        error: format!("向服务端发送请求失败：{e}"),
    })?;
    let mut bytes = Vec::new();
    s.read_to_end(&mut bytes).map_err(|e| match e.kind() {
        ErrorKind::TimedOut | ErrorKind::WouldBlock => LocalApiError::Other {
            status: None,
            error: format!("等待服务端响应超时（{} 秒）", timeout.as_secs()),
        },
        ErrorKind::ConnectionReset | ErrorKind::UnexpectedEof if bytes.is_empty() => LocalApiError::Offline {
            error: "服务端连接中断".into(),
        },
        _ => LocalApiError::Other {
            status: None,
            error: format!("读取服务端响应失败：{e}"),
        },
    })?;
    let raw = String::from_utf8_lossy(&bytes);
    parse_http_response(&raw).map_err(|error| LocalApiError::Other { status: None, error })
}

async fn local_api_request(method: &'static str, path: String, timeout: Duration) -> Result<serde_json::Value, LocalApiError> {
    blocking(move || {
        let resp = http_local_with_timeout(method, &path, timeout)?;
        decode_api_response(resp)
    })
    .await
    .map_err(|error| LocalApiError::Other { status: None, error })?
}

/// 严格校验 kiro.rs 管理页面地址：必须为 http://127.0.0.1:<port>/admin，无多余路径、查询参数或用户信息。
fn validate_kiro_admin_url(url_str: &str) -> Result<(tauri::Url, String), String> {
    let parsed = tauri::Url::parse(url_str).map_err(|_| "服务端返回的管理页面地址无效".to_string())?;
    if parsed.scheme() != "http"
        || parsed.host_str() != Some("127.0.0.1")
        || parsed.port().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/admin"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("管理页面地址不在允许的本机路径范围内".into());
    }
    let origin = parsed.origin().ascii_serialization();
    Ok((parsed, origin))
}

/// 构造管理页面初始化脚本：仅当 location.origin 匹配时写入上游 admin-ui 的 adminApiKey，所有字面量用 serde_json 编码。
fn build_admin_init_script(origin: &str, key: &str) -> Result<String, String> {
    let origin_lit = serde_json::to_string(origin).map_err(|e| e.to_string())?;
    let key_lit = serde_json::to_string(key).map_err(|e| e.to_string())?;
    Ok(format!(
        "(function(){{try{{if(location.origin==={origin_lit}){{localStorage.setItem(\"adminApiKey\",{key_lit});}}}}catch(e){{}}}})();"
    ))
}

/// 打开 kiro.rs 自带的管理页面独立窗口：密钥仅在 Rust 内部经 initialization_script 注入，绝不返回给主页面、不写日志。
/// 全部 Kiro 账号共用一个管理页面：窗口 label 固定为 `kiro-admin`，已开着就切到前面。
/// 该 label 不在任何 capabilities/*.json 中，调不到任何 Tauri 命令；导航限制在同 origin。
#[tauri::command]
pub async fn kiro_admin(app: tauri::AppHandle) -> Result<(), LocalApiError> {
    let val = local_api_request("POST", "/api/kiro/service/admin".into(), Duration::from_secs(30)).await?;
    let url_str = val
        .get("url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| LocalApiError::Other {
            status: None,
            error: "服务端未返回管理页面地址".into(),
        })?;
    let key = val
        .get("key")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| LocalApiError::Other {
            status: None,
            error: "服务端未返回管理密钥".into(),
        })?;
    let (parsed_url, expected_origin) =
        validate_kiro_admin_url(url_str).map_err(|error| LocalApiError::Other { status: None, error })?;
    let init_script =
        build_admin_init_script(&expected_origin, key).map_err(|error| LocalApiError::Other { status: None, error })?;

    let label = "kiro-admin";
    if let Some(existing) = app.get_webview_window(label) {
        let same_origin = existing
            .url()
            .ok()
            .is_some_and(|u| u.origin().ascii_serialization() == expected_origin);
        if same_origin {
            let _ = existing.unminimize();
            let _ = existing.set_focus();
            return Ok(());
        }
        // 代理重启后端口可能变化，销毁旧窗口再重建
        let _ = existing.destroy();
    }

    let allowed_origin = expected_origin.clone();
    let builder = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(parsed_url))
        .title("kiro.rs 管理页面")
        .inner_size(1180.0, 780.0)
        .min_inner_size(640.0, 480.0)
        .decorations(true)
        .incognito(true)
        .initialization_script(&init_script)
        .on_navigation(move |u| u.origin().ascii_serialization() == allowed_origin);
    // Windows 上 WebView2 要求同进程内所有窗口的 additional_browser_arguments（含 --proxy-server）保持一致，
    // 否则创建第二个窗口会失败；本地代理对 127.0.0.1 会直接直连。
    let builder = crate::webview_net::apply(builder);
    builder
        .build()
        .map_err(|e| LocalApiError::Other {
            status: None,
            error: format!("无法打开管理页面窗口：{e}"),
        })?;
    Ok(())
}

// ───────────── 本机组件（Claude CLI / kiro.rs / Kiro CLI / agy / codex / codebuddy / dsh / pi / 内置浏览器 / cosyee 服务端）版本管理 ─────────────

/// 组件 id 拼进请求路径、命令行参数前先校验字符集：小写字母或数字开头，只含小写字母、数字、`-`，最长 32。
/// 不写死组件列表：服务端新接入的组件（新的子代理后端）旧版客户端也能检查、安装和更新，
/// 是不是真有这个组件由服务端判断（没有就返回 404 / 命令行报未知组件）。
fn component_id(id: &str) -> Result<String, LocalApiError> {
    let b = id.as_bytes();
    let ok = !b.is_empty()
        && b.len() <= 32
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-');
    if ok {
        Ok(id.to_owned())
    } else {
        Err(LocalApiError::Other {
            status: None,
            error: format!("未知组件：{id}"),
        })
    }
}

/// 管理包部件 id 校验：字母或数字开头，只含 `[A-Za-z0-9_-]`，最长 64。
fn component_part_id(part: &str) -> Result<String, LocalApiError> {
    let b = part.as_bytes();
    let ok = !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-');
    if ok {
        Ok(part.to_owned())
    } else {
        Err(LocalApiError::Other {
            status: None,
            error: format!("未知部件：{part}"),
        })
    }
}

/// 管理包工具档位 id 校验：小写字母或数字开头，只含 `[a-z0-9-]`，最长 32。
fn component_part_level_id(level: &str) -> Result<String, LocalApiError> {
    let b = level.as_bytes();
    let ok = !b.is_empty()
        && b.len() <= 32
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-');
    if ok {
        Ok(level.to_owned())
    } else {
        Err(LocalApiError::Other {
            status: Some(400),
            error: format!("无效档位：{level}"),
        })
    }
}

/// kiro.rs 内网访问信息（专用 Key 明文 + Anthropic / OpenAI 两个 Base URL），只给本地页面显示、复制。
#[tauri::command]
pub async fn kiro_tailnet() -> Result<serde_json::Value, LocalApiError> {
    local_api_request("POST", "/api/kiro/tailnet".into(), Duration::from_secs(30)).await
}

/// 轮换内网访问 Key：旧 Key 立即失效，返回新的访问信息。
#[tauri::command]
pub async fn kiro_tailnet_rotate() -> Result<serde_json::Value, LocalApiError> {
    local_api_request("POST", "/api/kiro/tailnet/rotate".into(), Duration::from_secs(30)).await
}

/// 开关内网访问（客户端「仅本机 / Tailscale 内网」）：关掉后其它设备的请求一律 404，Key 保留；返回切换后的访问信息。
#[tauri::command]
pub async fn kiro_tailnet_set(enabled: bool) -> Result<serde_json::Value, LocalApiError> {
    let flag = u8::from(enabled);
    local_api_request("POST", format!("/api/kiro/tailnet/enabled?enabled={flag}"), Duration::from_secs(30)).await
}

/// CodeBuddy 网关的复制信息（共享 key 明文 + 本机 / 内网 Base URL），只给本地页面显示、复制。
#[tauri::command]
pub async fn codebuddy_gateway() -> Result<serde_json::Value, LocalApiError> {
    local_api_request("POST", "/api/codebuddy/gateway".into(), Duration::from_secs(30)).await
}

/// 轮换 CodeBuddy 网关共享 key：旧 key 立即失效（主代理账号各用自己的内部 key，不受影响）。
#[tauri::command]
pub async fn codebuddy_gateway_rotate() -> Result<serde_json::Value, LocalApiError> {
    local_api_request("POST", "/api/codebuddy/gateway/rotate".into(), Duration::from_secs(30)).await
}

/// 开关 CodeBuddy 网关的内网访问：关掉后只有本机能用；返回切换后的信息。
#[tauri::command]
pub async fn codebuddy_gateway_set(enabled: bool) -> Result<serde_json::Value, LocalApiError> {
    let flag = u8::from(enabled);
    local_api_request("POST", format!("/api/codebuddy/gateway/enabled?enabled={flag}"), Duration::from_secs(30)).await
}

/// 组件分组白名单校验。
fn component_group(group: &str) -> Result<&'static str, LocalApiError> {
    match group {
        "agent-cli" => Ok("agent-cli"),
        "runtime" => Ok("runtime"),
        "cli-tool" => Ok("cli-tool"),
        "pack" => Ok("pack"),
        _ => Err(LocalApiError::Other {
            status: Some(400),
            error: format!("未知分组：{group}"),
        }),
    }
}

fn component_group_of(id: &str) -> Option<&'static str> {
    match id {
        "claude" | "codex" | "kirocli" | "agy" | "codebuddy" | "dsh" | "pi" => Some("agent-cli"),
        "kiro" | "browser" | "android" | "mihomo" | "xray" => Some("runtime"),
        "gh" | "ffmpeg" | "ytdlp" => Some("cli-tool"),
        "offices" | "toolkit" => Some("pack"),
        _ => None,
    }
}

/// 组件列表（无参数版，供 manage.rs 内部调用）。
pub async fn components_status() -> Result<serde_json::Value, LocalApiError> {
    components_status_cmd(None).await
}

/// 组件列表（可按 group 过滤）。服务端没运行时改用命令行入口读（带 offline: true），kiro.rs 没有 service 字段。
#[tauri::command(rename = "components_status")]
pub async fn components_status_cmd(group: Option<String>) -> Result<serde_json::Value, LocalApiError> {
    let group = match group.as_deref().filter(|g| !g.is_empty()) {
        Some(g) => Some(component_group(g)?),
        None => None,
    };
    let (path, timeout) = match group {
        Some(g) => (format!("/api/components?group={g}"), Duration::from_secs(15)),
        None => ("/api/components".into(), Duration::from_secs(5)),
    };
    let mut v = match local_api_request("GET", path, timeout).await {
        Err(LocalApiError::Offline { .. }) => {
            let mut v = offline_blocking(move || match group {
                Some(g) => run_cli(&["list", "--group", g], |_| {}),
                None => run_cli(&["list"], |_| {}),
            })
            .await?;
            v["offline"] = serde_json::Value::Bool(true);
            v
        }
        r => r?,
    };
    merge_offline_jobs(&mut v);
    Ok(v)
}

/// 组件分组概览（只读快照与运行中任务，不执行探测命令）；服务端离线时走命令行入口（带 offline: true）。
#[tauri::command]
pub async fn components_summary() -> Result<serde_json::Value, LocalApiError> {
    let mut v = match local_api_request("GET", "/api/components/summary".into(), Duration::from_secs(5)).await {
        Err(LocalApiError::Offline { .. }) => {
            let mut v = offline_blocking(|| run_cli(&["summary"], |_| {})).await?;
            v["offline"] = serde_json::Value::Bool(true);
            v
        }
        r => r?,
    };
    merge_offline_summary_jobs(&mut v);
    Ok(v)
}

#[tauri::command]
pub async fn component_check(id: String) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    match local_api_request("POST", format!("/api/components/{id}/check"), Duration::from_secs(30)).await {
        Err(LocalApiError::Offline { .. }) => offline_blocking(move || run_cli(&["check", &id], |_| {})).await,
        r => r,
    }
}

#[tauri::command]
pub async fn component_update(id: String) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    if offline_job_running(&id) {
        return Err(LocalApiError::Other {
            status: Some(409),
            error: "正在更新中，请稍候".into(),
        });
    }
    match local_api_request("POST", format!("/api/components/{id}/update"), Duration::from_secs(15)).await {
        Err(LocalApiError::Offline { .. }) => offline_blocking(move || start_offline_update(id)).await,
        r => {
            // 服务端接手了：之前离线更新留下的失败记录不再显示
            if r.is_ok() {
                clear_offline_job(&id);
            }
            r
        }
    }
}

#[tauri::command]
pub async fn component_auto(id: String, enabled: bool) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    let flag = u8::from(enabled);
    local_api_request("POST", format!("/api/components/{id}/auto?enabled={flag}"), Duration::from_secs(5)).await
}

/// 安装或更新管理包的单个部件；服务端离线时回退到离线命令行后台执行并流式记录日志。
#[tauri::command]
pub async fn component_part_install(id: String, part: String) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    let part = component_part_id(&part)?;
    if offline_part_job_running(&id, &part) || offline_component_job_running(&id) {
        return Err(LocalApiError::Other {
            status: Some(409),
            error: "正在更新中，请稍候".into(),
        });
    }
    match local_api_request("POST", format!("/api/components/{id}/parts/{part}/install"), Duration::from_secs(15)).await {
        Err(LocalApiError::Offline { .. }) => offline_blocking(move || start_offline_part_install(id, part)).await,
        r => {
            if r.is_ok() {
                clear_offline_part_job(&id, &part);
            }
            r
        }
    }
}

/// 开关管理包里的工具部件（kind = 'tool'），返回更新后的 ComponentStatus；服务端离线时走命令行入口。
#[tauri::command]
pub async fn component_part_enable(id: String, part: String, enabled: bool) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    let part = component_part_id(&part)?;
    let flag = u8::from(enabled);
    match local_api_request("POST", format!("/api/components/{id}/parts/{part}/enable?enabled={flag}"), Duration::from_secs(5)).await {
        Err(LocalApiError::Offline { .. }) => {
            let flag_s = flag.to_string();
            offline_blocking(move || run_cli(&["part", &id, &part, "enable", &flag_s], |_| {})).await
        }
        r => r,
    }
}

/// 切换管理包里工具部件的档位，返回更新后的 ComponentStatus；服务端离线时走命令行入口。
#[tauri::command]
pub async fn component_part_level(id: String, part: String, level: String) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    let part = component_part_id(&part)?;
    let level = component_part_level_id(&level)?;
    match local_api_request("POST", format!("/api/components/{id}/parts/{part}/level?level={level}"), Duration::from_secs(5)).await {
        Err(LocalApiError::Offline { .. }) => {
            offline_blocking(move || run_cli(&["part", &id, &part, "level", &level], |_| {})).await
        }
        r => r,
    }
}

/// 管理包部件的登录流程：查询状态 / 开始登录 / 取消。
#[tauri::command]
pub async fn component_part_login(id: String, part: String, action: PartLoginAction) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    let part = component_part_id(&part)?;
    match action {
        PartLoginAction::Status => {
            local_api_request("GET", format!("/api/components/{id}/parts/{part}/login"), Duration::from_secs(5)).await
        }
        PartLoginAction::Start => {
            local_api_request("POST", format!("/api/components/{id}/parts/{part}/login"), Duration::from_secs(15)).await
        }
        PartLoginAction::Cancel => {
            local_api_request("POST", format!("/api/components/{id}/parts/{part}/login?cancel=1"), Duration::from_secs(5)).await
        }
    }
}

/// 带服务的组件（目前只有 kiro.rs）启动 / 停止 / 重启；有会话在执行且没带 force 时服务端返回 409。
#[tauri::command]
pub async fn component_service(id: String, action: ServiceAction, force: Option<bool>) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    let op = match action {
        ServiceAction::Start => "start",
        ServiceAction::Stop => "stop",
        ServiceAction::Restart => "restart",
    };
    let q = if force.unwrap_or(false) && op != "start" { "?force=1" } else { "" };
    local_api_request("POST", format!("/api/components/{id}/{op}{q}"), Duration::from_secs(30)).await
}

/// 组件级设置（如 yt-dlp 的视频下载上限与缓存）：patch 为空时读取，否则写入；越界由服务端返回 400。
#[tauri::command]
pub async fn component_settings(id: String, patch: Option<serde_json::Value>) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    let path = format!("/api/components/{id}/settings");
    match patch {
        None => local_api_request("GET", path, Duration::from_secs(15)).await,
        Some(v) => {
            if !v.is_object() {
                return Err(LocalApiError::Other { status: None, error: "设置内容不合法".into() });
            }
            let body = v.to_string();
            blocking(move || decode_api_response(http_local_with_body("POST", &path, Some(&body), Duration::from_secs(15))?))
                .await
                .map_err(|error| LocalApiError::Other { status: None, error })?
        }
    }
}

/// 清空组件缓存（如视频缓存），返回最新设置
#[tauri::command]
pub async fn component_cache_clear(id: String) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    local_api_request("POST", format!("/api/components/{id}/cache-clear"), Duration::from_secs(60)).await
}

#[tauri::command]
pub async fn component_log(id: String, from: usize) -> Result<serde_json::Value, LocalApiError> {
    let id = component_id(&id)?;
    if offline_job_running(&id) {
        return Ok(offline_log(&id, from));
    }
    match local_api_request("GET", format!("/api/components/{id}/log?from={from}"), Duration::from_secs(5)).await {
        Err(LocalApiError::Offline { .. }) => Ok(offline_log(&id, from)),
        r => r,
    }
}

// ───────────── 服务端没运行时的组件管理 ─────────────
// 用同一个服务端包里的命令行入口 `node server.mjs components list|check|update <id>`，只管程序本身
// （检查、安装、更新），不启停 kiro.rs 服务。输出每行一个 JSON：{"log"} / {"result"} / {"error"}。
// 离线更新在后台线程执行，任务状态和日志留在客户端内存里，页面照常轮询 components_status / component_log。

#[derive(Debug, Clone, PartialEq, Eq)]
enum OfflineState {
    Running,
    Failed(String),
    Done,
}

struct OfflineJob {
    id: String,
    part: Option<String>,
    kind: &'static str,
    state: OfflineState,
    log: Vec<String>,
}

static OFFLINE_JOBS: Mutex<Vec<OfflineJob>> = Mutex::new(Vec::new());
/// npm 全局目录（每次都跑 `npm root -g` 要几百毫秒；只缓存成功的结果）
static NPM_ROOT: Mutex<Option<PathBuf>> = Mutex::new(None);

fn other_err(error: impl Into<String>) -> LocalApiError {
    LocalApiError::Other {
        status: None,
        error: error.into(),
    }
}

async fn offline_blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, LocalApiError> + Send + 'static,
) -> Result<T, LocalApiError> {
    blocking(f).await.map_err(other_err)?
}

fn with_offline_job<T>(id: &str, part: Option<&str>, f: impl FnOnce(Option<&mut OfflineJob>) -> T) -> T {
    let mut jobs = OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    f(jobs.iter_mut().find(|j| j.id == id && j.part.as_deref() == part))
}

fn offline_job_running(id: &str) -> bool {
    let jobs = OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    jobs.iter().any(|j| j.id == id && j.state == OfflineState::Running)
}

fn offline_component_job_running(id: &str) -> bool {
    with_offline_job(id, None, |j| j.is_some_and(|j| j.state == OfflineState::Running))
}

fn offline_part_job_running(id: &str, part: &str) -> bool {
    with_offline_job(id, Some(part), |j| j.is_some_and(|j| j.state == OfflineState::Running))
}

fn clear_offline_job(id: &str) {
    OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner()).retain(|j| !(j.id == id && j.part.is_none()));
}

fn clear_offline_part_job(id: &str, part: &str) {
    OFFLINE_JOBS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|j| !(j.id == id && j.part.as_deref() == Some(part)));
}

fn offline_log(id: &str, from: usize) -> serde_json::Value {
    let jobs = OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    let job = jobs
        .iter()
        .rev()
        .find(|j| j.id == id && j.state == OfflineState::Running)
        .or_else(|| jobs.iter().rev().find(|j| j.id == id));
    let lines: &[String] = job.map(|j| j.log.as_slice()).unwrap_or(&[]);
    let start = from.min(lines.len());
    serde_json::json!({ "lines": &lines[start..], "next": lines.len() })
}

/// 把客户端发起的离线任务写进组件列表（及部件）的 job：进行中的总是覆盖，失败的只在服务端没有 job 时显示
fn merge_offline_jobs(v: &mut serde_json::Value) {
    let Some(list) = v.get_mut("list").and_then(|l| l.as_array_mut()) else { return };
    let jobs = OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    for item in list {
        let Some(id) = item.get("id").and_then(|i| i.as_str()).map(str::to_owned) else {
            continue;
        };
        if let Some(job) = jobs.iter().find(|j| j.id == id && j.part.is_none()) {
            let has_job = item.get("job").is_some_and(|j| !j.is_null());
            match &job.state {
                OfflineState::Running => item["job"] = serde_json::json!({ "kind": job.kind, "state": "running", "error": null }),
                OfflineState::Failed(e) if !has_job => {
                    item["job"] = serde_json::json!({ "kind": job.kind, "state": "failed", "error": e })
                }
                _ => {}
            }
        }
        if let Some(parts) = item.get_mut("parts").and_then(|p| p.as_array_mut()) {
            for p in parts {
                let Some(part_id) = p.get("id").and_then(|i| i.as_str()) else { continue };
                let Some(job) = jobs.iter().find(|j| j.id == id && j.part.as_deref() == Some(part_id)) else {
                    continue;
                };
                let has_job = p.get("job").is_some_and(|j| !j.is_null());
                match &job.state {
                    OfflineState::Running => p["job"] = serde_json::json!({ "kind": job.kind, "state": "running", "error": null }),
                    OfflineState::Failed(e) if !has_job => {
                        p["job"] = serde_json::json!({ "kind": job.kind, "state": "failed", "error": e })
                    }
                    _ => {}
                }
            }
        }
    }
}

/// 把客户端正在运行的离线任务计数合并进 summary 的各分组 running 字段
fn merge_offline_summary_jobs(v: &mut serde_json::Value) {
    let Some(groups) = v.get_mut("groups").and_then(|g| g.as_object_mut()) else { return };
    let jobs = OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    for job in jobs.iter().filter(|j| j.state == OfflineState::Running) {
        let Some(g) = component_group_of(&job.id) else { continue };
        if let Some(entry) = groups.get_mut(g).and_then(|e| e.as_object_mut()) {
            let cur = entry.get("running").and_then(|r| r.as_u64()).unwrap_or(0);
            entry.insert("running".into(), serde_json::Value::from(cur + 1));
        }
    }
}

fn cached_npm_root() -> Option<PathBuf> {
    let mut g = NPM_ROOT.lock().unwrap_or_else(|e| e.into_inner());
    if g.is_none() {
        *g = npm_root();
    }
    g.clone()
}

/// 服务端包是否带组件命令行入口（旧版直接运行 server.mjs 会启动整个服务端）
fn supports_components_cli(pkg: &serde_json::Value) -> bool {
    pkg.pointer("/cosyee/componentsCli").and_then(|v| v.as_u64()).is_some_and(|v| v >= 1)
}

/// 是否有离线组件任务在跑（守护进程退出前要等它做完）
pub(crate) fn offline_jobs_running() -> bool {
    OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|j| j.state == OfflineState::Running)
}

/// 组件命令行入口所在的服务端包目录：源码模式用源码编译出来的；还没编译时退回 npm 装的那份
/// （装 gh 后才能下载私有仓库，不能要求先编译）。
fn cli_package_dir() -> Result<PathBuf, LocalApiError> {
    let cfg = config::load();
    if cfg.mode == Mode::Source {
        let dist = source::dist_dir(Path::new(&cfg.source.path));
        if dist.join("server.mjs").is_file() {
            return Ok(dist);
        }
    }
    let npm = cached_npm_root().map(|r| r.join("cosyee-server"));
    match (npm, cfg.mode) {
        (Some(dir), Mode::Source) if dir.join("server.mjs").is_file() => Ok(dir),
        (_, Mode::Source) => Err(other_err("源码还没编译，编译后才能检查和更新组件")),
        (Some(dir), Mode::Package) => Ok(dir),
        (None, Mode::Package) => Err(other_err("找不到 npm（先安装 Node.js 24+）")),
    }
}

fn cli_entry() -> Result<PathBuf, LocalApiError> {
    let dir = cli_package_dir()?;
    let pkg = std::fs::read_to_string(dir.join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .ok_or_else(|| other_err("还没安装 Cosyee 服务端，装好后才能检查和更新组件"))?;
    if !supports_components_cli(&pkg) {
        return Err(LocalApiError::Unsupported {
            error: "本机的 Cosyee 服务端版本过旧，服务端没运行时不能管理组件，先更新服务端".into(),
        });
    }
    Ok(dir.join("server.mjs"))
}

#[derive(Debug, PartialEq)]
enum CliLine {
    Log(String),
    Result(serde_json::Value),
    Error(String),
    Ignore,
}

fn parse_cli_line(line: &str) -> CliLine {
    let Ok(serde_json::Value::Object(mut o)) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
        return CliLine::Ignore;
    };
    if let Some(serde_json::Value::String(l)) = o.remove("log") {
        return CliLine::Log(l);
    }
    if let Some(r) = o.remove("result") {
        return CliLine::Result(r);
    }
    match o.remove("error") {
        Some(serde_json::Value::String(e)) => CliLine::Error(e),
        _ => CliLine::Ignore,
    }
}

/// 运行一次组件命令行入口：日志行交给 on_log，返回最后的 result
fn run_cli(args: &[&str], mut on_log: impl FnMut(String)) -> Result<serde_json::Value, LocalApiError> {
    let entry = cli_entry()?.to_string_lossy().into_owned();
    let mut argv = vec![entry.as_str(), "components"];
    argv.extend_from_slice(args);
    let mut c = command("node", &argv);
    c.current_dir(config::user_home()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = c.spawn().map_err(|e| other_err(format!("无法运行 node：{e}")))?;
    let mut result = None;
    let mut error = None;
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines() {
            let Ok(line) = line else { break };
            match parse_cli_line(&line) {
                CliLine::Log(l) => on_log(l),
                CliLine::Result(r) => result = Some(r),
                CliLine::Error(e) => error = Some(e),
                CliLine::Ignore => {}
            }
        }
    }
    let status = child.wait().map_err(|e| other_err(format!("等待 node 退出失败：{e}")))?;
    match (result, error) {
        (_, Some(e)) => Err(other_err(e)),
        (Some(r), None) if status.success() => Ok(r),
        _ => Err(other_err(format!("组件命令异常退出（{status}）"))),
    }
}

/// 离线更新：先读一次当前状态决定是安装还是更新，然后后台执行，立即返回带 running job 的状态
fn start_offline_update(id: String) -> Result<serde_json::Value, LocalApiError> {
    let list = match component_group_of(&id) {
        Some(g) => run_cli(&["list", "--group", g], |_| {})?,
        None => run_cli(&["list"], |_| {})?,
    };
    let mut item = list
        .get("list")
        .and_then(|l| l.as_array())
        .and_then(|l| l.iter().find(|c| c.get("id").and_then(|i| i.as_str()) == Some(id.as_str())))
        .cloned()
        .ok_or_else(|| other_err("未找到"))?;
    let kind = if item.get("installed").and_then(|v| v.as_bool()) == Some(true) { "update" } else { "install" };
    {
        let mut jobs = OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner());
        if jobs.iter().any(|j| j.id == id && j.state == OfflineState::Running) {
            return Err(LocalApiError::Other {
                status: Some(409),
                error: "正在更新中，请稍候".into(),
            });
        }
        jobs.retain(|j| !(j.id == id && j.part.is_none()));
        jobs.push(OfflineJob {
            id: id.clone(),
            part: None,
            kind,
            state: OfflineState::Running,
            log: Vec::new(),
        });
    }
    std::thread::spawn(move || {
        let r = run_cli(&["update", &id], |l| {
            with_offline_job(&id, None, |j| {
                if let Some(j) = j {
                    j.log.push(l);
                }
            })
        });
        let state = match r {
            Ok(_) => OfflineState::Done,
            Err(e) => OfflineState::Failed(match e {
                LocalApiError::Other { error, .. } | LocalApiError::Unsupported { error } => error,
                other => format!("{other:?}"),
            }),
        };
        with_offline_job(&id, None, |j| {
            if let Some(j) = j {
                if let OfflineState::Failed(e) = &state {
                    j.log.push(e.clone());
                }
                j.state = state;
            }
        });
    });
    item["job"] = serde_json::json!({ "kind": kind, "state": "running", "error": null });
    Ok(item)
}

/// 离线部件安装/更新：先读当前分组状态确认部件并判断 install/update，后台流式执行，立即返回带 part.job 的 ComponentStatus
fn start_offline_part_install(id: String, part: String) -> Result<serde_json::Value, LocalApiError> {
    let list = match component_group_of(&id) {
        Some(g) => run_cli(&["list", "--group", g], |_| {})?,
        None => run_cli(&["list"], |_| {})?,
    };
    let mut item = list
        .get("list")
        .and_then(|l| l.as_array())
        .and_then(|l| l.iter().find(|c| c.get("id").and_then(|i| i.as_str()) == Some(id.as_str())))
        .cloned()
        .ok_or_else(|| other_err("未找到"))?;
    let kind = {
        let p = item
            .get("parts")
            .and_then(|ps| ps.as_array())
            .and_then(|ps| ps.iter().find(|p| p.get("id").and_then(|i| i.as_str()) == Some(part.as_str())))
            .ok_or_else(|| other_err("未找到"))?;
        if p.get("installed").and_then(|v| v.as_bool()) == Some(true) {
            "update"
        } else {
            "install"
        }
    };
    {
        let mut jobs = OFFLINE_JOBS.lock().unwrap_or_else(|e| e.into_inner());
        if jobs
            .iter()
            .any(|j| j.id == id && (j.part.is_none() || j.part.as_deref() == Some(part.as_str())) && j.state == OfflineState::Running)
        {
            return Err(LocalApiError::Other {
                status: Some(409),
                error: "正在更新中，请稍候".into(),
            });
        }
        jobs.retain(|j| !(j.id == id && j.part.as_deref() == Some(part.as_str())));
        jobs.push(OfflineJob {
            id: id.clone(),
            part: Some(part.clone()),
            kind,
            state: OfflineState::Running,
            log: Vec::new(),
        });
    }
    let part_for_thread = part.clone();
    std::thread::spawn(move || {
        let r = run_cli(&["part", &id, &part_for_thread, "install"], |l| {
            with_offline_job(&id, Some(&part_for_thread), |j| {
                if let Some(j) = j {
                    j.log.push(l);
                }
            })
        });
        let state = match r {
            Ok(_) => OfflineState::Done,
            Err(e) => OfflineState::Failed(match e {
                LocalApiError::Other { error, .. } | LocalApiError::Unsupported { error } => error,
                other => format!("{other:?}"),
            }),
        };
        with_offline_job(&id, Some(&part_for_thread), |j| {
            if let Some(j) = j {
                if let OfflineState::Failed(e) = &state {
                    j.log.push(e.clone());
                }
                j.state = state;
            }
        });
    });
    if let Some(parts) = item.get_mut("parts").and_then(|ps| ps.as_array_mut()) {
        if let Some(p) = parts.iter_mut().find(|p| p.get("id").and_then(|i| i.as_str()) == Some(part.as_str())) {
            p["job"] = serde_json::json!({ "kind": kind, "state": "running", "error": null });
        }
    }
    Ok(item)
}

// ───────────── 客户端自动更新 cosyee 服务端 ─────────────
// 服务端不能在运行中替换自己：客户端开着时每小时看一次 /api/components，
// 有新版、自动更新开着、不是自定义、没有任务在跑时，由客户端停服务 → npm 安装 → 按上次的参数重新启动。

const AUTO_UPDATE_FIRST_DELAY: Duration = Duration::from_secs(5 * 60);
const AUTO_UPDATE_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// 是否应该现在自动更新服务端。components 是 GET /api/components 的响应，running_count 是 GET /api/running 的 count。
/// 数据缺失或格式不对一律不更新。
fn should_auto_update_server(components: &serde_json::Value, running_count: Option<u64>) -> bool {
    if running_count != Some(0) {
        return false;
    }
    let Some(server) = components
        .get("list")
        .and_then(|l| l.as_array())
        .and_then(|l| l.iter().find(|c| c.get("id").and_then(|v| v.as_str()) == Some("server")))
    else {
        return false;
    };
    let flag = |k: &str| server.get(k).and_then(|v| v.as_bool());
    flag("installed") == Some(true)
        && flag("custom") == Some(false)
        && flag("updateAvailable") == Some(true)
        && flag("autoUpdate") == Some(true)
}

fn api_get(path: &str) -> Option<serde_json::Value> {
    let resp = http_local_with_timeout("GET", path, Duration::from_secs(5)).ok()?;
    decode_api_response(resp).ok()
}

fn api_running_count() -> Option<u64> {
    api_get("/api/running")?.get("count")?.as_u64()
}

/// 每小时一次的检查；返回时服务端要么没动，要么已经按原参数重新启动（失败会写日志）。
fn auto_update_tick() {
    // 源码模式由用户决定什么时候拉取和编译，不自动更新
    let cfg = config::load();
    if cfg.mode == Mode::Source {
        return;
    }
    let Some(components) = api_get("/api/components") else { return };
    if !should_auto_update_server(&components, api_running_count()) {
        return;
    }
    // 只更新由客户端 npm 安装的那份
    if npm_root().as_deref().and_then(installed_version).is_none() {
        return;
    }
    let Some(tailnet) = last_start() else {
        log("自动更新：不知道服务端是怎么启动的（不是客户端启动的），跳过");
        return;
    };
    let Ok(_guard) = take_busy() else { return };
    // 拿到操作权后再确认一次没有任务，缩小窗口
    if api_running_count() != Some(0) {
        return;
    }
    begin_job("update");
    log("自动更新：发现服务端新版本，没有任务在执行，开始更新");
    match finish_job(install_package(&cfg, tailnet)) {
        Ok(()) => log("自动更新：完成"),
        Err(e) => log(format!("自动更新：失败：{e}")),
    }
}

/// 客户端启动时调用：后台线程，几分钟后第一次检查，之后每小时一次。
pub fn spawn_auto_update() {
    let _ = std::thread::Builder::new().name("server-auto-update".into()).spawn(|| {
        std::thread::sleep(AUTO_UPDATE_FIRST_DELAY);
        loop {
            auto_update_tick();
            std::thread::sleep(AUTO_UPDATE_INTERVAL);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn activate_staged_with(
        dir: &Path,
        should_start: bool,
        fallback: Option<PathBuf>,
        start: impl FnMut(&Path) -> Result<(), String>,
        commit: impl FnOnce(&Path) -> Result<(), String>,
        log: &dyn Fn(String),
    ) -> Result<(), String> {
        activate_verified(dir, should_start, fallback, |_| Ok(()), start, commit, log)
    }

    #[test]
    fn parse_standard_http11_json() {
        let raw = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        let resp = parse_http_response(raw).unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, "{\"ok\":true}");
    }

    #[test]
    fn parse_http10_lf_only() {
        let raw = "HTTP/1.0 404 Not Found\nContent-Type: application/json\n\n{\"error\":\"not found\"}";
        let resp = parse_http_response(raw).unwrap();
        assert_eq!(resp.status, 404);
        assert_eq!(resp.body, "{\"error\":\"not found\"}");
    }

    #[test]
    fn parse_chunked_response() {
        let raw = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"a\":1,\r\n6\r\n\"b\":2}\r\n0\r\n\r\n";
        let resp = parse_http_response(raw).unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, "{\"a\":1,\"b\":2}");
    }

    #[test]
    fn parse_malformed_response_fails() {
        assert!(parse_http_response("HTTP/1.1 200 OK").is_err());
        assert!(parse_http_response("INVALID\r\n\r\n{}").is_err());
    }

    #[test]
    fn decode_409_with_running_and_error() {
        let resp = HttpResponse {
            status: 409,
            body: r#"{"error":"有 2 个会话正在执行","running":2}"#.into(),
        };
        let err = decode_api_response(resp).unwrap_err();
        assert_eq!(
            err,
            LocalApiError::Conflict {
                error: "有 2 个会话正在执行".into(),
                running: Some(2),
            }
        );
    }

    #[test]
    fn decode_404_and_403_and_500() {
        assert!(matches!(
            decode_api_response(HttpResponse { status: 404, body: "Not Found".into() }),
            Err(LocalApiError::Unsupported { .. })
        ));
        assert_eq!(
            decode_api_response(HttpResponse {
                status: 403,
                body: r#"{"error":"仅允许本机操作"}"#.into(),
            }),
            Err(LocalApiError::Forbidden {
                error: "仅允许本机操作".into(),
            })
        );
        assert_eq!(
            decode_api_response(HttpResponse {
                status: 500,
                body: r#"{"error":"内部错误"}"#.into(),
            }),
            Err(LocalApiError::Other {
                status: Some(500),
                error: "内部错误".into(),
            })
        );
    }

    #[test]
    fn decode_200_json_body() {
        let val = decode_api_response(HttpResponse {
            status: 200,
            body: r#"{"lines":["a","b"],"next":2}"#.into(),
        })
        .unwrap();
        assert_eq!(val["next"], 2);
        assert_eq!(val["lines"][0], "a");
    }

    #[test]
    fn validate_kiro_admin_url_strict() {
        let (u, origin) = validate_kiro_admin_url("http://127.0.0.1:43210/admin").unwrap();
        assert_eq!(u.as_str(), "http://127.0.0.1:43210/admin");
        assert_eq!(origin, "http://127.0.0.1:43210");

        assert!(validate_kiro_admin_url("https://127.0.0.1:43210/admin").is_err());
        assert!(validate_kiro_admin_url("http://localhost:43210/admin").is_err());
        assert!(validate_kiro_admin_url("http://127.0.0.1/admin").is_err());
        assert!(validate_kiro_admin_url("http://127.0.0.1:43210/admin?x=1").is_err());
        assert!(validate_kiro_admin_url("http://127.0.0.1:43210/other").is_err());
        assert!(validate_kiro_admin_url("http://user@127.0.0.1:43210/admin").is_err());
        assert!(validate_kiro_admin_url("http://evil.com:43210/admin").is_err());
    }

    #[test]
    fn admin_init_script_safely_encodes_values() {
        let s = build_admin_init_script("http://127.0.0.1:8080", "k\"'\n</script>").unwrap();
        assert!(s.contains(r#"location.origin==="http://127.0.0.1:8080""#));
        assert!(s.contains(r#"localStorage.setItem("adminApiKey","k\"'\n</script>")"#));
    }

    fn comps(server: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "list": [
            { "id": "claude", "installed": true, "custom": false, "updateAvailable": true, "autoUpdate": true },
            server,
        ]})
    }

    fn server_item(custom: bool, update: bool, auto: bool) -> serde_json::Value {
        serde_json::json!({ "id": "server", "installed": true, "custom": custom, "updateAvailable": update, "autoUpdate": auto })
    }

    #[test]
    fn auto_update_when_available_and_idle() {
        assert!(should_auto_update_server(&comps(server_item(false, true, true)), Some(0)));
    }

    #[test]
    fn auto_update_skips_when_busy_or_unknown() {
        let c = comps(server_item(false, true, true));
        assert!(!should_auto_update_server(&c, Some(1)));
        assert!(!should_auto_update_server(&c, None));
    }

    #[test]
    fn auto_update_skips_custom_auto_off_and_no_update() {
        assert!(!should_auto_update_server(&comps(server_item(true, true, true)), Some(0)));
        assert!(!should_auto_update_server(&comps(server_item(false, true, false)), Some(0)));
        assert!(!should_auto_update_server(&comps(server_item(false, false, true)), Some(0)));
        let not_installed = comps(serde_json::json!({ "id": "server", "installed": false, "custom": false, "updateAvailable": true, "autoUpdate": true }));
        assert!(!should_auto_update_server(&not_installed, Some(0)));
    }

    #[test]
    fn auto_update_skips_missing_or_malformed_json() {
        assert!(!should_auto_update_server(&serde_json::Value::Null, Some(0)));
        assert!(!should_auto_update_server(&serde_json::json!({}), Some(0)));
        assert!(!should_auto_update_server(&serde_json::json!({ "list": "x" }), Some(0)));
        assert!(!should_auto_update_server(&serde_json::json!({ "list": [{ "id": "claude", "updateAvailable": true }] }), Some(0)));
        // 字段缺失或类型不对
        assert!(!should_auto_update_server(&comps(serde_json::json!({ "id": "server", "updateAvailable": true })), Some(0)));
        assert!(!should_auto_update_server(
            &comps(serde_json::json!({ "id": "server", "installed": true, "custom": false, "updateAvailable": "yes", "autoUpdate": true })),
            Some(0)
        ));
    }

    #[test]
    fn component_id_charset() {
        // 现有组件和以后服务端新接入的组件都放行
        for id in ["claude", "kiro", "agy", "codex", "codebuddy", "dsh", "pi", "browser", "server", "qwen-code", "k2"] {
            assert_eq!(component_id(id).unwrap(), id);
        }
        let long = "a".repeat(33);
        for bad in ["", "Claude", "../x", "kiro/check", "agy?x=1", "-x", "a b", "a%2f", "pi
", long.as_str()] {
            assert!(component_id(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn package_version_comparison_matches_page_rules() {
        assert!(newer_version("0.1.7", "0.1.6"));
        assert!(newer_version("0.1.6-main.2", "0.1.6-main.1"));
        assert!(newer_version("0.1.6-main.1", "0.1.6"));
        assert!(newer_version("v0.2.0", "0.1.9-main.40"));
        assert!(!newer_version("0.1.6", "0.1.6-main.1"));
        assert!(!newer_version("0.1.6", "0.1.6"));
        assert!(!newer_version("junk", "0.1.6"));
    }

    /// 手动端到端：按默认仓库真的下载并编译一次（要联网和 Node，几分钟）。只走「安装」用到的下载和编译，不启停服务。
    /// 两个变量都指向临时目录：COSYEE_HOME=<临时目录> COSYEE_E2E_SRC=<还不存在的目录>
    /// cargo test e2e_download_and_build -- --ignored --nocapture
    #[test]
    #[ignore]
    fn e2e_download_and_build() {
        let (Some(src), Some(_)) = (std::env::var_os("COSYEE_E2E_SRC"), std::env::var_os("COSYEE_HOME")) else {
            panic!("先把 COSYEE_E2E_SRC 和 COSYEE_HOME 指到临时目录");
        };
        let path = src.to_string_lossy().into_owned();
        config::update(|o| {
            o.insert("mode".into(), "source".into());
            o.insert("source".into(), serde_json::json!({ "path": path }));
        })
        .unwrap();
        let cfg = config::load();
        let timed = |name: &str, f: &dyn Fn(&HostConfig) -> Result<(), String>| {
            let from = log_since(0).1;
            let t = std::time::Instant::now();
            let result = f(&cfg);
            let lines = log_since(from).0;
            println!("== {name}: {:.1}s，日志 {} 行", t.elapsed().as_secs_f64(), lines.len());
            for l in &lines[lines.len().saturating_sub(6)..] {
                println!("   {l}");
            }
            result.unwrap_or_else(|e| panic!("{name}失败：{e}"));
        };
        assert_eq!(install_kind(&cfg), "clone");
        assert_eq!(needs_build(&cfg), Ok(true), "没下载时启动先下载并编译");
        timed("下载", &|cfg| fetch_source(cfg).map(|_| ()));
        let info = source::inspect(&cfg.source.path, &cfg.source.repo);
        println!("{info:?}");
        assert!(info.is_repo && info.is_git && !info.built && !info.dirty && !info.origin_mismatch);
        assert_eq!(needs_build(&cfg), Ok(true));
        timed("首次编译", &compile);
        assert_eq!(needs_build(&cfg), Ok(false));
        assert!(configured_entry(&cfg).unwrap().is_file());
        println!("检查更新: {:?}", check_update(&cfg));
        assert_eq!(install_kind(&cfg), "update");
        timed("再次拉取", &|cfg| fetch_source(cfg).map(|_| ()));
        timed("再次编译", &compile);
        assert!(log_since(0).0.iter().any(|l| l.contains("跳过 npm install")));
        let after = source::inspect(&cfg.source.path, &cfg.source.repo);
        assert!(after.built && !after.dirty, "{after:?}");
        // 离线组件管理用的是源码编译出来的入口（只列出，不安装）
        assert_eq!(cli_package_dir().unwrap(), source::dist_dir(Path::new(&cfg.source.path)));
        match run_cli(&["list"], |_| {}) {
            Ok(v) => println!("组件列表: {} 项", v["list"].as_array().map_or(0, Vec::len)),
            Err(e) => panic!("组件命令行失败: {e:?}"),
        }
    }

    #[test]
    fn restart_errors_are_combined() {
        assert_eq!(both(Ok(()), Ok(())), Ok(()));
        assert_eq!(both(Err("a".into()), Ok(())), Err("a".into()));
        let e = both(Err("a".into()), Err("b".into())).unwrap_err();
        assert!(e.contains('a') && e.contains('b'));
    }

    #[test]
    fn server_latest_version_parsing() {
        for ok in ["0.1.6", "v0.1.6", "0.1.6-main.12"] {
            let body = format!(r#"{{"name":"cosyee-server","version":"{ok}"}}"#);
            assert_eq!(parse_server_latest(body.as_bytes()).unwrap(), ok);
        }
        for bad in [r#"{"version":"0.1"}"#, r#"{"version":"0.1.6-beta"}"#, r#"{"version":"0.1.6-main."}"#, r#"{}"#, "nope"] {
            assert!(parse_server_latest(bad.as_bytes()).is_err(), "{bad}");
        }
    }
    #[test]
    fn cli_line_parsing() {
        assert_eq!(parse_cli_line(r#"{"log":"下载中"}"#), CliLine::Log("下载中".into()));
        assert_eq!(parse_cli_line(r#"{"result":{"id":"kiro"}}"#), CliLine::Result(serde_json::json!({ "id": "kiro" })));
        assert_eq!(parse_cli_line(r#"{"error":"未找到"}"#), CliLine::Error("未找到".into()));
        for junk in ["", "Cosyee: http://127.0.0.1:7878/", "[1]", r#"{"log":1}"#, r#"{"x":1}"#] {
            assert_eq!(parse_cli_line(junk), CliLine::Ignore, "{junk}");
        }
    }

    #[test]
    fn components_cli_marker() {
        assert!(supports_components_cli(&serde_json::json!({ "cosyee": { "componentsCli": 1 } })));
        assert!(supports_components_cli(&serde_json::json!({ "cosyee": { "componentsCli": 2 } })));
        for old in [serde_json::json!({ "version": "0.1.8" }), serde_json::json!({ "cosyee": { "componentsCli": "1" } }), serde_json::json!({ "cosyee": {} })] {
            assert!(!supports_components_cli(&old), "{old}");
        }
    }

    #[test]
    fn component_group_whitelist() {
        for g in ["agent-cli", "runtime", "cli-tool", "pack"] {
            assert_eq!(component_group(g).unwrap(), g);
        }
        for bad in ["", "server", "all", "../pack", "agent_cli", "AGENT-CLI"] {
            assert!(component_group(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn offline_jobs_merge_and_log() {
        // 只有这个测试碰 OFFLINE_JOBS
        {
            let mut jobs = OFFLINE_JOBS.lock().unwrap();
            jobs.clear();
            jobs.push(OfflineJob { id: "kiro".into(), part: None, kind: "install", state: OfflineState::Running, log: vec!["a".into(), "b".into()] });
            jobs.push(OfflineJob { id: "agy".into(), part: None, kind: "update", state: OfflineState::Failed("网络不通".into()), log: vec![] });
            jobs.push(OfflineJob { id: "claude".into(), part: None, kind: "update", state: OfflineState::Done, log: vec!["完成".into()] });
            jobs.push(OfflineJob { id: "offices".into(), part: Some("docx".into()), kind: "install", state: OfflineState::Running, log: vec!["装 docx".into()] });
            jobs.push(OfflineJob { id: "offices".into(), part: Some("pptx".into()), kind: "update", state: OfflineState::Failed("超时".into()), log: vec![] });
        }
        let mut v = serde_json::json!({ "list": [
            { "id": "kiro", "job": null },
            { "id": "agy", "job": null },
            { "id": "claude", "job": null },
            { "id": "browser", "job": { "kind": "update", "state": "running", "error": null } },
            { "id": "offices", "job": null, "parts": [
                { "id": "docx", "job": null },
                { "id": "pptx", "job": null },
            ] },
        ] });
        merge_offline_jobs(&mut v);
        assert_eq!(v["list"][0]["job"], serde_json::json!({ "kind": "install", "state": "running", "error": null }));
        assert_eq!(v["list"][1]["job"], serde_json::json!({ "kind": "update", "state": "failed", "error": "网络不通" }));
        assert!(v["list"][2]["job"].is_null());
        assert_eq!(v["list"][3]["job"]["state"], "running");
        assert_eq!(v["list"][4]["parts"][0]["job"], serde_json::json!({ "kind": "install", "state": "running", "error": null }));
        assert_eq!(v["list"][4]["parts"][1]["job"], serde_json::json!({ "kind": "update", "state": "failed", "error": "超时" }));
        assert!(offline_job_running("kiro") && !offline_job_running("agy"));
        assert!(offline_job_running("offices") && offline_part_job_running("offices", "docx") && !offline_part_job_running("offices", "pptx"));
        assert_eq!(offline_log("kiro", 0), serde_json::json!({ "lines": ["a", "b"], "next": 2 }));
        assert_eq!(offline_log("kiro", 1), serde_json::json!({ "lines": ["b"], "next": 2 }));
        assert_eq!(offline_log("kiro", 9), serde_json::json!({ "lines": [], "next": 2 }));
        assert_eq!(offline_log("offices", 0), serde_json::json!({ "lines": ["装 docx"], "next": 1 }));
        assert_eq!(offline_log("browser", 0), serde_json::json!({ "lines": [], "next": 0 }));

        let mut summary = serde_json::json!({
            "groups": {
                "agent-cli": { "total": 7, "installed": 1, "updates": 0, "running": 0 },
                "runtime": { "total": 2, "installed": 1, "updates": 0, "running": 0 },
                "cli-tool": { "total": 3, "installed": null, "updates": null, "running": 0 },
                "pack": { "total": 2, "installed": 1, "updates": 0, "running": 0 }
            },
            "at": 1000
        });
        merge_offline_summary_jobs(&mut summary);
        assert_eq!(summary["groups"]["runtime"]["running"], 1);
        assert_eq!(summary["groups"]["pack"]["running"], 1);
        assert_eq!(summary["groups"]["agent-cli"]["running"], 0);

        clear_offline_job("kiro");
        assert!(!offline_job_running("kiro"));
        clear_offline_part_job("offices", "docx");
        assert!(!offline_part_job_running("offices", "docx"));
        OFFLINE_JOBS.lock().unwrap().clear();
    }

    #[test]
    fn activate_staged_rolls_back_when_new_start_fails() {
        let t = config::testutil::TempDir::new("activate-rb");
        let src = t.0.join("src");
        std::fs::create_dir_all(source::dist_dir(&src)).unwrap();
        std::fs::write(source::server_entry(&src), "v1").unwrap();
        std::fs::create_dir_all(source::staged_dir(&src)).unwrap();
        std::fs::write(source::staged_entry(&src), "v2-broken").unwrap();

        let mut started_contents = Vec::new();
        let mut committed = false;
        let logs = std::cell::RefCell::new(Vec::new());
        let err = activate_staged_with(
            &src,
            true,
            None,
            |entry| {
                let body = std::fs::read_to_string(entry).unwrap();
                started_contents.push(body.clone());
                if body == "v2-broken" {
                    Err("port bind failed".into())
                } else {
                    Ok(())
                }
            },
            |_| {
                committed = true;
                Ok(())
            },
            &|line| logs.borrow_mut().push(line),
        )
        .unwrap_err();

        assert!(err.contains("新版本启动失败，已回退到上一版"), "{err}");
        assert!(err.contains("port bind failed"), "{err}");
        assert!(!committed, "失败回退时不应该 commit");
        assert_eq!(started_contents, vec!["v2-broken", "v1"]);
        assert_eq!(std::fs::read_to_string(source::server_entry(&src)).unwrap(), "v1");
        assert!(!source::prev_dir(&src).exists());
        assert!(logs.borrow().iter().any(|l| l.contains("port bind failed")));
    }

    #[test]
    fn activate_staged_reports_both_errors_when_rollback_start_also_fails() {
        let t = config::testutil::TempDir::new("activate-both-fail");
        let src = t.0.join("src");
        std::fs::create_dir_all(source::dist_dir(&src)).unwrap();
        std::fs::write(source::server_entry(&src), "v1").unwrap();
        std::fs::create_dir_all(source::staged_dir(&src)).unwrap();
        std::fs::write(source::staged_entry(&src), "v2").unwrap();

        let mut calls = 0;
        let err = activate_staged_with(
            &src,
            true,
            None,
            |_| {
                calls += 1;
                if calls == 1 {
                    Err("new crash".into())
                } else {
                    Err("old crash".into())
                }
            },
            |_| Ok(()),
            &|_| {},
        )
        .unwrap_err();

        assert!(err.contains("new crash") && err.contains("old crash"), "{err}");
        assert_eq!(std::fs::read_to_string(source::server_entry(&src)).unwrap(), "v1");
    }

    #[test]
    fn activate_staged_falls_back_to_package_entry_when_no_prev_dist() {
        let t = config::testutil::TempDir::new("activate-pkg-fb");
        let src = t.0.join("src");
        let pkg_entry = t.0.join("pkg").join("server.mjs");
        std::fs::create_dir_all(pkg_entry.parent().unwrap()).unwrap();
        std::fs::write(&pkg_entry, "pkg-v1").unwrap();
        std::fs::create_dir_all(source::staged_dir(&src)).unwrap();
        std::fs::write(source::staged_entry(&src), "src-bad").unwrap();

        let mut started_paths = Vec::new();
        let err = activate_staged_with(
            &src,
            true,
            Some(pkg_entry.clone()),
            |entry| {
                started_paths.push(entry.to_path_buf());
                if entry == source::server_entry(&src) {
                    Err("bad source build".into())
                } else {
                    Ok(())
                }
            },
            |_| Ok(()),
            &|_| {},
        )
        .unwrap_err();

        assert!(err.contains("新版本启动失败，已回退到上一版"), "{err}");
        assert_eq!(started_paths, vec![source::server_entry(&src), pkg_entry]);
        assert!(!source::server_entry(&src).exists());
    }

    #[test]
    fn activate_staged_commits_without_starting_when_not_running() {
        let t = config::testutil::TempDir::new("activate-stopped");
        let src = t.0.join("src");
        std::fs::create_dir_all(source::dist_dir(&src)).unwrap();
        std::fs::write(source::server_entry(&src), "v1").unwrap();
        std::fs::create_dir_all(source::staged_dir(&src)).unwrap();
        std::fs::write(source::staged_entry(&src), "v2").unwrap();

        let mut started = false;
        let mut committed = false;
        activate_staged_with(
            &src,
            false,
            None,
            |_| {
                started = true;
                Ok(())
            },
            |_| {
                committed = true;
                Ok(())
            },
            &|_| {},
        )
        .unwrap();

        assert!(!started);
        assert!(committed);
        assert_eq!(std::fs::read_to_string(source::server_entry(&src)).unwrap(), "v2");
    }

    #[test]
    fn activate_staged_restarts_original_when_swap_fails_and_should_start() {
        let t = config::testutil::TempDir::new("activate-swap-fail-start");
        let src = t.0.join("src");
        std::fs::create_dir_all(source::dist_dir(&src)).unwrap();
        std::fs::write(source::server_entry(&src), "v1").unwrap();
        // 故意不建 staged_dir，触发 swap_staged 失败

        let mut started_paths = Vec::new();
        let mut committed = false;
        let logs = std::cell::RefCell::new(Vec::new());
        let err = activate_staged_with(
            &src,
            true,
            None,
            |entry| {
                started_paths.push(entry.to_path_buf());
                Ok(())
            },
            |_| {
                committed = true;
                Ok(())
            },
            &|line| logs.borrow_mut().push(line),
        )
        .unwrap_err();

        assert!(err.contains("已按原版本重新启动"), "{err}");
        assert!(!committed, "swap 失败时不应该 commit");
        assert_eq!(started_paths, vec![source::server_entry(&src)]);
        assert!(logs.borrow().iter().any(|l| l.contains("已按原版本重新启动")));
    }

    #[test]
    fn activate_staged_reports_both_errors_when_swap_and_restart_both_fail() {
        let t = config::testutil::TempDir::new("activate-swap-restart-fail");
        let src = t.0.join("src");
        let pkg_entry = t.0.join("pkg").join("server.mjs");
        std::fs::create_dir_all(pkg_entry.parent().unwrap()).unwrap();
        std::fs::write(&pkg_entry, "pkg-v1").unwrap();
        // 无 dist 且无 staged：swap 失败后应尝试 fallback_entry

        let mut started_paths = Vec::new();
        let err = activate_staged_with(
            &src,
            true,
            Some(pkg_entry.clone()),
            |entry| {
                started_paths.push(entry.to_path_buf());
                Err("old restart boom".into())
            },
            |_| Ok(()),
            &|_| {},
        )
        .unwrap_err();

        assert_eq!(started_paths, vec![pkg_entry]);
        assert!(err.contains("切换到新版本失败") && err.contains("old restart boom"), "{err}");
    }

    #[test]
    fn activate_staged_does_not_start_when_swap_fails_and_should_not_start() {
        let t = config::testutil::TempDir::new("activate-swap-fail-stopped");
        let src = t.0.join("src");
        std::fs::create_dir_all(source::dist_dir(&src)).unwrap();
        std::fs::write(source::server_entry(&src), "v1").unwrap();

        let mut started = false;
        let mut committed = false;
        let err = activate_staged_with(
            &src,
            false,
            None,
            |_| {
                started = true;
                Ok(())
            },
            |_| {
                committed = true;
                Ok(())
            },
            &|_| {},
        )
        .unwrap_err();

        assert!(!started);
        assert!(!committed);
        assert!(!err.contains("已按原版本重新启动"), "{err}");
    }

    #[test]
    fn job_records_finished_at_and_persists_after_finish() {
        begin_job("restart-staged");
        let running = current_job().unwrap();
        assert_eq!(running.kind, "restart-staged");
        assert_eq!(running.state, "running");
        assert!(running.started_at > 0);
        assert!(running.finished_at.is_none());

        let _ = finish_job::<()>(Err("新版本启动失败，已回退到上一版：boom".into()));
        let done = current_job().unwrap();
        assert_eq!(done.kind, "restart-staged");
        assert_eq!(done.state, "failed");
        assert_eq!(done.error.as_deref(), Some("新版本启动失败，已回退到上一版：boom"));
        assert!(done.finished_at.is_some_and(|t| t >= done.started_at));
        let v = serde_json::to_value(&done).unwrap();
        assert!(v.get("startedAt").and_then(|x| x.as_u64()).is_some());
        assert!(v.get("finishedAt").and_then(|x| x.as_u64()).is_some());
        clear_job();
    }
}
