//! In-place transactional apply (no full-book clone per event): a rejected
//! event must leave levels, sequence guard, event time and receipt instant
//! exactly as before, and accepted events must match a clone-based reference.
//! Events are SYNTHETIC.
use super::*;

fn lv(p: &str, q: &str) -> [String; 2] {
    [p.to_string(), q.to_string()]
}
fn ev(first: u64, last: u64, prev: u64, bids: Vec<[String; 2]>, asks: Vec<[String; 2]>) -> DiffEvent {
    DiffEvent {
        event: "depthUpdate".into(),
        event_time: 1_700_000_000_000 + last as i64,
        symbol: "BTCUSDT".into(),
        first,
        last,
        prev: Some(prev),
        bids,
        asks,
    }
}
/// Futures book live at u=105: bids 100.00..99.41, asks 100.01..100.60 (60 each).
fn live() -> BookSync {
    let mut b = BookSync::new("BTCUSDT");
    let snap = RestSnapshot {
        last_update_id: 100,
        bids: (0..60).map(|i| lv(&format!("{:.2}", 100.0 - i as f64 * 0.01), "1")).collect(),
        asks: (0..60).map(|i| lv(&format!("{:.2}", 100.01 + i as f64 * 0.01), "2")).collect(),
    };
    b.on_snapshot(snap).unwrap();
    b.on_event(ev(95, 105, 90, vec![], vec![])).unwrap();
    assert!(b.is_live());
    b
}
type Snap = (BTreeMap<i64, f64>, BTreeMap<i64, f64>, Option<u64>, i64, Option<Instant>);
fn snap(b: &BookSync) -> Snap {
    (b.bids.clone(), b.asks.clone(), b.last_update_id(), b.last_event_ms, b.last_applied_rx)
}

#[test]
fn crossed_event_rolls_back_every_partial_mutation() {
    let mut b = live();
    let before = snap(&b);
    // Insert, replace, delete, duplicate price twice, then cross the book.
    let bad = ev(
        106,
        110,
        105,
        vec![
            lv("99.995", "3"),
            lv("99.99", "7"),
            lv("99.98", "0"),
            lv("99.97", "4"),
            lv("99.97", "0"),
            lv("100.30", "1"),
        ],
        vec![lv("100.02", "0"), lv("100.05", "9")],
    );
    assert_eq!(b.on_event(bad), Err(SyncError::Crossed));
    assert_eq!(snap(&b), before, "levels, seq, time and receipt untouched");
    // Atomic sequence guard preserved: the next event must still chain from 105.
    assert_eq!(b.on_event(ev(111, 112, 110, vec![], vec![])), Err(SyncError::SequenceGap));
    assert_eq!(b.on_event(ev(106, 110, 105, vec![lv("99.99", "5")], vec![])), Ok(true));
    assert_eq!(b.last_update_id(), Some(110));
    assert_eq!(b.bids.get(&parse_price("99.99").unwrap()), Some(&5.0));
}

#[test]
fn malformed_level_late_in_event_mutates_nothing() {
    let mut b = live();
    let before = snap(&b);
    let bad = ev(106, 110, 105, vec![lv("99.99", "0"), lv("99.995", "1")], vec![lv("100.02", "0"), lv("x", "1")]);
    assert_eq!(b.on_event(bad), Err(SyncError::BadLevel));
    assert_eq!(snap(&b), before);
    let neg = ev(106, 110, 105, vec![lv("99.99", "0"), lv("99.98", "-1")], vec![]);
    assert_eq!(b.on_event(neg), Err(SyncError::BadLevel));
    assert_eq!(snap(&b), before);
}

#[test]
fn exhausting_a_side_rolls_back() {
    let mut b = live();
    let before = snap(&b);
    let all: Vec<_> = b.bids.keys().map(|p| lv(&format!("{:.2}", price_f64(*p)), "0")).collect();
    assert_eq!(b.on_event(ev(106, 110, 105, all, vec![])), Err(SyncError::CoverageExhausted));
    assert_eq!(snap(&b), before);
}

#[test]
fn level_overflow_rolls_back() {
    let mut b = live();
    let before = snap(&b);
    // Ask coverage is 100.01..100.60: fill with 1e-8 steps until over the cap.
    let n = MAX_LEVELS_PER_SIDE;
    let asks: Vec<_> = (0..n).map(|i| lv(&format!("100.0{:06}", 100_000 + i), "1")).collect();
    assert_eq!(b.on_event(ev(106, 110, 105, vec![], asks)), Err(SyncError::LevelOverflow));
    assert_eq!(snap(&b), before);
}

/// Accepted events match the previous clone-and-replace semantics exactly,
/// including coverage clipping and deletes of absent levels.
#[test]
fn in_place_matches_clone_reference() {
    let mut b = live();
    let (mut rb, mut ra) = (b.bids.clone(), b.asks.clone());
    let (floor, ceil) = (b.bid_floor, b.ask_ceiling);
    let mut last = 105u64;
    for k in 0..200u64 {
        let px = |base: f64, i: u64| format!("{:.2}", base + ((k * 7 + i * 13) % 50) as f64 * 0.01);
        let q = |i: u64| if (k + i).is_multiple_of(4) { "0".to_string() } else { format!("{}", (k + i) % 9 + 1) };
        let bids = (0..5).map(|i| [px(99.30, i), q(i)]).collect::<Vec<_>>();
        let asks = (0..5).map(|i| [px(100.20, i), q(i + 1)]).collect::<Vec<_>>();
        let e = ev(last + 1, last + 3, last, bids.clone(), asks.clone());
        let (mut nb, mut na) = (rb.clone(), ra.clone());
        apply_side(&mut nb, &bids, floor, i64::MAX).unwrap();
        apply_side(&mut na, &asks, 0, ceil).unwrap();
        let want = BookSync::check(&nb, &na);
        let got = b.on_event(e);
        match want {
            Ok(()) => {
                assert_eq!(got, Ok(true));
                rb = nb;
                ra = na;
                last += 3;
            }
            Err(w) => assert_eq!(got, Err(w)),
        }
        assert_eq!((&b.bids, &b.asks), (&rb, &ra), "step {k}");
        assert_eq!(b.last_update_id(), Some(last));
    }
}

/// Coinbase / DRB share the same transactional apply.
#[test]
fn drb_rejected_change_keeps_book_and_chain() {
    let mut b = BookSync::with_venue("BTC_USDC-PERPETUAL", Venue::Drb);
    let n = |x: f64| serde_json::Number::from_f64(x).unwrap();
    let lvl = |a: &str, p: f64, q: f64| (a.to_string(), n(p), n(q));
    let snap_msg = DrbBook {
        kind: "snapshot".into(),
        instrument_name: "BTC_USDC-PERPETUAL".into(),
        timestamp: 10,
        change_id: 5,
        prev_change_id: None,
        bids: (0..60).map(|i| lvl("new", 100.0 - i as f64, 1.0)).collect(),
        asks: (0..60).map(|i| lvl("new", 101.0 + i as f64, 1.0)).collect(),
    };
    b.on_drb(snap_msg, Instant::now()).unwrap();
    let before = snap(&b);
    let bad = DrbBook {
        kind: "change".into(),
        instrument_name: "BTC_USDC-PERPETUAL".into(),
        timestamp: 11,
        change_id: 6,
        prev_change_id: Some(5),
        bids: vec![lvl("delete", 100.0, 0.0), lvl("new", 102.0, 1.0)],
        asks: vec![],
    };
    assert_eq!(b.on_drb(bad, Instant::now()), Err(SyncError::Crossed));
    assert_eq!(snap(&b), before);
}
