// 管理接口（路由前缀 /manage/v1）：本机页面走 Tauri 命令 manage（进程内分发），
// 其它设备走远程管理守护进程的 HTTP（daemon.rs），两边用同一个 dispatch。
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::config::{self, Mode, SourceConfig};
use crate::daemon::{self, Exit};
use crate::local::{self, LocalApiError, OpError, ServiceAction};
use crate::tailnet::{controller, system};
use crate::{fsbrowse, gh, source};

pub const PREFIX: &str = "/manage/v1";

// ───────────── 错误 ─────────────

/// Tauri 命令返回 `{status, error, kind?}`；HTTP 回应用 status 做状态码，正文是 [`ApiErr::body`]
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ApiErr {
    pub status: u16,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running: Option<u64>,
}

impl ApiErr {
    pub fn new(status: u16, kind: Option<&'static str>, error: impl Into<String>) -> Self {
        ApiErr { status, error: error.into(), kind, running: None }
    }
    pub fn busy(error: impl Into<String>) -> Self {
        Self::new(409, Some("busy"), error)
    }
    pub fn conflict(error: impl Into<String>) -> Self {
        Self::new(409, Some("conflict"), error)
    }
    pub fn notfound(error: impl Into<String>) -> Self {
        Self::new(404, Some("notfound"), error)
    }
    pub fn invalid(error: impl Into<String>) -> Self {
        Self::new(400, Some("invalid"), error)
    }
    pub fn internal(error: impl Into<String>) -> Self {
        Self::new(500, None, error)
    }
    pub fn body(&self) -> Value {
        let mut v = serde_json::to_value(self).unwrap_or_else(|_| json!({ "error": self.error }));
        if let Some(o) = v.as_object_mut() {
            o.remove("status");
        }
        v
    }
}

impl From<LocalApiError> for ApiErr {
    fn from(e: LocalApiError) -> Self {
        match e {
            LocalApiError::Offline { error } => Self::new(503, None, error),
            LocalApiError::Unsupported { error } => Self::new(501, Some("unsupported"), error),
            LocalApiError::Forbidden { error } => Self::new(403, None, error),
            LocalApiError::Conflict { error, running } => ApiErr { running, ..Self::conflict(error) },
            LocalApiError::Other { status, error } => {
                Self::new(status.filter(|s| *s >= 400).unwrap_or(500), None, error)
            }
        }
    }
}

impl From<OpError> for ApiErr {
    fn from(e: OpError) -> Self {
        match e {
            OpError::Busy(m) => Self::busy(m),
            OpError::Conflict(m) => Self::conflict(m),
            OpError::Failed(m) => Self::internal(m),
        }
    }
}

impl From<fsbrowse::FsError> for ApiErr {
    fn from(e: fsbrowse::FsError) -> Self {
        use fsbrowse::FsError as F;
        match e {
            F::Invalid(m) => Self::invalid(m),
            F::NotFound(m) => Self::notfound(m),
            F::Exists(m) => Self::conflict(m),
            F::Other(m) => Self::internal(m),
        }
    }
}

/// gh 相关错误：没装、没登录是调用方可以处理的状态
fn gh_error(error: String) -> ApiErr {
    if error.contains("还没安装") || error.contains("还没登录") {
        ApiErr::conflict(error)
    } else if error.contains("正在启动登录") {
        ApiErr::busy(error)
    } else {
        ApiErr::internal(error)
    }
}

// ───────────── 状态 ─────────────

#[derive(Serialize, Debug)]
pub struct Status {
    os: &'static str,
    host: String,
    daemon: bool,
    #[serde(rename = "remoteEnabled")]
    remote_enabled: bool,
    mode: Mode,
    source: SourceConfig,
    tailnet: bool,
    node: Option<String>,
    npm: bool,
    claude: bool,
    git: Option<String>,
    installed: Option<String>,
    running: bool,
    busy: bool,
    log_file: String,
    package: &'static str,
    job: Option<local::Job>,
    #[serde(rename = "sourceInfo")]
    source_info: Option<source::SourceInfo>,
}

fn host_name() -> String {
    static NAME: OnceLock<String> = OnceLock::new();
    NAME.get_or_init(|| {
        std::env::var("COMPUTERNAME")
            .ok()
            .filter(|n| cfg!(windows) && !n.is_empty())
            .or_else(|| local::run("hostname", &[]))
            .map(|n| n.trim().to_string())
            .unwrap_or_default()
    })
    .clone()
}

