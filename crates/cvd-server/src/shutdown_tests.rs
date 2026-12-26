use std::{future::ready, sync::atomic::Ordering, sync::Arc};

use super::*;
use crate::{
    ingestion::{ingest_trade, Trade},
    persistence::{Outbox, PendingBar},
    types::{Exchange, Market, Symbol, Tf},
};

const SOURCE: (Exchange, Market, Symbol) = (Exchange::Binance, Market::Spot, Symbol::Btc);

async fn ingest(state: &AppState, id: &str, timestamp_ms: i64) -> Result<()> {
    let trade = Trade { id: id.into(), timestamp_ms, price: 100.0, base: 1.0, quote: 100.0, is_buy: true };
    ingest_trade(state, SOURCE.0, SOURCE.1, SOURCE.2, trade).await
}

/// `state()` with a closed Postgres pool: every delivery fails without I/O.
async fn offline_state() -> AppState {
    let state = crate::tests::state().await;
    state.db.close().await;
    state
}

async fn enqueue_one(outbox: &Outbox) {
    let bar = PendingBar::new(SOURCE.0, SOURCE.1, SOURCE.2, Tf::M1, &crate::tests::bar(59, 12.0));
    outbox.enqueue_batch(&[bar]).await.unwrap();
}

#[tokio::test]
async fn stop_before_start_spawns_nothing_and_keeps_the_outbox() {
    let state = Arc::new(offline_state().await);
    enqueue_one(&state.outbox).await;
    state.stop.begin();
    let pipeline = tokio::spawn(crate::startup_data_pipeline(state.clone()));
    let report = finish(&state, pipeline, ready(Ok(()))).await;
    assert_eq!(report.producers, Producers::NotStarted);
    assert_eq!(report.pending_bars, Some(1));
    assert_eq!(report.outcome(), "retained");
    assert!(!state.ready.load(Ordering::Acquire));
}

#[tokio::test]
async fn supervise_seals_only_after_the_admitted_mutation_committed() {
    let state = Arc::new(offline_state().await);
    ingest(&state, "1", 3_599_001).await.unwrap();
    ingest(&state, "2", 3_600_001).await.unwrap();
    assert_eq!(state.outbox.pending_count().await.unwrap(), 0);

    // The next trade closes five buckets. Park it after its stop check: it
    // then holds the engine lock and waits for the recovery lock.
    let shard = crate::pick_shard(&state, SOURCE.0, SOURCE.1, SOURCE.2);
    let parked = shard.recovery.write().await;
    let mut producers = JoinSet::new();
    let producer = state.clone();
    producers.spawn(async move { ingest(&producer, "3", 3_601_001).await });
    while shard.engine.try_lock().is_ok() {
        tokio::task::yield_now().await;
    }

    // Stands in for Postgres delivery: reports what was durable at the seal.
    let (seal, mut sealed) = watch::channel(false);
    let seal_seen = sealed.clone();
    let (committed, at_seal) = tokio::sync::oneshot::channel();
    let outbox = state.outbox.clone();
    let drainer = tokio::spawn(async move {
        sealed.wait_for(|sealed| *sealed).await?;
        let _ = committed.send(outbox.pending_count().await?);
        Ok(())
    });

    state.stop.begin();
    let supervised = state.clone();
    let supervisor = tokio::spawn(async move { supervise(&supervised, producers, seal, drainer).await });
    for _ in 0..16 {
        tokio::task::yield_now().await;
    }
    assert!(!supervisor.is_finished(), "must wait for the admitted mutation");
    assert!(!*seal_seen.borrow(), "must not seal while a producer is busy");

    drop(parked);
    assert_eq!(supervisor.await.unwrap(), Producers::Joined);
    assert_eq!(at_seal.await.unwrap(), 5, "all five bars were committed before the seal");
    assert!(ingest(&state, "4", 3_602_001).await.is_err(), "no mutation is admitted after the stop");
}

