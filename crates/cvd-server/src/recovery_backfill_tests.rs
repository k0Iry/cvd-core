//! Long-gap recovery over real loopback HTTP: Binance startup gaps beyond one
//! hour, Coinbase spot gaps beyond the newest-first page window (with and
//! without a cursor, i.e. after a restart), holes, bounded resumable passes
//! and the operator re-arm of `needs_backfill`.
use super::backfill::rearm_needs_backfill;
use super::spot::{run_spot_worker_with_base, run_spot_worker_with_fetch};
use super::*;
use axum::{extract::Query, response::IntoResponse, routing::get, Json, Router};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::Mutex as StdMutex;

type Params = HashMap<String, String>;

async fn serve(app: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    (base, tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }))
}

// ---------------------------------------------------------------- Binance

/// Durable boundary (next unpersisted minute) and a burst 2.5 hours later.
const FROM: i64 = 10_020_000;
const BURST: i64 = FROM + 9_000_000;

#[derive(Clone)]
struct BinanceTape {
    rows: Arc<Vec<(u64, i64)>>,
    cap: usize,
    native: &'static str,
    log: Arc<StdMutex<Vec<Params>>>,
}

fn binance_app(tape: BinanceTape) -> Router {
    Router::new().route(
        "/aggTrades",
        get(move |Query(q): Query<Params>| {
            let tape = tape.clone();
            async move {
                assert_eq!(q["symbol"], tape.native);
                tape.log.lock().unwrap().push(q.clone());
                let limit = q["limit"].parse::<usize>().unwrap().min(tape.cap);
                let picked: Vec<(u64, i64)> = if let Some(from) = q.get("fromId") {
                    let from: u64 = from.parse().unwrap();
                    tape.rows.iter().copied().filter(|(id, _)| *id >= from).take(limit).collect()
                } else {
                    let start: i64 = q["startTime"].parse().unwrap();
                    let end: i64 = q["endTime"].parse().unwrap();
                    assert!(end >= start && end - start < 3_600_000, "Binance rejects windows of an hour or more");
                    tape.rows.iter().copied().filter(|(_, ms)| (start..=end).contains(ms)).take(limit).collect()
                };
                Json(
                    picked
                        .into_iter()
                        .map(|(id, ms)| {
                            serde_json::json!({"a": id, "s": tape.native, "p": "100", "q": "1", "T": ms, "m": id % 2 == 0})
                        })
                        .collect::<Vec<_>>(),
                )
            }
        }),
    )
}

/// IDs 1..=5 before the boundary, a quiet gap of two full hours, then
/// 6..=2506 inside one second (2506 is the live trigger).
fn binance_rows(missing: &[u64]) -> Vec<(u64, i64)> {
    let mut rows: Vec<_> = (1..=5).map(|id| (id, FROM - 5_000 + id as i64)).collect();
    rows.extend((6..=2506).map(|id| (id, BURST + (id as i64 - 6) / 10)));
    rows.retain(|(id, _)| !missing.contains(id));
    rows
}

async fn binance_setup(missing: &[u64]) -> (crate::AppState, BinanceTape, String, tokio::task::JoinHandle<()>, Trade) {
    let native = crate::types::instrument(Exchange::Binance, Market::Spot, Symbol::Btc).unwrap().native_symbol;
    // Pages capped at 10 rows so the 100-page budget spans several calls.
    let tape = BinanceTape { rows: Arc::new(binance_rows(missing)), cap: 10, native, log: Default::default() };
    let (base, server) = serve(binance_app(tape.clone())).await;
    let state = crate::tests::state().await;
    // Restart shape: no trade cursor, only the durable closed-minute boundary.
    crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc).engine.lock().await.recovery_from_ms =
        Some(FROM);
    let current =
        Trade { id: "2506".into(), timestamp_ms: BURST + 250, price: 100.0, base: 1.0, quote: 100.0, is_buy: true };
    (state, tape, format!("{base}/aggTrades"), server, current)
}

#[tokio::test]
async fn binance_startup_gap_over_one_hour_replays_chronologically_across_bounded_calls() {
    let (state, tape, url, server, current) = binance_setup(&[]).await;
    let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
    let mut cursors = Vec::new();
    let mut done = false;
    for _ in 0..5 {
        match binance_before_with_base(&state, Market::Spot, Symbol::Btc, &current, None, Some(&url)).await {
            Ok(()) => {
                done = true;
                break;
            }
            Err(error) => {
                assert!(error.to_string().contains("page budget exhausted"), "{error}");
                cursors.push(shard.engine.lock().await.last_trade_id.clone());
            }
        }
    }
    assert!(done, "replay never completed");
    // Each bounded call commits progress; the next resumes from that cursor.
    assert_eq!(cursors, [Some("965".to_string()), Some("1965".to_string())]);
    {
        let engine = shard.engine.lock().await;
        assert_eq!(engine.last_trade_id.as_deref(), Some("2505"));
        assert_eq!(engine.sec.trades, 2500, "every trade after the boundary exactly once, none before it");
    }
    let log = tape.log.lock().unwrap().clone();
    let windows: Vec<i64> = log.iter().filter_map(|q| q.get("startTime")).map(|s| s.parse().unwrap()).collect();
    assert_eq!(windows, [FROM, FROM + 3_600_000, FROM + 7_200_000], "chronological sub-hour windows");
    let from_ids: Vec<u64> = log.iter().filter_map(|q| q.get("fromId")).map(|s| s.parse().unwrap()).collect();
    assert_eq!(from_ids[0], 5, "boundary predecessor proof");
    assert_eq!(from_ids[1], 6);
    assert!(from_ids[1..].windows(2).all(|w| w[1] == w[0] + 10), "contiguous fromId pages: {from_ids:?}");
    // The live trigger is then ingested by the adapter exactly once.
    ingest_trade(&state, Exchange::Binance, Market::Spot, Symbol::Btc, current).await.unwrap();
    assert_eq!(shard.engine.lock().await.sec.trades, 2501);
    server.abort();
}

