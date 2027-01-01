// SPDX-License-Identifier: AGPL-3.0-only

use super::{revision, valid_component_id, Installed, Release};
use crate::{
    agent_client::new_agent,
    source::{read_bounded, read_json},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    env,
    fs::{File, OpenOptions},
    io,
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{Mutex, RwLock},
    time::{Duration, SystemTime},
};
use una_libs::contract::{
    boot::ExpectedBoot,
    channel::Channel,
    manifest_digest,
    verify::{
        is_valid_sha256_hex, parse_ed25519_key, verify_signed_envelope, SignedEnvelope,
        VerifyingKey,
    },
    Compatibility, TemplateRef,
};
use ureq::{
    http::Uri,
    tls::{parse_pem, PemItem, RootCerts, TlsConfig, TlsProvider},
    Agent,
};

const DEFAULT_KEY: &str = "/etc/una/board-support-feed-public-key.raw";
const DEFAULT_KEY_PEM: &str = "/etc/una/z15-v2-channel-public.pem";
const DEFAULT_CA: &str = "/etc/una/board-support-feed-ca.pem";
const DEFAULT_DIRECTORY: &str = "/config/una/board-support";
const LIMIT: u64 = 64 * 1024;
const OCI_MANIFEST_LIMIT: u64 = 64 * 1024;
const OCI_BLOB_LIMIT: u64 = 64 * 1024;
const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const USER_AGENT: &str = "una-os-ota/2.0";
const OCI_MANIFEST_ACCEPT: &str =
    "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
const ROLE_ANNOTATION: &str = "com.unahash.artifact.role";
const TITLE_ANNOTATION: &str = "org.opencontainers.image.title";
const BOARD_SUPPORT_ROLE: &str = "v1BoardSupportFile";

#[derive(Deserialize)]
struct OciManifest {
    #[serde(default)]
    layers: Vec<OciLayer>,
}

#[derive(Deserialize)]
struct OciLayer {
    digest: String,
    size: u64,
    #[serde(default)]
    annotations: BTreeMap<String, String>,
}

fn oci_family(component: &str) -> &'static str {
    if component.len() >= 3 && component[..3].eq_ignore_ascii_case("z11") {
        "z11"
    } else {
        "z15"
    }
}

#[derive(Clone)]
pub(super) struct SnapshotOffer {
    pub native: Release,
    pub template: TemplateRef,
    pub image_bytes: u64,
    pub newer_than_installed: bool,
}

struct CachedSnapshotOffer {
    channel: Channel,
    component: String,
    installed_digest: String,
    expected_offer: Option<Release>,
    offer: Option<SnapshotOffer>,
}

