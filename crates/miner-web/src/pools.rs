// SPDX-License-Identifier: AGPL-3.0-only
//! Board-agnostic pool configuration proxy (`/api/v1/pools`) forwarding to the
//! connected board-support agent's `/api/pools` endpoint.

use crate::{
    agent_client::{
        demo_guest_host_from_env, is_json_content_type, load_auth_file, parse_basic_auth,
        parse_loopback_origin, AgentError, AllowedOrigin, BoardAgentClient,
    },
    error_response, error_response_with,
    http::{Request, ResponseOptions},
    json_response,
};
use serde::Deserialize;
use serde_json::Value;
use std::{env, io, net::TcpStream, sync::Mutex, time::Duration};
use ureq::http::HeaderValue;

pub const PATH: &str = "/api/v1/pools";
const MAX_REVISION: u64 = (1 << 53) - 1;
const ALLOWED_METHODS: &str = "GET, HEAD, POST";

pub struct PoolsProxy {
    upstream: Option<Upstream>,
}

struct Upstream {
    agent: BoardAgentClient,
    browser_origin: AllowedOrigin,
    default_auth: Option<HeaderValue>,
    write_lock: Mutex<()>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PoolsUpdateRequest {
    expected_revision: u64,
    pools: Vec<PoolEntryInput>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PoolEntryInput {
    url: String,
    worker: String,
    #[serde(default)]
    password: Option<String>,
}

fn write_error(
    error: AgentError,
    stream: &mut TcpStream,
    head: bool,
    challenge_on_auth: bool,
) -> io::Result<()> {
    let (status, code, text) = match error {
        AgentError::Invalid => (400, "invalid_request", "Invalid pool configuration."),
        AgentError::Authenticate => (
            401,
            "authentication_required",
            "Authentication is required to configure pools.",
        ),
        AgentError::Forbidden => (403, "forbidden", "Request origin is not allowed."),
        AgentError::Conflict => (
            409,
            "operating_conflict",
            "Pool configuration changed. Refresh and try again.",
        ),
        AgentError::Unavailable => (
            503,
            "data_unavailable",
            "Pool configuration service is unavailable.",
        ),
    };
    error_response_with(
        stream,
        status,
        code,
        text,
        head,
        ResponseOptions {
            www_authenticate: Some(status == 401 && challenge_on_auth),
            ..ResponseOptions::default()
        },
    )
}

pub fn owns(path: &str) -> bool {
    path == PATH
}

impl PoolsProxy {
    pub fn from_env() -> io::Result<Self> {
        let addr_raw = env::var_os("UNA_POOLS_AGENT_ADDR")
            .or_else(|| env::var_os("UNA_DEMO_GUEST_ADDR"))
            .or_else(|| env::var_os("UNA_BOARD_SUPPORT_UPDATER_ADDR"));
        let Some(addr_raw) = addr_raw else {
            return Ok(Self { upstream: None });
        };

        let agent_origin = parse_loopback_origin("board agent address", &addr_raw)?;
        let guest_host = demo_guest_host_from_env()?;
        let browser_origin = match env::var("UNA_DEMO_ORIGIN")
            .ok()
            .filter(|v| !v.is_empty())
            .map(|v| ("UNA_DEMO_ORIGIN", v))
            .or_else(|| {
                env::var("UNA_BOARD_SUPPORT_ORIGIN")
                    .ok()
                    .filter(|v| !v.is_empty())
                    .map(|v| ("UNA_BOARD_SUPPORT_ORIGIN", v))
            }) {
            Some((name, raw)) => AllowedOrigin::parse(&raw, name)?,
            None => AllowedOrigin::same_host_from_env()?,
        };
        let default_auth = match env::var_os("UNA_DEMO_GUEST_AUTH_FILE") {
            Some(path) => Some(load_auth_file(&path)?),
            None => None,
        };
        Ok(Self::with_upstream(
            agent_origin,
            guest_host,
            browser_origin,
            default_auth,
        ))
    }

    fn with_upstream(
        agent_origin: String,
        guest_host: String,
        browser_origin: AllowedOrigin,
        default_auth: Option<HeaderValue>,
    ) -> Self {
        Self {
            upstream: Some(Upstream {
                agent: BoardAgentClient::new(agent_origin, guest_host, Duration::from_secs(5)),
                browser_origin,
                default_auth,
                write_lock: Mutex::new(()),
            }),
        }
    }

    pub fn handle(&self, stream: &mut TcpStream, request: &Request) -> io::Result<()> {
        let head = request.method == "HEAD";
        let (is_post, challenge_on_auth) = match (request.method.as_str(), request.query.as_str()) {
            ("GET" | "HEAD", "") => (false, false),
            ("GET" | "HEAD", "authenticate=1") => (false, true),
            ("POST", "") => (true, true),
            ("GET" | "HEAD" | "POST", _) => {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
            _ => {
                return error_response_with(
                    stream,
                    405,
                    "method_not_allowed",
                    "Method not allowed.",
                    head,
                    ResponseOptions {
                        allow: Some(ALLOWED_METHODS),
                        ..ResponseOptions::default()
                    },
                );
            }
        };
        let Some(upstream) = &self.upstream else {
            return write_error(AgentError::Unavailable, stream, head, false);
        };
        let result = if is_post {
            upstream.post_pools(request).map(|body| (200, body))
        } else {
            upstream.get_pools(request).map(|body| (200, body))
        };
        match result {
            Ok((status, body)) => json_response(stream, status, &body, head, None),
            Err(error) => write_error(error, stream, head, challenge_on_auth),
        }
    }
}

impl Upstream {
    fn resolve_auth(&self, request: &Request) -> Result<HeaderValue, AgentError> {
        if let Some(raw) = request.header("authorization") {
            return parse_basic_auth(raw).ok_or(AgentError::Authenticate);
        }
        self.default_auth.clone().ok_or(AgentError::Authenticate)
    }

    fn get_pools(&self, request: &Request) -> Result<Value, AgentError> {
        let auth = self.resolve_auth(request)?;
        self.agent.get_json("/api/pools", &auth)
    }

    fn post_pools(&self, request: &Request) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }

        let auth = self.resolve_auth(request)?;
        let parsed: PoolsUpdateRequest =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if parsed.expected_revision > MAX_REVISION
            || parsed.pools.is_empty()
            || parsed.pools.len() > 3
        {
            return Err(AgentError::Invalid);
        }
        for entry in &parsed.pools {
            if entry.url.trim().is_empty()
                || entry.url.len() > 256
                || entry.worker.trim().is_empty()
                || entry.worker.len() > 256
            {
                return Err(AgentError::Invalid);
            }
            if let Some(pw) = &entry.password {
                if pw.len() > 256 {
                    return Err(AgentError::Invalid);
                }
            }
        }

        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        let payload: Value =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        self.agent.post_json("/api/pools", &auth, &csrf, &payload)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::read_request;
    use serde_json::json;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{
            atomic::{AtomicU64, Ordering},
            Arc,
        },
        thread,
    };

    fn send_http_raw(proxy: &PoolsProxy, raw_request: &str) -> (u16, String, String) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let raw = raw_request.to_owned();
        let client_thread = thread::spawn(move || {
            let mut stream = TcpStream::connect(addr).unwrap();
            stream.write_all(raw.as_bytes()).unwrap();
            let mut resp = String::new();
            stream.read_to_string(&mut resp).unwrap();
            resp
        });
        let (mut server_stream, _) = listener.accept().unwrap();
        let req = read_request(&mut server_stream).unwrap().unwrap();
        proxy.handle(&mut server_stream, &req).unwrap();
        drop(server_stream);
        let resp = client_thread.join().unwrap();
        let (headers, body) = resp.split_once("\r\n\r\n").unwrap();
        let status = headers
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<u16>()
            .unwrap();
        (status, headers.to_owned(), body.to_owned())
    }