#[tokio::test]
async fn binance_long_replay_stops_at_a_hole_without_skipping_across_retries() {
    let (state, _tape, url, server, current) = binance_setup(&[1000]).await;
    let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
    let mut errors = Vec::new();
    for _ in 0..3 {
        errors.push(
            binance_before_with_base(&state, Market::Spot, Symbol::Btc, &current, None, Some(&url))
                .await
                .unwrap_err()
                .to_string(),
        );
    }
    assert!(errors[0].contains("budget"), "{errors:?}");
    assert!(errors[1].contains("gap") && errors[2].contains("gap"), "{errors:?}");
    let engine = shard.engine.lock().await;
    assert_eq!(engine.last_trade_id.as_deref(), Some("999"));
    assert_eq!(engine.sec.trades, 994);
    drop(engine);
    server.abort();
}

#[tokio::test]
async fn binance_startup_boundary_must_be_contiguous_with_durable_minutes() {
    // Trade 5 (the predecessor of the first post-boundary trade) is missing.
    let (state, _tape, url, server, current) = binance_setup(&[5]).await;
    let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
    for _ in 0..2 {
        let error = binance_before_with_base(&state, Market::Spot, Symbol::Btc, &current, None, Some(&url))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("not contiguous"), "{error}");
        let engine = shard.engine.lock().await;
        assert!(engine.last_trade_id.is_none(), "nothing ingested past an unproven boundary");
        assert_eq!(engine.recovery_from_ms, Some(FROM));
    }
    server.abort();
}

// ---------------------------------------------------------------- Coinbase spot

#[derive(Clone)]
struct SpotTape {
    rows: Arc<Vec<(u64, i64)>>,
    cap: usize,
    calls: Arc<AtomicUsize>,
}

fn iso(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Coinbase Exchange semantics: newest first, `after` = strictly older IDs,
/// `cb-after` = oldest ID of the page; pages capped at `cap` rows.
fn spot_app(tape: SpotTape) -> Router {
    Router::new().route(
        "/products/BTC-USD/trades",
        get(move |Query(q): Query<Params>| {
            let tape = tape.clone();
            async move {
                tape.calls.fetch_add(1, SeqCst);
                let limit = q.get("limit").map_or(100, |l| l.parse::<usize>().unwrap()).min(tape.cap);
                let after = q.get("after").map(|a| a.parse::<u64>().unwrap());
                let page: Vec<(u64, i64)> = tape
                    .rows
                    .iter()
                    .rev()
                    .copied()
                    .filter(|(id, _)| after.is_none_or(|a| *id < a))
                    .take(limit)
                    .collect();
                let body = Json(
                    page.iter()
                        .map(|(id, ms)| {
                            serde_json::json!({
                                "trade_id": id, "time": iso(*ms), "price": "10", "size": "1",
                                "side": if id % 2 == 0 { "buy" } else { "sell" }
                            })
                        })
                        .collect::<Vec<_>>(),
                );
                match page.last() {
                    Some((oldest, _)) => ([("cb-after", oldest.to_string())], body).into_response(),
                    None => body.into_response(),
                }
            }
        }),
    )
}

fn spot_trade(id: u64, ms: i64) -> Trade {
    // Same units as REST (maker side "sell" is a taker buy).
    Trade { id: id.to_string(), timestamp_ms: ms, price: 10.0, base: 1.0, quote: 10.0, is_buy: id % 2 == 1 }
}

async fn spot_setup(
    top: u64,
    ms: fn(u64) -> i64,
    missing: &[u64],
) -> (Arc<crate::AppState>, SpotTape, String, tokio::task::JoinHandle<()>) {
    let rows = (1..=top).filter(|id| !missing.contains(id)).map(|id| (id, ms(id))).collect();
    // 10-row pages: 100 newest-first pages cover only 1000 trades.
    let tape = SpotTape { rows: Arc::new(rows), cap: 10, calls: Default::default() };
    let (base, server) = serve(spot_app(tape.clone())).await;
    (Arc::new(crate::tests::state().await), tape, base, server)
}

async fn wait_live(shard: &crate::Shard, last: &str) {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let diagnostics = shard.recovery.read().await.clone();
            assert!(!diagnostics.needs_backfill(), "became terminal: {:?}", diagnostics.detail);
            if diagnostics.state == "live" && shard.engine.lock().await.last_trade_id.as_deref() == Some(last) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("recovery did not complete");
}

async fn wait_terminal(shard: &crate::Shard) {
    tokio::time::timeout(Duration::from_secs(20), async {
        while !shard.recovery.read().await.needs_backfill() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("hole did not become terminal");
}

fn one_second_1500(id: u64) -> i64 {
    60_000 + (id * 999 / 1500) as i64
}

#[tokio::test]
async fn coinbase_spot_gap_beyond_page_window_catches_up_then_hands_off() {
    let (state, tape, base, server) = spot_setup(1500, one_second_1500, &[]).await;
    let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
    ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100, one_second_1500(100)))
        .await
        .unwrap();
    let (tx, rx) = mpsc::channel(64);
    let worker = tokio::spawn(run_spot_worker_with_base(state.clone(), Symbol::Btc, rx, base));
    tx.send(SpotInput::Trade(spot_trade(1500, one_second_1500(1500)))).await.unwrap();
    wait_live(&shard, "1500").await;
    assert_eq!(shard.engine.lock().await.sec.trades, 1401, "101..=1500 exactly once after cursor 100");
    assert!(tape.calls.load(SeqCst) > MAX_REPLAY_PAGES, "the gap needed more than one bounded pass");
    drop(tx);
    worker.await.unwrap();
    server.abort();
}

#[tokio::test]
async fn coinbase_spot_catch_up_commits_closed_minutes_to_the_durable_outbox() {
    fn spread(id: u64) -> i64 {
        60_000 + id as i64 * 100 // 1500 trades over 2.5 minutes
    }
    let (state, _tape, base, server) = spot_setup(1500, spread, &[]).await;
    let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
    ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100, spread(100))).await.unwrap();
    assert_eq!(state.outbox.pending_count().await.unwrap(), 0);
    let (tx, rx) = mpsc::channel(64);
    let worker = tokio::spawn(run_spot_worker_with_base(state.clone(), Symbol::Btc, rx, base));
    tx.send(SpotInput::Trade(spot_trade(1500, spread(1500)))).await.unwrap();
    wait_live(&shard, "1500").await;
    assert!(state.outbox.pending_count().await.unwrap() > 0, "closed catch-up minutes are durable checkpoints");
    drop(tx);
    worker.await.unwrap();
    server.abort();
}

