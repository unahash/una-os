// SPDX-License-Identifier: AGPL-3.0-only
//! Runtime helpers for UNA OS kernel RNG initialization on production hardware and QEMU fixtures.
#![deny(unsafe_op_in_unsafe_fn)]

use anyhow::{bail, Context, Result};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::Path,
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

pub const QEMU_FIXTURE_MARKER: &str = "/proc/device-tree/una,qemu-fixture";
pub const DEFAULT_RANDOM_SEED_PATH: &str = "/config/una/random-seed";

const SEED_BYTES: usize = 64;
const MAX_PERSISTED_SEED_BYTES: u64 = 4096;
const PRODUCTION_RNG_WAIT: Duration = Duration::from_secs(30);
const PRODUCTION_RNG_POLL: Duration = Duration::from_millis(100);

#[cfg(target_os = "linux")]
const BOOT_ID: &str = "/proc/sys/kernel/random/boot_id";
#[cfg(target_os = "linux")]
const MAX_SEED_ATTEMPTS: usize = 4;
#[cfg(target_os = "linux")]
const CREDITED_BITS: i32 = 512;

/// Mirror of the head of Linux `struct rand_pool_info` followed by a 64-byte pool buffer.
#[cfg(target_os = "linux")]
#[repr(C)]
struct RandPoolInfo {
    entropy_count: i32,
    buf_size: i32,
    buf: [u8; SEED_BYTES],
}

// `RNDADDENTROPY` is `_IOW('R', 0x03, int[2])` in `<linux/random.h>`: the encoded size is the
// two leading ints, not the whole variable-length structure.
#[cfg(target_os = "linux")]
nix::ioctl_write_ptr!(rnd_add_entropy, b'R', 0x03, [i32; 2]);

/// Returns `true` only inside an isolated QEMU test guest exposing the fixture device-tree node.
pub fn is_qemu_fixture_at(marker: &Path) -> bool {
    marker.exists()
}

/// Returns `true` when running inside an isolated QEMU fixture guest.
pub fn is_qemu_fixture() -> bool {
    is_qemu_fixture_at(Path::new(QEMU_FIXTURE_MARKER))
}

/// Returns whether the Linux kernel CSPRNG serving `getrandom(2)` is initialized (never blocks).
#[cfg(target_os = "linux")]
fn nonblocking_pool_ready() -> bool {
    let mut byte = [0u8; 1];
    // SAFETY: `byte` is a valid 1-byte writable buffer and `GRND_NONBLOCK` (1)
    // never blocks; `SYS_getrandom` returns 1 when the kernel CRNG is initialized
    // or -1 with EAGAIN when the pool is still uninitialized.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_getrandom,
            byte.as_mut_ptr(),
            byte.len(),
            1 as libc::c_uint,
        )
    };
    rc == 1
}

#[cfg(not(target_os = "linux"))]
fn nonblocking_pool_ready() -> bool {
    true
}

/// Fills `buf` from the initialized kernel CSPRNG without blocking or crediting fake entropy.
#[cfg(target_os = "linux")]
fn fill_kernel_random(buf: &mut [u8]) -> Result<()> {
    let mut offset = 0;
    while offset < buf.len() {
        let remaining = &mut buf[offset..];
        // SAFETY: `remaining` is a valid writable slice of length `remaining.len()`;
        // flags = 0 requests bytes from the initialized CSPRNG.
        let rc = unsafe {
            libc::syscall(
                libc::SYS_getrandom,
                remaining.as_mut_ptr(),
                remaining.len(),
                0 as libc::c_uint,
            )
        };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err).context("getrandom(2) failed");
        }
        if rc == 0 {
            bail!("getrandom(2) returned 0 bytes");
        }
        offset += rc as usize;
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn fill_kernel_random(buf: &mut [u8]) -> Result<()> {
    File::open("/dev/urandom")
        .context("open /dev/urandom")?
        .read_exact(buf)
        .context("read /dev/urandom")
}

/// Production-hardware RNG initialization: NEVER calls `ioctl(RNDADDENTROPY)` and NEVER credits
/// fake entropy bits.
///
/// 1. If a persistent random seed exists at `seed_path`, writes it to `/dev/urandom` (which mixes
///    the seed into the kernel pool without crediting entropy bits).
/// 2. Waits safely for the kernel CSPRNG to initialize from genuine hardware entropy sources.
/// 3. Once initialized, atomically persists a fresh `0600` random seed for the next boot.
pub fn seed_production_rng(seed_path: &Path) -> Result<()> {
    seed_production_rng_with_timeout(seed_path, Path::new("/dev/urandom"), PRODUCTION_RNG_WAIT)
}

