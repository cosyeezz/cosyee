// 管理接口的目录浏览（远程选源码目录用）：只列目录，不读文件内容。
use std::path::Path;

use serde::Serialize;

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct Root {
    pub name: String,
    pub path: String,
}

#[derive(Serialize, Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<bool>,
}

#[derive(Serialize, Debug)]
pub struct Listing {
    pub path: Option<String>,
    pub parent: Option<String>,
    pub home: String,
    pub roots: Vec<Root>,
    pub entries: Vec<Entry>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum FsError {
    Invalid(String),
    NotFound(String),
    Exists(String),
    Other(String),
}

#[cfg(windows)]
fn drive_letters() -> Vec<char> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetLogicalDrives() -> u32;
    }
    // SAFETY: 无参数、无指针的系统调用，返回盘符位图
    let mask = unsafe { GetLogicalDrives() };
    (0u8..26).filter(|i| mask & (1 << i) != 0).map(|i| (b'A' + i) as char).collect()
}

fn root(name: impl Into<String>, path: impl Into<String>) -> Root {
    Root { name: name.into(), path: path.into() }
}

pub fn roots() -> Vec<Root> {
    let home = crate::config::user_home().display().to_string();
    #[cfg(windows)]
    let list = {
        let mut list = vec![root("主目录", home)];
        list.extend(drive_letters().into_iter().map(|d| root(format!("{d}:"), format!("{d}:\\"))));
        list
    };
    #[cfg(unix)]
    let list = {
        let mut list = vec![root("主目录", home), root("/", "/")];
        if cfg!(target_os = "macos") {
            if let Ok(volumes) = std::fs::read_dir("/Volumes") {
                let mut v: Vec<Root> = volumes
                    .flatten()
                    .filter(|e| e.path().is_dir())
                    .map(|e| root(e.file_name().to_string_lossy(), e.path().display().to_string()))
                    .filter(|r| !r.name.starts_with('.'))
                    .collect();
                v.sort_by_key(|r| r.name.to_lowercase());
                list.extend(v);
            }
        }
        list
    };
    list
}

/// Windows 上 `$RECYCLE.BIN`、`System Volume Information` 这类系统隐藏目录
#[cfg(windows)]
fn is_system_hidden(e: &std::fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN_SYSTEM: u32 = 0x2 | 0x4;
    e.metadata().is_ok_and(|m| m.file_attributes() & HIDDEN_SYSTEM == HIDDEN_SYSTEM)
}
#[cfg(not(windows))]
fn is_system_hidden(_: &std::fs::DirEntry) -> bool {
    false
}

fn absolute(path: &str) -> Result<&Path, FsError> {
    let p = Path::new(path);
    if p.is_absolute() {
        Ok(p)
    } else {
        Err(FsError::Invalid("需要完整路径".into()))
    }
}

fn io_error(path: &str, e: std::io::Error) -> FsError {
    match e.kind() {
        std::io::ErrorKind::NotFound => FsError::NotFound(format!("目录不存在：{path}")),
        std::io::ErrorKind::PermissionDenied => FsError::Other(format!("没有权限访问：{path}")),
        _ => FsError::Other(format!("无法访问 {path}：{e}")),
    }
}

/// path 为空时只返回根（entries 里同样给出各个根，方便当作第一层目录显示）。
pub fn list(path: &str) -> Result<Listing, FsError> {
    let home = crate::config::user_home().display().to_string();
    let roots = roots();
    if path.is_empty() {
        let entries = roots
            .iter()
            .map(|r| Entry { name: r.name.clone(), path: r.path.clone(), dir: true, repo: None })
            .collect();
        return Ok(Listing { path: None, parent: None, home, roots, entries });
    }
    let dir = absolute(path)?;
    if dir.is_file() {
        return Err(FsError::Invalid(format!("这是一个文件，不是目录：{path}")));
    }
    let mut entries = Vec::new();
    for e in std::fs::read_dir(dir).map_err(|e| io_error(path, e))?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || is_system_hidden(&e) {
            continue;
        }
        let Ok(kind) = e.file_type() else { continue };
        let child = e.path();
        // 指向目录的链接（以及 Windows 的目录联接）也列出来
        if !(kind.is_dir() || kind.is_symlink() && child.is_dir()) {
            continue;
        }
        let repo = (child.join("package.json").is_file() && crate::source::is_cosyee_repo(&child)).then_some(true);
        entries.push(Entry { name, path: child.display().to_string(), dir: true, repo });
    }
    entries.sort_by_cached_key(|e| (e.name.to_lowercase(), e.name.clone()));
    Ok(Listing {
        path: Some(dir.display().to_string()),
        parent: dir.parent().map(|p| p.display().to_string()),
        home,
        roots,
        entries,
    })
}

