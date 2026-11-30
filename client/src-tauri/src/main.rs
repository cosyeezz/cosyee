// Windows 发布版不弹控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(desktop)]
    {
        let has = |flag: &str| std::env::args_os().skip(1).any(|a| a == flag);
        if has("--daemon-stop") {
            std::process::exit(cosyee_client_lib::stop_daemon());
        }
        if has("--daemon") {
            return cosyee_client_lib::run_daemon();
        }
    }
    cosyee_client_lib::run()
}
