// SPDX-License-Identifier: AGPL-3.0-only
//! Production operating/profiles proxy (`/api/v1/operating*`) forwarding to the
//! connected board-support agent. Unlike the lab `demo_operating` proxy, this
//! requires caller Basic Auth, accepts any valid 32-hex profile ID exposed by
//! the board agent, works while `initial_password` is still true, and does not
//! reject `boot_autostart` or schedules.

use crate::{
    agent_client::{
        demo_guest_host_from_env, is_json_content_type, parse_basic_auth, parse_loopback_origin,
        AgentError, AllowedOrigin, BoardAgentClient,
    },
    error_response, error_response_with,
    http::{Request, ResponseOptions},
    json_response,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, env, io, net::TcpStream, sync::Mutex, time::Duration};
use ureq::http::HeaderValue;

pub const STATUS: &str = "/api/v1/operating";
pub const SELECT: &str = "/api/v1/operating/select";
pub const APPLY: &str = "/api/v1/operating/apply";
const MAX_REVISION: u64 = (1 << 53) - 1;

pub struct OperatingProxy {
    upstream: Option<Upstream>,
}

struct Upstream {
    agent: BoardAgentClient,
    browser_origin: AllowedOrigin,
    default_auth: Option<HeaderValue>,
    write_lock: Mutex<()>,
}

