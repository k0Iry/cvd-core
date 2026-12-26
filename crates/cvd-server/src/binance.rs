use anyhow::{anyhow, Result};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use std::collections::HashMap;
use tokio::time::{self, Duration, Instant};
use tokio_tungstenite::tungstenite::Message;

use crate::ingestion::{ingest_trade, Trade};
use crate::models::AggTrade;
use crate::types::{Exchange, Market, QuantitySemantics, Symbol};
use crate::AppState;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;

pub(crate) fn market_symbols(market: Market) -> Result<Vec<&'static crate::types::Instrument>> {
    let sources: Vec<_> =
        crate::types::INSTRUMENTS.iter().filter(|i| i.exchange == Exchange::Binance && i.market == market).collect();
    anyhow::ensure!(!sources.is_empty(), "unsupported Binance market {}", market.as_str());
    Ok(sources)
}

/// Combined-stream frame decoded with its aggTrade body in a single pass
/// (no intermediate `serde_json::Value`). Any decode failure skips the frame,
/// exactly as the former two-step decode did.
#[derive(Deserialize)]
struct CombinedAggTrade {
    stream: String,
    data: AggTrade,
}

/// exchangeInfo is re-checked at most hourly instead of on every reconnect.
/// Only successful validations/loads are cached, so failures retry at once.
const METADATA_TTL: Duration = Duration::from_secs(3600);

type MetadataCache<V> = std::sync::Mutex<HashMap<Market, (Instant, V)>>;

fn validated_markets() -> &'static MetadataCache<()> {
    static CACHE: std::sync::OnceLock<MetadataCache<()>> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn coinm_contract_sizes() -> &'static MetadataCache<HashMap<Symbol, f64>> {
    static CACHE: std::sync::OnceLock<MetadataCache<HashMap<Symbol, f64>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

async fn cached_metadata<V, F, Fut>(cache: &MetadataCache<V>, market: Market, ttl: Duration, load: F) -> Result<V>
where
    V: Clone,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<V>>,
{
    let hit = {
        let entries = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        entries.get(&market).filter(|(at, _)| at.elapsed() < ttl).map(|(_, value)| value.clone())
    };
    if let Some(value) = hit {
        return Ok(value);
    }
    let value = load().await?;
    cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(market, (Instant::now(), value.clone()));
    Ok(value)
}

#[derive(Deserialize)]
struct ExchangeInfo {
    symbols: Vec<ContractInfo>,
}

#[derive(Deserialize)]
struct ContractInfo {
    symbol: String,
    #[serde(rename = "contractSize")]
    contract_size: f64,
}

#[derive(Deserialize)]
pub(crate) struct LinearInfo {
    pub(crate) symbols: Vec<LinearProduct>,
}
#[derive(Deserialize)]
pub(crate) struct LinearProduct {
    symbol: String,
    #[serde(rename = "baseAsset")]
    base: String,
    #[serde(rename = "quoteAsset")]
    quote: String,
    #[serde(rename = "marginAsset")]
    pub(crate) margin: Option<String>,
    #[serde(rename = "contractType")]
    pub(crate) contract_type: Option<String>,
    pub(crate) status: String,
    #[serde(rename = "isSpotTradingAllowed")]
    spot_allowed: Option<bool>,
}
pub(crate) fn validate_products(info: &LinearInfo, market: Market) -> Result<()> {
    for source in market_symbols(market)? {
        let product = info
            .symbols
            .iter()
            .find(|p| p.symbol == source.native_symbol)
            .ok_or_else(|| anyhow!("missing Binance symbol {}", source.native_symbol))?;
        anyhow::ensure!(
            product.base == source.symbol.as_str()
                && product.quote == source.quote_asset
                && product.status == "TRADING",
            "Binance symbol metadata mismatch for {}",
            source.native_symbol
        );
        if market.is_spot() {
            anyhow::ensure!(
                product.spot_allowed == Some(true),
                "Binance spot trading disabled for {}",
                source.native_symbol
            );
        } else {
            anyhow::ensure!(
                product.margin.as_deref() == source.settlement_asset
                    && product.contract_type.as_deref() == Some("PERPETUAL"),
                "Binance linear contract metadata mismatch for {}",
                source.native_symbol
            );
        }
    }
    Ok(())
}

