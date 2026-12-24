//! Reproducible heap accounting of the /history overlay and of bars carrying
//! quality evidence: bytes requested from the allocator on the test's own
//! thread, never RSS.
//!
//! `measure` only uses APIs that also exist at 5bbedc0. To regenerate
//! `BASELINE`, copy this file into that revision, register the module in
//! main.rs and run
//! `cargo test -p cvd-server history_alloc -- --nocapture`; the printed table
//! is the constant (the assertions below then fail there, by design).
use super::tests::{bar, state};
use super::*;
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

#[derive(Clone, Copy, Default)]
struct Heap {
    allocs: u64,
    bytes: u64,
    live: i64,
    peak: i64,
}

thread_local! {
    static HEAP: Cell<Heap> = const { Cell::new(Heap { allocs: 0, bytes: 0, live: 0, peak: 0 }) };
}

struct Counting;

fn record(allocated: usize, freed: usize) {
    // `try_with`: allocations during thread teardown are simply not counted.
    let _ = HEAP.try_with(|cell| {
        let mut h = cell.get();
        if allocated > 0 {
            h.allocs += 1;
            h.bytes += allocated as u64;
        }
        h.live += allocated as i64 - freed as i64;
        h.peak = h.peak.max(h.live);
        cell.set(h);
    });
}

// SAFETY: every call is forwarded unchanged to `System`; accounting only
// touches a const-initialized thread-local `Cell` and never allocates.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        record(layout.size(), 0);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        record(0, layout.size());
        System.dealloc(ptr, layout)
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        record(new_size, layout.size());
        System.realloc(ptr, layout, new_size)
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

/// (allocations, bytes requested, peak live bytes) since `reset`.
type Cost = (u64, u64, i64);

fn reset() {
    HEAP.with(|h| h.set(Heap::default()));
}

fn cost() -> Cost {
    let h = HEAP.with(Cell::get);
    (h.allocs, h.bytes, h.peak)
}

/// Source key of either revision's `SourceCoverage`.
trait CoverageKey {
    fn of(exchange: Exchange, market: Market) -> Self;
}
impl CoverageKey for (String, String) {
    fn of(exchange: Exchange, market: Market) -> Self {
        (exchange.as_str().to_string(), market.as_str().to_string())
    }
}
impl CoverageKey for (Exchange, Market) {
    fn of(exchange: Exchange, market: Market) -> Self {
        (exchange, market)
    }
}

const SOURCES: [(Exchange, Market); 3] =
    [(Exchange::Binance, Market::Spot), (Exchange::Binance, Market::SpotUsdc), (Exchange::Coinbase, Market::Spot)];

fn time(i: usize) -> i64 {
    60 * (i as i64 + 1)
}

fn covered(time: i64) -> SourceCoverage {
    SOURCES.iter().map(|&(e, m)| (CoverageKey::of(e, m), time)).collect()
}

fn page(rows: std::ops::Range<usize>, from: Option<i64>, to: Option<i64>) -> models::HistoryPayload {
    let bars: Vec<Bar> = rows.map(|i| bar(time(i), i as f64)).collect();
    models::HistoryPayload {
        series: SPOT_SERIES,
        oldest_time: bars.first().map(|b| b.time),
        newest_time: bars.last().map(|b| b.time),
        bars,
        has_more_before: from.is_some(),
        has_more_after: false,
        realtime_enabled: true,
        invalid_times: Vec::new(),
        coverage_from: from,
        coverage_to: to,
        epoch: producer_epoch(),
        validity: Vec::new(),
    }
}

async fn overlay_cost(sh: &Shard, mut page: models::HistoryPayload) -> Cost {
    let coverage: HashMap<i64, SourceCoverage> = page.bars.iter().map(|b| (b.time, covered(b.time))).collect();
    let rows = page.bars.len();
    page.validity.reserve_exact(rows); // charge the served page itself equally
    reset();
    overlay_shard_validity(sh, Tf::M1, &mut page, &coverage).await;
    let cost = cost();
    assert_eq!(page.bars.len(), rows);
    cost
}

