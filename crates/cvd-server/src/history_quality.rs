//! Opt-in compact wire form of per-bar quality for `GET /history`.
//!
//! `quality=compact-v1` moves each `bar.quality` into one top-level sparse
//! `quality_v1` array of positional tuples. Every other field is unchanged and
//! the original objects can be rebuilt exactly. The legacy form is the default.
use crate::models::HistoryPayload;
use crate::quality::{BarQuality, SourceQuality};
use serde::{Deserialize, Serialize, Serializer};

const COMPACT_V1: &str = "compact-v1";

/// Kept apart from the selection `Params`, which `/ws` shares.
#[derive(Debug, Deserialize)]
pub(crate) struct QualityParams {
    quality: Option<String>,
}

impl QualityParams {
    /// Any other value keeps the legacy form.
    pub(crate) fn is_compact_v1(&self) -> bool {
        self.quality.as_deref() == Some(COMPACT_V1)
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct CompactHistory {
    /// Its bars no longer carry `quality`.
    #[serde(flatten)]
    page: HistoryPayload,
    /// Ascending by bar index; bars without observations have no entry.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    quality_v1: Vec<BarEvidence>,
}

impl From<HistoryPayload> for CompactHistory {
    fn from(mut page: HistoryPayload) -> Self {
        let quality_v1 = page
            .bars
            .iter_mut()
            .enumerate()
            .filter_map(|(index, bar)| {
                let time = bar.time;
                bar.quality.take().map(|quality| BarEvidence { index, time, quality })
            })
            .collect();
        Self { page, quality_v1 }
    }
}

#[derive(Debug)]
struct BarEvidence {
    index: usize,
    time: i64,
    quality: BarQuality,
}

/// `[barIndex, barTime, observed_at_ms, status_observed_at_ms, bar_state,
/// coverage, expected_sources, present_sources, sources]`
impl Serialize for BarEvidence {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let q = &self.quality;
        (
            self.index,
            self.time,
            q.observed_at_ms,
            q.status_observed_at_ms,
            q.bar_state,
            q.coverage,
            q.expected_sources,
            q.present_sources,
            Sources(&q.sources),
        )
            .serialize(serializer)
    }
}

/// `[[exchange, market, bar_time, contribution, recovery, last_trade_ms], ...]`
struct Sources<'a>(&'a [SourceQuality]);

