// SPDX-License-Identifier: AGPL-3.0-only
use scraper::{Html, Selector};
mod browser_harness;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, SystemTime},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

struct Service(Child);
impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}
fn resolve_service_binary(env_name: &str) -> PathBuf {
    if let Some(explicit) = env::var_os(env_name).filter(|v| !v.is_empty()) {
        return PathBuf::from(explicit);
    }
    static BUILT: OnceLock<(PathBuf, PathBuf)> = OnceLock::new();
    let (ui, backend) = BUILT.get_or_init(|| {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .expect("workspace root");
        let cargo = env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let status = Command::new(&cargo)
            .current_dir(&root)
            .args([
                "build",
                "--package",
                "miner-ui",
                "--bin",
                "una-ui",
                "--package",
                "miner-web",
                "--bin",
                "una-backend",
            ])
            .status()
            .expect("build workspace service binaries");
        assert!(status.success(), "cargo build service binaries failed");
        let target_dir = env::var_os("CARGO_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("target"));
        let debug = target_dir.join("debug");
        (debug.join("una-ui"), debug.join("una-backend"))
    });
    match env_name {
        "UNA_TEST_UI" => ui.clone(),
        "UNA_TEST_BACKEND" => backend.clone(),
        other => panic!("unknown service binary env {other}"),
    }
}
fn start(bin: &str, pairs: &[(&str, String)]) -> (Service, String) {
    let address = format!("127.0.0.1:{}", port());
    let mut cmd = Command::new(resolve_service_binary(bin));
    cmd.env("LISTEN_ADDR", &address)
        .env_remove("UNA_WIDGET_MAX_AGE_SECONDS")
        .env_remove("UNA_DEMO_GUEST_ADDR")
        .env_remove("UNA_DEMO_OPERATING")
        .env_remove("UNA_BOARD_SUPPORT_UPDATER_ADDR")
        .env_remove("UNA_BOARD_SUPPORT_OPERATOR_NAME")
        .env_remove("UNA_BOARD_SUPPORT_OPERATOR_ADDR")
        .env_remove("UNA_POOLS_AGENT_ADDR")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for (k, v) in pairs {
        cmd.env(k, v);
    }
    let service = Service(cmd.spawn().unwrap());
    let base = format!("http://{address}");
    for _ in 0..200 {
        if get(&base, "/healthz").map(|r| r.0 == 200).unwrap_or(false) {
            return (service, base);
        }
        thread::sleep(Duration::from_millis(50));
    }
    panic!("{bin} failed readiness");
}
fn http_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        .build()
        .new_agent()
}

fn get(base: &str, path: &str) -> Result<(u16, Vec<u8>), Box<dyn std::error::Error>> {
    let mut response = http_agent().get(format!("{base}{path}")).call()?;
    let code = response.status().as_u16();
    let body = response.body_mut().read_to_vec()?;
    Ok((code, body))
}
fn json_get(base: &str, path: &str) -> (u16, Value) {
    let (s, b) = get(base, path).unwrap();
    (s, serde_json::from_slice(&b).unwrap())
}
fn observed() -> String {
    // UTC timestamp using the same standard representation as the source contract.
    OffsetDateTime::from(SystemTime::now())
        .format(&Rfc3339)
        .expect("format UTC RFC3339 timestamp")
}
struct Source {
    address: String,
    state: Arc<Mutex<(u16, Value)>>,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Source {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new((
            200,
            json!({"observedAt":observed(),"metrics":[]}),
        )));
        let stop = Arc::new(AtomicBool::new(false));
        let s = state.clone();
        let done = stop.clone();
        let worker = thread::spawn(move || {
            while !done.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).unwrap_or(0);
                        let request = String::from_utf8_lossy(&buf[..n]);
                        let (status, value) = s.lock().unwrap().clone();
                        let status = if request.starts_with("GET /v1/summary ") {
                            status
                        } else {
                            404
                        };
                        let body = value.to_string();
                        let _=write!(stream,"HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10))
                    }
                    Err(e) => panic!("{e}"),
                }
            }
        });
        Self {
            address,
            state,
            stop,
            worker: Some(worker),
        }
    }
    fn set(&self, status: u16, payload: Value) {
        *self.state.lock().unwrap() = (status, payload);
    }
}
impl Drop for Source {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.address.trim_start_matches("http://"));
        self.worker.take().unwrap().join().unwrap();
    }
}

#[test]
fn operator_auth_checks_native_identity_without_an_updater_or_offer() {
    const PATH: &str = "/api/internal/board-support/operator-auth";
    const OPERATOR: &str = "Basic ZGVtby1vcGVyYXRvcjp0ZXN0";
    const OTHER_ADMIN: &str = "Basic YWRtaW46dGVzdA==";
    const VIEWER: &str = "Basic dmlld2VyOnRlc3Q=";
    let check = |base: &str, credential: Option<&str>| {
        let mut request = http_agent().get(format!("{base}{PATH}"));
        if let Some(credential) = credential {
            request = request.header("Authorization", credential);
        }
        request.call().unwrap()
    };
    let (_disabled, disabled) = start("UNA_TEST_BACKEND", &[]);
    assert_eq!(check(&disabled, Some(OPERATOR)).status(), 503);

    let native = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = native.local_addr().unwrap();
    let worker = thread::spawn(move || {
        for (credential, identity) in [
            ("Basic bm90LWFuLW9wZXJhdG9y", None),
            (VIEWER, Some(("demo-operator", "viewer"))),
            (OTHER_ADMIN, Some(("admin", "admin"))),
            (OPERATOR, Some(("demo-operator", "admin"))),
        ] {
            let (mut stream, _) = native.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line, "GET /api/status HTTP/1.1\r\n");
            let mut headers = std::collections::BTreeMap::new();
            loop {
                line.clear();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                let (field, value) = line.split_once(':').unwrap();
                headers.insert(field.to_ascii_lowercase(), value.trim().to_owned());
            }
            assert_eq!(headers["host"], "antminer-z15e.local");
            assert_eq!(headers["authorization"], credential);
            let (status, body) = if let Some((username, role)) = identity {
                (
                    "200 OK",
                    json!({
                        "identity":{"username":username,"role":role},
                        "initial_password":false,
                        "settings_writes":{"blocked":false},
                        "device":{"ui_runtime_mode":"installed"}
                    }),
                )
            } else {
                ("401 Unauthorized", json!({"error":"invalid password"}))
            };
            let body = body.to_string();
            write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        }
    });
    let (_backend, backend) = start(
        "UNA_TEST_BACKEND",
        &[
            (
                "UNA_BOARD_SUPPORT_OPERATOR_NAME",
                "demo-operator".to_owned(),
            ),
            ("UNA_BOARD_SUPPORT_OPERATOR_ADDR", address.to_string()),
        ],
    );
    let missing = check(&backend, None);
    assert_eq!(missing.status(), 401);
    assert_eq!(
        missing
            .headers()
            .get("www-authenticate")
            .and_then(|v| v.to_str().ok()),
        Some("Basic realm=\"UNA OS Control\", charset=\"UTF-8\"")
    );
    assert_eq!(
        check(&backend, Some("Basic bm90LWFuLW9wZXJhdG9y")).status(),
        401
    );
    assert_eq!(check(&backend, Some(VIEWER)).status(), 403);
    assert_eq!(check(&backend, Some(OTHER_ADMIN)).status(), 403);
    let mut allowed = check(&backend, Some(OPERATOR));
    assert_eq!(allowed.status(), 204);
    assert!(allowed.body_mut().read_to_vec().unwrap().is_empty());
    worker.join().unwrap();
    assert_eq!(check(&backend, Some(OPERATOR)).status(), 503);
}

