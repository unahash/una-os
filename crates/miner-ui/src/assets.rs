// SPDX-License-Identifier: AGPL-3.0-only
//! Embedded assets follow the route and MIME lookup in miner-web's assets.rs.

use crate::locales::{self, Catalog, Language};
use askama::Template;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
const QUERY_VALUE: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

pub const SUMMARY: &str = "/overview/summary";
pub const HASHBOARDS: &str = "/overview/hashboards";
pub const PROFILES: &str = "/overview/profiles";
pub const POOLS: &str = "/overview/pools";
pub const SCHEDULE: &str = "/overview/schedule";
pub const HARDWARE: &str = "/overview/hardware";
pub const COOLING: &str = "/overview/cooling";
pub const SCANNER: &str = "/overview/scanner";
pub const STABILIZATION: &str = "/overview/stabilization";
pub const DEBUG: &str = "/overview/debug";
pub const SYSTEM: &str = "/overview/system";
pub const USERS: &str = "/overview/users";
pub const COMPONENTS: &str = "/overview/components";

pub fn is_view(path: &str) -> bool {
    matches!(
        path,
        SUMMARY
            | HASHBOARDS
            | PROFILES
            | POOLS
            | SCHEDULE
            | HARDWARE
            | COOLING
            | SCANNER
            | STABILIZATION
            | DEBUG
            | SYSTEM
            | USERS
            | COMPONENTS
    )
}

pub fn get(path: &str) -> Option<(&'static str, &'static [u8])> {
    Some(match path {
        "/style.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../ui/web/style.css"),
        ),
        "/interface.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../ui/web/interface.css"),
        ),
        "/app.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/app.js"),
        ),
        "/boards.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/boards.js"),
        ),
        "/history.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/history.js"),
        ),
        "/operating.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/operating.js"),
        ),
        "/scanner.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/scanner.js"),
        ),
        "/stabilization.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/stabilization.js"),
        ),
        "/services.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/services.js"),
        ),
        "/debug.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/debug.js"),
        ),
        "/common.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/common.js"),
        ),
        "/theme.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../ui/web/theme.js"),
        ),
        "/app.webmanifest" => (
            "application/manifest+json",
            include_bytes!("../../../ui/web/app.webmanifest"),
        ),
        "/favicon.svg" => (
            "image/svg+xml; charset=utf-8",
            include_bytes!("../../../ui/web/favicon.svg"),
        ),
        "/favicon.ico" => ("image/png", include_bytes!("../../../ui/web/icon-192.png")),
        "/icon-192.png" => ("image/png", include_bytes!("../../../ui/web/icon-192.png")),
        "/icon-512.png" => ("image/png", include_bytes!("../../../ui/web/icon-512.png")),
        _ => return None,
    })
}

pub struct PageOptions {
    pub language: &'static Language,
    pub explicit_language: bool,
    pub query: String,
}

impl PageOptions {
    pub fn new(query: Option<&str>, preference: Option<&str>) -> Self {
        let parameters = || form_urlencoded::parse(query.unwrap_or("").as_bytes());
        let requested = parameters()
            .find(|(key, _)| key == "lang")
            .map(|(_, value)| value);
        let explicit = requested.as_deref().and_then(locales::find);
        let selected = match requested {
            Some(_) => explicit,
            None => preference.and_then(locales::find),
        };
        let mut query = String::new();
        if let Some((_, value)) = parameters().find(|(key, _)| key == "scenario") {
            if !value.is_empty() {
                let escaped = utf8_percent_encode(&value, QUERY_VALUE).to_string();
                query = format!("?scenario={}", escaped.replace("%20", "+"));
            }
        }
        let language = selected.unwrap_or_else(locales::english);
        if selected.is_some() || requested.is_some() {
            query.push(if query.is_empty() { '?' } else { '&' });
            query.push_str("lang=");
            query.push_str(language.tag);
        }
        Self {
            language,
            explicit_language: explicit.is_some(),
            query,
        }
    }
}

