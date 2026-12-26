//! HTTP edge: static and API gzip, cache policy, security headers and the process
//! liveness probe. Nothing here reads the database, the outbox or a source.
//!
//! Cache rule: only `.js`/`.mjs`/`.css` and the two trusted runtime modules,
//! requested with exactly the assembled `?v=` token that the deployed
//! `index.html` references, are immutable. Everything else (HTML, API, other
//! wasm, the wasm manifest, the source placeholder, unversioned, stale or
//! future tokens, errors) is `no-cache`.
//! Changed bytes therefore need a new token; see docs/deployment.md.

use std::{
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream},
    path::Path,
    sync::Arc,
    time::Duration,
};

use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    middleware::{from_fn_with_state, Next},
    response::Response,
    Router,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use sha2::{Digest, Sha256};
use tower_http::{
    compression::{predicate::SizeAbove, CompressionLayer, Predicate},
    services::ServeDir,
};

const IMMUTABLE: HeaderValue = HeaderValue::from_static("public, max-age=31536000, immutable");
const NO_CACHE: HeaderValue = HeaderValue::from_static("no-cache");
const CSP_REPORT_ONLY: HeaderName = HeaderName::from_static("content-security-policy-report-only");
const MIN_GZIP_BYTES: u16 = 1024;
const TRUSTED_WASM: [&str; 2] = ["/wasm-host/cvd_browser_host.wasm", "/wasm-host/cvd_browser_coordinator.wasm"];

/// Facts taken once, at startup, from the deployed `index.html`.
struct StaticPolicy {
    /// `v=<token>`, or `None` when the page has no single assembled token.
    current_query: Option<String>,
    csp: HeaderValue,
}

impl StaticPolicy {
    fn from_index(html: &str) -> Self {
        Self { current_query: build_token(html).map(|token| format!("v={token}")), csp: csp(html) }
    }

    fn is_current_asset(&self, path: &str, query: Option<&str>) -> bool {
        let versionable =
            matches!(path.rsplit_once('.'), Some((_, "js" | "mjs" | "css"))) || TRUSTED_WASM.contains(&path);
        versionable && query.is_some() && query == self.current_query.as_deref()
    }
}

/// The page's only `?v=` token, if it is an assembled content fingerprint
/// (exactly 64 digits). The source placeholder does not identify content, so
/// it, like mixed or malformed tokens, disables immutable caching.
fn build_token(html: &str) -> Option<&str> {
    let mut tokens = html.split("?v=").skip(1).map(|rest| rest.split(['"', '\'', '&', '#', '<', ' ']).next().unwrap());
    let token = tokens.next()?;
    let digits = token.strip_prefix("local-wasm-")?;
    let valid = digits.len() == 64 && digits.bytes().all(|b| b.is_ascii_digit());
    (valid && tokens.all(|other| other == token)).then_some(token)
}

/// CSP hash sources for inline scripts (the import map). Browsers hash the
/// text after newline normalization.
fn inline_script_hashes(html: &str) -> Vec<String> {
    let html = html.replace("\r\n", "\n");
    html.split("<script")
        .skip(1)
        .filter_map(|rest| {
            let (attributes, rest) = rest.split_once('>')?;
            let (body, _) = rest.split_once("</script>")?;
            (!attributes.contains("src=")).then(|| format!("'sha256-{}'", BASE64.encode(Sha256::digest(body))))
        })
        .collect()
}

/// Everything the current page uses: same-origin modules, Worker, fetch and
/// WebSocket, WebAssembly, chart-library inline styles, and data:/blob: images
/// for screenshots. No external origin.
fn csp(html: &str) -> HeaderValue {
    let hashes: String = inline_script_hashes(html).iter().map(|hash| format!(" {hash}")).collect();
    HeaderValue::try_from(format!(
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'{hashes}; worker-src 'self'; connect-src 'self'; \
         style-src 'self' 'unsafe-inline'; font-src 'self'; \
         img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
    ))
    .expect("CSP is ASCII")
}

