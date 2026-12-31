// SPDX-License-Identifier: AGPL-3.0-only
//! Consolidated loopback board-agent HTTP client, Basic Auth, CSRF, Content-Type,
//! and Origin/proxy-trust enforcement shared by `board_support`, `pools`, and `demo_operating`.

use crate::{http::Request, source::read_bounded};
use serde_json::Value;
use std::{
    env,
    ffi::OsStr,
    fs::File,
    io,
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use una_libs::contract::verify::is_valid_http_authority;
use ureq::{
    http::{HeaderValue, Uri},
    Agent,
};

pub const DEFAULT_GUEST_HOST: &str = "antminer-z15e.local";
const MAX_AGENT_RESPONSE_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RawAgentResponse {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
    pub mcp_session_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentError {
    Invalid,
    Authenticate,
    Forbidden,
    NotFound,
    Conflict,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PostJsonOutcome {
    Ok(Value),
    BadRequest(Option<String>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AllowedOrigin {
    Exact(String),
    SameHost { trusted_proxies: Vec<IpAddr> },
}

impl AllowedOrigin {
    pub fn same_host_from_env() -> io::Result<Self> {
        Ok(Self::SameHost {
            trusted_proxies: trusted_proxies_from_env()?,
        })
    }

    pub fn parse(raw: &str, name: &str) -> io::Result<Self> {
        if raw == "same-host" {
            return Self::same_host_from_env();
        }
        let invalid = |msg| io::Error::new(io::ErrorKind::InvalidInput, msg);
        let uri: Uri = raw
            .parse()
            .map_err(|_| invalid(format!("invalid {name}")))?;
        if !matches!(uri.scheme_str(), Some("http" | "https"))
            || uri
                .authority()
                .is_none_or(|value| value.host().is_empty() || value.as_str().contains('@'))
            || uri.path() != "/"
            || uri.query().is_some()
            || raw.ends_with('/')
            || raw.contains('#')
        {
            return Err(invalid(format!(
                "{name} must be \"same-host\" or an HTTP/HTTPS origin without a trailing slash"
            )));
        }
        Ok(Self::Exact(raw.to_owned()))
    }

    pub fn permits(&self, request: &Request) -> bool {
        match self {
            Self::Exact(expected) => request.header("origin") == Some(expected.as_str()),
            Self::SameHost { trusted_proxies } => {
                if let Some(site) = request.header("sec-fetch-site") {
                    if !matches!(site, "same-origin" | "none") {
                        return false;
                    }
                }
                let Some(origin) = request.header("origin") else {
                    return false;
                };
                let peer_trusted = request.peer_is_loopback()
                    || request
                        .peer_addr
                        .is_some_and(|addr| trusted_proxies.contains(&addr.ip()));
                let effective_host = if peer_trusted {
                    request
                        .header("x-una-proxy-host")
                        .or_else(|| request.header("host"))
                } else {
                    request.header("host")
                };
                let Some(effective_host) = effective_host else {
                    return false;
                };
                if !is_valid_http_authority(effective_host) {
                    return false;
                }
                let Some(origin_authority) = origin
                    .strip_prefix("http://")
                    .or_else(|| origin.strip_prefix("https://"))
                else {
                    return false;
                };
                is_valid_http_authority(origin_authority)
                    && origin_authority.eq_ignore_ascii_case(effective_host)
            }
        }
    }
}

fn trusted_proxies_from_env() -> io::Result<Vec<IpAddr>> {
    let Some(raw) = env::var("UNA_TRUSTED_PROXIES")
        .ok()
        .filter(|v| !v.trim().is_empty())
    else {
        return Ok(Vec::new());
    };
    raw.split(',')
        .map(|entry| {
            entry.trim().parse::<IpAddr>().map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "UNA_TRUSTED_PROXIES must be comma-separated IP addresses",
                )
            })
        })
        .collect()
}

pub fn is_json_content_type(request: &Request) -> bool {
    request
        .header("content-type")
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .is_some_and(|media| media.eq_ignore_ascii_case("application/json"))
}

pub fn parse_basic_auth(value: &str) -> Option<HeaderValue> {
    value
        .strip_prefix("Basic ")
        .filter(|encoded| {
            !encoded.is_empty()
                && encoded
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
        })
        .and_then(|_| HeaderValue::from_str(value).ok())
}

pub fn authorization(request: &Request) -> Result<HeaderValue, AgentError> {
    request
        .header("authorization")
        .and_then(parse_basic_auth)
        .ok_or(AgentError::Authenticate)
}

pub fn load_auth_file(path: &OsStr) -> io::Result<HeaderValue> {
    let bytes = read_bounded(File::open(path)?, 1024)?;
    std::str::from_utf8(&bytes)
        .ok()
        .map(|value| value.trim_end_matches(['\r', '\n']))
        .and_then(parse_basic_auth)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid guest Basic Authorization header in credential file",
            )
        })
}

