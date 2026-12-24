//! Incremental order-book contract: descriptor opt-in and `BookDelta::apply`
//! admission. The glue session is covered by `book_delta_glue.rs`.
use cvd_indicator_sdk::book::*;
use cvd_indicator_sdk::*;

#[path = "book.rs"]
#[allow(dead_code)]
pub mod base;

/// `base::snapshot()` (seq 5) -> seq 9: delete, insert and replace.
pub fn delta() -> BookDelta {
    let s = base::snapshot();
    BookDelta {
        source: s.source,
        base: s.base,
        quote: s.quote,
        generation: s.generation,
        base_seq: s.seq,
        seq: 9,
        exchange_time_ms: 2,
        bids: vec![[100.0, 0.0], [99.5, 7.0]],
        asks: vec![[100.5, 1.0], [102.0, 5.0]],
        coverage: s.coverage,
        tick_size: None,
    }
}

/// Invalid mutations of `delta()` and their public error code.
pub type Mutation = (&'static str, fn(&mut BookDelta), &'static str);
pub const INVALID: &[Mutation] = &[
    ("source", |d| d.source.symbol = "ETH".into(), codes::INVALID_INPUT),
    ("base", |d| d.base = "ETH".into(), codes::INVALID_INPUT),
    ("quote", |d| d.quote = "USD".into(), codes::INVALID_INPUT),
    ("tick", |d| d.tick_size = Some("0.1".into()), codes::INVALID_INPUT),
    ("generation", |d| d.generation = 2, codes::STALE_GENERATION),
    ("older basis", |d| d.base_seq = 4, codes::SEQUENCE_GAP),
    ("newer basis", |d| d.base_seq = 6, codes::SEQUENCE_GAP),
    ("seq not after basis", |d| d.seq = 5, codes::INVALID_INPUT),
    ("missing delete", |d| d.bids = vec![[99.25, 0.0]], codes::INVALID_INPUT),
    ("missing delete past the end", |d| d.asks = vec![[103.0, 0.0]], codes::INVALID_INPUT),
    ("bids unordered", |d| d.bids.reverse(), codes::INVALID_INPUT),
    ("asks unordered", |d| d.asks.reverse(), codes::INVALID_INPUT),
    ("duplicate", |d| d.asks = vec![[102.0, 5.0], [102.0, 6.0]], codes::INVALID_INPUT),
    ("negative quantity", |d| d.bids = vec![[99.0, -1.0]], codes::INVALID_INPUT),
    ("NaN quantity", |d| d.bids = vec![[99.0, f64::NAN]], codes::INVALID_INPUT),
    ("NaN price", |d| d.bids = vec![[f64::NAN, 1.0]], codes::INVALID_INPUT),
    ("infinite price", |d| d.asks = vec![[f64::INFINITY, 1.0]], codes::INVALID_INPUT),
    ("zero price", |d| d.bids = vec![[0.0, 1.0]], codes::INVALID_INPUT),
    ("crossed result", |d| d.bids = vec![[101.5, 1.0]], codes::INVALID_INPUT),
    ("emptied side", |d| d.bids = vec![[100.0, 0.0], [99.0, 0.0]], codes::INVALID_INPUT),
    ("insert outside coverage", |d| d.bids = vec![[98.0, 1.0]], codes::INVALID_INPUT),
    ("kept level outside new coverage", |d| d.coverage.bid_floor = 99.25, codes::INVALID_INPUT),
    ("invalid coverage", |d| d.coverage.bid_floor = 0.0, codes::INVALID_INPUT),
    ("invalid time", |d| d.exchange_time_ms = 0, codes::INVALID_INPUT),
];

#[test]
fn descriptor_opt_in_is_book_only_and_omitted_when_false() {
    let mut d = base::book_desc();
    d.context.book_delta = true;
    d.validate().unwrap();
    let v = serde_json::to_value(&d).unwrap();
    assert_eq!(v["context"]["book_delta"], true);
    assert_eq!(serde_json::from_value::<Descriptor>(v).unwrap(), d);

    let old = serde_json::to_value(base::book_desc()).unwrap();
    assert!(old["context"].get("book_delta").is_none(), "old descriptors serialise unchanged");
    assert!(!serde_json::from_value::<Descriptor>(old).unwrap().context.book_delta);

    let mut bar = base::book_desc();
    bar.inputs = vec![InputField::Price];
    bar.outputs[0].kind = OutputKind::Line;
    bar.live = true;
    bar.validate().unwrap();
    bar.context.book_delta = true;
    assert_eq!(bar.validate().unwrap_err().code, codes::INCOMPATIBLE);
}

