// 日志留存（仅桌面端）：服务端输出轮转 + 客户端任务日志落盘，统一放在 ~/.cosyee/logs/，只保留最近 7 天。
//   server-<旧 server.log 修改时间 YYYYMMDD-HHMMSS>.log   每次启动服务前把上一次的输出移到这里
//   client-jobs-YYYYMMDD.log                              客户端任务日志，按天追加
// 所有写盘 / 清理失败一律静默忽略，不影响启动和原有的内存日志逻辑。
use std::cell::RefCell;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use chrono::{DateTime, Local};

use crate::config;

const KEEP: Duration = Duration::from_secs(7 * 24 * 3600);
const SERVER_PREFIX: &str = "server-";
const JOBS_PREFIX: &str = "client-jobs-";

thread_local! {
    /// 当前线程正在处理的管理接口请求来源（manage::handle 设置），没有则视为客户端进程内（GUI / 自动更新）
    static ORIGIN: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// 请求来源：作用域内有效，离开时恢复
pub(crate) struct OriginGuard;

pub(crate) fn set_origin(origin: impl Into<String>) -> OriginGuard {
    ORIGIN.with(|o| *o.borrow_mut() = Some(origin.into()));
    OriginGuard
}

impl Drop for OriginGuard {
    fn drop(&mut self) {
        ORIGIN.with(|o| *o.borrow_mut() = None);
    }
}

pub(crate) fn origin() -> String {
    ORIGIN.with(|o| o.borrow().clone()).unwrap_or_else(|| "GUI/客户端进程内".into())
}

/// 由管理接口的上下文得到来源描述
pub(crate) fn origin_label(daemon: bool, loopback: bool) -> &'static str {
    match (daemon, loopback) {
        (true, true) => "本机守护进程回环",
        (true, false) => "远程 tailnet",
        (false, true) => "GUI 回环管理端口",
        (false, false) => "unknown",
    }
}

pub(crate) fn logs_dir() -> PathBuf {
    config::cosyee_home().join("logs")
}

fn stamp(t: SystemTime) -> String {
    DateTime::<Local>::from(t).format("%Y%m%d-%H%M%S").to_string()
}

/// 旧 server.log 的轮转目标文件名
pub(crate) fn rotated_name(mtime: SystemTime) -> String {
    format!("{SERVER_PREFIX}{}.log", stamp(mtime))
}

/// 客户端任务日志的按天文件名
pub(crate) fn jobs_file_name(now: SystemTime) -> String {
    format!("{JOBS_PREFIX}{}.log", DateTime::<Local>::from(now).format("%Y%m%d"))
}

/// 删除目录里修改时间早于 now-7 天、且前缀为 server- / client-jobs- 的 .log 文件；其它文件不动
pub(crate) fn cleanup_dir(dir: &Path, now: SystemTime) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".log") || !(name.starts_with(SERVER_PREFIX) || name.starts_with(JOBS_PREFIX)) {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let old = meta.modified().ok().and_then(|m| now.duration_since(m).ok()).is_some_and(|age| age > KEEP);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// 启动前：把已存在的 server.log 移到 logs/（失败不影响启动，之后 File::create 会照常覆盖）；顺带清理 7 天前的日志
pub(crate) fn rotate_server_log_in(log: &Path, dir: &Path, now: SystemTime) {
    if let Ok(meta) = std::fs::metadata(log) {
        if meta.is_file() {
            let mtime = meta.modified().unwrap_or(now);
            let _ = std::fs::create_dir_all(dir);
            let mut target = dir.join(rotated_name(mtime));
            let mut n = 1;
            while target.exists() {
                target = dir.join(format!("{}-{n}.log", rotated_name(mtime).trim_end_matches(".log")));
                n += 1;
            }
            let _ = std::fs::rename(log, &target);
        }
    }
    cleanup_dir(dir, now);
}

pub(crate) fn rotate_server_log(log: &Path) {
    if cfg!(test) {
        return;
    }
    rotate_server_log_in(log, &logs_dir(), SystemTime::now());
}

fn append_in(dir: &Path, now: SystemTime, line: &str) {
    let _ = std::fs::create_dir_all(dir);
    let ts = DateTime::<Local>::from(now).format("%Y-%m-%d %H:%M:%S%.3f");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join(jobs_file_name(now))) {
        let _ = writeln!(f, "[{ts}] {line}");
    }
}

