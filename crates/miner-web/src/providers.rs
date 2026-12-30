// SPDX-License-Identifier: AGPL-3.0-only
//! Adapter for the UNA Libs on-disk overview documents.

use crate::source::read_json;
use std::{collections::HashSet, ffi::OsStr, fs, io, path::Path, time::Duration};
use una_libs::contract::{
    Hashboards, Summary, Widget, WidgetContribution, SOURCE_PLUGIN, SOURCE_SOLUTION,
};

const MAX_DOCUMENT_BYTES: u64 = 16 * 1024 * 1024;

pub fn read_summary(directory: Option<&Path>, max_age: Option<Duration>) -> io::Result<Summary> {
    let Some(directory) = directory else {
        return Ok(Summary::default());
    };
    let mut entries = match fs::read_dir(directory.join("widgets")) {
        Ok(entries) => entries.collect::<io::Result<Vec<_>>>()?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Summary::default()),
        Err(error) => return Err(error),
    };
    entries.sort_unstable_by_key(fs::DirEntry::file_name);
    let mut summary = Summary::default();
    let mut seen_sources = HashSet::new();
    for entry in entries {
        let path = entry.path();
        if path.extension() != Some(OsStr::new("json")) || entry.file_type()?.is_dir() {
            continue;
        }

        let contribution: WidgetContribution = read_json(&path, MAX_DOCUMENT_BYTES, max_age)?;
        let source = contribution.source;
        if !matches!(source.kind.as_str(), SOURCE_PLUGIN | SOURCE_SOLUTION) {
            return Err(invalid("unknown widget source kind"));
        }
        require_identity(&source.id, &source.name)?;
        if !seen_sources.insert((source.kind.clone(), source.id.clone())) {
            return Err(invalid("duplicate widget source"));
        }
        let mut seen_widgets = HashSet::new();
        for widget in contribution.widgets {
            require_identity(&widget.id, &widget.title)?;
            if !seen_widgets.insert(widget.id.clone()) {
                return Err(invalid("duplicate widget identifier"));
            }
            for metric in &widget.metrics {
                if metric.label.trim().is_empty() {
                    return Err(invalid("metric label is required"));
                }
            }
            summary.widgets.push(Widget {
                source: source.clone(),
                id: widget.id,
                title: widget.title,
                metrics: widget.metrics,
            });
        }
    }
    Ok(summary)
}

pub fn read_hashboards(directory: Option<&Path>) -> io::Result<Hashboards> {
    let Some(directory) = directory else {
        return Ok(Hashboards::default());
    };
    let result: Hashboards =
        match read_json(&directory.join("hashboards.json"), MAX_DOCUMENT_BYTES, None) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Hashboards::default())
            }
            result => result?,
        };
    match (&result.adapter, &result.schema) {
        (None, None) if result.boards.is_empty() => return Ok(result),
        (Some(adapter), Some(schema)) => {
            require_identity(&adapter.id, &adapter.name)?;
            require_unique(schema.fields.iter().map(|field| (&field.id, &field.label)))?;
            require_unique(
                schema
                    .chip_fields
                    .iter()
                    .map(|field| (&field.id, &field.label)),
            )?;
        }
        _ => {
            return Err(invalid(
                "adapter and schema are required to describe boards",
            ))
        }
    }
    require_unique(result.boards.iter().map(|board| (&board.id, &board.label)))?;
    for board in &result.boards {
        require_unique(board.chips.iter().map(|chip| (&chip.id, &chip.label)))?;
    }
    Ok(result)
}

fn require_identity(id: &str, label: &str) -> io::Result<()> {
    if id.trim().is_empty() || label.trim().is_empty() {
        return Err(invalid("identifier and label are required"));
    }
    Ok(())
}

fn require_unique<'a>(
    identities: impl Iterator<Item = (&'a String, &'a String)>,
) -> io::Result<()> {
    let mut seen = HashSet::new();
    for (id, label) in identities {
        require_identity(id, label)?;
        if !seen.insert(id) {
            return Err(invalid("duplicate identifier"));
        }
    }
    Ok(())
}

fn invalid(reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}
