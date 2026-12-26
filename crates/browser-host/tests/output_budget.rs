//! A plugin's result is counted against what the request allows before it is
//! built. The measurements use this test binary's own allocator.

use cvd_browser_host::contract::{book_output_budget, output_budget, within_budget, PluginSession};
use cvd_indicator_sdk::abi::*;
use cvd_indicator_sdk::book::MAX_PRICE_LEVEL_ROWS;
use cvd_indicator_sdk::wasm::MAX_OUTPUT_BYTES;
use cvd_indicator_sdk::*;
use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::Mutex;

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let live = LIVE.fetch_add(layout.size(), Relaxed) + layout.size();
        PEAK.fetch_max(live, Relaxed);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        System.dealloc(ptr, layout)
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if new_size > layout.size() {
            let live = LIVE.fetch_add(new_size - layout.size(), Relaxed) + new_size - layout.size();
            PEAK.fetch_max(live, Relaxed);
        } else {
            LIVE.fetch_sub(layout.size() - new_size, Relaxed);
        }
        System.realloc(ptr, layout, new_size)
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// Measurements read one process-wide counter, so the tests of this file run
/// one at a time: each holds this for its whole body.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

fn alone() -> std::sync::MutexGuard<'static, ()> {
    ONE_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Most bytes allocated at once during `work`, above what was live before it.
fn peak_of<T>(work: impl FnOnce() -> T) -> (T, usize) {
    let before = LIVE.load(Relaxed);
    PEAK.store(before, Relaxed);
    let value = work();
    (value, PEAK.load(Relaxed) - before)
}

const MIB: usize = 1 << 20;

fn descriptor(kinds: Vec<OutputKind>) -> Descriptor {
    let mut d = <sample_indicator::SampleChannel as Indicator>::descriptor();
    let base = d.outputs[0].clone();
    d.outputs = kinds
        .into_iter()
        .enumerate()
        .map(|(i, kind)| OutputSpec { key: format!("o{i}"), kind, ..base.clone() })
        .collect();
    d.validate().unwrap_or_else(|e| panic!("{}", e.message));
    d
}

fn every_kind() -> Vec<OutputKind> {
    let json = |v| serde_json::from_value::<OutputKind>(v).unwrap();
    vec![
        OutputKind::Line,
        OutputKind::Histogram,
        OutputKind::DualRange,
        OutputKind::SegmentedLines { layers: 32, tail_marker: true },
        OutputKind::SegmentedLines { layers: 1, tail_marker: false },
        json(serde_json::json!({"type": "styled_line"})),
        OutputKind::Band { style: Default::default(), fill_opacity: 10, color_param: None },
        json(serde_json::json!({"type": "marker", "shape": "circle"})),
        OutputKind::Readout { precision: 2 },
    ]
}

/// A result the descriptor accepts for `n` bars, every value present.
fn valid_output(desc: &Descriptor, n: usize) -> Output {
    let column = || (0..n).map(|i| Some(i as f64 + 0.5)).collect::<Vec<_>>();
    let series = desc
        .outputs
        .iter()
        .map(|spec| {
            let values = match spec.kind {
                OutputKind::Histogram => SeriesValues::Histogram { values: column() },
                OutputKind::DualRange | OutputKind::Band { .. } => {
                    SeriesValues::DualRange { upper: column(), lower: column() }
                }
                OutputKind::SegmentedLines { layers, .. } => {
                    SeriesValues::SegmentedLines { layers: (0..layers).map(|_| column()).collect() }
                }
                _ => SeriesValues::Line { values: column() },
            };
            (spec.key.clone(), values)
        })
        .collect::<BTreeMap<_, _>>();
    let out = Output { times: (1..=n as i64).map(|i| i * 60).collect(), series };
    out.validate(desc, None).unwrap_or_else(|e| panic!("{}", e.message));
    out
}

fn bars(n: usize) -> Vec<InputBar> {
    (1..=n as i64)
        .map(|i| InputBar { time: i * 60, price_close: 1.0, ph: 2.0, pl: 0.5, ..Default::default() })
        .collect()
}

fn scope() -> Scope {
    Scope { exchange: "x".into(), market: "spot".into(), symbol: "s".into(), tf: "1m".into(), mode: Mode::Source }
}

/// A session that has accepted `desc` and is waiting for the result of a
/// history request for `n` bars.
fn awaiting_history(desc: &Descriptor, n: usize) -> PluginSession {
    let mut s = PluginSession::new();
    s.accept_abi(1).unwrap();
    s.accept_descriptor(STATUS_OK, &serde_json::to_vec(desc).unwrap()).unwrap();
    s.accept_create(STATUS_OK, b"").unwrap();
    let body = HistoryRequest { scope: scope(), revision: 1, output_from: 0, bars: bars(n), periods: None };
    s.begin(OP_HISTORY, &serde_json::to_vec(&body).unwrap()).unwrap();
    s
}

