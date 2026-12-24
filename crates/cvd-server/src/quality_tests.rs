use super::*;

#[test]
fn expected_scope_and_time_boundary_are_not_completeness() {
    use quality::{BarQuality, BarState, Coverage};
    let forming = BarQuality::observe(
        Symbol::Btc,
        MarketCategory::Contract,
        119,
        vec![(Exchange::Binance, Market::Usdm, Some(119))],
        119999,
    );
    assert_eq!(forming.expected_sources, 4);
    assert_eq!(forming.present_sources, 1);
    assert_eq!(forming.bar_state, BarState::Forming);
    assert_eq!(forming.coverage, Coverage::Unverified);
    assert!(forming.sources.iter().all(|s| s.market != Market::Spot));
    let elapsed = BarQuality::observe(
        Symbol::Btc,
        MarketCategory::Spot,
        119,
        vec![(Exchange::Binance, Market::Spot, Some(119)), (Exchange::Coinbase, Market::Spot, Some(119))],
        120000,
    );
    assert_eq!(elapsed.expected_sources, 3);
    assert_eq!(elapsed.present_sources, 2);
    assert!(elapsed
        .sources
        .iter()
        .any(|s| s.market == Market::SpotUsdc && s.contribution == quality::Contribution::Missing));
    assert_eq!(elapsed.bar_state, BarState::Elapsed);
    assert_eq!(elapsed.coverage, Coverage::Unverified);
}

#[tokio::test]
async fn late_contribution_changes_participation_not_coverage_claim() {
    let state = tests::state().await;
    let other = pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
    let mut current = tests::bar(119, 10.0);
    apply_live_aggregates(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &mut current).await;
    assert_eq!(current.quality.as_ref().unwrap().present_sources, 1);
    other.hist_1m.write().await.push_back(tests::bar(119, 25.0));
    apply_live_aggregates(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &mut current).await;
    assert_eq!(current.quality.as_ref().unwrap().present_sources, 2);
    assert_eq!(current.aggregate_cvd_usdt, 35.0);
    assert_eq!(current.quality.as_ref().unwrap().coverage, quality::Coverage::Unverified);
    let row = serde_json::to_value(models::BarRow::from(&current)).unwrap();
    assert!(row.get("quality").is_none() && row.get("iv").is_none() && row.get("aiv").is_none());
    let mut historical = Bar::from(models::BarRow::from(&current));
    quality::enrich_delivery(&state, Symbol::Btc, &mut historical).await;
    assert!(historical.quality.is_none());
}

#[tokio::test]
async fn delivery_status_is_best_effort_and_does_not_expose_errors() {
    let state = tests::state().await;
    let other = pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
    other.recovery.write().await.state = "live".into();
    *other.stream_error.write().await = Some("internal-debug-detail-not-for-chart".into());
    let mut current = tests::bar(119, 10.0);
    apply_live_aggregates(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &mut current).await;
    let engine_guard = other.engine.lock().await;
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        quality::enrich_delivery(&state, Symbol::Btc, &mut current),
    )
    .await
    .unwrap();
    let source = current.quality.as_ref().unwrap().sources.iter().find(|s| s.exchange == Exchange::Coinbase).unwrap();
    assert_eq!(source.recovery, quality::SourceState::Unavailable);
    assert!(source.last_trade_ms.is_none());
    assert!(!serde_json::to_string(&current).unwrap().contains("internal-debug-detail"));
    drop(engine_guard);
    other.recovery.write().await.state = "recovering".into();
    quality::enrich_delivery(&state, Symbol::Btc, &mut current).await;
    assert_eq!(
        current.quality.as_ref().unwrap().sources.iter().find(|s| s.exchange == Exchange::Coinbase).unwrap().recovery,
        quality::SourceState::Recovering
    );
    let recovery_guard = other.recovery.write().await;
    quality::enrich_delivery(&state, Symbol::Btc, &mut current).await;
    // Error is independently known, so unavailable is still a truthful outcome.
    assert_ne!(
        current.quality.as_ref().unwrap().sources.iter().find(|s| s.exchange == Exchange::Coinbase).unwrap().recovery,
        quality::SourceState::Live
    );
    drop(recovery_guard);
}

