// SPDX-License-Identifier: AGPL-3.0-only
//! Board-agnostic pool configuration proxy (`/api/v1/pools`) forwarding to the
//! connected board-support agent's `/api/pools` endpoint.

use crate::{
    agent_client::{
        demo_guest_host_from_env, is_json_content_type, load_auth_file, new_agent,
        parse_basic_auth, parse_loopback_origin, AgentError, AllowedOrigin, BoardAgentClient,
    },
    error_response, error_response_with,
    http::{Request, ResponseOptions},
    json_response,
};
use serde::Deserialize;
use serde_json::Value;
use std::{env, io, net::TcpStream, sync::Mutex, time::Duration};
use ureq::{http::HeaderValue, Agent};

pub const PATH: &str = "/api/v1/pools";
pub const PRESETS_PATH: &str = "/api/v1/pools/presets";
pub const PRESETS_ACTIVATE_PATH: &str = "/api/v1/pools/presets/activate";
pub const RECONNECT_PATH: &str = "/api/v1/pools/reconnect";
pub const PROBE_PATH: &str = "/api/v1/pools/probe";
const MAX_REVISION: u64 = (1 << 53) - 1;
const ALLOWED_METHODS: &str = "GET, HEAD, POST";

pub struct PoolsProxy {
    upstream: Option<Upstream>,
}

