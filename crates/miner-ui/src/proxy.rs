// SPDX-License-Identifier: AGPL-3.0-only

use crate::{reply, Output};
use http_body_util::{BodyExt, Full};
use hyper::{
    body::{Bytes, Incoming},
    header::{self, HeaderMap, HeaderName},
    Method, Request, Response, StatusCode, Uri, Version,
};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::{TokioExecutor, TokioTimer},
};
use rustls::{ClientConfig, RootCertStore};
use std::{io, sync::Arc, time::Duration};
use una_libs::contract::verify::is_valid_http_authority;

const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(18);
const AUTH_CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_AUTH_CHECK_BODY_BYTES: usize = 64 * 1024;

pub struct Backend {
    origin: Uri,
    client: Client<HttpsConnector<HttpConnector>, Output>,
}

impl Backend {
    pub fn new(origin: &str) -> io::Result<Self> {
        let invalid = || io::Error::other("BACKEND_URL must be an HTTP or HTTPS origin");
        let uri: Uri = origin.parse().map_err(|_| invalid())?;
        if !matches!(uri.scheme_str(), Some("http" | "https"))
            || uri.authority().is_none_or(|authority| {
                authority.host().is_empty() || authority.as_str().contains('@')
            })
            || uri.path() != "/"
            || uri.query().is_some()
            || origin.contains('#')
        {
            return Err(invalid());
        }
        let _ = rustls_rustcrypto::provider().install_default();
        let builder = HttpsConnectorBuilder::new();
        let builder = if uri.scheme_str() == Some("https") {
            builder.with_provider_and_native_roots(rustls_rustcrypto::provider())?
        } else {
            let tls_config =
                ClientConfig::builder_with_provider(Arc::new(rustls_rustcrypto::provider()))
                    .with_safe_default_protocol_versions()
                    .map_err(io::Error::other)?
                    .with_root_certificates(RootCertStore::empty())
                    .with_no_client_auth();
            builder.with_tls_config(tls_config)
        };
        let connector = builder
            .https_or_http()
            .enable_http1()
            .enable_http2()
            .build();
        let client = Client::builder(TokioExecutor::new())
            .pool_timer(TokioTimer::new())
            .build(connector);
        Ok(Self {
            origin: uri,
            client,
        })
    }

    pub async fn forward(&self, request: Request<Incoming>) -> Response<Output> {
        let (mut parts, body) = request.into_parts();
        let path = parts.uri.path_and_query().cloned();
        let mut target = self.origin.clone().into_parts();
        target.path_and_query = path;
        let Ok(uri) = Uri::from_parts(target) else {
            return unavailable();
        };
        parts.uri = uri;
        parts.version = Version::HTTP_11;
        let proxy_host = extract_valid_host(&parts.headers);
        remove_hop_headers(&mut parts.headers);
        for name in [
            "host",
            "forwarded",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
            "x-una-proxy-host",
        ] {
            parts.headers.remove(name);
        }
        if let Some(host) = proxy_host {
            parts
                .headers
                .insert(HeaderName::from_static("x-una-proxy-host"), host);
        }
        let upstream = self
            .client
            .request(Request::from_parts(parts, body.boxed_unsync()));
        let response = match tokio::time::timeout(UPSTREAM_TIMEOUT, upstream).await {
            Ok(Ok(response)) if response.status() != StatusCode::SWITCHING_PROTOCOLS => response,
            _ => return unavailable(),
        };
        let (mut parts, body) = response.into_parts();
        remove_hop_headers(&mut parts.headers);
        parts.version = Version::HTTP_11;
        Response::from_parts(parts, body.boxed_unsync())
    }

    pub async fn check_auth(&self, authorization: Option<&header::HeaderValue>) -> bool {
        let Some(auth) = authorization else {
            return false;
        };
        let Ok(raw) = auth.to_str() else {
            return false;
        };
        if !raw.starts_with("Basic ") || raw.len() <= 6 {
            return false;
        }
        let mut target = self.origin.clone().into_parts();
        target.path_and_query = Some("/api/v1/auth/status".parse().expect("valid auth path"));
        let Ok(uri) = Uri::from_parts(target) else {
            return false;
        };
        let empty = Full::new(Bytes::new())
            .map_err(|never| match never {})
            .boxed_unsync();
        let Ok(request) = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .version(Version::HTTP_11)
            .header(header::AUTHORIZATION, auth.clone())
            .header(header::ACCEPT, "application/json")
            .body(empty)
        else {
            return false;
        };
        let response =
            match tokio::time::timeout(AUTH_CHECK_TIMEOUT, self.client.request(request)).await {
                Ok(Ok(resp)) => resp,
                _ => return false,
            };
        if response.status() != StatusCode::OK {
            return false;
        }
        let collected =
            match tokio::time::timeout(AUTH_CHECK_TIMEOUT, response.into_body().collect()).await {
                Ok(Ok(body)) => body.to_bytes(),
                _ => return false,
            };
        if collected.len() > MAX_AUTH_CHECK_BODY_BYTES {
            return false;
        }
        serde_json::from_slice::<serde_json::Value>(&collected)
            .ok()
            .and_then(|v| v.get("authenticated").and_then(serde_json::Value::as_bool))
            == Some(true)
    }
}

