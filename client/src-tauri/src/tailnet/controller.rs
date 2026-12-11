// Tailscale 控制器（P1/P2）：状态机、10 秒登录链接规则、单一所有者判定、启停与登录操作。
// 纯状态迁移逻辑（next_state / next_state_for_daemon / resolve_owner）与 IO 操作（tick / start / stop / login）分离，便于跨平台单测。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::system::{self, Layout};
use super::{map_backend_state, TailnetManager, MANAGER};

/// 非 Running 状态持续达到此时长后自动触发 `tailscale login` 获取登录链接。
pub const LOGIN_AFTER: Duration = Duration::from_secs(10);

/// 控制器状态。
#[derive(Debug, Clone, PartialEq)]
pub enum CtlState {
    Stopped,
    Starting { since: Instant },
    Running,
    NeedsLogin { auth_url: Option<String> },
    Error(String),
}

/// 单一所有者判定结果：守护进程 7879 在线时由守护进程持有控制器，否则由 GUI 本地持有。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owner {
    Daemon,
    Local,
}

/// 纯函数：单一所有者判定。守护进程 7879 在线 → `Owner::Daemon`；不在线 → `Owner::Local`。
pub fn resolve_owner(daemon_online: bool) -> Owner {
    if daemon_online {
        Owner::Daemon
    } else {
        Owner::Local
    }
}

/// 控制器对外序列化快照（`/manage/v1/tailnet/controller/status` 等路由返回）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CtlSnapshot {
    pub state: String,
    #[serde(rename = "connectingSecs")]
    pub connecting_secs: Option<u64>,
    #[serde(rename = "authUrl")]
    pub auth_url: Option<String>,
    pub error: Option<String>,
}

impl CtlState {
    pub fn snapshot(&self, now: Instant) -> CtlSnapshot {
        match self {
            CtlState::Stopped => CtlSnapshot {
                state: "stopped".to_string(),
                connecting_secs: None,
                auth_url: None,
                error: None,
            },
            CtlState::Starting { since } => CtlSnapshot {
                state: "starting".to_string(),
                connecting_secs: Some(now.saturating_duration_since(*since).as_secs()),
                auth_url: None,
                error: None,
            },
            CtlState::Running => CtlSnapshot {
                state: "running".to_string(),
                connecting_secs: None,
                auth_url: None,
                error: None,
            },
            CtlState::NeedsLogin { auth_url } => CtlSnapshot {
                state: "needs_login".to_string(),
                connecting_secs: None,
                auth_url: auth_url.clone(),
                error: None,
            },
            CtlState::Error(err) => CtlSnapshot {
                state: "error".to_string(),
                connecting_secs: None,
                auth_url: None,
                error: Some(err.clone()),
            },
        }
    }
}

/// 纯函数：根据上一状态、当前 BackendState、可选 auth_url、当前时间及阈值计算下一状态。
///
/// 规则：
/// - `backend` 经 `map_backend_state` 映射为 `"connected"`（即 `"Running"`）→ `Running`（取消计时）。
/// - 其余非 Running 状态（含 `"Stopped"` / `"NoState"` / `"Starting"` / `"NeedsLogin"` / `"NeedsMachineAuth"` 等）：
///   - 若 `prev` 已是 `NeedsLogin`，保持 `NeedsLogin`（有新的非空 `auth_url` 则更新，否则保留已有链接）。
///   - 若 `prev` 是 `Starting { since }`：
///     - `now - since >= login_after` → `NeedsLogin { auth_url }`（恰好达到阈值视为到点）。
///     - 否则保持 `Starting { since }`。
///   - 其余情况（`Stopped` / `Running` / `Error`）→ 以 `now` 开始计时，进入 `Starting { since: now }`。
pub fn next_state(
    prev: &CtlState,
    backend: &str,
    auth_url: Option<&str>,
    now: Instant,
    login_after: Duration,
) -> CtlState {
    if map_backend_state(backend) == "connected" {
        return CtlState::Running;
    }

    let cleaned_url = auth_url
        .map(str::trim)
        .filter(|u| !u.is_empty())
        .map(str::to_string);

    match prev {
        CtlState::NeedsLogin { auth_url: prev_url } => CtlState::NeedsLogin {
            auth_url: cleaned_url.or_else(|| prev_url.clone()),
        },
        CtlState::Starting { since } => {
            if now.saturating_duration_since(*since) >= login_after {
                CtlState::NeedsLogin {
                    auth_url: cleaned_url,
                }
            } else {
                CtlState::Starting { since: *since }
            }
        }
        CtlState::Stopped | CtlState::Running | CtlState::Error(_) => {
            CtlState::Starting { since: now }
        }
    }
}

