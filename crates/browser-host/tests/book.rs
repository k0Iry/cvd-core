//! Browser-host OP_BOOK / OP_BOOK_UPDATE negotiation and validation (native, no wasm needed).
use cvd_browser_host::contract::PluginSession;
use cvd_indicator_sdk::abi::{
    OP_BOOK, OP_BOOK_UPDATE, OP_HISTORY, OP_LIVE_UPDATE, STATUS_ERROR, STATUS_INVALID_ARGUMENT, STATUS_OK,
};
use cvd_indicator_sdk::book::{BookDelta, BookSnapshot, PriceLevelRow, PriceLevels};
use cvd_indicator_sdk::wasm::{WasmGlue, WASM_ABI_VERSION};
use cvd_indicator_sdk::{Book, Descriptor, Indicator, ParamValues, PluginError};

fn desc(book: bool) -> serde_json::Value {
    serde_json::json!({"id": "t", "version": "1", "name": "t", "abi": 1, "context": {"bars": 0}, "params": [],
        "inputs": if book { serde_json::json!(["order_book"]) } else { serde_json::json!(["price"]) },
        "outputs": [{"key": "o", "pane": "separate", "type": if book { "price_levels" } else { "line" }}],
        "live": !book})
}
fn session(book: bool) -> PluginSession {
    let mut s = PluginSession::new();
    s.accept_abi(WASM_ABI_VERSION).unwrap();
    s.accept_descriptor(STATUS_OK, &serde_json::to_vec(&desc(book)).unwrap()).unwrap();
    s.accept_create(STATUS_OK, b"").unwrap();
    s
}
fn book(bid: f64, ask: f64) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({"source": {"exchange": "binance", "market": "usdm", "symbol": "BTC"}, "base": "BTC", "quote": "USDT",
        "generation": 1, "seq": 2, "exchange_time_ms": 3, "bids": [[bid, 1.0]], "asks": [[ask, 2.0]], "coverage": {"bid_floor": bid, "ask_ceiling": ask}})).unwrap()
}
fn levels(bb: f64, ba: f64, rows: serde_json::Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({"unit": "BTC", "best_bid": bb, "best_ask": ba, "rows": rows})).unwrap()
}

#[test]
fn capability_negotiation_by_descriptor() {
    let mut bars = session(false);
    assert_eq!(
        bars.begin(OP_BOOK, &book(1.0, 2.0)).unwrap_err().code,
        "invalid_input",
        "bar plugin never gets OP_BOOK"
    );
    let mut b = session(true);
    assert_eq!(b.begin(OP_HISTORY, b"{}").unwrap_err().code, "invalid_input", "book plugin never gets bar ops");
    assert!(!b.is_poisoned() && !bars.is_poisoned(), "admission rejection is nonfatal");
}

#[test]
fn input_admitted_and_output_validated() {
    let mut s = session(true);
    assert_eq!(
        s.begin(OP_BOOK, &book(2.0, 1.0)).unwrap_err().code,
        "invalid_input",
        "crossed input refused before the plugin"
    );
    s.begin(OP_BOOK, &book(1.0, 2.0)).unwrap();
    let ok = s
        .accept_result(
            STATUS_OK,
            &levels(
                1.0,
                2.0,
                serde_json::json!([{"price": 2.0, "bid": 0.0, "ask": 2.0}, {"price": 1.0, "bid": 1.0, "ask": 0.0}]),
            ),
        )
        .unwrap();
    assert!(ok.contains("\"rows\""));
    // Lying best bid => invalid_output, instance poisoned (fatal).
    s.begin(OP_BOOK, &book(1.0, 2.0)).unwrap();
    let e = s
        .accept_result(STATUS_OK, &levels(1.5, 2.0, serde_json::json!([{"price": 1.0, "bid": 1.0, "ask": 0.0}])))
        .unwrap_err();
    assert_eq!(e.code, "invalid_output");
    assert!(s.is_poisoned());
}

#[test]
fn bar_descriptor_with_price_levels_rejected() {
    let mut s = PluginSession::new();
    s.accept_abi(WASM_ABI_VERSION).unwrap();
    let mut d = desc(false);
    d["outputs"][0]["type"] = "price_levels".into();
    assert_eq!(s.accept_descriptor(STATUS_OK, &serde_json::to_vec(&d).unwrap()).unwrap_err().code, "bad_descriptor");
}

