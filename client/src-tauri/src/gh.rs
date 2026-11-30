// GitHub CLI（gh）：找程序、登录状态、设备码登录、列仓库和分支。gh 本身的下载和更新由服务端组件负责。
use std::collections::HashSet;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::source::{capture, exe_command, Captured};

const HOST: &str = "github.com";
const UPSTREAM: &str = "cosyeezz/cosyee";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binary {
    pub path: PathBuf,
    /// 用户自己指定或系统装的，客户端不更新它
    pub custom: bool,
}

const EXE: &str = if cfg!(windows) { "gh.exe" } else { "gh" };

/// 解析顺序：COSYEE_GH → <COSYEE_HOME>/gh/bin/gh → PATH。
pub fn resolve_with(env: Option<PathBuf>, home: &Path, path_var: &std::ffi::OsStr) -> Option<Binary> {
    if let Some(path) = env.filter(|p| !p.as_os_str().is_empty()) {
        // 指定了就只用它，指错了不悄悄换成别的
        return path.is_file().then_some(Binary { path, custom: true });
    }
    let managed = home.join("gh").join("bin").join(EXE);
    if managed.is_file() {
        return Some(Binary { path: managed, custom: false });
    }
    // 自己在 PATH 里找（跳过相对路径项，避免执行当前目录下的同名程序）
    std::env::split_paths(path_var)
        .filter(|d| d.is_absolute())
        .map(|d| d.join(EXE))
        .find(|p| p.is_file())
        .map(|path| Binary { path, custom: true })
}

pub fn resolve() -> Option<Binary> {
    let path_var = crate::envpath::child_path()
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    resolve_with(
        std::env::var_os("COSYEE_GH").map(PathBuf::from),
        &crate::config::cosyee_home(),
        &path_var,
    )
}

fn run(bin: &Path, args: &[&str], timeout: Duration) -> Result<Captured, String> {
    let mut c = exe_command(bin);
    c.args(args)
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("NO_COLOR", "1")
        .env("GH_PAGER", "cat");
    capture(c, timeout)
}

/// gh 已经登录 github.com 时返回程序路径（只读本地凭据，不联网；输出的令牌不保存不记录）
pub fn logged_in_binary() -> Option<PathBuf> {
    let bin = resolve()?.path;
    run(&bin, &["auth", "token", "-h", HOST], Duration::from_secs(10))
        .ok()
        .filter(|o| o.success && !o.stdout.trim().is_empty())
        .map(|_| bin)
}

fn parse_version(text: &str) -> Option<String> {
    let v = text.lines().next()?.trim().strip_prefix("gh version ")?;
    v.split_whitespace().next().map(str::to_string)
}

fn version(bin: &Binary) -> Option<String> {
    if !bin.custom {
        let file = crate::config::cosyee_home().join("gh").join("version");
        if let Some(v) = std::fs::read_to_string(file).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            return Some(v);
        }
    }
    parse_version(&run(&bin.path, &["--version"], Duration::from_secs(10)).ok()?.stdout)
}

