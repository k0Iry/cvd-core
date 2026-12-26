//! Long-gap recovery beyond the newest-first public history window, plus the
//! operator re-arm for `needs_backfill` sources.
//!
//! * Binance startup gaps longer than one hour: walk sub-hour `startTime`/
//!   `endTime` windows chronologically from the durable boundary to the first
//!   aggregate trade, prove it is contiguous with the boundary (its predecessor
//!   precedes it), then replay strictly by `fromId`.
//! * Coinbase spot gaps longer than `MAX_REPLAY_PAGES` newest-first pages: page
//!   forward from the committed cursor with `after = cursor + 1 + page`, every
//!   chunk starting exactly at `cursor + 1` and contiguous; without a cursor
//!   (after a restart) the first trade at the durable boundary is located by
//!   probing trade IDs and the boundary is proven by its adjacent predecessor.
//!
//! Progress is committed only through `ingest_trade`: the in-memory cursor
//! advances per trade and closed minutes reach PostgreSQL through the existing
//! durable outbox, so a stop at any point resumes from the committed cursor or,
//! after a restart, from the last durable closed minute. Every pass is bounded
//! by `MAX_REPLAY_PAGES` requests and one page of memory. Cursors are never
//! reset and no trade is skipped: an authoritative missing ID stays terminal.
use super::spot::{classify_fetch_error, AttemptEnd};
use super::*;
use tokio::sync::watch;

/// Binance rejects `startTime`/`endTime` windows of one hour or more.
pub(crate) const BINANCE_WINDOW_MS: i64 = 3_600_000;
/// Requested Coinbase spot page size; a server returning fewer rows per page
/// is detected and followed with the smaller page.
pub(crate) const SPOT_PAGE: u64 = 1_000;

/// One bounded Binance aggTrades request; shares the per-call page budget.
pub(super) async fn binance_page(
    state: &AppState,
    base_url: &str,
    product: &str,
    pages: &mut usize,
    params: &[(&str, String)],
) -> Result<Vec<AggTrade>> {
    anyhow::ensure!(*pages < MAX_REPLAY_PAGES, "Binance replay page budget exhausted; retaining cursor for next retry");
    *pages += 1;
    let rows: Vec<AggTrade> = state
        .http
        .get(base_url)
        .query(&[("symbol", product.to_uppercase()), ("limit", "1000".to_string())])
        .query(params)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    for row in &rows {
        anyhow::ensure!(row.symbol.as_deref().is_none_or(|native| native == product), "Binance replay symbol mismatch");
    }
    Ok(rows)
}

/// In-memory progress of a Binance startup scan for one durable boundary. A
/// non-authoritative hint: it only saves requests, the located first trade
/// must still be proven contiguous by its predecessor, and a disproved hint
/// is discarded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BinanceScanHint {
    /// The windows `from_ms..next_start` returned no aggregate trade.
    Scanned { from_ms: i64, next_start: i64 },
    /// `first` is the first aggregate trade found at or after `from_ms`.
    Located { from_ms: i64, first: u64 },
}

async fn set_scan_hint(shard: &crate::Shard, hint: Option<BinanceScanHint>) {
    shard.recovery.write().await.binance_scan = hint;
}

