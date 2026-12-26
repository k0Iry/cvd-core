// B: persisted restart through a FILE SQLite outbox + isolated PostgreSQL (t_f8cd5ba7).
// Opt-in: CVD_DURABILITY_PG_URL must name a run-owned Unix-socket cluster whose
// admin database name starts with `cvd_drb_durability_`; each scenario creates
// its own fresh database. Nothing is copied from the crashed engine.
use super::*;
use crate::persistence::failpoint::{self, Stage};
use std::collections::BTreeMap;

type DbRow = (String, i64, f64, f64, f64, f64, f64, f64, f64, f64, f64, f64, i64);
type Key = (String, i64);

/// Failpoints and their counters are process-global: scenarios never overlap.
static SCENARIO: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn row_of(tf: &str, b: &crate::models::BarRow) -> DbRow {
    (
        tf.into(),
        b.time,
        b.price_open,
        b.price_high,
        b.price_low,
        b.price_close,
        b.delta_usdt,
        b.cvd_usdt,
        b.buy_volume_base,
        b.sell_volume_base,
        b.buy_volume_usdt,
        b.sell_volume_usdt,
        b.trades,
    )
}

/// Undelivered outbox rows in delivery order.
async fn pending_rows(outbox: &crate::persistence::Outbox) -> Vec<(Key, DbRow)> {
    let rows: Vec<(String,)> =
        sqlx::query_as("SELECT payload FROM pending_bars ORDER BY id").fetch_all(&outbox.pool).await.unwrap();
    rows.into_iter()
        .map(|(p,)| {
            let v: Value = serde_json::from_str(&p).unwrap();
            let tf = v["tf"].as_str().unwrap().to_string();
            let b: crate::models::BarRow = serde_json::from_value(v["bar"].clone()).unwrap();
            ((tf.clone(), b.time), row_of(&tf, &b))
        })
        .collect()
}

/// Uninterrupted reference: exactly the closed bars its outbox receives.
async fn durable_reference(top: u64) -> (BTreeMap<Key, DbRow>, Arc<crate::AppState>) {
    let reference = Arc::new(crate::tests::state().await);
    for n in 11..=top {
        crate::ingestion::ingest_trade(&reference, Exchange::Coinbase, Market::Usdc, Symbol::Btc, lg_trade(n))
            .await
            .unwrap();
    }
    let mut out = BTreeMap::new();
    for (key, row) in pending_rows(&reference.outbox).await {
        assert!(out.insert(key, row).is_none(), "reference has one revision per key");
    }
    (out, reference)
}

async fn pg_rows(db: &sqlx::PgPool) -> BTreeMap<Key, DbRow> {
    let rows: Vec<DbRow> = sqlx::query_as(
        "SELECT tf, time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, buy_volume_base, \
         sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades::bigint FROM bars \
         WHERE exchange='coinbase' AND market='usdc' AND symbol='BTC'",
    )
    .fetch_all(db)
    .await
    .unwrap();
    rows.into_iter().map(|r| ((r.0.clone(), r.1), r)).collect()
}

/// Fails unless `pool` is a run-owned database on a run-owned Unix socket.
async fn assert_run_owned(pool: &sqlx::PgPool) -> String {
    let (db, sock): (String, String) =
        sqlx::query_as("SELECT current_database(), current_setting('unix_socket_directories')")
            .fetch_one(pool)
            .await
            .unwrap();
    assert!(db.starts_with("cvd_drb_durability_"), "refusing non run-owned database {db}");
    let tcp: Option<String> = sqlx::query_scalar("SELECT inet_server_addr()::text").fetch_one(pool).await.unwrap();
    assert!(tcp.is_none(), "must be a Unix-socket connection, got {tcp:?}");
    // The socket must live inside the directory this run was given: a shared or
    // system cluster (whose socket is elsewhere) is refused on any machine.
    let owned = std::fs::canonicalize(std::env::var("CVD_DURABILITY_DIR").expect("run-owned scratch dir")).unwrap();
    let inside = |s: &str| std::fs::canonicalize(s.trim()).is_ok_and(|p| p.starts_with(&owned));
    assert!(!sock.is_empty() && sock.split(',').all(inside), "socket {sock} must be inside CVD_DURABILITY_DIR");
    db
}

