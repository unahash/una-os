// SPDX-License-Identifier: AGPL-3.0-only
//! Production frequency & voltage scanner proxy (`/api/v1/scanner/*`) forwarding
//! to the connected board-support agent's `/api/scanner/*` endpoints.

use crate::{
    agent_client::{
        demo_guest_host_from_env, is_json_content_type, parse_basic_auth, parse_loopback_origin,
        AgentError, AllowedOrigin, BoardAgentClient, PostJsonOutcome,
    },
    error_response, error_response_with,
    http::{Request, ResponseOptions},
    json_response,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{env, io, net::TcpStream, sync::Mutex, time::Duration};
use ureq::http::HeaderValue;

pub const PREFIX: &str = "/api/v1/scanner/";
pub const STATUS: &str = "/api/v1/scanner/status";
pub const START: &str = "/api/v1/scanner/start";
pub const STOP: &str = "/api/v1/scanner/stop";
pub const REPORTS: &str = "/api/v1/scanner/reports";
pub const REPORTS_PREFIX: &str = "/api/v1/scanner/reports/";
pub const APPLY: &str = "/api/v1/scanner/apply";
const MAX_REVISION: u64 = (1 << 53) - 1;

pub struct ScannerProxy {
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
struct StartScanRequest {
    freq_min_mhz: u16,
    freq_max_mhz: u16,
    freq_step_mhz: u16,
    #[serde(default)]
    voltage_min_mv: Option<u16>,
    #[serde(default)]
    voltage_max_mv: Option<u16>,
    #[serde(default)]
    voltage_step_mv: Option<u16>,
    step_duration_secs: u64,
    max_temp_c: f64,
    boards: Vec<bool>,
    #[serde(default)]
    fan_percent: Option<u8>,
    #[serde(default)]
    auto_resume: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApplyScanRequest {
    freq_mhz: u16,
    #[serde(default)]
    voltage_mv: Option<u16>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    profile_name: Option<String>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    expected_revision: Option<u64>,
}

fn is_valid_report_id(id: &str) -> bool {
    (4..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

fn is_valid_delete_report_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn write_error(
    error: AgentError,
    stream: &mut TcpStream,
    head: bool,
    challenge_on_auth: bool,
) -> io::Result<()> {
    let (status, code, text) = match error {
        AgentError::Invalid => (400, "invalid_request", "Invalid scanner request."),
        AgentError::Authenticate => (
            401,
            "authentication_required",
            "Authentication is required to use the frequency scanner.",
        ),
        AgentError::Forbidden => (403, "forbidden", "Request origin is not allowed."),
        AgentError::NotFound => (404, "not_found", "Scanner report was not found."),
        AgentError::Conflict => (
            409,
            "operating_conflict",
            "Another scan or device operation is already in progress.",
        ),
        AgentError::Unavailable => (
            503,
            "data_unavailable",
            "Frequency scanner service is unavailable.",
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
    path.starts_with(PREFIX)
}

impl ScannerProxy {
    pub fn from_env() -> io::Result<Self> {
        let addr_raw = env::var_os("UNA_SCANNER_AGENT_ADDR")
            .or_else(|| env::var_os("UNA_OPERATING_AGENT_ADDR"))
            .or_else(|| env::var_os("UNA_POOLS_AGENT_ADDR"))
            .or_else(|| env::var_os("UNA_BOARD_SUPPORT_UPDATER_ADDR"));
        let Some(addr_raw) = addr_raw else {
            return Ok(Self { upstream: None });
        };

        let agent_origin = parse_loopback_origin("scanner agent address", &addr_raw)?;
        let guest_host = demo_guest_host_from_env()?;
        let browser_origin = match env::var("UNA_BOARD_SUPPORT_ORIGIN")
            .ok()
            .filter(|v| !v.is_empty())
        {
            Some(raw) => AllowedOrigin::parse(&raw, "UNA_BOARD_SUPPORT_ORIGIN")?,
            None => AllowedOrigin::same_host_from_env()?,
        };
        Ok(Self::with_upstream(
            agent_origin,
            guest_host,
            browser_origin,
            None,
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
                agent: BoardAgentClient::new(agent_origin, guest_host, Duration::from_secs(10)),
                browser_origin,
                default_auth,
                write_lock: Mutex::new(()),
            }),
        }
    }

    pub fn handle(&self, stream: &mut TcpStream, request: &Request) -> io::Result<()> {
        let head = request.method == "HEAD";
        let method = request.method.as_str();
        let path = request.path.as_str();
        let query = request.query.as_str();

        enum Route<'a> {
            Status,
            Start,
            Stop,
            Reports,
            Report(&'a str),
            DeleteReport(&'a str),
            Apply,
        }

        let (route, challenge_on_auth) = match (method, path, query) {
            ("GET" | "HEAD", STATUS, "") => (Route::Status, false),
            ("GET" | "HEAD", STATUS, "authenticate=1") => (Route::Status, true),
            ("POST", START, "") => (Route::Start, true),
            ("POST", STOP, "") => (Route::Stop, true),
            ("GET" | "HEAD", REPORTS, "") => (Route::Reports, false),
            ("GET" | "HEAD", REPORTS, "authenticate=1") => (Route::Reports, true),
            ("GET" | "HEAD", p, "") if p.starts_with(REPORTS_PREFIX) => {
                (Route::Report(&p[REPORTS_PREFIX.len()..]), false)
            }
            ("GET" | "HEAD", p, "authenticate=1") if p.starts_with(REPORTS_PREFIX) => {
                (Route::Report(&p[REPORTS_PREFIX.len()..]), true)
            }
            ("DELETE", p, "") if p.starts_with(REPORTS_PREFIX) => {
                (Route::DeleteReport(&p[REPORTS_PREFIX.len()..]), true)
            }
            ("POST", APPLY, "") => (Route::Apply, true),
            ("GET" | "HEAD" | "POST" | "DELETE", _, _) if !query.is_empty() => {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
            (_, p, "")
                if matches!(p, STATUS | START | STOP | REPORTS | APPLY)
                    || p.starts_with(REPORTS_PREFIX) =>
            {
                let allow = if matches!(p, START | STOP | APPLY) {
                    "POST"
                } else if p.starts_with(REPORTS_PREFIX) {
                    "GET, HEAD, DELETE"
                } else {
                    "GET, HEAD"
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
        match route {
            Route::Start => match upstream.start_scan(request) {
                Ok(PostJsonOutcome::Ok(body)) => json_response(stream, 200, &body, head, None),
                Ok(PostJsonOutcome::BadRequest(Some(message))) => {
                    json_response(stream, 400, &json!({ "error": message }), head, None)
                }
                Ok(PostJsonOutcome::BadRequest(None)) => {
                    write_error(AgentError::Invalid, stream, head, challenge_on_auth)
                }
                Err(error) => write_error(error, stream, head, challenge_on_auth),
            },
            _ => {
                let result = match route {
                    Route::Status => upstream.get_status(request),
                    Route::Stop => upstream.stop_scan(request),
                    Route::Reports => upstream.list_reports(request),
                    Route::Report(id) => upstream.get_report(request, id),
                    Route::DeleteReport(id) => upstream.delete_report(request, id),
                    Route::Apply => upstream.apply_best(request),
                    Route::Start => unreachable!(),
                };
                match result {
                    Ok(body) => json_response(stream, 200, &body, head, None),
                    Err(error) => write_error(error, stream, head, challenge_on_auth),
                }
            }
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

    fn get_status(&self, request: &Request) -> Result<Value, AgentError> {
        let auth = self.resolve_auth(request)?;
        self.agent.get_json("/api/scanner/status", &auth)
    }

    fn list_reports(&self, request: &Request) -> Result<Value, AgentError> {
        let auth = self.resolve_auth(request)?;
        self.agent.get_json("/api/scanner/reports", &auth)
    }

    fn get_report(&self, request: &Request, id: &str) -> Result<Value, AgentError> {
        let auth = self.resolve_auth(request)?;
        if !is_valid_report_id(id) {
            return Err(AgentError::Invalid);
        }
        self.agent
            .get_json(&format!("/api/scanner/reports/{id}"), &auth)
    }

    fn delete_report(&self, request: &Request, id: &str) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        let auth = self.resolve_auth(request)?;
        if !is_valid_delete_report_id(id) {
            return Err(AgentError::Invalid);
        }
        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        self.agent
            .delete_json(&format!("/api/scanner/reports/{id}"), &auth, &csrf)
    }

    fn start_scan(&self, request: &Request) -> Result<PostJsonOutcome, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let auth = self.resolve_auth(request)?;
        let parsed: StartScanRequest =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if parsed.freq_min_mhz == 0
            || parsed.freq_step_mhz == 0
            || parsed.freq_min_mhz > parsed.freq_max_mhz
            || !(5..=3600).contains(&parsed.step_duration_secs)
            || !parsed.max_temp_c.is_finite()
            || !(55.0..=85.0).contains(&parsed.max_temp_c)
            || parsed.boards.is_empty()
            || parsed.boards.len() > 8
            || !parsed.boards.iter().any(|&enabled| enabled)
        {
            return Err(AgentError::Invalid);
        }
        if let Some(fan) = parsed.fan_percent {
            if !(20..=100).contains(&fan) {
                return Err(AgentError::Invalid);
            }
        }
        match (
            parsed.voltage_min_mv,
            parsed.voltage_max_mv,
            parsed.voltage_step_mv,
        ) {
            (None, None, None) => {}
            (Some(vmin), Some(vmax), Some(vstep)) if vmin > 0 && vmin <= vmax && vstep > 0 => {}
            _ => return Err(AgentError::Invalid),
        }

        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        let mut payload: Value =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if let Some(auto_resume) = parsed.auto_resume {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("auto_resume".to_owned(), json!(auto_resume));
            }
        }
        self.agent
            .post_json_passthrough_bad_request("/api/scanner/start", &auth, &csrf, &payload)
    }

    fn stop_scan(&self, request: &Request) -> Result<Value, AgentError> {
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
            .post_json("/api/scanner/stop", &auth, &csrf, &json!({}))
    }

    fn apply_best(&self, request: &Request) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let auth = self.resolve_auth(request)?;
        let parsed: ApplyScanRequest =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if !(100..=2000).contains(&parsed.freq_mhz) {
            return Err(AgentError::Invalid);
        }
        if let Some(v) = parsed.voltage_mv {
            if !(400..=1500).contains(&v) {
                return Err(AgentError::Invalid);
            }
        }
        if let Some(name) = &parsed.name {
            if name.trim().is_empty() || name.len() > 64 {
                return Err(AgentError::Invalid);
            }
        }
        if let Some(profile_name) = &parsed.profile_name {
            if profile_name.trim().is_empty() || profile_name.len() > 64 {
                return Err(AgentError::Invalid);
            }
        }
        if let Some(mode) = &parsed.mode {
            if !matches!(mode.as_str(), "performance" | "power_save") {
                return Err(AgentError::Invalid);
            }
        }
        if let Some(rev) = parsed.expected_revision {
            if rev > MAX_REVISION {
                return Err(AgentError::Invalid);
            }
        }

        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        let payload: Value =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        self.agent
            .post_json("/api/scanner/apply", &auth, &csrf, &payload)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{read_request, BASIC_AUTH_REALM};
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    const AUTH: &str = "Basic YWRtaW46c2VjcmV0";

    fn send_http(proxy: &ScannerProxy, raw_request: &str) -> (u16, String, String) {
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

    fn spawn_mock_agent() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let Ok(Some(req)) = read_request(&mut stream) else {
                    continue;
                };
                if req.header("authorization") != Some(AUTH) {
                    let _ = error_response(&mut stream, 401, "auth", "Denied", false, None);
                    continue;
                }
                let (code, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => (200, json!({ "request_token": "csrf-scan-789" })),
                    ("GET", "/api/scanner/status") => (
                        200,
                        json!({
                            "state": "idle",
                            "capabilities": {
                                "family": "z15",
                                "freq_min_mhz": 450,
                                "freq_max_mhz": 900,
                                "default_step_mhz": 25,
                                "voltage_supported": false,
                                "voltage_min_mv": null,
                                "voltage_max_mv": null,
                                "board_count": 3
                            },
                            "config": null,
                            "progress": {
                                "current_step": 0,
                                "total_steps": 0,
                                "current_freq_mhz": null,
                                "current_voltage_mv": null,
                                "elapsed_secs": 0,
                                "remaining_secs": 0
                            },
                            "steps": [],
                            "best": null,
                            "active_report_id": null,
                            "error": null
                        }),
                    ),
                    ("POST", "/api/scanner/start") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-scan-789"));
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        if body["freq_min_mhz"] == 777 {
                            (409, json!({ "error": "scan_active" }))
                        } else {
                            (
                                200,
                                json!({ "state": "running", "steps": [], "best": null }),
                            )
                        }
                    }
                    ("POST", "/api/scanner/stop") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-scan-789"));
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        assert_eq!(body, json!({}));
                        (
                            200,
                            json!({ "state": "stopped", "steps": [], "best": null }),
                        )
                    }
                    ("GET", "/api/scanner/reports") => (
                        200,
                        json!({
                            "reports": [
                                {
                                    "id": "scan-20261230-233000-a1b2c3",
                                    "created_at_unix": 1798673400,
                                    "family": "z15",
                                    "state": "completed",
                                    "step_count": 5,
                                    "config": {},
                                    "best": { "freq_mhz": 750, "avg_hashrate_ksol": 220.5, "max_temp_c": 68.0 }
                                }
                            ]
                        }),
                    ),
                    ("GET", "/api/scanner/reports/scan-20261230-233000-a1b2c3") => (
                        200,
                        json!({
                            "id": "scan-20261230-233000-a1b2c3",
                            "created_at_unix": 1798673400,
                            "finished_at_unix": 1798673700,
                            "family": "z15",
                            "state": "completed",
                            "config": {},
                            "steps": [],
                            "best": null,
                            "error": null
                        }),
                    ),
                    ("GET", "/api/scanner/reports/missing-report-9999") => {
                        (404, json!({ "error": "not_found" }))
                    }
                    ("POST", "/api/scanner/apply") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-scan-789"));
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        (
                            200,
                            json!({
                                "ok": true,
                                "profile_name": body["name"].as_str().unwrap_or("Scan 750 MHz"),
                                "profile_id": "0123456789abcdef0123456789abcdef",
                                "revision": 4
                            }),
                        )
                    }
                    _ => (404, json!({ "error": "not_found" })),
                };
                let _ = json_response(&mut stream, code, &body, false, None);
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn auth_challenges_and_report_id_validation() {
        let origin = spawn_mock_agent();
        let proxy = ScannerProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        // Background status poll: 401 without WWW-Authenticate
        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/scanner/status HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(!hdrs.to_ascii_lowercase().contains("www-authenticate:"));

        // Explicit ?authenticate=1: 401 WITH unified realm
        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/scanner/status?authenticate=1 HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains(&format!(
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\", charset=\"UTF-8\""
        )));

        // Invalid report IDs rejected with 400 (path traversal, uppercase, too short)
        for bad_id in ["abc", "BAD_ID", "../secret", "a/b/c", "bad!id"] {
            let (st, _, _) = send_http(
                &proxy,
                &format!(
                    "GET /api/v1/scanner/reports/{bad_id} HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
                ),
            );
            assert_eq!(st, 400, "expected 400 for invalid report id {bad_id:?}");
        }

        // Valid missing report ID returns 404
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/scanner/reports/missing-report-9999 HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 404);

        // Method not allowed checks
        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/scanner/start HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 405);
        assert!(hdrs.contains("Allow: POST"));
    }

    #[test]
    fn proxies_full_scanner_lifecycle_with_csrf_and_origin_enforcement() {
        let origin = spawn_mock_agent();
        let proxy = ScannerProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        // Status
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/scanner/status HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let status: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(status["state"], "idle");
        assert_eq!(status["capabilities"]["family"], "z15");

        // Start scan (valid)
        let start = json!({
            "freq_min_mhz": 600,
            "freq_max_mhz": 800,
            "freq_step_mhz": 25,
            "voltage_min_mv": null,
            "voltage_max_mv": null,
            "voltage_step_mv": null,
            "step_duration_secs": 60,
            "max_temp_c": 80.0,
            "boards": [true, true, true],
            "fan_percent": null
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/start HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{start}",
                start.len()
            ),
        );
        assert_eq!(st, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["state"],
            "running"
        );

        // Start scan with bad origin -> 403
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/start HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{start}",
                start.len()
            ),
        );
        assert_eq!(st, 403);

        // Start scan with invalid range -> 400
        let bad_start = json!({
            "freq_min_mhz": 850,
            "freq_max_mhz": 700,
            "freq_step_mhz": 25,
            "step_duration_secs": 60,
            "max_temp_c": 80.0,
            "boards": [true, true, true]
        })
        .to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/start HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{bad_start}",
                bad_start.len()
            ),
        );
        assert_eq!(st, 400);

        // Start scan conflict -> 409
        let conflict_start = json!({
            "freq_min_mhz": 777,
            "freq_max_mhz": 800,
            "freq_step_mhz": 25,
            "step_duration_secs": 60,
            "max_temp_c": 80.0,
            "boards": [true, true, true]
        })
        .to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/start HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{conflict_start}",
                conflict_start.len()
            ),
        );
        assert_eq!(st, 409);

        // Stop scan (empty body)
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/stop HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["state"],
            "stopped"
        );

        // List reports
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/scanner/reports HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let reports: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(reports["reports"][0]["id"], "scan-20261230-233000-a1b2c3");

        // Get single report
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/scanner/reports/scan-20261230-233000-a1b2c3 HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let report: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(report["state"], "completed");

        // Apply best profile
        let apply = json!({
            "freq_mhz": 750,
            "voltage_mv": null,
            "name": "Scan 750 MHz",
            "expected_revision": null
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/apply HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{apply}",
                apply.len()
            ),
        );
        assert_eq!(st, 200);
        let applied: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(applied["ok"], true);
        assert_eq!(applied["profile_name"], "Scan 750 MHz");

        // Apply power_save mode with profile_name succeeds; invalid mode returns 400
        let apply_eco = json!({
            "freq_mhz": 650,
            "voltage_mv": null,
            "mode": "power_save",
            "profile_name": "Eco 650 MHz",
            "expected_revision": null
        })
        .to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/apply HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{apply_eco}",
                apply_eco.len()
            ),
        );
        assert_eq!(st, 200);

        let apply_bad_mode = json!({
            "freq_mhz": 650,
            "mode": "turbo_invalid"
        })
        .to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/apply HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{apply_bad_mode}",
                apply_bad_mode.len()
            ),
        );
        assert_eq!(st, 400);
    }

    #[test]
    fn start_scan_allows_1mhz_step_and_forwards_clean_400_error_messages() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            // 3 start attempts => 3 CSRF + 3 POST = 6 requests
            for _ in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                let (status, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => {
                        (200, json!({"request_token": "tok-1mhz"}).to_string())
                    }
                    ("POST", "/api/scanner/start") => {
                        let parsed: Value = serde_json::from_slice(&req.body).unwrap();
                        let min = parsed["freq_min_mhz"].as_u64().unwrap_or(0);
                        let max = parsed["freq_max_mhz"].as_u64().unwrap_or(0);
                        let step = parsed["freq_step_mhz"].as_u64().unwrap_or(1);
                        let steps = (max.saturating_sub(min)) / step + 1;
                        if steps > 128 && min == 600 {
                            (
                                400,
                                json!({"error": "Too many scan steps (201, max 128)"}).to_string(),
                            )
                        } else if steps > 128 {
                            (
                                400,
                                json!({"error": "Internal failure at http://127.0.0.1:8080/etc/secret"})
                                    .to_string(),
                            )
                        } else {
                            (
                                200,
                                json!({"state": "running", "config": parsed}).to_string(),
                            )
                        }
                    }
                    _ => (404, json!({"error": "not found"}).to_string()),
                };
                let line = if status == 200 {
                    "200 OK"
                } else {
                    "400 Bad Request"
                };
                let resp = format!(
                    "HTTP/1.1 {line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let proxy = ScannerProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::Exact("http://miner.local".to_owned()),
            None,
        );

        // 1 MHz step with valid count succeeds
        let ok_payload = json!({
            "freq_min_mhz": 790,
            "freq_max_mhz": 800,
            "freq_step_mhz": 1,
            "step_duration_secs": 15,
            "max_temp_c": 80.0,
            "boards": [true, true, true],
            "fan_percent": null
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/start HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{ok_payload}",
                ok_payload.len()
            ),
        );
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["state"], "running");
        assert_eq!(parsed["config"]["freq_step_mhz"], 1);

        // Upstream 400 clean validation message is forwarded
        let too_many = json!({
            "freq_min_mhz": 600,
            "freq_max_mhz": 800,
            "freq_step_mhz": 1,
            "step_duration_secs": 15,
            "max_temp_c": 80.0,
            "boards": [true, true, true],
            "fan_percent": null
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/start HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{too_many}",
                too_many.len()
            ),
        );
        assert_eq!(st, 400);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["error"], "Too many scan steps (201, max 128)");

        // Upstream 400 containing internal URL/path is stripped to generic error
        let leaky = json!({
            "freq_min_mhz": 601,
            "freq_max_mhz": 801,
            "freq_step_mhz": 1,
            "step_duration_secs": 15,
            "max_temp_c": 80.0,
            "boards": [true, true, true],
            "fan_percent": null
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/start HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{leaky}",
                leaky.len()
            ),
        );
        assert_eq!(st, 400);
        assert!(!body.contains("127.0.0.1"));
        assert!(!body.contains("/etc/secret"));

        handle.join().unwrap();
    }

    #[test]
    fn deletes_saved_report_with_csrf_origin_and_id_validation() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                let (code, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => (200, json!({ "request_token": "csrf-del-55" })),
                    ("DELETE", "/api/scanner/reports/Scan_Report-01") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-del-55"));
                        assert_eq!(req.header("x-una-request-token"), Some("csrf-del-55"));
                        (200, json!({ "deleted": true, "id": "Scan_Report-01" }))
                    }
                    ("DELETE", "/api/scanner/reports/missing-id") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-del-55"));
                        (404, json!({ "error": "not_found" }))
                    }
                    _ => (404, json!({ "error": "unexpected" })),
                };
                let _ = json_response(&mut stream, code, &body, false, None);
            }
        });
        let proxy = ScannerProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        // Missing auth -> 401 with WWW-Authenticate
        let (st, hdrs, _) = send_http(
            &proxy,
            "DELETE /api/v1/scanner/reports/Scan_Report-01 HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains("WWW-Authenticate:"));

        // Cross-origin rejected -> 403
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "DELETE /api/v1/scanner/reports/Scan_Report-01 HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://evil.example\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 403);

        // Invalid report IDs -> 400
        let too_long = "a".repeat(65);
        for bad in ["", "../secret", "a/b", "bad!id", too_long.as_str()] {
            let (st, _, _) = send_http(
                &proxy,
                &format!(
                    "DELETE /api/v1/scanner/reports/{bad} HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\n\r\n"
                ),
            );
            assert_eq!(st, 400, "expected 400 for bad delete id {bad:?}");
        }

        // Method not allowed includes DELETE in Allow header
        let (st, hdrs, _) = send_http(
            &proxy,
            "POST /api/v1/scanner/reports/Scan_Report-01 HTTP/1.1\r\nHost: miner.local\r\n\r\n",
        );
        assert_eq!(st, 405);
        assert!(hdrs.contains("Allow: GET, HEAD, DELETE"));

        // Valid delete -> 200
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "DELETE /api/v1/scanner/reports/Scan_Report-01 HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["deleted"], true);
        assert_eq!(parsed["id"], "Scan_Report-01");

        // Missing report -> 404
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "DELETE /api/v1/scanner/reports/missing-id HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 404);

        handle.join().unwrap();
    }

    #[test]
    fn auto_resume_forwards_on_start_and_resume_status_passes_through() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            // 2 valid start requests (2 CSRF + 2 POST) + 1 status GET + 1 report GET = 6 requests
            for _ in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                let (code, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => (200, json!({"request_token": "tok-resume"})),
                    ("POST", "/api/scanner/start") => {
                        let parsed: Value = serde_json::from_slice(&req.body).unwrap();
                        (200, json!({"state": "running", "config": parsed}))
                    }
                    ("GET", "/api/scanner/status") => (
                        200,
                        json!({
                            "state": "completed",
                            "resumed_profile": "Eco 650",
                            "resume_error": null
                        }),
                    ),
                    ("GET", "/api/scanner/reports/scan-resume-1") => (
                        200,
                        json!({
                            "id": "scan-resume-1",
                            "state": "completed",
                            "resumed_profile": null,
                            "resume_error": "Profile missing"
                        }),
                    ),
                    _ => (404, json!({"error": "not_found"})),
                };
                let _ = json_response(&mut stream, code, &body, false, None);
            }
        });

        let proxy = ScannerProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::Exact("http://miner.local".to_owned()),
            None,
        );

        for expected in [false, true] {
            let payload = json!({
                "freq_min_mhz": 600,
                "freq_max_mhz": 700,
                "freq_step_mhz": 25,
                "step_duration_secs": 30,
                "max_temp_c": 80.0,
                "boards": [true, true, true],
                "fan_percent": null,
                "auto_resume": expected
            })
            .to_string();
            let (st, _, body) = send_http(
                &proxy,
                &format!(
                    "POST /api/v1/scanner/start HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{payload}",
                    payload.len()
                ),
            );
            assert_eq!(st, 200);
            let parsed: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(parsed["config"]["auto_resume"], expected);
        }

        // Non-boolean auto_resume is rejected with 400
        let bad_payload = json!({
            "freq_min_mhz": 600,
            "freq_max_mhz": 700,
            "freq_step_mhz": 25,
            "step_duration_secs": 30,
            "max_temp_c": 80.0,
            "boards": [true],
            "auto_resume": "yes"
        })
        .to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/scanner/start HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{bad_payload}",
                bad_payload.len()
            ),
        );
        assert_eq!(st, 400);

        // Status passes through resumed_profile
        let (st, _, body) = send_http(
            &proxy,
            &format!("GET /api/v1/scanner/status HTTP/1.1\r\nHost: miner.local\r\nAuthorization: {AUTH}\r\n\r\n"),
        );
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["resumed_profile"], "Eco 650");
        assert!(parsed["resume_error"].is_null());

        // Report passes through resume_error
        let (st, _, body) = send_http(
            &proxy,
            &format!("GET /api/v1/scanner/reports/scan-resume-1 HTTP/1.1\r\nHost: miner.local\r\nAuthorization: {AUTH}\r\n\r\n"),
        );
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert!(parsed["resumed_profile"].is_null());
        assert_eq!(parsed["resume_error"], "Profile missing");

        handle.join().unwrap();
    }
}
