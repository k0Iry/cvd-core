//! The `/history` overlay was rewritten to make one pass over the page instead
//! of editing the row vector once per mark. What it returns must not change by
//! a byte: the original is kept (`overlay_live_validity_reference`) and both
//! are run on many generated pages, marks, caches and coverages.

use super::*;
use crate::quality::{BarQuality, BarState, Contribution, Coverage, SourceQuality, SourceState};

/// Small deterministic generator: the same cases on every run and machine.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
}

/// A bar of bucket `time`. `variant` picks one of a few bases, so that equal
/// and different bases both occur between page, cache and evicted entries;
/// `aggregate` tells the copies of one basis apart.
fn bar(time: i64, variant: u64, aggregate: f64, rng: &mut Rng) -> Bar {
    let mut bar = tests::bar(time, variant as f64);
    bar.price_close = 100.0 + variant as f64;
    bar.aggregate_cvd_usdt = aggregate;
    bar.aggregate_price_close = aggregate + 1.0;
    if rng.chance(30) {
        let sources = (0..rng.below(3))
            .map(|i| SourceQuality {
                exchange: Exchange::Binance,
                market: if i == 0 { Market::Spot } else { Market::Usdm },
                bar_time: rng.chance(70).then(|| time - rng.below(2) as i64 * 60),
                contribution: Contribution::SameBucket,
                recovery: SourceState::Live,
                last_trade_ms: None,
            })
            .collect::<Vec<_>>();
        bar.quality = Some(BarQuality {
            observed_at_ms: 1,
            status_observed_at_ms: None,
            bar_state: BarState::Elapsed,
            coverage: Coverage::Unverified,
            expected_sources: 2,
            present_sources: sources.len(),
            sources,
        });
    }
    bar
}

struct Case {
    page: models::HistoryPayload,
    marks: BTreeMap<i64, (u64, bool)>,
    evicted: BTreeMap<i64, (u64, BarBasis)>,
    hist: VecDeque<Bar>,
    live: Option<Bar>,
    coverage: HashMap<i64, SourceCoverage>,
}

fn case(rng: &mut Rng, buckets: i64) -> Case {
    let time = |k: i64| 59 + k * 60;
    let pick = |rng: &mut Rng| time(rng.below(buckets as u64) as i64);
    // Page coverage: open on either side, a sub-range, or (rarely) empty.
    let (mut from, mut to) = (rng.chance(70).then(|| pick(rng)), rng.chance(70).then(|| pick(rng)));
    if let (Some(a), Some(b)) = (from, to) {
        if a > b && !rng.chance(5) {
            (from, to) = (Some(b), Some(a));
        }
    }
    let inside = |t: i64| from.is_none_or(|a| t >= a) && to.is_none_or(|b| t <= b);
    // Rows as the database returns them: one per bucket, ascending.
    let bars: Vec<Bar> = (0..buckets)
        .map(time)
        .filter(|&t| inside(t))
        .filter(|_| rng.chance(60))
        .collect::<Vec<_>>()
        .into_iter()
        .map(|t| bar(t, rng.below(3), 1000.0 + rng.below(5) as f64, rng))
        .collect();
    let mut invalid_times: Vec<i64> = (0..buckets).map(time).filter(|_| rng.chance(10)).collect();
    if rng.chance(50) {
        invalid_times.reverse(); // the overlay sorts them
    }
    let mut marks = BTreeMap::new();
    let mut evicted = BTreeMap::new();
    for t in (0..buckets).map(time) {
        if rng.chance(65) {
            marks.insert(t, (1 + rng.below(4), rng.chance(75)));
        }
        if rng.chance(40) {
            let basis = BarBasis::of(&bar(t, rng.below(3), 0.0, rng));
            evicted.insert(t, (1 + rng.below(4), basis));
        }
    }
    // The cache: not every bucket, sometimes a bucket twice (a late
    // correction appends), and not in time order.
    let mut hist: Vec<Bar> = Vec::new();
    for t in (0..buckets).map(time) {
        for _ in 0..[0, 1, 1, 1, 2, 3][rng.below(6) as usize] {
            hist.push(bar(t, rng.below(3), 2000.0 + rng.below(5) as f64, rng));
        }
    }
    for _ in 0..hist.len() / 4 {
        let (a, b) = (rng.below(hist.len() as u64) as usize, rng.below(hist.len() as u64) as usize);
        hist.swap(a, b);
    }
    let live = rng.chance(60).then(|| {
        let t = pick(rng);
        bar(t, rng.below(3), 3000.0, rng)
    });
    let mut coverage = HashMap::new();
    for t in (0..buckets).map(time) {
        if !rng.chance(50) {
            continue;
        }
        let mut sources = SourceCoverage::new();
        for market in [Market::Spot, Market::Usdm] {
            if rng.chance(70) {
                sources.insert((Exchange::Binance, market), t - rng.below(3) as i64 * 60);
            }
        }
        coverage.insert(t, sources);
    }
    let page = models::HistoryPayload {
        series: SPOT_SERIES,
        oldest_time: bars.first().map(|b| b.time),
        newest_time: bars.last().map(|b| b.time),
        bars,
        has_more_before: from.is_some(),
        has_more_after: false,
        realtime_enabled: true,
        invalid_times,
        coverage_from: from,
        coverage_to: to,
        epoch: 7,
        validity: Vec::new(),
    };
    Case { page, marks, evicted, hist: hist.into(), live, coverage }
}

