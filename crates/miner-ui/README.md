# UNA OS overview UI (`miner-ui`)

`una-ui` serves the embedded `ui/web` static assets, renders localized overview pages with Askama, and acts as an allowlisted same-origin reverse proxy to the backend service.

## Configuration

- `LISTEN_ADDR`: listener address (default `:8080`).
- `BACKEND_URL`: private backend HTTP or HTTPS origin (default `http://backend:8080`). HTTPS uses the operating system's trusted roots and standard hostname verification.
- `UNA_DEMO_OPERATING`: set to `1` to enable the `/api/demo/*` operating profile proxy routes and UI controls.

Only `/api/v1/*` (and `/api/demo/*` when `UNA_DEMO_OPERATING=1`) are forwarded to the backend. Internal backend routes (`/api/internal/*`) return `404 Not Found`.

## Languages

`ui/web/locales` ships catalogs for 9 languages (`en`, `zh-Hans`, `hi`, `es`, `ar`, `fr`, `bn`, `pt`, `ru`). English is the default and fallback. An explicit `lang` query parameter selects the locale and stores the preference in an `/overview`-scoped `HttpOnly; SameSite=Lax` cookie. Arabic uses right-to-left layout.
