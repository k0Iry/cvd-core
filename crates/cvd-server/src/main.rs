#[cfg(test)]
mod aggregate_determinism_tests;
mod aggregator;
#[cfg(unix)]
mod backfill_cli;
mod binance;
mod coinbase;
mod coinbase_perp;
mod config;
mod edge;
#[cfg(test)]
mod edge_tests;
#[cfg(test)]
mod history_alloc_tests;
mod history_quality;
mod ingestion;
#[cfg(test)]
mod live_access_tests;
mod models;
mod orderbook;
#[cfg(test)]
mod orderbook_served_tests;
#[cfg(test)]
mod outbox_isolation_tests;
#[cfg(test)]
mod overlay_equivalence_tests;
#[cfg(test)]
mod overlay_validity_tests;
mod persistence;
mod quality;
mod recovery;
#[cfg(test)]
mod retirement_tests;
mod shutdown;
mod types;
#[cfg(test)]
mod usdc_tests;
#[cfg(test)]
mod validity_regression;
#[cfg(test)]
mod ws_limits_tests;

use anyhow::Result;
use axum::extract::ws::{Message, WebSocket};
use axum::{
    extract::{Query, State, WebSocketUpgrade},
    response::{IntoResponse, Json},
    routing::get,
    Router,
};
use chrono::{DateTime, Utc};
use futures::StreamExt;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use std::collections::{BTreeMap, HashMap};
use std::{
    collections::VecDeque,
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tokio::sync::{broadcast, watch, Mutex, RwLock};
use tokio::task::JoinSet;
use tokio::time::{sleep, Duration};
use tokio::try_join;
use tokio_tungstenite::connect_async;

use models::{Bar, WsAction, WsPayload};
use types::{Exchange, Market, Symbol, Tf};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MarketCategory {
    Spot,
    Contract,
}

impl MarketCategory {
    fn from_market(market: &str) -> Self {
        if matches!(market, "spot" | "spot_usdc") {
            Self::Spot
        } else {
            Self::Contract
        }
    }

    fn matches_market(self, market: Market) -> bool {
        match self {
            Self::Spot => market.is_spot(),
            Self::Contract => !market.is_spot(),
        }
    }

    fn market_names(self) -> Vec<&'static str> {
        let mut names = Vec::new();
        for source in types::INSTRUMENTS {
            if self.matches_market(source.market) && !names.contains(&source.market.as_str()) {
                names.push(source.market.as_str());
            }
        }
        names
    }
}

const CONTRACT_SERIES: &str = "contracts-drb-v1";
const SPOT_SERIES: &str = "spot-v1";

fn series_for_market(market: Market) -> &'static str {
    if market.is_spot() {
        SPOT_SERIES
    } else {
        CONTRACT_SERIES
    }
}

/// History aggregate CVD seed: latest bar before the page per active (exchange, market)
/// pair. Paired `unnest` keys + `LATERAL ... LIMIT 1` walk the primary key backwards
/// instead of scanning/sorting every older row (time is unique per source key).
const AGGREGATE_SEED_SQL: &str = r#"
SELECT k.exchange, k.market, s.cvd_usdt
FROM unnest($5::text[], $6::text[]) AS k(exchange, market)
CROSS JOIN LATERAL (
    SELECT b.cvd_usdt
    FROM bars AS b
    WHERE b.exchange = k.exchange AND b.market = k.market
      AND b.symbol = $1 AND b.tf = $2 AND b.time < $4
    ORDER BY b.time DESC
    LIMIT 1
) AS s
WHERE k.market = ANY($3)
ORDER BY k.exchange, k.market
"#;

/// Per-source time of the latest committed row before the page (the seed's
/// row), read in the page snapshot as the seed's source/time coverage.
const AGGREGATE_SEED_TIME_SQL: &str = r#"
SELECT k.exchange, k.market, s.time
FROM unnest($5::text[], $6::text[]) AS k(exchange, market)
CROSS JOIN LATERAL (
    SELECT b.time
    FROM bars AS b
    WHERE b.exchange = k.exchange AND b.market = k.market
      AND b.symbol = $1 AND b.tf = $2 AND b.time < $4
    ORDER BY b.time DESC
    LIMIT 1
) AS s
WHERE k.market = ANY($3)
ORDER BY k.exchange, k.market
"#;

/// History aggregate CVD rows in the page window, joined to the exact active
/// (exchange, market) pairs (not exchange x market Cartesian matches).
const AGGREGATE_CVD_INTERVAL_SQL: &str = r#"
SELECT b.exchange, b.market, b.time, b.cvd_usdt
FROM unnest($6::text[], $7::text[]) AS k(exchange, market)
JOIN bars AS b ON b.exchange = k.exchange AND b.market = k.market
WHERE k.market = ANY($3)
  AND b.symbol = $1 AND b.tf = $2
  AND b.time >= $4 AND b.time <= $5
ORDER BY b.time ASC, b.exchange ASC, b.market ASC
"#;

