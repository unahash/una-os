<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/banner-light.svg" />
    <img alt="UNA OS — Open-Source Web UI, Telemetry Backend &amp; On-Device Runtime" src="docs/assets/banner-dark.svg" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://github.com/unahash/una-os/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/unahash/una-os/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-be3f1c?style=flat-square" /></a>
  <a href="rust-toolchain.toml"><img alt="Rust 1.100+" src="https://img.shields.io/badge/rust-1.100%2B-16202b?style=flat-square" /></a>
  <a href="https://unahash.com"><img alt="Website" src="https://img.shields.io/badge/web-unahash.com-18322a?style=flat-square" /></a>
  <a href="https://docs.unahash.com"><img alt="Docs" src="https://img.shields.io/badge/docs-docs.unahash.com-252036?style=flat-square" /></a>
</p>

Open-source operating system web interface, telemetry backend, and on-device service supervisor for UNA-powered ASIC miners.

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arch-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/arch-light.svg" />
    <img alt="UNA OS Process Isolation and Loopback Trust Boundary" src="docs/assets/arch-dark.svg" width="100%" />
  </picture>
</p>

## Workspace Layout

| Crate | Binary | Purpose |
| :--- | :--- | :--- |
| [`crates/miner-ui`](crates/miner-ui) | `una-ui` | Browser UI (embedded static assets, 9 locales) and allowlisted same-origin API reverse proxy |
| [`crates/miner-web`](crates/miner-web) | `una-backend` | Overview telemetry backend, pool configuration proxy, and signed board-support OTA coordinator |
| [`crates/una-runtime`](crates/una-runtime) | `una-runtime` | On-device service supervisor, boot proof verification, and kernel RNG initialization |
| [`ci/contract`](ci/contract) | *(tests only)* | End-to-end HTTP boundary, locale parity, and browser JavaScript contract test suite |

Shared wire contracts, Ed25519 verification helpers, channel types, and boot-proof schemas live in [`unahash/una-libs`](https://github.com/unahash/una-libs) (`MPL-2.0`).

## Security & Verification Highlights

- **Memory safety:** All three service binaries (`miner-ui`, `miner-web`, `una-runtime`) enforce `#![forbid(unsafe_code)]`.
- **Boundary & CSRF isolation:** `una-ui` proxies only allowlisted public routes (`/api/v1/*`, plus `/api/demo/*` only when `UNA_DEMO_OPERATING=1`) and never exposes `/api/internal/*`. `una-backend` binds to `127.0.0.1` by default, validates request origins, and forwards loopback Basic Auth and CSRF tokens to the on-device board agent.
- **Strict Ed25519 OTA verification:** Board-support offers, artifacts, and boot proofs are verified with Ed25519 signatures via `una-libs`, confirming target selection only after guest boot.
- **Full localization parity:** 9 languages (`en`, `zh-Hans`, `hi`, `es`, `ar` RTL, `fr`, `bn`, `pt`, `ru`) covering `/overview/summary`, `/overview/hashboards`, `/overview/profiles`, `/overview/pools`, `/overview/hardware`, `/overview/system`, and `/overview/components`, guarded by automated contract tests.

## Building and Testing

The workspace pins Rust `1.100.1` via [`rust-toolchain.toml`](rust-toolchain.toml).

```sh
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```

## Quick Start

### Running the services locally

`una-ui` listens on `:8080` and proxies allowlisted API routes to `BACKEND_URL` (default `http://backend:8080`). `una-backend` binds `127.0.0.1:8080` by default. Run both on separate loopback ports on a single host:

```sh
LISTEN_ADDR=127.0.0.1:8081 UNA_PROVIDERS_DIR=/var/lib/una/providers cargo run --bin una-backend
LISTEN_ADDR=127.0.0.1:8080 BACKEND_URL=http://127.0.0.1:8081 cargo run --bin una-ui
```

### Origin validation and reverse proxies

- On local hardware, `miner-web` listens on loopback (`127.0.0.1`) and trusts `X-Una-Proxy-Host` only from loopback peers (or explicitly listed `UNA_TRUSTED_PROXIES` IPs).
- When deploying behind an external TLS-terminating reverse proxy (such as Nginx, Caddy, or Cloudflare Tunnel), configure an explicit exact origin (`UNA_BOARD_SUPPORT_ORIGIN=https://miner.example.com`) instead of `same-host`.

### Preview Mode

[`compose.yaml`](compose.yaml) builds the `ui` and `backend` targets from [`Dockerfile`](Dockerfile) and runs the backend on an internal container network with `UNA_MODE=preview`. Set `UNA_FIRMWARE_PREVIEW_URL` to an internal HTTP provider serving `GET /v1/summary`, or use `?scenario=empty` and `?scenario=error` to inspect empty and error states.

## License

UNA OS is licensed under the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`). See [`LICENSE`](LICENSE) for the full license text.

---

## UNAHASH Open-Source Ecosystem

| Repository | Description | License |
| :--- | :--- | :--- |
| [`unahash/una-os`](https://github.com/unahash/una-os) | Mining OS Web UI, Telemetry Backend & On-Device Runtime | `AGPL-3.0-only` |
| [`unahash/una-flash`](https://github.com/unahash/una-flash) | Cross-Platform Installer & Ed25519 Release Verifier | `AGPL-3.0-only` |
| [`unahash/una-libs`](https://github.com/unahash/una-libs) | Shared Rust Contracts, SV2 Wire (`ext 0x5343`), Equihash, Stratum & MTD | `MPL-2.0` |
| [`unahash/una-axe`](https://github.com/unahash/una-axe) | Bitaxe / NerdQAxe++ ESP32-S3 Firmware | `GPL-3.0-or-later` |

[Website](https://unahash.com) · [Documentation](https://docs.unahash.com) · [Releases](https://releases.unahash.com) · [Hub](https://hub.unahash.com)