#[derive(Template)]
#[template(path = "index.html")]
struct Overview {
    view: &'static str,
    summary: bool,
    hashboards: bool,
    profiles: bool,
    pools: bool,
    schedule: bool,
    hardware: bool,
    cooling: bool,
    scanner: bool,
    stabilization: bool,
    debug: bool,
    hardware_group: bool,
    system: bool,
    users: bool,
    system_group: bool,
    components: bool,
    overview: bool,
    operating: bool,
    demo_operating: bool,
    title: &'static str,
    description: &'static str,
    language: &'static Language,
    languages: &'static [Language],
    catalog: &'static Catalog,
    summary_api: &'static str,
    hashboards_api: &'static str,
    summary_link: String,
    hashboards_link: String,
    profiles_link: String,
    pools_link: String,
    schedule_link: String,
    hardware_link: String,
    cooling_link: String,
    scanner_link: String,
    stabilization_link: String,
    debug_link: String,
    system_link: String,
    users_link: String,
    components_link: String,
    components_catalog_link: String,
    components_updates_link: String,
    components_ssh_link: String,
}

pub fn render(path: &str, options: &PageOptions, demo_operating: bool) -> askama::Result<String> {
    let (view, title_key, description_key) = match path {
        HASHBOARDS => ("hashboards", "hashboards", "hashboardsDescription"),
        PROFILES => ("profiles", "profiles", "profilesDescription"),
        POOLS => ("pools", "pools", "poolsDescription"),
        SCHEDULE => ("schedule", "scheduleTitle", "scheduleDescription"),
        HARDWARE => ("hardware", "hardware", "hardwareDescription"),
        COOLING => ("cooling", "coolingTitle", "coolingDescription"),
        SCANNER => ("scanner", "scannerTitle", "scannerDescription"),
        STABILIZATION => (
            "stabilization",
            "stabilizationTitle",
            "stabilizationDescription",
        ),
        DEBUG => ("debug", "debugTitle", "debugDescription"),
        SYSTEM => ("system", "system", "systemDescription"),
        USERS => ("users", "usersTitle", "usersDescription"),
        COMPONENTS => (
            "components",
            "componentCatalog",
            "componentCatalogDescription",
        ),
        _ => ("summary", "overviewTitle", "summaryDescription"),
    };
    let catalog = options.language.catalog();
    let query = &options.query;
    Overview {
        view,
        summary: path == SUMMARY,
        hashboards: path == HASHBOARDS,
        profiles: path == PROFILES,
        pools: path == POOLS,
        schedule: path == SCHEDULE,
        hardware: path == HARDWARE,
        cooling: path == COOLING,
        scanner: path == SCANNER,
        stabilization: path == STABILIZATION,
        debug: path == DEBUG,
        hardware_group: matches!(path, HARDWARE | COOLING | SCANNER | STABILIZATION | DEBUG),
        system: path == SYSTEM,
        users: path == USERS,
        system_group: matches!(path, SYSTEM | USERS),
        components: path == COMPONENTS,
        overview: matches!(path, SUMMARY | HASHBOARDS),
        operating: matches!(path, PROFILES | POOLS | SCHEDULE),
        demo_operating,
        title: catalog.get(title_key),
        description: catalog.get(description_key),
        language: options.language,
        languages: &locales::LANGUAGES,
        catalog,
        summary_api: "/api/v1/overview/summary",
        hashboards_api: "/api/v1/overview/hashboards",
        summary_link: format!("{SUMMARY}{query}"),
        hashboards_link: format!("{HASHBOARDS}{query}"),
        profiles_link: format!("{PROFILES}{query}"),
        pools_link: format!("{POOLS}{query}"),
        schedule_link: format!("{SCHEDULE}{query}"),
        hardware_link: format!("{HARDWARE}{query}"),
        cooling_link: format!("{COOLING}{query}"),
        scanner_link: format!("{SCANNER}{query}"),
        stabilization_link: format!("{STABILIZATION}{query}"),
        debug_link: format!("{DEBUG}{query}"),
        system_link: format!("{SYSTEM}{query}"),
        users_link: format!("{USERS}{query}"),
        components_link: format!("{COMPONENTS}{query}"),
        components_catalog_link: format!(
            "{COMPONENTS}{query}{}tab=catalog",
            if query.is_empty() { "?" } else { "&" }
        ),
        components_updates_link: format!(
            "{COMPONENTS}{query}{}tab=updates",
            if query.is_empty() { "?" } else { "&" }
        ),
        components_ssh_link: format!(
            "{COMPONENTS}{query}{}tab=ssh",
            if query.is_empty() { "?" } else { "&" }
        ),
    }
    .render()
}
