//! Value budget (`sched::PLUGIN_VALUE_BUDGET` / `PAGE_VALUE_BUDGET`): the numbers
//! an indicator can hold are its declared outputs times the bars cached now.
//! Over a limit, only that indicator is paused, deterministically, and it
//! resumes by itself once it fits with room to spare.
use cvd_browser_coordinator::sched::{PAGE_VALUE_BUDGET, PLUGIN_VALUE_BUDGET};
use cvd_browser_coordinator::{ffi, Coordinator};
use serde_json::{json, Value};

const F: [&str; 20] = ["po", "ph", "pl", "price_close", "apo", "aph", "apl", "apc", "cvd_usdt", "ac", "delta_usdt", "ad", "bvb", "abvb", "svb", "asvb", "buy_volume_usdt", "agb", "sell_volume_usdt", "ags"];
fn bar(t: i64) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("time".into(), json!(t));
    for (i, f) in F.iter().enumerate() { m.insert((*f).into(), json!(i as f64 + t as f64 / 60.0)); }
    m.insert("trades".into(), json!(3));
    Value::Object(m)
}
fn bars(n: usize) -> Vec<Value> { (1..=n as i64).map(|i| bar(i * 60)).collect() }
fn call(c: &mut Coordinator, v: Value) -> Value { ffi::dispatch(c, &v).unwrap() }
fn demand(c: &mut Coordinator, rev: u64, n: usize) -> Value {
    let scope = json!({ "exchange": "binance", "market": "spot", "symbol": "BTCUSDT", "tf": "1m", "mode": "source" });
    call(c, json!({ "cmd": "demand", "scope": scope, "scope_key": "s", "revision": rev, "history_revision": rev, "bars": bars(n), "want_from_index": 0, "want_to_index": n }))
}
fn next(c: &mut Coordinator, id: &str) -> Value { call(c, json!({ "cmd": "next", "plugin": id })) }
fn plugins(c: &mut Coordinator, ids: &[&str]) -> Value { call(c, json!({ "cmd": "plugins", "list": ids.iter().map(|id| json!({ "id": id, "load_key": "k" })).collect::<Vec<_>>() })) }
fn inspect(c: &mut Coordinator, id: &str) -> Value { call(c, json!({ "cmd": "inspect", "plugin": id })) }
fn statuses(r: &Value) -> Vec<(String, String, String)> {
    r["events"].as_array().map(|a| a.iter().filter(|e| e["ev"] == "status")
        .map(|e| (e["id"].as_str().unwrap().into(), e["state"].as_str().unwrap().into(), e["code"].as_str().unwrap().into())).collect()).unwrap_or_default()
}

/// A descriptor whose outputs hold exactly `slots` numbers per bar, using
/// every stored shape: 32-layer segmented lines, two-number bands and ranges,
/// and one-number lines of each kind.
fn descriptor(slots: usize) -> Value {
    let mut outputs = Vec::new();
    let mut left = slots;
    let mut push = |ty: &str, extra: Value, cost: usize, left: &mut usize| {
        let mut o = json!({ "key": format!("o{}", outputs.len()), "label": "", "pane": "price", "type": ty });
        if let Value::Object(m) = extra { for (k, v) in m { o[k] = v } }
        outputs.push(o);
        *left -= cost;
    };
    while left >= 32 + 6 { push("segmented_lines", json!({ "layers": 32 }), 32, &mut left) }
    for ty in ["dual_range", "band"] { if left >= 2 { push(ty, json!({}), 2, &mut left) } }
    let ones = ["line", "histogram", "styled_line", "marker", "readout"];
    let mut i = 0;
    while left > 0 { push(ones[i % ones.len()], json!({}), 1, &mut left); i += 1 }
    json!({ "live": false, "context": { "bars": 0 }, "outputs": outputs })
}

/// Load `id` (its descriptor declares `slots` numbers per bar). Returns the `done` reply.
fn load(c: &mut Coordinator, id: &str, slots: usize) -> Value {
    let l = next(c, id);
    assert_eq!(l["act"], "load", "{id}: {l}");
    call(c, json!({ "cmd": "done", "plugin": id, "token": l["token"], "descriptor": descriptor(slots) }))
}

