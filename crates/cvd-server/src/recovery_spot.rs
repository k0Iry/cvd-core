use super::backfill::{spot_catch_up, CatchUp, SPOT_PAGE};
use super::*;

#[derive(Debug)]
pub enum SpotInput {
    Trade(Trade),
    Heartbeat(u64),
}

pub async fn enqueue_spot(state: &AppState, symbol: Symbol, sender: &mpsc::Sender<SpotInput>, input: SpotInput) {
    if is_terminal(state, Exchange::Coinbase, Market::Spot, symbol).await {
        return;
    }
    match sender.try_send(input) {
        Ok(()) => (),
        Err(mpsc::error::TrySendError::Full(_)) => {
            mark_buffer_exhausted(state, Exchange::Coinbase, Market::Spot, symbol).await
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {
            reject_source(
                state,
                Exchange::Coinbase,
                Market::Spot,
                symbol,
                "spot worker ended unexpectedly; source paused".into(),
            )
            .await
        }
    }
}

/// Why the last attempt of a bounded episode did not finish. Only `Transient`
/// episodes back off and retry indefinitely; the others fail closed as before.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum AttemptEnd {
    /// Network/transport, request timeout, HTTP 408/429/5xx, lagging/empty history.
    Transient,
    /// Authoritative history overlapped but skipped an ID.
    Hole,
    /// Malformed authoritative data or a non-retryable HTTP status.
    Invalid,
}

/// Classify a history fetch error through its actual source type.
pub(super) fn classify_fetch_error(error: &anyhow::Error) -> AttemptEnd {
    match error.downcast_ref::<reqwest::Error>() {
        Some(e) if e.is_decode() => AttemptEnd::Invalid,
        Some(e) => match e.status() {
            Some(s)
                if s == reqwest::StatusCode::TOO_MANY_REQUESTS
                    || s == reqwest::StatusCode::REQUEST_TIMEOUT
                    || s.is_server_error() =>
            {
                AttemptEnd::Transient
            }
            Some(_) => AttemptEnd::Invalid,
            None if e.is_connect() || e.is_timeout() || e.is_request() || e.is_body() => AttemptEnd::Transient,
            None => AttemptEnd::Invalid,
        },
        // Parse/validation failures of authoritative rows (not transport).
        None => AttemptEnd::Invalid,
    }
}

pub(crate) async fn run_spot_worker_with_base(
    state: Arc<AppState>,
    symbol: Symbol,
    rx: mpsc::Receiver<SpotInput>,
    base: String,
) {
    let fetch_state = state.clone();
    let page_state = state.clone();
    let page_base = base.clone();
    let pager = move |after: u64, limit: u64| {
        let state = page_state.clone();
        let base = page_base.clone();
        async move { super::backfill::coinbase_spot_page_before(&state, &base, symbol, after, limit).await }
    };
    run_spot_worker_with_pager(
        state,
        symbol,
        rx,
        move |anchor| {
            let state = fetch_state.clone();
            let base = base.clone();
            async move {
                fetch_recent_with_spot_base(&state, Exchange::Coinbase, Market::Spot, symbol, &anchor, &base).await
            }
        },
        Some(pager),
    )
    .await
}

#[cfg(test)]
type NoPager = fn(u64, u64) -> std::future::Ready<Result<Vec<Trade>>>;

// One FIFO consumer owns both the committed cursor and the fixed recovery target.
// The 20-attempt/30-second budget covers one bounded recovery episode, including
// heartbeats received while fetching; a moving target cannot restart it. An episode
// that ends without progress for transient reasons backs off (capped) and starts
// another from the same cursor; an authoritative ID hole stays terminal.
#[cfg(test)]
pub(super) async fn run_spot_worker_with_fetch<F, Fut>(
    state: Arc<AppState>,
    symbol: Symbol,
    rx: mpsc::Receiver<SpotInput>,
    fetch: F,
) where
    F: FnMut(RecoveryAnchor) -> Fut,
    Fut: Future<Output = Result<Vec<Trade>>>,
{
    run_spot_worker_with_pager(state, symbol, rx, fetch, None::<NoPager>).await
}

