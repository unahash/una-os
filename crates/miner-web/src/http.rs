// SPDX-License-Identifier: AGPL-3.0-only
//! The miner-web HTTP transport restricted to the overview backend.

use serde::Serialize;
use std::{
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};

pub const BASIC_AUTH_REALM: &str = "UNA OS Control";

pub struct Request {
    pub method: String,
    pub path: String,
    pub query: String,
    pub body: Vec<u8>,
    pub peer_addr: Option<SocketAddr>,
    headers: Vec<(String, String)>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|header| header.0 == name)
            .map(|header| header.1.as_str())
    }

    pub fn peer_is_loopback(&self) -> bool {
        self.peer_addr.is_some_and(|addr| addr.ip().is_loopback())
    }

    #[cfg(test)]
    pub fn with_peer_addr(mut self, peer_addr: Option<SocketAddr>) -> Self {
        self.peer_addr = peer_addr;
        self
    }
}

#[derive(Clone, Copy, Default)]
pub struct ResponseOptions<'a> {
    pub revision: Option<&'a str>,
    pub www_authenticate: Option<bool>,
    pub allow: Option<&'a str>,
    pub mcp_session_id: Option<&'a str>,
}

pub fn read_request(stream: &mut TcpStream) -> io::Result<Option<Request>> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let peer_addr = stream.peer_addr().ok();
    let mut bytes = Vec::new();
    let header_end = loop {
        if let Some(at) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
            break at + 4;
        }
        if bytes.len() >= 8192 {
            return Err(io::Error::other("headers too large"));
        }
        let mut chunk = [0; 1024];
        let n = match stream.read(&mut chunk) {
            Ok(0) if bytes.is_empty() => return Ok(None),
            Err(error)
                if bytes.is_empty()
                    && matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                    ) =>
            {
                return Ok(None);
            }
            result => result?,
        };
        if n == 0 {
            return Err(io::Error::other("truncated request"));
        }
        bytes.extend_from_slice(&chunk[..n]);
    };
    if header_end > 8192 {
        return Err(io::Error::other("headers too large"));
    }
    let text = std::str::from_utf8(&bytes[..header_end]).map_err(io::Error::other)?;
    let mut lines = text.split("\r\n");
    let first = lines
        .next()
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>();
    if first.len() != 3
        || !matches!(first[2], "HTTP/1.0" | "HTTP/1.1")
        || !first[1].starts_with('/')
        || first[1].contains('#')
    {
        return Err(io::Error::other("invalid request line"));
    }
    let (path, query) = first[1].split_once('?').unwrap_or((first[1], ""));
    let mut headers = Vec::new();
    for line in lines.filter(|line| !line.is_empty()) {
        let (key, value) = line
            .split_once(':')
            .ok_or_else(|| io::Error::other("invalid header"))?;
        let key = key.to_ascii_lowercase();
        if headers
            .iter()
            .any(|header: &(String, String)| header.0 == key)
        {
            return Err(io::Error::other("duplicate header"));
        }
        headers.push((key, value.trim().to_owned()));
    }
    let mut request = Request {
        method: first[0].to_owned(),
        path: path.to_owned(),
        query: query.to_owned(),
        body: bytes[header_end..].to_vec(),
        peer_addr,
        headers,
    };
    if first[2] == "HTTP/1.1" && request.header("host").is_none_or(str::is_empty) {
        return Err(io::Error::other("missing Host header"));
    }
    if request.header("transfer-encoding").is_some() {
        return Err(io::Error::other("transfer encoding unsupported"));
    }
    let length: usize = request
        .header("content-length")
        .unwrap_or("0")
        .parse()
        .map_err(io::Error::other)?;
    if length > 16384 {
        return Err(io::Error::other("body too large"));
    }
    let mut remaining = length
        .checked_sub(bytes.len() - header_end)
        .ok_or_else(|| io::Error::other("extra request bytes"))?;
    while remaining > 0 {
        let mut chunk = [0; 1024];
        let limit = remaining.min(chunk.len());
        let n = stream.read(&mut chunk[..limit])?;
        if n == 0 {
            return Err(io::Error::other("truncated body"));
        }
        request.body.extend_from_slice(&chunk[..n]);
        remaining -= n;
    }
    Ok(Some(request))
}

pub fn response(
    stream: &mut TcpStream,
    status: u16,
    kind: &str,
    bytes: &[u8],
    head: bool,
    revision: Option<&str>,
) -> io::Result<()> {
    response_with(
        stream,
        status,
        kind,
        bytes,
        head,
        ResponseOptions {
            revision,
            ..ResponseOptions::default()
        },
    )
}

pub fn response_with(
    stream: &mut TcpStream,
    status: u16,
    kind: &str,
    bytes: &[u8],
    head: bool,
    options: ResponseOptions<'_>,
) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        422 => "Unprocessable Entity",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "Service Unavailable",
    };
    write!(stream, "HTTP/1.1 {status} {reason}\r\n")?;
    let emit_challenge = options.www_authenticate.unwrap_or(status == 401);
    if status == 401 && emit_challenge {
        write!(
            stream,
            "WWW-Authenticate: Basic realm=\"{BASIC_AUTH_REALM}\", charset=\"UTF-8\"\r\n"
        )?;
    }
    if status == 405 {
        let allow = options.allow.unwrap_or("GET, HEAD");
        write!(stream, "Allow: {allow}\r\n")?;
    }
    if let Some(revision) = options.revision {
        write!(stream, "X-UNA-Revision: {revision}\r\n")?;
    }
    if let Some(session_id) = options.mcp_session_id.filter(|s| {
        !s.is_empty() && s.len() <= 256 && s.bytes().all(|b| (0x21..=0x7e).contains(&b))
    }) {
        write!(stream, "Mcp-Session-Id: {session_id}\r\n")?;
    }
    if status == 204 {
        write!(
            stream,
            "Connection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'\r\n\r\n"
        )?;
        return Ok(());
    }
    write!(
        stream,
        "Content-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'\r\n\r\n",
        bytes.len()
    )?;
    if !head {
        stream.write_all(bytes)?;
    }
    Ok(())
}

pub fn no_content(stream: &mut TcpStream) -> io::Result<()> {
    response_with(stream, 204, "", &[], true, ResponseOptions::default())
}

pub fn json_response(
    stream: &mut TcpStream,
    status: u16,
    value: &impl Serialize,
    head: bool,
    revision: Option<&str>,
) -> io::Result<()> {
    json_response_with(
        stream,
        status,
        value,
        head,
        ResponseOptions {
            revision,
            ..ResponseOptions::default()
        },
    )
}

pub fn json_response_with(
    stream: &mut TcpStream,
    status: u16,
    value: &impl Serialize,
    head: bool,
    options: ResponseOptions<'_>,
) -> io::Result<()> {
    response_with(
        stream,
        status,
        "application/json; charset=utf-8",
        &serde_json::to_vec(value)?,
        head,
        options,
    )
}
