// 通用面板独立窗口（网页端见 web/src/ui/popout/）：服务端页面经 titlebar.js 的
// __cosyeePanelWindow 调 panel_window 命令，在这里开一个加载同一个服务端 /?panel=<name> 的独立窗口。
// 窗口 label 固定为 `panel-<name>`，不在任何 capabilities/*.json 里，调不到任何 Tauri 命令；
// 用系统标题栏（不注入 titlebar.js），导航限制在同源，不设 parent（可拖到主窗口外 / 跨屏）。
// 两个窗口之间的消息由页面自己走 BroadcastChannel（`cosyee-panel-<name>`）。
use std::collections::BTreeMap;
use tauri::{AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LABEL_PREFIX: &str = "panel-";
const DEFAULT_WIDTH: f64 = 1100.0;
const DEFAULT_HEIGHT: f64 = 780.0;
const DEFAULT_MIN_WIDTH: f64 = 480.0;
const DEFAULT_MIN_HEIGHT: f64 = 360.0;
const MAX_URL_LEN: usize = 8192;
const MAX_QUERY_PAIRS: usize = 32;
const MAX_QUERY_VAL_LEN: usize = 2048;

/// 面板名：^[a-z][a-z0-9-]{0,31}$
pub(crate) fn is_valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..].iter().all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// 额外查询参数键名：^[a-zA-Z][a-zA-Z0-9_-]{0,31}$，且不允许覆盖保留键 `panel`
pub(crate) fn is_valid_query_key(key: &str) -> bool {
    if key == "panel" {
        return false;
    }
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn clamp_dim(val: Option<f64>, default: f64, lo: f64, hi: f64) -> f64 {
    match val {
        Some(v) if v.is_finite() => v.clamp(lo, hi),
        _ => default,
    }
}

pub(crate) fn clamp_bounds(
    width: Option<f64>,
    height: Option<f64>,
    min_width: Option<f64>,
    min_height: Option<f64>,
) -> (f64, f64, f64, f64) {
    let w = clamp_dim(width, DEFAULT_WIDTH, 320.0, 3840.0);
    let h = clamp_dim(height, DEFAULT_HEIGHT, 240.0, 2160.0);
    let min_w = clamp_dim(min_width, DEFAULT_MIN_WIDTH, 240.0, 1920.0).min(w);
    let min_h = clamp_dim(min_height, DEFAULT_MIN_HEIGHT, 200.0, 1440.0).min(h);
    (w, h, min_w, min_h)
}

/// 拼出与主窗口同源的 /?panel=<name>（可带额外 query 参数，键名校验、值自动 URL 编码）
pub(crate) fn panel_url(
    main: &Url,
    name: &str,
    query: Option<&BTreeMap<String, String>>,
) -> Result<Url, String> {
    if !is_valid_name(name) {
        return Err("无效的面板窗口名称".into());
    }
    if !matches!(main.scheme(), "http" | "https") {
        return Err("只能从服务端页面打开面板独立窗口".into());
    }
    let mut u = Url::parse(&format!("{}/", main.origin().ascii_serialization()))
        .map_err(|_| "面板窗口地址无效".to_string())?;
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("panel", name);
        if let Some(map) = query {
            if map.len() > MAX_QUERY_PAIRS {
                return Err("查询参数过多".into());
            }
            for (k, v) in map {
                if !is_valid_query_key(k) {
                    return Err(format!("无效的查询参数名：{k}"));
                }
                if v.len() > MAX_QUERY_VAL_LEN {
                    return Err(format!("查询参数过长：{k}"));
                }
                q.append_pair(k, v);
            }
        }
    }
    if u.as_str().len() > MAX_URL_LEN {
        return Err("面板窗口地址太长".into());
    }
    Ok(u)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn panel_window<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    name: String,
    action: String,
    query: Option<BTreeMap<String, String>>,
    title: Option<String>,
    width: Option<f64>,
    height: Option<f64>,
    min_width: Option<f64>,
    min_height: Option<f64>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能在主窗口里打开面板独立窗口".into());
    }
    if !is_valid_name(&name) {
        return Err("无效的面板窗口名称".into());
    }
    match action.as_str() {
        "close" => {
            close(&app, &name);
            Ok(())
        }
        "open" => {
            let main_url = window.url().map_err(|e| e.to_string())?;
            let target = panel_url(&main_url, &name, query.as_ref())?;
            let bounds = clamp_bounds(width, height, min_width, min_height);
            let win_title = title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(120).collect::<String>())
                .unwrap_or_else(|| "Cosyee".to_string());
            open(&app, &name, target, &win_title, bounds)
        }
        _ => Err("未知操作".into()),
    }
}