/// First aggregate trade ID at or after `from_ms` (through `to_ms`), found by
/// chronological sub-hour windows and proven contiguous with the durable
/// boundary. Nothing is ingested here, so a failure retains the boundary.
/// Empty windows (and a located first trade) are retained as a hint, so a
/// budget exhausted by a long quiet gap resumes the scan on the next call.
pub(super) async fn binance_locate_start(
    state: &AppState,
    shard: &crate::Shard,
    base_url: &str,
    product: &str,
    from_ms: i64,
    to_ms: i64,
    pages: &mut usize,
) -> Result<u64> {
    anyhow::ensure!(to_ms >= from_ms, "Binance startup replay ends before its durable boundary");
    let mut start = from_ms;
    let mut located = None;
    match shard.recovery.read().await.binance_scan {
        Some(BinanceScanHint::Located { from_ms: boundary, first }) if boundary == from_ms => located = Some(first),
        Some(BinanceScanHint::Scanned { from_ms: boundary, next_start }) if boundary == from_ms => {
            start = next_start.max(from_ms)
        }
        _ => {}
    }
    let first = match located {
        Some(first) => first,
        None => loop {
            anyhow::ensure!(
                start <= to_ms,
                "Binance replay not yet available through {to_ms}; retaining durable boundary for retry"
            );
            let end = start.saturating_add(BINANCE_WINDOW_MS - 1).min(to_ms);
            validate_binance_startup_window(start, end)?;
            let rows = state
                .stop
                .interruptible(binance_page(
                    state,
                    base_url,
                    product,
                    pages,
                    &[("startTime", start.to_string()), ("endTime", end.to_string())],
                ))
                .await?;
            if let Some(row) = rows.into_iter().next() {
                anyhow::ensure!(
                    (start..=end).contains(&row.trade_time),
                    "Binance replay window {start}..={end} returned a trade outside it"
                );
                set_scan_hint(shard, Some(BinanceScanHint::Located { from_ms, first: row.id })).await;
                break row.id;
            }
            start = end + 1;
            set_scan_hint(shard, Some(BinanceScanHint::Scanned { from_ms, next_start: start })).await;
        },
    };
    if first > 0 {
        let previous = first - 1;
        let rows = state
            .stop
            .interruptible(binance_page(state, base_url, product, pages, &[("fromId", previous.to_string())]))
            .await?;
        let row =
            rows.first().ok_or_else(|| anyhow::anyhow!("Binance startup boundary predecessor not yet available"))?;
        if row.id != previous || row.trade_time >= from_ms {
            // The hint (or a lagging window) is disproved: rescan from the boundary.
            set_scan_hint(shard, None).await;
            anyhow::bail!("Binance startup boundary is not contiguous with the durable boundary; trade ID gap");
        }
    }
    Ok(first)
}

/// Coinbase spot trades with IDs strictly below `after`, ascending.
pub(crate) async fn coinbase_spot_page_before(
    state: &AppState,
    spot_base: &str,
    symbol: Symbol,
    after: u64,
    limit: u64,
) -> Result<Vec<Trade>> {
    let product = symbol.coinbase_spot_product().ok_or_else(|| anyhow::anyhow!("unsupported Coinbase spot source"))?;
    let rows: Vec<CoinbaseSpotTrade> = state
        .http
        .get(format!("{spot_base}/products/{product}/trades"))
        .query(&[("limit", limit.to_string()), ("after", after.to_string())])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let mut trades = rows
        .into_iter()
        .map(|row| {
            base_trade(
                row.trade_id.to_string(),
                crate::parse_iso8601_to_ms(&row.time)?,
                &row.price,
                &row.size,
                &row.side,
                true,
            )
        })
        .collect::<Result<Vec<_>>>()?;
    trades.sort_by(compare_trades);
    Ok(trades)
}

/// In-memory progress of a Coinbase spot cursorless boundary search for one
/// exact durable boundary `from_ms`. Every ID in it was observed by an exact
/// REST probe (IDs and timestamps are immutable): `above` has
/// `ts >= from_ms`; `below` (0 = before the first trade) has `ts < from_ms`.
/// It only saves requests across passes; the forward replay still proves
/// `below + 1` contiguous and at/after the boundary before ingesting it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SpotScanHint {
    pub(crate) from_ms: i64,
    pub(crate) above: u64,
    pub(crate) below: Option<u64>,
    pub(crate) step: u64,
}

async fn set_spot_hint(shard: &crate::Shard, hint: Option<SpotScanHint>) {
    shard.recovery.write().await.spot_scan = hint;
}

/// Outcome of one bounded chronological catch-up pass.
#[derive(Debug)]
pub(super) enum CatchUp {
    /// Trades were ingested contiguously through this committed ID.
    Progress(u64),
    /// Nothing committed for a transient reason; retry from the same cursor.
    Transient(String),
    /// Authoritative history is missing an ID: terminal.
    Hole(String),
    /// Malformed history or a failed ingestion: terminal.
    Invalid(String),
}