#[tokio::test]
async fn coinbase_spot_catch_up_hole_is_terminal_at_the_exact_cursor() {
    let (state, _tape, base, server) = spot_setup(1500, one_second_1500, &[700]).await;
    let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
    ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100, one_second_1500(100)))
        .await
        .unwrap();
    let (tx, rx) = mpsc::channel(64);
    let worker = tokio::spawn(run_spot_worker_with_base(state.clone(), Symbol::Btc, rx, base));
    tx.send(SpotInput::Trade(spot_trade(1500, one_second_1500(1500)))).await.unwrap();
    wait_terminal(&shard).await;
    {
        let engine = shard.engine.lock().await;
        assert_eq!(engine.last_trade_id.as_deref(), Some("699"), "committed through the hole, never past it");
        assert_eq!(engine.sec.trades, 600);
    }
    let detail = shard.recovery.read().await.detail.clone().unwrap();
    assert!(detail.contains("700"), "{detail}");
    drop(tx);
    worker.await.unwrap();
    server.abort();
}

#[tokio::test]
async fn coinbase_spot_restart_without_cursor_locates_durable_boundary_and_catches_up() {
    fn ms(id: u64) -> i64 {
        60_000 + (id * 999 / 3000) as i64
    }
    const BOUNDARY_MS: i64 = 60_500;
    let (state, _tape, base, server) = spot_setup(3000, ms, &[]).await;
    let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
    // Post-restart shape: only the durable closed-minute boundary is known.
    shard.engine.lock().await.recovery_from_ms = Some(BOUNDARY_MS);
    let first = (1..=3000).find(|id| ms(*id) >= BOUNDARY_MS).unwrap();
    let (tx, rx) = mpsc::channel(64);
    let worker = tokio::spawn(run_spot_worker_with_base(state.clone(), Symbol::Btc, rx, base));
    tx.send(SpotInput::Trade(spot_trade(3000, ms(3000)))).await.unwrap();
    wait_live(&shard, "3000").await;
    assert_eq!(shard.engine.lock().await.sec.trades, 3000 - first + 1, "exactly the trades at/after the boundary");
    drop(tx);
    worker.await.unwrap();
    server.abort();
}