/// History aggregate flow per bar time over the exact active (exchange, market) pairs.
/// Float addition is not associative: every SUM/AVG adds in storage-key byte order,
/// the same order as `aggregate_shards`, independent of plan and database locale.
const AGGREGATE_FLOW_SQL: &str = r#"
SELECT
    b.time,
    COALESCE(
        SUM(price_open * (buy_volume_base + sell_volume_base)
            ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") /
            NULLIF(SUM(buy_volume_base + sell_volume_base
                ORDER BY b.exchange COLLATE "C", b.market COLLATE "C"), 0),
        AVG(price_open ORDER BY b.exchange COLLATE "C", b.market COLLATE "C")
    ) AS price_open,
    MAX(price_high) AS price_high,
    MIN(price_low) AS price_low,
    COALESCE(
        SUM(price_close * (buy_volume_base + sell_volume_base)
            ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") /
            NULLIF(SUM(buy_volume_base + sell_volume_base
                ORDER BY b.exchange COLLATE "C", b.market COLLATE "C"), 0),
        AVG(price_close ORDER BY b.exchange COLLATE "C", b.market COLLATE "C")
    ) AS price_close,
    SUM(delta_usdt ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS delta_usdt,
    SUM(buy_volume_base ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS buy_volume_base,
    SUM(sell_volume_base ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS sell_volume_base,
    SUM(buy_volume_usdt ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS buy_volume_usdt,
    SUM(sell_volume_usdt ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS sell_volume_usdt
FROM unnest($6::text[], $7::text[]) AS k(exchange, market)
JOIN bars AS b ON b.exchange = k.exchange AND b.market = k.market
WHERE k.market = ANY($3)
  AND b.symbol = $1 AND b.tf = $2
  AND b.time >= $4 AND b.time <= $5
GROUP BY b.time
ORDER BY b.time ASC
"#;

/// Boot CVD seed: latest closed 1m bar per shard source via paired keys +
/// `LATERAL ... LIMIT 1`. Keys come from `boot_seed_triples`.
const BOOT_CVD_SEED_SQL: &str = r#"
SELECT k.exchange, k.market, k.symbol, s.time, s.cvd_usdt
FROM unnest($1::text[], $2::text[], $3::text[]) AS k(exchange, market, symbol)
CROSS JOIN LATERAL (
    SELECT b.time, b.cvd_usdt
    FROM bars AS b
    WHERE b.exchange = k.exchange AND b.market = k.market
      AND b.symbol = k.symbol AND b.tf = '1m'
    ORDER BY b.time DESC
    LIMIT 1
) AS s
ORDER BY k.exchange, k.market, k.symbol
"#;

#[derive(sqlx::FromRow)]
struct AggregateSeedRow {
    exchange: String,
    market: String,
    cvd_usdt: f64,
}

#[derive(sqlx::FromRow)]
struct AggregateSeedTimeRow {
    exchange: String,
    market: String,
    time: i64,
}

/// Source/time coverage of a DB-recomputed aggregate: per (exchange, market),
/// the time of the latest committed row at or before the bar time that the
/// page snapshot's recompute included. Lookup only, never served: the key
/// order (enum declaration) carries no meaning.
pub type SourceCoverage = BTreeMap<(Exchange, Market), i64>;

/// Typed id of a stored (exchange, market) pair; None unless it round-trips
/// exactly, so an unknown spelling never aliases a known source.
fn storage_source(exchange: &str, market: &str) -> Option<(Exchange, Market)> {
    let exchange = Exchange::ALL.into_iter().find(|e| e.as_str() == exchange)?;
    let known = Market::from_str(market);
    (known.as_str() == market).then_some((exchange, known))
}

#[derive(sqlx::FromRow)]
struct CvdSeedRow {
    exchange: String,
    market: String,
    symbol: String,
    time: i64,
    cvd_usdt: f64,
}

#[derive(sqlx::FromRow)]
struct AggregateCvdRow {
    exchange: String,
    market: String,
    time: i64,
    cvd_usdt: f64,
}

#[derive(sqlx::FromRow)]
struct AggregateFlowRow {
    time: i64,
    price_open: f64,
    price_high: f64,
    price_low: f64,
    price_close: f64,
    delta_usdt: f64,
    buy_volume_base: f64,
    sell_volume_base: f64,
    buy_volume_usdt: f64,
    sell_volume_usdt: f64,
}

// ==============================
// Constants
// ==============================
const HISTORY_CAPACITY: usize = 1600;
const H1_HISTORY_CAPACITY: usize = 1400;
const BROADCAST_CHANNEL_CAPACITY: usize = 256;
const DB_CONNECTIONS: u32 = 4;
// ==============================
// State / Shard
// ==============================

#[derive(Clone)]
pub struct Shard {
    pub engine: Arc<Mutex<ingestion::SymbolState>>,
    pub stream_error: Arc<RwLock<Option<String>>>,
    pub recovery: Arc<RwLock<recovery::RecoveryDiagnostics>>,
    pub hist_1m: Arc<RwLock<VecDeque<Bar>>>,
    pub hist_5m: Arc<RwLock<VecDeque<Bar>>>,
    pub hist_15m: Arc<RwLock<VecDeque<Bar>>>,
    pub hist_30m: Arc<RwLock<VecDeque<Bar>>>,
    pub hist_1h: Arc<RwLock<VecDeque<Bar>>>,
    pub live_bar_1m: Arc<RwLock<Option<Bar>>>,
    pub live_bar_5m: Arc<RwLock<Option<Bar>>>,
    pub live_bar_15m: Arc<RwLock<Option<Bar>>>,
    pub live_bar_30m: Arc<RwLock<Option<Bar>>>,
    pub live_bar_1h: Arc<RwLock<Option<Bar>>>,
    pub tx_1m: broadcast::Sender<WsPayload>,
    pub tx_5m: broadcast::Sender<WsPayload>,
    pub tx_15m: broadcast::Sender<WsPayload>,
    pub tx_30m: broadcast::Sender<WsPayload>,
    pub tx_1h: broadcast::Sender<WsPayload>,
    pub cvd_closed_usdt: Arc<RwLock<f64>>,
    /// Monotonic input revision for every published bar version of this source.
    pub rev: Arc<std::sync::atomic::AtomicU64>,
    /// Per-tf publication lock holding the `rev` of the newest base frame
    /// published for that tf (0 = none yet). Held across cache mutation, rev
    /// assignment, hub notify and broadcast, and by snapshot readers, so a
    /// snapshot's content and revision are coherent and tf-specific.
    pub published: Arc<[tokio::sync::Mutex<u64>; 5]>,
    /// Times of canonical bars dropped as non-renderable (per tf), recorded
    /// before filtering so indicator windows covering them fail closed.
    pub invalid_times: Arc<std::sync::Mutex<HashMap<Tf, std::collections::BTreeSet<i64>>>>,
    /// Latest live-published (rev, valid) per bucket time and tf, bounded by
    /// VALIDITY_MARKS_CAP. Overlaid on DB history pages (overlay_live_validity_with_coverage).
    pub validity_marks: Arc<std::sync::Mutex<HashMap<Tf, std::collections::BTreeMap<i64, (u64, bool)>>>>,
    /// Per-source input basis of valid canonical bars evicted from the bounded
    /// in-memory history, keyed by time with the `rev` they were published at
    /// (bounded by VALIDITY_MARKS_CAP). Lets a valid mark that outlives its
    /// cached bar still certify a DB row carrying exactly that basis.
    pub evicted_basis: Arc<std::sync::Mutex<HashMap<Tf, std::collections::BTreeMap<i64, (u64, BarBasis)>>>>,
}

/// Per-source (non-aggregate) inputs of a bar. Two versions of a bucket with
/// equal basis are the same input revision; aggregate fields are derived.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BarBasis {
    price: [f64; 4],
    flow: [f64; 6],
    trades: u64,
}

impl BarBasis {
    pub fn of(b: &Bar) -> Self {
        Self {
            price: [b.price_open, b.price_high, b.price_low, b.price_close],
            flow: [
                b.delta_usdt,
                b.cvd_usdt,
                b.buy_volume_base,
                b.sell_volume_base,
                b.buy_volume_usdt,
                b.sell_volume_usdt,
            ],
            trades: b.trades,
        }
    }
}

/// Copy the cross-source aggregate fields of `from` (authoritative DB recompute) onto `to`.
fn copy_aggregates(to: &mut Bar, from: &Bar) {
    to.aggregate_price_open = from.aggregate_price_open;
    to.aggregate_price_high = from.aggregate_price_high;
    to.aggregate_price_low = from.aggregate_price_low;
    to.aggregate_price_close = from.aggregate_price_close;
    to.aggregate_delta_usdt = from.aggregate_delta_usdt;
    to.aggregate_cvd_usdt = from.aggregate_cvd_usdt;
    to.aggregate_buy_volume_base = from.aggregate_buy_volume_base;
    to.aggregate_sell_volume_base = from.aggregate_sell_volume_base;
    to.aggregate_buy_volume_usdt = from.aggregate_buy_volume_usdt;
    to.aggregate_sell_volume_usdt = from.aggregate_sell_volume_usdt;
}

pub const VALIDITY_MARKS_CAP: usize = 4 * HISTORY_CAPACITY;

fn mk_shard() -> Shard {
    let (tx_1m, _) = broadcast::channel::<WsPayload>(BROADCAST_CHANNEL_CAPACITY);
    let (tx_5m, _) = broadcast::channel::<WsPayload>(BROADCAST_CHANNEL_CAPACITY);
    let (tx_15m, _) = broadcast::channel::<WsPayload>(BROADCAST_CHANNEL_CAPACITY);
    let (tx_30m, _) = broadcast::channel::<WsPayload>(BROADCAST_CHANNEL_CAPACITY);
    let (tx_1h, _) = broadcast::channel::<WsPayload>(BROADCAST_CHANNEL_CAPACITY);
    Shard {
        engine: Arc::new(Mutex::new(ingestion::SymbolState::new())),
        stream_error: Arc::new(RwLock::new(Some("starting".into()))),
        recovery: Arc::new(RwLock::new(recovery::RecoveryDiagnostics::default())),
        hist_1m: Arc::new(RwLock::new(VecDeque::with_capacity(HISTORY_CAPACITY))),
        hist_5m: Arc::new(RwLock::new(VecDeque::with_capacity(HISTORY_CAPACITY))),
        hist_15m: Arc::new(RwLock::new(VecDeque::with_capacity(HISTORY_CAPACITY))),
        hist_30m: Arc::new(RwLock::new(VecDeque::with_capacity(HISTORY_CAPACITY))),
        hist_1h: Arc::new(RwLock::new(VecDeque::with_capacity(HISTORY_CAPACITY))),
        live_bar_1m: Arc::new(RwLock::new(None)),
        live_bar_5m: Arc::new(RwLock::new(None)),
        live_bar_15m: Arc::new(RwLock::new(None)),
        live_bar_30m: Arc::new(RwLock::new(None)),
        live_bar_1h: Arc::new(RwLock::new(None)),
        tx_1m,
        tx_5m,
        tx_15m,
        tx_30m,
        tx_1h,
        cvd_closed_usdt: Arc::new(RwLock::new(0.0)),
        rev: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        published: Arc::new(std::array::from_fn(|_| tokio::sync::Mutex::new(0))),
        invalid_times: Arc::new(std::sync::Mutex::new(HashMap::new())),
        validity_marks: Arc::new(std::sync::Mutex::new(HashMap::new())),
        evicted_basis: Arc::new(std::sync::Mutex::new(HashMap::new())),
    }
}

impl Shard {
    fn for_tf(&self, tf: Tf) -> (&RwLock<VecDeque<Bar>>, &broadcast::Sender<WsPayload>) {
        match tf {
            Tf::M1 => (&self.hist_1m, &self.tx_1m),
            Tf::M5 => (&self.hist_5m, &self.tx_5m),
            Tf::M15 => (&self.hist_15m, &self.tx_15m),
            Tf::M30 => (&self.hist_30m, &self.tx_30m),
            Tf::H1 => (&self.hist_1h, &self.tx_1h),
        }
    }

    pub fn mark_invalid(&self, tf: Tf, time: i64) {
        self.invalid_times.lock().unwrap().entry(tf).or_default().insert(time);
    }

    /// A validated (renderable) version of the same bucket replaces the invalid one.
    pub fn clear_invalid(&self, tf: Tf, time: i64) {
        if let Some(s) = self.invalid_times.lock().unwrap().get_mut(&tf) {
            s.remove(&time);
        }
    }

    fn prune_invalid_before(&self, tf: Tf, time: i64) {
        if let Some(s) = self.invalid_times.lock().unwrap().get_mut(&tf) {
            *s = s.split_off(&time);
        }
    }

    #[cfg(test)]
    pub fn invalid_times_for(&self, tf: Tf) -> Vec<i64> {
        self.invalid_times.lock().unwrap().get(&tf).map(|s| s.iter().copied().collect()).unwrap_or_default()
    }

    /// Record the live publication (caller holds the tf publication lock).
    pub fn mark_validity(&self, tf: Tf, time: i64, rev: u64, valid: bool) {
        let mut all = self.validity_marks.lock().unwrap();
        let m = all.entry(tf).or_default();
        m.insert(time, (rev, valid));
        while m.len() > VALIDITY_MARKS_CAP {
            m.pop_first();
        }
    }

    /// Record that a valid canonical bar left the bounded history (caller
    /// holds the tf publication lock). Only a bar whose latest mark is valid is
    /// remembered, bound to that mark's rev; anything else stays fail-closed.
    fn note_evicted(&self, tf: Tf, bar: &Bar) {
        let mark = self.validity_marks.lock().unwrap().get(&tf).and_then(|m| m.get(&bar.time).copied());
        let mut all = self.evicted_basis.lock().unwrap();
        let m = all.entry(tf).or_default();
        match mark {
            Some((rev, true)) => {
                m.insert(bar.time, (rev, BarBasis::of(bar)));
                while m.len() > VALIDITY_MARKS_CAP {
                    m.pop_first();
                }
            }
            _ => {
                m.remove(&bar.time);
            }
        }
    }

    pub fn published_for(&self, tf: Tf) -> &tokio::sync::Mutex<u64> {
        &self.published[match tf {
            Tf::M1 => 0,
            Tf::M5 => 1,
            Tf::M15 => 2,
            Tf::M30 => 3,
            Tf::H1 => 4,
        }]
    }

    fn live_bar_for_tf(&self, tf: Tf) -> &RwLock<Option<Bar>> {
        match tf {
            Tf::M1 => &self.live_bar_1m,
            Tf::M5 => &self.live_bar_5m,
            Tf::M15 => &self.live_bar_15m,
            Tf::M30 => &self.live_bar_30m,
            Tf::H1 => &self.live_bar_1h,
        }
    }
}

pub struct AppState {
    pub stop: shutdown::Shutdown,
    pub shards: Arc<HashMap<(Exchange, Market, Symbol), Shard>>,
    pub db: PgPool,
    pub outbox: Arc<persistence::Outbox>,
    pub http: reqwest::Client,
    pub ready: AtomicBool,
    pub static_dir: std::path::PathBuf,
    /// Ephemeral demand-driven live order books (memory only).
    pub books: Arc<orderbook::BookHub>,
    /// How many chart and order-book WebSockets may be open at once.
    pub sockets: SocketLimits,
}

// ==============================
// WebSocket client limits
// ==============================
//
// A client of `/ws` or `/book` is a browser tab that receives frames. What it
// sends is tiny and rare: "ping" every 15 seconds on `/ws`, a short resync
// request on `/book`. Everything below bounds what a client that does
// otherwise can cost the server.

/// Largest message (and frame) accepted from a client; larger ends the
/// connection before it is buffered. Without it the transport's default
/// applies, which is megabytes.
pub const CLIENT_MESSAGE_MAX: usize = 1024;
/// A send that cannot complete for this long ends the connection: a client
/// that stopped reading is dropped, never queued for.
pub const CLIENT_SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// Messages one connection may send per window; one more ends it. The page
/// stays far below (a ping every 15 s; resyncs are throttled to two a second
/// and normally never sent).
pub const CLIENT_MESSAGES_PER_WINDOW: u32 = 40;
pub const CLIENT_MESSAGE_WINDOW: Duration = Duration::from_secs(10);
/// Open sockets per endpoint; the next upgrade is refused with 503 until one
/// closes. A tab uses one chart socket and, with the order book on, one more.
pub const CHART_SOCKETS_MAX: usize = 256;
pub const BOOK_SOCKETS_MAX: usize = 128;

/// A bounded number of open sockets for one endpoint.
pub struct SocketSlots {
    slots: Arc<tokio::sync::Semaphore>,
    max: usize,
}

impl SocketSlots {
    pub fn new(max: usize) -> Self {
        Self { slots: Arc::new(tokio::sync::Semaphore::new(max)), max }
    }

    /// A slot, held for as long as the returned permit lives; `None` when full.
    fn take(&self) -> Option<tokio::sync::OwnedSemaphorePermit> {
        self.slots.clone().try_acquire_owned().ok()
    }

    pub fn open(&self) -> usize {
        self.max - self.slots.available_permits()
    }
}

pub struct SocketLimits {
    pub chart: SocketSlots,
    pub book: SocketSlots,
}

impl Default for SocketLimits {
    fn default() -> Self {
        Self { chart: SocketSlots::new(CHART_SOCKETS_MAX), book: SocketSlots::new(BOOK_SOCKETS_MAX) }
    }
}

/// Counts what one client sends, in fixed windows: a window starts with the
/// connection, or with the first message after the previous one ended. It is
/// not a rolling interval, so messages at the end of one window and the start
/// of the next can add up to twice the budget in a short time. That is still a
/// bound, and the page is two orders of magnitude below it.
struct ClientBudget {
    window: tokio::time::Instant,
    seen: u32,
}

impl ClientBudget {
    fn new() -> Self {
        Self { window: tokio::time::Instant::now(), seen: 0 }
    }

    /// Whether one more message is within the budget.
    fn admit(&mut self) -> bool {
        let now = tokio::time::Instant::now();
        if now.duration_since(self.window) >= CLIENT_MESSAGE_WINDOW {
            (self.window, self.seen) = (now, 0);
        }
        self.seen += 1;
        self.seen <= CLIENT_MESSAGES_PER_WINDOW
    }
}

fn sockets_full() -> axum::response::Response {
    (
        axum::http::StatusCode::SERVICE_UNAVAILABLE,
        [(axum::http::header::RETRY_AFTER, "5")],
        "too many open connections; try again shortly",
    )
        .into_response()
}

/// Sends with a deadline. `false`: the client is gone or not reading.
async fn send_bounded<S>(socket: &mut S, message: Message) -> bool
where
    S: futures::Sink<Message> + Unpin,
{
    use futures::SinkExt;
    matches!(tokio::time::timeout(CLIENT_SEND_TIMEOUT, socket.send(message)).await, Ok(Ok(())))
}

fn too_many_messages() -> Message {
    Message::Close(Some(axum::extract::ws::CloseFrame {
        code: axum::extract::ws::close_code::POLICY,
        reason: "too many messages".into(),
    }))
}

fn pick_shard(state: &AppState, exchange: Exchange, market: Market, symbol: Symbol) -> &Shard {
    state.shards.get(&(exchange, market, symbol)).expect("shard missing")
}

// Helper: Get valid (market, symbol) pairs for a given exchange
fn get_market_symbol_pairs(exchange: Exchange) -> Vec<(Market, Symbol)> {
    types::INSTRUMENTS.iter().filter(|i| i.exchange == exchange).map(|i| (i.market, i.symbol)).collect()
}

// ==============================
// HTTP params
// ==============================

fn active_market_keys() -> Vec<String> {
    let mut keys = Vec::new();
    for exchange in Exchange::ALL {
        for (market, _) in get_market_symbol_pairs(exchange) {
            let key = format!("{}:{}", exchange.as_str(), market.as_str());
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    }
    keys
}

/// Active (exchange, market) storage pairs as parallel arrays in
/// `active_market_keys` order, for exact `unnest($e, $m)` pair joins.
fn active_market_pairs() -> (Vec<String>, Vec<String>) {
    let mut exchanges: Vec<String> = Vec::new();
    let mut markets: Vec<String> = Vec::new();
    for key in active_market_keys() {
        let (exchange, market) = key.split_once(':').expect("active market key is exchange:market");
        exchanges.push(exchange.to_string());
        markets.push(market.to_string());
    }
    (exchanges, markets)
}

/// Boot seed keys: each distinct source whose storage pair is active, sorted
/// like the legacy `DISTINCT ON (exchange, market, symbol)` output.
fn boot_seed_triples<'a>(
    sources: impl IntoIterator<Item = &'a (Exchange, Market, Symbol)>,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let active = active_market_keys();
    let mut triples: Vec<(&'static str, &'static str, &'static str)> = sources
        .into_iter()
        .filter(|(exchange, market, _)| active.contains(&format!("{}:{}", exchange.as_str(), market.as_str())))
        .map(|(exchange, market, symbol)| (exchange.as_str(), market.as_str(), symbol.as_str()))
        .collect();
    triples.sort_unstable();
    triples.dedup();
    let mut exchanges = Vec::with_capacity(triples.len());
    let mut markets = Vec::with_capacity(triples.len());
    let mut symbols = Vec::with_capacity(triples.len());
    for (exchange, market, symbol) in triples {
        exchanges.push(exchange.to_string());
        markets.push(market.to_string());
        symbols.push(symbol.to_string());
    }
    (exchanges, markets, symbols)
}

#[derive(Deserialize)]
struct Params {
    exchange: Option<String>,
    market: Option<String>,
    series: Option<String>,
    symbol: Option<String>,
    tf: Option<String>,
    limit: Option<usize>,
    before: Option<i64>,
    after: Option<i64>,
    /// Retired server-side indicator selector. Accepted and ignored so old
    /// clients keep receiving base data; indicators now compute in the browser.
    #[allow(dead_code)]
    indicators: Option<String>,
}

#[derive(Serialize)]
struct ExchangeMeta {
    exchange: String,
    markets: Vec<String>,
    symbols: Vec<String>,
}

#[derive(Serialize)]
struct MetaPayload {
    /// What is running: the crate version and, for an image built by CI, the
    /// commit it was built from (`null` for a build that was not told).
    version: &'static str,
    commit: Option<&'static str>,
    exchanges: Vec<ExchangeMeta>,
    instruments: &'static [types::Instrument],
    contract_series: &'static str,
    spot_series: &'static str,
    coinbase_contract_source: &'static str,
}

// ==============================
// DB init
// ==============================

/// Columns of `bars` the server reads and writes; all must be NOT NULL.
const BARS_COLUMNS: [(&str, &str); 16] = [
    ("exchange", "text"),
    ("market", "text"),
    ("symbol", "text"),
    ("tf", "text"),
    ("time", "bigint"),
    ("price_open", "double precision"),
    ("price_high", "double precision"),
    ("price_low", "double precision"),
    ("price_close", "double precision"),
    ("delta_usdt", "double precision"),
    ("cvd_usdt", "double precision"),
    ("buy_volume_base", "double precision"),
    ("sell_volume_base", "double precision"),
    ("buy_volume_usdt", "double precision"),
    ("sell_volume_usdt", "double precision"),
    ("trades", "bigint"),
];
/// Conflict target of every bar upsert.
const BARS_PRIMARY_KEY: [&str; 5] = ["exchange", "market", "symbol", "tf", "time"];
/// Serializes concurrent startups (all replicas / processes) during DDL.
const INIT_DB_LOCK_SQL: &str = "SELECT pg_advisory_xact_lock(hashtext('cvd.init_db.v1')::bigint)";

async fn init_db(db: &PgPool) -> Result<()> {
    // One transaction guarded by a transaction-scoped advisory lock: concurrent
    // starts serialize and the DDL commits atomically (a crash or a refused
    // schema rolls everything back and the next boot retries).
    let mut tx = db.begin().await?;
    sqlx::query(INIT_DB_LOCK_SQL).execute(&mut *tx).await?;

    // Postgres schema (same logical schema as sqlite version)
    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS bars (
            exchange TEXT NOT NULL,
            market TEXT NOT NULL,
            symbol TEXT NOT NULL,
            tf TEXT NOT NULL,
            time BIGINT NOT NULL,
            price_open DOUBLE PRECISION NOT NULL,
            price_high DOUBLE PRECISION NOT NULL,
            price_low DOUBLE PRECISION NOT NULL,
            price_close DOUBLE PRECISION NOT NULL,
            delta_usdt DOUBLE PRECISION NOT NULL,
            cvd_usdt DOUBLE PRECISION NOT NULL,
            buy_volume_base DOUBLE PRECISION NOT NULL DEFAULT 0,
            sell_volume_base DOUBLE PRECISION NOT NULL DEFAULT 0,
            buy_volume_usdt DOUBLE PRECISION NOT NULL DEFAULT 0,
            sell_volume_usdt DOUBLE PRECISION NOT NULL DEFAULT 0,
            trades BIGINT NOT NULL,
            PRIMARY KEY (exchange, market, symbol, tf, time)
        );
        "#,
    )
    .execute(&mut *tx)
    .await?;
    verify_bars_schema(&mut tx).await?;

    sqlx::query(
        r#"
        CREATE INDEX IF NOT EXISTS idx_bars_query
        ON bars(exchange, market, symbol, tf, time DESC);
        "#,
    )
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(())
}

#[derive(Clone, sqlx::FromRow)]
struct BarsColumn {
    name: String,
    data_type: String,
    not_null: bool,
    /// Accepts explicit values: neither generated nor GENERATED ALWAYS AS IDENTITY.
    writable: bool,
    /// Filled in when an insert omits it: default, identity or generated.
    has_default: bool,
}

/// `CREATE TABLE IF NOT EXISTS` accepts any existing `bars`, so check the one
/// this connection resolves before serving from it.
async fn verify_bars_schema(connection: &mut sqlx::PgConnection) -> Result<()> {
    // A domain type can also supply the NOT NULL or the default.
    let columns: Vec<BarsColumn> = sqlx::query_as(
        r#"
        SELECT a.attname::text AS name,
            format_type(a.atttypid, a.atttypmod) AS data_type,
            a.attnotnull OR t.typnotnull AS not_null,
            a.attgenerated = '' AND a.attidentity <> 'a' AS writable,
            a.atthasdef OR a.attidentity <> '' OR t.typdefault IS NOT NULL AS has_default
        FROM pg_attribute a
        JOIN pg_type t ON t.oid = a.atttypid
        WHERE a.attrelid = to_regclass('bars') AND a.attnum > 0 AND NOT a.attisdropped
        "#,
    )
    .fetch_all(&mut *connection)
    .await?;
    // Only a key that ON CONFLICT can use; indkey also lists INCLUDE columns after the key columns.
    let primary_key: Vec<String> = sqlx::query_scalar(
        r#"
        SELECT a.attname::text
        FROM pg_index i
        CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, position)
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
        WHERE i.indrelid = to_regclass('bars') AND i.indisprimary
            AND i.indisvalid AND i.indimmediate AND k.position <= i.indnkeyatts
        ORDER BY k.position
        "#,
    )
    .fetch_all(&mut *connection)
    .await?;
    check_bars_schema(&columns, &primary_key)
}

/// Column order is ignored, as are extra columns that inserts can omit.
fn check_bars_schema(columns: &[BarsColumn], primary_key: &[String]) -> Result<()> {
    let mut problems = Vec::new();
    for (name, expected) in BARS_COLUMNS {
        let Some(column) = columns.iter().find(|column| column.name == name) else {
            problems.push(format!("missing column {name}"));
            continue;
        };
        if column.data_type != expected {
            problems.push(format!("column {name} is {}, expected {expected}", column.data_type));
        }
        if !column.not_null {
            problems.push(format!("column {name} is nullable"));
        }
        if !column.writable {
            problems.push(format!("column {name} is generated and cannot be written"));
        }
    }
    for column in columns {
        let extra = BARS_COLUMNS.iter().all(|(name, _)| column.name != *name);
        if extra && column.not_null && !column.has_default {
            problems.push(format!("extra column {} is NOT NULL without a default", column.name));
        }
    }
    if primary_key != BARS_PRIMARY_KEY {
        let (actual, expected) = (primary_key.join(", "), BARS_PRIMARY_KEY.join(", "));
        problems.push(format!("valid, non-deferrable primary key is ({actual}), expected ({expected})"));
    }
    anyhow::ensure!(
        problems.is_empty(),
        "incompatible bars table: {}. This version does not upgrade old schemas. No data was changed; \
         upgrade the table separately or use an empty database",
        problems.join("; ")
    );
    Ok(())
}

async fn load_history(
    db: &PgPool,
    exchange: &str,
    market: &str,
    symbol: &str,
    tf: &str,
    limit: usize,
) -> Result<(VecDeque<Bar>, f64)> {
    let rows: Vec<models::BarRow> = sqlx::query_as(
        r#"
        SELECT time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades
        FROM bars
        WHERE exchange = $1 AND market = $2 AND symbol = $3 AND tf = $4
        ORDER BY time DESC
        LIMIT $5
        "#,
    )
    .bind(exchange)
    .bind(market)
    .bind(symbol)
    .bind(tf)
    .bind(limit as i64)
    .fetch_all(db)
    .await?;

    let (v, last_cvd) = convert_rows_to_bars(rows);
    Ok((VecDeque::from(v), last_cvd))
}

fn convert_rows_to_bars(rows: Vec<models::BarRow>) -> (Vec<Bar>, f64) {
    let mut v: Vec<Bar> = rows.into_iter().map(Bar::from).collect();
    v.reverse();
    let last_cvd = v.last().map(|b| b.cvd_usdt).unwrap_or(0.0);
    (v, last_cvd)
}

async fn apply_aggregate_cvd_to_bars(
    db: &PgPool,
    bars: &mut [Bar],
    symbol: &str,
    market_category: MarketCategory,
    tf: &str,
) -> Result<()> {
    if bars.is_empty() {
        return Ok(());
    }
    apply_aggregate_cvd_in(&mut *db.acquire().await?, bars, symbol, market_category, tf).await
}

/// Seeds and interval CVD read on one connection (the caller's transaction).
async fn apply_aggregate_cvd_in(
    conn: &mut sqlx::PgConnection,
    bars: &mut [Bar],
    symbol: &str,
    market_category: MarketCategory,
    tf: &str,
) -> Result<()> {
    apply_aggregate_cvd_cov_in(conn, bars, symbol, market_category, tf, None).await
}

/// `apply_aggregate_cvd_in`, optionally also recording each bar's
/// `SourceCoverage` (read in the same snapshot as the recompute).
async fn apply_aggregate_cvd_cov_in(
    conn: &mut sqlx::PgConnection,
    bars: &mut [Bar],
    symbol: &str,
    market_category: MarketCategory,
    tf: &str,
    mut coverage: Option<&mut HashMap<i64, SourceCoverage>>,
) -> Result<()> {
    if bars.is_empty() {
        return Ok(());
    }

    let start_time = bars.first().map(|b| b.time).unwrap_or_default();
    let end_time = bars.last().map(|b| b.time).unwrap_or_default();
    let market_names: Vec<&str> = market_category.market_names().to_vec();
    let (active_exchanges, active_markets) = active_market_pairs();

    let seed_rows: Vec<AggregateSeedRow> = sqlx::query_as(AGGREGATE_SEED_SQL)
        .bind(symbol)
        .bind(tf)
        .bind(&market_names)
        .bind(start_time)
        .bind(&active_exchanges)
        .bind(&active_markets)
        .fetch_all(&mut *conn)
        .await?;

    // Byte-ordered by (exchange, market), like `aggregate_shards`.
    let mut states: BTreeMap<(String, String), f64> =
        seed_rows.into_iter().map(|row| ((row.exchange, row.market), row.cvd_usdt)).collect();

    let mut covered: SourceCoverage = BTreeMap::new();
    if coverage.is_some() {
        let seed_times: Vec<AggregateSeedTimeRow> = sqlx::query_as(AGGREGATE_SEED_TIME_SQL)
            .bind(symbol)
            .bind(tf)
            .bind(&market_names)
            .bind(start_time)
            .bind(&active_exchanges)
            .bind(&active_markets)
            .fetch_all(&mut *conn)
            .await?;
        covered = seed_times
            .into_iter()
            .filter_map(|row| Some((storage_source(&row.exchange, &row.market)?, row.time)))
            .collect();
    }

    let rows: Vec<AggregateCvdRow> = sqlx::query_as(AGGREGATE_CVD_INTERVAL_SQL)
        .bind(symbol)
        .bind(tf)
        .bind(&market_names)
        .bind(start_time)
        .bind(end_time)
        .bind(&active_exchanges)
        .bind(&active_markets)
        .fetch_all(&mut *conn)
        .await?;

    let mut next_row = 0usize;
    for bar in bars.iter_mut() {
        while next_row < rows.len() && rows[next_row].time <= bar.time {
            let row = &rows[next_row];
            states.insert((row.exchange.clone(), row.market.clone()), row.cvd_usdt);
            if coverage.is_some() {
                if let Some(source) = storage_source(&row.exchange, &row.market) {
                    covered.insert(source, row.time);
                }
            }
            next_row += 1;
        }
        bar.aggregate_cvd_usdt = states.values().fold(0.0, |total, cvd| total + cvd);
        if let Some(out) = coverage.as_deref_mut() {
            out.insert(bar.time, covered.clone());
        }
    }

    Ok(())
}

async fn apply_aggregate_flow_to_bars(
    db: &PgPool,
    bars: &mut [Bar],
    symbol: &str,
    market_category: MarketCategory,
    tf: &str,
) -> Result<()> {
    if bars.is_empty() {
        return Ok(());
    }
    apply_aggregate_flow_in(&mut *db.acquire().await?, bars, symbol, market_category, tf).await
}

/// Prices and flow read on one connection (the caller's transaction).
async fn apply_aggregate_flow_in(
    conn: &mut sqlx::PgConnection,
    bars: &mut [Bar],
    symbol: &str,
    market_category: MarketCategory,
    tf: &str,
) -> Result<()> {
    if bars.is_empty() {
        return Ok(());
    }

    let start_time = bars.first().map(|b| b.time).unwrap_or_default();
    let end_time = bars.last().map(|b| b.time).unwrap_or_default();
    let market_names: Vec<&str> = market_category.market_names().to_vec();
    let (active_exchanges, active_markets) = active_market_pairs();

    let rows: Vec<AggregateFlowRow> = sqlx::query_as(AGGREGATE_FLOW_SQL)
        .bind(symbol)
        .bind(tf)
        .bind(&market_names)
        .bind(start_time)
        .bind(end_time)
        .bind(&active_exchanges)
        .bind(&active_markets)
        .fetch_all(&mut *conn)
        .await?;

    let by_time: HashMap<i64, (f64, f64, f64, f64, f64, f64, f64, f64, f64)> = rows
        .into_iter()
        .map(|row| {
            (
                row.time,
                (
                    row.price_open,
                    row.price_high,
                    row.price_low,
                    row.price_close,
                    row.delta_usdt,
                    row.buy_volume_base,
                    row.sell_volume_base,
                    row.buy_volume_usdt,
                    row.sell_volume_usdt,
                ),
            )
        })
        .collect();

    for bar in bars.iter_mut() {
        let (open, high, low, close, delta, buy_base, sell_base, buy, sell) = by_time
            .get(&bar.time)
            .copied()
            .unwrap_or((bar.price_open, bar.price_high, bar.price_low, bar.price_close, 0.0, 0.0, 0.0, 0.0, 0.0));
        bar.aggregate_price_open = open;
        bar.aggregate_price_high = high;
        bar.aggregate_price_low = low;
        bar.aggregate_price_close = close;
        bar.aggregate_delta_usdt = delta;
        bar.aggregate_buy_volume_base = buy_base;
        bar.aggregate_sell_volume_base = sell_base;
        bar.aggregate_buy_volume_usdt = buy;
        bar.aggregate_sell_volume_usdt = sell;
    }

    Ok(())
}

/// Every market in byte order of its storage string (not enum declaration order).
const STORAGE_ORDERED_MARKETS: [Market; 6] =
    [Market::Coinm, Market::Spot, Market::SpotUsdc, Market::Usdc, Market::Usdm, Market::UsdmUsdc];

/// Shards contributing to a live aggregate, in byte order of their (exchange, market)
/// storage strings: the summation order of the history SQL and CVD recompute.
fn aggregate_shards(
    state: &AppState,
    symbol: Symbol,
    category: MarketCategory,
) -> impl Iterator<Item = (Exchange, Market, &Shard)> {
    Exchange::ALL
        .into_iter()
        .flat_map(|exchange| STORAGE_ORDERED_MARKETS.into_iter().map(move |market| (exchange, market)))
        .filter(move |&(_, market)| category.matches_market(market))
        .filter_map(move |(exchange, market)| {
            state.shards.get(&(exchange, market, symbol)).map(|shard| (exchange, market, shard))
        })
}

async fn apply_live_aggregates(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    tf: Tf,
    current: &mut Bar,
) {
    let category = MarketCategory::from_market(market.as_str());
    let mut observations = Vec::new();
    let mut cvd = 0.0;
    let mut flow = (0.0, 0.0, 0.0, 0.0, 0.0);
    let mut weighted_open = 0.0;
    let mut weighted_close = 0.0;
    let mut total_base = 0.0;
    let mut unweighted_open = 0.0;
    let mut unweighted_close = 0.0;
    let mut same_time = 0.0;
    let mut high = f64::NEG_INFINITY;
    let mut low = f64::INFINITY;
    let mut observe = |bar: &Bar| {
        cvd += bar.cvd_usdt;
        if bar.time != current.time {
            return;
        }
        flow.0 += bar.delta_usdt;
        flow.1 += bar.buy_volume_base;
        flow.2 += bar.sell_volume_base;
        flow.3 += bar.buy_volume_usdt;
        flow.4 += bar.sell_volume_usdt;
        let base = bar.buy_volume_base + bar.sell_volume_base;
        if base > 0.0 && base.is_finite() {
            weighted_open += bar.price_open * base;
            weighted_close += bar.price_close * base;
            total_base += base;
        }
        unweighted_open += bar.price_open;
        unweighted_close += bar.price_close;
        same_time += 1.0;
        high = high.max(bar.price_high);
        low = low.min(bar.price_low);
    };
    for (source, source_market, shard) in aggregate_shards(state, symbol, category) {
        if source == exchange && source_market == market {
            observe(current);
            observations.push((source, source_market, Some(current.time)));
            continue;
        }
        let (history, _) = shard.for_tf(tf);
        let history = history.read().await;
        let live = shard.live_bar_for_tf(tf).read().await;
        let closed = history.iter().rev().find(|bar| bar.time <= current.time);
        let live = live.as_ref().filter(|bar| bar.time <= current.time);
        let observed = closed.into_iter().chain(live).max_by_key(|bar| bar.time);
        observations.push((source, source_market, observed.map(|bar| bar.time)));
        if let Some(bar) = observed {
            observe(bar);
        }
    }
    current.quality =
        Some(quality::BarQuality::observe(symbol, category, current.time, observations, Utc::now().timestamp_millis()));
    current.aggregate_cvd_usdt = cvd;
    current.aggregate_delta_usdt = flow.0;
    current.aggregate_buy_volume_base = flow.1;
    current.aggregate_sell_volume_base = flow.2;
    current.aggregate_buy_volume_usdt = flow.3;
    current.aggregate_sell_volume_usdt = flow.4;
    // Zero total volume falls back to the same-time mean, like the SQL's AVG;
    // without any matched shard there is only the current bar.
    let (open, close, weight) = if total_base > 0.0 {
        (weighted_open, weighted_close, total_base)
    } else if same_time == 0.0 {
        (high, low) = (current.price_high, current.price_low);
        (current.price_open, current.price_close, 1.0)
    } else {
        (unweighted_open, unweighted_close, same_time)
    };
    current.aggregate_price_open = open / weight;
    current.aggregate_price_close = close / weight;
    current.aggregate_price_high = high;
    current.aggregate_price_low = low;
}

#[cfg(test)]
async fn aggregate_live_cvd(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    tf: Tf,
    current_bar: &Bar,
) -> f64 {
    let category = MarketCategory::from_market(market.as_str());

    let mut total = 0.0;
    for (src_exchange, src_market, shard) in aggregate_shards(state, symbol, category) {
        if src_exchange == exchange && src_market == market {
            total += current_bar.cvd_usdt;
            continue;
        }

        let (hist, _) = shard.for_tf(tf);
        let h = hist.read().await;
        let live = shard.live_bar_for_tf(tf).read().await;
        let latest_closed = h.iter().rev().find(|bar| bar.time <= current_bar.time);
        let latest_live = live.as_ref().filter(|bar| bar.time <= current_bar.time);
        if let Some(bar) = latest_closed.into_iter().chain(latest_live).max_by_key(|bar| bar.time) {
            total += bar.cvd_usdt;
        }
    }

    total
}

#[cfg(test)]
async fn aggregate_live_flow(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    tf: Tf,
    current_bar: &Bar,
) -> (f64, f64, f64, f64, f64) {
    let category = MarketCategory::from_market(market.as_str());

    let mut delta_total = 0.0;
    let mut buy_base_total = 0.0;
    let mut sell_base_total = 0.0;
    let mut buy_total = 0.0;
    let mut sell_total = 0.0;

    for (src_exchange, src_market, shard) in aggregate_shards(state, symbol, category) {
        let bar_opt = if src_exchange == exchange && src_market == market {
            Some(current_bar.clone())
        } else {
            let live = shard.live_bar_for_tf(tf).read().await;
            if let Some(live_bar) = live.as_ref() {
                if live_bar.time == current_bar.time {
                    Some(live_bar.clone())
                } else {
                    drop(live);
                    let (hist, _) = shard.for_tf(tf);
                    let h = hist.read().await;
                    h.iter().rev().find(|bar| bar.time == current_bar.time).cloned()
                }
            } else {
                drop(live);
                let (hist, _) = shard.for_tf(tf);
                let h = hist.read().await;
                h.iter().rev().find(|bar| bar.time == current_bar.time).cloned()
            }
        };

        if let Some(bar) = bar_opt {
            delta_total += bar.delta_usdt;
            buy_base_total += bar.buy_volume_base;
            sell_base_total += bar.sell_volume_base;
            buy_total += bar.buy_volume_usdt;
            sell_total += bar.sell_volume_usdt;
        }
    }

    (delta_total, buy_base_total, sell_base_total, buy_total, sell_total)
}

#[cfg(test)]
async fn aggregate_live_ohlc(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    tf: Tf,
    current_bar: &Bar,
) -> Option<(f64, f64, f64, f64)> {
    let category = MarketCategory::from_market(market.as_str());

    let mut bars = Vec::new();
    for (src_exchange, src_market, shard) in aggregate_shards(state, symbol, category) {
        let bar_opt = if src_exchange == exchange && src_market == market {
            Some(current_bar.clone())
        } else {
            let live = shard.live_bar_for_tf(tf).read().await;
            if let Some(live_bar) = live.as_ref() {
                if live_bar.time == current_bar.time {
                    Some(live_bar.clone())
                } else {
                    drop(live);
                    let (hist, _) = shard.for_tf(tf);
                    let h = hist.read().await;
                    h.iter().rev().find(|bar| bar.time == current_bar.time).cloned()
                }
            } else {
                drop(live);
                let (hist, _) = shard.for_tf(tf);
                let h = hist.read().await;
                h.iter().rev().find(|bar| bar.time == current_bar.time).cloned()
            }
        };

        if let Some(bar) = bar_opt {
            bars.push(bar);
        }
    }

    if bars.is_empty() {
        return None;
    }

    let mut weighted_open = 0.0;
    let mut weighted_close = 0.0;
    let mut total_base = 0.0;
    for bar in &bars {
        let base = bar.buy_volume_base + bar.sell_volume_base;
        if base > 0.0 && base.is_finite() {
            weighted_open += bar.price_open * base;
            weighted_close += bar.price_close * base;
            total_base += base;
        }
    }

    let high = bars.iter().map(|bar| bar.price_high).fold(f64::NEG_INFINITY, f64::max);
    let low = bars.iter().map(|bar| bar.price_low).fold(f64::INFINITY, f64::min);
    let mean = |price: fn(&Bar) -> f64| bars.iter().map(price).sum::<f64>() / bars.len() as f64;
    let open = if total_base > 0.0 { weighted_open / total_base } else { mean(|bar| bar.price_open) };
    let close = if total_base > 0.0 { weighted_close / total_base } else { mean(|bar| bar.price_close) };

    Some((open, high, low, close))
}

#[cfg(test)]
type HistoryHook = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

#[cfg(test)]
tokio::task_local! {
    /// Test-only interleaving point: awaited after the page rows are read and
    /// before seeds/prices/CVD/flow, inside the page transaction.
    static HISTORY_AFTER_PAGE_READ: std::sync::Mutex<Option<HistoryHook>>;
}

#[cfg(test)]
async fn run_history_after_page_read_hook() {
    let hook = HISTORY_AFTER_PAGE_READ.try_with(|h| h.lock().unwrap().take()).ok().flatten();
    if let Some(hook) = hook {
        hook.await;
    }
}

#[cfg_attr(not(test), allow(dead_code))] // production uses the coverage-aware variant
async fn load_history_page(
    db: &PgPool,
    exchange: &str,
    symbol: &str,
    market: &str,
    tf: &str,
    limit: usize,
    before: Option<i64>,
    after: Option<i64>,
) -> Result<models::HistoryPayload> {
    Ok(load_history_page_with_coverage(db, exchange, symbol, market, tf, limit, before, after).await?.0)
}

/// `load_history_page` plus each returned DB row's aggregate `SourceCoverage`
/// from the same snapshot, so the overlay can compare source/time coverage
/// (never numeric magnitude) against the live closed snapshot.
async fn load_history_page_with_coverage(
    db: &PgPool,
    exchange: &str,
    symbol: &str,
    market: &str,
    tf: &str,
    limit: usize,
    before: Option<i64>,
    after: Option<i64>,
) -> Result<(models::HistoryPayload, HashMap<i64, SourceCoverage>)> {
    let limit = limit.clamp(1, HISTORY_CAPACITY);
    // Server no longer computes indicators: no hidden warm-up rows. Browser
    // plugins page canonical history themselves (exact warm-up, fenced).
    let render_context: usize = 0;

    // 同时传 before + after 直接拒绝，避免歧义
    if before.is_some() && after.is_some() {
        anyhow::bail!("before and after cannot both be set");
    }

    // One short read-only REPEATABLE READ transaction: page rows, seeds,
    // prices, CVD and flow all read the snapshot taken by the first SELECT,
    // so a concurrent commit by another source never mixes into the page.
    let mut tx = db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;

    let (rows, has_more_before, has_more_after): (Vec<models::BarRow>, bool, bool) = if let Some(before_ts) = before {
        let rows: Vec<models::BarRow> = sqlx::query_as(
            r#"
        SELECT time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades
        FROM bars
        WHERE exchange = $1 AND symbol = $2 AND market = $3 AND tf = $4
          AND time < $5
        ORDER BY time DESC
        LIMIT $6
        "#,
        )
        .bind(exchange)
        .bind(symbol)
        .bind(market)
        .bind(tf)
        .bind(before_ts)
        .bind((limit + render_context + 1) as i64)
        .fetch_all(&mut *tx)
        .await?;
        let has_more_before = rows.len() > limit;
        (rows, has_more_before, false)
    } else if let Some(after_ts) = after {
        let mut context_rows: Vec<models::BarRow> = sqlx::query_as(
            r#"
        SELECT time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades
        FROM bars
        WHERE exchange = $1 AND symbol = $2 AND market = $3 AND tf = $4
          AND time <= $5
        ORDER BY time DESC
        LIMIT $6
        "#,
        )
        .bind(exchange)
        .bind(symbol)
        .bind(market)
        .bind(tf)
        .bind(after_ts)
        .bind(render_context as i64)
        .fetch_all(&mut *tx)
        .await?;
        context_rows.reverse();
        let mut newer_rows: Vec<models::BarRow> = sqlx::query_as(
            r#"
        SELECT time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades
        FROM bars
        WHERE exchange = $1 AND symbol = $2 AND market = $3 AND tf = $4
          AND time > $5
        ORDER BY time ASC
        LIMIT $6
        "#,
        )
        .bind(exchange)
        .bind(symbol)
        .bind(market)
        .bind(tf)
        .bind(after_ts)
        .bind((limit + 1) as i64)
        .fetch_all(&mut *tx)
        .await?;
        let has_more_after = newer_rows.len() > limit;
        if has_more_after {
            newer_rows.pop();
        }
        (context_rows.into_iter().chain(newer_rows).collect(), true, has_more_after)
    } else {
        let rows: Vec<models::BarRow> = sqlx::query_as(
            r#"
        SELECT time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades
        FROM bars
        WHERE exchange = $1 AND symbol = $2 AND market = $3 AND tf = $4
        ORDER BY time DESC
        LIMIT $5
        "#,
        )
        .bind(exchange)
        .bind(symbol)
        .bind(market)
        .bind(tf)
        .bind((limit + render_context + 1) as i64)
        .fetch_all(&mut *tx)
        .await?;
        let has_more_before = rows.len() > limit;
        (rows, has_more_before, false)
    };

    let mut v: Vec<Bar> = rows.into_iter().map(Bar::from).collect();

    // 只有 before/none 才 reverse
    if after.is_none() {
        v.reverse();
    }

    #[cfg(test)]
    run_history_after_page_read_hook().await;
    let mut coverage: HashMap<i64, SourceCoverage> = HashMap::new();
    apply_aggregate_cvd_cov_in(&mut tx, &mut v, symbol, MarketCategory::from_market(market), tf, Some(&mut coverage))
        .await?;
    apply_aggregate_flow_in(&mut tx, &mut v, symbol, MarketCategory::from_market(market), tf).await?;
    tx.commit().await?;
    let invalid_times = invalid_bar_times(&v);
    v.retain(Bar::is_renderable);

    let has_more_before = trim_history_page(&mut v, limit, after, has_more_before);

    let oldest_time = v.first().map(|b| b.time);
    let newest_time = v.last().map(|b| b.time);
    // Successor of compute_history_guarded's fail-closed window guard: the
    // canonical producer reports every bucket dropped as non-renderable inside
    // the page's truthful SCAN coverage (computed before filtering), so leading
    // or trailing invalid rows at a page seam are never erased from both pages.
    let (coverage_from, coverage_to) =
        page_coverage(before, after, has_more_before, has_more_after, oldest_time, newest_time, &invalid_times);
    let invalid_times = invalid_times_in_page(&invalid_times, coverage_from, coverage_to);

    let served: std::collections::HashSet<i64> = v.iter().map(|b| b.time).collect();
    coverage.retain(|t, _| served.contains(t));
    Ok((
        models::HistoryPayload {
            series: if MarketCategory::from_market(market) == MarketCategory::Spot {
                SPOT_SERIES
            } else {
                CONTRACT_SERIES
            },
            bars: v,
            has_more_before,
            has_more_after,
            oldest_time,
            newest_time,
            // Old open clients read this as `realtime_enabled = !!data.realtime_enabled`;
            // keep it constant-true so they never fall into the retired delay mode.
            realtime_enabled: true,
            invalid_times,
            coverage_from,
            coverage_to,
            epoch: producer_epoch(),
            validity: Vec::new(),
        },
        coverage,
    ))
}

/// Inclusive time coverage this page is authoritative for (None = unbounded).
/// Rows in the coverage that are not returned were scanned and are invalid.
/// A cursor-limited side ends at the last returned valid row (the next page
/// rescans beyond it); with no valid row it ends at the last scanned invalid
/// row so the cursor still advances on all-invalid pages.
fn page_coverage(
    before: Option<i64>,
    after: Option<i64>,
    has_more_before: bool,
    has_more_after: bool,
    oldest: Option<i64>,
    newest: Option<i64>,
    scanned_invalid: &[i64],
) -> (Option<i64>, Option<i64>) {
    if let Some(after) = after {
        let to = if has_more_after { newest.or_else(|| scanned_invalid.iter().copied().max()) } else { None };
        (Some(after + 1), to)
    } else {
        let from = if has_more_before { oldest.or_else(|| scanned_invalid.iter().copied().min()) } else { None };
        (from, before.map(|b| b - 1))
    }
}

/// Process-lifetime producer epoch: `rev` values are only comparable within
/// one epoch (the counter restarts with the process).
pub fn producer_epoch() -> u64 {
    static EPOCH: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *EPOCH.get_or_init(|| {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(1);
        // Keep within JS Number's exact-integer range.
        ((now ^ ((std::process::id() as u64) << 20)) & ((1u64 << 52) - 1)) | 1
    })
}

/// Whether a DB recompute with `db` source/time coverage includes at least
/// every source input the live closed snapshot `bar` observed: each source
/// the snapshot saw at time `t` must have a committed row at or after `t`
/// (and at or before the bar). Coverage only, never numeric magnitude. A
/// bar without recorded observations (e.g. rehydrated from the DB) is
/// covered by any recompute.
fn db_aggregate_covers_snapshot(bar: &Bar, db: Option<&SourceCoverage>) -> bool {
    let Some(quality) = bar.quality.as_ref() else {
        return true;
    };
    quality.sources.iter().all(|s| match s.bar_time {
        None => true,
        Some(seen) => db.and_then(|c| c.get(&(s.exchange, s.market))).is_some_and(|&committed| committed >= seen),
    })
}

/// Overlay the live producer's revision-bound validity marks on a DB page.
/// The DB/outbox can lag live publication: a bucket invalidated live is
/// removed even if the DB still holds an older valid row, and a bucket
/// repaired live replaces a stale/invalid DB row with the in-memory canonical
/// bar. Every mark inside the page coverage is reported with its `rev` so the
/// browser orders HTTP observations against WS frames by data revision.
///
/// - Closed canonical bar whose DB row has the same basis: the DB row's
///   recomputed cross-source aggregates are authoritative once the row's
///   `coverage` includes every source the live snapshot observed (the snapshot
///   can miss other sources' last flush, and a restart reloads the DB values).
///   Otherwise (a source seen live but not yet committed, or a row without
///   coverage) the more complete snapshot aggregate is kept, and the late final
///   is picked up as soon as it commits. A revised basis keeps the canonical bar
///   whole: no aggregates of one input revision are mixed into another.
/// - Valid mark whose bar was evicted: the DB row is kept (with its mark) only
///   when its basis equals the evicted bar published at that exact `rev`;
///   otherwise (stale revision, unknown) it is withdrawn fail-closed.
/// - Invalid marks always withdraw the bucket.
pub fn overlay_live_validity_with_coverage(
    payload: &mut models::HistoryPayload,
    marks: &std::collections::BTreeMap<i64, (u64, bool)>,
    evicted: &std::collections::BTreeMap<i64, (u64, BarBasis)>,
    hist: &VecDeque<Bar>,
    live: Option<&Bar>,
    coverage: &HashMap<i64, SourceCoverage>,
) {
    let lo = payload.coverage_from.unwrap_or(i64::MIN);
    let hi = payload.coverage_to.unwrap_or(i64::MAX);
    if lo > hi {
        return;
    }
    // One pass over the page, the cache and the marks. Each mark concerns its
    // own bucket only, so rows are found through an index, replaced where they
    // stand, and removed or added once at the end. Editing the row vector per
    // mark moved half the page each time: a full page with every bucket marked
    // (the normal state of the newest page) cost several hundred megabytes of
    // moves per request.
    let in_page = || marks.range(lo..=hi);
    if in_page().next().is_none() {
        payload.invalid_times.sort_unstable();
        payload.oldest_time = payload.bars.first().map(|b| b.time);
        payload.newest_time = payload.bars.last().map(|b| b.time);
        return;
    }
    // Rows are one per bucket, ascending (the database's primary key).
    let mut position: HashMap<i64, usize> = HashMap::with_capacity(payload.bars.len());
    for (index, row) in payload.bars.iter().enumerate().rev() {
        position.insert(row.time, index);
    }
    let mut removed = vec![false; payload.bars.len()];
    let mut added: Vec<Bar> = Vec::new();
    let mut invalid: std::collections::BTreeSet<i64> = payload.invalid_times.iter().copied().collect();
    // The cache is not ordered by time (late corrections append): the last
    // entry of a bucket is its current one.
    let cached: HashMap<i64, &Bar> = hist.iter().map(|bar| (bar.time, bar)).collect();
    for (&time, &(rev, valid)) in in_page() {
        let at = position.get(&time).copied();
        let known = at.is_some() || invalid.contains(&time);
        if valid {
            // A valid mark is proof only together with the canonical bar it
            // certifies (closed history, the open live bar, or the exact basis
            // of an evicted one). Without that, fail closed: withdraw any DB
            // row for the bucket as an unmarked (rev 0) invalid fact.
            let open = live.filter(|b| b.time == time);
            let closed = if open.is_none() { cached.get(&time).copied() } else { None };
            match open.or(closed) {
                Some(bar) if known => {
                    let mut out = bar.clone();
                    if closed.is_some() {
                        let db_row = at.map(|index| &payload.bars[index]);
                        if let Some(db) = db_row.filter(|db| BarBasis::of(db) == BarBasis::of(bar)) {
                            if db_aggregate_covers_snapshot(bar, coverage.get(&time)) {
                                copy_aggregates(&mut out, db);
                            }
                        }
                    }
                    invalid.remove(&time);
                    match at {
                        Some(index) => payload.bars[index] = out,
                        None => added.push(out),
                    }
                    payload.validity.push(models::ValidityMark { time, rev, valid });
                }
                Some(_) => {}
                None => {
                    let certified = at.is_some_and(|index| {
                        let db = &payload.bars[index];
                        evicted.get(&time).is_some_and(|&(erev, basis)| erev == rev && basis == BarBasis::of(db))
                    });
                    if certified {
                        payload.validity.push(models::ValidityMark { time, rev, valid });
                    } else if known {
                        if let Some(index) = at {
                            removed[index] = true;
                        }
                        invalid.insert(time);
                    }
                }
            }
        } else {
            if let Some(index) = at {
                removed[index] = true;
            }
            invalid.insert(time);
            payload.validity.push(models::ValidityMark { time, rev, valid });
        }
    }
    if removed.contains(&true) {
        let mut index = 0;
        payload.bars.retain(|_| {
            index += 1;
            !removed[index - 1]
        });
    }
    if !added.is_empty() {
        // Buckets the page knew only as invalid times: put them in their place.
        payload.bars.extend(added);
        payload.bars.sort_by_key(|b| b.time);
    }
    payload.invalid_times = invalid.into_iter().collect();
    payload.oldest_time = payload.bars.first().map(|b| b.time);
    payload.newest_time = payload.bars.last().map(|b| b.time);
}

/// The overlay as it was written first: the row vector edited in place per
/// mark. Kept as the reference the faster version is compared against.
#[cfg(test)]
pub(crate) fn overlay_live_validity_reference(
    payload: &mut models::HistoryPayload,
    marks: &std::collections::BTreeMap<i64, (u64, bool)>,
    evicted: &std::collections::BTreeMap<i64, (u64, BarBasis)>,
    hist: &VecDeque<Bar>,
    live: Option<&Bar>,
    coverage: &HashMap<i64, SourceCoverage>,
) {
    let lo = payload.coverage_from.unwrap_or(i64::MIN);
    let hi = payload.coverage_to.unwrap_or(i64::MAX);
    if lo > hi {
        return;
    }
    for (&time, &(rev, valid)) in marks.range(lo..=hi) {
        let db_row = payload.bars.iter().find(|b| b.time == time).cloned();
        let known = db_row.is_some() || payload.invalid_times.contains(&time);
        if valid {
            // A valid mark is proof only together with the canonical bar it
            // certifies (closed history, the open live bar, or the exact basis
            // of an evicted one). Without that, fail closed: withdraw any DB
            // row for the bucket as an unmarked (rev 0) invalid fact.
            let open = live.filter(|b| b.time == time);
            let closed = if open.is_none() { hist.iter().rev().find(|b| b.time == time) } else { None };
            match open.or(closed) {
                Some(bar) if known => {
                    let mut out = bar.clone();
                    if closed.is_some() {
                        if let Some(db) = db_row.as_ref().filter(|db| BarBasis::of(db) == BarBasis::of(bar)) {
                            if db_aggregate_covers_snapshot(bar, coverage.get(&time)) {
                                copy_aggregates(&mut out, db);
                            }
                        }
                    }
                    payload.invalid_times.retain(|&t| t != time);
                    payload.bars.retain(|b| b.time != time);
                    let at = payload.bars.partition_point(|b| b.time < time);
                    payload.bars.insert(at, out);
                    payload.validity.push(models::ValidityMark { time, rev, valid });
                }
                Some(_) => {}
                None => {
                    let certified = db_row.as_ref().is_some_and(|db| {
                        evicted.get(&time).is_some_and(|&(erev, basis)| erev == rev && basis == BarBasis::of(db))
                    });
                    if certified {
                        payload.validity.push(models::ValidityMark { time, rev, valid });
                    } else if known {
                        payload.bars.retain(|b| b.time != time);
                        if !payload.invalid_times.contains(&time) {
                            payload.invalid_times.push(time);
                        }
                    }
                }
            }
        } else {
            payload.bars.retain(|b| b.time != time);
            if !payload.invalid_times.contains(&time) {
                payload.invalid_times.push(time);
            }
            payload.validity.push(models::ValidityMark { time, rev, valid });
        }
    }
    payload.invalid_times.sort_unstable();
    payload.oldest_time = payload.bars.first().map(|b| b.time);
    payload.newest_time = payload.bars.last().map(|b| b.time);
}

/// Production /history overlay: snapshot marks, evicted basis, closed history
/// and the open bar coherently under the tf publication lock, then overlay.
///
/// Only the evidence the overlay can act on is copied out of the lock: every
/// invalid mark in the page coverage, and each valid mark whose bucket the page
/// knows (as a row or an invalid time) with its evicted basis, cached bars and
/// open bar. A valid mark for a bucket the page does not know changes nothing.
/// The cache is scanned, not bisected: late corrections append out of order.
async fn overlay_shard_validity(
    sh: &Shard,
    tf: Tf,
    payload: &mut models::HistoryPayload,
    coverage: &HashMap<i64, SourceCoverage>,
) {
    let (lo, hi) = (payload.coverage_from.unwrap_or(i64::MIN), payload.coverage_to.unwrap_or(i64::MAX));
    if lo > hi {
        return; // empty coverage: nothing to overlay
    }
    let mut known: Vec<i64> = Vec::with_capacity(payload.bars.len() + payload.invalid_times.len());
    known.extend(payload.bars.iter().map(|b| b.time).chain(payload.invalid_times.iter().copied()));
    known.sort_unstable();
    let (marks, evicted, hist, live) = {
        let _published = sh.published_for(tf).lock().await;
        let marks: BTreeMap<i64, (u64, bool)> = match sh.validity_marks.lock().unwrap().get(&tf) {
            Some(all) => all
                .range(lo..=hi)
                .filter(|&(time, &(_, valid))| !valid || known.binary_search(time).is_ok())
                .map(|(&time, &mark)| (time, mark))
                .collect(),
            None => BTreeMap::new(),
        };
        let needed = |time: i64| marks.get(&time).is_some_and(|&(_, valid)| valid);
        let evicted: BTreeMap<i64, (u64, BarBasis)> = match sh.evicted_basis.lock().unwrap().get(&tf) {
            Some(all) => all.range(lo..=hi).filter(|&(&t, _)| needed(t)).map(|(&t, &v)| (t, v)).collect(),
            None => BTreeMap::new(),
        };
        let live = sh.live_bar_for_tf(tf).read().await.as_ref().filter(|b| needed(b.time)).cloned();
        let cached = sh.for_tf(tf).0.read().await;
        let mut hist = VecDeque::with_capacity(cached.iter().filter(|b| needed(b.time)).count());
        hist.extend(cached.iter().filter(|b| needed(b.time)).cloned());
        (marks, evicted, hist, live)
    };
    overlay_live_validity_with_coverage(payload, &marks, &evicted, &hist, live.as_ref(), coverage);
}

/// Scanned invalid bucket times inside the page coverage (inclusive; None = unbounded).
fn invalid_times_in_page(invalid: &[i64], oldest: Option<i64>, newest: Option<i64>) -> Vec<i64> {
    invalid.iter().copied().filter(|&t| oldest.is_none_or(|o| t >= o) && newest.is_none_or(|n| t <= n)).collect()
}

/// Times of rows that are not renderable; collected BEFORE filtering.
fn invalid_bar_times<'a>(bars: impl IntoIterator<Item = &'a Bar>) -> Vec<i64> {
    bars.into_iter().filter(|b| !b.is_renderable()).map(|b| b.time).collect()
}

fn trim_history_page(bars: &mut Vec<Bar>, limit: usize, after: Option<i64>, has_more_before: bool) -> bool {
    if let Some(after) = after {
        bars.retain(|bar| bar.time > after);
        has_more_before
    } else {
        // Rows filtered as invalid still count as scanned: an older scanned
        // row exists whenever the raw scan overflowed (truthful pagination).
        let has_more = has_more_before || bars.len() > limit;
        bars.drain(..bars.len().saturating_sub(limit));
        has_more
    }
}

async fn hydrate_shard(state: &AppState, exchange: Exchange, market: Market, symbol: Symbol) -> Result<()> {
    let e = exchange.as_str();
    let m = market.as_str();
    let s = symbol.as_str();
    let ((h1, _last1), (h5, _last5), (h15, _last15), (h30, _last30), (h1h, _last1h)) = try_join!(
        load_history(&state.db, e, m, s, "1m", HISTORY_CAPACITY),
        load_history(&state.db, e, m, s, "5m", HISTORY_CAPACITY),
        load_history(&state.db, e, m, s, "15m", HISTORY_CAPACITY),
        load_history(&state.db, e, m, s, "30m", HISTORY_CAPACITY),
        load_history(&state.db, e, m, s, "1h", H1_HISTORY_CAPACITY)
    )?;
    let mut h1 = h1;
    let mut h5 = h5;
    let mut h15 = h15;
    let mut h30 = h30;
    let mut h1h = h1h;
    let category = MarketCategory::from_market(market.as_str());
    apply_aggregate_cvd_to_bars(&state.db, h1.make_contiguous(), s, category, "1m").await?;
    apply_aggregate_cvd_to_bars(&state.db, h5.make_contiguous(), s, category, "5m").await?;
    apply_aggregate_cvd_to_bars(&state.db, h15.make_contiguous(), s, category, "15m").await?;
    apply_aggregate_cvd_to_bars(&state.db, h30.make_contiguous(), s, category, "30m").await?;
    apply_aggregate_cvd_to_bars(&state.db, h1h.make_contiguous(), s, category, "1h").await?;
    apply_aggregate_flow_to_bars(&state.db, h1.make_contiguous(), s, category, "1m").await?;
    apply_aggregate_flow_to_bars(&state.db, h5.make_contiguous(), s, category, "5m").await?;
    apply_aggregate_flow_to_bars(&state.db, h15.make_contiguous(), s, category, "15m").await?;
    apply_aggregate_flow_to_bars(&state.db, h30.make_contiguous(), s, category, "30m").await?;
    apply_aggregate_flow_to_bars(&state.db, h1h.make_contiguous(), s, category, "1h").await?;
    for (tf, loaded) in [(Tf::M1, h1), (Tf::M5, h5), (Tf::M15, h15), (Tf::M30, h30), (Tf::H1, h1h)] {
        install_history(state, exchange, market, symbol, tf, loaded).await;
    }
    Ok(())
}

/// Merge loaded (warm-up / repaired) history into the cache under the tf
/// publication lock, then tell an already-running live hub of the scope to
/// reset and replay its bounded window from the new context. One signal per
/// installation; never a per-tick history transfer or per-viewer recompute.
pub(crate) async fn install_history(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    tf: Tf,
    mut loaded: VecDeque<Bar>,
) {
    let sh = pick_shard(state, exchange, market, symbol);
    {
        let _published = sh.published_for(tf).lock().await;
        let mut hist = sh.for_tf(tf).0.write().await;
        admit_loaded_history(sh, tf, &hist, &mut loaded);
        merge_history(&mut hist, loaded);
    }
}

/// Startup hydration: record invalid rows BEFORE dropping them from the cache.
/// An in-memory bar at the same time outranks the DB row (merge_history), so
/// its time is not marked invalid by the stale DB version.
fn admit_loaded_history(sh: &Shard, tf: Tf, current: &VecDeque<Bar>, h: &mut VecDeque<Bar>) {
    for t in invalid_bar_times(h.iter()) {
        if !current.iter().any(|b| b.time == t) {
            sh.mark_invalid(tf, t);
        }
    }
    h.retain(Bar::is_renderable);
}

fn merge_history(target: &mut VecDeque<Bar>, loaded: VecDeque<Bar>) {
    let mut by_time = BTreeMap::new();
    for bar in loaded {
        by_time.insert(bar.time, bar);
    }
    for bar in target.drain(..) {
        // Keep bars collected after process start if they overlap DB history.
        by_time.insert(bar.time, bar);
    }

    let skip = by_time.len().saturating_sub(HISTORY_CAPACITY);
    *target = by_time.into_iter().skip(skip).map(|(_, bar)| bar).collect();
}

async fn seed_cvd_closed_from_db(state: &AppState) -> Result<()> {
    let (exchanges, markets, symbols) = boot_seed_triples(state.shards.keys());
    let rows: Vec<CvdSeedRow> =
        sqlx::query_as(BOOT_CVD_SEED_SQL).bind(&exchanges).bind(&markets).bind(&symbols).fetch_all(&state.db).await?;

    for row in rows {
        let Some(exchange) = Exchange::from_str(&row.exchange) else {
            continue;
        };
        let market = Market::from_str(&row.market);
        let symbol = Symbol::from_str(&row.symbol);
        if row.market != market.as_str() || row.symbol != symbol.as_str() {
            continue;
        }
        if let Some(shard) = state.shards.get(&(exchange, market, symbol)) {
            let (mut minutes, _) =
                load_history(&state.db, exchange.as_str(), market.as_str(), symbol.as_str(), "1m", 60).await?;
            let mut engine = ingestion::SymbolState::new();
            engine.cvd_closed_usdt = row.cvd_usdt;
            engine.recovery_from_ms = Some((row.time + 1) * 1000);
            engine.restore_minutes(minutes.make_contiguous(), row.time);
            *shard.cvd_closed_usdt.write().await = row.cvd_usdt;
            *shard.engine.lock().await = engine;
        }
    }

    Ok(())
}

fn spawn_market_engines(state: &Arc<AppState>, producers: &mut JoinSet<Result<()>>) {
    for exchange in Exchange::ALL {
        let mut markets = Vec::new();
        for source in types::INSTRUMENTS.iter().filter(|source| source.exchange == exchange) {
            if !markets.contains(&source.market) {
                markets.push(source.market);
            }
        }
        for market in markets {
            let state_clone = state.clone();
            match exchange {
                Exchange::Binance => {
                    producers.spawn(binance_market_engine_loop(state_clone, market));
                }
                Exchange::Coinbase => {
                    producers.spawn(coinbase_market_engine_loop(state_clone, market));
                }
            }
        }
    }
}

async fn hydrate_all_shards(state: Arc<AppState>) {
    for exchange in Exchange::ALL {
        for (market, symbol) in get_market_symbol_pairs(exchange) {
            // Reads the database and fills caches only, so it can be cut short.
            let hydrated = state.stop.interruptible(hydrate_shard(&state, exchange, market, symbol)).await;
            if state.stop.is_stopping() {
                return;
            }
            if let Err(err) = hydrated {
                eprintln!(
                    "hydrate failed exchange={} market={} symbol={} err={err}",
                    exchange.as_str(),
                    market.as_str(),
                    symbol.as_str()
                );
            }
        }
    }
}

fn market_http_client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder().timeout(Duration::from_secs(15)).user_agent("cvd/0.1").build()?)
}

/// Startup recovery prefix (outbox drain -> closed-CVD seed), shared verbatim
/// with the persisted-restart durability test.
///
/// The seed takes each source's newest stored minute as complete history up to
/// there, and recovery asks the exchange only for what follows. That holds
/// because the drain never skips a row: rows the previous run left that cannot
/// be read are set aside together with everything queued behind them
/// (`Outbox::set_aside_unreadable_tail`), so what reaches the database is an
/// unbroken prefix for every source.
pub(crate) async fn startup_recover(state: &AppState) -> Result<()> {
    state.outbox.recover_leftover(&state.db).await?;
    seed_cvd_closed_from_db(state).await?;
    anchor_unseeded_sources(state).await
}

/// A source with a stored minute resumes after it, and whatever was set aside
/// for that source lies after it too. A source with NO stored minute has no
/// such boundary: recovery would fetch nothing and the first live trade would
/// start it as if it had no past, although bars it closed are sitting among the
/// set-aside rows. Those rows are kept across restarts, so this is decided the
/// same way at every start-up until the source has stored a bar:
///
/// * Every set-aside row can be attributed: the source resumes from the
///   earliest second its set-aside bars cover (its running total starts at
///   zero there, as it did the first time).
/// * A set-aside row cannot be attributed: it may be an earlier bar of this
///   source, so no later row is taken as its start. The source is taken out of
///   service with the reason (`needs_backfill`) until the row is dealt with.
async fn anchor_unseeded_sources(state: &AppState) -> Result<()> {
    let summary = state.outbox.set_aside_summary().await?;
    if summary.earliest_ms.is_empty() && summary.unidentified.is_empty() {
        return Ok(());
    }
    for ((exchange, market, symbol), shard) in state.shards.iter() {
        let mut engine = shard.engine.lock().await;
        if engine.recovery_from_ms.is_some() {
            continue;
        }
        let name = format!("{} {} {}", exchange.as_str(), market.as_str(), symbol.as_str());
        if let Some(row) = summary.unidentified.first() {
            drop(engine);
            let detail = format!(
                "outbox row {row} was set aside at start-up and cannot be attributed to a source; this source has \
                 no stored bar, so bars it closed may be missing; keep the row in set_aside_pending_bars until \
                 this source's history is known to be complete (docs/backfill.md)"
            );
            eprintln!("{name} not started: {detail}");
            recovery::reject_source(state, *exchange, *market, *symbol, detail).await;
            continue;
        }
        if let Some(start_ms) = summary.earliest_ms.get(&(*exchange, *market, *symbol)) {
            engine.recovery_from_ms = Some(*start_ms);
            eprintln!("{name} has no stored bar; it resumes from {start_ms} ms, where its set-aside bars begin");
        }
    }
    Ok(())
}

async fn startup_data_pipeline(state: Arc<AppState>) -> shutdown::Producers {
    loop {
        if state.stop.is_stopping() {
            return shutdown::Producers::NotStarted;
        }
        // Recovery is idempotent, so dropping it mid-flight on stop is safe.
        let recovered = tokio::select! {
            biased;
            _ = state.stop.wait() => return shutdown::Producers::NotStarted,
            recovered = startup_recover(&state) => recovered,
        };
        match recovered {
            Ok(()) => break,
            Err(err) => {
                eprintln!("startup recovery failed; ingestion remains stopped: {err}");
                state.stop.sleep(Duration::from_secs(5)).await;
            }
        }
    }
    if state.stop.is_stopping() {
        return shutdown::Producers::NotStarted;
    }

    // Single drainer: runs until the outbox is sealed after producers have stopped.
    let (seal_tx, seal_rx) = watch::channel(false);
    let drainer = tokio::spawn(state.outbox.clone().run_until_sealed(state.db.clone(), seal_rx));

    let mut producers: JoinSet<Result<()>> = JoinSet::new();
    spawn_market_engines(&state, &mut producers);
    let sweeper_state = state.clone();
    producers.spawn(async move {
        ingestion::run_cold_source_sweeper(sweeper_state).await;
        Ok(())
    });

    if !state.stop.is_stopping() {
        state.ready.store(true, Ordering::Release);
    }
    // Returns early on stop.
    hydrate_all_shards(state.clone()).await;
    // Covers a stop during hydration or racing the ready store above.
    if state.stop.is_stopping() {
        state.ready.store(false, Ordering::Release);
    }

    shutdown::supervise(&state, producers, seal_tx, drainer).await
}

// ==============================
// Main
// ==============================

#[tokio::main]
async fn main() -> Result<()> {
    #[cfg(unix)]
    if std::env::args().nth(1).as_deref() == Some("backfill") {
        return backfill_cli::run_cli(&std::env::args().skip(1).collect::<Vec<_>>()).await;
    }
    let settings = config::Settings::from_env()?;
    if std::env::args().nth(1).as_deref() == Some("livez") {
        return edge::probe_livez(settings.http_addr);
    }
    let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL must be set");

    let outbox_path = std::env::var("CVD_OUTBOX_PATH").unwrap_or_else(|_| "data/outbox.sqlite".into());

    let mut signals = shutdown::Signals::install()?;
    let open_stores = async {
        let db = PgPoolOptions::new().max_connections(DB_CONNECTIONS).connect(&database_url).await?;
        init_db(&db).await?;
        let outbox = persistence::Outbox::open(std::path::Path::new(&outbox_path)).await?;
        anyhow::Ok((db, Arc::new(outbox)))
    };
    let (db, outbox) = tokio::select! {
        biased;
        signal = signals.recv() => {
            println!("{signal} during startup: nothing was started, exiting");
            // Dropping the runtime could wait for a blocked DNS lookup.
            std::process::exit(0);
        }
        opened = open_stores => opened?,
    };

    // build shards for all exchange × market × symbol
    let mut shards: HashMap<(Exchange, Market, Symbol), Shard> = HashMap::new();
    let exchanges = Exchange::ALL;

    for &ex in &exchanges {
        for (m, s) in get_market_symbol_pairs(ex) {
            shards.insert((ex, m, s), mk_shard());
        }
    }

    let state = AppState {
        stop: shutdown::Shutdown::new(),
        shards: Arc::new(shards),
        db,
        outbox,
        http: market_http_client()?,
        ready: AtomicBool::new(false),
        static_dir: settings.static_dir.clone(),
        books: orderbook::BookHub::new(Arc::new(orderbook::BinanceFeed { http: market_http_client()? })),
        sockets: SocketLimits::default(),
    };
    let state = Arc::new(state);
    // Bind first: a taken port must fail before any producer starts.
    let addr: SocketAddr = settings.http_addr;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    #[cfg(unix)]
    backfill_cli::spawn(state.clone(), backfill_cli::socket_path(std::path::Path::new(&outbox_path)));

    let pipeline = tokio::spawn(startup_data_pipeline(state.clone()));

    let app = app_router(state.clone());
    let stopping = state.stop.wait();
    let mut server = std::pin::pin!(async move {
        let served = axum::serve(listener, app).with_graceful_shutdown(stopping).await;
        if let Err(error) = &served {
            eprintln!("HTTP server error: {error}");
        }
        served
    });
    println!("cvd {BUILD_VERSION} commit={}", build_commit().unwrap_or("unknown"));
    println!("Open UI: http://{addr}/");

    let (report, server_failed) = tokio::select! {
        signal = signals.recv() => {
            println!("{signal}: shutting down");
            (shutdown::finish(&state, pipeline, server.as_mut()).await, false)
        }
        // Only an error ends the server before a stop; the producers still stop cleanly.
        served = server.as_mut() => {
            let failed = served.is_err();
            (shutdown::finish(&state, pipeline, std::future::ready(served)).await, failed)
        }
    };
    println!("{report}");
    // Exit now: dropping the runtime could wait for blocking tasks without a bound.
    std::process::exit(if server_failed { 1 } else { report.exit_code() });
}

// ==============================
// HTTP handlers
// ==============================

fn app_router(state: Arc<AppState>) -> Router {
    let json_api =
        Router::new().route("/meta", get(meta)).route("/health", get(health)).route("/history", get(history));
    edge::gzip_json(json_api)
        .route("/livez", get(edge::livez))
        .route("/ws", get(ws_upgrade))
        .route("/book", get(book_upgrade))
        .fallback_service(edge::static_files(&state.static_dir))
        .layer(axum::middleware::map_response(edge::default_headers))
        .with_state(state)
}

async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut sources = Vec::new();
    for ((exchange, market, symbol), shard) in state.shards.iter() {
        let error = shard.stream_error.read().await.clone();
        let recovery = shard.recovery.read().await.clone();
        let last_trade_ms = shard.engine.try_lock().ok().and_then(|engine| engine.last_trade_ms);
        sources.push(serde_json::json!({
            "exchange": exchange.as_str(), "market": market.as_str(), "symbol": symbol.as_str(),
            "error": error, "last_trade_ms": last_trade_ms, "recovery": recovery,
        }));
    }
    let pending = state.outbox.pending_count().await;
    let retired = state.outbox.retired_count().await;
    // Lifetime totals, not states: rows start-up took out of the queue (they
    // stay until removed by hand) and closed bars that never entered the outbox
    // (since start). What is unresolved shows elsewhere: a source taken out of
    // service under `sources`, a stopped drainer under `outbox_delivery_blocked`.
    let set_aside = state.outbox.set_aside_count().await;
    let refused = state.outbox.refused_count();
    let blocked = state.outbox.delivery_blocked();
    // A stop makes the server unready at once, even while startup is still storing the flag.
    let ready = state.ready.load(Ordering::Acquire) && !state.stop.is_stopping();
    let healthy = ready
        && blocked.is_none()
        && pending.as_ref().is_ok_and(|count| *count == 0)
        && sources.iter().all(|source| {
            source["error"].is_null()
                && source["recovery"]["state"] == "live"
                && source["last_trade_ms"].as_i64().is_some_and(|time| Utc::now().timestamp_millis() - time < 90_000)
        });
    Json(
        serde_json::json!({"healthy": healthy, "ready": ready, "pending_bars": pending.ok(), "retired_pending_bars": retired.ok(), "set_aside_pending_bars": set_aside.ok(), "refused_bars": refused, "outbox_delivery_blocked": blocked, "open_sockets": {"chart": state.sockets.chart.open(), "book": state.sockets.book.open()}, "sources": sources}),
    )
}

fn request_selection(p: &Params) -> std::result::Result<(Exchange, Market, Symbol, Tf), &'static str> {
    let exchange = Exchange::from_str(p.exchange.as_deref().unwrap_or("binance"))
        .ok_or("unsupported exchange; use binance or coinbase")?;
    if exchange == Exchange::Coinbase && p.market.as_deref().is_some_and(|value| value.eq_ignore_ascii_case("usdm")) {
        return Err("retired Coinbase INTX usdm source; use independent usdc series");
    }
    let market = Market::from_str(p.market.as_deref().unwrap_or("spot"));
    let symbol = Symbol::from_str(p.symbol.as_deref().unwrap_or("BTC"));
    let tf = Tf::from_str(p.tf.as_deref().unwrap_or("1m"));
    if !get_market_symbol_pairs(exchange).contains(&(market, symbol))
        || p.market.as_deref().is_some_and(|v| !v.eq_ignore_ascii_case(market.as_str()))
        || p.symbol.as_deref().is_some_and(|v| !v.eq_ignore_ascii_case(symbol.as_str()))
        || p.tf.as_deref().is_some_and(|v| v != tf.as_str())
    {
        return Err("unsupported market, symbol or timeframe");
    }
    Ok((exchange, market, symbol, tf))
}

