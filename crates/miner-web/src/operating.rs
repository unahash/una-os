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
use std::{
    collections::{BTreeMap, BTreeSet},
    env, io,
    net::TcpStream,
    sync::Mutex,
    time::Duration,
};
use ureq::http::HeaderValue;

pub const STATUS: &str = "/api/v1/operating";
pub const SELECT: &str = "/api/v1/operating/select";
pub const APPLY: &str = "/api/v1/operating/apply";
pub const SETTINGS: &str = "/api/v1/operating/settings";
const MAX_REVISION: u64 = (1 << 53) - 1;
const MIN_FREQUENCY_MHZ: u64 = 100;
const MAX_FREQUENCY_MHZ: u64 = 2000;
const MIN_FAN_PERCENT: u64 = 20;
const MAX_FAN_PERCENT: u64 = 100;
const MIN_VOLTAGE_MV: u64 = 400;
const MAX_VOLTAGE_MV: u64 = 1500;
const MAX_TEMPLATES: usize = 32;
const MAX_PRESETS: usize = 64;
const MAX_TEMPLATE_NAME_LEN: usize = 64;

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
    #[serde(default)]
    board_mhz: [Option<u16>; 3],
    #[serde(default)]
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
    matches!(path, STATUS | SELECT | APPLY | SETTINGS)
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
        #[derive(Clone, Copy)]
        enum Route {
            GetStatus,
            GetSettings,
            PostSelect,
            PostApply,
            PostSettings,
        }
        let (route, challenge_on_auth) = match (
            request.method.as_str(),
            request.path.as_str(),
            request.query.as_str(),
        ) {
            ("GET" | "HEAD", STATUS, "") => (Route::GetStatus, false),
            ("GET" | "HEAD", STATUS, "authenticate=1") => (Route::GetStatus, true),
            ("GET" | "HEAD", SETTINGS, "") => (Route::GetSettings, false),
            ("GET" | "HEAD", SETTINGS, "authenticate=1") => (Route::GetSettings, true),
            ("POST", SELECT, "") => (Route::PostSelect, true),
            ("POST", APPLY, "") => (Route::PostApply, true),
            ("POST", SETTINGS, "") => (Route::PostSettings, true),
            ("GET" | "HEAD" | "POST", _, _) if !request.query.is_empty() => {
                return error_response(stream, 404, "not_found", "Page not found.", head, None);
            }
            (_, path, "") if matches!(path, STATUS | SELECT | APPLY | SETTINGS) => {
                let allow = match path {
                    STATUS => "GET, HEAD",
                    SETTINGS => "GET, HEAD, POST",
                    _ => "POST",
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
            Route::GetStatus => upstream
                .read(request)
                .and_then(|(settings, status)| {
                    serde_json::to_value(public(&settings, &status))
                        .map_err(|_| AgentError::Unavailable)
                })
                .map(|snapshot| (200, snapshot)),
            Route::GetSettings => upstream.read_settings(request).map(|body| (200, body)),
            Route::PostSelect | Route::PostApply => upstream.mutate(request),
            Route::PostSettings => upstream.save_settings(request),
        };
        match result {
            Ok((status, body)) => json_response(stream, status, &body, head, None),
            Err(error) => write_error(error, stream, head, challenge_on_auth),
        }
    }
}

