// SPDX-License-Identifier: AGPL-3.0-only
//! Thin authenticated pass-through proxy for board-agent management, cooling,
//! catalog solutions, managed SSH service, devfee/support, telemetry/metrics,
//! and diagnostics endpoints.

use crate::{
    agent_client::{
        demo_guest_host_from_env, is_json_content_type, load_auth_file, parse_basic_auth,
        parse_loopback_origin, AgentError, AllowedOrigin, BoardAgentClient, RawAgentResponse,
    },
    error_response, error_response_with,
    http::{response_with, Request, ResponseOptions},
};
use std::{env, io, net::TcpStream, sync::Mutex, time::Duration};
use ureq::http::HeaderValue;

pub const USERS: &str = "/api/v1/users";
pub const USERS_PREFIX: &str = "/api/v1/users/";
pub const COOLING: &str = "/api/v1/cooling";
pub const COOLING_PWM: &str = "/api/v1/cooling/pwm";
pub const CATALOG_SOLUTIONS: &str = "/api/v1/catalog/solutions";
pub const SERVICES_SSH: &str = "/api/v1/services/ssh";
pub const SERVICES_MCP: &str = "/api/v1/services/mcp";
pub const DEVFEE: &str = "/api/v1/devfee";
pub const ENERGY_SETTINGS: &str = "/api/v1/energy/settings";
pub const ENERGY_STATUS: &str = "/api/v1/energy/status";
pub const ENERGY_DISCOVER: &str = "/api/v1/energy/discover";
pub const ENERGY_TEST: &str = "/api/v1/energy/test";
pub const SMARTLIFE_SETTINGS: &str = "/api/v1/smartlife/settings";
pub const SMARTLIFE_STATUS: &str = "/api/v1/smartlife/status";
pub const SMARTLIFE_DISCOVER: &str = "/api/v1/smartlife/discover";
pub const SMARTLIFE_TEST: &str = "/api/v1/smartlife/test";
pub const MCP: &str = "/mcp";
pub const TELEMETRY_HISTORY: &str = "/api/v1/telemetry/history";
pub const METRICS: &str = "/metrics";
pub const DEBUG_SNAPSHOT: &str = "/api/v1/debug/snapshot";
pub const DEBUG_INVENTORY: &str = "/api/v1/debug/inventory";

pub struct BoardApiProxy {
    upstream: Option<Upstream>,
}

struct Upstream {
    agent: BoardAgentClient,
    browser_origin: AllowedOrigin,
    default_auth: Option<HeaderValue>,
    write_lock: Mutex<()>,
}

enum Route {
    Users,
    UserDelete(String),
    Cooling,
    CoolingPwm,
    CatalogSolutions,
    ServicesSsh,
    ServicesMcp,
    Devfee,
    EnergySettings,
    EnergyStatus,
    EnergyDiscover,
    EnergyTest,
    SmartlifeSettings,
    SmartlifeStatus,
    SmartlifeDiscover,
    SmartlifeTest,
    Mcp,
    TelemetryHistory,
    Metrics,
    DebugSnapshot,
    DebugInventory,
}