struct CachedInfo {
    path: String,
    repo: String,
    at: Instant,
    info: source::SourceInfo,
}

/// inspect 要跑好几次 git，页面轮询状态时缓存一小会儿
const SOURCE_INFO_TTL: Duration = Duration::from_secs(10);
static SOURCE_CACHE: Mutex<Option<CachedInfo>> = Mutex::new(None);
/// 每次失效加一：检查期间状态变了，旧结果就不写进缓存
static SOURCE_GENERATION: AtomicU64 = AtomicU64::new(0);

fn source_cache() -> MutexGuard<'static, Option<CachedInfo>> {
    SOURCE_CACHE.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn invalidate_source_info() {
    SOURCE_GENERATION.fetch_add(1, Ordering::SeqCst);
    *source_cache() = None;
}

fn cached_source_info(src: &SourceConfig) -> source::SourceInfo {
    if let Some(c) = source_cache().as_ref() {
        if c.path == src.path && c.repo == src.repo && c.at.elapsed() < SOURCE_INFO_TTL {
            return c.info.clone();
        }
    }
    let generation = SOURCE_GENERATION.load(Ordering::SeqCst);
    let info = source::inspect(&src.path, &src.repo);
    let mut cache = source_cache();
    if SOURCE_GENERATION.load(Ordering::SeqCst) == generation {
        *cache = Some(CachedInfo { path: src.path.clone(), repo: src.repo.clone(), at: Instant::now(), info: info.clone() });
    }
    info
}

fn inspect_target(path: &str) -> source::SourceInfo {
    let src = config::load().source;
    let mut info = source::inspect(path, &src.repo);
    info.built = info.built_for(&src.branch);
    info
}

pub fn status(daemon: bool) -> Status {
    let cfg = config::load();
    // 先读任务状态再查其它：看到任务结束时，后面查到的一定是结束后的状态
    let job = local::current_job();
    let busy = local::busy();
    let (node, root, claude, git) = std::thread::scope(|s| {
        let node = s.spawn(|| local::run("node", &["--version"]));
        let root = s.spawn(local::npm_root);
        let claude = s.spawn(local::has_claude);
        let git = s.spawn(source::git_version);
        (
            node.join().ok().flatten(),
            root.join().ok().flatten(),
            claude.join().unwrap_or(false),
            git.join().ok().flatten(),
        )
    });
    let source_info = (cfg.mode == Mode::Source).then(|| {
        // 缓存按目录和仓库复用，目标分支每次按当前配置判断。
        let mut info = cached_source_info(&cfg.source);
        info.built = info.built_for(&cfg.source.branch);
        info
    });
    let installed = match cfg.mode {
        Mode::Package => root.as_deref().and_then(local::installed_version),
        Mode::Source => source_info
            .as_ref()
            .filter(|i| i.is_repo && i.built)
            .map(|i| local::source_label(i.commit.as_deref())),
    };
    Status {
        os: if cfg!(windows) {
            "windows"
        } else if cfg!(target_os = "macos") {
            "macos"
        } else {
            "linux"
        },
        host: host_name(),
        daemon,
        remote_enabled: cfg.remote,
        mode: cfg.mode,
        tailnet: cfg.tailnet.unwrap_or(false),
        source: cfg.source,
        node,
        npm: root.is_some(),
        claude,
        git,
        installed,
        running: local::running(),
        busy,
        log_file: local::log_file().display().to_string(),
        package: local::PACKAGE_URL,
        job,
        source_info,
    }
}

// ───────────── 路由 ─────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    Status,
    SetConfig,
    Start,
    Stop,
    Install,
    BuildStaged,
    RestartStaged,
    Check,
    Log { from: usize },
    FsList { path: String },
    FsMkdir,
    Inspect,
    SetOrigin,
    GhStatus,
    GhLogin,
    GhLoginInfo,
    GhLogout,
    GhRepos,
    GhBranches { repo: String },
    Components,
    ComponentCheck(String),
    ComponentUpdate(String),
    ComponentAuto(String),
    ComponentService(String),
    ComponentLog { id: String, from: usize },
    DaemonExit,
    /// 本机 tailscaled 的节点管理（工具箱「Tailscale」经 tailnet 调用）
    TailnetStatus,
    TailnetRename,
    TailnetRestart,
    TailnetRelay,
    TailnetBypassTun,
    TailnetUpgrade,
    TailnetVersion,
    /// Tailscale 控制器状态、启停与登录（由守护进程或本机持有）
    TailnetCtlStatus,
    TailnetStart,
    TailnetStop,
    TailnetLogin,
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16);
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => match (hex(b[i + 1]), hex(b[i + 2])) {
                (Some(h), Some(l)) => {
                    out.push((h * 16 + l) as u8);
                    i += 2;
                }
                _ => out.push(b'%'),
            },
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(query: &str, name: &str) -> Option<String> {
    query
        .split('&')
        .map(|pair| pair.split_once('=').unwrap_or((pair, "")))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| percent_decode(v))
}

