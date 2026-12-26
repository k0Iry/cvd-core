//! `OP_BOOK_UPDATE` through the real wasm glue: basis tracking, reset on every
//! error, and unchanged behaviour without the opt-in.
use cvd_indicator_sdk::abi::*;
use cvd_indicator_sdk::book::*;
use cvd_indicator_sdk::wasm::WasmGlue;
use cvd_indicator_sdk::*;

#[path = "book_delta.rs"]
#[allow(dead_code)]
mod fixture;
use fixture::{base, delta, INVALID};

fn json<T: serde::Serialize>(v: &T) -> Vec<u8> {
    serde_json::to_vec(v).unwrap()
}

fn code<P: Indicator>(g: &WasmGlue<P>) -> String {
    serde_json::from_slice::<PluginError>(g.result()).unwrap().code
}

fn levels<P: Indicator>(g: &WasmGlue<P>) -> PriceLevels {
    serde_json::from_slice(g.result()).unwrap()
}

fn ladder(unit: String, bids: &[[f64; 2]], asks: &[[f64; 2]]) -> PriceLevels {
    let ask_rows = asks.iter().rev().map(|l| PriceLevelRow { price: l[0], bid: 0.0, ask: l[1] });
    let bid_rows = bids.iter().map(|l| PriceLevelRow { price: l[0], bid: l[1], ask: 0.0 });
    PriceLevels { unit, best_bid: bids[0][0], best_ask: asks[0][0], rows: ask_rows.chain(bid_rows).collect() }
}

/// Plugin error raised by `Inc::book_update` for this revision.
const SEQ_PLUGIN_ERROR: u64 = 666;
/// `Inc::book_update` returns an invalid result for this revision.
const SEQ_BAD_OUTPUT: u64 = 667;

/// Incremental indicator computing updates from its own cache plus the delta.
/// The unit label shows which entry point ran: `FULL`, then `UPD1`, `UPD2`...
#[derive(Default)]
struct Inc {
    updates: u32,
    bids: Vec<[f64; 2]>,
    asks: Vec<[f64; 2]>,
}

/// Patch a cached side, leaving it in ascending price order.
fn patch(side: &mut Vec<[f64; 2]>, patches: &[[f64; 2]]) {
    for p in patches {
        side.retain(|l| l[0] != p[0]);
        if p[1] > 0.0 {
            side.push(*p);
        }
    }
    side.sort_by(|a, b| a[0].total_cmp(&b[0]));
}

impl Indicator for Inc {
    type Domain = Book;
    fn descriptor() -> Descriptor {
        let mut d = base::book_desc();
        d.context.book_delta = true;
        d
    }
    fn new(_: &ParamValues) -> Result<Self, PluginError> {
        Ok(Self::default())
    }
    fn compute(&mut self, b: &BookSnapshot) -> Result<PriceLevels, PluginError> {
        *self = Inc { updates: 0, bids: b.bids.clone(), asks: b.asks.clone() };
        Ok(ladder("FULL".into(), &self.bids, &self.asks))
    }
    fn book_update(&mut self, b: &BookSnapshot, d: &BookDelta) -> Result<PriceLevels, PluginError> {
        self.updates += 1;
        patch(&mut self.bids, &d.bids);
        self.bids.reverse();
        patch(&mut self.asks, &d.asks);
        assert_eq!((&self.bids, &self.asks, d.seq), (&b.bids, &b.asks, b.seq), "book must be the NEW book");
        let mut out = ladder(format!("UPD{}", self.updates), &self.bids, &self.asks);
        match d.seq {
            SEQ_PLUGIN_ERROR => return Err(PluginError::compute("test failure")),
            SEQ_BAD_OUTPUT => out.best_bid += 0.25,
            _ => {}
        }
        Ok(out)
    }
}

