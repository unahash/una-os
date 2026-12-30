// SPDX-License-Identifier: AGPL-3.0-only
//! Opt-in control for a dedicated QEMU guest running the Z15e web-r100 panel.

use crate::{
    agent_client::{
        demo_guest_host_from_env, is_json_content_type, load_auth_file, parse_loopback_origin,
        AgentError, AllowedOrigin, BoardAgentClient,
    },
    error_response,
    http::Request,
    json_response,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, io,
    net::TcpStream,
    sync::Mutex,
    time::Duration,
};
use ureq::http::HeaderValue;

const STATUS: &str = "/api/demo/operating";
const SELECT: &str = "/api/demo/operating/select";
const APPLY: &str = "/api/demo/operating/apply";
const MAX_REVISION: u64 = (1 << 53) - 1;

enum AllowedProfiles {
    Any,
    Allowlist(BTreeSet<String>),
}

impl AllowedProfiles {
    fn parse(raw: &str) -> io::Result<Self> {
        if raw == "*" {
            return Ok(Self::Any);
        }
        let profiles: BTreeSet<_> = raw.split(',').map(str::to_owned).collect();
        if profiles.len() > 8 || profiles.iter().any(|id| !hex_id(id, 32)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "UNA_DEMO_PROFILE_IDS must be \"*\" or comma-separated 32-digit profile IDs",
            ));
        }
        Ok(Self::Allowlist(profiles))
    }

    fn permits(&self, id: &str) -> bool {
        match self {
            Self::Any => hex_id(id, 32),
            Self::Allowlist(set) => set.contains(id),
        }
    }
}

pub struct DemoOperating {
    origin: AllowedOrigin,
    agent: BoardAgentClient,
    auth: HeaderValue,
    profiles: AllowedProfiles,
    write: Mutex<()>,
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
    #[serde(default)]
    boot_autostart: bool,
    schedule: Option<Schedule>,
    on_mining_stopped: Option<Schedule>,
}

#[derive(Deserialize)]
struct Schedule {
    enabled: bool,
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
}

#[derive(Clone, Copy)]
enum Failure {
    Invalid,
    Forbidden,
    Conflict,
    Unavailable,
}

impl From<AgentError> for Failure {
    fn from(error: AgentError) -> Self {
        match error {
            AgentError::Conflict => Self::Conflict,
            _ => Self::Unavailable,
        }
    }
}

impl Failure {
    fn write(self, stream: &mut TcpStream, head: bool) -> io::Result<()> {
        let (status, code, text) = match self {
            Self::Invalid => (400, "invalid_request", "Invalid profile command."),
            Self::Forbidden => (403, "forbidden", "Request origin is not allowed."),
            Self::Conflict => (
                409,
                "operating_conflict",
                "Guest state changed. Refresh and try again.",
            ),
            Self::Unavailable => (
                503,
                "data_unavailable",
                "Guest profile control is unavailable.",
            ),
        };
        error_response(stream, status, code, text, head, None)
    }
}

pub fn owns(path: &str) -> bool {
    matches!(path, STATUS | SELECT | APPLY)
}

impl DemoOperating {
    pub fn from_env() -> io::Result<Option<Self>> {
        let Some(guest) = env::var_os("UNA_DEMO_GUEST_ADDR") else {
            return Ok(None);
        };
        let invalid = |message| io::Error::new(io::ErrorKind::InvalidInput, message);
        let guest_origin = parse_loopback_origin("UNA_DEMO_GUEST_ADDR", &guest)?;
        let raw = env::var("UNA_DEMO_ORIGIN")
            .map_err(|_| invalid("UNA_DEMO_ORIGIN must be the browser origin"))?;
        let origin = AllowedOrigin::parse(&raw, "UNA_DEMO_ORIGIN")?;
        let guest_host = demo_guest_host_from_env()?;
        let allow = env::var("UNA_DEMO_PROFILE_IDS").map_err(|_| {
            invalid("UNA_DEMO_PROFILE_IDS must name the preconfigured guest profiles")
        })?;
        let profiles = AllowedProfiles::parse(&allow)?;
        let auth_file = env::var_os("UNA_DEMO_GUEST_AUTH_FILE")
            .ok_or_else(|| invalid("UNA_DEMO_GUEST_AUTH_FILE is required"))?;
        let auth = load_auth_file(&auth_file)?;
        Ok(Some(Self {
            origin,
            agent: BoardAgentClient::new(guest_origin, guest_host, Duration::from_millis(1800)),
            auth,
            profiles,
            write: Mutex::new(()),
        }))
    }