/// path 带不带 /manage/v1 前缀都可以
pub fn parse_route(method: &str, path: &str) -> Result<Route, ApiErr> {
    let path = path.strip_prefix(PREFIX).filter(|p| p.starts_with('/')).unwrap_or(path);
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let from = || query_param(query, "from").and_then(|v| v.parse().ok()).unwrap_or(0);
    let param = |name: &str| query_param(query, name).unwrap_or_default();
    let segments: Vec<&str> = path.strip_prefix('/').unwrap_or(path).split('/').collect();
    let options: Vec<(&str, Route)> = match segments.as_slice() {
        ["status"] => vec![("GET", Route::Status)],
        ["config"] => vec![("PUT", Route::SetConfig)],
        ["start"] => vec![("POST", Route::Start)],
        ["stop"] => vec![("POST", Route::Stop)],
        ["install"] => vec![("POST", Route::Install)],
        ["build-staged"] => vec![("POST", Route::BuildStaged)],
        ["restart-staged"] => vec![("POST", Route::RestartStaged)],
        ["check"] => vec![("POST", Route::Check)],
        ["log"] => vec![("GET", Route::Log { from: from() })],
        ["fs", "list"] => vec![("GET", Route::FsList { path: param("path") })],
        ["fs", "mkdir"] => vec![("POST", Route::FsMkdir)],
        ["source", "inspect"] => vec![("POST", Route::Inspect)],
        ["source", "origin"] => vec![("POST", Route::SetOrigin)],
        ["gh", "status"] => vec![("GET", Route::GhStatus)],
        ["gh", "login"] => vec![("POST", Route::GhLogin), ("GET", Route::GhLoginInfo)],
        ["gh", "logout"] => vec![("POST", Route::GhLogout)],
        ["gh", "repos"] => vec![("GET", Route::GhRepos)],
        ["gh", "branches"] => vec![("GET", Route::GhBranches { repo: param("repo") })],
        ["components"] => vec![("GET", Route::Components)],
        ["components", id, "check"] => vec![("POST", Route::ComponentCheck(id.to_string()))],
        ["components", id, "update"] => vec![("POST", Route::ComponentUpdate(id.to_string()))],
        ["components", id, "auto"] => vec![("POST", Route::ComponentAuto(id.to_string()))],
        ["components", id, "service"] => vec![("POST", Route::ComponentService(id.to_string()))],
        ["components", id, "log"] => vec![("GET", Route::ComponentLog { id: id.to_string(), from: from() })],
        ["daemon", "exit"] => vec![("POST", Route::DaemonExit)],
        ["tailnet", "status"] => vec![("GET", Route::TailnetStatus)],
        ["tailnet", "rename"] => vec![("POST", Route::TailnetRename)],
        ["tailnet", "restart"] => vec![("POST", Route::TailnetRestart)],
        ["tailnet", "relay"] => vec![("POST", Route::TailnetRelay)],
        ["tailnet", "bypass-tun"] => vec![("POST", Route::TailnetBypassTun)],
        ["tailnet", "upgrade"] => vec![("POST", Route::TailnetUpgrade)],
        ["tailnet", "version"] => vec![("GET", Route::TailnetVersion)],
        ["tailnet", "controller", "status"] => vec![("GET", Route::TailnetCtlStatus)],
        ["tailnet", "start"] => vec![("POST", Route::TailnetStart)],
        ["tailnet", "stop"] => vec![("POST", Route::TailnetStop)],
        ["tailnet", "login"] => vec![("POST", Route::TailnetLogin)],
        _ => return Err(ApiErr::notfound("没有这个接口")),
    };
    options
        .into_iter()
        .find(|(m, _)| m.eq_ignore_ascii_case(method))
        .map(|(_, r)| r)
        .ok_or_else(|| ApiErr::new(405, Some("invalid"), "这个接口不支持该请求方法"))
}

// ───────────── 请求体 ─────────────

fn required_str(body: &Value, key: &str) -> Result<String, ApiErr> {
    body.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| ApiErr::invalid(format!("缺少 {key}")))
}

