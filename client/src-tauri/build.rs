fn main() {
    // tauri 的 macos-proxy feature 会让 wry 用 extern "C" 链接 Network.framework 里 macOS 14 才有的
    // nw_proxy_config_create_*。Rust 的 extern 声明不带可用性标注，默认是强符号，macOS 10.15–13 上
    // dyld 加载时就会因找不到符号而起不来。整体弱链接 Network.framework：旧系统上这些符号为空，
    // 而运行时只在 macOS 14+ 才会设置 proxy_url（见 tailnet::platform 检查），不会被调用。
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg=-Wl,-weak_framework,Network");
    }
    // 声明了 app manifest 之后，所有自定义命令都要有权限才能被前端调用（默认「全放行」不再生效）。
    // 每个命令生成一个 `allow-<命令名>` 权限：default.json 给本地页面全量授权，
    // remote.json 给桌面端远程（服务端）页面授权 allow-qr-scan-screen / allow-browser-window / allow-open-external，
    // remote-mobile.json 给移动端远程页面授权 allow-open-external。
    const COMMANDS: &[&str] = &[
        "probe",
        "set_servers",
        "open_external",
        "app_version",
        "app_update_check",
        "app_update_install",
        "app_update_progress",
        "app_open_url",
        "tailnet_status",
        "tailnet_peers",
        "tailnet_check",
        "tailnet_install",
        "tailnet_uninstall",
        "tailnet_set_enabled",
        "tailnet_login",
        "tailnet_logout",
        "tailnet_restart",
        "tailnet_log",
        "tailnet_unified_status",
        "tailnet_unified_login",
        "tailnet_unified_logout",
        "tailnet_unified_install",
        "tailnet_unified_peers",
        "tailnet_unified_check",
        "tailnet_unified_start",
        "tailnet_system_status",
        "tailnet_system_install",
        "tailnet_system_uninstall",
        "tailnet_system_login",
        "app_relaunch",
        "local_status",
        "local_log",
        "local_install",
        "local_start",
        "local_stop",
        "server_latest",
        "kiro_admin",
        "kiro_tailnet",
        "kiro_tailnet_rotate",
        "kiro_tailnet_set",
        "codebuddy_gateway",
        "codebuddy_gateway_rotate",
        "codebuddy_gateway_set",
        "components_status",
        "components_summary",
        "component_check",
        "component_update",
        "component_auto",
        "component_part_install",
        "component_part_enable",
        "component_part_level",
        "component_part_login",
        "component_service",
        "component_log",
        // 屏幕扫码：qr_scan_screen 给服务端页面（经 titlebar.js 桥接），qr_overlay_* 只给扫码覆盖层窗口
        "qr_scan_screen",
        "qr_overlay_init",
        "qr_overlay_ready",
        "qr_overlay_crop",
        "qr_overlay_complete",
        "qr_overlay_cancel",
        // 内置浏览器与通用面板独立窗口：给服务端页面（经 titlebar.js 桥接），只能从主窗口调
        "browser_window",
        "panel_window",
        // 本机远程连接转发：仅桌面服务端页面（经 titlebar.js 桥接），转发到本机 127.0.0.1:7878
        "local_remote",
        "local_send_files",
        // 本机管理（manage / pick_folder 仅桌面）和远程管理（桌面与手机）：只给本地页面，不进 remote.json
        "manage",
        "pick_folder",
        "remote_manage",
        // 关闭主窗口时 Tailscale 偏好与决策（仅桌面本地页面）
        "get_close_pref",
        "set_close_pref",
        "window_close_decide",
        // 标题栏工具箱布局持久化（仅桌面，供客户端外壳脚本在服务端页面读写）
        "toolbox_layout_get",
        "toolbox_layout_set",
    ];
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("tauri-build 失败");
}
