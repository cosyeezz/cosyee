use crate::http_client;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Url;

type Response = ureq::http::Response<ureq::Body>;
type Session = Arc<dyn Fn() -> Server + Send + Sync>;
static CURRENT: Mutex<Option<Session>> = Mutex::new(None);

pub struct Server {
    origin: Url,
    cookie: Option<String>,
}

// 更新按钮在列表页。保留最近访问的服务，实际下载时再读取 HttpOnly Cookie。
pub fn remember<R: tauri::Runtime>(window: tauri::WebviewWindow<R>, url: Url, servers: &str) {
    let Some(host) = url.host_str() else { return };
    let saved = serde_json::from_str::<Vec<serde_json::Value>>(servers).unwrap_or_default();
    if !crate::tailnet::proxy::should_route_via_tailnet(host)
        && !saved.iter().any(|item| {
            item["url"]
                .as_str()
                .and_then(|s| Url::parse(s).ok())
                .is_some_and(|u| u.origin() == url.origin())
        })
    {
        return;
    }
    let Ok(origin) = Url::parse(&url.origin().ascii_serialization()) else {
        return;
    };
    if let Ok(mut slot) = CURRENT.lock() {
        *slot = Some(Arc::new(move || Server::new(origin.clone(), &window)));
    }
}

impl Server {
    fn new<R: tauri::Runtime>(origin: Url, window: &tauri::WebviewWindow<R>) -> Self {
        let name = format!(
            "cosyee_token_{}",
            origin.port_or_known_default().unwrap_or_default()
        );
        let cookie = window
            .cookies_for_url(origin.clone())
            .ok()
            .and_then(|cookies| cookies.into_iter().find(|c| c.name() == name))
            .map(|c| format!("{name}={}", c.value()));
        Self { origin, cookie }
    }

    #[cfg(desktop)]
    pub fn local() -> Self {
        Self {
            origin: Url::parse(&format!("http://127.0.0.1:{}", crate::local::PORT)).unwrap(),
            cookie: None,
        }
    }

    pub fn current() -> Option<Self> {
        // 读取 WebView Cookie 可能等待 UI 线程，先释放锁。
        let current = CURRENT.lock().ok()?.clone();
        if let Some(session) = current {
            return Some(session());
        }
        #[cfg(desktop)]
        return Some(Self::local());
        #[cfg(not(desktop))]
        None
    }

    pub fn endpoint(&self, target: &str, rewrite: bool) -> Url {
        let mut url = self.origin.join("/api/proxy/fetch").unwrap();
        url.query_pairs_mut().append_pair("url", target);
        if rewrite {
            url.query_pairs_mut().append_pair("rewrite", "manifest");
        }
        url
    }

    pub fn request(
        &self,
        url: &Url,
        timeout: Option<Duration>,
        range: Option<&str>,
    ) -> Result<Response, ureq::Error> {
        if url.origin() != self.origin.origin() || url.path() != "/api/proxy/fetch" {
            return Err(ureq::Error::StatusCode(403));
        }
        let proxy = url
            .host_str()
            .filter(|h| crate::tailnet::proxy::should_route_via_tailnet(h))
            .and_then(|_| crate::tailnet::proxy_url())
            .and_then(|u| ureq::Proxy::new(u.as_str()).ok());
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .proxy(proxy)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(4)))
            .timeout_per_read(Some(http_client::PER_READ_TIMEOUT))
            .timeout_global(timeout)
            .build()
            .into();
        let mut req = agent.get(url.as_str());
        if let Some(cookie) = &self.cookie {
            req = req.header("Cookie", cookie);
        }
        if let Some(r) = range {
            req = req.header("Range", r);
        }
        let res = req.call()?;
        if !res.status().is_success() {
            return Err(ureq::Error::StatusCode(res.status().as_u16()));
        }
        Ok(res)
    }
}

pub fn retry_direct(error: &ureq::Error) -> bool {
    match error {
        ureq::Error::StatusCode(code) => matches!(code, 401 | 403 | 404 | 408 | 429 | 500..=599),
        _ => http_client::is_connectivity_error(error),
    }
}

pub fn fallback(reason: impl std::fmt::Display) {
    eprintln!("服务端代下载不可用（{reason}），回退直连");
}

pub fn get(
    agent: &ureq::Agent,
    target: &str,
    range: Option<&str>,
) -> Result<Response, ureq::Error> {
    if target.starts_with("https://") {
        if let Some(server) = Server::current() {
            match server.request(
                &server.endpoint(target, false),
                agent.config().timeouts().global,
                range,
            ) {
                Err(e) if retry_direct(&e) => fallback(e),
                result => return result,
            }
        } else {
            fallback("尚未连接服务端");
        }
    }
    let mut request = agent.get(target);
    if let Some(r) = range {
        request = request.header("Range", r);
    }
    request.call()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_url_roundtrip() {
        let server = Server {
            origin: "http://[::1]:7878".parse().unwrap(),
            cookie: Some("secret".into()),
        };
        let target = "https://github.com/a?x=1&y=%20+";
        let url = server.endpoint(target, true);
        assert_eq!(url.path(), "/api/proxy/fetch");
        assert_eq!(url.query_pairs().next().unwrap().1, target);
        assert!(url.as_str().ends_with("&rewrite=manifest"));
        assert!(!url.as_str().contains("secret"));
    }
    #[test]
    fn authenticated_range_stays_on_server() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Server {
            origin: format!("http://{}", listener.local_addr().unwrap())
                .parse()
                .unwrap(),
            cookie: Some("cosyee_token_7878=test".into()),
        };
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let headers = BufReader::new(&socket)
                .lines()
                .map_while(Result::ok)
                .take_while(|line| !line.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
                .to_lowercase();
            socket
                .write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 3\r\n\r\nabc")
                .unwrap();
            headers
        });
        let target = "https://github.com/file";
        let mut res = server
            .request(
                &server.endpoint(target, false),
                Some(Duration::from_secs(3)),
                Some("bytes=4-"),
            )
            .unwrap();
        assert_eq!(res.body_mut().read_to_string().unwrap(), "abc");
        let headers = worker.join().unwrap();
        assert!(headers.contains("cookie: cosyee_token_7878=test"));
        assert!(headers.contains("range: bytes=4-"));
        assert!(matches!(
            server.request(&target.parse().unwrap(), None, None),
            Err(ureq::Error::StatusCode(403))
        ));
    }

    #[test]
    fn fallback_when_server_cannot_serve() {
        for code in [401, 403, 404, 408, 429, 502, 503] {
            assert!(retry_direct(&ureq::Error::StatusCode(code)));
        }
        for code in [400, 416] {
            assert!(!retry_direct(&ureq::Error::StatusCode(code)));
        }
        assert!(retry_direct(&ureq::Error::Timeout(ureq::Timeout::Connect)));
    }
}
