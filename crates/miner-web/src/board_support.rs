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
const OPERATOR_AUTH: &str = "/api/internal/board-support/operator-auth";
const INSTALLATION: &str = "/config/una/board-support/installed.json";
const MANIFEST: &str = "/config/una/board-support/template.json";
const BOOT_PROOF: &str = "/run/una/board-support/booted.json";
const BOOT_ID: &str = "/proc/sys/kernel/random/boot_id";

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

#[derive(Deserialize, Serialize, PartialEq, Eq)]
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
    running_release: u64,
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

    fn selects(&self, release: &Release) -> bool {
        self.is_newer(release)
            && self.offer.as_ref() == Some(release)
            && self
                .pending
                .as_deref()
                .is_none_or(|pending| pending == release.release)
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
    matches!(path, STATUS | APPLY | REBOOT | OPERATOR_AUTH)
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
            ("POST", APPLY | REBOOT, "") => match &self.updater {
                Some(updater) => updater.mutate(&installed, request).map(|body| (202, body)),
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
        let mut view = json!({
            "installed":installed.template, "bootId":installed.boot_id,
            "phase":"current"
        });
        let Some(updater) = &self.updater else {
            return Ok(view);
        };
        let auth = authorization(request);
        let check = auth.and_then(|auth| {
            let user = updater.agent.get_json("/api/status", &auth)?;
            let active_release = updater.active_transfer_release();
            let state = updater.status(
                installed,
                &auth,
                can_update(&user),
                active_release.is_none(),
            )?;
            Ok(updater
                .offer(installed, &state, active_release.as_deref())?
                .map(|offer| (offer, state)))
        });
        match check {
            Ok(Some((offer, state))) => {
                let release = offer.candidate.native_release().release;
                let template = offer.candidate.template();
                let pending = state.pending.as_deref() == Some(release.as_str());
                let own_phase = updater.transfer_phase(&release);
                let native_phase = state.phase(&release);
                let phase = if pending && state.verified {
                    if state.mining {
                        "stop_mining"
                    } else {
                        "reboot_required"
                    }
                } else if own_phase == Some("downloading")
                    && matches!(native_phase, None | Some("failed"))
                {
                    "downloading"
                } else {
                    native_phase.or(own_phase).unwrap_or("available")
                };
                let busy = matches!(
                    phase,
                    "downloading" | "unpacking" | "verifying" | "installing" | "readback"
                );
                view["phase"] = json!(phase);
                view["update"] = json!({
                    "revision":template.revision,
                    "digest":template.digest,
                    "release":release,
                    "canApply":state.can_write && !busy && !(pending && state.verified),
                    "canReboot":state.can_write && pending && state.verified && !state.mining,
                });
            }
            Ok(None) => (),
            Err(AgentError::Authenticate) if request.query == "authenticate=1" => {
                return Err(AgentError::Authenticate);
            }
            Err(AgentError::Authenticate) => view["phase"] = json!("authentication_required"),
            Err(_) => view["phase"] = json!("unavailable"),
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
        Ok(NativeState {
            can_write: admin && channels["selection_writable"] == true,
            pending,
            verified: os["verified"] == true,
            mining: os["mining"] == true,
            progress,
            offer: serde_json::from_value(channels["os_offer"].clone()).ok(),
            running_release,
        })
    }

    fn active_transfer_release(&self) -> Option<String> {
        let transfer = self.transfer.lock().ok()?;
        transfer
            .as_ref()
            .filter(|job| job.active)
            .map(|job| job.release.clone())
    }

    fn offer(
        &self,
        installed: &Installed,
        state: &NativeState,
        active_release: Option<&str>,
    ) -> Result<Option<Offer>, AgentError> {
        if let Some(release) = active_release {
            let staged = self
                .feed
                .staged(installed, release)
                .map_err(|_| AgentError::Unavailable)?;
            return Ok(staged.filter(|offer| state.is_newer(&offer.candidate.native_release())));
        }
        if let Some(pending) = state.pending.as_deref().filter(|_| state.verified) {
            let staged = self
                .feed
                .staged(installed, pending)
                .map_err(|_| AgentError::Unavailable)?;
            return Ok(staged.filter(|offer| state.is_newer(&offer.candidate.native_release())));
        }
        let offer = self
            .feed
            .latest(installed)
            .map_err(|_| AgentError::Unavailable)?;
        Ok(offer.filter(|offer| state.selects(&offer.candidate.native_release())))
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
            .offer(installed, &state, None)?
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
        if ready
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

fn can_update(user: &Value) -> bool {
    user["identity"]["role"] == "admin"
        && user["initial_password"] == false
        && user["settings_writes"]["blocked"] == false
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
            running_release: 0,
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
            running_release: 10,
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
}
