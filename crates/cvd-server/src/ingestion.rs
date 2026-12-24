use std::collections::{HashSet, VecDeque};
use std::sync::Arc;

use anyhow::Result;

use crate::aggregator::{BucketAgg, SecAgg, SecSnapshot};
use crate::types::{Exchange, Market, Symbol, Tf};
use crate::AppState;

pub struct SymbolState {
    pub sec: SecAgg,
    pub a1: BucketAgg,
    pub a5: BucketAgg,
    pub a15: BucketAgg,
    pub a30: BucketAgg,
    pub a1h: BucketAgg,
    pub cvd_closed_usdt: f64,
    pub last_trade_id: Option<String>,
    // First witnessed spot heartbeat: an origin, not an ingested trade.
    // Retained across socket workers until the first actual trade is committed.
    pub(crate) spot_bootstrap_id: Option<u64>,
    // In-memory recovery obligations handed from a closed socket worker to its
    // successor on the same shard: the highest known execution above the
    // committed cursor. Not persisted; a process restart does not carry it.
    pub(crate) spot_known_frontier: Option<u64>,
    pub(crate) drb_known_frontier: Option<Trade>,
    pub last_trade_ms: Option<i64>,
    pub recovery_from_ms: Option<i64>,
    replay_frontier_ms: Option<i64>,
    replay_ids: HashSet<String>,
    // One shared allocation per remembered id serves both the lookup set and
    // the eviction order (previously two String clones per trade).
    recent_ids: HashSet<Arc<str>>,
    recent_order: VecDeque<Arc<str>>,
    // (second, trades) of the open second last shown provisionally, so the cold
    // sweeper does not rebroadcast an unchanged projection every tick.
    provisional_mark: Option<(i64, u64)>,
}

impl SymbolState {
    pub fn new() -> Self {
        Self {
            sec: SecAgg::new(),
            a1: BucketAgg::new(),
            a5: BucketAgg::new(),
            a15: BucketAgg::new(),
            a30: BucketAgg::new(),
            a1h: BucketAgg::new(),
            cvd_closed_usdt: 0.0,
            last_trade_id: None,
            spot_bootstrap_id: None,
            spot_known_frontier: None,
            drb_known_frontier: None,
            last_trade_ms: None,
            recovery_from_ms: None,
            replay_frontier_ms: None,
            replay_ids: HashSet::new(),
            recent_ids: HashSet::new(),
            recent_order: VecDeque::new(),
            provisional_mark: None,
        }
    }

    pub(crate) fn is_duplicate(&self, trade: &Trade, ordered_ids: bool) -> bool {
        self.recovery_from_ms.is_some_and(|from| trade.timestamp_ms < from)
            || self.replay_ids.contains(&trade.id)
            || self.recent_ids.contains(trade.id.as_str())
            || (ordered_ids
                && self.last_trade_id.as_ref().is_some_and(|last| {
                    last.parse::<u64>()
                        .ok()
                        .zip(trade.id.parse::<u64>().ok())
                        .is_some_and(|(previous, current)| current <= previous)
                }))
    }

    pub fn remember_replay(&mut self, trades: &[Trade]) {
        // Retain exact replay identities until the live stream crosses the fence.
        // Unlike a timestamp watermark, this cannot hide an unseen queued trade.
        self.replay_frontier_ms = trades.iter().map(|t| t.timestamp_ms).max();
        self.replay_ids = trades.iter().map(|t| t.id.clone()).collect();
    }

    fn remember(&mut self, trade: &Trade) {
        if self.replay_frontier_ms.is_some_and(|end| trade.timestamp_ms > end) {
            self.replay_ids.clear();
            self.replay_frontier_ms = None;
        }
        // Reuse the existing buffer: no allocation once capacity fits the ids.
        match self.last_trade_id.as_mut() {
            Some(last) => {
                last.clear();
                last.push_str(&trade.id);
            }
            None => self.last_trade_id = Some(trade.id.clone()),
        }
        self.spot_bootstrap_id = None;
        self.last_trade_ms = Some(trade.timestamp_ms);
        let id: Arc<str> = Arc::from(trade.id.as_str());
        if self.recent_ids.insert(id.clone()) {
            self.recent_order.push_back(id);
        }
        if self.recent_order.len() > 4096 {
            if let Some(oldest) = self.recent_order.pop_front() {
                self.recent_ids.remove(&oldest);
            }
        }
    }

