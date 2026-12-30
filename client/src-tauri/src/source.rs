// 源码模式的底层操作：检查源码目录、下载（git clone 或 GitHub 压缩包）、检查更新、拉取、编译。
// 这里只做「对一个目录干一件事」，任务状态、停启服务在 local.rs 里编排。
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{self, SourceConfig};

/// 编译出的服务端入口（相对源码根目录）
pub const DIST_DIR: &[&str] = &["server", "dist", "cosyee-server"];
/// 没有 git、用压缩包下载的源码在根目录放这个标记，之后才允许客户端整个替换它
const ARCHIVE_META: &str = ".cosyee-source.json";

const QUERY_TIMEOUT: Duration = Duration::from_secs(20);
const FETCH_TIMEOUT: Duration = Duration::from_secs(90);
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const NPM_INSTALL_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const PACK_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const ARCHIVE_LIMIT: u64 = 512 * 1024 * 1024;

pub type Log<'a> = &'a dyn Fn(String);

pub fn dist_dir(src: &Path) -> PathBuf {
    DIST_DIR.iter().fold(src.to_path_buf(), |p, s| p.join(s))
}

pub fn staged_dir(src: &Path) -> PathBuf {
    dist_dir(src).with_file_name("cosyee-server.next")
}

pub fn prev_dir(src: &Path) -> PathBuf {
    dist_dir(src).with_file_name("cosyee-server.prev")
}

fn failed_dir(src: &Path) -> PathBuf {
    dist_dir(src).with_file_name("cosyee-server.failed")
}

pub fn server_entry(src: &Path) -> PathBuf {
    dist_dir(src).join("server.mjs")
}

pub fn staged_entry(src: &Path) -> PathBuf {
    staged_dir(src).join("server.mjs")
}

pub fn has_staged(src: &Path) -> bool {
    staged_entry(src).is_file()
}

// ───────────── 子进程 ─────────────

/// 直接运行一个可执行文件（不经过 cmd，参数里的引号和 `!` 不会被改写）
pub fn exe_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    if let Some(p) = crate::envpath::child_path() {
        c.env("PATH", p);
    }
    c.stdin(Stdio::null());
    c
}

pub(crate) fn kill_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        let _ = exe_command("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-KILL", "--", &format!("-{}", child.id())])
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

enum Chunk {
    Out(Vec<u8>),
    Err(Vec<u8>),
}

/// 运行到结束或超时，输出按行交给 on_line。子进程退出后，即使它留下的后台进程还占着管道也不会一直等。
fn drive(mut cmd: Command, timeout: Duration, mut on_line: impl FnMut(Chunk)) -> Result<ExitStatus, String> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法运行 {}：{e}", cmd.get_program().to_string_lossy()))?;
    let (tx, rx) = mpsc::channel::<Chunk>();
    fn pump(r: impl Read + Send + 'static, tx: mpsc::Sender<Chunk>, wrap: fn(Vec<u8>) -> Chunk) {
        std::thread::spawn(move || {
            let mut r = std::io::BufReader::new(r);
            loop {
                let mut line = Vec::new();
                match std::io::BufRead::read_until(&mut r, b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if tx.send(wrap(line)).is_err() {
                            break;
                        }
                    }
                }
            }
        });
    }
    if let Some(o) = child.stdout.take() {
        pump(o, tx.clone(), Chunk::Out);
    }
    if let Some(e) = child.stderr.take() {
        pump(e, tx.clone(), Chunk::Err);
    }
    drop(tx);
    let deadline = Instant::now() + timeout;
    let mut exited: Option<(ExitStatus, Instant)> = None;
    let mut closed = false;
    loop {
        if closed {
            std::thread::sleep(Duration::from_millis(20));
        } else {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(c) => on_line(c),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => closed = true,
            }
        }
        if exited.is_none() {
            if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
                exited = Some((st, Instant::now()));
            }
        }
        match exited {
            Some((st, at)) if closed || at.elapsed() > Duration::from_secs(2) => {
                while let Ok(c) = rx.try_recv() {
                    on_line(c);
                }
                return Ok(st);
            }
            None if Instant::now() > deadline => {
                kill_tree(&mut child);
                return Err(format!("超过 {} 秒还没结束，已终止", timeout.as_secs()));
            }
            _ => {}
        }
    }
}

