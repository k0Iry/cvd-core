//! What a WebSocket client can cost the server is bounded: the size and rate
//! of what it sends, how many connections are open, and how long a send may
//! wait for a client that stopped reading. The page's own traffic (a ping
//! every 15 seconds, an occasional resync) stays far inside every bound.
//!
//! The first three tests go through the production router on a loopback
//! socket; the last drives the delivery loop with a client that never reads.

use super::*;
use futures::SinkExt;
use std::future::IntoFuture;
use tokio_tungstenite::tungstenite::{self, protocol::frame::coding::CloseCode};

type Client = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const CHART: &str = "/ws?exchange=binance&market=spot&symbol=BTC&tf=1m&series=spot-v1";
const BOOK: &str = "/book?exchange=binance&market=usdm&symbol=BTC";

async fn serve(state: Arc<AppState>) -> (std::net::SocketAddr, tokio::task::JoinHandle<std::io::Result<()>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    (addr, tokio::spawn(axum::serve(listener, app_router(state)).into_future()))
}

async fn connect(addr: std::net::SocketAddr, path: &str) -> std::result::Result<Client, tungstenite::Error> {
    connect_async(format!("ws://{addr}{path}")).await.map(|(socket, _)| socket)
}

/// How the connection ended for the client: the close code the server sent, or
/// `None` when the server dropped it without one. Panics if it stays open.
async fn ending(socket: &mut Client) -> Option<CloseCode> {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match socket.next().await {
                Some(Ok(tungstenite::Message::Close(frame))) => return frame.map(|frame| frame.code),
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return None,
            }
        }
    })
    .await
    .expect("the server ends the connection")
}

async fn still_open(socket: &mut Client) -> bool {
    // Nothing but data frames (or silence) for a moment, and a send still works.
    let quiet = tokio::time::timeout(Duration::from_millis(300), async {
        loop {
            match socket.next().await {
                Some(Ok(tungstenite::Message::Close(_))) | Some(Err(_)) | None => return,
                Some(Ok(_)) => {}
            }
        }
    })
    .await
    .is_err();
    quiet && socket.send(tungstenite::Message::Text("ping".into())).await.is_ok()
}