    pub fn restore_minutes(&mut self, minutes: &[crate::Bar], last_closed_time: i64) {
        let next_minute_ms = (last_closed_time + 1) * 1000;
        for (tf, bucket) in
            [(Tf::M5, &mut self.a5), (Tf::M15, &mut self.a15), (Tf::M30, &mut self.a30), (Tf::H1, &mut self.a1h)]
        {
            let start_ms = next_minute_ms / tf.ms() * tf.ms();
            for bar in minutes.iter().filter(|bar| bar.time * 1000 >= start_ms && bar.time <= last_closed_time) {
                crate::aggregator::push_bucket(
                    bucket,
                    tf,
                    bar.time * 1000,
                    bar.price_open,
                    bar.price_high,
                    bar.price_low,
                    bar.price_close,
                    bar.delta_usdt,
                    bar.buy_volume_base,
                    bar.sell_volume_base,
                    bar.buy_volume_usdt,
                    bar.sell_volume_usdt,
                    bar.trades,
                );
            }
        }
    }

    /// Event-time watermark finalization. A trade in open second `s` proves, by
    /// the out-of-order and rewind guards in `ingest_trade`, that no trade
    /// earlier than `s` can ever be accepted. A bucket whose id precedes the
    /// bucket of `s` is therefore already final and only waits for the next
    /// trade to close it. Closes those buckets exactly as the next
    /// `flush_second` would, leaving each crossed bucket empty at the new id so
    /// the later real flush yields identical state (no double close, no
    /// invented bucket, cumulative CVD advanced once). The open second itself is
    /// untouched: it may still receive same-second trades.
    fn take_crossed_buckets(&mut self) -> Vec<(Tf, crate::Bar)> {
        let Some(sec) = self.sec.cur_sec else {
            return Vec::new();
        };
        let ts_ms = sec * 1000 + 999;
        let mut closed = Vec::new();
        for (tf, bucket) in [
            (Tf::M1, &mut self.a1),
            (Tf::M5, &mut self.a5),
            (Tf::M15, &mut self.a15),
            (Tf::M30, &mut self.a30),
            (Tf::H1, &mut self.a1h),
        ] {
            let crossed = bucket.cur_bucket_id.is_some_and(|id| id < ts_ms / tf.ms())
                && bucket.trades > 0
                && !bucket.last_price.is_nan();
            if !crossed {
                continue;
            }
            // A zero-trade push closes the old bucket and leaves an empty one at
            // the new id; push_bucket's empty-bucket path then treats the real
            // flush of this second exactly like a fresh bucket.
            let Some(mut bar) = crate::aggregator::push_bucket(
                bucket,
                tf,
                ts_ms,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                0.0,
                0.0,
                0.0,
                0.0,
                0.0,
                0,
            ) else {
                continue;
            };
            if tf == Tf::M1 {
                self.cvd_closed_usdt += bar.delta_usdt;
            }
            bar.cvd_usdt = self.cvd_closed_usdt;
            closed.push((tf, bar));
        }
        closed
    }

    /// Display-only projection of the open second onto clones of the buckets,
    /// computed exactly as `flush_second` would. Never persisted and never
    /// mutates engine or cumulative state. Constraint: exchanges provide no
    /// event-time watermark during silence, so an open second can never be
    /// finalized from the wall clock (a delayed same-second trade must still be
    /// accepted). Tfs whose unclosed bucket the open second would cross are
    /// skipped so no bar is shown ahead of its predecessor.
    pub(crate) fn provisional_live_bars(&self) -> Vec<(Tf, crate::Bar)> {
        let Some(snap) = self.sec.snapshot().filter(|snap| snap.trades > 0) else {
            return Vec::new();
        };
        let ts_ms = snap.sec * 1000 + 999;
        let mut out = Vec::with_capacity(5);
        let mut current_cvd = self.cvd_closed_usdt;
        for (tf, bucket) in
            [(Tf::M1, &self.a1), (Tf::M5, &self.a5), (Tf::M15, &self.a15), (Tf::M30, &self.a30), (Tf::H1, &self.a1h)]
        {
            if bucket.cur_bucket_id.is_some_and(|id| id != ts_ms / tf.ms()) && bucket.trades > 0 {
                continue;
            }
            let mut projected = bucket.clone();
            push_snapshot(&mut projected, tf, ts_ms, &snap);
            if tf == Tf::M1 {
                current_cvd = self.cvd_closed_usdt + projected.delta_usdt;
            }
            out.push((tf, crate::make_live_bar(&projected, tf, ts_ms, current_cvd)));
        }
        out
    }
}