pub struct Captured {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

impl Captured {
    /// 失败时给用户看的最后几行
    pub fn error_text(&self) -> String {
        let text = if self.stderr.trim().is_empty() { &self.stdout } else { &self.stderr };
        let lines: Vec<&str> = text.trim().lines().collect();
        lines[lines.len().saturating_sub(4)..].join("\n")
    }
}

pub fn capture(cmd: Command, timeout: Duration) -> Result<Captured, String> {
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let st = drive(cmd, timeout, |c| match c {
        Chunk::Out(b) => out.extend(b),
        Chunk::Err(b) => err.extend(b),
    })?;
    Ok(Captured {
        success: st.success(),
        stdout: String::from_utf8_lossy(&out).into_owned(),
        stderr: String::from_utf8_lossy(&err).into_owned(),
    })
}

/// 去掉终端颜色码；一行里用 `\r` 刷新的进度只留最后一段
fn clean_line(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let text = text.trim_end_matches(['\r', '\n']);
    let text = text.rsplit('\r').next().unwrap_or("");
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.next_if_eq(&'[').is_some() {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// 运行并把输出逐行写进日志，非 0 退出算失败
fn run_logged(cmd: Command, what: &str, timeout: Duration, log: Log) -> Result<(), String> {
    let st = drive(cmd, timeout, |c| {
        let (Chunk::Out(b) | Chunk::Err(b)) = c;
        let line = clean_line(&b);
        if !line.trim().is_empty() {
            log(line);
        }
    })
    .map_err(|e| format!("{what}失败：{e}"))?;
    if st.success() {
        Ok(())
    } else {
        Err(format!("{what}失败（退出码 {}），详情见日志", st.code().unwrap_or(-1)))
    }
}

// ───────────── git ─────────────

/// `git --version` 的版本号；没装 git 返回 None
pub fn git_version() -> Option<String> {
    let mut c = exe_command("git");
    c.arg("--version");
    let out = capture(c, QUERY_TIMEOUT).ok().filter(|o| o.success)?;
    out.stdout.trim().strip_prefix("git version ").map(str::to_string)
}

fn git_base(dir: Option<&Path>) -> Command {
    let mut c = exe_command("git");
    // 不弹任何交互提示（远程管理时没人能回答，会一直挂着）；fsmonitor 是仓库配置里能执行任意程序的钩子，查看目录时关掉
    c.env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .args(["-c", "core.fsmonitor=false"]);
    if let Some(d) = dir {
        c.arg("-C").arg(d);
    }
    c
}

/// git 凭据助手的取值：由 sh 解释，路径用正斜杠并加单引号
pub fn credential_helper(gh: &Path) -> String {
    let p = gh.display().to_string();
    let p = if cfg!(windows) { p.replace('\\', "/") } else { p };
    format!("!'{}' auth git-credential", p.replace('\'', "'\\''"))
}

/// 需要联网的 git 命令：gh 已登录时只用 gh 的凭据，否则沿用 git 自己的凭据设置
fn git_net(dir: Option<&Path>) -> Command {
    let mut c = exe_command("git");
    c.env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "never");
    c.args(["-c", "core.fsmonitor=false"]);
    if let Some(gh) = crate::gh::logged_in_binary() {
        c.args(["-c", "credential.helper=", "-c"])
            .arg(format!("credential.helper={}", credential_helper(&gh)));
    }
    if let Some(d) = dir {
        c.arg("-C").arg(d);
    }
    c
}

/// 本地查询命令的输出（失败返回 None）
fn git_query(dir: &Path, args: &[&str]) -> Option<String> {
    let mut c = git_base(Some(dir));
    c.args(args);
    let out = capture(c, QUERY_TIMEOUT).ok().filter(|o| o.success)?;
    Some(out.stdout.trim().to_string())
}

fn is_dirty(dir: &Path) -> Result<bool, String> {
    // 未跟踪文件不算改动：它们不妨碍快进合并
    git_query(dir, &["status", "--porcelain", "--untracked-files=no"])
        .map(|s| !s.is_empty())
        .ok_or_else(|| "无法读取源码目录的 git 状态".into())
}

// ───────────── 仓库地址与分支名 ─────────────

/// 归一成 `host/path` 小写形式，让 https、ssh、scp 写法和有无 .git 后缀的同一个仓库相等
pub fn normalize_repo(url: &str) -> String {
    let mut s = url.trim().replace('\\', "/");
    while s.ends_with('/') {
        s.pop();
    }
    if s.len() >= 4 && s.is_char_boundary(s.len() - 4) && s[s.len() - 4..].eq_ignore_ascii_case(".git") {
        s.truncate(s.len() - 4);
    }
    let s = s.trim_end_matches('/').to_lowercase();
    let (host, path) = if let Some((scheme, rest)) = s.split_once("://") {
        if scheme == "file" {
            return rest.to_string();
        }
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let host = authority.rsplit('@').next().unwrap_or(authority);
        let host = match host.rsplit_once(':') {
            Some((h, port)) if port.bytes().all(|b| b.is_ascii_digit()) => h,
            _ => host,
        };
        (host.to_string(), path.to_string())
    } else if let Some((head, path)) = s.split_once(':').filter(|(h, _)| h.len() > 1 && !h.contains('/')) {
        // scp 写法 git@github.com:owner/repo（单个字母的是 Windows 盘符）
        (head.rsplit('@').next().unwrap_or(head).to_string(), path.to_string())
    } else {
        return s;
    };
    let host = match host.as_str() {
        "ssh.github.com" | "www.github.com" => "github.com".to_string(),
        _ => host,
    };
    format!("{host}/{}", path.trim_start_matches('/'))
}

/// github.com 上的仓库返回 (owner, repo)
pub fn github_repo(url: &str) -> Option<(String, String)> {
    let n = normalize_repo(url);
    let rest = n.strip_prefix("github.com/")?;
    let (owner, repo) = rest.split_once('/')?;
    let ok = |s: &str| {
        !s.is_empty()
            && s != "."
            && s != ".."
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    (ok(owner) && ok(repo)).then(|| (owner.to_string(), repo.to_string()))
}

/// 地址会作为命令行参数交给 git：不能像选项，也不能是能执行命令的传输方式
pub fn validate_repo(url: &str) -> Result<(), String> {
    let u = url.trim();
    // git 的传输助手写法 `<助手名>::<地址>`（如 ext::sh -c …）能执行任意命令；IPv6 的 `[::1]` 前面带 :// 不会匹配
    let helper = u
        .split_once("::")
        .is_some_and(|(h, _)| !h.is_empty() && h.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c)));
    if u.is_empty() || u.starts_with('-') || helper || u.chars().any(char::is_control) {
        return Err("仓库地址无效".into());
    }
    Ok(())
}

pub fn validate_branch(b: &str) -> Result<(), String> {
    let bad = b.is_empty()
        || b.starts_with(['-', '/', '.'])
        || b.ends_with(['/', '.'])
        || b.contains("..")
        || b.contains("//")
        || b.contains("@{")
        || b.chars().any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\".contains(c));
    if bad {
        Err("分支名无效".into())
    } else {
        Ok(())
    }
}

// ───────────── 检查目录 ─────────────

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub path: String,
    pub exists: bool,
    pub empty: bool,
    pub is_repo: bool,
    pub is_git: bool,
    pub origin: Option<String>,
    pub branch: Option<String>,
    pub commit: Option<String>,
    pub subject: Option<String>,
    pub dirty: bool,
    pub built: bool,
    pub origin_mismatch: bool,
}

impl SourceInfo {
    pub fn built_for(&self, branch: &str) -> bool {
        self.built && self.branch.as_deref() == Some(branch)
    }
}

fn verify_git(dir: &Path, branch: &str, target: &str) -> Result<(), String> {
    if git_query(dir, &["symbolic-ref", "-q", "HEAD"]) != Some(format!("refs/heads/{branch}"))
        || git_query(dir, &["rev-parse", "--verify", "HEAD"]).as_deref() != Some(target)
    {
        return Err(format!("源码分支或提交已变化，期望 {branch} @ {target}，请重新编译"));
    }
    if is_dirty(dir)? {
        return Err(DIRTY.into());
    }
    Ok(())
}

pub fn downloaded_target(cfg: &SourceConfig) -> Result<Option<String>, String> {
    let dir = Path::new(&cfg.path);
    let commit = if dir.join(".git").exists() {
        git_query(dir, &["rev-parse", "--verify", &format!("refs/remotes/origin/{}^{{commit}}", cfg.branch)])
    } else {
        archive_meta(dir).and_then(|m| m.commit)
    };
    commit.map(Some).ok_or_else(|| "无法验证下载的分支提交".into())
}

