//! A failure that will repeat on every retry must neither stop the pipeline
//! for good nor leave wrong bars behind.
//!
//! * Enqueue: one closed bar the outbox can never take used to be offered
//!   again every second, with its source's engine lock held. It is now left
//!   out, and its source is taken out of service explicitly.
//! * Delivery: one unreadable outbox row used to fail every start-up. Start-up
//!   now sets it aside together with everything queued behind it, so that the
//!   database still holds an unbroken prefix of every source and recovery
//!   fetches the rest from the exchange. The restart test below compares the
//!   bars that come out of that with an uninterrupted run.
//! * A database that refuses a write proves nothing about one row: such rows
//!   stay queued, in order.
//!
//! The PostgreSQL tests are opt-in like `validity_regression` (private schema
//! in a disposable `TEST_DATABASE_URL`); `scripts/pg-gate.sh` runs them.

use super::*;
use crate::ingestion::{ingest_trade, Trade};
use crate::validity_regression::{app, get_history, with_private_db};

const T0: i64 = 1_700_000_000 - 1_700_000_000 % 3600; // hour-aligned seconds
const EX: Exchange = Exchange::Binance;
const MK: Market = Market::Spot;
const SY: Symbol = Symbol::Btc;

fn snapshot(sec: i64, delta_usdt: f64) -> aggregator::SecSnapshot {
    aggregator::SecSnapshot {
        sec,
        open_price: 100.0,
        high_price: 100.0,
        low_price: 100.0,
        last_price: 100.0,
        delta_usdt,
        buy_volume_base: 1.0,
        sell_volume_base: 0.0,
        buy_volume_usdt: 100.0,
        sell_volume_usdt: 0.0,
        trades: 1,
    }
}

fn trade(id: u64, sec: i64, price: f64, base: f64, is_buy: bool) -> Trade {
    Trade { id: id.to_string(), timestamp_ms: sec * 1000, price, base, quote: price * base, is_buy }
}