    pub fn handle(&self, stream: &mut TcpStream, request: &Request) -> io::Result<()> {
        let head = request.method == "HEAD";
        let result = match (request.method.as_str(), request.path.as_str()) {
            ("GET" | "HEAD", STATUS) if request.query.is_empty() => self
                .read()
                .and_then(|(settings, status)| {
                    serde_json::to_value(self.public(&settings, &status))
                        .map_err(|_| Failure::Unavailable)
                })
                .map(|snapshot| (200, snapshot)),
            ("POST", SELECT | APPLY) if request.query.is_empty() => self.mutate(request),
            _ => return error_response(stream, 404, "not_found", "Page not found.", head, None),
        };
        match result {
            Ok((status, snapshot)) => json_response(stream, status, &snapshot, head, None),
            Err(error) => error.write(stream, head),
        }
    }

    fn read(&self) -> Result<(Settings, Value), Failure> {
        let settings: Settings = serde_json::from_value(self.get("/api/operating")?)
            .map_err(|_| Failure::Unavailable)?;
        let status = self.get("/api/status")?;
        if settings.revision > MAX_REVISION
            || settings.settings.boot_autostart
            || settings
                .settings
                .schedule
                .as_ref()
                .is_some_and(|schedule| schedule.enabled)
            || settings
                .settings
                .on_mining_stopped
                .as_ref()
                .is_some_and(|trigger| trigger.enabled)
            || status["device"]["ui_runtime_mode"] != "installed"
            || status["launcher"]["operating_profiles"] != true
            || status["initial_password"] != false
        {
            return Err(Failure::Unavailable);
        }
        Ok((settings, status))
    }

