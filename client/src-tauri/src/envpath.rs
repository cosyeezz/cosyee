// 子进程（node / npm / git / gh）用的 PATH。守护进程开机自启、长期运行，它继承到的 PATH 可能过时
// （启动之后才装 Node）或者很短（macOS 的 LaunchAgent），所以每次起子进程前重新拼一份。
use std::ffi::{OsStr, OsString};
#[cfg(any(unix, test))]
use std::path::Path;
use std::path::PathBuf;

/// 起子进程时要设的 PATH；None 表示沿用本进程的
pub fn child_path() -> Option<OsString> {
    #[cfg(windows)]
    return windows_path();
    #[cfg(unix)]
    return unix_path();
    #[cfg(not(any(windows, unix)))]
    return None;
}

/// 按先后顺序合并目录并去重；一个目录都没有返回 None
fn merge(entries: impl IntoIterator<Item = PathBuf>) -> Option<OsString> {
    let mut seen = std::collections::HashSet::new();
    let unique: Vec<PathBuf> = entries
        .into_iter()
        .filter(|p| {
            let mut key = p.to_string_lossy().trim_end_matches(['/', '\\']).to_string();
            if cfg!(windows) {
                key = key.to_lowercase();
            }
            !p.as_os_str().is_empty() && seen.insert(key)
        })
        .collect();
    if unique.is_empty() {
        return None;
    }
    std::env::join_paths(unique).ok()
}

fn split(list: &OsStr) -> Vec<PathBuf> {
    std::env::split_paths(list).collect()
}

// ───────────── Windows：读注册表里的当前值 ─────────────

