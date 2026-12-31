// SPDX-License-Identifier: AGPL-3.0-only
#![forbid(unsafe_code)]

mod assets;
mod locales;
mod proxy;

use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full};
use hyper::{
    body::{Bytes, Incoming},
    header::{self, HeaderValue},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::{convert::Infallible, env, io, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::Semaphore};

type Output = UnsyncBoxBody<Bytes, hyper::Error>;

const MAX_CONCURRENT_CONNECTIONS: usize = 256;
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);
const BASIC_AUTH_CHALLENGE: &str = "Basic realm=\"UNA OS Control\", charset=\"UTF-8\"";

struct App {
    backend: proxy::Backend,
    demo_operating: bool,
    require_auth: bool,
}

#[tokio::main]
async fn main() -> io::Result<()> {
    let address = env::var("LISTEN_ADDR")
        .ok()
        .filter(|address| !address.is_empty())
        .unwrap_or_else(|| ":8080".to_owned());
    let address = if address.starts_with(':') {
        format!("0.0.0.0{address}")
    } else {
        address
    };
    let backend = env::var("BACKEND_URL")
        .ok()
        .filter(|url| !url.is_empty())
        .unwrap_or_else(|| "http://backend:8080".to_owned());
    let app = Arc::new(App {
        backend: proxy::Backend::new(&backend)?,
        demo_operating: matches!(env::var("UNA_DEMO_OPERATING").as_deref(), Ok("1")),
        require_auth: matches!(env::var("UNA_REQUIRE_AUTH").as_deref(), Ok("1")),
    });
    let listener = TcpListener::bind(&address).await?;
    let connections = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    eprintln!("UNA UI listening on {}", listener.local_addr()?);
    loop {
        let Ok(permit) = Arc::clone(&connections).acquire_owned().await else {
            break;
        };
        let (socket, _) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(error) => {
                drop(permit);
                eprintln!("UNA UI accept error: {error}");
                tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                continue;
            }
        };
        let app = Arc::clone(&app);
        tokio::spawn(async move {
            let _permit = permit;
            let service = service_fn(move |request| {
                let app = Arc::clone(&app);
                async move { Ok::<_, Infallible>(app.handle(request).await) }
            });
            let _ = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(5))
                .serve_connection(TokioIo::new(socket), service)
                .await;
        });
    }
    Ok(())
}

fn is_allowed_api_path(path: &str, demo_operating: bool) -> bool {
    path.starts_with("/api/v1/")
        || path == "/metrics"
        || path == "/mcp"
        || (demo_operating && path.starts_with("/api/demo/"))
}

fn is_mcp_bearer_request(path: &str, authorization: Option<&HeaderValue>) -> bool {
    path == "/mcp"
        && authorization
            .and_then(|v| v.to_str().ok())
            .is_some_and(|raw| {
                let mut parts = raw.trim().splitn(2, ' ');
                matches!(parts.next(), Some(scheme) if scheme.eq_ignore_ascii_case("bearer"))
                    && parts.next().is_some_and(|tok| !tok.trim().is_empty())
            })
}

fn is_auth_exempt_path(path: &str) -> bool {
    matches!(
        path,
        "/healthz"
            | "/app.webmanifest"
            | "/favicon.svg"
            | "/favicon.ico"
            | "/icon-192.png"
            | "/icon-512.png"
    )
}

fn unauthorized_response() -> Response<Output> {
    let mut response = reply(
        StatusCode::UNAUTHORIZED,
        "text/plain; charset=utf-8",
        "no-store",
        "Authentication required\n",
    );
    response.headers_mut().insert(
        header::WWW_AUTHENTICATE,
        HeaderValue::from_static(BASIC_AUTH_CHALLENGE),
    );
    response
}

