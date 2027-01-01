// SPDX-License-Identifier: AGPL-3.0-only

mod feed;

use crate::{
    agent_client::{
        authorization, guest_host_from_env, is_json_content_type, new_agent, parse_loopback_origin,
        AgentError, AllowedOrigin, BoardAgentClient,
    },
    error_response,
    http::{no_content, Request},
    json_response,
    source::{read_bounded, read_json},
};
use feed::{Feed, Offer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env,
    fs::File,
    io,
    net::TcpStream,
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};
use una_libs::contract::{
    boot::BootProof, channel::Channel, template::resolve_installation_layout, Compatibility,
    InstallationRecord, TemplateManifest, TemplateRef,
};
use ureq::{http::HeaderValue, Agent};

const STATUS: &str = "/api/v1/catalog/board-support";
const APPLY: &str = "/api/v1/catalog/board-support/apply";
const REBOOT: &str = "/api/v1/catalog/board-support/reboot";
const CHANNEL: &str = "/api/v1/catalog/board-support/channel";
const CLEANUP_STOCK: &str = "/api/v1/catalog/board-support/cleanup-stock";
const OPERATOR_AUTH: &str = "/api/internal/board-support/operator-auth";
const INSTALLATION: &str = "/config/una/board-support/installed.json";
const MANIFEST: &str = "/config/una/board-support/template.json";
const BOOT_PROOF: &str = "/run/una/board-support/booted.json";
const BOOT_ID: &str = "/proc/sys/kernel/random/boot_id";
const OS_VERSION_PATH: &str = "/etc/una/version";

pub struct BoardSupport {
    updater: Option<Arc<Updater>>,
    operator: Option<OperatorAuth>,
}

struct OperatorAuth {
    username: String,
    agent: BoardAgentClient,
}

struct Updater {
    browser_origin: AllowedOrigin,
    agent: BoardAgentClient,
    reboot: Agent,
    install: Agent,
    feed: Feed,
    transfer: Mutex<Option<Transfer>>,
}

struct Installed {
    boot_id: String,
    template: TemplateRef,
    target: Compatibility,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
struct Release {
    channel: Channel,
    release: String,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    boot_id: String,
    installed_digest: String,
    release: String,
    target_digest: String,
    #[serde(default)]
    force_reapply: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChannelSelection {
    channel: String,
}

struct Transfer {
    release: String,
    active: bool,
    failed: bool,
}

struct NativeState {
    can_write: bool,
    pending: Option<String>,
    verified: bool,
    mining: bool,
    progress: Value,
    offer: Option<Release>,
    offer_version: Option<String>,
    offer_release: Option<String>,
    os_version: Option<String>,
    channel: Channel,
    available_channels: Vec<String>,
    channel_empty: bool,
    nand: Value,
    running_release: u64,
    update_available: Option<bool>,
    last_checked_unix: Option<u64>,
    auto_check_interval_secs: Option<u64>,
}

impl NativeState {
    fn phase(&self, release: &str) -> Option<&str> {
        (self.progress["release"] == release)
            .then(|| self.progress["phase"].as_str())
            .flatten()
            .filter(|phase| {
                matches!(
                    *phase,
                    "downloading"
                        | "unpacking"
                        | "verifying"
                        | "installing"
                        | "readback"
                        | "failed"
                )
            })
    }

    fn is_newer(&self, release: &Release) -> bool {
        revision(&release.release).is_some_and(|number| number > self.running_release)
    }

    fn is_same_or_newer(&self, release: &Release) -> bool {
        revision(&release.release).is_some_and(|number| number >= self.running_release)
    }

    fn selects(&self, release: &Release) -> bool {
        self.is_newer(release)
            && self.offer.as_ref() == Some(release)
            && self
                .pending
                .as_deref()
                .is_none_or(|pending| pending == release.release)
    }

    fn selects_reapply(&self, release: &Release) -> bool {
        self.is_same_or_newer(release)
            && self.offer.as_ref().is_none_or(|offer| offer == release)
            && self
                .pending
                .as_deref()
                .is_none_or(|pending| pending == release.release)
    }

    fn offer_version_for(&self, release: &str) -> Option<String> {
        (self.offer_release.as_deref() == Some(release))
            .then(|| self.offer_version.clone())
            .flatten()
    }
}

fn write_error(error: AgentError, stream: &mut TcpStream, head: bool) -> io::Result<()> {
    let (status, code, message) = match error {
        AgentError::Invalid => (400, "invalid_request", "Invalid update request."),
        AgentError::Authenticate => (
            401,
            "authentication_required",
            "Sign in with the guest device account.",
        ),
        AgentError::Forbidden => (
            403,
            "forbidden",
            "The guest update requires an administrator on this origin.",
        ),
        AgentError::NotFound => (404, "not_found", "Requested update resource was not found."),
        AgentError::Conflict => (
            409,
            "update_conflict",
            "The device or update changed. Check the catalog again.",
        ),
        AgentError::Unavailable => (
            503,
            "data_unavailable",
            "The guest update service is temporarily unavailable.",
        ),
    };
    error_response(stream, status, code, message, head, None)
}

pub fn owns(path: &str) -> bool {
    matches!(
        path,
        STATUS | APPLY | REBOOT | CHANNEL | CLEANUP_STOCK | OPERATOR_AUTH
    )
}

impl BoardSupport {
    pub fn from_env() -> io::Result<Self> {
        let operator = OperatorAuth::from_env()?;
        let Some(address) = env::var_os("UNA_BOARD_SUPPORT_UPDATER_ADDR") else {
            return Ok(Self {
                updater: None,
                operator,
            });
        };
        let invalid = |message| io::Error::new(io::ErrorKind::InvalidInput, message);
        let native_origin = parse_loopback_origin("UNA_BOARD_SUPPORT_UPDATER_ADDR", &address)?;
        let origin = env::var("UNA_BOARD_SUPPORT_ORIGIN")
            .map_err(|_| invalid("UNA_BOARD_SUPPORT_ORIGIN must be the browser origin"))?;
        let browser_origin = AllowedOrigin::parse(&origin, "UNA_BOARD_SUPPORT_ORIGIN")?;
        let _ = pinned_component()?;
        let guest_host = guest_host_from_env()?;
        Ok(Self {
            updater: Some(Arc::new(Updater {
                browser_origin,
                agent: BoardAgentClient::new(native_origin, guest_host, Duration::from_secs(10)),
                reboot: new_agent(Duration::from_secs(12)),
                install: new_agent(Duration::from_secs(480)),
                feed: Feed::from_env()?,
                transfer: Mutex::new(None),
            })),
            operator,
        })
    }

    pub fn handle(&self, stream: &mut TcpStream, request: &Request) -> io::Result<()> {
        let head = request.method == "HEAD";
        if request.path == OPERATOR_AUTH {
            let auth = self.operator.as_ref().ok_or(AgentError::Unavailable);
            return match auth.and_then(|auth| auth.check(request)) {
                Ok(()) => no_content(stream),
                Err(error) => write_error(error, stream, head),
            };
        }
        let installed = match installed() {
            Ok(installed) => installed,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return error_response(
                    stream,
                    404,
                    "not_found",
                    "Board support is not installed.",
                    head,
                    None,
                );
            }
            Err(_) => return write_error(AgentError::Unavailable, stream, head),
        };
        let result = match (
            request.method.as_str(),
            request.path.as_str(),
            request.query.as_str(),
        ) {
            ("GET" | "HEAD", STATUS, "" | "authenticate=1") => self
                .snapshot(&installed, request)
                .map(|snapshot| (200, snapshot)),
            ("GET" | "HEAD", STATUS, "check=1") => self
                .snapshot_with_check(&installed, request, true)
                .map(|snapshot| (200, snapshot)),
            ("POST", APPLY | REBOOT, "") => match &self.updater {
                Some(updater) => updater.mutate(&installed, request).map(|body| (202, body)),
                None => Err(AgentError::Unavailable),
            },
            ("POST", CHANNEL, "") => match &self.updater {
                Some(updater) => updater
                    .switch_channel(request)
                    .and_then(|()| self.snapshot_with_check(&installed, request, true))
                    .map(|snapshot| (200, snapshot)),
                None => Err(AgentError::Unavailable),
            },
            ("POST", CLEANUP_STOCK, "") => match &self.updater {
                Some(updater) => updater
                    .cleanup_stock_config(request)
                    .map(|body| (200, body)),
                None => Err(AgentError::Unavailable),
            },
            _ => return error_response(stream, 404, "not_found", "Page not found.", head, None),
        };
        match result {
            Ok((status, body)) => json_response(stream, status, &body, head, None),
            Err(error) => write_error(error, stream, head),
        }
    }

    fn snapshot(&self, installed: &Installed, request: &Request) -> Result<Value, AgentError> {
        self.snapshot_with_check(installed, request, false)
    }

