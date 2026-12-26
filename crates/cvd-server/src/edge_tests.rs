//! Static edge and liveness through the production `app_router` over real HTTP.
//! `reqwest` has no gzip feature here, so bodies and headers are as sent.
use super::*;
use axum::http::StatusCode;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use sha2::{Digest, Sha256};
use std::{future::IntoFuture, io::Read, path::Path};

const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const TRUSTED_WASM: [&str; 2] = ["/wasm-host/cvd_browser_host.wasm", "/wasm-host/cvd_browser_coordinator.wasm"];

async fn serve(static_dir: &Path) -> std::net::SocketAddr {
    let mut state = tests::state().await;
    state.static_dir = static_dir.into();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app_router(Arc::new(state))).into_future());
    addr
}

async fn get_with(addr: std::net::SocketAddr, path: &str, headers: &[(&str, &str)]) -> reqwest::Response {
    let request = reqwest::Client::new().get(format!("http://{addr}{path}"));
    headers.iter().fold(request, |request, (name, value)| request.header(*name, *value)).send().await.unwrap()
}

fn header<'a>(response: &'a reqwest::Response, name: &str) -> Option<&'a str> {
    let mut values = response.headers().get_all(name).iter();
    let value = values.next().map(|value| value.to_str().unwrap());
    assert!(values.next().is_none(), "duplicate {name}");
    value
}

fn write(dir: &Path, name: &str, body: &str) {
    let path = dir.join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, body).unwrap();
}

fn index(token: &str) -> String {
    format!("<link href=\"/css/app.css?v={token}\"><script type=\"module\" src=\"/js/app.js?v={token}\"></script>")
}

/// The one token the source tree carries; assembly replaces it.
const PLACEHOLDER: &str = "local-wasm-27";
const CHARTS: &str = "/vendor/lightweight-charts-5.3.0/lightweight-charts.standalone.production.mjs";
const HISTOGRAM: &str =
    "/vendor/lwc-plugin-dual-range-histogram-series-1.0.0/dual-range-histogram-series.standalone.js";
const SHIPPED: [&str; 7] = [
    "/css/app.css",
    "/js/app.js",
    "/js/chart.js",
    "/js/book-panel.js",
    "/js/screenshot.js",
    "/wasm-host/host-bridge.js",
    "/wasm-host/plugin-worker.js",
];

/// An assembled token: two digits repeated to exactly 64.
fn fingerprint(pair: &str) -> String {
    format!("local-wasm-{}", pair.repeat(32))
}

async fn cache(addr: std::net::SocketAddr, path: &str) -> (u16, String) {
    let response = get_with(addr, path, &[]).await;
    (response.status().as_u16(), header(&response, "cache-control").unwrap().to_owned())
}

/// Every `?v=` token in the shipped page and scripts.
fn shipped_tokens(dir: &Path) -> std::collections::BTreeSet<String> {
    let mut tokens = std::collections::BTreeSet::new();
    for file in
        ["index.html", "js/app.js", "js/chart.js", "js/book-panel.js", "js/screenshot.js", "wasm-host/host-bridge.js"]
    {
        for rest in std::fs::read_to_string(dir.join(file)).unwrap().split("?v=").skip(1) {
            let token: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
            // Skips a `?v=${...}` template.
            if !token.is_empty() {
                tokens.insert(token);
            }
        }
    }
    tokens
}