fn selection_response(
    p: &Params,
) -> std::result::Result<(Exchange, Market, Symbol, Tf), (axum::http::StatusCode, &'static str)> {
    use axum::http::StatusCode;
    let selection = request_selection(p).map_err(|error| {
        let status = if error.starts_with("retired Coinbase") { StatusCode::GONE } else { StatusCode::BAD_REQUEST };
        (status, error)
    })?;
    if selection.1.is_spot() && p.series.as_deref() != Some(SPOT_SERIES) {
        return Err((StatusCode::CONFLICT, "spot series mismatch; require spot-v1"));
    }
    if !selection.1.is_spot() && p.series.as_deref() != Some(CONTRACT_SERIES) {
        return Err((StatusCode::CONFLICT, "contract series mismatch; require contracts-drb-v1"));
    }
    Ok(selection)
}

/// `GET /history`: per-bar quality is served only as compact `quality_v1`.
async fn history(State(state): State<Arc<AppState>>, Query(p): Query<Params>) -> impl IntoResponse {
    match history_page(&state, &p).await {
        Ok(payload) => Json(history_quality::CompactHistory::from(payload)).into_response(),
        Err(error) => error.into_response(),
    }
}

async fn history_page(
    state: &AppState,
    p: &Params,
) -> std::result::Result<models::HistoryPayload, (axum::http::StatusCode, String)> {
    let (exchange, market, symbol, tf_enum) =
        selection_response(p).map_err(|(status, error)| (status, error.to_string()))?;
    let (exchange_enum, market_enum, symbol_enum) = (exchange, market, symbol);
    let (exchange, market, symbol, tf) = (exchange.as_str(), market.as_str(), symbol.as_str(), tf_enum.as_str());
    let limit_cap = if tf_enum == Tf::H1 { H1_HISTORY_CAPACITY } else { HISTORY_CAPACITY };
    let limit = p.limit.unwrap_or(800).min(limit_cap);
    let before = p.before;
    let after = p.after;
    match load_history_page_with_coverage(&state.db, exchange, symbol, market, tf, limit, before, after).await {
        Ok((mut payload, coverage)) => {
            let sh = pick_shard(state, exchange_enum, market_enum, symbol_enum);
            overlay_shard_validity(sh, tf_enum, &mut payload, &coverage).await;
            Ok(payload)
        }
        Err(e) => {
            let status = if e.to_string().contains("before and after cannot both be set") {
                axum::http::StatusCode::BAD_REQUEST
            } else {
                axum::http::StatusCode::INTERNAL_SERVER_ERROR
            };
            Err((status, format!("history error: {e}")))
        }
    }
}