impl Serialize for Sources<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(
            self.0.iter().map(|s| {
                (s.exchange.as_str(), s.market.as_str(), s.bar_time, s.contribution, s.recovery, s.last_trade_ms)
            }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Bar, ValidityMark};
    use crate::quality::{BarState, Contribution, Coverage, SourceState};
    use crate::{Exchange, Market, MarketCategory, Symbol};
    use axum::extract::{Query, State};
    use axum::response::IntoResponse;
    use serde_json::{json, Value};

    /// Deterministic full-mantissa values in [0, 1).
    struct Rng(u64);
    impl Rng {
        fn unit(&mut self) -> f64 {
            // SplitMix64
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
        }
        fn below(&mut self, n: i64) -> i64 {
            (self.unit() * n as f64) as i64
        }
    }

    fn cents(x: f64) -> f64 {
        (x * 100.0).round() / 100.0
    }

    const FIRST: i64 = 1_766_000_039;

    /// Valid positive OHLC, consistent volume/delta/CVD, no quality.
    fn bars(n: usize) -> Vec<Bar> {
        let mut rng = Rng(7);
        let (mut price, mut cvd, mut aggregate_cvd) = (87_654.32, 1_234_567.890_123, -7_654_321.098_765);
        (0..n)
            .map(|i| {
                let open = price;
                let close = cents(open * (1.0 + (rng.unit() - 0.5) * 0.002));
                let high = cents(open.max(close) + rng.unit() * 25.0);
                let low = cents(open.min(close) - rng.unit() * 25.0);
                price = close;
                let (buy, sell) = (rng.unit() * 12.0, rng.unit() * 12.0);
                let (more_buy, more_sell) = (buy + rng.unit() * 6.0, sell + rng.unit() * 6.0);
                let mid = (open + close) / 2.0;
                let skew = 1.0 + (rng.unit() - 0.5) * 0.0001;
                cvd += (buy - sell) * mid;
                aggregate_cvd += (more_buy - more_sell) * mid;
                Bar {
                    time: FIRST + 60 * i as i64,
                    price_open: open,
                    price_high: high,
                    price_low: low,
                    price_close: close,
                    aggregate_price_open: open * skew,
                    aggregate_price_high: high * skew,
                    aggregate_price_low: low * skew,
                    aggregate_price_close: close * skew,
                    delta_usdt: (buy - sell) * mid,
                    aggregate_delta_usdt: (more_buy - more_sell) * mid,
                    cvd_usdt: cvd,
                    aggregate_cvd_usdt: aggregate_cvd,
                    buy_volume_base: buy,
                    aggregate_buy_volume_base: more_buy,
                    sell_volume_base: sell,
                    aggregate_sell_volume_base: more_sell,
                    buy_volume_usdt: buy * mid,
                    aggregate_buy_volume_usdt: more_buy * mid,
                    sell_volume_usdt: sell * mid,
                    aggregate_sell_volume_usdt: more_sell * mid,
                    quality: None,
                    trades: 100 + rng.below(4_000) as u64,
                }
            })
            .collect()
    }

    fn page(bars: Vec<Bar>) -> HistoryPayload {
        let (oldest, newest) = (bars.first().map(|b| b.time), bars.last().map(|b| b.time));
        HistoryPayload {
            series: crate::SPOT_SERIES,
            has_more_before: true,
            has_more_after: false,
            oldest_time: oldest,
            newest_time: newest,
            realtime_enabled: true,
            invalid_times: vec![FIRST - 60],
            coverage_from: oldest,
            coverage_to: None,
            epoch: 1_766_123_456_789,
            validity: newest.map(|time| ValidityMark { time, rev: 42, valid: true }).into_iter().collect(),
            bars,
        }
    }

    fn source(exchange: Exchange, market: Market, state: SourceState) -> SourceQuality {
        SourceQuality {
            exchange,
            market,
            bar_time: Some(FIRST),
            contribution: Contribution::Carried,
            recovery: state,
            last_trade_ms: Some(FIRST * 1000 + 17),
        }
    }

    fn quality(state: BarState, status: Option<i64>, sources: Vec<SourceQuality>) -> BarQuality {
        BarQuality {
            observed_at_ms: FIRST * 1000 + 999,
            status_observed_at_ms: status,
            bar_state: state,
            coverage: Coverage::Unverified,
            expected_sources: 3,
            present_sources: 1,
            sources,
        }
    }

    /// Bars 0 and 3 have no observations; 1 mixes sources, 2 has none, 4 has every status.
    fn mixed() -> HistoryPayload {
        let mut bars = bars(5);
        let mut missing = source(Exchange::Coinbase, Market::Spot, SourceState::Unknown);
        missing.bar_time = None;
        missing.contribution = Contribution::Missing;
        missing.last_trade_ms = None;
        let mut same = source(Exchange::Binance, Market::Spot, SourceState::Live);
        same.contribution = Contribution::SameBucket;
        same.bar_time = Some(bars[1].time);
        bars[1].quality = Some(quality(
            BarState::Elapsed,
            None,
            vec![same, source(Exchange::Binance, Market::SpotUsdc, SourceState::NeedsBackfill), missing],
        ));
        bars[2].quality = Some(quality(BarState::Elapsed, Some(5), Vec::new()));
        // Order is evidence too: deliberately not the producer's sorted order.
        bars[4].quality = Some(quality(
            BarState::Forming,
            Some(FIRST * 1000 + 1_500),
            vec![
                source(Exchange::Coinbase, Market::Usdc, SourceState::Unavailable),
                source(Exchange::Coinbase, Market::Spot, SourceState::Recovering),
                source(Exchange::Binance, Market::UsdmUsdc, SourceState::Starting),
                source(Exchange::Binance, Market::Usdm, SourceState::Unknown),
                source(Exchange::Binance, Market::Spot, SourceState::Live),
                source(Exchange::Binance, Market::SpotUsdc, SourceState::NeedsBackfill),
            ],
        ));
        page(bars)
    }

    fn legacy_json(page: HistoryPayload) -> String {
        serde_json::to_string(&page).unwrap()
    }

    fn compact_json(page: HistoryPayload) -> String {
        serde_json::to_string(&CompactHistory::from(page)).unwrap()
    }

    fn parse(json: &str) -> Value {
        serde_json::from_str(json).unwrap()
    }

    /// Name each position of a tuple, refusing any other arity.
    fn named(names: &[&str], tuple: &Value) -> serde_json::Map<String, Value> {
        let tuple = tuple.as_array().unwrap();
        assert_eq!(tuple.len(), names.len(), "{tuple:?}");
        names.iter().map(|name| name.to_string()).zip(tuple.iter().cloned()).collect()
    }

    /// Independent client-side expansion, written from the documented layout.
    fn expand(mut compact: Value) -> Value {
        let root = compact.as_object_mut().unwrap();
        let evidence = root.remove("quality_v1");
        let bars = root["bars"].as_array_mut().unwrap();
        assert!(bars.iter().all(|bar| bar.get("quality").is_none()));
        let Some(evidence) = evidence else { return compact };
        let evidence = evidence.as_array().unwrap();
        assert!(!evidence.is_empty());
        let mut last = None;
        for tuple in evidence {
            let mut q = named(
                &[
                    "index",
                    "time",
                    "observed_at_ms",
                    "status_observed_at_ms",
                    "bar_state",
                    "coverage",
                    "expected_sources",
                    "present_sources",
                    "sources",
                ],
                tuple,
            );
            let index = q.remove("index").unwrap().as_u64().unwrap();
            assert!(last < Some(index), "indexes must ascend");
            last = Some(index);
            let bar = &mut bars[index as usize];
            assert_eq!(q.remove("time").unwrap(), bar["time"]);
            for source in q["sources"].as_array_mut().unwrap() {
                *source = Value::Object(named(
                    &["exchange", "market", "bar_time", "contribution", "recovery", "last_trade_ms"],
                    source,
                ));
            }
            bar["quality"] = Value::Object(q);
        }
        compact
    }

    #[test]
    fn compact_history_expands_exactly_to_legacy() {
        let compact = parse(&compact_json(mixed()));
        assert_eq!(compact["quality_v1"].as_array().unwrap().len(), 3);
        assert_eq!(expand(compact), parse(&legacy_json(mixed())));
    }

    #[test]
    fn compact_history_tuple_layout_is_pinned() {
        let compact = parse(&compact_json(mixed()));
        let (observed, trade) = (FIRST * 1000 + 999, FIRST * 1000 + 17);
        assert_eq!(
            compact["quality_v1"][0],
            json!([
                1,
                FIRST + 60,
                observed,
                null,
                "elapsed",
                "unverified",
                3,
                1,
                [
                    ["binance", "spot", FIRST + 60, "same_bucket", "live", trade],
                    ["binance", "spot_usdc", FIRST, "carried", "needs_backfill", trade],
                    ["coinbase", "spot", null, "missing", "unknown", null]
                ]
            ])
        );
        assert_eq!(compact["quality_v1"][1], json!([2, FIRST + 120, observed, 5, "elapsed", "unverified", 3, 1, []]));
        assert_eq!(compact["quality_v1"][2][0], 4);
        assert_eq!(compact["quality_v1"][2][4], "forming");
    }

    /// Without observations the two forms are the same bytes, and nothing is null.
    #[test]
    fn compact_history_without_quality_equals_legacy() {
        for n in [0, 4] {
            let compact = compact_json(page(bars(n)));
            assert_eq!(compact, legacy_json(page(bars(n))));
            assert!(!compact.contains("quality"));
        }
    }

    fn format(query: &str) -> Result<Query<QualityParams>, axum::extract::rejection::QueryRejection> {
        Query::try_from_uri(&format!("/history?{query}").parse().unwrap())
    }

    #[test]
    fn only_the_exact_format_name_opts_in() {
        let compact = |query: &str| format(query).is_ok_and(|q| q.is_compact_v1());
        assert!(compact("quality=compact-v1"));
        assert!(compact("exchange=binance&symbol=BTC&quality=compact-v1&limit=5"));
        for query in [
            "",
            "exchange=binance",
            "quality",
            "quality=",
            "quality=full",
            "quality=compact-v2",
            "quality=COMPACT-V1",
            "Quality=compact-v1",
            // Repeated keys are not a new error: they stay legacy too.
            "quality=compact-v1&quality=compact-v1",
        ] {
            assert!(!compact(query), "{query}");
        }
    }

    #[tokio::test]
    async fn format_does_not_change_selection_errors() {
        let state = std::sync::Arc::new(crate::tests::state().await);
        let mut seen = Vec::new();
        for suffix in ["", "&quality=other", "&quality=compact-v1", "&quality=a&quality=b"] {
            let query = format!("exchange=nowhere&market=spot&symbol=BTC&tf=1m{suffix}");
            let params = Query::try_from_uri(&format!("/history?{query}").parse().unwrap()).unwrap();
            let response = crate::history_route(State(state.clone()), format(&query), params).await.into_response();
            let (status, headers) = (response.status(), response.headers().clone());
            assert!(status.is_client_error(), "{status}");
            seen.push((status, headers, axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap()));
        }
        assert!(seen.iter().all(|response| *response == seen[0]));
    }

    /// Every bar observed by the three BTC spot sources. `/history` serves stored
    /// observations, whose delivery-time status is still unset; `enriched` fills
    /// it with varying clocks and states as an upper bound.
    fn measured_page(enriched: bool) -> HistoryPayload {
        let mut rng = Rng(11);
        let mut bars = bars(1600);
        for (i, bar) in bars.iter_mut().enumerate() {
            let observed_at = (bar.time + 1) * 1000 + rng.below(1_000);
            let carried = i % 37 == 0;
            let sources = vec![
                (Exchange::Binance, Market::Spot, Some(bar.time)),
                (Exchange::Binance, Market::SpotUsdc, Some(bar.time - if carried { 60 } else { 0 })),
                (Exchange::Coinbase, Market::Spot, (i % 211 != 0).then_some(bar.time)),
            ];
            let mut quality = BarQuality::observe(Symbol::Btc, MarketCategory::Spot, bar.time, sources, observed_at);
            if enriched {
                quality.status_observed_at_ms = Some(observed_at + 1 + rng.below(40));
                for source in &mut quality.sources {
                    source.recovery = if rng.below(50) == 0 { SourceState::Recovering } else { SourceState::Live };
                    source.last_trade_ms = Some(observed_at - rng.below(1_500));
                }
            }
            bar.quality = Some(quality);
        }
        page(bars)
    }

    /// Writes both forms of one page for external size/parse measurements.
    #[test]
    #[ignore = "writes measurement files; set CVD_P1_OUT to a new directory path"]
    fn write_p1_history_measurement() {
        let out =
            std::path::PathBuf::from(std::env::var_os("CVD_P1_OUT").expect("CVD_P1_OUT must name a new directory"));
        std::fs::create_dir(&out).expect("CVD_P1_OUT must be creatable and not already exist");
        for (enriched, legacy_name, compact_name) in [
            (false, "p1-legacy.json", "p1-compact.json"),
            (true, "p1-enriched-legacy.json", "p1-enriched-compact.json"),
        ] {
            let page = measured_page(enriched);
            assert_eq!(page.bars.len(), 1600);
            for bar in &page.bars {
                assert!(bar.is_renderable() && bar.price_low > 0.0);
                assert!(bar.price_low <= bar.price_open.min(bar.price_close));
                assert!(bar.price_high >= bar.price_open.max(bar.price_close));
                assert!(bar.quality.as_ref().unwrap().sources.len() >= 2);
            }
            let (legacy, compact) = (legacy_json(page), compact_json(measured_page(enriched)));
            assert_eq!(expand(parse(&compact)), parse(&legacy));
            println!("enriched={enriched} legacy={} compact={}", legacy.len(), compact.len());
            std::fs::write(out.join(legacy_name), legacy).unwrap();
            std::fs::write(out.join(compact_name), compact).unwrap();
        }
    }
}