fn mime(headers: &HeaderMap) -> String {
    let content_type = headers.get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default();
    content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase()
}

/// Text the page loads. API JSON is gzipped by `gzip_json`; wasm keeps its
/// exact bytes and Content-Length for the manifest check.
fn is_compressible(headers: &HeaderMap) -> bool {
    matches!(mime(headers).as_str(), "text/javascript" | "application/javascript" | "text/css" | "text/html")
}

/// Negotiated gzip for the routes already in `routes`: only a 200
/// `application/json` body above the size gate. The layer itself leaves an
/// encoded or ranged body alone and adds `Accept-Encoding` to `Vary`.
pub fn gzip_json<S: Clone + Send + Sync + 'static>(routes: Router<S>) -> Router<S> {
    let compressible = SizeAbove::new(MIN_GZIP_BYTES).and(
        |status: StatusCode, _: axum::http::Version, headers: &HeaderMap, _: &axum::http::Extensions| {
            status == StatusCode::OK && mime(headers) == "application/json"
        },
    );
    routes.route_layer(CompressionLayer::new().gzip(true).compress_when(compressible))
}

/// The static tree with gzip, cache policy and CSP Report-Only.
pub fn static_files(dir: &Path) -> Router {
    let html = std::fs::read_to_string(dir.join("index.html")).unwrap_or_default();
    let policy = Arc::new(StaticPolicy::from_index(&html));
    if policy.current_query.is_none() {
        eprintln!("static index.html has no single assembled ?v= token; all assets will revalidate");
    }
    let compressible = SizeAbove::new(MIN_GZIP_BYTES).and(
        |_: StatusCode, _: axum::http::Version, headers: &HeaderMap, _: &axum::http::Extensions| {
            is_compressible(headers)
        },
    );
    Router::new()
        .fallback_service(ServeDir::new(dir))
        .layer(CompressionLayer::new().gzip(true).compress_when(compressible))
        .layer(from_fn_with_state(policy, static_headers))
}

async fn static_headers(State(policy): State<Arc<StaticPolicy>>, request: Request, next: Next) -> Response {
    let current = policy.is_current_asset(request.uri().path(), request.uri().query());
    let mut response = next.run(request).await;
    let cacheable = matches!(response.status(), StatusCode::OK | StatusCode::NOT_MODIFIED);
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, if current && cacheable { IMMUTABLE } else { NO_CACHE });
    headers.insert(CSP_REPORT_ONLY, policy.csp.clone());
    // The compression layer sets Vary only when it sees a compressible body;
    // 304 has none, and it must carry the same Vary as its 200.
    if !headers.contains_key(header::VARY) {
        headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    response
}

/// Headers for every response, API included.
pub async fn default_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.entry(header::CACHE_CONTROL).or_insert(NO_CACHE);
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}

/// Process liveness only: the HTTP server accepts and answers. It takes no
/// state, so it cannot lock a shard or query a store. Data readiness and
/// source health are in `/health`.
pub async fn livez() -> &'static str {
    "ok\n"
}

/// `cvd livez`: one local GET /livez for the container HEALTHCHECK, so the
/// image needs no HTTP client. Never opens the database or the outbox.
pub fn probe_livez(listen: SocketAddr) -> anyhow::Result<()> {
    let ip = match listen.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => Ipv4Addr::LOCALHOST.into(),
        IpAddr::V6(ip) if ip.is_unspecified() => Ipv6Addr::LOCALHOST.into(),
        ip => ip,
    };
    let timeout = Duration::from_secs(2);
    let mut stream = TcpStream::connect_timeout(&SocketAddr::new(ip, listen.port()), timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    stream.write_all(b"GET /livez HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?;
    let mut status = [0; 12];
    stream.read_exact(&mut status)?;
    anyhow::ensure!(&status == b"HTTP/1.1 200", "unexpected answer: {}", String::from_utf8_lossy(&status));
    Ok(())
}