#[test]
fn apply_merges_absolute_patches() {
    let prev = base::snapshot();
    let next = delta().apply(&prev).unwrap();
    let mut want = base::snapshot();
    want.seq = 9;
    want.exchange_time_ms = 2;
    want.bids = vec![[99.5, 7.0], [99.0, 2.0]];
    want.asks = vec![[100.5, 1.0], [101.0, 3.0], [102.0, 5.0]];
    assert_eq!(next, want);
    assert_eq!(prev, base::snapshot());

    // Empty patches still advance revision, time and coverage.
    let mut d = delta();
    d.bids.clear();
    d.asks.clear();
    d.coverage.bid_floor = 98.0;
    let next = d.apply(&prev).unwrap();
    assert_eq!((&next.bids, &next.asks), (&prev.bids, &prev.asks));
    assert_eq!((next.seq, next.exchange_time_ms, next.coverage.bid_floor), (9, 2, 98.0));

    // A level leaving the coverage is deleted explicitly.
    let mut d = delta();
    d.bids = vec![[99.0, 0.0]];
    d.asks = vec![[102.0, 0.0]];
    d.coverage = BookCoverage { bid_floor: 99.5, ask_ceiling: 101.5 };
    let next = d.apply(&prev).unwrap();
    assert_eq!((next.bids, next.asks), (vec![[100.0, 1.0]], vec![[101.0, 3.0]]));

    // A declared tick size carries over; dropping it is not "unchanged".
    let mut ticked = prev;
    ticked.tick_size = Some("0.5".into());
    let mut d = delta();
    assert_eq!(d.apply(&ticked).unwrap_err().code, codes::INVALID_INPUT);
    d.tick_size = ticked.tick_size.clone();
    assert_eq!(d.apply(&ticked).unwrap().tick_size, ticked.tick_size);
}

#[test]
fn apply_rejects_invalid_deltas() {
    let prev = base::snapshot();
    for (what, mutate, want) in INVALID {
        let mut d = delta();
        mutate(&mut d);
        assert_eq!(d.apply(&prev).unwrap_err().code, *want, "{what}");
    }
}

#[test]
fn apply_is_bounded() {
    let mut prev = base::snapshot();
    prev.bids = (0..MAX_BOOK_LEVELS).map(|i| [10_000.0 - i as f64, 1.0]).collect();
    prev.asks = (0..MAX_BOOK_LEVELS).map(|i| [10_001.0 + i as f64, 1.0]).collect();
    prev.coverage = BookCoverage { bid_floor: 5_000.0, ask_ceiling: 15_001.0 };
    prev.check().unwrap();

    // Full replacement of both sides uses exactly the per-side maximum.
    let mut d = delta();
    d.coverage = prev.coverage;
    d.bids = prev.bids.iter().flat_map(|l| [[l[0], 0.0], [l[0] - 0.5, 2.0]]).collect();
    d.asks = prev.asks.iter().flat_map(|l| [[l[0], 0.0], [l[0] + 0.5, 2.0]]).collect();
    assert_eq!(d.bids.len(), 2 * MAX_BOOK_LEVELS);
    let next = d.apply(&prev).unwrap();
    assert_eq!((next.bids.len(), next.asks.len()), (MAX_BOOK_LEVELS, MAX_BOOK_LEVELS));
    assert!(next.bids.iter().chain(&next.asks).all(|l| l[1] == 2.0));

    let mut over = d.clone();
    over.bids.push([5_000.25, 0.0]);
    assert_eq!(over.apply(&prev).unwrap_err().message, "too many book delta levels");
    d.bids = vec![[5_000.5, 1.0]];
    d.asks.clear();
    assert_eq!(d.apply(&prev).unwrap_err().message, "too many book levels");
}