pub fn verify_target(cfg: &SourceConfig, target: Option<&str>) -> Result<(), String> {
    let dir = Path::new(&cfg.path);
    if dir.join(".git").exists() {
        return verify_git(dir, &cfg.branch, target.ok_or("缺少目标提交")?);
    }
    match (archive_meta(dir), target) {
        (Some(meta), Some(sha)) if meta.branch == cfg.branch && meta.commit.as_deref() == Some(sha) => Ok(()),
        (None, None) => Ok(()), // 手工目录只允许手动编译
        _ => Err("无法核实源码包分支与提交，请重新编译".into()),
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct ArchiveMeta {
    repo: String,
    branch: String,
    commit: Option<String>,
}

fn archive_meta(dir: &Path) -> Option<ArchiveMeta> {
    serde_json::from_str(&std::fs::read_to_string(dir.join(ARCHIVE_META)).ok()?).ok()
}

fn short(commit: &str) -> String {
    commit.chars().take(7).collect()
}

fn read_small(path: &Path, limit: u64) -> Option<String> {
    let mut s = String::new();
    std::fs::File::open(path).ok()?.take(limit).read_to_string(&mut s).ok()?;
    Some(s)
}

/// 根 package.json 的 name 是 cosyee 且 workspaces 含 server
pub fn is_cosyee_repo(dir: &Path) -> bool {
    let Some(v) = read_small(&dir.join("package.json"), 256 * 1024)
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
    else {
        return false;
    };
    let ws = v.get("workspaces");
    let ws = ws.and_then(|w| w.as_array().or_else(|| w.get("packages")?.as_array()));
    v.get("name").and_then(|n| n.as_str()) == Some("cosyee")
        && ws.is_some_and(|w| w.iter().any(|x| x.as_str() == Some("server")))
}

// ───────────── 编译记录 ─────────────

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BuildRecord {
    /// 上次 npm install 时 package-lock.json 的 SHA-256
    pub lock_hash: Option<String>,
    /// 上次编译时的完整提交号
    pub commit: Option<String>,
    /// 编译出的 server.mjs 的修改时间（毫秒），用来认出「现在这个文件是不是那次编译的」
    pub mtime: Option<u64>,
    active: Option<BuildProof>,
    staged: Option<BuildProof>,
}

/// 保存在客户端目录，不从待运行包里读取来源。跨 /build-staged 和 /restart-staged 保留。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct BuildProof {
    branch: Option<String>,
    commit: Option<String>,
    digest: String,
}

fn entry_digest(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("无法打开编译入口：{e}"))?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(|e| format!("无法校验编译入口：{e}"))?;
    Ok(format!("{:x}", hash.finalize()))
}

impl BuildProof {
    pub fn verify(&self, cfg: &SourceConfig, entry: &Path) -> Result<(), String> {
        // 手工目录允许产出 .next，但空来源（含旧记录）绝不是切换或启动凭据。
        let target = self.commit.as_deref()
            .filter(|sha| matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or("无法验证指定分支的提交，手工源码只允许编译，不可切换或启动")?;
        if self.branch.as_ref() != Some(&cfg.branch) || entry_digest(entry)? != self.digest {
            return Err("构建分支或入口已变化，请重新编译".into());
        }
        verify_target(cfg, Some(target))
    }
}

pub fn staged_proof(cfg: &SourceConfig) -> Result<BuildProof, String> {
    let dir = Path::new(&cfg.path);
    let proof = build_record(&config::cosyee_home(), dir).and_then(|r| r.staged).ok_or("缺少暂存构建记录，请重新编译")?;
    proof.verify(cfg, &staged_entry(dir))?;
    Ok(proof)
}

pub fn verify_active(cfg: &SourceConfig) -> Result<(), String> {
    let dir = Path::new(&cfg.path);
    let proof = build_record(&config::cosyee_home(), dir).and_then(|r| r.active)
        .ok_or("缺少已验证的分支构建，请重新编译")?;
    proof.verify(cfg, &server_entry(dir))
}

fn record_key(src: &Path) -> String {
    let s = src.display().to_string().replace('\\', "/");
    let s = s.trim_end_matches('/');
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s.to_string()
    }
}