#[tokio::test]
async fn shipped_scripts_are_gzipped_and_negotiated() {
    let dir = tests::state().await.static_dir;
    let addr = serve(&dir).await;
    for (path, mime) in [
        ("js/app.js", "text/javascript"),
        ("vendor/lightweight-charts-5.3.0/lightweight-charts.standalone.production.mjs", "application/javascript"),
    ] {
        let source = std::fs::read(dir.join(path)).unwrap();
        let response = get_with(addr, &format!("/{path}"), &[("accept-encoding", "br, gzip;q=0.8")]).await;
        assert_eq!(response.status(), 200);
        assert_eq!(header(&response, "content-type"), Some(mime));
        assert_eq!(header(&response, "content-encoding"), Some("gzip"));
        assert_eq!(header(&response, "vary"), Some("accept-encoding"));
        assert_eq!(header(&response, "content-length"), None);
        assert_eq!(header(&response, "x-content-type-options"), Some("nosniff"));
        let body = response.bytes().await.unwrap();
        assert!(body.len() * 2 < source.len(), "{path}: {} of {}", body.len(), source.len());
        let mut plain = Vec::new();
        flate2::read::GzDecoder::new(&body[..]).read_to_end(&mut plain).unwrap();
        assert!(plain == source, "{path}: one gunzip must give the source");

        for refused in [vec![], vec![("accept-encoding", "gzip;q=0")], vec![("accept-encoding", "br")]] {
            let response = get_with(addr, &format!("/{path}"), &refused).await;
            assert_eq!(header(&response, "content-encoding"), None, "{refused:?}");
            assert_eq!(header(&response, "vary"), Some("accept-encoding"), "{refused:?}");
            assert!(response.bytes().await.unwrap() == source, "{refused:?}");
        }
        // A range addresses identity bytes and is never encoded.
        let part = get_with(addr, &format!("/{path}"), &[("accept-encoding", "gzip"), ("range", "bytes=0-99")]).await;
        assert_eq!((part.status(), header(&part, "content-encoding")), (StatusCode::PARTIAL_CONTENT, None));
        assert_eq!(part.bytes().await.unwrap(), source[..100]);
    }
}

#[tokio::test]
async fn only_the_current_token_is_immutable_and_a_new_build_invalidates_it() {
    let builds = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
    let (old_token, new_token, other_token) = (fingerprint("26"), fingerprint("27"), fingerprint("28"));
    for (dir, token) in builds.iter().zip([&old_token, &new_token]) {
        write(dir.path(), "index.html", &index(token));
        write(dir.path(), "js/app.js", &format!("// {token}\n"));
        write(dir.path(), "css/app.css", "a{}");
        write(dir.path(), "wasm-host/x.wasm", "\0asm");
        for path in TRUSTED_WASM {
            write(dir.path(), &path[1..], &format!("\0asm{token}{}", "\0".repeat(4096)));
        }
        write(dir.path(), "wasm-host/assets.json", "{}");
    }
    let old = serve(builds[0].path()).await;
    let new = serve(builds[1].path()).await;
    // The same URL is immutable only on the build whose page references it.
    for (token, on_old, on_new) in [(&old_token, IMMUTABLE, "no-cache"), (&new_token, "no-cache", IMMUTABLE)] {
        let path = format!("/js/app.js?v={token}");
        assert_eq!(cache(old, &path).await, (200, on_old.into()), "{path}");
        assert_eq!(cache(new, &path).await, (200, on_new.into()), "{path}");
    }
    assert_eq!(cache(new, &format!("/css/app.css?v={new_token}")).await, (200, IMMUTABLE.into()));
    // The trusted modules follow the same rule and keep their exact bytes.
    for path in TRUSTED_WASM {
        let source = std::fs::read(builds[1].path().join(&path[1..])).unwrap();
        for (query, policy) in [
            (format!("?v={new_token}"), IMMUTABLE),
            (format!("?v={old_token}"), "no-cache"),
            (format!("?v={other_token}"), "no-cache"),
            (format!("?v={PLACEHOLDER}"), "no-cache"),
            (String::new(), "no-cache"),
        ] {
            let response = get_with(new, &format!("{path}{query}"), &[("accept-encoding", "gzip")]).await;
            assert_eq!(header(&response, "cache-control"), Some(policy), "{path}{query}");
            assert_eq!(header(&response, "content-type"), Some("application/wasm"));
            assert_eq!(header(&response, "content-encoding"), None);
            assert_eq!(header(&response, "content-length"), Some(source.len().to_string().as_str()));
            assert!(response.bytes().await.unwrap() == source, "{path}{query}");
        }
    }
    for path in [
        "/",
        "/index.html",
        "/index.html?v=TOKEN",
        "/?v=TOKEN",
        "/js/app.js",
        "/js/app.js?v=",
        "/js/app.js?v=local-wasm-27",
        "/js/app.js?v=TOKEN0",
        "/js/app.js?v=TOKEN&x=1",
        "/js/app.js?x=1&v=TOKEN",
        "/wasm-host/x.wasm?v=TOKEN",
        "/wasm-host/assets.json?v=TOKEN",
        "/meta?v=TOKEN",
        "/health?v=TOKEN",
        "/livez?v=TOKEN",
    ] {
        let path = path.replace("TOKEN", &new_token);
        assert_eq!(cache(new, &path).await, (200, "no-cache".into()), "{path}");
    }
    assert_eq!(cache(new, &format!("/js/missing.js?v={new_token}")).await, (404, "no-cache".into()));

    // Revalidation keeps the policy and Vary of the matching 200.
    for (path, policy) in [(format!("/js/app.js?v={new_token}").as_str(), IMMUTABLE), ("/", "no-cache")] {
        let modified = header(&get_with(new, path, &[]).await, "last-modified").unwrap().to_owned();
        let response = get_with(new, path, &[("if-modified-since", &modified), ("accept-encoding", "gzip")]).await;
        assert_eq!(response.status(), 304);
        assert_eq!(header(&response, "cache-control"), Some(policy));
        assert_eq!(header(&response, "vary"), Some("accept-encoding"));
    }
}