pub async fn validate_market_metadata(market: Market) -> Result<()> {
    if market == Market::Coinm {
        return Ok(());
    } // inverse contractSize checked below
    cached_metadata(validated_markets(), market, METADATA_TTL, || fetch_and_validate_market(market)).await
}

async fn fetch_and_validate_market(market: Market) -> Result<()> {
    let url = if market.is_spot() {
        "https://api.binance.com/api/v3/exchangeInfo"
    } else {
        "https://fapi.binance.com/fapi/v1/exchangeInfo"
    };
    let info: LinearInfo = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    validate_products(&info, market)
}

async fn load_contract_sizes() -> Result<HashMap<Symbol, f64>> {
    cached_metadata(coinm_contract_sizes(), Market::Coinm, METADATA_TTL, fetch_contract_sizes).await
}

async fn fetch_contract_sizes() -> Result<HashMap<Symbol, f64>> {
    let info: ExchangeInfo = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?
        .get("https://dapi.binance.com/dapi/v1/exchangeInfo")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    contract_sizes_from_info(info)
}

fn contract_sizes_from_info(info: ExchangeInfo) -> Result<HashMap<Symbol, f64>> {
    market_symbols(Market::Coinm)?
        .iter()
        .map(|source| {
            let contract = info
                .symbols
                .iter()
                .find(|contract| contract.symbol == source.native_symbol)
                .ok_or_else(|| anyhow!("missing contractSize for {}", source.native_symbol))?;
            anyhow::ensure!(contract.contract_size.is_finite() && contract.contract_size > 0.0, "invalid contractSize");
            Ok((source.symbol, contract.contract_size))
        })
        .collect()
}

pub(crate) fn trade_volumes(
    market: Market,
    price: f64,
    quantity: f64,
    contract_size: Option<f64>,
) -> Result<(f64, f64)> {
    anyhow::ensure!(market != Market::Usdc, "Coinbase USDC is not a Binance quantity source");
    anyhow::ensure!(
        price.is_finite() && price > 0.0 && quantity.is_finite() && quantity > 0.0,
        "invalid trade price or quantity"
    );
    let (base, quote) = if market.quantity_semantics() == QuantitySemantics::InverseContracts {
        let size = contract_size.ok_or_else(|| anyhow!("COIN-M contractSize unavailable"))?;
        anyhow::ensure!(size.is_finite() && size > 0.0, "invalid contractSize");
        let quote = quantity * size;
        (quote / price, quote)
    } else {
        (quantity, quantity * price)
    };
    anyhow::ensure!(base.is_finite() && quote.is_finite(), "trade volume overflow");
    Ok((base, quote))
}