struct Upstream {
    agent: BoardAgentClient,
    probe_client: Agent,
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PoolPresetRequest {
    expected_revision: u64,
    #[serde(default)]
    delete_id: Option<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    pools: Option<Vec<PoolEntryInput>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PoolPresetActivateRequest {
    expected_revision: u64,
    id: String,
}

fn is_valid_preset_id(id: &str) -> bool {
    (3..=48).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

fn is_valid_pool_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || raw.len() > 256
        || trimmed
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return false;
    }
    if let Some((scheme, rest)) = trimmed.split_once("://") {
        if rest.is_empty() {
            return false;
        }
        matches!(
            scheme.to_ascii_lowercase().as_str(),
            "stratum+tcp" | "stratum+ssl" | "stratum+tls" | "stratum2+tcp" | "wss" | "ws"
        )
    } else {
        true
    }
}

fn validate_pool_entries(pools: &[PoolEntryInput]) -> Result<(), AgentError> {
    if pools.is_empty() || pools.len() > 3 {
        return Err(AgentError::Invalid);
    }
    for entry in pools {
        if !is_valid_pool_url(&entry.url)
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
    Ok(())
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
        AgentError::NotFound => (404, "not_found", "Pool preset was not found."),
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
    matches!(
        path,
        PATH | PRESETS_PATH | PRESETS_ACTIVATE_PATH | RECONNECT_PATH | PROBE_PATH
    )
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
        let default_auth = match env::var_os("UNA_DEMO_GUEST_AUTH_FILE").filter(|v| !v.is_empty()) {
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
                probe_client: new_agent(Duration::from_secs(15)),
                browser_origin,
                default_auth,
                write_lock: Mutex::new(()),
            }),
        }
    }

    pub fn handle(&self, stream: &mut TcpStream, request: &Request) -> io::Result<()> {
        let head = request.method == "HEAD";
        let (route, challenge_on_auth) = match (
            request.method.as_str(),
            request.path.as_str(),
            request.query.as_str(),
        ) {
            ("GET" | "HEAD", PATH, "") => (Route::GetPools, false),
            ("GET" | "HEAD", PATH, "authenticate=1") => (Route::GetPools, true),
            ("POST", PATH, "") => (Route::PostPools, true),
            ("POST", PRESETS_PATH, "") => (Route::PostPresets, true),
            ("POST", PRESETS_ACTIVATE_PATH, "") => (Route::PostActivatePreset, true),
            ("POST", RECONNECT_PATH, "") => (Route::PostReconnect, true),
            ("POST", PROBE_PATH, "") => (Route::PostProbe, true),
            ("GET" | "HEAD" | "POST", _, _) if !request.query.is_empty() => {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
            (_, path, "")
                if matches!(
                    path,
                    PATH | PRESETS_PATH | PRESETS_ACTIVATE_PATH | RECONNECT_PATH | PROBE_PATH
                ) =>
            {
                let allow = if path == PATH {
                    ALLOWED_METHODS
                } else {
                    "POST"
                };
                return error_response_with(
                    stream,
                    405,
                    "method_not_allowed",
                    "Method not allowed.",
                    head,
                    ResponseOptions {
                        allow: Some(allow),
                        ..ResponseOptions::default()
                    },
                );
            }
            _ => {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
        };
        let Some(upstream) = &self.upstream else {
            return write_error(AgentError::Unavailable, stream, head, false);
        };
        let result = match route {
            Route::GetPools => upstream.get_pools(request).map(|body| (200, body)),
            Route::PostPools => upstream.post_pools(request).map(|body| (200, body)),
            Route::PostPresets => upstream.post_presets(request).map(|body| (200, body)),
            Route::PostActivatePreset => upstream
                .post_activate_preset(request)
                .map(|body| (200, body)),
            Route::PostReconnect => upstream.post_reconnect(request).map(|body| (200, body)),
            Route::PostProbe => upstream.post_probe(request).map(|body| (200, body)),
        };
        match result {
            Ok((status, body)) => json_response(stream, status, &body, head, None),
            Err(error) => write_error(error, stream, head, challenge_on_auth),
        }
    }
}

enum Route {
    GetPools,
    PostPools,
    PostPresets,
    PostActivatePreset,
    PostReconnect,
    PostProbe,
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
        if parsed.expected_revision > MAX_REVISION {
            return Err(AgentError::Invalid);
        }
        validate_pool_entries(&parsed.pools)?;

        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        let payload: Value =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        self.agent.post_json("/api/pools", &auth, &csrf, &payload)
    }

    fn post_presets(&self, request: &Request) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }

        let auth = self.resolve_auth(request)?;
        let parsed: PoolPresetRequest =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if parsed.expected_revision > MAX_REVISION {
            return Err(AgentError::Invalid);
        }
        if let Some(delete_id) = &parsed.delete_id {
            if parsed.id.is_some()
                || parsed.name.is_some()
                || parsed.pools.is_some()
                || !is_valid_preset_id(delete_id)
            {
                return Err(AgentError::Invalid);
            }
        } else {
            let Some(name) = &parsed.name else {
                return Err(AgentError::Invalid);
            };
            if name.trim().is_empty() || name.len() > 128 {
                return Err(AgentError::Invalid);
            }
            if let Some(id) = &parsed.id {
                if !is_valid_preset_id(id) {
                    return Err(AgentError::Invalid);
                }
            }
            let Some(pools) = &parsed.pools else {
                return Err(AgentError::Invalid);
            };
            validate_pool_entries(pools)?;
        }

        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        let payload: Value =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        self.agent
            .post_json("/api/pools/presets", &auth, &csrf, &payload)
    }

    fn post_activate_preset(&self, request: &Request) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }

        let auth = self.resolve_auth(request)?;
        let parsed: PoolPresetActivateRequest =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if parsed.expected_revision > MAX_REVISION || !is_valid_preset_id(&parsed.id) {
            return Err(AgentError::Invalid);
        }

        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        let payload: Value =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        self.agent
            .post_json("/api/pools/presets/activate", &auth, &csrf, &payload)
    }

    fn post_reconnect(&self, request: &Request) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !request.body.is_empty() {
            if !is_json_content_type(request) {
                return Err(AgentError::Invalid);
            }
            let parsed: Value =
                serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
            if parsed.as_object().is_none_or(|map| !map.is_empty()) {
                return Err(AgentError::Invalid);
            }
        }
        let auth = self.resolve_auth(request)?;
        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        self.agent
            .post_json("/api/pools/reconnect", &auth, &csrf, &serde_json::json!({}))
    }

    fn post_probe(&self, request: &Request) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        let payload = if request.body.is_empty() {
            serde_json::json!({})
        } else {
            if !is_json_content_type(request) {
                return Err(AgentError::Invalid);
            }
            let parsed: Value =
                serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
            let Some(map) = parsed.as_object() else {
                return Err(AgentError::Invalid);
            };
            if let Some(urls) = map.get("urls") {
                let Some(arr) = urls.as_array() else {
                    return Err(AgentError::Invalid);
                };
                if arr.len() > 16 {
                    return Err(AgentError::Invalid);
                }
                for item in arr {
                    let Some(url) = item.as_str() else {
                        return Err(AgentError::Invalid);
                    };
                    if !is_valid_pool_url(url) {
                        return Err(AgentError::Invalid);
                    }
                }
            }
            parsed
        };
        let auth = self.resolve_auth(request)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        self.agent.post_json_with(
            &self.probe_client,
            "/api/pools/probe",
            &auth,
            &csrf,
            &payload,
        )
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

    #[test]
    fn proxies_pool_presets_crud_and_activate_and_preserves_preset_fields() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mock_addr = listener.local_addr().unwrap();

        let mock_agent = thread::spawn(move || {
            for _ in 0..9 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                assert_eq!(req.header("authorization"), Some("Basic YWRtaW46c2VjcmV0"));
                let (status, payload) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/pools") => (
                        200,
                        json!({
                            "revision": 2,
                            "pools": [
                                { "url": "stratum+tcp://zec-ru.kryptex.network:7042", "worker": "t1Addr.1", "password_set": true }
                            ],
                            "active_preset_id": "kryptex-ru",
                            "presets": [
                                {
                                    "id": "kryptex-ru",
                                    "name": "Kryptex ZEC RU",
                                    "pools": [
                                        { "url": "stratum+tcp://zec-ru.kryptex.network:7042", "worker": "t1Addr.1", "password_set": true }
                                    ]
                                }
                            ]
                        }),
                    ),
                    ("GET", "/api/status") => (200, json!({ "request_token": "csrf-preset-1" })),
                    ("POST", "/api/pools/presets") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-preset-1"));
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        if body.get("delete_id").and_then(Value::as_str) == Some("missing-id") {
                            (404, json!({ "error": "not_found" }))
                        } else if body.get("delete_id").is_some() {
                            (
                                200,
                                json!({
                                    "revision": 4,
                                    "pools": [],
                                    "active_preset_id": null,
                                    "presets": []
                                }),
                            )
                        } else {
                            (
                                200,
                                json!({
                                    "revision": 3,
                                    "pools": [],
                                    "active_preset_id": "kryptex-ru",
                                    "presets": [
                                        {
                                            "id": "una-pool",
                                            "name": body["name"],
                                            "pools": [
                                                { "url": body["pools"][0]["url"], "worker": body["pools"][0]["worker"], "password_set": true }
                                            ]
                                        }
                                    ]
                                }),
                            )
                        }
                    }
                    ("POST", "/api/pools/presets/activate") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-preset-1"));
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        (
                            200,
                            json!({
                                "revision": 5,
                                "pools": [
                                    { "url": "stratum+tcp://zec-ru.unapools.com:3333", "worker": "t1Addr.1", "password_set": true }
                                ],
                                "active_preset_id": body["id"],
                                "presets": []
                            }),
                        )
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
            None,
        );
        let auth = "Basic YWRtaW46c2VjcmV0";

        // GET preserves presets and active_preset_id
        let (st, body) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nAuthorization: {auth}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let snap: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(snap["active_preset_id"], "kryptex-ru");
        assert_eq!(snap["presets"][0]["name"], "Kryptex ZEC RU");

        // Create preset
        let create = json!({
            "expected_revision": 2,
            "id": null,
            "name": "UNA Pool",
            "pools": [{ "url": "stratum+tcp://zec-ru.unapools.com:3333", "worker": "t1Addr.1", "password": "x" }]
        })
        .to_string();
        let (st, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/presets HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{create}",
                create.len()
            ),
        );
        assert_eq!(st, 200);
        let created: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(created["revision"], 3);
        assert_eq!(created["presets"][0]["id"], "una-pool");

        // Activate preset
        let activate = json!({ "expected_revision": 3, "id": "una-pool" }).to_string();
        let (st, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/presets/activate HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{activate}",
                activate.len()
            ),
        );
        assert_eq!(st, 200);
        let activated: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(activated["active_preset_id"], "una-pool");

        // Delete missing preset returns 404
        let del_missing = json!({ "expected_revision": 5, "delete_id": "missing-id" }).to_string();
        let (st, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/presets HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{del_missing}",
                del_missing.len()
            ),
        );
        assert_eq!(st, 404);

        // Delete existing preset returns 200
        let del_ok = json!({ "expected_revision": 5, "delete_id": "una-pool" }).to_string();
        let (st, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/presets HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{del_ok}",
                del_ok.len()
            ),
        );
        assert_eq!(st, 200);
        let deleted: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(deleted["active_preset_id"], Value::Null);

        // Bad origin rejected with 403
        let (st, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/presets/activate HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{activate}",
                activate.len()
            ),
        );
        assert_eq!(st, 403);

        // Invalid preset ID rejected with 400
        let bad_id = json!({ "expected_revision": 5, "id": "BAD/ID!" }).to_string();
        let (st, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/presets/activate HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{bad_id}",
                bad_id.len()
            ),
        );
        assert_eq!(st, 400);

        // GET on preset mutation endpoint returns 405 with Allow: POST
        let (st, hdrs, _) = send_http_raw(
            &proxy,
            "GET /api/v1/pools/presets HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(st, 405);
        assert!(hdrs.contains("Allow: POST"));

        let _ = mock_agent.join();
    }

    #[test]
    fn proxies_pool_reconnect_with_csrf_and_origin_enforcement() {
        let auth = "Basic YWRtaW46c2VjcmV0";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let mock_agent = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                assert_eq!(req.header("authorization"), Some(auth));
                match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => {
                        let _ = json_response(
                            &mut stream,
                            200,
                            &json!({"request_token": "csrf-reconnect-42"}),
                            false,
                            None,
                        );
                    }
                    ("POST", "/api/pools/reconnect") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-reconnect-42"));
                        assert_eq!(req.header("x-una-request-token"), Some("csrf-reconnect-42"));
                        let _ = json_response(
                            &mut stream,
                            200,
                            &json!({"ok": true, "reconnecting": true}),
                            false,
                            None,
                        );
                    }
                    other => panic!("unexpected board agent request: {other:?}"),
                }
            }
        });

        let proxy = PoolsProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::Exact("http://localhost:8080".to_owned()),
            None,
        );

        // Wrong origin rejected
        let (st, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/reconnect HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nAuthorization: {auth}\r\n\r\n"
            ),
        );
        assert_eq!(st, 403);

        // GET returns 405 with Allow: POST
        let (st, hdrs, _) = send_http_raw(
            &proxy,
            "GET /api/v1/pools/reconnect HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(st, 405);
        assert!(hdrs.contains("Allow: POST"));

        // Valid POST forwards with CSRF
        let (st, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/reconnect HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert_eq!(st, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({"ok": true, "reconnecting": true})
        );

        mock_agent.join().unwrap();
    }

    #[test]
    fn proxies_pool_probe_and_accepts_wss_ws_pool_urls() {
        let auth = "Basic YWRtaW46c2VjcmV0";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let mock_agent = thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                assert_eq!(req.header("authorization"), Some(auth));
                match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => {
                        let _ = json_response(
                            &mut stream,
                            200,
                            &json!({"request_token": "csrf-probe-7"}),
                            false,
                            None,
                        );
                    }
                    ("POST", "/api/pools/probe") => {
                        assert_eq!(req.header("x-una-request-token"), Some("csrf-probe-7"));
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        let _ = json_response(
                            &mut stream,
                            200,
                            &json!({
                                "results": [
                                    {"url": body["urls"][0], "ok": true, "latency_ms": 14},
                                    {"url": body["urls"][1], "ok": true, "latency_ms": 48}
                                ]
                            }),
                            false,
                            None,
                        );
                    }
                    ("POST", "/api/pools") => {
                        assert_eq!(req.header("x-una-request-token"), Some("csrf-probe-7"));
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        let _ = json_response(
                            &mut stream,
                            200,
                            &json!({
                                "revision": 2,
                                "pools": body["pools"]
                            }),
                            false,
                            None,
                        );
                    }
                    other => panic!("unexpected board agent request: {other:?}"),
                }
            }
        });

        let proxy = PoolsProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::Exact("http://localhost:8080".to_owned()),
            None,
        );

        // GET /api/v1/pools/probe returns 405
        let (st, hdrs, _) = send_http_raw(
            &proxy,
            "GET /api/v1/pools/probe HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(st, 405);
        assert!(hdrs.contains("Allow: POST"));

        // Cross-origin POST rejected with 403
        let probe_body = json!({
            "urls": [
                "wss://ru-pool.unahash.com:443/zec/proxy/kryptex",
                "stratum+tcp://eu-pool.unahash.com:3333"
            ]
        })
        .to_string();
        let (st, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/probe HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{probe_body}",
                probe_body.len()
            ),
        );
        assert_eq!(st, 403);

        // Valid POST /api/v1/pools/probe forwards wss:// and stratum+tcp:// targets
        let (st, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools/probe HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{probe_body}",
                probe_body.len()
            ),
        );
        assert_eq!(st, 200);
        let res: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(res["results"][0]["latency_ms"], 14);
        assert_eq!(res["results"][1]["latency_ms"], 48);

        // POST /api/v1/pools accepts wss:// and ws:// URLs cleanly
        let save_body = json!({
            "expected_revision": 1,
            "pools": [
                {"url": "wss://ru-pool.unahash.com:443/zec/proxy/kryptex", "worker": "proxy.kryptex.acc.z15e", "password": "x"},
                {"url": "ws://proxy.example.com:8080/zec/proxy/viabtc", "worker": "proxy.viabtc.acc.z15e", "password": "x"}
            ]
        })
        .to_string();
        let (st, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:8080\r\nContent-Type: application/json\r\nAuthorization: {auth}\r\nContent-Length: {}\r\n\r\n{save_body}",
                save_body.len()
            ),
        );
        assert_eq!(st, 200);
        let saved: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            saved["pools"][0]["url"],
            "wss://ru-pool.unahash.com:443/zec/proxy/kryptex"
        );
        assert_eq!(
            saved["pools"][1]["url"],
            "ws://proxy.example.com:8080/zec/proxy/viabtc"
        );

        mock_agent.join().unwrap();
    }

    #[test]
    fn get_pools_forwards_linked_profiles_map_untouched() {
        let auth = "Basic YWRtaW46c2VjcmV0";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let req = read_request(&mut stream).unwrap().unwrap();
            assert_eq!(req.method, "GET");
            assert_eq!(req.path, "/api/pools");
            let body = json!({
                "revision": 3,
                "pools": [],
                "presets": [{ "id": "preset-kryptex", "name": "Kryptex", "pools": [] }],
                "active_preset_id": "preset-kryptex",
                "linked_profiles": { "preset-kryptex": ["Profile 1", "Night"] }
            });
            let _ = json_response(&mut stream, 200, &body, false, None);
        });

        let proxy = PoolsProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::Exact("http://localhost:8080".to_owned()),
            None,
        );
        let (st, body) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nAuthorization: {auth}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            parsed["linked_profiles"]["preset-kryptex"],
            json!(["Profile 1", "Night"])
        );
        handle.join().unwrap();
    }
}
