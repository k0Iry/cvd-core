use std::{
    future::Future,
    path::Path,
    sync::{
        atomic::{AtomicI64, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    PgPool, SqlitePool,
};
use tokio::sync::{watch, Notify};

use crate::{
    models::BarRow,
    types::{Exchange, Market, Symbol, Tf},
    Bar,
};

const MAX_PENDING_BARS: i64 = 100_000;

#[derive(Debug, Serialize, Deserialize)]
pub struct PendingBar {
    exchange: String,
    market: String,
    symbol: String,
    tf: String,
    bar: BarRow,
}

impl PendingBar {
    pub fn new(exchange: Exchange, market: Market, symbol: Symbol, tf: Tf, bar: &Bar) -> Self {
        Self {
            exchange: exchange.as_str().into(),
            market: market.as_str().into(),
            symbol: symbol.as_str().into(),
            tf: tf.as_str().into(),
            bar: BarRow::from(bar),
        }
    }

    /// Why this bar can never enter the outbox, if so. The answer depends on
    /// the bar alone, so it is the same on every retry.
    pub fn refusal(&self) -> Option<&'static str> {
        if self.exchange == "coinbase" && self.market == "usdm" {
            return Some("retired Coinbase INTX bars cannot enter the active outbox");
        }
        if self.bar.trades < 0 || !crate::Bar::from(self.bar.clone()).is_renderable() {
            return Some("invalid bar cannot enter durable outbox");
        }
        None
    }
}

/// Why an enqueue did not happen. The two cases need opposite reactions, so
/// they are told apart by type and not by message.
#[derive(Debug)]
pub enum EnqueueError {
    /// A bar of the batch can never be stored ([`PendingBar::refusal`]).
    /// Retrying is useless; nothing of the batch was written.
    Refused(&'static str),
    /// The outbox cannot take the batch now (full, or its file failed).
    /// Nothing was written; the same batch can be offered again.
    Unavailable(anyhow::Error),
}

impl std::fmt::Display for EnqueueError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(reason) => f.write_str(reason),
            Self::Unavailable(error) => write!(f, "{error:#}"),
        }
    }
}

impl std::error::Error for EnqueueError {}

pub struct Outbox {
    pub(crate) pool: SqlitePool,
    notify: Notify,
    /// Closed bars left out of the outbox since start ([`Outbox::note_refused`]).
    refused: AtomicU64,
    /// Rows the queue may hold (`MAX_PENDING_BARS`; tests lower it).
    limit: AtomicI64,
}

