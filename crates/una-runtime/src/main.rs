// SPDX-License-Identifier: AGPL-3.0-only
//! On-device runtime supervisor for UNA OS services.
#![forbid(unsafe_code)]

use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use una_libs::contract::{
    boot::{BootProof, ExpectedBoot},
    channel::Channel,
    manifest_digest, resolve_installation_layout,
    verify::is_valid_sha256_hex,
    InstallationRecord, TemplateManifest, TemplateRef, INSTALLATION_SCHEMA_VERSION,
};

const STATE: &str = "/config/una/board-support";
const VOLATILE: &str = "/run/una/board-support";
const EMBEDDED: &str = "/etc/una/board-support/template.json";
const BOARD: &str = "/run/una/detected-device.json";
const FEED_ORIGIN: &str = "/etc/una/board-support-feed-origin";
const FEED_CA: &str = "/etc/una/board-support-feed-ca.pem";
const FEED_PUBLIC_KEY_PRIMARY: &str = "/etc/una/z15-v2-channel-public.pem";
const FEED_PUBLIC_KEY_FALLBACK: &str = "/etc/una/board-support-feed-public-key.raw";
const DEFAULT_FEED_ORIGIN: &str = "https://hub.unahash.com";
const PROVISION_BIN: &str = "/opt/una-v2/native/provision";
const BOARD_AGENT_BIN: &str = "/opt/una-v2/native/una-board-z15e";
const FIRMWARE_BIN: &str = "/opt/una-v2/native/una-firmware-v2";
const BACKEND_BIN: &str = "/opt/una-v2/una-backend";
const UI_BIN: &str = "/opt/una-v2/una-ui";
const NATIVE_PANEL_ADDR: &str = "127.0.0.1:8090";
const NATIVE_PANEL_PORT: u16 = 8090;
const BACKEND_ADDR: &str = "127.0.0.1:8081";
const BACKEND_PORT: u16 = 8081;
const LAB_UI_ADDR: &str = "0.0.0.0:8080";
const LAB_UI_PORT: u16 = 8080;
const PROD_UI_ADDR: &str = "0.0.0.0:80";
const PROD_UI_PORT: u16 = 80;
const CONFIG_ROOT: &str = "/config";
const UNA_CONFIG_DIR: &str = "/config/una";
const PROVIDERS_DIR: &str = "/run/una/providers";
const OPERATING_PATH: &str = "/config/una/operating.json";
const POOLS_PATH: &str = "/config/una/pools.json";
const LAB_AUTH_FILE: &str = "/config/una/native-demo.auth";
const REBOOT_CMD: &str = "/bin/busybox reboot -f";
const EXPECTED_BOOT_FILE: &str = "expected-boot.json";
const RESPAWN_BACKOFF: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
struct Evidence {
    boot_id: String,
    target: Target,
}

#[derive(Deserialize)]
struct Target {
    model: String,
    controller: String,
    architecture: String,
    revision: String,
    flash_layout: String,
}

struct ManagedService {
    name: &'static str,
    child: Option<Child>,
    restart_at: Option<Instant>,
}

impl ManagedService {
    fn running(name: &'static str, child: Child) -> Self {
        Self {
            name,
            child: Some(child),
            restart_at: None,
        }
    }