pub fn parse_loopback_origin(name: &str, value: &OsStr) -> io::Result<String> {
    value
        .to_str()
        .and_then(|raw| raw.parse::<SocketAddr>().ok())
        .filter(|address| address.ip().is_loopback() && address.port() != 0)
        .map(|address| format!("http://{address}"))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{name} must be a loopback IP and port"),
            )
        })
}

pub fn parse_guest_host(raw: Option<&str>, env_name: &str) -> io::Result<String> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_GUEST_HOST.to_owned());
    };
    if !is_valid_http_authority(raw) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid {env_name}"),
        ));
    }
    Ok(raw.to_owned())
}

pub fn guest_host_from_env() -> io::Result<String> {
    let Some(raw) = env::var_os("UNA_BOARD_SUPPORT_GUEST_HOST") else {
        return parse_guest_host(None, "UNA_BOARD_SUPPORT_GUEST_HOST");
    };
    let value = raw.into_string().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid UNA_BOARD_SUPPORT_GUEST_HOST",
        )
    })?;
    parse_guest_host(Some(&value), "UNA_BOARD_SUPPORT_GUEST_HOST")
}

/// Guest `Host` for demo operating and pool proxies: `UNA_DEMO_GUEST_HOST`, else
/// `UNA_BOARD_SUPPORT_GUEST_HOST`, else the default; same validation.
pub fn demo_guest_host_from_env() -> io::Result<String> {
    let Some(raw) = env::var_os("UNA_DEMO_GUEST_HOST") else {
        return guest_host_from_env();
    };
    let value = raw
        .into_string()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid UNA_DEMO_GUEST_HOST"))?;
    parse_guest_host(Some(&value), "UNA_DEMO_GUEST_HOST")
}

pub fn new_agent(timeout: Duration) -> Agent {
    Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(timeout))
        .build()
        .new_agent()
}

pub struct BoardAgentClient {
    origin: String,
    guest_host: String,
    client: Agent,
}

impl BoardAgentClient {
    pub fn new(origin: String, guest_host: String, timeout: Duration) -> Self {
        Self {
            origin,
            guest_host,
            client: new_agent(timeout),
        }
    }

    pub fn get_json(&self, path: &str, auth: &HeaderValue) -> Result<Value, AgentError> {
        decode_agent_json(
            self.client
                .get(format!("{}{path}", self.origin))
                .header("Host", self.guest_host.as_str())
                .header("Authorization", auth.clone())
                // Wire header expected by the loopback board-support agent on hardware.
                .header("X-Z15e-Status", "summary")
                .header("Accept", "application/json")
                .call(),
        )
    }

    pub fn post_json(
        &self,
        path: &str,
        auth: &HeaderValue,
        csrf: &str,
        body: &Value,
    ) -> Result<Value, AgentError> {
        self.post_json_with(&self.client, path, auth, csrf, body)
    }

    pub fn post_json_with(
        &self,
        client: &Agent,
        path: &str,
        auth: &HeaderValue,
        csrf: &str,
        body: &Value,
    ) -> Result<Value, AgentError> {
        decode_agent_json(
            client
                .post(format!("{}{path}", self.origin))
                .header("Host", self.guest_host.as_str())
                .header("Authorization", auth.clone())
                .header("Origin", format!("http://{}", self.guest_host))
                // Wire CSRF headers expected by the loopback board-support agent on hardware.
                .header("X-Z15e-Token", csrf)
                .header("X-UNA-Request-Token", csrf)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .send(body.to_string()),
        )
    }