pub async fn run_binance_market_engine(
    state: &AppState,
    market: Market,
    mut write: futures::stream::SplitSink<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, Message>,
    mut read: futures::stream::SplitStream<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>>,
) -> Result<()> {
    let exchange = Exchange::Binance;
    market_symbols(market)?;
    let mut keepalive = time::interval(Duration::from_secs(20));
    let mut watchdog = time::interval(Duration::from_secs(10));
    let mut last_message_at = Instant::now();
    let contract_sizes =
        if market == Market::Coinm { state.stop.interruptible(load_contract_sizes()).await? } else { HashMap::new() };

    loop {
        tokio::select! {
            _ = keepalive.tick() => {
                // Spot docs require ponging server pings; unsolicited pong is also allowed.
                state.stop.interruptible(write.send(Message::Pong(vec![].into()))).await?;
            }

            _ = watchdog.tick() => {
                if last_message_at.elapsed() > Duration::from_secs(60) {
                    return Err(anyhow!(
                        "[{}:{}] ws inactivity timeout after {:?}",
                        exchange.as_str(),
                        market.as_str(),
                        last_message_at.elapsed()
                    ));
                }
            }

            // Only the socket wait is interruptible: an admitted message always finishes.
            msg = state.stop.interruptible(async { Ok::<_, anyhow::Error>(read.next().await) }) => {
                let msg = match msg? {
                    Some(Ok(m)) => m,
                    Some(Err(e)) => {
                        eprintln!("[{}:{}] read err: {e}", exchange.as_str(), market.as_str());
                        break;
                    }
                    None => break,
                };
                last_message_at = Instant::now();

                match msg {
                    Message::Ping(payload) => {
                        state.stop.interruptible(write.send(Message::Pong(payload))).await?;
                    }
                    Message::Text(txt) => {
                        let combined: CombinedAggTrade = match serde_json::from_str(&txt) {
                            Ok(v) => v,
                            Err(_) => continue,
                        };

                        let symbol = match Symbol::from_binance_stream_name(&combined.stream, market) {
                            Some(symbol) => symbol,
                            None => continue,
                        };

                        let t = combined.data;
                        if t.event_type != "aggTrade" {
                            continue;
                        }
                        if t.symbol.as_deref().is_some_and(|native| {
                            crate::types::instrument(exchange, market, symbol)
                                .is_none_or(|source| native != source.native_symbol)
                        }) { continue; }

                        let price: f64 = match t.price.parse() {
                            Ok(v) => v,
                            Err(_) => continue,
                        };
                        let qty: f64 = match t.quantity.parse() {
                            Ok(v) => v,
                            Err(_) => continue,
                        };

                        let (base, quote) = trade_volumes(market, price, qty, contract_sizes.get(&symbol).copied())?;
                        let trade = Trade {
                            id: t.id.to_string(), timestamp_ms: t.trade_time,
                            price, base, quote, is_buy: !t.is_buyer_maker,
                        };
                        // A source taken out of service drops its input; its
                        // refusal must not end the socket its siblings share.
                        if crate::recovery::is_terminal(state, exchange, market, symbol).await {
                            continue;
                        }
                        crate::recovery::binance_before(state, market, symbol, &trade, contract_sizes.get(&symbol).copied()).await?;
                        ingest_trade(state, exchange, market, symbol, trade).await?;
                        crate::recovery::mark_live(state, exchange, market, symbol).await;
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    Err(anyhow!("ws ended"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn loopback_socket_rejects_mismatched_stream_and_native_symbol() {
        use futures::SinkExt;
        let state = crate::tests::state().await;
        for market in [Market::SpotUsdc, Market::UsdmUsdc] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                for (stream, native, id) in [
                    ("btcusdt@aggTrade", "BTCUSDT", 1),
                    ("btcusdc@aggTrade", "BTCUSDT", 2),
                    ("btcusdc@aggTrade", "BTCUSDC", 3),
                ] {
                    let frame = serde_json::json!({"stream": stream, "data": {
                        "e":"aggTrade", "s":native, "a":id, "p":"100", "q":"2", "T":1000+id, "m":false
                    }});
                    ws.send(Message::Text(frame.to_string().into())).await.unwrap();
                }
                ws.close(None).await.unwrap();
            });
            let (socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
            let (write, read) = socket.split();
            let result =
                tokio::time::timeout(Duration::from_secs(2), run_binance_market_engine(&state, market, write, read))
                    .await
                    .unwrap();
            assert!(result.is_err(), "closed loopback socket must stop the adapter");
            server.await.unwrap();
            let engine = crate::pick_shard(&state, Exchange::Binance, market, Symbol::Btc).engine.lock().await;
            assert_eq!(engine.last_trade_id.as_deref(), Some("3"));
            assert_eq!(engine.sec.trades, 1);
        }
    }

    #[test]
    fn combined_frame_decodes_trade_in_one_pass_and_rejects_bad_bodies() {
        let frame: CombinedAggTrade = serde_json::from_str(
            r#"{"stream":"btcusdt@aggTrade","data":{"e":"aggTrade","E":1,"s":"BTCUSDT","a":42,"p":"100.5","q":"2","f":1,"l":2,"T":1001,"m":true}}"#,
        )
        .unwrap();
        assert_eq!(frame.stream, "btcusdt@aggTrade");
        assert_eq!((frame.data.id, frame.data.trade_time, frame.data.is_buyer_maker), (42, 1001, true));
        assert_eq!((frame.data.price.as_str(), frame.data.quantity.as_str()), ("100.5", "2"));
        for skipped in [
            r#"{"result":null,"id":1}"#,
            r#"{"stream":"btcusdt@aggTrade","data":{"e":"aggTrade"}}"#,
            r#"{"stream":"btcusdt@aggTrade","data":[]}"#,
        ] {
            assert!(serde_json::from_str::<CombinedAggTrade>(skipped).is_err(), "{skipped}");
        }
    }

    #[tokio::test]
    async fn exchange_info_is_cached_on_success_only_and_expires() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let cache = MetadataCache::<u32>::default();
        let calls = AtomicUsize::new(0);
        let load = |ok: bool| {
            calls.fetch_add(1, Ordering::SeqCst);
            async move {
                if ok {
                    Ok(7)
                } else {
                    Err(anyhow!("exchangeInfo unavailable"))
                }
            }
        };
        assert!(cached_metadata(&cache, Market::Spot, METADATA_TTL, || load(false)).await.is_err());
        assert_eq!(cached_metadata(&cache, Market::Spot, METADATA_TTL, || load(true)).await.unwrap(), 7);
        assert_eq!(cached_metadata(&cache, Market::Spot, METADATA_TTL, || load(false)).await.unwrap(), 7);
        assert_eq!(calls.load(Ordering::SeqCst), 2, "failure retried, success reused");
        assert_eq!(cached_metadata(&cache, Market::Usdm, METADATA_TTL, || load(true)).await.unwrap(), 7);
        assert_eq!(calls.load(Ordering::SeqCst), 3, "markets are cached independently");
        assert!(cached_metadata(&cache, Market::Spot, Duration::ZERO, || load(false)).await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 4, "expired entries are refetched");
    }

    #[test]
    fn inverse_contracts_use_face_value_and_base_conversion() {
        let info = serde_json::from_str(
            r#"{"symbols":[{"symbol":"BTCUSD_PERP","contractSize":100},{"symbol":"ETHUSD_PERP","contractSize":10}]}"#,
        )
        .unwrap();
        let sizes = contract_sizes_from_info(info).unwrap();
        assert_eq!(
            trade_volumes(Market::Coinm, 50_000.0, 2.0, sizes.get(&Symbol::Btc).copied()).unwrap(),
            (0.004, 200.0)
        );
        assert_eq!(
            trade_volumes(Market::Coinm, 2_000.0, 3.0, sizes.get(&Symbol::Eth).copied()).unwrap(),
            (0.015, 30.0)
        );
    }

    #[test]
    fn spot_and_linear_quantities_remain_base_units() {
        for market in [Market::Spot, Market::SpotUsdc, Market::Usdm, Market::UsdmUsdc] {
            assert_eq!(trade_volumes(market, 50_000.0, 2.0, None).unwrap(), (2.0, 100_000.0));
        }
    }

    #[test]
    fn invalid_or_missing_contract_metadata_is_rejected() {
        assert!(trade_volumes(Market::Coinm, 50_000.0, 2.0, None).is_err());
        assert!(trade_volumes(Market::Coinm, 0.0, 2.0, Some(100.0)).is_err());
        assert!(trade_volumes(Market::Spot, f64::NAN, 2.0, None).is_err());
        assert!(trade_volumes(Market::Spot, 50_000.0, -2.0, None).is_err());
        assert!(contract_sizes_from_info(ExchangeInfo { symbols: vec![] }).is_err());
    }
}