fn is_valid_username(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !matches!(name, "." | "..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn parse_telemetry_history_query(query: &str) -> Result<(Option<&'static str>, bool), ()> {
    if query.is_empty() {
        return Ok((None, false));
    }
    let mut window: Option<&'static str> = None;
    let mut authenticate = false;
    for part in query.split('&') {
        let Some((key, value)) = part.split_once('=') else {
            return Err(());
        };
        match (key, value) {
            ("window", "") if window.is_none() => {}
            ("window", "1h") if window.is_none() => window = Some("1h"),
            ("window", "4h") if window.is_none() => window = Some("4h"),
            ("window", "24h") if window.is_none() => window = Some("24h"),
            ("window", "all") if window.is_none() => window = Some("all"),
            ("authenticate", "1") if !authenticate => authenticate = true,
            _ => return Err(()),
        }
    }
    Ok((window, authenticate))
}

fn parse_devfee_query(query: &str) -> Result<(bool, bool), ()> {
    if query.is_empty() {
        return Ok((false, false));
    }
    let mut probe = false;
    let mut authenticate = false;
    for part in query.split('&') {
        match part {
            "probe=1" if !probe => probe = true,
            "authenticate=1" if !authenticate => authenticate = true,
            _ => return Err(()),
        }
    }
    Ok((probe, authenticate))
}

fn match_route(path: &str) -> Option<Route> {
    match path {
        USERS => Some(Route::Users),
        COOLING => Some(Route::Cooling),
        COOLING_PWM => Some(Route::CoolingPwm),
        CATALOG_SOLUTIONS => Some(Route::CatalogSolutions),
        SERVICES_SSH => Some(Route::ServicesSsh),
        SERVICES_MCP => Some(Route::ServicesMcp),
        DEVFEE => Some(Route::Devfee),
        ENERGY_SETTINGS => Some(Route::EnergySettings),
        ENERGY_STATUS => Some(Route::EnergyStatus),
        ENERGY_DISCOVER => Some(Route::EnergyDiscover),
        ENERGY_TEST => Some(Route::EnergyTest),
        SMARTLIFE_SETTINGS => Some(Route::SmartlifeSettings),
        SMARTLIFE_STATUS => Some(Route::SmartlifeStatus),
        SMARTLIFE_DISCOVER => Some(Route::SmartlifeDiscover),
        SMARTLIFE_TEST => Some(Route::SmartlifeTest),
        MCP => Some(Route::Mcp),
        TELEMETRY_HISTORY => Some(Route::TelemetryHistory),
        METRICS => Some(Route::Metrics),
        DEBUG_SNAPSHOT => Some(Route::DebugSnapshot),
        DEBUG_INVENTORY => Some(Route::DebugInventory),
        _ => path
            .strip_prefix(USERS_PREFIX)
            .map(|name| Route::UserDelete(name.to_owned())),
    }
}

pub fn owns(path: &str) -> bool {
    match_route(path).is_some()
}

fn write_error(
    error: AgentError,
    stream: &mut TcpStream,
    head: bool,
    challenge_on_auth: bool,
) -> io::Result<()> {
    let (status, code, text) = match error {
        AgentError::Invalid => (400, "invalid_request", "Invalid request."),
        AgentError::Authenticate => (
            401,
            "authentication_required",
            "Authentication is required to access this endpoint.",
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
            "Board agent service is unavailable.",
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

fn write_raw_response(
    stream: &mut TcpStream,
    upstream: RawAgentResponse,
    head: bool,
    challenge_on_auth: bool,
) -> io::Result<()> {
    response_with(
        stream,
        upstream.status,
        &upstream.content_type,
        &upstream.body,
        head,
        ResponseOptions {
            www_authenticate: Some(upstream.status == 401 && challenge_on_auth),
            mcp_session_id: upstream.mcp_session_id.as_deref(),
            ..ResponseOptions::default()
        },
    )
}

impl BoardApiProxy {
    pub fn from_env() -> io::Result<Self> {
        let addr_raw = env::var_os("UNA_OPERATING_AGENT_ADDR")
            .or_else(|| env::var_os("UNA_AUTH_AGENT_ADDR"))
            .or_else(|| env::var_os("UNA_BOARD_SUPPORT_ADDR"))
            .or_else(|| env::var_os("UNA_BOARD_SUPPORT_UPDATER_ADDR"))
            .or_else(|| env::var_os("UNA_POOLS_AGENT_ADDR"));
        let Some(addr_raw) = addr_raw else {
            return Ok(Self { upstream: None });
        };

        let agent_origin = parse_loopback_origin("board agent address", &addr_raw)?;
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
                agent: BoardAgentClient::new(agent_origin, guest_host, Duration::from_secs(20)),
                browser_origin,
                default_auth,
                write_lock: Mutex::new(()),
            }),
        }
    }

    pub fn handle(&self, stream: &mut TcpStream, request: &Request) -> io::Result<()> {
        let head = request.method == "HEAD";
        let Some(route) = match_route(&request.path) else {
            return error_response(stream, 404, "not_found", "Page not found.", head, None);
        };

        let (upstream_path, allowed_methods, is_mutation, is_metrics) = match &route {
            Route::Users => {
                let allowed = "GET, HEAD, POST, DELETE";
                let mutation = matches!(request.method.as_str(), "POST" | "DELETE");
                ("/api/users".to_owned(), allowed, mutation, false)
            }
            Route::UserDelete(name) => {
                if !is_valid_username(name) {
                    return error_response(
                        stream,
                        400,
                        "invalid_request",
                        "Invalid username.",
                        head,
                        None,
                    );
                }
                (format!("/api/users/{name}"), "DELETE", true, false)
            }
            Route::Cooling => (
                "/api/cooling".to_owned(),
                "GET, HEAD, POST",
                request.method == "POST",
                false,
            ),
            Route::CoolingPwm => ("/api/cooling/pwm".to_owned(), "POST", true, false),
            Route::CatalogSolutions => (
                "/api/catalog/solutions".to_owned(),
                "GET, HEAD, POST",
                request.method == "POST",
                false,
            ),
            Route::ServicesSsh => (
                "/api/services/ssh".to_owned(),
                "GET, HEAD, POST",
                request.method == "POST",
                false,
            ),
            Route::ServicesMcp => (
                "/api/services/mcp".to_owned(),
                "GET, HEAD, POST",
                request.method == "POST",
                false,
            ),
            Route::Devfee => (
                "/api/devfee".to_owned(),
                "GET, HEAD, POST",
                request.method == "POST",
                false,
            ),
            Route::EnergySettings => (
                "/api/energy/settings".to_owned(),
                "GET, HEAD, POST",
                request.method == "POST",
                false,
            ),
            Route::EnergyStatus => ("/api/energy/status".to_owned(), "GET, HEAD", false, false),
            Route::EnergyDiscover => ("/api/energy/discover".to_owned(), "POST", true, false),
            Route::EnergyTest => ("/api/energy/test".to_owned(), "POST", true, false),
            Route::SmartlifeSettings => (
                "/api/smartlife/settings".to_owned(),
                "GET, HEAD, POST",
                request.method == "POST",
                false,
            ),
            Route::SmartlifeStatus => (
                "/api/smartlife/status".to_owned(),
                "GET, HEAD",
                false,
                false,
            ),
            Route::SmartlifeDiscover => ("/api/smartlife/discover".to_owned(), "POST", true, false),
            Route::SmartlifeTest => ("/api/smartlife/test".to_owned(), "POST", true, false),
            Route::Mcp => ("/mcp".to_owned(), "GET, HEAD, POST", false, false),
            Route::TelemetryHistory => (
                "/api/telemetry/history".to_owned(),
                "GET, HEAD",
                false,
                false,
            ),
            Route::Metrics => (
                "/api/telemetry/metrics".to_owned(),
                "GET, HEAD",
                false,
                true,
            ),
            Route::DebugSnapshot => ("/api/debug/snapshot".to_owned(), "GET, HEAD", false, false),
            Route::DebugInventory => ("/api/debug/inventory".to_owned(), "GET, HEAD", false, false),
        };

        let method_ok = match &route {
            Route::Users => matches!(request.method.as_str(), "GET" | "HEAD" | "POST" | "DELETE"),
            Route::UserDelete(_) => request.method == "DELETE",
            Route::CoolingPwm
            | Route::EnergyDiscover
            | Route::EnergyTest
            | Route::SmartlifeDiscover
            | Route::SmartlifeTest => request.method == "POST",
            Route::Cooling
            | Route::CatalogSolutions
            | Route::ServicesSsh
            | Route::ServicesMcp
            | Route::Devfee
            | Route::EnergySettings
            | Route::SmartlifeSettings
            | Route::Mcp => {
                matches!(request.method.as_str(), "GET" | "HEAD" | "POST")
            }
            Route::EnergyStatus
            | Route::SmartlifeStatus
            | Route::TelemetryHistory
            | Route::Metrics
            | Route::DebugSnapshot
            | Route::DebugInventory => matches!(request.method.as_str(), "GET" | "HEAD"),
        };
        if !method_ok {
            return error_response_with(
                stream,
                405,
                "method_not_allowed",
                "Method not allowed.",
                head,
                ResponseOptions {
                    allow: Some(allowed_methods),
                    ..ResponseOptions::default()
                },
            );
        }

        let is_mcp = matches!(route, Route::Mcp);
        let require_admin = matches!(route, Route::Devfee) && is_mutation;
        let (upstream_path, challenge_on_auth) = if matches!(route, Route::TelemetryHistory) {
            let Ok((window, auth_flag)) = parse_telemetry_history_query(&request.query) else {
                return error_response(
                    stream,
                    400,
                    "invalid_request",
                    "Invalid query parameter.",
                    head,
                    None,
                );
            };
            let path = match window {
                Some(w) => format!("{upstream_path}?window={w}"),
                None => upstream_path,
            };
            (path, auth_flag)
        } else if matches!(route, Route::Devfee) && !is_mutation {
            let Ok((probe, auth_flag)) = parse_devfee_query(&request.query) else {
                return error_response(
                    stream,
                    400,
                    "invalid_request",
                    "Invalid query parameter.",
                    head,
                    None,
                );
            };
            let path = if probe {
                format!("{upstream_path}?probe=1")
            } else {
                upstream_path
            };
            (path, auth_flag)
        } else {
            if !is_mcp
                && !request.query.is_empty()
                && (is_mutation || request.query != "authenticate=1")
            {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
            let challenge =
                !is_mcp && (is_mutation || is_metrics || request.query == "authenticate=1");
            (upstream_path, challenge)
        };

        let Some(upstream) = &self.upstream else {
            return write_error(AgentError::Unavailable, stream, head, false);
        };

        let result = if is_mcp {
            upstream.forward_mcp(request, &upstream_path)
        } else if is_metrics {
            upstream.forward_metrics(request, &upstream_path)
        } else if is_mutation {
            upstream.forward_mutation(request, &upstream_path, require_admin)
        } else {
            upstream.forward_get(request, &upstream_path)
        };

        match result {
            Ok(resp) => write_raw_response(stream, resp, head, challenge_on_auth),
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

    fn resolve_optional_auth(&self, request: &Request) -> Result<Option<HeaderValue>, AgentError> {
        if let Some(raw) = request.header("authorization") {
            return parse_basic_auth(raw)
                .map(Some)
                .ok_or(AgentError::Authenticate);
        }
        Ok(self.default_auth.clone())
    }

    fn resolve_csrf(&self, request: &Request, auth: &HeaderValue) -> Result<String, AgentError> {
        if let Some(token) = request
            .header("x-una-request-token")
            .map(str::trim)
            .filter(|t| !t.is_empty() && t.len() <= 256 && t.is_ascii())
        {
            return Ok(token.to_owned());
        }
        self.agent.fetch_csrf_token(auth)
    }

    fn forward_get(
        &self,
        request: &Request,
        upstream_path: &str,
    ) -> Result<RawAgentResponse, AgentError> {
        let auth = self.resolve_auth(request)?;
        self.agent.forward_raw(
            &request.method,
            upstream_path,
            Some(&auth),
            None,
            "application/json",
            None,
        )
    }

    fn forward_mcp(
        &self,
        request: &Request,
        upstream_path: &str,
    ) -> Result<RawAgentResponse, AgentError> {
        let auth = match request.header("authorization") {
            Some(raw) => {
                let trimmed = raw.trim();
                let valid = (trimmed.len() <= 1024)
                    && trimmed.bytes().all(|b| (0x20..=0x7e).contains(&b))
                    && (parse_basic_auth(trimmed).is_some()
                        || trimmed.split_once(' ').is_some_and(|(scheme, tok)| {
                            scheme.eq_ignore_ascii_case("bearer") && !tok.trim().is_empty()
                        }));
                if !valid {
                    return Err(AgentError::Authenticate);
                }
                Some(HeaderValue::from_str(trimmed).map_err(|_| AgentError::Authenticate)?)
            }
            None => None,
        };
        let body = if request.body.is_empty() {
            None
        } else {
            Some(request.body.as_slice())
        };
        self.agent.forward_mcp(
            &request.method,
            upstream_path,
            auth.as_ref(),
            request.header("content-type"),
            request.header("accept"),
            request.header("mcp-session-id"),
            body,
        )
    }

    fn forward_metrics(
        &self,
        request: &Request,
        upstream_path: &str,
    ) -> Result<RawAgentResponse, AgentError> {
        let auth = self.resolve_optional_auth(request)?;
        self.agent.forward_raw(
            &request.method,
            upstream_path,
            auth.as_ref(),
            None,
            "text/plain; version=0.0.4, */*;q=0.1",
            None,
        )
    }

    fn forward_mutation(
        &self,
        request: &Request,
        upstream_path: &str,
        require_admin: bool,
    ) -> Result<RawAgentResponse, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !request.body.is_empty() {
            if !is_json_content_type(request) {
                return Err(AgentError::Invalid);
            }
            if serde_json::from_slice::<serde_json::Value>(&request.body).is_err() {
                return Err(AgentError::Invalid);
            }
        }
        let auth = self.resolve_auth(request)?;
        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let csrf = if require_admin {
            let status = self.agent.get_json("/api/status", &auth)?;
            if status["identity"]["role"].as_str() != Some("admin") {
                return Err(AgentError::Forbidden);
            }
            if let Some(token) = request
                .header("x-una-request-token")
                .map(str::trim)
                .filter(|t| !t.is_empty() && t.len() <= 256 && t.is_ascii())
            {
                token.to_owned()
            } else {
                status["request_token"]
                    .as_str()
                    .filter(|t| !t.is_empty() && t.len() <= 256 && t.is_ascii())
                    .map(str::to_owned)
                    .ok_or(AgentError::Unavailable)?
            }
        } else {
            self.resolve_csrf(request, &auth)?
        };
        let body = if request.body.is_empty() {
            None
        } else {
            Some(request.body.as_slice())
        };
        self.agent.forward_raw(
            &request.method,
            upstream_path,
            Some(&auth),
            Some(&csrf),
            "application/json",
            body,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{json_response, read_request, response, BASIC_AUTH_REALM};
    use serde_json::{json, Value};
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        thread,
    };

    const AUTH: &str = "Basic YWRtaW46YWRtaW4="; // admin:admin

    fn send_http(proxy: &BoardApiProxy, raw_request: &str) -> (u16, String, String) {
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

    type RequestLog = Arc<Mutex<Vec<(String, String, Option<String>)>>>;

    fn spawn_mock_agent_with_role(
        metrics_enabled: Arc<AtomicBool>,
        role: &'static str,
    ) -> (String, RequestLog) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        let log_clone = Arc::clone(&log);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let Ok(Some(req)) = read_request(&mut stream) else {
                    continue;
                };
                log_clone.lock().unwrap().push((
                    req.method.clone(),
                    req.path.clone(),
                    req.header("x-una-request-token").map(str::to_owned),
                ));
                if req.path == "/api/telemetry/metrics" {
                    if metrics_enabled.load(Ordering::Relaxed) {
                        let _ = response(
                            &mut stream,
                            200,
                            "text/plain; version=0.0.4",
                            b"# TYPE una_hashrate gauge\nuna_hashrate 420.5\n",
                            false,
                            None,
                        );
                    } else {
                        let _ = json_response(
                            &mut stream,
                            503,
                            &json!({"error": "module_unavailable", "module": "telemetry_metrics"}),
                            false,
                            None,
                        );
                    }
                    continue;
                }
                if req.path == "/mcp" {
                    if req.method == "GET" {
                        let _ = json_response(
                            &mut stream,
                            405,
                            &json!({"error": "method_not_allowed"}),
                            false,
                            None,
                        );
                        continue;
                    }
                    if req.header("authorization") != Some("Bearer mcp-secret-123") {
                        let _ = json_response(
                            &mut stream,
                            401,
                            &json!({"jsonrpc": "2.0", "error": {"code": -32001, "message": "Unauthorized"}}),
                            false,
                            None,
                        );
                        continue;
                    }
                    let sid = req.header("mcp-session-id").unwrap_or("sess-new-42");
                    let body = serde_json::to_vec(&json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "result": {"protocolVersion": "2025-03-26"}
                    }))
                    .unwrap();
                    let _ = response_with(
                        &mut stream,
                        200,
                        "application/json",
                        &body,
                        false,
                        ResponseOptions {
                            mcp_session_id: Some(sid),
                            ..ResponseOptions::default()
                        },
                    );
                    continue;
                }
                if req.header("authorization") != Some(AUTH) {
                    let _ = error_response(&mut stream, 401, "auth", "Denied", false, None);
                    continue;
                }
                let (code, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/status") => (
                        200,
                        json!({
                            "identity": {"username": "admin", "role": role},
                            "initial_password": false,
                            "request_token": "csrf-board-789"
                        }),
                    ),
                    ("GET", "/api/users") => (
                        200,
                        json!({"users": [{"username": "admin", "role": "admin", "bootstrap": false}]}),
                    ),
                    ("POST", "/api/users") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-board-789"));
                        assert_eq!(req.header("x-una-request-token"), Some("csrf-board-789"));
                        (200, json!({"ok": true}))
                    }
                    ("DELETE", "/api/users/alice") => {
                        assert_eq!(req.header("x-una-request-token"), Some("client-tok-1"));
                        (200, json!({"ok": true, "deleted": "alice"}))
                    }
                    ("GET", "/api/cooling") => (200, json!({"mode": "standard"})),
                    ("POST", "/api/cooling") => (200, json!({"mode": "external_air_no_tach"})),
                    ("POST", "/api/cooling/pwm") => {
                        assert_eq!(req.header("x-una-request-token"), Some("csrf-board-789"));
                        (200, json!({"ok": true, "fan_pwm": 65}))
                    }
                    ("GET", "/api/catalog/solutions") => (200, json!({"solutions": []})),
                    ("POST", "/api/catalog/solutions") => (200, json!({"ok": true})),
                    ("GET", "/api/services/ssh") => (200, json!({"enabled": true, "port": 2244})),
                    ("POST", "/api/services/ssh") => (200, json!({"enabled": true, "port": 2244})),
                    ("GET", "/api/services/mcp") => (
                        200,
                        json!({"enabled": true, "read_only": true, "endpoint": "/mcp", "tools_count": 9}),
                    ),
                    ("POST", "/api/services/mcp") => {
                        (200, json!({"enabled": true, "read_only": false}))
                    }
                    ("GET", "/api/energy/settings") => {
                        (200, json!({"protocol": "auto", "host": "198.51.100.50"}))
                    }
                    ("POST", "/api/energy/settings") => (
                        200,
                        json!({"protocol": "tapo_klap", "host": "198.51.100.50"}),
                    ),
                    ("GET", "/api/energy/status") => {
                        (200, json!({"connected": true, "power_w": 1420.5}))
                    }
                    ("POST", "/api/energy/discover") => (200, json!({"devices": []})),
                    ("POST", "/api/energy/test") => (200, json!({"ok": true, "power_w": 1420.5})),
                    ("GET", "/api/smartlife/settings") => {
                        (200, json!({"region": "eu", "device_id": "dev1"}))
                    }
                    ("POST", "/api/smartlife/settings") => {
                        (200, json!({"region": "eu", "device_id": "dev1"}))
                    }
                    ("GET", "/api/smartlife/status") => {
                        (200, json!({"connected": true, "power_w": 1390.0}))
                    }
                    ("POST", "/api/smartlife/discover") => (
                        200,
                        json!({"devices": [{"device_id": "bf123456", "ip": "198.51.100.61", "version": "3.4"}]}),
                    ),
                    ("POST", "/api/smartlife/test") => {
                        (200, json!({"ok": true, "power_w": 1390.0}))
                    }
                    ("GET", "/api/telemetry/history") => (
                        200,
                        json!({"local_history": [], "count": 0, "query": req.query}),
                    ),
                    ("GET", "/api/debug/snapshot") => (
                        503,
                        json!({"error": "module_unavailable", "module": "debug_diagnostics"}),
                    ),
                    ("GET", "/api/debug/inventory") => (200, json!({"model": "Z15e"})),
                    ("GET", "/api/devfee") => (
                        200,
                        json!({
                            "device_id": "a3f9c210e4b719d2",
                            "effective_fee_bps": 100,
                            "base_fee_bps": 100,
                            "una_pool_discount": false,
                            "unaos_support_bps": 0,
                            "probed": req.query == "probe=1",
                            "query": req.query
                        }),
                    ),
                    ("POST", "/api/devfee") => {
                        let parsed: Value =
                            serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
                        if parsed.get("waiver_token").and_then(Value::as_str) == Some("BAD-CODE") {
                            (
                                400,
                                json!({
                                    "error": "invalid_waiver",
                                    "detail": "Waiver signature invalid for this device."
                                }),
                            )
                        } else {
                            (
                                200,
                                json!({
                                    "ok": true,
                                    "csrf_seen": req.header("x-una-request-token"),
                                    "body": parsed
                                }),
                            )
                        }
                    }
                    _ => (404, json!({"error": "not_found"})),
                };
                let _ = json_response(&mut stream, code, &body, false, None);
            }
        });
        (format!("http://{addr}"), log)
    }

    fn spawn_mock_agent(metrics_enabled: Arc<AtomicBool>) -> (String, RequestLog) {
        spawn_mock_agent_with_role(metrics_enabled, "admin")
    }

    #[test]
    fn proxies_all_board_api_routes_and_metrics_content_type() {
        let metrics_enabled = Arc::new(AtomicBool::new(true));
        let (origin, _log) = spawn_mock_agent(Arc::clone(&metrics_enabled));
        let proxy = BoardApiProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        // GET /api/v1/users without auth returns 401 without WWW-Authenticate
        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/users HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(!hdrs.to_ascii_lowercase().contains("www-authenticate:"));

        // GET /api/v1/users?authenticate=1 challenges
        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/users?authenticate=1 HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains(&format!(
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\""
        )));

        // Authenticated GETs
        for (path, expected_status) in [
            ("/api/v1/users", 200),
            ("/api/v1/cooling", 200),
            ("/api/v1/catalog/solutions", 200),
            ("/api/v1/services/ssh", 200),
            ("/api/v1/services/mcp", 200),
            ("/api/v1/energy/settings", 200),
            ("/api/v1/energy/status", 200),
            ("/api/v1/smartlife/settings", 200),
            ("/api/v1/smartlife/status", 200),
            ("/api/v1/telemetry/history", 200),
            ("/api/v1/debug/snapshot", 503),
            ("/api/v1/debug/inventory", 200),
        ] {
            let (st, _, body) = send_http(
                &proxy,
                &format!(
                    "GET {path} HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
                ),
            );
            assert_eq!(st, expected_status, "path={path}");
            if expected_status == 503 {
                let v: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(v["error"], "module_unavailable");
            }
        }

        // POST /api/v1/users fetches CSRF and forwards both headers
        let post_body =
            r#"{"action":"save","username":"bob","password":"strongpassword1","role":"operator"}"#;
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/users HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{post_body}",
                post_body.len()
            ),
        );
        assert_eq!(st, 200);

        // DELETE /api/v1/users/alice forwards incoming X-UNA-Request-Token
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "DELETE /api/v1/users/alice HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nAuthorization: {AUTH}\r\nX-UNA-Request-Token: client-tok-1\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["deleted"],
            "alice"
        );

        // Invalid username rejected with 400
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "DELETE /api/v1/users/.. HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 400);

        // Bad origin rejected with 403
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/cooling HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert_eq!(st, 403);

        // POST /api/v1/cooling/pwm forwards to /api/cooling/pwm with CSRF; GET is rejected with 405
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/cooling/pwm HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 405);
        let pwm_body = r#"{"pwm":65}"#;
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/cooling/pwm HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{pwm_body}",
                pwm_body.len()
            ),
        );
        assert_eq!(st, 200);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["fan_pwm"], 65);

        // GET /metrics preserves text/plain; version=0.0.4 when enabled
        let (st, hdrs, body) = send_http(
            &proxy,
            "GET /metrics HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 200);
        assert!(hdrs.contains("Content-Type: text/plain; version=0.0.4"));
        assert!(body.contains("una_hashrate 420.5"));

        // GET /metrics preserves 503 when disabled
        metrics_enabled.store(false, Ordering::Relaxed);
        let (st, _, body) = send_http(
            &proxy,
            "GET /metrics HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 503);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["error"],
            "module_unavailable"
        );

        // Energy, Smart Life, and MCP admin POSTs forward with CSRF + Origin
        for path in [
            "/api/v1/energy/settings",
            "/api/v1/energy/discover",
            "/api/v1/energy/test",
            "/api/v1/smartlife/settings",
            "/api/v1/smartlife/discover",
            "/api/v1/smartlife/test",
            "/api/v1/services/mcp",
        ] {
            let (st, _, _) = send_http(
                &proxy,
                &format!(
                    "POST {path} HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: 2\r\n\r\n{{}}"
                ),
            );
            assert_eq!(st, 200, "POST {path}");
        }

        // Telemetry history forwards validated window queries and rejects invalid ones
        for win in ["1h", "4h", "24h", "all"] {
            let (st, _, body) = send_http(
                &proxy,
                &format!(
                    "GET /api/v1/telemetry/history?window={win} HTTP/1.1\r\nHost: localhost\r\nAuthorization: {AUTH}\r\n\r\n"
                ),
            );
            assert_eq!(st, 200, "window={win}");
            let v: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(v["query"], format!("window={win}"));
        }
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/telemetry/history?window=999d HTTP/1.1\r\nHost: localhost\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 400);

        // POST /mcp forwards Bearer token + Mcp-Session-Id WITHOUT Origin or CSRF
        let mcp_req_body = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let (st, hdrs, body) = send_http(
            &proxy,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer mcp-secret-123\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nMcp-Session-Id: sess-abc-99\r\nContent-Length: {}\r\n\r\n{mcp_req_body}",
                mcp_req_body.len()
            ),
        );
        assert_eq!(st, 200);
        assert!(hdrs.contains("Mcp-Session-Id: sess-abc-99"), "hdrs={hdrs}");
        assert!(body.contains("2025-03-26"));

        // POST /mcp with wrong Bearer token returns upstream 401 WITHOUT Basic WWW-Authenticate
        let (st, hdrs, _) = send_http(
            &proxy,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer wrong\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{mcp_req_body}",
                mcp_req_body.len()
            ),
        );
        assert_eq!(st, 401);
        assert!(!hdrs.to_ascii_lowercase().contains("www-authenticate:"));

        // GET /mcp preserves upstream 405
        let (st, _, _) = send_http(
            &proxy,
            "GET /mcp HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer mcp-secret-123\r\n\r\n",
        );
        assert_eq!(st, 405);
    }

    #[test]
    fn proxies_devfee_get_probe_post_csrf_bad_request_and_admin_only() {
        let metrics_enabled = Arc::new(AtomicBool::new(true));
        let (origin, _log) = spawn_mock_agent_with_role(Arc::clone(&metrics_enabled), "admin");
        let proxy = BoardApiProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        // Unauthenticated GET /api/v1/devfee returns 401 without challenge; ?authenticate=1 challenges
        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/devfee HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(!hdrs.to_ascii_lowercase().contains("www-authenticate:"));

        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/devfee?authenticate=1 HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains(&format!(
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\""
        )));

        // Authenticated GET /api/v1/devfee
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/devfee HTTP/1.1\r\nHost: localhost\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["device_id"], "a3f9c210e4b719d2");
        assert_eq!(v["probed"], false);

        // Authenticated GET /api/v1/devfee?probe=1 preserves query param
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/devfee?probe=1 HTTP/1.1\r\nHost: localhost\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["probed"], true);
        assert_eq!(v["query"], "probe=1");

        // Invalid query rejected with 400
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "GET /api/v1/devfee?bogus=1 HTTP/1.1\r\nHost: localhost\r\nAuthorization: {AUTH}\r\n\r\n"
            ),
        );
        assert_eq!(st, 400);

        // POST rejects cross-origin with 403 and non-JSON with 400
        let body_ok = r#"{"unaos_support_bps":100}"#;
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/devfee HTTP/1.1\r\nHost: localhost\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{body_ok}",
                body_ok.len()
            ),
        );
        assert_eq!(st, 403);

        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/devfee HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Type: text/plain\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{body_ok}",
                body_ok.len()
            ),
        );
        assert_eq!(st, 400);

        // Admin POST fetches CSRF from /api/status and forwards body
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/devfee HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{body_ok}",
                body_ok.len()
            ),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["csrf_seen"], "csrf-board-789");
        assert_eq!(v["body"]["unaos_support_bps"], 100);

        // Admin POST with explicit X-UNA-Request-Token forwards it
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/devfee HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nX-UNA-Request-Token: devfee-tok-42\r\nContent-Length: {}\r\n\r\n{body_ok}",
                body_ok.len()
            ),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["csrf_seen"], "devfee-tok-42");

        // Admin POST passes through upstream 400 JSON detail untouched
        let bad_waiver = r#"{"waiver_token":"BAD-CODE"}"#;
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/devfee HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{bad_waiver}",
                bad_waiver.len()
            ),
        );
        assert_eq!(st, 400);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["error"], "invalid_waiver");
        assert_eq!(v["detail"], "Waiver signature invalid for this device.");

        // Non-admin user is rejected with 403 on POST /api/v1/devfee
        let (viewer_origin, _) =
            spawn_mock_agent_with_role(Arc::clone(&metrics_enabled), "operator");
        let viewer_proxy = BoardApiProxy::with_upstream(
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
                "POST /api/v1/devfee HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{body_ok}",
                body_ok.len()
            ),
        );
        assert_eq!(st, 403);
    }
}