/// As `run_spot_worker_with_fetch`, plus an optional chronological pager
/// (`after`, `limit`) -> trades below `after`. With a pager, a gap older than
/// the newest-first window is caught up in bounded passes instead of becoming
/// terminal. After an operator re-arm of a terminal source the worker resumes
/// on the next input from the committed cursor (inputs while terminal are
/// dropped; their IDs are recovered from history).
pub(super) async fn run_spot_worker_with_pager<F, Fut, P, PFut>(
    state: Arc<AppState>,
    symbol: Symbol,
    mut rx: mpsc::Receiver<SpotInput>,
    mut fetch: F,
    mut pager: Option<P>,
) where
    F: FnMut(RecoveryAnchor) -> Fut,
    Fut: Future<Output = Result<Vec<Trade>>>,
    P: FnMut(u64, u64) -> PFut,
    PFut: Future<Output = Result<Vec<Trade>>>,
{
    // The shard (runtime owner) carries the highest known execution above the
    // committed cursor across socket workers, so a successor that sees only a
    // lower valid prefix keeps the predecessor's recovery obligation.
    let shard = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, symbol).clone();
    let mut known = shard.engine.lock().await.spot_known_frontier.unwrap_or(0);
    let mut first = None;
    loop {
        if spot_worker(state.clone(), symbol, &mut rx, &mut fetch, pager.as_mut(), &mut known, first.take()).await
            == SpotExit::Closed
        {
            break; // transport closed
        }
        // Terminal (possibly already re-armed since): drop inputs until a
        // re-arm, then resume.
        first = loop {
            match rx.recv().await {
                None => break None,
                Some(input) if !shard.recovery.read().await.needs_backfill() => break Some(input),
                Some(_) => {}
            }
        };
        if first.is_none() {
            break;
        }
    }
    let mut engine = shard.engine.lock().await;
    let known = engine.spot_known_frontier.unwrap_or(0).max(known);
    engine.spot_known_frontier = owes_recovery(&engine, known).then_some(known);
}

/// Why `spot_worker` returned. Only a closed channel ends the worker; after
/// `Terminal` the outer loop waits for a re-arm even when the re-arm already
/// raced in right after the return.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum SpotExit {
    Closed,
    Terminal,
}

/// Detail prefix written by `backfill::rearm_needs_backfill`.
const REARM_DETAIL: &str = "operator re-armed";

/// Opt-in: an operator re-arm moved this source from terminal back to
/// `recovering` while the worker idled on the fast path (it never saw the
/// terminal state). Only that re-arm state qualifies; any other recovery
/// diagnostics are left untouched.
async fn rearm_pending(shard: &crate::Shard) -> bool {
    let recovery = shard.recovery.read().await;
    recovery.state == "recovering" && recovery.detail.as_deref().is_some_and(|d| d.starts_with(REARM_DETAIL))
}

/// Contiguity from the committed cursor through `id` is proven: go live unless
/// a higher known execution still needs replay, which becomes a gap episode.
async fn complete_rearm(state: &AppState, symbol: Symbol, known: &u64, id: u64, pending: &mut Option<SpotInput>) {
    if *known > id {
        *pending = Some(SpotInput::Heartbeat(*known));
    } else {
        // `store_recovery` refuses a source that became terminal again.
        mark_live(state, Exchange::Coinbase, Market::Spot, symbol).await;
    }
}

/// A known execution is a replay obligation only above an existing boundary:
/// the ingested cursor, else a witnessed bootstrap origin (the origin itself is
/// not an obligation), else an uncommitted closed-minute recovery boundary.
fn owes_recovery(engine: &crate::ingestion::SymbolState, known: u64) -> bool {
    match engine.last_trade_id.as_deref() {
        Some(id) => id.parse::<u64>().is_ok_and(|c| known > c),
        None => match engine.spot_bootstrap_id {
            Some(origin) => known > origin,
            None => engine.recovery_from_ms.is_some() && known > 0,
        },
    }
}

fn note_known(known: &mut u64, trade: &Trade) {
    if let Ok(id) = trade.id.parse::<u64>() {
        *known = (*known).max(id);
    }
}

/// Account one input received while a recovery waits (fetch in flight,
/// inter-attempt pause or outage cooldown): every observation advances the
/// known frontier; a trade is also buffered with coalescing.
fn observe_waiting(known: &mut u64, coordinator: &mut RecoveryCoordinator, input: SpotInput) {
    match input {
        SpotInput::Trade(trade) => {
            note_known(known, &trade);
            coordinator.push_ws_coalescing(trade)
        }
        SpotInput::Heartbeat(id) => *known = (*known).max(id),
    }
}

enum Chrono {
    Closed,
    Progress(u64),
    Transient(String),
    Terminal(String),
}

