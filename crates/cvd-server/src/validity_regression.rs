//! Independent black-box regression for the /history live-validity overlay
//! (review a75abf4 fable.txt, bug 1 and bug 6).
//!
//! Drives ONLY the production producer (`flush_second` / `push_publish`,
//! outbox -> `persist_bar` via `Outbox::drain`), the production DDL
//! (`init_db`) and the production `/history` handler. It never reads or
//! writes the overlay's marks/caches directly.
//!
//! Opt-in: `TEST_DATABASE_URL` must point at a disposable test database
//! (database name must contain "test"). Each test creates a unique private
//! schema, runs `init_db` in it, and drops it afterwards. Run serially, e.g.
//!   TEST_DATABASE_URL=... cargo test -p cvd-server validity_regression -- --ignored --test-threads=1
//!
//! The snapshot test interleaves deterministically (no sleep) through the
//! test-only `HISTORY_AFTER_PAGE_READ` hook: a late other-source commit lands
//! after the page rows are read and before seeds/prices/CVD/flow are read.

use super::*;
use futures::FutureExt;

const BASE: i64 = 1_700_000_000 - 1_700_000_000 % 3600; // hour-aligned seconds
const PRICE: f64 = 100.0;

struct Producer {
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    aggs: [aggregator::BucketAgg; 5],
    cvd_closed: f64,
}

impl Producer {
    fn new(exchange: Exchange, market: Market, symbol: Symbol) -> Self {
        Self { exchange, market, symbol, aggs: std::array::from_fn(|_| aggregator::BucketAgg::new()), cvd_closed: 0.0 }
    }

    /// One completed second carrying `buy_usdt` of buys at PRICE.
    async fn second(&mut self, state: &AppState, sec: i64, buy_usdt: f64) {
        let snap = aggregator::SecSnapshot {
            sec,
            open_price: PRICE,
            high_price: PRICE,
            low_price: PRICE,
            last_price: PRICE,
            delta_usdt: buy_usdt,
            buy_volume_base: buy_usdt / PRICE,
            sell_volume_base: 0.0,
            buy_volume_usdt: buy_usdt,
            sell_volume_usdt: 0.0,
            trades: 1,
        };
        let [a1, a5, a15, a30, a1h] = &mut self.aggs;
        flush_second(
            state,
            self.exchange,
            self.market,
            self.symbol,
            a1,
            a5,
            a15,
            a30,
            a1h,
            &mut self.cvd_closed,
            &snap,
        )
        .await;
    }

    /// One completed second carrying `sell_usdt` of sells at PRICE (negative delta).
    async fn sell(&mut self, state: &AppState, sec: i64, sell_usdt: f64) {
        let snap = aggregator::SecSnapshot {
            sec,
            open_price: PRICE,
            high_price: PRICE,
            low_price: PRICE,
            last_price: PRICE,
            delta_usdt: -sell_usdt,
            buy_volume_base: 0.0,
            sell_volume_base: sell_usdt / PRICE,
            buy_volume_usdt: 0.0,
            sell_volume_usdt: sell_usdt,
            trades: 1,
        };
        let [a1, a5, a15, a30, a1h] = &mut self.aggs;
        flush_second(
            state,
            self.exchange,
            self.market,
            self.symbol,
            a1,
            a5,
            a15,
            a30,
            a1h,
            &mut self.cvd_closed,
            &snap,
        )
        .await;
    }
}

/// 1m bucket label (end second) of the minute starting at `start`.
fn m1_time(start: i64) -> i64 {
    start + 59
}

