// SPDX-License-Identifier: AGPL-3.0-only
//! Bounded observation reads from miner-platform and miner-metrics.

use serde::de::DeserializeOwned;
use std::{
    fs::File,
    io::{self, Read},
    path::Path,
    time::Duration,
};

pub fn read_bounded(reader: impl Read, maximum: u64) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(maximum.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > maximum {
        return Err(io::Error::other("source exceeds size limit"));
    }
    Ok(bytes)
}

pub fn read_json<T: DeserializeOwned>(
    path: &Path,
    maximum: u64,
    max_age: Option<Duration>,
) -> io::Result<T> {
    let not_regular =
        || io::Error::new(io::ErrorKind::InvalidData, "source must be a regular file");
    if !path.metadata()?.is_file() {
        return Err(not_regular());
    }
    // Providers may replace the path atomically while it is being read.
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(not_regular());
    }
    if let Some(max_age) = max_age {
        let age = metadata.modified()?.elapsed().map_err(io::Error::other)?;
        if age > max_age {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "widget source has expired",
            ));
        }
    }
    serde_json::from_slice(&read_bounded(file, maximum)?).map_err(io::Error::other)
}
