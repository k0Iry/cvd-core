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
    for (dir, token) in builds.iter().zip(["local-wasm-26", "local-wasm-27"]) {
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
    let cache = |addr, path: &'static str| async move {
        let response = get_with(addr, path, &[]).await;
        (response.status().as_u16(), header(&response, "cache-control").unwrap().to_owned())
    };
    // The same URL is immutable only on the build whose page references it.
    for (path, on_old, on_new) in
        [("/js/app.js?v=local-wasm-26", IMMUTABLE, "no-cache"), ("/js/app.js?v=local-wasm-27", "no-cache", IMMUTABLE)]
    {
        assert_eq!(cache(old, path).await, (200, on_old.into()), "{path}");
        assert_eq!(cache(new, path).await, (200, on_new.into()), "{path}");
    }
    assert_eq!(cache(new, "/css/app.css?v=local-wasm-27").await, (200, IMMUTABLE.into()));
    // The trusted modules follow the same rule and keep their exact bytes.
    for path in TRUSTED_WASM {
        let source = std::fs::read(builds[1].path().join(&path[1..])).unwrap();
        for (query, policy) in [
            ("?v=local-wasm-27", IMMUTABLE),
            ("?v=local-wasm-26", "no-cache"),
            ("?v=local-wasm-28", "no-cache"),
            ("", "no-cache"),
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
        "/index.html?v=local-wasm-27",
        "/?v=local-wasm-27",
        "/js/app.js",
        "/js/app.js?v=",
        "/js/app.js?v=local-wasm-270",
        "/js/app.js?v=local-wasm-27&x=1",
        "/js/app.js?x=1&v=local-wasm-27",
        "/wasm-host/x.wasm?v=local-wasm-27",
        "/wasm-host/assets.json?v=local-wasm-27",
        "/meta?v=local-wasm-27",
        "/health?v=local-wasm-27",
        "/livez?v=local-wasm-27",
    ] {
        assert_eq!(cache(new, path).await, (200, "no-cache".into()), "{path}");
    }
    assert_eq!(cache(new, "/js/missing.js?v=local-wasm-27").await, (404, "no-cache".into()));

    // Revalidation keeps the policy and Vary of the matching 200.
    for (path, policy) in [("/js/app.js?v=local-wasm-27", IMMUTABLE), ("/", "no-cache")] {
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

    // Any other length, a non-digit or a second token disables the policy.
    let malformed = [
        "local-wasm-".to_owned(),
        "local-wasm-1234567".to_owned(),
        format!("local-wasm-{}", &digits[..63]),
        format!("local-wasm-{}", &digits[..65]),
        format!("local-wasm-{}a", &digits[..63]),
    ];
    let mixed = ["local-wasm-27".to_owned(), format!("local-wasm-{}4", &digits[..63])];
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

#[tokio::test]
async fn shipped_page_references_one_token_and_it_is_immutable() {
    let dir = tests::state().await.static_dir;
    let tokens = shipped_tokens(&dir);
    assert_eq!(tokens.len(), 1, "page and scripts must agree: {tokens:?}");
    let token = tokens.first().unwrap();
    let addr = serve(&dir).await;
    for path in [
        "css/app.css",
        "js/app.js",
        "js/chart.js",
        "js/book-panel.js",
        "js/screenshot.js",
        "wasm-host/host-bridge.js",
        "wasm-host/plugin-worker.js",
    ] {
        let response = get_with(addr, &format!("/{path}?v={token}"), &[("accept-encoding", "gzip")]).await;
        assert_eq!(header(&response, "cache-control"), Some(IMMUTABLE), "{path}");
        assert_eq!(header(&response, "content-encoding"), Some("gzip"), "{path}");
    }

    // The import map is the only inline script. It names exactly the two
    // vendored libraries at the current token, and the CSP hashes its text.
    let html = std::fs::read_to_string(dir.join("index.html")).unwrap().replace("\r\n", "\n");
    let (_, map) = html.split_once("<script type=\"importmap\">").unwrap();
    let (map, _) = map.split_once("</script>").unwrap();
    let charts = "/vendor/lightweight-charts-5.3.0/lightweight-charts.standalone.production.mjs";
    let histogram = "/vendor/lwc-plugin-dual-range-histogram-series-1.0.0/dual-range-histogram-series.standalone.js";
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(map).unwrap(),
        serde_json::json!({"imports": {
            "lightweight-charts": format!("{charts}?v={token}"),
            "@tradingview/lwc-plugin-dual-range-histogram-series": format!("{histogram}?v={token}"),
        }})
    );
    for path in [charts, histogram] {
        let response = get_with(addr, &format!("{path}?v={token}"), &[]).await;
        assert_eq!(
            (response.status(), header(&response, "cache-control")),
            (StatusCode::OK, Some(IMMUTABLE)),
            "{path}"
        );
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