pub(crate) async fn with_private_db<F, Fut>(f: F)
where
    F: FnOnce(PgPool) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let url = std::env::var("TEST_DATABASE_URL").expect("opt-in: set TEST_DATABASE_URL to a disposable test database");
    let db = PgPoolOptions::new().max_connections(1).connect(&url).await.unwrap();
    let database: String = sqlx::query_scalar("SELECT current_database()").fetch_one(&db).await.unwrap();
    assert!(database.contains("test"), "refusing non-test database {database:?}");
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let schema = format!("cvd_validity_regr_{}_{}", std::process::id(), nanos);
    sqlx::query(&format!("CREATE SCHEMA \"{schema}\"")).execute(&db).await.unwrap();
    sqlx::query(&format!("SET search_path TO \"{schema}\"")).execute(&db).await.unwrap();
    init_db(&db).await.unwrap();
    let empty: i64 = sqlx::query_scalar("SELECT count(*) FROM bars").fetch_one(&db).await.unwrap();
    assert_eq!(empty, 0, "private schema must start empty");
    let outcome = std::panic::AssertUnwindSafe(f(db.clone())).catch_unwind().await;
    let _ = sqlx::query(&format!("DROP SCHEMA \"{schema}\" CASCADE")).execute(&db).await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

pub(crate) async fn app(db: PgPool) -> Arc<AppState> {
    let mut state = tests::state().await;
    state.db = db;
    Arc::new(state)
}

/// Production /history handler; returns the JSON body. No bar may carry inline quality.
pub(crate) async fn get_history(state: &Arc<AppState>, query: &str) -> serde_json::Value {
    let uri: axum::http::Uri = format!("/history?{query}").parse().unwrap();
    let q = Query::<Params>::try_from_uri(&uri).unwrap();
    let resp = history(State(state.clone()), q).await.into_response();
    assert!(resp.status().is_success(), "{query}: {}", resp.status());
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    let page: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(page["bars"].as_array().unwrap().iter().all(|bar| bar.get("quality").is_none()), "{query}: inline quality");
    page
}

fn times(v: &serde_json::Value, key: &str) -> Vec<i64> {
    v[key]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| if key == "bars" { x["time"].as_i64().unwrap() } else { x.as_i64().unwrap() })
        .collect()
}

const N: i64 = 1700;
const Q: &str = "exchange=binance&market=spot&symbol=BTC&tf=1m&series=spot-v1";