const BUILD_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The commit this binary was built from, if the build said so
/// (`CVD_GIT_COMMIT`, set by the image build): 40 lowercase hex digits, or
/// nothing. A value of any other shape is not passed on as if it were one.
fn build_commit() -> Option<&'static str> {
    commit_of(option_env!("CVD_GIT_COMMIT"))
}

fn commit_of(value: Option<&'static str>) -> Option<&'static str> {
    value
        .filter(|commit| commit.len() == 40 && commit.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

async fn meta() -> impl IntoResponse {
    let exchanges = Exchange::ALL
        .into_iter()
        .map(|exchange| {
            let mut markets: Vec<String> = Vec::new();
            let mut symbols: Vec<String> = Vec::new();

            for (market, symbol) in get_market_symbol_pairs(exchange) {
                let market = market.as_str().to_string();
                if !markets.contains(&market) {
                    markets.push(market);
                }

                let symbol = symbol.as_str().to_string();
                if !symbols.contains(&symbol) {
                    symbols.push(symbol);
                }
            }

            ExchangeMeta { exchange: exchange.as_str().to_string(), markets, symbols }
        })
        .collect();

    Json(MetaPayload {
        version: BUILD_VERSION,
        commit: build_commit(),
        exchanges,
        instruments: types::INSTRUMENTS,
        contract_series: CONTRACT_SERIES,
        spot_series: SPOT_SERIES,
        coinbase_contract_source:
            "Coinbase USDC perpetuals via Deribit-powered gateway; independent new series, not INTX history",
    })
}

async fn ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Query(p): Query<Params>,
) -> impl IntoResponse {
    let (exchange, market, symbol, tf) = match selection_response(&p) {
        Ok(selection) => selection,
        Err(error) => return error.into_response(),
    };
    if !state.shards.contains_key(&(exchange, market, symbol)) {
        return axum::http::StatusCode::BAD_REQUEST.into_response();
    }
    let Some(slot) = state.sockets.chart.take() else {
        return sockets_full();
    };
    // Tracked before the 101 so shutdown never misses a socket mid-upgrade.
    let guard = state.stop.track_socket();
    ws.max_message_size(CLIENT_MESSAGE_MAX)
        .max_frame_size(CLIENT_MESSAGE_MAX)
        .on_upgrade(move |socket| async move {
            let (_guard, _slot) = (guard, slot);
            ws_handler(socket, state, exchange, market, symbol, tf).await;
        })
        .into_response()
}

async fn ws_handler(
    mut socket: WebSocket,
    state: Arc<AppState>,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    tf: Tf,
) {
    let sh = pick_shard(&state, exchange, market, symbol).clone();

    let rx = match tf {
        Tf::M1 => sh.tx_1m.subscribe(),
        Tf::M5 => sh.tx_5m.subscribe(),
        Tf::M15 => sh.tx_15m.subscribe(),
        Tf::M30 => sh.tx_30m.subscribe(),
        Tf::H1 => sh.tx_1h.subscribe(),
    };
    // Dropping the delivery future releases the socket borrow before closing.
    let stopped = tokio::select! {
        biased;
        _ = state.stop.wait() => true,
        _ = deliver_chart_frames(&mut socket, &state, symbol, rx) => false,
    };
    if stopped {
        shutdown::close_socket(&mut socket).await;
    }
}

/// Idle-liveness cadence for chart WebSockets.
const CHART_HEARTBEAT_EVERY: Duration = Duration::from_secs(15);
/// Protocol-level liveness frame: carries no series, bar or invalidation.
const CHART_HEARTBEAT_FRAME: &str = r#"{"type":"heartbeat"}"#;

/// Chart WS delivery loop. A heartbeat text frame is sent every period so idle
/// clients can detect a dead connection. `biased` keeps queued bar frames
/// ahead of a heartbeat.
///
/// Every send has a deadline (`CLIENT_SEND_TIMEOUT`): a client that stops
/// reading would otherwise hold this task, its socket and its place in the
/// broadcast for as long as the TCP connection lasts. What the client sends is
/// counted (`ClientBudget`) and otherwise ignored.
async fn deliver_chart_frames<S, E>(
    mut socket: S,
    state: &AppState,
    symbol: Symbol,
    mut rx: broadcast::Receiver<WsPayload>,
) where
    S: futures::Sink<Message> + futures::Stream<Item = std::result::Result<Message, E>> + Unpin,
{
    let mut budget = ClientBudget::new();
    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + CHART_HEARTBEAT_EVERY, CHART_HEARTBEAT_EVERY);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            biased;
            msg = rx.recv() => {
                match msg {
                    Ok(mut payload) => {
                        if let Some(bar) = payload.bar.as_mut() {
                            quality::enrich_delivery(state, symbol, bar).await;
                        }
                        let Ok(txt) = serde_json::to_string(&payload) else { continue; };
                        if !send_bounded(&mut socket, Message::Text(txt.into())).await {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        send_bounded(&mut socket, Message::Close(None)).await;
                        break;
                    }
                    Err(_) => break,
                }
            }
            incoming = socket.next() => {
                match incoming {
                    None => break,
                    Some(Ok(Message::Close(_))) => break,
                    Some(Ok(_)) => {
                        if !budget.admit() {
                            send_bounded(&mut socket, too_many_messages()).await;
                            break;
                        }
                    }
                    // Includes a message over `CLIENT_MESSAGE_MAX`.
                    Some(Err(_)) => break,
                }
            }
            _ = heartbeat.tick() => {
                if !send_bounded(&mut socket, Message::Text(CHART_HEARTBEAT_FRAME.into())).await {
                    break;
                }
            }
        }
    }
}