#[tokio::test]
async fn mixed_or_missing_page_tokens_disable_immutable_caching() {
    for page in
        [String::new(), index("latest"), index("local-wasm-1234567"), index("local-wasm-26") + &index("local-wasm-27")]
    {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "index.html", &page);
        write(dir.path(), "js/app.js", "1");
        let addr = serve(dir.path()).await;
        for token in ["latest", "local-wasm-26", "local-wasm-27", "local-wasm-1234567"] {
            let response = get_with(addr, &format!("/js/app.js?v={token}"), &[]).await;
            assert_eq!(header(&response, "cache-control"), Some("no-cache"), "{token} on {page}");
        }
    }
}

#[tokio::test]
async fn assembled_64_digit_token_is_immutable_only_on_an_exact_query() {
    let digits = "0123456789".repeat(7);
    let token = format!("local-wasm-{}", &digits[..64]);
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "index.html", &index(&token));
    write(dir.path(), "js/app.js", "1");
    let addr = serve(dir.path()).await;
    for (query, policy) in [
        (format!("?v={token}"), IMMUTABLE),
        (format!("?v=local-wasm-{}", &digits[..63]), "no-cache"),
        (format!("?v=local-wasm-{}", &digits[..65]), "no-cache"),
        (format!("?v=local-wasm-{}4", &digits[..63]), "no-cache"),
        (format!("?v={token}&x=1"), "no-cache"),
        (format!("?x=1&v={token}"), "no-cache"),
        (String::new(), "no-cache"),
    ] {
        let response = get_with(addr, &format!("/js/app.js{query}"), &[]).await;
        assert_eq!(response.status(), 200, "{query}");
        assert_eq!(header(&response, "cache-control"), Some(policy), "{query}");
    }

    // The source placeholder, any other length, a non-digit or a second token
    // disables the policy.
    let malformed = [
        PLACEHOLDER.to_owned(),
        "local-wasm-".to_owned(),
        "local-wasm-1".to_owned(),
        "local-wasm-26".to_owned(),
        "local-wasm-123456".to_owned(),
        "local-wasm-1234567".to_owned(),
        format!("local-wasm-{}", &digits[..63]),
        format!("local-wasm-{}", &digits[..65]),
        format!("local-wasm-{}a", &digits[..63]),
    ];
    let mixed = [PLACEHOLDER.to_owned(), format!("local-wasm-{}4", &digits[..63])];
    let pages = malformed
        .iter()
        .map(|own| (index(own), own))
        .chain(mixed.iter().map(|other| (index(&token) + &index(other), other)));
    for (page, own) in pages {
        write(dir.path(), "index.html", &page);
        let addr = serve(dir.path()).await;
        for requested in [own, &token] {
            let response = get_with(addr, &format!("/js/app.js?v={requested}"), &[]).await;
            assert_eq!(response.status(), 200, "{requested} on {page}");
            assert_eq!(header(&response, "cache-control"), Some("no-cache"), "{requested} on {page}");
        }
    }
}