#[test]
fn glue_tracks_basis_across_full_and_delta_calls() {
    let full = json(&base::snapshot());
    let mut g = WasmGlue::<Inc>::new();
    assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_INVALID_ARGUMENT, "before create");
    assert_eq!(g.describe(), STATUS_OK);
    assert_eq!(g.create(b"{}"), STATUS_OK);
    assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_ERROR, "before the first full book");
    assert_eq!(code(&g), codes::INVALID_INPUT);

    assert_eq!(g.invoke(OP_BOOK, &full), STATUS_OK);
    let mut book = base::snapshot();
    let mut second = delta();
    second.base_seq = 9;
    second.seq = 10;
    second.bids = vec![[100.0, 1.5]];
    second.asks = vec![[100.5, 0.0]];
    for (n, d) in [delta(), second.clone()].iter().enumerate() {
        book = d.apply(&book).unwrap();
        assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(d)), STATUS_OK, "update {n}");
        assert_eq!(levels(&g), ladder(format!("UPD{}", n + 1), &book.bids, &book.asks));
    }

    // Replaying an applied delta is a gap.
    assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&second)), STATUS_ERROR);
    assert_eq!(code(&g), codes::SEQUENCE_GAP);

    // A full book replaces the basis and resets plugin state, even mid-stream.
    for _ in 0..2 {
        assert_eq!(g.invoke(OP_BOOK, &full), STATUS_OK);
        assert_eq!(levels(&g).unit, "FULL");
        assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_OK);
        assert_eq!(levels(&g).unit, "UPD1");
    }

    g.destroy();
    assert_eq!(g.create(b"{}"), STATUS_OK);
    assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&second)), STATUS_ERROR, "basis does not survive destroy");
    assert_eq!(code(&g), codes::INVALID_INPUT);
}

#[test]
fn glue_requires_full_book_after_any_error() {
    let with = |mutate: fn(&mut BookDelta)| {
        let mut d = delta();
        mutate(&mut d);
        json(&d)
    };
    let full = json(&base::snapshot());
    let mut crossed = base::snapshot();
    crossed.asks[0][0] = 99.5;

    let mut cases: Vec<(&str, u32, Vec<u8>, &str)> =
        INVALID.iter().map(|(what, mutate, want)| (*what, OP_BOOK_UPDATE, with(*mutate), *want)).collect();
    cases.extend([
        ("plugin error", OP_BOOK_UPDATE, with(|d| d.seq = SEQ_PLUGIN_ERROR), codes::COMPUTE_FAILED),
        ("invalid output", OP_BOOK_UPDATE, with(|d| d.seq = SEQ_BAD_OUTPUT), codes::INVALID_OUTPUT),
        ("malformed delta", OP_BOOK_UPDATE, b"{not json".to_vec(), codes::INVALID_INPUT),
        ("empty delta body", OP_BOOK_UPDATE, vec![], codes::INVALID_INPUT),
        ("snapshot as delta", OP_BOOK_UPDATE, full.clone(), codes::INVALID_INPUT),
        ("rejected full book", OP_BOOK, json(&crossed), codes::INVALID_INPUT),
        ("malformed full book", OP_BOOK, b"{}".to_vec(), codes::INVALID_INPUT),
    ]);

    let mut g = WasmGlue::<Inc>::new();
    assert_eq!(g.create(b"{}"), STATUS_OK);
    for (what, op, body, want) in &cases {
        assert_eq!(g.invoke(OP_BOOK, &full), STATUS_OK, "{what}: full book");
        assert_eq!(g.invoke(*op, body), STATUS_ERROR, "{what}");
        assert_eq!(code(&g), *want, "{what}");
        // Valid against the old basis, which must be gone.
        assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_ERROR, "{what}: basis dropped");
        assert_eq!(code(&g), codes::INVALID_INPUT, "{what}");
        assert_eq!(g.invoke(OP_BOOK, &full), STATUS_OK, "{what}: recovery");
        assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_OK, "{what}: resumed");
        assert_eq!(levels(&g).unit, "UPD1", "{what}");
    }
}