async fn scenario_db(admin: &str, name: &str) -> String {
    let pool = sqlx::postgres::PgPoolOptions::new().max_connections(1).connect(admin).await.unwrap();
    let db = assert_run_owned(&pool).await;
    sqlx::query(&format!("CREATE DATABASE {name}")).execute(&pool).await.unwrap();
    pool.close().await;
    admin.replacen(&format!("/{db}"), &format!("/{name}"), 1)
}

async fn boot(outbox: &std::path::Path, url: &str) -> Arc<crate::AppState> {
    let mut s = crate::tests::state().await;
    s.outbox = Arc::new(crate::persistence::Outbox::open(outbox).await.unwrap());
    s.db = sqlx::postgres::PgPoolOptions::new().max_connections(4).connect(url).await.unwrap();
    crate::init_db(&s.db).await.unwrap();
    crate::startup_recover(&s).await.unwrap(); // production drain -> seed
    Arc::new(s)
}

fn agg(b: &crate::aggregator::BucketAgg) -> (Option<i64>, [f64; 9], u64) {
    (
        b.cur_bucket_id,
        [
            b.open_price,
            b.high_price,
            b.low_price,
            b.last_price,
            b.delta_usdt,
            b.buy_volume_base,
            b.sell_volume_base,
            b.buy_volume_usdt,
            b.sell_volume_usdt,
        ],
        b.trades,
    )
}

/// Keys/time/OHLC/trades and 1m CVD are compared exactly. Additive volume/delta
/// of higher buckets rebuilt from minute rows (restore_minutes) may differ only
/// by f64 summation order; recorded as exact vs tolerance counts.
fn close(a: f64, b: f64) -> bool {
    a == b || (a - b).abs() <= 1e-9 * a.abs().max(1.0)
}