fn enrich_settings_response(mut raw_operating: Value, status: &Value) -> Result<Value, AgentError> {
    let Some(obj) = raw_operating.as_object_mut() else {
        return Err(AgentError::Unavailable);
    };
    let revision = obj
        .get("revision")
        .and_then(Value::as_u64)
        .filter(|rev| *rev <= MAX_REVISION)
        .ok_or(AgentError::Unavailable)?;
    let _ = revision;
    if !obj.get("settings").is_some_and(Value::is_object) {
        return Err(AgentError::Unavailable);
    }
    if !obj.get("profile_ids").is_some_and(Value::is_object) {
        return Err(AgentError::Unavailable);
    }
    let state = status["state"].as_str().unwrap_or("api_unavailable");
    let voltage_available = status
        .get("voltage_available")
        .and_then(Value::as_bool)
        .or_else(|| {
            status
                .get("capabilities")
                .and_then(|caps| {
                    caps.get("voltage_available")
                        .or_else(|| caps.get("voltage"))
                })
                .and_then(Value::as_bool)
        })
        .unwrap_or(false);
    let can_edit = obj.get("can_edit").and_then(Value::as_bool).unwrap_or(true);
    let scheduler_available = obj
        .get("scheduler_available")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let clock_synced = obj
        .get("clock_synced")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let device_time_unix = obj.get("device_time_unix").and_then(Value::as_u64);
    let last_trigger = obj.get("last_trigger").cloned().unwrap_or(Value::Null);
    obj.insert("state".to_owned(), Value::String(state.to_owned()));
    obj.insert(
        "voltage_available".to_owned(),
        Value::Bool(voltage_available),
    );
    obj.insert("can_edit".to_owned(), Value::Bool(can_edit));
    obj.insert(
        "scheduler_available".to_owned(),
        Value::Bool(scheduler_available),
    );
    obj.insert("clock_synced".to_owned(), Value::Bool(clock_synced));
    obj.insert(
        "device_time_unix".to_owned(),
        device_time_unix.map_or(Value::Null, |ts| json!(ts)),
    );
    obj.insert("last_trigger".to_owned(), last_trigger);
    Ok(raw_operating)
}

fn validate_optional_mhz(value: &Value) -> Result<(), AgentError> {
    if value.is_null() {
        return Ok(());
    }
    let mhz = value.as_u64().ok_or(AgentError::Invalid)?;
    if !(MIN_FREQUENCY_MHZ..=MAX_FREQUENCY_MHZ).contains(&mhz) {
        return Err(AgentError::Invalid);
    }
    Ok(())
}

fn validate_optional_preset_id(value: Option<&Value>) -> Result<(), AgentError> {
    let Some(val) = value else {
        return Ok(());
    };
    if val.is_null() {
        return Ok(());
    }
    let id = val.as_str().ok_or(AgentError::Invalid)?;
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_TEMPLATE_NAME_LEN || trimmed != id {
        return Err(AgentError::Invalid);
    }
    Ok(())
}

fn validate_frequency_fields(obj: &serde_json::Map<String, Value>) -> Result<(), AgentError> {
    let freq = obj
        .get("frequency_mhz")
        .and_then(Value::as_u64)
        .ok_or(AgentError::Invalid)?;
    if !(MIN_FREQUENCY_MHZ..=MAX_FREQUENCY_MHZ).contains(&freq) {
        return Err(AgentError::Invalid);
    }
    if let Some(board_mhz) = obj.get("board_mhz") {
        let Some(arr) = board_mhz.as_array() else {
            return Err(AgentError::Invalid);
        };
        if arr.len() != 3 {
            return Err(AgentError::Invalid);
        }
        for item in arr {
            validate_optional_mhz(item)?;
        }
    }
    if let Some(chip_mhz) = obj.get("chip_mhz") {
        let Some(boards) = chip_mhz.as_array() else {
            return Err(AgentError::Invalid);
        };
        if boards.len() != 3 {
            return Err(AgentError::Invalid);
        }
        for board in boards {
            let Some(chips) = board.as_array() else {
                return Err(AgentError::Invalid);
            };
            if chips.len() != 3 {
                return Err(AgentError::Invalid);
            }
            for item in chips {
                validate_optional_mhz(item)?;
            }
        }
    }
    if let Some(fan) = obj.get("fan_percent") {
        if !fan.is_null() {
            let pct = fan.as_u64().ok_or(AgentError::Invalid)?;
            if !(MIN_FAN_PERCENT..=MAX_FAN_PERCENT).contains(&pct) {
                return Err(AgentError::Invalid);
            }
        }
    }
    if let Some(voltage) = obj.get("voltage_mv") {
        if !voltage.is_null() {
            let mv = voltage.as_u64().ok_or(AgentError::Invalid)?;
            if !(MIN_VOLTAGE_MV..=MAX_VOLTAGE_MV).contains(&mv) {
                return Err(AgentError::Invalid);
            }
        }
    }
    Ok(())
}

