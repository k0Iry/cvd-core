use anyhow::{anyhow, Result};
use futures::{SinkExt, StreamExt};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::mpsc;
use tokio::time::Duration;
use tokio_tungstenite::tungstenite::Message;

use crate::ingestion::Trade;
use crate::models::{CoinbaseHeartbeat, CoinbaseMatch, CoinbaseSubscribe};
use crate::types::{Exchange, Market, Symbol};
use crate::AppState;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;

fn spot_symbols() -> &'static [Symbol] {
    &[Symbol::Btc, Symbol::Eth]
}

pub async fn run_coinbase_spot_market_engine(
    state: Arc<AppState>,
    write: futures::stream::SplitSink<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, Message>,
    read: futures::stream::SplitStream<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>>,
) -> Result<()> {
    run_coinbase_spot_market_engine_with_base(state, write, read, "https://api.exchange.coinbase.com".into()).await
}

/// Coinbase WebSockets get the same silence watchdog as Binance: spot sends a
/// per-product heartbeat every second and DRB every 10 s, so a minute without
/// subscribed application data means a half-open connection that must be
/// replaced. Transport frames (ping/pong) and unrelated control messages
/// (subscription acks, other products/types) never extend liveness: a peer
/// that only answers our client pings is not delivering the feed.
pub(crate) const COINBASE_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) async fn run_coinbase_spot_market_engine_with_base(
    state: Arc<AppState>,
    write: futures::stream::SplitSink<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, Message>,
    read: futures::stream::SplitStream<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>>,
    spot_base: String,
) -> Result<()> {
    run_spot_with_idle(state, write, read, spot_base, COINBASE_IDLE_TIMEOUT, Duration::from_secs(20)).await
}