#[tokio::test]
async fn coinbase_spot_worker_restart_mid_catch_up_resumes_from_committed_cursor() {
    let (state, _tape, base, server) = spot_setup(1500, one_second_1500, &[]).await;
    let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
    ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100, one_second_1500(100)))
        .await
        .unwrap();
    let (tx, rx) = mpsc::channel(64);
    let worker = tokio::spawn(run_spot_worker_with_base(state.clone(), Symbol::Btc, rx, base.clone()));
    tx.send(SpotInput::Trade(spot_trade(1500, one_second_1500(1500)))).await.unwrap();
    // Close the socket once the first bounded pass has committed some progress.
    tokio::time::timeout(Duration::from_secs(20), async {
        while shard.engine.lock().await.last_trade_id.as_deref() == Some("100") {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .unwrap();
    drop(tx);
    worker.await.unwrap();
    let committed: u64 = shard.engine.lock().await.last_trade_id.as_deref().unwrap().parse().unwrap();
    assert!(committed > 100);
    assert!(!shard.recovery.read().await.needs_backfill());
    // A successor socket worker inherits the obligation and finishes exactly.
    let (tx, rx) = mpsc::channel(64);
    let worker = tokio::spawn(run_spot_worker_with_base(state.clone(), Symbol::Btc, rx, base));
    wait_live(&shard, "1500").await;
    assert_eq!(shard.engine.lock().await.sec.trades, 1401);
    drop(tx);
    worker.await.unwrap();
    server.abort();
}

// ---------------------------------------------------------------- operator re-arm

#[tokio::test]
async fn rearm_is_safe_and_never_moves_the_cursor() {
    let state = crate::tests::state().await;
    let btc = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
    {
        let mut engine = btc.engine.lock().await;
        engine.last_trade_id = Some("100".into());
        engine.last_trade_ms = Some(1_000);
    }
    assert!(rearm_needs_backfill(&state, Exchange::Binance, Market::Spot, Symbol::Btc).await.is_err(), "not terminal");
    reject_source(&state, Exchange::Binance, Market::Spot, Symbol::Btc, "trade ID gap".into()).await;
    let report = rearm_needs_backfill(&state, Exchange::Binance, Market::Spot, Symbol::Btc).await.unwrap();
    assert_eq!(report.durable_cursor.as_deref(), Some("100"));
    assert_eq!(report.durable_from_ms, Some(1_000));
    assert!(report.previous_detail.as_deref().unwrap().contains("trade ID gap"));
    assert_eq!(report.outbox_pending, 0);
    assert_eq!(btc.recovery.read().await.state, "recovering");
    assert!(btc.stream_error.read().await.as_deref().unwrap().starts_with("recovering"));
    assert_eq!(btc.engine.lock().await.last_trade_id.as_deref(), Some("100"));
    assert!(rearm_needs_backfill(&state, Exchange::Binance, Market::Spot, Symbol::Btc).await.is_err(), "idempotent");

    // No durable boundary: a re-arm could bootstrap past the gap.
    reject_source(&state, Exchange::Binance, Market::Spot, Symbol::Eth, "gap".into()).await;
    assert!(rearm_needs_backfill(&state, Exchange::Binance, Market::Spot, Symbol::Eth).await.is_err());
    assert!(crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Eth)
        .recovery
        .read()
        .await
        .needs_backfill());

    // Coinbase USDC is re-armed by restart only.
    let usdc = crate::pick_shard(&state, Exchange::Coinbase, Market::Usdc, Symbol::Btc);
    usdc.engine.lock().await.recovery_from_ms = Some(60_000);
    reject_source(&state, Exchange::Coinbase, Market::Usdc, Symbol::Btc, "gap".into()).await;
    assert!(rearm_needs_backfill(&state, Exchange::Coinbase, Market::Usdc, Symbol::Btc).await.is_err());
    assert!(usdc.recovery.read().await.needs_backfill());
}

#[tokio::test]
async fn rearmed_spot_worker_resumes_from_the_committed_cursor() {
    let state = Arc::new(crate::tests::state().await);
    let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
    ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100, 60_100)).await.unwrap();
    let anchors = Arc::new(StdMutex::new(Vec::new()));
    let seen = anchors.clone();
    let (tx, rx) = mpsc::channel(8);
    let worker = tokio::spawn(run_spot_worker_with_fetch(state.clone(), Symbol::Btc, rx, move |anchor| {
        seen.lock().unwrap().push(anchor.cursor.clone());
        async { Ok((100..=104).map(|id| spot_trade(id, 60_000 + id as i64)).collect()) }
    }));
    reject_source(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, "operator test gap".into()).await;
    tx.send(SpotInput::Trade(spot_trade(103, 60_103))).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(anchors.lock().unwrap().is_empty(), "terminal source must not fetch");
    assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("100"));
    let report = rearm_needs_backfill(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).await.unwrap();
    assert_eq!(report.durable_cursor.as_deref(), Some("100"));
    tx.send(SpotInput::Trade(spot_trade(104, 60_104))).await.unwrap();
    wait_live(&shard, "104").await;
    assert_eq!(shard.engine.lock().await.sec.trades, 5, "100..=104 exactly once");
    assert!(anchors.lock().unwrap().iter().all(|cursor| cursor.as_deref() == Some("100")));
    drop(tx);
    worker.await.unwrap();
}

// ---------------------------------------------------------------- review regressions (a75abf4)

mod review_regressions {
    use super::super::backfill::{spot_catch_up, BinanceScanHint, CatchUp, SPOT_PAGE};
    use super::super::spot::run_spot_worker_with_pager;
    use super::*;

    /// Coinbase `after` semantics: the newest `limit` IDs strictly below
    /// `after`, returned ascending.
    fn page_below(rows: &[(u64, i64)], after: u64, limit: u64) -> Vec<Trade> {
        let mut page: Vec<Trade> = rows
            .iter()
            .rev()
            .filter(|(id, _)| *id < after)
            .take(limit as usize)
            .map(|(id, ms)| spot_trade(*id, *ms))
            .collect();
        page.reverse();
        page
    }

    fn never_stopped() -> tokio::sync::watch::Receiver<bool> {
        tokio::sync::watch::channel(false).1
    }