#[tokio::test(start_paused = true)]
async fn begin_is_idempotent_and_releases_idle_waiters() {
    let stop = Shutdown::new();
    let idle = tokio::spawn(stop.wait());
    tokio::task::yield_now().await;
    assert!(!idle.is_finished() && !stop.is_stopping());

    stop.begin();
    let deadline = stop.deadline(TOTAL_BUDGET);
    tokio::time::advance(Duration::from_secs(1)).await;
    stop.begin();
    assert_eq!(stop.deadline(TOTAL_BUDGET), deadline, "a second signal must not extend the budgets");
    idle.await.unwrap();

    let now = Instant::now();
    stop.wait().await;
    stop.sleep(Duration::from_secs(60)).await;
    assert_eq!(Instant::now(), now, "late waiters return at once");
    let refused = stop.interruptible(async { anyhow::Ok(()) }).await.unwrap_err();
    assert_eq!(refused.to_string(), STOPPING);
}

#[tokio::test]
async fn sealed_postgres_failure_keeps_the_committed_row_on_disk() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("outbox.sqlite");
    let mut state = offline_state().await;
    state.outbox = Arc::new(Outbox::open(&path).await.unwrap());
    state.ready.store(true, Ordering::Release);
    let state = Arc::new(state);
    enqueue_one(&state.outbox).await;

    let (seal, sealed) = watch::channel(false);
    let drainer = tokio::spawn(state.outbox.clone().run_until_sealed(state.db.clone(), sealed));
    let supervised = state.clone();
    let pipeline = tokio::spawn(async move { supervise(&supervised, JoinSet::new(), seal, drainer).await });
    let report = finish(&state, pipeline, ready(Ok(()))).await;
    assert_eq!(report.producers, Producers::Joined);
    assert_eq!((report.pending_bars, report.outcome(), report.exit_code()), (Some(1), "retained", 1));
    assert!(!state.ready.load(Ordering::Acquire), "unready once the stop begins");

    let reopened = Outbox::open(&path).await.unwrap();
    assert_eq!(reopened.pending_count().await.unwrap(), 1);
    reopened.pool.close().await;
}

#[tokio::test(start_paused = true)]
async fn sockets_are_held_until_the_last_guard_drops() {
    let stop = Shutdown::new();
    stop.sockets_closed().await;
    let (first, second) = (stop.track_socket(), stop.track_socket());
    drop(first);
    assert!(timeout(Duration::from_secs(1), stop.sockets_closed()).await.is_err());
    drop(second);
    stop.sockets_closed().await;
}

#[tokio::test]
async fn only_a_panicked_worker_is_a_producer_error() {
    assert!(producer_result(Ok(())).is_ok());
    assert!(producer_result(Err(anyhow!(STOPPING))).is_ok());
    let panicked = tokio::spawn(async { panic!("expected test panic") }).await.unwrap_err();
    assert!(producer_result(Err(panicked.into())).is_err());

    // A failed producer is reported, but the idle outbox is still sealed.
    let state = offline_state().await;
    let (seal, sealed) = watch::channel(false);
    let drainer = tokio::spawn(state.outbox.clone().run_until_sealed(state.db.clone(), sealed));
    let mut producers = JoinSet::new();
    producers.spawn(async { Err(anyhow!("expected test failure")) });
    state.stop.begin();
    assert_eq!(supervise(&state, producers, seal.clone(), drainer).await, Producers::Failed);
    assert!(*seal.borrow());
}

#[test]
fn report_outcome_decides_the_exit_code() {
    use Producers::*;
    for (producers, http_closed, sockets_closed, pending_bars, outcome) in [
        (Joined, true, true, Some(0), "clean"),
        (NotStarted, true, true, Some(0), "clean"),
        (Joined, true, true, Some(2), "retained"),
        (Joined, false, true, Some(0), "timeout"),
        (Joined, true, false, Some(0), "timeout"),
        (Joined, true, true, None, "timeout"),
        (TimedOut, true, true, Some(0), "timeout"),
        (Failed, true, true, None, "error"),
    ] {
        let report = Report { producers, http_closed, sockets_closed, pending_bars, elapsed: Duration::ZERO };
        assert_eq!(report.outcome(), outcome, "{report}");
        assert_eq!(report.exit_code(), i32::from(outcome != "clean"), "{report}");
    }
}