/// 展开 %VAR%（变量值里还可以再引用变量）；查不到的原样保留
#[cfg(any(windows, test))]
fn expand(text: &str, lookup: &dyn Fn(&str) -> Option<String>, depth: u8) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('%') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let name = &after[..end];
        match (!name.is_empty() && depth > 0).then(|| lookup(name)).flatten() {
            Some(value) => {
                out.push_str(&expand(&value, lookup, depth - 1));
                rest = &after[end + 1..];
            }
            // 后一个 % 可能是下一个变量的开头
            None => {
                out.push('%');
                out.push_str(name);
                rest = &after[end..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// 系统 Path、用户 Path（Windows 自己也是这个顺序），再接上本进程 PATH 里多出来的目录
#[cfg(windows)]
fn windows_path() -> Option<OsString> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;
    let user = RegKey::predef(HKEY_CURRENT_USER).open_subkey("Environment").ok();
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
        .ok();
    let value = |key: &Option<RegKey>, name: &str| key.as_ref()?.get_value::<String, _>(name).ok();
    // 新装的工具（如 nvm-windows）会同时新增 Path 里引用的变量，所以先查注册表
    let lookup = |name: &str| {
        value(&user, name)
            // 系统项里的 USERNAME 是 SYSTEM，要用本进程的
            .or_else(|| if name.eq_ignore_ascii_case("USERNAME") { None } else { value(&machine, name) })
            .or_else(|| std::env::var(name).ok())
    };
    let mut entries = Vec::new();
    for raw in [value(&machine, "Path"), value(&user, "Path")].into_iter().flatten() {
        entries.extend(split(OsStr::new(&expand(&raw, &lookup, 5))));
    }
    entries.extend(split(&std::env::var_os("PATH").unwrap_or_default()));
    merge(entries)
}

// ───────────── macOS / Linux ─────────────

/// 从 Dock / launchd 启动时拿不到 shell 里配置的 PATH（nvm、Homebrew 等），从登录 shell 取一次
#[cfg(unix)]
fn shell_path() -> Option<&'static str> {
    use std::process::{Command, Stdio};
    static P: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    P.get_or_init(|| {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let out = Command::new(shell)
            .args(["-ilc", "printf '__COSYEE_PATH__%s__COSYEE_PATH__' \"$PATH\""])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        let s = String::from_utf8_lossy(&out.stdout).into_owned();
        let mut parts = s.split("__COSYEE_PATH__");
        parts.next()?;
        Some(parts.next()?.trim().to_string())
    })
    .as_deref()
}

#[cfg(unix)]
fn unix_path() -> Option<OsString> {
    let mut entries = Vec::new();
    if let Some(p) = shell_path() {
        entries.extend(split(OsStr::new(p)));
    }
    entries.extend(split(&std::env::var_os("PATH").unwrap_or_default()));
    // 登录 shell 没取到、或者工具是后来装的：补上常见安装位置（排在最后，不盖过用户的配置）
    let var = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    entries.extend(tool_dirs(&crate::config::user_home(), &var));
    merge(entries)
}

/// Volta、fnm、nvm、Homebrew 常见的可执行目录，只返回存在的
#[cfg(any(unix, test))]
fn tool_dirs(home: &Path, var: &dyn Fn(&str) -> Option<PathBuf>) -> Vec<PathBuf> {
    let mut dirs = vec![var("VOLTA_HOME").unwrap_or_else(|| home.join(".volta")).join("bin")];
    let fnm = [
        var("FNM_DIR"),
        Some(home.join(".local/share/fnm")),
        Some(home.join("Library/Application Support/fnm")),
        Some(home.join(".fnm")),
    ];
    dirs.extend(fnm.into_iter().flatten().map(|d| d.join("aliases/default/bin")));
    dirs.extend(nvm_bin(&var("NVM_DIR").unwrap_or_else(|| home.join(".nvm"))));
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    dirs.retain(|d| d.is_dir());
    dirs
}

/// nvm 没有指向默认版本的固定目录：按 alias/default 里的版本号挑，认不出来就用最新的
#[cfg(any(unix, test))]
fn nvm_bin(nvm: &Path) -> Option<PathBuf> {
    let versions = nvm.join("versions").join("node");
    let mut installed: Vec<(Vec<u64>, String)> = std::fs::read_dir(&versions)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let numbers: Option<Vec<u64>> = name.strip_prefix('v')?.split('.').map(|n| n.parse().ok()).collect();
            Some((numbers?, name))
        })
        .filter(|(_, name)| versions.join(name).join("bin").is_dir())
        .collect();
    installed.sort();
    let wanted: Option<Vec<u64>> = std::fs::read_to_string(nvm.join("alias").join("default"))
        .ok()
        .and_then(|s| s.trim().trim_start_matches('v').split('.').map(|n| n.parse().ok()).collect());
    let chosen = wanted
        .and_then(|w| installed.iter().rev().find(|(v, _)| v.starts_with(&w)))
        .or_else(|| installed.last())?;
    Some(versions.join(&chosen.1).join("bin"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::testutil::TempDir;

    #[test]
    fn percent_variables_are_expanded() {
        let lookup = |name: &str| match name.to_ascii_uppercase().as_str() {
            "ROOT" => Some(r"C:\Win".to_string()),
            "NVM_SYMLINK" => Some(r"%Root%\nodejs".to_string()),
            "LOOP" => Some("%LOOP%".to_string()),
            _ => None,
        };
        let run = |s: &str| expand(s, &lookup, 5);
        assert_eq!(run(r"%Root%\System32;%NVM_SYMLINK%"), r"C:\Win\System32;C:\Win\nodejs");
        assert_eq!(run(r"%MISSING%\bin;%root%"), r"%MISSING%\bin;C:\Win");
        assert_eq!(run("100%;%%;a%b"), "100%;%%;a%b");
        assert_eq!(run("50%%Root%"), r"50%C:\Win");
        assert_eq!(run("%LOOP%"), "%LOOP%", "自引用不会无限展开");
    }

    #[test]
    fn merge_keeps_order_and_drops_duplicates() {
        let (a, b) = if cfg!(windows) { (r"C:\a", r"C:\b") } else { ("/a", "/b") };
        let with_slash = format!("{a}{}", std::path::MAIN_SEPARATOR);
        let merged = merge([a, b, "", with_slash.as_str(), b].map(PathBuf::from)).unwrap();
        assert_eq!(split(&merged), [a, b].map(PathBuf::from));
        assert_eq!(merge([]), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_path_comes_from_registry_and_is_expanded() {
        let dirs = split(&child_path().unwrap());
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        let system = system.to_string_lossy().to_lowercase();
        assert!(dirs.iter().any(|d| d.to_string_lossy().trim_end_matches('\\').to_lowercase() == system), "{dirs:?}");
        // 本进程 PATH 里的目录一个不少
        for d in split(&std::env::var_os("PATH").unwrap()).iter().filter(|d| !d.as_os_str().is_empty()) {
            let want = d.to_string_lossy().trim_end_matches(['/', '\\']).to_lowercase();
            assert!(dirs.iter().any(|x| x.to_string_lossy().trim_end_matches(['/', '\\']).to_lowercase() == want), "{d:?}");
        }
    }

    #[test]
    fn unix_tool_dirs_only_existing_ones() {
        let home = TempDir::new("toolhome");
        let make = |rel: &str| std::fs::create_dir_all(home.0.join(rel)).unwrap();
        let found = || {
            let mut dirs = tool_dirs(&home.0, &|_| None);
            dirs.retain(|d| d.starts_with(&home.0));
            dirs
        };
        assert!(found().is_empty());
        for v in ["v18.20.1", "v20.9.0", "v20.11.1", "v22.1.0"] {
            make(&format!(".nvm/versions/node/{v}/bin"));
        }
        make(".volta/bin");
        make("Library/Application Support/fnm/aliases/default/bin");
        let at = |rel: &str| home.0.join(rel);
        let all = found();
        assert_eq!(all.len(), 3, "{all:?}");
        assert_eq!(all[0], at(".volta").join("bin"));
        assert_eq!(all[2], at(".nvm/versions/node/v22.1.0").join("bin"), "没有默认别名时用最新版");
        make(".nvm/alias");
        std::fs::write(at(".nvm/alias/default"), "20\n").unwrap();
        assert_eq!(found()[2], at(".nvm/versions/node/v20.11.1").join("bin"));
        std::fs::write(at(".nvm/alias/default"), "lts/*\n").unwrap();
        assert_eq!(found()[2], at(".nvm/versions/node/v22.1.0").join("bin"));
        // 环境变量指定的位置优先于默认位置
        make("custom-volta/bin");
        let var = |name: &str| (name == "VOLTA_HOME").then(|| at("custom-volta"));
        assert_eq!(tool_dirs(&home.0, &var)[0], at("custom-volta").join("bin"));
    }
}
