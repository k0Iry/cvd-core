//! Local-only operator CLI: `cvd backfill retry EXCHANGE MARKET SYMBOL`.
//!
//! The running server listens on a private Unix socket (`cvd-ops.sock`, mode
//! 0600) next to the outbox; the CLI needs no credentials, database or HTTP
//! route. One command per connection, bounded in length and time.
//!
//! `retry` validates the source and its replay boundary, then delegates to
//! `recovery::backfill::rearm_needs_backfill`, which moves one
//! `needs_backfill` source back to `recovering` without touching any cursor.
//! Accepted: Binance (all markets) and Coinbase spot, whose workers resume
//! from the processed cursor or the durable boundary with gap checks.
//! Refused: Coinbase USDC (DRB) and any source without a usable boundary;
//! restart the process instead. See docs/backfill-cli.md.
use std::{
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::Serialize;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
};

use crate::{
    types::{Exchange, Market, Symbol},
    AppState,
};

pub const SOCKET_NAME: &str = "cvd-ops.sock";
/// Longest accepted command line (bytes, excluding the newline).
pub const MAX_COMMAND: usize = 256;
const MAX_REPLY: usize = 8 * 1024;
/// Per-connection bound on the server; the client waits slightly longer.
pub const IO_TIMEOUT: Duration = Duration::from_secs(5);
const USAGE: &str = "usage: cvd backfill retry EXCHANGE MARKET SYMBOL (e.g. `cvd backfill retry binance spot BTC`)";

/// Socket path: the directory of the outbox file.
pub fn socket_path(outbox_path: &Path) -> PathBuf {
    outbox_path.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new(".")).join(SOCKET_NAME)
}