/// Snapshot-only book plugin; `DELTA` declares the opt-in without
/// implementing `book_update`.
struct Plain<const DELTA: bool>;
impl<const DELTA: bool> Indicator for Plain<DELTA> {
    type Domain = Book;
    fn descriptor() -> Descriptor {
        let mut d = base::book_desc();
        d.context.book_delta = DELTA;
        d
    }
    fn new(_: &ParamValues) -> Result<Self, PluginError> {
        Ok(Plain)
    }
    fn compute(&mut self, b: &BookSnapshot) -> Result<PriceLevels, PluginError> {
        Ok(ladder("FULL".into(), &b.bids, &b.asks))
    }
}

#[test]
fn glue_without_opt_in_treats_update_as_unknown_op() {
    let mut g = WasmGlue::<Plain<false>>::new();
    assert_eq!(g.create(b"{}"), STATUS_OK);
    for _ in 0..2 {
        assert_eq!(g.invoke(OP_BOOK, &json(&base::snapshot())), STATUS_OK);
        assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_INVALID_ARGUMENT);
        assert!(g.result().is_empty());
    }
}

#[test]
fn glue_opt_in_without_implementation_reports_error_and_recovers() {
    let mut g = WasmGlue::<Plain<true>>::new();
    assert_eq!(g.create(b"{}"), STATUS_OK);
    for _ in 0..2 {
        assert_eq!(g.invoke(OP_BOOK, &json(&base::snapshot())), STATUS_OK);
        assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_ERROR);
        assert_eq!(code(&g), codes::COMPUTE_FAILED);
    }
}

/// A delta whose sides would both pass as a complete book, plus `base_seq`.
fn delta_shaped_as_full(base_seq: serde_json::Value) -> Vec<u8> {
    let mut d = delta();
    d.bids = vec![[100.0, 7.0]];
    d.asks = vec![[101.0, 8.0]];
    let mut v = serde_json::to_value(&d).unwrap();
    v["base_seq"] = base_seq;
    json(&v)
}

#[test]
fn full_book_op_refuses_any_base_seq() {
    let full = json(&base::snapshot());
    // The body is a valid book in every other respect.
    let lax: BookSnapshot = serde_json::from_slice(&delta_shaped_as_full(5.into())).unwrap();
    lax.check().unwrap();

    let mut inc = WasmGlue::<Inc>::new();
    let mut plain = WasmGlue::<Plain<false>>::new();
    assert_eq!((inc.create(b"{}"), plain.create(b"{}")), (STATUS_OK, STATUS_OK));
    for v in [serde_json::json!(5), 0.into(), serde_json::Value::Null, "5".into(), serde_json::json!({"a": [1]})] {
        let body = delta_shaped_as_full(v.clone());
        assert_eq!(decode_full_book(&body).unwrap_err().code, codes::INVALID_INPUT, "{v}");
        assert_eq!(plain.invoke(OP_BOOK, &body), STATUS_ERROR, "{v}: snapshot-only plugin");
        assert_eq!(code(&plain), codes::INVALID_INPUT, "{v}");

        assert_eq!(inc.invoke(OP_BOOK, &full), STATUS_OK);
        assert_eq!(inc.invoke(OP_BOOK, &body), STATUS_ERROR, "{v}");
        assert_eq!(code(&inc), codes::INVALID_INPUT, "{v}");
        assert_eq!(inc.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_ERROR, "{v}: basis dropped");
    }
    assert_eq!(plain.invoke(OP_BOOK, &full), STATUS_OK);
}