/// The source page works at its placeholder but always revalidates. The same
/// files with the token rewritten, as assembly does, are immutable.
#[tokio::test]
async fn shipped_page_references_one_token_and_only_its_assembled_form_is_immutable() {
    let source = tests::state().await.static_dir;
    assert_shipped_page(&source, PLACEHOLDER, "no-cache").await;

    let assembled = tempfile::tempdir().unwrap();
    let token = fingerprint("27");
    for path in SHIPPED.into_iter().chain([CHARTS, HISTOGRAM, "/index.html"]) {
        let text = std::fs::read_to_string(source.join(&path[1..])).unwrap();
        let text = text.replace(&format!("?v={PLACEHOLDER}"), &format!("?v={token}"));
        write(assembled.path(), &path[1..], &text);
    }
    assert_shipped_page(assembled.path(), &token, IMMUTABLE).await;
}

async fn assert_shipped_page(dir: &Path, token: &str, policy: &str) {
    let tokens = shipped_tokens(dir);
    assert!(tokens.len() == 1 && tokens.contains(token), "page and scripts must agree on {token}: {tokens:?}");
    let addr = serve(dir).await;
    for path in SHIPPED {
        let response = get_with(addr, &format!("{path}?v={token}"), &[("accept-encoding", "gzip")]).await;
        assert_eq!(response.status(), 200, "{path}");
        assert_eq!(header(&response, "cache-control"), Some(policy), "{path}");
        assert_eq!(header(&response, "content-encoding"), Some("gzip"), "{path}");
    }

    // The import map is the only inline script. It names exactly the two
    // vendored libraries at the current token, and the CSP hashes its text.
    let html = std::fs::read_to_string(dir.join("index.html")).unwrap().replace("\r\n", "\n");
    let (_, map) = html.split_once("<script type=\"importmap\">").unwrap();
    let (map, _) = map.split_once("</script>").unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(map).unwrap(),
        serde_json::json!({"imports": {
            "lightweight-charts": format!("{CHARTS}?v={token}"),
            "@tradingview/lwc-plugin-dual-range-histogram-series": format!("{HISTOGRAM}?v={token}"),
        }})
    );
    for path in [CHARTS, HISTOGRAM] {
        let response = get_with(addr, &format!("{path}?v={token}"), &[]).await;
        assert_eq!((response.status(), header(&response, "cache-control")), (StatusCode::OK, Some(policy)), "{path}");
    }
    let page = get_with(addr, "/", &[]).await;
    assert_eq!(header(&page, "cache-control"), Some("no-cache"));
    assert_eq!(header(&page, "x-content-type-options"), Some("nosniff"));
    assert_eq!(header(&page, "content-security-policy"), None);
    let hash = BASE64.encode(Sha256::digest(map));
    let expected = format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'sha256-{hash}'; worker-src 'self'; \
         connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; \
         object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
    );
    assert_eq!(header(&page, "content-security-policy-report-only"), Some(expected.as_str()));
    let html = page.text().await.unwrap();
    assert!(!html.contains("https://") && !html.contains("http://"), "the page loads nothing external");
}