fn read_records(home: &Path) -> BTreeMap<String, BuildRecord> {
    std::fs::read_to_string(home.join("source-build.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

pub fn build_record(home: &Path, src: &Path) -> Option<BuildRecord> {
    read_records(home).remove(&record_key(src))
}

fn save_record(home: &Path, src: &Path, f: impl FnOnce(&mut BuildRecord)) -> Result<(), String> {
    let mut all = read_records(home);
    f(all.entry(record_key(src)).or_default());
    let text = serde_json::to_vec_pretty(&all).map_err(|e| e.to_string())?;
    config::write_atomic(&home.join("source-build.json"), &text).map_err(|e| format!("无法写编译记录：{e}"))
}

fn mtime_ms(path: &Path) -> Option<u64> {
    let t = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(t.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

/// 切到较旧的提交时文件时间不能证明构建归属，必须同时匹配记录和完整提交号。
fn is_built(entry_mtime: Option<u64>, head: Option<&str>, record: Option<&BuildRecord>) -> bool {
    let Some(mtime) = entry_mtime else { return false };
    let Some(head) = head else { return true };
    record.is_some_and(|r| r.mtime == Some(mtime) && r.commit.as_deref() == Some(head))
}

struct Head {
    full: String,
    short: String,
    subject: String,
}

fn git_head(dir: &Path) -> Option<Head> {
    let out = git_query(dir, &["log", "-1", "--format=%H%x00%h%x00%s"])?;
    let mut it = out.splitn(3, '\0');
    Some(Head {
        full: it.next()?.to_string(),
        short: it.next()?.to_string(),
        subject: it.next().unwrap_or("").to_string(),
    })
}

pub fn inspect_at(home: &Path, path: &str, repo: &str) -> SourceInfo {
    let dir = Path::new(path);
    let mut info = SourceInfo { path: path.to_string(), ..Default::default() };
    info.exists = dir.exists();
    if !dir.is_dir() {
        return info;
    }
    info.empty = std::fs::read_dir(dir).is_ok_and(|mut d| d.next().is_none());
    info.is_repo = is_cosyee_repo(dir);
    info.is_git = dir.join(".git").exists();
    let mut head_full = None;
    if info.is_git {
        info.origin = git_query(dir, &["remote", "get-url", "origin"]).filter(|s| !s.is_empty());
        info.branch = git_query(dir, &["symbolic-ref", "--short", "-q", "HEAD"]).filter(|s| !s.is_empty());
        if let Some(h) = git_head(dir) {
            info.commit = Some(h.short);
            info.subject = Some(h.subject);
            head_full = Some(h.full);
        }
        info.dirty = is_dirty(dir).unwrap_or(false);
        info.origin_mismatch = info.origin.as_deref().map(normalize_repo) != Some(normalize_repo(repo));
    } else if let Some(meta) = archive_meta(dir) {
        info.branch = Some(meta.branch);
        info.commit = meta.commit.as_deref().map(short);
        head_full = meta.commit;
    }
    let record = build_record(home, dir);
    info.built = info.is_repo && !info.dirty
        && (!info.is_git || head_full.is_some())
        && (info.branch.is_none() || record.as_ref().and_then(|r| r.active.as_ref())
            .is_some_and(|p| p.branch == info.branch && p.commit == head_full && p.commit.is_some()))
        && is_built(mtime_ms(&server_entry(dir)), head_full.as_deref(), record.as_ref());
    info
}

pub fn inspect(path: &str, repo: &str) -> SourceInfo {
    inspect_at(&config::cosyee_home(), path, repo)
}

// ───────────── 下载 ─────────────

fn dir_missing_or_empty(p: &Path) -> bool {
    match std::fs::read_dir(p) {
        Ok(mut d) => d.next().is_none(),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// 把源码下载到 cfg.path（必须不存在或为空目录）
pub fn download(cfg: &SourceConfig, log: Log) -> Result<(), String> {
    validate_repo(&cfg.repo)?;
    validate_branch(&cfg.branch)?;
    let dest = PathBuf::from(&cfg.path);
    if !dest.is_absolute() {
        return Err("源码目录必须是完整路径".into());
    }
    if !dir_missing_or_empty(&dest) {
        return Err(format!("目录不为空，换一个目录：{}", cfg.path));
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目录 {}：{e}", parent.display()))?;
    }
    if git_version().is_some() {
        log(format!("> git clone -b {} {} {}", cfg.branch, cfg.repo, cfg.path));
        let mut c = git_net(None);
        c.args(["clone", "--progress", "-b", &cfg.branch, "--", &cfg.repo]).arg(&dest);
        return run_logged(c, "下载源码（git clone）", TRANSFER_TIMEOUT, log);
    }
    let Some((owner, repo)) = github_repo(&cfg.repo) else {
        return Err("需要先安装 git".into());
    };
    log("没有安装 git，改为下载源码压缩包".into());
    let tmp = sibling(&dest, "download");
    let r = fetch_archive(&owner, &repo, cfg, &tmp, log).and_then(|()| {
        if dest.exists() {
            // 只会删掉空目录
            std::fs::remove_dir(&dest).map_err(|e| format!("无法使用目录 {}：{e}", dest.display()))?;
        }
        std::fs::rename(&tmp, &dest).map_err(|e| format!("无法把源码放到 {}：{e}", dest.display()))
    });
    if r.is_err() {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    r
}

/// 与 dest 同一级的临时目录名
fn sibling(dest: &Path, tag: &str) -> PathBuf {
    let mut name = dest.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{tag}-{}", std::process::id()));
    dest.with_file_name(name)
}

/// 下载分支压缩包解到全新的目录 into，并写下版本标记
fn fetch_archive(owner: &str, repo: &str, cfg: &SourceConfig, into: &Path, log: Log) -> Result<(), String> {
    let url = format!("https://codeload.github.com/{owner}/{repo}/tar.gz/refs/heads/{}", encode_path(&cfg.branch));
    log(format!("下载 {url}"));
    let (agent, _) = crate::http_client::build_external_agent(Some(TRANSFER_TIMEOUT));
    let mut resp = crate::via_server::get(&agent, &url, None)
        .map_err(|e| crate::http_client::format_github_error("下载源码失败（私有仓库需要先安装 git）", "codeload.github.com", &e))?;
    let reader = resp.body_mut().with_config().limit(ARCHIVE_LIMIT).reader();
    std::fs::create_dir(into).map_err(|e| format!("无法创建临时目录 {}：{e}", into.display()))?;
    let commit = unpack_archive(reader, into)?;
    log("解包完成".into());
    let meta = ArchiveMeta { repo: cfg.repo.clone(), branch: cfg.branch.clone(), commit };
    let text = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    std::fs::File::create(into.join(ARCHIVE_META))
        .and_then(|mut f| f.write_all(&text))
        .map_err(|e| format!("无法写版本标记：{e}"))
}

fn encode_path(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_./".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// 解 GitHub 的源码压缩包：去掉最外层目录；返回包里记录的提交号（git archive 写在全局扩展头里）。
/// 含 `..` 或绝对路径的条目整包报错，链接条目跳过（不让后面的文件顺着链接写到目录外面）。
pub fn unpack_archive(reader: impl Read, into: &Path) -> Result<Option<String>, String> {
    let bad = |e: std::io::Error| format!("解包失败：{e}");
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(reader));
    let mut commit = None;
    let mut files = 0usize;
    for entry in archive.entries().map_err(bad)? {
        let mut entry = entry.map_err(bad)?;
        let kind = entry.header().entry_type();
        if kind.is_pax_global_extensions() {
            let mut text = String::new();
            entry.by_ref().take(4096).read_to_string(&mut text).map_err(bad)?;
            commit = text
                .lines()
                .find_map(|l| l.split_once(" comment=").map(|(_, c)| c.trim().to_string()))
                .filter(|c| c.len() == 40 && c.bytes().all(|b| b.is_ascii_hexdigit()));
            continue;
        }
        let path = entry.path().map_err(bad)?.into_owned();
        let mut rel = PathBuf::new();
        for (i, part) in path.components().enumerate() {
            match part {
                Component::Normal(p) if i > 0 => rel.push(p),
                Component::Normal(_) | Component::CurDir => {}
                _ => return Err("压缩包里有不安全的路径".into()),
            }
        }
        if rel.as_os_str().is_empty() {
            continue;
        }
        let target = into.join(&rel);
        if kind.is_dir() {
            std::fs::create_dir_all(&target).map_err(bad)?;
        } else if kind.is_file() {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(bad)?;
            }
            entry.unpack(&target).map_err(bad)?;
            files += 1;
        }
    }
    if files == 0 {
        return Err("下载到的压缩包是空的".into());
    }
    Ok(commit)
}

// ───────────── 检查更新 / 拉取 ─────────────

#[derive(Debug, Default)]
pub struct Remote {
    pub latest: Option<String>,
    pub current: Option<String>,
    pub update_available: bool,
    pub behind: Option<u64>,
    pub subject: Option<String>,
}

// /check 和启动可以并发。只写任务私有引用，不读写 FETCH_HEAD 或远端跟踪分支。
fn fetch(dir: &Path, branch: &str) -> Result<String, String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let reference = format!("refs/cosyee/fetch/{}-{now}-{id}", std::process::id());
    let mut c = git_net(Some(dir));
    c.args(["fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", "--refmap=", "origin"])
        .arg(format!("refs/heads/{branch}:{reference}"));
    let result = capture(c, FETCH_TIMEOUT).and_then(|out| {
        if !out.success {
            return Err(out.error_text());
        }
        git_query(dir, &["rev-parse", "--verify", &format!("{reference}^{{commit}}")])
            .filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| "无法确定远端分支提交".to_string())
    });
    let removed = git_query(dir, &["update-ref", "-d", &reference]);
    let sha = result.map_err(|e| format!("获取远端更新失败：{e}"))?;
    removed.ok_or("无法清理临时 Git 引用")?;
    Ok(sha)
}

fn behind_count(dir: &Path, target: &str) -> Result<u64, String> {
    git_query(dir, &["rev-list", "--count", &format!("HEAD..{target}")])
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "无法比较本地和远端版本".into())
}

pub fn check(cfg: &SourceConfig) -> Result<Remote, String> {
    validate_branch(&cfg.branch)?;
    let dir = Path::new(&cfg.path);
    if !is_cosyee_repo(dir) {
        return Err("还没下载源码".into());
    }
    if dir.join(".git").exists() {
        if git_version().is_none() {
            return Err("需要先安装 git 才能检查这个目录的更新".into());
        }
        let current = git_head(dir).map(|h| h.short);
        let target = fetch(dir, &cfg.branch)?;
        let behind = behind_count(dir, &target)?;
        let other_branch =
            git_query(dir, &["symbolic-ref", "--short", "-q", "HEAD"]).as_deref() != Some(cfg.branch.as_str());
        return Ok(Remote {
            latest: git_query(dir, &["rev-parse", "--short", &target]),
            current,
            update_available: behind > 0 || other_branch,
            behind: Some(behind),
            subject: git_query(dir, &["log", "-1", "--format=%s", &target]),
        });
    }
    // 压缩包源码：问 GitHub 这个分支最新的提交
    let meta = archive_meta(dir).ok_or("这个目录不是用 git 下载的源码，无法检查更新")?;
    let (owner, repo) = github_repo(&cfg.repo).ok_or("没有 git 时只能检查 GitHub 上的仓库")?;
    let url = format!("https://api.github.com/repos/{owner}/{repo}/commits/{}", encode_path(&cfg.branch));
    let (agent, _) = crate::http_client::build_external_agent(Some(Duration::from_secs(20)));
    let body = crate::via_server::get(&agent, &url, None)
        .and_then(|mut r| r.body_mut().with_config().limit(4 * 1024 * 1024).read_to_string())
        .map_err(|e| crate::http_client::format_github_error("检查更新失败", "api.github.com", &e))?;
    let v: serde_json::Value = serde_json::from_str(&body).map_err(|_| "GitHub 返回的内容无法解析".to_string())?;
    let sha = v.get("sha").and_then(|s| s.as_str()).ok_or("GitHub 返回的内容里没有提交号")?;
    let subject = v.pointer("/commit/message").and_then(|s| s.as_str()).and_then(|m| m.lines().next());
    Ok(Remote {
        latest: Some(short(sha)),
        current: meta.commit.as_deref().map(short),
        update_available: meta.commit.as_deref() != Some(sha) || meta.branch != cfg.branch,
        behind: None,
        subject: subject.map(str::to_string),
    })
}

/// 把已下载的源码更新到分支最新
pub fn update(cfg: &SourceConfig, log: Log) -> Result<Option<String>, String> {
    validate_branch(&cfg.branch)?;
    let dir = Path::new(&cfg.path);
    if dir.join(".git").exists() {
        update_git(dir, &cfg.branch, log).map(Some)
    } else if archive_meta(dir).is_some() {
        update_archive(cfg, dir, log)?;
        downloaded_target(cfg)
    } else {
        log("手工源码目录：无法验证指定分支，仅编译本地文件".into());
        Ok(None)
    }
}

const DIRTY: &str = "源码目录有未提交的改动，无法更新：先提交或撤销改动后再试";

fn update_git(dir: &Path, branch: &str, log: Log) -> Result<String, String> {
    if git_version().is_none() {
        return Err("需要先安装 git 才能更新这个目录".into());
    }
    log(format!("> git fetch origin {branch}"));
    let target = fetch(dir, branch)?;
    if is_dirty(dir)? {
        return Err(DIRTY.into());
    }
    let local = git_query(dir, &["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")]);
    if let Some(tip) = &local {
        if tip != &target && git_query(dir, &["merge-base", "--is-ancestor", tip, &target]).is_none() {
            return Err(format!("本地分支 {branch} 领先或与远端分叉，无法快进，请手动处理"));
        }
    }
    if git_query(dir, &["symbolic-ref", "--short", "-q", "HEAD"]).as_deref() != Some(branch) {
        let mut c = git_base(Some(dir));
        if local.is_some() {
            c.args(["checkout", "--no-overwrite-ignore", branch, "--"]);
        } else {
            c.args(["checkout", "--no-overwrite-ignore", "-b", branch, &target]);
        }
        log(format!("> git checkout {branch}"));
        run_logged(c, "切换分支", QUERY_TIMEOUT * 6, log)?;
    }
    if let Some(tip) = local.as_deref().filter(|tip| *tip != target) {
        verify_git(dir, branch, tip)?;
        log(format!("> git merge --ff-only {target}"));
        let mut c = git_base(Some(dir));
        c.args(["merge", "--ff-only", "--no-overwrite-ignore", &target]);
        run_logged(c, "快进到目标提交", TRANSFER_TIMEOUT, log)?;
    }
    verify_git(dir, branch, &target)?;
    Ok(target)
}

/// 压缩包源码整个换新；旧目录改名为 `<目录>.bak` 留一份（里面可能有手改过的文件）
fn update_archive(cfg: &SourceConfig, dir: &Path, log: Log) -> Result<(), String> {
    let (owner, repo) = github_repo(&cfg.repo).ok_or("没有 git 时只能更新 GitHub 上的仓库，请先安装 git")?;
    let tmp = sibling(dir, "download");
    if let Err(e) = fetch_archive(&owner, &repo, cfg, &tmp, log) {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(e);
    }
    let mut bak = dir.file_name().unwrap_or_default().to_os_string();
    bak.push(".bak");
    let bak = dir.with_file_name(bak);
    if bak.exists() {
        if archive_meta(&bak).is_none() {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(format!("{} 已经存在且不是客户端留的备份，先挪走它", bak.display()));
        }
        std::fs::remove_dir_all(&bak).map_err(|e| format!("无法删除旧备份 {}：{e}", bak.display()))?;
    }
    if let Err(e) = std::fs::rename(dir, &bak) {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(format!("无法替换源码目录（可能有程序正在使用）：{e}"));
    }
    if let Err(e) = std::fs::rename(&tmp, dir) {
        let _ = std::fs::rename(&bak, dir);
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(format!("无法替换源码目录：{e}"));
    }
    // 上次编译的结果带过来：新版本编译失败时还能用它启动
    let old_dist = dist_dir(&bak);
    if old_dist.is_dir() {
        let new_dist = dist_dir(dir);
        if let Some(parent) = new_dist.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::rename(old_dist, new_dist);
    }
    log(format!("源码已更新，旧版本保留在 {}", bak.display()));
    Ok(())
}

// ───────────── 编译 ─────────────

fn lock_hash(dir: &Path) -> Option<String> {
    let bytes = std::fs::read(dir.join("package-lock.json")).ok()?;
    Some(Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect())
}

fn needs_npm_install(dir: &Path, record: Option<&BuildRecord>) -> bool {
    if !dir.join("node_modules").is_dir() {
        return true;
    }
    let hash = lock_hash(dir);
    hash.is_none() || record.and_then(|r| r.lock_hash.clone()) != hash
}

fn npm_command(dir: &Path, args: &[&str]) -> Command {
    let mut c = crate::local::command("npm", args);
    c.current_dir(dir).env("NO_COLOR", "1").env("FORCE_COLOR", "0");
    // 客户端自己管理的默认目录只用来跑服务端，不需要下载 Electron 的几百 MB 二进制
    if record_key(dir) == record_key(Path::new(&config::default_source_path(&config::cosyee_home()))) {
        c.env("ELECTRON_SKIP_BINARY_DOWNLOAD", "1");
    }
    c
}

/// 依赖有变化（或从没装过）时 npm install
pub fn install_deps(dir: &Path, log: Log) -> Result<(), String> {
    let home = config::cosyee_home();
    if !needs_npm_install(dir, build_record(&home, dir).as_ref()) {
        log("依赖没有变化，跳过 npm install".into());
        return Ok(());
    }
    // npm 可能改写 package-lock.json，让工作区变脏、以后没法拉取更新；原来干净就在装完后还原
    let lock_was_clean = dir.join(".git").exists()
        && git_query(dir, &["status", "--porcelain", "--untracked-files=no", "--", "package-lock.json"])
            .is_some_and(|s| s.is_empty());
    let before = lock_hash(dir);
    let args = ["install", "--include=dev", "--no-fund", "--no-audit"];
    log(format!("> npm {}", args.join(" ")));
    let result = run_logged(npm_command(dir, &args), "安装依赖（npm install）", NPM_INSTALL_TIMEOUT, log);
    if lock_was_clean && lock_hash(dir) != before {
        let _ = git_query(dir, &["checkout", "--", "package-lock.json"]);
    }
    result?;
    let hash = lock_hash(dir);
    save_record(&home, dir, |r| r.lock_hash = hash)
}

pub(crate) fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let target = to.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &target)?;
        } else {
            std::fs::copy(e.path(), &target)?;
            // 保留修改时间：编译记录靠它认文件
            if let Ok(t) = e.metadata().and_then(|m| m.modified()) {
                let _ = std::fs::File::options().write(true).open(&target).and_then(|f| f.set_modified(t));
            }
        }
    }
    Ok(())
}