pub(super) struct Feed {
    client: Agent,
    origin: String,
    key: VerifyingKey,
    channel: RwLock<Channel>,
    directory: PathBuf,
    snapshot_cache: Mutex<Option<CachedSnapshotOffer>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Candidate {
    schema_version: u64,
    channel: Channel,
    sequence: u64,
    published_unix: u64,
    expires_unix: u64,
    target: Compatibility,
    release: String,
    sha256: String,
    template: TemplateRef,
    image_bytes: u64,
    image_sha256: String,
}

pub(super) struct Offer {
    pub candidate: Candidate,
    envelope: SignedEnvelope,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Staged {
    previous_boot_id: String,
    envelope: SignedEnvelope,
}

fn env_path_or(name: &str, default: &str) -> PathBuf {
    env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(default))
}

impl Feed {
    pub(super) fn from_env() -> io::Result<Self> {
        let origin = env::var("UNA_BOARD_SUPPORT_FEED_ORIGIN").map_err(io::Error::other)?;
        let channel = env::var("UNA_BOARD_SUPPORT_CHANNEL").map_err(io::Error::other)?;
        let channel = Channel::parse(&channel)
            .ok_or_else(|| io::Error::other("invalid board support channel"))?;
        let key_path = env_path_or("UNA_BOARD_SUPPORT_FEED_KEY", DEFAULT_KEY);
        let key_pem_path = env_path_or("UNA_BOARD_SUPPORT_FEED_KEY_PEM", DEFAULT_KEY_PEM);
        let ca_path = env_path_or("UNA_BOARD_SUPPORT_FEED_CA", DEFAULT_CA);
        let directory = env_path_or("UNA_BOARD_SUPPORT_DIR", DEFAULT_DIRECTORY);
        let key = load_verifying_key(&key_path, &key_pem_path)?;
        let ca = if origin.starts_with("https://") {
            match File::open(&ca_path) {
                Ok(file) => Some(read_bounded(file, 64 * 1024)?),
                Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        Self::new(&origin, channel, key, directory, ca.as_deref())
    }

    pub(super) fn new(
        origin: &str,
        channel: Channel,
        key: VerifyingKey,
        directory: PathBuf,
        ca: Option<&[u8]>,
    ) -> io::Result<Self> {
        let uri: Uri = origin.parse().map_err(io::Error::other)?;
        let private_address = uri
            .host()
            .and_then(|host| {
                host.trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<IpAddr>()
                    .ok()
            })
            .is_some_and(|address| match address {
                IpAddr::V4(v4) => v4.is_private() || v4.is_loopback(),
                IpAddr::V6(v6) => v6.is_unique_local() || v6.is_loopback(),
            });
        let official_public_host = uri.host().is_some_and(is_official_public_host);
        let allowed_scheme_and_host = match uri.scheme_str() {
            Some("http") => private_address,
            Some("https") => private_address || official_public_host,
            _ => false,
        };
        if !allowed_scheme_and_host
            || uri.path() != "/"
            || uri.query().is_some()
            || origin.contains(['@', '#'])
        {
            return Err(io::Error::other(
                "board support feed must be a private HTTP/HTTPS origin or official UNA HTTPS origin",
            ));
        }
        let timeout = Duration::from_secs(10);
        let client = if uri.scheme_str() == Some("https") {
            match ca {
                Some(pem) => agent_with_ca(pem, timeout)?,
                None if official_public_host => agent_with_webpki(timeout),
                None => {
                    return Err(io::Error::other(
                        "board support HTTPS requires its configured CA",
                    ));
                }
            }
        } else {
            new_agent(timeout)
        };
        Ok(Self {
            client,
            origin: origin.trim_end_matches('/').to_owned(),
            key,
            channel: RwLock::new(channel),
            directory,
            snapshot_cache: Mutex::new(None),
        })
    }

    pub(super) fn channel(&self) -> Channel {
        *self
            .channel
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(super) fn set_channel(&self, channel: Channel) {
        *self
            .channel
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = channel;
    }

    pub(super) fn host(&self) -> Option<String> {
        let uri: Uri = self.origin.parse().ok()?;
        let host = uri.host()?.trim();
        (!host.is_empty()).then(|| host.to_owned())
    }

    fn uri(&self, component: &str, channel: Channel) -> io::Result<String> {
        if !valid_component_id(component) {
            return Err(io::Error::other("invalid board support component"));
        }
        Ok(format!(
            "{}/v1/board-support/{component}/{}.json",
            self.origin,
            channel.as_str()
        ))
    }

    fn fetch_oci_envelope(&self, component: &str, channel: Channel) -> io::Result<Option<Vec<u8>>> {
        let family = oci_family(component);
        let channel = channel.as_str();
        let manifest_uri = format!(
            "{}/v2/una/firmwares/{family}/manifests/{channel}",
            self.origin
        );
        let mut response = self
            .client
            .get(&manifest_uri)
            .header("User-Agent", USER_AGENT)
            .header("Accept", OCI_MANIFEST_ACCEPT)
            .header("Cache-Control", "no-cache")
            .call()
            .map_err(io::Error::other)?;
        match response.status().as_u16() {
            404 => return Ok(None),
            200 => (),
            _ => return Err(io::Error::other("board support feed unavailable")),
        }
        let manifest_bytes = read_bounded(response.body_mut().as_reader(), OCI_MANIFEST_LIMIT)?;
        let manifest: OciManifest = serde_json::from_slice(&manifest_bytes)?;
        let expected_title = format!("v1-board-support-{channel}.json");
        let layer = manifest
            .layers
            .iter()
            .find(|layer| {
                layer.annotations.get(ROLE_ANNOTATION).map(String::as_str)
                    == Some(BOARD_SUPPORT_ROLE)
            })
            .or_else(|| {
                manifest.layers.iter().find(|layer| {
                    layer.annotations.get(TITLE_ANNOTATION).map(String::as_str)
                        == Some(expected_title.as_str())
                })
            })
            .ok_or_else(|| io::Error::other("board support OCI layer missing"))?;
        if !layer
            .digest
            .strip_prefix("sha256:")
            .is_some_and(is_valid_sha256_hex)
            || layer.size > OCI_BLOB_LIMIT
        {
            return Err(io::Error::other(
                "invalid board support OCI layer descriptor",
            ));
        }
        let blob_uri = format!(
            "{}/v2/una/firmwares/{family}/blobs/{}",
            self.origin, layer.digest
        );
        let mut blob_response = self
            .client
            .get(&blob_uri)
            .header("User-Agent", USER_AGENT)
            .header("Accept", "application/json, application/octet-stream")
            .header("Cache-Control", "no-cache")
            .call()
            .map_err(io::Error::other)?;
        if blob_response.status().as_u16() != 200 {
            return Err(io::Error::other("board support OCI blob unavailable"));
        }
        let bytes = read_bounded(blob_response.body_mut().as_reader(), OCI_BLOB_LIMIT)?;
        if manifest_digest(&bytes) != layer.digest {
            return Err(io::Error::other("board support OCI blob digest mismatch"));
        }
        Ok(Some(bytes))
    }

    pub(super) fn latest_verified(&self, installed: &Installed) -> io::Result<Option<Offer>> {
        let channel = self.channel();
        let component = &installed.template.id;
        let uri = self.uri(component, channel)?;
        let bytes = match self.fetch_oci_envelope(component, channel)? {
            Some(bytes) => bytes,
            None => {
                let mut response = self
                    .client
                    .get(&uri)
                    .header("User-Agent", USER_AGENT)
                    .header("Accept", "application/json")
                    .header("Cache-Control", "no-cache")
                    .call()
                    .map_err(io::Error::other)?;
                match response.status().as_u16() {
                    404 => return Ok(None),
                    200 => read_bounded(response.body_mut().as_reader(), LIMIT)?,
                    _ => return Err(io::Error::other("board support feed unavailable")),
                }
            }
        };
        let envelope: SignedEnvelope = serde_json::from_slice(&bytes)?;
        let candidate = self.verify(&envelope, installed, channel, Some(unix_time()?))?;
        self.accept_sequence(&envelope, &candidate, installed, channel)?;
        Ok(Some(Offer {
            candidate,
            envelope,
        }))
    }

    pub(super) fn latest_verified_snapshot(
        &self,
        installed: &Installed,
        expected_offer: Option<&Release>,
        channel_empty: bool,
        force_refresh: bool,
    ) -> io::Result<Option<SnapshotOffer>> {
        let channel = self.channel();
        if !force_refresh && (expected_offer.is_some() || channel_empty) {
            if let Ok(guard) = self.snapshot_cache.lock() {
                if let Some(cached) = guard.as_ref() {
                    if cached.channel == channel
                        && cached.component == installed.template.id
                        && cached.installed_digest == installed.template.digest
                        && cached.expected_offer.as_ref() == expected_offer
                    {
                        return Ok(cached.offer.clone());
                    }
                }
            }
        }
        let offer = self.latest_verified(installed)?;
        let snapshot = offer.map(|offer| SnapshotOffer {
            native: offer.candidate.native_release(),
            template: offer.candidate.template().clone(),
            image_bytes: offer.candidate.image_bytes(),
            newer_than_installed: offer.candidate.newer_than(installed),
        });
        if expected_offer.is_some() || (channel_empty && snapshot.is_none()) {
            if let Ok(mut guard) = self.snapshot_cache.lock() {
                *guard = Some(CachedSnapshotOffer {
                    channel,
                    component: installed.template.id.clone(),
                    installed_digest: installed.template.digest.clone(),
                    expected_offer: expected_offer.cloned(),
                    offer: snapshot.clone(),
                });
            }
        }
        Ok(snapshot)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn latest(&self, installed: &Installed) -> io::Result<Option<Offer>> {
        Ok(self
            .latest_verified(installed)?
            .filter(|offer| offer.candidate.newer_than(installed)))
    }

    fn verify(
        &self,
        envelope: &SignedEnvelope,
        installed: &Installed,
        channel: Channel,
        now: Option<u64>,
    ) -> io::Result<Candidate> {
        let candidate: Candidate =
            verify_signed_envelope(&self.key, envelope).map_err(io::Error::other)?;
        if candidate.schema_version != 1
            || candidate.channel != channel
            || candidate.sequence == 0
            || candidate.published_unix == 0
            || candidate.published_unix >= candidate.expires_unix
            || now
                .is_some_and(|now| candidate.published_unix > now || now >= candidate.expires_unix)
            || candidate.target != installed.target
            || !valid_component_id(&installed.template.id)
            || candidate.template.id != installed.template.id
            || revision(&candidate.template.revision).is_none()
            || revision(&candidate.release).is_none()
            || !is_valid_sha256_hex(&candidate.sha256)
            || !candidate
                .template
                .digest
                .strip_prefix("sha256:")
                .is_some_and(is_valid_sha256_hex)
            || !(66..=MAX_IMAGE_BYTES).contains(&candidate.image_bytes)
            || !is_valid_sha256_hex(&candidate.image_sha256)
        {
            return Err(io::Error::other("invalid board support release metadata"));
        }
        Ok(candidate)
    }

    fn accept_sequence(
        &self,
        envelope: &SignedEnvelope,
        candidate: &Candidate,
        installed: &Installed,
        channel: Channel,
    ) -> io::Result<()> {
        let _lock = self.lock(channel)?;
        let checkpoint = self.checkpoint(channel);
        if let Some(previous) = maybe_read::<SignedEnvelope>(&checkpoint, LIMIT)? {
            let floor = self.verify(&previous, installed, channel, None)?.sequence;
            if candidate.sequence < floor
                || candidate.sequence == floor && envelope.signed != previous.signed
            {
                return Err(io::Error::other(
                    "board support feed sequence rolled back or changed",
                ));
            }
            if candidate.sequence == floor {
                return Ok(());
            }
        }
        atomic_json(&checkpoint, envelope)
    }

    pub(super) fn store_staged(&self, installed: &Installed, offer: &Offer) -> io::Result<()> {
        let channel = offer.candidate.channel();
        let _lock = self.lock(channel)?;
        let current: SignedEnvelope = read_json(&self.checkpoint(channel), LIMIT, None)?;
        if current.signed != offer.envelope.signed || unix_time()? >= offer.candidate.expires_unix {
            return Err(io::Error::other(
                "board support feed changed before staging",
            ));
        }
        atomic_json(
            &self.directory.join("staged-update.json"),
            &Staged {
                previous_boot_id: installed.boot_id.clone(),
                envelope: offer.envelope.clone(),
            },
        )
    }

    pub(super) fn staged_any(
        &self,
        installed: &Installed,
        pending_release: &str,
    ) -> io::Result<Option<Offer>> {
        let Some(staged) =
            maybe_read::<Staged>(&self.directory.join("staged-update.json"), LIMIT + 512)?
        else {
            return Ok(None);
        };
        if staged.previous_boot_id != installed.boot_id {
            return Ok(None);
        }
        // Installing a new release requires fresh metadata. A verified native pending
        // image can still be rebooted if the serving catalog changes in the meantime.
        let channel = self.channel();
        let candidate = self.verify(&staged.envelope, installed, channel, None)?;
        Ok(
            (candidate.release == pending_release && candidate.at_least(installed)).then_some(
                Offer {
                    candidate,
                    envelope: staged.envelope,
                },
            ),
        )
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn staged(
        &self,
        installed: &Installed,
        pending_release: &str,
    ) -> io::Result<Option<Offer>> {
        Ok(self
            .staged_any(installed, pending_release)?
            .filter(|offer| offer.candidate.newer_than(installed)))
    }

    pub(super) fn record_expected_boot(
        &self,
        boot_id: &str,
        candidate: &Candidate,
    ) -> io::Result<()> {
        atomic_json(
            &self.directory.join("expected-boot.json"),
            &ExpectedBoot {
                template: candidate.template.clone(),
                image_bytes: candidate.image_bytes,
                image_sha256: candidate.image_sha256.clone(),
                previous_boot_id: Some(boot_id.to_owned()),
            },
        )
    }

    fn lock(&self, channel: Channel) -> io::Result<File> {
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .read(true)
            .open(
                self.directory
                    .join(format!("feed-{}.lock", channel.as_str())),
            )?;
        lock.lock()?;
        Ok(lock)
    }

    fn checkpoint(&self, channel: Channel) -> PathBuf {
        self.directory
            .join(format!("feed-{}.json", channel.as_str()))
    }
}

fn is_official_public_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("hub.unahash.com")
        || host.eq_ignore_ascii_case("releases.unahash.com")
}

fn load_verifying_key(primary_path: &Path, pem_fallback_path: &Path) -> io::Result<VerifyingKey> {
    match File::open(primary_path) {
        Ok(file) => {
            let bytes = read_bounded(file, 4096)?;
            if !bytes.is_empty() && !bytes.iter().all(u8::is_ascii_whitespace) {
                return parse_ed25519_key(&bytes).map_err(io::Error::other);
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let fallback_bytes = read_bounded(File::open(pem_fallback_path)?, 4096)?;
    parse_ed25519_key(&fallback_bytes).map_err(io::Error::other)
}

fn agent_with_webpki(timeout: Duration) -> Agent {
    let _ = rustls_rustcrypto::provider().install_default();
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .unversioned_rustls_crypto_provider(std::sync::Arc::new(rustls_rustcrypto::provider()))
        .root_certs(RootCerts::WebPki)
        .build();
    Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(timeout))
        .tls_config(tls)
        .build()
        .new_agent()
}

fn agent_with_ca(pem: &[u8], timeout: Duration) -> io::Result<Agent> {
    let roots: Vec<_> = parse_pem(pem)
        .map(|item| match item.map_err(io::Error::other)? {
            PemItem::Certificate(certificate) => Ok(certificate),
            _ => Err(io::Error::other(
                "board support CA file must contain certificates",
            )),
        })
        .collect::<io::Result<_>>()?;
    if roots.is_empty() {
        return Err(io::Error::other("board support CA file is empty"));
    }
    let _ = rustls_rustcrypto::provider().install_default();
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .unversioned_rustls_crypto_provider(std::sync::Arc::new(rustls_rustcrypto::provider()))
        .root_certs(RootCerts::from(roots))
        .build();
    Ok(Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(timeout))
        .tls_config(tls)
        .build()
        .new_agent())
}

impl Candidate {
    pub(super) fn newer_than(&self, installed: &Installed) -> bool {
        revision(&self.template.revision) > revision(&installed.template.revision)
    }

    pub(super) fn at_least(&self, installed: &Installed) -> bool {
        revision(&self.template.revision) >= revision(&installed.template.revision)
    }

    pub(super) fn image_bytes(&self) -> u64 {
        self.image_bytes
    }

    pub(super) fn channel(&self) -> Channel {
        self.channel
    }

    pub(super) fn native_release(&self) -> Release {
        Release {
            channel: self.channel,
            release: self.release.clone(),
            sha256: self.sha256.clone(),
        }
    }

    pub(super) fn template(&self) -> &TemplateRef {
        &self.template
    }
}

fn maybe_read<T: serde::de::DeserializeOwned>(path: &Path, limit: u64) -> io::Result<Option<T>> {
    match read_json(path, limit, None) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn atomic_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let directory = path
        .parent()
        .ok_or_else(|| io::Error::other("invalid board support directory"))?;
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut file, value)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    File::open(directory)?.sync_all()
}

fn unix_time() -> io::Result<u64> {
    Ok(SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board_support::verify_installation;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::{json, Value};
    use std::{
        fs,
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        sync::{Arc, Mutex},
        thread,
    };
    use una_libs::contract::{boot::BootProof, verify::ED25519_SPKI_PREFIX, InstallationRecord};

    const BOOT: &str = "98aa5e1c-e6bd-4f39-859d-4d82c46b2aac";
    const TEST_COMPONENT: &str = "z15e-zynq7000";

    fn envelope(key: &SigningKey, body: &Value) -> SignedEnvelope {
        let signed = body.to_string();
        let mut signature = String::new();
        for byte in key.sign(signed.as_bytes()).to_bytes() {
            use std::fmt::Write;
            write!(signature, "{byte:02x}").unwrap();
        }
        SignedEnvelope { signed, signature }
    }

    fn encode_spki_pem(key: &VerifyingKey) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut der = Vec::with_capacity(44);
        der.extend_from_slice(&ED25519_SPKI_PREFIX);
        der.extend_from_slice(key.as_bytes());
        let mut b64 = String::new();
        for chunk in der.chunks(3) {
            let b0 = chunk[0];
            let b1 = *chunk.get(1).unwrap_or(&0);
            let b2 = *chunk.get(2).unwrap_or(&0);
            b64.push(TABLE[(b0 >> 2) as usize] as char);
            b64.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
            b64.push(if chunk.len() > 1 {
                TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char
            } else {
                '='
            });
            b64.push(if chunk.len() > 2 {
                TABLE[(b2 & 0x3f) as usize] as char
            } else {
                '='
            });
        }
        format!("-----BEGIN PUBLIC KEY-----\n{b64}\n-----END PUBLIC KEY-----\n")
    }

    #[test]
    fn a_private_https_feed_requires_a_configured_certificate_authority_and_rejects_doc_ips() {
        let key = SigningKey::from_bytes(&[35; 32]).verifying_key();
        let directory = tempfile::tempdir().unwrap();
        assert!(Feed::new(
            "https://10.0.0.1:443",
            Channel::Rc,
            key,
            directory.path().into(),
            None,
        )
        .is_err());
        assert!(Feed::new(
            "https://10.0.0.1:443",
            Channel::Rc,
            key,
            directory.path().into(),
            Some(b"not a PEM certificate"),
        )
        .is_err());
        // RFC 5737 documentation IPv4 addresses are NOT treated as private addresses
        assert!(Feed::new(
            "http://192.0.2.1:80",
            Channel::Stable,
            key,
            directory.path().into(),
            None,
        )
        .is_err());
        assert!(Feed::new(
            "http://198.51.100.1:80",
            Channel::Stable,
            key,
            directory.path().into(),
            None,
        )
        .is_err());
    }

    #[test]
    fn a_private_https_agent_builds_with_the_pure_rust_crypto_provider() {
        const CA: &str = "-----BEGIN CERTIFICATE-----
MIIBezCCASGgAwIBAgIUJk+1+IzZhdvDrVC44RgSFmytW/IwCgYIKoZIzj0EAwIw
EjEQMA4GA1UEAwwHdGVzdC1jYTAgFw0yNjEyMjIxOTA1NDdaGA8yMTI2MTEyODE5
MDU0N1owEjEQMA4GA1UEAwwHdGVzdC1jYTBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABI/2njwp/AAYsdoYwzOd3um53wF4s4s4I/f0BBIZuBOTYnysJGTJxdPzRZQx
qvFbWjN8X1tKWaTlZdwN7xaMWbKjUzBRMB0GA1UdDgQWBBTnuOPSGSBm87CESea2
nOjJpFOkwTAfBgNVHSMEGDAWgBTnuOPSGSBm87CESea2nOjJpFOkwTAPBgNVHRMB
Af8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIA748w04RI2sRNx+DXm8lfIQan2L
mDQ00sByQRXaW7fIAiEAiZ187zjbQpKyhzWdp9pAp7okiBZx07dJ5+1kDMi854o=
-----END CERTIFICATE-----
";
        let agent = agent_with_ca(CA.as_bytes(), Duration::from_millis(200)).unwrap();
        let error = agent.get("https://192.0.2.1:8443/").call().unwrap_err();
        assert!(
            !error.to_string().to_lowercase().contains("provider"),
            "{error}"
        );
    }

    #[test]
    fn a_running_revision_discovers_a_later_signed_release_without_a_new_image() {
        let target = json!({
            "deviceId":"bitmain-z15e","boardId":"lab-zynq",
            "boardRevision":"lab","linuxAbi":"lab-armv7"
        });
        let manifest = serde_json::to_vec(&json!({
            "schemaVersion":1,"id":TEST_COMPONENT,"revision":"1","compatibility":target,
            "kernel":{"path":"kernel.uimg","digest":format!("sha256:{}", "a".repeat(64))},
            "nand":{"capacityBytes":1024,"eraseBlockBytes":128,
                "partitions":[{"name":"system","offsetBytes":0,"sizeBytes":1024}]}
        }))
        .unwrap();
        let template = TemplateRef {
            id: TEST_COMPONENT.into(),
            revision: "1".into(),
            digest: manifest_digest(&manifest),
        };
        let installed = verify_installation(
            InstallationRecord {
                schema_version: 1,
                template: template.clone(),
            },
            &manifest,
            BootProof {
                boot_id: BOOT.into(),
                template,
            },
            BOOT.as_bytes(),
        )
        .unwrap();

        let payload = Arc::new(Mutex::new(None::<SignedEnvelope>));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let current_payload = Arc::clone(&payload);
        let server = thread::spawn(move || {
            for connection in listener.incoming().take(20) {
                let mut stream = connection.unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let is_oci = line == "GET /v2/una/firmwares/z15/manifests/rc HTTP/1.1\r\n";
                assert!(
                    is_oci || line == "GET /v1/board-support/z15e-zynq7000/rc.json HTTP/1.1\r\n",
                    "unexpected request: {line}"
                );
                let mut saw_user_agent = false;
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    assert!(!lower.starts_with("authorization:"));
                    if lower.starts_with("user-agent:") && line.contains("una-os-ota/2.0") {
                        saw_user_agent = true;
                    }
                }
                assert!(saw_user_agent, "missing una-os-ota/2.0 User-Agent");
                let (status, body) = if is_oci {
                    ("404 Not Found", String::new())
                } else {
                    let body = current_payload
                        .lock()
                        .unwrap()
                        .as_ref()
                        .map(|e| serde_json::to_string(e).unwrap());
                    body.map_or(("404 Not Found", String::new()), |body| ("200 OK", body))
                };
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });

        let key = SigningKey::from_bytes(&[35; 32]);
        let directory = tempfile::tempdir().unwrap();
        let feed = Feed::new(
            &format!("http://{address}"),
            Channel::Rc,
            key.verifying_key(),
            directory.path().into(),
            None,
        )
        .unwrap();
        assert!(feed.latest(&installed).unwrap().is_none());

        let now = unix_time().unwrap();
        let next_digest = format!("sha256:{}", "b".repeat(64));
        let body = json!({
            "schemaVersion":1,"channel":"rc","sequence":2,"publishedUnix":now-10,"expiresUnix":now+120,
            "release":"11","sha256":"c".repeat(64),"target":target,
            "template":{"id":TEST_COMPONENT,"revision":"2","digest":next_digest},
            "imageBytes":110,"imageSha256":"d".repeat(64)
        });
        let signed = envelope(&key, &body);
        *payload.lock().unwrap() = Some(signed.clone());
        let offer = feed.latest(&installed).unwrap().unwrap();
        assert_eq!(offer.candidate.template().revision, "2");
        assert_eq!(offer.candidate.native_release().release, "11");
        assert!(feed.latest(&installed).unwrap().is_some());

        let incompatible = [
            ("sequence", json!(1)),
            ("release", json!("12")),
            ("expiresUnix", json!(now - 1)),
            ("channel", json!("nightly")),
            (
                "template",
                json!({"id":"other-zynq7000","revision":"2","digest":next_digest}),
            ),
            (
                "target",
                json!({"deviceId":"other","boardId":"lab-zynq","boardRevision":"lab","linuxAbi":"lab-armv7"}),
            ),
        ];
        for (field, value) in incompatible {
            let mut rejected = body.clone();
            rejected[field] = value;
            *payload.lock().unwrap() = Some(envelope(&key, &rejected));
            assert!(feed.latest(&installed).is_err(), "{field}");
        }
        let other = SigningKey::from_bytes(&[36; 32]);
        *payload.lock().unwrap() = Some(envelope(&other, &body));
        assert!(feed.latest(&installed).is_err());
        server.join().unwrap();

        feed.store_staged(&installed, &offer).unwrap();
        assert!(feed.staged(&installed, "12").unwrap().is_none());
        assert!(feed.staged(&installed, "11").unwrap().is_some());
        feed.record_expected_boot(BOOT, &offer.candidate).unwrap();
        let expected: Value =
            read_json(&directory.path().join("expected-boot.json"), 4096, None).unwrap();
        assert_eq!(
            expected,
            json!({
                "template":body["template"],"imageBytes":110,"imageSha256":"d".repeat(64),
                "previousBootId":BOOT
            })
        );
    }

    #[test]
    fn feed_uses_installed_component_id_for_non_z15e_boards() {
        let target = json!({
            "deviceId":"bitmain-s19","boardId":"lab-zynq",
            "boardRevision":"lab","linuxAbi":"lab-armv7"
        });
        let manifest = serde_json::to_vec(&json!({
            "schemaVersion":1,"id":"s19-zynq7000","revision":"1","compatibility":target,
            "kernel":{"path":"kernel.uimg","digest":format!("sha256:{}", "a".repeat(64))},
            "nand":{"capacityBytes":1024,"eraseBlockBytes":128,
                "partitions":[{"name":"system","offsetBytes":0,"sizeBytes":1024}]}
        }))
        .unwrap();
        let template = TemplateRef {
            id: "s19-zynq7000".into(),
            revision: "1".into(),
            digest: manifest_digest(&manifest),
        };
        let installed = verify_installation(
            InstallationRecord {
                schema_version: 1,
                template: template.clone(),
            },
            &manifest,
            BootProof {
                boot_id: BOOT.into(),
                template,
            },
            BOOT.as_bytes(),
        )
        .unwrap();

        let key = SigningKey::from_bytes(&[35; 32]);
        let now = unix_time().unwrap();
        let next_digest = format!("sha256:{}", "b".repeat(64));
        let body = json!({
            "schemaVersion":1,"channel":"rc","sequence":2,"publishedUnix":now-10,"expiresUnix":now+120,
            "release":"11","sha256":"c".repeat(64),"target":target,
            "template":{"id":"s19-zynq7000","revision":"2","digest":next_digest},
            "imageBytes":110,"imageSha256":"d".repeat(64)
        });
        let signed = serde_json::to_string(&envelope(&key, &body)).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for step in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let expected = if step == 0 {
                    "GET /v2/una/firmwares/z15/manifests/rc HTTP/1.1\r\n"
                } else {
                    "GET /v1/board-support/s19-zynq7000/rc.json HTTP/1.1\r\n"
                };
                assert_eq!(line, expected);
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                }
                if step == 0 {
                    write!(
                        stream,
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                } else {
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{signed}",
                        signed.len()
                    )
                    .unwrap();
                }
            }
        });

        let directory = tempfile::tempdir().unwrap();
        let feed = Feed::new(
            &format!("http://{address}"),
            Channel::Rc,
            key.verifying_key(),
            directory.path().into(),
            None,
        )
        .unwrap();
        let offer = feed.latest(&installed).unwrap().unwrap();
        assert_eq!(offer.candidate.template().id, "s19-zynq7000");
        assert_eq!(offer.candidate.template().revision, "2");
        server.join().unwrap();
    }