    fn snapshot_with_check(
        &self,
        installed: &Installed,
        request: &Request,
        check_updates: bool,
    ) -> Result<Value, AgentError> {
        let mut view = json!({
            "installed": installed.template,
            "bootId": installed.boot_id,
            "phase": "current"
        });
        let Some(updater) = &self.updater else {
            if let Some(version) = read_os_version_fallback() {
                view["osVersion"] = json!(version);
            }
            return Ok(view);
        };
        if let Some(host) = updater.feed.host() {
            view["feedHost"] = json!(host);
        }
        view["channel"] = json!(updater.feed.channel().as_str());
        view["availableChannels"] = json!(["stable", "rc"]);

        let auth = authorization(request);
        let state_check = auth.and_then(|auth| {
            let user = updater.agent.get_json("/api/status", &auth)?;
            let active_release = updater.active_transfer_release();
            let state = updater.status(
                installed,
                &auth,
                can_update(&user),
                check_updates && active_release.is_none(),
            )?;
            Ok((state, active_release))
        });

        let (state, active_release) = match state_check {
            Ok(pair) => pair,
            Err(AgentError::Authenticate) if request.query == "authenticate=1" => {
                return Err(AgentError::Authenticate);
            }
            Err(AgentError::Authenticate) => {
                view["phase"] = json!("authentication_required");
                return Ok(view);
            }
            Err(_) => {
                view["phase"] = json!("unavailable");
                return Ok(view);
            }
        };

        if let Some(ref os_version) = state.os_version {
            view["osVersion"] = json!(os_version);
        }
        view["channel"] = json!(state.channel.as_str());
        view["availableChannels"] = json!(state.available_channels);
        view["mining"] = json!(state.mining);
        if let Some(progress) = map_progress(&state.progress) {
            view["progress"] = progress;
        }
        view["nand"] = state.nand.clone();
        if let Some(last_checked_unix) = state.last_checked_unix {
            view["lastCheckedUnix"] = json!(last_checked_unix);
        }
        if let Some(interval) = state.auto_check_interval_secs {
            view["autoCheckIntervalSecs"] = json!(interval);
        }

        let offer_result = updater.verified_snapshot_offer(
            installed,
            &state,
            active_release.as_deref(),
            check_updates && active_release.is_none(),
        );
        match offer_result {
            Ok(Some(offer)) => {
                let native = offer.native;
                let release = native.release.clone();
                let template = offer.template;
                let is_newer = offer.newer_than_installed && state.is_newer(&native);
                let is_current = !is_newer && revision(&release) == Some(state.running_release);
                let pending = state.pending.as_deref() == Some(release.as_str());
                let staged = pending && state.verified;
                let update_available = state.update_available.unwrap_or_else(|| {
                    !staged
                        && revision(&release).is_some_and(|number| number > state.running_release)
                });
                let own_phase = updater.transfer_phase(&release);
                let native_phase = state.phase(&release);
                let agent_matches_newer = state.selects(&native);
                let agent_matches_reapply = state.selects_reapply(&native);

                let phase = if staged {
                    if state.mining {
                        "stop_mining"
                    } else {
                        "reboot_required"
                    }
                } else if own_phase == Some("downloading")
                    && matches!(native_phase, None | Some("failed"))
                {
                    "downloading"
                } else if let Some(active) = native_phase.or(own_phase) {
                    active
                } else if is_newer && agent_matches_newer {
                    "available"
                } else {
                    "current"
                };

                let busy = matches!(
                    phase,
                    "downloading" | "unpacking" | "verifying" | "installing" | "readback"
                );
                let version = state
                    .offer_version_for(&release)
                    .or_else(|| is_current.then(|| state.os_version.clone()).flatten());
                let size_bytes = offer.image_bytes;
                let can_reboot = state.can_write && staged && !state.mining;
                let latest_can_apply = state.can_write
                    && !busy
                    && !state.mining
                    && !staged
                    && ((is_newer && agent_matches_newer) || (is_current && agent_matches_reapply));

                view["phase"] = json!(phase);
                view["channelEmpty"] = json!(false);
                view["updateAvailable"] = json!(update_available);

                let mut latest_obj = json!({
                    "revision": template.revision,
                    "release": release,
                    "digest": template.digest,
                    "sha256": native.sha256,
                    "sizeBytes": size_bytes,
                    "channel": native.channel.as_str(),
                    "isCurrent": is_current,
                    "canApply": latest_can_apply,
                    "canReboot": can_reboot,
                });
                if let Some(ref v) = version {
                    latest_obj["version"] = json!(v);
                }
                view["latest"] = latest_obj;

                if is_newer && (agent_matches_newer || staged || active_release.is_some()) {
                    let mut update_obj = json!({
                        "revision": template.revision,
                        "digest": template.digest,
                        "release": release,
                        "sizeBytes": size_bytes,
                        "canApply": state.can_write && !busy && !state.mining && !staged,
                        "canReboot": can_reboot,
                    });
                    if let Some(ref v) = version {
                        update_obj["version"] = json!(v);
                    }
                    view["update"] = update_obj;
                }
            }
            Ok(None) => {
                view["phase"] = json!("current");
                view["channelEmpty"] = json!(true);
                view["latest"] = Value::Null;
                view["updateAvailable"] = json!(state.update_available.unwrap_or(false));
            }
            Err(_) => {
                if state.channel_empty {
                    view["phase"] = json!("current");
                    view["channelEmpty"] = json!(true);
                    view["latest"] = Value::Null;
                    view["updateAvailable"] = json!(state.update_available.unwrap_or(false));
                } else {
                    let staged = state.pending.is_some() && state.verified;
                    let fallback_available = !staged
                        && state
                            .offer_release
                            .as_deref()
                            .and_then(revision)
                            .is_some_and(|number| number > state.running_release);
                    view["phase"] = json!("unavailable");
                    view["updateAvailable"] =
                        json!(state.update_available.unwrap_or(fallback_available));
                }
            }
        }
        Ok(view)
    }
}

impl OperatorAuth {
    fn from_env() -> io::Result<Option<Self>> {
        const NAME: &str = "UNA_BOARD_SUPPORT_OPERATOR_NAME";
        const ADDR: &str = "UNA_BOARD_SUPPORT_OPERATOR_ADDR";
        let (username, address) = match (env::var_os(NAME), env::var_os(ADDR)) {
            (None, None) => return Ok(None),
            (Some(username), Some(address)) => (username, address),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "configure both the isolated operator name and native address",
                ));
            }
        };
        let username = username
            .into_string()
            .ok()
            .filter(|value| {
                (3..=32).contains(&value.len())
                    && !value.eq_ignore_ascii_case("admin")
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            })
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid operator name"))?;
        Ok(Some(Self {
            username,
            agent: BoardAgentClient::new(
                parse_loopback_origin(ADDR, &address)?,
                guest_host_from_env()?,
                Duration::from_secs(12),
            ),
        }))
    }

    fn check(&self, request: &Request) -> Result<(), AgentError> {
        if !matches!(request.method.as_str(), "GET" | "HEAD") || !request.query.is_empty() {
            return Err(AgentError::Forbidden);
        }
        let auth = authorization(request)?;
        let status = self
            .agent
            .get_json("/api/status", &auth)
            .map_err(|error| match error {
                AgentError::Authenticate | AgentError::Forbidden => error,
                _ => AgentError::Unavailable,
            })?;
        if status["identity"]["username"] != self.username || !can_update(&status) {
            return Err(AgentError::Forbidden);
        }
        Ok(())
    }
}

impl Updater {
    fn status(
        &self,
        installed: &Installed,
        auth: &HeaderValue,
        admin: bool,
        check_updates: bool,
    ) -> Result<NativeState, AgentError> {
        let boot = self.agent.get_json("/api/system/boot", auth)?;
        if boot["boot_id"] != installed.boot_id {
            return Err(AgentError::Unavailable);
        }
        let path = if check_updates {
            "/api/updates/channels/check"
        } else {
            "/api/updates/channels"
        };
        let channels = self.agent.get_json(path, auth)?;
        let running_release = boot["running_release"]
            .as_str()
            .and_then(|release| {
                if release == "0" {
                    Some(0)
                } else {
                    revision(release)
                }
            })
            .ok_or(AgentError::Unavailable)?;
        let os = &channels["os_update"];
        if !os.is_object()
            || !os["error"].is_null()
            || os["running"].as_u64() != Some(running_release)
        {
            return Err(AgentError::Unavailable);
        }
        let pending = os["pending"].as_str().map(str::to_owned);
        let progress = self.agent.get_json("/api/updates/os/progress", auth)?;
        let agent_channel = channels["channel"]
            .as_str()
            .or_else(|| os["channel"].as_str())
            .and_then(Channel::parse);
        if let Some(ch) = agent_channel {
            self.feed.set_channel(ch);
        }
        let channel = agent_channel.unwrap_or_else(|| self.feed.channel());
        let available_channels = channels["available_channels"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| {
                        v.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    })
                    .collect::<Vec<_>>()
            })
            .filter(|items| !items.is_empty())
            .unwrap_or_else(|| vec!["stable".into(), "rc".into()]);
        let os_version = os["os_version"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(read_os_version_fallback);
        let offer_version = channels["os_offer"]["version"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let offer_release = channels["os_offer"]["release"].as_str().map(str::to_owned);
        let channel_empty = channels["channel_empty"] == true;
        let nand = channels.get("nand").cloned().unwrap_or(Value::Null);
        let update_available = channels["update_available"].as_bool();
        let last_checked_unix = channels["last_checked_unix"].as_u64();
        let auto_check_interval_secs = channels["auto_check_interval_secs"].as_u64();
        Ok(NativeState {
            can_write: admin && channels["selection_writable"] == true,
            pending,
            verified: os["verified"] == true,
            mining: os["mining"] == true,
            progress,
            offer: serde_json::from_value(channels["os_offer"].clone()).ok(),
            offer_version,
            offer_release,
            os_version,
            channel,
            available_channels,
            channel_empty,
            nand,
            running_release,
            update_available,
            last_checked_unix,
            auto_check_interval_secs,
        })
    }

    fn active_transfer_release(&self) -> Option<String> {
        let transfer = self.transfer.lock().ok()?;
        transfer
            .as_ref()
            .filter(|job| job.active)
            .map(|job| job.release.clone())
    }

    fn verified_snapshot_offer(
        &self,
        installed: &Installed,
        state: &NativeState,
        active_release: Option<&str>,
        force_refresh: bool,
    ) -> Result<Option<feed::SnapshotOffer>, AgentError> {
        if let Some(release) = active_release {
            let staged = self
                .feed
                .staged_any(installed, release)
                .map_err(|_| AgentError::Unavailable)?;
            return Ok(staged.map(|offer| feed::SnapshotOffer {
                native: offer.candidate.native_release(),
                template: offer.candidate.template().clone(),
                image_bytes: offer.candidate.image_bytes(),
                newer_than_installed: offer.candidate.newer_than(installed),
            }));
        }
        if let Some(pending) = state.pending.as_deref().filter(|_| state.verified) {
            let staged = self
                .feed
                .staged_any(installed, pending)
                .map_err(|_| AgentError::Unavailable)?;
            if let Some(offer) = staged {
                return Ok(Some(feed::SnapshotOffer {
                    native: offer.candidate.native_release(),
                    template: offer.candidate.template().clone(),
                    image_bytes: offer.candidate.image_bytes(),
                    newer_than_installed: offer.candidate.newer_than(installed),
                }));
            }
        }
        self.feed
            .latest_verified_snapshot(
                installed,
                state.offer.as_ref(),
                state.channel_empty,
                force_refresh,
            )
            .map_err(|_| AgentError::Unavailable)
    }

    fn verified_offer(
        &self,
        installed: &Installed,
        state: &NativeState,
        active_release: Option<&str>,
    ) -> Result<Option<Offer>, AgentError> {
        if let Some(release) = active_release {
            let staged = self
                .feed
                .staged_any(installed, release)
                .map_err(|_| AgentError::Unavailable)?;
            return Ok(staged);
        }
        if let Some(pending) = state.pending.as_deref().filter(|_| state.verified) {
            let staged = self
                .feed
                .staged_any(installed, pending)
                .map_err(|_| AgentError::Unavailable)?;
            if staged.is_some() {
                return Ok(staged);
            }
        }
        self.feed
            .latest_verified(installed)
            .map_err(|_| AgentError::Unavailable)
    }

    fn switch_channel(&self, request: &Request) -> Result<(), AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let selection: ChannelSelection =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        let channel = Channel::parse(selection.channel.trim())
            .filter(|ch| matches!(ch, Channel::Stable | Channel::Rc))
            .ok_or(AgentError::Invalid)?;
        let auth = authorization(request)?;
        let transfer = self.transfer.try_lock().map_err(|_| AgentError::Conflict)?;
        if transfer.as_ref().is_some_and(|job| job.active) {
            return Err(AgentError::Conflict);
        }
        drop(transfer);
        let user = self.agent.get_json("/api/status", &auth)?;
        if !can_manage_channel(&user) {
            return Err(AgentError::Forbidden);
        }
        let csrf = user["request_token"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(AgentError::Forbidden)?;
        self.agent.post_json(
            "/api/updates/channel",
            &auth,
            csrf,
            &json!({ "channel": channel.as_str() }),
        )?;
        self.feed.set_channel(channel);
        Ok(())
    }

    fn cleanup_stock_config(&self, request: &Request) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !request.body.is_empty() && !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let auth = authorization(request)?;
        let transfer = self.transfer.try_lock().map_err(|_| AgentError::Conflict)?;
        if transfer.as_ref().is_some_and(|job| job.active) {
            return Err(AgentError::Conflict);
        }
        drop(transfer);
        let user = self.agent.get_json("/api/status", &auth)?;
        if !can_manage_channel(&user) {
            return Err(AgentError::Forbidden);
        }
        let csrf = user["request_token"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(AgentError::Forbidden)?;
        self.agent
            .post_json("/api/updates/nand/cleanup-stock", &auth, csrf, &json!({}))
    }

    fn mutate(
        self: &Arc<Self>,
        installed: &Installed,
        request: &Request,
    ) -> Result<Value, AgentError> {
        if !self.browser_origin.permits(request) {
            return Err(AgentError::Forbidden);
        }
        if !is_json_content_type(request) {
            return Err(AgentError::Invalid);
        }
        let selection: Selection =
            serde_json::from_slice(&request.body).map_err(|_| AgentError::Invalid)?;
        if selection.boot_id != installed.boot_id
            || selection.installed_digest != installed.template.digest
        {
            return Err(AgentError::Conflict);
        }
        let auth = authorization(request)?;
        let mut transfer = self.transfer.try_lock().map_err(|_| AgentError::Conflict)?;
        if transfer.as_ref().is_some_and(|job| job.active) {
            return Err(AgentError::Conflict);
        }
        let user = self.agent.get_json("/api/status", &auth)?;
        if !can_update(&user) {
            return Err(AgentError::Forbidden);
        }
        let csrf = user["request_token"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or(AgentError::Forbidden)?;
        let state = self.status(installed, &auth, true, false)?;
        let offer = self
            .verified_offer(installed, &state, None)?
            .ok_or(AgentError::Conflict)?;
        let release = offer.candidate.native_release();
        if !state.can_write
            || selection.target_digest != offer.candidate.template().digest
            || selection.release != release.release
        {
            return Err(AgentError::Conflict);
        }
        let ready = state.verified && state.pending.as_deref() == Some(release.release.as_str());
        if request.path == REBOOT {
            if !ready || state.mining {
                return Err(AgentError::Conflict);
            }
            self.feed
                .record_expected_boot(&installed.boot_id, &offer.candidate)
                .map_err(|_| AgentError::Unavailable)?;
            let reply = self.agent.post_json_with(
                &self.reboot,
                "/api/updates/os/reboot",
                &auth,
                csrf,
                &json!({"release":release.release}),
            )?;
            if reply["rebooting"] != release.release {
                return Err(AgentError::Unavailable);
            }
            return Ok(json!({"phase":"rebooting"}));
        }
        let allowed_apply = if selection.force_reapply {
            offer.candidate.at_least(installed) && state.selects_reapply(&release)
        } else {
            offer.candidate.newer_than(installed) && state.selects(&release)
        };
        if !allowed_apply
            || ready
            || state.mining
            || state
                .phase(&release.release)
                .is_some_and(|phase| phase != "failed")
        {
            return Err(AgentError::Conflict);
        }
        self.feed
            .store_staged(installed, &offer)
            .map_err(|_| AgentError::Unavailable)?;
        *transfer = Some(Transfer {
            release: release.release.clone(),
            active: true,
            failed: false,
        });
        drop(transfer);
        let updater = Arc::clone(self);
        let csrf = csrf.to_owned();
        let boot_id = installed.boot_id.clone();
        let spawn = thread::Builder::new()
            .name("board-support-update".into())
            .spawn(move || {
                let result = updater.agent.post_json_with(
                    &updater.install,
                    "/api/updates/os/apply",
                    &auth,
                    &csrf,
                    &json!(&release),
                );
                let verified = result.is_ok_and(|reply| {
                    reply["verified"] == true && reply["pending"] == release.release
                });
                let expected_boot_saved = verified
                    && updater
                        .feed
                        .record_expected_boot(&boot_id, &offer.candidate)
                        .is_ok();
                if let Ok(mut job) = updater.transfer.lock() {
                    if let Some(job) = job.as_mut() {
                        job.active = false;
                        job.failed = !expected_boot_saved;
                    }
                }
            });
        if spawn.is_err() {
            if let Ok(mut transfer) = self.transfer.lock() {
                *transfer = None;
            }
            return Err(AgentError::Unavailable);
        }
        Ok(json!({"phase":"downloading"}))
    }

    fn transfer_phase(&self, release: &str) -> Option<&'static str> {
        let transfer = self.transfer.lock().ok()?;
        let job = transfer.as_ref().filter(|job| job.release == release)?;
        if job.active {
            Some("downloading")
        } else if job.failed {
            Some("failed")
        } else {
            None
        }
    }
}