fn tick_session(declare: bool) -> PluginSession {
    let mut d = desc(true);
    if declare {
        d["context"]["book"] = serde_json::json!(["tick_size"]);
    }
    let mut s = PluginSession::new();
    s.accept_abi(WASM_ABI_VERSION).unwrap();
    s.accept_descriptor(STATUS_OK, &serde_json::to_vec(&d).unwrap()).unwrap();
    s.accept_create(STATUS_OK, b"").unwrap();
    s
}
fn tick_book(t: serde_json::Value) -> Vec<u8> {
    let mut v: serde_json::Value = serde_json::from_slice(&book(1.0, 2.0)).unwrap();
    v["tick_size"] = t;
    serde_json::to_vec(&v).unwrap()
}

#[test]
fn tick_size_projection_is_opt_in_and_exact() {
    // Old (non-declaring) module: exact old body admitted; tick_size refused
    // before it can reach a possibly strict pre-tick decoder.
    let mut old = tick_session(false);
    old.begin(OP_BOOK, &book(1.0, 2.0)).unwrap();
    old.accept_result(STATUS_OK, &levels(1.0, 2.0, serde_json::json!([{"price": 2.0, "bid": 0.0, "ask": 2.0}])))
        .unwrap();
    assert_eq!(old.begin(OP_BOOK, &tick_book("0.1".into())).unwrap_err().code, "invalid_input");
    // Declaring module: exact decimal admitted, malformed refused, absent ok.
    let mut s = tick_session(true);
    for bad in [serde_json::json!(0.1), "1e-1".into(), "0".into(), "-0.1".into(), "".into()] {
        assert_eq!(s.begin(OP_BOOK, &tick_book(bad.clone())).unwrap_err().code, "invalid_input", "{bad}");
    }
    s.begin(OP_BOOK, &tick_book("0.1".into())).unwrap();
    s.accept_result(STATUS_OK, &levels(1.0, 2.0, serde_json::json!([{"price": 2.0, "bid": 0.0, "ask": 2.0}]))).unwrap();
    s.begin(OP_BOOK, &book(1.0, 2.0)).unwrap();
    assert!(!s.is_poisoned() && !old.is_poisoned());
}

// ---- OP_BOOK_UPDATE (context.book_delta) ----

fn delta_desc(tick: bool) -> serde_json::Value {
    let mut d = desc(true);
    d["context"]["book_delta"] = true.into();
    if tick {
        d["context"]["book"] = serde_json::json!(["tick_size"]);
    }
    d
}
fn delta_session(tick: bool) -> PluginSession {
    let mut s = PluginSession::new();
    s.accept_abi(WASM_ABI_VERSION).unwrap();
    s.accept_descriptor(STATUS_OK, &serde_json::to_vec(&delta_desc(tick)).unwrap()).unwrap();
    s.accept_create(STATUS_OK, b"").unwrap();
    s
}
/// Two levels per side, seq 10: bids 100/99, asks 101/102.
fn full() -> serde_json::Value {
    serde_json::json!({"source": {"exchange": "binance", "market": "usdm", "symbol": "BTC"}, "base": "BTC", "quote": "USDT",
        "generation": 1, "seq": 10, "exchange_time_ms": 3, "bids": [[100.0, 1.0], [99.0, 2.0]], "asks": [[101.0, 3.0], [102.0, 4.0]],
        "coverage": {"bid_floor": 90.0, "ask_ceiling": 110.0}})
}
fn patch(base: u64, seq: u64, bids: serde_json::Value, asks: serde_json::Value) -> serde_json::Value {
    let mut v = full();
    v["base_seq"] = base.into();
    v["seq"] = seq.into();
    v["exchange_time_ms"] = 4.into();
    v["bids"] = bids;
    v["asks"] = asks;
    v
}
fn bytes(v: &serde_json::Value) -> Vec<u8> {
    serde_json::to_vec(v).unwrap()
}
/// A valid result echoing the given best prices.
fn echo(bb: f64, ba: f64) -> Vec<u8> {
    levels(bb, ba, serde_json::json!([{"price": ba, "bid": 0.0, "ask": 1.0}, {"price": bb, "bid": 1.0, "ask": 0.0}]))
}
fn none() -> serde_json::Value {
    serde_json::json!([])
}
fn seq(s: &PluginSession) -> Option<u64> {
    s.book_basis().map(|b| b.seq)
}
/// Session whose plugin accepted `full()`.
fn primed() -> PluginSession {
    let mut s = delta_session(false);
    s.begin(OP_BOOK, &bytes(&full())).unwrap();
    s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
    assert_eq!(seq(&s), Some(10));
    s
}

