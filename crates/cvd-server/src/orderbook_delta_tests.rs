//! Revisioned snapshot+delta wire: exact reconstruction, sparse/idle deltas,
//! per-viewer chain selection and resync. SYNTHETIC data.
use super::*;

const UB: BookKey = BookKey::binance(Market::Usdm, Symbol::Btc);

fn lv(p: f64, q: &str) -> [String; 2] {
    [format!("{p:.2}"), q.to_string()]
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
/// Futures book deeper than the 1000-level publish window (tail can enter).
fn live_book(n: usize) -> BookSync {
    let mut b = BookSync::new("BTCUSDT");
    b.on_snapshot(RestSnapshot {
        last_update_id: 100,
        bids: (0..n).map(|i| lv(50_000.0 - i as f64 * 0.01, "1")).collect(),
        asks: (0..n).map(|i| lv(50_000.01 + i as f64 * 0.01, "2")).collect(),
    })
    .unwrap();
    assert_eq!(b.on_event(ev(99, 101, 98, vec![], vec![])), Ok(true));
    b
}
fn v(s: &str) -> serde_json::Value {
    serde_json::from_str(s).unwrap()
}
fn levels(v: &serde_json::Value) -> Vec<[f64; 2]> {
    v.as_array().unwrap().iter().map(|l| [l[0].as_f64().unwrap(), l[1].as_f64().unwrap()]).collect()
}
/// Client-side reconstruction (mirrors static/js/book-panel.js).
fn apply(old: &[[f64; 2]], ch: &[[f64; 2]], desc: bool) -> Vec<[f64; 2]> {
    let mut m: Vec<[f64; 2]> = old.to_vec();
    for &[p, q] in ch {
        m.retain(|l| l[0] != p);
        if q != 0.0 {
            m.push([p, q]);
        }
    }
    m.sort_by(|a, b| if desc { b[0].total_cmp(&a[0]) } else { a[0].total_cmp(&b[0]) });
    m
}
fn st(b: &BookSync, rev: u64, prev: Option<(u64, &PublishedLevels)>) -> (BookFrame, Option<PublishedLevels>) {
    stamp(UB, BookStatus::Live, 1, Some(b), None, &TickState::Loading, rev, prev)
}

/// Exact-binary price string (multiples of 1/8 survive the JSON f64 round trip).
fn dx_lv(p: f64, q: &str) -> [String; 2] {
    assert_eq!((p * 8.0).fract(), 0.0, "fixture price must be exactly representable");
    [format!("{p}"), q.to_string()]
}
/// Realistic futures book honoring the 1000-level REST snapshot contract:
/// a 1000/side snapshot on a 0.5 grid, then the bridging diff fills `extra`
/// half-grid levels per side inside coverage, so the maintained book is deeper
/// than the 1000-level publish window and a tail exists below/above it.
fn dx_deep_book(extra: usize) -> BookSync {
    assert!(extra < SNAPSHOT_LIMIT);
    let mut b = BookSync::new("BTCUSDT");
    b.on_snapshot(RestSnapshot {
        last_update_id: 100,
        bids: (0..SNAPSHOT_LIMIT).map(|i| dx_lv(50_000.0 - i as f64 * 0.5, "1")).collect(),
        asks: (0..SNAPSHOT_LIMIT).map(|i| dx_lv(50_000.5 + i as f64 * 0.5, "2")).collect(),
    })
    .unwrap();
    let fb = (0..extra).map(|i| dx_lv(49_999.75 - i as f64 * 0.5, "1")).collect();
    let fa = (0..extra).map(|i| dx_lv(50_000.75 + i as f64 * 0.5, "2")).collect();
    assert_eq!(b.on_event(ev(99, 101, 98, fb, fa)), Ok(true));
    assert_eq!((b.bids.len(), b.asks.len()), (SNAPSHOT_LIMIT + extra, SNAPSHOT_LIMIT + extra));
    b
}

#[test]
fn sparse_delta_reconstructs_exact_full_levels_including_tail_entry() {
    let mut b = dx_deep_book(500);
    let (f1, l1) = st(&b, 1, None);
    assert!(f1.delta.is_none(), "first live frame is a snapshot");
    let l1 = l1.unwrap();
    // Published bids: 50000 down to 49750.25 (1000 levels); 49750.0 is tail.
    assert_eq!((l1.0.len(), l1.0.last().copied()), (1000, Some([49_750.25, 1.0])));
    assert!(!l1.0.iter().any(|l| l[0] == 49_750.0), "tail level not yet published");
    // Remove the two best bids, add one bid inside coverage (net -1: the
    // tail level 49750.0 enters the top-N), change one ask, delete a level
    // beyond the publish window.
    b.on_event(ev(
        102,
        103,
        101,
        vec![dx_lv(50_000.0, "0"), dx_lv(49_999.75, "0"), dx_lv(49_999.875, "7")],
        vec![dx_lv(50_000.5, "3.5")],
    ))
    .unwrap();
    b.on_event(ev(104, 105, 103, vec![dx_lv(49_600.0, "0")], vec![])).unwrap();
    let (f2, l2) = st(&b, 2, Some((1, &l1)));
    let full = v(&f2.json);
    let d = v(&f2.delta.as_ref().expect("sparse change => delta").json);
    assert_eq!(f2.delta.as_ref().unwrap().base_rev, 1);
    assert_eq!((d["type"].as_str(), d["rev"].as_u64(), d["base_rev"].as_u64()), (Some("book_delta"), Some(2), Some(1)));
    assert!(levels(&d["bids"]).len() + levels(&d["asks"]).len() <= 8, "sparse: only changed levels");
    assert!(levels(&d["bids"]).contains(&[49_750.0, 1.0]), "tail entry carried in delta");
    assert!(!levels(&d["bids"]).iter().any(|l| l[0] == 49_600.0), "beyond-window delete not sent");
    // Exact same full depth as the snapshot of the same publish.
    let fb = levels(&full["bids"]);
    assert_eq!((fb.len(), fb.last().copied()), (1000, Some([49_750.0, 1.0])));
    assert_eq!(apply(&l1.0, &levels(&d["bids"]), true), fb);
    assert_eq!(apply(&l1.1, &levels(&d["asks"]), false), levels(&full["asks"]));
    assert_eq!(d["levels"], serde_json::json!([1000, 1000]));
    assert_eq!(l2.unwrap(), (levels(&full["bids"]), levels(&full["asks"])));
    // Every non-level field equals the full frame's.
    let (mut a, mut c) = (full.as_object().unwrap().clone(), d.as_object().unwrap().clone());
    for k in ["type", "bids", "asks"] {
        a.remove(k);
        c.remove(k);
    }
    for k in ["base_rev", "levels"] {
        assert!(c.remove(k).is_some() && !a.contains_key(k), "{k} is delta-only");
    }
    assert_eq!(a, c);
}

#[test]
fn idle_publish_is_an_empty_delta_and_large_change_falls_back_to_full() {
    let mut b = dx_deep_book(200);
    let (_, l1) = st(&b, 1, None);
    let (f2, l2) = st(&b, 2, Some((1, l1.as_ref().unwrap())));
    let d = v(&f2.delta.unwrap().json);
    assert_eq!((d["bids"].as_array().unwrap().len(), d["asks"].as_array().unwrap().len()), (0, 0));
    // Mass change beyond the cap (1000 published bids + 10 asks): full frame only.
    let (pb, pa) = b.top(PUBLISH_LEVELS);
    assert!(pb.len() + 10 > delta_change_cap(PUBLISH_LEVELS));
    b.on_event(ev(102, 103, 101, pb.iter().map(|l| dx_lv(l[0], "9")).collect(), vec![])).unwrap();
    b.on_event(ev(104, 105, 103, vec![], pa[..10].iter().map(|l| dx_lv(l[0], "9")).collect())).unwrap();
    let (f3, l3) = st(&b, 3, Some((2, l2.as_ref().unwrap())));
    assert!(f3.delta.is_none());
    let l3 = l3.unwrap();
    assert!(l3.0.iter().all(|l| l[1] == 9.0) && l3.1[..10].iter().all(|l| l[1] == 9.0) && l3.1[10][1] == 2.0);
}

#[test]
fn every_snapshot_carries_its_rev_and_non_live_frames_never_delta() {
    let b = live_book(200);
    let (f, l) = st(&b, 7, None);
    let full = v(&f.json);
    assert_eq!((full["type"].as_str(), full["rev"].as_u64(), f.rev), (Some("book"), Some(7), 7));
    // The rev is the only thing a publish number changes in a snapshot.
    let mut unstamped = v(&frame(UB, BookStatus::Live, 1, Some(&b), None).json);
    assert_eq!(unstamped["rev"], 0, "the initial hub frame is revisioned too");
    unstamped["rev"] = 7.into();
    assert_eq!(full, unstamped);
    // A viewer without a base gets the snapshot even when a delta exists.
    let (g, _) = st(&b, 8, Some((7, l.as_ref().unwrap())));
    assert!(g.delta.is_some());
    let mut sent = None;
    assert_eq!(wire_text(&g, &mut sent), g.json);
    assert_eq!((v(&g.json)["rev"].as_u64(), sent), (Some(8), Some(8)));
    // Non-live frames carry a rev and reason but no levels and no delta.
    let (s, l) = stamp(UB, BookStatus::Stale, 1, None, Some("stale_feed"), &TickState::Loading, 9, None);
    assert!(s.delta.is_none() && l.is_none());
    let w = v(&wire_text(&s, &mut sent));
    assert_eq!((w["type"].as_str(), w["rev"].as_u64(), sent), (Some("book"), Some(9), Some(9)));
    assert_eq!((w["status"].as_str(), w["reason"].as_str()), (Some("stale"), Some("stale_feed")));
    assert!(levels(&w["bids"]).is_empty() && levels(&w["asks"]).is_empty());
}

#[test]
fn per_viewer_chain_gap_and_resync_select_full_or_delta() {
    let mut b = live_book(300);
    let (f1, l1) = st(&b, 1, None);
    b.on_event(ev(102, 103, 101, vec![lv(49_999.0, "4")], vec![])).unwrap();
    let (f2, l2) = st(&b, 2, Some((1, l1.as_ref().unwrap())));
    b.on_event(ev(104, 105, 103, vec![lv(49_999.0, "5")], vec![])).unwrap();
    let (f3, _) = st(&b, 3, Some((2, l2.as_ref().unwrap())));
    // In-order viewer: snapshot, then deltas.
    let mut sent = None;
    assert_eq!(wire_text(&f1, &mut sent), f1.json);
    assert_eq!(wire_text(&f2, &mut sent), f2.delta.as_ref().unwrap().json);
    assert_eq!(sent, Some(2));
    // Slow viewer whose watch coalesced f2 away: f3's delta does not chain.
    let mut slow = Some(1);
    assert_eq!(wire_text(&f3, &mut slow), f3.json);
    // Resync request: next frame is full regardless of chain.
    let mut r = None;
    assert_eq!(wire_text(&f3, &mut r), f3.json);
    assert!(is_resync(r#"{"type":"resync"}"#));
    assert!(!is_resync(r#"{"type":"book"}"#) && !is_resync("resync") && !is_resync(&" ".repeat(100)));
}
