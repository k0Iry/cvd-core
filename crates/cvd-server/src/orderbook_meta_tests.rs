//! Instrument tick metadata: venue parsing from recorded official responses,
//! bounded refresh/cache semantics and hub integration (SYNTHETIC book replay;
//! metadata bodies are recorded public responses, see
//! tests/fixtures/instrument-meta/FETCHED_AT).
use super::*;
use crate::orderbook::{BookFrame, BookHub, BookStatus};
use crate::types::Symbol;
use anyhow::anyhow;
use std::pin::Pin;
use std::sync::Mutex as StdMutex;
use tokio::sync::mpsc;

fn fx(name: &str) -> String {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/instrument-meta/");
    std::fs::read_to_string(format!("{p}{name}")).unwrap()
}
fn key(e: Exchange, m: Market, s: Symbol) -> BookKey {
    BookKey { exchange: e, market: m, symbol: s }
}
use crate::types::Exchange;

#[test]
fn official_responses_parse_exact_native_ticks() {
    let b = Exchange::Binance;
    let cases = [
        (key(b, Market::Spot, Symbol::Btc), "BTCUSDT", "binance-spot-BTCUSDT.json", "0.01"),
        (key(b, Market::SpotUsdc, Symbol::Eth), "ETHUSDC", "binance-spot-ETHUSDC.json", "0.01"),
        (key(b, Market::Usdm, Symbol::Btc), "BTCUSDT", "binance-usdm-excerpt.json", "0.1"),
        (key(b, Market::Usdm, Symbol::Eth), "ETHUSDT", "binance-usdm-excerpt.json", "0.01"),
        (key(b, Market::UsdmUsdc, Symbol::Btc), "BTCUSDC", "binance-usdm-excerpt.json", "0.1"),
        (key(b, Market::Coinm, Symbol::Btc), "BTCUSD_PERP", "binance-coinm-excerpt.json", "0.1"),
        (key(b, Market::Coinm, Symbol::Eth), "ETHUSD_PERP", "binance-coinm-excerpt.json", "0.01"),
        (key(Exchange::Coinbase, Market::Spot, Symbol::Eth), "ETH-USD", "coinbase-ETH-USD.json", "0.01"),
        (
            key(Exchange::Coinbase, Market::Usdc, Symbol::Eth),
            "ETH_USDC-PERPETUAL",
            "drb-ETH_USDC-PERPETUAL.json",
            "0.01",
        ),
    ];
    for (k, native, file, want) in cases {
        // Native identity comes from the registry, never from the fixture.
        assert_eq!(super::super::supported(k.exchange.as_str(), k.market.as_str(), k.symbol.as_str()), Some(k));
        assert_eq!(parse_tick(k, native, &fx(file)).unwrap(), want, "{file} {native}");
    }
    // Exact identity: the COIN-M excerpt also lists quarterly BTCUSD_<date>
    // contracts; a different native never matches.
    let k = key(b, Market::Coinm, Symbol::Btc);
    assert!(parse_tick(k, "BTCUSD", &fx("binance-coinm-excerpt.json")).is_err());
    assert!(parse_tick(key(Exchange::Coinbase, Market::Spot, Symbol::Btc), "BTC-USD", &fx("coinbase-ETH-USD.json"))
        .is_err());
}