#[test]
fn an_indicator_is_paused_exactly_when_outputs_times_bars_exceeds_its_limit() {
    let slots = 2000;
    let at_limit = PLUGIN_VALUE_BUDGET / slots;                 // 750 bars: exactly the limit
    let mut c = Coordinator::new();
    plugins(&mut c, &["a"]);
    assert!(statuses(&demand(&mut c, 1, at_limit)).is_empty());
    let r = load(&mut c, "a", slots);
    assert_eq!(r["more"], true, "at the limit it runs");
    assert_eq!(inspect(&mut c, "a")["budget"], Value::Null);
    let h = next(&mut c, "a");
    assert_eq!(h["act"], "compute");
    // One more bar: over. The Worker is released, values are withdrawn, nothing else changes.
    let r = demand(&mut c, 2, at_limit + 1);
    assert_eq!(statuses(&r), vec![("a".into(), "paused".into(), "value_budget".into())]);
    assert!(r["events"].as_array().unwrap().iter().any(|e| e["ev"] == "disable" && e["id"] == "a"), "{r}");
    let i = inspect(&mut c, "a");
    assert_eq!(i["budget"], json!({ "own": slots * (at_limit + 1), "need": slots * (at_limit + 1), "limit": PLUGIN_VALUE_BUDGET, "resume": PLUGIN_VALUE_BUDGET / 8 * 7, "scope": "indicator", "bars": at_limit + 1 }));
    assert_eq!((i["state"].as_str(), i["fault"].is_null(), i["loaded"].as_bool()), (Some("paused"), true, Some(false)), "paused, not faulted");
    assert_eq!(next(&mut c, "a")["act"], "idle");
    assert_eq!(call(&mut c, json!({ "cmd": "pending", "plugin": "a" })), false);
    assert_eq!(call(&mut c, json!({ "cmd": "idle" })), true);
    // The completion of the released Worker is fenced like any retired call.
    let late = call(&mut c, json!({ "cmd": "done", "plugin": "a", "token": h["token"], "output": { "times": [], "series": {} } }));
    assert!(statuses(&late).is_empty(), "{late}");
    // Still over while the cache only hovers at the limit; each tick is silent.
    assert!(statuses(&demand(&mut c, 3, at_limit)).is_empty(), "under the limit but not by an eighth");
    assert_eq!(inspect(&mut c, "a")["budget"]["need"], slots * at_limit);
    // An eighth to spare: it starts again by itself.
    let room = PLUGIN_VALUE_BUDGET / 8 * 7 / slots;
    assert!(statuses(&demand(&mut c, 4, room + 1)).is_empty());
    assert_eq!(statuses(&demand(&mut c, 5, room)), vec![("a".into(), "starting".into(), String::new())]);
    assert_eq!(inspect(&mut c, "a")["budget"], Value::Null);
    assert_eq!(next(&mut c, "a")["act"], "load", "a released Worker is loaded again");
}

#[test]
fn an_indicator_too_large_for_the_cache_is_paused_when_its_outputs_become_known() {
    let mut c = Coordinator::new();
    plugins(&mut c, &["a", "b"]);
    demand(&mut c, 1, 1200);
    // `a` declares 2000 numbers per bar: 2.4M for the 1200 bars already cached (limit 1.5M).
    let r = load(&mut c, "a", 2000);
    assert_eq!(r["more"], false);
    assert_eq!(statuses(&r), vec![("a".into(), "paused".into(), "value_budget".into())]);
    // `b` is unaffected: loads, computes, and its values are accepted.
    assert_eq!(load(&mut c, "b", 1)["more"], true);
    let h = next(&mut c, "b");
    assert_eq!(h["act"], "compute");
    let times: Vec<i64> = (1..=1200).map(|i| i * 60).collect();
    let out = json!({ "times": times, "series": { "o0": { "type": "line", "values": times.iter().map(|t| *t as f64).collect::<Vec<_>>() } } });
    let r = call(&mut c, json!({ "cmd": "done", "plugin": "b", "token": h["token"], "output": out }));
    assert!(r["events"].as_array().unwrap().iter().any(|e| e["ev"] == "result" && e["id"] == "b"), "{r}");
    assert_eq!(inspect(&mut c, "b")["budget"], Value::Null);
}