#[test]
fn full_book_decoding_is_otherwise_unchanged() {
    let mut s = base::snapshot();
    s.seq = u64::MAX;
    s.bids[0] = [100.1, 0.1 + 0.2];
    s.tick_size = Some("0.1".into());
    assert_eq!(decode_full_book(&json(&s)).unwrap(), s);
    let mut v = serde_json::to_value(&s).unwrap();
    assert!(v.get("base_seq").is_none(), "snapshots never serialise base_seq");
    // Unrelated extension keys stay ignored; a null tick is an absent one.
    v["future"] = serde_json::json!({"base_seq": 1});
    v["tick_size"] = serde_json::Value::Null;
    s.tick_size = None;
    assert_eq!(decode_full_book(&json(&v)).unwrap(), s);
    v.as_object_mut().unwrap().remove("seq");
    assert_eq!(decode_full_book(&json(&v)).unwrap_err().code, codes::INVALID_INPUT);
}

thread_local! {
    /// `Probe` entry-point calls on this test thread: (descriptor, compute/update).
    static CALLS: std::cell::Cell<(u32, u32)> = const { std::cell::Cell::new((0, 0)) };
}

/// Counts its calls; `TICK` declares `context.book: ["tick_size"]`.
struct Probe<const TICK: bool>;
impl<const TICK: bool> Probe<TICK> {
    fn ran(b: &BookSnapshot) -> Result<PriceLevels, PluginError> {
        CALLS.with(|c| c.set((c.get().0, c.get().1 + 1)));
        Ok(ladder("OK".into(), &b.bids, &b.asks))
    }
}
impl<const TICK: bool> Indicator for Probe<TICK> {
    type Domain = Book;
    fn descriptor() -> Descriptor {
        CALLS.with(|c| c.set((c.get().0 + 1, c.get().1)));
        let mut d = base::book_desc();
        d.context.book_delta = true;
        if TICK {
            d.context.book = vec![BookMetaField::TickSize];
        }
        d
    }
    fn new(_: &ParamValues) -> Result<Self, PluginError> {
        Ok(Probe)
    }
    fn compute(&mut self, b: &BookSnapshot) -> Result<PriceLevels, PluginError> {
        Self::ran(b)
    }
    fn book_update(&mut self, b: &BookSnapshot, _: &BookDelta) -> Result<PriceLevels, PluginError> {
        Self::ran(b)
    }
}

#[test]
fn glue_refuses_undeclared_tick_size_before_the_plugin() {
    let mut ticked = base::snapshot();
    ticked.tick_size = Some("0.1".into());
    let mut up = delta();
    up.tick_size = ticked.tick_size.clone();

    let mut g = WasmGlue::<Probe<false>>::new();
    assert_eq!(g.create(b"{}"), STATUS_OK);
    assert_eq!(g.invoke(OP_BOOK, &json(&ticked)), STATUS_ERROR);
    assert_eq!(code(&g), codes::INVALID_INPUT);
    assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&up)), STATUS_ERROR, "refused book is no basis");
    assert_eq!(CALLS.get().1, 0, "plugin never ran");
    assert_eq!(g.invoke(OP_BOOK, &json(&base::snapshot())), STATUS_OK);
    assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&up)), STATUS_ERROR, "tick introduced by an update");
    assert_eq!(CALLS.get().1, 1);

    let mut g = WasmGlue::<Probe<true>>::new();
    assert_eq!(g.create(b"{}"), STATUS_OK);
    assert_eq!(g.invoke(OP_BOOK, &json(&ticked)), STATUS_OK);
    assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&up)), STATUS_OK);
    assert_eq!(g.invoke(OP_BOOK, &json(&base::snapshot())), STATUS_OK, "declared but absent");
    assert_eq!(CALLS.get().1, 4);
}

#[test]
fn glue_reads_the_descriptor_only_at_create() {
    let mut g = WasmGlue::<Probe<false>>::new();
    assert_eq!(g.create(b"{}"), STATUS_OK);
    let described = CALLS.get().0;
    for _ in 0..3 {
        assert_eq!(g.invoke(OP_BOOK, &json(&base::snapshot())), STATUS_OK);
        assert_eq!(g.invoke(OP_BOOK_UPDATE, &json(&delta())), STATUS_OK);
    }
    assert_eq!(CALLS.get(), (described, 6));
}