/// 纯函数：把 `daemon_status` 是否在线纳入状态迁移。
/// - `daemon` 为 `None`（tailscaled 未运行 / 服务已停）→ 直接返回 `Stopped`，不开始计时、不进入 `NeedsLogin`。
/// - `daemon` 为 `Some((backend, auth_url))` → 交由 `next_state` 推进。
pub fn next_state_for_daemon(
    prev: &CtlState,
    daemon: Option<(&str, Option<&str>)>,
    now: Instant,
    login_after: Duration,
) -> CtlState {
    let Some((backend, auth_url)) = daemon else {
        return CtlState::Stopped;
    };
    next_state(prev, backend, auth_url, now, login_after)
}

/// 执行一次控制器轮询：
/// 读取 `daemon_status` → 若为 `None` 直接返回 `Stopped`（不计时、不调 `start_login`）→
/// 否则经 `next_state_for_daemon` 推进状态 → 若结果为 `NeedsLogin` 且无 `auth_url`，
/// 则调用 `system::start_login` 获取登录链接并写回。
/// 注意：`start_login` 可能阻塞，但本函数自身不执行 sleep。
pub fn tick(l: &Layout, prev: &CtlState) -> CtlState {
    let status = system::daemon_status(l);
    let daemon = status
        .as_ref()
        .map(|s| (s.backend_state.as_str(), s.auth_url.as_deref()));

    let next = next_state_for_daemon(prev, daemon, Instant::now(), LOGIN_AFTER);

    if matches!(next, CtlState::NeedsLogin { auth_url: None }) {
        match system::start_login(l) {
            Ok(Some(url)) => CtlState::NeedsLogin {
                auth_url: Some(url),
            },
            Ok(None) => CtlState::Running,
            Err(err) => CtlState::Error(err),
        }
    } else {
        next
    }
}

// ───────────── 进程内共享控制器状态（守护进程或本地 GUI 持有） ─────────────

