//! A failure that will repeat on every retry must not stop the pipeline.
//!
//! Two places used to retry such failures forever:
//!
//! * Delivery: one outbox row that could not be parsed, or that the database
//!   refuses, held every bar behind it and kept start-up from completing.
//! * Enqueue: one closed bar the outbox can never take was offered again every
//!   second while its source's engine lock was held, so that source stopped
//!   ingesting for good.
//!
//! Failures that are not about one row or one bar (database down, outbox full)
//! still wait and discard nothing; that half is asserted here too.
//!
//! The PostgreSQL tests are opt-in like `validity_regression` (private schema
//! in a disposable `TEST_DATABASE_URL`); `scripts/pg-gate.sh` runs them.

use super::*;
use crate::validity_regression::{app, with_private_db};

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

async fn health_json(state: &Arc<AppState>) -> serde_json::Value {
    let response = health(State(state.clone())).await.into_response();
    let bytes = axum::body::to_bytes(response.into_body(), 1_000_000).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn payloads(state: &AppState) -> Vec<serde_json::Value> {
    let rows: Vec<String> =
        sqlx::query_scalar("SELECT payload FROM pending_bars ORDER BY id").fetch_all(&state.outbox.pool).await.unwrap();
    rows.iter().map(|row| serde_json::from_str(row).unwrap()).collect()
}

#[tokio::test]
async fn a_closed_bar_that_can_never_be_stored_does_not_stop_its_source() {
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
    assert_eq!(health["rejected_pending_bars"], 0);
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
    let rows = payloads(&state).await;
    assert_eq!(rows.iter().map(|row| row["tf"].as_str().unwrap()).collect::<Vec<_>>(), ["1m", "15m"]);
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
    let rows = payloads(&state).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["bar"]["time"], T0 + 119);
    assert_eq!(state.outbox.refused_count(), 0);
}

async fn bars_in_db(db: &PgPool) -> Vec<(i64, i64)> {
    sqlx::query_as("SELECT time, trades::bigint FROM bars ORDER BY time").fetch_all(db).await.unwrap()
}

async fn rejected(state: &AppState) -> Vec<(String, String)> {
    sqlx::query_as("SELECT payload, reason FROM rejected_pending_bars ORDER BY id")
        .fetch_all(&state.outbox.pool)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn postgres_startup_gets_past_an_unreadable_row_and_still_waits_for_a_database_that_cannot_answer() {
    with_private_db(|db| async move {
        let state = app(db.clone()).await;
        // Head of the queue: a row no version of this server can read. Behind it, a real bar.
        sqlx::query("INSERT INTO pending_bars (payload) VALUES ('{\"exchange\":\"binance\",\"bar\":')")
            .execute(&state.outbox.pool)
            .await
            .unwrap();
        let good = persistence::PendingBar::new(EX, MK, SY, Tf::M1, &tests::bar(T0 + 59, 5.0));
        state.outbox.enqueue_batch(&[good]).await.unwrap();
        // Start-up used to fail here on every attempt, with ingestion never started.
        startup_recover(&state).await.expect("start-up recovery completes");
        assert_eq!(bars_in_db(&db).await, vec![(T0 + 59, 1)], "the bar behind the unreadable row is written");
        assert_eq!(state.outbox.pending_count().await.unwrap(), 0);
        let set_aside = rejected(&state).await;
        assert_eq!(set_aside.len(), 1);
        assert_eq!(set_aside[0].0, "{\"exchange\":\"binance\",\"bar\":", "kept verbatim");
        assert!(set_aside[0].1.starts_with("unreadable payload: "), "{}", set_aside[0].1);
        assert_eq!(health_json(&state).await["rejected_pending_bars"], 1);

        // A database that cannot answer for ANY row is not a reason to set rows
        // aside: the bar stays queued and start-up reports the failure.
        let later = persistence::PendingBar::new(EX, MK, SY, Tf::M1, &tests::bar(T0 + 119, 6.0));
        state.outbox.enqueue_batch(&[later]).await.unwrap();
        sqlx::query("ALTER TABLE bars RENAME TO bars_away").execute(&db).await.unwrap();
        let error = startup_recover(&state).await.expect_err("no table: nothing can be written");
        assert!(format!("{error:#}").contains("bars"), "{error:#}");
        assert_eq!(state.outbox.pending_count().await.unwrap(), 1, "retained for the next attempt");
        assert_eq!(rejected(&state).await.len(), 1, "nothing more was set aside");
        // The database is back: the retained bar is delivered.
        sqlx::query("ALTER TABLE bars_away RENAME TO bars").execute(&db).await.unwrap();
        startup_recover(&state).await.unwrap();
        assert_eq!(bars_in_db(&db).await, vec![(T0 + 59, 1), (T0 + 119, 1)]);
        assert_eq!(state.outbox.pending_count().await.unwrap(), 0);
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn postgres_row_the_database_refuses_is_set_aside_and_the_rows_behind_it_are_delivered() {
    with_private_db(|db| async move {
        let state = app(db.clone()).await;
        // A rule of this database that one row breaks and the others keep.
        sqlx::query("ALTER TABLE bars ADD CONSTRAINT few_trades CHECK (trades < 1000)").execute(&db).await.unwrap();
        for (time, trades) in [(T0 + 59, 1), (T0 + 119, 5000), (T0 + 179, 2)] {
            let mut bar = tests::bar(time, 1.0);
            bar.trades = trades;
            let pending = persistence::PendingBar::new(EX, MK, SY, Tf::M1, &bar);
            state.outbox.enqueue_batch(&[pending]).await.unwrap();
        }
        state.outbox.drain(&db).await.expect("the drain completes");
        assert_eq!(bars_in_db(&db).await, vec![(T0 + 59, 1), (T0 + 179, 2)]);
        assert_eq!(state.outbox.pending_count().await.unwrap(), 0);
        let set_aside = rejected(&state).await;
        assert_eq!(set_aside.len(), 1);
        let payload: serde_json::Value = serde_json::from_str(&set_aside[0].0).unwrap();
        assert_eq!((payload["bar"]["time"].as_i64(), payload["bar"]["trades"].as_i64()), (Some(T0 + 119), Some(5000)));
        assert!(set_aside[0].1.contains("23514") && set_aside[0].1.contains("few_trades"), "{}", set_aside[0].1);
    })
    .await;
}