#[test]
fn canonical_decimal_and_malformed_rejection() {
    for (i, o) in [("0.01000000", "0.01"), ("0.10", "0.1"), ("1.00000000", "1"), ("5", "5"), ("0.5", "0.5")] {
        assert_eq!(canonical_tick(i).as_deref(), Some(o), "{i}");
    }
    for bad in ["0", "0.000", "-0.1", "1e-2", "", ".1", "1.", "0.1 ", "abc"] {
        assert_eq!(canonical_tick(bad), None, "{bad:?}");
    }
    let ub = key(Exchange::Binance, Market::Usdm, Symbol::Btc);
    let pf = |t: serde_json::Value| serde_json::json!({"filterType": "PRICE_FILTER", "tickSize": t});
    let body = |syms: serde_json::Value| serde_json::json!({ "symbols": syms }).to_string();
    for (why, b) in [
        ("missing", body(serde_json::json!([]))),
        (
            "duplicate symbol",
            body(
                serde_json::json!([{"symbol": "BTCUSDT", "filters": [pf("0.1".into())]}, {"symbol": "BTCUSDT", "filters": [pf("0.1".into())]}]),
            ),
        ),
        (
            "two price filters",
            body(serde_json::json!([{"symbol": "BTCUSDT", "filters": [pf("0.1".into()), pf("0.2".into())]}])),
        ),
        ("numeric tick", body(serde_json::json!([{"symbol": "BTCUSDT", "filters": [pf(0.1.into())]}]))),
        ("zero tick", body(serde_json::json!([{"symbol": "BTCUSDT", "filters": [pf("0.00000000".into())]}]))),
        ("no price filter", body(serde_json::json!([{"symbol": "BTCUSDT", "filters": []}]))),
        ("not json", "<html>".into()),
    ] {
        assert!(parse_tick(ub, "BTCUSDT", &b).is_err(), "{why}");
    }
    let d = key(Exchange::Coinbase, Market::Usdc, Symbol::Btc);
    let drb = |r: serde_json::Value| serde_json::json!({"jsonrpc": "2.0", "result": r}).to_string();
    let n = "BTC_USDC-PERPETUAL";
    assert_eq!(
        parse_tick(d, n, &drb(serde_json::json!({"instrument_name": n, "tick_size": 0.1, "tick_size_steps": []})))
            .unwrap(),
        "0.1"
    );
    for (why, r) in [
        (
            "non-uniform steps",
            serde_json::json!({"instrument_name": n, "tick_size": 0.1, "tick_size_steps": [{"above_price": 100000, "tick_size": 1}]}),
        ),
        ("unknown steps", serde_json::json!({"instrument_name": n, "tick_size": 0.1})),
        ("exponent", serde_json::json!({"instrument_name": n, "tick_size": 1e-9, "tick_size_steps": []})),
        (
            "other instrument",
            serde_json::json!({"instrument_name": "ETH_USDC-PERPETUAL", "tick_size": 0.01, "tick_size_steps": []}),
        ),
    ] {
        assert!(parse_tick(d, n, &drb(r)).is_err(), "{why}");
    }
    // DRB numeric tick: the RAW JSON lexeme is used (never an f64 round
    // trip), so valid decimals keep their exact width; non-plain lexical
    // numbers (exponent, sign) are unavailable rather than reinterpreted.
    let raw = |t: &str| {
        format!(r#"{{"jsonrpc":"2.0","result":{{"instrument_name":"{n}","tick_size":{t},"tick_size_steps":[]}}}}"#)
    };
    for (lexeme, want) in [
        ("0.1", "0.1"),
        ("5.0", "5"),
        ("0.00001", "0.00001"),
        ("0.10", "0.1"),
        ("0.30000000000000004", "0.30000000000000004"),
        // 21 significant digits: an f64 path would silently round this.
        ("0.123456789012345678901", "0.123456789012345678901"),
        ("1234567890123456789.5", "1234567890123456789.5"),
        // exactly 32 chars (SDK `valid_tick_size` total-length limit)
        ("0.000000000000000000000000000001", "0.000000000000000000000000000001"),
        (r#""0.25""#, "0.25"),
    ] {
        assert_eq!(parse_tick(d, n, &raw(lexeme)).unwrap(), want, "{lexeme}");
    }
    for lexeme in
        ["1e-5", "2.5e-1", "1E2", "1.0e1", "-0.1", "0", "0.0", "0.0000000000000000000000000000001", "null", "true"]
    {
        assert!(parse_tick(d, n, &raw(lexeme)).is_err(), "{lexeme}");
    }
}

// ---------------------------------------------------------------- scripted feed

type Fut<T> = Pin<Box<dyn std::future::Future<Output = Result<T>> + Send + 'static>>;

/// SYNTHETIC book streams + scripted metadata answers per native symbol:
/// (delay, Ok(body) | Err) popped from the front; empty => pending forever.
type StreamMap = HashMap<String, Vec<mpsc::UnboundedReceiver<Result<String>>>>;
type MetaScript = HashMap<String, Vec<(Duration, Result<String, ()>)>>;
struct MetaFeed {
    streams: StdMutex<StreamMap>,
    snapshots: StdMutex<HashMap<String, Vec<String>>>,
    metas: StdMutex<MetaScript>,
    calls: StdMutex<Vec<(String, Instant)>>,
}
impl MetaFeed {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            streams: Default::default(),
            snapshots: Default::default(),
            metas: Default::default(),
            calls: Default::default(),
        })
    }
    fn calls(&self, n: &str) -> usize {
        self.calls.lock().unwrap().iter().filter(|(x, _)| x == n).count()
    }
}
impl BookFeed for MetaFeed {
    fn connect(
        &self,
        _k: BookKey,
        n: &str,
    ) -> Pin<Box<dyn std::future::Future<Output = Result<super::super::TextStream>> + Send + '_>> {
        let rx = self.streams.lock().unwrap().get_mut(n).and_then(|v| (!v.is_empty()).then(|| v.remove(0)));
        Box::pin(async move {
            let rx = rx.ok_or_else(|| anyhow!("no stream"))?;
            let s = futures::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|v| (v, rx)) });
            Ok(Box::pin(s) as super::super::TextStream)
        })
    }
    fn snapshot(&self, _k: BookKey, n: &str) -> Pin<Box<dyn std::future::Future<Output = Result<String>> + Send + '_>> {
        let s = self.snapshots.lock().unwrap().get_mut(n).and_then(|v| (!v.is_empty()).then(|| v.remove(0)));
        Box::pin(async move { s.ok_or_else(|| anyhow!("no snapshot")) })
    }
    fn instrument(
        &self,
        _k: BookKey,
        n: &str,
    ) -> Pin<Box<dyn std::future::Future<Output = Result<String>> + Send + '_>> {
        self.calls.lock().unwrap().push((n.to_string(), Instant::now()));
        let next = self.metas.lock().unwrap().get_mut(n).and_then(|v| (!v.is_empty()).then(|| v.remove(0)));
        let f: Fut<String> = Box::pin(async move {
            match next {
                Some((d, r)) => {
                    tokio::time::sleep(d).await;
                    r.map_err(|_| anyhow!("http 503"))
                }
                None => std::future::pending().await,
            }
        });
        f
    }
}