/// `prefix`, then `fill` repeated up to `bytes` in all.
fn padded(prefix: &str, fill: &str, bytes: usize) -> Vec<u8> {
    let mut doc = Vec::with_capacity(bytes);
    doc.extend_from_slice(prefix.as_bytes());
    while doc.len() + fill.len() <= bytes {
        doc.extend_from_slice(fill.as_bytes());
    }
    doc
}

#[test]
fn every_valid_result_is_inside_its_budget_and_accepted() {
    let _one = alone();
    let single = every_kind().into_iter().map(|kind| descriptor(vec![kind]));
    let widest = descriptor((0..64).map(|_| OutputKind::SegmentedLines { layers: 32, tail_marker: false }).collect());
    for desc in single.chain([descriptor(every_kind()), widest]) {
        for n in [0, 1, 2, 65, 1600] {
            let out = valid_output(&desc, n);
            let bytes = serde_json::to_vec(&out).unwrap();
            let budget = output_budget(&desc, n);
            assert!(within_budget(&bytes, budget), "{} outputs, {n} bars, budget {budget}", desc.outputs.len());
            let accepted = awaiting_history(&desc, n).accept_result(STATUS_OK, &bytes).unwrap();
            assert_eq!(serde_json::from_str::<Output>(&accepted).unwrap(), out);
        }
    }
}

#[test]
fn the_budget_is_of_the_order_of_a_valid_result() {
    let _one = alone();
    // Not a licence to send a multiple of what was asked for: the largest
    // valid result uses most of it.
    for desc in [descriptor(vec![OutputKind::Line]), descriptor(every_kind())] {
        for n in [65, 1600] {
            // The least budget the result fits in, found by halving.
            let bytes = serde_json::to_vec(&valid_output(&desc, n)).unwrap();
            let (mut refused, mut held) = (0, output_budget(&desc, n));
            assert!(!within_budget(&bytes, refused) && within_budget(&bytes, held));
            while held - refused > 1 {
                let middle = refused + (held - refused) / 2;
                if within_budget(&bytes, middle) {
                    held = middle;
                } else {
                    refused = middle;
                }
            }
            let budget = output_budget(&desc, n);
            assert!(held <= budget && budget - held <= 16 + 9 * desc.outputs.len() + 40, "{held} of {budget}");
        }
    }
}