/// 1700 live closes on all three BTC spot sources: a full 1600-bar cache with
/// quality evidence, 100 evicted buckets and 1700 validity marks.
async fn measure() -> Vec<(&'static str, Cost)> {
    const N: usize = 1700;
    let first = N - HISTORY_CAPACITY;
    let live = state().await;
    for i in 0..N {
        for (exchange, market) in SOURCES {
            push_publish(&live, exchange, market, Symbol::Btc, Tf::M1, bar(time(i), i as f64)).await;
        }
    }
    let sh = pick_shard(&live, Exchange::Coinbase, Market::Spot, Symbol::Btc);
    let hist = sh.hist_1m.read().await.clone();
    assert_eq!(hist.len(), HISTORY_CAPACITY);
    assert!(hist.iter().all(|b| b.quality.as_ref().is_some_and(|q| q.present_sources == 3)));
    // A restarted process: DB-hydrated cache, no live marks and no evidence.
    let hydrated = state().await;
    let loaded = (first..N).map(|i| bar(time(i), i as f64)).collect();
    install_history(&hydrated, Exchange::Coinbase, Market::Spot, Symbol::Btc, Tf::M1, loaded).await;
    let hydrated = pick_shard(&hydrated, Exchange::Coinbase, Market::Spot, Symbol::Btc).clone();

    let mut out = Vec::new();
    reset();
    let copy = hist.clone();
    out.push(("cached history copy", cost()));
    drop(copy);
    reset();
    drop(hist[0].quality.clone());
    out.push(("quality evidence of one bar", cost()));
    let row = covered(60);
    reset();
    drop(row.clone());
    out.push(("source coverage of one row", cost()));
    let at = |i| Some(time(i));
    for (name, sh, page) in [
        ("empty page, after newest", sh, page(0..0, Some(time(N - 1) + 1), None)),
        ("empty page, unbounded", sh, page(0..0, None, None)),
        ("1 newest row", sh, page(N - 1..N, at(N - 1), None)),
        ("50 newest rows", sh, page(N - 50..N, at(N - 50), None)),
        ("50 middle rows", sh, page(800..850, at(800), at(849))),
        ("50 evicted rows", sh, page(0..50, None, at(49))),
        ("800 newest rows", sh, page(N - 800..N, at(N - 800), None)),
        ("1600 newest rows", sh, page(first..N, at(first), None)),
        ("50 newest rows, hydrated", &hydrated, page(N - 50..N, at(N - 50), None)),
    ] {
        out.push((name, overlay_cost(sh, page).await));
    }
    out
}

/// `measure` at 5bbedc0 (64-bit, rustc 1.96.0): full mark/history copies and
/// String source ids.
const BASELINE: [(&str, Cost); 12] = [
    ("cached history copy", (11201, 881600, 881600)),
    ("quality evidence of one bar", (7, 303, 303)),
    ("source coverage of one row", (7, 671, 671)),
    ("empty page, after newest", (11484, 964680, 964680)),
    ("empty page, unbounded", (11501, 1012984, 976376)),
    ("1 newest row", (11497, 965022, 964999)),
    ("50 newest rows", (12134, 981780, 979846)),
    ("50 middle rows", (12134, 981780, 979846)),
    ("50 evicted rows", (11496, 989832, 971736)),
    ("800 newest rows", (21884, 1238280, 1207096)),
    ("1600 newest rows", (32284, 1511880, 1449496)),
    ("50 newest rows, hydrated", (1, 396800, 396800)),
];

#[tokio::test]
async fn history_alloc_is_bounded_by_the_page() {
    let measured = measure().await;
    println!(
        "size_of Bar={} BarQuality={} SourceQuality={}",
        size_of::<Bar>(),
        size_of::<quality::BarQuality>(),
        size_of::<quality::SourceQuality>()
    );
    println!("(allocations, bytes requested, peak live bytes)");
    for ((name, new), (base_name, base)) in measured.iter().zip(&BASELINE) {
        println!("    (\"{name}\", {new:?}), // 5bbedc0: {base:?}");
        assert_eq!(name, base_name);
    }
    assert_eq!(measured.len(), BASELINE.len());
    for ((name, new), (_, base)) in measured.iter().zip(&BASELINE) {
        assert!(new.0 < base.0 || new.0 <= 1, "{name}: allocations {new:?} vs {base:?}");
        assert!(new.1 < base.1 && new.2 < base.2, "{name}: bytes {new:?} vs {base:?}");
        if name.starts_with("empty") {
            assert_eq!(*new, (0, 0, 0), "{name}: nothing to copy for an empty page");
        } else if name.starts_with("50 ") || name.starts_with("1 ") {
            assert!(new.1 * 10 < base.1, "{name}: small pages must not copy the cache: {new:?} vs {base:?}");
        }
    }
}