fn push_snapshot(bucket: &mut BucketAgg, tf: Tf, ts_ms: i64, snap: &SecSnapshot) {
    let _ = crate::aggregator::push_bucket(
        bucket,
        tf,
        ts_ms,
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
    );
}

/// Wall-clock slack before an idle open second is shown provisionally.
pub(crate) const PROVISIONAL_GRACE_MS: i64 = 250;
const COLD_SWEEP_INTERVAL_MS: u64 = 250;

/// Cold-source last-second flush for one source. Holds the engine lock for the
/// whole step, like `ingest_trade`, so it serializes with live trades and
/// publication stays chronological. Skipped while recovering or awaiting
/// backfill: recovery replay owns all state in those phases.
pub(crate) async fn sweep_cold_source(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    now_ms: i64,
) {
    let shard = crate::pick_shard(state, exchange, market, symbol);
    let mut guard = shard.engine.lock().await;
    if state.stop.is_stopping() {
        return;
    }
    let Some(sec) = guard.sec.cur_sec else {
        return;
    };
    {
        let recovery = shard.recovery.read().await;
        if recovery.is_recovering() || recovery.needs_backfill() {
            return;
        }
    }
    let engine = &mut *guard;
    // 1. Event-time final: close buckets that precede the open second.
    let closed = engine.take_crossed_buckets();
    if !closed.is_empty() {
        let pending: Vec<_> = closed
            .iter()
            .map(|(tf, bar)| crate::persistence::PendingBar::new(exchange, market, symbol, *tf, bar))
            .collect();
        while let Err(error) = state.outbox.enqueue_batch(&pending).await {
            eprintln!("outbox enqueue failed; cold flush paused without discarding bars: {error}");
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
        for (tf, bar) in closed {
            crate::push_publish(state, exchange, market, symbol, tf, bar).await;
        }
        *shard.cvd_closed_usdt.write().await = engine.cvd_closed_usdt;
    }
    // 2. Open second: provisional display only, once the wall clock passes it.
    if now_ms < (sec + 1) * 1000 + PROVISIONAL_GRACE_MS {
        return;
    }
    let mark = (sec, engine.sec.trades);
    if engine.provisional_mark == Some(mark) {
        return;
    }
    for (tf, bar) in engine.provisional_live_bars() {
        crate::broadcast_live_payload(state, exchange, market, symbol, tf, bar).await;
    }
    engine.provisional_mark = Some(mark);
}

pub(crate) async fn run_cold_source_sweeper(state: Arc<AppState>) {
    loop {
        // Only the idle wait is interruptible; a sweep in progress completes.
        tokio::select! {
            biased;
            () = state.stop.wait() => return,
            () = tokio::time::sleep(std::time::Duration::from_millis(COLD_SWEEP_INTERVAL_MS)) => {}
        }
        let now_ms = chrono::Utc::now().timestamp_millis();
        for &(exchange, market, symbol) in state.shards.keys() {
            if state.stop.is_stopping() {
                return;
            }
            sweep_cold_source(&state, exchange, market, symbol, now_ms).await;
        }
    }
}

#[derive(Clone, Debug)]
pub struct Trade {
    pub id: String,
    pub timestamp_ms: i64,
    pub price: f64,
    pub base: f64,
    pub quote: f64,
    pub is_buy: bool,
}

impl Trade {
    fn validate(&self) -> Result<()> {
        anyhow::ensure!(!self.id.is_empty() && self.timestamp_ms > 0, "missing trade identity or timestamp");
        anyhow::ensure!(
            [self.price, self.base, self.quote].into_iter().all(|value| value.is_finite() && value > 0.0),
            "invalid trade price or volume"
        );
        Ok(())
    }
}

pub async fn ingest_trade(
    state: &AppState,
    exchange: Exchange,
    market: Market,
    symbol: Symbol,
    trade: Trade,
) -> Result<()> {
    trade.validate()?;
    let shard = crate::pick_shard(state, exchange, market, symbol);
    let mut guard = shard.engine.lock().await;
    anyhow::ensure!(!state.stop.is_stopping(), "server is stopping; trade not ingested");
    anyhow::ensure!(!shard.recovery.read().await.needs_backfill(), "source requires historical backfill");
    let engine = &mut *guard;
    if engine.is_duplicate(&trade, true) {
        return Ok(());
    }
    anyhow::ensure!(
        engine.last_trade_ms.is_none_or(|last| trade.timestamp_ms >= last),
        "unseen out-of-order trade cannot be silently skipped: {}",
        trade.id
    );
    let second = trade.timestamp_ms / 1000;
    anyhow::ensure!(
        !engine.sec.cur_sec.is_some_and(|current| second < current),
        "late trade would rewind a closed second: {}",
        trade.id
    );
    if engine.sec.cur_sec.is_some_and(|current| second > current) {
        if let Some(snapshot) = engine.sec.snapshot() {
            crate::flush_second(
                state,
                exchange,
                market,
                symbol,
                &mut engine.a1,
                &mut engine.a5,
                &mut engine.a15,
                &mut engine.a30,
                &mut engine.a1h,
                &mut engine.cvd_closed_usdt,
                &snapshot,
            )
            .await;
            *shard.cvd_closed_usdt.write().await = engine.cvd_closed_usdt;
        }
    }
    let delta = if trade.is_buy { trade.quote } else { -trade.quote };
    let (buy_base, sell_base, buy_quote, sell_quote) =
        if trade.is_buy { (trade.base, 0.0, trade.quote, 0.0) } else { (0.0, trade.base, 0.0, trade.quote) };
    if engine.sec.cur_sec == Some(second) {
        engine.sec.add(trade.price, delta, buy_base, sell_base, buy_quote, sell_quote, symbol);
    } else {
        engine.sec.reset_to(second, trade.price, delta, buy_base, sell_base, buy_quote, sell_quote, symbol);
    }
    engine.remember(&trade);
    let recovery = shard.recovery.read().await;
    if !recovery.is_recovering() && !recovery.needs_backfill() {
        drop(recovery);
        *shard.stream_error.write().await = None;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trade(id: &str, timestamp_ms: i64) -> Trade {
        Trade { id: id.into(), timestamp_ms, price: 100.0, base: 1.0, quote: 100.0, is_buy: true }
    }

    #[tokio::test]
    async fn reconnect_keeps_partial_second_and_all_buckets() {
        let state = crate::tests::state().await;
        let ingest = |trade| ingest_trade(&state, Exchange::Binance, Market::Spot, Symbol::Btc, trade);
        ingest(trade("1", 60_001)).await.unwrap();
        ingest(trade("2", 61_001)).await.unwrap();
        ingest(trade("2", 61_001)).await.unwrap();
        ingest(trade("3", 61_500)).await.unwrap();
        let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
        let engine = shard.engine.lock().await;
        assert_eq!(engine.sec.trades, 2);
        for bucket in [&engine.a1, &engine.a5, &engine.a15, &engine.a30, &engine.a1h] {
            assert_eq!(bucket.trades, 1);
            assert_eq!(bucket.delta_usdt, 100.0);
        }
    }

    #[tokio::test]
    async fn hour_boundary_enqueues_all_timeframes_with_consistent_cvd() {
        let state = crate::tests::state().await;
        for (id, timestamp) in [("1", 3_599_001), ("2", 3_600_001), ("3", 3_601_001)] {
            ingest_trade(&state, Exchange::Binance, Market::Spot, Symbol::Btc, trade(id, timestamp)).await.unwrap();
        }
        assert_eq!(state.outbox.pending_count().await.unwrap(), 5);
        let shard = crate::pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
        assert_eq!(*shard.cvd_closed_usdt.read().await, 100.0);
        for tf in [Tf::M1, Tf::M5, Tf::M15, Tf::M30, Tf::H1] {
            let history = shard.for_tf(tf).0.read().await;
            assert_eq!(history.len(), 1);
            let closed = history.back().unwrap();
            assert_eq!(closed.time, 3599);
            assert_eq!(closed.delta_usdt, 100.0);
            assert_eq!(closed.cvd_usdt, 100.0);
            let live = shard.live_bar_for_tf(tf).read().await;
            assert_eq!(live.as_ref().unwrap().cvd_usdt, 200.0);
        }
    }

    #[tokio::test]
    async fn late_trade_does_not_rewind_aggregation() {
        let state = crate::tests::state().await;
        ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, trade("first", 61_001)).await.unwrap();
        assert!(ingest_trade(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc, trade("late", 60_001))
            .await
            .is_err());
        let engine = crate::pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc).engine.lock().await;
        assert_eq!(engine.sec.cur_sec, Some(61));
        assert_eq!(engine.sec.trades, 1);
    }

    async fn pending(state: &AppState) -> i64 {
        state.outbox.pending_count().await.unwrap()
    }

    #[tokio::test]
    async fn cold_minute_closes_on_event_time_watermark_without_next_second() {
        let state = crate::tests::state().await;
        let (ex, m, s) = (Exchange::Binance, Market::Spot, Symbol::Btc);
        ingest_trade(&state, ex, m, s, trade("1", 59_500)).await.unwrap();
        ingest_trade(&state, ex, m, s, trade("2", 60_100)).await.unwrap();
        assert_eq!(pending(&state).await, 0, "baseline: minute waits for a later second");
        // Wall clock still inside second 60: only the event-time-final minute closes.
        sweep_cold_source(&state, ex, m, s, 60_200).await;
        assert_eq!(pending(&state).await, 1);
        let shard = crate::pick_shard(&state, ex, m, s);
        {
            let history = shard.for_tf(Tf::M1).0.read().await;
            let closed = history.back().unwrap();
            assert_eq!((history.len(), closed.time, closed.trades), (1, 59, 1));
            assert_eq!((closed.delta_usdt, closed.cvd_usdt), (100.0, 100.0));
        }
        assert_eq!(*shard.cvd_closed_usdt.read().await, 100.0);
        assert!(shard.live_bar_for_tf(Tf::M1).read().await.is_none(), "open second not shown early");
        // Idempotent, and the open second still accepts same-second trades.
        sweep_cold_source(&state, ex, m, s, 60_300).await;
        ingest_trade(&state, ex, m, s, trade("3", 60_900)).await.unwrap();
        ingest_trade(&state, ex, m, s, trade("4", 61_000)).await.unwrap();
        assert_eq!(pending(&state).await, 1, "no double close");
        let engine = shard.engine.lock().await;
        assert_eq!((engine.cvd_closed_usdt, engine.a1.trades, engine.a1.delta_usdt), (100.0, 2, 200.0));
        assert_eq!((engine.a5.trades, engine.a1h.trades), (3, 3), "higher buckets untouched");
        drop(engine);
        let live = shard.live_bar_for_tf(Tf::M1).read().await.clone().unwrap();
        assert_eq!((live.time, live.trades, live.cvd_usdt), (119, 2, 300.0));
    }

    #[tokio::test]
    async fn cold_flush_matches_normal_flush_across_hour() {
        let (ex, m, s) = (Exchange::Binance, Market::Spot, Symbol::Btc);
        let swept = crate::tests::state().await;
        let normal = crate::tests::state().await;
        for (id, ts) in [("1", 3_599_001), ("2", 3_600_001)] {
            ingest_trade(&swept, ex, m, s, trade(id, ts)).await.unwrap();
            ingest_trade(&normal, ex, m, s, trade(id, ts)).await.unwrap();
        }
        sweep_cold_source(&swept, ex, m, s, 3_600_500).await;
        assert_eq!(pending(&swept).await, 5);
        for state in [&swept, &normal] {
            ingest_trade(state, ex, m, s, trade("3", 3_601_001)).await.unwrap();
        }
        assert_eq!(pending(&swept).await, pending(&normal).await);
        for tf in [Tf::M1, Tf::M5, Tf::M15, Tf::M30, Tf::H1] {
            let a = crate::pick_shard(&swept, ex, m, s).for_tf(tf).0.read().await.back().cloned().unwrap();
            let b = crate::pick_shard(&normal, ex, m, s).for_tf(tf).0.read().await.back().cloned().unwrap();
            assert_eq!((a.time, a.trades, a.delta_usdt, a.cvd_usdt), (b.time, b.trades, b.delta_usdt, b.cvd_usdt));
            let la = crate::pick_shard(&swept, ex, m, s).live_bar_for_tf(tf).read().await.clone().unwrap();
            let lb = crate::pick_shard(&normal, ex, m, s).live_bar_for_tf(tf).read().await.clone().unwrap();
            assert_eq!((la.time, la.trades, la.cvd_usdt), (lb.time, lb.trades, lb.cvd_usdt));
        }
    }

    #[tokio::test]
    async fn idle_open_second_is_provisional_and_accepts_late_same_second_trade() {
        let state = crate::tests::state().await;
        let (ex, m, s) = (Exchange::Coinbase, Market::Spot, Symbol::Btc);
        ingest_trade(&state, ex, m, s, trade("a", 61_001)).await.unwrap();
        let shard = crate::pick_shard(&state, ex, m, s);
        sweep_cold_source(&state, ex, m, s, 62_000 + PROVISIONAL_GRACE_MS - 1).await;
        assert!(shard.live_bar_for_tf(Tf::M1).read().await.is_none(), "inside grace");
        sweep_cold_source(&state, ex, m, s, 62_400).await;
        let live = shard.live_bar_for_tf(Tf::M1).read().await.clone().unwrap();
        assert_eq!((live.time, live.trades, live.cvd_usdt), (119, 1, 100.0));
        assert_eq!(pending(&state).await, 0, "provisional is never persisted");
        let rev = shard.rev.load(std::sync::atomic::Ordering::Acquire);
        sweep_cold_source(&state, ex, m, s, 62_600).await;
        assert_eq!(shard.rev.load(std::sync::atomic::Ordering::Acquire), rev, "unchanged second not rebroadcast");
        {
            let engine = shard.engine.lock().await;
            assert_eq!((engine.sec.cur_sec, engine.a1.trades, engine.cvd_closed_usdt), (Some(61), 0, 0.0));
        }
        // A delayed trade of the provisionally shown second is still accepted.
        ingest_trade(&state, ex, m, s, trade("b", 61_900)).await.unwrap();
        sweep_cold_source(&state, ex, m, s, 62_700).await;
        let live = shard.live_bar_for_tf(Tf::M1).read().await.clone().unwrap();
        assert_eq!((live.trades, live.cvd_usdt), (2, 200.0));
        ingest_trade(&state, ex, m, s, trade("c", 62_800)).await.unwrap();
        let engine = shard.engine.lock().await;
        assert_eq!((engine.a1.trades, engine.a1.delta_usdt, engine.cvd_closed_usdt), (2, 200.0, 0.0));
    }

    #[tokio::test]
    async fn provisional_skips_crossed_bucket_and_recovery_is_left_alone() {
        let state = crate::tests::state().await;
        let (ex, m, s) = (Exchange::Binance, Market::Spot, Symbol::Btc);
        ingest_trade(&state, ex, m, s, trade("1", 59_500)).await.unwrap();
        ingest_trade(&state, ex, m, s, trade("2", 60_100)).await.unwrap();
        let shard = crate::pick_shard(&state, ex, m, s);
        shard.recovery.write().await.state = "recovering".into();
        sweep_cold_source(&state, ex, m, s, 90_000).await;
        assert_eq!(pending(&state).await, 0, "recovery owns state");
        {
            let engine = shard.engine.lock().await;
            assert_eq!((engine.a1.trades, engine.cvd_closed_usdt), (1, 0.0));
            // Projection never shows the next minute ahead of its unclosed predecessor.
            assert!(engine.provisional_live_bars().iter().all(|(tf, _)| *tf != Tf::M1));
        }
        shard.recovery.write().await.state = "live".into();
        sweep_cold_source(&state, ex, m, s, 90_000).await;
        assert_eq!(pending(&state).await, 1);
        let live = shard.live_bar_for_tf(Tf::M1).read().await.clone().unwrap();
        assert_eq!((live.time, live.trades, live.cvd_usdt), (119, 1, 200.0));
    }

    #[test]
    fn remembered_ids_share_one_allocation_and_evict_in_order() {
        let mut engine = SymbolState::new();
        for i in 0..4100u64 {
            engine.remember(&trade(&i.to_string(), 1_000 + i as i64));
        }
        assert_eq!((engine.recent_ids.len(), engine.recent_order.len()), (4096, 4096));
        assert!(!engine.is_duplicate(&trade("3", 1), false));
        assert!(engine.is_duplicate(&trade("4099", 9_999), false));
        assert_eq!(engine.last_trade_id.as_deref(), Some("4099"));
        assert!(engine.recent_order.iter().all(|id| std::sync::Arc::strong_count(id) == 2));
    }

    #[test]
    fn restart_rebuilds_only_unfinished_higher_buckets() {
        let mut first = crate::tests::bar(59, 110.0);
        first.delta_usdt = 10.0;
        let mut second = crate::tests::bar(119, 113.0);
        second.delta_usdt = 3.0;
        let mut engine = SymbolState::new();
        engine.restore_minutes(&[first, second], 119);
        assert_eq!(engine.a1.trades, 0);
        assert_eq!(engine.a5.delta_usdt, 13.0);
        assert_eq!(engine.a1h.trades, 2);
        let mut boundary = SymbolState::new();
        boundary.restore_minutes(&[crate::tests::bar(3599, 120.0)], 3599);
        assert_eq!(boundary.a5.trades, 0);
        assert_eq!(boundary.a1h.trades, 0);
    }
}