#[tokio::test]
async fn csp_is_report_only_and_hashes_the_import_map() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "index.html",
        "<script type=\"importmap\">\r\n{}\r\n</script><script src=\"/js/app.js\"></script>",
    );
    let addr = serve(dir.path()).await;
    let response = get_with(addr, "/", &[]).await;
    assert_eq!(header(&response, "content-security-policy"), None);
    let policy = header(&response, "content-security-policy-report-only").unwrap();
    // Independent value: openssl sha256 of "\n{}\n" (CRLF normalized), base64.
    assert!(
        policy.contains("script-src 'self' 'wasm-unsafe-eval' 'sha256-mStsuk6tXQZUQnBANrxib2jrZTl4uAW3mHJbbb97898=';"),
        "{policy}"
    );
    // A Worker takes its policy from its own script response.
    let shipped = serve(&tests::state().await.static_dir).await;
    let page = get_with(shipped, "/", &[]).await;
    let worker = get_with(shipped, "/wasm-host/plugin-worker.js", &[]).await;
    let shipped_policy = header(&page, "content-security-policy-report-only").unwrap();
    assert_eq!(shipped_policy.matches("'sha256-").count(), 1);
    assert_eq!(header(&worker, "content-security-policy-report-only"), Some(shipped_policy));
    assert_eq!(header(&get_with(shipped, "/meta", &[]).await, "content-security-policy-report-only"), None);
}

/// Every shard's recovery lock is held and the outbox is closed: `/livez` and
/// the probe still answer, because neither touches them.
#[tokio::test]
async fn livez_ignores_data_state() {
    let state = Arc::new(tests::state().await);
    state.outbox.pool.close().await;
    let mut held = Vec::new();
    for shard in state.shards.values() {
        held.push(shard.recovery.write().await);
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(axum::serve(listener, app_router(state.clone())).into_future());

    let response = tokio::time::timeout(Duration::from_secs(2), get_with(addr, "/livez", &[])).await.unwrap();
    assert_eq!((response.status().as_u16(), header(&response, "x-content-type-options")), (200, Some("nosniff")));
    assert_eq!(response.text().await.unwrap(), "ok\n");
    let any = std::net::SocketAddr::new(std::net::Ipv4Addr::UNSPECIFIED.into(), addr.port());
    tokio::task::spawn_blocking(move || edge::probe_livez(any)).await.unwrap().unwrap();

    // /health stays the JSON data report: HTTP 200 while not ready.
    drop(held);
    let health = get_with(addr, "/health", &[]).await;
    assert_eq!(health.status(), 200);
    let body: serde_json::Value = serde_json::from_str(&health.text().await.unwrap()).unwrap();
    assert_eq!((&body["healthy"], &body["ready"]), (&false.into(), &false.into()));

    server.abort();
    let _ = server.await;
    tokio::task::spawn_blocking(move || edge::probe_livez(any)).await.unwrap().unwrap_err();
}

#[test]
fn livez_probe_rejects_a_non_200_answer() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let _ = stream.read(&mut [0; 256]).unwrap();
        std::io::Write::write_all(&mut stream, b"HTTP/1.1 503 Service Unavailable\r\n\r\n").unwrap();
    });
    assert!(edge::probe_livez(addr).unwrap_err().to_string().contains("503"));
    server.join().unwrap();
}

async fn serve_router(app: Router) -> std::net::SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app).into_future());
    addr
}