fn usdm_body(sym: &str, tick: &str) -> String {
    serde_json::json!({"symbols": [{"symbol": sym, "filters": [{"filterType": "PRICE_FILTER", "tickSize": tick}]}]})
        .to_string()
}
fn json(f: &BookFrame) -> serde_json::Value {
    serde_json::from_str(&f.json).unwrap()
}

/// Feeds a SYNTHETIC futures book (snapshot id 100) with one event per 500ms
/// for `secs` seconds, collecting every live frame's (tick_size_state, tick).
async fn drive(
    tx: &mpsc::UnboundedSender<Result<String>>,
    rx: &mut tokio::sync::watch::Receiver<Arc<BookFrame>>,
    sym: &str,
    next: &mut u64,
    secs: u64,
) -> Vec<(String, Option<String>)> {
    let mut seen = Vec::new();
    for _ in 0..secs * 2 {
        let u = *next;
        let (first, prev) = if u == 101 { (99, 98) } else { (u, u - 1) };
        tx.send(Ok(super::super::tests::ev_json(sym, first, u, prev, ("99.95", "4")))).unwrap();
        *next += 1;
        tokio::time::sleep(Duration::from_millis(500)).await;
        if rx.has_changed().unwrap_or(false) {
            let f = rx.borrow_and_update().clone();
            if f.status == BookStatus::Live {
                let v = json(&f);
                seen.push((
                    v["tick_size_state"].as_str().unwrap().to_string(),
                    v["tick_size"].as_str().map(str::to_string),
                ));
            }
        }
    }
    seen
}