#[tokio::test]
async fn actual_websocket_route_serializes_delivery_quality() {
    use futures::StreamExt;
    let state = Arc::new(tests::state().await);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = app_router(state.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let (mut socket, _) = tokio_tungstenite::connect_async(format!(
        "ws://{address}/ws?exchange=binance&market=spot&symbol=BTC&tf=1m&series=spot-v1"
    ))
    .await
    .unwrap();
    let primary = pick_shard(&state, Exchange::Binance, Market::Spot, Symbol::Btc);
    let other = pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
    other.recovery.write().await.state = "recovering".into();
    let mut current = tests::bar(119, 10.0);
    apply_live_aggregates(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &mut current).await;
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        while primary.tx_1m.receiver_count() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    primary
        .tx_1m
        .send(models::WsPayload::bar(0, SPOT_SERIES, models::WsAction::Append, current))
        .unwrap();
    let message = tokio::time::Duration::from_secs(2);
    let response = tokio::time::timeout(message, socket.next()).await.unwrap().unwrap().unwrap();
    let payload: serde_json::Value = serde_json::from_str(response.to_text().unwrap()).unwrap();
    assert_eq!(payload["bar"]["quality"]["coverage"], "unverified");
    assert!(payload["bar"]["quality"]["status_observed_at_ms"].as_i64().unwrap() > 0);
    assert_eq!(
        payload["bar"]["quality"]["sources"].as_array().unwrap().iter().find(|s| s["exchange"] == "coinbase").unwrap()
            ["recovery"],
        "recovering"
    );
    socket.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn live_aggregate_reports_participation_without_claiming_completeness() {
    let state = tests::state().await;
    let other = pick_shard(&state, Exchange::Coinbase, Market::Spot, Symbol::Btc);
    other.hist_1m.write().await.push_back(tests::bar(59, 20.0));
    let mut current = tests::bar(119, 10.0);
    apply_live_aggregates(&state, Exchange::Binance, Market::Spot, Symbol::Btc, Tf::M1, &mut current).await;
    let encoded = serde_json::to_value(&current).unwrap();
    let q = &encoded["quality"];
    assert_eq!(q["coverage"], "unverified");
    assert_eq!(q["bar_state"], "elapsed");
    assert_eq!(q["expected_sources"], 3);
    assert_eq!(q["present_sources"], 1);
    let sources = q["sources"].as_array().unwrap();
    assert_eq!(sources.iter().find(|s| s["exchange"] == "coinbase").unwrap()["contribution"], "carried");
    assert_eq!(current.aggregate_cvd_usdt, 30.0);
}

#[test]
fn historical_rows_never_inherit_current_source_health() {
    let bar = tests::bar(119, 10.0);
    let rebuilt = Bar::from(models::BarRow::from(&bar));
    let encoded = serde_json::to_value(rebuilt).unwrap();
    assert!(encoded.get("quality").is_none_or(serde_json::Value::is_null));
}

/// Verbatim String-keyed evidence builder of 5bbedc0: wire-format oracle.
mod string_ids {
    use super::super::{get_market_symbol_pairs, quality::*, Exchange, Market, MarketCategory, Symbol};
    use serde::Serialize;
    use std::collections::BTreeMap;

    #[derive(Serialize)]
    pub struct SourceQuality {
        pub exchange: String,
        pub market: String,
        pub bar_time: Option<i64>,
        pub contribution: Contribution,
        pub recovery: SourceState,
        pub last_trade_ms: Option<i64>,
    }
    #[derive(Serialize)]
    pub struct BarQuality {
        pub observed_at_ms: i64,
        pub status_observed_at_ms: Option<i64>,
        pub bar_state: BarState,
        pub coverage: Coverage,
        pub expected_sources: usize,
        pub present_sources: usize,
        pub sources: Vec<SourceQuality>,
    }

    pub fn observe(
        symbol: Symbol,
        category: MarketCategory,
        bar_time: i64,
        observations: Vec<(Exchange, Market, Option<i64>)>,
        observed_at_ms: i64,
    ) -> BarQuality {
        let mut entries = BTreeMap::new();
        for exchange in Exchange::ALL {
            for (market, s) in get_market_symbol_pairs(exchange) {
                if s == symbol && category.matches_market(market) {
                    entries.insert((exchange.as_str().to_string(), market.as_str().to_string()), None);
                }
            }
        }
        for (exchange, market, time) in observations {
            entries.insert((exchange.as_str().to_string(), market.as_str().to_string()), time);
        }
        let sources: Vec<_> = entries
            .into_iter()
            .map(|((exchange, market), time)| SourceQuality {
                exchange,
                market,
                bar_time: time,
                contribution: match time {
                    Some(t) if t == bar_time => Contribution::SameBucket,
                    Some(_) => Contribution::Carried,
                    None => Contribution::Missing,
                },
                recovery: SourceState::Unknown,
                last_trade_ms: None,
            })
            .collect();
        BarQuality {
            observed_at_ms,
            status_observed_at_ms: None,
            bar_state: if observed_at_ms.div_euclid(1000) <= bar_time { BarState::Forming } else { BarState::Elapsed },
            coverage: Coverage::Unverified,
            expected_sources: sources.len(),
            present_sources: sources.iter().filter(|s| s.contribution == Contribution::SameBucket).count(),
            sources,
        }
    }
}

const ALL_MARKETS: [Market; 6] =
    [Market::Spot, Market::SpotUsdc, Market::Usdm, Market::UsdmUsdc, Market::Usdc, Market::Coinm];

/// Every subset of the twelve possible sources, in rotated arrival order with a
/// repeated (last-wins) observation, serializes byte-identically to the String
/// version: field order, source order, ids, counts and contributions.
#[test]
fn typed_source_ids_serialize_byte_identically_to_string_ids() {
    let all: Vec<(Exchange, Market)> =
        Exchange::ALL.into_iter().flat_map(|e| ALL_MARKETS.into_iter().map(move |m| (e, m))).collect();
    for symbol in [Symbol::Btc, Symbol::Eth, Symbol::Sol] {
        for category in [MarketCategory::Spot, MarketCategory::Contract] {
            for mask in 0..1usize << all.len() {
                let mut observed: Vec<(Exchange, Market, Option<i64>)> = (0..all.len())
                    .map(|i| (i + mask) % all.len())
                    .filter(|i| (mask >> i) % 2 == 1)
                    .map(|i| (all[i].0, all[i].1, [Some(119), Some(59), None][(i + mask) % 3]))
                    .collect();
                if let Some(&(e, m, _)) = observed.first() {
                    observed.push((e, m, Some(119)));
                }
                let now = if mask % 2 == 0 { 119_999 } else { 120_000 };
                let typed = quality::BarQuality::observe(symbol, category, 119, observed.clone(), now);
                let strings = string_ids::observe(symbol, category, 119, observed, now);
                assert_eq!(serde_json::to_string(&typed).unwrap(), serde_json::to_string(&strings).unwrap());
            }
        }
    }
}

#[test]
fn quality_wire_format_is_pinned() {
    let q = quality::BarQuality::observe(
        Symbol::Btc,
        MarketCategory::Contract,
        119,
        vec![(Exchange::Coinbase, Market::Usdc, Some(119)), (Exchange::Binance, Market::Usdm, Some(59))],
        120_000,
    );
    let source = |exchange: &str, market: &str, time: &str, contribution: &str| {
        format!(
            r#"{{"exchange":"{exchange}","market":"{market}","bar_time":{time},"contribution":"{contribution}","recovery":"unknown","last_trade_ms":null}}"#
        )
    };
    let sources = [
        source("binance", "coinm", "null", "missing"),
        source("binance", "usdm", "59", "carried"),
        source("binance", "usdm_usdc", "null", "missing"),
        source("coinbase", "usdc", "119", "same_bucket"),
    ];
    let expected = format!(
        r#"{{"observed_at_ms":120000,"status_observed_at_ms":null,"bar_state":"elapsed","coverage":"unverified","expected_sources":4,"present_sources":1,"sources":[{}]}}"#,
        sources.join(",")
    );
    assert_eq!(serde_json::to_string(&q).unwrap(), expected);
}

#[test]
fn stored_source_ids_round_trip_exactly_or_are_unknown() {
    for exchange in Exchange::ALL {
        for market in ALL_MARKETS {
            assert_eq!(storage_source(exchange.as_str(), market.as_str()), Some((exchange, market)));
        }
    }
    // `Market::from_str` falls back to spot and `Exchange::from_str` folds case;
    // coverage must not credit a known source with such a row.
    for (exchange, market) in [("binance", "SPOT"), ("binance", "future"), ("Binance", "spot"), ("bybit", "spot"), ("", "")] {
        assert_eq!(storage_source(exchange, market), None, "{exchange}:{market}");
    }
}