#[test]
fn demo_profiles_use_native_guest_selection_start_and_pll_observation() {
    const CONTROL: &str = "/api/demo/operating";
    const ECO: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const FAST: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const RUN: &str = "0123456789abcdef01234567";
    const NEXT: &str = "111111111111111111111111";
    const STOP: &str = "222222222222222222222222";
    const AUTH: &str = "Basic Z3Vlc3Q6dGVzdA==";
    let guest = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = guest.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let publish = Arc::new(AtomicBool::new(false));
    let worker = {
        let stop = Arc::clone(&stop);
        let publish = Arc::clone(&publish);
        thread::spawn(move || {
            let mut selected = "Eco";
            let mut revision = 10;
            let mut state = "mining";
            let mut run = RUN;
            for connection in guest.incoming() {
                let mut stream = connection.unwrap();
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                let mut request = line.split_whitespace();
                let method = request.next().unwrap().to_owned();
                let path = request.next().unwrap().to_owned();
                let mut headers = std::collections::BTreeMap::new();
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    let (key, value) = line.split_once(':').unwrap();
                    headers.insert(key.to_ascii_lowercase(), value.trim().to_owned());
                }
                assert_eq!(headers["host"], "antminer-z15e.local");
                assert_eq!(headers["authorization"], AUTH);
                let settings = |revision, selected| {
                    json!({
                        "revision":revision,
                        "profile_ids":{"Eco":ECO,"Fast":FAST},
                        "settings":{"templates":[
                            {"name":"Eco","frequency_mhz":500,"board_mhz":[null,null,null],"chip_mhz":[[null,null,null],[null,null,null],[null,null,null]]},
                            {"name":"Fast","frequency_mhz":600,"board_mhz":[null,null,null],"chip_mhz":[[null,null,null],[null,null,null],[null,null,null]]}
                        ],"selected":selected,"schedule":null},
                        "pool_book":{"ignored":"guest-pool-secret"}
                    })
                };
                let body = if method == "POST" {
                    assert_eq!(headers["x-z15e-token"], "guest-csrf-secret");
                    assert_eq!(headers["origin"], "http://antminer-z15e.local");
                    let mut bytes = vec![0; headers["content-length"].parse().unwrap()];
                    reader.read_exact(&mut bytes).unwrap();
                    serde_json::from_slice::<Value>(&bytes).unwrap()
                } else {
                    Value::Null
                };
                let output = match (method.as_str(), path.as_str()) {
                    ("GET", "/api/operating") => settings(revision, selected),
                    ("GET", "/api/status") => {
                        if state == "unavailable" && publish.load(Ordering::SeqCst) {
                            state = "mining";
                        }
                        let mhz = if run == RUN { 500 } else { 600 };
                        json!({
                            "engine":"rust","state":state,"device":{"ui_runtime_mode":"installed"},
                            "settings_writes":{"blocked":false},"request_token":"guest-csrf-secret",
                            "initial_password":false,"source_age_ms":100,
                            "capabilities":{"start":state == "stopped","stop":state == "mining"},
                            "launcher":{"operating_profiles":true,"id":run,"previous_run_id":RUN,
                                "pool_mode":"legacy"},
                            "profile":{"frequency_source":"runtime_pll_readback",
                                "chip_frequency_mhz":[[mhz,mhz,mhz],[],[]]},
                            "snapshot":{"runtime":{"control":{"run_id":run}},
                                "temperatures":[{"remote_celsius":61.5},{"remote_celsius":60}]}
                        })
                    }
                    ("POST", "/api/operating/select") => {
                        assert_eq!(body, json!({"expected_revision":10,"profile":"Fast"}));
                        revision += 1;
                        selected = "Fast";
                        settings(revision, selected)
                    }
                    ("POST", "/api/control") => {
                        assert_eq!(state, "mining");
                        let id = if run == RUN { NEXT } else { STOP };
                        assert_eq!(
                            body,
                            json!({"id":id,"run_id":run,"command":{"action":"stop"}})
                        );
                        state = "stopped";
                        json!({"id":id,"state":"accepted"})
                    }
                    ("POST", "/api/start") => {
                        assert_eq!(state, "stopped");
                        assert_eq!(body, json!({"id":NEXT,"previous_run_id":RUN}));
                        assert_eq!(selected, "Fast");
                        state = "unavailable";
                        run = NEXT;
                        json!({"id":NEXT,"state":"accepted"})
                    }
                    _ => panic!("Unexpected guest request {method} {path}"),
                }
                .to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{output}", output.len()).unwrap();
            }
        })
    };
    let dir = tempfile::tempdir().unwrap();
    let credentials = dir.path().join("guest-credentials");
    fs::write(&credentials, AUTH).unwrap();
    let (_disabled, disabled) = start("UNA_TEST_BACKEND", &[]);
    assert_eq!(get(&disabled, CONTROL).unwrap().0, 404);
    let (_backend, backend) = start(
        "UNA_TEST_BACKEND",
        &[
            ("UNA_DEMO_GUEST_ADDR", address.to_string()),
            ("UNA_DEMO_ORIGIN", "https://demo.example.test".into()),
            ("UNA_DEMO_PROFILE_IDS", format!("{ECO},{FAST}")),
            (
                "UNA_DEMO_GUEST_AUTH_FILE",
                credentials.display().to_string(),
            ),
        ],
    );
    let (_ui, web) = start(
        "UNA_TEST_UI",
        &[("BACKEND_URL", backend), ("UNA_DEMO_OPERATING", "1".into())],
    );
    let (code, page) = get(&web, "/overview/profiles").unwrap();
    assert_eq!(code, 200);
    assert!(String::from_utf8(page)
        .unwrap()
        .contains("id=\"op-next-profile\""));
    assert_eq!(get(&web, "/api/status").unwrap().0, 404);
    let post = |suffix: &str, origin: &str, body: Value| {
        let url = format!("{web}{CONTROL}{suffix}");
        http_agent()
            .post(url)
            .header("Origin", origin)
            .header("Content-Type", "application/json")
            .send(body.to_string())
            .unwrap()
            .status()
            .as_u16()
    };
    let read = || {
        let (status, snapshot) = json_get(&web, CONTROL);
        assert_eq!(status, 200);
        let public = snapshot.to_string();
        assert!(!public.contains("guest-csrf-secret") && !public.contains("guest-pool-secret"));
        snapshot
    };
    let initial = read();
    assert_eq!(initial["applied"], ECO);
    assert_eq!(initial["frequencyMhz"], 500);
    let origin = "https://demo.example.test";
    let select = json!({"expected_revision":10,"profile":FAST});
    assert_eq!(
        post("/select", "https://other.example.test", select.clone()),
        403
    );
    assert_eq!(
        post(
            "/select",
            origin,
            json!({"expected_revision":10,"profile":"unknown"})
        ),
        400
    );
    assert_eq!(post("/select", origin, select.clone()), 200);
    assert_eq!(post("/select", origin, select), 409);
    let pending = read();
    assert_eq!(pending["revision"], 11);
    assert_eq!(pending["selected"], FAST);
    assert_eq!(pending["applied"], ECO);
    let apply = |action| json!({"expected_revision":11,"profile":FAST,"id":NEXT,"action":action});
    assert_eq!(post("/apply", origin, apply("stop")), 202);
    assert_eq!(read()["canStart"], true);
    assert_eq!(post("/apply", origin, apply("start")), 202);
    assert_eq!(read()["applied"], Value::Null);
    publish.store(true, Ordering::SeqCst);
    let applied = read();
    assert_eq!(applied["selected"], FAST);
    assert_eq!(applied["applied"], FAST);
    assert_eq!(applied["frequencyMhz"], 600);
    assert_eq!(applied["temperatureCelsius"], 61.5);
    assert_eq!(applied["canStop"], true);
    assert_eq!(
        post(
            "/apply",
            origin,
            json!({"expected_revision":11,"profile":FAST,"id":STOP,"action":"stop"}),
        ),
        202
    );
    let stopped = read();
    assert_eq!(stopped["selected"], FAST);
    assert_eq!(stopped["revision"], 11);
    assert_eq!(stopped["applied"], Value::Null);
    assert_eq!(stopped["canStart"], true);
    stop.store(true, Ordering::SeqCst);
    TcpStream::connect(address).unwrap();
    worker.join().unwrap();

    let checks = format!(
        r#"
      harnessMain.dataset.demoOperating='true';
      demoOperatingSnapshot={pending}; renderDemoOperating();
      let good = get('op-profile-change-status').textContent === t('profilePending')
        && get('op-apply-profile').textContent === t('profileStop');
      demoOperatingSnapshot={applied}; renderDemoOperating();
      const content = node => [node.textContent, ...node.children.flatMap(content)].join(' ');
      const profile = content(get('op-profile-list'));
      globalThis.result = good && get('op-profile-change-status').textContent === t('profileApplied')
        && !get('op-apply-profile').hidden && get('op-apply-profile').textContent === t('profileStop')
        && profile.includes('600 MHz') && profile.includes('61.5 °C') && profile.includes('—')
        ? 'ok' : 'demo profile rendering';
    "#
    );
    browser_harness::run_browser_checks(&checks);
}