#[derive(Deserialize)]
struct BookParams {
    exchange: Option<String>,
    market: Option<String>,
    symbol: Option<String>,
}

/// Live order-book WebSocket. Identity is exchange/market/symbol only (no
/// timeframe); unsupported sources are rejected, never substituted. Frames are
/// snapshots plus chained deltas (see `orderbook` module docs).
async fn book_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Query(p): Query<BookParams>,
) -> impl IntoResponse {
    let symbol = orderbook::supported(
        p.exchange.as_deref().unwrap_or(""),
        p.market.as_deref().unwrap_or(""),
        p.symbol.as_deref().unwrap_or(""),
    );
    let Some(symbol) = symbol else {
        return (axum::http::StatusCode::BAD_REQUEST, "unsupported order-book source").into_response();
    };
    let Some(slot) = state.sockets.book.take() else {
        return sockets_full();
    };
    let guard = state.stop.track_socket();
    ws.max_message_size(CLIENT_MESSAGE_MAX)
        .max_frame_size(CLIENT_MESSAGE_MAX)
        .on_upgrade(move |socket| async move {
            let (_guard, _slot) = (guard, slot);
            book_ws(socket, state, symbol).await;
        })
        .into_response()
}

async fn book_ws(mut socket: WebSocket, state: Arc<AppState>, symbol: orderbook::BookKey) {
    let stopped = tokio::select! {
        biased;
        _ = state.stop.wait() => true,
        _ = deliver_book_frames(&mut socket, &state, symbol) => false,
    };
    if stopped {
        shutdown::close_socket(&mut socket).await;
    }
}