#[derive(Deserialize)]
struct Settings {
    revision: u64,
    settings: ProfileSettings,
    profile_ids: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct ProfileSettings {
    templates: Vec<Template>,
    selected: Option<String>,
}

#[derive(Deserialize)]
struct Template {
    name: String,
    frequency_mhz: u16,
    board_mhz: [Option<u16>; 3],
    chip_mhz: [[Option<u16>; 3]; 3],
}

#[derive(Serialize)]
struct Profile<'a> {
    id: &'a str,
    name: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Operating<'a> {
    revision: u64,
    profiles: Vec<Profile<'a>>,
    selected: Option<&'a str>,
    applied: Option<&'a str>,
    state: &'a str,
    frequency_mhz: Option<u16>,
    temperature_celsius: Option<f64>,
    can_select: bool,
    can_start: bool,
    can_stop: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Select {
    expected_revision: u64,
    profile: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Start,
    Stop,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Apply {
    expected_revision: u64,
    profile: String,
    id: String,
    action: Action,
    #[serde(default)]
    cooldown_secs: Option<u32>,
}

fn hex_id(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn write_error(
    error: AgentError,
    stream: &mut TcpStream,
    head: bool,
    challenge_on_auth: bool,
) -> io::Result<()> {
    let (status, code, text) = match error {
        AgentError::Invalid => (400, "invalid_request", "Invalid operating request."),
        AgentError::Authenticate => (
            401,
            "authentication_required",
            "Authentication is required to manage operating profiles.",
        ),
        AgentError::Forbidden => (403, "forbidden", "Request origin is not allowed."),
        AgentError::NotFound => (
            404,
            "not_found",
            "Requested operating resource was not found.",
        ),
        AgentError::Conflict => (
            409,
            "operating_conflict",
            "The device state changed. Refresh and try again.",
        ),
        AgentError::Unavailable => (
            503,
            "data_unavailable",
            "Operating control service is unavailable.",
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
    matches!(path, STATUS | SELECT | APPLY)
}

impl OperatingProxy {
    pub fn from_env() -> io::Result<Self> {
        let addr_raw = env::var_os("UNA_OPERATING_AGENT_ADDR")
            .or_else(|| env::var_os("UNA_POOLS_AGENT_ADDR"))
            .or_else(|| env::var_os("UNA_BOARD_SUPPORT_UPDATER_ADDR"));
        let Some(addr_raw) = addr_raw else {
            return Ok(Self { upstream: None });
        };

        let agent_origin = parse_loopback_origin("operating agent address", &addr_raw)?;
        let guest_host = demo_guest_host_from_env()?;
        let browser_origin = match env::var("UNA_BOARD_SUPPORT_ORIGIN")
            .ok()
            .filter(|v| !v.is_empty())
        {
            Some(raw) => AllowedOrigin::parse(&raw, "UNA_BOARD_SUPPORT_ORIGIN")?,
            None => AllowedOrigin::same_host_from_env()?,
        };
        // Production operating proxy always requires caller Basic Auth (never falls back to
        // lab UNA_DEMO_GUEST_AUTH_FILE).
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
                agent: BoardAgentClient::new(agent_origin, guest_host, Duration::from_secs(5)),
                browser_origin,
                default_auth,
                write_lock: Mutex::new(()),
            }),
        }
    }

    pub fn handle(&self, stream: &mut TcpStream, request: &Request) -> io::Result<()> {
        let head = request.method == "HEAD";
        let (is_post, challenge_on_auth) = match (
            request.method.as_str(),
            request.path.as_str(),
            request.query.as_str(),
        ) {
            ("GET" | "HEAD", STATUS, "") => (false, false),
            ("GET" | "HEAD", STATUS, "authenticate=1") => (false, true),
            ("POST", SELECT | APPLY, "") => (true, true),
            ("GET" | "HEAD" | "POST", _, _) if !request.query.is_empty() => {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
            (_, path, "") if matches!(path, STATUS | SELECT | APPLY) => {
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
        let result = if is_post {
            upstream.mutate(request)
        } else {
            upstream
                .read(request)
                .and_then(|(settings, status)| {
                    serde_json::to_value(public(&settings, &status))
                        .map_err(|_| AgentError::Unavailable)
                })
                .map(|snapshot| (200, snapshot))
        };
        match result {
            Ok((status, body)) => json_response(stream, status, &body, head, None),
            Err(error) => write_error(error, stream, head, challenge_on_auth),
        }
    }
}

fn public<'a>(settings: &'a Settings, status: &'a Value) -> Operating<'a> {
    let profiles = settings
        .settings
        .templates
        .iter()
        .filter_map(|template| {
            let id = settings.profile_ids.get(&template.name)?;
            hex_id(id, 32).then_some(Profile {
                id,
                name: &template.name,
            })
        })
        .collect::<Vec<_>>();
    let id_for = |name: &str| {
        profiles
            .iter()
            .find(|item| item.name == name)
            .map(|item| item.id)
    };
    let selected = settings.settings.selected.as_deref().and_then(id_for);
    let run = status
        .pointer("/snapshot/runtime/control/run_id")
        .and_then(Value::as_str);
    let current_sample = status["engine"] == "rust"
        && status["state"] == "mining"
        && status["source_age_ms"]
            .as_u64()
            .is_some_and(|age| age <= 12_000)
        && run.is_some_and(|id| status["launcher"]["id"] == id);
    let clocks =
        if current_sample && status["profile"]["frequency_source"] == "runtime_pll_readback" {
            serde_json::from_value::<[Vec<u16>; 3]>(status["profile"]["chip_frequency_mhz"].clone())
                .ok()
                .filter(|boards| {
                    boards.iter().any(|board| board.len() == 3)
                        && boards
                            .iter()
                            .all(|board| board.is_empty() || board.len() == 3)
                })
        } else {
            None
        };
    let applied = clocks.as_ref().and_then(|boards| {
        let mut matching = settings.settings.templates.iter().filter(|template| {
            boards.iter().enumerate().all(|(board, actual)| {
                actual.iter().enumerate().all(|(chip, mhz)| {
                    *mhz == template.chip_mhz[board][chip]
                        .or(template.board_mhz[board])
                        .unwrap_or(template.frequency_mhz)
                })
            })
        });
        let first = matching.next()?;
        matching
            .next()
            .is_none()
            .then(|| id_for(&first.name))
            .flatten()
    });
    let frequency_mhz = clocks.as_ref().and_then(|boards| {
        let mut chips = boards.iter().flatten().copied();
        let first = chips.next()?;
        chips.all(|mhz| mhz == first).then_some(first)
    });
    let temperature_celsius = status
        .pointer("/snapshot/temperatures")
        .and_then(Value::as_array)
        .filter(|_| current_sample)
        .and_then(|sensors| {
            sensors
                .iter()
                .filter_map(|reading| reading["remote_celsius"].as_f64())
                .max_by(f64::total_cmp)
        });
    let can_select = status["settings_writes"]["blocked"] == false;
    let can_start = selected.is_some() && status["capabilities"]["start"] == true;
    let can_stop = selected.is_some() && current_sample && status["capabilities"]["stop"] == true;
    Operating {
        revision: settings.revision,
        profiles,
        selected,
        applied,
        state: status["state"].as_str().unwrap_or("api_unavailable"),
        frequency_mhz,
        temperature_celsius,
        can_select,
        can_start,
        can_stop,
    }
}

impl Upstream {
    fn resolve_auth(&self, request: &Request) -> Result<HeaderValue, AgentError> {
        if let Some(raw) = request.header("authorization") {
            return parse_basic_auth(raw).ok_or(AgentError::Authenticate);
        }
        self.default_auth.clone().ok_or(AgentError::Authenticate)
    }

    fn read_with_auth(&self, auth: &HeaderValue) -> Result<(Settings, Value), AgentError> {
        let settings: Settings =
            serde_json::from_value(self.agent.get_json("/api/operating", auth)?)
                .map_err(|_| AgentError::Unavailable)?;
        let status = self.agent.get_json("/api/status", auth)?;
        if settings.revision > MAX_REVISION {
            return Err(AgentError::Unavailable);
        }
        Ok((settings, status))
    }

    fn read(&self, request: &Request) -> Result<(Settings, Value), AgentError> {
        let auth = self.resolve_auth(request)?;
        self.read_with_auth(&auth)
    }

    fn post_with_token(
        &self,
        path: &str,
        auth: &HeaderValue,
        status: &Value,
        body: &Value,
    ) -> Result<Value, AgentError> {
        let token = status["request_token"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(AgentError::Unavailable)?;
        self.agent.post_json(path, auth, token, body)
    }

    fn mutate(&self, request: &Request) -> Result<(u16, Value), AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let auth = self.resolve_auth(request)?;
        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;

        if request.path == SELECT {
            let change: Select =
                serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
            if !hex_id(&change.profile, 32) {
                return Err(AgentError::Invalid);
            }
            let (settings, status) = self.read_with_auth(&auth)?;
            let snapshot = public(&settings, &status);
            if settings.revision != change.expected_revision || !snapshot.can_select {
                return Err(AgentError::Conflict);
            }
            let profile = snapshot
                .profiles
                .iter()
                .find(|p| p.id == change.profile)
                .ok_or(AgentError::Invalid)?;
            let saved: Settings = serde_json::from_value(self.post_with_token(
                "/api/operating/select",
                &auth,
                &status,
                &json!({"expected_revision": change.expected_revision, "profile": profile.name}),
            )?)
            .map_err(|_| AgentError::Unavailable)?;
            if saved.settings.selected.as_deref() != Some(profile.name)
                || saved.revision > MAX_REVISION
            {
                return Err(AgentError::Unavailable);
            }
            return serde_json::to_value(public(&saved, &status))
                .map(|value| (200, value))
                .map_err(|_| AgentError::Unavailable);
        }

        let change: Apply =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if !hex_id(&change.profile, 32) || !hex_id(&change.id, 24) {
            return Err(AgentError::Invalid);
        }
        let (settings, status) = self.read_with_auth(&auth)?;
        let snapshot = public(&settings, &status);
        if change.expected_revision != settings.revision
            || snapshot.selected != Some(change.profile.as_str())
        {
            return Err(AgentError::Conflict);
        }
        let result = match change.action {
            Action::Start if snapshot.can_start => {
                if change.cooldown_secs.is_some() {
                    return Err(AgentError::Invalid);
                }
                let launcher = &status["launcher"];
                let previous = launcher["previous_run_id"]
                    .as_str()
                    .ok_or(AgentError::Unavailable)?;
                let mut body = json!({"id": change.id, "previous_run_id": previous});
                if launcher["pool_mode"] == "routed" {
                    body["routing_revision"] = json!(launcher["routing_revision"]
                        .as_str()
                        .ok_or(AgentError::Unavailable)?);
                }
                self.post_with_token("/api/start", &auth, &status, &body)?
            }
            Action::Stop if snapshot.can_stop => {
                let run_id = status
                    .pointer("/snapshot/runtime/control/run_id")
                    .and_then(Value::as_str)
                    .ok_or(AgentError::Unavailable)?;
                let mut command = json!({"action": "stop"});
                if let Some(cooldown_secs) = change.cooldown_secs {
                    if cooldown_secs == 0 || cooldown_secs > 3600 {
                        return Err(AgentError::Invalid);
                    }
                    command["cooldown_secs"] = json!(cooldown_secs);
                }
                self.post_with_token(
                    "/api/control",
                    &auth,
                    &status,
                    &json!({"id": change.id, "run_id": run_id, "command": command}),
                )?
            }
            _ => return Err(AgentError::Conflict),
        };
        match (result["id"].as_str(), result["state"].as_str()) {
            (Some(id), Some("accepted" | "applied")) if id == change.id => {
                Ok((202, json!({"state": "pending"})))
            }
            (_, Some("rejected" | "failed")) => Err(AgentError::Conflict),
            _ => Err(AgentError::Unavailable),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{read_request, BASIC_AUTH_REALM};
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{
            atomic::{AtomicU64, Ordering},
            Arc,
        },
        thread,
    };

    const ECO_ID: &str = "0123456789abcdef0123456789abcdef";
    const BOOST_ID: &str = "fedcba9876543210fedcba9876543210";
    const ACTION_ID: &str = "0123456789abcdef01234567";
    const AUTH: &str = "Basic YWRtaW46YWRtaW4="; // admin:admin

    fn send_http(proxy: &OperatingProxy, raw_request: &str) -> (u16, String, String) {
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

    fn settings_json(selected: &str, revision: u64) -> Value {
        json!({
            "revision": revision,
            "settings": {
                "templates": [
                    {
                        "name": "Eco",
                        "frequency_mhz": 400,
                        "board_mhz": [null, null, null],
                        "chip_mhz": [[null, null, null], [null, null, null], [null, null, null]]
                    },
                    {
                        "name": "Boost",
                        "frequency_mhz": 600,
                        "board_mhz": [null, null, null],
                        "chip_mhz": [[null, null, null], [null, null, null], [null, null, null]]
                    }
                ],
                "selected": selected,
                "boot_autostart": true,
                "schedule": {"enabled": true},
                "on_mining_stopped": {"enabled": true}
            },
            "profile_ids": {
                "Eco": ECO_ID,
                "Boost": BOOST_ID
            }
        })
    }

    fn status_json(state: &str, initial_password: bool) -> Value {
        let mining = state == "mining";
        json!({
            "engine": "rust",
            "state": state,
            "source_age_ms": 500,
            "initial_password": initial_password,
            "request_token": "csrf-op-123",
            "settings_writes": {"blocked": false},
            "capabilities": {"start": !mining, "stop": mining},
            "launcher": {
                "id": "run-1",
                "previous_run_id": "run-0",
                "pool_mode": "routed",
                "routing_revision": "rev-9",
                "operating_profiles": true
            },
            "profile": {
                "frequency_source": "runtime_pll_readback",
                "chip_frequency_mhz": [[400, 400, 400], [400, 400, 400], [400, 400, 400]]
            },
            "snapshot": {
                "runtime": {"control": {"run_id": "run-1"}},
                "temperatures": [{"remote_celsius": 61.5}, {"remote_celsius": 64.0}]
            }
        })
    }

    fn spawn_mock_agent(state: &'static str, initial_password: bool) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let revision = Arc::new(AtomicU64::new(3));
        let selected = Arc::new(Mutex::new("Eco".to_owned()));

        let rev = Arc::clone(&revision);
        let sel = Arc::clone(&selected);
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
                    ("GET", "/api/operating") => (
                        200,
                        settings_json(&sel.lock().unwrap(), rev.load(Ordering::SeqCst)),
                    ),
                    ("GET", "/api/status") => (200, status_json(state, initial_password)),
                    ("POST", "/api/operating/select") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-op-123"));
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let name = payload["profile"].as_str().unwrap().to_owned();
                        *sel.lock().unwrap() = name.clone();
                        let next_rev = rev.fetch_add(1, Ordering::SeqCst) + 1;
                        (200, settings_json(&name, next_rev))
                    }
                    ("POST", "/api/start") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-op-123"));
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        assert_eq!(payload["id"], ACTION_ID);
                        assert_eq!(payload["previous_run_id"], "run-0");
                        assert_eq!(payload["routing_revision"], "rev-9");
                        (200, json!({"id": ACTION_ID, "state": "accepted"}))
                    }
                    ("POST", "/api/control") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-op-123"));
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        assert_eq!(payload["id"], ACTION_ID);
                        assert_eq!(payload["run_id"], "run-1");
                        assert_eq!(payload["command"]["action"], "stop");
                        (200, json!({"id": ACTION_ID, "state": "accepted"}))
                    }
                    _ => (404, json!({"error": "not_found"})),
                };
                let _ = json_response(&mut stream, code, &body, false, None);
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn unauthenticated_challenge_and_origin_enforcement() {
        let origin = spawn_mock_agent("stopped", true);
        let proxy = OperatingProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/operating HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(!hdrs.to_ascii_lowercase().contains("www-authenticate:"));

        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/operating?authenticate=1 HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains(&format!(
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\""
        )));

        let body = json!({"expected_revision": 3, "profile": BOOST_ID}).to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/select HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        );
        assert_eq!(st, 403);
    }

    #[test]
    fn works_with_initial_password_true_and_boot_autostart_enabled_for_select_and_start() {
        let origin = spawn_mock_agent("stopped", true);
        let proxy = OperatingProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        let (st, _, body) = send_http(
            &proxy,
            &format!("GET /api/v1/operating HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["revision"], 3);
        assert_eq!(v["selected"], ECO_ID);
        assert_eq!(v["canSelect"], true);
        assert_eq!(v["canStart"], true);
        assert_eq!(v["canStop"], false);
        assert_eq!(v["profiles"].as_array().unwrap().len(), 2);

        let sel_body = json!({"expected_revision": 3, "profile": BOOST_ID}).to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/select HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{sel_body}",
                sel_body.len()
            ),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["revision"], 4);
        assert_eq!(v["selected"], BOOST_ID);

        let start_body = json!({
            "expected_revision": 4,
            "profile": BOOST_ID,
            "id": ACTION_ID,
            "action": "start"
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/apply HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{start_body}",
                start_body.len()
            ),
        );
        assert_eq!(st, 202);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["state"], "pending");
    }

    #[test]
    fn stop_forwards_csrf_and_returns_202() {
        let origin = spawn_mock_agent("mining", true);
        let proxy = OperatingProxy::with_upstream(
            origin,
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        let (st, _, body) = send_http(
            &proxy,
            &format!("GET /api/v1/operating HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: {AUTH}\r\n\r\n"),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["applied"], ECO_ID);
        assert_eq!(v["frequencyMhz"], 400);
        assert_eq!(v["temperatureCelsius"], 64.0);
        assert_eq!(v["canStop"], true);

        let stop_body = json!({
            "expected_revision": 3,
            "profile": ECO_ID,
            "id": ACTION_ID,
            "action": "stop"
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/apply HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{stop_body}",
                stop_body.len()
            ),
        );
        assert_eq!(st, 202);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["state"],
            "pending"
        );
    }

    #[test]
    fn stop_with_cooldown_forwards_cooldown_secs_and_rejects_invalid_values() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let received_cooldown = Arc::new(Mutex::new(None::<u64>));
        let recorded = Arc::clone(&received_cooldown);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let Ok(Some(req)) = read_request(&mut stream) else {
                    continue;
                };
                let (code, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/operating") => (200, settings_json("Eco", 3)),
                    ("GET", "/api/status") => (200, status_json("mining", false)),
                    ("POST", "/api/control") => {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        assert_eq!(payload["command"]["action"], "stop");
                        *recorded.lock().unwrap() = payload["command"]["cooldown_secs"].as_u64();
                        (200, json!({"id": ACTION_ID, "state": "accepted"}))
                    }
                    _ => (404, json!({"error": "not_found"})),
                };
                let _ = json_response(&mut stream, code, &body, false, None);
            }
        });

        let proxy = OperatingProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        let stop_body = json!({
            "expected_revision": 3,
            "profile": ECO_ID,
            "id": ACTION_ID,
            "action": "stop",
            "cooldown_secs": 300
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/apply HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{stop_body}",
                stop_body.len()
            ),
        );
        assert_eq!(st, 202);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["state"],
            "pending"
        );
        assert_eq!(*received_cooldown.lock().unwrap(), Some(300));

        // Zero or out-of-range cooldown_secs rejected with 400
        for bad in [0_u32, 3601_u32] {
            let bad_body = json!({
                "expected_revision": 3,
                "profile": ECO_ID,
                "id": ACTION_ID,
                "action": "stop",
                "cooldown_secs": bad
            })
            .to_string();
            let (st, _, _) = send_http(
                &proxy,
                &format!(
                    "POST /api/v1/operating/apply HTTP/1.1\r\nHost: 192.168.1.10\r\nOrigin: http://192.168.1.10\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{bad_body}",
                    bad_body.len()
                ),
            );
            assert_eq!(st, 400);
        }
    }

    #[test]
    fn unauthenticated_get_returns_401_without_calling_agent_when_default_auth_is_none() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let upstream_hits = Arc::new(AtomicU64::new(0));
        let hits_srv = Arc::clone(&upstream_hits);
        let _server = thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let mut stream = stream;
                let _ = read_request(&mut stream);
                // Even if an upstream mistakenly responded 200 without auth,
                // OperatingProxy must reject before contacting upstream.
                let _ = json_response(&mut stream, 200, &settings_json("Eco", 1), false, None);
            }
        });

        let proxy = OperatingProxy::with_upstream(
            format!("http://{addr}"),
            "antminer-z15e.local".to_owned(),
            AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            None,
        );

        let (st, hdrs, body) = send_http(
            &proxy,
            "GET /api/v1/operating HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(!hdrs.to_ascii_lowercase().contains("www-authenticate:"));
        let err: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(err["error"]["code"], "authentication_required");

        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/operating?authenticate=1 HTTP/1.1\r\nHost: 192.168.1.10\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains(&format!(
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\", charset=\"UTF-8\""
        )));

        let (st, _, _) = send_http(
            &proxy,
            "GET /api/v1/operating HTTP/1.1\r\nHost: 192.168.1.10\r\nAuthorization: Bearer nope\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert_eq!(upstream_hits.load(Ordering::SeqCst), 0);
    }
}