pub fn mkdir(path: &str) -> Result<String, FsError> {
    let dir = absolute(path)?;
    if dir.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err(FsError::Invalid("路径里不能有 ..".into()));
    }
    if dir.exists() {
        return Err(FsError::Exists(format!("已经存在：{path}")));
    }
    std::fs::create_dir_all(dir).map_err(|e| io_error(path, e))?;
    Ok(dir.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::testutil::TempDir;

    #[test]
    fn root_listing_has_home_and_roots() {
        let l = list("").unwrap();
        assert!(l.path.is_none() && l.parent.is_none());
        assert!(l.roots.iter().any(|r| r.name == "主目录" && r.path == l.home));
        assert!(l.roots.len() >= 2);
        #[cfg(windows)]
        assert!(l.roots.iter().any(|r| r.path.ends_with(":\\")));
        #[cfg(unix)]
        assert!(l.roots.iter().any(|r| r.path == "/"));
    }

    #[test]
    fn lists_only_visible_directories_sorted_and_marks_repo() {
        let t = TempDir::new("fs");
        for d in ["beta", "Alpha", ".hidden", "gamma"] {
            std::fs::create_dir(t.0.join(d)).unwrap();
        }
        std::fs::write(t.0.join("file.txt"), "x").unwrap();
        std::fs::write(t.0.join("gamma").join("package.json"), r#"{"name":"cosyee","workspaces":["server"]}"#).unwrap();
        std::fs::write(t.0.join("beta").join("package.json"), r#"{"name":"other"}"#).unwrap();
        let l = list(&t.0.display().to_string()).unwrap();
        let names: Vec<&str> = l.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["Alpha", "beta", "gamma"]);
        assert_eq!(l.entries[2].repo, Some(true));
        assert_eq!(l.entries[1].repo, None);
        assert!(l.entries.iter().all(|e| e.dir));
        assert_eq!(l.parent.as_deref(), t.0.parent().map(|p| p.display().to_string()).as_deref());
        let json = serde_json::to_value(&l.entries[0]).unwrap();
        assert!(json.get("repo").is_none() && json["dir"] == true);
    }

    #[test]
    fn invalid_and_missing_paths() {
        let t = TempDir::new("fs-bad");
        assert!(matches!(list("relative/dir"), Err(FsError::Invalid(_))));
        assert!(matches!(list(&t.0.join("nope").display().to_string()), Err(FsError::NotFound(_))));
        std::fs::write(t.0.join("f"), "x").unwrap();
        assert!(matches!(list(&t.0.join("f").display().to_string()), Err(FsError::Invalid(_))));
    }

    #[test]
    fn mkdir_creates_once() {
        let t = TempDir::new("fs-mkdir");
        let p = t.0.join("a").join("b").display().to_string();
        assert_eq!(mkdir(&p).unwrap(), p);
        assert!(t.0.join("a").join("b").is_dir());
        assert!(matches!(mkdir(&p), Err(FsError::Exists(_))));
        assert!(matches!(mkdir("rel"), Err(FsError::Invalid(_))));
        let up = format!("{}{sep}a{sep}..{sep}c", t.0.display(), sep = std::path::MAIN_SEPARATOR);
        assert!(matches!(mkdir(&up), Err(FsError::Invalid(_))));
    }
}