async fn deliver_book_frames(socket: &mut WebSocket, state: &AppState, symbol: orderbook::BookKey) {
    let mut sub = state.books.subscribe(symbol);
    sub.rx.mark_changed();
    // Rev last sent to THIS viewer (delta chain); per-viewer state is one u64.
    let mut sent: Option<u64> = None;
    let mut last_resync: Option<tokio::time::Instant> = None;
    let mut budget = ClientBudget::new();
    loop {
        let text = tokio::select! {
            changed = sub.rx.changed() => {
                if changed.is_err() { break }
                let f = sub.rx.borrow_and_update().clone();
                orderbook::wire_text(&f, &mut sent)
            }
            incoming = socket.recv() => {
                let message = match incoming {
                    // An error includes a message over `CLIENT_MESSAGE_MAX`.
                    None | Some(Ok(Message::Close(_))) | Some(Err(_)) => break,
                    Some(Ok(message)) => message,
                };
                if !budget.admit() {
                    send_bounded(socket, too_many_messages()).await;
                    break;
                }
                match message {
                    Message::Text(t) if orderbook::is_resync(t.as_str()) => {
                        sent = None;
                        if last_resync.is_some_and(|t| t.elapsed() < orderbook::RESYNC_MIN_GAP) { continue }
                        last_resync = Some(tokio::time::Instant::now());
                        let f = sub.rx.borrow().clone();
                        orderbook::wire_text(&f, &mut sent)
                    }
                    _ => continue,
                }
            }
        };
        // Bounded send: a stuck client is dropped, never queued.
        if !send_bounded(socket, Message::Text(text.into())).await {
            break;
        }
    }
    drop(sub);
}

// ==============================
// Engine
// ==============================

async fn binance_market_engine_loop(state: Arc<AppState>, market: Market) -> Result<()> {
    let exchange = Exchange::Binance;
    let mut attempt: u32 = 0;

    loop {
        if state.stop.is_stopping() {
            return Ok(());
        }
        let started = tokio::time::Instant::now();
        let res = run_binance_market_once(&state, market).await;
        if state.stop.is_stopping() {
            return shutdown::producer_result(res);
        }

        if let Err(e) = &res {
            mark_market_error(&state, exchange, market, &e.to_string()).await;
            if !is_clean_ws_end(&e.to_string()) {
                eprintln!("[{}:{}] engine error: {e}", exchange.as_str(), market.as_str());
            }
        }
        attempt = next_reconnect_attempt(attempt, &res, started.elapsed());

        let wait = backoff_with_jitter(attempt);
        eprintln!(
            "[{}:{}] reconnecting in {:.3}s (attempt={})",
            exchange.as_str(),
            market.as_str(),
            wait.as_secs_f64(),
            attempt
        );
        state.stop.sleep(wait).await;
    }
}

async fn coinbase_market_engine_loop(state: Arc<AppState>, market: Market) -> Result<()> {
    let exchange = Exchange::Coinbase;
    let mut attempt: u32 = 0;

    loop {
        if state.stop.is_stopping() {
            return Ok(());
        }
        let started = tokio::time::Instant::now();
        let res = run_coinbase_market_once(&state, market).await;
        if state.stop.is_stopping() {
            return shutdown::producer_result(res);
        }

        if let Err(e) = &res {
            mark_market_error(&state, exchange, market, &e.to_string()).await;
            if !is_clean_ws_end(&e.to_string()) {
                eprintln!("[{}:{}] engine error: {e}", exchange.as_str(), market.as_str());
            }
        }
        attempt = next_reconnect_attempt(attempt, &res, started.elapsed());

        let wait = backoff_with_jitter(attempt);
        eprintln!(
            "[{}:{}] reconnecting in {:.3}s (attempt={})",
            exchange.as_str(),
            market.as_str(),
            wait.as_secs_f64(),
            attempt
        );
        state.stop.sleep(wait).await;
    }
}

/// A session that stayed up this long proved the endpoint healthy, so its
/// eventual failure starts a fresh backoff sequence.
const HEALTHY_SESSION: Duration = Duration::from_secs(60);

/// Orderly socket end of any adapter (Binance/Coinbase spot `ws ended`, DRB perp).
fn is_clean_ws_end(message: &str) -> bool {
    message.contains("ws ended") || message == coinbase_perp::DRB_WS_ENDED
}

fn next_reconnect_attempt(attempt: u32, result: &Result<()>, ran_for: Duration) -> u32 {
    match result {
        Ok(()) => 0,
        Err(e) if is_clean_ws_end(&e.to_string()) || ran_for >= HEALTHY_SESSION => 0,
        Err(_) => attempt.saturating_add(1),
    }
}

async fn mark_market_error(state: &AppState, exchange: Exchange, market: Market, error: &str) {
    for ((source, source_market, _), shard) in state.shards.iter() {
        if *source == exchange && *source_market == market && !shard.recovery.read().await.needs_backfill() {
            *shard.stream_error.write().await = Some(error.to_owned());
        }
    }
}

#[cfg(test)]
#[test]
fn new_usdc_stream_routes_without_panicking() {
    assert!(binance_market_stream_url(Market::SpotUsdc).unwrap().contains("btcusdc@aggTrade"));
    assert!(binance_market_stream_url(Market::UsdmUsdc).unwrap().contains("ethusdc@aggTrade"));
}

fn binance_market_stream_url(market: Market) -> Result<String> {
    let instruments = binance::market_symbols(market)?;
    let streams = instruments
        .iter()
        .map(|i| format!("{}@aggTrade", i.native_symbol.to_ascii_lowercase()))
        .collect::<Vec<_>>()
        .join("/");
    let base = match market {
        Market::Spot | Market::SpotUsdc => "wss://stream.binance.com:9443/stream",
        Market::Usdm | Market::UsdmUsdc => "wss://fstream.binance.com/market/stream",
        Market::Coinm => "wss://dstream.binance.com/stream",
        Market::Usdc => anyhow::bail!("Coinbase USDC is not a Binance gateway"),
    };
    Ok(format!("{base}?streams={streams}"))
}

async fn run_binance_market_once(state: &AppState, market: Market) -> Result<()> {
    let url = binance_market_stream_url(market)?;
    state.stop.interruptible(binance::validate_market_metadata(market)).await?;
    println!("[binance:{}] Connecting to: {}", market.as_str(), url);

    let (ws_stream, _resp) = state.stop.interruptible(connect_async(&url)).await?;
    let (write, read) = ws_stream.split();

    binance::run_binance_market_engine(state, market, write, read).await
}

async fn run_coinbase_market_once(state: &Arc<AppState>, market: Market) -> Result<()> {
    let url = match market {
        Market::Spot => "wss://ws-feed.exchange.coinbase.com",
        Market::Usdc => "wss://streams.drb.coinbase.com/ws/api/v2",
        Market::Usdm => return Err(anyhow::anyhow!("retired Coinbase INTX feed must not run")),
        Market::Coinm => return Err(anyhow::anyhow!("Coinbase does not support coin-m market")),
        Market::SpotUsdc | Market::UsdmUsdc => {
            return Err(anyhow::anyhow!("Binance USDC market is not a Coinbase source"))
        }
    };
    println!("[coinbase:{}] Connecting to: {}", market.as_str(), url);

    let (ws_stream, _resp) = state.stop.interruptible(connect_async(url)).await?;
    let (write, read) = ws_stream.split();

    match market {
        Market::Spot => coinbase::run_coinbase_spot_market_engine(state.clone(), write, read).await,
        Market::Usdc => coinbase_perp::run_coinbase_perp_market_engine(state.clone(), write, read).await,
        Market::Usdm => Err(anyhow::anyhow!("retired Coinbase INTX feed must not run")),
        Market::Coinm => Err(anyhow::anyhow!("Coinbase does not support coin-m market")),
        Market::SpotUsdc | Market::UsdmUsdc => Err(anyhow::anyhow!("Binance USDC market is not a Coinbase source")),
    }
}