fn outbox_path_from_env() -> PathBuf {
    // Same variable and default as the server's outbox.
    PathBuf::from(std::env::var("CVD_OUTBOX_PATH").unwrap_or_else(|_| "data/outbox.sqlite".into()))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Source {
    pub exchange: Exchange,
    pub market: Market,
    pub symbol: Symbol,
}

/// Exact, case-sensitive names of a configured instrument (no defaults).
pub fn parse_source(exchange: &str, market: &str, symbol: &str) -> Result<Source> {
    crate::types::INSTRUMENTS
        .iter()
        .find(|i| i.exchange.as_str() == exchange && i.market.as_str() == market && i.symbol.as_str() == symbol)
        .map(|i| Source { exchange: i.exchange, market: i.market, symbol: i.symbol })
        .ok_or_else(|| {
            anyhow!("unknown source `{exchange} {market} {symbol}`; names are exact, e.g. `binance spot BTC`")
        })
}

/// The wire command: exactly `retry EXCHANGE MARKET SYMBOL`, single spaces.
pub fn parse_command(line: &str) -> Result<Source> {
    match line.split(' ').collect::<Vec<_>>().as_slice() {
        ["retry", exchange, market, symbol] => parse_source(exchange, market, symbol),
        _ => bail!("unsupported command; expected `retry EXCHANGE MARKET SYMBOL`"),
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct RetryReport {
    pub exchange: &'static str,
    pub market: &'static str,
    pub symbol: &'static str,
    pub previous_detail: Option<String>,
    /// Last processed (ingested) trade ID the replay resumes after. In memory
    /// only, not durable: a restart resumes from the durable boundary instead.
    pub processed_trade_cursor: Option<String>,
    /// Replay boundary in ms: the last processed trade time, else the durable
    /// closed-minute boundary set at startup.
    pub boundary_from_ms: Option<i64>,
    pub outbox_pending: i64,
}

/// Refuse sources whose worker would not resume gap-checked from a boundary.
/// Mirrors what each worker reads; the shared helper re-checks the terminal
/// state under the ingestion lock order (ingestion is refused while terminal).
async fn validate(state: &AppState, source: Source, name: &str) -> Result<()> {
    let Source { exchange, market, symbol } = source;
    ensure!(
        exchange == Exchange::Binance || market == Market::Spot,
        "{name} (Coinbase USDC / DRB) cannot be re-armed in-process; restart the process to re-arm it"
    );
    let shard = state.shards.get(&(exchange, market, symbol)).ok_or_else(|| anyhow!("{name} is not configured"))?;
    let engine = shard.engine.lock().await;
    let recovery = shard.recovery.read().await;
    ensure!(recovery.needs_backfill(), "{name} is {}, not needs_backfill; nothing to re-arm", recovery.state);
    let cursor = engine.last_trade_id.as_deref();
    ensure!(
        cursor.is_none_or(|id| id.parse::<u64>().is_ok()),
        "{name} has a non-numeric trade cursor; replay could not be gap-checked; restart the process"
    );
    let has_boundary = match exchange {
        // Binance replays by `fromId` after a numeric cursor, else by sub-hour
        // windows from the durable closed-minute boundary; nothing else.
        Exchange::Binance => cursor.is_some() || engine.recovery_from_ms.is_some(),
        // Coinbase spot: cursor, witnessed bootstrap origin or durable boundary.
        Exchange::Coinbase => {
            cursor.is_some()
                || engine.spot_bootstrap_id.is_some()
                || engine.last_trade_ms.or(engine.recovery_from_ms).is_some()
        }
    };
    ensure!(
        has_boundary,
        "{name} has no processed trade cursor or durable boundary; a re-arm could skip the gap; restart the process"
    );
    Ok(())
}

/// Re-arm one `needs_backfill` source through the shared recovery helper.
/// Never moves, clears or invents a cursor; continuity checks still apply.
pub async fn retry(state: &AppState, source: Source) -> Result<RetryReport> {
    let Source { exchange, market, symbol } = source;
    let name = format!("{} {} {}", exchange.as_str(), market.as_str(), symbol.as_str());
    validate(state, source, &name).await?;
    let report = crate::recovery::backfill::rearm_needs_backfill(state, exchange, market, symbol)
        .await
        .with_context(|| format!("{name}: re-arm refused"))?;
    Ok(RetryReport {
        exchange: exchange.as_str(),
        market: market.as_str(),
        symbol: symbol.as_str(),
        previous_detail: report.previous_detail,
        processed_trade_cursor: report.durable_cursor,
        boundary_from_ms: report.durable_from_ms,
        outbox_pending: report.outbox_pending,
    })
}

/// Bind the private socket. An existing path is replaced only if it is a
/// socket owned by this user that refuses connections (stale); a live socket,
/// an unprobeable one or any other file is refused. The replacement is an
/// atomic rename, so the path never disappears in between.
pub fn bind(path: &Path) -> Result<UnixListener> {
    let staging = path.with_file_name(format!("{SOCKET_NAME}.{}.tmp", std::process::id()));
    // Only a leftover staging socket from a reused PID is cleared.
    if std::fs::symlink_metadata(&staging).is_ok_and(|meta| meta.file_type().is_socket()) {
        std::fs::remove_file(&staging)?;
    }
    let listener = UnixListener::bind(&staging).with_context(|| format!("bind {}", staging.display()))?;
    let installed = (|| -> Result<()> {
        std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o600))?;
        let uid = std::fs::symlink_metadata(&staging)?.uid();
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            ensure!(
                meta.file_type().is_socket(),
                "{} exists and is not a socket; refusing to replace it",
                path.display()
            );
            ensure!(meta.uid() == uid, "{} is owned by another user; refusing to replace it", path.display());
            match std::os::unix::net::UnixStream::connect(path) {
                Ok(_) => bail!("{} is in use by a running server; refusing to replace it", path.display()),
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => {}
                Err(error) => bail!("{} could not be probed ({error}); refusing to replace it", path.display()),
            }
        }
        std::fs::rename(&staging, path)?;
        Ok(())
    })();
    if let Err(error) = installed {
        let _ = std::fs::remove_file(&staging);
        return Err(error);
    }
    Ok(listener)
}

/// Bind and serve in the background; failure leaves the server running
/// without the operator socket.
pub fn spawn(state: Arc<AppState>, path: PathBuf) {
    match bind(&path).and_then(|listener| Ok((listener, std::fs::metadata(&path)?.uid()))) {
        Ok((listener, uid)) => {
            println!("operator socket: {}", path.display());
            tokio::spawn(serve(state, listener, uid, IO_TIMEOUT));
        }
        Err(error) => eprintln!("operator socket disabled: {error:#}"),
    }
}

