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

/// A queued row whose bytes this server cannot read as a bar: not UTF-8, not
/// JSON, or JSON of another shape. That is a property of the row alone and
/// will be the same on every attempt.
#[derive(Debug)]
pub struct Unreadable {
    pub id: i64,
    pub reason: String,
}

impl std::fmt::Display for Unreadable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "outbox row {} cannot be read: {}", self.id, self.reason)
    }
}

impl std::error::Error for Unreadable {}

/// What start-up set aside ([`Outbox::set_aside_unreadable_tail`]).
#[derive(Debug, PartialEq, Eq)]
pub struct SetAside {
    /// The first row that could not be read, and why.
    pub unreadable_id: i64,
    pub reason: String,
    /// First row set aside (the unreadable one, or the start of its batch).
    pub from_id: i64,
    pub rows: u64,
}

fn read_payload(bytes: &[u8]) -> std::result::Result<PendingBar, String> {
    let bar: PendingBar = serde_json::from_slice(bytes).map_err(|error| format!("unreadable payload: {error}"))?;
    // JSON can carry a NUL in a string; the database's text cannot. That is
    // known from the row alone, before any write is tried.
    if [&bar.exchange, &bar.market, &bar.symbol, &bar.tf].iter().any(|text| text.contains('\0')) {
        return Err("unreadable payload: a NUL character in a text field".into());
    }
    Ok(bar)
}

/// The millisecond a bar's bucket starts, from its closing second and
/// timeframe. `None` unless the timeframe is known and `time` really is the
/// last second of one of its buckets: a boundary taken from a row decides
/// which trades are fetched again, so nearly right is not right.
fn bucket_start_ms(tf: &str, time: i64) -> Option<i64> {
    let seconds = match tf {
        "1m" => 60,
        "5m" => 300,
        "15m" => 900,
        "30m" => 1800,
        "1h" => 3600,
        _ => return None,
    };
    let end = time.checked_add(1).filter(|end| time > 0 && end % seconds == 0)?;
    end.checked_sub(seconds)?.checked_mul(1000)
}

/// The instrument a row names, if it names one this server has: all three
/// spelled exactly as stored, and registered together.
fn known_source(exchange: &str, market: &str, symbol: &str) -> Option<(Exchange, Market, Symbol)> {
    crate::types::INSTRUMENTS
        .iter()
        .find(|source| {
            (source.exchange.as_str(), source.market.as_str(), source.symbol.as_str()) == (exchange, market, symbol)
        })
        .map(|source| (source.exchange, source.market, source.symbol))
}

/// What the rows start-up set aside say about where sources must resume
/// ([`Outbox::set_aside_summary`]).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SetAsideSummary {
    /// Per source: the earliest millisecond any of its set-aside bars covers.
    pub earliest_ms: std::collections::HashMap<(Exchange, Market, Symbol), i64>,
    /// Rows that cannot be attributed with certainty: they may hold a bar of
    /// any source, from any time.
    pub unidentified: Vec<i64>,
}

/// Position of a timeframe within one batch of closed bars (they are queued
/// in this order); anything else sorts last.
fn tf_rank(tf: &str) -> usize {
    ["1m", "5m", "15m", "30m", "1h"].iter().position(|known| *known == tf).unwrap_or(5)
}