fn make_live_bar(agg: &aggregator::BucketAgg, tf: Tf, ts_ms: i64, current_cvd: f64) -> Bar {
    let tf_ms = tf.ms();
    let bucket_id = ts_ms / tf_ms;
    let end_sec = ((bucket_id + 1) * tf_ms - 1) / 1000;
    Bar {
        time: end_sec,
        price_open: agg.open_price,
        price_high: agg.high_price,
        price_low: agg.low_price,
        price_close: agg.last_price,
        aggregate_price_open: agg.open_price,
        aggregate_price_high: agg.high_price,
        aggregate_price_low: agg.low_price,
        aggregate_price_close: agg.last_price,
        delta_usdt: agg.delta_usdt,
        aggregate_delta_usdt: 0.0,
        cvd_usdt: current_cvd,
        aggregate_cvd_usdt: 0.0,
        buy_volume_base: agg.buy_volume_base,
        aggregate_buy_volume_base: 0.0,
        sell_volume_base: agg.sell_volume_base,
        aggregate_sell_volume_base: 0.0,
        buy_volume_usdt: agg.buy_volume_usdt,
        aggregate_buy_volume_usdt: 0.0,
        sell_volume_usdt: agg.sell_volume_usdt,
        aggregate_sell_volume_usdt: 0.0,
        quality: None,
        trades: agg.trades,
    }
}

pub async fn flush_second(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    a1: &mut aggregator::BucketAgg,
    a5: &mut aggregator::BucketAgg,
    a15: &mut aggregator::BucketAgg,
    a30: &mut aggregator::BucketAgg,
    a1h: &mut aggregator::BucketAgg,
    cvd_closed_usdt: &mut f64,
    snap: &aggregator::SecSnapshot,
) {
    let ts_ms_flush = snap.sec * 1000 + 999;
    let mut closed = Vec::new();
    let mut live = Vec::with_capacity(5);
    let mut current_cvd = *cvd_closed_usdt;
    for (tf, bucket) in [(Tf::M1, a1), (Tf::M5, a5), (Tf::M15, a15), (Tf::M30, a30), (Tf::H1, a1h)] {
        if let Some(mut bar) = aggregator::push_bucket(
            bucket,
            tf,
            ts_ms_flush,
            snap.open_price,
            snap.high_price,
            snap.low_price,
            snap.last_price,
            snap.delta_usdt,
            snap.buy_volume_base,
            snap.sell_volume_base,
            snap.buy_volume_usdt,
            snap.sell_volume_usdt,
            snap.trades,
        ) {
            if tf == Tf::M1 {
                *cvd_closed_usdt += bar.delta_usdt;
            }
            bar.cvd_usdt = *cvd_closed_usdt;
            closed.push((tf, bar));
        }
        if tf == Tf::M1 {
            current_cvd = *cvd_closed_usdt + bucket.delta_usdt;
        }
        live.push((tf, make_live_bar(bucket, tf, ts_ms_flush, current_cvd)));
    }
    let _enqueued = enqueue_closed(state, exchange, market, symbol, &closed).await;
    #[cfg(test)]
    if _enqueued > 0 {
        persistence::failpoint::hit(persistence::failpoint::Stage::AfterOutboxCommitBeforePublish).await;
    }
    for (tf, bar) in closed {
        push_publish(state, exchange, market, symbol, tf, bar).await;
    }
    for (tf, bar) in live {
        broadcast_live_payload(state, exchange, market, symbol, tf, bar).await;
    }
}

/// Makes closed bars durable before they are published; returns how many
/// entered the outbox.
///
/// The caller holds its source's engine lock, so this decides how long that
/// source stops ingesting. Two failures, two reactions:
///
/// * The outbox cannot take the batch now (full, or its file failed): wait and
///   offer the same bars again. Nothing is discarded; ingestion of this source
///   pauses until persistence catches up.
/// * A bar can never enter it (a non-finite number): offering it again would
///   pause the source forever. It is left out, counted and logged, and
///   publication then marks its bucket invalid, as for any non-renderable bar.
///   The others of the batch are stored. A source that produced such a bar can
///   no longer vouch for its running totals (a non-finite cumulative delta
///   stays non-finite), so it is taken out of service explicitly:
///   `needs_backfill`, with the reason. Its totals are left as they are, never
///   reset: a re-arm without a restart meets the same state and stops again,
///   and a restart seeds from the last stored bar.
pub(crate) async fn enqueue_closed(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    closed: &[(Tf, Bar)],
) -> usize {
    let mut pending = Vec::with_capacity(closed.len());
    let mut refused = 0;
    for (tf, bar) in closed {
        let candidate = persistence::PendingBar::new(exchange, market, symbol, *tf, bar);
        match candidate.refusal() {
            None => pending.push(candidate),
            Some(reason) => {
                refused += 1;
                eprintln!(
                    "closed bar left out of the outbox ({} {} {} {} time={}): {reason}; its bucket is published as invalid",
                    exchange.as_str(),
                    market.as_str(),
                    symbol.as_str(),
                    tf.as_str(),
                    bar.time
                );
            }
        }
    }
    if refused > 0 {
        state.outbox.note_refused(refused);
        recovery::reject_source(
            state,
            exchange,
            market,
            symbol,
            format!(
                "{refused} closed bar(s) at {} had a non-finite value and were not stored; continuity of this \
                 source cannot be guaranteed; restart to re-seed it from the last stored bar",
                closed.iter().map(|(_, bar)| bar.time).max().unwrap_or_default()
            ),
        )
        .await;
    }
    loop {
        match state.outbox.enqueue_batch(&pending).await {
            Ok(()) => return pending.len(),
            Err(persistence::EnqueueError::Unavailable(error)) => {
                eprintln!("outbox enqueue failed; ingestion paused without discarding bars: {error:#}");
                sleep(Duration::from_secs(1)).await;
            }
            // Not reachable while both sides ask `PendingBar::refusal`. Should
            // they ever disagree, this must still not become the endless retry.
            Err(persistence::EnqueueError::Refused(reason)) => {
                eprintln!("outbox refused a batch its caller admitted ({reason}); {} bars not stored", pending.len());
                state.outbox.note_refused(pending.len());
                return 0;
            }
        }
    }
}

async fn push_publish(state: &AppState, exchange: Exchange, market: Market, symbol: Symbol, tf: Tf, bar: Bar) {
    let sh = pick_shard(state, exchange, market, symbol);
    let (hist, tx) = sh.for_tf(tf);

    let mut bar = bar;
    apply_live_aggregates(state, exchange, market, symbol, tf, &mut bar).await;
    let mut published = sh.published_for(tf).lock().await;
    let mut h = hist.write().await;
    if !bar.is_renderable() {
        sh.mark_invalid(tf, bar.time);
        // Drop any earlier valid version of this bucket so neither the cache
        // nor live aggregation keeps it authoritative, then signal subscribers.
        h.retain(|b| b.time != bar.time);
        drop(h);
        invalidate_live_bucket(sh, tf, market, bar.time, &mut published).await;
        return;
    }
    sh.clear_invalid(tf, bar.time);
    if h.len() >= HISTORY_CAPACITY {
        if let Some(evicted) = h.pop_front() {
            sh.note_evicted(tf, &evicted);
        }
        if let Some(front) = h.front() {
            sh.prune_invalid_before(tf, front.time);
        }
    }
    h.push_back(bar.clone());
    drop(h);
    let action = {
        let mut live_bar = sh.live_bar_for_tf(tf).write().await;
        let action = if live_bar.as_ref().is_some_and(|live| live.time == bar.time) {
            WsAction::ReplaceLast
        } else {
            WsAction::Append
        };
        *live_bar = None;
        action
    };
    let rev = sh.rev.fetch_add(1, Ordering::AcqRel) + 1;
    *published = rev;
    sh.mark_validity(tf, bar.time, rev, true);
    let _ = tx.send(WsPayload::bar(rev, series_for_market(market), action, bar));
}

/// Shared invalidation path (caller holds the tf publication lock): clears a
/// same-time live bar and publishes a revision-bound, scope-keyed Invalidate.
async fn invalidate_live_bucket(sh: &Shard, tf: Tf, market: Market, time: i64, published: &mut u64) {
    {
        let mut live_bar = sh.live_bar_for_tf(tf).write().await;
        if live_bar.as_ref().is_some_and(|live| live.time == time) {
            *live_bar = None;
        }
    }
    let rev = sh.rev.fetch_add(1, Ordering::AcqRel) + 1;
    *published = rev;
    sh.mark_validity(tf, time, rev, false);
    let _ = sh.for_tf(tf).1.send(WsPayload::invalidate(rev, series_for_market(market), time));
}

async fn broadcast_live_payload(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    tf: Tf,
    bar: Bar,
) {
    let sh = pick_shard(state, exchange, market, symbol);
    let (_, tx) = sh.for_tf(tf);
    let mut bar = bar;
    apply_live_aggregates(state, exchange, market, symbol, tf, &mut bar).await;
    let mut published = sh.published_for(tf).lock().await;
    if !bar.is_renderable() {
        sh.mark_invalid(tf, bar.time);
        invalidate_live_bucket(sh, tf, market, bar.time, &mut published).await;
        return;
    }
    sh.clear_invalid(tf, bar.time);
    let action = {
        let mut live_bar = sh.live_bar_for_tf(tf).write().await;
        let action = if live_bar.as_ref().is_some_and(|live| live.time == bar.time) {
            WsAction::ReplaceLast
        } else {
            WsAction::Append
        };
        *live_bar = Some(bar.clone());
        action
    };
    let rev = sh.rev.fetch_add(1, Ordering::AcqRel) + 1;
    *published = rev;
    sh.mark_validity(tf, bar.time, rev, true);
    let _ = tx.send(WsPayload::bar(rev, series_for_market(market), action, bar));
}

pub fn parse_iso8601_to_ms(s: &str) -> Result<i64> {
    let dt: DateTime<Utc> = s.parse()?;
    Ok(dt.timestamp_millis())
}

fn backoff_with_jitter(attempt: u32) -> Duration {
    let exp = (1u64 << attempt.min(6)).min(60);
    let base = exp.max(1);
    let jitter_ms: u64 = rand::thread_rng().gen_range(0..=250);
    Duration::from_secs(base) + Duration::from_millis(jitter_ms)
}

#[cfg(test)]
mod drb_migration_tests;

#[cfg(test)]
mod init_db_migration_tests;

#[cfg(test)]
mod quality_tests;