/// `path` is gzipped only on request, and one gunzip gives the identity bytes.
async fn assert_json_negotiates(addr: std::net::SocketAddr, path: &str) {
    let mut identity = None;
    for refused in [None, Some("identity"), Some("gzip;q=0"), Some("br")] {
        let headers: Vec<_> = refused.map(|value| ("accept-encoding", value)).into_iter().collect();
        let response = get_with(addr, path, &headers).await;
        assert_eq!(response.status(), 200, "{path} {refused:?}");
        assert_eq!(header(&response, "content-type"), Some("application/json"), "{path} {refused:?}");
        assert_eq!(header(&response, "content-encoding"), None, "{path} {refused:?}");
        assert_eq!(header(&response, "vary"), Some("accept-encoding"), "{path} {refused:?}");
        assert_eq!(header(&response, "cache-control"), Some("no-cache"), "{path} {refused:?}");
        let length: usize = header(&response, "content-length").unwrap().parse().unwrap();
        let body = response.bytes().await.unwrap();
        assert_eq!(body.len(), length, "{path} {refused:?}");
        assert!(identity.get_or_insert_with(|| body.clone()) == &body, "{path} {refused:?}");
    }
    let identity = identity.unwrap();
    assert!(identity.len() > 1024, "{path}: {} bytes is below the gate", identity.len());

    for accepted in ["gzip", "br, gzip;q=0.8"] {
        let response = get_with(addr, path, &[("accept-encoding", accepted)]).await;
        assert_eq!(response.status(), 200, "{path} {accepted}");
        assert_eq!(header(&response, "content-type"), Some("application/json"), "{path} {accepted}");
        assert_eq!(header(&response, "content-encoding"), Some("gzip"), "{path} {accepted}");
        assert_eq!(header(&response, "content-length"), None, "{path} {accepted}");
        assert_eq!(header(&response, "vary"), Some("accept-encoding"), "{path} {accepted}");
        assert_eq!(header(&response, "cache-control"), Some("no-cache"), "{path} {accepted}");
        assert_eq!(header(&response, "x-content-type-options"), Some("nosniff"), "{path} {accepted}");
        let body = response.bytes().await.unwrap();
        assert!(body.len() < identity.len(), "{path}: {} of {}", body.len(), identity.len());
        let mut plain = Vec::new();
        flate2::read::GzDecoder::new(&body[..]).read_to_end(&mut plain).unwrap();
        assert!(plain == identity, "{path} {accepted}: one gunzip must give the identity bytes");
    }
}

#[tokio::test]
async fn large_api_json_is_gzipped_and_negotiated() {
    let state = tests::state().await;
    for shard in state.shards.values() {
        *shard.stream_error.write().await = Some("source is offline; ".repeat(20));
    }
    let addr = serve_router(app_router(Arc::new(state))).await;
    for path in ["/health", "/meta"] {
        assert_json_negotiates(addr, path).await;
    }
}

/// Small JSON, plain-text errors, `/livez` and the WebSocket upgrades are
/// sent as they are even when the client offers gzip.
#[tokio::test]
async fn small_api_bodies_livez_and_upgrades_are_not_encoded() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let gzip = [("accept-encoding", "gzip")];
    let mut state = tests::state().await;
    state.shards = Arc::new(Default::default());
    let small = serve_router(app_router(Arc::new(state))).await;
    let response = get_with(small, "/health", &gzip).await;
    assert_eq!((response.status().as_u16(), header(&response, "content-encoding")), (200, None));
    assert_eq!(header(&response, "cache-control"), Some("no-cache"));
    let length: usize = header(&response, "content-length").unwrap().parse().unwrap();
    let body = response.bytes().await.unwrap();
    assert!(body.len() == length && length < 1024, "{length}");
    serde_json::from_slice::<serde_json::Value>(&body).unwrap();

    let addr = serve_router(app_router(Arc::new(tests::state().await))).await;
    for (path, status) in [("/livez", 200), ("/history?exchange=unknown", 400)] {
        let response = get_with(addr, path, &gzip).await;
        assert_eq!((response.status().as_u16(), header(&response, "content-encoding")), (status, None), "{path}");
        assert_eq!(header(&response, "vary"), None, "{path}");
    }
    let mut request = format!("ws://{addr}/ws?exchange=binance&market=spot&symbol=BTC&tf=1m&series=spot-v1")
        .into_client_request()
        .unwrap();
    request.headers_mut().insert("accept-encoding", "gzip".parse().unwrap());
    let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert_eq!(response.status(), 101);
    assert!(!response.headers().contains_key("content-encoding"));
    assert!(!response.headers().contains_key("vary"));
    socket.close(None).await.unwrap();
}