impl Outbox {
    pub async fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
            tokio::fs::create_dir_all(parent).await?;
        }
        Self::connect(SqliteConnectOptions::new().filename(path).create_if_missing(true)).await
    }

    async fn connect(options: SqliteConnectOptions) -> Result<Self> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options.journal_mode(SqliteJournalMode::Wal).synchronous(SqliteSynchronous::Full))
            .await?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS pending_bars (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL)",
        )
        .execute(&pool)
        .await?;
        sqlx::query("CREATE TABLE IF NOT EXISTS retired_pending_bars (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)")
            .execute(&pool)
            .await?;
        // Rows that can never be delivered (see `deliver_one`): kept verbatim,
        // with the reason, out of the way of every row behind them.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS rejected_pending_bars (id INTEGER PRIMARY KEY, payload TEXT NOT NULL, \
             reason TEXT NOT NULL, rejected_at_ms INTEGER NOT NULL)",
        )
        .execute(&pool)
        .await?;
        let mut transaction = pool.begin().await?;
        sqlx::query("INSERT INTO retired_pending_bars (id, payload) SELECT id, payload FROM pending_bars WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.exchange') END = 'bybit' OR (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.exchange') END = 'coinbase' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.market') END = 'usdm')")
            .execute(&mut *transaction).await?;
        sqlx::query("DELETE FROM pending_bars WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.exchange') END = 'bybit' OR (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.exchange') END = 'coinbase' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.market') END = 'usdm')")
            .execute(&mut *transaction).await?;
        transaction.commit().await?;
        Ok(Self { pool, notify: Notify::new(), refused: AtomicU64::new(0), limit: AtomicI64::new(MAX_PENDING_BARS) })
    }

    #[cfg(test)]
    pub async fn memory() -> Self {
        Self::connect(SqliteConnectOptions::new().in_memory(true)).await.unwrap()
    }

    #[cfg(test)]
    async fn enqueue(&self, bar: &PendingBar) -> std::result::Result<(), EnqueueError> {
        self.enqueue_batch(std::slice::from_ref(bar)).await
    }

    /// All of `bars` in one transaction, or none.
    pub async fn enqueue_batch(&self, bars: &[PendingBar]) -> std::result::Result<(), EnqueueError> {
        self.enqueue_with_limit(bars, self.limit.load(Ordering::Relaxed)).await
    }

    #[cfg(test)]
    pub(crate) fn set_limit(&self, rows: i64) {
        self.limit.store(rows, Ordering::Relaxed);
    }

    async fn enqueue_with_limit(&self, bars: &[PendingBar], limit: i64) -> std::result::Result<(), EnqueueError> {
        if let Some(reason) = bars.iter().find_map(PendingBar::refusal) {
            return Err(EnqueueError::Refused(reason));
        }
        self.insert(bars, limit).await.map_err(EnqueueError::Unavailable)
    }

    /// Closed bars the caller left out of the outbox because they can never
    /// enter it. Counted for `/health`: each one is a bar the database will
    /// not have.
    pub fn note_refused(&self, bars: usize) {
        self.refused.fetch_add(bars as u64, Ordering::Relaxed);
    }

    pub fn refused_count(&self) -> u64 {
        self.refused.load(Ordering::Relaxed)
    }

    async fn insert(&self, bars: &[PendingBar], limit: i64) -> Result<()> {
        if bars.is_empty() {
            return Ok(());
        }
        let payloads: Vec<_> = bars.iter().map(serde_json::to_string).collect::<std::result::Result<_, _>>()?;
        let mut transaction = self.pool.begin().await?;
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pending_bars").fetch_one(&mut *transaction).await?;
        anyhow::ensure!(count + payloads.len() as i64 <= limit, "outbox full; ingestion is waiting for persistence");
        for payload in payloads {
            sqlx::query("INSERT INTO pending_bars (payload) VALUES (?)")
                .bind(payload)
                .execute(&mut *transaction)
                .await?;
        }
        #[cfg(test)]
        failpoint::hit(failpoint::Stage::BeforeOutboxCommit).await;
        transaction.commit().await?;
        self.notify.notify_one();
        Ok(())
    }

    pub async fn pending_count(&self) -> Result<i64> {
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM pending_bars").fetch_one(&self.pool).await?)
    }

    pub async fn retired_count(&self) -> Result<i64> {
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM retired_pending_bars").fetch_one(&self.pool).await?)
    }

    pub async fn rejected_count(&self) -> Result<i64> {
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM rejected_pending_bars").fetch_one(&self.pool).await?)
    }

    /// Takes a row that can never be delivered out of the queue, in one
    /// transaction: nothing is discarded, and the rows behind it are free.
    async fn reject(&self, id: i64, reason: &str) -> Result<()> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO rejected_pending_bars (id, payload, reason, rejected_at_ms) \
             SELECT id, payload, ?, ? FROM pending_bars WHERE id = ?",
        )
        .bind(reason)
        .bind(chrono::Utc::now().timestamp_millis())
        .bind(id)
        .execute(&mut *transaction)
        .await?;
        sqlx::query("DELETE FROM pending_bars WHERE id = ?").bind(id).execute(&mut *transaction).await?;
        transaction.commit().await?;
        eprintln!("outbox row {id} can never be delivered and was set aside in rejected_pending_bars: {reason}");
        Ok(())
    }

    async fn deliver_one<Writer, WriteFuture>(&self, writer: Writer) -> Result<bool>
    where
        Writer: FnOnce(PendingBar) -> WriteFuture,
        WriteFuture: Future<Output = Result<()>>,
    {
        let row: Option<(i64, String)> = sqlx::query_as("SELECT id, payload FROM pending_bars ORDER BY id LIMIT 1")
            .fetch_optional(&self.pool)
            .await?;
        let Some((id, payload)) = row else {
            return Ok(false);
        };
        // A failure that belongs to this row and would repeat on every retry
        // must not hold the queue: the head row would block every bar behind it,
        // and start-up, forever. Such a row is set aside with its reason.
        // Every other failure is returned and the row stays where it is.
        let pending = match serde_json::from_str(&payload) {
            Ok(pending) => pending,
            Err(error) => {
                self.reject(id, &format!("unreadable payload: {error}")).await?;
                return Ok(true);
            }
        };
        if let Err(error) = writer(pending).await {
            let Some(reason) = row_refused(&error) else {
                return Err(error);
            };
            self.reject(id, &reason).await?;
            return Ok(true);
        }
        #[cfg(test)]
        failpoint::hit(failpoint::Stage::AfterPgUpsert).await;
        sqlx::query("DELETE FROM pending_bars WHERE id = ?").bind(id).execute(&self.pool).await?;
        Ok(true)
    }

    pub async fn drain(&self, db: &PgPool) -> Result<()> {
        while self.deliver_one(|bar| persist_bar(db, bar)).await? {}
        Ok(())
    }

    /// Sole outbox drainer. Delivers and retries until `seal` turns true, which
    /// the caller sends only after every producer has finished enqueueing. Then
    /// drains the remainder in order and returns once the queue is empty, or
    /// returns the first delivery error with the undelivered rows retained.
    /// Deliveries are never cancelled here; the caller bounds the total time.
    pub async fn run_until_sealed(self: Arc<Self>, db: PgPool, mut seal: watch::Receiver<bool>) -> Result<()> {
        let mut retry_seconds = 1;
        loop {
            // Sampled before the query: an empty result only ends the drain if
            // no producer could have enqueued after it.
            let sealed = *seal.borrow();
            match self.deliver_one(|bar| persist_bar(&db, bar)).await {
                Ok(true) => retry_seconds = 1,
                Ok(false) if sealed => return Ok(()),
                Ok(false) => {
                    tokio::select! {
                        () = self.notify.notified() => {}
                        () = wait_sealed(&mut seal) => {}
                    }
                }
                Err(error) if sealed => return Err(error.context("final outbox drain failed; bars retained")),
                Err(error) => {
                    eprintln!("outbox delivery failed; retained for retry: {error}");
                    tokio::select! {
                        () = tokio::time::sleep(Duration::from_secs(retry_seconds)) => {}
                        () = wait_sealed(&mut seal) => {}
                    }
                    retry_seconds = (retry_seconds * 2).min(30);
                }
            }
        }
    }

    #[cfg(test)]
    pub async fn run(self: Arc<Self>, db: PgPool) {
        let (_seal, sealed) = watch::channel(false);
        let _ = self.run_until_sealed(db, sealed).await;
    }
}