pub async fn serve(state: Arc<AppState>, listener: UnixListener, uid: u32, timeout: Duration) {
    loop {
        match listener.accept().await {
            // Sequential and time-bounded: one operator command at a time.
            Ok((stream, _)) => {
                let _ = tokio::time::timeout(timeout * 2, handle(&state, stream, uid, timeout)).await;
            }
            Err(error) => {
                eprintln!("operator socket accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

async fn handle(state: &AppState, mut stream: UnixStream, uid: u32, timeout: Duration) -> Result<()> {
    ensure!(stream.peer_cred()?.uid() == uid, "operator socket peer is another user");
    let reply = match tokio::time::timeout(timeout, read_line(&mut stream, MAX_COMMAND)).await {
        Err(_) => Err(anyhow!("command timed out")),
        Ok(line) => match line.and_then(|line| parse_command(&line)) {
            Ok(source) => match tokio::time::timeout(timeout, retry(state, source)).await {
                Ok(report) => report,
                Err(_) => Err(anyhow!("retry timed out waiting for the source")),
            },
            Err(error) => Err(error),
        },
    };
    let body = match reply {
        Ok(report) => serde_json::json!({ "ok": true, "report": report }),
        Err(error) => serde_json::json!({ "ok": false, "error": format!("{error:#}") }),
    };
    let mut bytes = serde_json::to_vec(&body)?;
    bytes.push(b'\n');
    tokio::time::timeout(timeout, stream.write_all(&bytes)).await??;
    Ok(())
}

/// One newline-terminated UTF-8 line of at most `max` bytes.
async fn read_line(stream: &mut UnixStream, max: usize) -> Result<String> {
    let mut line = Vec::new();
    let mut chunk = [0_u8; 256];
    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        line.extend_from_slice(&chunk[..read]);
        if let Some(end) = line.iter().position(|byte| *byte == b'\n') {
            line.truncate(end);
            break;
        }
        ensure!(line.len() <= max, "command longer than {max} bytes");
    }
    ensure!(line.len() <= max, "command longer than {max} bytes");
    String::from_utf8(line).context("command is not UTF-8")
}

/// Client side: send one command, return the server's JSON reply.
pub async fn request(path: &Path, command: &str) -> Result<serde_json::Value> {
    ensure!(command.len() <= MAX_COMMAND && !command.contains('\n'), "command too long");
    let exchange = async {
        let mut stream = UnixStream::connect(path)
            .await
            .with_context(|| format!("connect {} (is the server running?)", path.display()))?;
        stream.write_all(format!("{command}\n").as_bytes()).await?;
        let reply = read_line(&mut stream, MAX_REPLY).await?;
        serde_json::from_str(&reply).context("malformed server reply")
    };
    tokio::time::timeout(IO_TIMEOUT * 3, exchange).await.map_err(|_| anyhow!("server did not reply in time"))?
}

/// `cvd backfill ...` entry point; `args` excludes the program name.
pub async fn run_cli(args: &[String]) -> Result<()> {
    let source = match args {
        [backfill, retry, exchange, market, symbol] if backfill == "backfill" && retry == "retry" => {
            parse_source(exchange, market, symbol)?
        }
        _ => bail!("{USAGE}"),
    };
    let command = format!("retry {} {} {}", source.exchange.as_str(), source.market.as_str(), source.symbol.as_str());
    let reply = request(&socket_path(&outbox_path_from_env()), &command).await?;
    println!("{}", serde_json::to_string_pretty(&reply)?);
    ensure!(reply["ok"] == serde_json::Value::Bool(true), "re-arm refused");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ingestion::Trade, recovery::RecoveryDiagnostics};

    fn src(exchange: Exchange, market: Market, symbol: Symbol) -> Source {
        Source { exchange, market, symbol }
    }

    async fn terminal(state: &AppState, source: Source, cursor: Option<&str>) {
        let shard = crate::pick_shard(state, source.exchange, source.market, source.symbol);
        let mut engine = shard.engine.lock().await;
        engine.last_trade_id = cursor.map(str::to_string);
        engine.last_trade_ms = cursor.map(|_| 1_000);
        engine.recovery_from_ms = Some(1_000);
        *shard.recovery.write().await = RecoveryDiagnostics {
            state: "needs_backfill".into(),
            detail: Some("gap".into()),
            ..RecoveryDiagnostics::default()
        };
        *shard.stream_error.write().await = Some("needs_backfill: gap".into());
    }

    async fn state_of(state: &AppState, source: Source) -> String {
        crate::pick_shard(state, source.exchange, source.market, source.symbol).recovery.read().await.state.clone()
    }

    #[test]
    fn parsing_is_exact_and_refuses_unsupported_commands() {
        assert_eq!(parse_command("retry binance spot BTC").unwrap(), src(Exchange::Binance, Market::Spot, Symbol::Btc));
        assert_eq!(
            parse_command("retry coinbase usdc ETH").unwrap(),
            src(Exchange::Coinbase, Market::Usdc, Symbol::Eth)
        );
        for bad in [
            "retry Binance spot BTC",
            "retry binance SPOT BTC",
            "retry binance spot btc",
            "retry binance bogus BTC",
            "retry binance spot DOGE",
            "retry coinbase spot SOL",
            "retry coinbase usdm BTC",
            "retry binance  spot BTC",
            "retry binance spot BTC ",
            "retry binance spot",
            "retry binance spot BTC extra",
            "rearm binance spot BTC",
            "",
        ] {
            assert!(parse_command(bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn socket_lives_in_the_outbox_directory() {
        assert_eq!(socket_path(Path::new("/srv/cvd/outbox.sqlite")), Path::new("/srv/cvd/cvd-ops.sock"));
        assert_eq!(socket_path(Path::new("outbox.sqlite")), Path::new("./cvd-ops.sock"));
    }

    async fn clear_boundary(state: &AppState, source: Source) {
        let shard = crate::pick_shard(state, source.exchange, source.market, source.symbol);
        let mut engine = shard.engine.lock().await;
        engine.last_trade_id = None;
        engine.last_trade_ms = None;
        engine.spot_bootstrap_id = None;
        engine.recovery_from_ms = None;
    }

    #[tokio::test]
    async fn refuses_drb_missing_boundary_and_non_terminal_sources() {
        let state = crate::tests::state().await;
        // DRB (Coinbase USDC) is re-armed by restart only, even with a cursor.
        for symbol in [Symbol::Btc, Symbol::Eth] {
            let drb = src(Exchange::Coinbase, Market::Usdc, symbol);
            terminal(&state, drb, Some("100")).await;
            assert!(retry(&state, drb).await.unwrap_err().to_string().contains("DRB"));
            assert_eq!(state_of(&state, drb).await, "needs_backfill");
        }
        // Missing boundary: Binance with only a processed trade time (no
        // cursor, no durable boundary) would skip the gap; so would bare spot.
        let binance = src(Exchange::Binance, Market::Spot, Symbol::Btc);
        terminal(&state, binance, None).await;
        clear_boundary(&state, binance).await;
        crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc).engine.lock().await.last_trade_ms =
            Some(1_000);
        assert!(retry(&state, binance).await.unwrap_err().to_string().contains("boundary"));
        assert_eq!(state_of(&state, binance).await, "needs_backfill");
        let spot = src(Exchange::Coinbase, Market::Spot, Symbol::Eth);
        terminal(&state, spot, None).await;
        clear_boundary(&state, spot).await;
        assert!(retry(&state, spot).await.unwrap_err().to_string().contains("boundary"));
        assert_eq!(state_of(&state, spot).await, "needs_backfill");
        // A non-numeric cursor cannot be gap-checked.
        let usdm = src(Exchange::Binance, Market::Usdm, Symbol::Eth);
        terminal(&state, usdm, Some("abc")).await;
        assert!(retry(&state, usdm).await.unwrap_err().to_string().contains("non-numeric"));
        assert_eq!(state_of(&state, usdm).await, "needs_backfill");
        // Not terminal: nothing to re-arm.
        let live = src(Exchange::Binance, Market::Usdm, Symbol::Btc);
        assert!(retry(&state, live).await.unwrap_err().to_string().contains("not needs_backfill"));
        assert_eq!(state_of(&state, live).await, "starting");
    }

    #[tokio::test]
    async fn every_binance_market_and_coinbase_spot_rearm_with_a_validated_boundary() {
        let state = crate::tests::state().await;
        for instrument in crate::types::INSTRUMENTS.iter().filter(|i| i.exchange == Exchange::Binance) {
            let source = src(instrument.exchange, instrument.market, instrument.symbol);
            terminal(&state, source, Some("41")).await;
            let report = retry(&state, source).await.unwrap();
            assert_eq!(report.processed_trade_cursor.as_deref(), Some("41"));
            assert_eq!(state_of(&state, source).await, "recovering", "{source:?}");
        }
        // Binance after a restart: no cursor, durable closed-minute boundary.
        let binance = src(Exchange::Binance, Market::Spot, Symbol::Eth);
        terminal(&state, binance, None).await;
        let report = retry(&state, binance).await.unwrap();
        assert_eq!((report.processed_trade_cursor, report.boundary_from_ms), (None, Some(1_000)));
        // Coinbase spot: a processed cursor, or a witnessed bootstrap origin only.
        let btc = src(Exchange::Coinbase, Market::Spot, Symbol::Btc);
        terminal(&state, btc, Some("100")).await;
        assert_eq!(retry(&state, btc).await.unwrap().processed_trade_cursor.as_deref(), Some("100"));
        let eth = src(Exchange::Coinbase, Market::Spot, Symbol::Eth);
        terminal(&state, eth, None).await;
        clear_boundary(&state, eth).await;
        crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Eth)
            .engine
            .lock()
            .await
            .spot_bootstrap_id = Some(7);
        retry(&state, eth).await.unwrap();
        assert_eq!(state_of(&state, eth).await, "recovering");
    }

    #[tokio::test]
    async fn rearm_resumes_contiguously_from_the_processed_cursor() {
        let state = crate::tests::state().await;
        let source = src(Exchange::Binance, Market::Spot, Symbol::Btc);
        terminal(&state, source, Some("100")).await;
        let trade =
            Trade { id: "101".into(), timestamp_ms: 2_000, price: 100.0, base: 1.0, quote: 100.0, is_buy: true };
        // Contract: terminal sources refuse ingestion until re-armed.
        assert!(crate::ingestion::ingest_trade(&state, Exchange::Binance, Market::Spot, Symbol::Btc, trade.clone())
            .await
            .is_err());
        let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
        let report = retry(&state, source).await.unwrap();
        assert_eq!(report.processed_trade_cursor.as_deref(), Some("100"));
        assert_eq!(report.previous_detail.as_deref(), Some("gap"));
        let json = serde_json::to_value(&report).unwrap();
        assert!(json.get("processed_trade_cursor").is_some() && json.get("durable_cursor").is_none());
        assert_eq!(shard.recovery.read().await.state, "recovering");
        assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("100"), "cursor unchanged");
        // The worker path: contiguous replay check, ingestion, live.
        crate::recovery::binance_before(&state, Market::Spot, Symbol::Btc, &trade, None).await.unwrap();
        crate::ingestion::ingest_trade(&state, Exchange::Binance, Market::Spot, Symbol::Btc, trade).await.unwrap();
        crate::recovery::mark_live(&state, Exchange::Binance, Market::Spot, Symbol::Btc).await;
        assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("101"));
        assert_eq!(state_of(&state, source).await, "live");
        // A second retry is refused: no longer terminal.
        assert!(retry(&state, source).await.is_err());
    }

    /// Loopback Coinbase Exchange trades 1..=top (newest first, `after` =
    /// strictly older IDs, `cb-after` = oldest ID of the page).
    async fn spot_history(top: u64, calls: Arc<std::sync::atomic::AtomicUsize>) -> String {
        use axum::{extract::Query, response::IntoResponse, routing::get, Json, Router};
        let app = Router::new().route(
            "/products/BTC-USD/trades",
            get(move |Query(q): Query<std::collections::HashMap<String, String>>| {
                calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    let limit: usize = q.get("limit").map_or(100, |l| l.parse().unwrap());
                    let after: u64 = q.get("after").map_or(top + 1, |a| a.parse().unwrap());
                    let ids: Vec<u64> = (1..after.min(top + 1)).rev().take(limit).collect();
                    let rows: Vec<_> = ids
                        .iter()
                        .map(|id| {
                            let time = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(60_000 + *id as i64)
                                .unwrap()
                                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                            serde_json::json!({"trade_id": id, "time": time, "price": "10", "size": "1",
                                "side": if id % 2 == 0 { "buy" } else { "sell" }})
                        })
                        .collect();
                    match ids.last() {
                        Some(oldest) => ([("cb-after", oldest.to_string())], Json(rows)).into_response(),
                        None => Json(rows).into_response(),
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    fn spot_trade(id: u64) -> Trade {
        // Same units as REST (maker side "sell" is a taker buy).
        Trade {
            id: id.to_string(),
            timestamp_ms: 60_000 + id as i64,
            price: 10.0,
            base: 1.0,
            quote: 10.0,
            is_buy: id % 2 == 1,
        }
    }

    #[tokio::test]
    async fn socket_retry_unblocks_the_waiting_coinbase_spot_worker() {
        use crate::recovery::spot::{run_spot_worker_with_base, SpotInput};
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        let dir = tempfile::tempdir().unwrap();
        let (state, path) = served(dir.path(), IO_TIMEOUT).await;
        let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
        crate::ingestion::ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100))
            .await
            .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let base = spot_history(104, calls.clone()).await;
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        let worker = tokio::spawn(run_spot_worker_with_base(state.clone(), Symbol::Btc, rx, base));
        crate::recovery::reject_source(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, "gap".into()).await;
        // Terminal: the worker waits, dropping input, and fetches nothing.
        tx.send(SpotInput::Trade(spot_trade(103))).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(calls.load(SeqCst), 0, "terminal source must not fetch");
        assert!(!worker.is_finished(), "worker waits for a re-arm");
        assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("100"));
        let reply = request(&path, "retry coinbase spot BTC").await.unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["report"]["processed_trade_cursor"], "100");
        tx.send(SpotInput::Trade(spot_trade(104))).await.unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let now = shard.recovery.read().await.clone();
                assert!(!now.needs_backfill(), "became terminal: {:?}", now.detail);
                if now.state == "live" && shard.engine.lock().await.last_trade_id.as_deref() == Some("104") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("re-armed worker did not resume");
        assert!(calls.load(SeqCst) > 0, "dropped IDs are recovered from history");
        assert_eq!(shard.engine.lock().await.sec.trades, 5, "100..=104 exactly once, none skipped");
        drop(tx);
        worker.await.unwrap();
    }

    #[tokio::test]
    async fn socket_retry_with_contiguous_next_trade_marks_idle_live_worker_live() {
        use crate::recovery::spot::{run_spot_worker_with_base, SpotInput};
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        let dir = tempfile::tempdir().unwrap();
        let (state, path) = served(dir.path(), IO_TIMEOUT).await;
        let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
        crate::ingestion::ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100))
            .await
            .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let base = spot_history(101, calls.clone()).await;
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        let worker = tokio::spawn(run_spot_worker_with_base(state.clone(), Symbol::Btc, rx, base));
        let settled = |want: &'static str| {
            let shard = shard.clone();
            async move {
                tokio::time::timeout(Duration::from_secs(20), async {
                    loop {
                        let now = shard.recovery.read().await.state.clone();
                        if now == "live" && shard.engine.lock().await.last_trade_id.as_deref() == Some(want) {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap_or_else(|_| panic!("not live at {want}"))
            }
        };
        // Startup episode, then the worker idles on its fast path.
        tx.send(SpotInput::Trade(spot_trade(101))).await.unwrap();
        settled("101").await;
        let fetched = calls.load(SeqCst);
        // The adapter marks the source terminal while the worker idles; the
        // operator re-arms over the socket; the next trade is contiguous.
        crate::recovery::reject_source(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, "gap".into()).await;
        let reply = request(&path, "retry coinbase spot BTC").await.unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["report"]["processed_trade_cursor"], "101");
        tx.send(SpotInput::Trade(spot_trade(102))).await.unwrap();
        settled("102").await;
        assert_eq!(*shard.stream_error.read().await, None, "re-arm diagnostics cleared");
        assert_eq!(calls.load(SeqCst), fetched, "contiguous: no history needed");
        assert_eq!(shard.engine.lock().await.sec.trades, 3, "100..=102 exactly once");
        drop(tx);
        worker.await.unwrap();
        assert_eq!(state_of(&state, src(Exchange::Coinbase, Market::Spot, Symbol::Btc)).await, "live");
    }

    async fn served(dir: &Path, timeout: Duration) -> (Arc<AppState>, PathBuf) {
        let state = Arc::new(crate::tests::state().await);
        let path = dir.join(SOCKET_NAME);
        let listener = bind(&path).unwrap();
        let uid = std::fs::metadata(&path).unwrap().uid();
        tokio::spawn(serve(state.clone(), listener, uid, timeout));
        (state, path)
    }

    #[tokio::test]
    async fn private_socket_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let (state, path) = served(dir.path(), IO_TIMEOUT).await;
        let meta = std::fs::symlink_metadata(&path).unwrap();
        assert!(meta.file_type().is_socket());
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        let source = src(Exchange::Binance, Market::Coinm, Symbol::Btc);
        terminal(&state, source, Some("7")).await;
        let reply = request(&path, "retry binance coinm BTC").await.unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["report"]["processed_trade_cursor"], "7");
        assert_eq!(state_of(&state, source).await, "recovering");
        let refused = request(&path, "retry coinbase usdc BTC").await.unwrap();
        assert_eq!(refused["ok"], false);
        assert!(refused["error"].as_str().unwrap().contains("DRB"), "{refused}");
        let unknown_symbol = request(&path, "retry binance spot DOGE").await.unwrap();
        assert!(unknown_symbol["error"].as_str().unwrap().contains("unknown source"));
        let unknown = request(&path, "status").await.unwrap();
        assert!(unknown["error"].as_str().unwrap().contains("unsupported"));
        assert!(request(&path, &"x".repeat(MAX_COMMAND + 1)).await.is_err(), "client bounds the command");
    }

    #[tokio::test]
    async fn server_bounds_command_length_and_time() {
        let dir = tempfile::tempdir().unwrap();
        let (_state, path) = served(dir.path(), Duration::from_millis(200)).await;
        let mut long = UnixStream::connect(&path).await.unwrap();
        long.write_all(&vec![b'a'; MAX_COMMAND + 10]).await.unwrap();
        let reply = read_line(&mut long, MAX_REPLY).await.unwrap();
        assert!(reply.contains("longer than"), "{reply}");
        let mut slow = UnixStream::connect(&path).await.unwrap();
        slow.write_all(b"retry binance").await.unwrap();
        let reply = read_line(&mut slow, MAX_REPLY).await.unwrap();
        assert!(reply.contains("timed out"), "{reply}");
        // Still serving afterwards.
        assert_eq!(request(&path, "retry binance spot BTC").await.unwrap()["ok"], false);
    }

    #[tokio::test]
    async fn existing_paths_are_handled_safely() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SOCKET_NAME);
        // Stale socket (no listener) is replaced.
        drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
        let listener = bind(&path).unwrap();
        // Live socket is refused and left in place.
        assert!(bind(&path).unwrap_err().to_string().contains("in use"));
        assert!(std::fs::symlink_metadata(&path).unwrap().file_type().is_socket());
        drop(listener);
        // Any other file is refused and left untouched.
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"keep").unwrap();
        assert!(bind(&path).unwrap_err().to_string().contains("not a socket"));
        assert_eq!(std::fs::read(&path).unwrap(), b"keep");
        // A symlink (even to a socket path) is not a socket and is refused.
        std::fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(dir.path().join("elsewhere.sock"), &path).unwrap();
        assert!(bind(&path).unwrap_err().to_string().contains("not a socket"));
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"keep").unwrap();
        let leftovers: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(leftovers.len(), 1, "no staging socket left behind: {leftovers:?}");
    }
}
