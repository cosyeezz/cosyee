// 宿主机配置 `<COSYEE_HOME 或 ~/.cosyee>/client-start.json` 与跨进程互斥锁 `manage.lock`。
// 图形客户端和远程管理守护进程（--daemon）是两个进程，读写同一份配置，靠同一把锁避免同时动本机服务。
use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const DEFAULT_REPO: &str = "https://github.com/cosyeezz/cosyee.git";
pub const DEFAULT_BRANCH: &str = "main";

pub fn user_home() -> PathBuf {
    PathBuf::from(std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default())
}

/// `COSYEE_HOME` 或 `~/.cosyee`（与服务端 paths.ts 的 cosyeeHome() 一致），不存在就建。
pub fn cosyee_home() -> PathBuf {
    let dir = std::env::var_os("COSYEE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home().join(".cosyee"));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Package,
    Source,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CloseTailscale {
    #[default]
    Ask,
    Keep,
    Stop,
}

impl CloseTailscale {
    pub fn as_str(self) -> &'static str {
        match self {
            CloseTailscale::Ask => "ask",
            CloseTailscale::Keep => "keep",
            CloseTailscale::Stop => "stop",
        }
    }

    /// 解析配置中的关闭偏好：缺失或非法值一律回落为 `Ask`。
    pub fn parse_or_default(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("keep") => CloseTailscale::Keep,
            Some("stop") => CloseTailscale::Stop,
            _ => CloseTailscale::Ask,
        }
    }

    /// 严格解析前端传入的关闭偏好（仅接受 ask / keep / stop）。
    pub fn parse_strict(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "ask" => Ok(CloseTailscale::Ask),
            "keep" => Ok(CloseTailscale::Keep),
            "stop" => Ok(CloseTailscale::Stop),
            other => Err(format!("无效的关闭偏好：{other}（仅支持 ask / keep / stop）")),
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct SourceConfig {
    pub path: String,
    pub repo: String,
    pub branch: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostConfig {
    /// None：从没记录过（服务端不是客户端启动的，也没在设置里选过）
    pub tailnet: Option<bool>,
    pub mode: Mode,
    pub source: SourceConfig,
    pub remote: bool,
    pub close_tailscale: CloseTailscale,
}

pub fn default_source_path(home: &Path) -> String {
    home.join("src").join("cosyee").display().to_string()
}

fn parse_object(text: &str) -> Map<String, Value> {
    match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
        Ok(Value::Object(o)) => o,
        _ => Map::new(),
    }
}

/// 解析配置；缺的字段取默认值（旧版文件只有 tailnet），坏掉的内容当作空配置。
pub fn parse_config(text: &str, home: &Path) -> HostConfig {
    let o = parse_object(text);
    let src = o.get("source").and_then(Value::as_object);
    let field = |k: &str| {
        src.and_then(|s| s.get(k))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    HostConfig {
        tailnet: o.get("tailnet").and_then(Value::as_bool),
        mode: if o.get("mode").and_then(Value::as_str) == Some("source") {
            Mode::Source
        } else {
            Mode::Package
        },
        source: SourceConfig {
            path: field("path").unwrap_or_else(|| default_source_path(home)),
            repo: field("repo").unwrap_or_else(|| DEFAULT_REPO.to_string()),
            branch: field("branch").unwrap_or_else(|| DEFAULT_BRANCH.to_string()),
        },
        remote: o.get("remote").and_then(Value::as_bool).unwrap_or(false),
        close_tailscale: CloseTailscale::parse_or_default(
            o.get("close_tailscale").and_then(Value::as_str),
        ),
    }
}

pub fn config_file(home: &Path) -> PathBuf {
    home.join("client-start.json")
}

pub fn load_from(home: &Path) -> HostConfig {
    let text = std::fs::read_to_string(config_file(home)).unwrap_or_default();
    parse_config(&text, home)
}

pub fn load() -> HostConfig {
    load_from(&cosyee_home())
}

/// 先写临时文件再改名，另一个进程不会读到写了一半的内容。
pub fn write_atomic(file: &Path, content: &[u8]) -> std::io::Result<()> {
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(format!(".tmp-{}", std::process::id()));
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, content)?;
    std::fs::rename(&tmp, file).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

static WRITE: Mutex<()> = Mutex::new(());

/// 在原有 JSON 上修改再写回：没动到的字段（包括以后版本新增的）原样保留。
pub fn update_at(home: &Path, f: impl FnOnce(&mut Map<String, Value>)) -> Result<(), String> {
    let _g = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let file = config_file(home);
    let mut o = parse_object(&std::fs::read_to_string(&file).unwrap_or_default());
    f(&mut o);
    write_atomic(&file, Value::Object(o).to_string().as_bytes())
        .map_err(|e| format!("无法写配置 {}：{e}", file.display()))
}

pub fn update(f: impl FnOnce(&mut Map<String, Value>)) -> Result<(), String> {
    update_at(&cosyee_home(), f)
}

pub fn set_close_tailscale_at(home: &Path, pref: CloseTailscale) -> Result<(), String> {
    update_at(home, |o| {
        o.insert("close_tailscale".into(), Value::String(pref.as_str().to_string()));
    })
}

pub fn set_close_tailscale(pref: CloseTailscale) -> Result<(), String> {
    set_close_tailscale_at(&cosyee_home(), pref)
}

// ───────────── 跨进程互斥锁 ─────────────

/// 持有期间别的进程拿不到。用操作系统的文件锁：进程崩溃或被杀掉时系统自动释放，不会留下死锁。
#[derive(Debug)]
pub struct ManageLock(#[allow(dead_code)] File);

fn lock_file(home: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(home.join("manage.lock"))
}

/// Ok(None)：别人正持有。
pub fn try_manage_lock_at(home: &Path) -> std::io::Result<Option<ManageLock>> {
    let file = lock_file(home)?;
    // 另一个进程查「忙不忙」时会短暂占一下共享锁，重试几次避开
    for attempt in 0..8 {
        match file.try_lock() {
            Ok(()) => return Ok(Some(ManageLock(file))),
            Err(TryLockError::WouldBlock) if attempt < 7 => std::thread::sleep(Duration::from_millis(25)),
            Err(TryLockError::WouldBlock) => break,
            Err(TryLockError::Error(e)) => return Err(e),
        }
    }
    Ok(None)
}

/// 只看有没有人持有独占锁（用共享锁探测，多个探测之间互不干扰）。
pub fn manage_locked_at(home: &Path) -> bool {
    let Ok(file) = lock_file(home) else { return false };
    matches!(file.try_lock_shared(), Err(TryLockError::WouldBlock))
}

#[cfg(test)]
pub(crate) mod testutil {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// 每个测试一个独立的临时目录，drop 时删掉
    pub struct TempDir(pub PathBuf);
    impl TempDir {
        pub fn new(name: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "cosyee-test-{name}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testutil::TempDir;
    use super::*;

    #[test]
    fn old_config_with_only_tailnet_is_compatible() {
        let home = Path::new("/h");
        let c = parse_config(r#"{"tailnet":true}"#, home);
        assert_eq!(c.tailnet, Some(true));
        assert_eq!(c.mode, Mode::Package);
        assert!(!c.remote);
        assert_eq!(c.source.repo, DEFAULT_REPO);
        assert_eq!(c.source.branch, "main");
        assert_eq!(c.source.path, default_source_path(home));
    }

    #[test]
    fn missing_or_broken_config_falls_back_to_defaults() {
        for text in ["", "not json", "[1,2]", "null"] {
            let c = parse_config(text, Path::new("/h"));
            assert_eq!(c.tailnet, None, "{text}");
            assert_eq!(c.mode, Mode::Package);
        }
    }

    #[test]
    fn full_config_parses() {
        let c = parse_config(
            "\u{feff}{\"tailnet\":false,\"mode\":\"source\",\"remote\":true,\"source\":{\"path\":\"D:/code/cosyee\",\"branch\":\"dev\"}}",
            Path::new("/h"),
        );
        assert_eq!(c.tailnet, Some(false));
        assert_eq!(c.mode, Mode::Source);
        assert!(c.remote);
        assert_eq!(c.source.path, "D:/code/cosyee");
        assert_eq!(c.source.branch, "dev");
        assert_eq!(c.source.repo, DEFAULT_REPO);
    }

    #[test]
    fn update_keeps_unrelated_fields_and_does_not_invent_tailnet() {
        let t = TempDir::new("config");
        update_at(&t.0, |o| {
            o.insert("mode".into(), "source".into());
        })
        .unwrap();
        assert_eq!(load_from(&t.0).tailnet, None);
        std::fs::write(config_file(&t.0), r#"{"tailnet":true,"future":{"x":1}}"#).unwrap();
        update_at(&t.0, |o| {
            o.insert("remote".into(), true.into());
        })
        .unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(config_file(&t.0)).unwrap()).unwrap();
        assert_eq!(v, serde_json::json!({"tailnet":true,"future":{"x":1},"remote":true}));
    }

    #[test]
    fn manage_lock_is_exclusive_and_released_on_drop() {
        let t = TempDir::new("lock");
        assert!(!manage_locked_at(&t.0));
        let first = try_manage_lock_at(&t.0).unwrap().expect("第一次应当拿到");
        assert!(manage_locked_at(&t.0));
        assert!(try_manage_lock_at(&t.0).unwrap().is_none());
        drop(first);
        assert!(!manage_locked_at(&t.0));
        assert!(try_manage_lock_at(&t.0).unwrap().is_some());
    }

    #[test]
    fn close_tailscale_defaults_to_ask_when_missing_or_invalid() {
        let home = Path::new("/h");
        assert_eq!(parse_config("{}", home).close_tailscale, CloseTailscale::Ask);
        assert_eq!(
            parse_config(r#"{"close_tailscale":"invalid"}"#, home).close_tailscale,
            CloseTailscale::Ask
        );
        assert_eq!(
            parse_config(r#"{"close_tailscale":""}"#, home).close_tailscale,
            CloseTailscale::Ask
        );
        assert_eq!(
            parse_config(r#"{"close_tailscale":123}"#, home).close_tailscale,
            CloseTailscale::Ask
        );
        assert_eq!(
            parse_config(r#"{"close_tailscale":true}"#, home).close_tailscale,
            CloseTailscale::Ask
        );
    }

    #[test]
    fn close_tailscale_parses_valid_values_and_persists() {
        let home = Path::new("/h");
        assert_eq!(
            parse_config(r#"{"close_tailscale":"ask"}"#, home).close_tailscale,
            CloseTailscale::Ask
        );
        assert_eq!(
            parse_config(r#"{"close_tailscale":"keep"}"#, home).close_tailscale,
            CloseTailscale::Keep
        );
        assert_eq!(
            parse_config(r#"{"close_tailscale":"stop"}"#, home).close_tailscale,
            CloseTailscale::Stop
        );
        assert!(CloseTailscale::parse_strict("bogus").is_err());

        let t = TempDir::new("close-pref");
        assert_eq!(load_from(&t.0).close_tailscale, CloseTailscale::Ask);
        set_close_tailscale_at(&t.0, CloseTailscale::Keep).unwrap();
        assert_eq!(load_from(&t.0).close_tailscale, CloseTailscale::Keep);
        set_close_tailscale_at(&t.0, CloseTailscale::Stop).unwrap();
        assert_eq!(load_from(&t.0).close_tailscale, CloseTailscale::Stop);
        set_close_tailscale_at(&t.0, CloseTailscale::Ask).unwrap();
        assert_eq!(load_from(&t.0).close_tailscale, CloseTailscale::Ask);
    }
}