    fn poll<F>(&mut self, mut spawn: F)
    where
        F: FnMut() -> Result<Child>,
    {
        if let Some(child) = self.child.as_mut() {
            match child.try_wait() {
                Ok(None) => return,
                Ok(Some(status)) => {
                    eprintln!(
                        "UNA_NATIVE_SERVICE_EXITED service={} status={status}; restarting in {}s",
                        self.name,
                        RESPAWN_BACKOFF.as_secs()
                    );
                }
                Err(error) => {
                    eprintln!(
                        "UNA_NATIVE_SERVICE_CHECK_FAILED service={} error={error}; restarting in {}s",
                        self.name,
                        RESPAWN_BACKOFF.as_secs()
                    );
                }
            }
            self.child = None;
            self.restart_at = Some(Instant::now() + RESPAWN_BACKOFF);
            return;
        }
        let now = Instant::now();
        let due = self.restart_at.get_or_insert(now + RESPAWN_BACKOFF);
        if now < *due {
            return;
        }
        match spawn() {
            Ok(child) => {
                eprintln!("UNA_NATIVE_SERVICE_RESTARTED service={}", self.name);
                self.child = Some(child);
                self.restart_at = None;
            }
            Err(error) => {
                eprintln!(
                    "UNA_NATIVE_SERVICE_RESPAWN_FAILED service={} error={error:#}; retrying in {}s",
                    self.name,
                    RESPAWN_BACKOFF.as_secs()
                );
                self.restart_at = Some(Instant::now() + RESPAWN_BACKOFF);
            }
        }
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("UNA_NATIVE_FAILED {error:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let provision = Path::new(PROVISION_BIN);
    if provision.is_file() {
        run_lab_mode(provision)
    } else {
        run_production_mode()
    }
}

fn run_lab_mode(provision: &Path) -> Result<()> {
    wait_for(Path::new("/run/una/config-ready"), Duration::from_secs(150))?;
    una_runtime::seed_qemu_fixture_rng().context("seed isolated QEMU fixture RNG")?;
    let boot_id = read_boot_id()?;
    let manifest = fs::read(EMBEDDED)?;
    let (template, record) = parse_template_record(&manifest)?;
    verify_board_and_expected_boot(&template, &record, &manifest, &boot_id)?;

    fs::create_dir_all(VOLATILE)?;
    let mut backend = Command::new(BACKEND_BIN);
    backend.env("LISTEN_ADDR", BACKEND_ADDR);
    store(Path::new(VOLATILE), "qemu-native", b"z15e-zynq7000\n")?;
    let mut provisioning = Command::new(provision);
    let demo_origin = fs::read_to_string("/opt/una-v2/native/demo-origin")
        .unwrap_or_else(|_| "http://127.0.0.1:8080".into());
    if Path::new(FEED_ORIGIN).is_file() {
        setup_lab_clock()?;
        provisioning
            .env("UNA_UPDATE_CA", FEED_CA)
            .env("UNA_UPDATE_SCOPE", "z15e-standard");
        backend
            .env("UNA_BOARD_SUPPORT_UPDATER_ADDR", NATIVE_PANEL_ADDR)
            .env("UNA_BOARD_SUPPORT_ORIGIN", demo_origin.trim())
            .env(
                "UNA_BOARD_SUPPORT_FEED_ORIGIN",
                fs::read_to_string(FEED_ORIGIN)?,
            )
            .env("UNA_BOARD_SUPPORT_CHANNEL", Channel::Rc.as_str());
    }
    ensure!(
        provisioning.status()?.success(),
        "native firmware provisioning failed"
    );
    backend
        .env(
            "UNA_PROFILE_GUEST_URL",
            format!("http://{NATIVE_PANEL_ADDR}"),
        )
        .env("UNA_DEMO_GUEST_ADDR", NATIVE_PANEL_ADDR)
        .env("UNA_DEMO_GUEST_AUTH_FILE", LAB_AUTH_FILE)
        .env(
            "UNA_DEMO_PROFILE_IDS",
            fs::read_to_string("/run/una/native-demo-profile-ids")?.trim(),
        )
        .env("UNA_DEMO_ORIGIN", demo_origin.trim());

    let mut backend = backend.spawn()?;
    let mut ui = build_ui_cmd(LAB_UI_ADDR, false).spawn()?;
    wait_listener(BACKEND_PORT, &mut backend)?;
    wait_listener(LAB_UI_PORT, &mut ui)?;
    persist_boot_state(&manifest, &record, &boot_id)?;
    println!(
        "UNA_NATIVE_BOARD_SUPPORT_READY revision={}",
        record.template.revision
    );
    let ota_check = Path::new("/opt/una-v2/native/ota-check").is_file();
    if Path::new("/opt/una-v2/native/demo-check").is_file()
        || ota_check && record.template.revision == "1"
    {
        ensure!(
            Command::new(provision).arg("check").status()?.success(),
            "native profile lifecycle check failed"
        );
    }
    if ota_check {
        ensure!(
            Command::new(provision).arg("check-ota").status()?.success(),
            "native board support update check failed"
        );
    }
    loop {
        check(&mut backend)?;
        check(&mut ui)?;
        thread::sleep(Duration::from_secs(1));
    }
}

fn run_production_mode() -> Result<()> {
    wait_for_either(
        Path::new("/run/una/config-ready"),
        Path::new(CONFIG_ROOT),
        Duration::from_secs(60),
    )?;
    for directory in [UNA_CONFIG_DIR, STATE, PROVIDERS_DIR, VOLATILE] {
        fs::create_dir_all(directory)
            .with_context(|| format!("create runtime directory {directory}"))?;
    }
    una_runtime::seed_production_rng(Path::new(una_runtime::DEFAULT_RANDOM_SEED_PATH))
        .context("initialize production RNG")?;
    let boot_id = read_boot_id()?;
    let manifest = fs::read(EMBEDDED)?;
    let (template, record) = parse_template_record(&manifest)?;
    if Path::new(STATE).join(EXPECTED_BOOT_FILE).is_file() && Path::new(BOARD).is_file() {
        verify_board_and_expected_boot(&template, &record, &manifest, &boot_id)?;
    }

    let board_agent_bin = Path::new(BOARD_AGENT_BIN);
    let has_board_agent = board_agent_bin.is_file();
    let feed_origin = resolve_feed_origin(Path::new(FEED_ORIGIN));
    let feed_public_key = resolve_feed_public_key(
        Path::new(FEED_PUBLIC_KEY_PRIMARY),
        Path::new(FEED_PUBLIC_KEY_FALLBACK),
    );
    let running_release = record.template.revision.clone();

    let mut board_agent_service = if has_board_agent {
        let mut board_agent = build_board_agent_cmd(
            board_agent_bin,
            &feed_origin,
            feed_public_key.as_deref(),
            &running_release,
        )
        .spawn()
        .context("spawn una-board-z15e")?;
        wait_listener(NATIVE_PANEL_PORT, &mut board_agent)?;
        Some(ManagedService::running("una-board-z15e", board_agent))
    } else {
        None
    };

    let mut backend = build_prod_backend_cmd(has_board_agent, &feed_origin)
        .spawn()
        .context("spawn una-backend")?;
    wait_listener(BACKEND_PORT, &mut backend)?;
    let mut backend_service = ManagedService::running("una-backend", backend);

    let mut ui = build_ui_cmd(PROD_UI_ADDR, true)
        .spawn()
        .context("spawn una-ui")?;
    wait_listener(PROD_UI_PORT, &mut ui)?;
    let mut ui_service = ManagedService::running("una-ui", ui);

    persist_boot_state(&manifest, &record, &boot_id)?;
    println!(
        "UNA_NATIVE_BOARD_SUPPORT_READY revision={}",
        record.template.revision
    );

    loop {
        if let Some(service) = board_agent_service.as_mut() {
            service.poll(|| {
                build_board_agent_cmd(
                    board_agent_bin,
                    &feed_origin,
                    feed_public_key.as_deref(),
                    &running_release,
                )
                .spawn()
                .context("respawn una-board-z15e")
            });
        }
        backend_service.poll(|| {
            build_prod_backend_cmd(has_board_agent, &feed_origin)
                .spawn()
                .context("respawn una-backend")
        });
        ui_service.poll(|| {
            build_ui_cmd(PROD_UI_ADDR, true)
                .spawn()
                .context("respawn una-ui")
        });
        thread::sleep(Duration::from_secs(1));
    }
}

fn read_boot_id() -> Result<String> {
    Ok(fs::read_to_string("/proc/sys/kernel/random/boot_id")?
        .trim()
        .to_owned())
}

fn parse_template_record(manifest: &[u8]) -> Result<(TemplateManifest, InstallationRecord)> {
    let template: TemplateManifest = serde_json::from_slice(manifest)?;
    let record = InstallationRecord {
        schema_version: INSTALLATION_SCHEMA_VERSION,
        template: TemplateRef {
            id: template.id.clone(),
            revision: template.revision.clone(),
            digest: manifest_digest(manifest),
        },
    };
    Ok((template, record))
}

fn verify_board_and_expected_boot(
    template: &TemplateManifest,
    record: &InstallationRecord,
    manifest: &[u8],
    boot_id: &str,
) -> Result<()> {
    let evidence: Evidence = serde_json::from_slice(&fs::read(BOARD)?)?;
    let target = &template.compatibility;
    ensure!(
        evidence.boot_id == boot_id
            && target.device_id == "antminer-z15e"
            && target.board_id == "xilinx-zynq-7000"
            && evidence.target.model == "bitmain-z15e"
            && evidence.target.controller == "zynq7000:xlnx,zynq-7000"
            && evidence.target.architecture == target.linux_abi
            && evidence.target.revision == target.board_revision
            && evidence.target.flash_layout
                == "mtd-sha256:e40454459268cfbcd626a6993963a5baed95a8c4f23f3d82dad63621dc9fb60e",
        "current guest board differs from the embedded template"
    );
    let layout = resolve_installation_layout(record, manifest)?;
    let ramfs = layout
        .partitions
        .iter()
        .find(|entry| entry.name == "ramfs")
        .context("template has no system partition")?;
    let staged: ExpectedBoot =
        serde_json::from_slice(&fs::read(Path::new(STATE).join(EXPECTED_BOOT_FILE))?)?;
    ensure!(
        staged.template == record.template
            && staged.image_bytes > 0
            && staged.image_bytes <= ramfs.size_bytes
            && is_valid_sha256_hex(&staged.image_sha256),
        "booted image differs from the verified staged template"
    );
    ensure!(
        staged.previous_boot_id.as_deref() != Some(boot_id),
        "waiting for the reboot that activates the staged image"
    );
    let mut system = File::open("/dev/mtd1")?.take(staged.image_bytes);
    let mut digest = Sha256::new();
    let copied = io::copy(&mut system, &mut digest)?;
    ensure!(
        copied == staged.image_bytes && format!("{:x}", digest.finalize()) == staged.image_sha256,
        "system NAND readback differs from the verified image"
    );
    Ok(())
}

fn persist_boot_state(manifest: &[u8], record: &InstallationRecord, boot_id: &str) -> Result<()> {
    store(Path::new(STATE), "template.json", manifest)?;
    store(
        Path::new(STATE),
        "installed.json",
        &serde_json::to_vec_pretty(record)?,
    )?;
    let proof = BootProof {
        boot_id: boot_id.to_owned(),
        template: record.template.clone(),
    };
    store(
        Path::new(VOLATILE),
        "booted.json",
        &serde_json::to_vec_pretty(&proof)?,
    )?;
    Ok(())
}

fn resolve_feed_origin(path: &Path) -> String {
    fs::read_to_string(path)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_FEED_ORIGIN.to_owned())
}

fn resolve_feed_public_key(primary: &Path, fallback: &Path) -> Option<PathBuf> {
    if primary.is_file() {
        Some(primary.to_path_buf())
    } else if fallback.is_file() {
        Some(fallback.to_path_buf())
    } else {
        None
    }
}

fn build_board_agent_cmd(
    bin: &Path,
    feed_origin: &str,
    feed_public_key: Option<&Path>,
    running_release: &str,
) -> Command {
    let mut command = Command::new(bin);
    command
        .env("LISTEN_ADDR", NATIVE_PANEL_ADDR)
        .env("UNA_BOARD_STATE_DIR", STATE)
        .env("UNA_BOARD_RUN_DIR", VOLATILE)
        .env("UNA_BOARD_OPERATING_PATH", OPERATING_PATH)
        .env("UNA_POOLS_PATH", POOLS_PATH)
        .env("UNA_PROVIDERS_DIR", PROVIDERS_DIR)
        .env("UNA_BOARD_MTD_DEVICE", "/dev/mtd1")
        .env("UNA_BOARD_FIRMWARE_BIN", FIRMWARE_BIN)
        .env("UNA_BOARD_UPDATE_SCOPE", "z15-v2")
        .env("UNA_BOARD_UPDATE_CHANNEL", Channel::Stable.as_str())
        .env("UNA_BOARD_FEED_ORIGIN", feed_origin)
        .env("UNA_BOARD_RUNNING_RELEASE", running_release)
        .env("UNA_BOARD_REBOOT_CMD", REBOOT_CMD);
    if let Some(key_path) = feed_public_key {
        command.env("UNA_BOARD_FEED_PUBLIC_KEY", key_path);
    }
    command
}

fn build_prod_backend_cmd(has_board_agent: bool, feed_origin: &str) -> Command {
    let mut command = Command::new(BACKEND_BIN);
    command
        .env("LISTEN_ADDR", BACKEND_ADDR)
        .env("UNA_PROVIDERS_DIR", PROVIDERS_DIR);
    if has_board_agent {
        command
            .env("UNA_BOARD_SUPPORT_UPDATER_ADDR", NATIVE_PANEL_ADDR)
            .env("UNA_BOARD_SUPPORT_ORIGIN", "same-host")
            .env("UNA_BOARD_SUPPORT_FEED_ORIGIN", feed_origin)
            .env("UNA_BOARD_SUPPORT_CHANNEL", Channel::Stable.as_str())
            .env("UNA_POOLS_AGENT_ADDR", NATIVE_PANEL_ADDR)
            .env("UNA_OPERATING_AGENT_ADDR", NATIVE_PANEL_ADDR)
            .env("UNA_AUTH_AGENT_ADDR", NATIVE_PANEL_ADDR)
            .env("UNA_SCANNER_AGENT_ADDR", NATIVE_PANEL_ADDR);
    }
    command
}

fn build_ui_cmd(listen_addr: &str, require_auth: bool) -> Command {
    let mut command = Command::new(UI_BIN);
    command
        .env("LISTEN_ADDR", listen_addr)
        .env("BACKEND_URL", format!("http://{BACKEND_ADDR}"));
    if require_auth {
        command.env("UNA_REQUIRE_AUTH", "1");
    }
    command
}

fn setup_lab_clock() -> Result<()> {
    let minimum: u64 = fs::read_to_string("/etc/una/board-support-feed-clock")?.parse()?;
    if SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() < minimum {
        ensure!(
            Command::new("/bin/busybox")
                .args(["date", "-u", "-s", &format!("@{minimum}")])
                .stdout(Stdio::null())
                .status()?
                .success(),
            "could not initialize the isolated guest's UTC clock"
        );
    }
    Ok(())
}

fn wait_for(path: &Path, timeout: Duration) -> Result<()> {
    let deadline = Instant::now() + timeout;
    while !path.is_file() {
        ensure!(
            Instant::now() < deadline,
            "guest did not reach {}",
            path.display()
        );
        thread::sleep(Duration::from_millis(250));
    }
    Ok(())
}

fn wait_for_either(primary: &Path, fallback_dir: &Path, timeout: Duration) -> Result<()> {
    let deadline = Instant::now() + timeout;
    while !primary.is_file() && !fallback_dir.is_dir() {
        ensure!(
            Instant::now() < deadline,
            "guest did not reach {} or {}",
            primary.display(),
            fallback_dir.display()
        );
        thread::sleep(Duration::from_millis(250));
    }
    Ok(())
}

fn store(parent: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    temporary.persist(parent.join(name))?;
    File::open(parent)?.sync_all()?;
    Ok(())
}

fn wait_listener(port: u16, process: &mut Child) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(45);
    let address = ([127, 0, 0, 1], port).into();
    loop {
        check(process)?;
        if std::net::TcpStream::connect_timeout(&address, Duration::from_millis(250)).is_ok() {
            return Ok(());
        }
        ensure!(
            Instant::now() < deadline,
            "UNA OS service failed to bind port {port}"
        );
        thread::sleep(Duration::from_millis(250));
    }
}