fn absolute_path(body: &Value) -> Result<String, ApiErr> {
    let path = required_str(body, "path")?;
    if Path::new(&path).is_absolute() {
        Ok(path)
    } else {
        Err(ApiErr::invalid("需要完整路径"))
    }
}

/// 可省略的字段：没给或是 null 返回 None，类型不对报错
fn optional<'a, T>(o: &'a Value, key: &str, read: impl FnOnce(&'a Value) -> Option<T>) -> Result<Option<T>, ApiErr> {
    match o.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => read(v).map(Some).ok_or_else(|| ApiErr::invalid(format!("{key} 的类型不对"))),
    }
}

#[derive(Default, Debug, PartialEq, Eq)]
struct ConfigPatch {
    mode: Option<Mode>,
    /// source 下的三项：空字符串表示恢复默认
    path: Option<String>,
    repo: Option<String>,
    branch: Option<String>,
    tailnet: Option<bool>,
    remote: Option<bool>,
}

fn parse_patch(body: &Value) -> Result<ConfigPatch, ApiErr> {
    if !body.is_object() {
        return Err(ApiErr::invalid("请求内容应该是一个 JSON 对象"));
    }
    let mode = match optional(body, "mode", Value::as_str)? {
        None => None,
        Some("package") => Some(Mode::Package),
        Some("source") => Some(Mode::Source),
        Some(_) => return Err(ApiErr::invalid("mode 只能是 package 或 source")),
    };
    let mut patch = ConfigPatch {
        mode,
        tailnet: optional(body, "tailnet", Value::as_bool)?,
        remote: optional(body, "remote", Value::as_bool)?,
        ..Default::default()
    };
    if let Some(src) = optional(body, "source", |v| v.is_object().then_some(v))? {
        let text = |key: &str| -> Result<Option<String>, ApiErr> {
            Ok(optional(src, key, Value::as_str)?.map(|s| s.trim().to_string()))
        };
        patch.path = text("path")?;
        patch.repo = text("repo")?;
        patch.branch = text("branch")?;
        if patch.path.as_deref().is_some_and(|p| !p.is_empty() && !Path::new(p).is_absolute()) {
            return Err(ApiErr::invalid("源码目录需要完整路径"));
        }
        if let Some(repo) = patch.repo.as_deref().filter(|r| !r.is_empty()) {
            source::validate_repo(repo).map_err(ApiErr::invalid)?;
        }
        if let Some(branch) = patch.branch.as_deref().filter(|b| !b.is_empty()) {
            source::validate_branch(branch).map_err(ApiErr::invalid)?;
        }
    }
    Ok(patch)
}

fn apply_patch(o: &mut Map<String, Value>, p: &ConfigPatch) {
    if let Some(mode) = p.mode {
        o.insert("mode".into(), json!(mode));
    }
    if let Some(v) = p.tailnet {
        o.insert("tailnet".into(), v.into());
    }
    if let Some(v) = p.remote {
        o.insert("remote".into(), v.into());
    }
    let fields = [("path", &p.path), ("repo", &p.repo), ("branch", &p.branch)];
    if fields.iter().all(|(_, v)| v.is_none()) {
        return;
    }
    let src = o.entry("source").or_insert_with(|| json!({}));
    if !src.is_object() {
        *src = json!({});
    }
    let Some(src) = src.as_object_mut() else { return };
    for (key, value) in fields {
        match value.as_deref() {
            None => {}
            Some("") => {
                src.remove(key);
            }
            Some(v) => {
                src.insert(key.into(), v.into());
            }
        }
    }
}

fn set_config(body: &Value, daemon: bool) -> Result<(), ApiErr> {
    let patch = parse_patch(body)?;
    // 开机自启写不进去就整个不保存，免得开关显示已打开、重启后却连不上
    if patch.remote == Some(true) {
        daemon::set_autostart(true).map_err(ApiErr::internal)?;
    }
    config::update(|o| apply_patch(o, &patch)).map_err(ApiErr::internal)?;
    invalidate_source_info();
    match patch.remote {
        Some(true) if !daemon => {
            daemon::stop_loopback();
            daemon::ensure_running().map_err(ApiErr::internal)?;
        }
        Some(false) => {
            daemon::set_autostart(false).map_err(ApiErr::internal)?;
            if daemon {
                // 回应发完、手头的任务做完后退出
                daemon::request_exit(Exit::Graceful);
            } else {
                daemon::notify_remote_disabled();
                daemon::start_loopback_async();
            }
        }
        _ => {}
    }
    Ok(())
}