#[test]
fn a_result_holding_more_than_was_asked_for_is_refused_without_being_built() {
    let _one = alone();
    let desc = descriptor(vec![OutputKind::Line]);
    // The largest result the host reads, filled with as many values as fit,
    // in each place a value can be.
    let hostile = [
        ("time axis", padded(r#"{"series":{},"times":[0"#, ",0", MAX_OUTPUT_BYTES)),
        (
            "a declared column",
            padded(r#"{"times":[],"series":{"o0":{"type":"line","values":[0"#, ",0", MAX_OUTPUT_BYTES),
        ),
        (
            "nulls in a column",
            padded(r#"{"times":[],"series":{"o0":{"type":"line","values":[null"#, ",null", MAX_OUTPUT_BYTES),
        ),
        (
            "layers",
            padded(r#"{"times":[],"series":{"o0":{"type":"segmented_lines","layers":[[]"#, ",[]", MAX_OUTPUT_BYTES),
        ),
        (
            "series entries",
            padded(
                r#"{"times":[],"series":{"a":{"type":"line","values":[]}"#,
                r#","a":{"type":"line","values":[]}"#,
                MAX_OUTPUT_BYTES,
            ),
        ),
    ];
    for (name, doc) in &hostile {
        assert!(doc.len() > MAX_OUTPUT_BYTES - 64, "{name}");
        // What the parser alone does with it (it is cut off, so it fails, but
        // only after building everything before the end).
        let (parsed, parser_peak) = peak_of(|| serde_json::from_slice::<Output>(doc).is_ok());
        assert!(!parsed);
        let mut s = awaiting_history(&desc, 6);
        let (refused, host_peak) = peak_of(|| s.accept_result(STATUS_OK, doc).unwrap_err());
        println!("{name}: parser alone {} MiB, host {} bytes", parser_peak / MIB, host_peak);
        assert_eq!(refused.code, "invalid_output", "{name}");
        assert_eq!(refused.message, "output holds more values than the request allows", "{name}");
        assert!(s.is_poisoned(), "{name}");
        assert!(host_peak < 4096, "{name}: {host_peak} bytes allocated to refuse it");
        if *name != "series entries" {
            assert!(parser_peak > 64 * MIB, "{name}: the parser alone allocated {parser_peak}");
        }
    }
}

#[test]
fn one_value_more_than_the_budget_is_refused_and_the_budget_itself_is_not() {
    let _one = alone();
    for budget in [0usize, 1, 2, 17, 500] {
        // An array of `budget - 1` numbers costs exactly `budget`.
        let array = |elements: usize| format!("[{}]", vec!["0"; elements].join(","));
        if budget > 0 {
            assert!(within_budget(array(budget - 1).as_bytes(), budget), "{budget}");
        }
        assert!(!within_budget(array(budget).as_bytes(), budget), "{budget}");
        // Entries of an object, nested arrays, and arrays inside unknown
        // fields all count the same.
        let object = |entries: usize| {
            format!("{{{}}}", (0..entries).map(|i| format!("\"k{i}\":0")).collect::<Vec<_>>().join(","))
        };
        assert!(within_budget(object(budget).as_bytes(), budget), "{budget}");
        assert!(!within_budget(object(budget + 1).as_bytes(), budget), "{budget}");
        let nested = format!("{{\"unknown\":{{\"deeper\":[{}]}}}}", array(budget));
        assert!(!within_budget(nested.as_bytes(), budget), "{budget}");
    }
    // Scalars and strings cost nothing, whatever their length.
    assert!(within_budget(b"0", 0) && within_budget(b"null", 0));
    assert!(within_budget(format!("\"{}\"", "x".repeat(100_000)).as_bytes(), 0));
}

#[test]
fn what_is_not_json_is_still_reported_as_that() {
    let _one = alone();
    let desc = descriptor(vec![OutputKind::Line]);
    for doc in [&b""[..], b"{", b"{\"times\":[60,", b"not json", b"[1,2", b"{\"times\":[60],\"series\":{}} trailing"] {
        assert!(within_budget(doc, 1000), "{:?}", String::from_utf8_lossy(doc));
        let mut s = awaiting_history(&desc, 1);
        let e = s.accept_result(STATUS_OK, doc).unwrap_err();
        assert_eq!((e.code.as_str(), e.message.as_str()), ("invalid_output", "output is not valid JSON"));
    }
    // The checks that follow parsing are the ones that were there.
    let mut s = awaiting_history(&desc, 2);
    let e = s.accept_result(STATUS_OK, br#"{"times":[60],"series":{}}"#).unwrap_err();
    assert_eq!(e.message, "output times do not match requested bars");
    // Deep nesting ends at the parser's own depth limit, in the walk as in the parse.
    let deep = "[".repeat(100_000);
    assert!(within_budget(deep.as_bytes(), 1_000_000));
}

#[test]
fn a_price_level_result_is_counted_too() {
    let _one = alone();
    let row = r#"{"price":1.0,"bid":1.0,"ask":0.0}"#;
    let levels = |rows: usize| {
        format!(r#"{{"unit":"BTC","best_bid":1.0,"best_ask":2.0,"rows":[{}]}}"#, vec![row; rows].join(",")).into_bytes()
    };
    assert!(within_budget(&levels(MAX_PRICE_LEVEL_ROWS), book_output_budget()));
    assert!(!within_budget(&levels(MAX_PRICE_LEVEL_ROWS * 3), book_output_budget()));
    let hostile = padded(r#"{"unit":"BTC","best_bid":1.0,"best_ask":2.0,"rows":[{}"#, ",{}", MAX_OUTPUT_BYTES);
    let (inside, peak) = peak_of(|| within_budget(&hostile, book_output_budget()));
    assert!(!inside);
    assert!(peak < 4096, "{peak}");
}

/// What the count costs on a large valid result. Run with
/// `cargo test --release -p cvd-browser-host --test output_budget -- --ignored --nocapture`.
#[test]
#[ignore = "timing; run by hand in a release build"]
fn the_count_is_a_fraction_of_the_parse() {
    let _one = alone();
    let band = || OutputKind::Band { style: Default::default(), fill_opacity: 10, color_param: None };
    let time = |work: &dyn Fn()| {
        let started = std::time::Instant::now();
        for _ in 0..50 {
            work();
        }
        started.elapsed() / 50
    };
    for (name, outputs, bars) in
        [("3 lines", 3, 1600), ("3 lines", 3, 65), ("60 bands", 60, 1600), ("60 bands", 60, 65)]
    {
        let kinds = (0..outputs).map(|_| if outputs == 3 { OutputKind::Line } else { band() }).collect();
        let desc = descriptor(kinds);
        let bytes = serde_json::to_vec(&valid_output(&desc, bars)).unwrap();
        let budget = output_budget(&desc, bars);
        let count = time(&|| assert!(within_budget(&bytes, budget)));
        let parse = time(&|| drop(serde_json::from_slice::<Output>(&bytes).unwrap()));
        println!("COUNT {name} x {bars} bars, {} KiB: count {count:?}, parse {parse:?}", bytes.len() / 1024);
    }
}
