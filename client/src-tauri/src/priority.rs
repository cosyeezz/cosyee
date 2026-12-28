//! Windows 进程调度。只操作自有句柄或当前 WebView2 环境报告的进程。
//! High / AboveNormal 不会让普通 CreateProcess 子进程继承高优先级。
use std::{os::windows::io::AsRawHandle, process::Child};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, ProcessInfosChangedEventHandler};
use windows::{
    core::{Interface, PWSTR},
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE},
        System::SystemInformation::GetSystemTimePreciseAsFileTime,
        System::Threading::{
            GetCurrentProcess, GetPriorityClass, GetProcessTimes, OpenProcess,
            QueryFullProcessImageNameW, SetPriorityClass, ABOVE_NORMAL_PRIORITY_CLASS,
            HIGH_PRIORITY_CLASS, PROCESS_CREATION_FLAGS, PROCESS_NAME_WIN32,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION,
        },
    },
};

fn set(handle: HANDLE, class: PROCESS_CREATION_FLAGS) {
    // 旧运行时、权限不足和进程退出都不应阻止窗口或服务启动。
    unsafe {
        if GetPriorityClass(handle) != class.0 {
            let _ = SetPriorityClass(handle, class);
        }
    }
}

pub fn daemon() {
    set(unsafe { GetCurrentProcess() }, ABOVE_NORMAL_PRIORITY_CLASS);
}

pub fn background(child: &Child) {
    set(HANDLE(child.as_raw_handle()), ABOVE_NORMAL_PRIORITY_CLASS);
}

fn class_for(kind: COREWEBVIEW2_PROCESS_KIND) -> Option<PROCESS_CREATION_FLAGS> {
    match kind {
        COREWEBVIEW2_PROCESS_KIND_RENDERER => Some(HIGH_PRIORITY_CLASS),
        COREWEBVIEW2_PROCESS_KIND_BROWSER
        | COREWEBVIEW2_PROCESS_KIND_GPU
        | COREWEBVIEW2_PROCESS_KIND_UTILITY
        | COREWEBVIEW2_PROCESS_KIND_SANDBOX_HELPER
        | COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER
        | COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN => Some(ABOVE_NORMAL_PRIORITY_CLASS),
        _ => None,
    }
}

fn apply_webview(info: &ICoreWebView2ProcessInfo, snapshot: FILETIME) -> windows::core::Result<()> {
    let mut pid = 0;
    let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
    unsafe {
        info.ProcessId(&mut pid)?;
        info.Kind(&mut kind)?;
        let Some(class) = class_for(kind) else {
            return Ok(());
        };
        if pid <= 0 {
            return Ok(());
        }
        let handle = OpenProcess(
            PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION,
            false,
            pid as u32,
        )?;
        // 同名 WebView2 也可能复用 PID。只接受在快照前已存在、映像匹配的句柄。
        let mut created = FILETIME::default();
        let [mut exit, mut kernel, mut user] = [FILETIME::default(); 3];
        let time = |t: FILETIME| (t.dwHighDateTime, t.dwLowDateTime);
        let mut path = [0u16; 1024];
        let mut len = path.len() as u32;
        if GetProcessTimes(handle, &mut created, &mut exit, &mut kernel, &mut user).is_ok()
            && time(created) <= time(snapshot)
            && QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut len,
            )
            .is_ok()
            && String::from_utf16_lossy(&path[..len as usize])
                .rsplit('\\')
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("msedgewebview2.exe"))
        {
            set(handle, class);
        }
        let _ = CloseHandle(handle);
    }
    Ok(())
}

fn refresh(env: &ICoreWebView2Environment8) -> windows::core::Result<()> {
    unsafe {
        let snapshot = GetSystemTimePreciseAsFileTime();
        let list = env.GetProcessInfos()?;
        let mut count = 0;
        list.Count(&mut count)?;
        for i in 0..count {
            if let Ok(info) = list.GetValueAtIndex(i) {
                let _ = apply_webview(&info, snapshot);
            }
        }
    }
    Ok(())
}

pub fn desktop() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    set(unsafe { GetCurrentProcess() }, HIGH_PRIORITY_CLASS);
    tauri::plugin::Builder::new("process-priority")
        .on_webview_ready(|webview| {
            let _ = webview.with_webview(|view| {
                let Ok(env) = view.environment().cast::<ICoreWebView2Environment8>() else {
                    return;
                };
                // 环境持有回调，回调不捕获环境或窗口，避免循环引用。先订阅再读初始快照。
                let handler = ProcessInfosChangedEventHandler::create(Box::new(|sender, _| {
                    if let Some(sender) = sender {
                        if let Ok(env) = sender.cast::<ICoreWebView2Environment8>() {
                            let _ = refresh(&env);
                        }
                    }
                    Ok(())
                }));
                let mut token = 0;
                unsafe {
                    let _ = env.add_ProcessInfosChanged(&handler, &mut token);
                }
                let _ = refresh(&env);
            });
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_applies_to_own_child() {
        use std::process::{Command, Stdio};
        // 空 stdin 让独立子进程等待；关闭管道后立即退出，不改测试宿主的调度等级。
        let mut child = Command::new("cmd.exe")
            .args(["/d", "/q", "/c", "set /p COSYEE_WAIT="])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        background(&child);
        let actual = unsafe { GetPriorityClass(HANDLE(child.as_raw_handle())) };
        child.wait().unwrap(); // wait 会先关闭 stdin
        assert_eq!(actual, ABOVE_NORMAL_PRIORITY_CLASS.0);
    }

    #[test]
    fn only_renderers_get_high_priority() {
        assert_eq!(
            class_for(COREWEBVIEW2_PROCESS_KIND_RENDERER),
            Some(HIGH_PRIORITY_CLASS)
        );
        for kind in [
            COREWEBVIEW2_PROCESS_KIND_BROWSER,
            COREWEBVIEW2_PROCESS_KIND_GPU,
            COREWEBVIEW2_PROCESS_KIND_UTILITY,
        ] {
            assert_eq!(class_for(kind), Some(ABOVE_NORMAL_PRIORITY_CLASS));
        }
        assert_eq!(class_for(COREWEBVIEW2_PROCESS_KIND(-1)), None);
    }
}