struct Pass {
    from_ms: i64,
    upper: u64,
    deadline: Instant,
}

/// One chronological pass while observing live input. The episode deadline
/// or a socket close stops it between pages: an in-flight request is
/// abandoned, a page admitted for ingestion is finished and committed.
#[allow(clippy::too_many_arguments)]
async fn chronological_pass<P, PFut>(
    state: &AppState,
    symbol: Symbol,
    rx: &mut mpsc::Receiver<SpotInput>,
    known: &mut u64,
    coordinator: &mut RecoveryCoordinator,
    pager: &mut P,
    start: Option<u64>,
    pass: Pass,
) -> Chrono
where
    P: FnMut(u64, u64) -> PFut,
    PFut: Future<Output = Result<Vec<Trade>>>,
{
    let (stop, stop_rx) = tokio::sync::watch::channel(false);
    let mut closed = false;
    let mut expired = false;
    let outcome = {
        let run = spot_catch_up(state, symbol, start, pass.from_ms, pass.upper, pager, stop_rx);
        tokio::pin!(run);
        loop {
            tokio::select! {
                input = rx.recv(), if !closed => match input {
                    Some(input) => observe_waiting(known, coordinator, input),
                    None => {
                        closed = true;
                        let _ = stop.send(true);
                    }
                },
                _ = tokio::time::sleep_until(pass.deadline), if !expired => {
                    expired = true;
                    let _ = stop.send(true);
                }
                outcome = &mut run => break outcome,
            }
        }
    };
    match outcome {
        CatchUp::Hole(why) | CatchUp::Invalid(why) => Chrono::Terminal(why),
        _ if closed => Chrono::Closed,
        CatchUp::Progress(cursor) => Chrono::Progress(cursor),
        CatchUp::Transient(why) => Chrono::Transient(why),
    }
}

