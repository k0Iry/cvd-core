//! Live order-book plugin contract (`OP_BOOK`), browser WASM only.
//!
//! The trusted server owns the exchange book; the browser host hands a
//! bounded, validated, read-only [`BookSnapshot`] of ONE source to a book
//! plugin, which returns declarative [`PriceLevels`] rows for the generic
//! price-level panel. Only `live` books are ever handed to plugins: syncing,
//! stale or failed books are withdrawn by the host, never computed.
//!
//! Book plugins (an [`crate::Indicator`] with `type Domain = Book`) export
//! the same `cvd-wasm` v1 functions as bar plugins; the descriptor declares the `order_book`
//! input and one `price_levels` output. Bar plugins are untouched.
//!
//! A descriptor may additionally declare `context.book_delta`. After a
//! successful full `OP_BOOK` the host may then send `OP_BOOK_UPDATE` with a
//! [`BookDelta`] against the last accepted book. Host and SDK each keep that
//! one book as basis and validate every delta independently; any error drops
//! the basis, and only a new full `OP_BOOK` restores it.

use crate::model::{codes, PluginError};
use serde::{Deserialize, Deserializer, Serialize};

/// Maximum levels per side in a snapshot handed to a plugin (Binance spot
/// REST depth is 5000/side).
pub const MAX_BOOK_LEVELS: usize = 5000;
/// Maximum patches per side in a [`BookDelta`]: enough to delete every level
/// of a full side and insert as many new ones.
pub const MAX_BOOK_DELTA_LEVELS: usize = 2 * MAX_BOOK_LEVELS;
/// Maximum rows a plugin may return.
pub const MAX_PRICE_LEVEL_ROWS: usize = 400;

/// Single exchange/market/symbol identity; never an aggregate.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct BookSource {
    pub exchange: String,
    pub market: String,
    pub symbol: String,
}

/// Price range inside which the book is complete (from the exchange snapshot
/// depth). Levels outside it are unknown, not zero.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct BookCoverage {
    pub bid_floor: f64,
    pub ask_ceiling: f64,
}

/// Body of `OP_BOOK`. `bids` best (highest) first, `asks` best (lowest) first;
/// each level is `[price, quantity_in_base_units]`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BookSnapshot {
    pub source: BookSource,
    /// Base and quote asset of the instrument (e.g. `BTC`, `USDT`).
    pub base: String,
    pub quote: String,
    /// Server sync generation (changes on every resync/reconnect).
    pub generation: u64,
    /// Opaque book revision, scoped to (`source`, `generation`): the upstream
    /// update id when the venue provides one, otherwise a server-internal
    /// per-generation revision. Compare only within one source+generation;
    /// never do arithmetic across sources or generations.
    pub seq: u64,
    /// Exchange event time (unix ms) of the last applied event.
    pub exchange_time_ms: i64,
    pub bids: Vec<[f64; 2]>,
    pub asks: Vec<[f64; 2]>,
    pub coverage: BookCoverage,
    /// Official exchange price increment of this source's native instrument
    /// as an exact positive decimal string (e.g. `"0.1"`). Present only when
    /// the descriptor opted in (`context.book: ["tick_size"]`) and the server
    /// holds current uniform venue metadata; absent = unknown. Never guessed
    /// and never derived from observed level spacing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tick_size: Option<String>,
}

/// Wire form of an `OP_BOOK` body: [`BookSnapshot`] plus a `base_seq` sentinel.
/// Decoded directly (no `flatten` buffering); other unknown keys stay ignored.
#[derive(Deserialize)]
struct FullBookBody {
    source: BookSource,
    base: String,
    quote: String,
    generation: u64,
    seq: u64,
    exchange_time_ms: i64,
    bids: Vec<[f64; 2]>,
    asks: Vec<[f64; 2]>,
    coverage: BookCoverage,
    #[serde(default)]
    tick_size: Option<String>,
    #[serde(default, deserialize_with = "refuse_base_seq")]
    base_seq: (),
}

/// Runs only when the key is present, whatever its value (including `null`).
fn refuse_base_seq<'de, D: Deserializer<'de>>(_: D) -> Result<(), D::Error> {
    Err(serde::de::Error::custom("base_seq is not part of a full book"))
}

/// Decode an `OP_BOOK` body, shared by SDK and browser host. A body carrying
/// `base_seq` is a [`BookDelta`]: with positive quantities on both sides it
/// would otherwise pass as a complete book and become a corrupt basis. The
/// result still needs [`BookSnapshot::check`] and [`check_book_meta`].
pub fn decode_full_book(body: &[u8]) -> Result<BookSnapshot, PluginError> {
    let FullBookBody {
        source,
        base,
        quote,
        generation,
        seq,
        exchange_time_ms,
        bids,
        asks,
        coverage,
        tick_size,
        base_seq: (),
    } = serde_json::from_slice(body).map_err(|_| bad("malformed book body"))?;
    Ok(BookSnapshot { source, base, quote, generation, seq, exchange_time_ms, bids, asks, coverage, tick_size })
}