    // P1: a newest-first page split inside the boundary millisecond.
    #[tokio::test]
    async fn cursorless_scan_reads_past_a_page_split_boundary_millisecond() {
        // 1..=5 strictly before the boundary, 6..=25 at it (two 10-row pages),
        // 26..=40 after it.
        fn ms(id: u64) -> i64 {
            match id {
                1..=5 => 999,
                6..=25 => 1_000,
                _ => 1_001,
            }
        }
        let (state, _tape, base, server) = spot_setup(40, ms, &[]).await;
        let anchor = RecoveryAnchor { cursor: None, from_ms: 1_000 };
        let rows = fetch_recent_with_spot_base(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, &anchor, &base)
            .await
            .unwrap();
        assert!(rows.iter().any(|t| t.timestamp_ms < 1_000), "scan must reach a strictly earlier trade");
        let mut coordinator = RecoveryCoordinator::new(anchor, 8);
        coordinator.set_spot_target(40);
        let RecoveryDecision::Ready(handoff) = coordinator.observe_batch(rows, None) else {
            panic!("boundary coverage was not proven");
        };
        let ids: Vec<u64> = handoff.iter().map(|t| t.id.parse().unwrap()).collect();
        assert_eq!(ids, (6..=40).collect::<Vec<_>>(), "no boundary-millisecond trade omitted");
        server.abort();
    }

    // P1: the cursorless handoff must start at the proven predecessor's successor.
    #[test]
    fn cursorless_spot_handoff_requires_the_adjacent_predecessor() {
        let anchor = RecoveryAnchor { cursor: None, from_ms: 1_000 };
        let mut c = RecoveryCoordinator::new(anchor.clone(), 8);
        c.set_spot_target(8);
        // 5 precedes the boundary but 6 is missing.
        let rows = vec![spot_trade(4, 998), spot_trade(5, 999), spot_trade(7, 1_000), spot_trade(8, 1_001)];
        assert!(matches!(c.observe_batch(rows, None), RecoveryDecision::Hole(_)));
        let mut c = RecoveryCoordinator::new(anchor, 8);
        c.set_spot_target(8);
        let rows = (4..=8).map(|id| spot_trade(id, if id < 6 { 999 } else { 1_000 })).collect();
        assert!(matches!(c.observe_batch(rows, None), RecoveryDecision::Ready(_)));
    }