/// 在独立暂存目录（cosyee-server.next）里跑 `npm run pack:server`，不碰正在运行的 dist。
pub fn pack_staged(cfg: &SourceConfig, target: Option<String>, log: Log) -> Result<(), String> {
    let dir = Path::new(&cfg.path);
    verify_target(cfg, target.as_deref())?;
    let home = config::cosyee_home();
    save_record(&home, dir, |r| r.staged = None)?;
    let next = staged_dir(dir);
    if next.exists() {
        std::fs::remove_dir_all(&next).map_err(|e| format!("无法清理旧的暂存目录 {}：{e}", next.display()))?;
    }
    log("> npm run pack:server".into());
    let mut cmd = npm_command(dir, &["run", "pack:server"]);
    cmd.env("COSYEE_BUNDLE_OUT", &next);
    let result = run_logged(cmd, "编译（npm run pack:server）", PACK_TIMEOUT, log);
    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(&next);
        return Err(e);
    }
    if !staged_entry(dir).is_file() {
        let _ = std::fs::remove_dir_all(&next);
        return Err("编译结束了，但没有生成 server.mjs".into());
    }
    let proof = BuildProof {
        branch: target.as_ref().map(|_| cfg.branch.clone()),
        commit: target,
        digest: entry_digest(&staged_entry(dir))?,
    };
    verify_target(cfg, proof.commit.as_deref())?;
    save_record(&home, dir, |r| r.staged = Some(proof))
}