    #[test]
    fn official_public_https_feed_succeeds_with_webpki_and_rejects_http_or_untrusted_hosts() {
        let key = SigningKey::from_bytes(&[42; 32]).verifying_key();
        let directory = tempfile::tempdir().unwrap();

        assert!(Feed::new(
            "https://hub.unahash.com",
            Channel::Rc,
            key,
            directory.path().into(),
            None,
        )
        .is_ok());
        assert!(Feed::new(
            "https://releases.unahash.com",
            Channel::Stable,
            key,
            directory.path().into(),
            None,
        )
        .is_ok());

        assert!(Feed::new(
            "http://hub.unahash.com",
            Channel::Rc,
            key,
            directory.path().into(),
            None,
        )
        .is_err());

        assert!(Feed::new(
            "https://updates.unahash.com",
            Channel::Rc,
            key,
            directory.path().into(),
            None,
        )
        .is_err());

        assert!(Feed::new(
            "https://evil.example",
            Channel::Rc,
            key,
            directory.path().into(),
            None,
        )
        .is_err());

        assert!(Feed::new(
            "https://10.0.0.1:8443",
            Channel::Rc,
            key,
            directory.path().into(),
            None,
        )
        .is_err());
    }

    #[test]
    fn missing_or_empty_primary_key_falls_back_to_pem_key() {
        let dir = tempfile::tempdir().unwrap();
        let primary = dir.path().join("feed.raw");
        let pem_path = dir.path().join("feed.pem");
        let key = SigningKey::from_bytes(&[77; 32]).verifying_key();
        fs::write(&pem_path, encode_spki_pem(&key)).unwrap();

        // Missing primary key falls back to PEM
        let loaded = load_verifying_key(&primary, &pem_path).unwrap();
        assert_eq!(loaded.as_bytes(), key.as_bytes());

        // Empty (0-byte) primary key also cleanly falls back to PEM
        fs::write(&primary, b"").unwrap();
        let loaded = load_verifying_key(&primary, &pem_path).unwrap();
        assert_eq!(loaded.as_bytes(), key.as_bytes());

        // Whitespace-only primary key also falls back to PEM
        fs::write(&primary, b"   \n").unwrap();
        let loaded = load_verifying_key(&primary, &pem_path).unwrap();
        assert_eq!(loaded.as_bytes(), key.as_bytes());

        // Valid raw 32-byte primary key takes precedence over PEM
        let other = SigningKey::from_bytes(&[88; 32]).verifying_key();
        fs::write(&primary, other.as_bytes()).unwrap();
        let loaded = load_verifying_key(&primary, &pem_path).unwrap();
        assert_eq!(loaded.as_bytes(), other.as_bytes());
    }