fn copy(page: &models::HistoryPayload) -> models::HistoryPayload {
    models::HistoryPayload {
        series: page.series,
        bars: page.bars.clone(),
        has_more_before: page.has_more_before,
        has_more_after: page.has_more_after,
        oldest_time: page.oldest_time,
        newest_time: page.newest_time,
        realtime_enabled: page.realtime_enabled,
        invalid_times: page.invalid_times.clone(),
        coverage_from: page.coverage_from,
        coverage_to: page.coverage_to,
        epoch: page.epoch,
        validity: page.validity.clone(),
    }
}

#[test]
fn the_one_pass_overlay_returns_what_the_original_returns() {
    let mut rng = Rng(0x5eed);
    let (mut changed, mut withdrawn, mut replaced) = (0, 0, 0);
    for round in 0..20_000 {
        let buckets = [1, 2, 5, 12, 40][round % 5];
        let case = case(&mut rng, buckets);
        let (mut got, mut want) = (copy(&case.page), copy(&case.page));
        overlay_live_validity_with_coverage(
            &mut got,
            &case.marks,
            &case.evicted,
            &case.hist,
            case.live.as_ref(),
            &case.coverage,
        );
        overlay_live_validity_reference(
            &mut want,
            &case.marks,
            &case.evicted,
            &case.hist,
            case.live.as_ref(),
            &case.coverage,
        );
        let (got, want) = (serde_json::to_string(&got).unwrap(), serde_json::to_string(&want).unwrap());
        assert_eq!(got, want, "round {round}");
        // The cases must exercise the overlay, not pass by doing nothing.
        let before = serde_json::to_string(&case.page).unwrap();
        changed += usize::from(got != before);
        withdrawn += usize::from(want.matches("\"valid\":false").count() > 0);
        replaced += usize::from(want.contains("\"ac\":2") || want.contains("\"ac\":3"));
    }
    assert!(changed > 12_000 && withdrawn > 5_000 && replaced > 5_000, "{changed} {withdrawn} {replaced}");
}

/// The newest page of a long-running server: full, every bucket marked valid
/// and cached. Prints how long each version takes; run with `--ignored
/// --nocapture` (in release, for figures that mean something).
#[test]
#[ignore = "measurement, not a check"]
fn overlay_timing_on_a_full_page_with_every_bucket_marked() {
    let mut rng = Rng(1);
    let times: Vec<i64> = (0..HISTORY_CAPACITY as i64).map(|k| 59 + k * 60).collect();
    let bars: Vec<Bar> = times.iter().map(|&t| bar(t, 1, 1000.0, &mut rng)).collect();
    let hist: VecDeque<Bar> = times.iter().map(|&t| bar(t, 1, 2000.0, &mut rng)).collect();
    let marks: BTreeMap<i64, (u64, bool)> = times.iter().map(|&t| (t, (1, true))).collect();
    let page = models::HistoryPayload {
        series: SPOT_SERIES,
        oldest_time: times.first().copied(),
        newest_time: times.last().copied(),
        bars,
        has_more_before: true,
        has_more_after: false,
        realtime_enabled: true,
        invalid_times: Vec::new(),
        coverage_from: times.first().copied(),
        coverage_to: None,
        epoch: 7,
        validity: Vec::new(),
    };
    let (none, coverage) = (BTreeMap::new(), HashMap::new());
    let measure = |run: &dyn Fn(&mut models::HistoryPayload)| {
        let mut best = Duration::MAX;
        for _ in 0..7 {
            let mut page = copy(&page);
            let start = std::time::Instant::now();
            run(&mut page);
            best = best.min(start.elapsed());
        }
        best
    };
    let original = measure(&|page| overlay_live_validity_reference(page, &marks, &none, &hist, None, &coverage));
    let one_pass = measure(&|page| overlay_live_validity_with_coverage(page, &marks, &none, &hist, None, &coverage));
    println!("OVERLAY {} bars, {} marks: original {original:?}, one pass {one_pass:?}", times.len(), marks.len());
}
