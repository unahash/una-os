// SPDX-License-Identifier: AGPL-3.0-only
//! Production authentication status, password rotation, and system reboot proxy
//! (`/api/v1/auth/status`, `/api/v1/auth/password`, `/api/v1/system/reboot`)
//! forwarding to the connected board-support agent.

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
use serde_json::{json, Value};
use std::{env, io, net::TcpStream, sync::Mutex, time::Duration};
use ureq::http::HeaderValue;

pub const STATUS: &str = "/api/v1/auth/status";
pub const PASSWORD: &str = "/api/v1/auth/password";
pub const REBOOT: &str = "/api/v1/system/reboot";

pub struct AuthProxy {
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
struct PasswordRequest {
    password: String,
}

fn write_error(
    error: AgentError,
    stream: &mut TcpStream,
    head: bool,
    challenge_on_auth: bool,
) -> io::Result<()> {
    let (status, code, text) = match error {
        AgentError::Invalid => (400, "invalid_request", "Invalid password request."),
        AgentError::Authenticate => (
            401,
            "authentication_required",
            "Authentication is required to manage device access.",
        ),
        AgentError::Forbidden => (403, "forbidden", "Action is not allowed."),
        AgentError::NotFound => (404, "not_found", "Requested resource was not found."),
        AgentError::Conflict => (
            409,
            "operating_conflict",
            "Another device update is in progress.",
        ),
        AgentError::Unavailable => (
            503,
            "data_unavailable",
            "Authentication service is unavailable.",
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
    matches!(path, STATUS | PASSWORD | REBOOT)
}

impl AuthProxy {
    pub fn from_env() -> io::Result<Self> {
        let addr_raw = env::var_os("UNA_AUTH_AGENT_ADDR")
            .or_else(|| env::var_os("UNA_POOLS_AGENT_ADDR"))
            .or_else(|| env::var_os("UNA_BOARD_SUPPORT_UPDATER_ADDR"));
        let Some(addr_raw) = addr_raw else {
            return Ok(Self { upstream: None });
        };

        let agent_origin = parse_loopback_origin("auth agent address", &addr_raw)?;
        let guest_host = demo_guest_host_from_env()?;
        let browser_origin = match env::var("UNA_BOARD_SUPPORT_ORIGIN")
            .ok()
            .filter(|v| !v.is_empty())
        {
            Some(raw) => AllowedOrigin::parse(&raw, "UNA_BOARD_SUPPORT_ORIGIN")?,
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
                browser_origin,
                default_auth,
                write_lock: Mutex::new(()),
            }),
        }
    }

    pub fn handle(&self, stream: &mut TcpStream, request: &Request) -> io::Result<()> {
        let head = request.method == "HEAD";
        let (action, challenge_on_auth) = match (
            request.method.as_str(),
            request.path.as_str(),
            request.query.as_str(),
        ) {
            ("GET" | "HEAD", STATUS, "") => (AuthAction::Status, false),
            ("GET" | "HEAD", STATUS, "authenticate=1") => (AuthAction::Status, true),
            ("POST", PASSWORD, "") => (AuthAction::Password, true),
            ("POST", REBOOT, "") => (AuthAction::Reboot, true),
            ("GET" | "HEAD" | "POST", _, _) if !request.query.is_empty() => {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
            (_, path, "") if matches!(path, STATUS | PASSWORD | REBOOT) => {
                let allow = if path == STATUS { "GET, HEAD" } else { "POST" };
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
        let result = match action {
            AuthAction::Status => upstream.status(request),
            AuthAction::Password => upstream.rotate_password(request),
            AuthAction::Reboot => upstream.reboot(request),
        };
        match result {
            Ok(body) => json_response(stream, 200, &body, head, None),
            Err(error) => write_error(error, stream, head, challenge_on_auth),
        }
    }
}

enum AuthAction {
    Status,
    Password,
    Reboot,
}

fn validate_password(password: &str) -> bool {
    let char_count = password.chars().count();
    !password.trim().is_empty()
        && (8..=128).contains(&char_count)
        && password.len() <= 128
        && password != "admin"
}

impl Upstream {
    fn resolve_auth(&self, request: &Request) -> Result<HeaderValue, AgentError> {
        if let Some(raw) = request.header("authorization") {
            return parse_basic_auth(raw).ok_or(AgentError::Authenticate);
        }
        self.default_auth.clone().ok_or(AgentError::Authenticate)
    }

    fn status(&self, request: &Request) -> Result<Value, AgentError> {
        let auth = self.resolve_auth(request)?;
        let status = self.agent.get_json("/api/status", &auth)?;
        let username = status["identity"]["username"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or(AgentError::Unavailable)?;
        let role = status["identity"]["role"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or(AgentError::Unavailable)?;
        let initial_password = status["initial_password"]
            .as_bool()
            .ok_or(AgentError::Unavailable)?;
        let can_update = role == "admin"
            && !initial_password
            && status["settings_writes"]["blocked"] == false
            && status["device"]["ui_runtime_mode"] == "installed";
        let mut payload = json!({
            "authenticated": true,
            "username": username,
            "role": role,
            "initialPassword": initial_password,
            "initial_password": initial_password,
            "canUpdate": can_update
        });
        if let Some(map) = payload.as_object_mut() {
            if let Some(cooling_mode) = status.get("cooling_mode").filter(|v| !v.is_null()) {
                map.insert("cooling_mode".to_owned(), cooling_mode.clone());
            }
            if let Some(voltage_available) = status
                .get("voltage_available")
                .filter(|v| !v.is_null())
                .or_else(|| {
                    status
                        .get("capabilities")
                        .and_then(|caps| caps.get("voltage_available"))
                        .filter(|v| !v.is_null())
                })
            {
                map.insert("voltage_available".to_owned(), voltage_available.clone());
            }
            if let Some(modules) = status.get("modules").filter(|v| v.is_object()) {
                map.insert("modules".to_owned(), modules.clone());
            }
            if let Some(last_error) = status.get("last_error").filter(|v| !v.is_null()) {
                map.insert("last_error".to_owned(), last_error.clone());
            }
            if let Some(alerts) = status.get("alerts").filter(|v| v.is_array()) {
                map.insert("alerts".to_owned(), alerts.clone());
            }
            if let Some(model) = status
                .pointer("/device/model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .or_else(|| {
                    status
                        .get("device_model")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                })
            {
                map.insert("device_model".to_owned(), json!(model));
            }
        }
        Ok(payload)
    }

    fn rotate_password(&self, request: &Request) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let auth = self.resolve_auth(request)?;
        let parsed: PasswordRequest =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if !validate_password(&parsed.password) {
            return Err(AgentError::Invalid);
        }
        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let status = self.agent.get_json("/api/status", &auth)?;
        let role = status["identity"]["role"].as_str();
        if role != Some("admin") {
            return Err(AgentError::Forbidden);
        }
        let username = status["identity"]["username"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or(AgentError::Unavailable)?;
        let csrf = status["request_token"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or(AgentError::Unavailable)?;
        let _ = self.agent.post_json(
            "/api/users",
            &auth,
            csrf,
            &json!({
                "action": "save",
                "username": username,
                "role": "admin",
                "password": parsed.password
            }),
        )?;
        Ok(json!({
            "ok": true,
            "username": username,
            "initialPassword": false
        }))
    }

    fn reboot(&self, request: &Request) -> Result<Value, AgentError> {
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
        let status = self.agent.get_json("/api/status", &auth)?;
        if status["identity"]["role"].as_str() != Some("admin") {
            return Err(AgentError::Forbidden);
        }
        let csrf = status["request_token"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or(AgentError::Unavailable)?;
        self.agent
            .post_json("/api/system/reboot", &auth, csrf, &json!({}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{read_request, BASIC_AUTH_REALM};
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{Arc, Mutex},
        thread,
    };

    const AUTH: &str = "Basic YWRtaW46YWRtaW4="; // admin:admin

    fn send_http(proxy: &AuthProxy, raw_request: &str) -> (u16, String, String) {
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

    fn spawn_mock_agent(
        role: &'static str,
        initial_password: bool,
    ) -> (String, Arc<Mutex<Option<Value>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(None));
        let cap = Arc::clone(&captured);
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
                    ("GET", "/api/status") => (
                        200,
                        json!({
                            "identity": {"username": "admin", "role": role},
                            "initial_password": initial_password,
                            "request_token": "csrf-auth-456",
                            "cooling_mode": "standard",
                            "voltage_available": true,
                            "modules": {
                                "ssh_service": true,
                                "telemetry_metrics": true,
                                "debug_diagnostics": false
                            },
                            "alerts": [
                                {"id": "chip-temp", "severity": "warning", "message": "Chip temperature high"}
                            ],
                            "settings_writes": {"blocked": false},
                            "device": {"ui_runtime_mode": "installed"}
                        }),
                    ),
                    ("POST", "/api/users") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-auth-456"));
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        *cap.lock().unwrap() = Some(payload);
                        (200, json!({"ok": true}))
                    }
                    ("POST", "/api/system/reboot") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-auth-456"));
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        assert_eq!(payload, json!({}));
                        *cap.lock().unwrap() = Some(json!({"rebooted": true}));
                        (200, json!({"ok": true, "status": "rebooting"}))
                    }
                    _ => (404, json!({"error": "not_found"})),
                };
                let _ = json_response(&mut stream, code, &body, false, None);
            }
        });
        (format!("http://{addr}"), captured)
    }

    #[test]
    fn status_challenge_and_flags() {
        let (origin, _) = spawn_mock_agent("admin", true);
        let proxy = AuthProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/auth/status HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(!hdrs.to_ascii_lowercase().contains("www-authenticate:"));

        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/auth/status?authenticate=1 HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains(&format!(
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\""
        )));

        let (st, _, body) = send_http(
            &proxy,
            &format!("GET /api/v1/auth/status HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["authenticated"], true);
        assert_eq!(v["username"], "admin");
        assert_eq!(v["role"], "admin");
        assert_eq!(v["initialPassword"], true);
        assert_eq!(v["initial_password"], true);
        assert_eq!(v["canUpdate"], false);
        assert_eq!(v["cooling_mode"], "standard");
        assert_eq!(v["voltage_available"], true);
        assert_eq!(v["modules"]["ssh_service"], true);
        assert_eq!(v["modules"]["telemetry_metrics"], true);
        assert_eq!(v["modules"]["debug_diagnostics"], false);
        assert_eq!(v["alerts"][0]["id"], "chip-temp");
    }

    #[test]
    fn password_rotation_validates_and_forwards_with_csrf() {
        let (origin, captured) = spawn_mock_agent("admin", true);
        let proxy = AuthProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        for bad in ["short", "admin", "        ", &"x".repeat(129)] {
            let body = json!({"password": bad}).to_string();
            let (st, _, _) = send_http(
                &proxy,
                &format!(
                    "POST /api/v1/auth/password HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                ),
            );
            assert_eq!(st, 400, "expected 400 for bad password len={}", bad.len());
        }

        let body = json!({"password": "strong-new-password"}).to_string();
        let (st, _, resp_body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/auth/password HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&resp_body).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["username"], "admin");
        assert_eq!(v["initialPassword"], false);
        assert_eq!(
            *captured.lock().unwrap(),
            Some(json!({
                "action": "save",
                "username": "admin",
                "role": "admin",
                "password": "strong-new-password"
            }))
        );
    }

    #[test]
    fn password_rotation_rejects_non_admin() {
        let (origin, captured) = spawn_mock_agent("viewer", false);
        let proxy = AuthProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );
        let body = json!({"password": "strong-new-password"}).to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/auth/password HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        );
        assert_eq!(st, 403);
        assert!(captured.lock().unwrap().is_none());
    }

    #[test]
    fn reboot_enforces_auth_origin_admin_and_forwards_csrf() {
        let (origin, captured) = spawn_mock_agent("admin", false);
        let proxy = AuthProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        // Unauthenticated reboot returns 401 with Basic Auth challenge
        let (st, hdrs, _) = send_http(
            &proxy,
            "POST /api/v1/system/reboot HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains(&format!(
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\""
        )));

        // Bad origin returns 403
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/system/reboot HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert_eq!(st, 403);

        // Empty body accepted gracefully
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/system/reboot HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v, json!({"ok": true, "status": "rebooting"}));
        assert_eq!(*captured.lock().unwrap(), Some(json!({"rebooted": true})));