// ───────────── 分发 ─────────────

#[derive(Clone, Copy, Debug)]
pub struct Ctx {
    /// 请求由守护进程收到
    pub daemon: bool,
    /// 请求来自本机
    pub loopback: bool,
}

fn to_value(v: impl Serialize) -> Result<Value, ApiErr> {
    serde_json::to_value(v).map_err(|e| ApiErr::internal(e.to_string()))
}

pub async fn dispatch(method: &str, path: &str, body: Option<Value>, ctx: Ctx) -> Result<Value, ApiErr> {
    let route = parse_route(method, path)?;
    let body = body.unwrap_or(Value::Null);
    let result = match route {
        Route::Components => local::components_status().await,
        Route::ComponentCheck(id) => local::component_check(id).await,
        Route::ComponentUpdate(id) => local::component_update(id).await,
        Route::ComponentAuto(id) => {
            let enabled = body.get("auto").and_then(Value::as_bool).ok_or_else(|| ApiErr::invalid("缺少 auto（true 或 false）"))?;
            local::component_auto(id, enabled).await
        }
        Route::ComponentService(id) => {
            let action: ServiceAction = serde_json::from_value(body.get("action").cloned().unwrap_or(Value::Null))
                .map_err(|_| ApiErr::invalid("action 只能是 start、stop 或 restart"))?;
            local::component_service(id, action, optional(&body, "force", Value::as_bool)?).await
        }
        Route::ComponentLog { id, from } => local::component_log(id, from).await,
        // 其余路由会跑子进程、读写文件、联网，放到阻塞线程里
        route => {
            return tauri::async_runtime::spawn_blocking(move || handle(route, &body, ctx))
                .await
                .map_err(|e| ApiErr::internal(e.to_string()))?
        }
    };
    result.map_err(ApiErr::from)
}

fn handle(route: Route, body: &Value, ctx: Ctx) -> Result<Value, ApiErr> {
    let _origin = crate::logs::set_origin(crate::logs::origin_label(ctx.daemon, ctx.loopback));
    match route {
        Route::Status => to_value(status(ctx.daemon)),
        Route::SetConfig => {
            set_config(body, ctx.daemon)?;
            to_value(status(ctx.daemon))
        }
        Route::Start => {
            local::request_start(optional(body, "tailnet", Value::as_bool)?)?;
            to_value(status(ctx.daemon))
        }
        Route::Stop => {
            local::request_stop()?;
            to_value(status(ctx.daemon))
        }
        Route::Install => {
            local::request_install(ctx.daemon)?;
            Ok(json!({ "started": true }))
        }
        Route::BuildStaged => {
            local::request_build_staged()?;
            Ok(json!({ "started": true }))
        }
        Route::RestartStaged => {
            local::request_restart_staged(ctx.daemon)?;
            Ok(json!({ "started": true }))
        }
        Route::Check => to_value(local::check_update(&config::load())),
        Route::Log { from } => {
            // 先读任务状态：看到「结束」时日志一定已经写全
            let job = local::current_job();
            let (lines, next) = local::log_since(from);
            Ok(json!({ "lines": lines, "next": next, "job": job }))
        }
        Route::FsList { path } => to_value(fsbrowse::list(&path)?),
        Route::FsMkdir => Ok(json!({ "path": fsbrowse::mkdir(&required_str(body, "path")?)? })),
        Route::Inspect => to_value(inspect_target(&absolute_path(body)?)),
        Route::SetOrigin => {
            let path = absolute_path(body)?;
            let repo = required_str(body, "repo")?;
            source::validate_repo(&repo).map_err(ApiErr::invalid)?;
            let _guard = local::take_busy().map_err(ApiErr::busy)?;
            source::set_origin(&path, &repo).map_err(ApiErr::conflict)?;
            invalidate_source_info();
            to_value(inspect_target(&path))
        }
        Route::GhStatus => to_value(gh::status()),
        Route::GhLogin => to_value(gh::login_start().map_err(gh_error)?),
        Route::GhLoginInfo => to_value(gh::login_info()),
        Route::GhLogout => to_value(gh::logout().map_err(gh_error)?),
        Route::GhRepos => Ok(json!({ "repos": gh::repos().map_err(gh_error)? })),
        Route::GhBranches { repo } => {
            if !gh::valid_repo_name(&repo) {
                return Err(ApiErr::invalid("repo 要写成 owner/name"));
            }
            to_value(gh::branches(&repo).map_err(gh_error)?)
        }
        Route::DaemonExit => {
            exit_daemon(ctx)?;
            Ok(json!({ "ok": true }))
        }
        Route::TailnetStatus => to_value(system::node_status()),
        Route::TailnetRename => {
            system::node_rename(&required_str(body, "name")?).map_err(ApiErr::invalid)?;
            to_value(system::node_status())
        }
        Route::TailnetRestart => {
            system::node_restart().map_err(ApiErr::conflict)?;
            Ok(json!({ "started": true }))
        }
        Route::TailnetRelay => {
            let enabled = body.get("enabled").and_then(Value::as_bool).ok_or_else(|| ApiErr::invalid("缺少 enabled（true 或 false）"))?;
            let port = system::node_relay(enabled).map_err(ApiErr::conflict)?;
            Ok(json!({ "relayPort": port }))
        }
        Route::TailnetBypassTun => {
            let enabled = body
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or_else(|| ApiErr::invalid("缺少 enabled（true 或 false）"))?;
            let enabled = system::node_bypass_tun(enabled).map_err(ApiErr::conflict)?;
            Ok(json!({ "bypassTun": enabled }))
        }
        Route::TailnetUpgrade => {
            if !ctx.loopback {
                return Err(ApiErr::new(403, None, "只允许在本机升级 Tailscale"));
            }
            let resp = system::upgrade_remote().map_err(|e| {
                if e.contains("正在进行") {
                    ApiErr::busy(e)
                } else {
                    ApiErr::conflict(e)
                }
            })?;
            to_value(resp)
        }
        Route::TailnetVersion => to_value(system::version_info(ctx.loopback)),
        Route::TailnetCtlStatus => to_value(controller::current_snapshot()),
        Route::TailnetStart => to_value(controller::start_managed(ctx.loopback).map_err(ApiErr::conflict)?),
        Route::TailnetStop => to_value(controller::stop_managed().map_err(ApiErr::conflict)?),
        Route::TailnetLogin => to_value(controller::login().map_err(ApiErr::conflict)?),
        Route::Components
        | Route::ComponentCheck(_)
        | Route::ComponentUpdate(_)
        | Route::ComponentAuto(_)
        | Route::ComponentService(_)
        | Route::ComponentLog { .. } => Err(ApiErr::internal("组件接口应当在上一层处理")),
    }
}