    fn public<'a>(&'a self, settings: &'a Settings, status: &'a Value) -> Operating<'a> {
        let profiles = settings
            .settings
            .templates
            .iter()
            .filter_map(|template| {
                let id = settings.profile_ids.get(&template.name)?;
                self.profiles.permits(id).then_some(Profile {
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
        let clocks = if current_sample
            && status["profile"]["frequency_source"] == "runtime_pll_readback"
        {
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
        let can_stop =
            selected.is_some() && current_sample && status["capabilities"]["stop"] == true;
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

    fn mutate(&self, request: &Request) -> Result<(u16, Value), Failure> {
        if !self.origin.permits(request) {
            return Err(Failure::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(Failure::Invalid);
        }
        let _write = self.write.try_lock().map_err(|_| Failure::Conflict)?;
        if request.path == SELECT {
            let change: Select =
                serde_json::from_slice(&request.body).map_err(|_| Failure::Invalid)?;
            if !self.profiles.permits(&change.profile) {
                return Err(Failure::Invalid);
            }
            let (settings, status) = self.read()?;
            let public = self.public(&settings, &status);
            if settings.revision != change.expected_revision || !public.can_select {
                return Err(Failure::Conflict);
            }
            let profile = public
                .profiles
                .iter()
                .find(|p| p.id == change.profile)
                .ok_or(Failure::Invalid)?;
            let saved: Settings = serde_json::from_value(self.post(
                "/api/operating/select",
                &status,
                &json!({"expected_revision":change.expected_revision,"profile":profile.name}),
            )?)
            .map_err(|_| Failure::Unavailable)?;
            if saved.settings.selected.as_deref() != Some(profile.name)
                || saved.revision > MAX_REVISION
            {
                return Err(Failure::Unavailable);
            }
            let snapshot = self.public(&saved, &status);
            return serde_json::to_value(snapshot)
                .map(|value| (200, value))
                .map_err(|_| Failure::Unavailable);
        }

        let change: Apply = serde_json::from_slice(&request.body).map_err(|_| Failure::Invalid)?;
        if !self.profiles.permits(&change.profile) || !hex_id(&change.id, 24) {
            return Err(Failure::Invalid);
        }
        let (settings, status) = self.read()?;
        let public = self.public(&settings, &status);
        if change.expected_revision != settings.revision
            || public.selected != Some(change.profile.as_str())
        {
            return Err(Failure::Conflict);
        }
        let result = match change.action {
            Action::Start if public.can_start => {
                let launcher = &status["launcher"];
                let previous = launcher["previous_run_id"]
                    .as_str()
                    .ok_or(Failure::Unavailable)?;
                let mut body = json!({"id":change.id, "previous_run_id":previous});
                if launcher["pool_mode"] == "routed" {
                    body["routing_revision"] = json!(launcher["routing_revision"]
                        .as_str()
                        .ok_or(Failure::Unavailable)?);
                }
                self.post("/api/start", &status, &body)?
            }
            Action::Stop if public.can_stop => {
                let run_id = status
                    .pointer("/snapshot/runtime/control/run_id")
                    .and_then(Value::as_str)
                    .ok_or(Failure::Unavailable)?;
                self.post(
                    "/api/control",
                    &status,
                    &json!({"id":change.id,"run_id":run_id,"command":{"action":"stop"}}),
                )?
            }
            _ => return Err(Failure::Conflict),
        };
        match (result["id"].as_str(), result["state"].as_str()) {
            (Some(id), Some("accepted" | "applied")) if id == change.id => {
                Ok((202, json!({"state":"pending"})))
            }
            (_, Some("rejected" | "failed")) => Err(Failure::Conflict),
            _ => Err(Failure::Unavailable),
        }
    }

    fn get(&self, path: &str) -> Result<Value, Failure> {
        self.agent.get_json(path, &self.auth).map_err(Failure::from)
    }

    fn post(&self, path: &str, status: &Value, body: &Value) -> Result<Value, Failure> {
        let token = status["request_token"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(Failure::Unavailable)?;
        self.agent
            .post_json(path, &self.auth, token, body)
            .map_err(Failure::from)
    }
}

fn hex_id(id: &str, length: usize) -> bool {
    id.len() == length
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::read_request;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    fn send_http(op: &DemoOperating, raw_request: &str) -> (u16, String) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let raw = raw_request.to_owned();
        let client = thread::spawn(move || {
            let mut s = TcpStream::connect(addr).unwrap();
            s.write_all(raw.as_bytes()).unwrap();
            let mut resp = String::new();
            s.read_to_string(&mut resp).unwrap();
            resp
        });
        let (mut srv, _) = listener.accept().unwrap();
        let req = read_request(&mut srv).unwrap().unwrap();
        op.handle(&mut srv, &req).unwrap();
        drop(srv);
        let resp = client.join().unwrap();
        let status = resp
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let body = resp.split_once("\r\n\r\n").unwrap().1.to_owned();
        (status, body)
    }

    #[test]
    fn wildcard_profile_ids_and_same_host_origin_work_for_lan_dhcp() {
        let eco_id = "11111111111111111111111111111111";
        let stock_id = "22222222222222222222222222222222";
        assert!(AllowedProfiles::parse("*").unwrap().permits(eco_id));
        assert!(!AllowedProfiles::parse("*").unwrap().permits("not-32-hex"));
        assert!(AllowedProfiles::parse(&format!("{eco_id},{stock_id}"))
            .unwrap()
            .permits(stock_id));
        assert!(!AllowedProfiles::parse(eco_id).unwrap().permits(stock_id));

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mock_addr = listener.local_addr().unwrap();
        let mock_agent = thread::spawn(move || {
            let mut selected = "Stock 600 MHz".to_owned();
            let mut rev = 0u64;
            for _ in 0..5 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_request(&mut stream).unwrap().unwrap();
                let (status, payload) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/operating") => (
                        200,
                        json!({
                            "revision": rev,
                            "settings": {
                                "templates": [
                                    { "name": "Eco 500 MHz", "frequency_mhz": 500, "board_mhz": [null, null, null], "chip_mhz": [[null, null, null], [null, null, null], [null, null, null]] },
                                    { "name": "Stock 600 MHz", "frequency_mhz": 600, "board_mhz": [null, null, null], "chip_mhz": [[null, null, null], [null, null, null], [null, null, null]] }
                                ],
                                "selected": selected,
                                "boot_autostart": false,
                                "schedule": { "enabled": false },
                                "on_mining_stopped": { "enabled": false }
                            },
                            "profile_ids": {
                                "Eco 500 MHz": eco_id,
                                "Stock 600 MHz": stock_id
                            }
                        }),
                    ),
                    ("GET", "/api/status") => (
                        200,
                        json!({
                            "device": { "ui_runtime_mode": "installed" },
                            "launcher": { "id": "", "previous_run_id": "", "operating_profiles": true, "pool_mode": "direct" },
                            "initial_password": false,
                            "engine": "rust",
                            "state": "stopped",
                            "source_age_ms": 0,
                            "request_token": "tok-1",
                            "settings_writes": { "blocked": false },
                            "capabilities": { "start": true, "stop": false },
                            "profile": { "frequency_source": "none", "chip_frequency_mhz": [[], [], []] },
                            "snapshot": { "runtime": { "control": { "run_id": "" } }, "temperatures": [] }
                        }),
                    ),
                    ("POST", "/api/operating/select") => {
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        selected = body["profile"].as_str().unwrap().to_owned();
                        rev += 1;
                        (
                            200,
                            json!({
                                "revision": rev,
                                "settings": {
                                    "templates": [
                                        { "name": "Eco 500 MHz", "frequency_mhz": 500, "board_mhz": [null, null, null], "chip_mhz": [[null, null, null], [null, null, null], [null, null, null]] },
                                        { "name": "Stock 600 MHz", "frequency_mhz": 600, "board_mhz": [null, null, null], "chip_mhz": [[null, null, null], [null, null, null], [null, null, null]] }
                                    ],
                                    "selected": selected,
                                    "boot_autostart": false,
                                    "schedule": { "enabled": false },
                                    "on_mining_stopped": { "enabled": false }
                                },
                                "profile_ids": {
                                    "Eco 500 MHz": eco_id,
                                    "Stock 600 MHz": stock_id
                                }
                            }),
                        )
                    }
                    _ => (404, json!({ "error": "not_found" })),
                };
                json_response(&mut stream, status, &payload, false, None).unwrap();
            }
        });

        let op = DemoOperating {
            origin: AllowedOrigin::SameHost {
                trusted_proxies: Vec::new(),
            },
            agent: BoardAgentClient::new(
                format!("http://{mock_addr}"),
                "127.0.0.1".into(),
                Duration::from_secs(3),
            ),
            auth: HeaderValue::from_static("Basic YWRtaW46c2VjcmV0"),
            profiles: AllowedProfiles::Any,
            write: Mutex::new(()),
        };

        let (status, body) = send_http(
            &op,
            "GET /api/demo/operating HTTP/1.1\r\nHost: 127.0.0.1:8080\r\n\r\n",
        );
        assert_eq!(status, 200);
        let snap: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(snap["profiles"].as_array().unwrap().len(), 2);
        assert_eq!(snap["selected"], stock_id);

        let select_body = json!({ "expected_revision": 0, "profile": eco_id }).to_string();
        let (status, _) = send_http(
            &op,
            &format!(
                "POST /api/demo/operating/select HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                select_body.len(),
                select_body
            ),
        );
        assert_eq!(status, 403);

        let (status, _) = send_http(
            &op,
            &format!(
                "POST /api/demo/operating/select HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                select_body.len(),
                select_body
            ),
        );
        assert_eq!(status, 403);

        let (status, body) = send_http(
            &op,
            &format!(
                "POST /api/demo/operating/select HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nOrigin: http://192.168.1.55\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}",
                select_body.len(),
                select_body
            ),
        );
        assert_eq!(status, 200, "select failed: {body}");
        let updated: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(updated["revision"], 1);
        assert_eq!(updated["selected"], eco_id);

        mock_agent.join().unwrap();
    }
}
