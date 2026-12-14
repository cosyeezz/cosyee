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

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct ToolboxLayout {
    #[serde(default)]
    pub topbar: Vec<String>,
    #[serde(default)]
    pub menu: Vec<String>,
}

pub const TOOLBOX_MAX_TOPBAR: usize = 5;
pub const TOOLBOX_MAX_LIST: usize = 64;

pub fn is_valid_tool_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn migrate_tool_id(id: String) -> String {
    match id.as_str() {
        "twofa" | "mail" | "login" => "vault".into(),
        _ => id,
    }
}

impl ToolboxLayout {
    /// 校验并归一化工具箱布局：id 仅允许 `[a-z0-9-]{1,32}`，去重，topbar ≤ 5，topbar/menu 各 ≤ 64。
    pub fn validate_and_normalize(self) -> Result<Self, String> {
        if self.topbar.len() > TOOLBOX_MAX_LIST || self.menu.len() > TOOLBOX_MAX_LIST {
            return Err(format!("工具数量不能超过 {TOOLBOX_MAX_LIST} 个"));
        }
        let mut topbar = Vec::with_capacity(self.topbar.len());
        for id in self.topbar.into_iter().map(migrate_tool_id) {
            if !is_valid_tool_id(&id) {
                return Err(format!("无效的工具 ID：{id}"));
            }
            if !topbar.contains(&id) {
                topbar.push(id);
            }
        }
        if topbar.len() > TOOLBOX_MAX_TOPBAR {
            return Err(format!("顶栏最多放 {TOOLBOX_MAX_TOPBAR} 个工具"));
        }
        let mut menu = Vec::with_capacity(self.menu.len());
        for id in self.menu.into_iter().map(migrate_tool_id) {
            if !is_valid_tool_id(&id) {
                return Err(format!("无效的工具 ID：{id}"));
            }
            if !menu.contains(&id) {
                menu.push(id);
            }
        }
        Ok(ToolboxLayout { topbar, menu })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostConfig {
    /// None：从没记录过（服务端不是客户端启动的，也没在设置里选过）
    pub tailnet: Option<bool>,
    pub mode: Mode,
    pub source: SourceConfig,
    pub remote: bool,
    pub close_tailscale: CloseTailscale,
    pub toolbox: Option<ToolboxLayout>,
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
        toolbox: o
            .get("toolbox")
            .and_then(|v| serde_json::from_value::<ToolboxLayout>(v.clone()).ok())
            .and_then(|l| l.validate_and_normalize().ok()),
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

pub fn set_toolbox_at(home: &Path, layout: ToolboxLayout) -> Result<(), String> {
    let clean = layout.validate_and_normalize()?;
    let val = serde_json::to_value(&clean).map_err(|e| format!("序列化工具箱布局失败：{e}"))?;
    update_at(home, |o| {
        o.insert("toolbox".into(), val);
    })
}

pub fn set_toolbox(layout: ToolboxLayout) -> Result<(), String> {
    set_toolbox_at(&cosyee_home(), layout)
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

    #[test]
    fn toolbox_layout_migrates_saved_vault_aliases() {
        let t = TempDir::new("toolbox-migration");
        let raw = r#"{"toolbox":{"topbar":["twofa","browser","mail","vault","login","speech"],
                               "menu":["files","login","address","vault","twofa"]}}"#;
        std::fs::write(config_file(&t.0), raw).unwrap();
        let layout = load_from(&t.0).toolbox.unwrap();
        assert_eq!(layout.topbar, ["vault", "browser", "speech"]);
        assert_eq!(layout.menu, ["files", "vault", "address"]);
    }

    #[test]
    fn toolbox_layout_validates_dedups_and_persists() {
        let t = TempDir::new("toolbox-layout");
        // 先写一个其他字段，确认 set_toolbox_at 会保留
        std::fs::write(config_file(&t.0), r#"{"tailnet":true,"mode":"source"}"#).unwrap();
        assert_eq!(load_from(&t.0).toolbox, None);

        // 去重 + 正常保存
        set_toolbox_at(
            &t.0,
            ToolboxLayout {
                topbar: vec!["twofa".into(), "browser".into(), "twofa".into()],
                menu: vec!["twofa".into(), "browser".into(), "mail".into(), "mail".into()],
            },
        )
        .unwrap();
        let cfg = load_from(&t.0);
        assert_eq!(cfg.tailnet, Some(true));
        assert_eq!(cfg.mode, Mode::Source);
        assert_eq!(
            cfg.toolbox,
            Some(ToolboxLayout {
                topbar: vec!["vault".into(), "browser".into()],
                menu: vec!["vault".into(), "browser".into()],
            })
        );
    }

    #[test]
    fn toolbox_layout_rejects_invalid_without_writing() {
        let t = TempDir::new("toolbox-invalid");
        let file = config_file(&t.0);
        let original = r#"{"tailnet":true}"#;
        std::fs::write(&file, original).unwrap();

        // 非法 id（大写、下划线、空格、空串、超长）
        for bad in ["", "TwoFa", "two_fa", "a b", "a/b", &"a".repeat(33)] {
            let err = set_toolbox_at(
                &t.0,
                ToolboxLayout { topbar: vec![bad.into()], menu: vec![] },
            );
            assert!(err.is_err(), "应当拒绝非法 id: {bad:?}");
        }
        // topbar 超过 5 个
        let err = set_toolbox_at(
            &t.0,
            ToolboxLayout {
                topbar: (0..6).map(|i| format!("tool-{i}")).collect(),
                menu: vec![],
            },
        );
        assert!(err.is_err(), "topbar 超过 5 个应当拒绝");
        // menu 超过 64 个
        let err = set_toolbox_at(
            &t.0,
            ToolboxLayout {
                topbar: vec![],
                menu: (0..65).map(|i| format!("tool-{i}")).collect(),
            },
        );
        assert!(err.is_err(), "menu 超过 64 个应当拒绝");

        // 校验失败时不得改动原文件
        assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
    }

    #[test]
    fn parse_config_ignores_invalid_toolbox_field() {
        let home = Path::new("/h");
        assert_eq!(parse_config(r#"{"toolbox":"bad"}"#, home).toolbox, None);
        assert_eq!(
            parse_config(r#"{"toolbox":{"topbar":["INVALID"],"menu":[]}}"#, home).toolbox,
            None
        );
        assert_eq!(
            parse_config(
                r#"{"toolbox":{"topbar":["a","b","c","d","e","f"],"menu":[]}}"#,
                home
            )
            .toolbox,
            None
        );
        assert_eq!(
            parse_config(r#"{"toolbox":{"topbar":["a","b"],"menu":["a","b","c"]}}"#, home).toolbox,
            Some(ToolboxLayout {
                topbar: vec!["a".into(), "b".into()],
                menu: vec!["a".into(), "b".into(), "c".into()],
            })
        );
    }
}