#[tokio::test]
async fn a_message_larger_than_any_the_page_sends_ends_the_connection() {
    let state = Arc::new(tests::state().await);
    let (addr, server) = serve(state.clone()).await;
    for path in [CHART, BOOK] {
        let mut socket = connect(addr, path).await.unwrap();
        // What the page sends, and the largest message still accepted.
        for accepted in ["ping".to_string(), r#"{"type":"resync"}"#.to_string(), "x".repeat(CLIENT_MESSAGE_MAX)] {
            socket.send(tungstenite::Message::Text(accepted.into())).await.unwrap();
        }
        assert!(still_open(&mut socket).await, "{path}: the page's own messages are fine");
        // One byte more: refused by the transport before it is handed on.
        socket.send(tungstenite::Message::Text("x".repeat(CLIENT_MESSAGE_MAX + 1).into())).await.unwrap();
        let code = ending(&mut socket).await;
        assert!(matches!(code, None | Some(CloseCode::Size)), "{path}: {code:?}");
        // Binary is bounded the same way.
        let mut socket = connect(addr, path).await.unwrap();
        socket.send(tungstenite::Message::Binary(vec![0u8; 64 * 1024].into())).await.unwrap();
        ending(&mut socket).await;
    }
    // Both endpoints gave their slots back.
    tokio::time::timeout(Duration::from_secs(5), async {
        while state.sockets.chart.open() + state.sockets.book.open() > 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("slots are released when a connection ends");
    server.abort();
}

#[tokio::test]
async fn a_client_that_floods_small_messages_is_closed_for_it() {
    let state = Arc::new(tests::state().await);
    let (addr, server) = serve(state).await;
    for path in [CHART, BOOK] {
        let mut socket = connect(addr, path).await.unwrap();
        // The whole budget of one window, at once: still within it.
        for _ in 0..CLIENT_MESSAGES_PER_WINDOW - 1 {
            socket.send(tungstenite::Message::Text("ping".into())).await.unwrap();
        }
        assert!(still_open(&mut socket).await, "{path}: the budget itself is allowed");
        // `still_open` sent the last one of the budget; the next is one too many.
        socket.send(tungstenite::Message::Text("ping".into())).await.unwrap();
        assert_eq!(ending(&mut socket).await, Some(CloseCode::Policy), "{path}");
    }
    server.abort();
}

#[tokio::test(start_paused = true)]
async fn the_message_budget_is_per_window_and_the_page_never_reaches_it() {
    let mut budget = ClientBudget::new();
    assert!((0..CLIENT_MESSAGES_PER_WINDOW).all(|_| budget.admit()));
    assert!(!budget.admit(), "one more in the same window");
    tokio::time::advance(CLIENT_MESSAGE_WINDOW).await;
    assert!(budget.admit(), "a new window starts over");
    // An hour of the page's pings (one per 15 s) and resyncs at their fastest
    // (one per `RESYNC_MIN_GAP`), on one connection.
    let mut budget = ClientBudget::new();
    let step = orderbook::RESYNC_MIN_GAP;
    let mut elapsed = Duration::ZERO;
    while elapsed < Duration::from_secs(3600) {
        assert!(budget.admit(), "resync at {elapsed:?}");
        if elapsed.as_secs().is_multiple_of(15) && elapsed.subsec_millis() == 0 {
            assert!(budget.admit(), "ping at {elapsed:?}");
        }
        tokio::time::advance(step).await;
        elapsed += step;
    }
}

#[tokio::test]
async fn connections_beyond_the_limit_are_refused_until_one_closes() {
    let mut state = tests::state().await;
    state.sockets = SocketLimits { chart: SocketSlots::new(2), book: SocketSlots::new(1) };
    let state = Arc::new(state);
    let (addr, server) = serve(state.clone()).await;
    let refused = |result: std::result::Result<Client, tungstenite::Error>| match result {
        Err(tungstenite::Error::Http(response)) => {
            (response.status().as_u16(), response.headers().get("retry-after").map(|v| v.to_str().unwrap().to_string()))
        }
        Ok(_) => panic!("accepted beyond the limit"),
        Err(other) => panic!("{other}"),
    };
    let mut first = connect(addr, CHART).await.unwrap();
    let _second = connect(addr, CHART).await.unwrap();
    assert_eq!(refused(connect(addr, CHART).await), (503, Some("5".into())));
    // The other endpoint has its own count, and plain HTTP is not affected.
    let _book = connect(addr, BOOK).await.unwrap();
    assert_eq!(refused(connect(addr, BOOK).await), (503, Some("5".into())));
    let health: serde_json::Value =
        market_http_client().unwrap().get(format!("http://{addr}/health")).send().await.unwrap().json().await.unwrap();
    assert_eq!(health["open_sockets"], serde_json::json!({ "chart": 2, "book": 1 }));
    // One closes: its slot is free again.
    first.close(None).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while state.sockets.chart.open() == 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the slot is released");
    let mut third = connect(addr, CHART).await.unwrap();
    assert!(still_open(&mut third).await);
    // A request that is not a valid selection is refused as that, and takes no
    // slot. The slots are full here, so the status tells the two refusals
    // apart: the selection is checked before a slot is asked for.
    assert_eq!(refused(connect(addr, "/ws?exchange=nowhere").await), (400, None));
    assert_eq!(state.sockets.chart.open(), 2);
    // With a slot free it is the same answer, and the slot stays free.
    third.close(None).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while state.sockets.chart.open() == 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the slot is released");
    assert_eq!(refused(connect(addr, "/ws?exchange=nowhere").await), (400, None));
    assert_eq!(state.sockets.chart.open(), 1);
    server.abort();
}

/// A client that accepted the connection and then never reads: every send
/// stays pending, and nothing ever arrives from it.
struct StuckClient;

impl futures::Sink<Message> for StuckClient {
    type Error = std::convert::Infallible;
    fn poll_ready(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
        std::task::Poll::Pending
    }
    fn start_send(self: std::pin::Pin<&mut Self>, _: Message) -> std::result::Result<(), Self::Error> {
        unreachable!("never ready")
    }
    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
        std::task::Poll::Pending
    }
    fn poll_close(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
        std::task::Poll::Pending
    }
}

impl futures::Stream for StuckClient {
    type Item = std::result::Result<Message, std::convert::Infallible>;
    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        std::task::Poll::Pending
    }
}

#[tokio::test]
async fn a_chart_client_that_stopped_reading_is_dropped_after_the_send_deadline() {
    let state = Arc::new(tests::state().await);
    // Paused only now: the state opens its stores on the real clock.
    tokio::time::pause();
    let second = tokio::time::Duration::from_secs(1);
    // A bar frame it does not take.
    let (tx, rx) = broadcast::channel::<WsPayload>(16);
    let delivery = {
        let state = state.clone();
        tokio::spawn(async move { deliver_chart_frames(StuckClient, &state, Symbol::Btc, rx).await })
    };
    tx.send(WsPayload::bar(1, SPOT_SERIES, WsAction::Append, tests::bar(59, 1.0))).unwrap();
    tokio::time::sleep(CLIENT_SEND_TIMEOUT - second).await;
    assert!(!delivery.is_finished(), "waits for the client up to the deadline");
    tokio::time::sleep(second * 2).await;
    assert!(delivery.is_finished(), "then drops it instead of waiting for as long as TCP allows");
    // The same for an idle client: the heartbeat it does not take.
    let (_tx, rx) = broadcast::channel::<WsPayload>(16);
    let delivery = tokio::spawn(async move { deliver_chart_frames(StuckClient, &state, Symbol::Btc, rx).await });
    tokio::time::sleep(CHART_HEARTBEAT_EVERY + CLIENT_SEND_TIMEOUT - second).await;
    assert!(!delivery.is_finished());
    tokio::time::sleep(second * 2).await;
    assert!(delivery.is_finished());
}