fn seed_production_rng_with_timeout(
    seed_path: &Path,
    urandom_path: &Path,
    wait_timeout: Duration,
) -> Result<()> {
    if let Some(existing_seed) = read_persisted_seed(seed_path)? {
        mix_seed_without_crediting(urandom_path, &existing_seed).with_context(|| {
            format!(
                "mix persistent random seed from {} into {}",
                seed_path.display(),
                urandom_path.display()
            )
        })?;
    }

    let deadline = Instant::now() + wait_timeout;
    while !nonblocking_pool_ready() {
        if Instant::now() >= deadline {
            eprintln!(
                "UNA_RUNTIME_RNG_ERROR: kernel CSPRNG did not initialize within {}s",
                wait_timeout.as_secs()
            );
            bail!(
                "kernel CSPRNG did not initialize within {}s",
                wait_timeout.as_secs()
            );
        }
        thread::sleep(PRODUCTION_RNG_POLL);
    }

    let mut fresh = [0u8; SEED_BYTES];
    fill_kernel_random(&mut fresh).context("read fresh random seed from kernel CSPRNG")?;
    persist_seed_file(seed_path, &fresh)
        .with_context(|| format!("persist refreshed random seed to {}", seed_path.display()))?;
    Ok(())
}

fn read_persisted_seed(seed_path: &Path) -> Result<Option<Vec<u8>>> {
    let file = match File::open(seed_path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            eprintln!(
                "UNA_RUNTIME_RNG_ERROR: failed to open seed {}: {error}",
                seed_path.display()
            );
            return Err(error)
                .with_context(|| format!("open persistent random seed {}", seed_path.display()));
        }
    };
    let meta = file.metadata()?;
    if !meta.is_file() {
        bail!(
            "persistent random seed {} must be a regular file",
            seed_path.display()
        );
    }
    let mut bytes = Vec::new();
    file.take(MAX_PERSISTED_SEED_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_PERSISTED_SEED_BYTES {
        bail!(
            "persistent random seed {} exceeds size limit",
            seed_path.display()
        );
    }
    if bytes.is_empty() {
        return Ok(None);
    }
    Ok(Some(bytes))
}

/// Writes `seed` to `/dev/urandom` via plain `write(2)` — mixes into the kernel pool WITHOUT
/// crediting fake entropy bits.
fn mix_seed_without_crediting(urandom_path: &Path, seed: &[u8]) -> Result<()> {
    let mut device = OpenOptions::new()
        .write(true)
        .open(urandom_path)
        .with_context(|| format!("open {} for seed mixing", urandom_path.display()))?;
    device.write_all(seed)?;
    Ok(())
}

fn persist_seed_file(seed_path: &Path, seed: &[u8]) -> Result<()> {
    let parent = seed_path
        .parent()
        .with_context(|| format!("missing parent directory for {}", seed_path.display()))?;
    fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    #[cfg(unix)]
    temporary
        .as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    temporary.write_all(seed)?;
    temporary.as_file().sync_all()?;
    temporary.persist(seed_path)?;
    File::open(parent)?.sync_all()?;
    Ok(())
}

/// Isolated QEMU test-fixture RNG seeding.
///
/// Strictly refuses to invoke `ioctl(RNDADDENTROPY)` unless `/proc/device-tree/una,qemu-fixture`
/// is present. Never call this in production mode on real hardware.
pub fn seed_qemu_fixture_rng() -> Result<()> {
    seed_qemu_fixture_rng_with_marker(Path::new(QEMU_FIXTURE_MARKER))
}

pub fn seed_qemu_fixture_rng_with_marker(marker: &Path) -> Result<()> {
    if !is_qemu_fixture_at(marker) {
        eprintln!(
            "UNA_RUNTIME_RNG_ERROR: refusing RNDADDENTROPY outside QEMU fixture (missing {})",
            marker.display()
        );
        bail!(
            "RNDADDENTROPY is restricted to isolated QEMU fixtures ({} not found)",
            marker.display()
        );
    }
    #[cfg(target_os = "linux")]
    {
        for _ in 0..MAX_SEED_ATTEMPTS {
            if nonblocking_pool_ready() {
                return Ok(());
            }
            credit_qemu_fixture_entropy()?;
            let mut drain = [0u8; 32];
            File::open("/dev/urandom")
                .context("open /dev/urandom")?
                .read_exact(&mut drain)
                .context("drain /dev/urandom")?;
        }
        if nonblocking_pool_ready() {
            return Ok(());
        }
        eprintln!(
            "UNA_RUNTIME_RNG_ERROR: kernel nonblocking_pool still uninitialized after {MAX_SEED_ATTEMPTS} QEMU seed attempts"
        );
        bail!(
            "kernel RNG nonblocking pool did not initialize after {MAX_SEED_ATTEMPTS} QEMU seed attempts"
        );
    }
    #[cfg(not(target_os = "linux"))]
    {
        bail!("QEMU fixture RNDADDENTROPY seeding is only supported on Linux");
    }
}