fn fetch_failure(error: anyhow::Error) -> CatchUp {
    if classify_fetch_error(&error) == AttemptEnd::Transient {
        CatchUp::Transient(format!("history transport error: {error}"))
    } else {
        CatchUp::Invalid(format!("history response error: {error}"))
    }
}

const STOPPED: &str = "spot catch-up stopped at the episode deadline or socket close";

struct Pages<'a, P> {
    pager: &'a mut P,
    used: usize,
    /// Highest execution known to exist (the WebSocket frontier).
    frontier: u64,
    /// Raised at the episode deadline or socket close: abandons an in-flight
    /// request, never a page already admitted for ingestion.
    stop: watch::Receiver<bool>,
}

async fn stopped(stop: &mut watch::Receiver<bool>) {
    loop {
        if *stop.borrow_and_update() {
            return;
        }
        if stop.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

impl<P, PFut> Pages<'_, P>
where
    P: FnMut(u64, u64) -> PFut,
    PFut: Future<Output = Result<Vec<Trade>>>,
{
    async fn before(&mut self, after: u64, limit: u64) -> std::result::Result<Vec<(u64, Trade)>, CatchUp> {
        if self.used >= MAX_REPLAY_PAGES {
            return Err(CatchUp::Transient("spot catch-up request budget exhausted for this pass".into()));
        }
        if *self.stop.borrow() {
            return Err(CatchUp::Transient(STOPPED.into()));
        }
        self.used += 1;
        let request = (self.pager)(after, limit);
        let rows = tokio::select! {
            rows = request => rows.map_err(fetch_failure)?,
            () = stopped(&mut self.stop) => return Err(CatchUp::Transient(STOPPED.into())),
        };
        let mut rows = rows
            .into_iter()
            .map(|trade| match trade.id.parse::<u64>() {
                Ok(id) => Ok((id, trade)),
                Err(_) => Err(CatchUp::Invalid("non-numeric spot trade ID in history".into())),
            })
            .collect::<std::result::Result<Vec<_>, _>>()?;
        rows.sort_by_key(|(id, _)| *id);
        if rows.iter().any(|(id, _)| *id >= after) || rows.windows(2).any(|pair| pair[0].0 == pair[1].0) {
            return Err(CatchUp::Invalid(format!("spot history page below {after} violated its bound")));
        }
        Ok(rows)
    }

    /// The exact trade `id`, or why it cannot be read. A lower row alone is
    /// not authoritative (REST may lag the WebSocket frontier): `id` is a hole
    /// only once history has published a later execution.
    async fn probe(&mut self, id: u64) -> std::result::Result<Trade, CatchUp> {
        match self.before(id.saturating_add(1), 1).await?.pop() {
            Some((found, trade)) if found == id => Ok(trade),
            _ if self.frontier <= id => Err(CatchUp::Transient(format!("spot trade {id} not yet published"))),
            _ => match self.before(self.frontier.saturating_add(1), 1).await?.pop() {
                // REST may have published `id` between the two probes: only a
                // re-probe after the later execution was seen is authoritative.
                Some((later, _)) if later > id => match self.before(id.saturating_add(1), 1).await?.pop() {
                    Some((found, trade)) if found == id => Ok(trade),
                    _ => Err(CatchUp::Hole(format!(
                        "spot trade {id} is absent from authoritative history published through {later}"
                    ))),
                },
                _ => Err(CatchUp::Transient(format!("spot trade {id} not yet published"))),
            },
        }
    }
}

/// Cursorless boundary (after a restart): the last trade ID before `from_ms`,
/// proven by an adjacent pair `ts(id) < from_ms <= ts(id + 1)`. It is a
/// replay origin, not an ingested trade. The search brackets from the newest
/// trade REST actually publishes at or below the WebSocket frontier (REST may
/// trail it indefinitely) and retains its verified bracket across passes.
async fn locate_spot_boundary<P, PFut>(
    pages: &mut Pages<'_, P>,
    shard: &crate::Shard,
    from_ms: i64,
    upper: u64,
) -> std::result::Result<u64, CatchUp>
where
    P: FnMut(u64, u64) -> PFut,
    PFut: Future<Output = Result<Vec<Trade>>>,
{
    if upper == 0 {
        return Err(CatchUp::Transient("no known spot execution to recover through".into()));
    }
    let hint = shard.recovery.read().await.spot_scan.filter(|hint| hint.from_ms == from_ms);
    let (mut above, below, mut step) = match hint {
        Some(hint) => (hint.above, hint.below, hint.step.max(SPOT_PAGE)),
        None => {
            let Some((top, trade)) = pages.before(upper.saturating_add(1), 1).await?.pop() else {
                return Err(CatchUp::Transient(format!("no spot history published at or below frontier {upper} yet")));
            };
            if trade.timestamp_ms < from_ms {
                return Err(CatchUp::Transient(format!(
                    "published spot history through {top} precedes durable boundary {from_ms}"
                )));
            }
            set_spot_hint(shard, Some(SpotScanHint { from_ms, above: top, below: None, step: SPOT_PAGE })).await;
            (top, None, SPOT_PAGE)
        }
    };
    // Gallop back from the bracket top, then bisect; 0 is the sentinel
    // before the first trade.
    let mut below = match below {
        Some(below) => below,
        None => loop {
            let candidate = above.saturating_sub(step);
            if candidate == 0 {
                break 0;
            }
            if pages.probe(candidate).await?.timestamp_ms < from_ms {
                break candidate;
            }
            above = candidate;
            step = step.saturating_mul(2);
            set_spot_hint(shard, Some(SpotScanHint { from_ms, above, below: None, step })).await;
        },
    };
    set_spot_hint(shard, Some(SpotScanHint { from_ms, above, below: Some(below), step })).await;
    while above - below > 1 {
        let middle = below + (above - below) / 2;
        if pages.probe(middle).await?.timestamp_ms >= from_ms {
            above = middle;
        } else {
            below = middle;
        }
        set_spot_hint(shard, Some(SpotScanHint { from_ms, above, below: Some(below), step })).await;
    }
    Ok(below)
}

async fn spot_forward<P, PFut>(
    state: &AppState,
    symbol: Symbol,
    pages: &mut Pages<'_, P>,
    committed: &mut u64,
    upper: u64,
    mut floor: Option<(i64, &crate::Shard)>,
) -> std::result::Result<(), CatchUp>
where
    P: FnMut(u64, u64) -> PFut,
    PFut: Future<Output = Result<Vec<Trade>>>,
{
    let mut page = SPOT_PAGE;
    while *committed < upper {
        let next = *committed + 1;
        let after = next.saturating_add(page).min(upper.saturating_add(1));
        let rows: Vec<_> = pages.before(after, page).await?.into_iter().filter(|(id, _)| *id >= next).collect();
        if rows.first().is_none_or(|(id, _)| *id != next) {
            // A server-capped (shorter, newest-first) page or a hole: prove which.
            pages.probe(next).await?;
            let len = rows.len() as u64;
            if len == 0 || len >= page {
                return Err(CatchUp::Transient(format!("spot history page below {after} omitted trade {next}")));
            }
            page = len;
            continue;
        }
        for (expected, (id, trade)) in (next..).zip(rows) {
            if id != expected {
                return Err(CatchUp::Hole(format!("spot history skips trade {expected} (next is {id})")));
            }
            // Cursorless origin: the first replayed trade completes the
            // adjacent proof `ts(origin + 1) >= from_ms` before any ingestion.
            if let Some((from_ms, shard)) = floor.take() {
                if trade.timestamp_ms < from_ms {
                    set_spot_hint(shard, None).await;
                    return Err(CatchUp::Transient(format!(
                        "spot trade {id} precedes durable boundary {from_ms}; boundary search restarts"
                    )));
                }
            }
            ingest_trade(state, Exchange::Coinbase, Market::Spot, symbol, trade)
                .await
                .map_err(|error| CatchUp::Invalid(format!("spot catch-up ingestion failed: {error}")))?;
            *committed = id;
        }
    }
    Ok(())
}

/// One bounded chronological pass from `cursor` (or the located boundary)
/// toward the known frontier `upper`; `stop` ends it between pages.
pub(super) async fn spot_catch_up<P, PFut>(
    state: &AppState,
    symbol: Symbol,
    cursor: Option<u64>,
    from_ms: i64,
    upper: u64,
    pager: &mut P,
    stop: watch::Receiver<bool>,
) -> CatchUp
where
    P: FnMut(u64, u64) -> PFut,
    PFut: Future<Output = Result<Vec<Trade>>>,
{
    let shard = crate::pick_shard(state, Exchange::Coinbase, Market::Spot, symbol);
    let mut pages = Pages { pager, used: 0, frontier: upper, stop };
    let (start, floor) = match cursor {
        Some(cursor) => (cursor, None),
        None => match locate_spot_boundary(&mut pages, shard, from_ms, upper).await {
            Ok(start) => (start, Some((from_ms, shard))),
            Err(outcome) => return outcome,
        },
    };
    let mut committed = start;
    let end = spot_forward(state, symbol, &mut pages, &mut committed, upper, floor).await.err();
    if committed > start {
        // A committed cursor supersedes the boundary search.
        set_spot_hint(shard, None).await;
    }
    match end {
        Some(outcome @ (CatchUp::Hole(_) | CatchUp::Invalid(_))) => outcome,
        _ if committed > start => CatchUp::Progress(committed),
        Some(outcome) => outcome,
        None => CatchUp::Transient("no spot history after the committed cursor yet".into()),
    }
}

/// Result of an operator re-arm of a `needs_backfill` source.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Debug, Serialize)]
pub struct RearmReport {
    pub exchange: String,
    pub market: String,
    pub symbol: String,
    pub previous_detail: Option<String>,
    pub durable_cursor: Option<String>,
    pub durable_from_ms: Option<i64>,
    pub outbox_pending: i64,
}

/// Operator tool: move one `needs_backfill` source back to `recovering` so its
/// worker resumes recovery from the committed cursor or durable boundary.
/// It never moves, clears or invents a cursor; continuity checks still apply,
/// so a genuine hole returns the source to `needs_backfill`. Refused for
/// sources without a durable boundary (they would bootstrap past the gap) and
/// for Coinbase USDC (its archive-bridged recovery is re-armed by restart).
/// Not yet routed: see docs/backfill.md for the wiring.
#[cfg_attr(not(test), allow(dead_code))]
pub async fn rearm_needs_backfill(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
) -> Result<RearmReport> {
    anyhow::ensure!(crate::types::instrument(exchange, market, symbol).is_some(), "unknown source");
    anyhow::ensure!(
        exchange == Exchange::Binance || market == Market::Spot,
        "in-process re-arm supports Binance and Coinbase spot; restart the process to re-arm this source"
    );
    let shard =
        state.shards.get(&(exchange, market, symbol)).ok_or_else(|| anyhow::anyhow!("source not configured"))?;
    // Engine first (the ingestion lock order), so no trade races the transition.
    let engine = shard.engine.lock().await;
    let durable_cursor = engine.last_trade_id.clone();
    let durable_from_ms = engine.last_trade_ms.or(engine.recovery_from_ms);
    let mut recovery = shard.recovery.write().await;
    anyhow::ensure!(recovery.needs_backfill(), "source is {}, not needs_backfill; nothing to re-arm", recovery.state);
    anyhow::ensure!(
        durable_cursor.is_some() || durable_from_ms.is_some() || engine.spot_bootstrap_id.is_some(),
        "source has no durable cursor or boundary; refusing a re-arm that could bootstrap past the gap"
    );
    let previous_detail = recovery.detail.clone();
    *recovery = RecoveryDiagnostics {
        state: "recovering".into(),
        durable_cursor: durable_cursor.clone(),
        durable_from_ms,
        detail: Some(format!(
            "operator re-armed; resuming chronological recovery from the committed cursor; previous: {}",
            previous_detail.as_deref().unwrap_or("unknown")
        )),
        ..RecoveryDiagnostics::default()
    };
    drop(recovery);
    *shard.stream_error.write().await = Some("recovering: operator re-armed historical recovery".into());
    drop(engine);
    Ok(RearmReport {
        exchange: exchange.as_str().to_string(),
        market: market.as_str().to_string(),
        symbol: symbol.as_str().to_string(),
        previous_detail,
        durable_cursor,
        durable_from_ms,
        outbox_pending: state.outbox.pending_count().await?,
    })
}