fn open<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    target: Url,
    title: &str,
    (w, h, min_w, min_h): (f64, f64, f64, f64),
) -> Result<(), String> {
    let label = format!("{LABEL_PREFIX}{name}");
    if let Some(existing) = app.get_webview_window(&label) {
        let same_origin = existing.url().is_ok_and(|u| u.origin() == target.origin());
        if same_origin {
            // 已经开着：只切到前面，不重载页面（新参数由前端经 BroadcastChannel 处理）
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
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(target))
        .title(title)
        .inner_size(w, h)
        .min_inner_size(min_w, min_h)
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
    // macOS 下载存进「下载」目录（WKWebView 没有下载处理时会直接取消）
    #[cfg(target_os = "macos")]
    let builder = builder.on_download(crate::download::handle);
    // Windows 上 WebView2 要求同进程内所有窗口的 additional_browser_arguments（含 --proxy-server）保持一致，
    // 否则创建第二个窗口会失败；远程服务器也要经这个代理才能连上。
    let builder = crate::webview_net::apply(builder);
    builder.build().map_err(|e| format!("无法打开面板独立窗口：{e}"))?;
    Ok(())
}

/// 关掉指定面板的独立窗口
pub(crate) fn close<R: Runtime>(app: &AppHandle<R>, name: &str) {
    let label = format!("{LABEL_PREFIX}{name}");
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.close();
    }
}

/// 关掉所有面板独立窗口（主窗口关闭时）
pub(crate) fn close_all<R: Runtime>(app: &AppHandle<R>) {
    for (label, w) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) {
            let _ = w.close();
        }
    }
}

/// 主窗口去了另一台服务器：关掉所有连着旧服务器的面板独立窗口
pub(crate) fn close_all_if_other_origin<R: Runtime>(app: &AppHandle<R>, main: &Url) {
    for (label, w) in app.webview_windows() {
        if label.starts_with(LABEL_PREFIX) && w.url().is_ok_and(|u| u.origin() != main.origin()) {
            let _ = w.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{clamp_bounds, is_valid_name, is_valid_query_key, panel_url};
    use std::collections::BTreeMap;
    use tauri::Url;

    #[test]
    fn name_validation() {
        assert!(is_valid_name("mail"));
        assert!(is_valid_name("a"));
        assert!(is_valid_name("file-preview-2"));
        assert!(is_valid_name(&format!("a{}", "b".repeat(31))));
        assert!(!is_valid_name(""));
        assert!(!is_valid_name("Mail"));
        assert!(!is_valid_name("1mail"));
        assert!(!is_valid_name("-mail"));
        assert!(!is_valid_name("mail_box"));
        assert!(!is_valid_name("mail/x"));
        assert!(!is_valid_name(&format!("a{}", "b".repeat(32))));
    }

    #[test]
    fn query_key_validation() {
        assert!(is_valid_query_key("message"));
        assert!(is_valid_query_key("tab_1"));
        assert!(is_valid_query_key("sub-id"));
        assert!(!is_valid_query_key("panel"));
        assert!(!is_valid_query_key(""));
        assert!(!is_valid_query_key("1abc"));
        assert!(!is_valid_query_key("a=b"));
    }

    #[test]
    fn panel_url_same_origin_and_encoded_query() {
        let main = Url::parse("http://100.64.0.2:7878/some/path?x=1#frag").unwrap();
        let u1 = panel_url(&main, "mail", None).unwrap();
        assert_eq!(u1.as_str(), "http://100.64.0.2:7878/?panel=mail");
        assert_eq!(u1.origin(), main.origin());

        let mut q = BTreeMap::new();
        q.insert("message".into(), "a1:1:1000".into());
        let u2 = panel_url(&main, "mail", Some(&q)).unwrap();
        assert_eq!(u2.as_str(), "http://100.64.0.2:7878/?panel=mail&message=a1%3A1%3A1000");

        let mut q2 = BTreeMap::new();
        q2.insert("q".into(), "a & b = ?".into());
        let u3 = panel_url(&main, "mail", Some(&q2)).unwrap();
        assert_eq!(
            u3.query_pairs().find(|(k, _)| k == "q").map(|(_, v)| v.into_owned()),
            Some("a & b = ?".to_string())
        );
    }

    #[test]
    fn panel_url_rejects_bad_inputs() {
        let home = Url::parse("tauri://localhost/index.html").unwrap();
        assert!(panel_url(&home, "mail", None).is_err());

        let main = Url::parse("https://example.com/").unwrap();
        assert!(panel_url(&main, "BadName", None).is_err());

        let mut bad_key = BTreeMap::new();
        bad_key.insert("panel".into(), "other".into());
        assert!(panel_url(&main, "mail", Some(&bad_key)).is_err());

        let mut long_val = BTreeMap::new();
        long_val.insert("message".into(), "a".repeat(2049));
        assert!(panel_url(&main, "mail", Some(&long_val)).is_err());
    }

    #[test]
    fn bounds_clamping() {
        assert_eq!(clamp_bounds(None, None, None, None), (1100.0, 780.0, 480.0, 360.0));
        assert_eq!(clamp_bounds(Some(100.0), Some(9999.0), Some(500.0), Some(50.0)), (320.0, 2160.0, 320.0, 200.0));
        assert_eq!(clamp_bounds(Some(f64::NAN), Some(f64::INFINITY), None, None), (1100.0, 780.0, 480.0, 360.0));
    }
}