/// 从 `gh auth status` 的文字输出里取当前使用的账号；登录失效的账号不算。
pub fn parse_auth_status(text: &str) -> Option<String> {
    let mut accounts: Vec<(String, bool)> = Vec::new();
    let mut in_account = false;
    for line in text.lines() {
        let name = ["Logged in to github.com account ", "Logged in to github.com as "]
            .iter()
            .find_map(|p| line.split_once(p).map(|(_, rest)| rest))
            .and_then(|rest| rest.split_whitespace().next());
        if let Some(name) = name {
            accounts.push((name.to_string(), false));
            in_account = true;
        } else if line.contains("Failed to log in") {
            in_account = false;
        } else if in_account && line.contains("Active account: true") {
            if let Some(last) = accounts.last_mut() {
                last.1 = true;
            }
        }
    }
    accounts
        .iter()
        .find(|a| a.1)
        .or_else(|| (!text.contains("Active account:")).then(|| accounts.first()).flatten())
        .map(|a| a.0.clone())
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GhStatus {
    pub installed: bool,
    pub custom: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub logged_in: bool,
    pub user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn status() -> GhStatus {
    let Some(bin) = resolve() else {
        let env = std::env::var_os("COSYEE_GH").filter(|v| !v.is_empty());
        return GhStatus {
            installed: false,
            custom: env.is_some(),
            path: env.as_ref().map(|v| v.to_string_lossy().into_owned()),
            version: None,
            logged_in: false,
            user: None,
            error: env.map(|_| "环境变量 COSYEE_GH 指向的程序不存在".to_string()),
        };
    };
    let (user, error) = match run(&bin.path, &["auth", "status", "-h", HOST], Duration::from_secs(20)) {
        Ok(out) => {
            let text = format!("{}\n{}", out.stdout, out.stderr);
            let user = parse_auth_status(&text);
            // 「从没登录过」是正常状态，其它失败（令牌失效、连不上）把原因带给界面
            let error = (user.is_none() && !text.contains("not logged into")).then(|| out.error_text());
            (user, error.filter(|e| !e.is_empty()))
        }
        Err(e) => (None, Some(e)),
    };
    GhStatus {
        installed: true,
        custom: bin.custom,
        path: Some(bin.path.display().to_string()),
        version: version(&bin),
        logged_in: user.is_some(),
        user,
        error,
    }
}

// ───────────── 设备码登录 ─────────────

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct DeviceCode {
    pub code: String,
    pub url: String,
}

#[derive(Default)]
pub struct DeviceParser {
    code: Option<String>,
    url: Option<String>,
}

impl DeviceParser {
    /// 逐行喂 gh 的输出，两样都拿到时返回
    pub fn feed(&mut self, line: &str) -> Option<DeviceCode> {
        if let Some((_, rest)) = line.split_once("one-time code:") {
            let code = rest
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_matches(|c: char| !c.is_ascii_alphanumeric());
            let ok = code.len() >= 8 && code.contains('-') && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
            if ok {
                self.code = Some(code.to_string());
            }
        }
        if let Some(i) = line.find("https://github.com/login/device") {
            let url = line[i..].split(|c: char| c.is_whitespace() || c == '\u{1b}').next().unwrap_or("");
            self.url = Some(url.trim_end_matches(['.', ',']).to_string());
        }
        Some(DeviceCode { code: self.code.clone()?, url: self.url.clone()? })
    }
}

#[derive(Default)]
struct Login {
    /// 每次登录或取消都加一，旧任务据此发现自己已经作废
    generation: u64,
    state: LoginState,
}

#[derive(Default, Clone)]
enum LoginState {
    #[default]
    Idle,
    /// 正在启动 gh，还没拿到验证码
    Starting,
    Pending(DeviceCode, u32),
    Done(Option<String>),
    Failed(String),
}

static LOGIN: Mutex<Login> = Mutex::new(Login { generation: 0, state: LoginState::Idle });

fn login_lock() -> std::sync::MutexGuard<'static, Login> {
    LOGIN.lock().unwrap_or_else(|e| e.into_inner())
}

fn set_login(generation: u64, state: LoginState) {
    let mut l = login_lock();
    if l.generation == generation {
        l.state = state;
    }
}

#[derive(Serialize, Debug)]
pub struct LoginInfo {
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn login_info() -> LoginInfo {
    let state = login_lock().state.clone();
    let mut i = LoginInfo { state: "idle", code: None, url: None, user: None, error: None };
    match state {
        LoginState::Idle => {}
        LoginState::Starting => i.state = "pending",
        LoginState::Pending(d, _) => {
            i.state = "pending";
            i.code = Some(d.code);
            i.url = Some(d.url);
        }
        LoginState::Done(user) => {
            i.state = "done";
            i.user = user;
        }
        LoginState::Failed(e) => {
            i.state = "failed";
            i.error = Some(e);
        }
    }
    i
}

fn kill_pid(pid: u32) {
    #[cfg(windows)]
    let mut c = {
        let mut c = exe_command("taskkill");
        c.args(["/T", "/F", "/PID", &pid.to_string()]);
        c
    };
    #[cfg(unix)]
    let mut c = {
        let mut c = exe_command("kill");
        c.arg(pid.to_string());
        c
    };
    let _ = c.stdout(Stdio::null()).stderr(Stdio::null()).status();
}

/// 启动 `gh auth login` 设备码流程：拿到验证码就返回，gh 在后台继续等用户在浏览器里授权。
/// 非交互运行时 gh 只把验证码和网址打到 stderr，不等回车、也不打开浏览器（2.89.0 实测）。
pub fn login_start() -> Result<DeviceCode, String> {
    let bin = resolve().ok_or("还没安装 GitHub CLI（gh）")?.path;
    let generation = {
        let mut l = login_lock();
        match &l.state {
            LoginState::Pending(d, _) => return Ok(d.clone()),
            LoginState::Starting => return Err("正在启动登录，请稍候".into()),
            _ => {}
        }
        l.generation += 1;
        l.state = LoginState::Starting;
        l.generation
    };
    let fail = |e: String| {
        set_login(generation, LoginState::Failed(e.clone()));
        e
    };
    let mut c = exe_command(&bin);
    c.args(["auth", "login", "--web", "-h", HOST, "-p", "https", "--git-protocol", "https"])
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("NO_COLOR", "1")
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| fail(format!("无法运行 gh：{e}")))?;
    let stderr = child.stderr.take().ok_or_else(|| fail("读不到 gh 的输出".into()))?;
    let pid = child.id();
    let (tx, rx) = mpsc::channel::<Result<DeviceCode, String>>();
    std::thread::spawn(move || {
        let mut parser = DeviceParser::default();
        let mut sent = false;
        let mut tail: Vec<String> = Vec::new();
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if !sent {
                if let Some(d) = parser.feed(&line) {
                    sent = true;
                    set_login(generation, LoginState::Pending(d.clone(), pid));
                    let _ = tx.send(Ok(d));
                }
            }
            if !line.trim().is_empty() {
                tail.push(line);
                if tail.len() > 4 {
                    tail.remove(0);
                }
            }
        }
        let ok = child.wait().is_ok_and(|s| s.success());
        if login_lock().generation != generation {
            return;
        }
        if ok {
            // 让命令行里的 git 也能用这个账号
            let _ = run(&bin, &["auth", "setup-git", "-h", HOST], Duration::from_secs(20));
            set_login(generation, LoginState::Done(status().user));
        } else {
            let e = format!("登录失败：{}", tail.join("\n"));
            set_login(generation, LoginState::Failed(e.clone()));
            let _ = tx.send(Err(e));
        }
    });
    // 设备码 15 分钟过期；兜底把一直不退出的 gh 结束掉
    std::thread::spawn(move || {
        let started = Instant::now();
        loop {
            std::thread::sleep(Duration::from_secs(5));
            let l = login_lock();
            if l.generation != generation || !matches!(l.state, LoginState::Pending(..) | LoginState::Starting) {
                return;
            }
            if started.elapsed() > Duration::from_secs(16 * 60) {
                drop(l);
                kill_pid(pid);
                return;
            }
        }
    });
    match rx.recv_timeout(Duration::from_secs(25)) {
        Ok(r) => r,
        Err(_) => {
            cancel_login();
            kill_pid(pid);
            Err("25 秒内没有从 gh 拿到验证码，检查到 github.com 的网络".into())
        }
    }
}

