// 内置浏览器的独立窗口（网页端见 web/src/ui/browser/popout.ts）：服务端页面经 titlebar.js 的
// __cosyeeBrowserWindow 调 browser_window 命令，在这里开一个加载同一个服务端 /?browser=1 的窗口。
// 窗口 label 固定为 `browser`，不在任何 capabilities/*.json 里，调不到任何 Tauri 命令；
// 用系统标题栏（不注入 titlebar.js），导航限制在同源。两个窗口之间的消息由页面自己走 BroadcastChannel。
use tauri::{AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LABEL: &str = "browser";

/// 只接受和主窗口当前页面同源的 /?browser=1（可带 open=要打开的网址），没有用户信息和 #片段
pub(crate) fn popout_url(main: &Url, requested: &str) -> Result<Url, String> {
    if requested.len() > 8192 {
        return Err("地址太长".into());
    }
    if !matches!(main.scheme(), "http" | "https") {
        return Err("只能从服务端页面打开内置浏览器窗口".into());
    }
    let u = Url::parse(requested).map_err(|_| "内置浏览器窗口地址无效".to_string())?;
    let ok = u.origin() == main.origin()
        && u.username().is_empty()
        && u.password().is_none()
        && u.path() == "/"
        && u.fragment().is_none()
        && u.query_pairs().any(|(k, v)| k == "browser" && v == "1");
    if ok {
        Ok(u)
    } else {
        Err("内置浏览器窗口地址不在允许范围内".into())
    }
}

#[tauri::command]
pub async fn browser_window<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    action: String,
    url: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能在主窗口里打开内置浏览器窗口".into());
    }
    match action.as_str() {
        "close" => {
            close(&app);
            Ok(())
        }
        "open" => {
            let main_url = window.url().map_err(|e| e.to_string())?;
            let target = popout_url(&main_url, url.as_deref().unwrap_or_default())?;
            open(&app, target)
        }
        _ => Err("未知操作".into()),
    }
}

fn open<R: Runtime>(app: &AppHandle<R>, target: Url) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(LABEL) {
        let same_origin = existing.url().is_ok_and(|u| u.origin() == target.origin());
        if same_origin {
            // 已经开着：只切到前面，不换地址（链接由页面经 BroadcastChannel 转过去）
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            return Ok(());
        }
        // 主窗口换了服务器：旧窗口销毁重建
        let _ = existing.destroy();
    }
    let allowed = target.origin();
    let allowed_new_win = allowed.clone();
    let handle = app.clone();
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(target))
        .title("内置浏览器 · Cosyee")
        .inner_size(1200.0, 820.0)
        .min_inner_size(480.0, 360.0)
        .decorations(true)
        .background_color(tauri::window::Color(20, 18, 16, 255))
        .on_navigation(move |u| u.origin() == allowed)
        .on_new_window(move |url, _features| {
            use tauri_plugin_opener::OpenerExt;
            if matches!(url.scheme(), "http" | "https") && url.origin() != allowed_new_win {
                let _ = handle.opener().open_url(url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        });
    // Windows 上 WebView2 要求同进程内所有窗口的 additional_browser_arguments（含 --proxy-server）保持一致，
    // 否则创建第二个窗口会失败；远程服务器也要经这个代理才能连上。
    let builder = if let Some(proxy_url) = crate::tailnet::proxy_url() {
        builder.proxy_url(proxy_url)
    } else {
        builder
    };
    builder.build().map_err(|e| format!("无法打开内置浏览器窗口：{e}"))?;
    Ok(())
}

/// 关掉独立窗口（主窗口关闭、主动停靠回去时）
pub(crate) fn close<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.close();
    }
}

/// 主窗口去了另一台服务器：独立窗口还连着旧的，关掉
pub(crate) fn close_if_other_origin<R: Runtime>(app: &AppHandle<R>, main: &Url) {
    if let Some(w) = app.get_webview_window(LABEL) {
        if w.url().is_ok_and(|u| u.origin() != main.origin()) {
            let _ = w.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::popout_url;
    use tauri::Url;

    #[test]
    fn popout_url_same_origin_only() {
        let main = Url::parse("http://100.64.0.2:7878/").unwrap();
        assert!(popout_url(&main, "http://100.64.0.2:7878/?browser=1").is_ok());
        assert!(popout_url(&main, "http://100.64.0.2:7878/?browser=1&open=https%3A%2F%2Fexample.com%2F").is_ok());
        assert!(popout_url(&main, "http://100.64.0.2:7879/?browser=1").is_err());
        assert!(popout_url(&main, "https://100.64.0.2:7878/?browser=1").is_err());
        assert!(popout_url(&main, "http://evil.example/?browser=1").is_err());
        assert!(popout_url(&main, "http://100.64.0.2:7878/admin?browser=1").is_err());
        assert!(popout_url(&main, "http://100.64.0.2:7878/").is_err());
        assert!(popout_url(&main, "http://100.64.0.2:7878/?browser=1#x").is_err());
        assert!(popout_url(&main, "http://u:p@100.64.0.2:7878/?browser=1").is_err());
        assert!(popout_url(&main, "not a url").is_err());
    }

    #[test]
    fn popout_url_rejects_local_pages() {
        let home = Url::parse("tauri://localhost/index.html").unwrap();
        assert!(popout_url(&home, "tauri://localhost/?browser=1").is_err());
    }
}