#[test]
fn actual_services_preview_providers_and_public_boundary() {
    let temp = tempfile::tempdir().unwrap();
    fs::write(
        temp.path().join("hashboards.json"),
        r#"{"adapter":{"id":"private-sentinel"},"boards":[{"id":"private-sentinel"}]}"#,
    )
    .unwrap();
    let source = Source::new();
    let (_backend, base) = start(
        "UNA_TEST_BACKEND",
        &[
            ("UNA_MODE", "preview".into()),
            ("UNA_FIRMWARE_PREVIEW_URL", source.address.clone()),
            ("UNA_PROVIDERS_DIR", temp.path().display().to_string()),
        ],
    );
    let (_ui, web) = start("UNA_TEST_UI", &[("BACKEND_URL", base.clone())]);
    let reference = browser_harness::r100_reference();
    assert_eq!(reference["mining"]["expected"]["hashrate"]["value"], 120.5);
    assert_eq!(
        reference["mining"]["expected"]["max-chip-temperature"]["value"],
        67
    );
    let units: Value = serde_json::from_str(browser_harness::RUSSIAN_FIRMWARE_UNITS).unwrap();
    for (value, unit) in [
        (
            120.5,
            reference["mining"]["expected"]["hashrate"]["unit"]
                .as_str()
                .unwrap(),
        ),
        (0.42, units["megaSolPerSecond"].as_str().unwrap()),
    ] {
        source.set(200,json!({"observedAt":observed(),"metrics":[{"id":"hashrate","value":value,"unit":unit},{"id":"board-temperature-max","value":64,"unit":"°C"},{"id":"max-chip-temperature","value":67,"unit":"°C"}]}));
        let (status, body) = json_get(&web, "/api/v1/overview/summary");
        assert_eq!(status, 200);
        let metrics = body["widgets"][0]["metrics"].as_array().unwrap();
        let metric = |id: &str| metrics.iter().find(|m| m["id"] == id).unwrap();
        assert_eq!(metric("hashrate")["value"], value);
        assert_eq!(metric("hashrate")["unit"], unit);
        assert_eq!(metric("board-temperature-max")["value"], 64);
        assert_eq!(metric("max-chip-temperature")["value"], 67);
    }
    source.set(200,json!({"observedAt":observed(),"metrics":[{"id":"hashrate","value":5},{"id":"power","value":23,"unit":units["watts"]}]}));
    let (_, partial) = json_get(&web, "/api/v1/overview/summary");
    let rendered = partial.to_string();
    assert!(!rendered.contains("hashrate"));
    assert!(rendered.contains("power"));
    assert_eq!(partial["widgets"][0]["metrics"][0]["unit"], units["watts"]);
    source.set(200, json!({"observedAt":observed(),"metrics":[]}));
    assert_eq!(
        json_get(&web, "/api/v1/overview/summary").1["widgets"],
        json!([])
    );
    assert_eq!(
        json_get(&web, "/api/v1/overview/hashboards").1,
        json!({"boards":[]})
    );
    let (status, public_boards) = get(&web, "/api/v1/overview/hashboards").unwrap();
    assert_eq!(status, 200);
    assert!(!String::from_utf8_lossy(&public_boards).contains("private-sentinel"));
    for path in ["/api/v1/overview/summary", "/api/v1/overview/hashboards"] {
        let agent = http_agent();
        let url = format!("{web}{path}");
        let payload = "{\"write\":\"private-sentinel\"}";
        for (method, status) in [
            (
                "POST",
                agent.post(&url).send(payload).unwrap().status().as_u16(),
            ),
            (
                "PUT",
                agent.put(&url).send(payload).unwrap().status().as_u16(),
            ),
            (
                "PATCH",
                agent.patch(&url).send(payload).unwrap().status().as_u16(),
            ),
            (
                "DELETE",
                agent.delete(&url).call().unwrap().status().as_u16(),
            ),
        ] {
            assert!(
                matches!(status, 404 | 405),
                "{method} accepted at {path}: {status}"
            );
        }
    }
    assert_eq!(get(&base, "/api/status").unwrap().0, 404);
    source.set(
        200,
        json!({"observedAt":"2000-01-01T00:00:00Z","metrics":[]}),
    );
    assert_eq!(get(&web, "/api/v1/overview/summary").unwrap().0, 503);
    source.set(503, json!({"error":"unavailable"}));
    assert_eq!(get(&web, "/api/v1/overview/summary").unwrap().0, 503);
    assert_eq!(
        get(&web, "/api/v1/overview/summary?scenario=unknown")
            .unwrap()
            .0,
        400
    );

    for page in ["/overview/summary", "/overview/hashboards"] {
        let (status, body) = get(&web, page).unwrap();
        assert_eq!(status, 200);
        let html = Html::parse_document(std::str::from_utf8(&body).unwrap());
        let row = Selector::parse(".metrics.overview-metrics").unwrap();
        let cards = Selector::parse("article.metric").unwrap();
        let label = Selector::parse(".metric-label").unwrap();
        let rows: Vec<_> = html.select(&row).collect();
        assert_eq!(rows.len(), 1);
        let actual: Vec<_> = rows[0].select(&cards).collect();
        let names: Vec<String> = actual
            .iter()
            .map(|c| {
                c.select(&label)
                    .next()
                    .unwrap()
                    .text()
                    .collect::<String>()
                    .trim()
                    .to_string()
            })
            .collect();
        assert_eq!(
            names,
            ["Hashrate", "Hashboards", "Chip temperature", "Power"]
        );
        for (card, expected) in actual.iter().zip([
            &["rate", "rate-method"][..],
            &["overview-board-count", "overview-chip-count"][..],
            &[
                "temperature",
                "temperature-caption",
                "peak-temperature",
                "temp-limit",
            ][..],
            &[
                "metric-power-value",
                "metric-power-note",
                "metric-power-source",
            ][..],
        ]) {
            for id in expected {
                assert_eq!(
                    card.select(&Selector::parse(&format!("#{id}")).unwrap())
                        .count(),
                    1,
                    "missing {id}"
                );
            }
        }
    }
    for (path, want) in [
        (
            "/style.css",
            "dab1dc00df1d940dac7096eb1312f532bfa501b903ba1451d1d0dc9e67c2076f",
        ),
        (
            "/theme.js",
            "e681f67e9c79cc19c09a2f52a57d985a54ab9ed929e93781bbd0b31bc3aa10ff",
        ),
        (
            "/app.webmanifest",
            "d4d6ebf3961e30845e082cd171b4320179da32b0eefe83155c98d0258c04e80c",
        ),
        (
            "/icon-192.png",
            "131d547d1a357e517b50c8b51035b87ff740b07a85c8b81e164eb8d16144df1b",
        ),
        (
            "/icon-512.png",
            "388e4b17be53cdb883fbeaca0939f016a6304b5d0a7a9d4f2adc06cd099be52d",
        ),
    ] {
        let (status, body) = get(&web, path).unwrap();
        assert_eq!(status, 200);
        assert_eq!(format!("{:x}", Sha256::digest(body)), want, "{path}");
    }
}