/// Resolves once sealed. A sender dropped without sealing proves nothing about
/// the producers, so it never resolves and the drainer keeps running.
async fn wait_sealed(seal: &mut watch::Receiver<bool>) {
    let abandoned = seal.wait_for(|sealed| *sealed).await.is_err();
    if abandoned {
        std::future::pending::<()>().await;
    }
}

/// The database's answer when it is about this row and will be the same on
/// every retry: a data exception (SQLSTATE class 22) or an integrity constraint
/// violation (class 23). Everything else is retried: a lost connection, a
/// timeout, a shutdown, exhausted resources, and also a schema that is wrong
/// for every row alike (setting the whole queue aside would help nobody).
fn row_refused(error: &anyhow::Error) -> Option<String> {
    let database = error.downcast_ref::<sqlx::Error>()?.as_database_error()?;
    // PostgreSQL's SQLSTATE only: other drivers number their errors differently.
    let code = database.try_downcast_ref::<sqlx::postgres::PgDatabaseError>()?.code();
    (code.starts_with("22") || code.starts_with("23"))
        .then(|| format!("the database refuses this row ({code}): {}", database.message()))
}

async fn persist_bar(db: &PgPool, pending: PendingBar) -> Result<()> {
    let bar = pending.bar;
    sqlx::query(
        r#"
        INSERT INTO bars (
            exchange, market, symbol, tf, time,
            price_open, price_high, price_low, price_close,
            delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base,
            buy_volume_usdt, sell_volume_usdt, trades
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
        ON CONFLICT(exchange, market, symbol, tf, time) DO UPDATE SET
            price_open=excluded.price_open, price_high=excluded.price_high,
            price_low=excluded.price_low, price_close=excluded.price_close,
            delta_usdt=excluded.delta_usdt, cvd_usdt=excluded.cvd_usdt,
            buy_volume_base=excluded.buy_volume_base, sell_volume_base=excluded.sell_volume_base,
            buy_volume_usdt=excluded.buy_volume_usdt, sell_volume_usdt=excluded.sell_volume_usdt,
            trades=excluded.trades
    "#,
    )
    .bind(pending.exchange)
    .bind(pending.market)
    .bind(pending.symbol)
    .bind(pending.tf)
    .bind(bar.time)
    .bind(bar.price_open)
    .bind(bar.price_high)
    .bind(bar.price_low)
    .bind(bar.price_close)
    .bind(bar.delta_usdt)
    .bind(bar.cvd_usdt)
    .bind(bar.buy_volume_base)
    .bind(bar.sell_volume_base)
    .bind(bar.buy_volume_usdt)
    .bind(bar.sell_volume_usdt)
    .bind(bar.trades)
    .execute(db)
    .await?;
    Ok(())
}

/// Test-only crash points at the three persistence commit boundaries. When the
/// armed stage is reached for the `n`th time the caller parks forever (the test
/// then aborts every task and discards the AppState: an in-process crash).
#[cfg(test)]
pub(crate) mod failpoint {
    use std::sync::Mutex;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) enum Stage {
        BeforeOutboxCommit,
        AfterOutboxCommitBeforePublish,
        AfterPgUpsert,
    }
    static ARMED: Mutex<Option<(Stage, u64)>> = Mutex::new(None);
    pub(crate) static HIT: tokio::sync::Notify = tokio::sync::Notify::const_new();

    pub(crate) fn arm(stage: Stage, nth: u64) {
        *ARMED.lock().unwrap() = Some((stage, nth));
    }
    pub(crate) async fn hit(stage: Stage) {
        let fire = {
            let mut armed = ARMED.lock().unwrap();
            match armed.as_mut() {
                Some((s, n)) if *s == stage => {
                    *n -= 1;
                    let fire = *n == 0;
                    if fire {
                        *armed = None;
                    }
                    fire
                }
                _ => false,
            }
        };
        if fire {
            HIT.notify_one();
            std::future::pending::<()>().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn retired_outbox_is_preserved_without_delivery_or_blocking_active_rows() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("outbox.sqlite");
        let outbox = Outbox::open(&path).await.unwrap();
        let active =
            PendingBar::new(Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &crate::tests::bar(59, 12.0));
        let mut retired = serde_json::to_value(&active).unwrap();
        retired["exchange"] = "bybit".into();
        let payload = serde_json::to_string(&retired).unwrap();
        sqlx::query("INSERT INTO pending_bars(payload) VALUES (?)").bind(&payload).execute(&outbox.pool).await.unwrap();
        outbox.enqueue(&active).await.unwrap();
        outbox.pool.close().await;
        let reopened = Outbox::open(&path).await.unwrap();
        assert_eq!(reopened.pending_count().await.unwrap(), 1);
        let saved: String =
            sqlx::query_scalar("SELECT payload FROM retired_pending_bars").fetch_one(&reopened.pool).await.unwrap();
        assert_eq!(saved, payload);
        assert!(reopened
            .deliver_one(|pending| async move {
                assert_eq!(pending.exchange, "binance");
                assert_eq!(pending.bar.cvd_usdt, 12.0);
                Ok(())
            })
            .await
            .unwrap());
        reopened.pool.close().await;
        let again = Outbox::open(&path).await.unwrap();
        assert_eq!(again.pending_count().await.unwrap(), 0);
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM retired_pending_bars").fetch_one(&again.pool).await.unwrap();
        assert_eq!(count, 1);
        again.enqueue_with_limit(&[active], 1).await.unwrap();
        assert!(again.deliver_one(|_| async { Ok(()) }).await.unwrap());
        let mut state = crate::tests::state().await;
        state.outbox = Arc::new(again);
        state.ready.store(true, std::sync::atomic::Ordering::Release);
        for shard in state.shards.values() {
            *shard.stream_error.write().await = None;
            shard.recovery.write().await.state = "live".into();
            shard.engine.lock().await.last_trade_ms = Some(chrono::Utc::now().timestamp_millis());
        }
        use axum::response::IntoResponse;
        let response = crate::health(axum::extract::State(Arc::new(state))).await.into_response();
        let bytes = axum::body::to_bytes(response.into_body(), 100_000).await.unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["healthy"], true);
        assert_eq!(value["retired_pending_bars"], 1);
    }

    #[tokio::test]
    async fn multi_timeframe_batch_is_atomic_and_invalid_numbers_never_poison_queue() {
        let outbox = Outbox::memory().await;
        let bars: Vec<_> = [Tf::M1, Tf::M5]
            .into_iter()
            .map(|tf| PendingBar::new(Exchange::Binance, Market::Spot, Symbol::Btc, tf, &crate::tests::bar(299, 42.0)))
            .collect();
        assert!(outbox.enqueue_with_limit(&bars, 1).await.is_err());
        assert_eq!(outbox.pending_count().await.unwrap(), 0);
        outbox.enqueue_with_limit(&bars, 2).await.unwrap();
        assert_eq!(outbox.pending_count().await.unwrap(), 2);
        let mut invalid = crate::tests::bar(359, 43.0);
        invalid.delta_usdt = f64::INFINITY;
        assert!(outbox
            .enqueue(&PendingBar::new(Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &invalid))
            .await
            .is_err());
        assert_eq!(outbox.pending_count().await.unwrap(), 2);
    }

    #[tokio::test]
    async fn failed_delivery_survives_reopen_and_is_acknowledged_only_on_success() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("outbox.sqlite");
        let outbox = Outbox::open(&path).await.unwrap();
        let bar = PendingBar::new(Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &crate::tests::bar(59, 42.0));
        outbox.enqueue(&bar).await.unwrap();
        assert!(outbox.deliver_one(|_| async { anyhow::bail!("database unavailable") }).await.is_err());
        outbox.pool.close().await;
        let reopened = Outbox::open(&path).await.unwrap();
        assert!(reopened
            .deliver_one(|pending| async move {
                assert_eq!(pending.bar.time, 59);
                assert_eq!(pending.bar.cvd_usdt, 42.0);
                Ok(())
            })
            .await
            .unwrap());
        assert!(!reopened.deliver_one(|_| async { panic!("already acknowledged") }).await.unwrap());
    }

    #[tokio::test]
    async fn unreadable_rows_are_set_aside_verbatim_and_free_the_queue_across_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("outbox.sqlite");
        let outbox = Outbox::open(&path).await.unwrap();
        let good = PendingBar::new(Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &crate::tests::bar(59, 42.0));
        // Not JSON at all, and JSON of another shape (a payload this version
        // cannot read: a field it needs is missing).
        let mut older = serde_json::to_value(&good).unwrap();
        older["bar"].as_object_mut().unwrap().remove("buy_volume_base");
        let unreadable = ["not json".to_string(), serde_json::to_string(&older).unwrap()];
        for payload in &unreadable {
            sqlx::query("INSERT INTO pending_bars(payload) VALUES (?)")
                .bind(payload)
                .execute(&outbox.pool)
                .await
                .unwrap();
        }
        outbox.enqueue(&good).await.unwrap();
        // Each unreadable row is progress (it left the queue) without a write.
        for _ in &unreadable {
            assert!(outbox.deliver_one(|_| async { panic!("an unreadable row reaches no writer") }).await.unwrap());
        }
        assert_eq!((outbox.pending_count().await.unwrap(), outbox.rejected_count().await.unwrap()), (1, 2));
        outbox.pool.close().await;
        // Nothing comes back into the queue on reopen, and nothing is lost.
        let reopened = Outbox::open(&path).await.unwrap();
        let kept: Vec<(String, String, i64)> =
            sqlx::query_as("SELECT payload, reason, rejected_at_ms FROM rejected_pending_bars ORDER BY id")
                .fetch_all(&reopened.pool)
                .await
                .unwrap();
        assert_eq!(kept.iter().map(|row| row.0.clone()).collect::<Vec<_>>(), unreadable, "payloads kept verbatim");
        assert!(kept.iter().all(|row| row.1.starts_with("unreadable payload: ") && row.2 > 0), "{kept:?}");
        assert!(kept[1].1.contains("buy_volume_base"), "the reason names what could not be read: {}", kept[1].1);
        assert!(reopened
            .deliver_one(|pending| async move {
                assert_eq!(pending.bar.cvd_usdt, 42.0);
                Ok(())
            })
            .await
            .unwrap());
        assert_eq!((reopened.pending_count().await.unwrap(), reopened.rejected_count().await.unwrap()), (0, 2));
    }

    #[tokio::test]
    async fn a_failure_that_is_not_about_the_row_sets_nothing_aside() {
        let outbox = Outbox::memory().await;
        let bar = PendingBar::new(Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &crate::tests::bar(59, 42.0));
        outbox.enqueue(&bar).await.unwrap();
        // Database unreachable, a timeout, an error of another driver that
        // happens to carry a code: none of them says anything about this row.
        let other_driver = sqlx::query("INSERT INTO pending_bars (id, payload) VALUES (1, NULL)")
            .execute(&outbox.pool)
            .await
            .expect_err("a constraint of the outbox's own SQLite file");
        assert!(other_driver.as_database_error().is_some());
        let mut failures = vec![anyhow::anyhow!("database unavailable"), anyhow::Error::from(other_driver)];
        failures.push(anyhow::Error::from(sqlx::Error::PoolTimedOut));
        for failure in failures {
            let shown = format!("{failure:#}");
            let error = outbox.deliver_one(|_| async move { Err(failure) }).await.expect_err("returned to the caller");
            assert_eq!(format!("{error:#}"), shown);
            assert_eq!((outbox.pending_count().await.unwrap(), outbox.rejected_count().await.unwrap()), (1, 0));
        }
    }

    #[tokio::test]
    async fn enqueue_tells_a_bar_that_can_never_enter_from_an_outbox_that_cannot_take_it_now() {
        let outbox = Outbox::memory().await;
        let good = PendingBar::new(Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &crate::tests::bar(59, 1.0));
        let mut invalid = crate::tests::bar(119, 2.0);
        invalid.price_close = f64::NAN;
        let invalid = PendingBar::new(Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &invalid);
        let mut retired = serde_json::to_value(&good).unwrap();
        (retired["exchange"], retired["market"]) = ("coinbase".into(), "usdm".into());
        let retired: PendingBar = serde_json::from_value(retired).unwrap();
        assert_eq!(good.refusal(), None);
        for (bar, reason) in [
            (&invalid, "invalid bar cannot enter durable outbox"),
            (&retired, "retired Coinbase INTX bars cannot enter the active outbox"),
        ] {
            assert_eq!(bar.refusal(), Some(reason));
            assert!(matches!(outbox.enqueue(bar).await, Err(EnqueueError::Refused(r)) if r == reason));
        }
        // Full is about the outbox, not about the bar: the same bar fits later.
        outbox.enqueue_with_limit(std::slice::from_ref(&good), 1).await.unwrap();
        let full = outbox.enqueue_with_limit(std::slice::from_ref(&good), 1).await.expect_err("no room");
        assert!(matches!(&full, EnqueueError::Unavailable(_)), "{full}");
        assert_eq!(full.to_string(), "outbox full; ingestion is waiting for persistence");
        assert_eq!(outbox.pending_count().await.unwrap(), 1);
        outbox.enqueue_with_limit(std::slice::from_ref(&good), 2).await.unwrap();
    }

    #[tokio::test]
    async fn queue_keeps_order_and_does_not_drop_newer_revisions() {
        let outbox = Outbox::memory().await;
        for cvd in [10.0, 20.0] {
            outbox
                .enqueue(&PendingBar::new(
                    Exchange::Binance,
                    Market::Spot,
                    Symbol::Btc,
                    Tf::M1,
                    &crate::tests::bar(59, cvd),
                ))
                .await
                .unwrap();
        }
        for expected in [10.0, 20.0] {
            assert!(outbox
                .deliver_one(|pending| async move {
                    assert_eq!(pending.bar.cvd_usdt, expected);
                    Ok(())
                })
                .await
                .unwrap());
        }
    }
}