/// Publish N closed Binance spot 1m bars (minute k carries k+1 USDT) and persist them.
async fn publish_1700(state: &AppState) -> Vec<i64> {
    let mut p = Producer::new(Exchange::Binance, Market::Spot, Symbol::Btc);
    for k in 0..=N {
        p.second(state, BASE + 60 * k + 30, (k + 1) as f64).await;
    }
    state.outbox.drain(&state.db).await.unwrap();
    (0..N).map(|k| m1_time(BASE + 60 * k)).collect()
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn validity_overlay_evicted_oldest_page_is_returned_valid() {
    with_private_db(|db| async move {
        let state = app(db).await;
        let all = publish_1700(&state).await;
        let rows: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM bars WHERE exchange='binance' AND market='spot' AND symbol='BTC' AND tf='1m'",
        )
        .fetch_one(&state.db)
        .await
        .unwrap();
        assert_eq!(rows, N, "all closed bars persisted");
        let page = get_history(&state, &format!("{Q}&limit=100&before={}", all[100])).await;
        assert_eq!(times(&page, "bars"), all[..100].to_vec(), "oldest 100 published bars served");
        assert!(times(&page, "invalid_times").is_empty(), "no valid bar reported invalid: {:?}", page["invalid_times"]);
        assert!(page["validity"].as_array().unwrap().iter().all(|m| m["valid"] == true), "no invalid validity mark");
        for (k, b) in page["bars"].as_array().unwrap().iter().enumerate() {
            let cvd: f64 = ((k as i64 + 1) * (k as i64 + 2) / 2) as f64;
            assert_eq!(b["cvd_usdt"].as_f64(), Some(cvd), "bar {k} content");
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn validity_overlay_explicit_invalid_remains_invalid() {
    with_private_db(|db| async move {
        let state = app(db).await;
        let all = publish_1700(&state).await;
        // Live corrections to non-renderable, NOT persisted: the DB keeps the
        // older valid rows. One bucket long evicted from memory, one resident.
        let (old, recent) = (all[4], all[N as usize - 10]);
        for t in [old, recent] {
            let mut bad = tests::bar(t, 1.0);
            bad.price_close = f64::NAN;
            push_publish(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, bad).await;
        }
        let page = get_history(&state, &format!("{Q}&limit=100&before={}", all[100])).await;
        assert!(!times(&page, "bars").contains(&old), "invalidated evicted bucket withdrawn");
        assert_eq!(times(&page, "invalid_times"), vec![old], "only the explicit invalid bucket is invalid");
        assert_eq!(times(&page, "bars").len(), 99, "the other 99 oldest bars stay valid");
        assert!(page["validity"].as_array().unwrap().iter().any(|m| m["time"] == old && m["valid"] == false));
        let latest = get_history(&state, &format!("{Q}&limit=100")).await;
        assert!(!times(&latest, "bars").contains(&recent));
        assert_eq!(times(&latest, "invalid_times"), vec![recent]);
        assert_eq!(times(&latest, "bars").len(), 99);
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn validity_overlay_latest_valid_page_is_correct() {
    with_private_db(|db| async move {
        let state = app(db).await;
        let all = publish_1700(&state).await;
        let page = get_history(&state, &format!("{Q}&limit=100")).await;
        assert_eq!(times(&page, "bars"), all[N as usize - 100..].to_vec());
        assert!(times(&page, "invalid_times").is_empty());
        assert_eq!(page["newest_time"].as_i64(), all.last().copied());
        for b in page["bars"].as_array().unwrap() {
            let k = (b["time"].as_i64().unwrap() - 59 - BASE) / 60;
            let cvd: f64 = ((k + 1) * (k + 2) / 2) as f64;
            assert_eq!(b["cvd_usdt"].as_f64(), Some(cvd));
            assert_eq!(b["delta_usdt"].as_f64(), Some((k + 1) as f64));
            assert_eq!(b["ac"].as_f64(), Some(cvd), "single source aggregate");
        }
        let marks = page["validity"].as_array().unwrap();
        assert!(marks.iter().all(|m| m["valid"] == true));
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn validity_overlay_late_cross_source_finalization_keeps_select_aggregate() {
    with_private_db(|db| async move {
        let state = app(db).await;
        let mut binance = Producer::new(Exchange::Binance, Market::Spot, Symbol::Btc);
        let mut coinbase = Producer::new(Exchange::Coinbase, Market::Spot, Symbol::Btc);
        let m = BASE;
        coinbase.second(&state, m + 10, 100.0).await; // coinbase partial, live
        binance.second(&state, m + 20, 50.0).await;
        binance.second(&state, m + 70, 1.0).await; // binance closes M, publishes snapshot aggregate
        coinbase.second(&state, m + 55, 200.0).await; // late coinbase trades in M
        coinbase.second(&state, m + 75, 1.0).await; // coinbase finalizes M after binance publish
        state.outbox.drain(&state.db).await.unwrap();
        let t = m1_time(m);
        // Actual recomputation from persisted rows of every source in the category.
        let (cvd, delta, bvb, svb, bvu, svu): (f64, f64, f64, f64, f64, f64) = sqlx::query_as(
            "SELECT SUM(cvd_usdt), SUM(delta_usdt), SUM(buy_volume_base), SUM(sell_volume_base), \
             SUM(buy_volume_usdt), SUM(sell_volume_usdt) \
             FROM bars WHERE symbol='BTC' AND tf='1m' AND market='spot' AND time=$1",
        )
        .bind(t)
        .fetch_one(&state.db)
        .await
        .unwrap();
        assert_eq!((cvd, delta), (350.0, 350.0), "DB holds both finalized sources");
        assert_eq!((bvb, svb, bvu, svu), (3.5, 0.0, 350.0, 0.0), "DB flow holds both finalized sources");
        let expect = |label: &str, bar: &serde_json::Value| {
            assert_eq!(bar["cvd_usdt"].as_f64(), Some(50.0), "{label}: own cvd");
            assert_eq!(bar["ac"].as_f64(), Some(cvd), "{label}: aggregate CVD = recompute, not stale snapshot");
            assert_eq!(bar["ad"].as_f64(), Some(delta), "{label}: aggregate delta = recompute");
            assert_eq!(bar["abvb"].as_f64(), Some(bvb), "{label}: aggregate buy base = recompute");
            assert_eq!(bar["asvb"].as_f64(), Some(svb), "{label}: aggregate sell base = recompute");
            assert_eq!(bar["agb"].as_f64(), Some(bvu), "{label}: aggregate buy usdt = recompute");
            assert_eq!(bar["ags"].as_f64(), Some(svu), "{label}: aggregate sell usdt = recompute");
        };
        let bar_at = |page: &serde_json::Value| {
            page["bars"].as_array().unwrap().iter().find(|b| b["time"] == t).expect("bar M served").clone()
        };
        let page = get_history(&state, &format!("{Q}&limit=10")).await;
        assert!(times(&page, "invalid_times").is_empty());
        let live = bar_at(&page);
        expect("live process", &live);
        // Fresh process over the same DB (restart): hydrate from persisted rows only.
        let fresh = app(state.db.clone()).await;
        hydrate_shard(&fresh, Exchange::Binance, Market::Spot, Symbol::Btc).await.unwrap();
        hydrate_shard(&fresh, Exchange::Coinbase, Market::Spot, Symbol::Btc).await.unwrap();
        let fresh_page = get_history(&fresh, &format!("{Q}&limit=10")).await;
        assert!(times(&fresh_page, "invalid_times").is_empty());
        let rehydrated = bar_at(&fresh_page);
        expect("fresh rehydrate", &rehydrated);
        for k in ["cvd_usdt", "delta_usdt", "ac", "ad", "abvb", "asvb", "agb", "ags"] {
            assert_eq!(live[k], rehydrated[k], "{k}: same bar identical before and after restart");
        }
    })
    .await;
}

/// Second connection to the same private schema (the page transaction holds the pool's only one).
async fn other_connection(db: &PgPool) -> PgPool {
    let schema: String = sqlx::query_scalar("SELECT current_schema()").fetch_one(db).await.unwrap();
    let url = std::env::var("TEST_DATABASE_URL").unwrap();
    let other = PgPoolOptions::new().max_connections(1).connect(&url).await.unwrap();
    sqlx::query(&format!("SET search_path TO \"{schema}\"")).execute(&other).await.unwrap();
    other
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn history_page_reads_one_snapshot_despite_late_other_source_commit() {
    with_private_db(|db| async move {
        let state = app(db).await;
        let mut binance = Producer::new(Exchange::Binance, Market::Spot, Symbol::Btc);
        for k in 0..=3 {
            binance.second(&state, BASE + 60 * k + 30, (k + 1) as f64).await;
        }
        state.outbox.drain(&state.db).await.unwrap();
        let t0 = m1_time(BASE);
        let other = other_connection(&state.db).await;
        let committed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let late = {
            let (state, other, committed) = (state.clone(), other.clone(), committed.clone());
            async move {
                // Coinbase spot finalizes minute 0 and commits on another connection
                // while the page transaction is open (page rows already read).
                let mut coinbase = Producer::new(Exchange::Coinbase, Market::Spot, Symbol::Btc);
                coinbase.second(&state, BASE + 30, 100.0).await;
                coinbase.second(&state, BASE + 90, 1.0).await;
                state.outbox.drain(&other).await.unwrap();
                let n: i64 = sqlx::query_scalar("SELECT count(*) FROM bars WHERE exchange='coinbase' AND time=$1")
                    .bind(t0)
                    .fetch_one(&other)
                    .await
                    .unwrap();
                assert_eq!(n, 1, "late other-source row committed");
                committed.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        };
        let hook = std::sync::Mutex::new(Some(Box::pin(late) as HistoryHook));
        let page = HISTORY_AFTER_PAGE_READ.scope(hook, get_history(&state, &format!("{Q}&limit=10"))).await;
        assert!(committed.load(std::sync::atomic::Ordering::SeqCst), "hook ran inside the page read");
        assert_eq!(times(&page, "bars"), vec![t0, m1_time(BASE + 60), m1_time(BASE + 120)]);
        assert!(times(&page, "invalid_times").is_empty());
        for (k, b) in page["bars"].as_array().unwrap().iter().enumerate() {
            let k = k as i64;
            let cvd = ((k + 1) * (k + 2) / 2) as f64;
            assert_eq!(b["ac"].as_f64(), Some(cvd), "bar {k}: aggregate CVD from the page snapshot only");
            assert_eq!(b["ad"].as_f64(), Some((k + 1) as f64), "bar {k}: aggregate delta from the page snapshot only");
            assert_eq!(
                b["agb"].as_f64(),
                Some((k + 1) as f64),
                "bar {k}: aggregate buy usdt from the page snapshot only"
            );
            assert_eq!(b["apo"].as_f64(), Some(PRICE), "bar {k}: aggregate price from the page snapshot only");
        }
        // The commit was real: the next page (new snapshot) includes it.
        let next = get_history(&state, &format!("{Q}&limit=10")).await;
        let b0 = &next["bars"][0];
        assert_eq!(
            (b0["ac"].as_f64(), b0["ad"].as_f64()),
            (Some(101.0), Some(101.0)),
            "next snapshot sees the late source"
        );
        other.close().await;
    })
    .await;
}

/// Regression (cv21-agg): A (binance spot) closes M after the WS snapshot saw
/// B (coinbase spot, negative flow) live in M, while B's row is not yet
/// committed; C (binance spot_usdc) is committed. /history must not swap the
/// snapshot for the DB recompute that lacks B (A+C is numerically LARGER than
/// the snapshot, so a magnitude rule would pick it), must keep doing so after
/// B finalizes in memory but before its commit, must pick up B's late final
/// once committed (no stale snapshot), and must serve the same after restart.
#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn history_keeps_more_complete_snapshot_until_late_source_commits() {
    with_private_db(|db| async move {
        let state = app(db).await;
        let mut a = Producer::new(Exchange::Binance, Market::Spot, Symbol::Btc);
        let mut b = Producer::new(Exchange::Coinbase, Market::Spot, Symbol::Btc);
        let mut c = Producer::new(Exchange::Binance, Market::SpotUsdc, Symbol::Btc);
        let m = BASE;
        let t = m1_time(m);
        // C finalizes M and commits first.
        c.second(&state, m + 5, 10.0).await;
        c.second(&state, m + 65, 1.0).await;
        state.outbox.drain(&state.db).await.unwrap();
        // B is live in M (sell 30), not closed.
        b.sell(&state, m + 10, 30.0).await;
        a.second(&state, m + 20, 50.0).await;
        // A closes M; capture the WS snapshot it publishes.
        let mut rx = pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc).for_tf(Tf::M1).1.subscribe();
        a.second(&state, m + 70, 1.0).await;
        let mut snapshot = None;
        while let Ok(frame) = rx.try_recv() {
            if let Some(bar) = frame.bar.filter(|bar| bar.time == t) {
                snapshot = Some(serde_json::to_value(&bar).unwrap());
            }
        }
        let snapshot = snapshot.expect("WS published A's closed M");
        assert_eq!(snapshot["cvd_usdt"].as_f64(), Some(50.0), "A own cvd");
        assert_eq!(snapshot["ac"].as_f64(), Some(30.0), "snapshot = A 50 + B live -30 + C 10");
        assert_eq!(snapshot["ad"].as_f64(), Some(30.0));
        let sources = snapshot["quality"]["sources"].as_array().unwrap();
        let seen = |e: &str, mk: &str| {
            sources.iter().find(|s| s["exchange"] == e && s["market"] == mk).map(|s| s["bar_time"].as_i64()).unwrap()
        };
        assert_eq!(seen("coinbase", "spot"), Some(t), "snapshot saw B in M");
        assert_eq!(seen("binance", "spot_usdc"), Some(t), "snapshot saw C in M");
        state.outbox.drain(&state.db).await.unwrap(); // commits A only
        let db_sum = |state: Arc<AppState>| async move {
            let row: (i64, f64, f64) = sqlx::query_as(
                "SELECT count(*), SUM(cvd_usdt), SUM(delta_usdt) FROM bars WHERE symbol='BTC' AND tf='1m' \
                 AND market IN ('spot','spot_usdc') AND time=$1",
            )
            .bind(t)
            .fetch_one(&state.db)
            .await
            .unwrap();
            row
        };
        assert_eq!(db_sum(state.clone()).await, (2, 60.0, 60.0), "DB holds A and C only (larger than snapshot)");
        let bar_at = |page: &serde_json::Value| {
            page["bars"].as_array().unwrap().iter().find(|b| b["time"] == t).expect("bar M served").clone()
        };
        let agg = |bar: &serde_json::Value| {
            (bar["ac"].as_f64(), bar["ad"].as_f64(), bar["agb"].as_f64(), bar["ags"].as_f64())
        };
        let snap_agg = (Some(30.0), Some(30.0), Some(60.0), Some(30.0));
        let before = bar_at(&get_history(&state, &format!("{Q}&limit=10")).await);
        assert_eq!(agg(&before), snap_agg, "B uncommitted: keep the more complete snapshot, not A+C");
        // B finalizes M in memory (late sells), still not committed.
        b.sell(&state, m + 55, 200.0).await;
        b.second(&state, m + 75, 1.0).await;
        let pending = bar_at(&get_history(&state, &format!("{Q}&limit=10")).await);
        assert_eq!(agg(&pending), snap_agg, "B final not committed: still never regress to A+C");
        // B's final commits: the DB recompute now covers every observed source.
        state.outbox.drain(&state.db).await.unwrap();
        assert_eq!(db_sum(state.clone()).await, (3, -170.0, -170.0), "DB holds A, B final, C");
        let final_agg = (Some(-170.0), Some(-170.0), Some(60.0), Some(230.0));
        let after = bar_at(&get_history(&state, &format!("{Q}&limit=10")).await);
        assert_eq!(agg(&after), final_agg, "late B final picked up after commit, not the stale snapshot");
        assert_eq!(after["cvd_usdt"].as_f64(), Some(50.0));
        // Restart over the same DB.
        let fresh = app(state.db.clone()).await;
        for (e, mk) in [
            (Exchange::Binance, Market::Spot),
            (Exchange::Coinbase, Market::Spot),
            (Exchange::Binance, Market::SpotUsdc),
        ] {
            hydrate_shard(&fresh, e, mk, Symbol::Btc).await.unwrap();
        }
        let restarted = get_history(&fresh, &format!("{Q}&limit=10")).await;
        assert!(times(&restarted, "invalid_times").is_empty());
        let rehydrated = bar_at(&restarted);
        assert_eq!(agg(&rehydrated), final_agg, "restart serves the same committed aggregate");
        for k in ["cvd_usdt", "delta_usdt", "ac", "ad", "abvb", "asvb", "agb", "ags", "apo", "apc"] {
            assert_eq!(after[k], rehydrated[k], "{k}: identical before and after restart");
        }
    })
    .await;
}

/// One GET over TCP; the body exactly as sent (`reqwest` has no gzip feature here).
async fn get_wire(client: &reqwest::Client, url: &str, gzip: bool) -> Vec<u8> {
    let mut request = client.get(url);
    if gzip {
        request = request.header("accept-encoding", "gzip");
    }
    let response = request.send().await.unwrap();
    assert_eq!(response.status().as_u16(), 200, "{url}");
    assert_eq!(response.headers()["content-type"], "application/json", "{url}");
    let encoding = response.headers().get("content-encoding").map(|v| v.to_str().unwrap());
    assert_eq!(encoding, gzip.then_some("gzip"), "{url}");
    response.bytes().await.unwrap().to_vec()
}

fn gunzip(body: &[u8]) -> Vec<u8> {
    let mut plain = Vec::new();
    std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(body), &mut plain).unwrap();
    plain
}

/// Current and peak resident memory of this process (Linux only).
fn rss() -> String {
    let status = std::fs::read_to_string("/proc/self/status").expect("CVD_P1_SAMPLE needs Linux /proc");
    let lines: Vec<_> = status.lines().filter(|l| l.starts_with("VmRSS:") || l.starts_with("VmHWM:")).collect();
    assert_eq!(lines.len(), 2, "VmRSS and VmHWM");
    lines.join(" ").replace('\t', " ")
}

/// The in-memory page behind the same query, serialized with full per-bar
/// quality. Only a test oracle: no route serves this form.
async fn canonical_page(state: &AppState, query: &str) -> Vec<u8> {
    let uri: axum::http::Uri = format!("/history?{query}").parse().unwrap();
    let Query(params) = Query::<Params>::try_from_uri(&uri).unwrap();
    serde_json::to_vec(&history_page(state, &params).await.unwrap()).unwrap()
}

/// Independent reference: the compact page expected for a canonical one,
/// written from the documented tuple layout.
fn reference_compact(mut page: serde_json::Value) -> serde_json::Value {
    let mut evidence = Vec::new();
    for (index, bar) in page["bars"].as_array_mut().unwrap().iter_mut().enumerate() {
        let time = bar["time"].clone();
        let Some(q) = bar.as_object_mut().unwrap().remove("quality") else { continue };
        assert_eq!(q.as_object().unwrap().len(), 7, "every quality field is compared");
        let sources: Vec<_> = q["sources"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| {
                assert_eq!(s.as_object().unwrap().len(), 6, "every source field is compared");
                serde_json::json!([
                    s["exchange"],
                    s["market"],
                    s["bar_time"],
                    s["contribution"],
                    s["recovery"],
                    s["last_trade_ms"]
                ])
            })
            .collect();
        evidence.push(serde_json::json!([
            index,
            time,
            q["observed_at_ms"],
            q["status_observed_at_ms"],
            q["bar_state"],
            q["coverage"],
            q["expected_sources"],
            q["present_sources"],
            sources
        ]));
    }
    if !evidence.is_empty() {
        page["quality_v1"] = evidence.into();
    }
    page
}

fn parse(body: &[u8]) -> serde_json::Value {
    serde_json::from_slice(body).unwrap()
}

/// Production router over TCP.
async fn serve(state: Arc<AppState>) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/history", listener.local_addr().unwrap());
    let router = app_router(state);
    (base, tokio::spawn(async move { axum::serve(listener, router).await.unwrap() }))
}

/// `/history` pages of produced and persisted bars, over TCP, against the
/// canonical in-memory pages. `CVD_P1_SAMPLE=compact` instead repeats 20 gzip
/// GETs and logs bytes and RSS (server and client together).
#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn compact_history_http_roundtrip() {
    let sample = std::env::var("CVD_P1_SAMPLE").ok();
    assert!(matches!(sample.as_deref(), None | Some("compact")), "CVD_P1_SAMPLE: compact is the only form");
    with_private_db(|db| async move {
        let state = app(db).await;
        let all = publish_1700(&state).await;
        let want = &all[N as usize - 1600..];
        let (base, server) = serve(state.clone()).await;
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(30)).build().unwrap();
        let query = format!("{Q}&limit=1600");
        let url = format!("{base}?{query}");

        if sample.is_some() {
            let before = rss();
            let (mut total, mut last) = (0, Vec::new());
            for _ in 0..20 {
                last = get_wire(&client, &url, true).await;
                total += last.len();
            }
            let after = rss();
            assert_eq!(total, last.len() * 20, "identical response sizes");
            let plain = gunzip(&last);
            let page = parse(&plain);
            assert_eq!(times(&page, "bars"), want);
            assert!(page.get("quality_v1").is_some());
            println!(
                "p1_sample form=compact requests=20 gzip_bytes={} total_gzip_bytes={total} json_bytes={} before=[{before}] after=[{after}]",
                last.len(),
                plain.len()
            );
            server.abort();
            return;
        }

        // Every bar of the newest page was observed by the real producer.
        let canonical_body = canonical_page(&state, &query).await;
        let canonical = parse(&canonical_body);
        assert_eq!(times(&canonical, "bars"), want);
        assert!(canonical.get("quality_v1").is_none(), "the in-memory page keeps per-bar quality");
        for (index, bar) in canonical["bars"].as_array().unwrap().iter().enumerate() {
            let k = index as i64 + N - 1600;
            assert_eq!(bar["cvd_usdt"].as_f64(), Some(((k + 1) * (k + 2) / 2) as f64), "bar {index} content");
            assert!(
                bar["quality"]["sources"]
                    .as_array()
                    .expect("produced quality")
                    .iter()
                    .any(|s| s["exchange"] == "binance" && s["market"] == "spot" && s["bar_time"] == bar["time"]),
                "bar {index}: real producer observation"
            );
        }
        let body = get_wire(&client, &url, false).await;
        let gzip = get_wire(&client, &url, true).await;
        assert_eq!(gunzip(&gzip), body, "gzip carries the same bytes");
        let compact = parse(&body);
        assert_eq!(compact["quality_v1"].as_array().expect("compact evidence").len(), 1600, "every bar has evidence");
        assert_eq!(compact, reference_compact(canonical));
        assert!(body.len() < canonical_body.len(), "compact JSON is smaller");
        println!("p1_http json canonical={} compact={} gzip compact={}", canonical_body.len(), body.len(), gzip.len());

        // There is no format selector: a leftover `quality` parameter changes nothing.
        for extra in ["quality=", "quality=full", "quality=compact-v1", "quality=compact-v2", "quality=a&quality=b"] {
            let url = format!("{url}&{extra}");
            assert_eq!(get_wire(&client, &url, false).await, body, "{extra}");
            assert_eq!(gunzip(&get_wire(&client, &url, true).await), body, "{extra} gzip");
        }

        // Sparse: bars 50..100 left memory and have only their stored rows, 100..150 are resident.
        let query = format!("{Q}&limit=100&before={}", all[150]);
        let url = format!("{base}?{query}");
        let body = get_wire(&client, &url, false).await;
        assert_eq!(gunzip(&get_wire(&client, &url, true).await), body, "sparse gzip");
        let sparse = parse(&body);
        assert_eq!(times(&sparse, "bars"), all[50..150].to_vec());
        let rows: Vec<_> = sparse["quality_v1"]
            .as_array()
            .expect("sparse evidence")
            .iter()
            .map(|row| (row[0].as_u64().unwrap() as usize, row[1].as_i64().unwrap()))
            .collect();
        assert_eq!(rows, (50..100).map(|i| (i, all[50 + i])).collect::<Vec<_>>(), "index and time of observed bars");
        assert_eq!(sparse, reference_compact(parse(&canonical_page(&state, &query).await)));
        server.abort();

        // A new process has no observations: no evidence key at all.
        let fresh = app(state.db.clone()).await;
        let (base, server) = serve(fresh.clone()).await;
        let url = format!("{base}?{query}");
        let body = get_wire(&client, &url, false).await;
        assert_eq!(gunzip(&get_wire(&client, &url, true).await), body, "stored-only gzip");
        let stored = parse(&body);
        assert_eq!(times(&stored, "bars"), all[50..150].to_vec());
        assert!(stored.get("quality_v1").is_none());
        assert_eq!(stored, reference_compact(parse(&canonical_page(&fresh, &query).await)));
        server.abort();
    })
    .await;
}
