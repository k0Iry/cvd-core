#[path = "drb.rs"]
pub(crate) mod drb;
#[cfg(test)]
#[path = "drb_tests.rs"]
mod drb_tests;

use crate::{
    types::{Exchange, Market, Symbol},
    AppState,
};
use anyhow::{anyhow, Result};
use futures::{SinkExt, StreamExt};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::mpsc;
use tokio::time::Duration;
use tokio_tungstenite::{tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

pub async fn run_coinbase_perp_market_engine(
    state: Arc<AppState>,
    write: futures::stream::SplitSink<Socket, Message>,
    read: futures::stream::SplitStream<Socket>,
) -> Result<()> {
    run_with_base(state, write, read, drb::BASE.to_string()).await
}

// Inject the public HTTP base for loopback tests; the production entry keeps the same signature.
pub(crate) async fn run_with_base(
    state: Arc<AppState>,
    write: futures::stream::SplitSink<Socket, Message>,
    read: futures::stream::SplitStream<Socket>,
    base: String,
) -> Result<()> {
    run_with_base_until(state, write, read, base, std::future::pending::<()>()).await
}

/// Orderly end of the DRB socket; the reconnect loop resets backoff on it.
pub(crate) const DRB_WS_ENDED: &str = "DRB websocket ended";

pub(crate) async fn run_with_base_until<F: std::future::Future<Output = ()>>(
    state: Arc<AppState>,
    write: futures::stream::SplitSink<Socket, Message>,
    read: futures::stream::SplitStream<Socket>,
    base: String,
    shutdown: F,
) -> Result<()> {
    run_with_base_until_idle(state, write, read, base, shutdown, crate::coinbase::COINBASE_IDLE_TIMEOUT).await
}

async fn run_with_base_until_idle<F: std::future::Future<Output = ()>>(
    state: Arc<AppState>,
    mut write: futures::stream::SplitSink<Socket, Message>,
    mut read: futures::stream::SplitStream<Socket>,
    base: String,
    shutdown: F,
    idle_timeout: Duration,
) -> Result<()> {
    // Check both independently. No symbol may be admitted before its contract
    // size has been validated, but a transient failure must not strand its peer.
    let (btc, eth) = state
        .stop
        .interruptible(async {
            Ok::<_, anyhow::Error>(tokio::join!(
                drb::metadata(&state.http, &base, Symbol::Btc),
                drb::metadata(&state.http, &base, Symbol::Eth),
            ))
        })
        .await?;
    let mut sizes = HashMap::new();
    let mut missing = Vec::new();
    for (symbol, result) in [(Symbol::Btc, btc), (Symbol::Eth, eth)] {
        match result {
            Ok(size) => {
                sizes.insert(symbol, size);
            }
            Err(drb::HistoryError::Retry(e)) => {
                eprintln!("DRB metadata temporarily unavailable for {}: {e}", drb::product(symbol));
                missing.push(symbol);
            }
            Err(drb::HistoryError::Fatal(e)) => {
                crate::recovery::reject_source(
                    &state,
                    Exchange::Coinbase,
                    Market::Usdc,
                    symbol,
                    format!("invalid DRB instrument: {e}"),
                )
                .await;
            }
        }
    }
    anyhow::ensure!(!sizes.is_empty(), "no validated DRB instruments; retry connection");
    let mut senders = HashMap::new();
    let mut receivers = HashMap::new();
    let mut workers = tokio::task::JoinSet::new();
    for symbol in [Symbol::Btc, Symbol::Eth] {
        if sizes.contains_key(&symbol) || missing.contains(&symbol) {
            let (tx, rx) = mpsc::channel(crate::recovery::RECOVERY_CHANNEL_CAPACITY);
            senders.insert(symbol, tx);
            receivers.insert(symbol, rx);
        }
    }
    for (&symbol, &size) in &sizes {
        workers.spawn(drb::worker(state.clone(), symbol, receivers.remove(&symbol).unwrap(), base.clone(), size));
    }
    let (validated_tx, mut validated_rx) = mpsc::channel::<(Symbol, f64)>(2);
    // Independent bounded tail observer: it never blocks the socket/heartbeat reader.
    // Its only output is the same per-symbol FIFO input as WebSocket executions.
    let (stop_tail, mut stopped) = tokio::sync::oneshot::channel::<()>();
    let mut tail_workers = tokio::task::JoinSet::new();
    {
        let state = state.clone();
        let base = base.clone();
        let mut tail_sizes = sizes.clone();
        let mut missing = missing;
        let txs = senders.clone();
        tail_workers.spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(15));
            ticker.tick().await;
            'tail: loop {
                tokio::select! { _=&mut stopped=>break 'tail, _=ticker.tick()=>{} }
                for (&symbol, &size) in &tail_sizes {
                    if crate::recovery::is_terminal(&state, Exchange::Coinbase, Market::Usdc, symbol).await {
                        continue;
                    }
                    let request = drb::latest(&state.http, &base, symbol, size);
                    tokio::pin!(request);
                    let latest = tokio::select! { _=&mut stopped=>break 'tail, result=&mut request=>result };
                    match latest {
                        Ok(Some(trade)) => {
                            if let Some(tx) = txs.get(&symbol) {
                                crate::recovery::enqueue_trade(
                                    &state,
                                    Exchange::Coinbase,
                                    Market::Usdc,
                                    symbol,
                                    tx,
                                    trade,
                                )
                                .await;
                            }
                        }
                        Ok(None) => {}
                        Err(drb::HistoryError::Retry(error)) => {
                            eprintln!("DRB latest temporarily unavailable for {symbol:?}; retry next poll: {error}");
                        }
                        Err(drb::HistoryError::Fatal(error)) => {
                            crate::recovery::reject_source(
                                &state,
                                Exchange::Coinbase,
                                Market::Usdc,
                                symbol,
                                format!("DRB latest check failed: {error}"),
                            )
                            .await
                        }
                    }
                }
                for symbol in std::mem::take(&mut missing) {
                    if crate::recovery::is_terminal(&state, Exchange::Coinbase, Market::Usdc, symbol).await {
                        continue;
                    }
                    let request = drb::metadata(&state.http, &base, symbol);
                    tokio::pin!(request);
                    let outcome = tokio::select! {
                        _=&mut stopped=>break 'tail,
                        result=&mut request=>result,
                    };
                    match outcome {
                        Ok(size) => {
                            tail_sizes.insert(symbol, size);
                            // The socket reader owns receiver startup and cannot see a
                            // contract size until this bounded handoff completes.
                            if validated_tx.send((symbol, size)).await.is_err() {
                                break 'tail;
                            }
                        }
                        Err(drb::HistoryError::Retry(error)) => {
                            eprintln!("DRB metadata still unavailable for {symbol:?}: {error}");
                            missing.push(symbol);
                        }
                        Err(drb::HistoryError::Fatal(error)) => {
                            crate::recovery::reject_source(
                                &state,
                                Exchange::Coinbase,
                                Market::Usdc,
                                symbol,
                                format!("invalid DRB instrument: {error}"),
                            )
                            .await;
                        }
                    }
                }
            }
        });
    }
    let result: Result<()> = async {
        tokio::pin!(shutdown);
        state.stop.interruptible(write.send(drb::rpc(1,"public/subscribe",serde_json::json!({"channels":drb::channels()})))).await?;
        state.stop.interruptible(write.send(drb::rpc(2,"public/set_heartbeat",serde_json::json!({"interval":10})))).await?;
        let mut subscribe=false;
        let mut heartbeat=false;
        let mut next_id=3_u64;
        let ack_deadline=tokio::time::Instant::now()+Duration::from_secs(10);
        let idle=tokio::time::sleep(idle_timeout);
        tokio::pin!(idle);
        loop {
            tokio::select! {
                _=&mut shutdown=>break,
                Some((symbol, size))=validated_rx.recv()=>{
                    if !crate::recovery::is_terminal(&state, Exchange::Coinbase, Market::Usdc, symbol).await {
                        if let Some(rx) = receivers.remove(&symbol) {
                            sizes.insert(symbol, size);
                            workers.spawn(drb::worker(state.clone(), symbol, rx, base.clone(), size));
                        }
                    }
                },
                _=tokio::time::sleep_until(ack_deadline), if !subscribe || !heartbeat=>return Err(anyhow!("DRB subscription/heartbeat acknowledgement timed out")),
                _=&mut idle=>return Err(anyhow!("DRB ws inactivity timeout after {idle_timeout:?}")),
                // Only the socket wait is interruptible: an admitted message always finishes.
                message=state.stop.interruptible(async { Ok::<_, anyhow::Error>(read.next().await) })=> {
                    let msg=match message? {Some(Ok(m))=>m,Some(Err(e))=>return Err(e.into()),None=>break};
                    // Liveness counts only subscribed application data (heartbeats and
                    // notifications on our channels). Ping/pong and RPC replies are
                    // transport/control traffic and never reset the watchdog.
                    match msg {
                        Message::Ping(payload)=>state.stop.interruptible(write.send(Message::Pong(payload))).await?,
                        Message::Close(_)=>break,
                        Message::Text(text)=>{
                            let v:serde_json::Value=serde_json::from_str(&text)?;
                            if let Some(err)=v.get("error") {return Err(anyhow!("DRB RPC error: {err}"));}
                            if let Some(id)=v.get("id") {
                                let id=id.as_u64().ok_or_else(||anyhow!("invalid DRB RPC response id"))?;
                                match id {
                                    1=>{
                                        let channels=v["result"].as_array().ok_or_else(||anyhow!("invalid DRB subscribe reply"))?;
                                        let expected=drb::channels();
                                        anyhow::ensure!(channels.len()==expected.len() && expected.iter().all(|c|channels.iter().any(|v|v.as_str()==Some(c))),"DRB subscribe acknowledgement missing channel");
                                        subscribe=true;
                                    },
                                    2=>{anyhow::ensure!(v["result"]=="ok","invalid DRB heartbeat reply");heartbeat=true;},
                                    n if n>=3 && n<next_id=>{anyhow::ensure!(v.get("result").is_some(),"invalid heartbeat test response");},
                                    _=>return Err(anyhow!("unexpected DRB RPC response id {id}")),
                                }
                                continue;
                            }
                            if v["method"]=="heartbeat" {
                                // Connection-level: keeps quiet instruments alive.
                                idle.as_mut().reset(tokio::time::Instant::now()+idle_timeout);
                                if v["params"]["type"]=="test_request" {
                                    state.stop.interruptible(write.send(drb::rpc(next_id,"public/test",serde_json::json!({})))).await?;
                                    next_id=next_id.checked_add(1).ok_or_else(||anyhow!("RPC id overflow"))?;
                                }
                                continue;
                            }
                            if v["method"]=="subscription" {
                                anyhow::ensure!(subscribe,"DRB trade before subscription acknowledgement");
                                let channel=v["params"]["channel"].as_str().unwrap_or("");
                                if drb::channels().iter().any(|c| *c==channel) {
                                    idle.as_mut().reset(tokio::time::Instant::now()+idle_timeout);
                                }
                                let pending_symbol = [Symbol::Btc, Symbol::Eth].into_iter().find(|&s| {
                                    channel == format!("trades.{}.100ms", drb::product(s)) && receivers.contains_key(&s)
                                });
                                // Never parse or queue a trade without validated contract metadata.
                                // An existing durable cursor will recover from the first later
                                // validated observation; without one, this starts a new segment.
                                if pending_symbol.is_some() { continue; }
                                match drb::decode_notification(&v,&sizes) {
                                    Ok(Some((symbol,trades)))=>for trade in trades {
                                        if let Some(tx)=senders.get(&symbol) {crate::recovery::enqueue_trade(&state,Exchange::Coinbase,Market::Usdc,symbol,tx,trade).await;}
                                    },
                                    Err(error)=>{
                                        let channel=v["params"]["channel"].as_str().unwrap_or("");
                                        let symbol=if channel.contains("BTC_USDC-PERPETUAL") {Some(Symbol::Btc)} else if channel.contains("ETH_USDC-PERPETUAL") {Some(Symbol::Eth)} else {None};
                                        if let Some(symbol)=symbol {crate::recovery::reject_source(&state,Exchange::Coinbase,Market::Usdc,symbol,format!("malformed subscribed DRB trade: {error}")).await;}
                                        else {return Err(anyhow!("malformed DRB subscription: {error}"));}
                                    },
                                    _=>{},
                                }
                            }
                        },
                        _=>{},
                    }
                }
            }
        }
        Err(anyhow!(DRB_WS_ENDED))
    }.await;
    let _ = stop_tail.send(());
    // Join every producer before closing FIFO senders. A panicking tail must not
    // abort an ingestion worker inside a non-cancellation-safe flush.
    let tail_result = crate::recovery::finish_workers(tail_workers).await;
    drop(senders);
    drop(receivers);
    let worker_result = crate::recovery::finish_workers(workers).await;
    tail_result?;
    worker_result?;
    result
}