/// Slow metadata never delays or breaks the live book; the tick appears once
/// fetched; exactly one REST call regardless of how many frames publish.
#[tokio::test(start_paused = true)]
async fn slow_metadata_does_not_block_book_and_is_not_per_frame() {
    let feed = MetaFeed::new();
    let (tx, rx) = mpsc::unbounded_channel();
    feed.streams.lock().unwrap().insert("BTCUSDT".into(), vec![rx]);
    feed.snapshots.lock().unwrap().insert("BTCUSDT".into(), vec![super::super::tests::snap_json(100, 100.0)]);
    feed.metas
        .lock()
        .unwrap()
        .insert("BTCUSDT".into(), vec![(Duration::from_secs(8), Ok(usdm_body("BTCUSDT", "0.10")))]);
    let hub = BookHub::new(feed.clone());
    let mut sub = hub.subscribe(key(Exchange::Binance, Market::Usdm, Symbol::Btc));
    let mut next = 101;
    let early = drive(&tx, &mut sub.rx, "BTCUSDT", &mut next, 6).await;
    assert!(!early.is_empty(), "book is live while metadata is in flight");
    assert!(early.iter().all(|(s, t)| s == "loading" && t.is_none()), "{early:?}");
    let late = drive(&tx, &mut sub.rx, "BTCUSDT", &mut next, 6).await;
    assert_eq!(late.last().unwrap(), &("available".to_string(), Some("0.1".to_string())));
    assert!(late.len() >= 5);
    assert_eq!(feed.calls("BTCUSDT"), 1, "no per-frame REST");
}

/// Metadata timing out (no answer within META_TIMEOUT) => unavailable, book live.
#[tokio::test(start_paused = true)]
async fn metadata_timeout_is_unavailable_not_guessed() {
    let feed = MetaFeed::new();
    let (tx, rx) = mpsc::unbounded_channel();
    feed.streams.lock().unwrap().insert("BTCUSDT".into(), vec![rx]);
    feed.snapshots.lock().unwrap().insert("BTCUSDT".into(), vec![super::super::tests::snap_json(100, 100.0)]);
    // No scripted answer: the request hangs forever.
    let hub = BookHub::new(feed.clone());
    let mut sub = hub.subscribe(key(Exchange::Binance, Market::Usdm, Symbol::Btc));
    let mut next = 101;
    let seen = drive(&tx, &mut sub.rx, "BTCUSDT", &mut next, 14).await;
    assert_eq!(seen.last().unwrap(), &("unavailable".to_string(), None));
}

/// Source switch with distinct ticks: the old source's delayed metadata never
/// reaches the new source, and the aborted old fetch leaves no cache entry.
#[tokio::test(start_paused = true)]
async fn source_switch_with_delayed_old_metadata() {
    let feed = MetaFeed::new();
    let (ta, ra) = mpsc::unbounded_channel();
    let (tb, rb) = mpsc::unbounded_channel();
    feed.streams.lock().unwrap().insert("BTCUSDT".into(), vec![ra]);
    feed.streams.lock().unwrap().insert("BTCUSD_PERP".into(), vec![rb]);
    feed.snapshots.lock().unwrap().insert("BTCUSDT".into(), vec![super::super::tests::snap_json(100, 100.0)]);
    feed.snapshots.lock().unwrap().insert("BTCUSD_PERP".into(), vec![super::super::tests::snap_json(100, 100.0)]);
    feed.metas
        .lock()
        .unwrap()
        .insert("BTCUSDT".into(), vec![(Duration::from_secs(5), Ok(usdm_body("BTCUSDT", "0.10")))]);
    feed.metas
        .lock()
        .unwrap()
        .insert("BTCUSD_PERP".into(), vec![(Duration::from_millis(1), Ok(usdm_body("BTCUSD_PERP", "0.5")))]);
    let hub = BookHub::new(feed.clone());
    let a = key(Exchange::Binance, Market::Usdm, Symbol::Btc);
    let b = key(Exchange::Binance, Market::Coinm, Symbol::Btc);
    let mut sa = hub.subscribe(a);
    let mut na = 101;
    let seen_a = drive(&ta, &mut sa.rx, "BTCUSDT", &mut na, 2).await;
    assert!(seen_a.iter().all(|(_, t)| t.is_none()));
    drop(sa); // switch away while A's metadata is still in flight
    let mut sb = hub.subscribe(b);
    let mut nb = 101;
    let seen_b = drive(&tb, &mut sb.rx, "BTCUSD_PERP", &mut nb, 30).await;
    assert!(seen_b.iter().all(|(_, t)| t.as_deref() != Some("0.1")), "old source tick never leaks");
    assert_eq!(seen_b.last().unwrap().1.as_deref(), Some("0.5"));
    let cache = hub_cache(&hub);
    assert!(!cache.contains_key(&a), "aborted old fetch never populates the cache");
    // Re-subscribing A starts from `loading` (no resurrection).
    let (ta2, ra2) = mpsc::unbounded_channel();
    feed.streams.lock().unwrap().get_mut("BTCUSDT").unwrap().push(ra2);
    let sa2 = hub.subscribe(a);
    assert_eq!(json(&sa2.rx.borrow())["tick_size_state"], "loading");
    drop((ta, ta2, tb));
}