fn validate_settings_update(payload: &Value) -> Result<(), AgentError> {
    let Some(root) = payload.as_object() else {
        return Err(AgentError::Invalid);
    };
    if root.len() != 2 || !root.contains_key("expected_revision") || !root.contains_key("settings")
    {
        return Err(AgentError::Invalid);
    }
    let expected_revision = root["expected_revision"]
        .as_u64()
        .ok_or(AgentError::Invalid)?;
    if expected_revision > MAX_REVISION {
        return Err(AgentError::Invalid);
    }
    let Some(settings) = root["settings"].as_object() else {
        return Err(AgentError::Invalid);
    };
    let mut names = BTreeSet::new();
    if let Some(raw_templates) = settings.get("templates") {
        let Some(templates) = raw_templates.as_array() else {
            return Err(AgentError::Invalid);
        };
        if templates.is_empty() || templates.len() > MAX_TEMPLATES {
            return Err(AgentError::Invalid);
        }
        for template in templates {
            let Some(tpl) = template.as_object() else {
                return Err(AgentError::Invalid);
            };
            let Some(name) = tpl.get("name").and_then(Value::as_str) else {
                return Err(AgentError::Invalid);
            };
            let trimmed = name.trim();
            if trimmed.is_empty()
                || trimmed.len() > MAX_TEMPLATE_NAME_LEN
                || trimmed != name
                || !names.insert(trimmed.to_owned())
            {
                return Err(AgentError::Invalid);
            }
            validate_frequency_fields(tpl)?;
            validate_optional_preset_id(tpl.get("frequency_preset_id"))?;
            validate_optional_preset_id(tpl.get("pool_preset_id"))?;
            validate_optional_preset_id(tpl.get("stabilization_preset_id"))?;
        }
    }
    if let Some(raw_freq_presets) = settings.get("frequency_presets") {
        let Some(presets) = raw_freq_presets.as_array() else {
            return Err(AgentError::Invalid);
        };
        if presets.len() > MAX_PRESETS {
            return Err(AgentError::Invalid);
        }
        let mut ids = BTreeSet::new();
        for preset in presets {
            let Some(obj) = preset.as_object() else {
                return Err(AgentError::Invalid);
            };
            let Some(id) = obj.get("id").and_then(Value::as_str) else {
                return Err(AgentError::Invalid);
            };
            let id_trimmed = id.trim();
            if id_trimmed.is_empty()
                || id_trimmed.len() > MAX_TEMPLATE_NAME_LEN
                || id_trimmed != id
                || !ids.insert(id_trimmed.to_owned())
            {
                return Err(AgentError::Invalid);
            }
            let Some(name) = obj.get("name").and_then(Value::as_str) else {
                return Err(AgentError::Invalid);
            };
            let name_trimmed = name.trim();
            if name_trimmed.is_empty() || name_trimmed.len() > MAX_TEMPLATE_NAME_LEN {
                return Err(AgentError::Invalid);
            }
            validate_frequency_fields(obj)?;
        }
    }
    if let Some(raw_stab_presets) = settings.get("stabilization_presets") {
        let Some(presets) = raw_stab_presets.as_array() else {
            return Err(AgentError::Invalid);
        };
        if presets.len() > MAX_PRESETS {
            return Err(AgentError::Invalid);
        }
        let mut ids = BTreeSet::new();
        for preset in presets {
            let Some(obj) = preset.as_object() else {
                return Err(AgentError::Invalid);
            };
            let Some(id) = obj.get("id").and_then(Value::as_str) else {
                return Err(AgentError::Invalid);
            };
            let id_trimmed = id.trim();
            if id_trimmed.is_empty()
                || id_trimmed.len() > MAX_TEMPLATE_NAME_LEN
                || id_trimmed != id
                || !ids.insert(id_trimmed.to_owned())
            {
                return Err(AgentError::Invalid);
            }
            let Some(name) = obj.get("name").and_then(Value::as_str) else {
                return Err(AgentError::Invalid);
            };
            let name_trimmed = name.trim();
            if name_trimmed.is_empty() || name_trimmed.len() > MAX_TEMPLATE_NAME_LEN {
                return Err(AgentError::Invalid);
            }
            if !obj.get("config").is_some_and(Value::is_object) {
                return Err(AgentError::Invalid);
            }
        }
    }
    if let Some(selected) = settings.get("selected") {
        if !selected.is_null() {
            let name = selected.as_str().ok_or(AgentError::Invalid)?;
            if !names.is_empty() && !names.contains(name) {
                return Err(AgentError::Invalid);
            }
        }
    }
    if let Some(boot_autostart) = settings.get("boot_autostart") {
        if !boot_autostart.is_boolean() {
            return Err(AgentError::Invalid);
        }
    }
    Ok(())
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

    fn read_settings(&self, request: &Request) -> Result<Value, AgentError> {
        let auth = self.resolve_auth(request)?;
        let raw_operating = self.agent.get_json("/api/operating", &auth)?;
        let status = self.agent.get_json("/api/status", &auth)?;
        enrich_settings_response(raw_operating, &status)
    }

    fn save_settings(&self, request: &Request) -> Result<(u16, Value), AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let auth = self.resolve_auth(request)?;
        let payload: Value =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        validate_settings_update(&payload)?;

        let _guard = self
            .write_lock
            .try_lock()
            .map_err(|_| AgentError::Conflict)?;
        let status = self.agent.get_json("/api/status", &auth)?;
        let saved = self.post_with_token("/api/operating", &auth, &status, &payload)?;
        enrich_settings_response(saved, &status).map(|body| (200, body))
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

    #[test]
    fn settings_get_and_post_enforce_auth_origin_validation_conflict_and_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let state_store = Arc::new(Mutex::new(settings_json("Eco", 3)));
        let store_srv = Arc::clone(&state_store);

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
                    ("GET", "/api/operating") => (200, store_srv.lock().unwrap().clone()),
                    ("GET", "/api/status") => {
                        let mut st = status_json("stopped", false);
                        st["voltage_available"] = json!(false);
                        (200, st)
                    }
                    ("POST", "/api/operating") => {
                        assert_eq!(req.header("x-z15e-token"), Some("csrf-op-123"));
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let mut cur = store_srv.lock().unwrap();
                        let cur_rev = cur["revision"].as_u64().unwrap();
                        if payload["expected_revision"].as_u64() != Some(cur_rev) {
                            (409, json!({"error": "conflict"}))
                        } else {
                            let mut profile_ids = serde_json::Map::new();
                            for (idx, tpl) in payload["settings"]["templates"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .enumerate()
                            {
                                let name = tpl["name"].as_str().unwrap().to_owned();
                                profile_ids.insert(name, json!(format!("{idx:032x}")));
                            }
                            let next = json!({
                                "revision": cur_rev + 1,
                                "settings": payload["settings"],
                                "profile_ids": profile_ids
                            });
                            *cur = next.clone();
                            (200, next)
                        }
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

        // 1. Unauthenticated GET returns 401 without WWW-Authenticate, ?authenticate=1 includes it
        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(!hdrs.to_ascii_lowercase().contains("www-authenticate:"));

        let (st, hdrs, _) = send_http(
            &proxy,
            "GET /api/v1/operating/settings?authenticate=1 HTTP/1.1\r\nHost: miner.local\r\n\r\n",
        );
        assert_eq!(st, 401);
        assert!(hdrs.contains(&format!(
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\""
        )));

        // 2. Authenticated GET returns full enriched settings with schedule & on_mining_stopped intact
        let (st, _, body) = send_http(
            &proxy,
            &format!("GET /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nAuthorization: {AUTH}\r\n\r\n"),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["revision"], 3);
        assert_eq!(v["state"], "stopped");
        assert_eq!(v["voltage_available"], false);
        assert_eq!(v["can_edit"], true);
        assert_eq!(v["settings"]["boot_autostart"], true);
        assert_eq!(v["settings"]["schedule"]["enabled"], true);
        assert_eq!(v["settings"]["on_mining_stopped"]["enabled"], true);
        assert_eq!(v["settings"]["templates"].as_array().unwrap().len(), 2);

        // 3. Cross-origin POST is rejected with 403
        let mut updated_settings = v["settings"].clone();
        updated_settings["boot_autostart"] = json!(false);
        updated_settings["templates"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "name": "Custom 825 MHz",
                "frequency_mhz": 825,
                "board_mhz": [null, 800, null],
                "chip_mhz": [[null, null, null], [null, 790, null], [null, null, null]],
                "fan_percent": 80,
                "voltage_mv": null
            }));
        updated_settings["selected"] = json!("Custom 825 MHz");
        let post_body = json!({
            "expected_revision": 3,
            "settings": updated_settings
        })
        .to_string();

        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{post_body}",
                post_body.len()
            ),
        );
        assert_eq!(st, 403);

        // 4. Valid POST saves new template, toggles boot_autostart, preserves schedule & returns enriched response
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{post_body}",
                post_body.len()
            ),
        );
        assert_eq!(st, 200);
        let saved: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(saved["revision"], 4);
        assert_eq!(saved["settings"]["boot_autostart"], false);
        assert_eq!(saved["settings"]["selected"], "Custom 825 MHz");
        assert_eq!(saved["settings"]["templates"].as_array().unwrap().len(), 3);
        assert_eq!(saved["settings"]["schedule"]["enabled"], true);
        assert_eq!(saved["settings"]["on_mining_stopped"]["enabled"], true);
        assert_eq!(saved["state"], "stopped");
        assert_eq!(saved["can_edit"], true);

        // 5. Stale expected_revision returns 409 conflict
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{post_body}",
                post_body.len()
            ),
        );
        assert_eq!(st, 409);

        // 6. Deleting template works (leaving >= 1 template) and empty templates list is rejected with 400
        let mut del_settings = saved["settings"].clone();
        del_settings["templates"]
            .as_array_mut()
            .unwrap()
            .retain(|tpl| tpl["name"] != "Boost");
        let del_body = json!({
            "expected_revision": 4,
            "settings": del_settings
        })
        .to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{del_body}",
                del_body.len()
            ),
        );
        assert_eq!(st, 200);
        let after_del: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(after_del["revision"], 5);
        assert_eq!(
            after_del["settings"]["templates"].as_array().unwrap().len(),
            2
        );

        let bad_body = json!({
            "expected_revision": 5,
            "settings": { "templates": [], "selected": null }
        })
        .to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nContent-Type: application/json\r\nAuthorization: {AUTH}\r\nContent-Length: {}\r\n\r\n{bad_body}",
                bad_body.len()
            ),
        );
        assert_eq!(st, 400);
    }

    #[test]
    fn settings_forwards_scheduler_metadata_and_roundtrips_schedule_while_mining() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mut initial = settings_json("Eco", 5);
        initial["can_edit"] = json!(true);
        initial["scheduler_available"] = json!(true);
        initial["clock_synced"] = json!(false);
        initial["device_time_unix"] = json!(1_798_725_600_u64);
        initial["last_trigger"] = json!({
            "unix": 1_798_722_000_u64,
            "kind": "weekly",
            "action": "select_profile",
            "target": "Eco",
            "outcome": "ok",
            "detail": "switched"
        });
        let state_store = Arc::new(Mutex::new(initial));
        let store_srv = Arc::clone(&state_store);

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
                    ("GET", "/api/operating") => (200, store_srv.lock().unwrap().clone()),
                    ("GET", "/api/status") => {
                        let mut st = status_json("mining", false);
                        st["settings_writes"]["blocked"] = json!(true);
                        (200, st)
                    }
                    ("POST", "/api/operating") => {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let mut cur = store_srv.lock().unwrap();
                        let cur_rev = cur["revision"].as_u64().unwrap();
                        if payload["expected_revision"].as_u64() != Some(cur_rev) {
                            (409, json!({"error": "conflict"}))
                        } else {
                            let mut next = cur.clone();
                            next["revision"] = json!(cur_rev + 1);
                            next["settings"] = payload["settings"].clone();
                            *cur = next.clone();
                            (200, next)
                        }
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

        let (st, _, body) = send_http(
            &proxy,
            &format!("GET /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nAuthorization: {AUTH}\r\n\r\n"),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["state"], "mining");
        assert_eq!(v["can_edit"], true);
        assert_eq!(v["scheduler_available"], true);
        assert_eq!(v["clock_synced"], false);
        assert_eq!(v["device_time_unix"], 1_798_725_600_u64);
        assert_eq!(v["last_trigger"]["kind"], "weekly");
        assert_eq!(v["last_trigger"]["action"], "select_profile");
        assert_eq!(v["last_trigger"]["target"], "Eco");
        assert_eq!(v["last_trigger"]["outcome"], "ok");

        // POST schedule rules + on_mining_stopped while mining is active
        let mut updated = v["settings"].clone();
        updated["boot_autostart"] = json!(false);
        updated["schedule"] = json!({
            "enabled": true,
            "utc_offset_minutes": 180,
            "rules": [
                {
                    "enabled": true,
                    "kind": "weekly",
                    "minute": 1380,
                    "days": [true, true, true, true, true, false, false],
                    "action": "select_profile",
                    "profile": "Eco",
                    "restart_if_mining": true
                },
                {
                    "enabled": true,
                    "kind": "calendar",
                    "minute": 420,
                    "date": "2026-12-31",
                    "action": "select_pool",
                    "pool": "preset-eu"
                }
            ]
        });
        updated["on_mining_stopped"] = json!({
            "enabled": true,
            "profile": "Boost"
        });
        let post_body = json!({
            "expected_revision": 5,
            "settings": updated
        })
        .to_string();
        let (st_post, _, body_post) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                post_body.len(),
                post_body
            ),
        );
        assert_eq!(st_post, 200);
        let saved: Value = serde_json::from_str(&body_post).unwrap();
        assert_eq!(saved["revision"], 6);
        assert_eq!(saved["settings"]["boot_autostart"], false);
        assert_eq!(saved["settings"]["schedule"]["utc_offset_minutes"], 180);
        assert_eq!(
            saved["settings"]["schedule"]["rules"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            saved["settings"]["schedule"]["rules"][0]["restart_if_mining"],
            true
        );
        assert_eq!(
            saved["settings"]["schedule"]["rules"][1]["pool"],
            "preset-eu"
        );
        assert_eq!(saved["settings"]["on_mining_stopped"]["enabled"], true);
        assert_eq!(saved["settings"]["on_mining_stopped"]["profile"], "Boost");
    }

    #[test]
    fn settings_forwards_composable_presets_and_profile_links_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mut initial = settings_json("Eco", 9);
        initial["frequency_presets"] = json!([
            {
                "id": "freq-max-850",
                "name": "Max 850",
                "frequency_mhz": 850,
                "board_mhz": [null, 840, null],
                "chip_mhz": [[null, null, null], [null, 830, null], [null, null, null]],
                "fan_percent": null,
                "voltage_mv": null
            }
        ]);
        initial["stabilization_presets"] = json!([
            {
                "id": "stab-std",
                "name": "Standard 80/85/90",
                "config": { "enabled": true, "recover_below_c": 80, "throttle_from_c": 85, "fast_throttle_from_c": 90 }
            }
        ]);
        initial["pool_presets"] = json!([
            { "id": "pool-kryptex", "name": "Kryptex Proxy", "primary_url": "wss://eu.unahash.com:443", "active": true }
        ]);
        initial["settings"]["frequency_presets"] = initial["frequency_presets"].clone();
        initial["settings"]["stabilization_presets"] = initial["stabilization_presets"].clone();
        initial["settings"]["templates"][0]["frequency_preset_id"] = json!("freq-max-850");
        initial["settings"]["templates"][0]["pool_preset_id"] = json!("pool-kryptex");
        initial["settings"]["templates"][0]["stabilization_preset_id"] = json!("stab-std");
        initial["settings"]["templates"][0]["stabilization"] =
            json!({ "enabled": true, "throttle_from_c": 85 });
        let store = Arc::new(Mutex::new(initial));
        let store_srv = Arc::clone(&store);

        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let Ok(Some(req)) = read_request(&mut stream) else {
                    continue;
                };
                let (code, body) = match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/operating") => (200, store_srv.lock().unwrap().clone()),
                    ("GET", "/api/status") => (200, status_json("mining", true)),
                    ("POST", "/api/operating") => {
                        let payload: Value = serde_json::from_slice(&req.body).unwrap();
                        let mut cur = store_srv.lock().unwrap();
                        cur["revision"] = json!(10);
                        cur["settings"] = payload["settings"].clone();
                        cur["frequency_presets"] = payload["settings"]["frequency_presets"].clone();
                        (200, cur.clone())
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

        let (st, _, body) = send_http(
            &proxy,
            &format!("GET /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nAuthorization: {AUTH}\r\n\r\n"),
        );
        assert_eq!(st, 200);
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["frequency_presets"][0]["id"], "freq-max-850");
        assert_eq!(v["stabilization_presets"][0]["id"], "stab-std");
        assert_eq!(v["pool_presets"][0]["id"], "pool-kryptex");
        assert_eq!(
            v["settings"]["templates"][0]["frequency_preset_id"],
            "freq-max-850"
        );
        assert_eq!(
            v["settings"]["templates"][0]["pool_preset_id"],
            "pool-kryptex"
        );
        assert_eq!(
            v["settings"]["templates"][0]["stabilization_preset_id"],
            "stab-std"
        );

        // POST with updated frequency_presets and linked IDs succeeds
        let mut next_settings = v["settings"].clone();
        next_settings["frequency_presets"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": "freq-eco-650",
                "name": "Eco 650",
                "frequency_mhz": 650,
                "board_mhz": [null, null, null],
                "chip_mhz": [[null, null, null], [null, null, null], [null, null, null]],
                "fan_percent": 65,
                "voltage_mv": null
            }));
        let ok_body = json!({ "expected_revision": 9, "settings": next_settings }).to_string();
        let (st, _, body) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{ok_body}",
                ok_body.len()
            ),
        );
        assert_eq!(st, 200);
        let saved: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(saved["revision"], 10);
        assert_eq!(
            saved["settings"]["frequency_presets"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        // POST with invalid empty preset ID is rejected with 400
        let mut bad_settings = saved["settings"].clone();
        bad_settings["templates"][0]["pool_preset_id"] = json!("   ");
        let bad_body = json!({ "expected_revision": 10, "settings": bad_settings }).to_string();
        let (st, _, _) = send_http(
            &proxy,
            &format!(
                "POST /api/v1/operating/settings HTTP/1.1\r\nHost: miner.local\r\nOrigin: http://miner.local\r\nAuthorization: {AUTH}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{bad_body}",
                bad_body.len()
            ),
        );
        assert_eq!(st, 400);
    }
}