#[test]
fn update_requires_opt_in_and_book_domain() {
    let up = bytes(&patch(10, 11, none(), none()));
    let mut old = session(true);
    old.begin(OP_BOOK, &bytes(&full())).unwrap();
    old.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
    assert_eq!(seq(&old), None, "no book is retained for a snapshot-only plugin");
    assert_eq!(old.begin(OP_BOOK_UPDATE, &up).unwrap_err().code, "invalid_input");
    old.begin(OP_BOOK, &bytes(&full())).unwrap();

    let mut bars = session(false);
    assert_eq!(bars.begin(OP_BOOK_UPDATE, &up).unwrap_err().code, "invalid_input", "bar plugin never gets it");

    let mut s = primed();
    for op in [OP_HISTORY, OP_LIVE_UPDATE, 6] {
        assert_eq!(s.begin(op, &up).unwrap_err().code, "invalid_input", "op {op}");
    }
    assert_eq!(seq(&s), Some(10));
    assert!(!old.is_poisoned() && !bars.is_poisoned() && !s.is_poisoned());
}

#[test]
fn updates_chain_and_validate_against_the_new_book() {
    let mut s = primed();
    // Best bid removed, best ask improved, one quantity replaced; seq may jump.
    let bids = serde_json::json!([[100.0, 0.0], [98.0, 5.0]]);
    let up = patch(10, 17, bids, serde_json::json!([[100.5, 1.5], [102.0, 9.0]]));
    s.begin(OP_BOOK_UPDATE, &bytes(&up)).unwrap();
    assert_eq!(seq(&s), None, "nothing is committed while the plugin runs");
    assert_eq!(s.begin(OP_BOOK_UPDATE, &bytes(&up)).unwrap_err().code, "lifecycle", "one call in flight");
    s.accept_result(STATUS_OK, &echo(99.0, 100.5)).unwrap();
    let b = s.book_basis().unwrap();
    assert_eq!((b.seq, b.exchange_time_ms), (17, 4));
    assert_eq!(b.bids, [[99.0, 2.0], [98.0, 5.0]]);
    assert_eq!(b.asks, [[100.5, 1.5], [101.0, 3.0], [102.0, 9.0]]);
    // Empty patch: only the revision moves.
    s.begin(OP_BOOK_UPDATE, &bytes(&patch(17, 18, none(), none()))).unwrap();
    s.accept_result(STATUS_OK, &echo(99.0, 100.5)).unwrap();
    assert_eq!(seq(&s), Some(18));
    // A full book is an exact reset to any generation/revision.
    let mut re = full();
    re["generation"] = 2.into();
    re["seq"] = 1.into();
    s.begin(OP_BOOK, &bytes(&re)).unwrap();
    s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
    assert_eq!(serde_json::to_value(s.book_basis().unwrap()).unwrap(), re);

    // Echoing the PREVIOUS best prices is a lying result: fatal.
    let mut s = primed();
    s.begin(OP_BOOK_UPDATE, &bytes(&up)).unwrap();
    assert_eq!(s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap_err().code, "invalid_output");
    assert!(s.is_poisoned() && s.book_basis().is_none());
}

#[test]
fn rejected_updates_never_reach_the_plugin_or_move_the_basis() {
    let mut fresh = delta_session(false);
    let good = patch(10, 11, serde_json::json!([[100.0, 7.0]]), none());
    assert_eq!(fresh.begin(OP_BOOK_UPDATE, &bytes(&good)).unwrap_err().code, "invalid_input", "no full book yet");
    assert!(!fresh.is_poisoned());

    let mut s = primed();
    let with = |k: &str, v: serde_json::Value| {
        let mut p = good.clone();
        p[k] = v;
        p
    };
    let mut unbased = good.clone();
    unbased.as_object_mut().unwrap().remove("base_seq");
    let bad = [
        ("missing base", unbased),
        ("base behind", with("base_seq", 9.into())),
        ("base ahead", with("base_seq", 11.into())),
        ("seq not advancing", with("seq", 10.into())),
        ("generation", with("generation", 2.into())),
        ("source", with("source", serde_json::json!({"exchange": "binance", "market": "spot", "symbol": "BTC"}))),
        ("base asset", with("base", "ETH".into())),
        ("quote asset", with("quote", "USD".into())),
        ("undeclared tick", with("tick_size", "0.1".into())),
        ("time", with("exchange_time_ms", 0.into())),
        ("unordered", with("bids", serde_json::json!([[99.0, 1.0], [100.0, 1.0]]))),
        ("duplicate", with("asks", serde_json::json!([[101.0, 1.0], [101.0, 2.0]]))),
        ("delete missing", with("bids", serde_json::json!([[98.5, 0.0]]))),
        ("negative quantity", with("bids", serde_json::json!([[100.0, -1.0]]))),
        ("crossed", with("bids", serde_json::json!([[101.5, 1.0]]))),
        ("side emptied", with("asks", serde_json::json!([[101.0, 0.0], [102.0, 0.0]]))),
        ("outside coverage", with("bids", serde_json::json!([[80.0, 1.0]]))),
        ("not a pair", with("bids", serde_json::json!([[100.0]]))),
    ];
    for (what, p) in bad {
        assert_eq!(s.begin(OP_BOOK_UPDATE, &bytes(&p)).unwrap_err().code, "invalid_input", "{what}");
        assert_eq!(serde_json::to_value(s.book_basis().unwrap()).unwrap(), full(), "{what}: basis unchanged");
    }
    // A refused full book did not reach the plugin either.
    let mut crossed = full();
    crossed["bids"][0][0] = 101.0.into();
    assert_eq!(s.begin(OP_BOOK, &bytes(&crossed)).unwrap_err().code, "invalid_input");
    s.begin(OP_BOOK_UPDATE, &bytes(&good)).unwrap();
    s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
    assert_eq!(seq(&s), Some(11), "still usable after rejections");
}

