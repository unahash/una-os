// SPDX-License-Identifier: AGPL-3.0-only
//! The firmware preview is a private, read-only source of aggregate observations.

use crate::source::read_bounded;
use serde::{Deserialize, Serialize};
use serde_json::Number;
use std::{
    collections::HashSet,
    io,
    time::{Duration, SystemTime},
};
use time::{
    format_description::well_known::Rfc3339, Duration as TimeDelta, OffsetDateTime, UtcOffset,
};
use una_libs::contract::{Metric, Scalar, Source, Summary, Widget, SOURCE_SOLUTION};
use ureq::{http::Uri, Agent};

const MAX_OBSERVATION_BYTES: u64 = 8192;
const SUMMARY_PATH: &str = "/v1/summary";

pub struct Preview {
    source: Option<String>,
    agent: Agent,
    pub revision: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Observation {
    observed_at: String,
    metrics: Vec<Reading>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reading {
    id: String,
    value: Option<Number>,
    #[serde(default)]
    unit: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSummary {
    #[serde(flatten)]
    summary: Summary,
    observed_at: String,
}

impl Preview {
    pub fn new(origin: Option<String>, revision: Option<String>) -> io::Result<Self> {
        let source = origin
            .filter(|origin| !origin.is_empty())
            .map(|origin| {
                let invalid_origin =
                    || io::Error::other("UNA_FIRMWARE_PREVIEW_URL must be a private HTTP origin");
                let uri: Uri = origin.parse().map_err(|_| invalid_origin())?;
                if uri.scheme_str() != Some("http")
                    || uri
                        .authority()
                        .is_none_or(|value| value.host().is_empty() || value.as_str().contains('@'))
                    || uri.path() != "/"
                    || uri.query().is_some()
                    || origin.contains('#')
                {
                    return Err(invalid_origin());
                }
                Ok(format!("{}{SUMMARY_PATH}", origin.trim_end_matches('/')))
            })
            .transpose()?;
        let revision = revision.filter(|value| !value.is_empty());
        if revision
            .as_ref()
            .is_some_and(|value| !value.bytes().all(|byte| byte.is_ascii_graphic()))
        {
            return Err(io::Error::other("invalid UNA_PREVIEW_REVISION"));
        }
        let agent = Agent::config_builder()
            .proxy(None)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(2)))
            .build()
            .new_agent();
        Ok(Self {
            source,
            agent,
            revision,
        })
    }

    pub fn summary(&self) -> io::Result<PreviewSummary> {
        let source = self
            .source
            .as_deref()
            .ok_or_else(|| io::Error::other("firmware preview is not configured"))?;
        let mut response = self
            .agent
            .get(source)
            .header("Accept", "application/json")
            .call()
            .map_err(io::Error::other)?;
        if response.status() != 200 {
            return Err(io::Error::other("firmware returned a non-success response"));
        }
        let bytes = read_bounded(response.body_mut().as_reader(), MAX_OBSERVATION_BYTES)?;
        let observation: Observation = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        public_summary(observation)
    }
}

fn public_summary(observation: Observation) -> io::Result<PreviewSummary> {
    let observed = OffsetDateTime::parse(&observation.observed_at, &Rfc3339)
        .map_err(io::Error::other)?
        .to_offset(UtcOffset::UTC);
    let now = OffsetDateTime::from(SystemTime::now());
    let age = now - observed;
    if age < TimeDelta::seconds(-2) || age > TimeDelta::seconds(15) {
        return Err(io::Error::other(
            "firmware observation is stale or in the future",
        ));
    }
    let mut metrics = Vec::new();
    let mut seen = HashSet::new();
    for reading in observation.metrics {
        let (label, dimensionless) = match reading.id.as_str() {
            "board-temperature-max" => ("Maximum board temperature", false),
            "hashrate" => ("Hashrate", false),
            "power" => ("Power consumption", false),
            "max-chip-temperature" => ("Chip temperature", false),
            "peak-chip-temperature" => ("Peak chip temperature", false),
            "accepted-shares" => ("Accepted shares", true),
            "rejected-shares" => ("Rejected shares", true),
            "uptime" => ("Uptime", false),
            "time-remaining" => ("Time remaining", false),
            _ => continue,
        };
        let Some(value) = reading.value else {
            continue;
        };
        if !dimensionless && reading.unit.trim().is_empty() {
            continue;
        }
        if !seen.insert(reading.id.clone()) {
            return Err(io::Error::other("duplicate firmware reading"));
        }
        metrics.push(Metric {
            id: reading.id,
            label: label.to_owned(),
            value: Scalar::Number(value),
            unit: reading.unit,
        });
    }
    let mut summary = Summary::default();
    if !metrics.is_empty() {
        summary.widgets.push(Widget {
            source: Source {
                kind: SOURCE_SOLUTION.to_owned(),
                id: "firmware-preview".to_owned(),
                name: "UNA Firmware".to_owned(),
            },
            id: "status".to_owned(),
            title: "Miner summary".to_owned(),
            metrics,
        });
    }
    Ok(PreviewSummary {
        summary,
        observed_at: observed.format(&Rfc3339).map_err(io::Error::other)?,
    })
}