#[test]
fn overview_language_is_rendered_and_retained_across_routes() {
    let (_ui, web) = start(
        "UNA_TEST_UI",
        &[("BACKEND_URL", "http://127.0.0.1:1".into())],
    );
    let agent = http_agent();
    let languages = ["en", "zh-Hans", "hi", "es", "ar", "fr", "bn", "pt", "ru"];
    for (route, title) in [("summary", "نظرة عامة"), ("hashboards", "لوحات التجزئة")]
    {
        for lang in languages {
            let mut response = agent
                .get(format!("{web}/overview/{route}?scenario=empty&lang={lang}"))
                .call()
                .unwrap();
            assert_eq!(response.status(), 200);
            assert_eq!(response.headers()["content-language"], lang);
            let body = response.body_mut().read_to_string().unwrap();
            let html = Html::parse_document(&body);
            let root = html.root_element();
            assert_eq!(root.attr("lang"), Some(lang));
            assert_eq!(
                root.attr("dir"),
                Some(if lang == "ar" { "rtl" } else { "ltr" })
            );
            let options: Vec<_> = html
                .select(&Selector::parse("#locale-select option").unwrap())
                .collect();
            assert_eq!(
                options
                    .iter()
                    .map(|option| option.attr("value").unwrap())
                    .collect::<Vec<_>>(),
                languages
            );
            let selected: Vec<_> = options
                .iter()
                .filter(|option| option.attr("selected").is_some())
                .map(|option| option.attr("value").unwrap())
                .collect();
            assert_eq!(selected, [lang]);
            for (selector, tab) in [("#tab-overview", "summary"), ("#tab-boards", "hashboards")] {
                let link = html
                    .select(&Selector::parse(selector).unwrap())
                    .next()
                    .unwrap();
                let expected = format!("/overview/{tab}?scenario=empty&lang={lang}");
                assert_eq!(link.attr("href"), Some(expected.as_str()));
            }
            let toggle = html
                .select(&Selector::parse("button[aria-controls='una-nav-overview']").unwrap())
                .next()
                .unwrap();
            assert_eq!(toggle.attr("aria-expanded"), Some("false"));
            let nav = html
                .select(&Selector::parse("#una-nav-overview").unwrap())
                .next()
                .unwrap();
            assert!(nav.attr("hidden").is_some());
            for (name, target) in [("overview", "summary"), ("boards", "hashboards")] {
                let selector = Selector::parse(&format!("a[data-nav-route='{name}']")).unwrap();
                let link = nav.select(&selector).next().unwrap();
                let expected = format!("/overview/{target}?scenario=empty&lang={lang}");
                assert_eq!(link.attr("href"), Some(expected.as_str()));
                assert_eq!(
                    link.attr("aria-current"),
                    if target == route { Some("page") } else { None }
                );
            }
            if lang == "ar" {
                let heading = html
                    .select(&Selector::parse("#page-title").unwrap())
                    .next()
                    .unwrap();
                assert_eq!(heading.text().collect::<String>(), title);
            }
        }
    }
    let response = agent
        .get(format!("{web}/?scenario=empty&lang=AR"))
        .call()
        .unwrap();
    assert_eq!(response.headers()["content-language"], "ar");
    let cookie = response.headers()["set-cookie"].to_str().unwrap();
    assert!(cookie.starts_with("una-ui-locale=ar; Path=/overview;"));
    let cookie = cookie.split(';').next().unwrap();

    for (query, expected) in [("", "ar"), ("?lang=unknown", "en"), ("?lang=pt", "pt")] {
        let response = agent
            .get(format!("{web}/overview/hashboards{query}"))
            .header("Cookie", cookie)
            .call()
            .unwrap();
        assert_eq!(response.headers()["content-language"], expected);
        if expected == "pt" {
            assert!(response.headers()["set-cookie"]
                .to_str()
                .unwrap()
                .starts_with("una-ui-locale=pt;"));
        } else {
            assert!(response.headers().get("set-cookie").is_none());
        }
    }
}