    pub fn delete_json(
        &self,
        path: &str,
        auth: &HeaderValue,
        csrf: &str,
    ) -> Result<Value, AgentError> {
        decode_agent_json(
            self.client
                .delete(format!("{}{path}", self.origin))
                .header("Host", self.guest_host.as_str())
                .header("Authorization", auth.clone())
                .header("Origin", format!("http://{}", self.guest_host))
                // Wire CSRF headers expected by the loopback board-support agent on hardware.
                .header("X-Z15e-Token", csrf)
                .header("X-UNA-Request-Token", csrf)
                .header("Accept", "application/json")
                .call(),
        )
    }

    pub fn post_json_passthrough_bad_request(
        &self,
        path: &str,
        auth: &HeaderValue,
        csrf: &str,
        body: &Value,
    ) -> Result<PostJsonOutcome, AgentError> {
        let mut response = self
            .client
            .post(format!("{}{path}", self.origin))
            .header("Host", self.guest_host.as_str())
            .header("Authorization", auth.clone())
            .header("Origin", format!("http://{}", self.guest_host))
            // Wire CSRF headers expected by the loopback board-support agent on hardware.
            .header("X-Z15e-Token", csrf)
            .header("X-UNA-Request-Token", csrf)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .send(body.to_string())
            .map_err(|_| AgentError::Unavailable)?;
        match response.status().as_u16() {
            200 => {
                let bytes = read_bounded(response.body_mut().as_reader(), MAX_AGENT_RESPONSE_BYTES)
                    .map_err(|_| AgentError::Unavailable)?;
                let parsed = serde_json::from_slice(&bytes).map_err(|_| AgentError::Unavailable)?;
                Ok(PostJsonOutcome::Ok(parsed))
            }
            400 => {
                let bytes = read_bounded(response.body_mut().as_reader(), MAX_AGENT_RESPONSE_BYTES)
                    .unwrap_or_default();
                Ok(PostJsonOutcome::BadRequest(sanitize_bad_request_error(
                    &bytes,
                )))
            }
            401 => Err(AgentError::Authenticate),
            403 => Err(AgentError::Forbidden),
            404 => Err(AgentError::NotFound),
            409 | 422 => Err(AgentError::Conflict),
            _ => Err(AgentError::Unavailable),
        }
    }