fn is_transient_fs_err(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::PermissionDenied
        || (cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32)))
}

/// 目录改名 / 删除在 Windows 上可能因残留子进程或杀毒短暂占用被拒（PermissionDenied / os error 5、32），
/// 逐步加大间隔重试（总计约 10 秒），其它错误立即返回。
fn retry_fs_op(mut op: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    const DELAYS_MS: &[u64] = &[50, 100, 200, 350, 500, 800, 1000, 1500, 2000, 3500];
    let mut attempt = 0;
    loop {
        match op() {
            Ok(()) => return Ok(()),
            Err(e) if is_transient_fs_err(&e) && attempt < DELAYS_MS.len() => {
                std::thread::sleep(Duration::from_millis(DELAYS_MS[attempt]));
                attempt += 1;
            }
            Err(e) => return Err(e),
        }
    }
}

/// dist → cosyee-server.prev（先删旧 prev），next → dist；没有现有 dist 时直接 next → dist。
pub fn swap_staged(dir: &Path) -> Result<(), String> {
    let dist = dist_dir(dir);
    let next = staged_dir(dir);
    let prev = prev_dir(dir);
    if !staged_entry(dir).is_file() {
        return Err("没有已编译的新版本可供切换（先执行编译）".into());
    }
    if prev.exists() {
        retry_fs_op(|| std::fs::remove_dir_all(&prev))
            .map_err(|e| format!("无法删除旧备份 {}：{e}", prev.display()))?;
    }
    if dist.exists() {
        retry_fs_op(|| std::fs::rename(&dist, &prev))
            .map_err(|e| format!("无法备份当前版本 {}：{e}", dist.display()))?;
        if let Err(e) = retry_fs_op(|| std::fs::rename(&next, &dist)) {
            let _ = retry_fs_op(|| std::fs::rename(&prev, &dist));
            return Err(format!("无法切换到新版本：{e}"));
        }
    } else {
        retry_fs_op(|| std::fs::rename(&next, &dist))
            .map_err(|e| format!("无法切换到新版本：{e}"))?;
    }
    Ok(())
}

/// 当前 dist 改名为 .failed（便于排查，失败则直接删），再把 prev → dist。
/// 返回是否有上一版被还原（没有 prev 时返回 false，说明当前只是清掉了坏掉的新 dist）。
pub fn rollback_staged(dir: &Path) -> Result<bool, String> {
    let dist = dist_dir(dir);
    let prev = prev_dir(dir);
    let failed = failed_dir(dir);
    if dist.exists() {
        if failed.exists() {
            let _ = retry_fs_op(|| std::fs::remove_dir_all(&failed));
        }
        if retry_fs_op(|| std::fs::rename(&dist, &failed)).is_err() {
            retry_fs_op(|| std::fs::remove_dir_all(&dist))
                .map_err(|e| format!("无法移除启动失败的新版本 {}：{e}", dist.display()))?;
        }
    }
    if prev.exists() {
        retry_fs_op(|| std::fs::rename(&prev, &dist))
            .map_err(|e| format!("无法还原上一版 {}：{e}", prev.display()))?;
        Ok(true)
    } else {
        Ok(false)
    }
}

fn commit_staged_at(home: &Path, dir: &Path, proof: BuildProof) -> Result<(), String> {
    let mtime = mtime_ms(&server_entry(dir)).ok_or("无法读取编译入口时间")?;
    save_record(home, dir, |r| {
        r.commit = proof.commit.clone();
        r.mtime = Some(mtime);
        r.active = Some(proof);
        r.staged = None;
    })?;
    let prev = prev_dir(dir);
    if prev.exists() {
        let _ = std::fs::remove_dir_all(&prev);
    }
    let failed = failed_dir(dir);
    if failed.exists() {
        let _ = std::fs::remove_dir_all(&failed);
    }
    Ok(())
}

/// 使用编译前锁定的提交，不把交接时碰巧在 HEAD 上的提交写进记录。
pub fn commit_staged(cfg: &SourceConfig, proof: BuildProof) -> Result<(), String> {
    let dir = Path::new(&cfg.path);
    proof.verify(cfg, &server_entry(dir))?;
    commit_staged_at(&config::cosyee_home(), dir, proof)
}