#[test]
fn module_widget_lifecycle_reaches_the_existing_ui() {
    let temp = tempfile::tempdir().unwrap();
    let widgets = temp.path().join("widgets");
    fs::create_dir(&widgets).unwrap();
    let (_backend, base) = start(
        "UNA_TEST_BACKEND",
        &[("UNA_PROVIDERS_DIR", temp.path().display().to_string())],
    );
    let (_ui, web) = start("UNA_TEST_UI", &[("BACKEND_URL", base)]);
    let read = || {
        let (status, body) = json_get(&web, "/api/v1/overview/summary");
        assert_eq!(status, 200);
        body
    };

    let before = read();
    assert_eq!(before["widgets"], json!([]));
    let module = widgets.join("mock.json");
    let mut contribution = json!({
        "source": {"kind":"solution", "id":"firmware-preview", "name":"Mock module"},
        "widgets": [{"id":"mock", "title":"Mock widget", "metrics":[
            {"label":"Module state", "value":"running"},
            {"label":"Free reading", "value":42, "unit":"widgets"}
        ]}]
    });
    fs::write(&module, contribution.to_string()).unwrap();
    let installed = read();
    assert_eq!(installed["widgets"][0]["source"]["id"], "firmware-preview");
    assert!(installed.get("observedAt").is_none());
    assert!(installed["widgets"][0]["metrics"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m.get("id").is_none()));

    contribution["widgets"][0]["metrics"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"hashrate", "label":"Hashrate", "value":120.5, "unit":"kSol/s"}));
    fs::write(&module, contribution.to_string()).unwrap();
    let measured = read();
    assert_eq!(measured["widgets"][0]["metrics"][2]["value"], 120.5);
    assert_eq!(measured["widgets"][0]["metrics"][2]["unit"], "kSol/s");
    fs::remove_file(module).unwrap();
    let removed = read();
    assert_eq!(removed["widgets"], json!([]));

    // These are the actual responses served by the UI proxy at each lifecycle step.
    let responses = json!([before, installed, measured, removed]);
    let checks = format!(
        r#"
      globalThis.result='pending';
      const responses={responses};
      function eq(a,b,where){{if(a!==b)throw new Error(where+': '+a+' !== '+b)}}
      function flatten(node){{return [node,...node.children.flatMap(flatten)]}}
      async function contract(){{
        fixture=responses[0]; await load('summary');
        eq(harnessMain.dataset.state,'empty','before state');
        eq(get('summary-widgets').children.length,0,'before widgets');
        fixture=responses[1]; await load('summary');
        eq(harnessMain.dataset.state,'ready','installed state');
        eq(get('summary-widgets').children.length,1,'installed widget');
        const nodes=flatten(get('summary-widgets'));
        for (const value of ['Mock widget','Module state','running','Free reading','42','widgets'])
          eq(nodes.some(n=>n.textContent===value),true,'display '+value);
        eq(get('rate').textContent,'—','no hashrate yet');
        fixture=responses[2]; await load('summary');
        eq(get('rate').textContent,'120.5','hashrate value');
        eq(get('rate-unit').textContent,'kSol/s','hashrate unit');
        eq(get('rate-unit').hidden,false,'hashrate unit visible');
        fixture=responses[3]; await load('summary');
        eq(harnessMain.dataset.state,'empty','removed state');
        eq(get('summary-widgets').children.length,0,'removed widget');
        eq(get('rate').textContent,'—','removed hashrate');
        eq(get('rate-unit').hidden,true,'removed unit');
      }}
      contract().then(()=>{{globalThis.result='ok'}},e=>{{globalThis.result=String(e)}});
    "#
    );
    browser_harness::run_browser_checks(&checks);
}

