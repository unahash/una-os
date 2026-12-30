# UNA OS overview and board-support backend (`miner-web`)

`miner-web` (binary `una-backend`) serves the UNA OS HTTP API:

- `GET`/`HEAD` `/healthz`, `/api/v1/overview/summary`, and `/api/v1/overview/hashboards`
- `GET`/`HEAD`/`POST` `/api/v1/pools` (authenticated loopback proxy to the board-support agent)
- `GET`/`HEAD` `/api/v1/catalog/board-support` and `POST` `/api/v1/catalog/board-support/{apply,reboot}` (signed Ed25519 board-support OTA coordinator)
- Opt-in `/api/demo/operating{,/select,/apply}` for isolated demo guests

## Configuration

- `LISTEN_ADDR`: listener address (default `127.0.0.1:8080`; `:port` shorthand binds `127.0.0.1:port`).
- `UNA_MODE`: `production` (default, reads provider JSON from `UNA_PROVIDERS_DIR`) or `preview` (reads aggregate observations from `UNA_FIRMWARE_PREVIEW_URL`).
- `UNA_WIDGET_MAX_AGE_SECONDS`: optional positive integer expiring stale on-disk widget contributions.
- `UNA_TRUSTED_PROXIES`: optional comma-separated IP addresses allowed to supply `X-Una-Proxy-Host` in addition to loopback peers.
- `UNA_BOARD_SUPPORT_FEED_KEY`, `UNA_BOARD_SUPPORT_FEED_KEY_PEM`, `UNA_BOARD_SUPPORT_FEED_CA`, `UNA_BOARD_SUPPORT_DIR`: optional path overrides for feed verification keys, custom lab CA, and state directory.