impl App {
    async fn handle(&self, request: Request<Incoming>) -> Response<Output> {
        let path = request.uri().path();
        if self.require_auth
            && !is_auth_exempt_path(path)
            && !is_mcp_bearer_request(path, request.headers().get(header::AUTHORIZATION))
            && !self
                .backend
                .check_auth(request.headers().get(header::AUTHORIZATION))
                .await
        {
            return security_headers(unauthorized_response());
        }
        let response = if is_allowed_api_path(path, self.demo_operating) {
            self.backend.forward(request).await
        } else if path.starts_with("/api/") {
            reply(
                StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                "no-store",
                "404 page not found\n",
            )
        } else if path == "/api" {
            let location = request
                .uri()
                .query()
                .map(|query| format!("/api/?{query}"))
                .unwrap_or_else(|| "/api/".to_owned());
            redirect(StatusCode::MOVED_PERMANENTLY, &location)
        } else {
            self.page(&request)
        };
        security_headers(response)
    }

    fn page(&self, request: &Request<Incoming>) -> Response<Output> {
        let path = request.uri().path();
        let asset = assets::get(path);
        if !matches!(path, "/" | "/healthz") && !assets::is_view(path) && asset.is_none() {
            return reply(
                StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                "no-store",
                "404 page not found\n",
            );
        }
        if !matches!(*request.method(), Method::GET | Method::HEAD) {
            let mut response = reply(
                StatusCode::METHOD_NOT_ALLOWED,
                "text/plain; charset=utf-8",
                "no-store",
                "Method Not Allowed\n",
            );
            response
                .headers_mut()
                .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
            return response;
        }
        if let Some((mime, bytes)) = asset {
            return reply(StatusCode::OK, mime, "no-cache", bytes);
        }
        match path {
            "/healthz" => reply(
                StatusCode::OK,
                "text/plain; charset=utf-8",
                "no-store",
                "ok\n",
            ),
            "/" => {
                let options = assets::PageOptions::new(request.uri().query(), None);
                redirect(
                    StatusCode::FOUND,
                    &format!("{}{}", assets::SUMMARY, options.query),
                )
            }
            _ => render_overview(request, self.demo_operating),
        }
    }
}

fn render_overview(request: &Request<Incoming>, demo_operating: bool) -> Response<Output> {
    let preference = request
        .headers()
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|header| header.to_str().ok())
        .flat_map(|header| header.split(';'))
        .filter_map(|cookie| cookie.trim().split_once('='))
        .find_map(|(name, value)| (name == locales::COOKIE_NAME).then_some(value));
    let options = assets::PageOptions::new(request.uri().query(), preference);
    let html = match assets::render(request.uri().path(), &options, demo_operating) {
        Ok(html) => html,
        Err(error) => {
            eprintln!("UNA overview template: {error}");
            return reply(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain; charset=utf-8",
                "no-store",
                "Internal Server Error\n",
            );
        }
    };
    let mut response = reply(StatusCode::OK, "text/html; charset=utf-8", "no-store", html);
    response.headers_mut().insert(
        header::CONTENT_LANGUAGE,
        HeaderValue::from_static(options.language.tag),
    );
    if options.explicit_language && preference != Some(options.language.tag) {
        let cookie = format!(
            "{}={}; Path=/overview; Max-Age=31536000; HttpOnly; SameSite=Lax",
            locales::COOKIE_NAME,
            options.language.tag,
        );
        response.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_str(&cookie).expect("locale cookie is ASCII"),
        );
    }
    response
}

fn redirect(status: StatusCode, location: &str) -> Response<Output> {
    let Ok(location) = HeaderValue::from_str(location) else {
        return reply(
            StatusCode::BAD_REQUEST,
            "text/plain; charset=utf-8",
            "no-store",
            "",
        );
    };
    let mut response = reply(status, "text/html; charset=utf-8", "no-store", "");
    response.headers_mut().insert(header::LOCATION, location);
    response
}