fn read_os_version_fallback() -> Option<String> {
    let file = File::open(OS_VERSION_PATH).ok()?;
    let bytes = read_bounded(file, 256).ok()?;
    let value = std::str::from_utf8(&bytes).ok()?.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn map_progress(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let phase = obj.get("phase").and_then(Value::as_str).unwrap_or("idle");
    let release = obj.get("release").and_then(Value::as_str);
    let downloaded_bytes = obj
        .get("downloaded_bytes")
        .or_else(|| obj.get("downloadedBytes"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total_bytes = obj
        .get("total_bytes")
        .or_else(|| obj.get("totalBytes"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let error = obj
        .get("error")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    Some(json!({
        "phase": phase,
        "release": release,
        "downloadedBytes": downloaded_bytes,
        "totalBytes": total_bytes,
        "error": error,
    }))
}

fn can_update(user: &Value) -> bool {
    user["identity"]["role"] == "admin"
        && user["initial_password"] == false
        && user["settings_writes"]["blocked"] == false
        && user["device"]["ui_runtime_mode"] == "installed"
}

fn can_manage_channel(user: &Value) -> bool {
    user["identity"]["role"] == "admin"
        && user["initial_password"] == false
        && user["device"]["ui_runtime_mode"] == "installed"
}

fn valid_component_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    let is_alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (3..=64).contains(&bytes.len())
        && is_alnum(bytes[0])
        && is_alnum(bytes[bytes.len() - 1])
        && bytes.iter().all(|&b| is_alnum(b) || b == b'-')
}

fn pinned_component() -> io::Result<Option<String>> {
    let Some(raw) = env::var_os("UNA_BOARD_SUPPORT_COMPONENT") else {
        return Ok(None);
    };
    let value = raw
        .into_string()
        .ok()
        .filter(|value| valid_component_id(value))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid UNA_BOARD_SUPPORT_COMPONENT",
            )
        })?;
    Ok(Some(value))
}

fn installed() -> io::Result<Installed> {
    let proof: BootProof = read_json(Path::new(BOOT_PROOF), 4096, None)?;
    let record: InstallationRecord = read_json(Path::new(INSTALLATION), 4096, None)?;
    let manifest = read_bounded(File::open(MANIFEST)?, 65536)?;
    let running = read_bounded(File::open(BOOT_ID)?, 128)?;
    verify_installation(record, &manifest, proof, &running)
}

fn verify_installation(
    record: InstallationRecord,
    manifest: &[u8],
    proof: BootProof,
    running: &[u8],
) -> io::Result<Installed> {
    let pinned = pinned_component()?;
    verify_installation_with(record, manifest, proof, running, pinned.as_deref())
}

fn verify_installation_with(
    record: InstallationRecord,
    manifest: &[u8],
    proof: BootProof,
    running: &[u8],
    pinned: Option<&str>,
) -> io::Result<Installed> {
    let boot_id = std::str::from_utf8(running)
        .map_err(io::Error::other)?
        .trim();
    if !uuid(boot_id)
        || proof.boot_id != boot_id
        || proof.template != record.template
        || !valid_component_id(&record.template.id)
        || pinned.is_some_and(|expected| record.template.id != expected)
        || revision(&record.template.revision).is_none()
    {
        return Err(io::Error::other(
            "board support is unconfirmed for the current boot",
        ));
    }
    resolve_installation_layout(&record, manifest).map_err(io::Error::other)?;
    let manifest: TemplateManifest = serde_json::from_slice(manifest)?;
    Ok(Installed {
        boot_id: proof.boot_id,
        template: record.template,
        target: manifest.compatibility,
    })
}

fn revision(value: &str) -> Option<u64> {
    value
        .parse::<u64>()
        .ok()
        .filter(|num| *num > 0 && num.to_string() == value)
}

fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_client::{parse_guest_host, DEFAULT_GUEST_HOST};
    use una_libs::contract::{template::manifest_digest, INSTALLATION_SCHEMA_VERSION};

    const TEST_COMPONENT: &str = "z15e-zynq7000";
    const INITIAL_BOOT: &str = "98aa5e1c-e6bd-4f39-859d-4d82c46b2aac";
    const NEXT_BOOT: &str = "ae3f6c88-9033-4360-91ee-e0bc612537a3";

    #[test]
    fn native_state_recognizes_unpacking_phase() {
        let state = NativeState {
            can_write: true,
            pending: None,
            verified: false,
            mining: false,
            progress: serde_json::json!({"release":"r1","phase":"unpacking"}),
            offer: None,
            offer_version: None,
            offer_release: None,
            os_version: None,
            channel: Channel::Rc,
            available_channels: vec!["stable".into(), "rc".into()],
            channel_empty: false,
            nand: Value::Null,
            running_release: 0,
            update_available: None,
            last_checked_unix: None,
            auto_check_interval_secs: None,
        };
        assert_eq!(state.phase("r1"), Some("unpacking"));
        assert_eq!(state.phase("r2"), None);
    }

    fn manifest_for(component: &str, revision: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "schemaVersion":1, "id":component, "revision":revision,
            "compatibility":{
                "deviceId":"bitmain-z15e", "boardId":"test-zynq",
                "boardRevision":"test", "linuxAbi":"test-armv7"
            },
            "kernel":{"path":"kernel.uimg","digest":format!("sha256:{}", "a".repeat(64))},
            "nand":{"capacityBytes":1024,"eraseBlockBytes":128,
                "partitions":[{"name":"system","offsetBytes":0,"sizeBytes":1024}]}
        }))
        .unwrap()
    }

    fn manifest(revision: &str) -> Vec<u8> {
        manifest_for(TEST_COMPONENT, revision)
    }

    fn installed_record_for(
        component: &str,
        revision: &str,
        manifest: &[u8],
    ) -> InstallationRecord {
        InstallationRecord {
            schema_version: INSTALLATION_SCHEMA_VERSION,
            template: TemplateRef {
                id: component.into(),
                revision: revision.into(),
                digest: manifest_digest(manifest),
            },
        }
    }

    fn installed_record(revision: &str, manifest: &[u8]) -> InstallationRecord {
        installed_record_for(TEST_COMPONENT, revision, manifest)
    }

    #[test]
    fn accepts_valid_non_z15e_component_when_unpinned() {
        let bytes = manifest_for("s19-zynq7000", "3");
        let record = installed_record_for("s19-zynq7000", "3", &bytes);
        let make_proof = || BootProof {
            boot_id: INITIAL_BOOT.into(),
            template: record.template.clone(),
        };

        let accepted = verify_installation_with(
            record.clone(),
            &bytes,
            make_proof(),
            INITIAL_BOOT.as_bytes(),
            None,
        )
        .unwrap();
        assert_eq!(accepted.template.id, "s19-zynq7000");
        assert_eq!(accepted.template.revision, "3");

        if env::var_os("UNA_BOARD_SUPPORT_COMPONENT").is_none() {
            let unpinned = verify_installation(
                record.clone(),
                &bytes,
                make_proof(),
                INITIAL_BOOT.as_bytes(),
            )
            .unwrap();
            assert_eq!(unpinned.template.id, "s19-zynq7000");
        }

        assert!(verify_installation_with(
            record.clone(),
            &bytes,
            make_proof(),
            INITIAL_BOOT.as_bytes(),
            Some("z15e-zynq7000"),
        )
        .is_err());
        let final_proof = make_proof();
        assert!(verify_installation_with(
            record,
            &bytes,
            final_proof,
            INITIAL_BOOT.as_bytes(),
            Some("s19-zynq7000"),
        )
        .is_ok());
    }

    #[test]
    fn rejects_invalid_component_ids_and_hostnames() {
        for invalid in [
            "",
            "ab",
            "S19-zynq7000",
            "../etc",
            "s19/zynq",
            "-leading",
            "trailing-",
            "has space",
            &"a".repeat(65),
        ] {
            assert!(!valid_component_id(invalid), "expected invalid: {invalid}");
            let bytes = manifest_for(invalid, "1");
            let record = installed_record_for(invalid, "1", &bytes);
            let proof = BootProof {
                boot_id: INITIAL_BOOT.into(),
                template: record.template.clone(),
            };
            assert!(
                verify_installation_with(record, &bytes, proof, INITIAL_BOOT.as_bytes(), None,)
                    .is_err()
            );
        }

        assert!(valid_component_id("s19-zynq7000"));
        assert!(valid_component_id(&"a".repeat(64)));

        assert_eq!(
            parse_guest_host(None, "UNA_BOARD_SUPPORT_GUEST_HOST").unwrap(),
            DEFAULT_GUEST_HOST
        );
        assert_eq!(
            parse_guest_host(Some("antminer-s19.local"), "UNA_BOARD_SUPPORT_GUEST_HOST").unwrap(),
            "antminer-s19.local"
        );
        for invalid_host in [
            "",
            " ",
            "bad host.local",
            "user@antminer.local",
            "antminer.local/path",
            "http://antminer.local",
            "antminer.local#frag",
            "antminer.local?query=1",
        ] {
            assert!(
                parse_guest_host(Some(invalid_host), "UNA_BOARD_SUPPORT_GUEST_HOST").is_err(),
                "expected invalid host: {invalid_host}"
            );
        }
    }

    #[test]
    fn a_staged_revision_requires_matching_bytes_and_a_proven_new_boot() {
        let original = manifest("1");
        let updated = manifest("2");
        let original_record = installed_record("1", &original);
        let updated_record = installed_record("2", &updated);
        let before = BootProof {
            boot_id: INITIAL_BOOT.into(),
            template: original_record.template.clone(),
        };
        let after = || BootProof {
            boot_id: NEXT_BOOT.into(),
            template: updated_record.template.clone(),
        };

        assert!(verify_installation(
            updated_record.clone(),
            &updated,
            before,
            INITIAL_BOOT.as_bytes()
        )
        .is_err());
        assert!(verify_installation(
            updated_record.clone(),
            &updated,
            after(),
            INITIAL_BOOT.as_bytes()
        )
        .is_err());
        assert!(verify_installation(
            updated_record.clone(),
            &original,
            after(),
            NEXT_BOOT.as_bytes()
        )
        .is_err());

        let final_proof = after();
        let accepted =
            verify_installation(updated_record, &updated, final_proof, NEXT_BOOT.as_bytes())
                .unwrap();
        assert_eq!(accepted.template.revision, "2");
        assert_eq!(accepted.boot_id, NEXT_BOOT);
    }

    #[test]
    fn native_offer_must_match_the_signed_metadata_and_advance_the_running_release() {
        let archive = "a".repeat(64);
        let candidate = Release {
            channel: Channel::Rc,
            release: "11".into(),
            sha256: archive.clone(),
        };
        let verified: Release = serde_json::from_value(json!({
            "channel":"rc","release":"11","sha256":archive,"version":"10.10-rc"
        }))
        .unwrap();
        let mut state = NativeState {
            can_write: true,
            pending: None,
            verified: false,
            mining: false,
            progress: Value::Null,
            offer: Some(verified),
            offer_version: Some("10.10-rc".into()),
            offer_release: Some("11".into()),
            os_version: None,
            channel: Channel::Rc,
            available_channels: vec!["stable".into(), "rc".into()],
            channel_empty: false,
            nand: Value::Null,
            running_release: 10,
            update_available: None,
            last_checked_unix: None,
            auto_check_interval_secs: None,
        };
        assert!(state.selects(&candidate));
        state.running_release = 11;
        assert!(!state.selects(&candidate));
        state.running_release = 10;
        state.offer.as_mut().unwrap().sha256 = "b".repeat(64);
        assert!(!state.selects(&candidate));
    }

    #[test]
    fn same_host_origin_accepts_matching_proxy_host_and_rejects_cross_site_or_missing() {
        use crate::http::read_request;
        use std::io::Write;
        use std::net::TcpListener;

        let parse_req = |raw: &str| {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let raw = raw.to_owned();
            let t = thread::spawn(move || {
                let mut s = TcpStream::connect(addr).unwrap();
                s.write_all(raw.as_bytes()).unwrap();
            });
            let (mut srv, _) = listener.accept().unwrap();
            let req = read_request(&mut srv).unwrap().unwrap();
            t.join().unwrap();
            req
        };

        let same_host = AllowedOrigin::parse("same-host", "UNA_BOARD_SUPPORT_ORIGIN").unwrap();
        assert!(matches!(same_host, AllowedOrigin::SameHost { .. }));

        let ok_http = parse_req(
            "POST /api/v1/board-support/apply HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nOrigin: http://192.168.1.55\r\nSec-Fetch-Site: same-origin\r\n\r\n",
        );
        assert!(same_host.permits(&ok_http));

        let ok_https = parse_req(
            "POST /api/v1/board-support/apply HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: Miner.Local:8443\r\nOrigin: https://miner.local:8443\r\nSec-Fetch-Site: none\r\n\r\n",
        );
        assert!(same_host.permits(&ok_https));

        let evil = parse_req(
            "POST /api/v1/board-support/apply HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nOrigin: https://evil.example\r\n\r\n",
        );
        assert!(!same_host.permits(&evil));

        let missing = parse_req(
            "POST /api/v1/board-support/apply HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\n\r\n",
        );
        assert!(!same_host.permits(&missing));

        let bad_fetch = parse_req(
            "POST /api/v1/board-support/apply HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nX-Una-Proxy-Host: 192.168.1.55\r\nOrigin: http://192.168.1.55\r\nSec-Fetch-Site: cross-site\r\n\r\n",
        );
        assert!(!same_host.permits(&bad_fetch));

        let exact =
            AllowedOrigin::parse("http://localhost:8080", "UNA_BOARD_SUPPORT_ORIGIN").unwrap();
        assert!(!exact.permits(&ok_http));
        let ok_exact = parse_req(
            "POST /api/v1/board-support/apply HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nOrigin: http://localhost:8080\r\n\r\n",
        );
        assert!(exact.permits(&ok_exact));
    }

    fn parse_test_request(raw: &str) -> Request {
        use crate::http::read_request;
        use std::io::Write;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let raw = raw.to_owned();
        let t = thread::spawn(move || {
            let mut s = TcpStream::connect(addr).unwrap();
            s.write_all(raw.as_bytes()).unwrap();
        });
        let (mut srv, _) = listener.accept().unwrap();
        let req = read_request(&mut srv).unwrap().unwrap();
        t.join().unwrap();
        req
    }

    fn signed_envelope(
        key: &ed25519_dalek::SigningKey,
        body: &Value,
    ) -> una_libs::contract::verify::SignedEnvelope {
        use ed25519_dalek::Signer;
        let signed = body.to_string();
        let mut signature = String::new();
        for byte in key.sign(signed.as_bytes()).to_bytes() {
            use std::fmt::Write;
            write!(signature, "{byte:02x}").unwrap();
        }
        una_libs::contract::verify::SignedEnvelope { signed, signature }
    }

    #[test]
    fn enriched_snapshot_channel_switch_and_force_reapply_nand_reboot_workflow() {
        use ed25519_dalek::SigningKey;
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        assert!(owns(CHANNEL));

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let key = SigningKey::from_bytes(&[77; 32]);
        let installed_manifest = manifest("11");
        let installed_rec = installed_record("11", &installed_manifest);
        let installed_info = verify_installation_with(
            installed_rec.clone(),
            &installed_manifest,
            BootProof {
                boot_id: INITIAL_BOOT.into(),
                template: installed_rec.template.clone(),
            },
            INITIAL_BOOT.as_bytes(),
            None,
        )
        .unwrap();

        let same_sha = "a".repeat(64);
        let same_img_sha = "b".repeat(64);
        let stable_manifest = manifest("12");
        let stable_digest = manifest_digest(&stable_manifest);
        let stable_sha = "c".repeat(64);
        let stable_img_sha = "d".repeat(64);

        let rc_candidate = json!({
            "schemaVersion": 1,
            "channel": "rc",
            "sequence": 11,
            "publishedUnix": now - 60,
            "expiresUnix": now + 3600,
            "target": {
                "deviceId": "bitmain-z15e",
                "boardId": "test-zynq",
                "boardRevision": "test",
                "linuxAbi": "test-armv7"
            },
            "release": "11",
            "sha256": same_sha,
            "template": {
                "id": TEST_COMPONENT,
                "revision": "11",
                "digest": installed_info.template.digest,
            },
            "imageBytes": 20_826_886_u64,
            "imageSha256": same_img_sha,
        });
        let stable_candidate = json!({
            "schemaVersion": 1,
            "channel": "stable",
            "sequence": 12,
            "publishedUnix": now - 60,
            "expiresUnix": now + 3600,
            "target": {
                "deviceId": "bitmain-z15e",
                "boardId": "test-zynq",
                "boardRevision": "test",
                "linuxAbi": "test-armv7"
            },
            "release": "12",
            "sha256": stable_sha,
            "template": {
                "id": TEST_COMPONENT,
                "revision": "12",
                "digest": stable_digest,
            },
            "imageBytes": 21_100_000_u64,
            "imageSha256": stable_img_sha,
        });

        let rc_payload = serde_json::to_vec(&signed_envelope(&key, &rc_candidate)).unwrap();
        let stable_payload = serde_json::to_vec(&signed_envelope(&key, &stable_candidate)).unwrap();

        // Mock feed server serving JSON fallback for rc and stable channels
        let feed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let feed_addr = feed_listener.local_addr().unwrap();
        let stop_feed = Arc::new(AtomicBool::new(false));
        let stop_feed_srv = Arc::clone(&stop_feed);
        feed_listener.set_nonblocking(true).unwrap();
        let feed_server = thread::spawn(move || {
            while !stop_feed_srv.load(Ordering::Relaxed) {
                match feed_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(&mut stream);
                        let mut req_line = String::new();
                        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                            continue;
                        }
                        let mut hdr = String::new();
                        loop {
                            hdr.clear();
                            if reader.read_line(&mut hdr).unwrap_or(0) == 0 || hdr == "\r\n" {
                                break;
                            }
                        }
                        let (status, body): (&str, &[u8]) = if req_line
                            .contains("/v1/board-support/z15e-zynq7000/rc.json")
                        {
                            ("200 OK", &rc_payload)
                        } else if req_line.contains("/v1/board-support/z15e-zynq7000/stable.json") {
                            ("200 OK", &stable_payload)
                        } else {
                            ("404 Not Found", b"not found")
                        };
                        let _ = write!(
                            stream,
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(body);
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        #[derive(Clone)]
        struct MockAgentState {
            channel: String,
            mining: bool,
            pending: Option<String>,
            verified: bool,
            role: String,
            reboot_called: bool,
            channel_posts: Vec<String>,
        }

        let agent_state = Arc::new(Mutex::new(MockAgentState {
            channel: "rc".into(),
            mining: true,
            pending: None,
            verified: false,
            role: "admin".into(),
            reboot_called: false,
            channel_posts: Vec::new(),
        }));
        let agent_state_srv = Arc::clone(&agent_state);
        let same_sha_srv = same_sha.clone();
        let stable_sha_srv = stable_sha.clone();

        let agent_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let agent_addr = agent_listener.local_addr().unwrap();
        let stop_agent = Arc::new(AtomicBool::new(false));
        let stop_agent_srv = Arc::clone(&stop_agent);
        agent_listener.set_nonblocking(true).unwrap();
        let agent_server = thread::spawn(move || {
            while !stop_agent_srv.load(Ordering::Relaxed) {
                match agent_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(&mut stream);
                        let mut req_line = String::new();
                        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                            continue;
                        }
                        let mut content_len = 0usize;
                        let mut auth_hdr = String::new();
                        let mut csrf_hdr = String::new();
                        let mut hdr = String::new();
                        loop {
                            hdr.clear();
                            if reader.read_line(&mut hdr).unwrap_or(0) == 0 || hdr == "\r\n" {
                                break;
                            }
                            let lower = hdr.to_ascii_lowercase();
                            if let Some(val) = lower.strip_prefix("content-length:") {
                                content_len = val.trim().parse().unwrap_or(0);
                            } else if lower.starts_with("authorization:") {
                                auth_hdr = hdr.split_once(':').unwrap().1.trim().to_owned();
                            } else if lower.starts_with("x-una-request-token:") {
                                csrf_hdr = hdr.split_once(':').unwrap().1.trim().to_owned();
                            }
                        }
                        let mut body_buf = vec![0u8; content_len];
                        if content_len > 0 {
                            let _ = reader.read_exact(&mut body_buf);
                        }
                        let parts: Vec<&str> = req_line.split_whitespace().collect();
                        let method = parts.first().copied().unwrap_or("");
                        let path = parts.get(1).copied().unwrap_or("");

                        let (status, payload) = if auth_hdr != "Basic YWRtaW46c2VjcmV0" {
                            ("401 Unauthorized", json!({"error": "unauthorized"}))
                        } else {
                            let mut st = agent_state_srv.lock().unwrap();
                            match (method, path) {
                                ("GET", "/api/status") => (
                                    "200 OK",
                                    json!({
                                        "identity": {"username": "admin", "role": st.role},
                                        "initial_password": false,
                                        "settings_writes": {"blocked": false},
                                        "device": {"ui_runtime_mode": "installed"},
                                        "request_token": "csrf-tok-123"
                                    }),
                                ),
                                ("GET", "/api/system/boot") => (
                                    "200 OK",
                                    json!({
                                        "boot_id": INITIAL_BOOT,
                                        "running_release": "11"
                                    }),
                                ),
                                (
                                    "GET",
                                    "/api/updates/channels" | "/api/updates/channels/check",
                                ) => {
                                    let offer = if st.channel == "stable" {
                                        json!({
                                            "channel": "stable",
                                            "release": "12",
                                            "sha256": stable_sha_srv,
                                            "version": "2.0.0"
                                        })
                                    } else {
                                        json!({
                                            "channel": "rc",
                                            "release": "11",
                                            "sha256": same_sha_srv,
                                            "version": "2.0.0-rc.11"
                                        })
                                    };
                                    (
                                        "200 OK",
                                        json!({
                                            "selection_writable": true,
                                            "channel": st.channel,
                                            "available_channels": ["stable", "rc"],
                                            "os_update": {
                                                "running": 11,
                                                "os_version": "2.0.0-rc.11",
                                                "channel": st.channel,
                                                "pending": st.pending,
                                                "verified": st.verified,
                                                "mining": st.mining,
                                                "error": null
                                            },
                                            "os_offer": offer,
                                            "nand": {
                                                "target_device": "/dev/mtd1",
                                                "partitions": [
                                                    {
                                                        "device": "/dev/mtd0",
                                                        "name": "boot",
                                                        "size_bytes": 16_777_216_u64,
                                                        "erasesize_bytes": 131_072_u64,
                                                        "is_ota_target": false
                                                    },
                                                    {
                                                        "device": "/dev/mtd1",
                                                        "name": "ramdisk",
                                                        "size_bytes": 33_554_432_u64,
                                                        "erasesize_bytes": 131_072_u64,
                                                        "is_ota_target": true
                                                    }
                                                ],
                                                "staged_release": st.pending,
                                                "staged_sha256": if st.verified { Some(&same_sha_srv) } else { None },
                                                "staged_size_bytes": if st.verified { Some(20_826_886_u64) } else { None },
                                                "staged_verified": st.verified
                                            }
                                        }),
                                    )
                                }
                                ("GET", "/api/updates/os/progress") => (
                                    "200 OK",
                                    json!({
                                        "phase": if st.verified { "verified" } else { "idle" },
                                        "release": st.pending,
                                        "downloaded_bytes": if st.verified { 20_826_886_u64 } else { 0_u64 },
                                        "total_bytes": 20_826_886_u64,
                                        "error": null
                                    }),
                                ),
                                ("POST", "/api/updates/channel") => {
                                    assert_eq!(csrf_hdr, "csrf-tok-123");
                                    let body: Value = serde_json::from_slice(&body_buf).unwrap();
                                    let ch = body["channel"].as_str().unwrap().to_owned();
                                    st.channel_posts.push(ch.clone());
                                    st.channel = ch;
                                    ("200 OK", json!({"channel": st.channel}))
                                }
                                ("POST", "/api/updates/os/apply") => {
                                    assert_eq!(csrf_hdr, "csrf-tok-123");
                                    let body: Value = serde_json::from_slice(&body_buf).unwrap();
                                    let rel = body["release"].as_str().unwrap().to_owned();
                                    st.pending = Some(rel.clone());
                                    st.verified = true;
                                    ("200 OK", json!({"verified": true, "pending": rel}))
                                }
                                ("POST", "/api/updates/os/reboot") => {
                                    assert_eq!(csrf_hdr, "csrf-tok-123");
                                    let body: Value = serde_json::from_slice(&body_buf).unwrap();
                                    let rel = body["release"].as_str().unwrap().to_owned();
                                    st.reboot_called = true;
                                    ("200 OK", json!({"rebooting": rel}))
                                }
                                _ => ("404 Not Found", json!({"error": "not_found"})),
                            }
                        };
                        let body_bytes = serde_json::to_vec(&payload).unwrap();
                        let _ = write!(
                            stream,
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body_bytes.len()
                        );
                        let _ = stream.write_all(&body_bytes);
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let temp_dir = tempfile::tempdir().unwrap();
        let feed = Feed::new(
            &format!("http://{feed_addr}"),
            Channel::Rc,
            key.verifying_key(),
            temp_dir.path().to_path_buf(),
            None,
        )
        .unwrap();
        let updater = Arc::new(Updater {
            browser_origin: AllowedOrigin::parse(
                "http://localhost:8080",
                "UNA_BOARD_SUPPORT_ORIGIN",
            )
            .unwrap(),
            agent: BoardAgentClient::new(
                format!("http://{agent_addr}"),
                DEFAULT_GUEST_HOST.into(),
                Duration::from_secs(5),
            ),
            reboot: new_agent(Duration::from_secs(5)),
            install: new_agent(Duration::from_secs(5)),
            feed,
            transfer: Mutex::new(None),
        });
        let bs = BoardSupport {
            updater: Some(Arc::clone(&updater)),
            operator: None,
        };

        // 1. Enriched GET snapshot while on current RC release 11 and mining=true
        let get_req = parse_test_request(
            "GET /api/v1/catalog/board-support HTTP/1.1\r\nHost: localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\n\r\n",
        );
        let snap = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap["phase"], "current");
        assert_eq!(snap["osVersion"], "2.0.0-rc.11");
        assert_eq!(snap["channel"], "rc");
        assert_eq!(snap["availableChannels"], json!(["stable", "rc"]));
        assert_eq!(snap["feedHost"], "127.0.0.1");
        assert_eq!(snap["mining"], true);
        assert_eq!(snap["progress"]["phase"], "idle");
        assert_eq!(snap["progress"]["totalBytes"], 20_826_886);
        assert_eq!(snap["nand"]["target_device"], "/dev/mtd1");
        assert_eq!(snap["nand"]["partitions"].as_array().unwrap().len(), 2);
        assert!(snap.get("update").is_none());
        assert_eq!(snap["latest"]["revision"], "11");
        assert_eq!(snap["latest"]["release"], "11");
        assert_eq!(snap["latest"]["version"], "2.0.0-rc.11");
        assert_eq!(snap["latest"]["sizeBytes"], 20_826_886);
        assert_eq!(snap["latest"]["channel"], "rc");
        assert_eq!(snap["latest"]["isCurrent"], true);
        assert_eq!(snap["latest"]["canApply"], false); // mining is true
        assert_eq!(snap["latest"]["canReboot"], false);

        // 2. Stop mining -> latest.canApply becomes true even though isCurrent is true
        agent_state.lock().unwrap().mining = false;
        let snap_idle = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap_idle["mining"], false);
        assert_eq!(snap_idle["latest"]["canApply"], true);

        // 3. Apply same release WITHOUT forceReapply is rejected (Conflict)
        let apply_body_no_force = json!({
            "bootId": INITIAL_BOOT,
            "installedDigest": installed_info.template.digest,
            "release": "11",
            "targetDigest": installed_info.template.digest,
        })
        .to_string();
        let apply_req_no_force = parse_test_request(&format!(
            "POST /api/v1/catalog/board-support/apply HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            apply_body_no_force.len(),
            apply_body_no_force
        ));
        assert!(matches!(
            updater.mutate(&installed_info, &apply_req_no_force),
            Err(AgentError::Conflict)
        ));

        // 4. Apply same release WITH forceReapply: true succeeds and transitions to reboot_required
        let apply_body_force = json!({
            "bootId": INITIAL_BOOT,
            "installedDigest": installed_info.template.digest,
            "release": "11",
            "targetDigest": installed_info.template.digest,
            "forceReapply": true,
        })
        .to_string();
        let apply_req_force = parse_test_request(&format!(
            "POST /api/v1/catalog/board-support/apply HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            apply_body_force.len(),
            apply_body_force
        ));
        let accepted = updater.mutate(&installed_info, &apply_req_force).unwrap();
        assert_eq!(accepted["phase"], "downloading");

        // Wait for background transfer thread to complete against mock agent
        for _ in 0..100 {
            if updater.active_transfer_release().is_none() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(updater.active_transfer_release().is_none());

        // Snapshot now shows reboot_required + latest.canReboot = true even for same release
        let snap_ready = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap_ready["phase"], "reboot_required");
        assert_eq!(snap_ready["latest"]["isCurrent"], true);
        assert_eq!(snap_ready["latest"]["canReboot"], true);
        assert_eq!(snap_ready["latest"]["canApply"], false);
        assert_eq!(snap_ready["nand"]["staged_verified"], true);

        // Reboot after verified NAND re-apply succeeds
        let reboot_body = json!({
            "bootId": INITIAL_BOOT,
            "installedDigest": installed_info.template.digest,
            "release": "11",
            "targetDigest": installed_info.template.digest,
        })
        .to_string();
        let reboot_req = parse_test_request(&format!(
            "POST /api/v1/catalog/board-support/reboot HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            reboot_body.len(),
            reboot_body
        ));
        let reboot_resp = updater.mutate(&installed_info, &reboot_req).unwrap();
        assert_eq!(reboot_resp["phase"], "rebooting");
        assert!(agent_state.lock().unwrap().reboot_called);

        // Clear staged pending state before testing channel switch
        {
            let mut st = agent_state.lock().unwrap();
            st.pending = None;
            st.verified = false;
        }

        // 5. Channel switch security checks (bad origin, bad content-type, invalid channel, non-admin)
        let bad_origin_req = parse_test_request(
            "POST /api/v1/catalog/board-support/channel HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: https://evil.example\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{\"channel\":\"stable\"}",
        );
        assert!(matches!(
            updater.switch_channel(&bad_origin_req),
            Err(AgentError::Forbidden)
        ));

        let bad_channel_req = parse_test_request(
            "POST /api/v1/catalog/board-support/channel HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: 21\r\n\r\n{\"channel\":\"nightly\"}",
        );
        assert!(matches!(
            updater.switch_channel(&bad_channel_req),
            Err(AgentError::Invalid)
        ));

        agent_state.lock().unwrap().role = "operator".into();
        let non_admin_req = parse_test_request(
            "POST /api/v1/catalog/board-support/channel HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{\"channel\":\"stable\"}",
        );
        assert!(matches!(
            updater.switch_channel(&non_admin_req),
            Err(AgentError::Forbidden)
        ));
        agent_state.lock().unwrap().role = "admin".into();

        // 6. Valid channel switch to "stable" updates Feed + agent and exposes newer release 12
        let switch_req = parse_test_request(
            "POST /api/v1/catalog/board-support/channel HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{\"channel\":\"stable\"}",
        );
        updater.switch_channel(&switch_req).unwrap();
        assert_eq!(updater.feed.channel(), Channel::Stable);
        assert_eq!(
            agent_state.lock().unwrap().channel_posts,
            vec!["stable".to_owned()]
        );

        let snap_stable = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap_stable["channel"], "stable");
        assert_eq!(snap_stable["phase"], "available");
        assert_eq!(snap_stable["update"]["revision"], "12");
        assert_eq!(snap_stable["update"]["version"], "2.0.0");
        assert_eq!(snap_stable["update"]["sizeBytes"], 21_100_000);
        assert_eq!(snap_stable["update"]["canApply"], true);
        assert_eq!(snap_stable["latest"]["isCurrent"], false);
        assert_eq!(snap_stable["latest"]["version"], "2.0.0");

        // While mining is true, newer update keeps update present with canApply=false
        agent_state.lock().unwrap().mining = true;
        let snap_stable_mining = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap_stable_mining["update"]["revision"], "12");
        assert_eq!(snap_stable_mining["update"]["canApply"], false);
        assert_eq!(snap_stable_mining["latest"]["canApply"], false);

        stop_feed.store(true, Ordering::Relaxed);
        stop_agent.store(true, Ordering::Relaxed);
        feed_server.join().unwrap();
        agent_server.join().unwrap();
    }

    #[test]
    fn switch_channel_allowed_while_mining_blocked_but_enforces_admin_and_initial_password() {
        use ed25519_dalek::SigningKey;
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, Ordering};

        #[derive(Clone)]
        struct AgentState {
            channel: String,
            role: String,
            initial_password: bool,
            settings_writes_blocked: bool,
            mining: bool,
            channel_posts: Vec<String>,
        }

        let state = Arc::new(Mutex::new(AgentState {
            channel: "rc".into(),
            role: "admin".into(),
            initial_password: false,
            settings_writes_blocked: true,
            mining: true,
            channel_posts: Vec::new(),
        }));
        let state_srv = Arc::clone(&state);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::clone(&stop);
        listener.set_nonblocking(true).unwrap();

        let server = thread::spawn(move || {
            while !stop_srv.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(&mut stream);
                        let mut req_line = String::new();
                        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                            continue;
                        }
                        let mut content_len = 0usize;
                        let mut csrf_hdr = String::new();
                        let mut hdr = String::new();
                        loop {
                            hdr.clear();
                            if reader.read_line(&mut hdr).unwrap_or(0) == 0 || hdr == "\r\n" {
                                break;
                            }
                            let lower = hdr.to_ascii_lowercase();
                            if let Some(val) = lower.strip_prefix("content-length:") {
                                content_len = val.trim().parse().unwrap_or(0);
                            } else if lower.starts_with("x-una-request-token:") {
                                csrf_hdr = hdr.split_once(':').unwrap().1.trim().to_owned();
                            }
                        }
                        let mut body_buf = vec![0u8; content_len];
                        if content_len > 0 {
                            let _ = reader.read_exact(&mut body_buf);
                        }
                        let parts: Vec<&str> = req_line.split_whitespace().collect();
                        let method = parts.first().copied().unwrap_or("");
                        let path = parts.get(1).copied().unwrap_or("");
                        let mut st = state_srv.lock().unwrap();
                        let (status, payload) = match (method, path) {
                            ("GET", "/api/status") => (
                                "200 OK",
                                json!({
                                    "identity": {"username": "admin", "role": st.role},
                                    "initial_password": st.initial_password,
                                    "settings_writes": {"blocked": st.settings_writes_blocked},
                                    "device": {"ui_runtime_mode": "installed"},
                                    "request_token": "csrf-tok-mining"
                                }),
                            ),
                            ("POST", "/api/updates/channel") => {
                                assert_eq!(csrf_hdr, "csrf-tok-mining");
                                assert!(st.mining);
                                let body: Value = serde_json::from_slice(&body_buf).unwrap();
                                let ch = body["channel"].as_str().unwrap().to_owned();
                                st.channel_posts.push(ch.clone());
                                st.channel = ch;
                                ("200 OK", json!({"channel": st.channel}))
                            }
                            _ => ("404 Not Found", json!({"error": "not_found"})),
                        };
                        let body_bytes = serde_json::to_vec(&payload).unwrap();
                        let _ = write!(
                            stream,
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body_bytes.len()
                        );
                        let _ = stream.write_all(&body_bytes);
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let key = SigningKey::from_bytes(&[88; 32]);
        let temp_dir = tempfile::tempdir().unwrap();
        let feed = Feed::new(
            "http://127.0.0.1:9",
            Channel::Rc,
            key.verifying_key(),
            temp_dir.path().to_path_buf(),
            None,
        )
        .unwrap();
        let updater = Updater {
            browser_origin: AllowedOrigin::parse(
                "http://localhost:8080",
                "UNA_BOARD_SUPPORT_ORIGIN",
            )
            .unwrap(),
            agent: BoardAgentClient::new(
                format!("http://{addr}"),
                DEFAULT_GUEST_HOST.into(),
                Duration::from_secs(5),
            ),
            reboot: new_agent(Duration::from_secs(5)),
            install: new_agent(Duration::from_secs(5)),
            feed,
            transfer: Mutex::new(None),
        };

        let make_channel_req = |channel: &str| {
            let body = json!({ "channel": channel }).to_string();
            parse_test_request(&format!(
                "POST {CHANNEL} HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ))
        };

        // Allowed while mining and settings_writes.blocked == true for admin with rotated password
        assert!(updater.switch_channel(&make_channel_req("stable")).is_ok());
        assert_eq!(updater.feed.channel(), Channel::Stable);
        assert_eq!(
            state.lock().unwrap().channel_posts,
            vec!["stable".to_owned()]
        );

        // Forbidden (403) when role != admin
        state.lock().unwrap().role = "operator".into();
        let err = updater.switch_channel(&make_channel_req("rc")).unwrap_err();
        assert!(matches!(err, AgentError::Forbidden));
        assert_eq!(updater.feed.channel(), Channel::Stable);

        // Forbidden (403) when initial_password == true
        {
            let mut st = state.lock().unwrap();
            st.role = "admin".into();
            st.initial_password = true;
        }
        let err = updater.switch_channel(&make_channel_req("rc")).unwrap_err();
        assert!(matches!(err, AgentError::Forbidden));
        assert_eq!(updater.feed.channel(), Channel::Stable);

        // Confirm write_error maps AgentError::Forbidden to HTTP 403
        let resp_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let resp_addr = resp_listener.local_addr().unwrap();
        let resp_thread = thread::spawn(move || {
            let mut client = TcpStream::connect(resp_addr).unwrap();
            let mut out = String::new();
            client.read_to_string(&mut out).unwrap();
            out
        });
        let (mut srv_stream, _) = resp_listener.accept().unwrap();
        write_error(err, &mut srv_stream, false).unwrap();
        drop(srv_stream);
        let http_resp = resp_thread.join().unwrap();
        assert!(http_resp.starts_with("HTTP/1.1 403 "));

        // Verify NAND apply remains strictly blocked while settings_writes.blocked == true
        {
            let mut st = state.lock().unwrap();
            st.initial_password = false;
            st.settings_writes_blocked = true;
        }
        let installed_manifest = manifest("11");
        let installed_rec = installed_record("11", &installed_manifest);
        let installed_info = verify_installation_with(
            installed_rec.clone(),
            &installed_manifest,
            BootProof {
                boot_id: INITIAL_BOOT.into(),
                template: installed_rec.template.clone(),
            },
            INITIAL_BOOT.as_bytes(),
            None,
        )
        .unwrap();
        let apply_body = json!({
            "bootId": INITIAL_BOOT,
            "installedDigest": installed_info.template.digest,
            "release": "12",
            "targetDigest": installed_info.template.digest,
        })
        .to_string();
        let apply_req = parse_test_request(&format!(
            "POST {APPLY} HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{apply_body}",
            apply_body.len()
        ));
        assert!(matches!(
            Arc::new(updater).mutate(&installed_info, &apply_req),
            Err(AgentError::Forbidden)
        ));

        stop.store(true, Ordering::Relaxed);
        server.join().unwrap();
    }

    #[test]
    fn empty_channel_returns_current_with_channel_empty_and_null_latest() {
        use ed25519_dalek::SigningKey;
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, Ordering};

        let feed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let feed_addr = feed_listener.local_addr().unwrap();
        let stop_feed = Arc::new(AtomicBool::new(false));
        let stop_feed_srv = Arc::clone(&stop_feed);
        feed_listener.set_nonblocking(true).unwrap();

        let feed_server = thread::spawn(move || {
            while !stop_feed_srv.load(Ordering::Relaxed) {
                match feed_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(&mut stream);
                        let mut req_line = String::new();
                        let _ = reader.read_line(&mut req_line);
                        let mut hdr = String::new();
                        while reader.read_line(&mut hdr).unwrap_or(0) > 0 && hdr != "\r\n" {
                            hdr.clear();
                        }
                        let _ = write!(
                            stream,
                            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let agent_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let agent_addr = agent_listener.local_addr().unwrap();
        let stop_agent = Arc::new(AtomicBool::new(false));
        let stop_agent_srv = Arc::clone(&stop_agent);
        agent_listener.set_nonblocking(true).unwrap();

        let agent_server = thread::spawn(move || {
            while !stop_agent_srv.load(Ordering::Relaxed) {
                match agent_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(&mut stream);
                        let mut req_line = String::new();
                        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                            continue;
                        }
                        let mut hdr = String::new();
                        while reader.read_line(&mut hdr).unwrap_or(0) > 0 && hdr != "\r\n" {
                            hdr.clear();
                        }
                        let path = req_line.split_whitespace().nth(1).unwrap_or("");
                        let payload = match path {
                            "/api/status" => json!({
                                "identity": {"username": "admin", "role": "admin"},
                                "initial_password": false,
                                "settings_writes": {"blocked": false},
                                "device": {"ui_runtime_mode": "installed"},
                                "request_token": "csrf-empty-ch"
                            }),
                            "/api/system/boot" => json!({
                                "boot_id": INITIAL_BOOT,
                                "running_release": "12"
                            }),
                            "/api/updates/channels/check" | "/api/updates/channels" => json!({
                                "channel": "stable",
                                "available_channels": ["stable", "rc"],
                                "channel_empty": true,
                                "selection_writable": true,
                                "os_offer": null,
                                "os_update": {
                                    "running": 12,
                                    "pending": null,
                                    "verified": false,
                                    "mining": false,
                                    "os_version": "2.0.0-rc.12",
                                    "error": null
                                }
                            }),
                            "/api/updates/os/progress" => json!({
                                "phase": "idle"
                            }),
                            _ => json!({"error": "not_found"}),
                        };
                        let body = serde_json::to_vec(&payload).unwrap();
                        let _ = write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(&body);
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let key = SigningKey::from_bytes(&[99; 32]);
        let temp_dir = tempfile::tempdir().unwrap();
        let feed = Feed::new(
            &format!("http://{feed_addr}"),
            Channel::Stable,
            key.verifying_key(),
            temp_dir.path().to_path_buf(),
            None,
        )
        .unwrap();
        let updater = Arc::new(Updater {
            browser_origin: AllowedOrigin::parse(
                "http://localhost:8080",
                "UNA_BOARD_SUPPORT_ORIGIN",
            )
            .unwrap(),
            agent: BoardAgentClient::new(
                format!("http://{agent_addr}"),
                DEFAULT_GUEST_HOST.into(),
                Duration::from_secs(5),
            ),
            reboot: new_agent(Duration::from_secs(5)),
            install: new_agent(Duration::from_secs(5)),
            feed,
            transfer: Mutex::new(None),
        });
        let bs = BoardSupport {
            updater: Some(updater),
            operator: None,
        };
        let installed_manifest = manifest("12");
        let installed_rec = installed_record("12", &installed_manifest);
        let installed_info = verify_installation_with(
            installed_rec.clone(),
            &installed_manifest,
            BootProof {
                boot_id: INITIAL_BOOT.into(),
                template: installed_rec.template.clone(),
            },
            INITIAL_BOOT.as_bytes(),
            None,
        )
        .unwrap();
        let get_req = parse_test_request(&format!(
            "GET {STATUS} HTTP/1.1\r\nHost: localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\n\r\n"
        ));
        let snap = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap["channel"], "stable");
        assert_eq!(snap["phase"], "current");
        assert_eq!(snap["channelEmpty"], true);
        assert!(snap["latest"].is_null());
        assert_eq!(snap["osVersion"], "2.0.0-rc.12");

        stop_feed.store(true, Ordering::Relaxed);
        stop_agent.store(true, Ordering::Relaxed);
        feed_server.join().unwrap();
        agent_server.join().unwrap();
    }

    #[test]
    fn cleanup_stock_config_enforces_auth_origin_admin_csrf_and_forwards_nand_metadata() {
        use crate::http::read_request;
        use ed25519_dalek::SigningKey;
        use std::io::Write;
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, Ordering};
        use tempfile::tempdir;

        let dir = tempdir().unwrap();
        let feed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let feed_addr = feed_listener.local_addr().unwrap();
        let stop_feed = Arc::new(AtomicBool::new(false));
        let stop_feed_srv = Arc::clone(&stop_feed);
        feed_listener.set_nonblocking(true).unwrap();
        let feed_server = thread::spawn(move || {
            while !stop_feed_srv.load(Ordering::Relaxed) {
                match feed_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = read_request(&mut stream);
                        let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes());
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        let agent_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let agent_addr = agent_listener.local_addr().unwrap();
        let stop_agent = Arc::new(AtomicBool::new(false));
        let stop_agent_srv = Arc::clone(&stop_agent);
        agent_listener.set_nonblocking(true).unwrap();
        let agent_server = thread::spawn(move || {
            while !stop_agent_srv.load(Ordering::Relaxed) {
                match agent_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let Ok(Some(req)) = read_request(&mut stream) else {
                            continue;
                        };
                        let is_admin =
                            req.header("authorization") == Some("Basic YWRtaW46c2VjcmV0");
                        let (status, body) = match (req.method.as_str(), req.path.as_str()) {
                            ("GET", "/api/status") => (
                                200,
                                json!({
                                    "identity": { "role": if is_admin { "admin" } else { "viewer" } },
                                    "initial_password": false,
                                    "settings_writes": { "blocked": false },
                                    "device": { "ui_runtime_mode": "installed" },
                                    "request_token": "tok-cleanup-123"
                                })
                                .to_string(),
                            ),
                            ("GET", "/api/system/boot") => (
                                200,
                                json!({
                                    "boot_id": INITIAL_BOOT,
                                    "running_release": "14"
                                })
                                .to_string(),
                            ),
                            ("GET", "/api/updates/os/progress") => {
                                (200, json!({ "phase": "idle" }).to_string())
                            }
                            ("GET", "/api/updates/channels" | "/api/updates/channels/check") => (
                                200,
                                json!({
                                    "channel": "rc",
                                    "available_channels": ["stable", "rc"],
                                    "channel_empty": true,
                                    "selection_writable": true,
                                    "os_offer": null,
                                    "os_update": {
                                        "running": 14,
                                        "pending": null,
                                        "verified": false,
                                        "mining": false,
                                        "os_version": "0.1.0-rc.14",
                                        "error": null
                                    },
                                    "nand": {
                                        "target_device": "/dev/mtd1",
                                        "boot_source": "nand",
                                        "nand_flashed": true,
                                        "partitions": [],
                                        "config_storage": {
                                            "mount_path": "/config",
                                            "device": "/dev/mtd2",
                                            "total_bytes": 8_388_608_u64,
                                            "used_bytes": 5_452_595_u64,
                                            "free_bytes": 2_936_013_u64,
                                            "una_bytes": 7_680_u64,
                                            "legacy_bytes": 2_202_009_u64,
                                            "legacy_files": [
                                                { "name": "bmminer.conf", "size_bytes": 4096 }
                                            ],
                                            "files": [
                                                { "name": "operating.json", "size_bytes": 2048 }
                                            ]
                                        }
                                    }
                                })
                                .to_string(),
                            ),
                            ("POST", "/api/updates/nand/cleanup-stock") => {
                                if req.header("x-z15e-token") != Some("tok-cleanup-123") {
                                    (403, json!({ "error": "missing_csrf" }).to_string())
                                } else {
                                    (
                                        200,
                                        json!({
                                            "removed_files": ["bmminer.conf"],
                                            "freed_bytes": 2_202_009_u64
                                        })
                                        .to_string(),
                                    )
                                }
                            }
                            _ => (404, json!({ "error": "not_found" }).to_string()),
                        };
                        let status_line = match status {
                            200 => "200 OK",
                            403 => "403 Forbidden",
                            _ => "404 Not Found",
                        };
                        let resp = format!(
                            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        let signing = SigningKey::from_bytes(&[7; 32]);
        let feed = Feed::new(
            &format!("http://{feed_addr}"),
            Channel::Rc,
            signing.verifying_key(),
            dir.path().to_path_buf(),
            None,
        )
        .unwrap();
        let updater = Arc::new(Updater {
            browser_origin: AllowedOrigin::parse(
                "http://localhost:8080",
                "UNA_BOARD_SUPPORT_ORIGIN",
            )
            .unwrap(),
            agent: BoardAgentClient::new(
                format!("http://{agent_addr}"),
                DEFAULT_GUEST_HOST.into(),
                Duration::from_secs(5),
            ),
            reboot: new_agent(Duration::from_secs(5)),
            install: new_agent(Duration::from_secs(5)),
            feed,
            transfer: Mutex::new(None),
        });
        let bs = BoardSupport {
            updater: Some(Arc::clone(&updater)),
            operator: None,
        };
        let installed_manifest = manifest("14");
        let installed_rec = installed_record("14", &installed_manifest);
        let installed_info = verify_installation_with(
            installed_rec.clone(),
            &installed_manifest,
            BootProof {
                boot_id: INITIAL_BOOT.into(),
                template: installed_rec.template.clone(),
            },
            INITIAL_BOOT.as_bytes(),
            None,
        )
        .unwrap();

        // 1. GET forwards nand.boot_source, nand.nand_flashed, and config_storage una/legacy fields
        let get_req = parse_test_request(&format!(
            "GET {STATUS} HTTP/1.1\r\nHost: localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\n\r\n"
        ));
        let snap = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap["nand"]["boot_source"], "nand");
        assert_eq!(snap["nand"]["nand_flashed"], true);
        assert_eq!(snap["nand"]["config_storage"]["una_bytes"], 7_680);
        assert_eq!(snap["nand"]["config_storage"]["legacy_bytes"], 2_202_009);
        assert_eq!(
            snap["nand"]["config_storage"]["legacy_files"][0]["name"],
            "bmminer.conf"
        );

        // 2. Cross-origin POST is rejected with Forbidden
        let bad_origin = parse_test_request(&format!(
            "POST {CLEANUP_STOCK} HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: https://evil.example\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}"
        ));
        assert_eq!(
            updater.cleanup_stock_config(&bad_origin),
            Err(AgentError::Forbidden)
        );

        // 3. Non-admin viewer is rejected with Forbidden
        let viewer_req = parse_test_request(&format!(
            "POST {CLEANUP_STOCK} HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic dmlld2VyOnNlY3JldA==\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}"
        ));
        assert_eq!(
            updater.cleanup_stock_config(&viewer_req),
            Err(AgentError::Forbidden)
        );

        // 4. Valid admin POST forwards CSRF and returns cleanup summary
        let ok_req = parse_test_request(&format!(
            "POST {CLEANUP_STOCK} HTTP/1.1\r\nHost: localhost:8080\r\nOrigin: http://localhost:8080\r\nAuthorization: Basic YWRtaW46c2VjcmV0\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}"
        ));
        let res = updater.cleanup_stock_config(&ok_req).unwrap();
        assert_eq!(res["removed_files"], json!(["bmminer.conf"]));
        assert_eq!(res["freed_bytes"], 2_202_009);

        stop_feed.store(true, Ordering::Relaxed);
        stop_agent.store(true, Ordering::Relaxed);
        feed_server.join().unwrap();
        agent_server.join().unwrap();
    }

    #[test]
    fn snapshot_forwards_update_available_and_timestamps_without_upstream_check() {
        use ed25519_dalek::SigningKey;
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let key = SigningKey::from_bytes(&[88; 32]);
        let installed_manifest = manifest("26");
        let installed_rec = installed_record("26", &installed_manifest);
        let installed_info = verify_installation_with(
            installed_rec.clone(),
            &installed_manifest,
            BootProof {
                boot_id: INITIAL_BOOT.into(),
                template: installed_rec.template.clone(),
            },
            INITIAL_BOOT.as_bytes(),
            None,
        )
        .unwrap();

        let next_manifest = manifest("27");
        let next_digest = manifest_digest(&next_manifest);
        let next_sha = "e".repeat(64);
        let next_img_sha = "f".repeat(64);
        let candidate = json!({
            "schemaVersion": 1,
            "channel": "stable",
            "sequence": 27,
            "publishedUnix": now - 60,
            "expiresUnix": now + 3600,
            "target": {
                "deviceId": "bitmain-z15e",
                "boardId": "test-zynq",
                "boardRevision": "test",
                "linuxAbi": "test-armv7"
            },
            "release": "27",
            "sha256": next_sha,
            "template": {
                "id": TEST_COMPONENT,
                "revision": "27",
                "digest": next_digest,
            },
            "imageBytes": 21_000_000_u64,
            "imageSha256": next_img_sha,
        });
        let feed_payload = serde_json::to_vec(&signed_envelope(&key, &candidate)).unwrap();

        let feed_hits = Arc::new(AtomicUsize::new(0));
        let feed_hits_srv = Arc::clone(&feed_hits);
        let feed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let feed_addr = feed_listener.local_addr().unwrap();
        let stop_feed = Arc::new(AtomicBool::new(false));
        let stop_feed_srv = Arc::clone(&stop_feed);
        feed_listener.set_nonblocking(true).unwrap();
        let feed_server = thread::spawn(move || {
            while !stop_feed_srv.load(Ordering::Relaxed) {
                match feed_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(&mut stream);
                        let mut req_line = String::new();
                        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                            continue;
                        }
                        let mut hdr = String::new();
                        while reader.read_line(&mut hdr).unwrap_or(0) > 0 && hdr != "\r\n" {
                            hdr.clear();
                        }
                        let (status, body): (&str, &[u8]) =
                            if req_line.contains("/v1/board-support/z15e-zynq7000/stable.json") {
                                feed_hits_srv.fetch_add(1, Ordering::Relaxed);
                                ("200 OK", &feed_payload)
                            } else {
                                ("404 Not Found", b"")
                            };
                        let _ = write!(
                            stream,
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(body);
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        #[derive(Clone)]
        struct MockState {
            explicit_update_available: Option<bool>,
            last_checked_unix: Option<u64>,
            auto_check_interval_secs: Option<u64>,
            pending: Option<String>,
            verified: bool,
            channel_paths: Vec<String>,
        }
        let state = Arc::new(Mutex::new(MockState {
            explicit_update_available: Some(true),
            last_checked_unix: Some(1_735_700_123),
            auto_check_interval_secs: Some(21_600),
            pending: None,
            verified: false,
            channel_paths: Vec::new(),
        }));
        let state_srv = Arc::clone(&state);
        let next_sha_srv = next_sha.clone();

        let agent_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let agent_addr = agent_listener.local_addr().unwrap();
        let stop_agent = Arc::new(AtomicBool::new(false));
        let stop_agent_srv = Arc::clone(&stop_agent);
        agent_listener.set_nonblocking(true).unwrap();
        let agent_server = thread::spawn(move || {
            while !stop_agent_srv.load(Ordering::Relaxed) {
                match agent_listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let mut reader = BufReader::new(&mut stream);
                        let mut req_line = String::new();
                        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                            continue;
                        }
                        let mut hdr = String::new();
                        while reader.read_line(&mut hdr).unwrap_or(0) > 0 && hdr != "\r\n" {
                            hdr.clear();
                        }
                        let path = req_line.split_whitespace().nth(1).unwrap_or("");
                        let payload = match path {
                            "/api/status" => json!({
                                "identity": {"username": "viewer", "role": "viewer"},
                                "initial_password": false,
                                "settings_writes": {"blocked": false},
                                "device": {"ui_runtime_mode": "installed"},
                                "request_token": "csrf-notif"
                            }),
                            "/api/system/boot" => json!({
                                "boot_id": INITIAL_BOOT,
                                "running_release": "26"
                            }),
                            "/api/updates/channels" | "/api/updates/channels/check" => {
                                let mut st = state_srv.lock().unwrap();
                                st.channel_paths.push(path.to_owned());
                                let mut body = json!({
                                    "channel": "stable",
                                    "available_channels": ["stable", "rc"],
                                    "selection_writable": false,
                                    "os_update": {
                                        "running": 26,
                                        "os_version": "2.2.0",
                                        "channel": "stable",
                                        "pending": st.pending,
                                        "verified": st.verified,
                                        "mining": false,
                                        "error": null
                                    },
                                    "os_offer": {
                                        "channel": "stable",
                                        "release": "27",
                                        "sha256": next_sha_srv,
                                        "version": "2.2.1"
                                    }
                                });
                                if let Some(v) = st.explicit_update_available {
                                    body["update_available"] = json!(v);
                                }
                                if let Some(ts) = st.last_checked_unix {
                                    body["last_checked_unix"] = json!(ts);
                                }
                                if let Some(interval) = st.auto_check_interval_secs {
                                    body["auto_check_interval_secs"] = json!(interval);
                                }
                                body
                            }
                            "/api/updates/os/progress" => json!({"phase": "idle"}),
                            _ => json!({"error": "not_found"}),
                        };
                        let body = serde_json::to_vec(&payload).unwrap();
                        let _ = write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(&body);
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        let temp_dir = tempfile::tempdir().unwrap();
        let feed = Feed::new(
            &format!("http://{feed_addr}"),
            Channel::Stable,
            key.verifying_key(),
            temp_dir.path().to_path_buf(),
            None,
        )
        .unwrap();
        let updater = Arc::new(Updater {
            browser_origin: AllowedOrigin::parse(
                "http://localhost:8080",
                "UNA_BOARD_SUPPORT_ORIGIN",
            )
            .unwrap(),
            agent: BoardAgentClient::new(
                format!("http://{agent_addr}"),
                DEFAULT_GUEST_HOST.into(),
                Duration::from_secs(5),
            ),
            reboot: new_agent(Duration::from_secs(5)),
            install: new_agent(Duration::from_secs(5)),
            feed,
            transfer: Mutex::new(None),
        });
        let bs = BoardSupport {
            updater: Some(updater),
            operator: None,
        };
        let get_req = parse_test_request(
            "GET /api/v1/catalog/board-support HTTP/1.1\r\nHost: localhost:8080\r\nAuthorization: Basic dmlld2VyOnNlY3JldA==\r\n\r\n",
        );

        // 1. Explicit fields forwarded and cached RAM endpoint used (not /check)
        let snap1 = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap1["updateAvailable"], true);
        assert_eq!(snap1["lastCheckedUnix"], 1_735_700_123);
        assert_eq!(snap1["autoCheckIntervalSecs"], 21_600);
        assert_eq!(snap1["latest"]["version"], "2.2.1");
        assert_eq!(snap1["latest"]["release"], "27");
        assert_eq!(feed_hits.load(Ordering::Relaxed), 1);
        assert_eq!(
            state.lock().unwrap().channel_paths,
            vec!["/api/updates/channels"]
        );

        // 2. Fallback comparison when update_available omitted, and feed cache avoids re-fetch
        {
            let mut st = state.lock().unwrap();
            st.explicit_update_available = None;
        }
        let snap2 = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap2["updateAvailable"], true);
        assert_eq!(feed_hits.load(Ordering::Relaxed), 1);

        // 3. When staged (pending + verified), fallback updateAvailable becomes false
        {
            let mut st = state.lock().unwrap();
            st.pending = Some("27".into());
            st.verified = true;
        }
        let snap3 = bs.snapshot(&installed_info, &get_req).unwrap();
        assert_eq!(snap3["updateAvailable"], false);
        assert_eq!(feed_hits.load(Ordering::Relaxed), 1);

        // 4. Explicit check=1 hits /api/updates/channels/check and refreshes feed
        {
            let mut st = state.lock().unwrap();
            st.pending = None;
            st.verified = false;
            st.explicit_update_available = Some(false);
        }
        let check_req = parse_test_request(
            "GET /api/v1/catalog/board-support?check=1 HTTP/1.1\r\nHost: localhost:8080\r\nAuthorization: Basic dmlld2VyOnNlY3JldA==\r\n\r\n",
        );
        let snap4 = bs
            .snapshot_with_check(&installed_info, &check_req, true)
            .unwrap();
        assert_eq!(snap4["updateAvailable"], false);
        assert_eq!(feed_hits.load(Ordering::Relaxed), 2);
        assert_eq!(
            state
                .lock()
                .unwrap()
                .channel_paths
                .last()
                .map(String::as_str),
            Some("/api/updates/channels/check")
        );

        stop_feed.store(true, Ordering::Relaxed);
        stop_agent.store(true, Ordering::Relaxed);
        feed_server.join().unwrap();
        agent_server.join().unwrap();
    }
}