async fn spot_worker<F, Fut, P, PFut>(
    state: Arc<AppState>,
    symbol: Symbol,
    rx: &mut mpsc::Receiver<SpotInput>,
    fetch: &mut F,
    mut pager: Option<&mut P>,
    known: &mut u64,
    first: Option<SpotInput>,
) -> SpotExit
where
    F: FnMut(RecoveryAnchor) -> Fut,
    Fut: Future<Output = Result<Vec<Trade>>>,
    P: FnMut(u64, u64) -> PFut,
    PFut: Future<Output = Result<Vec<Trade>>>,
{
    let exchange = Exchange::Coinbase;
    let market = Market::Spot;
    let shard = crate::pick_shard(&state, exchange, market, symbol).clone();
    if shard.recovery.read().await.needs_backfill() {
        return SpotExit::Terminal; // the caller drops inputs until a re-arm
    }
    let (mut startup, handed_over) = {
        let engine = shard.engine.lock().await;
        (engine.last_trade_ms.or(engine.recovery_from_ms).is_some(), owes_recovery(&engine, *known))
    };
    // A handed-over obligation starts recovery at once, without new input.
    let mut pending = match first {
        Some(input) => Some(input),
        None => handed_over.then_some(SpotInput::Heartbeat(*known)),
    };
    let mut budget: Option<(Instant, usize)> = None;
    while let Some(input) = match pending.take() {
        Some(input) => Some(input),
        None => rx.recv().await,
    } {
        if shard.recovery.read().await.needs_backfill() {
            return SpotExit::Terminal;
        }
        let (committed_cursor, origin, from_ms) = {
            let engine = shard.engine.lock().await;
            (
                engine.last_trade_id.as_deref().and_then(|id| id.parse::<u64>().ok()),
                engine.spot_bootstrap_id,
                engine.last_trade_ms.or(engine.recovery_from_ms),
            )
        };
        let cursor = committed_cursor.or(origin);
        let id = match &input {
            SpotInput::Trade(t) => match t.id.parse::<u64>() {
                Ok(id) => id,
                Err(_) => {
                    reject_source(&state, exchange, market, symbol, "invalid spot trade ID".into()).await;
                    return SpotExit::Terminal;
                }
            },
            SpotInput::Heartbeat(id) => *id,
        };
        // Every observed execution (trade or heartbeat) is a known frontier.
        *known = (*known).max(id);
        if !startup && cursor.is_none() && from_ms.is_none() {
            if let SpotInput::Trade(trade) = input {
                if let Err(error) = ingest_trade(&state, exchange, market, symbol, trade).await {
                    reject_source(&state, exchange, market, symbol, format!("live ingestion failed: {error}")).await;
                    return SpotExit::Terminal;
                }
                mark_live(&state, exchange, market, symbol).await;
            } else if let SpotInput::Heartbeat(id) = input {
                // Do not move the origin on a later heartbeat: executions after
                // this witnessed ID belong to the new source's coverage.
                shard.engine.lock().await.spot_bootstrap_id.get_or_insert(id);
            }
            continue;
        }
        if committed_cursor.is_none() && origin.is_some_and(|start| id <= start) {
            // Pre-origin matches and stale heartbeats cannot establish a later
            // baseline or be mistaken for newly observed executions.
            continue;
        }
        // A heartbeat is the exchange's latest execution, not the next
        // execution to ingest. Even one missing tail trade needs REST.
        let gap = cursor.is_some_and(|old| match input {
            SpotInput::Heartbeat(_) => id > old,
            SpotInput::Trade(_) => id > old.saturating_add(1),
        });
        if !startup && !gap {
            if let SpotInput::Trade(trade) = input {
                if let Err(error) = ingest_trade(&state, exchange, market, symbol, trade).await {
                    reject_source(&state, exchange, market, symbol, format!("live ingestion failed: {error}")).await;
                    return SpotExit::Terminal;
                }
                if committed_cursor.is_none() {
                    mark_live(&state, exchange, market, symbol).await;
                } else if rearm_pending(&shard).await {
                    complete_rearm(&state, symbol, known, id, &mut pending).await;
                }
            } else if committed_cursor == Some(id) && rearm_pending(&shard).await {
                // The exchange's latest execution is the committed cursor.
                complete_rearm(&state, symbol, known, id, &mut pending).await;
            }
            continue;
        }
        let anchor = RecoveryAnchor { cursor: cursor.map(|id| id.to_string()), from_ms: from_ms.unwrap_or(0) };
        let mut coordinator = RecoveryCoordinator::new(anchor.clone(), RECOVERY_CHANNEL_CAPACITY);
        coordinator.set_spot_target(id);
        if let SpotInput::Trade(trade) = input {
            coordinator.push_ws_coalescing(trade);
        }
        let mut diagnostics = RecoveryDiagnostics {
            state: "recovering".into(),
            durable_cursor: committed_cursor.map(|id| id.to_string()),
            durable_from_ms: from_ms,
            detail: Some(match origin {
                Some(origin) if committed_cursor.is_none() => {
                    format!("spot gap after witnessed heartbeat origin {origin}; origin was not ingested")
                }
                _ => "spot ID gap; waiting for authoritative history".into(),
            }),
            ..RecoveryDiagnostics::default()
        };
        if !store_recovery(&shard, diagnostics.clone()).await {
            return SpotExit::Terminal;
        }
        *shard.stream_error.write().await = Some("recovering: spot trade ID gap".into());
        // Consecutive bounded episodes that ended without progress for transient
        // reasons (transport errors, lagging/empty history). Nothing is ingested
        // between episodes, so the anchor/cursor and fixed target stay valid.
        let mut outage = 0_u32;
        let mut caught_up = false;
        loop {
            let (deadline, attempts) = budget.get_or_insert_with(|| (Instant::now() + RECOVERY_DEADLINE, 0));
            let mut recovered = false;
            let mut end = AttemptEnd::Transient;
            let mut last_error = String::new();
            'attempts: while *attempts < RECOVERY_ATTEMPTS && Instant::now() < *deadline {
                *attempts += 1;
                diagnostics.attempts = *attempts;
                diagnostics.buffered_trades = coordinator.buffered_len();
                if !store_recovery(&shard, diagnostics.clone()).await {
                    return SpotExit::Terminal;
                }
                // A long gap (or a restart without a cursor) hands off to the
                // chronological pager at once: a full newest-first scan may not
                // fit one episode and would restart from page one every time.
                let upper = (*known).max(id);
                let early = pager.is_some()
                    && anchor
                        .cursor
                        .as_deref()
                        .and_then(|c| c.parse::<u64>().ok())
                        .is_none_or(|cursor| upper > cursor.saturating_add(SPOT_PAGE));
                let request = async {
                    if early {
                        Ok(Vec::new())
                    } else {
                        fetch(anchor.clone()).await
                    }
                };
                tokio::pin!(request);
                let result = loop {
                    tokio::select! {
                        input = rx.recv() => match input {
                            Some(input) => observe_waiting(known, &mut coordinator, input),
                            // socket closed: cancel pending REST, retain committed cursor
                            None => return SpotExit::Closed,
                        },
                        result = &mut request => break Some(result),
                        _ = tokio::time::sleep_until(*deadline) => break None,
                    }
                };
                let Some(result) = result else {
                    end = AttemptEnd::Transient;
                    last_error = "history request outlived the episode deadline".into();
                    break 'attempts;
                };
                let (cause, detail) = match result {
                    Ok(rows) => {
                        diagnostics.rest_count = rows.len();
                        diagnostics.rest_earliest_ms = rows.iter().map(|t| t.timestamp_ms).min();
                        diagnostics.rest_latest_ms = rows.iter().map(|t| t.timestamp_ms).max();
                        let decision = if early {
                            RecoveryDecision::NeedsBackfill(format!(
                                "spot gap through {upper} spans more than one history page"
                            ))
                        } else {
                            coordinator.observe_batch(rows, None)
                        };
                        match decision {
                            RecoveryDecision::Ready(trades) => {
                                if let Err(error) = validate_spot_handoff(&anchor, &trades) {
                                    reject_source(&state, exchange, market, symbol, error.to_string()).await;
                                    return SpotExit::Terminal;
                                }
                                if shard.recovery.read().await.needs_backfill() {
                                    return SpotExit::Terminal;
                                }
                                for trade in &trades {
                                    if let Err(error) =
                                        ingest_trade(&state, exchange, market, symbol, trade.clone()).await
                                    {
                                        reject_source(
                                            &state,
                                            exchange,
                                            market,
                                            symbol,
                                            format!("spot replay failed: {error}"),
                                        )
                                        .await;
                                        return SpotExit::Terminal;
                                    }
                                }
                                shard.engine.lock().await.remember_replay(&trades);
                                recovered = true;
                                break;
                            }
                            RecoveryDecision::NeedsBackfill(detail) => {
                                let Some(pager) = pager.as_deref_mut() else {
                                    reject_source(&state, exchange, market, symbol, detail).await;
                                    return SpotExit::Terminal;
                                };
                                // Older than the newest-first window (or a long gap):
                                // one bounded chronological pass from the committed
                                // cursor, still buffering/observing live input and
                                // ended by the episode deadline or socket close.
                                let upper = (*known).max(id);
                                let start = anchor.cursor.as_deref().and_then(|c| c.parse::<u64>().ok());
                                let pass = Pass { from_ms: anchor.from_ms, upper, deadline: *deadline };
                                let outcome =
                                    chronological_pass(&state, symbol, rx, known, &mut coordinator, pager, start, pass);
                                match outcome.await {
                                    Chrono::Terminal(why) => {
                                        reject_source(
                                            &state,
                                            exchange,
                                            market,
                                            symbol,
                                            format!("{detail}; chronological catch-up: {why}"),
                                        )
                                        .await;
                                        return SpotExit::Terminal;
                                    }
                                    Chrono::Closed => return SpotExit::Closed,
                                    Chrono::Progress(cursor) => {
                                        // Committed; the known frontier (including
                                        // buffered input) chains a fresh episode
                                        // from the new cursor.
                                        diagnostics.durable_cursor = Some(cursor.to_string());
                                        diagnostics.detail = Some(format!(
                                            "chronological catch-up committed through spot trade {cursor}"
                                        ));
                                        if !store_recovery(&shard, diagnostics.clone()).await {
                                            return SpotExit::Terminal;
                                        }
                                        caught_up = true;
                                        recovered = true;
                                        break;
                                    }
                                    Chrono::Transient(why) => {
                                        (AttemptEnd::Transient, format!("{detail}; chronological catch-up: {why}"))
                                    }
                                }
                            }
                            RecoveryDecision::Hole(detail) => (AttemptEnd::Hole, detail),
                            // Lagging/empty/behind-cursor history.
                            RecoveryDecision::Retry(detail) => (AttemptEnd::Transient, detail),
                        }
                    }
                    Err(error) => {
                        let cause = classify_fetch_error(&error);
                        let kind = if cause == AttemptEnd::Transient { "transport" } else { "response" };
                        (cause, format!("history {kind} error: {error}"))
                    }
                };
                end = cause;
                last_error = detail.chars().take(300).collect();
                diagnostics.detail = Some(detail);
                diagnostics.buffered_trades = coordinator.buffered_len();
                if !store_recovery(&shard, diagnostics.clone()).await {
                    return SpotExit::Terminal;
                }
                let sleep = tokio::time::sleep(RECOVERY_RETRY_DELAY);
                tokio::pin!(sleep);
                loop {
                    tokio::select! {
                        input = rx.recv() => match input {
                            Some(input) => observe_waiting(known, &mut coordinator, input),
                            None => return SpotExit::Closed,
                        },
                        _ = &mut sleep => break,
                        _ = tokio::time::sleep_until(*deadline) => break 'attempts,
                    }
                }
            }
            if recovered {
                break;
            }
            let attempts = *attempts;
            if end != AttemptEnd::Transient {
                reject_source(
                    &state,
                    exchange,
                    market,
                    symbol,
                    format!(
                        "spot recovery budget exhausted after {attempts} attempts; historical backfill required; last: {last_error}"
                    ),
                )
                .await;
                return SpotExit::Terminal;
            }
            // Transient: stay recovering (never live), back off, then start a new
            // bounded episode from the same durable cursor without needing new input.
            outage = outage.saturating_add(1);
            let wait = outage_backoff(outage);
            diagnostics.state = "recovering".into();
            diagnostics.buffered_trades = coordinator.buffered_len();
            diagnostics.detail = Some(format!(
                "spot history temporarily unavailable; episode {outage} ended after {attempts} attempts without progress; automatic retry in {}s; last: {}",
                wait.as_secs(),
                last_error
            ));
            if !store_recovery(&shard, diagnostics.clone()).await {
                return SpotExit::Terminal;
            }
            let until = Instant::now() + wait;
            loop {
                tokio::select! {
                    input = rx.recv() => match input {
                        Some(input) => observe_waiting(known, &mut coordinator, input),
                        None => return SpotExit::Closed,
                    },
                    _ = tokio::time::sleep_until(until) => break,
                }
            }
            if shard.recovery.read().await.needs_backfill() {
                return SpotExit::Terminal;
            }
            budget = None;
        }
        if caught_up {
            budget = None;
        }
        startup = false;
        let committed =
            shard.engine.lock().await.last_trade_id.as_deref().and_then(|id| id.parse::<u64>().ok()).unwrap_or(0);
        if *known > committed {
            pending = Some(SpotInput::Heartbeat(*known));
        } else {
            budget = None;
            mark_live(&state, exchange, market, symbol).await;
        }
    }
    SpotExit::Closed
}