#[test]
fn failed_calls_drop_the_basis_until_a_full_book() {
    let up = bytes(&patch(10, 11, none(), none()));
    for op in [OP_BOOK, OP_BOOK_UPDATE] {
        let mut s = primed();
        s.begin(op, &if op == OP_BOOK { bytes(&full()) } else { up.clone() }).unwrap();
        let e = s.accept_result(STATUS_ERROR, br#"{"code":"compute_failed","message":"x"}"#).unwrap_err();
        assert_eq!(e.code, "plugin_error");
        assert!(!s.is_poisoned() && s.book_basis().is_none());
        assert_eq!(s.begin(OP_BOOK_UPDATE, &up).unwrap_err().code, "invalid_input", "op {op}: full book required");
        s.begin(OP_BOOK, &bytes(&full())).unwrap();
        s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
        s.begin(OP_BOOK_UPDATE, &up).unwrap();
        // Unknown status and traps are fatal and release the book.
        assert_eq!(s.accept_result(STATUS_INVALID_ARGUMENT, b"").unwrap_err().code, "abi_violation");
        assert!(s.is_poisoned() && s.book_basis().is_none());
    }
    let mut s = primed();
    s.poison("trap");
    assert!(s.book_basis().is_none());
    assert_eq!(s.begin(OP_BOOK_UPDATE, &up).unwrap_err().code, "poisoned");
}

#[test]
fn update_tick_size_must_match_the_basis() {
    let mut s = delta_session(true);
    let mut f = full();
    f["tick_size"] = "0.1".into();
    s.begin(OP_BOOK, &bytes(&f)).unwrap();
    s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
    let mut p = patch(10, 11, none(), none());
    assert_eq!(s.begin(OP_BOOK_UPDATE, &bytes(&p)).unwrap_err().code, "invalid_input", "tick withdrawn");
    p["tick_size"] = "0.5".into();
    assert_eq!(s.begin(OP_BOOK_UPDATE, &bytes(&p)).unwrap_err().code, "invalid_input", "tick changed");
    p["tick_size"] = "0.1".into();
    s.begin(OP_BOOK_UPDATE, &bytes(&p)).unwrap();
    s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
    assert_eq!(s.book_basis().unwrap().tick_size.as_deref(), Some("0.1"));
}

/// Real SDK plugin; the unit names the path taken, best-bid quantity 13 fails.
struct Paths;
impl Paths {
    fn out(b: &BookSnapshot, unit: &str) -> Result<PriceLevels, PluginError> {
        if b.bids[0][1] == 13.0 {
            return Err(PluginError::invalid_input("unlucky".to_string()));
        }
        let asks = b.asks.iter().rev().map(|l| PriceLevelRow { price: l[0], bid: 0.0, ask: l[1] });
        let bids = b.bids.iter().map(|l| PriceLevelRow { price: l[0], bid: l[1], ask: 0.0 });
        Ok(PriceLevels {
            unit: unit.into(),
            best_bid: b.bids[0][0],
            best_ask: b.asks[0][0],
            rows: asks.chain(bids).collect(),
        })
    }
}
impl Indicator for Paths {
    type Domain = Book;
    fn descriptor() -> Descriptor {
        serde_json::from_value(delta_desc(false)).unwrap()
    }
    fn new(_: &ParamValues) -> Result<Self, PluginError> {
        Ok(Paths)
    }
    fn compute(&mut self, b: &BookSnapshot) -> Result<PriceLevels, PluginError> {
        Self::out(b, "FULL")
    }
    fn book_update(&mut self, b: &BookSnapshot, _: &BookDelta) -> Result<PriceLevels, PluginError> {
        Self::out(b, "PATCH")
    }
}

#[test]
fn host_and_sdk_agree_across_success_error_and_reset() {
    let (mut s, mut g) = (PluginSession::new(), WasmGlue::<Paths>::new());
    s.accept_abi(WASM_ABI_VERSION).unwrap();
    let st = g.describe();
    assert!(s.accept_descriptor(st, g.result()).unwrap().context.book_delta);
    let st = g.create(b"{}");
    s.accept_create(st, g.result()).unwrap();
    let mut call = |op: u32, v: &serde_json::Value| {
        let b = bytes(v);
        s.begin(op, &b)?;
        let st = g.invoke(op, &b);
        s.accept_result(st, g.result()).map(|o| serde_json::from_str::<PriceLevels>(&o).unwrap())
    };
    let bid = |q: f64| serde_json::json!([[100.0, q]]);
    assert_eq!(call(OP_BOOK, &full()).unwrap().unit, "FULL");
    let o = call(OP_BOOK_UPDATE, &patch(10, 11, bid(6.0), none())).unwrap();
    assert_eq!((o.unit.as_str(), o.rows.len(), o.rows[2].bid), ("PATCH", 4, 6.0));
    assert_eq!(call(OP_BOOK_UPDATE, &patch(10, 12, bid(7.0), none())).unwrap_err().code, "invalid_input", "stale base");
    assert_eq!(call(OP_BOOK_UPDATE, &patch(11, 12, bid(7.0), none())).unwrap().rows[2].bid, 7.0);
    assert_eq!(call(OP_BOOK_UPDATE, &patch(12, 13, bid(13.0), none())).unwrap_err().code, "plugin_error");
    for base in [12, 13] {
        let e = call(OP_BOOK_UPDATE, &patch(base, 14, bid(8.0), none())).unwrap_err();
        assert_eq!(e.code, "invalid_input", "no patch after a plugin error");
    }
    assert_eq!(call(OP_BOOK, &full()).unwrap().unit, "FULL");
    assert_eq!(call(OP_BOOK_UPDATE, &patch(10, 11, bid(8.0), none())).unwrap().rows[2].bid, 8.0);
}

#[test]
fn delta_sent_as_full_book_is_refused() {
    let mut lookalike = patch(10, 11, serde_json::json!([[100.0, 7.0]]), serde_json::json!([[101.0, 8.0]]));
    let mut s = primed();
    let mut old = session(true);
    for v in [serde_json::json!(10), 0.into(), serde_json::Value::Null, "10".into()] {
        lookalike["base_seq"] = v.clone();
        let body = bytes(&lookalike);
        assert_eq!(s.begin(OP_BOOK, &body).unwrap_err().code, "invalid_input", "{v}");
        assert_eq!(serde_json::to_value(s.book_basis().unwrap()).unwrap(), full(), "{v}: basis unchanged");
        assert_eq!(old.begin(OP_BOOK, &body).unwrap_err().code, "invalid_input", "{v}: snapshot-only plugin");
    }
    // The same delta is fine as an update, and without base_seq as a book;
    // unrelated extension keys stay ignored.
    lookalike["base_seq"] = 10.into();
    s.begin(OP_BOOK_UPDATE, &bytes(&lookalike)).unwrap();
    s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
    assert_eq!(s.book_basis().unwrap().bids, [[100.0, 7.0], [99.0, 2.0]]);
    lookalike.as_object_mut().unwrap().remove("base_seq");
    lookalike["future"] = true.into();
    s.begin(OP_BOOK, &bytes(&lookalike)).unwrap();
    s.accept_result(STATUS_OK, &echo(100.0, 101.0)).unwrap();
    assert_eq!(s.book_basis().unwrap().bids, [[100.0, 7.0]]);
    old.begin(OP_BOOK, &bytes(&lookalike)).unwrap();
}

#[test]
fn undeclared_tick_size_never_becomes_a_delta_basis() {
    let mut ticked = full();
    ticked["tick_size"] = "0.1".into();
    let mut s = delta_session(false);
    assert_eq!(s.begin(OP_BOOK, &bytes(&ticked)).unwrap_err().code, "invalid_input");
    assert!(s.book_basis().is_none() && !s.is_poisoned());
    let mut s = primed();
    assert_eq!(s.begin(OP_BOOK, &bytes(&ticked)).unwrap_err().code, "invalid_input");
    assert_eq!(seq(&s), Some(10));
}
