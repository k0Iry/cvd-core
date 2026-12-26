//! /history validity overlay against the bounded live history (fable a75abf4
//! bug 1) and closed-bar cross-source aggregates (bug 6). Production path:
//! `push_publish` / `broadcast_live_payload` -> `overlay_shard_validity`, with
//! the DB page synthesized (no SQL).
use super::tests::{bar, state};
use super::*;

const EX: Exchange = Exchange::Binance;
const MK: Market = Market::Spot;
const SY: Symbol = Symbol::Btc;

/// Bar has no PartialEq; compare the served wire form.
fn j(bars: &[Bar]) -> serde_json::Value {
    serde_json::to_value(bars).unwrap()
}

fn t(i: usize) -> i64 {
    60 * (i as i64 + 1)
}

/// DB page as load_history_page returns it: rows plus their recomputed aggregates.
fn db_page(bars: Vec<Bar>, coverage_from: Option<i64>, coverage_to: Option<i64>) -> models::HistoryPayload {
    models::HistoryPayload {
        series: SPOT_SERIES,
        oldest_time: bars.first().map(|b| b.time),
        newest_time: bars.last().map(|b| b.time),
        bars,
        has_more_before: coverage_from.is_some(),
        has_more_after: false,
        realtime_enabled: true,
        invalid_times: Vec::new(),
        coverage_from,
        coverage_to,
        epoch: producer_epoch(),
        validity: Vec::new(),
    }
}

/// Same basis as the published bar, with a DB-recomputed aggregate.
fn db_row(time: i64, cvd: f64, agg_cvd: f64) -> Bar {
    let mut b = bar(time, cvd);
    b.aggregate_cvd_usdt = agg_cvd;
    b.aggregate_delta_usdt = agg_cvd / 10.0;
    b
}

/// Page coverage that includes every source each canonical bar observed
/// (committed time == observed time), i.e. a fully covering DB recompute.
fn overlay_cov_full(bars: &[Bar]) -> HashMap<i64, SourceCoverage> {
    bars.iter()
        .map(|b| {
            let cov: SourceCoverage = b
                .quality
                .as_ref()
                .map(|q| q.sources.iter().filter_map(|s| s.bar_time.map(|t| ((s.exchange, s.market), t))).collect())
                .unwrap_or_default();
            (b.time, cov)
        })
        .collect()
}

async fn publish_n(state: &AppState, n: usize) {
    for i in 0..n {
        push_publish(state, EX, MK, SY, Tf::M1, bar(t(i), i as f64)).await;
    }
}

fn mark_rev(sh: &Shard, time: i64) -> (u64, bool) {
    sh.validity_marks.lock().unwrap()[&Tf::M1][&time]
}

/// Reviewer repro: 1700 live closes, request the oldest 100 -> previously 0
/// bars / 100 invalid_times. Evicted-but-valid DB rows must be served.
#[tokio::test]
async fn evicted_valid_marks_keep_matching_db_rows() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    publish_n(&state, 1700).await;
    assert_eq!(sh.hist_1m.read().await.len(), HISTORY_CAPACITY);
    assert_eq!(sh.validity_marks.lock().unwrap()[&Tf::M1].len(), 1700);
    let rows: Vec<Bar> = (0..100).map(|i| db_row(t(i), i as f64, 1000.0 + i as f64)).collect();
    let mut page = db_page(rows.clone(), None, Some(t(99)));
    overlay_shard_validity(sh, Tf::M1, &mut page, &HashMap::new()).await;
    assert!(page.invalid_times.is_empty(), "{:?}", &page.invalid_times[..page.invalid_times.len().min(5)]);
    assert_eq!(page.bars.len(), 100);
    assert_eq!(j(&page.bars), j(&rows), "DB rows (and their aggregates) kept verbatim");
    assert_eq!(page.validity.len(), 100);
    for (m, i) in page.validity.iter().zip(0..) {
        assert_eq!((m.time, m.rev, m.valid), (t(i), mark_rev(sh, t(i)).0, true));
    }
    assert_eq!((page.oldest_time, page.newest_time), (Some(t(0)), Some(t(99))));
}

