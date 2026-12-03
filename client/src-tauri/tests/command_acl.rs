//! 每个注册到 generate_handler! 的命令都必须在 build.rs 的 COMMANDS 里声明权限、并在 capabilities/*.json 授权，
//! 否则前端调用会报「Command xxx not allowed by ACL」（只在真机运行时才暴露，编译和单测都发现不了）。
use std::collections::BTreeSet;

fn read(rel: &str) -> String {
    std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(rel)).unwrap()
}

fn handler_commands(lib: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut rest = lib;
    while let Some(i) = rest.find("generate_handler![") {
        let body = &rest[i + "generate_handler![".len()..];
        let end = body.find(']').unwrap();
        for item in body[..end].split(',') {
            // 去掉注释行，取最后一个记号（跳过 #[cfg(...)] 这类属性前缀）
            let code = item.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join(" ");
            let Some(name) = code.split_whitespace().last() else { continue };
            if name.ends_with(']') {
                continue;
            }
            out.insert(name.rsplit("::").next().unwrap().trim().to_string());
        }
        rest = &body[end..];
    }
    out
}

#[test]
fn every_handler_command_has_acl_permission() {
    let cmds = handler_commands(&read("src/lib.rs"));
    assert!(cmds.len() > 10, "没解析到 generate_handler! 里的命令：{cmds:?}");
    let build = read("build.rs");
    // 权限可以在任一 capability 里授予（扫码覆盖层在 qrscan.json，远程页在 remote*.json）
    let caps: String = std::fs::read_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities"))
        .unwrap()
        .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
        .collect();
    let mut missing = Vec::new();
    for c in &cmds {
        // #[tauri::command(rename = "...")] 的命令按改名后的名字授权
        let c = &match c.as_str() {
            "components_status_cmd" => "components_status".to_string(),
            other => other.to_string(),
        };
        if !build.contains(&format!("\"{c}\"")) {
            missing.push(format!("build.rs COMMANDS 缺 {c}"));
        }
        let perm = format!("\"allow-{}\"", c.replace('_', "-"));
        if !caps.contains(&perm) {
            missing.push(format!("capabilities/*.json 都没有授予 {perm}"));
        }
    }
    assert!(missing.is_empty(), "{}", missing.join("\n"));
}