/// Fresh AppState over the same files/DB; real drain -> seed -> hydrate -> live.
async fn restart_to_live(
    stage: Stage,
    outbox: &std::path::Path,
    url: &str,
    base: String,
    want: &BTreeMap<Key, DbRow>,
    (pg_at_crash, pending_at_crash): (usize, i64),
) -> (Arc<crate::AppState>, usize, Option<i64>) {
    let s2 = boot(outbox, url).await;
    assert_eq!(s2.outbox.pending_count().await.unwrap(), 0, "startup drained committed outbox");
    let pg_after_drain = pg_rows(&s2.db).await.len();
    let sh2 = crate::pick_shard(&s2, Exchange::Coinbase, Market::Usdc, Symbol::Btc);
    let seeded_from = sh2.engine.lock().await.recovery_from_ms;
    assert!(seeded_from.is_some(), "seeded from PG, not copied memory");
    let seeded_minute = ("1m".to_string(), seeded_from.unwrap() / 1000 - 1);
    let seeded_cvd = *sh2.cvd_closed_usdt.read().await;
    assert_ne!(seeded_cvd, 0.0, "{stage:?} the seed must carry a nonzero CVD");
    assert_eq!(seeded_cvd.to_bits(), want[&seeded_minute].7.to_bits(), "{stage:?} seeded CVD");
    let drainer = tokio::spawn(s2.outbox.clone().run(s2.db.clone()));
    let (tx, rx) = mpsc::channel(8);
    let w2 = tokio::spawn(drb::worker(s2.clone(), Symbol::Btc, rx, base, 0.0001));
    crate::hydrate_all_shards(s2.clone()).await;
    tx.send(lg_trade(LG_N)).await.unwrap();
    let live = tokio::time::timeout(Duration::from_secs(180), async {
        while sh2.recovery.read().await.state != "live" {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    if live.is_err() {
        let e = sh2.engine.lock().await;
        panic!(
            "{stage:?} not live: {:?} last={:?} from={:?} seeded={seeded_from:?} pg_after_drain={pg_after_drain} crash pg={pg_at_crash} pend={pending_at_crash}",
            sh2.recovery.read().await.clone(),
            e.last_trade_id,
            e.recovery_from_ms
        );
    }
    drop(tx);
    w2.await.unwrap();
    assert_eq!(sh2.engine.lock().await.last_trade_id.as_deref(), Some("30000"));
    settle(&s2, drainer).await;
    (s2, pg_after_drain, seeded_from)
}

/// Waits until every committed row is delivered and acknowledged, then stops the drainer.
async fn settle(s2: &crate::AppState, drainer: tokio::task::JoinHandle<()>) {
    tokio::time::timeout(Duration::from_secs(60), async {
        while s2.outbox.pending_count().await.unwrap() > 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("outbox drained");
    drainer.abort();
    let _ = drainer.await;
}

/// Same key set (no missing / extra buckets) and every field.
fn assert_rows(stage: Stage, got: &BTreeMap<Key, DbRow>, want: &BTreeMap<Key, DbRow>) -> (usize, usize, f64) {
    assert_eq!(got.keys().collect::<Vec<_>>(), want.keys().collect::<Vec<_>>(), "{stage:?}: bucket key set");
    let (mut exact, mut tol, mut max_rel) = (0usize, 0usize, 0f64);
    for (k, w) in want {
        let g = &got[k];
        assert_eq!((&g.0, g.1, g.2, g.3, g.4, g.5, g.12), (&w.0, w.1, w.2, w.3, w.4, w.5, w.12), "{stage:?} {k:?}");
        if k.0 == "1m" {
            assert_eq!(g.7.to_bits(), w.7.to_bits(), "{stage:?} {k:?} 1m CVD exact");
        }
        for (a, b) in [(g.6, w.6), (g.7, w.7), (g.8, w.8), (g.9, w.9), (g.10, w.10), (g.11, w.11)] {
            assert!(close(a, b), "{stage:?} {k:?} {a} vs {b}");
            if a.to_bits() == b.to_bits() {
                exact += 1
            } else {
                tol += 1;
                max_rel = max_rel.max((a - b).abs() / a.abs().max(1.0));
            }
        }
    }
    (exact, tol, max_rel)
}

/// DB, restored live state and served cache all equal the uninterrupted reference.
async fn assert_parity(
    stage: Stage,
    s2: &crate::AppState,
    want: &BTreeMap<Key, DbRow>,
    rshard: &crate::Shard,
) -> (usize, (usize, usize, f64), [u64; 4]) {
    let sh2 = crate::pick_shard(s2, Exchange::Coinbase, Market::Usdc, Symbol::Btc);
    let got = pg_rows(&s2.db).await;
    let fields = assert_rows(stage, &got, want);
    // Restored live state: closed CVD, open second, and partial 1m..1h buckets.
    assert_eq!(
        sh2.cvd_closed_usdt.read().await.to_bits(),
        rshard.cvd_closed_usdt.read().await.to_bits(),
        "{stage:?} closed CVD"
    );
    let partial;
    {
        let (e2, er) = (sh2.engine.lock().await, rshard.engine.lock().await);
        assert_eq!(e2.last_trade_id, er.last_trade_id);
        assert_eq!((e2.sec.cur_sec, e2.sec.trades), (er.sec.cur_sec, er.sec.trades));
        for (g, w, tf) in [
            (&e2.a1, &er.a1, "1m"),
            (&e2.a5, &er.a5, "5m"),
            (&e2.a15, &er.a15, "15m"),
            (&e2.a30, &er.a30, "30m"),
            (&e2.a1h, &er.a1h, "1h"),
        ] {
            let (g, w) = (agg(g), agg(w));
            assert_eq!((g.0, g.2, &g.1[..4]), (w.0, w.2, &w.1[..4]), "{stage:?} open {tf} bucket");
            for (a, b) in g.1[4..].iter().zip(&w.1[4..]) {
                assert!(close(*a, *b), "{stage:?} open {tf} {a} vs {b}");
            }
        }
        partial = [er.a5.trades, er.a15.trades, er.a30.trades, er.a1h.trades];
    }
    // Served closed-history cache after hydrate+live equals the reference cache.
    for tf in
        [crate::types::Tf::M1, crate::types::Tf::M5, crate::types::Tf::M15, crate::types::Tf::M30, crate::types::Tf::H1]
    {
        let r: Vec<_> = rshard
            .for_tf(tf)
            .0
            .read()
            .await
            .iter()
            .map(|b| (b.time, b.trades, b.price_close, b.cvd_usdt.to_bits()))
            .collect();
        let g: Vec<_> = sh2
            .for_tf(tf)
            .0
            .read()
            .await
            .iter()
            .map(|b| (b.time, b.trades, b.price_close, b.cvd_usdt.to_bits()))
            .collect();
        assert_eq!(g[g.len() - r.len().min(g.len())..], r[r.len() - r.len().min(g.len())..], "{stage:?} {tf:?} cache");
        assert_eq!(g.len(), r.len(), "{stage:?} {tf:?} cache length");
    }
    (got.len(), fields, partial)
}

#[tokio::test]
#[ignore = "requires CVD_DURABILITY_PG_URL + CVD_DURABILITY_DIR (run-owned Unix-socket cluster)"]
async fn persisted_restart_at_three_commit_boundaries_matches_uninterrupted_reference() {
    let _serial = SCENARIO.lock().await;
    let admin = std::env::var("CVD_DURABILITY_PG_URL").expect("run-owned PG URL");
    let dir = std::path::PathBuf::from(std::env::var("CVD_DURABILITY_DIR").expect("run-owned scratch dir"));
    let (want, reference) = durable_reference(LG_N).await;
    let rshard = crate::pick_shard(&reference, Exchange::Coinbase, Market::Usdc, Symbol::Btc);
    let mut report = Vec::new();
    for (i, (stage, nth, drain_in_run1)) in [
        (Stage::BeforeOutboxCommit, 700u64, true),
        (Stage::AfterOutboxCommitBeforePublish, 733, false),
        (Stage::AfterPgUpsert, 911, true),
    ]
    .into_iter()
    .enumerate()
    {
        let tag = format!("s{}_{}", i + 1, std::process::id());
        let url = scenario_db(&admin, &format!("cvd_drb_durability_{tag}")).await;
        let outbox = dir.join(format!("outbox-{tag}.sqlite"));
        assert!(!outbox.exists(), "fresh outbox file");
        let (base, _) = lg_fixture(vec![], None).await;

        // Run 1 — crash at the armed boundary.
        let s1 = boot(&outbox, &url).await;
        crate::pick_shard(&s1, Exchange::Coinbase, Market::Usdc, Symbol::Btc).engine.lock().await.recovery_from_ms =
            Some(60_000);
        let drainer = drain_in_run1.then(|| tokio::spawn(s1.outbox.clone().run(s1.db.clone())));
        failpoint::arm(stage, nth);
        let hit = failpoint::HIT.notified();
        let (tx, rx) = mpsc::channel(8);
        let w1 = tokio::spawn(drb::worker(s1.clone(), Symbol::Btc, rx, base.clone(), 0.0001));
        tx.send(lg_trade(LG_N)).await.unwrap();
        tokio::time::timeout(Duration::from_secs(180), hit).await.expect("failpoint reached");
        w1.abort();
        let _ = w1.await;
        if let Some(d) = drainer {
            d.abort();
            let _ = d.await;
        }
        drop(tx);
        let pending_at_crash = s1.outbox.pending_count().await.unwrap();
        let pg_at_crash = pg_rows(&s1.db).await.len();
        let mem_1m_at_crash = crate::pick_shard(&s1, Exchange::Coinbase, Market::Usdc, Symbol::Btc)
            .for_tf(crate::types::Tf::M1)
            .0
            .read()
            .await
            .len();
        s1.outbox.pool.close().await;
        s1.db.close().await;
        drop(s1); // all memory (bars, CVD, buckets, cursors) discarded

        // Run 2 — fresh AppState over the same files/DB; real drain -> seed -> hydrate.
        let (s2, pg_after_drain, seeded_from) =
            restart_to_live(stage, &outbox, &url, base, &want, (pg_at_crash, pending_at_crash)).await;
        let (got, (exact, tol, max_rel), partial) = assert_parity(stage, &s2, &want, rshard).await;
        report.push(format!(
            "{stage:?}: nth={nth} pg_rows_at_crash={pg_at_crash} outbox_pending_at_crash={pending_at_crash} \
             mem_1m_at_crash={mem_1m_at_crash} pg_rows_after_startup_drain={pg_after_drain} seeded_recovery_from_ms={seeded_from:?} \
             final_rows={} reference_rows={} exact_float_fields={exact} tolerance_float_fields={tol} max_rel={max_rel:e} \
             open_trades_5m/15m/30m/1h={partial:?}",
            got,
            want.len()
        ));
        s2.outbox.pool.close().await;
        s2.db.close().await;
    }
    for r in &report {
        println!("B-DURABILITY {r}");
    }
}

/// Real OS-process death. The child is this same test binary running the real
/// boot/worker/outbox path; the parent SIGKILLs it while it is parked at an
/// armed commit boundary, so no destructor, pool close or WAL checkpoint runs.
#[cfg(unix)]
mod sigkill {
    use super::*;
    use std::os::unix::process::ExitStatusExt;
    use std::path::{Path, PathBuf};

    const CHILD_ENV: &str = "CVD_DURABILITY_SIGKILL_CHILD";

    #[derive(Clone, Copy, Debug)]
    struct Kill {
        stage: Stage,
        nth: u64,
        /// Run the live outbox drainer next to ingestion.
        drain: bool,
        /// False when the boundary is reached inside the startup drain itself.
        boots: bool,
    }

    /// Kills and reaps the child on every exit path, including a failed assertion.
    struct Owned(std::process::Child);
    impl Drop for Owned {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "subprocess body of the SIGKILL tests; no-op unless spawned by them"]
    async fn crash_child() {
        let Ok(spec) = std::env::var(CHILD_ENV) else { return };
        let spec: Value = serde_json::from_str(&spec).unwrap();
        let stage = [Stage::BeforeOutboxCommit, Stage::AfterOutboxCommitBeforePublish, Stage::AfterPgUpsert]
            .into_iter()
            .find(|stage| spec["stage"] == format!("{stage:?}"))
            .unwrap();
        let path = |name: &str| PathBuf::from(spec[name].as_str().unwrap());
        let url = spec["url"].as_str();
        let booted = std::sync::OnceLock::new();
        failpoint::arm(stage, spec["nth"].as_u64().unwrap());
        let run = async {
            let s = if let Some(url) = url {
                let guard = sqlx::postgres::PgPoolOptions::new().max_connections(1).connect(url).await.unwrap();
                assert_run_owned(&guard).await;
                guard.close().await;
                boot(&path("outbox"), url).await
            } else {
                let mut s = crate::tests::state().await;
                s.outbox = Arc::new(crate::persistence::Outbox::open(&path("outbox")).await.unwrap());
                Arc::new(s)
            };
            let shard = crate::pick_shard(&s, Exchange::Coinbase, Market::Usdc, Symbol::Btc).clone();
            let seeded_from = {
                let mut engine = shard.engine.lock().await;
                let seeded_from = engine.recovery_from_ms;
                engine.recovery_from_ms.get_or_insert(60_000);
                seeded_from
            };
            assert!(booted.set((shard, seeded_from)).is_ok());
            if spec["drain"] == true {
                tokio::spawn(s.outbox.clone().run(s.db.clone()));
            }
            let (base, _) = lg_fixture(vec![], None).await;
            let (tx, rx) = mpsc::channel(8);
            let worker = tokio::spawn(drb::worker(s.clone(), Symbol::Btc, rx, base, 0.0001));
            if url.is_some() {
                crate::hydrate_all_shards(s.clone()).await;
            }
            tx.send(lg_trade(LG_N)).await.unwrap();
            worker.await.unwrap(); // `tx` stays open: only a failure ends the worker
        };
        tokio::pin!(run);
        tokio::select! {
            _ = failpoint::HIT.notified() => {}
            _ = &mut run => panic!("worker ended before the armed boundary"),
        }
        // Only lock-free or published state is read: the parked writer still
        // holds the engine lock and possibly the single SQLite connection.
        let mut report = json!({"pid": std::process::id()});
        if let Some((shard, seeded_from)) = booted.get() {
            report["mem_1m"] = json!(shard.for_tf(crate::types::Tf::M1).0.read().await.len());
            report["seeded_from"] = json!(seeded_from);
        }
        let (marker, partial) = (path("marker"), path("marker").with_extension("partial"));
        std::fs::write(&partial, report.to_string()).unwrap();
        std::fs::rename(&partial, &marker).unwrap();
        tokio::time::sleep(Duration::from_secs(120)).await;
        panic!("orphaned: the parent never killed this process");
    }

    /// Runs one child up to `kill` and SIGKILLs it there; returns its last report.
    async fn kill_at(kill: Kill, outbox: &Path, url: Option<&str>, marker: &Path) -> Value {
        assert!(!marker.exists(), "fresh marker");
        let name = format!("{}::crash_child", module_path!().split_once("::").unwrap().1);
        let spec = json!({"stage": format!("{:?}", kill.stage), "nth": kill.nth, "drain": kill.drain,
            "outbox": outbox, "url": url, "marker": marker});
        let mut child = Owned(
            std::process::Command::new(std::env::current_exe().unwrap())
                .args([name.as_str(), "--exact", "--ignored", "--nocapture"])
                .env(CHILD_ENV, spec.to_string())
                .stdin(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        let report: Value = tokio::time::timeout(Duration::from_secs(180), async {
            loop {
                if let Ok(text) = std::fs::read_to_string(marker) {
                    break serde_json::from_str(&text).unwrap();
                }
                assert!(child.0.try_wait().unwrap().is_none(), "{kill:?}: child exited before the boundary");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("boundary reached");
        assert_eq!(report["pid"], child.0.id(), "the reporting process is the one killed");
        child.0.kill().unwrap();
        assert_eq!(child.0.wait().unwrap().signal(), Some(9), "{kill:?}: died from SIGKILL, not an exit");
        report
    }

    /// What the dead process left on disk must be exactly a prefix of the
    /// reference, split between PG and the outbox as the boundary dictates.
    /// Returns (PG rows, pending rows, newest durable minute).
    async fn assert_residue(
        kill: Kill,
        outbox: &Path,
        url: Option<&str>,
        report: &Value,
        want: &BTreeMap<Key, DbRow>,
    ) -> (usize, i64, i64) {
        // Inspect a copy, so the next boot is the first to open the crash residue.
        let wal = |path: &Path| PathBuf::from(format!("{}-wal", path.display()));
        assert!(std::fs::metadata(wal(outbox)).unwrap().len() > 0, "{kill:?}: no clean close, WAL left behind");
        let copy = outbox.with_extension("residue");
        std::fs::copy(outbox, &copy).unwrap();
        std::fs::copy(wal(outbox), wal(&copy)).unwrap();
        let store = crate::persistence::Outbox::open(&copy).await.unwrap();
        let pending = pending_rows(&store).await;
        store.pool.close().await;
        let pg = match url {
            Some(url) => {
                let pool = sqlx::postgres::PgPoolOptions::new().max_connections(1).connect(url).await.unwrap();
                let rows = pg_rows(&pool).await;
                pool.close().await;
                rows
            }
            None => BTreeMap::new(),
        };
        let in_both: Vec<_> = pending.iter().map(|(key, _)| key).filter(|key| pg.contains_key(key)).collect();
        if kill.stage == Stage::AfterPgUpsert {
            let (head, payload) = &pending[0];
            assert_eq!(in_both, [head], "{kill:?}: only the unacknowledged head is in both stores");
            let one = |row: &DbRow| BTreeMap::from([(head.clone(), row.clone())]);
            let (_, inexact, _) = assert_rows(kill.stage, &one(&pg[head]), &one(payload));
            assert_eq!(inexact, 0, "{kill:?}: delivered row equals its outbox payload bit for bit");
        } else {
            assert!(in_both.is_empty(), "{kill:?}: pending rows have not reached PG");
            assert!(!pending.is_empty(), "{kill:?}: committed rows exist only in the outbox");
        }
        let counts = (pg.len(), pending.len() as i64);
        let mut durable = pg;
        durable.extend(pending);
        let minutes: Vec<_> = durable.keys().filter(|key| key.0 == "1m").map(|key| key.1).collect();
        let newest = *minutes.last().unwrap();
        let prefix = want.iter().filter(|(key, _)| key.1 <= newest).map(|(k, w)| (k.clone(), w.clone())).collect();
        assert_rows(kill.stage, &durable, &prefix);
        // Disk versus the dead process's published memory at the boundary.
        let ahead = match kill.stage {
            Stage::BeforeOutboxCommit => Some(0),
            Stage::AfterOutboxCommitBeforePublish => Some(1),
            Stage::AfterPgUpsert => None,
        };
        if let Some(ahead) = ahead {
            assert_eq!(json!(minutes.len() - ahead), report["mem_1m"], "{kill:?}: disk versus published minutes");
        }
        (counts.0, counts.1, newest)
    }

    /// No PostgreSQL: SIGKILL around the SQLite commit of the real ingestion path.
    #[tokio::test]
    async fn sigkill_around_outbox_commit_keeps_exactly_the_committed_batches() {
        let _serial = SCENARIO.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let (want, _) = durable_reference(LG_N).await;
        let mut newest = Vec::new();
        for stage in [Stage::BeforeOutboxCommit, Stage::AfterOutboxCommitBeforePublish] {
            let kill = Kill { stage, nth: 120, drain: false, boots: true };
            let outbox = dir.path().join(format!("{stage:?}.sqlite"));
            let report = kill_at(kill, &outbox, None, &outbox.with_extension("marker")).await;
            newest.push(assert_residue(kill, &outbox, None, &report, &want).await.2);
        }
        assert_eq!(newest, [60 + 119 * 60 - 1, 60 + 120 * 60 - 1], "the uncommitted batch is lost, the committed kept");
    }

    #[tokio::test]
    #[ignore = "requires CVD_DURABILITY_PG_URL + CVD_DURABILITY_DIR (run-owned Unix-socket cluster)"]
    async fn sigkill_restart_matches_uninterrupted_reference_and_continues() {
        let _serial = SCENARIO.lock().await;
        let admin = std::env::var("CVD_DURABILITY_PG_URL").expect("run-owned PG URL");
        let dir = PathBuf::from(std::env::var("CVD_DURABILITY_DIR").expect("run-owned scratch dir"));
        let (want, reference) = durable_reference(LG_N).await;
        let (want_tail, tail_reference) = durable_reference(LG_TOP).await;
        let [rshard, tail_shard] =
            [&reference, &tail_reference].map(|s| crate::pick_shard(s, Exchange::Coinbase, Market::Usdc, Symbol::Btc));
        for tf in ["1m", "5m", "15m", "30m", "1h"] {
            let count = |rows: &BTreeMap<Key, DbRow>| rows.keys().filter(|key| key.0 == tf).count();
            assert!(count(&want_tail) > count(&want), "the tail closes a {tf} bucket left open by the restart");
        }
        let before_pg = |nth| Kill { stage: Stage::AfterOutboxCommitBeforePublish, nth, drain: false, boots: true };
        let after_pg = |nth, boots| Kill { stage: Stage::AfterPgUpsert, nth, drain: true, boots };
        let mut report = Vec::new();
        for (i, chain) in [
            vec![before_pg(733)],
            vec![after_pg(911, true)],
            // One store through four deaths: PG still empty; inside the startup
            // drain; on a nonzero CVD seed with PG behind; during live delivery.
            vec![before_pg(400), after_pg(5, false), before_pg(333), after_pg(600, true)],
        ]
        .into_iter()
        .enumerate()
        {
            let tag = format!("k{}_{}", i + 1, std::process::id());
            let url = scenario_db(&admin, &format!("cvd_drb_durability_{tag}")).await;
            let outbox = dir.join(format!("outbox-{tag}.sqlite"));
            assert!(!outbox.exists(), "fresh outbox file");
            let (mut deaths, mut durable_minute, mut at_crash) = (Vec::new(), None, (0, 0));
            for (n, &kill) in chain.iter().enumerate() {
                let child = kill_at(kill, &outbox, Some(&url), &dir.join(format!("marker-{tag}-{n}"))).await;
                assert_eq!(child.get("mem_1m").is_some(), kill.boots, "{kill:?}: died in the intended phase");
                let seeded = durable_minute.filter(|_| kill.boots).map(|minute: i64| (minute + 1) * 1000);
                assert_eq!(child["seeded_from"], json!(seeded), "{kill:?}: seeded from all previously durable rows");
                let (pg, pending, newest) = assert_residue(kill, &outbox, Some(&url), &child, &want).await;
                (at_crash, durable_minute) = ((pg, pending), Some(newest));
                deaths.push(format!("{:?}#{}(pg={pg} pending={pending} seeded={seeded:?})", kill.stage, kill.nth));
            }

            let stage = chain.last().unwrap().stage;
            let (base, _) = lg_fixture(vec![], None).await;
            let (s2, _, seeded_from) = restart_to_live(stage, &outbox, &url, base.clone(), &want, at_crash).await;
            assert_eq!(seeded_from, durable_minute.map(|minute| (minute + 1) * 1000), "{stage:?} seed boundary");
            let (rows, fields, _) = assert_parity(stage, &s2, &want, rshard).await;

            // Continuity: later live trades extend the recovered buckets and CVD.
            let drainer = tokio::spawn(s2.outbox.clone().run(s2.db.clone()));
            let (tx, rx) = mpsc::channel(8);
            let worker = tokio::spawn(drb::worker(s2.clone(), Symbol::Btc, rx, base, 0.0001));
            for n in LG_N + 1..=LG_TOP {
                tx.send(lg_trade(n)).await.unwrap();
            }
            drop(tx);
            worker.await.unwrap();
            settle(&s2, drainer).await;
            let (tail_rows, tail_fields, _) = assert_parity(stage, &s2, &want_tail, tail_shard).await;
            report.push(format!(
                "{} final_rows={rows} tail_rows={tail_rows} fields(exact,tolerance,max_rel)={fields:?} tail={tail_fields:?}",
                deaths.join(" -> ")
            ));
            s2.outbox.pool.close().await;
            s2.db.close().await;
        }
        for r in &report {
            println!("B-DURABILITY-SIGKILL {r}");
        }
    }
}