fn check(process: &mut Child) -> Result<()> {
    ensure!(process.try_wait()?.is_none(), "UNA OS service exited");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    fn env_map(cmd: &Command) -> std::collections::BTreeMap<String, Option<String>> {
        cmd.get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect()
    }

    #[test]
    fn resolve_feed_origin_prefers_trimmed_file_else_default() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing");
        assert_eq!(resolve_feed_origin(&missing), DEFAULT_FEED_ORIGIN);

        let empty = dir.path().join("empty");
        fs::write(&empty, "  \n").unwrap();
        assert_eq!(resolve_feed_origin(&empty), DEFAULT_FEED_ORIGIN);

        let custom = dir.path().join("origin");
        fs::write(&custom, "https://mirror.example.com\n").unwrap();
        assert_eq!(resolve_feed_origin(&custom), "https://mirror.example.com");
    }

    #[test]
    fn resolve_feed_public_key_prefers_primary_then_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let primary = dir.path().join("primary.pem");
        let fallback = dir.path().join("fallback.raw");
        assert_eq!(resolve_feed_public_key(&primary, &fallback), None);

        fs::write(&fallback, [1u8; 32]).unwrap();
        assert_eq!(
            resolve_feed_public_key(&primary, &fallback).as_deref(),
            Some(fallback.as_path())
        );

        fs::write(&primary, "-----BEGIN PUBLIC KEY-----\n").unwrap();
        assert_eq!(
            resolve_feed_public_key(&primary, &fallback).as_deref(),
            Some(primary.as_path())
        );
    }

    #[test]
    fn wait_for_either_accepts_fallback_dir() {
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("config-ready");
        wait_for_either(&ready, dir.path(), Duration::from_millis(200)).unwrap();
    }

    #[test]
    fn prod_commands_require_operator_auth_and_default_to_stable_channel() {
        let key = Path::new("/etc/una/z15-v2-channel-public.pem");
        let board = build_board_agent_cmd(
            Path::new(BOARD_AGENT_BIN),
            DEFAULT_FEED_ORIGIN,
            Some(key),
            "42",
        );
        let board_env = env_map(&board);
        assert_eq!(board.get_program(), OsStr::new(BOARD_AGENT_BIN));
        assert_eq!(board_env["LISTEN_ADDR"].as_deref(), Some(NATIVE_PANEL_ADDR));
        assert_eq!(board_env["UNA_BOARD_STATE_DIR"].as_deref(), Some(STATE));
        assert_eq!(board_env["UNA_BOARD_RUN_DIR"].as_deref(), Some(VOLATILE));
        assert_eq!(
            board_env["UNA_BOARD_OPERATING_PATH"].as_deref(),
            Some(OPERATING_PATH)
        );
        assert_eq!(board_env["UNA_POOLS_PATH"].as_deref(), Some(POOLS_PATH));
        assert_eq!(
            board_env["UNA_PROVIDERS_DIR"].as_deref(),
            Some(PROVIDERS_DIR)
        );
        assert_eq!(
            board_env["UNA_BOARD_MTD_DEVICE"].as_deref(),
            Some("/dev/mtd1")
        );
        assert_eq!(
            board_env["UNA_BOARD_FIRMWARE_BIN"].as_deref(),
            Some(FIRMWARE_BIN)
        );
        assert_eq!(
            board_env["UNA_BOARD_UPDATE_SCOPE"].as_deref(),
            Some("z15-v2")
        );
        assert_eq!(
            board_env["UNA_BOARD_UPDATE_CHANNEL"].as_deref(),
            Some("stable")
        );
        assert_eq!(
            board_env["UNA_BOARD_FEED_ORIGIN"].as_deref(),
            Some(DEFAULT_FEED_ORIGIN)
        );
        assert_eq!(
            board_env["UNA_BOARD_FEED_PUBLIC_KEY"].as_deref(),
            Some("/etc/una/z15-v2-channel-public.pem")
        );
        assert_eq!(
            board_env["UNA_BOARD_RUNNING_RELEASE"].as_deref(),
            Some("42")
        );
        assert_eq!(
            board_env["UNA_BOARD_REBOOT_CMD"].as_deref(),
            Some(REBOOT_CMD)
        );

        let backend = build_prod_backend_cmd(true, DEFAULT_FEED_ORIGIN);
        let backend_env = env_map(&backend);
        assert_eq!(backend.get_program(), OsStr::new(BACKEND_BIN));
        assert_eq!(backend_env["LISTEN_ADDR"].as_deref(), Some(BACKEND_ADDR));
        assert_eq!(
            backend_env["UNA_PROVIDERS_DIR"].as_deref(),
            Some(PROVIDERS_DIR)
        );
        assert_eq!(
            backend_env["UNA_BOARD_SUPPORT_UPDATER_ADDR"].as_deref(),
            Some(NATIVE_PANEL_ADDR)
        );
        assert_eq!(
            backend_env["UNA_BOARD_SUPPORT_ORIGIN"].as_deref(),
            Some("same-host")
        );
        assert_eq!(
            backend_env["UNA_BOARD_SUPPORT_FEED_ORIGIN"].as_deref(),
            Some(DEFAULT_FEED_ORIGIN)
        );
        assert_eq!(
            backend_env["UNA_BOARD_SUPPORT_CHANNEL"].as_deref(),
            Some("stable")
        );
        assert_eq!(
            backend_env["UNA_POOLS_AGENT_ADDR"].as_deref(),
            Some(NATIVE_PANEL_ADDR)
        );
        assert_eq!(
            backend_env["UNA_OPERATING_AGENT_ADDR"].as_deref(),
            Some(NATIVE_PANEL_ADDR)
        );
        assert_eq!(
            backend_env["UNA_AUTH_AGENT_ADDR"].as_deref(),
            Some(NATIVE_PANEL_ADDR)
        );
        assert_eq!(
            backend_env["UNA_SCANNER_AGENT_ADDR"].as_deref(),
            Some(NATIVE_PANEL_ADDR)
        );
        // Production mode MUST NEVER enable demo auth bypass or wildcard demo profiles.
        assert!(!backend_env.contains_key("UNA_DEMO_GUEST_AUTH_FILE"));
        assert!(!backend_env.contains_key("UNA_DEMO_PROFILE_IDS"));
        assert!(!backend_env.contains_key("UNA_DEMO_GUEST_ADDR"));
        assert!(!backend_env.contains_key("UNA_DEMO_ORIGIN"));

        let ui = build_ui_cmd(PROD_UI_ADDR, true);
        let ui_env = env_map(&ui);
        assert_eq!(ui_env["LISTEN_ADDR"].as_deref(), Some(PROD_UI_ADDR));
        assert_eq!(
            ui_env["BACKEND_URL"].as_deref(),
            Some("http://127.0.0.1:8081")
        );
        assert_eq!(ui_env["UNA_REQUIRE_AUTH"].as_deref(), Some("1"));

        let lab_ui = build_ui_cmd(LAB_UI_ADDR, false);
        assert!(!env_map(&lab_ui).contains_key("UNA_REQUIRE_AUTH"));
    }
}
