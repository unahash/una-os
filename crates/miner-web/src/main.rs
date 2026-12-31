// SPDX-License-Identifier: AGPL-3.0-only
#![forbid(unsafe_code)]

mod agent_client;
mod auth;
mod board_api;
mod board_support;
mod demo_operating;
mod http;
mod operating;
mod pools;
mod preview;
mod providers;
mod scanner;
mod source;
mod stabilization;

use http::{json_response, json_response_with, read_request, response, ResponseOptions};
use preview::Preview;
use serde::Serialize;
use std::{
    env, io,
    net::{TcpListener, TcpStream},
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use una_libs::contract::{
    Error, ErrorResponse, Hashboards, Summary, HASHBOARDS_PATH, HEALTH_PATH, SUMMARY_PATH,
};

enum OverviewSource {
    Providers {
        directory: Option<PathBuf>,
        widget_max_age: Option<Duration>,
    },
    Preview(Preview),
}

fn widget_max_age() -> io::Result<Option<Duration>> {
    match env::var("UNA_WIDGET_MAX_AGE_SECONDS") {
        Err(env::VarError::NotPresent) => Ok(None),
        setting => setting
            .ok()
            .and_then(|seconds| seconds.parse::<u64>().ok())
            .filter(|&seconds| seconds > 0)
            .map(|seconds| Some(Duration::from_secs(seconds)))
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "UNA_WIDGET_MAX_AGE_SECONDS must be a positive integer",
                )
            }),
    }
}