async fn health_json(state: &Arc<AppState>) -> serde_json::Value {
    let response = health(State(state.clone())).await.into_response();
    let bytes = axum::body::to_bytes(response.into_body(), 1_000_000).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

fn source_health(health: &serde_json::Value, market: Market, symbol: Symbol) -> &serde_json::Value {
    health["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["exchange"] == EX.as_str() && s["market"] == market.as_str() && s["symbol"] == symbol.as_str())
        .unwrap()
}

/// Queued payloads, oldest first.
async fn queued(state: &AppState) -> Vec<serde_json::Value> {
    let rows: Vec<String> =
        sqlx::query_scalar("SELECT payload FROM pending_bars ORDER BY id").fetch_all(&state.outbox.pool).await.unwrap();
    rows.iter().map(|row| serde_json::from_str(row).unwrap()).collect()
}

#[tokio::test]
async fn a_closed_bar_that_can_never_be_stored_does_not_hold_its_source_and_takes_it_out_of_service() {
    let state = Arc::new(tests::state().await);
    let mut aggs: [aggregator::BucketAgg; 5] = std::array::from_fn(|_| aggregator::BucketAgg::new());
    let mut cvd_closed = 0.0;
    // The production producer, as the ingestion path calls it. The last second
    // of a minute carries a delta that is not a number; the first second of the
    // next minute closes that one-minute bar.
    for (sec, delta) in [(T0 + 59, f64::INFINITY), (T0 + 60, 100.0)] {
        let [a1, a5, a15, a30, a1h] = &mut aggs;
        let snap = snapshot(sec, delta);
        let flush = flush_second(&state, EX, MK, SY, a1, a5, a15, a30, a1h, &mut cvd_closed, &snap);
        // Before the fix this never returned: the bar was offered to the outbox
        // again every second, with the source's engine lock held by the caller.
        tokio::time::timeout(Duration::from_secs(10), flush).await.expect("the flush returns");
    }
    assert_eq!(state.outbox.pending_count().await.unwrap(), 0, "the bar that cannot be stored is not in the outbox");
    assert_eq!(state.outbox.refused_count(), 1);
    let health = health_json(&state).await;
    assert_eq!(health["refused_bars"], 1, "{health}");
    assert_eq!(health["set_aside_pending_bars"], 0);
    // Not silently live: the source says it needs attention, and why.
    let source = source_health(&health, MK, SY);
    assert_eq!(source["recovery"]["state"], "needs_backfill", "{source}");
    let detail = source["recovery"]["detail"].as_str().unwrap();
    assert!(detail.contains("non-finite") && detail.contains(&(T0 + 59).to_string()), "{detail}");
    assert!(source["error"].as_str().unwrap().starts_with("needs_backfill: "), "{source}");
}

#[tokio::test]
async fn finite_trades_that_overflow_the_running_total_stop_that_source_and_no_other() {
    let state = Arc::new(tests::state().await);
    // Each trade passes validation (finite, positive); together they do not fit.
    let huge = f64::MAX / 150.0;
    for (id, sec) in [(1, T0 + 10), (2, T0 + 20)] {
        ingest_trade(&state, EX, MK, SY, trade(id, sec, 100.0, huge, true)).await.unwrap();
    }
    // The next minute's trades flush the overflowed minute: its bar closes when
    // the first second of the new minute is itself flushed.
    for (id, sec) in [(3, T0 + 70), (4, T0 + 71)] {
        let ingest = ingest_trade(&state, EX, MK, SY, trade(id, sec, 100.0, 1.0, true));
        tokio::time::timeout(Duration::from_secs(10), ingest).await.expect("ingestion is not held").unwrap();
    }
    assert_eq!(state.outbox.refused_count(), 1);
    assert_eq!(state.outbox.pending_count().await.unwrap(), 0);
    // Six ordinary minutes later: nothing is queued, and the source says why
    // instead of reporting live.
    for minute in 2..8 {
        let later =
            ingest_trade(&state, EX, MK, SY, trade(10 + minute as u64, T0 + minute * 60 + 5, 100.0, 1.0, true)).await;
        assert!(later.unwrap_err().to_string().contains("requires historical backfill"));
    }
    assert_eq!(state.outbox.pending_count().await.unwrap(), 0);
    let health = health_json(&state).await;
    assert_eq!(source_health(&health, MK, SY)["recovery"]["state"], "needs_backfill");
    // Its total is not reset to something that looks valid.
    assert!(!pick_shard(&state, EX, MK, SY).engine.lock().await.cvd_closed_usdt.is_finite());
    // Another source of the same exchange keeps running and storing.
    for (id, sec) in [(1, T0 + 10), (2, T0 + 70), (3, T0 + 71)] {
        ingest_trade(&state, EX, MK, Symbol::Eth, trade(id, sec, 100.0, 1.0, true)).await.unwrap();
    }
    assert_eq!(queued(&state).await.iter().map(|row| row["symbol"].as_str().unwrap()).collect::<Vec<_>>(), ["ETH"]);
    assert_ne!(source_health(&health_json(&state).await, MK, Symbol::Eth)["recovery"]["state"], "needs_backfill");
}

#[tokio::test]
async fn a_source_out_of_service_does_not_end_the_socket_its_siblings_share() {
    use futures::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    let state = Arc::new(tests::state().await);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    // One combined stream, as the exchange sends it: ETH 1, BTC 1..4 (two
    // trades that overflow together, then the next minute closing them), BTC 5
    // after BTC is out of service, ETH 2..3.
    let huge = format!("{:e}", f64::MAX / 150.0);
    let frames: Vec<(&str, &str, u64, i64, String)> = vec![
        ("ethusdt@aggTrade", "ETHUSDT", 1, T0 + 5, "2".into()),
        ("btcusdt@aggTrade", "BTCUSDT", 1, T0 + 10, huge.clone()),
        ("btcusdt@aggTrade", "BTCUSDT", 2, T0 + 20, huge),
        ("btcusdt@aggTrade", "BTCUSDT", 3, T0 + 70, "1".into()),
        ("btcusdt@aggTrade", "BTCUSDT", 4, T0 + 71, "1".into()),
        ("btcusdt@aggTrade", "BTCUSDT", 5, T0 + 72, "1".into()),
        ("ethusdt@aggTrade", "ETHUSDT", 2, T0 + 75, "2".into()),
        ("ethusdt@aggTrade", "ETHUSDT", 3, T0 + 76, "2".into()),
    ];
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        for (stream, native, id, sec, quantity) in frames {
            let frame = serde_json::json!({"stream": stream, "data": {
                "e": "aggTrade", "s": native, "a": id, "p": "100", "q": quantity, "T": sec * 1000, "m": false
            }});
            ws.send(Message::Text(frame.to_string().into())).await.unwrap();
        }
        ws.close(None).await.unwrap();
    });
    let (socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
    let (write, read) = socket.split();
    // The production market engine. It ends only because the socket closes.
    let engine = binance::run_binance_market_engine(&state, MK, write, read);
    let ended = tokio::time::timeout(Duration::from_secs(10), engine).await.unwrap().unwrap_err();
    server.await.unwrap();
    assert!(!ended.to_string().contains("backfill"), "the refusal of one symbol did not end the engine: {ended:#}");
    // BTC stopped at the overflow and dropped what came after.
    let health = health_json(&state).await;
    assert_eq!(source_health(&health, MK, SY)["recovery"]["state"], "needs_backfill");
    assert_eq!(pick_shard(&state, EX, MK, SY).engine.lock().await.last_trade_id.as_deref(), Some("4"));
    // ETH on the same socket kept going: every trade taken, its minute queued.
    assert_eq!(pick_shard(&state, EX, MK, Symbol::Eth).engine.lock().await.last_trade_id.as_deref(), Some("3"));
    let rows = queued(&state).await;
    assert_eq!(
        rows.iter().map(|row| (row["symbol"].as_str().unwrap(), row["tf"].as_str().unwrap())).collect::<Vec<_>>(),
        [("ETH", "1m")]
    );
    assert_eq!(source_health(&health, MK, Symbol::Eth)["recovery"]["state"], "live");
}

#[tokio::test]
async fn the_storable_bars_of_a_batch_are_stored_when_one_of_them_is_not() {
    let state = tests::state().await;
    let mut broken = tests::bar(T0 + 299, 7.0);
    broken.delta_usdt = f64::NAN;
    let closed = vec![(Tf::M1, tests::bar(T0 + 299, 7.0)), (Tf::M5, broken), (Tf::M15, tests::bar(T0 + 299, 7.0))];
    let stored = tokio::time::timeout(Duration::from_secs(10), enqueue_closed(&state, EX, MK, SY, &closed))
        .await
        .expect("returns without waiting");
    assert_eq!(stored, 2);
    assert_eq!(queued(&state).await.iter().map(|row| row["tf"].as_str().unwrap()).collect::<Vec<_>>(), ["1m", "15m"]);
    assert_eq!(state.outbox.refused_count(), 1);
    // The outbox itself still answers a refused bar with the typed, final error.
    let direct = persistence::PendingBar::new(EX, MK, SY, Tf::M5, &closed[1].1);
    assert!(matches!(
        state.outbox.enqueue_batch(&[direct]).await,
        Err(persistence::EnqueueError::Refused("invalid bar cannot enter durable outbox"))
    ));
}

#[tokio::test]
async fn a_full_outbox_still_pauses_the_source_and_loses_nothing() {
    let state = Arc::new(tests::state().await);
    state.outbox.set_limit(1);
    let first = vec![(Tf::M1, tests::bar(T0 + 59, 1.0))];
    let second = vec![(Tf::M1, tests::bar(T0 + 119, 2.0))];
    assert_eq!(enqueue_closed(&state, EX, MK, SY, &first).await, 1);
    // Full: this is not about the bar, so the bar is offered again until there is room.
    let waiting = {
        let state = state.clone();
        tokio::spawn(async move { enqueue_closed(&state, EX, MK, SY, &second).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!waiting.is_finished(), "waits while the outbox is full");
    assert_eq!(state.outbox.pending_count().await.unwrap(), 1);
    assert_eq!(state.outbox.refused_count(), 0, "a full outbox refuses nothing");
    // Persistence catches up (one row leaves): the waiting bar goes in.
    sqlx::query("DELETE FROM pending_bars").execute(&state.outbox.pool).await.unwrap();
    assert_eq!(tokio::time::timeout(Duration::from_secs(10), waiting).await.expect("resumes").unwrap(), 1);
    let rows = queued(&state).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["bar"]["time"], T0 + 119);
    assert_eq!(state.outbox.refused_count(), 0);
    let health = health_json(&state).await;
    assert_ne!(source_health(&health, MK, SY)["recovery"]["state"], "needs_backfill", "a wait is not a fault");
}

// ---- restart ---------------------------------------------------------------

/// One five-minute bucket of trades and the trades that close it. A second is
/// flushed by the first trade of a later second, and a bar closes when a
/// second of the next bucket is flushed: hence the pairs at the ends.
/// Minute 2 (the third) is the one that matters: three buys at 150 that set
/// the bucket's high and most of its volume.
fn tape() -> Vec<Trade> {
    vec![
        trade(1, T0 + 10, 100.0, 1.0, true),
        trade(2, T0 + 70, 110.0, 1.0, true),
        trade(3, T0 + 130, 150.0, 10.0, true),
        trade(4, T0 + 140, 150.0, 10.0, true),
        trade(5, T0 + 150, 150.0, 10.0, true),
        trade(6, T0 + 190, 105.0, 1.0, true),
        trade(7, T0 + 250, 95.0, 1.0, false),
        trade(8, T0 + 251, 95.0, 1.0, false),
        trade(9, T0 + 310, 100.0, 1.0, true),
        trade(10, T0 + 311, 100.0, 1.0, true),
    ]
}

fn bar_of<'a>(rows: &'a [serde_json::Value], tf: &str, time: i64) -> &'a serde_json::Value {
    let found: Vec<_> = rows.iter().filter(|row| row["tf"] == tf && row["bar"]["time"] == time).collect();
    assert_eq!(found.len(), 1, "{tf} bar at {time} queued once: {rows:?}");
    &found[0]["bar"]
}