/// git remote set-url origin（没有 origin 就添加）
pub fn set_origin(path: &str, repo: &str) -> Result<(), String> {
    validate_repo(repo)?;
    let dir = Path::new(path);
    if !dir.join(".git").exists() {
        return Err("这个目录不是 git 仓库".into());
    }
    if git_version().is_none() {
        return Err("需要先安装 git".into());
    }
    let verb = if git_query(dir, &["remote", "get-url", "origin"]).is_some() { "set-url" } else { "add" };
    let mut c = git_base(Some(dir));
    c.args(["remote", verb, "origin", repo.trim()]);
    let out = capture(c, QUERY_TIMEOUT)?;
    if out.success {
        Ok(())
    } else {
        Err(format!("修改 origin 失败：{}", out.error_text()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::testutil::TempDir;

    fn fake_repo(dir: &Path) {
        std::fs::create_dir_all(dir.join("server")).unwrap();
        std::fs::write(
            dir.join("package.json"),
            r#"{"name":"cosyee","workspaces":["shared","server","web"]}"#,
        )
        .unwrap();
    }

    fn git(dir: &Path, args: &[&str]) {
        let mut c = git_base(Some(dir));
        c.args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"])
            .args(args);
        let out = capture(c, QUERY_TIMEOUT).unwrap();
        assert!(out.success, "git {args:?}: {}", out.error_text());
    }

    #[test]
    fn same_repo_different_spellings_are_equal() {
        let want = "github.com/cosyeezz/cosyee";
        for url in [
            "https://github.com/cosyeezz/cosyee.git",
            "https://github.com/cosyeezz/cosyee",
            "https://github.com/CosyeeZZ/Cosyee.GIT/",
            "https://user@github.com/cosyeezz/cosyee.git",
            "git@github.com:cosyeezz/cosyee.git",
            "ssh://git@github.com/cosyeezz/cosyee.git",
            "ssh://git@ssh.github.com:443/cosyeezz/cosyee",
            "  git@GitHub.com:cosyeezz/cosyee  ",
        ] {
            assert_eq!(normalize_repo(url), want, "{url}");
        }
        assert_ne!(normalize_repo("https://github.com/other/cosyee.git"), want);
        assert_ne!(normalize_repo("https://gitlab.com/cosyeezz/cosyee.git"), want);
        // Windows 本地路径不能被当成 scp 写法
        assert_eq!(normalize_repo(r"C:\code\Cosyee"), "c:/code/cosyee");
    }

    #[test]
    fn github_repo_only_for_github() {
        assert_eq!(github_repo("git@github.com:a/b.git"), Some(("a".into(), "b".into())));
        assert_eq!(github_repo("https://gitlab.com/a/b.git"), None);
        assert_eq!(github_repo("https://github.com/a"), None);
        assert_eq!(github_repo("https://github.com/a/b/c"), None);
    }

    #[test]
    fn rejects_option_like_and_command_transport_input() {
        assert!(validate_repo("https://github.com/a/b.git").is_ok());
        assert!(validate_repo("git@github.com:a/b.git").is_ok());
        assert!(validate_repo("--upload-pack=calc").is_err());
        assert!(validate_repo("ext::sh -c calc").is_err());
        // 命令里带 :// 也不能放过
        assert!(validate_repo("ext::sh -c \"x://\"").is_err());
        assert!(validate_repo("fd::17/foo").is_err());
        assert!(validate_repo("ssh://[::1]/srv/cosyee.git").is_ok());
        assert!(validate_repo("").is_err());
        for ok in ["main", "feature/x-1", "v1.2"] {
            assert!(validate_branch(ok).is_ok(), "{ok}");
        }
        for bad in ["", "-x", "a..b", "a b", "a:b", "x/", "a\nb"] {
            assert!(validate_branch(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn credential_helper_quotes_paths_with_spaces() {
        let path = if cfg!(windows) { r"C:\Program Files\GitHub CLI\gh.exe" } else { "/opt/GitHub CLI/gh" };
        let want = if cfg!(windows) { "C:/Program Files/GitHub CLI/gh.exe" } else { "/opt/GitHub CLI/gh" };
        assert_eq!(credential_helper(Path::new(path)), format!("!'{want}' auth git-credential"));
    }

    #[test]
    fn clean_line_strips_ansi_and_progress() {
        assert_eq!(clean_line(b"\x1b[32mok\x1b[0m done\r\n"), "ok done");
        assert_eq!(clean_line(b"Receiving 1%\rReceiving 100%, done.\n"), "Receiving 100%, done.");
    }

    #[test]
    fn inspect_missing_empty_and_foreign_directories() {
        let t = TempDir::new("inspect");
        let missing = t.0.join("nope");
        let i = inspect_at(&t.0, &missing.display().to_string(), "x");
        assert!(!i.exists && !i.empty && !i.is_repo);

        let empty = t.0.join("empty");
        std::fs::create_dir(&empty).unwrap();
        let i = inspect_at(&t.0, &empty.display().to_string(), "x");
        assert!(i.exists && i.empty && !i.is_repo && !i.is_git);

        let other = t.0.join("other");
        std::fs::create_dir(&other).unwrap();
        std::fs::write(other.join("package.json"), r#"{"name":"cosyee"}"#).unwrap();
        let i = inspect_at(&t.0, &other.display().to_string(), "x");
        assert!(i.exists && !i.empty && !i.is_repo, "没有 workspaces 不算 Cosyee 源码");
    }

    #[test]
    fn inspect_plain_repo_and_built_flag() {
        let t = TempDir::new("inspect-plain");
        let src = t.0.join("src");
        fake_repo(&src);
        let path = src.display().to_string();
        let i = inspect_at(&t.0, &path, "x");
        assert!(i.is_repo && !i.is_git && !i.built && !i.origin_mismatch);
        std::fs::create_dir_all(dist_dir(&src)).unwrap();
        std::fs::write(server_entry(&src), "//").unwrap();
        assert!(inspect_at(&t.0, &path, "x").built);
    }

    #[test]
    fn inspect_git_repo() {
        if git_version().is_none() {
            return;
        }
        let t = TempDir::new("inspect-git");
        let src = t.0.join("src");
        fake_repo(&src);
        git(&src, &["init", "-q", "-b", "main"]);
        git(&src, &["add", "-A"]);
        git(&src, &["commit", "-q", "-m", "第一个提交"]);
        git(&src, &["remote", "add", "origin", "git@github.com:cosyeezz/cosyee.git"]);
        let path = src.display().to_string();
        let i = inspect_at(&t.0, &path, config::DEFAULT_REPO);
        assert!(i.is_git && i.is_repo && !i.dirty && !i.built);
        assert_eq!(i.branch.as_deref(), Some("main"));
        assert_eq!(i.subject.as_deref(), Some("第一个提交"));
        assert!(i.commit.is_some_and(|c| c.len() >= 7));
        assert!(!i.origin_mismatch, "ssh 与 https 写法是同一个仓库");
        assert!(inspect_at(&t.0, &path, "https://github.com/me/cosyee.git").origin_mismatch);

        // 未跟踪文件不算 dirty，改动已跟踪文件才算
        std::fs::write(src.join("untracked.txt"), "x").unwrap();
        assert!(!inspect_at(&t.0, &path, "x").dirty);
        std::fs::write(src.join("package.json"), r#"{"name":"cosyee","workspaces":["server"]}"#).unwrap();
        assert!(inspect_at(&t.0, &path, "x").dirty);

        set_origin(&path, "https://github.com/me/cosyee.git").unwrap();
        assert_eq!(
            inspect_at(&t.0, &path, "x").origin.as_deref(),
            Some("https://github.com/me/cosyee.git")
        );
    }

    #[test]
    fn built_requires_matching_branch_commit_and_entry() {
        let info = SourceInfo { branch: Some("main".into()), built: true, ..Default::default() };
        assert!(info.built_for("main"));
        assert!(!info.built_for("test"));
        assert!(!SourceInfo { branch: None, ..info }.built_for("main"));
        let rec = BuildRecord { commit: Some("aaa".into()), mtime: Some(5_000_000), ..Default::default() };
        assert!(!is_built(None, Some("aaa"), Some(&rec)));
        assert!(is_built(rec.mtime, Some("aaa"), Some(&rec)));
        assert!(!is_built(rec.mtime, Some("bbb"), Some(&rec)));
        assert!(!is_built(Some(8_000_000), Some("aaa"), Some(&rec)));
        assert!(!is_built(rec.mtime, Some("aaa"), None));
        assert!(is_built(Some(1), None, None));
    }

    #[test]
    fn npm_install_only_when_lock_changes_or_no_node_modules() {
        let t = TempDir::new("npm-need");
        std::fs::write(t.0.join("package-lock.json"), "a").unwrap();
        let rec = BuildRecord { lock_hash: lock_hash(&t.0), ..Default::default() };
        assert!(needs_npm_install(&t.0, Some(&rec)), "没有 node_modules");
        std::fs::create_dir(t.0.join("node_modules")).unwrap();
        assert!(!needs_npm_install(&t.0, Some(&rec)));
        assert!(needs_npm_install(&t.0, None));
        std::fs::write(t.0.join("package-lock.json"), "b").unwrap();
        assert!(needs_npm_install(&t.0, Some(&rec)));
    }

    #[test]
    fn unpack_strips_top_directory_and_reads_commit() {
        let sha = "0123456789abcdef0123456789abcdef01234567";
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), Default::default()));
        let record = format!("52 comment={sha}\n");
        let mut h = tar::Header::new_ustar();
        h.set_entry_type(tar::EntryType::XGlobalHeader);
        h.set_size(record.len() as u64);
        builder.append_data(&mut h, "pax_global_header", record.as_bytes()).unwrap();
        let mut h = tar::Header::new_gnu();
        h.set_size(2);
        h.set_mode(0o644);
        builder.append_data(&mut h, "repo-main/dir/a.txt", &b"hi"[..]).unwrap();
        let bytes = builder.into_inner().unwrap().finish().unwrap();
        let t = TempDir::new("unpack");
        assert_eq!(unpack_archive(&bytes[..], &t.0).unwrap().as_deref(), Some(sha));
        assert_eq!(std::fs::read_to_string(t.0.join("dir").join("a.txt")).unwrap(), "hi");
    }

    #[test]
    fn staged_swap_and_commit_replaces_dist_and_cleans_prev() {
        let t = TempDir::new("staged-commit");
        let home = t.0.join("home");
        let src = t.0.join("src");
        std::fs::create_dir_all(&home).unwrap();
        fake_repo(&src);
        std::fs::create_dir_all(dist_dir(&src)).unwrap();
        std::fs::write(server_entry(&src), "v1").unwrap();
        std::fs::create_dir_all(staged_dir(&src)).unwrap();
        std::fs::write(staged_entry(&src), "v2").unwrap();
        assert!(has_staged(&src));

        swap_staged(&src).unwrap();
        assert_eq!(std::fs::read_to_string(server_entry(&src)).unwrap(), "v2");
        assert_eq!(std::fs::read_to_string(prev_dir(&src).join("server.mjs")).unwrap(), "v1");
        assert!(!staged_dir(&src).exists());

        let proof = BuildProof { branch: None, commit: None, digest: entry_digest(&server_entry(&src)).unwrap() };
        commit_staged_at(&home, &src, proof).unwrap();
        assert!(!prev_dir(&src).exists());
        let rec = build_record(&home, &src).unwrap();
        assert_eq!(rec.mtime, mtime_ms(&server_entry(&src)));
    }

    #[test]
    fn staged_swap_and_rollback_restores_prev_and_saves_failed() {
        let t = TempDir::new("staged-rollback");
        let src = t.0.join("src");
        std::fs::create_dir_all(dist_dir(&src)).unwrap();
        std::fs::write(server_entry(&src), "v1").unwrap();
        std::fs::create_dir_all(staged_dir(&src)).unwrap();
        std::fs::write(staged_entry(&src), "v2-bad").unwrap();

        swap_staged(&src).unwrap();
        assert_eq!(std::fs::read_to_string(server_entry(&src)).unwrap(), "v2-bad");

        assert_eq!(rollback_staged(&src).unwrap(), true);
        assert_eq!(std::fs::read_to_string(server_entry(&src)).unwrap(), "v1");
        assert!(!prev_dir(&src).exists());
        assert_eq!(std::fs::read_to_string(failed_dir(&src).join("server.mjs")).unwrap(), "v2-bad");
    }

    #[test]
    fn staged_swap_without_existing_dist_and_rollback_removes_failed_dist() {
        let t = TempDir::new("staged-first");
        let src = t.0.join("src");
        std::fs::create_dir_all(staged_dir(&src)).unwrap();
        std::fs::write(staged_entry(&src), "v1").unwrap();

        swap_staged(&src).unwrap();
        assert_eq!(std::fs::read_to_string(server_entry(&src)).unwrap(), "v1");
        assert!(!prev_dir(&src).exists());

        assert_eq!(rollback_staged(&src).unwrap(), false);
        assert!(!dist_dir(&src).exists());
        assert_eq!(std::fs::read_to_string(failed_dir(&src).join("server.mjs")).unwrap(), "v1");
    }

    #[test]
    fn staged_swap_fails_when_next_missing() {
        let t = TempDir::new("staged-missing");
        let src = t.0.join("src");
        std::fs::create_dir_all(dist_dir(&src)).unwrap();
        std::fs::write(server_entry(&src), "v1").unwrap();

        assert!(swap_staged(&src).is_err());
        assert_eq!(std::fs::read_to_string(server_entry(&src)).unwrap(), "v1");
    }

    #[test]
    fn retry_fs_op_does_not_retry_non_transient_errors_and_retries_permission_denied() {
        let t = TempDir::new("retry-fs-op");
        let missing = t.0.join("does-not-exist");
        let dest = t.0.join("dest");

        let mut non_transient_calls = 0;
        let err = retry_fs_op(|| {
            non_transient_calls += 1;
            std::fs::rename(&missing, &dest)
        })
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        assert_eq!(non_transient_calls, 1, "非瞬时错误应立即返回而不重试");

        let mut transient_calls = 0;
        retry_fs_op(|| {
            transient_calls += 1;
            if transient_calls < 3 {
                Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "busy"))
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(transient_calls, 3);
    }
}