#[cfg(target_os = "linux")]
fn credit_qemu_fixture_entropy() -> Result<()> {
    use sha2::{Digest, Sha256};
    use std::os::fd::AsRawFd;
    use std::time::{SystemTime, UNIX_EPOCH};

    let mut urandom = [0u8; SEED_BYTES];
    File::open("/dev/urandom")
        .context("open /dev/urandom")?
        .read_exact(&mut urandom)
        .context("read /dev/urandom")?;
    let boot_id = fs::read(BOOT_ID).unwrap_or_default();
    let stat = fs::read("/proc/stat").unwrap_or_default();
    let wall = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let mono = Instant::now();
    let mut buf = [0u8; SEED_BYTES];
    for (index, label) in [&b"una-seed-0"[..], &b"una-seed-1"[..]].iter().enumerate() {
        let mut hash = Sha256::new();
        hash.update(label);
        hash.update(urandom);
        hash.update(&boot_id);
        hash.update(wall.to_le_bytes());
        hash.update(format!("{mono:?}").as_bytes());
        hash.update(&stat);
        buf[index * 32..(index + 1) * 32].copy_from_slice(&hash.finalize());
    }

    let info = RandPoolInfo {
        entropy_count: CREDITED_BITS,
        buf_size: SEED_BYTES as i32,
        buf,
    };
    let device = OpenOptions::new()
        .write(true)
        .open("/dev/urandom")
        .context("open /dev/urandom for writing")?;
    // SAFETY: Linux declares `struct rand_pool_info { int entropy_count; int buf_size; __u32 buf[]; }`
    // with a flexible array member, and the ioctl number encodes only the two leading ints. `info`
    // is a `repr(C)` struct that begins with exactly those two ints and is followed by `buf_size`
    // (64) initialized bytes, so the kernel reads only memory owned by `info`. The fd is open.
    unsafe {
        rnd_add_entropy(
            device.as_raw_fd(),
            (&info as *const RandPoolInfo).cast::<[i32; 2]>(),
        )
    }
    .context("RNDADDENTROPY on /dev/urandom")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nonblocking_pool_ready_on_host() {
        assert!(nonblocking_pool_ready());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rndaddentropy_matches_linux_abi() {
        assert_eq!(
            nix::request_code_write!(b'R', 0x03, std::mem::size_of::<[i32; 2]>()) as u64,
            0x4008_5203
        );
        assert_eq!(std::mem::offset_of!(RandPoolInfo, buf), 8);
        assert_eq!(std::mem::size_of::<RandPoolInfo>(), 72);
    }

    #[test]
    fn qemu_fixture_rng_refuses_to_run_without_device_tree_marker() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("una,qemu-fixture");
        assert!(!is_qemu_fixture_at(&missing));
        assert!(seed_qemu_fixture_rng_with_marker(&missing).is_err());

        fs::write(&missing, b"1").unwrap();
        assert!(is_qemu_fixture_at(&missing));
        assert!(seed_qemu_fixture_rng_with_marker(&missing).is_ok());
    }

    #[test]
    fn production_rng_mixes_existing_seed_and_persists_0600_fresh_seed() {
        let dir = tempfile::tempdir().unwrap();
        let seed_path = dir.path().join("random-seed");
        let fake_urandom = dir.path().join("fake-urandom");
        fs::write(&fake_urandom, b"").unwrap();

        // First boot: no existing seed yet -> persists fresh 64-byte 0600 seed
        seed_production_rng_with_timeout(&seed_path, &fake_urandom, Duration::from_secs(1))
            .unwrap();
        let first_seed = fs::read(&seed_path).unwrap();
        assert_eq!(first_seed.len(), SEED_BYTES);
        #[cfg(unix)]
        {
            let mode = fs::metadata(&seed_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert!(fs::read(&fake_urandom).unwrap().is_empty());

        // Second boot: mixes previous seed into urandom without ioctl and refreshes seed
        seed_production_rng_with_timeout(&seed_path, &fake_urandom, Duration::from_secs(1))
            .unwrap();
        assert_eq!(fs::read(&fake_urandom).unwrap(), first_seed);
        let second_seed = fs::read(&seed_path).unwrap();
        assert_eq!(second_seed.len(), SEED_BYTES);
        assert_ne!(second_seed, first_seed);
    }
}