/// 结束进行中的登录
pub(crate) fn cancel_login() {
    let pid = {
        let mut l = login_lock();
        let pid = match l.state {
            LoginState::Pending(_, pid) => Some(pid),
            _ => None,
        };
        l.generation += 1;
        l.state = LoginState::Idle;
        pid
    };
    if let Some(pid) = pid {
        kill_pid(pid);
    }
}

pub fn logout() -> Result<GhStatus, String> {
    cancel_login();
    let current = status();
    let Some(path) = current.path.as_deref().filter(|_| current.installed) else {
        return Err("还没安装 GitHub CLI（gh）".into());
    };
    if let Some(user) = current.user.as_deref() {
        // 有多个账号时必须指明退出哪个
        let out = run(Path::new(path), &["auth", "logout", "-h", HOST, "-u", user], Duration::from_secs(20))?;
        if !out.success {
            return Err(format!("退出登录失败：{}", out.error_text()));
        }
    }
    Ok(status())
}

// ───────────── 仓库和分支 ─────────────

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Repo {
    pub name_with_owner: String,
    pub url: String,
    pub is_fork: bool,
    pub parent: Option<String>,
    pub is_private: bool,
    pub default_branch: Option<String>,
    pub description: Option<String>,
    pub upstream: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRepo {
    name_with_owner: String,
    url: String,
    #[serde(default)]
    is_fork: bool,
    parent: Option<RawParent>,
    #[serde(default)]
    is_private: bool,
    default_branch_ref: Option<RawRef>,
    description: Option<String>,
}

#[derive(Deserialize)]
struct RawParent {
    name: String,
    owner: RawOwner,
}

#[derive(Deserialize)]
struct RawOwner {
    login: String,
}

#[derive(Deserialize)]
struct RawRef {
    #[serde(default)]
    name: String,
}

/// 解析 `gh repo list --json ...` 的输出
pub fn parse_repos(json: &str) -> Result<Vec<Repo>, String> {
    let raw: Vec<RawRepo> = serde_json::from_str(json).map_err(|e| format!("无法解析 gh 返回的仓库列表：{e}"))?;
    Ok(raw
        .into_iter()
        .map(|r| {
            let url = r.url.trim_end_matches('/');
            let url = if url.ends_with(".git") { url.to_string() } else { format!("{url}.git") };
            Repo {
                upstream: r.name_with_owner.eq_ignore_ascii_case(UPSTREAM),
                url,
                is_fork: r.is_fork,
                parent: r.parent.map(|p| format!("{}/{}", p.owner.login, p.name)),
                is_private: r.is_private,
                default_branch: r.default_branch_ref.map(|b| b.name).filter(|n| !n.is_empty()),
                description: r.description.filter(|d| !d.is_empty()),
                name_with_owner: r.name_with_owner,
            }
        })
        .collect())
}

/// 合并去重；上游仓库排第一，其次是它的 fork，其余按名字
pub fn merge_repos(lists: Vec<Vec<Repo>>) -> Vec<Repo> {
    let mut seen = HashSet::new();
    let mut all: Vec<Repo> = lists
        .into_iter()
        .flatten()
        .filter(|r| seen.insert(r.name_with_owner.to_lowercase()))
        .collect();
    all.sort_by_cached_key(|r| {
        let rank = if r.upstream {
            0
        } else if r.parent.as_deref().is_some_and(|p| p.eq_ignore_ascii_case(UPSTREAM)) {
            1
        } else {
            2
        };
        (rank, r.name_with_owner.to_lowercase())
    });
    all
}

fn logged_in() -> Result<PathBuf, String> {
    if resolve().is_none() {
        return Err("还没安装 GitHub CLI（gh）".into());
    }
    logged_in_binary().ok_or_else(|| "还没登录 GitHub".into())
}

fn gh_output(bin: &Path, args: &[&str]) -> Result<String, String> {
    let out = run(bin, args, Duration::from_secs(40))?;
    if out.success {
        Ok(out.stdout)
    } else {
        Err(out.error_text())
    }
}

fn list_repos(bin: &Path, owner: Option<&str>) -> Result<Vec<Repo>, String> {
    let mut args = vec!["repo", "list"];
    args.extend(owner);
    args.extend([
        "--json",
        "nameWithOwner,url,isFork,parent,isPrivate,defaultBranchRef,description",
        "--limit",
        "200",
    ]);
    parse_repos(&gh_output(bin, &args)?)
}

pub fn repos() -> Result<Vec<Repo>, String> {
    let bin = logged_in()?;
    let own = list_repos(&bin, None).map_err(|e| format!("读取仓库列表失败：{e}"))?;
    // 组织列表读不到（令牌没有 read:org 权限等）时只给自己的仓库
    let orgs = gh_output(&bin, &["api", "user/orgs", "--paginate", "-q", ".[].login"]).unwrap_or_default();
    let orgs: Vec<&str> = orgs
        .lines()
        .map(str::trim)
        .filter(|o| !o.is_empty() && !o.starts_with('-'))
        .collect();
    let mut lists = vec![own];
    for chunk in orgs.chunks(6) {
        std::thread::scope(|s| {
            let handles: Vec<_> = chunk.iter().map(|o| s.spawn(|| list_repos(&bin, Some(o)))).collect();
            lists.extend(handles.into_iter().filter_map(|h| h.join().ok()?.ok()));
        });
    }
    Ok(merge_repos(lists))
}

pub fn valid_repo_name(repo: &str) -> bool {
    let part = |s: &str| {
        !s.is_empty()
            && !s.starts_with('-')
            && s != "."
            && s != ".."
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    repo.split_once('/').is_some_and(|(o, n)| part(o) && part(n))
}

#[derive(Serialize)]
pub struct Branches {
    pub branches: Vec<String>,
    pub default: String,
}

pub fn branches(repo: &str) -> Result<Branches, String> {
    let bin = logged_in()?;
    let default = gh_output(&bin, &["api", &format!("repos/{repo}"), "-q", ".default_branch"])
        .map_err(|e| format!("读取仓库信息失败：{e}"))?
        .trim()
        .to_string();
    let names = gh_output(
        &bin,
        &["api", &format!("repos/{repo}/branches?per_page=100"), "--paginate", "-q", ".[].name"],
    )
    .map_err(|e| format!("读取分支列表失败：{e}"))?;
    let mut branches: Vec<String> = names.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();
    // 默认分支排最前
    branches.retain(|b| *b != default);
    if !default.is_empty() {
        branches.insert(0, default.clone());
    }
    Ok(Branches { branches, default })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::testutil::TempDir;

    #[test]
    fn parses_device_code_from_noninteractive_output() {
        // gh 2.89.0 在管道下的实际输出（stderr）
        let output = "\n! First copy your one-time code: 1A2B-3C4D\nOpen this URL to continue in your web browser: https://github.com/login/device\n";
        let mut p = DeviceParser::default();
        let got = output.lines().find_map(|l| p.feed(l)).unwrap();
        assert_eq!(got, DeviceCode { code: "1A2B-3C4D".into(), url: "https://github.com/login/device".into() });
    }

    #[test]
    fn parses_interactive_wording_and_ignores_noise() {
        let mut p = DeviceParser::default();
        assert!(p.feed("! First copy your one-time code: ABCD-1234").is_none());
        assert!(p.feed("some other line").is_none());
        let got = p.feed("Press Enter to open https://github.com/login/device in your browser...").unwrap();
        assert_eq!(got.code, "ABCD-1234");
        assert_eq!(got.url, "https://github.com/login/device");
        assert!(DeviceParser::default().feed("one-time code: nope").is_none());
    }

    #[test]
    fn parses_auth_status() {
        let multi = "github.com\n  ✓ Logged in to github.com account old (keyring)\n  - Active account: false\n  ✓ Logged in to github.com account me (keyring)\n  - Active account: true\n";
        assert_eq!(parse_auth_status(multi).as_deref(), Some("me"));
        let legacy = "github.com\n  ✓ Logged in to github.com as someone (oauth_token)\n";
        assert_eq!(parse_auth_status(legacy).as_deref(), Some("someone"));
        let broken = "github.com\n  X Failed to log in to github.com account me (default)\n  - Active account: true\n";
        assert_eq!(parse_auth_status(broken), None);
        assert_eq!(parse_auth_status("You are not logged into any GitHub hosts."), None);
    }

    #[test]
    fn parses_version() {
        assert_eq!(parse_version("gh version 2.89.0 (2026-01-01)\nhttps://x").as_deref(), Some("2.89.0"));
        assert_eq!(parse_version("nope"), None);
    }

    #[test]
    fn repos_are_merged_deduped_and_sorted() {
        let own = parse_repos(
            r#"[
              {"nameWithOwner":"me/zeta","url":"https://github.com/me/zeta","isFork":false,"parent":null,"isPrivate":true,"defaultBranchRef":{"name":"main"},"description":""},
              {"nameWithOwner":"me/cosyee","url":"https://github.com/me/cosyee","isFork":true,"parent":{"id":"x","name":"cosyee","owner":{"id":"y","login":"cosyeezz"}},"isPrivate":false,"defaultBranchRef":null,"description":"fork"},
              {"nameWithOwner":"me/Alpha","url":"https://github.com/me/Alpha.git","isFork":false,"parent":null,"isPrivate":false,"defaultBranchRef":{"name":""},"description":null}
            ]"#,
        )
        .unwrap();
        let org = parse_repos(
            r#"[
              {"nameWithOwner":"cosyeezz/cosyee","url":"https://github.com/cosyeezz/cosyee","isFork":false,"parent":null,"isPrivate":false,"defaultBranchRef":{"name":"main"},"description":"x"},
              {"nameWithOwner":"ME/ZETA","url":"https://github.com/me/zeta","isFork":false,"parent":null,"isPrivate":true,"defaultBranchRef":null,"description":null}
            ]"#,
        )
        .unwrap();
        let all = merge_repos(vec![own, org]);
        let names: Vec<&str> = all.iter().map(|r| r.name_with_owner.as_str()).collect();
        assert_eq!(names, ["cosyeezz/cosyee", "me/cosyee", "me/Alpha", "me/zeta"]);
        assert!(all[0].upstream && !all[1].upstream);
        assert_eq!(all[1].parent.as_deref(), Some("cosyeezz/cosyee"));
        assert_eq!(all[0].url, "https://github.com/cosyeezz/cosyee.git");
        assert_eq!(all[2].url, "https://github.com/me/Alpha.git");
        assert_eq!(all[2].default_branch, None);
        assert_eq!(all[3].description, None);
        let json = serde_json::to_value(&all[0]).unwrap();
        for key in ["nameWithOwner", "url", "isFork", "parent", "isPrivate", "defaultBranch", "description", "upstream"] {
            assert!(json.get(key).is_some(), "{key}");
        }
    }

    #[test]
    fn repo_name_validation() {
        assert!(valid_repo_name("cosyeezz/cosyee"));
        for bad in ["a", "a/b/c", "../x", "-a/b", "a/b?x=1", "a/", "/b"] {
            assert!(!valid_repo_name(bad), "{bad}");
        }
    }

    #[test]
    fn resolve_order_env_then_managed_then_path() {
        let t = TempDir::new("gh-resolve");
        let make = |dir: &Path| {
            std::fs::create_dir_all(dir).unwrap();
            let p = dir.join(EXE);
            std::fs::write(&p, "").unwrap();
            p
        };
        let on_path = make(&t.0.join("onpath"));
        let path_var = std::env::join_paths([t.0.join("onpath")]).unwrap();
        let home = t.0.join("home");
        assert_eq!(resolve_with(None, &home, &path_var), Some(Binary { path: on_path, custom: true }));
        let managed = make(&home.join("gh").join("bin"));
        assert_eq!(resolve_with(None, &home, &path_var), Some(Binary { path: managed, custom: false }));
        let mine = make(&t.0.join("mine"));
        assert_eq!(resolve_with(Some(mine.clone()), &home, &path_var), Some(Binary { path: mine, custom: true }));
        assert_eq!(resolve_with(Some(t.0.join("missing")), &home, &path_var), None);
    }
}