fn main() -> io::Result<()> {
    let _ = rustls_rustcrypto::provider().install_default();
    let demo_operating = demo_operating::DemoOperating::from_env()?.map(Arc::new);
    let board_support = Arc::new(board_support::BoardSupport::from_env()?);
    let pools_proxy = Arc::new(pools::PoolsProxy::from_env()?);
    let operating_proxy = Arc::new(operating::OperatingProxy::from_env()?);
    let auth_proxy = Arc::new(auth::AuthProxy::from_env()?);
    let scanner_proxy = Arc::new(scanner::ScannerProxy::from_env()?);
    let stabilization_proxy = Arc::new(stabilization::StabilizationProxy::from_env()?);
    let board_api_proxy = Arc::new(board_api::BoardApiProxy::from_env()?);
    let mode = env::var("UNA_MODE").unwrap_or_default();
    let source = Arc::new(match mode.as_str() {
        "" | "production" => OverviewSource::Providers {
            directory: env::var_os("UNA_PROVIDERS_DIR")
                .filter(|directory| !directory.is_empty())
                .map(PathBuf::from),
            widget_max_age: widget_max_age()?,
        },
        "preview" | "mock" => OverviewSource::Preview(Preview::new(
            env::var("UNA_FIRMWARE_PREVIEW_URL").ok(),
            env::var("UNA_PREVIEW_REVISION").ok(),
        )?),
        _ => return Err(io::Error::other(format!("unknown UNA_MODE {mode:?}"))),
    });
    let address = env::var("LISTEN_ADDR")
        .ok()
        .filter(|address| !address.is_empty())
        .unwrap_or_else(|| "127.0.0.1:8080".to_owned());
    let address = if address.starts_with(':') {
        format!("127.0.0.1{address}")
    } else {
        address
    };
    let listener = TcpListener::bind(address)?;
    let (sender, receiver) = mpsc::sync_channel::<TcpStream>(8);
    let receiver = Arc::new(Mutex::new(receiver));
    for _ in 0..2 {
        let source = Arc::clone(&source);
        let demo_operating = demo_operating.clone();
        let board_support = Arc::clone(&board_support);
        let pools_proxy = Arc::clone(&pools_proxy);
        let operating_proxy = Arc::clone(&operating_proxy);
        let auth_proxy = Arc::clone(&auth_proxy);
        let scanner_proxy = Arc::clone(&scanner_proxy);
        let stabilization_proxy = Arc::clone(&stabilization_proxy);
        let board_api_proxy = Arc::clone(&board_api_proxy);
        let receiver = Arc::clone(&receiver);
        thread::spawn(move || loop {
            let stream = match receiver.lock() {
                Ok(receiver) => receiver.recv(),
                Err(_) => return,
            };
            let Ok(mut stream) = stream else { return };
            let _ = handle(
                &mut stream,
                &source,
                demo_operating.as_deref(),
                &board_support,
                &pools_proxy,
                &operating_proxy,
                &auth_proxy,
                &scanner_proxy,
                &stabilization_proxy,
                &board_api_proxy,
            );
        });
    }
    eprintln!(
        "UNA overview backend {} listening on {}",
        env!("CARGO_PKG_VERSION"),
        listener.local_addr()?
    );
    for stream in listener.incoming().flatten() {
        match sender.try_send(stream) {
            Ok(()) => {}
            Err(mpsc::TrySendError::Full(mut rejected)) => {
                let _ = rejected.set_write_timeout(Some(Duration::from_millis(100)));
                let _ = unavailable(&mut rejected, false, None);
            }
            Err(mpsc::TrySendError::Disconnected(_)) => break,
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn handle(
    stream: &mut TcpStream,
    source: &OverviewSource,
    demo_operating: Option<&demo_operating::DemoOperating>,
    board_support: &board_support::BoardSupport,
    pools_proxy: &pools::PoolsProxy,
    operating_proxy: &operating::OperatingProxy,
    auth_proxy: &auth::AuthProxy,
    scanner_proxy: &scanner::ScannerProxy,
    stabilization_proxy: &stabilization::StabilizationProxy,
    board_api_proxy: &board_api::BoardApiProxy,
) -> io::Result<()> {
    let request = match read_request(stream) {
        Ok(Some(request)) => request,
        Ok(None) => return Ok(()),
        Err(_) => {
            return error_response(
                stream,
                400,
                "invalid_request",
                "Invalid HTTP request.",
                false,
                None,
            );
        }
    };
    let head = request.method == "HEAD";
    if board_support::owns(&request.path) {
        return board_support.handle(stream, &request);
    }
    if pools::owns(&request.path) {
        return pools_proxy.handle(stream, &request);
    }
    if operating::owns(&request.path) {
        return operating_proxy.handle(stream, &request);
    }
    if auth::owns(&request.path) {
        return auth_proxy.handle(stream, &request);
    }
    if scanner::owns(&request.path) {
        return scanner_proxy.handle(stream, &request);
    }
    if stabilization::owns(&request.path) {
        return stabilization_proxy.handle(stream, &request);
    }
    if board_api::owns(&request.path) {
        return board_api_proxy.handle(stream, &request);
    }
    if let Some(operating) = demo_operating.filter(|_| demo_operating::owns(&request.path)) {
        return operating.handle(stream, &request);
    }
    if !matches!(
        request.path.as_str(),
        HEALTH_PATH | SUMMARY_PATH | HASHBOARDS_PATH
    ) {
        return error_response(stream, 404, "not_found", "Page not found.", head, None);
    }
    if !head && request.method != "GET" {
        return error_response(
            stream,
            405,
            "method_not_allowed",
            "Method not allowed.",
            false,
            None,
        );
    }
    if request.path == HEALTH_PATH {
        return response(
            stream,
            200,
            "text/plain; charset=utf-8",
            b"ok\n",
            head,
            None,
        );
    }
    if request.path == HASHBOARDS_PATH {
        let boards = match source {
            OverviewSource::Providers { directory, .. } => {
                providers::read_hashboards(directory.as_deref())
            }
            OverviewSource::Preview(_) => Ok(Hashboards::default()),
        };
        return source_response(stream, boards, head, None);
    }
    match source {
        OverviewSource::Providers {
            directory,
            widget_max_age,
        } => source_response(
            stream,
            providers::read_summary(directory.as_deref(), *widget_max_age),
            head,
            None,
        ),
        OverviewSource::Preview(preview) => {
            let scenario = form_urlencoded::parse(request.query.as_bytes())
                .find(|(name, _)| name == "scenario")
                .map(|(_, value)| value);
            let revision = preview.revision.as_deref();
            match scenario.as_deref().unwrap_or("") {
                "" | "populated" => source_response(stream, preview.summary(), head, revision),
                "empty" => json_response(stream, 200, &Summary::default(), head, revision),
                "error" => unavailable(stream, head, revision),
                _ => error_response(
                    stream,
                    400,
                    "invalid_scenario",
                    "Unknown preview scenario.",
                    head,
                    revision,
                ),
            }
        }
    }
}

fn source_response<T: Serialize>(
    stream: &mut TcpStream,
    value: io::Result<T>,
    head: bool,
    revision: Option<&str>,
) -> io::Result<()> {
    match value {
        Ok(value) => json_response(stream, 200, &value, head, revision),
        Err(error) => {
            eprintln!("UNA overview source: {error}");
            unavailable(stream, head, revision)
        }
    }
}

fn unavailable(stream: &mut TcpStream, head: bool, revision: Option<&str>) -> io::Result<()> {
    error_response(
        stream,
        503,
        "data_unavailable",
        "The data source is temporarily unavailable.",
        head,
        revision,
    )
}

pub(crate) fn error_response(
    stream: &mut TcpStream,
    status: u16,
    code: &str,
    message: &str,
    head: bool,
    revision: Option<&str>,
) -> io::Result<()> {
    error_response_with(
        stream,
        status,
        code,
        message,
        head,
        ResponseOptions {
            revision,
            ..ResponseOptions::default()
        },
    )
}

pub(crate) fn error_response_with(
    stream: &mut TcpStream,
    status: u16,
    code: &str,
    message: &str,
    head: bool,
    options: ResponseOptions<'_>,
) -> io::Result<()> {
    json_response_with(
        stream,
        status,
        &ErrorResponse {
            error: Error {
                code: code.to_owned(),
                message: message.to_owned(),
            },
        },
        head,
        options,
    )
}