#[cfg(test)]
mod idle_tests {
    use super::*;

    /// Runs the adapter against a peer that acknowledges subscribe + heartbeat
    /// and then follows `script`. Returns the adapter's error.
    async fn run_after_acks(
        script: impl FnOnce(tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>) -> futures::future::BoxFuture<'static, ()>
            + Send
            + 'static,
    ) -> anyhow::Error {
        let meta = axum::Router::new().route(
            "/get_instrument",
            axum::routing::get(
                |axum::extract::Query(q): axum::extract::Query<HashMap<String, String>>| async move {
                    let name = &q["instrument_name"];
                    axum::Json(serde_json::json!({"jsonrpc":"2.0","result":{"instrument_name":name,
                        "base_currency":if name.starts_with("BTC") {"BTC"} else {"ETH"},
                        "quote_currency":"USDC","counter_currency":"USDC","settlement_currency":"USDC","kind":"future",
                        "state":"open","future_type":"linear","instrument_type":"linear","is_active":true,"contract_size":0.0001}}))
                },
            ),
        );
        let http = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", http.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(http, meta).await.unwrap() });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let _subscribe = ws.next().await;
            let _heartbeat = ws.next().await;
            ws.send(Message::Text(
                serde_json::json!({"jsonrpc":"2.0","id":1,"result":drb::channels()}).to_string().into(),
            ))
            .await
            .unwrap();
            ws.send(Message::Text(serde_json::json!({"jsonrpc":"2.0","id":2,"result":"ok"}).to_string().into()))
                .await
                .unwrap();
            script(ws).await;
        });
        let state = Arc::new(crate::tests::state().await);
        let (socket, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
        let (write, read) = socket.split();
        let engine = run_with_base_until_idle(
            state,
            write,
            read,
            base,
            std::future::pending::<()>(),
            Duration::from_millis(300),
        );
        let error =
            tokio::time::timeout(Duration::from_secs(5), engine).await.expect("adapter must not hang").unwrap_err();
        server.abort();
        error
    }

    #[tokio::test]
    async fn silent_drb_socket_fails_with_inactivity_after_acks() {
        let error = run_after_acks(|ws| {
            Box::pin(async move {
                // Acknowledged, then silent: no heartbeats, no trades, no close.
                tokio::time::sleep(Duration::from_secs(30)).await;
                drop(ws);
            })
        })
        .await;
        assert!(error.to_string().contains("inactivity"), "{error}");
        assert!(!crate::is_clean_ws_end(&error.to_string()));
    }

    #[tokio::test]
    async fn pong_and_ping_only_drb_socket_still_times_out() {
        let error = run_after_acks(|mut ws| {
            Box::pin(async move {
                // Transport frames only, continuously, for longer than the window.
                for _ in 0..200 {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    if ws.send(Message::Pong(vec![].into())).await.is_err() {
                        return;
                    }
                    if ws.send(Message::Ping(vec![].into())).await.is_err() {
                        return;
                    }
                }
            })
        })
        .await;
        assert!(error.to_string().contains("inactivity"), "{error}");
        assert!(!crate::is_clean_ws_end(&error.to_string()));
    }

    #[tokio::test]
    async fn drb_heartbeats_keep_quiet_instruments_alive() {
        let error = run_after_acks(|mut ws| {
            Box::pin(async move {
                // No trades on either instrument; only connection heartbeats.
                for _ in 0..8 {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let hb = serde_json::json!({"jsonrpc":"2.0","method":"heartbeat","params":{"type":"heartbeat"}});
                    ws.send(Message::Text(hb.to_string().into())).await.unwrap();
                }
                ws.close(None).await.unwrap();
                while ws.next().await.is_some() {}
            })
        })
        .await;
        assert!(!error.to_string().contains("inactivity"), "{error}");
    }
}