/// 追加一条带本地时间戳的任务日志
pub(crate) fn job_line(line: &str) {
    // 单元测试会反复起任务，不写用户真实的 ~/.cosyee/logs
    if cfg!(test) {
        return;
    }
    append_in(&logs_dir(), SystemTime::now(), line);
}

/// 任务日志落盘时顺手清理一次（每次任务开始调用）
pub(crate) fn job_start(kind: &str) {
    if cfg!(test) {
        return;
    }
    cleanup_dir(&logs_dir(), SystemTime::now());
    job_line(&format!("任务开始 kind={kind} 来源={}", origin()));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("cosyee-logs-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn set_age(p: &Path, age: Duration) {
        let f = File::options().write(true).open(p).unwrap();
        f.set_modified(SystemTime::now() - age).unwrap();
    }

    #[test]
    fn rotated_name_uses_mtime() {
        let n = rotated_name(SystemTime::now());
        assert!(n.starts_with("server-") && n.ends_with(".log"), "{n}");
        // server-YYYYMMDD-HHMMSS.log
        assert_eq!(n.len(), "server-20260101-000000.log".len());
    }

    #[test]
    fn jobs_file_name_is_per_day() {
        let n = jobs_file_name(SystemTime::now());
        assert!(n.starts_with("client-jobs-") && n.ends_with(".log"));
        assert_eq!(n.len(), "client-jobs-20260101.log".len());
        assert_eq!(n, jobs_file_name(SystemTime::now()));
    }

    #[test]
    fn rotate_moves_old_server_log() {
        let d = tmp("rotate");
        let log = d.join("server.log");
        std::fs::write(&log, "old output").unwrap();
        rotate_server_log_in(&log, &d.join("logs"), SystemTime::now());
        assert!(!log.exists());
        let moved: Vec<_> = std::fs::read_dir(d.join("logs")).unwrap().flatten().collect();
        assert_eq!(moved.len(), 1);
        assert_eq!(std::fs::read_to_string(moved[0].path()).unwrap(), "old output");
        // 同一秒内再轮转一次不覆盖
        std::fs::write(&log, "second").unwrap();
        rotate_server_log_in(&log, &d.join("logs"), SystemTime::now());
        assert_eq!(std::fs::read_dir(d.join("logs")).unwrap().count(), 2);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn rotate_without_log_is_noop() {
        let d = tmp("noop");
        rotate_server_log_in(&d.join("server.log"), &d.join("logs"), SystemTime::now());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn cleanup_only_removes_old_matching_prefixes() {
        let d = tmp("cleanup");
        let old = Duration::from_secs(8 * 24 * 3600);
        for n in ["server-20200101-000000.log", "client-jobs-20200101.log", "other-20200101.log", "server-x.txt"] {
            std::fs::write(d.join(n), "x").unwrap();
            set_age(&d.join(n), old);
        }
        std::fs::write(d.join("server-new.log"), "x").unwrap();
        std::fs::write(d.join("client-jobs-new.log"), "x").unwrap();
        cleanup_dir(&d, SystemTime::now());
        assert!(!d.join("server-20200101-000000.log").exists());
        assert!(!d.join("client-jobs-20200101.log").exists());
        assert!(d.join("other-20200101.log").exists());
        assert!(d.join("server-x.txt").exists());
        assert!(d.join("server-new.log").exists());
        assert!(d.join("client-jobs-new.log").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn append_writes_timestamped_lines() {
        let d = tmp("append");
        append_in(&d, SystemTime::now(), "任务开始 kind=start");
        append_in(&d, SystemTime::now(), "== 步骤");
        let text = std::fs::read_to_string(d.join(jobs_file_name(SystemTime::now()))).unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(text.starts_with('[') && text.contains("] 任务开始 kind=start"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn origin_defaults_and_resets() {
        assert_eq!(origin(), "GUI/客户端进程内");
        {
            let _g = set_origin(origin_label(true, false));
            assert_eq!(origin(), "远程 tailnet");
        }
        assert_eq!(origin(), "GUI/客户端进程内");
    }
}