/// Stale revisions are not resurrected: an evicted bucket whose DB row carries
/// a different basis than the version published at the mark's rev is withdrawn.
#[tokio::test]
async fn evicted_valid_mark_withdraws_stale_db_revision() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    publish_n(&state, 1700).await;
    let mut rows: Vec<Bar> = (0..100).map(|i| db_row(t(i), i as f64, 0.0)).collect();
    rows[3].cvd_usdt = -42.0; // DB lags: older input version
    rows[7].trades = 99;
    let mut page = db_page(rows, None, Some(t(99)));
    overlay_shard_validity(sh, Tf::M1, &mut page, &HashMap::new()).await;
    assert_eq!(page.invalid_times, vec![t(3), t(7)]);
    assert_eq!(page.bars.len(), 98);
    assert!(!page.validity.iter().any(|m| m.time == t(3) || m.time == t(7)), "no valid mark without proof");
}

/// A bucket re-published after its eviction record was taken binds to the new
/// rev only; the old evicted basis cannot certify it.
#[tokio::test]
async fn evicted_basis_is_bound_to_mark_revision() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    publish_n(&state, 1700).await;
    // re-publish oldest bucket with a new basis (late correction); it re-enters hist
    push_publish(&state, EX, MK, SY, Tf::M1, bar(t(0), 555.0)).await;
    let mut page = db_page(vec![db_row(t(0), 0.0, 1.0), db_row(t(1), 1.0, 1.0)], None, Some(t(1)));
    overlay_shard_validity(sh, Tf::M1, &mut page, &HashMap::new()).await;
    // t0: canonical hist bar (new basis) replaces the stale DB row entirely
    assert_eq!(page.bars[0].cvd_usdt, 555.0);
    assert_ne!(page.bars[0].aggregate_cvd_usdt, 1.0, "no mixing of DB aggregate with revised inputs");
    assert_eq!(page.validity[0].rev, mark_rev(sh, t(0)).0);
    assert!(page.invalid_times.is_empty());
}

/// Explicit invalid (tombstone) marks are never resurrected by eviction.
#[tokio::test]
async fn tombstone_survives_eviction() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    push_publish(&state, EX, MK, SY, Tf::M1, bar(t(0), 0.0)).await;
    let mut bad = bar(t(1), 1.0);
    bad.price_close = f64::NAN;
    push_publish(&state, EX, MK, SY, Tf::M1, bar(t(1), 1.0)).await;
    push_publish(&state, EX, MK, SY, Tf::M1, bad).await;
    for i in 2..1700 {
        push_publish(&state, EX, MK, SY, Tf::M1, bar(t(i), i as f64)).await;
    }
    assert_eq!(mark_rev(sh, t(1)).1, false);
    assert!(!sh.evicted_basis.lock().unwrap()[&Tf::M1].contains_key(&t(1)));
    // DB still holds the older valid row for the tombstoned bucket
    let mut page = db_page((0..100).map(|i| db_row(t(i), i as f64, 0.0)).collect(), None, Some(t(99)));
    overlay_shard_validity(sh, Tf::M1, &mut page, &HashMap::new()).await;
    assert_eq!(page.invalid_times, vec![t(1)]);
    assert_eq!(page.bars.len(), 99);
    let m = page.validity.iter().find(|m| m.time == t(1)).unwrap();
    assert_eq!((m.rev, m.valid), (mark_rev(sh, t(1)).0, false));
}