fn hub_cache(h: &Arc<BookHub>) -> HashMap<BookKey, (Instant, String)> {
    h.meta_cache.lock().unwrap().clone()
}

/// Refresh semantics on one key: tier change replaces the tick; malformed
/// drops it immediately (no resurrection); transport failure keeps a value
/// only until META_MAX_AGE after its fetch.
#[tokio::test(start_paused = true)]
async fn refresh_tier_change_malformed_and_max_age() {
    let feed = MetaFeed::new();
    let k = key(Exchange::Binance, Market::Usdm, Symbol::Btc);
    let ok = |t: &str| (Duration::ZERO, Ok(usdm_body("BTCUSDT", t)));
    let mut script = vec![ok("0.10"), ok("0.50"), (Duration::ZERO, Ok("{\"symbols\":[]}".to_string())), ok("0.50")];
    // Then only failures.
    script.extend((0..200).map(|_| (Duration::ZERO, Err(()))));
    feed.metas.lock().unwrap().insert("BTCUSDT".into(), script);
    let cache: MetaCache = Default::default();
    let (tx, mut rx) = tokio::sync::watch::channel(TickState::Loading);
    let t0 = Instant::now();
    let task = tokio::spawn(run_meta(feed.clone(), k, "BTCUSDT", tx, cache.clone()));
    let mut log = Vec::new();
    let run = async {
        while rx.changed().await.is_ok() {
            let s = rx.borrow_and_update().clone();
            log.push((t0.elapsed().as_secs(), s.clone()));
            if s == TickState::Unavailable && log.iter().filter(|(_, x)| *x == TickState::Unavailable).count() == 2 {
                break;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(4000), run).await.expect("bounded: expired value must become unavailable");
    task.abort();
    let av = |t: &str| TickState::Available(t.into());
    // t=0 0.1; t=600 tier change 0.5; t=1200 malformed => unavailable at once;
    // t=1350 0.5 again (fresh fetch); failures from t=1950 keep 0.5 until
    // 1350 + 1800 = 3150, then unavailable.
    assert_eq!(log[0], (0, av("0.1")));
    assert_eq!(log[1], (600, av("0.5")));
    assert_eq!(log[2], (1200, TickState::Unavailable));
    assert_eq!(log[3], (1350, av("0.5")));
    let last = log.last().unwrap();
    assert_eq!(last.1, TickState::Unavailable);
    assert!(last.0 >= 3150 && last.0 <= 3150 + META_RETRY.as_secs(), "{log:?}");
    assert!(log[4..log.len() - 1].iter().all(|(_, s)| *s == av("0.5")), "{log:?}");
    assert!(cache.lock().unwrap().is_empty(), "expired value removed from cache");
    // Bounded: one request per refresh/retry slot, never per frame.
    assert!(feed.calls("BTCUSDT") <= 4 + (3150 - 1950) as usize / META_RETRY.as_secs() as usize + 2);
}

/// Demand churn within META_REFRESH reuses the same key's fresh record (no
/// new request); a different key never does.
#[tokio::test(start_paused = true)]
async fn churn_reuses_fresh_same_key_record_only() {
    let feed = MetaFeed::new();
    feed.metas.lock().unwrap().insert("BTCUSDT".into(), vec![(Duration::ZERO, Ok(usdm_body("BTCUSDT", "0.10")))]);
    let hub = BookHub::new(feed.clone());
    let k = key(Exchange::Binance, Market::Usdm, Symbol::Btc);
    let mut s = hub.subscribe(k);
    tokio::time::sleep(Duration::from_secs(1)).await;
    let _ = s.rx.borrow_and_update();
    drop(s);
    let s2 = hub.subscribe(k);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(feed.calls("BTCUSDT"), 1, "fresh same-key record reused");
    assert_eq!(hub_cache(&hub).get(&k).map(|x| x.1.clone()).as_deref(), Some("0.1"));
    let s3 = hub.subscribe(key(Exchange::Binance, Market::UsdmUsdc, Symbol::Btc));
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(feed.calls("BTCUSDC"), 1, "different key fetches its own");
    drop((s2, s3));
}

/// Opt-in bounded REAL public metadata run through the production adapter for
/// every supported book key (network). Prints `label native tick`.
#[tokio::test]
#[ignore = "network: public venue instrument metadata"]
async fn live_instrument_meta_all_book_keys() {
    let http = reqwest::Client::builder().timeout(Duration::from_secs(15)).user_agent("cvd/0.1").build().unwrap();
    let feed = super::super::BinanceFeed { http };
    let mut n = 0;
    for i in crate::types::INSTRUMENTS.iter() {
        let Some(k) = super::super::supported(i.exchange.as_str(), i.market.as_str(), i.symbol.as_str()) else {
            continue;
        };
        let body = feed.instrument(k, i.native_symbol).await.unwrap_or_else(|e| panic!("{} fetch: {e}", k.label()));
        let t = parse_tick(k, i.native_symbol, &body).unwrap_or_else(|e| panic!("{} parse: {e}", k.label()));
        println!("LIVE_META {} {} {} {}", k.label(), i.native_symbol, t, meta_url(k, i.native_symbol));
        n += 1;
    }
    assert_eq!(n, 14, "every supported book source has official uniform metadata today");
}

/// Opt-in REAL public run: production BinanceFeed + hub; live frames of two
/// sources with distinct ticks each carry only their own official tick.
#[tokio::test]
#[ignore = "network: public venue book + metadata"]
async fn live_hub_frames_carry_own_tick() {
    let http = reqwest::Client::builder().timeout(Duration::from_secs(15)).user_agent("cvd/0.1").build().unwrap();
    let hub = BookHub::new(Arc::new(super::super::BinanceFeed { http }));
    for (k, want) in [
        (key(Exchange::Binance, Market::Usdm, Symbol::Btc), "0.1"),
        (key(Exchange::Binance, Market::Usdm, Symbol::Eth), "0.01"),
        (key(Exchange::Coinbase, Market::Usdc, Symbol::Btc), "0.1"),
    ] {
        let mut s = hub.subscribe(k);
        let v = tokio::time::timeout(Duration::from_secs(45), async {
            loop {
                s.rx.changed().await.unwrap();
                let f = s.rx.borrow_and_update().clone();
                let v = json(&f);
                if f.status == BookStatus::Live && v["tick_size"].is_string() {
                    return v;
                }
            }
        })
        .await
        .expect("live frame with tick");
        println!(
            "LIVE_FRAME {} gen {} seq {} tick {} state {}",
            k.label(),
            v["generation"],
            v["seq"],
            v["tick_size"],
            v["tick_size_state"]
        );
        assert_eq!(v["tick_size"], want);
        drop(s);
    }
}