    pub fn forward_raw(
        &self,
        method: &str,
        path: &str,
        auth: Option<&HeaderValue>,
        csrf: Option<&str>,
        accept: &str,
        body: Option<&[u8]>,
    ) -> Result<RawAgentResponse, AgentError> {
        let url = format!("{}{path}", self.origin);
        let result = match method {
            "GET" | "HEAD" => {
                let mut req = self
                    .client
                    .get(&url)
                    .header("Host", self.guest_host.as_str())
                    .header("X-Z15e-Status", "summary")
                    .header("Accept", accept);
                if let Some(auth) = auth {
                    req = req.header("Authorization", auth.clone());
                }
                req.call()
            }
            "POST" => {
                let mut req = self
                    .client
                    .post(&url)
                    .header("Host", self.guest_host.as_str())
                    .header("Origin", format!("http://{}", self.guest_host))
                    .header("Accept", accept);
                if let Some(auth) = auth {
                    req = req.header("Authorization", auth.clone());
                }
                if let Some(csrf) = csrf {
                    req = req
                        .header("X-Z15e-Token", csrf)
                        .header("X-UNA-Request-Token", csrf);
                }
                let payload = body.unwrap_or(b"{}");
                req = req.header("Content-Type", "application/json");
                req.send(payload)
            }
            "DELETE" => {
                let mut req = self
                    .client
                    .delete(&url)
                    .header("Host", self.guest_host.as_str())
                    .header("Origin", format!("http://{}", self.guest_host))
                    .header("Accept", accept);
                if let Some(auth) = auth {
                    req = req.header("Authorization", auth.clone());
                }
                if let Some(csrf) = csrf {
                    req = req
                        .header("X-Z15e-Token", csrf)
                        .header("X-UNA-Request-Token", csrf);
                }
                if let Some(payload) = body.filter(|b| !b.is_empty()) {
                    let mut raw_req = self
                        .client
                        .delete(&url)
                        .force_send_body()
                        .header("Host", self.guest_host.as_str())
                        .header("Origin", format!("http://{}", self.guest_host))
                        .header("Accept", accept)
                        .header("Content-Type", "application/json");
                    if let Some(auth) = auth {
                        raw_req = raw_req.header("Authorization", auth.clone());
                    }
                    if let Some(csrf) = csrf {
                        raw_req = raw_req
                            .header("X-Z15e-Token", csrf)
                            .header("X-UNA-Request-Token", csrf);
                    }
                    raw_req.send(payload)
                } else {
                    req.call()
                }
            }
            _ => return Err(AgentError::Invalid),
        };
        let mut response = result.map_err(|_| AgentError::Unavailable)?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty())
            .unwrap_or("application/json; charset=utf-8")
            .to_owned();
        let mcp_session_id = response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| {
                !v.is_empty() && v.len() <= 256 && v.bytes().all(|b| (0x21..=0x7e).contains(&b))
            })
            .map(str::to_owned);
        let bytes = read_bounded(response.body_mut().as_reader(), MAX_AGENT_RESPONSE_BYTES)
            .map_err(|_| AgentError::Unavailable)?;
        Ok(RawAgentResponse {
            status,
            content_type,
            body: bytes,
            mcp_session_id,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn forward_mcp(
        &self,
        method: &str,
        path: &str,
        auth: Option<&HeaderValue>,
        content_type: Option<&str>,
        accept: Option<&str>,
        session_id: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<RawAgentResponse, AgentError> {
        let url = format!("{}{path}", self.origin);
        let accept = accept
            .map(str::trim)
            .filter(|v| {
                !v.is_empty() && v.len() <= 256 && v.bytes().all(|b| (0x20..=0x7e).contains(&b))
            })
            .unwrap_or("application/json, text/event-stream");
        let safe_session = session_id.map(str::trim).filter(|v| {
            !v.is_empty() && v.len() <= 256 && v.bytes().all(|b| (0x21..=0x7e).contains(&b))
        });
        let result = match method {
            "GET" | "HEAD" => {
                let mut req = self
                    .client
                    .get(&url)
                    .header("Host", self.guest_host.as_str())
                    .header("Accept", accept);
                if let Some(auth) = auth {
                    req = req.header("Authorization", auth.clone());
                }
                if let Some(sid) = safe_session {
                    req = req.header("Mcp-Session-Id", sid);
                }
                req.call()
            }
            "POST" => {
                let ct = content_type
                    .map(str::trim)
                    .filter(|v| {
                        !v.is_empty()
                            && v.len() <= 128
                            && v.bytes().all(|b| (0x20..=0x7e).contains(&b))
                    })
                    .unwrap_or("application/json");
                let mut req = self
                    .client
                    .post(&url)
                    .header("Host", self.guest_host.as_str())
                    .header("Accept", accept)
                    .header("Content-Type", ct);
                if let Some(auth) = auth {
                    req = req.header("Authorization", auth.clone());
                }
                if let Some(sid) = safe_session {
                    req = req.header("Mcp-Session-Id", sid);
                }
                req.send(body.unwrap_or(&[]))
            }
            _ => return Err(AgentError::Invalid),
        };
        let mut response = result.map_err(|_| AgentError::Unavailable)?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .filter(|v| !v.is_empty())
            .unwrap_or("application/json; charset=utf-8")
            .to_owned();
        let mcp_session_id = response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| {
                !v.is_empty() && v.len() <= 256 && v.bytes().all(|b| (0x21..=0x7e).contains(&b))
            })
            .map(str::to_owned);
        let bytes = read_bounded(response.body_mut().as_reader(), MAX_AGENT_RESPONSE_BYTES)
            .map_err(|_| AgentError::Unavailable)?;
        Ok(RawAgentResponse {
            status,
            content_type,
            body: bytes,
            mcp_session_id,
        })
    }

    pub fn fetch_csrf_token(&self, auth: &HeaderValue) -> Result<String, AgentError> {
        let status = self.get_json("/api/status", auth)?;
        status["request_token"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .ok_or(AgentError::Unavailable)
    }
}

fn sanitize_bad_request_error(bytes: &[u8]) -> Option<String> {
    let parsed: Value = serde_json::from_slice(bytes).ok()?;
    let raw = parsed.get("error").and_then(Value::as_str)?;
    let mut cleaned = String::new();
    let mut last_space = true;
    for ch in raw.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !last_space {
                cleaned.push(' ');
                last_space = true;
            }
        } else {
            cleaned.push(ch);
            last_space = false;
        }
        if cleaned.chars().count() >= 256 {
            break;
        }
    }
    let cleaned = cleaned.trim().to_owned();
    if cleaned.is_empty() {
        return None;
    }
    let lower = cleaned.to_ascii_lowercase();
    if [
        "http://",
        "https://",
        "127.0.0.1",
        "localhost",
        "/etc/",
        "/var/",
        "/tmp/",
        "/home/",
        "/usr/",
        "/proc/",
        "/sys/",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        return None;
    }
    Some(cleaned)
}