/// Bug 6: closed bars use the authoritative DB recomputed aggregates when the
/// basis matches; a conflicting (revised) basis keeps the canonical bar whole.
/// The open live bar keeps its live aggregates.
#[tokio::test]
async fn closed_bar_uses_db_aggregates_only_when_basis_matches() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    publish_n(&state, 3).await;
    broadcast_live_payload(&state, EX, MK, SY, Tf::M1, bar(t(3), 3.0)).await;
    let mem: Vec<Bar> = sh.hist_1m.read().await.iter().cloned().collect();
    let live = sh.live_bar_1m.read().await.clone().unwrap();
    let mut conflicting = db_row(t(1), 1.0, 7777.0);
    conflicting.buy_volume_base = 3.0; // different input revision
    let rows = vec![db_row(t(0), 0.0, 9999.0), conflicting, db_row(t(2), 2.0, 8888.0), db_row(t(3), 3.0, 6666.0)];
    let mut page = db_page(rows, None, None);
    overlay_shard_validity(sh, Tf::M1, &mut page, &overlay_cov_full(&mem)).await;
    assert_eq!(page.bars.len(), 4);
    assert_eq!(page.bars[0].aggregate_cvd_usdt, 9999.0);
    assert_eq!(page.bars[0].aggregate_delta_usdt, 999.9);
    assert_eq!(
        serde_json::to_value(&page.bars[0].quality).unwrap(),
        serde_json::to_value(&mem[0].quality).unwrap(),
        "canonical non-aggregate fields kept"
    );
    assert_eq!(j(&page.bars[1..2]), j(&mem[1..2]), "revised basis: canonical bar, no mixing");
    assert_eq!(page.bars[2].aggregate_cvd_usdt, 8888.0);
    assert_eq!(j(&page.bars[3..4]), j(std::slice::from_ref(&live)), "open bar keeps live aggregates");
    assert_eq!(page.validity.len(), 4);
}

/// After restart there are no marks: DB rows (with recomputed aggregates)
/// pass through untouched, so pre- and post-restart pages agree with the
/// overlaid pre-restart page above when basis matches.
#[tokio::test]
async fn restart_without_marks_serves_db_page_verbatim() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    let rows = vec![db_row(t(0), 0.0, 9999.0), db_row(t(1), 1.0, 1.0)];
    let mut page = db_page(rows.clone(), None, None);
    overlay_shard_validity(sh, Tf::M1, &mut page, &HashMap::new()).await;
    assert_eq!(j(&page.bars), j(&rows));
    assert!(page.validity.is_empty() && page.invalid_times.is_empty());
}

/// Eviction bookkeeping stays bounded like the marks.
#[tokio::test]
async fn evicted_basis_is_bounded() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    publish_n(&state, VALIDITY_MARKS_CAP + HISTORY_CAPACITY + 5).await;
    let ev = sh.evicted_basis.lock().unwrap()[&Tf::M1].clone();
    assert_eq!(ev.len(), VALIDITY_MARKS_CAP);
    assert_eq!(sh.validity_marks.lock().unwrap()[&Tf::M1].len(), VALIDITY_MARKS_CAP);
}

/// DB aggregates replace a closed bar's own only when the page coverage reaches
/// every source it observed. A row missing from the coverage proves nothing; a
/// bar without observations (rehydrated) is covered by any recompute.
#[tokio::test]
async fn closed_bar_takes_db_aggregates_only_with_row_coverage() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    publish_n(&state, 1).await;
    let observed = quality::BarQuality::observe(SY, MarketCategory::Spot, t(0), vec![(EX, MK, Some(t(0)))], 200_000);
    let row_coverage = |time: i64| HashMap::from([(t(0), SourceCoverage::from([((EX, MK), time)]))]);
    for (label, quality, coverage, takes_db) in [
        ("no observations, no coverage", None, HashMap::new(), true),
        ("observed, row not covered", Some(observed.clone()), HashMap::new(), false),
        ("observed, source committed only earlier", Some(observed.clone()), row_coverage(t(0) - 60), false),
        ("observed, source committed", Some(observed), row_coverage(t(0)), true),
    ] {
        sh.hist_1m.write().await[0].quality = quality;
        let own = sh.hist_1m.read().await[0].aggregate_cvd_usdt;
        assert_ne!(own, 4321.0);
        let mut page = db_page(vec![db_row(t(0), 0.0, 4321.0)], None, None);
        overlay_shard_validity(sh, Tf::M1, &mut page, &coverage).await;
        assert_eq!(page.bars.len(), 1, "{label}");
        assert_eq!(page.bars[0].aggregate_cvd_usdt, if takes_db { 4321.0 } else { own }, "{label}");
        assert_eq!(page.validity.len(), 1, "{label}");
    }
}