pub struct Outbox {
    pub(crate) pool: SqlitePool,
    notify: Notify,
    /// Closed bars left out of the outbox since start ([`Outbox::note_refused`]).
    refused: AtomicU64,
    /// Rows the queue may hold (`MAX_PENDING_BARS`; tests lower it).
    limit: AtomicI64,
    /// Why the drainer is not delivering, while it is not: the head row cannot
    /// be read. Cleared by the next delivery.
    blocked: std::sync::Mutex<Option<String>>,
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
        // Rows start-up took out of the queue (`set_aside_unreadable_tail`):
        // their bytes exactly as stored, with the reason.
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS set_aside_pending_bars (id INTEGER PRIMARY KEY, payload BLOB NOT NULL, \
             reason TEXT NOT NULL, set_aside_at_ms INTEGER NOT NULL)",
        )
        .execute(&pool)
        .await?;
        let mut transaction = pool.begin().await?;
        sqlx::query("INSERT INTO retired_pending_bars (id, payload) SELECT id, payload FROM pending_bars WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.exchange') END = 'bybit' OR (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.exchange') END = 'coinbase' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.market') END = 'usdm')")
            .execute(&mut *transaction).await?;
        sqlx::query("DELETE FROM pending_bars WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.exchange') END = 'bybit' OR (CASE WHEN json_valid(payload) THEN json_extract(payload, '$.exchange') END = 'coinbase' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.market') END = 'usdm')")
            .execute(&mut *transaction).await?;
        transaction.commit().await?;
        Ok(Self {
            pool,
            notify: Notify::new(),
            refused: AtomicU64::new(0),
            limit: AtomicI64::new(MAX_PENDING_BARS),
            blocked: std::sync::Mutex::new(None),
        })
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

    pub async fn set_aside_count(&self) -> Result<i64> {
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM set_aside_pending_bars").fetch_one(&self.pool).await?)
    }

    /// Why delivery is stopped, if it is (see `run_until_sealed`).
    pub fn delivery_blocked(&self) -> Option<String> {
        self.blocked.lock().unwrap().clone()
    }

    /// Start-up only, before the drain: if a row left by the previous run
    /// cannot be read, take it and every row from there on out of the queue.
    ///
    /// Why the whole tail and not the one row: the database must hold, for each
    /// source, an unbroken run of that source's bars up to its newest one.
    /// Start-up seeds each source from its newest stored minute and asks the
    /// exchange only for what came after, so a missing minute in the middle
    /// would go unnoticed and the longer bars rebuilt from the minutes would be
    /// wrong, yet valid to every reader. Delivering nothing from the first
    /// unreadable row on keeps every source's stored bars an unbroken prefix,
    /// and recovery then fetches the rest from the exchange like any bar that
    /// never reached the database. A row that cannot be read may belong to any
    /// source, so the cut is for all of them.
    ///
    /// The bars of one close are queued together, minute first. The cut starts
    /// at the first row of the batch the unreadable row may belong to, so no
    /// minute is stored without the longer bars that closed with it.
    ///
    /// Nothing is discarded: the rows are kept byte for byte in
    /// `set_aside_pending_bars`.
    pub async fn set_aside_unreadable_tail(&self) -> Result<Option<SetAside>> {
        let rows: Vec<(i64, Vec<u8>)> =
            sqlx::query_as("SELECT id, CAST(payload AS BLOB) FROM pending_bars ORDER BY id")
                .fetch_all(&self.pool)
                .await?;
        // The up to four rows before the current one: (id, source, rank).
        let mut before: std::collections::VecDeque<(i64, String, usize)> = std::collections::VecDeque::new();
        let mut found = None;
        for (id, bytes) in &rows {
            match read_payload(bytes) {
                Ok(bar) => {
                    if before.len() == 4 {
                        before.pop_front();
                    }
                    before.push_back((
                        *id,
                        format!("{}/{}/{}", bar.exchange, bar.market, bar.symbol),
                        tf_rank(&bar.tf),
                    ));
                }
                Err(reason) => {
                    found = Some((*id, bytes, reason));
                    break;
                }
            }
        }
        let Some((unreadable_id, bytes, reason)) = found else {
            return Ok(None);
        };
        // What can still be told about the unreadable row, to bound its batch.
        let hint: Option<serde_json::Value> = serde_json::from_slice(bytes).ok();
        let text = |key: &str| hint.as_ref().and_then(|value| value.get(key)).and_then(|value| value.as_str());
        let mut source = match (text("exchange"), text("market"), text("symbol")) {
            (Some(exchange), Some(market), Some(symbol)) => Some(format!("{exchange}/{market}/{symbol}")),
            _ => None,
        };
        let mut rank = text("tf").map_or(5, tf_rank);
        let mut from_id = unreadable_id;
        for (id, row_source, row_rank) in before.iter().rev() {
            if *row_rank >= rank || source.as_ref().is_some_and(|known| known != row_source) {
                break;
            }
            (from_id, rank, source) = (*id, *row_rank, Some(row_source.clone()));
        }
        let now = chrono::Utc::now().timestamp_millis();
        let withheld = format!("withheld: at or behind unreadable row {unreadable_id}; not delivered past a gap");
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO set_aside_pending_bars (id, payload, reason, set_aside_at_ms) \
             SELECT id, CAST(payload AS BLOB), CASE WHEN id = ? THEN ? ELSE ? END, ? FROM pending_bars WHERE id >= ?",
        )
        .bind(unreadable_id)
        .bind(&reason)
        .bind(&withheld)
        .bind(now)
        .bind(from_id)
        .execute(&mut *transaction)
        .await?;
        let moved =
            sqlx::query("DELETE FROM pending_bars WHERE id >= ?").bind(from_id).execute(&mut *transaction).await?;
        transaction.commit().await?;
        let report = SetAside { unreadable_id, reason, from_id, rows: moved.rows_affected() };
        eprintln!(
            "outbox row {} cannot be read ({}); it and the rows from {} on ({} in all) were set aside in \
             set_aside_pending_bars; each source resumes from its last stored bar",
            report.unreadable_id, report.reason, report.from_id, report.rows
        );
        Ok(Some(report))
    }

    /// Where the set-aside rows say each source's bars begin. A row counts only
    /// if its JSON names a registered instrument exactly, a known timeframe and
    /// a time that is the last second of one of that timeframe's buckets;
    /// anything less is unidentified, whether or not the row is otherwise
    /// readable. (A damaged row can keep plausible metadata: "BTX" for "BTC",
    /// or a time one second off.)
    pub async fn set_aside_summary(&self) -> Result<SetAsideSummary> {
        let rows: Vec<(i64, Vec<u8>)> =
            sqlx::query_as("SELECT id, payload FROM set_aside_pending_bars ORDER BY id").fetch_all(&self.pool).await?;
        let mut summary = SetAsideSummary::default();
        for (id, bytes) in rows {
            let value: Option<serde_json::Value> = serde_json::from_slice(&bytes).ok();
            let text = |key: &str| value.as_ref()?.get(key)?.as_str();
            let time = value.as_ref().and_then(|value| value.get("bar")?.get("time")?.as_i64());
            let start = text("tf").zip(time).and_then(|(tf, time)| bucket_start_ms(tf, time));
            let source = match (text("exchange"), text("market"), text("symbol")) {
                (Some(exchange), Some(market), Some(symbol)) => known_source(exchange, market, symbol),
                _ => None,
            };
            match source.zip(start) {
                Some((source, start)) => {
                    let earliest = summary.earliest_ms.entry(source).or_insert(start);
                    *earliest = start.min(*earliest);
                }
                None => summary.unidentified.push(id),
            }
        }
        Ok(summary)
    }

    /// Start-up: set aside what cannot be delivered, then deliver the rest in
    /// order. Returns a delivery error with the undelivered rows retained.
    pub async fn recover_leftover(&self, db: &PgPool) -> Result<Option<SetAside>> {
        let set_aside = self.set_aside_unreadable_tail().await?;
        self.drain(db).await?;
        Ok(set_aside)
    }

    pub(crate) async fn deliver_one<Writer, WriteFuture>(&self, writer: Writer) -> Result<bool>
    where
        Writer: FnOnce(PendingBar) -> WriteFuture,
        WriteFuture: Future<Output = Result<()>>,
    {
        // The bytes as stored: a TEXT value that is not UTF-8 must fail as this
        // row's content, not as a failure of the read.
        let rows: Vec<(i64, Vec<u8>)> =
            sqlx::query_as("SELECT id, CAST(payload AS BLOB) FROM pending_bars ORDER BY id LIMIT 5")
                .fetch_all(&self.pool)
                .await?;
        let Some(&(id, _)) = rows.first() else {
            return Ok(false);
        };
        // Rows are delivered strictly in order and nothing is skipped: the
        // database holds an unbroken prefix of every source (see
        // `set_aside_unreadable_tail`). An unreadable row therefore stops
        // delivery, as its own kind of error; any failure of the write keeps
        // the row too, whatever the database says about it.
        //
        // Delivery stops four rows early: the bars of one close are queued
        // together (five rows at most), and the minute of a batch must not be
        // stored when a longer bar that closed with it cannot be.
        let mut head = None;
        for (row, bytes) in &rows {
            match read_payload(bytes) {
                Ok(pending) => {
                    head.get_or_insert(pending);
                }
                Err(reason) => return Err(Unreadable { id: *row, reason }.into()),
            }
        }
        let pending = head.expect("at least the head row was read");
        writer(pending).await?;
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
                Ok(true) => {
                    retry_seconds = 1;
                    *self.blocked.lock().unwrap() = None;
                }
                Ok(false) if sealed => return Ok(()),
                Ok(false) => {
                    tokio::select! {
                        () = self.notify.notified() => {}
                        () = wait_sealed(&mut seal) => {}
                    }
                }
                Err(error) if sealed => return Err(error.context("final outbox drain failed; bars retained")),
                Err(error) => {
                    // An unreadable row will not become readable: delivery is
                    // stopped, said once and reported in `/health`. Bars keep
                    // being queued; the next start-up sets the row aside and
                    // recovers. The head is still looked at again, slowly, in
                    // case the row is removed by hand.
                    match error.downcast_ref::<Unreadable>() {
                        Some(unreadable) => {
                            let reason = unreadable.to_string();
                            let mut blocked = self.blocked.lock().unwrap();
                            if blocked.as_deref() != Some(reason.as_str()) {
                                eprintln!(
                                    "outbox delivery stopped: {reason}. Bars stay queued; restart to set the row \
                                     aside and recover from the exchange"
                                );
                                *blocked = Some(reason);
                            }
                        }
                        None => {
                            *self.blocked.lock().unwrap() = None;
                            eprintln!("outbox delivery failed; retained for retry: {error}");
                        }
                    }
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

pub(crate) async fn persist_bar(db: &PgPool, pending: PendingBar) -> Result<()> {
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

    fn pending(market: Market, tf: Tf, time: i64) -> PendingBar {
        PendingBar::new(Exchange::Binance, market, Symbol::Btc, tf, &crate::tests::bar(time, 42.0))
    }

    /// A stored payload this server cannot read: not UTF-8 (kept as TEXT, the
    /// way a damaged file presents it), or JSON without a field it needs.
    async fn insert_unreadable(outbox: &Outbox, payload: &[u8]) -> i64 {
        sqlx::query("INSERT INTO pending_bars(payload) VALUES (CAST(? AS TEXT))")
            .bind(payload)
            .execute(&outbox.pool)
            .await
            .unwrap()
            .last_insert_rowid()
    }

    fn without_field(bar: &PendingBar, field: &str) -> Vec<u8> {
        let mut value = serde_json::to_value(bar).unwrap();
        value["bar"].as_object_mut().unwrap().remove(field);
        serde_json::to_vec(&value).unwrap()
    }

    async fn pending_ids(outbox: &Outbox) -> Vec<i64> {
        sqlx::query_scalar("SELECT id FROM pending_bars ORDER BY id").fetch_all(&outbox.pool).await.unwrap()
    }

    async fn set_aside(outbox: &Outbox) -> Vec<(i64, Vec<u8>, String)> {
        sqlx::query_as("SELECT id, payload, reason FROM set_aside_pending_bars ORDER BY id")
            .fetch_all(&outbox.pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn start_up_sets_aside_an_unreadable_row_its_batch_and_everything_behind_it() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("outbox.sqlite");
        let outbox = Outbox::open(&path).await.unwrap();
        const NOT_UTF8: &[u8] = &[b'{', 0xff, 0xfe, b'}'];
        // Queue order as the producers write it, one batch per close:
        outbox.enqueue_batch(&[pending(Market::Spot, Tf::M1, 59)]).await.unwrap(); // 1
        outbox.enqueue_batch(&[pending(Market::Usdm, Tf::M1, 299), pending(Market::Usdm, Tf::M5, 299)]).await.unwrap(); // 2 3
        outbox.enqueue_batch(&[pending(Market::Spot, Tf::M1, 299)]).await.unwrap(); // 4: the minute of a batch...
        assert_eq!(insert_unreadable(&outbox, NOT_UTF8).await, 5); // ...whose next row is lost
        outbox.enqueue_batch(&[pending(Market::Spot, Tf::M15, 299)]).await.unwrap(); // 6
        outbox.enqueue_batch(&[pending(Market::Usdm, Tf::M1, 359)]).await.unwrap(); // 7: another source, behind it
        outbox.pool.close().await;

        let reopened = Outbox::open(&path).await.unwrap();
        let report = reopened.set_aside_unreadable_tail().await.unwrap().expect("an unreadable row");
        // Row 5 names no source, so it may be the 5m of the batch row 4 began:
        // the cut starts at row 4. Row 3 closed another source's batch and stays.
        assert_eq!((report.unreadable_id, report.from_id, report.rows), (5, 4, 4));
        assert!(report.reason.starts_with("unreadable payload: "), "{}", report.reason);
        assert_eq!(pending_ids(&reopened).await, [1, 2, 3], "an unbroken prefix of every source stays queued");
        let kept = set_aside(&reopened).await;
        assert_eq!(kept.iter().map(|row| row.0).collect::<Vec<_>>(), [4, 5, 6, 7]);
        assert_eq!(kept[1].1, NOT_UTF8, "the bytes exactly as stored");
        assert_eq!(kept[1].2, report.reason);
        for row in [&kept[0], &kept[2], &kept[3]] {
            assert!(read_payload(&row.1).is_ok(), "readable rows are kept as they were");
            assert!(row.2.starts_with("withheld: at or behind unreadable row 5"), "{}", row.2);
        }
        // Nothing unreadable is left: a second pass and the drain find a clean queue.
        assert_eq!(reopened.set_aside_unreadable_tail().await.unwrap(), None);
        let mut delivered = Vec::new();
        while reopened
            .deliver_one(|bar| {
                delivered.push((bar.market.clone(), bar.tf.clone(), bar.bar.time));
                async { Ok(()) }
            })
            .await
            .unwrap()
        {}
        assert_eq!(delivered.len(), 3);
        assert_eq!((reopened.pending_count().await.unwrap(), reopened.set_aside_count().await.unwrap()), (0, 4));
    }

    #[tokio::test]
    async fn the_cut_starts_at_the_unreadable_row_when_it_begins_a_batch_or_names_another_source() {
        // A minute begins a batch: the rows before it are complete batches.
        let outbox = Outbox::memory().await;
        outbox.enqueue_batch(&[pending(Market::Spot, Tf::M1, 59)]).await.unwrap();
        let minute = without_field(&pending(Market::Spot, Tf::M1, 119), "buy_volume_base");
        assert_eq!(insert_unreadable(&outbox, &minute).await, 2);
        let report = outbox.set_aside_unreadable_tail().await.unwrap().unwrap();
        assert_eq!((report.unreadable_id, report.from_id, report.rows), (2, 2, 1));
        assert!(
            report.reason.contains("buy_volume_base"),
            "the reason names what could not be read: {}",
            report.reason
        );
        assert_eq!(pending_ids(&outbox).await, [1]);

        // A longer bar of a source other than the row before it: not that row's batch.
        let outbox = Outbox::memory().await;
        outbox.enqueue_batch(&[pending(Market::Spot, Tf::M1, 299)]).await.unwrap();
        let other = without_field(&pending(Market::Usdm, Tf::M5, 299), "trades");
        insert_unreadable(&outbox, &other).await;
        let report = outbox.set_aside_unreadable_tail().await.unwrap().unwrap();
        assert_eq!((report.unreadable_id, report.from_id, report.rows), (2, 2, 1));

        // The same longer bar behind its own source's minute and 5m: their batch.
        let outbox = Outbox::memory().await;
        outbox.enqueue_batch(&[pending(Market::Usdm, Tf::M1, 239)]).await.unwrap();
        outbox.enqueue_batch(&[pending(Market::Usdm, Tf::M1, 299), pending(Market::Usdm, Tf::M5, 299)]).await.unwrap();
        let fifteen = without_field(&pending(Market::Usdm, Tf::M15, 299), "trades");
        insert_unreadable(&outbox, &fifteen).await;
        let report = outbox.set_aside_unreadable_tail().await.unwrap().unwrap();
        assert_eq!((report.unreadable_id, report.from_id, report.rows), (4, 2, 3), "back to the minute, not past it");
        assert_eq!(pending_ids(&outbox).await, [1]);
    }

    #[tokio::test]
    async fn text_the_database_cannot_hold_is_unreadable_before_any_write() {
        // Valid JSON, and it deserializes: but a NUL cannot be stored as text.
        for field in ["symbol", "tf"] {
            let outbox = Outbox::memory().await;
            outbox.enqueue(&pending(Market::Spot, Tf::M1, 59)).await.unwrap();
            let mut middle = serde_json::to_value(pending(Market::Usdm, Tf::M1, 59)).unwrap();
            middle[field] = format!("{}\u{0}", middle[field].as_str().unwrap()).into();
            let payload = middle.to_string();
            assert!(payload.contains("\\u0000") && serde_json::from_str::<PendingBar>(&payload).is_ok());
            insert_unreadable(&outbox, payload.as_bytes()).await;
            outbox.enqueue(&pending(Market::Spot, Tf::M1, 119)).await.unwrap();
            // Live: delivery stops for it without offering it to the database.
            let error = outbox.deliver_one(|_| async { panic!("not offered") }).await.unwrap_err();
            let unreadable = error.downcast_ref::<Unreadable>().unwrap();
            assert_eq!(
                (unreadable.id, unreadable.reason.as_str()),
                (2, "unreadable payload: a NUL character in a text field")
            );
            // Start-up: set aside with what is behind it; the row before it is delivered.
            let report = outbox.set_aside_unreadable_tail().await.unwrap().unwrap();
            assert_eq!((report.unreadable_id, report.from_id, report.rows), (2, 2, 2), "{field}");
            assert_eq!(pending_ids(&outbox).await, [1]);
        }
    }

    #[tokio::test]
    async fn set_aside_rows_say_where_a_source_begins_only_when_they_can_be_attributed() {
        let outbox = Outbox::memory().await;
        assert_eq!(outbox.set_aside_summary().await.unwrap(), SetAsideSummary::default());
        // Damaged, but its JSON still names a registered source, a timeframe
        // and the last second of one of that timeframe's buckets.
        insert_unreadable(&outbox, &without_field(&pending(Market::Spot, Tf::M5, 599), "trades")).await;
        outbox.enqueue(&pending(Market::Usdm, Tf::M1, 359)).await.unwrap();
        outbox.enqueue(&pending(Market::Usdm, Tf::M1, 419)).await.unwrap();
        outbox.set_aside_unreadable_tail().await.unwrap().unwrap();
        let key = |market| (Exchange::Binance, market, Symbol::Btc);
        let summary = outbox.set_aside_summary().await.unwrap();
        // The 5m bar closing at 599 covers 300..=599; the minutes begin at 300 and 360.
        let want: std::collections::HashMap<_, _> =
            [(key(Market::Spot), 300_000), (key(Market::Usdm), 300_000)].into_iter().collect();
        assert_eq!(summary.earliest_ms, want);
        assert_eq!(summary.unidentified, Vec::<i64>::new());

        // Anything less than exact is unidentified. Each of these keeps enough
        // of a good row to look attributable, and would name an EARLIER start
        // for spot BTC than the 300 above if it were believed.
        assert!(known_source("coinbase", "usdm", "BTC").is_none() && known_source("coinbase", "spot", "BTC").is_some());
        let altered = |edit: &dyn Fn(&mut serde_json::Value)| {
            let mut value = serde_json::to_value(pending(Market::Spot, Tf::M1, 59)).unwrap();
            edit(&mut value);
            value.to_string().into_bytes()
        };
        let last_minute_end = i64::MAX - i64::MAX % 60 - 1;
        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("not text", b"\xff\xfe".to_vec()),
            ("no symbol", altered(&|v| drop(v.as_object_mut().unwrap().remove("symbol")))),
            ("no time", altered(&|v| drop(v["bar"].as_object_mut().unwrap().remove("time")))),
            ("a symbol nobody has", altered(&|v| v["symbol"] = "BTX".into())),
            ("a symbol in another case", altered(&|v| v["symbol"] = "btc".into())),
            ("an unknown market", altered(&|v| v["market"] = "spotx".into())),
            (
                "names that are not registered together",
                altered(&|v| {
                    v["exchange"] = "coinbase".into();
                    v["market"] = "usdm".into();
                }),
            ),
            ("an unknown timeframe", altered(&|v| v["tf"] = "7m".into())),
            ("a time one second past a bucket end", altered(&|v| v["bar"]["time"] = 60.into())),
            ("a time one second short of it", altered(&|v| v["bar"]["time"] = 58.into())),
            ("a time that is not positive", altered(&|v| v["bar"]["time"] = (-1).into())),
            ("a bucket end whose milliseconds overflow", altered(&|v| v["bar"]["time"] = last_minute_end.into())),
        ];
        for (index, (what, payload)) in cases.iter().enumerate() {
            sqlx::query("INSERT INTO set_aside_pending_bars (payload, reason, set_aside_at_ms) VALUES (?, 'test', 1)")
                .bind(payload)
                .execute(&outbox.pool)
                .await
                .unwrap();
            let summary = outbox.set_aside_summary().await.unwrap();
            assert_eq!(summary.unidentified.len(), index + 1, "{what} is unidentified");
            assert_eq!(summary.earliest_ms, want, "{what} moves no boundary");
        }
        // The same row untouched is attributed, and does move spot BTC's start.
        sqlx::query("INSERT INTO set_aside_pending_bars (payload, reason, set_aside_at_ms) VALUES (?, 'test', 1)")
            .bind(altered(&|_| {}))
            .execute(&outbox.pool)
            .await
            .unwrap();
        let summary = outbox.set_aside_summary().await.unwrap();
        assert_eq!((summary.earliest_ms[&key(Market::Spot)], summary.unidentified.len()), (0, cases.len()));
    }

    #[tokio::test]
    async fn the_drainer_never_skips_a_row_it_cannot_read() {
        let outbox = Outbox::memory().await;
        insert_unreadable(&outbox, &[0xff, 0xfe]).await;
        outbox.enqueue(&pending(Market::Spot, Tf::M1, 59)).await.unwrap();
        // Not UTF-8 is this row's content, reported as such: not a failed read.
        let error = outbox.deliver_one(|_| async { panic!("an unreadable row reaches no writer") }).await.unwrap_err();
        let unreadable = error.downcast_ref::<Unreadable>().expect("its own kind of error");
        assert_eq!(unreadable.id, 1);
        assert!(unreadable.reason.starts_with("unreadable payload: "), "{}", unreadable.reason);
        assert_eq!((outbox.pending_count().await.unwrap(), outbox.set_aside_count().await.unwrap()), (2, 0));

        // Neither is a readable row delivered when a row of its batch may be the
        // unreadable one: a minute is not stored without the longer bars that
        // closed with it.
        let ahead = Outbox::memory().await;
        ahead.enqueue(&pending(Market::Spot, Tf::M1, 299)).await.unwrap();
        insert_unreadable(&ahead, &without_field(&pending(Market::Spot, Tf::M5, 299), "trades")).await;
        let error = ahead.deliver_one(|_| async { panic!("nothing is written") }).await.unwrap_err();
        assert_eq!(error.downcast_ref::<Unreadable>().expect("stops for the row behind").id, 2);
        assert_eq!(ahead.pending_count().await.unwrap(), 2);

        // The running drainer stops there, says why, and keeps every bar queued.
        let outbox = Arc::new(outbox);
        let db = sqlx::postgres::PgPoolOptions::new().connect_lazy("postgres://localhost/never_reached").unwrap();
        let (seal, sealed) = watch::channel(false);
        let drainer = tokio::spawn(outbox.clone().run_until_sealed(db, sealed));
        for _ in 0..200 {
            if outbox.delivery_blocked().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let blocked = outbox.delivery_blocked().expect("delivery reported as stopped");
        assert!(blocked.starts_with("outbox row 1 cannot be read: unreadable payload: "), "{blocked}");
        seal.send(true).unwrap();
        let end = tokio::time::timeout(Duration::from_secs(10), drainer).await.unwrap().unwrap();
        assert!(format!("{:#}", end.unwrap_err()).contains("bars retained"), "the final drain reports it");
        assert_eq!((outbox.pending_count().await.unwrap(), outbox.set_aside_count().await.unwrap()), (2, 0));
    }

    #[tokio::test]
    async fn a_failed_write_keeps_the_row_whatever_the_database_says() {
        let outbox = Outbox::memory().await;
        outbox.enqueue(&pending(Market::Spot, Tf::M1, 59)).await.unwrap();
        // Unreachable, timed out, or an error that carries a code: none of them
        // proves that this row, and only this row, can never be written.
        let constraint = sqlx::query("INSERT INTO pending_bars (id, payload) VALUES (1, NULL)")
            .execute(&outbox.pool)
            .await
            .expect_err("a constraint error with a code");
        assert!(constraint.as_database_error().is_some());
        let failures = [anyhow::anyhow!("database unavailable"), constraint.into(), sqlx::Error::PoolTimedOut.into()];
        for failure in failures {
            let shown = format!("{failure:#}");
            let error = outbox.deliver_one(|_| async move { Err(failure) }).await.expect_err("returned to the caller");
            assert_eq!(format!("{error:#}"), shown);
            assert!(error.downcast_ref::<Unreadable>().is_none());
            assert_eq!((outbox.pending_count().await.unwrap(), outbox.set_aside_count().await.unwrap()), (1, 0));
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