fn decode_agent_json(
    response: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
) -> Result<Value, AgentError> {
    let mut response = response.map_err(|_| AgentError::Unavailable)?;
    match response.status().as_u16() {
        200 => (),
        400 => return Err(AgentError::Invalid),
        401 => return Err(AgentError::Authenticate),
        403 => return Err(AgentError::Forbidden),
        404 => return Err(AgentError::NotFound),
        409 | 422 => return Err(AgentError::Conflict),
        _ => return Err(AgentError::Unavailable),
    }
    let bytes = read_bounded(response.body_mut().as_reader(), MAX_AGENT_RESPONSE_BYTES)
        .map_err(|_| AgentError::Unavailable)?;
    serde_json::from_slice(&bytes).map_err(|_| AgentError::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::read_request;
    use std::{
        io::Write,
        net::{Ipv4Addr, TcpListener, TcpStream},
        thread,
    };

    fn parse_req(raw: &str) -> Request {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let raw = raw.to_owned();
        let client = thread::spawn(move || {
            let mut stream = TcpStream::connect(addr).unwrap();
            stream.write_all(raw.as_bytes()).unwrap();
        });
        let (mut srv, _) = listener.accept().unwrap();
        let req = read_request(&mut srv).unwrap().unwrap();
        client.join().unwrap();
        req
    }

    #[test]
    fn json_content_type_accepts_charset_parameters_case_insensitively() {
        for raw in [
            "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n\r\n",
            "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json; charset=utf-8\r\n\r\n",
            "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nContent-Type: APPLICATION/JSON ; charset=UTF-8\r\n\r\n",
        ] {
            assert!(is_json_content_type(&parse_req(raw)));
        }
        for raw in [
            "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\n\r\n",
            "POST /api/v1/pools HTTP/1.1\r\nHost: localhost\r\n\r\n",
        ] {
            assert!(!is_json_content_type(&parse_req(raw)));
        }
    }

    #[test]
    fn same_host_ignores_spoofed_proxy_host_from_untrusted_non_loopback_peer() {
        let policy = AllowedOrigin::SameHost {
            trusted_proxies: vec![IpAddr::V4(Ipv4Addr::new(172, 16, 250, 34))],
        };
        let raw = "POST /api/v1/pools HTTP/1.1\r\nHost: 192.168.1.55:8080\r\nX-Una-Proxy-Host: evil.example\r\nOrigin: https://evil.example\r\n\r\n";

        // Untrusted remote peer cannot spoof X-Una-Proxy-Host
        let untrusted = parse_req(raw).with_peer_addr(Some(SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 99)),
            43210,
        )));
        assert!(!policy.permits(&untrusted));

        // Direct remote peer matching real Host still works
        let direct_same = parse_req(
            "POST /api/v1/pools HTTP/1.1\r\nHost: 192.168.1.55:8080\r\nX-Una-Proxy-Host: evil.example\r\nOrigin: http://192.168.1.55:8080\r\n\r\n",
        )
        .with_peer_addr(Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 99)), 43210)));
        assert!(policy.permits(&direct_same));

        // Configured trusted proxy peer may supply X-Una-Proxy-Host
        let trusted = parse_req(
            "POST /api/v1/pools HTTP/1.1\r\nHost: backend:8080\r\nX-Una-Proxy-Host: miner.local\r\nOrigin: http://miner.local\r\n\r\n",
        )
        .with_peer_addr(Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(172, 16, 250, 34)), 51000)));
        assert!(policy.permits(&trusted));

        // Loopback peer (una-ui on localhost) may supply X-Una-Proxy-Host
        let loopback = parse_req(
            "POST /api/v1/pools HTTP/1.1\r\nHost: 127.0.0.1:8081\r\nX-Una-Proxy-Host: 192.168.1.55\r\nOrigin: http://192.168.1.55\r\n\r\n",
        );
        assert!(policy.permits(&loopback));
    }
}