/// Exact positive decimal (`digits[.digits]`, no sign/exponent, <= 32 bytes).
pub fn valid_tick_size(s: &str) -> bool {
    let (i, f) = match s.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (s, None),
    };
    s.len() <= 32
        && !i.is_empty()
        && i.bytes().all(|b| b.is_ascii_digit())
        && f.is_none_or(|f| !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()))
        && s.bytes().any(|b| (b'1'..=b'9').contains(&b))
}

/// Opt-in admission: metadata the descriptor did not declare is refused, so
/// pre-tick modules (possibly strict decoders) only ever see the old body.
pub fn check_book_meta(declared: &[crate::model::BookMetaField], b: &BookSnapshot) -> Result<(), PluginError> {
    if b.tick_size.is_some() && !declared.contains(&crate::model::BookMetaField::TickSize) {
        return Err(bad("tick_size supplied to an indicator that did not declare it"));
    }
    Ok(())
}

fn bad(m: &str) -> PluginError {
    PluginError::invalid_input(m.to_string())
}

impl BookSnapshot {
    pub fn best_bid(&self) -> Option<f64> {
        self.bids.first().map(|l| l[0])
    }
    pub fn best_ask(&self) -> Option<f64> {
        self.asks.first().map(|l| l[0])
    }
    /// Numeric tick (after [`Self::check`]); `None` when absent.
    pub fn tick_size_f64(&self) -> Option<f64> {
        self.tick_size.as_deref().and_then(|s| s.parse().ok())
    }

    /// Canonical admission shared by SDK and browser host.
    pub fn check(&self) -> Result<(), PluginError> {
        let s = &self.source;
        for t in [&s.exchange, &s.market, &s.symbol, &self.base, &self.quote] {
            if t.is_empty() || t.len() > 16 || !t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                return Err(bad("invalid book identity"));
            }
        }
        if self.bids.is_empty() || self.asks.is_empty() {
            return Err(bad("book side is empty"));
        }
        if self.bids.len() > MAX_BOOK_LEVELS || self.asks.len() > MAX_BOOK_LEVELS {
            return Err(bad("too many book levels"));
        }
        let ok = |l: &[f64; 2]| l[0].is_finite() && l[0] > 0.0 && l[1].is_finite() && l[1] > 0.0;
        if !self.bids.iter().all(ok) || !self.asks.iter().all(ok) {
            return Err(bad("book level must have positive finite price and quantity"));
        }
        if self.bids.windows(2).any(|w| w[0][0] <= w[1][0]) || self.asks.windows(2).any(|w| w[0][0] >= w[1][0]) {
            return Err(bad("book levels are not strictly ordered"));
        }
        if self.bids[0][0] >= self.asks[0][0] {
            return Err(bad("book is crossed"));
        }
        let c = self.coverage;
        if !(c.bid_floor.is_finite() && c.ask_ceiling.is_finite() && c.bid_floor > 0.0 && c.bid_floor < c.ask_ceiling)
            || self.bids.last().is_some_and(|l| l[0] < c.bid_floor)
            || self.asks.last().is_some_and(|l| l[0] > c.ask_ceiling)
        {
            return Err(bad("book levels outside declared coverage"));
        }
        if self.exchange_time_ms <= 0 {
            return Err(bad("invalid book time"));
        }
        if self.tick_size.as_deref().is_some_and(|t| !valid_tick_size(t)) {
            return Err(bad("tick_size must be an exact positive decimal"));
        }
        Ok(())
    }
}

/// Body of `OP_BOOK_UPDATE`: the change from the last accepted book (`base_seq`)
/// to `seq`. Identity, generation and tick size must equal the basis; coverage
/// and time are the new book's values.
///
/// `bids`/`asks` are absolute patches `[price, quantity_in_base_units]`, best
/// first and unique per side. A positive quantity inserts or replaces the
/// level, `0` deletes an existing one. Either or both sides may be empty.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BookDelta {
    pub source: BookSource,
    pub base: String,
    pub quote: String,
    pub generation: u64,
    /// [`BookSnapshot::seq`] of the book this delta applies to.
    pub base_seq: u64,
    /// Revision of the resulting book; greater than `base_seq`, not
    /// necessarily consecutive.
    pub seq: u64,
    pub exchange_time_ms: i64,
    pub bids: Vec<[f64; 2]>,
    pub asks: Vec<[f64; 2]>,
    pub coverage: BookCoverage,
    /// As [`BookSnapshot::tick_size`]; must equal the basis, including absence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tick_size: Option<String>,
}