static STATE: Mutex<CtlState> = Mutex::new(CtlState::Stopped);
/// 每次显式操作（start / stop / login）递增，避免后台慢 tick 用过期结果覆盖新状态。
static EPOCH: AtomicU64 = AtomicU64::new(0);
/// 正在执行启动流程期间暂停后台 tick 覆盖 `Starting`，避免服务刚拉起尚未就绪时被回写成 `Stopped`。
static START_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct StartInFlightGuard;
impl Drop for StartInFlightGuard {
    fn drop(&mut self) {
        START_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

pub fn current_state() -> CtlState {
    STATE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn current_snapshot() -> CtlSnapshot {
    current_state().snapshot(Instant::now())
}

fn set_state(next: CtlState) {
    EPOCH.fetch_add(1, Ordering::SeqCst);
    *STATE.lock().unwrap_or_else(|e| e.into_inner()) = next;
}

/// 用当前进程内共享状态执行一次 `tick` 并写回。
pub fn tick_stored(l: &Layout) -> CtlState {
    if START_IN_FLIGHT.load(Ordering::SeqCst) {
        return current_state();
    }
    let epoch = EPOCH.load(Ordering::SeqCst);
    let prev = current_state();
    let next = tick(l, &prev);
    if START_IN_FLIGHT.load(Ordering::SeqCst) {
        return current_state();
    }
    let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    if EPOCH.load(Ordering::SeqCst) == epoch {
        *guard = next.clone();
        next
    } else {
        guard.clone()
    }
}

/// 守护进程 1 秒轮询入口：不主动启动 Tailscale，只读当前服务状态并推进状态机。
pub fn tick_daemon_once() {
    let Some(l) = system::layout() else {
        return;
    };
    if system::installed_version(&l).is_none() {
        if !START_IN_FLIGHT.load(Ordering::SeqCst) {
            let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
            *guard = CtlState::Stopped;
        }
        return;
    }
    let _ = tick_stored(&l);
}

/// 发起启动 Tailscale：立刻进入 `Starting { since: now }` 开始 10 秒计时（D2），
/// 再复用 `system::ensure_running_blocking` 启动系统级服务。
pub fn start(
    mgr: Option<&Arc<TailnetManager>>,
    allow_elevate: bool,
) -> Result<CtlSnapshot, String> {
    START_IN_FLIGHT.store(true, Ordering::SeqCst);
    let _guard = StartInFlightGuard;
    set_state(CtlState::Starting {
        since: Instant::now(),
    });
    match system::ensure_running_blocking(mgr, allow_elevate) {
        Ok(()) => {
            if let Some(m) = mgr {
                m.log("Tailscale 服务已启动，正在等待连接...");
            }
            Ok(current_snapshot())
        }
        Err(e) => {
            set_state(CtlState::Error(e.clone()));
            Err(e)
        }
    }
}

/// 供 `manage.rs` 调用的启动入口（守护进程内 `MANAGER.get()` 为 `None`，GUI 内为 `Some`）。
pub fn start_managed(allow_elevate: bool) -> Result<CtlSnapshot, String> {
    start(MANAGER.get(), allow_elevate)
}

/// 触发 `tailscale login` 并把 AuthURL 写入控制器状态。
pub fn login() -> Result<CtlSnapshot, String> {
    let l = system::layout().ok_or_else(|| "当前平台不支持系统级 Tailscale".to_string())?;
    if system::installed_version(&l).is_none() {
        return Err("系统级 Tailscale 未安装".into());
    }
    match system::start_login(&l) {
        Ok(Some(url)) => {
            set_state(CtlState::NeedsLogin {
                auth_url: Some(url),
            });
            Ok(current_snapshot())
        }
        Ok(None) => {
            set_state(CtlState::Running);
            Ok(current_snapshot())
        }
        Err(e) => {
            set_state(CtlState::Error(e.clone()));
            Err(e)
        }
    }
}

/// 分类 Windows `sc.exe stop Tailscale` 的返回结果（纯函数，便于跨平台单测）。
#[cfg_attr(not(windows), allow(dead_code))]
fn classify_win_sc_stop(code: Option<i32>, stdout: &str, stderr: &str) -> Result<(), String> {
    // 0 = 成功触发停止，1062 = ERROR_SERVICE_NOT_ACTIVE（服务本就未运行）
    if matches!(code, Some(0) | Some(1062)) {
        return Ok(());
    }
    let combined = format!("{stdout}\n{stderr}");
    let detail = combined.trim();
    if detail.is_empty() {
        Err(format!("停止 Tailscale 服务失败（退出码 {:?}）", code))
    } else {
        Err(format!("停止 Tailscale 服务失败：{detail}"))
    }
}

#[cfg(windows)]
pub(super) fn stop_windows_service_unprivileged() -> Result<(), String> {
    let out = system::run_capture(
        std::process::Command::new("sc.exe").args(["stop", system::WIN_SERVICE]),
        Duration::from_secs(15),
    )
    .ok_or_else(|| "调用 sc.exe stop 超时或无法运行".to_string())?;
    classify_win_sc_stop(
        out.status.code(),
        &String::from_utf8_lossy(&out.stdout),
        &String::from_utf8_lossy(&out.stderr),
    )
}

fn stop_with(l: &Layout, mgr: Option<&Arc<TailnetManager>>) -> Result<(), String> {
    system::kill_active_login();
    if system::installed_version(l).is_none() {
        if let Some(m) = mgr {
            m.runner.stop();
        }
        set_state(CtlState::Stopped);
        return Ok(());
    }

    let res = {
        #[cfg(windows)]
        {
            stop_windows_service_unprivileged()
        }

        #[cfg(target_os = "macos")]
        {
            // TODO: 待 macOS 实机验证 launchctl 停止命令后再实现
            Err("未实现".to_string())
        }

        #[cfg(not(any(windows, target_os = "macos")))]
        {
            Err("当前平台不支持系统级 Tailscale".to_string())
        }
    };

    if res.is_ok() {
        set_state(CtlState::Stopped);
    }
    res
}

/// 停止 Tailscale：
/// - 系统级模式（`system::installed_version(l).is_some()`）：
///   - Windows 执行 `sc.exe stop Tailscale`（依赖安装时写入的 SDDL 授权，无需提权）。
///   - macOS 暂未实现，返回 `Err("未实现")`。
/// - 内置组件模式：调用 `ComponentRunner::stop`。
#[allow(dead_code)]
pub fn stop(l: &Layout, mgr: &Arc<TailnetManager>) -> Result<(), String> {
    stop_with(l, Some(mgr))
}

/// 供 `manage.rs` 调用的停止入口。
pub fn stop_managed() -> Result<CtlSnapshot, String> {
    let l = system::layout().ok_or_else(|| "当前平台不支持系统级 Tailscale".to_string())?;
    stop_with(&l, MANAGER.get())?;
    Ok(current_snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn running_cancels_timer() {
        let t0 = Instant::now();
        let prev = CtlState::Starting { since: t0 };
        let next = next_state(
            &prev,
            "Running",
            None,
            t0 + Duration::from_secs(5),
            LOGIN_AFTER,
        );
        assert_eq!(next, CtlState::Running);
    }

    #[test]
    fn boundary_9_9s_stays_starting_and_10s_enters_needs_login() {
        let t0 = Instant::now();
        let prev = CtlState::Starting { since: t0 };

        let at_9_9 = next_state(
            &prev,
            "Starting",
            None,
            t0 + Duration::from_millis(9_900),
            LOGIN_AFTER,
        );
        assert_eq!(at_9_9, CtlState::Starting { since: t0 });

        let at_10 = next_state(
            &prev,
            "Starting",
            None,
            t0 + Duration::from_secs(10),
            LOGIN_AFTER,
        );
        assert_eq!(at_10, CtlState::NeedsLogin { auth_url: None });
    }

    #[test]
    fn first_non_running_starts_timer_at_now() {
        let base = Instant::now();
        let t1 = base + Duration::from_secs(3);

        for backend in ["Stopped", "NoState", "Starting", "NeedsLogin", "NeedsMachineAuth"] {
            let next = next_state(&CtlState::Stopped, backend, None, t1, LOGIN_AFTER);
            assert_eq!(
                next,
                CtlState::Starting { since: t1 },
                "backend={backend} 首次非 Running 应从 now 开始计时"
            );
        }
    }

    #[test]
    fn needs_login_carries_auth_url() {
        let t0 = Instant::now();
        let url = "https://login.tailscale.com/a/example";
        let prev = CtlState::Starting { since: t0 };

        let next = next_state(
            &prev,
            "NeedsLogin",
            Some(url),
            t0 + Duration::from_secs(10),
            LOGIN_AFTER,
        );
        assert_eq!(
            next,
            CtlState::NeedsLogin {
                auth_url: Some(url.to_string())
            }
        );

        // 已在 NeedsLogin 时，后续轮询若 auth_url 为空应保留既有链接
        let kept = next_state(
            &next,
            "NeedsLogin",
            None,
            t0 + Duration::from_secs(12),
            LOGIN_AFTER,
        );
        assert_eq!(kept, next);
    }

    #[test]
    fn running_then_non_running_restarts_timer() {
        let t0 = Instant::now();
        let t1 = t0 + Duration::from_secs(20);

        let after_drop = next_state(&CtlState::Running, "Stopped", None, t1, LOGIN_AFTER);
        assert_eq!(after_drop, CtlState::Starting { since: t1 });

        // 刚重新开始计时 5 秒后仍应保持 Starting，而不是立刻 NeedsLogin
        let still_starting = next_state(
            &after_drop,
            "Stopped",
            None,
            t1 + Duration::from_secs(5),
            LOGIN_AFTER,
        );
        assert_eq!(still_starting, CtlState::Starting { since: t1 });
    }

    #[test]
    fn classify_win_sc_stop_handles_success_not_active_and_error() {
        assert_eq!(classify_win_sc_stop(Some(0), "STOP_PENDING", ""), Ok(()));
        assert_eq!(classify_win_sc_stop(Some(1062), "", "服务未启动"), Ok(()));
        let err = classify_win_sc_stop(Some(5), "", "拒绝访问").unwrap_err();
        assert!(err.contains("拒绝访问"));
    }

    #[test]
    fn daemon_none_stays_stopped_and_never_starts_or_needs_login() {
        let t0 = Instant::now();
        let after_20s = t0 + Duration::from_secs(20);
        let states = [
            CtlState::Stopped,
            CtlState::Starting { since: t0 },
            CtlState::Running,
            CtlState::NeedsLogin {
                auth_url: Some("https://login.tailscale.com/a/old".into()),
            },
            CtlState::Error("boom".into()),
        ];
        for prev in &states {
            let next = next_state_for_daemon(prev, None, after_20s, LOGIN_AFTER);
            assert_eq!(
                next,
                CtlState::Stopped,
                "daemon_status 为 None 时应直接返回 Stopped，不应进入 Starting 或 NeedsLogin (prev={prev:?})"
            );
        }
        // 连续多次 daemon_status 为 None 也不会开始计时或触发 NeedsLogin
        let mut cur = CtlState::Stopped;
        for sec in [0, 5, 10, 30] {
            cur = next_state_for_daemon(&cur, None, t0 + Duration::from_secs(sec), LOGIN_AFTER);
            assert_eq!(cur, CtlState::Stopped);
        }
    }

    #[test]
    fn resolve_owner_switches_between_daemon_and_local() {
        assert_eq!(resolve_owner(true), Owner::Daemon);
        assert_eq!(resolve_owner(false), Owner::Local);
    }

    #[test]
    fn ctl_snapshot_matches_contract_json() {
        let t0 = Instant::now();
        let starting = CtlState::Starting { since: t0 }.snapshot(t0 + Duration::from_secs(4));
        assert_eq!(
            serde_json::to_value(&starting).unwrap(),
            serde_json::json!({
                "state": "starting",
                "connectingSecs": 4,
                "authUrl": null,
                "error": null
            })
        );
        let needs = CtlState::NeedsLogin {
            auth_url: Some("https://login.tailscale.com/a/1".into()),
        }
        .snapshot(t0);
        assert_eq!(
            serde_json::to_value(&needs).unwrap(),
            serde_json::json!({
                "state": "needs_login",
                "connectingSecs": null,
                "authUrl": "https://login.tailscale.com/a/1",
                "error": null
            })
        );
        let err = CtlState::Error("failed".into()).snapshot(t0);
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            serde_json::json!({
                "state": "error",
                "connectingSecs": null,
                "authUrl": null,
                "error": "failed"
            })
        );
        assert_eq!(CtlState::Stopped.snapshot(t0).state, "stopped");
        assert_eq!(CtlState::Running.snapshot(t0).state, "running");
    }
}