    fn send_http(proxy: &PoolsProxy, raw_request: &str) -> (u16, String) {
        let (status, _, body) = send_http_raw(proxy, raw_request);
        (status, body)
    }

    #[test]
    fn returns_503_when_no_board_agent_is_configured() {
        let proxy = PoolsProxy { upstream: None };
        let (status, body) = send_http(
            &proxy,
            "GET /api/v1/pools HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(status, 503);
        let json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["error"]["code"], "data_unavailable");
    }

    #[test]
    fn background_401_omits_www_authenticate_while_explicit_auth_and_post_use_unified_realm() {
        let proxy = PoolsProxy::with_upstream(
            "http://127.0.0.1:1".into(),
            "127.0.0.1".into(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        // Background poll: 401 JSON WITHOUT WWW-Authenticate, WITH security headers
        let (status, headers, body) = send_http_raw(
            &proxy,
            "GET /api/v1/pools HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(status, 401);
        assert!(!headers.to_ascii_lowercase().contains("www-authenticate:"));
        assert!(headers.contains("X-Content-Type-Options: nosniff"));
        assert!(headers.contains("Referrer-Policy: no-referrer"));
        assert!(headers.contains("Content-Security-Policy:"));
        let json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["error"]["code"], "authentication_required");

        // Explicit ?authenticate=1: 401 WITH unified realm and security headers
        let (status, headers, _) = send_http_raw(
            &proxy,
            "GET /api/v1/pools?authenticate=1 HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(status, 401);
        assert!(
            headers.contains("WWW-Authenticate: Basic realm=\"UNA OS Control\", charset=\"UTF-8\"")
        );
        assert!(headers.contains("X-Content-Type-Options: nosniff"));

        // User-initiated POST without auth: 401 WITH unified realm and security headers
        let post_body = json!({
            "expected_revision": 0,
            "pools": [{ "url": "stratum+tcp://zec.2miners.com:1010", "worker": "t1Rig.1", "password": "x" }]
        })
        .to_string();
        let (status, headers, _) = send_http_raw(
            &proxy,
            &format!(
                "POST /api/v1/pools HTTP/1.1\r\nHost: 192.168.1.55\r\nOrigin: http://192.168.1.55\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}",
                post_body.len(),
                post_body
            ),
        );
        assert_eq!(status, 401);
        assert!(
            headers.contains("WWW-Authenticate: Basic realm=\"UNA OS Control\", charset=\"UTF-8\"")
        );
        assert!(headers.contains("Content-Security-Policy:"));

        // Unsupported method returns 405 with accurate Allow header
        let (status, headers, _) = send_http_raw(
            &proxy,
            "DELETE /api/v1/pools HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(status, 405);
        assert!(headers.contains("Allow: GET, HEAD, POST"));
    }

    #[test]
    fn proxies_get_and_post_pools_with_csrf_and_handles_conflict() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mock_addr = listener.local_addr().unwrap();
        let rev = Arc::new(AtomicU64::new(0));
        let rev_srv = Arc::clone(&rev);

        let mock_agent = thread::spawn(move || {
            for _ in 0..5 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                assert_eq!(req.header("authorization"), Some("Basic YWRtaW46c2VjcmV0"));
                let (status, payload) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/pools") => (
                        200,
                        json!({
                            "revision": rev_srv.load(Ordering::Relaxed),
                            "pools": [
                                { "url": "stratum+tcp://zec.2miners.com:1010", "worker": "t1Rig.1", "password_set": true }
                            ]
                        }),
                    ),
                    ("GET", "/api/status") => (200, json!({ "request_token": "csrf-tok-123" })),
                    ("POST", "/api/pools") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-tok-123"));
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        let cur = rev_srv.load(Ordering::Relaxed);
                        if body["expected_revision"].as_u64() != Some(cur) {
                            (409, json!({ "error": "revision_conflict" }))
                        } else {
                            rev_srv.store(cur + 1, Ordering::Relaxed);
                            (
                                200,
                                json!({
                                    "revision": cur + 1,
                                    "pools": [
                                        {
                                            "url": body["pools"][0]["url"],
                                            "worker": body["pools"][0]["worker"],
                                            "password_set": true
                                        }
                                    ]
                                }),
                            )
                        }
                    }
                    _ => (404, json!({ "error": "not_found" })),
                };
                json_response(&mut stream, status, &payload, false, None).unwrap();
            }
        });

