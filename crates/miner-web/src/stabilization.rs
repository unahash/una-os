// SPDX-License-Identifier: AGPL-3.0-only
//! Production per-board thermal stabilization proxy (`/api/v1/stabilization`)
//! forwarding to the connected board-support agent's `/api/stabilization` endpoint.

use crate::{
    agent_client::{
        demo_guest_host_from_env, is_json_content_type, load_auth_file, parse_basic_auth,
        parse_loopback_origin, AgentError, AllowedOrigin, BoardAgentClient, PostJsonOutcome,
    },
    error_response, error_response_with,
    http::{Request, ResponseOptions},
    json_response,
};
use serde_json::{json, Value};
use std::{env, io, net::TcpStream, sync::Mutex, time::Duration};
use ureq::http::HeaderValue;

pub const STABILIZATION: &str = "/api/v1/stabilization";

pub struct StabilizationProxy {
    upstream: Option<Upstream>,
}

struct Upstream {
    agent: BoardAgentClient,
    browser_origin: AllowedOrigin,
    default_auth: Option<HeaderValue>,
    write_lock: Mutex<()>,
}

fn write_error(
    error: AgentError,
    stream: &mut TcpStream,
    head: bool,
    challenge_on_auth: bool,
) -> io::Result<()> {
    let (status, code, text) = match error {
        AgentError::Invalid => (400, "invalid_request", "Invalid stabilization request."),
        AgentError::Authenticate => (
            401,
            "authentication_required",
            "Authentication is required to configure thermal stabilization.",
        ),
        AgentError::Forbidden => (403, "forbidden", "Request origin is not allowed."),
        AgentError::NotFound => (404, "not_found", "Stabilization endpoint was not found."),
        AgentError::Conflict => (
            409,
            "operating_conflict",
            "Another device configuration update is already in progress.",
        ),
        AgentError::Unavailable => (
            503,
            "data_unavailable",
            "Thermal stabilization service is unavailable.",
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
    path == STABILIZATION
}

impl StabilizationProxy {
    pub fn from_env() -> io::Result<Self> {
        let addr_raw = env::var_os("UNA_STABILIZATION_AGENT_ADDR")
            .or_else(|| env::var_os("UNA_OPERATING_AGENT_ADDR"))
            .or_else(|| env::var_os("UNA_SCANNER_AGENT_ADDR"))
            .or_else(|| env::var_os("UNA_POOLS_AGENT_ADDR"))
            .or_else(|| env::var_os("UNA_BOARD_SUPPORT_UPDATER_ADDR"));
        let Some(addr_raw) = addr_raw else {
            return Ok(Self { upstream: None });
        };

        let agent_origin = parse_loopback_origin("stabilization agent address", &addr_raw)?;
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

        enum Route {
            Get,
            Save,
        }

        let (route, challenge_on_auth) = match (method, path, query) {
            ("GET" | "HEAD", STABILIZATION, "") => (Route::Get, false),
            ("GET" | "HEAD", STABILIZATION, "authenticate=1") => (Route::Get, true),
            ("POST", STABILIZATION, "") => (Route::Save, true),
            ("GET" | "HEAD" | "POST", STABILIZATION, _) => {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
            (_, STABILIZATION, "") => {
                return error_response_with(
                    stream,
                    405,
                    "method_not_allowed",
                    "Method not allowed.",
                    head,
                    ResponseOptions {
                        allow: Some("GET, HEAD, POST"),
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
            Route::Get => match upstream.get_stabilization(request) {
                Ok(body) => json_response(stream, 200, &body, head, None),
                Err(error) => write_error(error, stream, head, challenge_on_auth),
            },
            Route::Save => match upstream.save_stabilization(request) {
                Ok(PostJsonOutcome::Ok(body)) => json_response(stream, 200, &body, head, None),
                Ok(PostJsonOutcome::BadRequest(Some(message))) => {
                    json_response(stream, 400, &json!({ "error": message }), head, None)
                }
                Ok(PostJsonOutcome::BadRequest(None)) => {
                    write_error(AgentError::Invalid, stream, head, challenge_on_auth)
                }
                Err(error) => write_error(error, stream, head, challenge_on_auth),
            },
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

    fn get_stabilization(&self, request: &Request) -> Result<Value, AgentError> {
        let auth = self.resolve_auth(request)?;
        self.agent.get_json("/api/stabilization", &auth)
    }

    fn save_stabilization(&self, request: &Request) -> Result<PostJsonOutcome, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let auth = self.resolve_auth(request)?;
        let payload: Value =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        let Some(obj) = payload.as_object() else {
            return Err(AgentError::Invalid);
        };
        let valid_payload = match obj.get("action").and_then(Value::as_str) {
            Some("save_preset") => {
                obj.get("preset")
                    .and_then(Value::as_object)
                    .is_some_and(|preset| {
                        let valid_name = preset
                            .get("name")
                            .and_then(Value::as_str)
                            .is_some_and(|n| !n.trim().is_empty() && n.len() <= 64);
                        let valid_id = match preset.get("id") {
                            None | Some(Value::Null) => true,
                            Some(Value::String(id)) => id.len() <= 64,
                            _ => false,
                        };
                        let valid_cfg = preset.get("config").is_some_and(Value::is_object);
                        valid_name && valid_id && valid_cfg
                    })
            }
            Some("delete_preset") => obj
                .get("preset_id")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.trim().is_empty() && id.len() <= 64),
            Some(_) => false,
            None => {
                let valid_profile = obj
                    .get("profile_name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| !name.trim().is_empty() && name.len() <= 64);
                let has_stab = obj.contains_key("stabilization");
                let has_preset_id = obj.contains_key("stabilization_preset_id");
                let valid_stab =
                    !has_stab || obj.get("stabilization").is_some_and(Value::is_object);
                let valid_preset_id = match obj.get("stabilization_preset_id") {
                    None | Some(Value::Null) => true,
                    Some(Value::String(id)) => !id.trim().is_empty() && id.len() <= 64,
                    _ => false,
                };
                valid_profile && (has_stab || has_preset_id) && valid_stab && valid_preset_id
            }
        };
        if !valid_payload {
            return Err(AgentError::Invalid);
        }

        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = self.agent.fetch_csrf_token(&auth)?;
        self.agent
            .post_json_passthrough_bad_request("/api/stabilization", &auth, &csrf, &payload)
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

    fn send_http(proxy: &StabilizationProxy, raw_request: &str) -> (u16, String, String) {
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
        let status: u16 = headers
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        (status, headers.to_owned(), body.to_owned())
    }

    fn spawn_mock_agent(expected_requests: usize) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            for _ in 0..expected_requests {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                if req.header("authorization") != Some(AUTH) {
                    let _ = stream.write_all(
                        b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                    );
                    continue;
                }
                let (status, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => (200, json!({"request_token": "tok-stab"}).to_string()),
                    ("GET", "/api/stabilization") => (
                        200,
                        json!({
                            "available": true,
                            "mining_active": true,
                            "active_profile_name": "1",
                            "selected_profile_name": "1",
                            "emergency_chip_c": 100,
                            "emergency_pcb_c": 80,
                            "board_count": 3,
                            "profiles": [],
                            "scanner_working_freqs": { "global": [850, 825] },
                            "status": { "running": true, "reductions": 1, "restorations": 0, "chips": [], "events": [] }
                        })
                        .to_string(),
                    ),
                    ("POST", "/api/stabilization") => {
                        if req.header("x-z15e-token") != Some("tok-stab") {
                            (403, json!({"error": "missing csrf"}).to_string())
                        } else {
                            let parsed: Value = serde_json::from_slice(&req.body).unwrap();
                            let recover = parsed["stabilization"]["recover_below_c"]
                                .as_u64()
                                .unwrap_or(80);
                            let throttle = parsed["stabilization"]["throttle_from_c"]
                                .as_u64()
                                .unwrap_or(85);
                            if recover >= throttle {
                                (
                                    400,
                                    json!({"error": "recover_below_c must be less than throttle_from_c"}).to_string(),
                                )
                            } else {
                                (
                                    200,
                                    json!({
                                        "available": true,
                                        "mining_active": true,
                                        "live_applied": true,
                                        "active_profile_name": parsed["profile_name"],
                                        "selected_profile_name": parsed["profile_name"],
                                        "emergency_chip_c": 100,
                                        "emergency_pcb_c": 80,
                                        "board_count": 3,
                                        "profiles": [],
                                        "scanner_working_freqs": {},
                                        "status": { "running": true, "reductions": 0, "restorations": 0, "chips": [], "events": [] }
                                    })
                                    .to_string(),
                                )
                            }
                        }
                    }
                    _ => (404, json!({"error": "not found"}).to_string()),
                };
                let status_line = match status {
                    200 => "200 OK",
                    400 => "400 Bad Request",
                    403 => "403 Forbidden",
                    _ => "404 Not Found",
                };
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn proxies_get_and_post_while_mining_and_forwards_400_validation_errors() {
        // 1 GET + (CSRF + POST 200) + (CSRF + POST 400) = 5 upstream requests
        let (origin, agent) = spawn_mock_agent(5);
        let proxy = StabilizationProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::Exact("http://miner.local".to_owned()),
            None,
        );

        // Unauthenticated GET without authenticate=1 returns 401 without WWW-Authenticate
        let (status, headers, _) = send_http(
            &proxy,
            "GET /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\n\r\n",
        );
        assert_eq!(status, 401);
        assert!(!headers.contains("WWW-Authenticate"));

        // Unauthenticated GET with authenticate=1 challenges with Basic realm
        let (status, headers, _) = send_http(
            &proxy,
            "GET /api/v1/stabilization?authenticate=1 HTTP/1.1\r\nHost: miner.local\r\n\r\n",
        );
        assert_eq!(status, 401);
        assert!(headers.contains(BASIC_AUTH_REALM));

        // Authenticated GET succeeds
        let (status, _, body) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["mining_active"], true);
        assert_eq!(parsed["board_count"], 3);

        // Cross-origin POST is rejected with 403
        let bad_origin_body = json!({"profile_name": "1", "stabilization": {}}).to_string();
        let (status, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://evil.example\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{bad_origin_body}",
                bad_origin_body.len()
            ),
        );
        assert_eq!(status, 403);

        // Invalid payload (empty profile_name) is rejected locally with 400
        let invalid_body = json!({"profile_name": " ", "stabilization": {}}).to_string();
        let (status, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{invalid_body}",
                invalid_body.len()
            ),
        );
        assert_eq!(status, 400);

        // Valid POST while mining succeeds with CSRF token
        let ok_body = json!({
            "profile_name": "1",
            "stabilization": {
                "enabled": true,
                "recover_below_c": 80,
                "throttle_from_c": 85
            }
        })
        .to_string();
        let (status, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{ok_body}",
                ok_body.len()
            ),
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["live_applied"], true);

        // Upstream 400 validation error message is cleanly forwarded in {"error": "..."}
        let bad_thresholds = json!({
            "profile_name": "1",
            "stabilization": {
                "enabled": true,
                "recover_below_c": 90,
                "throttle_from_c": 85
            }
        })
        .to_string();
        let (status, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{bad_thresholds}",
                bad_thresholds.len()
            ),
        );
        assert_eq!(status, 400);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            parsed["error"],
            "recover_below_c must be less than throttle_from_c"
        );

        // Unsupported method returns 405
        let (status, headers, _) = send_http(
            &proxy,
            "DELETE /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\n\r\n",
        );
        assert_eq!(status, 405);
        assert!(headers.contains("Allow: GET, HEAD, POST"));

        agent.join().unwrap();
    }

    #[test]
    fn proxies_stabilization_preset_crud_and_profile_preset_links() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            // 3 valid POSTs (save_preset, link profile, delete_preset) => 3 CSRF + 3 POST = 6 requests
            for _ in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                let (status_line, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => {
                        ("200 OK", json!({"request_token": "tok-preset"}).to_string())
                    }
                    ("POST", "/api/stabilization") => {
                        let parsed: Value = serde_json::from_slice(&req.body).unwrap();
                        (
                            "200 OK",
                            json!({
                                "available": true,
                                "echo_action": parsed.get("action").cloned().unwrap_or(Value::Null),
                                "echo_preset_id": parsed.get("stabilization_preset_id").cloned().unwrap_or(Value::Null),
                                "stabilization_presets": []
                            })
                            .to_string(),
                        )
                    }
                    _ => ("404 Not Found", json!({"error": "not_found"}).to_string()),
                };
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let proxy = StabilizationProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::Exact("http://miner.local".to_owned()),
            None,
        );

        let save_preset = json!({
            "action": "save_preset",
            "preset": {
                "id": "stab-std",
                "name": "Standard 80/85/90",
                "config": { "enabled": true, "recover_below_c": 80, "throttle_from_c": 85 }
            }
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{save_preset}",
                save_preset.len()
            ),
        );
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["echo_action"], "save_preset");

        let link_profile = json!({
            "profile_name": "1",
            "stabilization_preset_id": "stab-std"
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{link_profile}",
                link_profile.len()
            ),
        );
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["echo_preset_id"], "stab-std");

        let delete_preset = json!({
            "action": "delete_preset",
            "preset_id": "stab-std"
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{delete_preset}",
                delete_preset.len()
            ),
        );
        assert_eq!(st, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["echo_action"], "delete_preset");

        // Invalid action is rejected locally with 400
        let bad_action = json!({ "action": "unknown_op" }).to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/stabilization HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{bad_action}",
                bad_action.len()
            ),
        );
        assert_eq!(st, 400);

        handle.join().unwrap();
    }
}