fn remove_hop_headers(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| name.trim().parse().ok())
        .collect();
    for name in named {
        headers.remove(name);
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-connection",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(name);
    }
}

fn extract_valid_host(headers: &HeaderMap) -> Option<header::HeaderValue> {
    let raw = headers.get(header::HOST)?.to_str().ok()?.trim();
    if !is_valid_http_authority(raw) {
        return None;
    }
    header::HeaderValue::from_str(raw).ok()
}

fn unavailable() -> Response<Output> {
    reply(
        StatusCode::BAD_GATEWAY,
        "application/json; charset=utf-8",
        "no-store",
        r#"{"error":{"code":"backend_unreachable","message":"The data service is unavailable."}}"#,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::Full;
    use hyper::{body::Bytes, server::conn::http1, service::service_fn, HeaderMap, Method};
    use hyper_util::rt::TokioIo;
    use std::convert::Infallible;
    use tokio::net::TcpListener;

    #[test]
    fn extract_valid_host_accepts_lan_authorities_and_rejects_malformed() {
        for valid in [
            "192.168.1.55",
            "192.168.1.55:8080",
            "miner.local:80",
            "[::1]:8080",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::HOST, header::HeaderValue::from_str(valid).unwrap());
            assert_eq!(
                extract_valid_host(&headers).and_then(|v| v.to_str().ok().map(str::to_owned)),
                Some(valid.to_owned()),
                "expected valid host {valid}"
            );
        }
        for invalid in [
            "",
            "evil@192.168.1.55",
            "192.168.1.55/path",
            "192.168.1.55?q=1",
            "192.168.1.55#frag",
            "192.168.1.55 bad",
        ] {
            let mut headers = HeaderMap::new();
            if let Ok(val) = header::HeaderValue::from_str(invalid) {
                headers.insert(header::HOST, val);
                assert!(
                    extract_valid_host(&headers).is_none(),
                    "expected invalid host {invalid:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn forward_sets_x_una_proxy_host_from_host_and_overrides_spoofed_header() {
        let backend_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_addr = backend_listener.local_addr().unwrap();
        let seen_proxy_host = std::sync::Arc::new(tokio::sync::Mutex::new(None::<String>));
        let seen_clone = std::sync::Arc::clone(&seen_proxy_host);

        let backend_task = tokio::spawn(async move {
            let (socket, _) = backend_listener.accept().await.unwrap();
            let service = service_fn(move |req: Request<Incoming>| {
                let seen = std::sync::Arc::clone(&seen_clone);
                async move {
                    let val = req
                        .headers()
                        .get("x-una-proxy-host")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    *seen.lock().await = val;
                    let mut resp = Response::new(Full::new(Bytes::from_static(b"ok")));
                    resp.headers_mut().insert(
                        header::CONNECTION,
                        header::HeaderValue::from_static("close"),
                    );
                    Ok::<_, Infallible>(resp)
                }
            });
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(socket), service)
                .await;
        });

        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        let backend = std::sync::Arc::new(Backend::new(&format!("http://{backend_addr}")).unwrap());
        let backend_ref = std::sync::Arc::clone(&backend);

        let proxy_task = tokio::spawn(async move {
            let (socket, _) = proxy_listener.accept().await.unwrap();
            let service = service_fn(move |req: Request<Incoming>| {
                let backend = std::sync::Arc::clone(&backend_ref);
                async move { Ok::<_, Infallible>(backend.forward(req).await) }
            });
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(socket), service)
                .await;
        });

        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut client = tokio::net::TcpStream::connect(proxy_addr).await.unwrap();
        client
            .write_all(
                b"GET /api/v1/pools HTTP/1.1\r\nHost: 192.168.1.55:8080\r\nX-Una-Proxy-Host: spoofed.evil\r\nConnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200"), "unexpected resp: {resp}");

        let _ = proxy_task.await;
        let _ = backend_task.await;
        assert_eq!(
            seen_proxy_host.lock().await.as_deref(),
            Some("192.168.1.55:8080")
        );
        let _ = Method::GET;
    }
}