async fn stored(db: &PgPool, tf: &str) -> Vec<(i64, f64, f64, f64, i64)> {
    sqlx::query_as(
        "SELECT time, price_high, delta_usdt, cvd_usdt, trades::bigint FROM bars \
         WHERE exchange = 'binance' AND market = 'spot' AND symbol = 'BTC' AND tf = $1 ORDER BY time",
    )
    .bind(tf)
    .fetch_all(db)
    .await
    .unwrap()
}

/// A fresh process on the same outbox file and database: the production
/// start-up prefix, then the caches, as `main` does it.
async fn restart(path: &std::path::Path, db: &PgPool) -> Arc<AppState> {
    let mut state = tests::state().await;
    state.outbox = Arc::new(persistence::Outbox::open(path).await.unwrap());
    state.db = db.clone();
    let state = Arc::new(state);
    startup_recover(&state).await.expect("start-up recovery completes");
    hydrate_shard(&state, EX, MK, SY).await.unwrap();
    state
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn postgres_restart_past_an_unreadable_minute_closes_the_same_bars_as_an_uninterrupted_run() {
    with_private_db(|db| async move {
        // Reference: the whole tape through one process.
        let reference = tests::state().await;
        for trade in tape() {
            ingest_trade(&reference, EX, MK, SY, trade).await.unwrap();
        }
        let reference = queued(&reference).await;
        let five = bar_of(&reference, "5m", T0 + 299);
        assert_eq!((five["price_high"].as_f64(), five["trades"].as_i64()), (Some(150.0), Some(8)), "{five}");

        // First run: four minutes close and are queued, nothing is delivered.
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("outbox.sqlite");
        {
            let mut first = tests::state().await;
            first.outbox = Arc::new(persistence::Outbox::open(&path).await.unwrap());
            first.db = db.clone();
            for trade in tape().into_iter().take(8) {
                ingest_trade(&first, EX, MK, SY, trade).await.unwrap();
            }
            let rows = queued(&first).await;
            assert_eq!(
                rows.iter().map(|row| row["bar"]["time"].as_i64().unwrap()).collect::<Vec<_>>(),
                [T0 + 59, T0 + 119, T0 + 179, T0 + 239]
            );
            // The first minute reaches the database before the stop. The row of
            // minute 2 then becomes unreadable in the file (a field is gone).
            assert!(first.outbox.deliver_one(|bar| persistence::persist_bar(&db, bar)).await.unwrap());
            let mut damaged = rows[2].clone();
            damaged["bar"].as_object_mut().unwrap().remove("buy_volume_base");
            sqlx::query("UPDATE pending_bars SET payload = ? WHERE id = 3")
                .bind(damaged.to_string())
                .execute(&first.outbox.pool)
                .await
                .unwrap();
            first.outbox.pool.close().await;
        }

        // Restart. The minute before the unreadable one is delivered; that one
        // and the valid minute behind it are not, so the database ends at T0+119
        // for this source and the source resumes from there.
        let second = restart(&path, &db).await;
        assert_eq!(stored(&db, "1m").await.iter().map(|row| row.0).collect::<Vec<_>>(), [T0 + 59, T0 + 119]);
        assert_eq!(second.outbox.set_aside_count().await.unwrap(), 2);
        assert_eq!(second.outbox.pending_count().await.unwrap(), 0);
        assert_eq!(pick_shard(&second, EX, MK, SY).engine.lock().await.recovery_from_ms, Some((T0 + 120) * 1000));
        // The exchange's history from the durable boundary on, which is how a
        // source catches up after any restart: the same tape, offered again.
        for trade in tape() {
            ingest_trade(&second, EX, MK, SY, trade).await.unwrap();
        }
        let after = queued(&second).await;
        for (tf, time) in [("1m", T0 + 179), ("1m", T0 + 239), ("1m", T0 + 299), ("5m", T0 + 299)] {
            assert_eq!(bar_of(&after, tf, time), bar_of(&reference, tf, time), "{tf} bar at {time}");
        }
        assert_eq!(after.len(), 4, "nothing before the boundary is produced twice: {after:?}");

        // Stored and served: the five-minute bar an uninterrupted run stores.
        second.outbox.drain(&db).await.unwrap();
        let high = five["price_high"].as_f64().unwrap();
        let (delta, cvd) = (five["delta_usdt"].as_f64().unwrap(), five["cvd_usdt"].as_f64().unwrap());
        assert_eq!(stored(&db, "5m").await, vec![(T0 + 299, high, delta, cvd, 8)]);
        assert_eq!(stored(&db, "1m").await.len(), 5, "every minute of the bucket is stored");
        let page = get_history(&second, "exchange=binance&market=spot&symbol=BTC&tf=5m&series=spot-v1&limit=10").await;
        let served = &page["bars"].as_array().unwrap()[0];
        assert_eq!(
            (served["time"].as_i64(), served["ph"].as_f64(), served["delta_usdt"].as_f64()),
            (Some(T0 + 299), Some(high), Some(delta)),
            "{page}"
        );
        assert_eq!(page["invalid_times"], serde_json::json!([]));
        // What was set aside is kept as it was, and is a total, not a fault.
        let kept: Vec<(i64, String)> = sqlx::query_as("SELECT id, reason FROM set_aside_pending_bars ORDER BY id")
            .fetch_all(&second.outbox.pool)
            .await
            .unwrap();
        assert_eq!(kept.iter().map(|row| row.0).collect::<Vec<_>>(), [3, 4]);
        assert!(kept[0].1.contains("buy_volume_base") && kept[1].1.starts_with("withheld: "), "{kept:?}");
        let health = health_json(&second).await;
        assert_eq!(
            (health["set_aside_pending_bars"].as_i64(), health["outbox_delivery_blocked"].is_null()),
            (Some(2), true)
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn postgres_a_database_that_refuses_writes_keeps_every_row_queued_in_order() {
    with_private_db(|db| async move {
        let state = app(db.clone()).await;
        let enqueue = |symbol: Symbol, time: i64, trades: u64| {
            let mut bar = tests::bar(time, 1.0);
            bar.trades = trades;
            persistence::PendingBar::new(EX, MK, symbol, Tf::M1, &bar)
        };
        for row in [enqueue(SY, T0 + 59, 1), enqueue(Symbol::Eth, T0 + 59, 5000), enqueue(SY, T0 + 119, 2)] {
            state.outbox.enqueue_batch(&[row]).await.unwrap();
        }
        let counts = |state: Arc<AppState>, db: PgPool| async move {
            let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM bars").fetch_one(&db).await.unwrap();
            (state.outbox.pending_count().await.unwrap(), state.outbox.set_aside_count().await.unwrap(), stored)
        };

        // A rule that every row breaks (23514), on a schema start-up accepts.
        sqlx::query("ALTER TABLE bars ADD CONSTRAINT nothing CHECK (trades < 0)").execute(&db).await.unwrap();
        init_db(&db).await.unwrap();
        let error = startup_recover(&state).await.expect_err("start-up reports the failure");
        assert!(format!("{error:#}").contains("nothing"), "{error:#}");
        assert_eq!(counts(state.clone(), db.clone()).await, (3, 0, 0), "all three stay queued");

        // A rule that one row breaks. That says nothing final about the row either:
        // delivery stops at it, in order, and nothing behind it overtakes it.
        sqlx::query("ALTER TABLE bars DROP CONSTRAINT nothing").execute(&db).await.unwrap();
        sqlx::query("ALTER TABLE bars ADD CONSTRAINT few_trades CHECK (trades < 1000)").execute(&db).await.unwrap();
        startup_recover(&state).await.expect_err("stops at the second row");
        assert_eq!(counts(state.clone(), db.clone()).await, (2, 0, 1));

        // A column added later without a default (23502): the same.
        sqlx::query("ALTER TABLE bars DROP CONSTRAINT few_trades").execute(&db).await.unwrap();
        sqlx::query("ALTER TABLE bars ADD COLUMN note TEXT").execute(&db).await.unwrap();
        sqlx::query("UPDATE bars SET note = ''").execute(&db).await.unwrap();
        sqlx::query("ALTER TABLE bars ALTER COLUMN note SET NOT NULL").execute(&db).await.unwrap();
        startup_recover(&state).await.expect_err("no value for the new column");
        assert_eq!(counts(state.clone(), db.clone()).await, (2, 0, 1));

        // The database is put right: the same rows are delivered, in order.
        sqlx::query("ALTER TABLE bars DROP COLUMN note").execute(&db).await.unwrap();
        startup_recover(&state).await.unwrap();
        assert_eq!(counts(state.clone(), db.clone()).await, (0, 0, 3));
    })
    .await;
}

/// Two sources of one exchange, three minutes each (deltas 400, 200, 100 for
/// ETH) and the trades that close the third.
fn pair_tape(symbol: Symbol) -> Vec<Trade> {
    let scale = if symbol == Symbol::Eth { 1.0 } else { 10.0 };
    vec![
        trade(1, T0 + 10, 100.0, 4.0 * scale, true),
        trade(2, T0 + 70, 100.0, 2.0 * scale, true),
        trade(3, T0 + 130, 100.0, scale, true),
        trade(4, T0 + 190, 100.0, scale, true),
        trade(5, T0 + 191, 100.0, scale, true),
    ]
}

/// A first run on an empty database that closes and queues the first minute of
/// BTC, then of ETH, delivers nothing, and stops.
async fn first_minutes_queued(path: &std::path::Path, db: &PgPool) -> persistence::Outbox {
    let mut first = tests::state().await;
    first.outbox = Arc::new(persistence::Outbox::open(path).await.unwrap());
    first.db = db.clone();
    for symbol in [SY, Symbol::Eth] {
        for trade in pair_tape(symbol).into_iter().take(3) {
            ingest_trade(&first, EX, MK, symbol, trade).await.unwrap();
        }
    }
    let rows = queued(&first).await;
    assert_eq!(rows.iter().map(|row| row["symbol"].as_str().unwrap()).collect::<Vec<_>>(), ["BTC", "ETH"]);
    assert_eq!(rows[1]["bar"]["cvd_usdt"], 400.0);
    first.outbox.pool.close().await;
    persistence::Outbox::open(path).await.unwrap()
}

async fn minutes(db: &PgPool, symbol: Symbol) -> Vec<(i64, f64, f64)> {
    sqlx::query_as(
        "SELECT time, delta_usdt, cvd_usdt FROM bars WHERE exchange = 'binance' AND market = 'spot' \
         AND symbol = $1 AND tf = '1m' ORDER BY time",
    )
    .bind(symbol.as_str())
    .fetch_all(db)
    .await
    .unwrap()
}

/// Catch up from the exchange's history (the tape) and store what closes.
async fn replay_and_store(state: &Arc<AppState>, db: &PgPool) {
    for symbol in [SY, Symbol::Eth] {
        for trade in pair_tape(symbol) {
            ingest_trade(state, EX, MK, symbol, trade).await.unwrap();
        }
    }
    state.outbox.drain(db).await.unwrap();
}

async fn boundary(state: &AppState, symbol: Symbol) -> Option<i64> {
    pick_shard(state, EX, MK, symbol).engine.lock().await.recovery_from_ms
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn postgres_a_source_with_no_stored_bar_resumes_where_its_set_aside_bars_begin() {
    with_private_db(|db| async move {
        // Reference: the same first run, nothing damaged, restart, catch up.
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("reference.sqlite");
        first_minutes_queued(&path, &db).await.pool.close().await;
        let reference = restart(&path, &db).await;
        assert_eq!(boundary(&reference, Symbol::Eth).await, Some((T0 + 60) * 1000), "seeded from its stored minute");
        replay_and_store(&reference, &db).await;
        let want = (minutes(&db, SY).await, minutes(&db, Symbol::Eth).await);
        assert_eq!(want.1, vec![(T0 + 59, 400.0, 400.0), (T0 + 119, 200.0, 600.0), (T0 + 179, 100.0, 700.0)]);
        sqlx::query("TRUNCATE bars").execute(&db).await.unwrap();

        // The same first run; then BTC's row, ahead of ETH's, loses a field.
        let path = directory.path().join("damaged.sqlite");
        let outbox = first_minutes_queued(&path, &db).await;
        let mut damaged: serde_json::Value = serde_json::from_str(
            &sqlx::query_scalar::<_, String>("SELECT payload FROM pending_bars WHERE id = 1")
                .fetch_one(&outbox.pool)
                .await
                .unwrap(),
        )
        .unwrap();
        damaged["bar"].as_object_mut().unwrap().remove("buy_volume_base");
        sqlx::query("UPDATE pending_bars SET payload = ? WHERE id = 1")
            .bind(damaged.to_string())
            .execute(&outbox.pool)
            .await
            .unwrap();
        outbox.pool.close().await;

        // Restart: both rows are set aside and neither source has a stored bar.
        // Each still knows where its bars begin, so recovery has something to
        // ask the exchange for. The same again after a second restart, before
        // anything was stored.
        for attempt in 0..2 {
            let state = restart(&path, &db).await;
            assert_eq!(state.outbox.set_aside_count().await.unwrap(), 2);
            assert_eq!(minutes(&db, Symbol::Eth).await, vec![], "attempt {attempt}");
            for symbol in [SY, Symbol::Eth] {
                assert_eq!(boundary(&state, symbol).await, Some(T0 * 1000), "attempt {attempt}: {symbol:?}");
                let health = health_json(&state).await;
                assert_ne!(source_health(&health, MK, symbol)["recovery"]["state"], "needs_backfill");
            }
            state.outbox.pool.close().await;
        }
        let state = restart(&path, &db).await;
        replay_and_store(&state, &db).await;
        assert_eq!((minutes(&db, SY).await, minutes(&db, Symbol::Eth).await), want, "as if nothing had been damaged");
        state.outbox.pool.close().await;

        // Once a source has stored bars, they are its boundary, not the set-aside rows.
        let state = restart(&path, &db).await;
        assert_eq!(boundary(&state, Symbol::Eth).await, Some((T0 + 180) * 1000));
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn postgres_a_row_that_names_no_source_takes_sources_without_a_stored_bar_out_of_service_until_dealt_with() {
    with_private_db(|db| async move {
        const BYTES: [u8; 4] = [0xff, 0xfe, 0x00, 0x7b];
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("outbox.sqlite");
        {
            let outbox = persistence::Outbox::open(&path).await.unwrap();
            // A source that already has a stored bar...
            let stored = persistence::PendingBar::new(EX, Market::Usdm, SY, Tf::M1, &tests::bar(T0 + 59, 9.0));
            outbox.enqueue_batch(&[stored]).await.unwrap();
            outbox.drain(&db).await.unwrap();
            // ...then a row that is not even text, and a good first minute of ETH behind it.
            sqlx::query("INSERT INTO pending_bars (payload) VALUES (CAST(? AS TEXT))")
                .bind(&BYTES[..])
                .execute(&outbox.pool)
                .await
                .unwrap();
            let good = persistence::PendingBar::new(EX, MK, Symbol::Eth, Tf::M1, &tests::bar(T0 + 59, 400.0));
            outbox.enqueue_batch(&[good]).await.unwrap();
            outbox.pool.close().await;
        }
        // Start-up completes (it used to fail on every attempt), delivers nothing
        // past the unreadable row, and says which sources it cannot vouch for.
        // That is not forgotten by another restart.
        for attempt in 0..2 {
            let state = restart(&path, &db).await;
            assert_eq!(
                (state.outbox.pending_count().await.unwrap(), state.outbox.set_aside_count().await.unwrap()),
                (0, 2)
            );
            assert_eq!(minutes(&db, Symbol::Eth).await, vec![]);
            let health = health_json(&state).await;
            for symbol in [SY, Symbol::Eth] {
                let source = source_health(&health, MK, symbol);
                assert_eq!(source["recovery"]["state"], "needs_backfill", "attempt {attempt}: {source}");
                let detail = source["recovery"]["detail"].as_str().unwrap();
                assert!(detail.contains("outbox row 2") && detail.contains("no stored bar"), "{detail}");
                assert_eq!(boundary(&state, symbol).await, None, "no start is inferred from a later row");
            }
            let refused = ingest_trade(&state, EX, MK, Symbol::Eth, trade(9, T0 + 600, 100.0, 1.0, true)).await;
            assert!(refused.unwrap_err().to_string().contains("requires historical backfill"));
            // A source with a stored bar resumes after it: whatever the row held for it lies later.
            let seeded =
                health["sources"].as_array().unwrap().iter().find(|s| s["market"] == "usdm" && s["symbol"] == "BTC");
            assert_ne!(seeded.unwrap()["recovery"]["state"], "needs_backfill");
            assert_eq!(
                pick_shard(&state, EX, Market::Usdm, SY).engine.lock().await.recovery_from_ms,
                Some((T0 + 60) * 1000)
            );
            let bytes: Vec<u8> = sqlx::query_scalar("SELECT payload FROM set_aside_pending_bars WHERE id = 2")
                .fetch_one(&state.outbox.pool)
                .await
                .unwrap();
            assert_eq!(bytes, BYTES, "kept byte for byte");
            state.outbox.pool.close().await;
        }
        // The operator has looked at the row and removes it: what remains can be
        // attributed, so ETH resumes where its set-aside minute begins, and BTC
        // (nothing set aside for it) starts as a source without a past.
        {
            let outbox = persistence::Outbox::open(&path).await.unwrap();
            sqlx::query("DELETE FROM set_aside_pending_bars WHERE id = 2").execute(&outbox.pool).await.unwrap();
            outbox.pool.close().await;
        }
        let state = restart(&path, &db).await;
        let health = health_json(&state).await;
        for symbol in [SY, Symbol::Eth] {
            assert_ne!(source_health(&health, MK, symbol)["recovery"]["state"], "needs_backfill");
        }
        assert_eq!((boundary(&state, Symbol::Eth).await, boundary(&state, SY).await), (Some(T0 * 1000), None));
    })
    .await;
}

/// Three minutes of one source (deltas +400, -200, +100) and the trades that
/// close the third. The first trade is on the first second of the hour.
fn boundary_tape() -> Vec<Trade> {
    vec![
        trade(1, T0, 100.0, 3.0, true),
        trade(2, T0 + 30, 100.0, 1.0, true),
        trade(3, T0 + 70, 100.0, 2.0, false),
        trade(4, T0 + 130, 100.0, 1.0, true),
        trade(5, T0 + 190, 100.0, 1.0, true),
        trade(6, T0 + 191, 100.0, 1.0, true),
    ]
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn postgres_a_resume_point_is_taken_only_from_metadata_that_is_exactly_right() {
    with_private_db(|db| async move {
        let directory = tempfile::tempdir().unwrap();
        let want = vec![(T0 + 59, 400.0, 400.0), (T0 + 119, -200.0, 200.0), (T0 + 179, 100.0, 300.0)];
        // What the first queued row (BTC's first minute) looks like after the
        // damage: always without `buy_volume_base`, and with what is left of its
        // metadata either intact or plausibly wrong.
        type Damage = Option<fn(&mut serde_json::Value)>;
        let cases: [(&str, Damage, bool); 4] = [
            ("undamaged", None, true),
            ("field missing, metadata intact", Some(|_| {}), true),
            ("a symbol one letter off", Some(|row| row["symbol"] = "BTX".into()), false),
            ("a bucket end one second late", Some(|row| row["bar"]["time"] = (T0 + 60).into()), false),
        ];
        for (index, (what, damage, attributable)) in cases.into_iter().enumerate() {
            sqlx::query("TRUNCATE bars").execute(&db).await.unwrap();
            let path = directory.path().join(format!("outbox-{index}.sqlite"));
            {
                // First run: two BTC minutes close and are queued; nothing is delivered.
                let mut first = tests::state().await;
                first.outbox = Arc::new(persistence::Outbox::open(&path).await.unwrap());
                first.db = db.clone();
                for trade in boundary_tape().into_iter().take(5) {
                    ingest_trade(&first, EX, MK, SY, trade).await.unwrap();
                }
                let mut rows = queued(&first).await;
                assert_eq!(
                    rows.iter().map(|row| row["bar"]["time"].as_i64().unwrap()).collect::<Vec<_>>(),
                    [T0 + 59, T0 + 119]
                );
                if let Some(damage) = damage {
                    rows[0]["bar"].as_object_mut().unwrap().remove("buy_volume_base");
                    damage(&mut rows[0]);
                    sqlx::query("UPDATE pending_bars SET payload = ? WHERE id = 1")
                        .bind(rows[0].to_string())
                        .execute(&first.outbox.pool)
                        .await
                        .unwrap();
                }
                first.outbox.pool.close().await;
            }
            // Restart twice before anything is replayed: the same decision both times.
            let mut state = restart(&path, &db).await;
            for _ in 0..2 {
                let health = health_json(&state).await;
                let fenced = source_health(&health, MK, SY)["recovery"]["state"] == "needs_backfill";
                assert_eq!(fenced, !attributable, "{what}: {}", source_health(&health, MK, SY));
                let expected = match (damage.is_some(), attributable) {
                    (false, _) => Some((T0 + 120) * 1000), // both minutes stored: resumes after them
                    (true, true) => Some(T0 * 1000),       // nothing stored: where its set-aside bars begin
                    (true, false) => None,                 // nothing a start could be taken from
                };
                assert_eq!(boundary(&state, SY).await, expected, "{what}");
                state.outbox.pool.close().await;
                state = restart(&path, &db).await;
            }
            // The exchange's history again, in full.
            let mut refused = 0;
            for trade in boundary_tape() {
                refused += usize::from(ingest_trade(&state, EX, MK, SY, trade).await.is_err());
            }
            state.outbox.drain(&db).await.unwrap();
            if attributable {
                assert_eq!((refused, minutes(&db, SY).await), (0, want.clone()), "{what}");
            } else {
                // Out of service and saying so: no trade taken, no bar stored
                // from a start that was only nearly right.
                assert_eq!((refused, minutes(&db, SY).await), (6, vec![]), "{what}");
            }
            state.outbox.pool.close().await;
        }
    })
    .await;
}