        // JSON {} body also succeeds
        *captured.lock().unwrap() = None;
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/system/reboot HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert_eq!(st, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({"ok": true, "status": "rebooting"})
        );

        // Non-empty JSON payload rejected with 400
        let bad_body = r#"{"force":true}"#;
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/system/reboot HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{bad_body}",
                bad_body.len()
            ),
        );
        assert_eq!(st, 400);

        // GET returns 405 with Allow: POST
        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/system/reboot HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 405);
        assert!(hdrs.contains("Allow: POST"));

        // Viewer role is rejected with 403
        let (viewer_origin, viewer_cap) = spawn_mock_agent("viewer", false);
        let viewer_proxy = AuthProxy::with_upstream(
            viewer_origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );
        let (st, _, _) = send_http(
            &viewer_proxy,
            &format!(
                "POST /api/v1/system/reboot HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert_eq!(st, 403);
        assert!(viewer_cap.lock().unwrap().is_none());
    }

    #[test]
    fn status_forwards_device_model_from_nested_or_top_level_field() {
        for (idx, status_body) in [
            json!({
                "identity": {"username": "admin", "role": "admin"},
                "initial_password": false,
                "settings_writes": {"blocked": false},
                "device": {"ui_runtime_mode": "installed", "model": " Antminer Z15e "}
            }),
            json!({
                "identity": {"username": "admin", "role": "admin"},
                "initial_password": false,
                "settings_writes": {"blocked": false},
                "device": {"ui_runtime_mode": "installed", "model": "   "},
                "device_model": "Antminer Z15j"
            }),
        ]
        .into_iter()
        .enumerate()
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = read_request(&mut stream).unwrap();
                let _ = json_response(&mut stream, 200, &status_body, false, None);
            });
            let proxy = AuthProxy::with_upstream(
                format!("http://{addr}"),
                "antminer-z15e.local".to_owned(),
                AllowedOrigin::SameHost {
                    trusted_proxies: Vec::new(),
                },
                None,
            );
            let (st, _, body) = send_http(
                &proxy,
                &format!("GET /api/v1/auth/status HTTP/1.1\r\nHost: miner.local\r\nAuthorization: {AUTH}\r\n\r\n"),
            );
            assert_eq!(st, 200);
            let v: Value = serde_json::from_str(&body).unwrap();
            let expected = if idx == 0 {
                "Antminer Z15e"
            } else {
                "Antminer Z15j"
            };
            assert_eq!(v["device_model"], expected);
            handle.join().unwrap();
        }
    }
}