/// Verbatim pre-bounding snapshot (5bbedc0): full copies of every mark, the
/// whole cached history and the open bar. Parity oracle for the bounded one.
async fn overlay_shard_validity_full_snapshot(
    sh: &Shard,
    tf: Tf,
    payload: &mut models::HistoryPayload,
    coverage: &HashMap<i64, SourceCoverage>,
) {
    let (marks, evicted, hist, live) = {
        let _published = sh.published_for(tf).lock().await;
        let marks = sh.validity_marks.lock().unwrap().get(&tf).cloned().unwrap_or_default();
        let (lo, hi) = (payload.coverage_from.unwrap_or(i64::MIN), payload.coverage_to.unwrap_or(i64::MAX));
        let evicted: BTreeMap<i64, (u64, BarBasis)> = match sh.evicted_basis.lock().unwrap().get(&tf) {
            Some(all) if lo <= hi => all.range(lo..=hi).map(|(&t, &v)| (t, v)).collect(),
            _ => BTreeMap::new(),
        };
        let live = sh.live_bar_for_tf(tf).read().await.clone();
        (marks, evicted, sh.for_tf(tf).0.read().await.clone(), live)
    };
    overlay_live_validity_with_coverage(payload, &marks, &evicted, &hist, live.as_ref(), coverage);
}

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
    fn one_in(&mut self, n: usize) -> bool {
        self.below(n) == 0
    }
}