        let proxy = PoolsProxy::with_upstream(
            format!("http://{mock_addr}"),
            "127.0.0.1".into(),
            AllowedOrigin::Exact("http://localhost:8080".into()),
            Some(HeaderValue::from_static("Basic YWRtaW46c2VjcmV0")),
        );

        let (status, body) = send_http(
            &proxy,
            "GET /api/v1/pools HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(status, 200);
        let snap: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(snap["revision"], 0);
        assert_eq!(snap["pools"][0]["worker"], "t1Rig.1");

        let post_body = json!({
            "expected_revision": 0,
            "pools": [{ "url": "stratum+tcp://zec.2miners.com:1010", "worker": "t1Rig.2", "password": "x" }]
        })
        .to_string();
        let (status, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                post_body.len(),
                post_body
            ),
        );
        assert_eq!(status, 403);

        let (status, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}",
                post_body.len(),
                post_body
            ),
        );
        assert_eq!(status, 200);
        let saved: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(saved["revision"], 1);
        assert_eq!(saved["pools"][0]["worker"], "t1Rig.2");

        let (status, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                post_body.len(),
                post_body
            ),
        );
        assert_eq!(status, 409);
        let err: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(err["error"]["code"], "operating_conflict");

        mock_agent.join().unwrap();
    }

    #[test]
    fn same_host_origin_accepts_lan_proxy_host_and_rejects_evil_or_missing() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mock_addr = listener.local_addr().unwrap();
        let mock_agent = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                let (status, payload) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => (200, json!({ "request_token": "csrf-lan" })),
                    ("POST", "/api/pools") => (
                        200,
                        json!({
                            "revision": 1,
                            "pools": [
                                { "url": "stratum+tcp://zec.2miners.com:1010", "worker": "t1Lan.1", "password_set": true }
                            ]
                        }),
                    ),
                    _ => (404, json!({ "error": "not_found" })),
                };
                json_response(&mut stream, status, &payload, false, None).unwrap();
            }
        });

        let proxy = PoolsProxy::with_upstream(
            format!("http://{mock_addr}"),
            "127.0.0.1".into(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            Some(HeaderValue::from_static("Basic YWRtaW46c2VjcmV0")),
        );

        let body = json!({
            "expected_revision": 0,
            "pools": [{ "url": "stratum+tcp://zec.2miners.com:1010", "worker": "t1Lan.1", "password": "x" }]
        })
        .to_string();

        let (status, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 403);

        let (status, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 403);

        let (status, resp_body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nOrigin: http://192.168.1.55\r\nSec-Fetch-Site: same-origin\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert_eq!(status, 200, "lan save failed: {resp_body}");
        let saved: Value = serde_json::from_str(&resp_body).unwrap();
        assert_eq!(saved["revision"], 1);
        assert_eq!(saved["pools"][0]["worker"], "t1Lan.1");

        mock_agent.join().unwrap();
    }
}