#[test]
fn the_page_limit_admits_indicators_in_listed_order() {
    let slots = 1300;                                           // 1.3M each at 1000 bars: fine alone, 2.6M together
    assert!(slots * 1000 <= PLUGIN_VALUE_BUDGET && 2 * slots * 1000 > PAGE_VALUE_BUDGET);
    for (order, kept, paused) in [(["a", "b"], "a", "b"), (["b", "a"], "b", "a")] {
        let mut c = Coordinator::new();
        plugins(&mut c, &order);
        demand(&mut c, 1, 1000);
        for id in order { load(&mut c, id, slots); }
        assert_eq!(inspect(&mut c, kept)["budget"], Value::Null, "{order:?}");
        // Its own cost and the page total it would make are told apart.
        assert_eq!(inspect(&mut c, paused)["budget"], json!({ "own": slots * 1000, "need": 2 * slots * 1000, "limit": PAGE_VALUE_BUDGET, "resume": PAGE_VALUE_BUDGET / 8 * 7, "scope": "page", "bars": 1000 }), "{order:?}");
        assert_eq!(next(&mut c, kept)["act"], "compute");
        assert_eq!(next(&mut c, paused)["act"], "idle");
        // The first one leaves: the other fits the page and starts.
        let r = plugins(&mut c, &[paused]);
        assert!(statuses(&r).contains(&(paused.to_string(), "starting".into(), String::new())), "{r}");
        assert_eq!(next(&mut c, paused)["act"], "load");
    }
}

#[test]
fn a_fault_or_a_new_package_is_not_a_budget_state() {
    let mut c = Coordinator::new();
    plugins(&mut c, &["a"]);
    demand(&mut c, 1, 1200);
    load(&mut c, "a", 2000);
    assert_eq!(inspect(&mut c, "a")["state"], "paused");
    // Another package (or parameters) under the same id: judged again once its outputs are known.
    let r = call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k2" }] }));
    assert!(!statuses(&r).iter().any(|s| s.1 == "paused"), "{r}");
    assert_eq!(inspect(&mut c, "a")["budget"], Value::Null);
    assert_eq!(load(&mut c, "a", 10)["more"], true);
    assert_eq!(next(&mut c, "a")["act"], "compute");
    // A fault ends the indicator; it is then outside the budget and the page total.
    call(&mut c, json!({ "cmd": "presentation_fault", "plugin": "a" }));
    let i = inspect(&mut c, "a");
    assert_eq!((i["fault"]["code"].as_str(), i["budget"].is_null()), (Some("presentation_error"), true));
    assert!(statuses(&demand(&mut c, 2, 1300)).is_empty());
}

#[test]
fn every_declared_output_shape_counts_its_numbers() {
    // 2 + 2 + 3 + five one-number kinds = 12 per bar.
    let d = json!({ "live": false, "context": { "bars": 0 }, "outputs": [
        { "key": "a", "type": "dual_range" }, { "key": "b", "type": "band" }, { "key": "c", "type": "segmented_lines", "layers": 3 },
        { "key": "d", "type": "line" }, { "key": "e", "type": "histogram" }, { "key": "f", "type": "styled_line" }, { "key": "g", "type": "marker" }, { "key": "h", "type": "readout" } ] });
    let over = PLUGIN_VALUE_BUDGET / 12 + 1;
    for (n, paused) in [(over - 1, false), (over, true)] {
        let mut c = Coordinator::new();
        plugins(&mut c, &["a"]);
        demand(&mut c, 1, n);
        let l = next(&mut c, "a");
        let r = call(&mut c, json!({ "cmd": "done", "plugin": "a", "token": l["token"], "descriptor": d }));
        assert_eq!(r["more"], !paused, "{n} bars");
        if paused { assert_eq!(inspect(&mut c, "a")["budget"]["need"], 12 * n) }
    }
}