fn exit_daemon(ctx: Ctx) -> Result<(), ApiErr> {
    if !ctx.daemon {
        if daemon::loopback_running() {
            if !ctx.loopback {
                return Err(ApiErr::new(403, None, "只允许在本机让远程管理退出"));
            }
            if local::busy_here() || local::offline_jobs_running() {
                return Err(ApiErr::busy("本机服务正在安装或编译，完成后再试"));
            }
            daemon::stop_loopback();
            return Ok(());
        }
        return daemon::ask_exit();
    }
    if !ctx.loopback {
        return Err(ApiErr::new(403, None, "只允许在本机让远程管理退出"));
    }
    if local::busy_here() || local::offline_jobs_running() {
        return Err(ApiErr::busy("远程管理正在安装或编译，完成后再试"));
    }
    daemon::request_exit(Exit::Now);
    Ok(())
}

// ───────────── Tauri 命令（仅桌面） ─────────────

#[tauri::command]
pub async fn manage(method: String, path: String, body: Option<Value>) -> Result<Value, ApiErr> {
    dispatch(&method, &path, body, Ctx { daemon: false, loopback: true }).await
}

/// 本机的系统「选择文件夹」对话框；取消返回 null
#[tauri::command]
pub async fn pick_folder(window: tauri::WebviewWindow, title: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .set_title(title)
            .set_parent(&window)
            .blocking_pick_folder()
            .and_then(|p| p.into_path().ok())
            .map(|p| p.display().to_string())
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_contract_route_parses() {
        let cases = [
            ("GET", "/status", Route::Status),
            ("PUT", "/config", Route::SetConfig),
            ("POST", "/start", Route::Start),
            ("POST", "/stop", Route::Stop),
            ("POST", "/install", Route::Install),
            ("POST", "/build-staged", Route::BuildStaged),
            ("POST", "/restart-staged", Route::RestartStaged),
            ("POST", "/check", Route::Check),
            ("GET", "/log?from=12", Route::Log { from: 12 }),
            ("GET", "/log", Route::Log { from: 0 }),
            ("GET", "/fs/list", Route::FsList { path: String::new() }),
            ("GET", "/fs/list?path=", Route::FsList { path: String::new() }),
            ("GET", "/fs/list?path=D%3A%5Ccode%5C%E6%BA%90%E7%A0%81%20a%2Bb", Route::FsList { path: "D:\\code\\源码 a+b".into() }),
            ("POST", "/fs/mkdir", Route::FsMkdir),
            ("POST", "/source/inspect", Route::Inspect),
            ("POST", "/source/origin", Route::SetOrigin),
            ("GET", "/gh/status", Route::GhStatus),
            ("POST", "/gh/login", Route::GhLogin),
            ("GET", "/gh/login", Route::GhLoginInfo),
            ("POST", "/gh/logout", Route::GhLogout),
            ("GET", "/gh/repos", Route::GhRepos),
            ("GET", "/gh/branches?repo=o%2Fn", Route::GhBranches { repo: "o/n".into() }),
            ("GET", "/components", Route::Components),
            ("POST", "/components/gh/check", Route::ComponentCheck("gh".into())),
            ("POST", "/components/gh/update", Route::ComponentUpdate("gh".into())),
            ("POST", "/components/gh/auto", Route::ComponentAuto("gh".into())),
            ("POST", "/components/kiro/service", Route::ComponentService("kiro".into())),
            ("GET", "/components/gh/log?from=3", Route::ComponentLog { id: "gh".into(), from: 3 }),
            ("POST", "/daemon/exit", Route::DaemonExit),
            ("GET", "/tailnet/status", Route::TailnetStatus),
            ("POST", "/tailnet/rename", Route::TailnetRename),
            ("POST", "/tailnet/restart", Route::TailnetRestart),
            ("POST", "/tailnet/relay", Route::TailnetRelay),
            ("POST", "/tailnet/bypass-tun", Route::TailnetBypassTun),
            ("POST", "/tailnet/upgrade", Route::TailnetUpgrade),
            ("GET", "/tailnet/version", Route::TailnetVersion),
            ("GET", "/tailnet/controller/status", Route::TailnetCtlStatus),
            ("POST", "/tailnet/start", Route::TailnetStart),
            ("POST", "/tailnet/stop", Route::TailnetStop),
            ("POST", "/tailnet/login", Route::TailnetLogin),
        ];
        for (method, path, want) in cases {
            assert_eq!(parse_route(method, path), Ok(want.clone()), "{method} {path}");
            assert_eq!(parse_route(method, &format!("{PREFIX}{path}")), Ok(want), "带前缀 {method} {path}");
        }
    }

    #[test]
    fn unknown_paths_and_wrong_methods_are_rejected() {
        for path in ["/", "", "/nope", "/status/", "/components/a/b/c", "/manage/v1", "/manage/v1status", "/manage/v2/status"] {
            assert_eq!(parse_route("GET", path).unwrap_err().status, 404, "{path}");
        }
        assert_eq!(parse_route("POST", "/status").unwrap_err().status, 405);
        assert_eq!(parse_route("GET", "/daemon/exit").unwrap_err().status, 405);
        assert_eq!(parse_route("DELETE", "/config").unwrap_err().status, 405);
        assert_eq!(parse_route("GET", "/tailnet/upgrade").unwrap_err().status, 405);
        assert_eq!(parse_route("POST", "/tailnet/version").unwrap_err().status, 405);
        assert_eq!(parse_route("POST", "/tailnet/controller/status").unwrap_err().status, 405);
        assert_eq!(parse_route("GET", "/tailnet/start").unwrap_err().status, 405);
        assert_eq!(parse_route("GET", "/tailnet/stop").unwrap_err().status, 405);
        assert_eq!(parse_route("GET", "/tailnet/login").unwrap_err().status, 405);
        assert_eq!(parse_route("GET", "/tailnet/bypass-tun").unwrap_err().status, 405);
    }

    #[test]
    fn broken_percent_escapes_do_not_panic() {
        assert_eq!(percent_decode("a%"), "a%");
        assert_eq!(percent_decode("a%2"), "a%2");
        assert_eq!(percent_decode("%zz%41"), "%zzA");
        assert_eq!(percent_decode("%中"), "%中");
    }

    #[test]
    fn config_patch_is_validated() {
        let bad = [
            json!(null),
            json!([]),
            json!({ "mode": "git" }),
            json!({ "mode": 1 }),
            json!({ "tailnet": "yes" }),
            json!({ "source": "x" }),
            json!({ "source": { "path": "relative/dir" } }),
            json!({ "source": { "repo": "--upload-pack=calc" } }),
            json!({ "source": { "repo": "ext::sh -c calc" } }),
            json!({ "source": { "branch": "a..b" } }),
        ];
        for body in bad {
            let e = parse_patch(&body).expect_err(&body.to_string());
            assert_eq!((e.status, e.kind), (400, Some("invalid")), "{body}");
        }
        assert_eq!(parse_patch(&json!({ "mode": null })).unwrap(), ConfigPatch::default());
    }

    #[test]
    fn config_patch_updates_only_given_fields_and_empty_restores_default() {
        let mut o = json!({ "tailnet": true, "future": 1, "source": { "path": "x", "repo": "r", "extra": 2 } })
            .as_object()
            .unwrap()
            .clone();
        let patch = parse_patch(&json!({ "mode": "source", "source": { "repo": "", "branch": " dev " } })).unwrap();
        apply_patch(&mut o, &patch);
        assert_eq!(
            Value::Object(o),
            json!({ "tailnet": true, "future": 1, "mode": "source", "source": { "path": "x", "extra": 2, "branch": "dev" } })
        );
        let mut o = Map::new();
        apply_patch(&mut o, &parse_patch(&json!({ "tailnet": false })).unwrap());
        assert_eq!(Value::Object(o), json!({ "tailnet": false }), "没给 source 时不凭空添加");
    }

    #[test]
    fn errors_serialize_as_the_contract_says() {
        let e = ApiErr::busy("忙");
        assert_eq!(serde_json::to_value(&e).unwrap(), json!({ "status": 409, "error": "忙", "kind": "busy" }));
        assert_eq!(e.body(), json!({ "error": "忙", "kind": "busy" }));
        assert_eq!(ApiErr::internal("x").body(), json!({ "error": "x" }));
        let c: ApiErr = LocalApiError::Conflict { error: "有会话".into(), running: Some(2) }.into();
        assert_eq!(c.body(), json!({ "error": "有会话", "kind": "conflict", "running": 2 }));
        let u: ApiErr = LocalApiError::Unsupported { error: "旧版".into() }.into();
        assert_eq!((u.status, u.kind), (501, Some("unsupported")));
        assert_eq!(gh_error("还没登录 GitHub".into()).kind, Some("conflict"));
    }

    #[test]
    fn status_uses_contract_field_names() {
        let s = Status {
            os: "windows",
            host: "pc".into(),
            daemon: true,
            remote_enabled: true,
            mode: Mode::Source,
            source: SourceConfig { path: "p".into(), repo: "r".into(), branch: "b".into() },
            tailnet: false,
            node: None,
            npm: false,
            claude: false,
            git: None,
            installed: None,
            running: false,
            busy: false,
            log_file: "l".into(),
            package: "pkg",
            job: Some(local::Job {
                kind: "build",
                state: "running",
                error: None,
                step: None,
                started_at: 1000,
                finished_at: None,
            }),
            source_info: None,
        };
        let v = serde_json::to_value(&s).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        let mut want = vec![
            "os", "host", "daemon", "remoteEnabled", "mode", "source", "tailnet", "node", "npm", "claude", "git",
            "installed", "running", "busy", "log_file", "package", "job", "sourceInfo",
        ];
        want.sort_unstable();
        assert_eq!(keys, want);
        assert_eq!(v["mode"], "source");
        assert_eq!(v["job"], json!({ "kind": "build", "state": "running", "error": null, "startedAt": 1000 }));
    }

    #[test]
    fn dispatch_serves_read_only_routes_and_guards_daemon_exit() {
        let remote = Ctx { daemon: true, loopback: false };
        tauri::async_runtime::block_on(async {
            let l = dispatch("GET", "/fs/list", None, remote).await.unwrap();
            assert!(l["roots"].as_array().is_some_and(|r| !r.is_empty()) && l["path"].is_null());
            let e = dispatch("POST", "/tailnet/upgrade", None, remote).await.unwrap_err();
            assert_eq!(e.status, 403);
            let e = dispatch("POST", "/daemon/exit", None, remote).await.unwrap_err();
            assert_eq!(e.status, 403);
            let e = dispatch("POST", "/source/inspect", Some(json!({ "path": "rel" })), remote).await.unwrap_err();
            assert_eq!(e.kind, Some("invalid"));
            let e = dispatch("GET", "/gh/branches?repo=..%2F..", None, remote).await.unwrap_err();
            assert_eq!(e.kind, Some("invalid"));
        });
    }
}