/// The bounded snapshot serves byte-identical pages to the full copy across
/// evictions, tombstones, late corrections (out-of-order and duplicate cache
/// entries), an open bar, lagging DB rows, and empty / one-sided / unbounded /
/// inverted coverage.
#[tokio::test]
async fn bounded_snapshot_matches_full_snapshot_on_random_pages() {
    const CLOSED: usize = 1700;
    let (mut withdrawn, mut certified, mut replaced, mut empty_unbounded, mut inverted) = (0, 0, 0, 0, 0);
    for seed in 1..=4u64 {
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let state = state().await;
        let sh = pick_shard(&state, EX, MK, SY);
        for i in 0..CLOSED {
            // Other sources sometimes carry, so evidence times vary per bar.
            if !rng.one_in(3) {
                push_publish(&state, Exchange::Coinbase, MK, SY, Tf::M1, bar(t(i), 7.0)).await;
            }
            push_publish(&state, EX, MK, SY, Tf::M1, bar(t(i), i as f64)).await;
        }
        for _ in 0..60 {
            let i = rng.below(CLOSED);
            let mut late = bar(t(i), 10_000.0 + rng.below(100) as f64);
            if rng.one_in(3) {
                late.price_close = f64::NAN;
            }
            push_publish(&state, EX, MK, SY, Tf::M1, late).await;
        }
        // seed 4: no open bar; others: open bar at the tail or over a closed bucket.
        if seed < 4 {
            let i = if seed == 3 { CLOSED - 5 } else { CLOSED };
            broadcast_live_payload(&state, EX, MK, SY, Tf::M1, bar(t(i), 42.0)).await;
        }
        let canonical: HashMap<i64, Bar> = sh.hist_1m.read().await.iter().map(|b| (b.time, b.clone())).collect();
        assert!(!sh.hist_1m.read().await.iter().is_sorted_by_key(|b| b.time), "late corrections append");
        let mut coverage = overlay_cov_full(&canonical.values().cloned().collect::<Vec<_>>());
        for (time, row) in coverage.iter_mut() {
            match (time / 60) % 4 {
                0 => row.clear(),
                1 => row.values_mut().for_each(|seen| *seen -= 60),
                _ => {}
            }
        }

        for case in 0..150 {
            let from = rng.below(CLOSED + 4);
            let len = [0, 1, 5, 50, 400, CLOSED + 4][rng.below(6)];
            let mut rows = Vec::new();
            let mut invalid = Vec::new();
            for i in from..(from + len).min(CLOSED + 4) {
                match rng.below(20) {
                    0 => {} // bucket unknown to the page
                    1 => invalid.push(t(i)),
                    2 => rows.push(db_row(t(i), -1.0, 5.0)), // lagging basis
                    3..=9 => rows.push(db_row(t(i), i as f64, 6.0)),
                    _ => {
                        let mut row = canonical.get(&t(i)).cloned().unwrap_or_else(|| db_row(t(i), i as f64, 7.0));
                        row.quality = None;
                        row.aggregate_cvd_usdt = 1234.5;
                        rows.push(row);
                    }
                }
            }
            let (mut lo, mut hi) = (Some(t(from)), Some(t(from + len) - 1));
            match case % 6 {
                0 => lo = None,
                1 => hi = None,
                2 => (lo, hi) = (None, None),
                3 => (lo, hi) = (Some(t(from + len / 2)), Some(t(from + len / 2 + 3))), // narrower than the rows
                4 if rng.one_in(2) => (lo, hi) = (Some(t(from) + 1), Some(t(from))),
                _ => {}
            }
            let make = || {
                let mut page = db_page(rows.clone(), lo, hi);
                page.invalid_times = invalid.iter().rev().copied().collect();
                page
            };
            let (before, mut full, mut bounded) = (make(), make(), make());
            overlay_shard_validity_full_snapshot(sh, Tf::M1, &mut full, &coverage).await;
            overlay_shard_validity(sh, Tf::M1, &mut bounded, &coverage).await;
            assert_eq!(
                serde_json::to_string(&bounded).unwrap(),
                serde_json::to_string(&full).unwrap(),
                "seed {seed} case {case} coverage {lo:?}..={hi:?}"
            );
            withdrawn += usize::from(full.bars.len() < before.bars.len());
            certified += full.validity.iter().filter(|m| m.valid && !canonical.contains_key(&m.time)).count();
            replaced += full.bars.iter().filter(|b| b.quality.is_some()).count();
            empty_unbounded += usize::from(len == 0 && lo.is_none() && hi.is_none());
            inverted += usize::from(lo > hi && hi.is_some());
        }
    }
    // The generator really reaches each branch it claims to cover.
    for reached in [withdrawn, certified, replaced, empty_unbounded, inverted] {
        assert!(reached > 0, "{:?}", (withdrawn, certified, replaced, empty_unbounded, inverted));
    }
}

/// A closing/correcting publisher holds the publication lock; the snapshot
/// still waits for it instead of reading a half-published revision.
#[tokio::test]
async fn bounded_snapshot_waits_for_the_publication_lock() {
    let state = state().await;
    let sh = pick_shard(&state, EX, MK, SY);
    publish_n(&state, 2).await;
    let mut page = db_page(vec![db_row(t(1), 1.0, 1.0)], Some(t(1)), None);
    let published = sh.published_for(Tf::M1).lock().await;
    let coverage = HashMap::new();
    {
        let overlay = overlay_shard_validity(sh, Tf::M1, &mut page, &coverage);
        tokio::pin!(overlay);
        assert!(futures::poll!(overlay.as_mut()).is_pending());
        sh.mark_validity(Tf::M1, t(1), 99, false);
        drop(published);
        overlay.await;
    }
    assert!(page.bars.is_empty());
    assert_eq!(page.validity, vec![models::ValidityMark { time: t(1), rev: 99, valid: false }]);
}