async fn run_spot_with_idle(
    state: Arc<AppState>,
    mut write: futures::stream::SplitSink<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, Message>,
    mut read: futures::stream::SplitStream<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>>,
    spot_base: String,
    idle_timeout: Duration,
    ping_interval: Duration,
) -> Result<()> {
    let exchange = Exchange::Coinbase;
    let market = Market::Spot;
    let product_ids = spot_symbols().iter().filter_map(|symbol| symbol.coinbase_spot_product()).collect::<Vec<_>>();

    let sub = CoinbaseSubscribe { msg_type: "subscribe", product_ids, channels: vec!["matches", "heartbeat"] };
    state.stop.interruptible(write.send(Message::Text(serde_json::to_string(&sub)?.into()))).await?;

    let mut ping = tokio::time::interval(ping_interval);
    let idle = tokio::time::sleep(idle_timeout);
    tokio::pin!(idle);
    let mut senders = HashMap::new();
    let mut workers = tokio::task::JoinSet::new();
    for &symbol in spot_symbols() {
        let (tx, rx) = mpsc::channel(crate::recovery::RECOVERY_CHANNEL_CAPACITY);
        senders.insert(symbol, tx);
        workers.spawn(crate::recovery::spot::run_spot_worker_with_base(state.clone(), symbol, rx, spot_base.clone()));
    }
    let result: Result<()> = async {
    loop {
        tokio::select! {
            _ = ping.tick() => {
                state.stop.interruptible(write.send(Message::Ping(vec![].into()))).await?;
            }

            _ = &mut idle => {
                return Err(anyhow!("Coinbase spot ws inactivity timeout after {idle_timeout:?}"));
            }

            // Only the socket wait is interruptible: an admitted message always finishes.
            msg = state.stop.interruptible(async { Ok::<_, anyhow::Error>(read.next().await) }) => {
                let msg = match msg? {
                    Some(Ok(m)) => m,
                    Some(Err(e)) => return Err(e.into()),
                    None => break,
                };
                match msg {
                    Message::Ping(payload) => {
                        state.stop.interruptible(write.send(Message::Pong(payload))).await?;
                    }
                    Message::Text(txt) => {
                        // A malformed subscribed data message is not harmless: otherwise
                        // an unparseable match/heartbeat can hide a missing execution.
                        let routing: serde_json::Value = match serde_json::from_str(&txt) {
                            Ok(value) => value,
                            Err(_) => continue, // no product can be identified
                        };
                        let routed_symbol = routing.get("product_id").and_then(|v| v.as_str())
                            .and_then(Symbol::from_coinbase_spot_product);
                        let kind = routing.get("type").and_then(|v| v.as_str());
                        if let Ok(heartbeat) = serde_json::from_str::<CoinbaseHeartbeat>(&txt) {
                            if heartbeat.msg_type == "heartbeat" {
                                if let Some(symbol) = Symbol::from_coinbase_spot_product(&heartbeat.product_id) {
                                    if let Some(sender) = senders.get(&symbol) {
                                        // Subscribed per-product heartbeat: alive even when quiet.
                                        idle.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
                                        crate::recovery::enqueue_spot(&state, symbol, sender, crate::recovery::SpotInput::Heartbeat(heartbeat.last_trade_id)).await;
                                    }
                                }
                                continue;
                            }
                        }
                        if kind == Some("heartbeat") {
                            if let Some(symbol) = routed_symbol {
                                crate::recovery::reject_source(&state, exchange, market, symbol, "malformed Coinbase heartbeat; source paused".into()).await;
                            }
                            continue;
                        }
                        let m: CoinbaseMatch = match serde_json::from_str(&txt) {
                            Ok(v) => v,
                            Err(_) => {
                                if kind == Some("match") {
                                    if let Some(symbol) = routed_symbol {
                                        crate::recovery::reject_source(&state, exchange, market, symbol, "malformed Coinbase match; source paused".into()).await;
                                    }
                                }
                                continue;
                            },
                        };
                        if m.msg_type != "match" {
                            continue;
                        }

                        let Some(symbol) = Symbol::from_coinbase_spot_product(&m.product_id) else {
                            continue;
                        };
                        let price: f64 = match m.price.parse() {
                            Ok(v) => v,
                            Err(_) => { crate::recovery::reject_source(&state, exchange, market, symbol, "invalid trade price/size; source paused".into()).await; continue; },
                        };
                        let size: f64 = match m.size.parse() {
                            Ok(v) => v,
                            Err(_) => { crate::recovery::reject_source(&state, exchange, market, symbol, "invalid trade price/size; source paused".into()).await; continue; },
                        };

                        if !matches!(m.side.as_str(), "buy" | "sell") {
                            crate::recovery::reject_source(&state, exchange, market, symbol, "invalid Coinbase trade side".into()).await;
                            continue;
                        }
                        let timestamp_ms = match crate::parse_iso8601_to_ms(&m.time) {
                            Ok(value) => value,
                            Err(error) => {
                                crate::recovery::reject_source(&state, exchange, market, symbol, format!("invalid Coinbase trade timestamp: {error}")).await;
                                continue;
                            }
                        };
                        let trade = Trade {
                            id: m.trade_id.to_string(), timestamp_ms,
                            price, base: size, quote: size * price, is_buy: m.side == "sell",
                        };
                        if let Some(sender) = senders.get(&symbol) {
                            idle.as_mut().reset(tokio::time::Instant::now() + idle_timeout);
                            crate::recovery::enqueue_spot(&state, symbol, sender, crate::recovery::SpotInput::Trade(trade)).await;
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    Err(anyhow!("ws ended"))
    }.await;
    // Never abort a worker inside the non-cancellation-safe bar flush.
    drop(senders);
    crate::recovery::finish_workers(workers).await?;
    result
}

#[cfg(test)]
mod idle_tests {
    use super::*;

    async fn run_against(
        script: impl FnOnce(WebSocketStream<tokio::net::TcpStream>) -> futures::future::BoxFuture<'static, ()>
            + Send
            + 'static,
    ) -> anyhow::Error {
        run_against_with_ping(Duration::from_secs(20), script).await
    }

    async fn run_against_with_ping(
        ping_interval: Duration,
        script: impl FnOnce(WebSocketStream<tokio::net::TcpStream>) -> futures::future::BoxFuture<'static, ()>
            + Send
            + 'static,
    ) -> anyhow::Error {
        let state = Arc::new(crate::tests::state().await);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _subscribe = ws.next().await;
            script(ws).await;
        });
        let (socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
        let (write, read) = socket.split();
        let engine = run_spot_with_idle(
            state,
            write,
            read,
            "http://127.0.0.1:9".into(),
            Duration::from_millis(300),
            ping_interval,
        );
        let error =
            tokio::time::timeout(Duration::from_secs(5), engine).await.expect("adapter must not hang").unwrap_err();
        server.abort();
        error
    }

    #[tokio::test]
    async fn silent_spot_socket_fails_with_inactivity_instead_of_hanging() {
        let error = run_against(|ws| {
            Box::pin(async move {
                // Hold the socket open but send nothing: a half-open feed.
                tokio::time::sleep(Duration::from_secs(30)).await;
                drop(ws);
            })
        })
        .await;
        assert!(error.to_string().contains("inactivity"), "{error}");
        assert!(!crate::is_clean_ws_end(&error.to_string()), "silence must not look like an orderly end");
    }

    #[tokio::test]
    async fn pong_only_spot_socket_still_times_out() {
        // The client pings every 50 ms and the peer answers each one (plus
        // unsolicited pongs/pings), but never sends subscribed data.
        let error = run_against_with_ping(Duration::from_millis(50), |mut ws| {
            Box::pin(async move {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
                loop {
                    tokio::select! {
                        _ = tokio::time::sleep_until(deadline) => break,
                        frame = ws.next() => match frame {
                            Some(Ok(Message::Ping(payload))) => {
                                if ws.send(Message::Pong(payload)).await.is_err() { break; }
                            }
                            Some(Ok(_)) => {}
                            _ => break,
                        },
                        _ = tokio::time::sleep(Duration::from_millis(40)) => {
                            if ws.send(Message::Pong(vec![].into())).await.is_err() { break; }
                            if ws.send(Message::Ping(vec![].into())).await.is_err() { break; }
                        }
                    }
                }
            })
        })
        .await;
        assert!(error.to_string().contains("inactivity"), "{error}");
        assert!(!crate::is_clean_ws_end(&error.to_string()));
    }

    #[tokio::test]
    async fn unrelated_control_messages_do_not_keep_spot_socket_alive() {
        let error = run_against(|mut ws| {
            Box::pin(async move {
                for sequence in 0..20 {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let ack = serde_json::json!({"type":"subscriptions","channels":[]}).to_string();
                    let other = serde_json::json!({"type":"heartbeat","product_id":"DOGE-USD","sequence":sequence,
                        "last_trade_id":1,"time":"2026-01-01T00:00:00Z"})
                    .to_string();
                    if ws.send(Message::Text(ack.into())).await.is_err() {
                        return;
                    }
                    if ws.send(Message::Text(other.into())).await.is_err() {
                        return;
                    }
                }
                tokio::time::sleep(Duration::from_secs(30)).await;
            })
        })
        .await;
        assert!(error.to_string().contains("inactivity"), "{error}");
    }

    #[tokio::test]
    async fn subscribed_heartbeats_keep_quiet_spot_socket_alive() {
        let error = run_against(|mut ws| {
            Box::pin(async move {
                // Heartbeats span well over the idle window with no trades at all.
                for sequence in 0..8 {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let hb = serde_json::json!({"type":"heartbeat","product_id":"BTC-USD","sequence":sequence,
                        "last_trade_id":0,"time":"2026-01-01T00:00:00Z"})
                    .to_string();
                    ws.send(Message::Text(hb.into())).await.unwrap();
                }
                ws.close(None).await.unwrap();
                while ws.next().await.is_some() {}
            })
        })
        .await;
        assert!(!error.to_string().contains("inactivity"), "{error}");
    }
}