#[cfg(test)]
mod rearm_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    fn t(id: u64) -> Trade {
        Trade {
            id: id.to_string(),
            timestamp_ms: 60_000 + id as i64,
            price: 10.0,
            base: 1.0,
            quote: 10.0,
            is_buy: true,
        }
    }

    fn shard(state: &AppState) -> crate::Shard {
        crate::pick_shard(state, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone()
    }

    async fn until(what: &str, mut done: impl FnMut() -> std::pin::Pin<Box<dyn Future<Output = bool>>>) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while !done().await {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
    }

    async fn cursor_is(state: &Arc<AppState>, id: &str) {
        let state = state.clone();
        let id = id.to_string();
        until("cursor", move || {
            let (state, id) = (state.clone(), id.clone());
            Box::pin(async move { shard(&state).engine.lock().await.last_trade_id.as_deref() == Some(id.as_str()) })
        })
        .await
    }

    async fn live_is(state: &Arc<AppState>) {
        let state = state.clone();
        until("live", move || {
            let state = state.clone();
            Box::pin(async move { shard(&state).recovery.read().await.state == "live" })
        })
        .await
    }

    /// A live worker idle on its fast path (startup episode done) at cursor 101;
    /// every later fetch is counted.
    async fn idle_live_worker(
        state: &Arc<AppState>,
        calls: Arc<AtomicUsize>,
    ) -> (mpsc::Sender<SpotInput>, tokio::task::JoinHandle<()>) {
        ingest_trade(state, Exchange::Coinbase, Market::Spot, Symbol::Btc, t(100)).await.unwrap();
        let (tx, rx) = mpsc::channel(8);
        let worker = tokio::spawn(run_spot_worker_with_fetch(state.clone(), Symbol::Btc, rx, move |_| {
            calls.fetch_add(1, SeqCst);
            async { Ok(vec![t(100), t(101)]) }
        }));
        tx.send(SpotInput::Trade(t(101))).await.unwrap();
        cursor_is(state, "101").await;
        live_is(state).await;
        (tx, worker)
    }

    async fn terminal_then_rearm(state: &Arc<AppState>) {
        // The adapter marks the source terminal; the idle worker never sees it.
        reject_source(state, Exchange::Coinbase, Market::Spot, Symbol::Btc, "adapter gap".into()).await;
        let source = crate::backfill_cli::parse_source("coinbase", "spot", "BTC").unwrap();
        crate::backfill_cli::retry(state, source).await.unwrap();
        assert_eq!(shard(state).recovery.read().await.state, "recovering");
    }

    #[tokio::test]
    async fn contiguous_trade_after_rearm_marks_already_waiting_worker_live() {
        let state = Arc::new(crate::tests::state().await);
        let calls = Arc::new(AtomicUsize::new(0));
        let (tx, worker) = idle_live_worker(&state, calls.clone()).await;
        assert_eq!(calls.load(SeqCst), 1);
        terminal_then_rearm(&state).await;
        tx.send(SpotInput::Trade(t(102))).await.unwrap();
        cursor_is(&state, "102").await;
        live_is(&state).await;
        let shard = shard(&state);
        assert_eq!(*shard.stream_error.read().await, None, "re-arm stream_error cleared");
        assert_eq!(shard.recovery.read().await.detail, None);
        assert_eq!(calls.load(SeqCst), 1, "contiguity proven by the cursor; no fetch");
        assert_eq!(shard.engine.lock().await.sec.trades, 3, "100..=102 exactly once");
        drop(tx);
        worker.await.unwrap();
        assert_eq!(shard.recovery.read().await.state, "live");
    }

    #[tokio::test]
    async fn heartbeat_at_cursor_after_rearm_marks_waiting_worker_live() {
        let state = Arc::new(crate::tests::state().await);
        let calls = Arc::new(AtomicUsize::new(0));
        let (tx, worker) = idle_live_worker(&state, calls.clone()).await;
        terminal_then_rearm(&state).await;
        // A stale heartbeat proves nothing about continuity.
        tx.send(SpotInput::Heartbeat(100)).await.unwrap();
        tx.send(SpotInput::Heartbeat(101)).await.unwrap();
        live_is(&state).await;
        assert_eq!(*shard(&state).stream_error.read().await, None);
        assert_eq!(calls.load(SeqCst), 1);
        assert_eq!(shard(&state).engine.lock().await.last_trade_id.as_deref(), Some("101"));
        drop(tx);
        worker.await.unwrap();
    }

    #[tokio::test]
    async fn gap_after_rearm_still_recovers_through_history() {
        let state = Arc::new(crate::tests::state().await);
        let calls = Arc::new(AtomicUsize::new(0));
        ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, t(100)).await.unwrap();
        let (tx, rx) = mpsc::channel(8);
        let seen = calls.clone();
        let worker = tokio::spawn(run_spot_worker_with_fetch(state.clone(), Symbol::Btc, rx, move |_| {
            seen.fetch_add(1, SeqCst);
            async { Ok(vec![t(100), t(101), t(102), t(103)]) }
        }));
        tx.send(SpotInput::Trade(t(101))).await.unwrap();
        cursor_is(&state, "101").await;
        terminal_then_rearm(&state).await;
        // 102 was dropped while terminal: the next trade is a gap.
        tx.send(SpotInput::Trade(t(103))).await.unwrap();
        cursor_is(&state, "103").await;
        live_is(&state).await;
        assert_eq!(calls.load(SeqCst), 2, "the gap is replayed from history");
        assert_eq!(shard(&state).engine.lock().await.sec.trades, 4);
        drop(tx);
        worker.await.unwrap();
    }

    #[tokio::test]
    async fn fast_path_leaves_other_recovery_diagnostics_untouched() {
        let state = Arc::new(crate::tests::state().await);
        let (tx, worker) = idle_live_worker(&state, Arc::new(AtomicUsize::new(0))).await;
        let shard = shard(&state);
        let other = RecoveryDiagnostics {
            state: "recovering".into(),
            detail: Some("another recovery in progress".into()),
            ..RecoveryDiagnostics::default()
        };
        *shard.recovery.write().await = other.clone();
        *shard.stream_error.write().await = Some("recovering: other".into());
        tx.send(SpotInput::Trade(t(102))).await.unwrap();
        cursor_is(&state, "102").await;
        tx.send(SpotInput::Heartbeat(102)).await.unwrap();
        drop(tx);
        worker.await.unwrap();
        let now = shard.recovery.read().await.clone();
        assert_eq!((now.state, now.detail), (other.state, other.detail), "not opted in: not a re-arm");
        assert_eq!(shard.stream_error.read().await.as_deref(), Some("recovering: other"));
    }

    #[tokio::test]
    async fn re_terminal_before_contiguous_input_stays_terminal_until_teardown() {
        let state = Arc::new(crate::tests::state().await);
        let calls = Arc::new(AtomicUsize::new(0));
        let (tx, worker) = idle_live_worker(&state, calls.clone()).await;
        terminal_then_rearm(&state).await;
        reject_source(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, "gap again".into()).await;
        tx.send(SpotInput::Trade(t(102))).await.unwrap();
        tokio::task::yield_now().await;
        assert!(!worker.is_finished(), "terminal: the worker waits for a re-arm");
        drop(tx);
        tokio::time::timeout(Duration::from_secs(2), worker).await.unwrap().unwrap();
        let shard = shard(&state);
        assert!(shard.recovery.read().await.needs_backfill(), "terminal is never cleared");
        assert!(shard.stream_error.read().await.is_some());
        assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("101"));
        assert_eq!(calls.load(SeqCst), 1);
    }

    #[tokio::test]
    async fn teardown_after_rearm_keeps_rearm_diagnostics_and_cursor() {
        let state = Arc::new(crate::tests::state().await);
        let (tx, worker) = idle_live_worker(&state, Arc::new(AtomicUsize::new(0))).await;
        terminal_then_rearm(&state).await;
        drop(tx);
        tokio::time::timeout(Duration::from_secs(2), worker).await.unwrap().unwrap();
        let shard = shard(&state);
        let now = shard.recovery.read().await.clone();
        assert_eq!(now.state, "recovering", "teardown neither marks live nor terminal");
        assert!(now.detail.unwrap().starts_with(REARM_DETAIL));
        assert_eq!(shard.engine.lock().await.last_trade_id.as_deref(), Some("101"));
        assert_eq!(shard.engine.lock().await.spot_known_frontier, None, "no obligation above the cursor");
    }

    #[tokio::test]
    async fn worker_exit_distinguishes_channel_close_from_terminal() {
        let state = Arc::new(crate::tests::state().await);
        let mut fetch = |_: RecoveryAnchor| async {
            panic!("no fetch");
            #[allow(unreachable_code)]
            Ok(Vec::new())
        };
        let mut known = 0;
        // Terminal with the channel still open: the outer loop must keep
        // waiting, even if a re-arm lands before it looks at the state.
        reject_source(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, "gap".into()).await;
        let (tx, mut rx) = mpsc::channel(8);
        let exit = spot_worker(state.clone(), Symbol::Btc, &mut rx, &mut fetch, None::<&mut NoPager>, &mut known, None);
        assert_eq!(exit.await, SpotExit::Terminal);
        assert!(!tx.is_closed());
        // A closed channel on a non-terminal source is the only `Closed`.
        let state = Arc::new(crate::tests::state().await);
        let (tx, mut rx) = mpsc::channel::<SpotInput>(8);
        drop(tx);
        let exit = spot_worker(state.clone(), Symbol::Btc, &mut rx, &mut fetch, None::<&mut NoPager>, &mut known, None);
        assert_eq!(exit.await, SpotExit::Closed);
    }

    #[tokio::test]
    async fn rearm_racing_the_terminal_exit_resumes_the_worker() {
        let state = Arc::new(crate::tests::state().await);
        ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, t(100)).await.unwrap();
        // Terminal before the worker starts: spot_worker exits `Terminal` at
        // once; the re-arm lands before any input reaches the outer loop.
        reject_source(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, "gap".into()).await;
        let (tx, rx) = mpsc::channel(8);
        let worker = tokio::spawn(run_spot_worker_with_fetch(state.clone(), Symbol::Btc, rx, |_| async {
            Ok(vec![t(100), t(101)])
        }));
        tokio::task::yield_now().await;
        let source = crate::backfill_cli::parse_source("coinbase", "spot", "BTC").unwrap();
        crate::backfill_cli::retry(&state, source).await.unwrap();
        tx.send(SpotInput::Trade(t(101))).await.unwrap();
        cursor_is(&state, "101").await;
        live_is(&state).await;
        assert!(!worker.is_finished(), "the worker outlives a re-armed terminal exit");
        drop(tx);
        worker.await.unwrap();
    }
}