    // P1: REST published through N-1 while the WebSocket frontier is N.
    #[tokio::test]
    async fn rest_lagging_the_websocket_frontier_is_not_an_authoritative_hole() {
        let state = crate::tests::state().await;
        let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
        ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100, 60_100)).await.unwrap();
        let lagging: Vec<(u64, i64)> = (1..=104).map(|id| (id, 60_000 + id as i64)).collect();
        let mut pager = |after: u64, limit: u64| {
            let page = page_below(&lagging, after, limit);
            async move { Ok(page) }
        };
        let outcome = spot_catch_up(&state, Symbol::Btc, Some(100), 0, 105, &mut pager, never_stopped()).await;
        assert!(matches!(outcome, CatchUp::Progress(104)), "{outcome:?}");
        let outcome = spot_catch_up(&state, Symbol::Btc, Some(104), 0, 105, &mut pager, never_stopped()).await;
        assert!(matches!(outcome, CatchUp::Transient(_)), "{outcome:?}");
        // A cursorless locate whose boundary lies beyond published history waits.
        let outcome = spot_catch_up(&state, Symbol::Btc, None, 60_105, 105, &mut pager, never_stopped()).await;
        assert!(matches!(outcome, CatchUp::Transient(_)), "{outcome:?}");
        assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("104"));
        // Once a later execution is published, the missing ID is authoritative.
        let holed: Vec<(u64, i64)> = (1..=110).filter(|id| *id != 107).map(|id| (id, 60_000 + id as i64)).collect();
        let mut pager = |after: u64, limit: u64| {
            let page = page_below(&holed, after, limit);
            async move { Ok(page) }
        };
        let outcome = spot_catch_up(&state, Symbol::Btc, Some(104), 0, 110, &mut pager, never_stopped()).await;
        assert!(matches!(outcome, CatchUp::Hole(_)), "{outcome:?}");
        // From the exact cursor the probe proves the hole with later evidence.
        let outcome = spot_catch_up(&state, Symbol::Btc, Some(106), 0, 110, &mut pager, never_stopped()).await;
        let CatchUp::Hole(why) = outcome else { panic!("{outcome:?}") };
        assert!(why.contains("107") && why.contains("110"), "{why}");
        assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("106"));
    }

    /// IDs 1..=5000 inside one second, so `sec.trades` counts every
    /// recovered trade (the per-second bucket never rolls over).
    fn one_second(id: u64) -> i64 {
        60_000 + (id * 999 / 5_000) as i64
    }

    async fn wait_live_virtual(shard: &crate::Shard, last: &str) {
        tokio::time::timeout(Duration::from_secs(1_800), async {
            loop {
                let diagnostics = shard.recovery.read().await.clone();
                assert!(!diagnostics.needs_backfill(), "became terminal: {:?}", diagnostics.detail);
                if diagnostics.state == "live" && shard.engine.lock().await.last_trade_id.as_deref() == Some(last) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("long gap never recovered");
    }

    // P1: a long gap must not depend on a full newest-first scan fitting one
    // 30 s episode; slow chronological pages still commit progress each episode.
    #[tokio::test]
    async fn long_spot_gap_hands_off_to_the_pager_and_progresses_across_slow_episodes() {
        const TOP: u64 = 5_000;
        // Real state (SQLite outbox pool) and the cursor are created on the real
        // clock; only then is virtual time paused for the slow episodes.
        let state = Arc::new(crate::tests::state().await);
        let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
        ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100, one_second(100)))
            .await
            .unwrap();
        tokio::time::pause();
        let rows: Arc<Vec<(u64, i64)>> = Arc::new((1..=TOP).map(|id| (id, one_second(id))).collect());
        let scans = Arc::new(StdMutex::new(Vec::new()));
        let (seen, history) = (scans.clone(), rows.clone());
        // A newest-first scan from far behind never fits an episode.
        let fetch = move |anchor: RecoveryAnchor| {
            let cursor: u64 = anchor.cursor.as_deref().unwrap().parse().unwrap();
            seen.lock().unwrap().push(cursor);
            let page: Vec<Trade> =
                history.iter().filter(|(id, _)| *id >= cursor).map(|(id, ms)| spot_trade(*id, *ms)).collect();
            async move {
                if TOP - cursor > SPOT_PAGE {
                    tokio::time::sleep(Duration::from_secs(3_600)).await;
                }
                Ok(page)
            }
        };
        let history = rows.clone();
        // Low throughput: 12 s per chronological page, two or three per episode.
        let pager = move |after: u64, limit: u64| {
            let page = page_below(&history, after, limit);
            async move {
                tokio::time::sleep(Duration::from_secs(12)).await;
                Ok(page)
            }
        };
        let (tx, rx) = mpsc::channel(64);
        let worker = tokio::spawn(run_spot_worker_with_pager(state.clone(), Symbol::Btc, rx, fetch, Some(pager)));
        tx.send(SpotInput::Trade(spot_trade(TOP, one_second(TOP)))).await.unwrap();
        wait_live_virtual(&shard, "5000").await;
        assert_eq!(shard.engine.lock().await.sec.trades, TOP - 100 + 1, "101..=5000 exactly once after cursor 100");
        let scans = scans.lock().unwrap().clone();
        assert!(scans.iter().all(|cursor| TOP - cursor <= SPOT_PAGE), "newest-first scan from far behind: {scans:?}");
        drop(tx);
        worker.await.unwrap();
    }

    // P1: the chronological pass honours the episode deadline and socket close
    // without abandoning a page already admitted for ingestion.
    #[tokio::test]
    async fn chronological_pass_honours_the_episode_deadline_and_socket_close() {
        const TOP: u64 = 5_000;
        // Real state (SQLite outbox pool) and the cursor are created on the real
        // clock; only then is virtual time paused for the slow episodes.
        let state = Arc::new(crate::tests::state().await);
        let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
        ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(100, one_second(100)))
            .await
            .unwrap();
        tokio::time::pause();
        let rows: Vec<(u64, i64)> = (1..=TOP).map(|id| (id, one_second(id))).collect();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        // The first page answers; every later request stalls forever.
        let pager = move |after: u64, limit: u64| {
            let stalled = count.fetch_add(1, SeqCst) > 0;
            let page = page_below(&rows, after, limit);
            async move {
                if stalled {
                    std::future::pending::<()>().await;
                }
                Ok(page)
            }
        };
        let fetch = |_anchor: RecoveryAnchor| async {
            Err::<Vec<Trade>, _>(anyhow::anyhow!("a newest-first scan was not expected for a long gap"))
        };
        let (tx, rx) = mpsc::channel(64);
        let worker = tokio::spawn(run_spot_worker_with_pager(state.clone(), Symbol::Btc, rx, fetch, Some(pager)));
        tx.send(SpotInput::Trade(spot_trade(TOP, one_second(TOP)))).await.unwrap();
        tokio::time::timeout(Duration::from_secs(60), async {
            while shard.engine.lock().await.last_trade_id.as_deref() != Some("1100") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("first page was not committed");
        let stalled_at = calls.load(SeqCst);
        tokio::time::sleep(Duration::from_secs(120)).await;
        assert!(calls.load(SeqCst) > stalled_at, "a stalled request outlived its episode deadline");
        assert_eq!(shard.engine.lock().await.sec.trades, 1_001, "the admitted page was ingested completely, once");
        assert!(!shard.recovery.read().await.needs_backfill());
        drop(tx);
        tokio::time::timeout(Duration::from_secs(5), worker)
            .await
            .expect("worker ignored the socket close during a stalled pass")
            .unwrap();
        assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("1100"));
    }

    // P1: empty windows exhausting the shared budget must not repeat forever.
    #[tokio::test]
    async fn binance_empty_window_scan_progress_survives_budget_exhaustion() {
        // More than two full page budgets of genuinely new (chronological) windows.
        const QUIET_HOURS: i64 = 250;
        let first_ms = FROM + QUIET_HOURS * BINANCE_WINDOW + 500;
        let native = crate::types::instrument(Exchange::Binance, Market::Spot, Symbol::Btc).unwrap().native_symbol;
        let mut rows: Vec<(u64, i64)> = (1..=5).map(|id| (id, FROM - 5_000 + id as i64)).collect();
        rows.extend((6..=50).map(|id| (id, first_ms + id as i64)));
        let tape = BinanceTape { rows: Arc::new(rows), cap: 1_000, native, log: Default::default() };
        let (base, server) = serve(binance_app(tape.clone())).await;
        let url = format!("{base}/aggTrades");
        let state = crate::tests::state().await;
        let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
        shard.engine.lock().await.recovery_from_ms = Some(FROM);
        let current = Trade {
            id: "51".into(),
            timestamp_ms: first_ms + 100,
            price: 100.0,
            base: 1.0,
            quote: 100.0,
            is_buy: true,
        };
        let mut seen = 0;
        for pass in 1..=2 {
            let error = binance_before_with_base(&state, Market::Spot, Symbol::Btc, &current, None, Some(&url))
                .await
                .unwrap_err()
                .to_string();
            assert!(error.contains("page budget exhausted"), "pass {pass}: {error}");
            assert!(shard.engine.lock().await.last_trade_id.is_none());
            let requests = tape.log.lock().unwrap().len();
            assert_eq!(requests - seen, MAX_REPLAY_PAGES, "pass {pass} spends exactly one full budget");
            seen = requests;
        }
        binance_before_with_base(&state, Market::Spot, Symbol::Btc, &current, None, Some(&url))
            .await
            .expect("the next bounded call resumes the scan instead of repeating it");
        {
            let engine = shard.engine.lock().await;
            assert_eq!(engine.last_trade_id.as_deref(), Some("50"));
            assert_eq!(engine.sec.trades, 45, "every trade after the boundary exactly once");
        }
        let log = tape.log.lock().unwrap().clone();
        assert!(log.len() > 2 * MAX_REPLAY_PAGES, "the scan outlived two page budgets: {}", log.len());
        assert_eq!(log.len() as i64, QUIET_HOURS + 1 + 2, "every window once, then predecessor proof and replay");
        let starts: Vec<i64> = log.iter().filter_map(|q| q.get("startTime")).map(|s| s.parse().unwrap()).collect();
        assert_eq!(starts.len() as i64, QUIET_HOURS + 1, "each window requested once");
        assert_eq!(starts[0], FROM, "scan starts at the durable boundary");
        assert_eq!(
            *starts.last().unwrap(),
            FROM + QUIET_HOURS * BINANCE_WINDOW,
            "scan ends at the first trade's window"
        );
        assert!(starts.windows(2).all(|w| w[1] == w[0] + BINANCE_WINDOW), "chronological, no repeats");
        let from_ids: Vec<u64> = log.iter().filter_map(|q| q.get("fromId")).map(|s| s.parse().unwrap()).collect();
        assert_eq!(from_ids, [5, 6], "predecessor proof, then replay");
        server.abort();
    }

    // The retained hint is non-authoritative: the predecessor proof is mandatory.
    #[tokio::test]
    async fn binance_scan_hint_is_never_trusted_without_the_predecessor_proof() {
        let (state, _tape, url, server, current) = binance_setup(&[]).await;
        let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
        // A wrong hint that would skip trades 6..=99 after the boundary.
        shard.recovery.write().await.binance_scan = Some(BinanceScanHint::Located { from_ms: FROM, first: 100 });
        let error = binance_before_with_base(&state, Market::Spot, Symbol::Btc, &current, None, Some(&url))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("not contiguous"), "{error}");
        assert!(shard.engine.lock().await.last_trade_id.is_none(), "nothing ingested past an unproven boundary");
        assert!(shard.recovery.read().await.binance_scan.is_none(), "a disproved hint is discarded");
        let mut done = false;
        for _ in 0..5 {
            match binance_before_with_base(&state, Market::Spot, Symbol::Btc, &current, None, Some(&url)).await {
                Ok(()) => {
                    done = true;
                    break;
                }
                Err(error) => assert!(error.to_string().contains("page budget exhausted"), "{error}"),
            }
        }
        assert!(done, "replay never completed");
        assert_eq!(shard.engine.lock().await.sec.trades, 2500, "every trade after the boundary exactly once");
        server.abort();
    }

    // Operator re-arm of a Binance source clears only in-memory state; the
    // next bounded call resumes from the durable boundary.
    #[tokio::test]
    async fn rearmed_binance_source_resumes_the_startup_replay() {
        let (state, _tape, url, server, current) = binance_setup(&[]).await;
        let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
        reject_source(&state, Exchange::Binance, Market::Spot, Symbol::Btc, "operator test gap".into()).await;
        let report = rearm_needs_backfill(&state, Exchange::Binance, Market::Spot, Symbol::Btc).await.unwrap();
        assert_eq!(report.durable_from_ms, Some(FROM));
        let mut done = false;
        for _ in 0..5 {
            if binance_before_with_base(&state, Market::Spot, Symbol::Btc, &current, None, Some(&url)).await.is_ok() {
                done = true;
                break;
            }
        }
        assert!(done, "re-armed replay never completed");
        assert_eq!(shard.engine.lock().await.sec.trades, 2500);
        server.abort();
    }

    // Defect 1: REST permanently trails the WebSocket frontier (it publishes
    // one more trade per request but never reaches it). Cursorless startup
    // brackets from the actually published top and commits older history.
    #[tokio::test]
    async fn cursorless_startup_progresses_while_rest_keeps_trailing_the_frontier() {
        const FRONTIER: u64 = 10_000;
        let state = crate::tests::state().await;
        let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let mut pager = move |after: u64, limit: u64| {
            let published = 100 + count.fetch_add(1, SeqCst) as u64 + 1;
            let rows: Vec<(u64, i64)> = (1..=published).map(|id| (id, 60_000 + id as i64)).collect();
            let page = page_below(&rows, after, limit);
            async move { Ok(page) }
        };
        let mut committed = None;
        for _ in 0..3 {
            let cursor = committed;
            match spot_catch_up(&state, Symbol::Btc, cursor, 60_051, FRONTIER, &mut pager, never_stopped()).await {
                CatchUp::Progress(id) => {
                    assert!(id > cursor.unwrap_or(50) && id < FRONTIER, "{id}");
                    committed = Some(id);
                }
                outcome => panic!("moving REST lag blocked startup: {outcome:?}"),
            }
        }
        let committed = committed.unwrap();
        let engine = shard.engine.lock().await;
        assert_eq!(engine.last_trade_id.as_deref(), Some(committed.to_string().as_str()));
        assert_eq!(engine.sec.trades, committed - 50, "51..=committed exactly once, nothing before the boundary");
    }

    // Defect 2: REST publishes the probed ID between the first probe and the
    // later-execution probe; the missing ID is re-probed, never declared a hole.
    #[tokio::test]
    async fn publication_between_probes_is_reprobed_not_a_hole() {
        let state = crate::tests::state().await;
        let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
        ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, spot_trade(106, 60_106)).await.unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        // Requests 0 (forward page) and 1 (first probe of 107) see REST through
        // 106; 107..=110 are published before the later-execution probe.
        let mut pager = move |after: u64, limit: u64| {
            let published = if count.fetch_add(1, SeqCst) < 2 { 106 } else { 110 };
            let rows: Vec<(u64, i64)> = (1..=published).map(|id| (id, 60_000 + id as i64)).collect();
            let page = page_below(&rows, after, limit);
            async move { Ok(page) }
        };
        let outcome = spot_catch_up(&state, Symbol::Btc, Some(106), 0, 110, &mut pager, never_stopped()).await;
        assert!(!matches!(outcome, CatchUp::Hole(_) | CatchUp::Invalid(_)), "{outcome:?}");
        let outcome = match outcome {
            CatchUp::Progress(id) => CatchUp::Progress(id),
            _ => spot_catch_up(&state, Symbol::Btc, Some(106), 0, 110, &mut pager, never_stopped()).await,
        };
        assert!(matches!(outcome, CatchUp::Progress(110)), "{outcome:?}");
        assert!(!shard.recovery.read().await.needs_backfill());
        let engine = shard.engine.lock().await;
        assert_eq!(engine.last_trade_id.as_deref(), Some("110"));
        assert_eq!(engine.sec.trades, 5, "106..=110 exactly once");
    }

    // Defect 3: cursorless boundary discovery slower than one 30 s episode.
    // The verified bracket survives each deadline, so discovery completes and
    // commits instead of restarting from scratch every episode.
    #[tokio::test]
    async fn slow_cursorless_boundary_discovery_resumes_across_episode_deadlines() {
        const TOP: u64 = 5_000;
        let boundary_ms = one_second(2_500);
        let first = (1..=TOP).find(|id| one_second(*id) >= boundary_ms).unwrap();
        // Real state (SQLite outbox pool) is created on the real clock; only
        // then is virtual time paused for the slow episodes.
        let state = Arc::new(crate::tests::state().await);
        let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();
        shard.engine.lock().await.recovery_from_ms = Some(boundary_ms);
        tokio::time::pause();
        let rows: Arc<Vec<(u64, i64)>> = Arc::new((1..=TOP).map(|id| (id, one_second(id))).collect());
        let history = rows.clone();
        let fetch = move |anchor: RecoveryAnchor| {
            let cursor: u64 = anchor.cursor.as_deref().expect("cursorless startup must use the pager").parse().unwrap();
            let page: Vec<Trade> =
                history.iter().filter(|(id, _)| *id >= cursor).map(|(id, ms)| spot_trade(*id, *ms)).collect();
            async move { Ok(page) }
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let history = rows.clone();
        // 12 s per request: at most two complete per 30 s episode, while
        // bracketing + galloping + bisecting 5000 IDs needs well over two.
        let pager = move |after: u64, limit: u64| {
            count.fetch_add(1, SeqCst);
            let page = page_below(&history, after, limit);
            async move {
                tokio::time::sleep(Duration::from_secs(12)).await;
                Ok(page)
            }
        };
        let (tx, rx) = mpsc::channel(64);
        let worker = tokio::spawn(run_spot_worker_with_pager(state.clone(), Symbol::Btc, rx, fetch, Some(pager)));
        tx.send(SpotInput::Trade(spot_trade(TOP, one_second(TOP)))).await.unwrap();
        wait_live_virtual(&shard, "5000").await;
        assert_eq!(shard.engine.lock().await.sec.trades, TOP - first + 1, "exactly the trades at/after the boundary");
        let calls = calls.load(SeqCst);
        assert!(calls < 60, "discovery restarted instead of resuming: {calls} requests");
        assert!(shard.recovery.read().await.spot_scan.is_none(), "the search hint is dropped once a cursor commits");
        drop(tx);
        worker.await.unwrap();
    }

    const BINANCE_WINDOW: i64 = super::super::backfill::BINANCE_WINDOW_MS;
}