fn reply(
    status: StatusCode,
    content_type: &'static str,
    cache_control: &'static str,
    bytes: impl Into<Bytes>,
) -> Response<Output> {
    let body = Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed_unsync();
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    response
}

fn security_headers(mut response: Response<Output>) -> Response<Output> {
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn api_proxy_allowlist_blocks_internal_and_unconfigured_demo_routes() {
        assert!(is_allowed_api_path("/api/v1/overview/summary", false));
        assert!(is_allowed_api_path("/api/v1/pools", false));
        assert!(is_allowed_api_path("/api/v1/pools/probe", false));
        assert!(is_allowed_api_path("/api/v1/smartlife/discover", false));
        assert!(is_allowed_api_path("/api/v1/telemetry/history", false));
        assert!(is_allowed_api_path("/api/v1/operating/settings", false));
        assert!(!is_allowed_api_path(
            "/api/internal/board-support/operator-auth",
            false
        ));
        assert!(!is_allowed_api_path(
            "/api/internal/board-support/operator-auth",
            true
        ));
        assert!(!is_allowed_api_path("/api/demo/operating", false));
        assert!(is_allowed_api_path("/api/demo/operating", true));
        assert!(!is_allowed_api_path("/api/status", true));
    }

    #[tokio::test]
    async fn internal_routes_return_404_and_proxied_responses_have_single_csp_header() {
        let backend_hits = Arc::new(AtomicUsize::new(0));
        let backend_hits_srv = Arc::clone(&backend_hits);
        let backend_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_addr = backend_listener.local_addr().unwrap();

        let backend_task = tokio::spawn(async move {
            let (socket, _) = backend_listener.accept().await.unwrap();
            let service = service_fn(move |_req: Request<Incoming>| {
                let hits = Arc::clone(&backend_hits_srv);
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    let mut resp =
                        Response::new(Full::new(Bytes::from_static(b"{\"widgets\":[]}")));
                    resp.headers_mut().insert(
                        header::CONTENT_SECURITY_POLICY,
                        HeaderValue::from_static("default-src 'none'"),
                    );
                    resp.headers_mut()
                        .insert(header::CONNECTION, HeaderValue::from_static("close"));
                    Ok::<_, Infallible>(resp)
                }
            });
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(socket), service)
                .await;
        });

        let ui_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ui_addr = ui_listener.local_addr().unwrap();
        let app = Arc::new(App {
            backend: proxy::Backend::new(&format!("http://{backend_addr}")).unwrap(),
            demo_operating: false,
            require_auth: false,
        });
        let app_srv = Arc::clone(&app);

        let ui_task = tokio::spawn(async move {
            for _ in 0..3 {
                let (socket, _) = ui_listener.accept().await.unwrap();
                let app = Arc::clone(&app_srv);
                let service = service_fn(move |req: Request<Incoming>| {
                    let app = Arc::clone(&app);
                    async move { Ok::<_, Infallible>(app.handle(req).await) }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            }
        });

        let send = |raw: &'static str| async move {
            let mut client = tokio::net::TcpStream::connect(ui_addr).await.unwrap();
            client.write_all(raw.as_bytes()).await.unwrap();
            let mut resp = String::new();
            client.read_to_string(&mut resp).await.unwrap();
            resp
        };

        // Internal operator-auth route must return 404 without reaching backend
        let internal_resp = send(
            "GET /api/internal/board-support/operator-auth HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(
            internal_resp.starts_with("HTTP/1.1 404"),
            "expected 404 for /api/internal/*, got: {internal_resp}"
        );
        assert_eq!(backend_hits.load(Ordering::SeqCst), 0);

        // Demo route must return 404 when demo_operating is false
        let demo_resp = send(
            "GET /api/demo/operating HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(
            demo_resp.starts_with("HTTP/1.1 404"),
            "expected 404 for /api/demo/* when disabled, got: {demo_resp}"
        );
        assert_eq!(backend_hits.load(Ordering::SeqCst), 0);

        // Public /api/v1/* route proxies to backend and has exactly ONE CSP header
        let v1_resp = send(
            "GET /api/v1/overview/summary HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(
            v1_resp.starts_with("HTTP/1.1 200"),
            "expected 200 for /api/v1/*, got: {v1_resp}"
        );
        assert_eq!(backend_hits.load(Ordering::SeqCst), 1);
        let csp_count = v1_resp
            .lines()
            .filter(|line| {
                line.to_ascii_lowercase()
                    .starts_with("content-security-policy:")
            })
            .count();
        assert_eq!(csp_count, 1, "expected single CSP header, got:\n{v1_resp}");

        let _ = ui_task.await;
        let _ = backend_task.await;
    }

    #[tokio::test]
    async fn scanner_view_and_script_asset_are_served_with_strict_csp() {
        assert!(assets::is_view(assets::SCANNER));
        assert!(is_allowed_api_path("/api/v1/scanner/status", false));
        assert!(is_allowed_api_path("/api/v1/pools/presets", false));
        assert!(is_allowed_api_path("/api/v1/system/reboot", false));

        let ui_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ui_addr = ui_listener.local_addr().unwrap();
        let app = Arc::new(App {
            backend: proxy::Backend::new("http://127.0.0.1:1").unwrap(),
            demo_operating: false,
            require_auth: false,
        });
        let app_srv = Arc::clone(&app);

        let ui_task = tokio::spawn(async move {
            for _ in 0..2 {
                let (socket, _) = ui_listener.accept().await.unwrap();
                let app = Arc::clone(&app_srv);
                let service = service_fn(move |req: Request<Incoming>| {
                    let app = Arc::clone(&app);
                    async move { Ok::<_, Infallible>(app.handle(req).await) }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            }
        });

        let send = |raw: &'static str| async move {
            let mut client = tokio::net::TcpStream::connect(ui_addr).await.unwrap();
            client.write_all(raw.as_bytes()).await.unwrap();
            let mut resp = String::new();
            client.read_to_string(&mut resp).await.unwrap();
            resp
        };

        let html_resp =
            send("GET /overview/scanner HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .await;
        assert!(html_resp.starts_with("HTTP/1.1 200"));
        assert!(html_resp.contains("data-view=\"scanner\""));
        assert!(html_resp.contains("<script src=\"/scanner.js\" defer></script>"));
        assert!(html_resp.contains("script-src 'self'"));

        let js_resp =
            send("GET /scanner.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(js_resp.starts_with("HTTP/1.1 200"));
        assert!(js_resp.contains("text/javascript; charset=utf-8"));
        assert!(js_resp.contains("/api/v1/scanner"));

        let _ = ui_task.await;
    }

    #[tokio::test]
    async fn users_debug_views_metrics_and_new_scripts_are_served_with_strict_csp() {
        assert!(assets::is_view(assets::USERS));
        assert!(assets::is_view(assets::COOLING));
        assert!(assets::is_view(assets::STABILIZATION));
        assert!(assets::is_view(assets::DEBUG));
        assert!(assets::is_view(assets::SCHEDULE));
        assert!(is_allowed_api_path("/metrics", false));
        assert!(is_allowed_api_path("/api/v1/users", false));
        assert!(is_allowed_api_path("/api/v1/cooling", false));
        assert!(is_allowed_api_path("/api/v1/cooling/pwm", false));
        assert!(is_allowed_api_path("/api/v1/stabilization", false));
        assert!(is_allowed_api_path("/api/v1/catalog/solutions", false));
        assert!(is_allowed_api_path("/api/v1/catalog/board-support", false));
        assert!(is_allowed_api_path(
            "/api/v1/catalog/board-support/apply",
            false
        ));
        assert!(is_allowed_api_path(
            "/api/v1/catalog/board-support/reboot",
            false
        ));
        assert!(is_allowed_api_path(
            "/api/v1/catalog/board-support/channel",
            false
        ));
        assert!(is_allowed_api_path(
            "/api/v1/catalog/board-support/cleanup-stock",
            false
        ));
        assert!(is_allowed_api_path("/api/v1/services/ssh", false));
        assert!(is_allowed_api_path("/api/v1/services/mcp", false));
        assert!(is_allowed_api_path("/api/v1/energy/settings", false));
        assert!(is_allowed_api_path("/api/v1/energy/status", false));
        assert!(is_allowed_api_path("/api/v1/energy/discover", false));
        assert!(is_allowed_api_path("/api/v1/energy/test", false));
        assert!(is_allowed_api_path("/api/v1/smartlife/settings", false));
        assert!(is_allowed_api_path("/api/v1/smartlife/status", false));
        assert!(is_allowed_api_path("/api/v1/smartlife/test", false));
        assert!(is_allowed_api_path("/mcp", false));
        assert!(is_allowed_api_path("/api/v1/telemetry/history", false));
        assert!(is_allowed_api_path("/api/v1/debug/snapshot", false));
        assert!(is_allowed_api_path("/api/v1/debug/inventory", false));

        let ui_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ui_addr = ui_listener.local_addr().unwrap();
        let app = Arc::new(App {
            backend: proxy::Backend::new("http://127.0.0.1:1").unwrap(),
            demo_operating: false,
            require_auth: false,
        });
        let app_srv = Arc::clone(&app);

        let ui_task = tokio::spawn(async move {
            for _ in 0..10 {
                let (socket, _) = ui_listener.accept().await.unwrap();
                let app = Arc::clone(&app_srv);
                let service = service_fn(move |req: Request<Incoming>| {
                    let app = Arc::clone(&app);
                    async move { Ok::<_, Infallible>(app.handle(req).await) }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            }
        });

        let send = |raw: &'static str| async move {
            let mut client = tokio::net::TcpStream::connect(ui_addr).await.unwrap();
            client.write_all(raw.as_bytes()).await.unwrap();
            let mut resp = String::new();
            client.read_to_string(&mut resp).await.unwrap();
            resp
        };

        let users_resp =
            send("GET /overview/users HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .await;
        assert!(users_resp.starts_with("HTTP/1.1 200"));
        assert!(users_resp.contains("data-view=\"users\""));
        assert!(users_resp.contains("<script src=\"/services.js\" defer></script>"));
        assert!(users_resp.contains("script-src 'self'"));

        let debug_resp =
            send("GET /overview/debug HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .await;
        assert!(debug_resp.starts_with("HTTP/1.1 200"));
        assert!(debug_resp.contains("data-view=\"debug\""));
        assert!(debug_resp.contains("<script src=\"/debug.js\" defer></script>"));
        assert!(debug_resp.contains("script-src 'self'"));

        let svc_js =
            send("GET /services.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(svc_js.starts_with("HTTP/1.1 200"));
        assert!(svc_js.contains("text/javascript; charset=utf-8"));
        assert!(svc_js.contains("/api/v1/users"));

        let dbg_js =
            send("GET /debug.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(dbg_js.starts_with("HTTP/1.1 200"));
        assert!(dbg_js.contains("text/javascript; charset=utf-8"));
        assert!(dbg_js.contains("/api/v1/debug/snapshot"));

        let sched_resp =
            send("GET /overview/schedule HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .await;
        assert!(sched_resp.starts_with("HTTP/1.1 200"));
        assert!(sched_resp.contains("data-view=\"schedule\""));
        assert!(sched_resp.contains("id=\"view-schedule\""));
        assert!(sched_resp.contains("script-src 'self'"));

        let cooling_resp =
            send("GET /overview/cooling HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .await;
        assert!(cooling_resp.starts_with("HTTP/1.1 200"));
        assert!(cooling_resp.contains("data-view=\"cooling\""));
        assert!(cooling_resp.contains("id=\"view-cooling\""));
        assert!(cooling_resp.contains("href=\"/favicon.svg\""));
        assert!(cooling_resp.contains("script-src 'self'"));

        let stab_resp = send(
            "GET /overview/stabilization HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(stab_resp.starts_with("HTTP/1.1 200"));
        assert!(stab_resp.contains("data-view=\"stabilization\""));
        assert!(stab_resp.contains("id=\"view-stabilization\""));
        assert!(stab_resp.contains("<script src=\"/stabilization.js\" defer></script>"));
        assert!(stab_resp.contains("script-src 'self'"));

        let stab_js =
            send("GET /stabilization.js HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .await;
        assert!(stab_js.starts_with("HTTP/1.1 200"));
        assert!(stab_js.contains("text/javascript; charset=utf-8"));
        assert!(stab_js.contains("/api/v1/stabilization"));

        let favicon_svg =
            send("GET /favicon.svg HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert!(favicon_svg.starts_with("HTTP/1.1 200"));
        assert!(favicon_svg.contains("image/svg+xml"));
        assert!(favicon_svg.contains("<svg"));
        assert!(favicon_svg.contains("img-src 'self'"));

        let send_bytes = |raw: &'static str| async move {
            let mut client = tokio::net::TcpStream::connect(ui_addr).await.unwrap();
            client.write_all(raw.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            client.read_to_end(&mut resp).await.unwrap();
            resp
        };
        let favicon_ico =
            send_bytes("GET /favicon.ico HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                .await;
        let favicon_ico_head = String::from_utf8_lossy(&favicon_ico);
        assert!(favicon_ico_head.starts_with("HTTP/1.1 200"));
        assert!(favicon_ico_head.contains("image/png"));

        let _ = ui_task.await;
    }

    #[tokio::test]
    async fn require_auth_challenges_root_and_views_allows_healthz_and_passes_valid_basic_auth() {
        const VALID_AUTH: &str = "Basic YWRtaW46c2VjcmV0";

        let backend_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_addr = backend_listener.local_addr().unwrap();
        let backend_task = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = backend_listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let service = service_fn(move |req: Request<Incoming>| async move {
                        if req.uri().path() == "/mcp" {
                            let bearer = req
                                .headers()
                                .get(header::AUTHORIZATION)
                                .and_then(|v| v.to_str().ok())
                                == Some("Bearer mcp-token-xyz");
                            let mut resp = if bearer {
                                Response::new(Full::new(Bytes::from_static(
                                    b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}",
                                )))
                            } else {
                                let mut r = Response::new(Full::new(Bytes::from_static(
                                    b"{\"error\":\"unauthorized\"}",
                                )));
                                *r.status_mut() = StatusCode::UNAUTHORIZED;
                                r
                            };
                            resp.headers_mut().insert(
                                header::CONTENT_TYPE,
                                HeaderValue::from_static("application/json"),
                            );
                            resp.headers_mut()
                                .insert(header::CONNECTION, HeaderValue::from_static("close"));
                            return Ok::<_, Infallible>(resp);
                        }
                        let ok = req.uri().path() == "/api/v1/auth/status"
                            && req
                                .headers()
                                .get(header::AUTHORIZATION)
                                .and_then(|v| v.to_str().ok())
                                == Some(VALID_AUTH);
                        let (status, body) = if ok {
                            (
                                StatusCode::OK,
                                Bytes::from_static(
                                    b"{\"authenticated\":true,\"username\":\"admin\",\"role\":\"admin\"}",
                                ),
                            )
                        } else {
                            (
                                StatusCode::UNAUTHORIZED,
                                Bytes::from_static(
                                    b"{\"error\":{\"code\":\"authentication_required\"}}",
                                ),
                            )
                        };
                        let mut resp = Response::new(Full::new(body));
                        *resp.status_mut() = status;
                        resp.headers_mut().insert(
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("application/json; charset=utf-8"),
                        );
                        resp.headers_mut()
                            .insert(header::CONNECTION, HeaderValue::from_static("close"));
                        Ok::<_, Infallible>(resp)
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .await;
                });
            }
        });

        let ui_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ui_addr = ui_listener.local_addr().unwrap();
        let app = Arc::new(App {
            backend: proxy::Backend::new(&format!("http://{backend_addr}")).unwrap(),
            demo_operating: false,
            require_auth: true,
        });
        let app_srv = Arc::clone(&app);

        let ui_task = tokio::spawn(async move {
            for _ in 0..7 {
                let (socket, _) = ui_listener.accept().await.unwrap();
                let app = Arc::clone(&app_srv);
                let service = service_fn(move |req: Request<Incoming>| {
                    let app = Arc::clone(&app);
                    async move { Ok::<_, Infallible>(app.handle(req).await) }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            }
        });

        let send = |raw: String| async move {
            let mut client = tokio::net::TcpStream::connect(ui_addr).await.unwrap();
            client.write_all(raw.as_bytes()).await.unwrap();
            let mut resp = String::new();
            client.read_to_string(&mut resp).await.unwrap();
            resp
        };

        // 1. Unauthenticated / returns 401 with Basic challenge
        let root_unauth =
            send("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".into()).await;
        assert!(
            root_unauth.starts_with("HTTP/1.1 401"),
            "got: {root_unauth}"
        );
        assert!(
            root_unauth.contains("www-authenticate: Basic realm=\"UNA OS Control\"")
                || root_unauth.contains("WWW-Authenticate: Basic realm=\"UNA OS Control\""),
            "missing realm challenge: {root_unauth}"
        );

        // 2. Unauthenticated /overview/pools returns 401 with Basic challenge
        let pools_unauth = send(
            "GET /overview/pools HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".into(),
        )
        .await;
        assert!(
            pools_unauth.starts_with("HTTP/1.1 401"),
            "got: {pools_unauth}"
        );

        // 3. /healthz stays exempt and returns 200
        let health =
            send("GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".into())
                .await;
        assert!(health.starts_with("HTTP/1.1 200"), "got: {health}");

        // 4. Invalid credentials return 401
        let bad_auth = send(
            "GET /overview/pools HTTP/1.1\r\nHost: localhost\r\nAuthorization: Basic d3Jvbmc6Y3JlZHM=\r\nConnection: close\r\n\r\n".into(),
        )
        .await;
        assert!(bad_auth.starts_with("HTTP/1.1 401"), "got: {bad_auth}");

        // 5. Valid Basic Auth passes and returns 200 for /overview/pools
        let pools_ok = send(format!(
            "GET /overview/pools HTTP/1.1\r\nHost: localhost\r\nAuthorization: {VALID_AUTH}\r\nConnection: close\r\n\r\n"
        ))
        .await;
        assert!(pools_ok.starts_with("HTTP/1.1 200"), "got: {pools_ok}");
        assert!(pools_ok.contains("data-view=\"pools\""));

        // 6. /favicon.svg is auth-exempt and returns 200 without Authorization header
        let fav = send(
            "GET /favicon.svg HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".into(),
        )
        .await;
        assert!(fav.starts_with("HTTP/1.1 200"), "got: {fav}");
        assert!(fav.contains("image/svg+xml"));

        // 7. POST /mcp with Authorization: Bearer bypasses Basic Auth gate and reaches backend
        let mcp_body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let mcp_ok = send(format!(
            "POST /mcp HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer mcp-token-xyz\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{mcp_body}",
            mcp_body.len()
        ))
        .await;
        assert!(mcp_ok.starts_with("HTTP/1.1 200"), "got: {mcp_ok}");
        assert!(mcp_ok.contains("\"ok\":true"));

        let _ = ui_task.await;
        backend_task.abort();
    }
}