#[cfg(test)]
mod producer_fixture_export;

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeSocket {
        out: futures::channel::mpsc::UnboundedSender<Message>,
        inc: futures::channel::mpsc::UnboundedReceiver<std::result::Result<Message, ()>>,
    }
    impl futures::Stream for FakeSocket {
        type Item = std::result::Result<Message, ()>;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            futures::Stream::poll_next(std::pin::Pin::new(&mut self.inc), cx)
        }
    }
    impl futures::Sink<Message> for FakeSocket {
        type Error = futures::channel::mpsc::SendError;
        fn poll_ready(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            futures::Sink::<Message>::poll_ready(std::pin::Pin::new(&mut self.out), cx)
        }
        fn start_send(mut self: std::pin::Pin<&mut Self>, item: Message) -> std::result::Result<(), Self::Error> {
            futures::Sink::<Message>::start_send(std::pin::Pin::new(&mut self.out), item)
        }
        fn poll_flush(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            futures::Sink::<Message>::poll_flush(std::pin::Pin::new(&mut self.out), cx)
        }
        fn poll_close(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            futures::Sink::<Message>::poll_close(std::pin::Pin::new(&mut self.out), cx)
        }
    }
    fn text_frame(frame: Option<Message>) -> String {
        match frame {
            Some(Message::Text(text)) => text.to_string(),
            other => panic!("expected text frame, got {other:?}"),
        }
    }

    /// Let the paused-clock delivery task run everything that is ready.
    async fn settle() {
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
    }

    fn no_frame(frames: &mut futures::channel::mpsc::UnboundedReceiver<Message>) -> bool {
        matches!(frames.try_recv(), Err(futures::channel::mpsc::TryRecvError::Empty))
    }

    #[tokio::test]
    async fn chart_ws_route_sends_heartbeats_on_a_quiet_socket() {
        let state = Arc::new(state().await);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = app_router(state.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let url = format!("ws://{addr}/ws?exchange=binance&market=spot&symbol=BTC&tf=1m&series={SPOT_SERIES}");
        let (mut socket, _) = connect_async(url).await.unwrap();
        let shard = pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
        tokio::time::timeout(Duration::from_secs(5), async {
            while shard.tx_1m.receiver_count() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        // The paused clock auto-advances to the next heartbeat deadline.
        tokio::time::pause();
        let frame = tokio::time::timeout(CHART_HEARTBEAT_EVERY * 4, socket.next()).await.unwrap().unwrap().unwrap();
        assert_eq!(frame.to_text().unwrap(), CHART_HEARTBEAT_FRAME);
        server.abort();
    }

    #[tokio::test]
    async fn chart_ws_heartbeats_when_idle_and_never_displaces_bar_frames() {
        let state = state().await;
        tokio::time::pause();
        let (tx, rx) = broadcast::channel::<WsPayload>(16);
        let (out, mut frames) = futures::channel::mpsc::unbounded();
        let (client, inc) = futures::channel::mpsc::unbounded();
        let task =
            tokio::spawn(async move { deliver_chart_frames(FakeSocket { out, inc }, &state, Symbol::Btc, rx).await });
        let start = tokio::time::Instant::now();
        settle().await;
        assert_eq!(CHART_HEARTBEAT_EVERY, Duration::from_secs(15));
        // Tokio's timer wheel has 1 ms resolution and may round a deadline up by
        // one tick, so assert against absolute boundaries: nothing at k*period - 1 ms,
        // exactly one heartbeat by k*period + 1 ms.
        let tick = Duration::from_millis(1);
        let advance_to = |at: tokio::time::Instant| tokio::time::advance(at - tokio::time::Instant::now());
        for k in 1..=2u32 {
            let due = start + CHART_HEARTBEAT_EVERY * k;
            advance_to(due - tick).await;
            settle().await;
            assert!(no_frame(&mut frames), "heartbeat {k} must not be sent before the configured period");
            advance_to(due + tick).await;
            settle().await;
            assert_eq!(text_frame(frames.try_recv().ok()), CHART_HEARTBEAT_FRAME);
            assert!(no_frame(&mut frames), "one heartbeat per period");
        }
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(CHART_HEARTBEAT_FRAME).unwrap(),
            serde_json::json!({"type":"heartbeat"})
        );

        // Normal frames keep their exact wire form.
        let first = WsPayload::invalidate(7, "spot", 1_700_000_040);
        tx.send(first.clone()).unwrap();
        assert_eq!(text_frame(frames.next().await), serde_json::to_string(&first).unwrap());

        // Frames queued when a heartbeat is also due are all delivered first.
        let queued =
            (8..11).map(|rev| WsPayload::invalidate(rev, "spot", 1_700_000_100 + rev as i64)).collect::<Vec<_>>();
        for payload in &queued {
            tx.send(payload.clone()).unwrap();
        }
        tokio::time::advance(CHART_HEARTBEAT_EVERY + tick).await;
        for payload in &queued {
            assert_eq!(text_frame(frames.next().await), serde_json::to_string(payload).unwrap());
        }
        assert_eq!(text_frame(frames.next().await), CHART_HEARTBEAT_FRAME);

        drop(client);
        task.await.unwrap();
    }

    #[test]
    fn reconnect_backoff_resets_for_every_clean_adapter_end() {
        let quick = Duration::from_secs(1);
        for clean in ["ws ended", coinbase_perp::DRB_WS_ENDED] {
            assert_eq!(next_reconnect_attempt(6, &Err(anyhow::anyhow!(clean)), quick), 0, "{clean}");
        }
        assert_eq!(next_reconnect_attempt(6, &Ok(()), quick), 0);
        assert_eq!(next_reconnect_attempt(2, &Err(anyhow::anyhow!("connection refused")), quick), 3);
        assert_eq!(next_reconnect_attempt(u32::MAX, &Err(anyhow::anyhow!("connection refused")), quick), u32::MAX);
        // An inactivity timeout is an error, but after a healthy session it starts over.
        let silent = || Err(anyhow::anyhow!("Coinbase spot ws inactivity timeout after 60s"));
        assert_eq!(next_reconnect_attempt(4, &silent(), quick), 5);
        assert_eq!(next_reconnect_attempt(4, &silent(), HEALTHY_SESSION), 0);
    }

    #[tokio::test]
    async fn single_scan_aggregates_match_reference_for_live_closed_and_future_sources() {
        let state = state().await;
        let shard = pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
        let mut other = bar(119, 42.0);
        other.buy_volume_base = 2.0;
        other.buy_volume_usdt = 200.0;
        other.delta_usdt = 200.0;
        other.price_open = 98.0;
        other.price_high = 105.0;
        other.price_low = 95.0;
        shard.hist_1m.write().await.push_back(other.clone());
        for live_time in [59, 119, 179] {
            other.time = live_time;
            other.cvd_usdt = 55.0;
            *shard.live_bar_for_tf(Tf::M1).write().await = Some(other.clone());
            let mut current = bar(119, 10.0);
            current.buy_volume_base = 1.0;
            current.delta_usdt = 100.0;
            let expected_cvd =
                aggregate_live_cvd(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &current).await;
            let expected_flow =
                aggregate_live_flow(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &current).await;
            let expected_ohlc =
                aggregate_live_ohlc(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &current)
                    .await
                    .unwrap();
            apply_live_aggregates(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &mut current).await;
            assert_eq!(current.aggregate_cvd_usdt, expected_cvd);
            assert_eq!(
                (
                    current.aggregate_delta_usdt,
                    current.aggregate_buy_volume_base,
                    current.aggregate_sell_volume_base,
                    current.aggregate_buy_volume_usdt,
                    current.aggregate_sell_volume_usdt
                ),
                expected_flow
            );
            assert_eq!(
                (
                    current.aggregate_price_open,
                    current.aggregate_price_high,
                    current.aggregate_price_low,
                    current.aggregate_price_close
                ),
                expected_ohlc
            );
        }
    }

    #[test]
    fn pagination_warmup_does_not_hide_older_rows() {
        let mut bars: Vec<_> = (1..=2000).map(|time| bar(time, 1.0)).collect();
        assert!(trim_history_page(&mut bars, 1600, None, false));
        assert_eq!(bars.len(), 1600);
        assert_eq!(bars[0].time, 401);
        let mut older: Vec<_> = (1..=400).map(|time| bar(time, 1.0)).collect();
        assert!(!trim_history_page(&mut older, 1600, None, false));
        // E4-P1: rows filtered as invalid still count as scanned; a raw scan
        // overflow means older rows exist even with fewer valid rows left.
        let mut filtered: Vec<_> = (1..=400).map(|time| bar(time, 1.0)).collect();
        assert!(trim_history_page(&mut filtered, 1600, None, true));
    }

    #[test]
    fn pagination_filters_context_by_time_after_invalid_rows_removed() {
        let mut bars = vec![bar(9, 1.0), bar(11, 2.0), bar(12, 3.0)];
        trim_history_page(&mut bars, 2, Some(10), true);
        assert_eq!(bars.iter().map(|bar| bar.time).collect::<Vec<_>>(), [11, 12]);
    }

    pub(crate) fn bar(time: i64, cvd: f64) -> Bar {
        Bar::from(models::BarRow {
            time,
            price_open: 100.0,
            price_high: 100.0,
            price_low: 100.0,
            price_close: 100.0,
            delta_usdt: 0.0,
            cvd_usdt: cvd,
            buy_volume_base: 0.0,
            sell_volume_base: 0.0,
            buy_volume_usdt: 0.0,
            sell_volume_usdt: 0.0,
            trades: 1,
        })
    }

    pub(crate) async fn state() -> AppState {
        let shards = Exchange::ALL
            .into_iter()
            .flat_map(|exchange| {
                get_market_symbol_pairs(exchange)
                    .into_iter()
                    .map(move |(market, symbol)| ((exchange, market, symbol), mk_shard()))
            })
            .collect();
        AppState {
            stop: crate::shutdown::Shutdown::new(),
            shards: Arc::new(shards),
            outbox: Arc::new(persistence::Outbox::memory().await),
            http: market_http_client().unwrap(),
            ready: AtomicBool::new(false),
            db: PgPoolOptions::new().connect_lazy("postgres://localhost/cvd_test").unwrap(),
            static_dir: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../static"),
            books: orderbook::BookHub::new(Arc::new(orderbook::BinanceFeed { http: market_http_client().unwrap() })),
            sockets: SocketLimits::default(),
        }
    }

    #[test]
    fn live_cvd_does_not_add_higher_timeframe_delta_twice() {
        let mut minute = aggregator::BucketAgg::new();
        minute.delta_usdt = 3.0;
        let mut higher = aggregator::BucketAgg::new();
        higher.delta_usdt = 13.0;
        let current_cvd = 110.0 + minute.delta_usdt;
        for tf in [Tf::M5, Tf::M15, Tf::M30, Tf::H1] {
            let live = make_live_bar(&higher, tf, 61_999, current_cvd);
            assert_eq!(live.cvd_usdt, 113.0);
            assert_eq!(live.delta_usdt, 13.0);
        }
        assert_eq!(make_live_bar(&minute, Tf::M1, 61_999, current_cvd).cvd_usdt, 113.0);
    }

    #[tokio::test]
    async fn aggregate_cvd_includes_other_live_sources_but_not_future_bars() {
        let state = state().await;
        let other = pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
        other.hist_1m.write().await.push_back(bar(59, 100.0));
        *other.live_bar_1m.write().await = Some(bar(119, 113.0));
        let current = bar(119, 20.0);
        assert_eq!(
            aggregate_live_cvd(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &current).await,
            133.0
        );
        *other.live_bar_1m.write().await = Some(bar(179, 150.0));
        assert_eq!(
            aggregate_live_cvd(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &current).await,
            120.0
        );
    }

    /// Startup race (hydrate_all_shards runs after spawn_market_engines): a
    /// live renderable bucket already in memory outranks a same-time DB row
    /// that is non-renderable (merge_history precedence). The stale DB row
    /// must not leave an invalid mark against the kept canonical bar.
    #[tokio::test]
    async fn hydration_same_time_db_invalid_vs_memory_valid_follows_memory() {
        let state = state().await;
        let (ex, m, s) = (Exchange::Binance, Market::Spot, Symbol::Btc);
        let sh = pick_shard(&state, ex, m, s);
        push_publish(&state, ex, m, s, Tf::M1, bar(119, 10.0)).await;
        let mut db_bad = bar(119, 99.0);
        db_bad.price_close = f64::NAN;
        let mut db_bad_other = bar(59, 98.0);
        db_bad_other.delta_usdt = f64::INFINITY;
        install_history(&state, ex, m, s, Tf::M1, VecDeque::from(vec![db_bad_other, db_bad])).await;
        let h: Vec<_> = sh.hist_1m.read().await.iter().map(|b| (b.time, b.cvd_usdt)).collect();
        assert_eq!(h, vec![(119, 10.0)], "memory bar kept; invalid DB rows dropped");
        // positive: memory-backed time carries no invalid mark; negative
        // control: DB-only invalid row (59) is still recorded fail-closed.
        assert_eq!(sh.invalid_times_for(Tf::M1), vec![59]);
        // negative control: renderable DB row at same time is also outranked
        install_history(&state, ex, m, s, Tf::M1, VecDeque::from(vec![bar(119, 77.0)])).await;
        assert_eq!(sh.hist_1m.read().await.back().map(|b| b.cvd_usdt), Some(10.0));
        assert_eq!(sh.invalid_times_for(Tf::M1), vec![59]);
    }

    /// V1 producer validity (formerly KNOWN-RED). A same-time correction that
    /// becomes non-renderable must evict the stale valid bucket and emit an
    /// exact, revision-bound Invalidate; a later valid version repairs it.
    #[tokio::test]
    async fn live_invalid_same_time_correction_is_signalled() {
        let state = state().await;
        let sh = pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
        let other = pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
        let mut other_rx = other.tx_1m.subscribe();
        let mut rx = sh.tx_1m.subscribe();
        push_publish(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, bar(59, 9.0)).await;
        push_publish(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, bar(119, 10.0)).await;
        let f0 = rx.try_recv().unwrap();
        let f1 = rx.try_recv().unwrap();
        assert!(matches!(f1.action, WsAction::Append) && f1.bar.as_ref().unwrap().time == 119);
        let mut bad = bar(119, 11.0);
        bad.price_close = f64::NAN;
        push_publish(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, bad).await;
        assert_eq!(sh.invalid_times_for(Tf::M1), vec![119], "poison recorded");
        assert!(!sh.hist_1m.read().await.iter().any(|b| b.time == 119), "stale valid bucket evicted");
        assert!(sh.hist_1m.read().await.iter().any(|b| b.time == 59), "unaffected bucket kept");
        let inv = rx.try_recv().expect("invalidation frame");
        assert!(matches!(inv.action, WsAction::Invalidate));
        assert_eq!(inv.invalid_time, Some(119));
        assert!(inv.bar.is_none());
        assert_eq!(inv.rev, f1.rev + 1, "revision-bound");
        assert!(f0.rev < f1.rev);
        let json = serde_json::to_value(&inv).unwrap();
        assert_eq!(
            json,
            serde_json::json!({"rev": inv.rev, "series": SPOT_SERIES, "action": "invalidate", "invalid_time": 119, "epoch": producer_epoch()})
        );
        let healthy = serde_json::to_value(&f1).unwrap();
        assert!(
            healthy.get("invalid_time").is_none() && healthy["bar"]["time"] == 119 && healthy["action"] == "append"
        );
        assert!(rx.try_recv().is_err(), "exactly one frame");
        assert!(other_rx.try_recv().is_err(), "other source scope untouched");
        assert!(other.invalid_times_for(Tf::M1).is_empty());
        // live (open) bucket invalidation clears the stale live bar too
        broadcast_live_payload(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, bar(179, 12.0)).await;
        let live = rx.try_recv().unwrap();
        let mut bad_live = bar(179, 13.0);
        bad_live.delta_usdt = f64::INFINITY;
        broadcast_live_payload(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, bad_live).await;
        let inv2 = rx.try_recv().unwrap();
        assert!(
            matches!(inv2.action, WsAction::Invalidate) && inv2.invalid_time == Some(179) && inv2.rev == live.rev + 1
        );
        assert!(sh.live_bar_1m.read().await.is_none(), "stale live bar cleared");
        // valid repair: later rev, clears poison for that time only, re-appends
        push_publish(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, bar(119, 14.0)).await;
        let rep = rx.try_recv().unwrap();
        assert!(matches!(rep.action, WsAction::Append));
        assert_eq!(rep.bar.as_ref().unwrap().time, 119);
        assert_eq!(rep.rev, inv2.rev + 1);
        assert_eq!(sh.invalid_times_for(Tf::M1), vec![179]);
        assert!(sh.hist_1m.read().await.iter().any(|b| b.time == 119));
    }
}

#[cfg(test)]
mod aggregate_sql_tests {
    use super::*;

    const REGRESSION_SCRIPT: &str = include_str!("../scripts/aggregate_sql_regression.sql");
    const QUERIES: [(&str, &str); 4] = [
        ("seed", AGGREGATE_SEED_SQL),
        ("interval", AGGREGATE_CVD_INTERVAL_SQL),
        ("flow", AGGREGATE_FLOW_SQL),
        ("boot", BOOT_CVD_SEED_SQL),
    ];

    #[test]
    fn active_pairs_are_exactly_the_active_storage_keys() {
        let (exchanges, markets) = active_market_pairs();
        assert_eq!(exchanges.len(), markets.len());
        let joined: Vec<String> = exchanges.iter().zip(&markets).map(|(e, m)| format!("{e}:{m}")).collect();
        assert_eq!(joined, active_market_keys());
        assert!(!joined.contains(&"coinbase:usdm".to_string()), "retired INTX pair stays excluded");
        // binance x usdc would only appear through an exchange/market Cartesian match.
        assert!(!joined.contains(&"binance:usdc".to_string()));
    }

    #[test]
    fn boot_seed_triples_cover_each_active_source_once_in_legacy_order() {
        let mut sources: Vec<(Exchange, Market, Symbol)> =
            types::INSTRUMENTS.iter().map(|i| (i.exchange, i.market, i.symbol)).collect();
        sources.push(sources[0]);
        sources.push((Exchange::Coinbase, Market::Usdm, Symbol::Btc));
        sources.push((Exchange::Binance, Market::Usdc, Symbol::Btc));
        let (exchanges, markets, symbols) = boot_seed_triples(sources.iter());
        let triples: Vec<(String, String, String)> =
            exchanges.into_iter().zip(markets).zip(symbols).map(|((e, m), s)| (e, m, s)).collect();
        assert_eq!(triples.len(), types::INSTRUMENTS.len());
        let mut sorted = triples.clone();
        sorted.sort();
        assert_eq!(triples, sorted);
        for i in types::INSTRUMENTS {
            let key = (i.exchange.as_str().to_string(), i.market.as_str().to_string(), i.symbol.as_str().to_string());
            assert!(triples.contains(&key), "{key:?}");
        }
        assert!(!triples.iter().any(|(e, m, _)| (e.as_str(), m.as_str()) == ("coinbase", "usdm")));
        assert!(!triples.iter().any(|(e, m, _)| (e.as_str(), m.as_str()) == ("binance", "usdc")));
    }

    #[test]
    fn aggregate_sql_joins_exact_pairs_on_the_primary_key_prefix() {
        for (name, sql) in QUERIES {
            assert!(!sql.contains("||"), "{name}: concatenated keys defeat the primary key");
            assert!(!sql.contains("DISTINCT ON"), "{name}: seeds must use LATERAL LIMIT 1");
            assert!(sql.contains("unnest("), "{name}: keys must be paired arrays");
            assert!(sql.contains("b.exchange = k.exchange AND b.market = k.market"), "{name}");
        }
        for sql in [AGGREGATE_SEED_SQL, BOOT_CVD_SEED_SQL] {
            assert!(sql.contains("CROSS JOIN LATERAL"));
            assert!(sql.contains("ORDER BY b.time DESC\n    LIMIT 1"));
        }
        assert!(BOOT_CVD_SEED_SQL.contains("b.symbol = k.symbol AND b.tf = '1m'"));
    }

    #[test]
    fn seed_time_sql_mirrors_the_seed_lateral_shape() {
        let sql = AGGREGATE_SEED_TIME_SQL;
        assert!(sql.contains("CROSS JOIN LATERAL"));
        assert!(sql.contains("ORDER BY b.time DESC\n    LIMIT 1"));
        assert!(sql.contains("b.exchange = k.exchange AND b.market = k.market"));
        assert!(sql.contains("b.time < $4"), "strictly before the page, like the CVD seed");
    }

    fn observed(sources: &[(&str, &str, Option<i64>)]) -> Bar {
        let mut b = tests::bar(119, 1.0);
        b.quality = Some(quality::BarQuality::observe(
            Symbol::Btc,
            MarketCategory::Spot,
            119,
            sources.iter().map(|&(e, m, t)| (Exchange::from_str(e).unwrap(), Market::from_str(m), t)).collect(),
            200_000,
        ));
        b
    }

    fn cov(rows: &[(&str, &str, i64)]) -> SourceCoverage {
        rows.iter().map(|&(e, m, t)| (storage_source(e, m).unwrap(), t)).collect()
    }

    #[test]
    fn db_aggregate_replaces_snapshot_only_with_source_time_coverage() {
        let snap = observed(&[
            ("binance", "spot", Some(119)),
            ("coinbase", "spot", Some(119)),
            ("binance", "spot_usdc", Some(59)),
        ]);
        // B seen live in the bucket but not committed: less complete, keep snapshot.
        assert!(!db_aggregate_covers_snapshot(
            &snap,
            Some(&cov(&[("binance", "spot", 119), ("binance", "spot_usdc", 59)]))
        ));
        // B committed only up to an older bucket: still less complete.
        assert!(!db_aggregate_covers_snapshot(
            &snap,
            Some(&cov(&[("binance", "spot", 119), ("coinbase", "spot", 59), ("binance", "spot_usdc", 59)]))
        ));
        // Carried source C committed older than the snapshot saw it: less complete.
        assert!(!db_aggregate_covers_snapshot(
            &snap,
            Some(&cov(&[("binance", "spot", 119), ("coinbase", "spot", 119), ("binance", "spot_usdc", -1)]))
        ));
        // No coverage at all for the row: fail toward the snapshot.
        assert!(!db_aggregate_covers_snapshot(&snap, None));
        // Every observed source committed at/after its observed time: DB wins (late final).
        assert!(db_aggregate_covers_snapshot(
            &snap,
            Some(&cov(&[("binance", "spot", 119), ("coinbase", "spot", 119), ("binance", "spot_usdc", 59)]))
        ));
        assert!(db_aggregate_covers_snapshot(
            &snap,
            Some(&cov(&[("binance", "spot", 119), ("coinbase", "spot", 119), ("binance", "spot_usdc", 119)]))
        ));
        // A source the snapshot never saw does not block the DB recompute.
        let partial = observed(&[("binance", "spot", Some(119))]);
        assert!(db_aggregate_covers_snapshot(&partial, Some(&cov(&[("binance", "spot", 119)]))));
        // Rehydrated bar (no observations): DB recompute is authoritative.
        let mut rehydrated = tests::bar(119, 1.0);
        rehydrated.quality = None;
        assert!(db_aggregate_covers_snapshot(&rehydrated, None));
    }

    #[test]
    fn regression_script_runs_the_shipped_sql_verbatim() {
        for (name, sql) in QUERIES {
            assert!(REGRESSION_SCRIPT.contains(sql.trim()), "{name} drifted from scripts/aggregate_sql_regression.sql");
        }
    }
}

#[cfg(test)]
mod build_info_tests {
    use super::*;

    #[tokio::test]
    async fn meta_says_what_is_running() {
        let response = meta().await.into_response();
        let bytes = axum::body::to_bytes(response.into_body(), 100_000).await.unwrap();
        let meta: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(meta["version"], env!("CARGO_PKG_VERSION"));
        // A build that was not told its commit says so instead of guessing; the
        // image build is told, and its smoke test checks the value.
        // Whatever this test build was given: a commit id is reported, anything
        // else (nothing, or a value of another shape) is not.
        let lower_hex =
            |commit: &str| commit.len() == 40 && commit.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        match option_env!("CVD_GIT_COMMIT") {
            Some(commit) if lower_hex(commit) => assert_eq!(meta["commit"], commit),
            _ => assert!(meta["commit"].is_null(), "{}", meta["commit"]),
        }
        // What the page reads is unchanged.
        assert!(meta["instruments"].as_array().is_some_and(|list| !list.is_empty()));
    }

    #[test]
    fn only_a_full_commit_id_is_reported_as_one() {
        const FULL: &str = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(commit_of(Some(FULL)), Some(FULL));
        for other in [
            "",
            "unknown",
            "0123456",
            "0123456789ABCDEF0123456789ABCDEF01234567",
            "0123456789abcdef0123456789abcdef0123456g",
        ] {
            assert_eq!(commit_of(Some(other)), None, "{other:?}");
        }
        assert_eq!(commit_of(None), None);
    }
}