impl BookDelta {
    /// Apply to `prev`, returning the validated new book. One linear merge per
    /// side; `prev` is never modified.
    pub fn apply(&self, prev: &BookSnapshot) -> Result<BookSnapshot, PluginError> {
        if self.source != prev.source || self.base != prev.base || self.quote != prev.quote {
            return Err(bad("book delta identity differs from its basis"));
        }
        if self.tick_size != prev.tick_size {
            return Err(bad("book delta tick_size differs from its basis"));
        }
        if self.generation != prev.generation {
            return Err(PluginError::new(codes::STALE_GENERATION, "book delta generation differs from its basis"));
        }
        if self.base_seq != prev.seq {
            return Err(PluginError::new(codes::SEQUENCE_GAP, "book delta base_seq differs from its basis"));
        }
        if self.seq <= self.base_seq {
            return Err(bad("book delta seq must be greater than base_seq"));
        }
        let next = BookSnapshot {
            source: self.source.clone(),
            base: self.base.clone(),
            quote: self.quote.clone(),
            generation: self.generation,
            seq: self.seq,
            exchange_time_ms: self.exchange_time_ms,
            bids: merge_side(&prev.bids, &self.bids, |a, b| a > b)?,
            asks: merge_side(&prev.asks, &self.asks, |a, b| a < b)?,
            coverage: self.coverage,
            tick_size: self.tick_size.clone(),
        };
        next.check()?;
        Ok(next)
    }
}

/// Merge one side; `better(a, b)` is true when price `a` precedes price `b`.
fn merge_side(
    prev: &[[f64; 2]],
    patch: &[[f64; 2]],
    better: fn(f64, f64) -> bool,
) -> Result<Vec<[f64; 2]>, PluginError> {
    if patch.len() > MAX_BOOK_DELTA_LEVELS {
        return Err(bad("too many book delta levels"));
    }
    if !patch.iter().all(|l| l[0].is_finite() && l[0] > 0.0 && l[1].is_finite() && l[1] >= 0.0) {
        return Err(bad("book delta level must have positive finite price and non-negative finite quantity"));
    }
    if patch.windows(2).any(|w| !better(w[0][0], w[1][0])) {
        return Err(bad("book delta levels are not strictly ordered"));
    }
    let mut out = Vec::with_capacity((prev.len() + patch.len()).min(MAX_BOOK_LEVELS));
    let mut rest = prev.iter().peekable();
    for p in patch {
        while let Some(l) = rest.next_if(|l| better(l[0], p[0])) {
            out.push(*l);
        }
        let existed = rest.next_if(|l| l[0] == p[0]).is_some();
        if p[1] > 0.0 {
            out.push(*p);
        } else if !existed {
            return Err(bad("book delta deletes a missing level"));
        }
    }
    out.extend(rest.copied());
    Ok(out)
}

/// One output row: resting quantity at (or grouped into) `price`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct PriceLevelRow {
    pub price: f64,
    pub bid: f64,
    pub ask: f64,
}

/// `OP_BOOK` / `OP_BOOK_UPDATE` result. Rows strictly descending by price; `unit` labels the
/// quantity columns (e.g. `BTC` or `USDT`); `best_bid`/`best_ask` must echo
/// the input book so the panel can draw the spread line.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PriceLevels {
    pub unit: String,
    pub best_bid: f64,
    pub best_ask: f64,
    pub rows: Vec<PriceLevelRow>,
}

impl PriceLevels {
    pub fn validate(&self, input: &BookSnapshot) -> Result<(), PluginError> {
        let out = |m: &str| PluginError::new(codes::INVALID_OUTPUT, m.to_string());
        if self.unit.is_empty() || self.unit.len() > 16 || !self.unit.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(out("invalid unit label"));
        }
        if Some(self.best_bid) != input.best_bid() || Some(self.best_ask) != input.best_ask() {
            return Err(out("best bid/ask differ from input book"));
        }
        if self.rows.is_empty() || self.rows.len() > MAX_PRICE_LEVEL_ROWS {
            return Err(out("rows must be 1..=400"));
        }
        let ok = |r: &PriceLevelRow| {
            r.price.is_finite()
                && r.price > 0.0
                && r.bid.is_finite()
                && r.bid >= 0.0
                && r.ask.is_finite()
                && r.ask >= 0.0
        };
        if !self.rows.iter().all(ok) || self.rows.windows(2).any(|w| w[0].price <= w[1].price) {
            return Err(out("rows must be finite, non-negative and strictly descending"));
        }
        Ok(())
    }
}