    #[test]
    fn oci_hub_manifest_resolves_board_support_blob_and_verifies_digest_and_signature() {
        let target = json!({
            "deviceId":"bitmain-z11","boardId":"lab-zynq",
            "boardRevision":"lab","linuxAbi":"lab-armv7"
        });
        let template_manifest = serde_json::to_vec(&json!({
            "schemaVersion":1,"id":"z11-zynq7000","revision":"1","compatibility":target,
            "kernel":{"path":"kernel.uimg","digest":format!("sha256:{}", "a".repeat(64))},
            "nand":{"capacityBytes":1024,"eraseBlockBytes":128,
                "partitions":[{"name":"system","offsetBytes":0,"sizeBytes":1024}]}
        }))
        .unwrap();
        let template = TemplateRef {
            id: "z11-zynq7000".into(),
            revision: "1".into(),
            digest: manifest_digest(&template_manifest),
        };
        let installed = verify_installation(
            InstallationRecord {
                schema_version: 1,
                template: template.clone(),
            },
            &template_manifest,
            BootProof {
                boot_id: BOOT.into(),
                template,
            },
            BOOT.as_bytes(),
        )
        .unwrap();

        let key = SigningKey::from_bytes(&[55; 32]);
        let now = unix_time().unwrap();
        let next_digest = format!("sha256:{}", "b".repeat(64));
        let body = json!({
            "schemaVersion":1,"channel":"rc","sequence":5,"publishedUnix":now-10,"expiresUnix":now+120,
            "release":"20","sha256":"c".repeat(64),"target":target,
            "template":{"id":"z11-zynq7000","revision":"2","digest":next_digest},
            "imageBytes":110,"imageSha256":"d".repeat(64)
        });
        let blob_bytes = serde_json::to_vec(&envelope(&key, &body)).unwrap();
        let blob_digest = manifest_digest(&blob_bytes);
        let oci_manifest_role = serde_json::to_vec(&json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "layers": [
                {
                    "mediaType": "application/octet-stream",
                    "digest": format!("sha256:{}", "e".repeat(64)),
                    "size": 1024,
                    "annotations": {"org.opencontainers.image.title": "firmware.bin"}
                },
                {
                    "mediaType": "application/json",
                    "digest": blob_digest,
                    "size": blob_bytes.len(),
                    "annotations": {
                        "com.unahash.artifact.role": "v1BoardSupportFile",
                        "org.opencontainers.image.title": "v1-board-support-rc.json"
                    }
                }
            ]
        }))
        .unwrap();
        let oci_manifest_title_only = serde_json::to_vec(&json!({
            "schemaVersion": 2,
            "layers": [
                {
                    "digest": blob_digest,
                    "size": blob_bytes.len(),
                    "annotations": {
                        "org.opencontainers.image.title": "v1-board-support-rc.json"
                    }
                }
            ]
        }))
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let expected_blob_req =
            format!("GET /v2/una/firmwares/z11/blobs/{blob_digest} HTTP/1.1\r\n");
        let role_manifest = oci_manifest_role.clone();
        let title_manifest = oci_manifest_title_only.clone();
        let valid_blob = blob_bytes.clone();
        let server = thread::spawn(move || {
            for step in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut req_line = String::new();
                reader.read_line(&mut req_line).unwrap();
                let mut saw_ua = false;
                let mut saw_oci_accept = false;
                let mut hdr = String::new();
                loop {
                    hdr.clear();
                    assert!(reader.read_line(&mut hdr).unwrap() > 0);
                    if hdr == "\r\n" {
                        break;
                    }
                    let lower = hdr.to_ascii_lowercase();
                    if lower.starts_with("user-agent:") && hdr.contains("una-os-ota/2.0") {
                        saw_ua = true;
                    }
                    if lower.starts_with("accept:")
                        && hdr.contains("application/vnd.oci.image.manifest.v1+json")
                    {
                        saw_oci_accept = true;
                    }
                }
                assert!(saw_ua, "missing User-Agent on step {step}");
                let payload = match step {
                    0 => {
                        assert_eq!(
                            req_line,
                            "GET /v2/una/firmwares/z11/manifests/rc HTTP/1.1\r\n"
                        );
                        assert!(saw_oci_accept);
                        role_manifest.clone()
                    }
                    1 => {
                        assert_eq!(req_line, expected_blob_req);
                        valid_blob.clone()
                    }
                    2 => {
                        assert_eq!(
                            req_line,
                            "GET /v2/una/firmwares/z11/manifests/rc HTTP/1.1\r\n"
                        );
                        title_manifest.clone()
                    }
                    3 => {
                        assert_eq!(req_line, expected_blob_req);
                        valid_blob.clone()
                    }
                    4 => {
                        assert_eq!(
                            req_line,
                            "GET /v2/una/firmwares/z11/manifests/rc HTTP/1.1\r\n"
                        );
                        role_manifest.clone()
                    }
                    5 => {
                        assert_eq!(req_line, expected_blob_req);
                        b"{\"tampered\":true}".to_vec()
                    }
                    _ => unreachable!(),
                };
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                )
                .unwrap();
                stream.write_all(&payload).unwrap();
            }
        });

        let directory = tempfile::tempdir().unwrap();
        let feed = Feed::new(
            &format!("http://{address}"),
            Channel::Rc,
            key.verifying_key(),
            directory.path().into(),
            None,
        )
        .unwrap();

        // 1. Role annotation match succeeds
        let offer = feed.latest(&installed).unwrap().unwrap();
        assert_eq!(offer.candidate.template().id, "z11-zynq7000");
        assert_eq!(offer.candidate.template().revision, "2");
        assert_eq!(offer.candidate.native_release().release, "20");

        // 2. Fallback org.opencontainers.image.title match succeeds
        let offer2 = feed.latest(&installed).unwrap().unwrap();
        assert_eq!(offer2.candidate.template().revision, "2");

        // 3. Digest mismatch on blob is rejected
        assert!(feed.latest(&installed).is_err());

        server.join().unwrap();
    }
}