/// The gate itself, on large bodies the production handlers do not produce.
#[tokio::test]
async fn api_gzip_takes_only_unencoded_json_success_and_keeps_vary() {
    const JSON: (&str, &str) = ("content-type", "application/json");
    let body = "7".repeat(4096);
    let reply = |status: StatusCode, headers: [(&'static str, &'static str); 2]| {
        let body = body.clone();
        get(move || async move { (status, headers, body) })
    };
    let app = edge::gzip_json(
        Router::new()
            .route("/json", reply(StatusCode::OK, [JSON, ("vary", "origin")]))
            .route("/error", reply(StatusCode::INTERNAL_SERVER_ERROR, [JSON, ("vary", "origin")]))
            .route("/text", reply(StatusCode::OK, [("content-type", "text/plain"), ("vary", "origin")]))
            .route("/encoded", reply(StatusCode::OK, [JSON, ("content-encoding", "gzip")]))
            .route("/range", reply(StatusCode::PARTIAL_CONTENT, [JSON, ("content-range", "bytes 0-4095/9999")])),
    );
    let addr = serve_router(app).await;
    let gzip = [("accept-encoding", "gzip")];

    let response = get_with(addr, "/json", &gzip).await;
    assert_eq!(header(&response, "content-encoding"), Some("gzip"));
    let vary: Vec<_> = response.headers().get_all("vary").iter().map(|value| value.to_str().unwrap()).collect();
    assert!(vary.contains(&"origin") && vary.contains(&"accept-encoding"), "{vary:?}");

    for (path, encoding) in [("/error", None), ("/text", None), ("/encoded", Some("gzip")), ("/range", None)] {
        let response = get_with(addr, path, &gzip).await;
        assert_eq!(header(&response, "content-encoding"), encoding, "{path}");
        assert!(response.bytes().await.unwrap() == body, "{path}: bytes must be as the handler sent them");
    }
}

/// `/history` rows through the production router and a real database.
#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn large_history_page_is_gzipped_and_negotiated() {
    use futures::FutureExt;
    let url = std::env::var("TEST_DATABASE_URL").expect("opt-in: set TEST_DATABASE_URL to a disposable test database");
    // One connection, so its search_path covers every query.
    let db = PgPoolOptions::new().max_connections(1).connect(&url).await.unwrap();
    let database: String = sqlx::query_scalar("SELECT current_database()").fetch_one(&db).await.unwrap();
    assert!(database.contains("test"), "refusing non-test database {database:?}");
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let schema = format!("cvd_edge_gzip_{}_{nanos}", std::process::id());
    sqlx::query(&format!("CREATE SCHEMA \"{schema}\"")).execute(&db).await.unwrap();
    let outcome = std::panic::AssertUnwindSafe(async {
        sqlx::query(&format!("SET search_path TO \"{schema}\"")).execute(&db).await.unwrap();
        init_db(&db).await.unwrap();
        sqlx::query(
            "INSERT INTO bars (exchange, market, symbol, tf, time, price_open, price_high, price_low, price_close,
                delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades)
             SELECT 'binance', 'spot', 'BTC', '1m', 1699999200 + 60 * k + 59, 100, 101, 99, 100.5,
                1, k + 1, 0.02, 0.01, 2, 1, 3
             FROM generate_series(0, 799) AS k",
        )
        .execute(&db)
        .await
        .unwrap();
        let mut state = tests::state().await;
        state.db = db.clone();
        let addr = serve_router(app_router(Arc::new(state))).await;
        let path = "/history?exchange=binance&market=spot&symbol=BTC&tf=1m&series=spot-v1&limit=500";
        let page: serde_json::Value =
            serde_json::from_str(&get_with(addr, path, &[]).await.text().await.unwrap()).unwrap();
        assert_eq!(page["bars"].as_array().unwrap().len(), 500);
        assert!(page["bars"].as_array().unwrap().iter().all(|bar| bar.get("quality").is_none()));
        assert!(page.get("quality_v1").is_none(), "stored rows have no observations");
        assert_json_negotiates(addr, path).await;
    })
    .catch_unwind()
    .await;
    let _ = sqlx::query(&format!("DROP SCHEMA \"{schema}\" CASCADE")).execute(&db).await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}