#[test]
#[ignore = "requires optional external firmware simulator binary via UNA_TEST_FIRMWARE"]
fn seeded_firmware_replays_and_reaches_the_read_only_ui() {
    let root = tempfile::tempdir().unwrap();
    let providers = root.path().join("providers");
    fs::create_dir_all(providers.join("widgets")).unwrap();
    let (_backend, backend) = start(
        "UNA_TEST_BACKEND",
        &[
            ("UNA_MODE", "production".into()),
            ("UNA_PROVIDERS_DIR", providers.display().to_string()),
        ],
    );
    let (_ui, web) = start("UNA_TEST_UI", &[("BACKEND_URL", backend)]);
    let firmware =
        env::var("UNA_TEST_FIRMWARE").expect("CI must provide the pinned firmware demo binary");
    let snapshot = |seed: u64, tick: u64| -> Value {
        let status = Command::new(&firmware)
            .args(["--mode", "demo", "--providers"])
            .arg(&providers)
            .args([
                "--seed",
                &seed.to_string(),
                "--tick",
                &tick.to_string(),
                "--tick-ms",
                "0",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("start pinned firmware demo");
        assert!(
            status.success(),
            "firmware snapshot failed for seed {seed}, tick {tick}"
        );
        let (status, document) = json_get(&web, "/api/v1/overview/summary");
        assert_eq!(status, 200);
        document
    };
    fn metric<'a>(summary: &'a Value, widget_id: &str, metric_id: &str) -> &'a Value {
        let widget = summary["widgets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|widget| widget["id"] == widget_id)
            .expect("firmware widget");
        widget["metrics"]
            .as_array()
            .unwrap()
            .iter()
            .find(|metric| metric["id"] == metric_id)
            .expect("firmware metric")
    }
    fn without_clock(mut document: Value) -> Value {
        for widget in document["widgets"].as_array_mut().unwrap() {
            widget["metrics"]
                .as_array_mut()
                .unwrap()
                .retain(|m| m["id"] != "observed-at");
        }
        if let Some(root) = document.as_object_mut() {
            root.remove("observedAt");
        }
        document
    }
    let first = snapshot(42, 16);
    let replay = snapshot(42, 16);
    assert_eq!(
        without_clock(first.clone()),
        without_clock(replay),
        "identical seed and tick must replay"
    );
    let other = snapshot(84, 16);
    let target = |document: &Value, role: &str, field: &str, unit: &str| -> f64 {
        let id = format!("operating-profile-{role}-{field}");
        let value = metric(document, "operating-profile", &id);
        assert_eq!(value["unit"], unit, "{id} unit");
        value["value"].as_f64().expect("numeric profile target")
    };
    let first_targets: Vec<_> = [("frequency", "MHz"), ("power", "W"), ("temperature", "°C")]
        .iter()
        .map(|(field, unit)| target(&first, "current", field, unit))
        .collect();
    let other_targets: Vec<_> = [("frequency", "MHz"), ("power", "W"), ("temperature", "°C")]
        .iter()
        .map(|(field, unit)| target(&other, "current", field, unit))
        .collect();
    assert_ne!(
        first_targets, other_targets,
        "distinct seeds change actual physical targets"
    );
    assert_ne!(
        without_clock(first.clone()),
        without_clock(other.clone()),
        "distinct seeds must produce distinct runs"
    );
    let mut responses = vec![first, other];
    for (tick, state, mode) in [
        (4, "mining", "Warm-up"),
        (16, "mining", "Mining"),
        (28, "cooling", "Thermal protection"),
        (36, "mining", "Recovery"),
        (44, "mining", "Mining"),
    ] {
        let document = snapshot(42, tick);
        assert_eq!(
            metric(&document, "operating-profile", "operating-profile-seed")["value"],
            "42"
        );
        assert_eq!(
            metric(&document, "operating-profile", "operating-profile-tick")["value"],
            tick
        );
        assert_eq!(
            metric(&document, "operating-profile", "operating-state")["value"],
            state
        );
        assert_eq!(
            metric(&document, "operating-profile", "operating-mode")["value"],
            mode
        );
        for (index, (field, unit)) in [("frequency", "MHz"), ("power", "W"), ("temperature", "°C")]
            .iter()
            .enumerate()
        {
            let current = target(&document, "current", field, unit);
            let next = target(&document, "next", field, unit);
            if tick == 28 {
                assert!(current < next, "thermal {field} must be reduced");
            } else {
                assert_eq!(current, first_targets[index], "nominal {field} restored");
                assert!(next < current, "fallback {field}");
            }
        }
        if tick == 28 {
            assert_eq!(
                metric(&document, "operating-profile", "operating-profile-current")["value"],
                "Thermal limit"
            );
        }
        assert_eq!(
            json_get(&web, "/api/v1/overview/hashboards").1,
            json!({"boards":[]})
        );
        responses.push(document);
    }
    let checks = format!(
        r#"
      globalThis.result='pending';
      function eq(a,b,where){{if(a!==b)throw new Error(where+': '+a+' !== '+b)}}
      function content(node){{return [node.textContent,...node.children.flatMap(content)].join(' ')}}
      const snapshots={};
      function reading(doc,id){{return doc.widgets.find(w=>w.id==='operating-profile').metrics.find(m=>m.id===id)}}
      async function contract(){{
        for(const [index,state,mode] of [[0,'profileMining','Mining'],[1,'profileMining','Mining'],[4,'profileCooling','Thermal protection'],[5,'profileMining','Recovery']]){{
          fixture=snapshots[index]; await load('summary');
          eq(get('op-running').textContent,t(state),'localized profile state');
          eq(get('op-running-details').textContent.includes(mode),true,'phase displayed');
          eq(get('op-active').textContent,reading(fixture,'operating-profile-next').value,'next profile');
          const displayed=content(get('op-profile-list'));
          for(const field of ['frequency','power','temperature']){{
            const metric=reading(fixture,'operating-profile-current-'+field);
            eq(displayed.includes(String(metric.value)+' '+metric.unit),true,'current target '+field);
          }}
          eq(get('op-scenario-seed').textContent.includes(String(reading(fixture,'operating-profile-seed').value)),true,'seed displayed');
          eq(get('op-scenario-tick').textContent.includes(String(reading(fixture,'operating-profile-tick').value)),true,'tick displayed');
        }}
        fixture={{widgets:[]}};await load('summary');
        eq(get('op-profile-workspace').hidden,true,'empty clears profile');
        fixture=snapshots[0];await load('summary');
        fixture={{error:{{code:'data_unavailable'}}}};await load('summary');
        eq(get('op-profile-workspace').hidden,true,'unavailable clears profile');
      }}
      contract().then(()=>{{globalThis.result='ok'}},e=>{{globalThis.result=String(e)}});
    "#,
        serde_json::to_string(&responses).unwrap()
    );
    browser_harness::run_browser_checks(&checks);
}

#[test]
fn production_contributions_and_invalid_source() {
    const SUMMARY: &str = "/api/v1/overview/summary";
    const HASHBOARDS: &str = "/api/v1/overview/hashboards";
    let temp = tempfile::tempdir().unwrap();
    let widgets = temp.path().join("widgets");
    fs::create_dir(&widgets).unwrap();
    let contribution_path = widgets.join("p.json");
    let board_path = temp.path().join("hashboards.json");
    let contribution = json!({
        "source": {"kind":"plugin", "id":"p", "name":"Plugin"},
        "widgets": [{"id":"w", "title":"Widget", "metrics":[{"label":"Level", "value":7}]}]
    });
    let board = json!({
        "adapter": {"id":"a", "name":"Adapter"},
        "schema": {
            "fields": [{"id":"volts", "label":"Volts"}],
            "chipFields": [{"id":"quality", "label":"Quality"}]
        },
        "boards": [{
            "id":"b", "label":"Board", "values":{"volts":3.3},
            "chips":[{"id":"c", "label":"Chip", "values":{"quality":"good"}}]
        }]
    });
    fs::write(&contribution_path, contribution.to_string()).unwrap();
    fs::write(&board_path, board.to_string()).unwrap();
    let (_backend, base) = start(
        "UNA_TEST_BACKEND",
        &[
            ("UNA_MODE", "production".into()),
            ("UNA_PROVIDERS_DIR", temp.path().display().to_string()),
        ],
    );
    let (status, summary) = json_get(&base, SUMMARY);
    assert_eq!(status, 200);
    assert_eq!(summary["widgets"][0]["metrics"][0]["value"], 7);
    assert_eq!(json_get(&base, HASHBOARDS), (200, board.clone()));

    let check_invalid = |path: &Path, endpoint: &str, document: &Value, cases: &[(&str, Value)]| {
        for (pointer, value) in cases {
            let mut document = document.clone();
            *document.pointer_mut(pointer).unwrap() = value.clone();
            fs::write(path, document.to_string()).unwrap();
            let (status, body) = json_get(&base, endpoint);
            assert_eq!(status, 503, "{pointer}");
            assert_eq!(body["error"]["code"], "data_unavailable", "{pointer}");
        }
    };
    check_invalid(
        &contribution_path,
        SUMMARY,
        &contribution,
        &[
            ("/source/kind", json!("builtin")),
            ("/source/id", json!(" ")),
            (
                "/source",
                json!({"kind":"plugin","id":"p","name":"Plugin","extra":true}),
            ),
            ("/widgets/0/title", json!(" ")),
            (
                "/widgets/0/metrics/0",
                json!({"label":"Level","extra":true}),
            ),
            ("/widgets/0/metrics/0/label", json!(" ")),
            ("/widgets/0/metrics/0/value", json!([])),
            ("/widgets/0/metrics/0", json!({"label":"Level","unit":null})),
            (
                "/widgets",
                json!([contribution["widgets"][0], contribution["widgets"][0]]),
            ),
        ],
    );
    check_invalid(
        &board_path,
        HASHBOARDS,
        &board,
        &[
            ("/adapter", Value::Null),
            ("/adapter/id", json!(" ")),
            (
                "/schema/fields/0",
                json!({"id":"volts","label":"Volts","extra":true}),
            ),
            ("/schema/chipFields/0/label", json!(" ")),
            ("/boards/0/values/volts", json!({"nested":true})),
            (
                "/boards/0/chips/0",
                json!({"id":"c","label":"Chip","values":{},"extra":true}),
            ),
            ("/boards/0/chips/0/values/quality", json!([])),
            ("/boards", json!([board["boards"][0], board["boards"][0]])),
            (
                "/boards/0/chips",
                json!([
                    board["boards"][0]["chips"][0],
                    board["boards"][0]["chips"][0]
                ]),
            ),
        ],
    );

    let precise = "12345678901234567890.1234567890123456789";
    fs::write(
        &contribution_path,
        contribution
            .to_string()
            .replace(r#""value":7"#, &format!(r#""value":{precise}"#)),
    )
    .unwrap();
    fs::write(
        &board_path,
        board
            .to_string()
            .replace(r#""volts":3.3"#, &format!(r#""volts":{precise}"#)),
    )
    .unwrap();
    for endpoint in [SUMMARY, HASHBOARDS] {
        let (status, body) = get(&base, endpoint).unwrap();
        assert_eq!(status, 200);
        assert!(String::from_utf8(body).unwrap().contains(precise));
    }

    fs::copy(&contribution_path, widgets.join("duplicate.json")).unwrap();
    assert_eq!(get(&base, SUMMARY).unwrap().0, 503);
}

#[test]
fn optional_widget_file_age_expires_stale_snapshots_and_accepts_replacements() {
    const SUMMARY: &str = "/api/v1/overview/summary";
    const HASHBOARDS: &str = "/api/v1/overview/hashboards";
    let temp = tempfile::tempdir().unwrap();
    let widgets = temp.path().join("widgets");
    fs::create_dir(&widgets).unwrap();
    let production = [
        ("UNA_MODE", "production".into()),
        ("UNA_PROVIDERS_DIR", temp.path().display().to_string()),
    ];
    let mut expiring = production.to_vec();
    expiring.push(("UNA_WIDGET_MAX_AGE_SECONDS", "15".into()));
    let (_expiring, base) = start("UNA_TEST_BACKEND", &expiring);
    let (_static, non_expiring) = start("UNA_TEST_BACKEND", &production);
    assert_eq!(json_get(&base, SUMMARY), (200, json!({"widgets":[]})));

    let snapshot = widgets.join("plugin.json");
    let contribution = |reading| {
        json!({
            "source": {"kind":"plugin", "id":"p", "name":"Plugin"},
            "widgets": [{"id":"w", "title":"Widget", "metrics":[{"label":"Level", "value":reading}]}]
        })
    };
    let old = SystemTime::now() - Duration::from_secs(60);
    let set_old = |path: &Path| {
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(old)
            .unwrap();
    };
    fs::write(&snapshot, contribution(7).to_string()).unwrap();
    set_old(&snapshot);
    let hashboards = temp.path().join("hashboards.json");
    fs::write(&hashboards, r#"{"boards":[]}"#).unwrap();
    set_old(&hashboards);

    let (status, body) = json_get(&base, SUMMARY);
    assert_eq!(status, 503);
    assert_eq!(body["error"]["code"], "data_unavailable");
    let (status, body) = json_get(&non_expiring, SUMMARY);
    assert_eq!(status, 200);
    assert_eq!(body["widgets"][0]["metrics"][0]["value"], 7);
    assert_eq!(json_get(&base, HASHBOARDS), (200, json!({"boards":[]})));

    let replacement = widgets.join(".pending");
    fs::write(&replacement, contribution(12).to_string()).unwrap();
    fs::rename(replacement, &snapshot).unwrap();
    let (status, body) = json_get(&base, SUMMARY);
    assert_eq!(status, 200);
    assert_eq!(body["widgets"][0]["metrics"][0]["value"], 12);
}

#[test]
fn ui_blocks_internal_routes_deduplicates_csp_and_pools_uses_unified_auth_realm() {
    let (_backend, backend) = start(
        "UNA_TEST_BACKEND",
        &[("UNA_POOLS_AGENT_ADDR", "127.0.0.1:1".into())],
    );
    let (_ui, web) = start("UNA_TEST_UI", &[("BACKEND_URL", backend)]);
    let agent = http_agent();

    // Public UI must NEVER proxy /api/internal/*
    let internal = agent
        .get(format!("{web}/api/internal/board-support/operator-auth"))
        .call()
        .unwrap();
    assert_eq!(internal.status(), 404);

    // Proxied /api/v1/* responses must carry exactly one CSP header
    let summary = agent
        .get(format!("{web}/api/v1/overview/summary"))
        .call()
        .unwrap();
    assert_eq!(summary.status(), 200);
    assert_eq!(
        summary
            .headers()
            .get_all("content-security-policy")
            .iter()
            .count(),
        1
    );

    // Background /api/v1/pools poll returns 401 without WWW-Authenticate
    let bg_pools = agent.get(format!("{web}/api/v1/pools")).call().unwrap();
    assert_eq!(bg_pools.status(), 401);
    assert!(!bg_pools.headers().contains_key("www-authenticate"));

    // Explicit ?authenticate=1 returns 401 with unified realm
    let auth_pools = agent
        .get(format!("{web}/api/v1/pools?authenticate=1"))
        .call()
        .unwrap();
    assert_eq!(auth_pools.status(), 401);
    assert_eq!(
        auth_pools
            .headers()
            .get("www-authenticate")
            .and_then(|v| v.to_str().ok()),
        Some("Basic realm=\"UNA OS Control\", charset=\"UTF-8\"")
    );

    // 405 on /api/v1/pools returns accurate Allow header
    let bad_method = agent.delete(format!("{web}/api/v1/pools")).call().unwrap();
    assert_eq!(bad_method.status(), 405);
    assert_eq!(
        bad_method
            .headers()
            .get("allow")
            .and_then(|v| v.to_str().ok()),
        Some("GET, HEAD, POST")
    );
}

#[test]
fn ui_https_proxy_accepts_trusted_localhost_and_rejects_wrong_hostname() {
    let temporary = tempfile::tempdir().unwrap();
    let generated = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
    let certificate = temporary.path().join("ca.pem");
    fs::write(&certificate, generated.cert.pem()).unwrap();
    let key = rustls::pki_types::PrivatePkcs8KeyDer::from(generated.key_pair.serialize_der());
    let config =
        rustls::ServerConfig::builder_with_provider(Arc::new(rustls_rustcrypto::provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![generated.cert.der().clone()], key.into())
            .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let config = Arc::new(config);
    let stop = Arc::new(AtomicBool::new(false));
    let done = stop.clone();
    let worker = thread::spawn(move || {
        while !done.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((socket, _)) => {
                    let _ = socket.set_read_timeout(Some(Duration::from_secs(3)));
                    let connection = rustls::ServerConnection::new(config.clone()).unwrap();
                    let mut stream = rustls::StreamOwned::new(connection, socket);
                    let mut request = [0u8; 2048];
                    if let Ok(n) = stream.read(&mut request) {
                        if String::from_utf8_lossy(&request[..n])
                            .starts_with("GET /api/v1/overview/summary ")
                        {
                            let body = r#"{"widgets":[]}"#;
                            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                            let _ = stream.flush();
                        }
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10))
                }
                Err(error) => panic!("TLS fixture: {error}"),
            }
        }
    });
    let ca = certificate.display().to_string();
    let (_good, good) = start(
        "UNA_TEST_UI",
        &[
            ("BACKEND_URL", format!("https://localhost:{port}")),
            ("SSL_CERT_FILE", ca.clone()),
        ],
    );
    assert_eq!(
        json_get(&good, "/api/v1/overview/summary"),
        (200, json!({"widgets":[]}))
    );
    let (_bad, bad) = start(
        "UNA_TEST_UI",
        &[
            ("BACKEND_URL", format!("https://127.0.0.1:{port}")),
            ("SSL_CERT_FILE", ca),
        ],
    );
    assert_eq!(get(&bad, "/api/v1/overview/summary").unwrap().0, 502);
    stop.store(true, Ordering::SeqCst);
    let _ = TcpStream::connect(("127.0.0.1", port));
    worker.join().unwrap();
}
