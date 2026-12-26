//! Rust-owned scheduling/result-authority policy and fences (sched.rs),
//! exercised through the same JSON dispatcher the browser driver uses.
use cvd_browser_coordinator::*;
use serde_json::{json, Value};

const F: [&str; 20] = ["po", "ph", "pl", "price_close", "apo", "aph", "apl", "apc", "cvd_usdt", "ac", "delta_usdt", "ad",
    "bvb", "abvb", "svb", "asvb", "buy_volume_usdt", "agb", "sell_volume_usdt", "ags"];
fn bar(t: i64, k: f64) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("time".into(), json!(t));
    for (i, f) in F.iter().enumerate() { m.insert((*f).into(), json!(i as f64 + t as f64 / 60.0 + k)); }
    m.insert("trades".into(), json!(3));
    Value::Object(m)
}
fn bars(n: i64) -> Vec<Value> { (1..=n).map(|i| bar(i * 60, 0.0)).collect() }
fn scope() -> Value { json!({ "exchange": "binance", "market": "spot", "symbol": "BTCUSDT", "tf": "1m", "mode": "source" }) }
fn call(c: &mut Coordinator, v: Value) -> Value { ffi::dispatch(c, &v).unwrap() }
fn demand(c: &mut Coordinator, rev: u64, hrev: u64, b: &[Value]) -> Value {
    call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev, "history_revision": hrev, "bars": b, "want_from_index": 0, "want_to_index": b.len() }))
}
fn next(c: &mut Coordinator) -> Value { call(c, json!({ "cmd": "next", "plugin": "a" })) }
fn done(c: &mut Coordinator, tok: &Value, err: Option<&str>, desc: Option<Value>) -> Value {
    let mut v = json!({ "cmd": "done", "plugin": "a", "token": tok });
    if let Some(e) = err { v["error"] = json!(e) }
    if let Some(d) = desc { v["descriptor"] = d } else if err.is_none() { v["output"] = json!({ "times": [], "series": {} }) }
    call(c, v)
}
fn done_out(c: &mut Coordinator, tok: &Value, out: Value) -> Value {
    call(c, json!({ "cmd": "done", "plugin": "a", "token": tok, "output": out }))
}
fn line(times: &[i64], vals: Vec<Value>) -> Value { json!({ "times": times, "series": { "x": { "type": "line", "values": vals } } }) }
fn view<'a>(r: &'a Value) -> &'a Value { &evs(r, "result")[0]["view"] }
fn evs<'a>(r: &'a Value, kind: &str) -> Vec<&'a Value> { r["events"].as_array().unwrap().iter().filter(|e| e["ev"] == kind).collect() }
fn loaded(live: bool) -> Coordinator {
    let mut c = Coordinator::new();
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    demand(&mut c, 1, 1, &bars(300));
    let l = next(&mut c);
    assert_eq!(l["act"], "load");
    let r = done(&mut c, &l["token"], None, Some(json!({ "live": live, "context": { "bars": 2 } })));
    assert_eq!(r["more"], true);
    c
}

#[test]
fn history_then_live_init_then_bounded_update() {
    let mut c = loaded(true);
    let h = next(&mut c);
    assert_eq!((h["act"].as_str(), h["op"].as_u64()), (Some("compute"), Some(1)));
    let r = done(&mut c, &h["token"], None, None);
    assert_eq!(evs(&r, "result")[0]["kind"], "history");
    let i = next(&mut c);
    assert_eq!(i["op"], 2);
    let body: Value = serde_json::from_str(i["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["bars"].as_array().unwrap().len(), 2 + 1 + 64, "bounded window, not whole cache");
    done(&mut c, &i["token"], None, None);
    assert_eq!(next(&mut c)["act"], "idle");
    // ordinary tick via tail patch: replace forming bar + append one
    let r = call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1,
        "tail": [bar(300 * 60, 9.0), bar(301 * 60, 0.0)], "len": 301, "want_from_index": 0, "want_to_index": 301 }));
    assert_eq!(r["need_full"], false);
    let u = next(&mut c);
    assert_eq!(u["op"], 3);
    let body: Value = serde_json::from_str(u["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["ops"].as_array().unwrap().len(), 2);
}

#[test]
fn tail_that_cannot_apply_requests_full_cache() {
    let mut c = loaded(true);
    // gap: tail starts after mirror end + more bars than len accounts for
    let r = call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1,
        "tail": [bar(400 * 60, 0.0)], "len": 400 }));
    assert_eq!(r["need_full"], true);
}

#[test]
fn history_on_older_basis_is_discarded_and_recomputed() {
    let mut c = loaded(false);
    let h = next(&mut c);
    demand(&mut c, 2, 2, &bars(310)); // prepend/correction mid-compute
    let r = done(&mut c, &h["token"], None, None);
    assert!(evs(&r, "result").is_empty(), "older basis never admitted");
    assert_eq!(r["more"], true);
    assert_eq!(next(&mut c)["op"], 1);
}

#[test]
fn older_revision_live_result_carries_stale_from() {
    let mut c = loaded(true);
    let h = next(&mut c); done(&mut c, &h["token"], None, None);
    let i = next(&mut c);
    let mut b = bars(300);
    b[299] = bar(300 * 60, 5.0);
    demand(&mut c, 2, 1, &b); // tail replaced while LiveInit in flight
    let r = done(&mut c, &i["token"], None, None);
    let res = evs(&r, "result");
    assert_eq!(res[0]["stale_from"], 300 * 60, "values at the changed bar are never painted");
}

#[test]
fn retired_incarnation_failure_cannot_fault_new_one() {
    let mut c = loaded(false);
    let h = next(&mut c);
    let r = call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k2" }] }));
    assert_eq!(evs(&r, "disable").len(), 1);
    let r = done(&mut c, &h["token"], Some("trap"), None);
    assert!(evs(&r, "status").is_empty());
    assert_eq!(call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }))["fault"], Value::Null);
    assert_eq!(next(&mut c)["act"], "load");
}

#[test]
fn fault_stops_without_restart_until_retry() {
    let mut c = loaded(false);
    let h = next(&mut c);
    let r = done(&mut c, &h["token"], Some("trap"), None);
    assert_eq!(evs(&r, "status")[0]["state"], "fault");
    assert_eq!(evs(&r, "disable").len(), 1);
    assert_eq!(next(&mut c)["act"], "idle");
    call(&mut c, json!({ "cmd": "clear_fault", "plugin": "a" }));
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    assert_eq!(next(&mut c)["act"], "load");
}

#[test]
fn rejected_live_basis_is_bounded_then_stalled() {
    let mut c = loaded(true);
    let h = next(&mut c); done(&mut c, &h["token"], None, None);
    let i = next(&mut c);
    assert_eq!(done(&mut c, &i["token"], Some("sequence_gap"), None)["more"], true);
    let i = next(&mut c);
    assert_eq!(i["op"], 2, "explicit reinit");
    let r = done(&mut c, &i["token"], Some("sequence_gap"), None);
    assert_eq!(evs(&r, "status")[0]["state"], "stalled");
    assert_eq!(next(&mut c)["act"], "idle", "no spin");
    assert_eq!(call(&mut c, json!({ "cmd": "pending", "plugin": "a" })), false);
}

#[test]
fn invalid_window_fails_closed() {
    let mut c = loaded(false);
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 2, "bars": bars(300),
        "want_from_index": 0, "want_to_index": 300, "invalid_times": [150 * 60] }));
    let r = next(&mut c);
    assert_eq!(evs(&r, "invalid").len(), 1);
    assert_eq!(evs(&r, "status")[0]["code"], "invalid_input_window");
    assert_eq!(next(&mut c)["act"], "idle");
}

// ---- P1: stale-basis failure boundary -------------------------------------

#[test]
fn obsolete_history_basis_failure_reloads_instead_of_faulting() {
    let mut c = loaded(false);
    let h = next(&mut c);
    demand(&mut c, 2, 2, &bars(310)); // same scope, history basis advanced
    let r = done(&mut c, &h["token"], Some("trap"), None);
    assert!(evs(&r, "status").iter().all(|e| e["state"] != "fault"), "stale trap has no authority: {r}");
    assert_eq!(evs(&r, "disable").len(), 1, "dead Worker released, not assumed loaded");
    assert_eq!(r["more"], true, "progress on the quiet new basis without another tick");
    assert_eq!(call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }))["fault"], Value::Null);
    assert_eq!(next(&mut c)["act"], "load", "reload on the current demand");
}

#[test]
fn obsolete_basis_reload_then_computes_current_basis() {
    let mut c = loaded(false);
    let h = next(&mut c);
    demand(&mut c, 2, 2, &bars(310));
    done(&mut c, &h["token"], Some("timeout"), None);
    let l = next(&mut c);
    assert_eq!(l["act"], "load");
    done(&mut c, &l["token"], None, Some(json!({ "live": false, "context": { "bars": 2 } })));
    let h2 = next(&mut c);
    assert_eq!((h2["act"].as_str(), h2["revision"].as_u64()), (Some("compute"), Some(2)));
    // A failure on the CURRENT basis still faults (no masking).
    let r = done(&mut c, &h2["token"], Some("trap"), None);
    assert_eq!(evs(&r, "status")[0]["state"], "fault");
}

#[test]
fn live_data_revision_advance_does_not_mask_a_fault() {
    let mut c = loaded(true);
    let h = next(&mut c); done(&mut c, &h["token"], None, None);
    let i = next(&mut c);
    let mut b = bars(301); b[300] = bar(301 * 60, 0.0);
    demand(&mut c, 2, 1, &b); // only the live data revision moved
    let r = done(&mut c, &i["token"], Some("timeout"), None);
    assert_eq!(evs(&r, "status")[0]["state"], "fault", "busy feed must not suppress real faults");
}

#[test]
fn load_failure_faults_even_if_basis_changed() {
    let mut c = Coordinator::new();
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    demand(&mut c, 1, 1, &bars(300));
    let l = next(&mut c);
    demand(&mut c, 2, 2, &bars(310));
    let r = done(&mut c, &l["token"], Some("abi_mismatch"), None);
    assert_eq!(evs(&r, "status")[0]["state"], "fault");
}

#[test]
fn delayed_old_basis_success_is_not_admitted() {
    let mut c = loaded(false);
    let h = next(&mut c);
    demand(&mut c, 2, 2, &bars(310));
    let r = done_out(&mut c, &h["token"], line(&[60], vec![json!(1)]));
    assert!(evs(&r, "result").is_empty());
    assert!(c.sched_values_json("a").as_object().unwrap().is_empty(), "no stale values accepted");
}

// ---- accepted-value authority ----------------------------------------------

#[test]
fn history_values_partial_range_and_null_vs_absent() {
    let mut c = loaded(false);
    let h = next(&mut c);
    let r = done_out(&mut c, &h["token"], line(&[60, 120, 180], vec![json!(0), Value::Null, json!(2.5)]));
    let v = view(&r);
    assert_eq!(v["shape"], true);
    // Values are stored as numbers: the integer literal 0 comes back as 0.0.
    assert_eq!(v["cols"]["a/x|source"]["set"], json!([[60, 0.0], [120, null], [180, 2.5]]), "zero and null are values");
    // unchanged recompute = empty diff
    demand(&mut c, 2, 2, &bars(300));
    let h = next(&mut c);
    let r = done_out(&mut c, &h["token"], line(&[60, 120, 180], vec![json!(0), Value::Null, json!(2.5)]));
    assert_eq!(view(&r)["cols"], json!({}));
    assert_eq!(view(&r)["changed"], json!([]));
    // missing series => column dropped (shape change)
    demand(&mut c, 3, 3, &bars(300));
    let h = next(&mut c);
    let r = done_out(&mut c, &h["token"], json!({ "times": [60], "series": {} }));
    assert_eq!(view(&r)["drop"], json!(["a/x|source"]));
}

#[test]
fn live_overlay_has_precedence_over_stateless_history() {
    let mut c = loaded(true);
    let h = next(&mut c);
    done_out(&mut c, &h["token"], line(&[17940, 18000], vec![json!(1), json!(1)]));
    let i = next(&mut c);
    let r = done_out(&mut c, &i["token"], line(&[18000], vec![json!(9)]));
    assert_eq!(view(&r)["cols"]["a/x|source"]["set"], json!([[18000, 9.0]]));
    assert_eq!(view(&r)["changed"], json!([18000]));
    // History recompute on the SAME basis keeps the live value.
    c.reset("a");
    let vals = c.sched_values_json("a");
    assert_eq!(vals["a/x|source"]["18000"], 9.0);
}

#[test]
fn stale_cutoff_and_invalidation_and_fault_drop() {
    let mut c = loaded(true);
    let h = next(&mut c);
    done_out(&mut c, &h["token"], line(&[17880, 17940, 18000], vec![json!(1), json!(2), json!(3)]));
    let i = next(&mut c);
    let mut b = bars(300); b[299] = bar(300 * 60, 5.0);
    demand(&mut c, 2, 1, &b);
    let r = done_out(&mut c, &i["token"], line(&[17940, 18000], vec![json!(7), json!(8)]));
    assert_eq!(view(&r)["cols"]["a/x|source"]["set"], json!([[17940, 7.0]]), "value at the stale bar never accepted");
    let inv = call(&mut c, json!({ "cmd": "invalidate", "times": [17940] }));
    assert_eq!(inv["cols"]["a/x|source"]["del"], json!([17940, 18000]), "enabled plugin withholds at/after earliest bucket");
    let f = call(&mut c, json!({ "cmd": "presentation_fault", "plugin": "a" }));
    assert_eq!(evs(&f, "view")[0]["view"]["drop"], json!(["a/x|source"]));
    assert_eq!(evs(&f, "status")[0]["code"], "presentation_error");
}

#[test]
fn unparseable_output_is_invalid_output_not_accepted() {
    let mut c = loaded(false);
    let h = next(&mut c);
    let r = done_out(&mut c, &h["token"], json!("garbage"));
    assert_eq!(evs(&r, "status")[0]["code"], "invalid_output");
}

#[test]
fn series_value_at_semantics() {
    use cvd_browser_coordinator::sched::series_value_at as v;
    assert_eq!(v(&json!({ "type": "line", "values": [0, null, 3] }), 0), Some(json!(0)), "true zero kept");
    assert_eq!(v(&json!({ "type": "line", "values": [0, null, 3] }), 1), Some(Value::Null));
    assert_eq!(v(&json!({ "type": "histogram", "values": [-0.0] }), 0).unwrap().as_f64().unwrap().to_bits(), (-0.0f64).to_bits(), "-0 kept");
    assert_eq!(v(&json!({ "type": "line", "values": [1] }), 5), Some(Value::Null), "past the column is a gap");
    assert_eq!(v(&json!({ "type": "line", "values": ["x"] }), 0), Some(Value::Null), "non-number -> null");
    assert_eq!(v(&json!({ "type": "nope", "values": [1] }), 0), None, "unknown kind undefined");
    assert_eq!(v(&Value::Null, 0), None);
    assert_eq!(v(&json!({ "type": "dual_range", "upper": [0, 2], "lower": [0, null] }), 0), Some(json!({ "upper": 0, "lower": 0 })));
    assert_eq!(v(&json!({ "type": "dual_range", "upper": [0, 2], "lower": [0, null] }), 1), Some(Value::Null));
    assert_eq!(v(&json!({ "type": "segmented_lines", "layers": [[0, 1], [null, 2], "x"] }), 0), Some(json!([0, null, null])));
    assert_eq!(v(&json!({ "type": "segmented_lines", "layers": null }), 0), Some(Value::Null));
}

#[test]
fn invalidation_of_non_member_column_drops_only_the_bucket() {
    let mut c = loaded(false);
    let h = next(&mut c);
    done_out(&mut c, &h["token"], line(&[60, 120, 180], vec![json!(1), json!(2), json!(3)]));
    // plugin leaves membership: its values are dropped (no stale reuse on re-enable)
    let r = call(&mut c, json!({ "cmd": "plugins", "list": [] }));
    assert_eq!(evs(&r, "view")[0]["view"]["drop"], json!(["a/x|source"]));
    let inv = call(&mut c, json!({ "cmd": "invalidate", "times": [120] }));
    assert_eq!(inv["cols"], json!({}));
}

#[test]
fn scope_change_clears_and_drop_values_is_explicit() {
    let mut c = loaded(false);
    let h = next(&mut c);
    done_out(&mut c, &h["token"], line(&[60], vec![json!(1)]));
    let mut c2 = loaded(false);
    let h2 = next(&mut c2);
    done_out(&mut c2, &h2["token"], line(&[60], vec![json!(1)]));
    let r = call(&mut c2, json!({ "cmd": "drop_values", "plugin": "a" }));
    assert_eq!(r["view"]["drop"], json!(["a/x|source"]));
    let mut s2 = scope(); s2["tf"] = json!("5m");
    let r = call(&mut c, json!({ "cmd": "demand", "scope": s2, "scope_key": "s2", "revision": 9, "history_revision": 9, "bars": bars(10), "want_from_index": 0, "want_to_index": 10 }));
    assert_eq!(r["view"]["clear"], true);
}


// ---- real scheduling: live catch-up, repeated live, non-live reuse ---------

/// Deterministic per-bar plugin (value = time + 0.5): History outputs
/// `bars[output_from..]`, LiveInit only its newest bar, LiveUpdate its ops.
fn sim_output(op: u64, body: &Value) -> Value {
    let times: Vec<i64> = match op {
        1 => body["bars"].as_array().unwrap()[body["output_from"].as_u64().unwrap() as usize..].iter().map(|b| b["time"].as_i64().unwrap()).collect(),
        2 => vec![body["bars"].as_array().unwrap().last().unwrap()["time"].as_i64().unwrap()],
        3 => body["ops"].as_array().unwrap().iter().map(|o| o["bar"]["time"].as_i64().unwrap()).collect(),
        _ => unreachable!(),
    };
    let vals = times.iter().map(|t| json!(*t as f64 + 0.5)).collect();
    line(&times, vals)
}
/// Drive `next`/`done` until idle; returns the compute ops issued.
fn drive(c: &mut Coordinator) -> Vec<u64> {
    let mut ops = Vec::new();
    for _ in 0..64 {
        let n = next(c);
        match n["act"].as_str().unwrap() {
            "idle" => return ops,
            "again" => continue,
            "compute" => {
                let op = n["op"].as_u64().unwrap();
                ops.push(op);
                let body: Value = serde_json::from_str(n["body"].as_str().unwrap()).unwrap();
                done_out(c, &n["token"], sim_output(op, &body));
            }
            a => panic!("unexpected act {a}: {n}"),
        }
    }
    panic!("no quiescence: {ops:?}")
}
fn tick(c: &mut Coordinator, rev: u64, from: i64, to: i64) {
    let tail: Vec<Value> = (from..=to).map(|i| bar(i * 60, 0.0)).collect();
    let r = call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev, "history_revision": 1,
        "tail": tail, "len": to, "want_from_index": 0, "want_to_index": to }));
    assert_eq!(r["need_full"], false, "{r}");
}
/// Same accepted values as a fresh coordinator computing the full cache once.
fn full_values(live: bool, n: i64, invalid: &[i64]) -> Value {
    let mut c = Coordinator::new();
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 1, "history_revision": 1, "bars": bars(n),
        "want_from_index": 0, "want_to_index": n, "invalid_times": invalid }));
    let l = next(&mut c);
    done(&mut c, &l["token"], None, Some(json!({ "live": live, "context": { "bars": 2 } })));
    drive(&mut c);
    c.sched_values_json("a")
}
fn missing(c: &Coordinator, n: i64) -> Vec<i64> {
    let v = c.sched_values_json("a");
    (3..=n).map(|i| i * 60).filter(|t| v["a/x|source"].get(t.to_string()).is_none()).collect()
}

#[test]
fn live_catch_up_beyond_window_outputs_every_bar_with_full_parity() {
    let mut c = loaded(true);
    assert_eq!(drive(&mut c), vec![1, 2]);
    // Hidden tab / sleep: 200 bars arrive at once (> context + 1 + slack), no history basis change.
    tick(&mut c, 2, 301, 500);
    let ops = drive(&mut c);
    assert_eq!(ops, vec![1, 2], "catch-up History before the reinit, then live");
    assert_eq!(missing(&c, 500), Vec::<i64>::new(), "no hole between the old session and the new tail");
    assert_eq!(c.sched_values_json("a"), full_values(true, 500, &[]), "resume == full");
}

#[test]
fn repeated_live_and_gap_ticks_stay_bounded_and_complete() {
    let mut c = loaded(true);
    drive(&mut c);
    let mut n = 300;
    let mut rev = 1;
    for round in 0..3 {
        for _ in 0..4 {
            rev += 1; n += 1;
            tick(&mut c, rev, n, n);
            assert_eq!(drive(&mut c), vec![3], "ordinary close is one bounded LiveUpdate (round {round})");
        }
        // within-window catch-up: still a bounded delta, never a History
        rev += 1; tick(&mut c, rev, n + 1, n + 40); n += 40;
        assert_eq!(drive(&mut c), vec![3]);
        // beyond-window gap: one History catch-up then reinit
        rev += 1; tick(&mut c, rev, n + 1, n + 150); n += 150;
        assert_eq!(drive(&mut c), vec![1, 2]);
        assert_eq!(missing(&c, n), Vec::<i64>::new());
        // the forming bar keeps updating in place
        rev += 1;
        let r = call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev, "history_revision": 1,
            "tail": [bar(n * 60, 7.0)], "len": n, "want_from_index": 0, "want_to_index": n }));
        assert_eq!(r["need_full"], false);
        assert_eq!(drive(&mut c), vec![3]);
    }
    assert_eq!(c.sched_values_json("a"), full_values(true, n, &[]));
}

#[test]
fn failed_live_session_after_missed_bars_is_caught_up() {
    let mut c = loaded(true);
    drive(&mut c);
    tick(&mut c, 2, 301, 310);
    let u = next(&mut c);
    assert_eq!(u["op"], 3);
    done(&mut c, &u["token"], Some("sequence_gap"), None);
    // the reinit would only output bar 310: bars 301..309 must come from History
    assert_eq!(drive(&mut c), vec![1, 2]);
    assert_eq!(missing(&c, 310), Vec::<i64>::new());
}

#[test]
fn catch_up_spanning_invalid_bucket_fails_closed_like_full() {
    let mut c = loaded(true);
    drive(&mut c);
    let tail: Vec<Value> = (301..=500).map(|i| bar(i * 60, 0.0)).collect();
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1,
        "tail": tail, "len": 500, "want_from_index": 0, "want_to_index": 500, "invalid_times": [350 * 60] }));
    drive(&mut c);
    assert_eq!(call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }))["code"], "invalid_input_window");
    let v = c.sched_values_json("a");
    assert!(v["a/x|source"].as_object().map_or(true, |m| !m.contains_key(&(350 * 60).to_string())), "never bridged");
    assert_eq!(v, full_values(true, 500, &[350 * 60]), "resume == full at an invalid boundary");
}

#[test]
fn non_live_skips_recompute_only_when_inputs_are_unchanged() {
    let mut c = loaded(false);
    assert_eq!(drive(&mut c), vec![1]);
    // data revision bump with an identical tail: nothing to recompute
    let r = call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1,
        "tail": [bar(300 * 60, 0.0)], "len": 300, "want_from_index": 0, "want_to_index": 300 }));
    assert_eq!(r["need_full"], false);
    assert_eq!(call(&mut c, json!({ "cmd": "pending", "plugin": "a" })), false);
    assert_eq!(drive(&mut c), Vec::<u64>::new());
    // identical full resend: still nothing
    demand(&mut c, 3, 1, &bars(300));
    assert_eq!(drive(&mut c), Vec::<u64>::new());
    // changed forming bar: recompute
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 4, "history_revision": 1,
        "tail": [bar(300 * 60, 3.0)], "len": 300, "want_from_index": 0, "want_to_index": 300 }));
    assert_eq!(drive(&mut c), vec![1]);
    // validity change on identical bars: recompute (fails closed)
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 5, "history_revision": 1,
        "tail": [bar(300 * 60, 3.0)], "len": 300, "want_from_index": 0, "want_to_index": 300, "invalid_times": [100 * 60] }));
    drive(&mut c);
    assert_eq!(call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }))["code"], "invalid_input_window");
    // explicit invalidation of a cached bucket with the same demand inputs re-plans
    let mut c = loaded(false);
    drive(&mut c);
    call(&mut c, json!({ "cmd": "invalidate", "times": [200 * 60] }));
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1,
        "tail": [bar(300 * 60, 0.0)], "len": 300, "want_from_index": 0, "want_to_index": 300 }));
    assert_eq!(drive(&mut c), vec![1], "withdrawn values are recomputed, never assumed current");
}

// ---- review a75abf4: bounded catch-up, reuse fence inputs, stale live coverage ----

#[test]
fn bounded_live_demand_catch_up_terminates_and_covers_tail() {
    let mut c = Coordinator::new();
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 1, "history_revision": 1, "bars": bars(500),
        "want_from_index": 0, "want_to_index": 300 }));
    let l = next(&mut c);
    done(&mut c, &l["token"], None, Some(json!({ "live": true, "context": { "bars": 2 } })));
    let ops = drive(&mut c); // panics on a recompute loop
    assert_eq!(ops.iter().filter(|&&o| o == 2).count(), 1, "{ops:?}");
    assert_eq!(missing(&c, 500), Vec::<i64>::new());
    assert_eq!(drive(&mut c), Vec::<u64>::new(), "quiescent");
    // bounded beyond-window catch-up on a later tick also terminates
    let tail: Vec<Value> = (501..=700).map(|i| bar(i * 60, 0.0)).collect();
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1,
        "tail": tail, "len": 700, "want_from_index": 0, "want_to_index": 300 }));
    drive(&mut c);
    assert_eq!(missing(&c, 700), Vec::<i64>::new());
}

#[test]
fn inflight_history_reuse_fence_uses_token_inputs_not_current_demand() {
    // newly invalid bucket under identical bars/history basis
    let mut c = loaded(false);
    let h = next(&mut c);
    assert_eq!(h["op"], 1);
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1,
        "tail": [bar(300 * 60, 0.0)], "len": 300, "want_from_index": 0, "want_to_index": 300, "invalid_times": [100 * 60] }));
    let body: Value = serde_json::from_str(h["body"].as_str().unwrap()).unwrap();
    done_out(&mut c, &h["token"], sim_output(1, &body));
    assert_eq!(call(&mut c, json!({ "cmd": "pending", "plugin": "a" })), true, "invalid outputs must be replanned");
    drive(&mut c);
    assert_eq!(call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }))["code"], "invalid_input_window");
    // exhaustion change while in flight
    let mut c = loaded(false);
    let h = next(&mut c);
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1,
        "tail": [bar(300 * 60, 0.0)], "len": 300, "want_from_index": 0, "want_to_index": 300, "exhausted": true }));
    let body: Value = serde_json::from_str(h["body"].as_str().unwrap()).unwrap();
    done_out(&mut c, &h["token"], sim_output(1, &body));
    assert_eq!(drive(&mut c), vec![1], "exhaustion change is replanned");
}

#[test]
fn same_revision_invalidation_replans_history() {
    let mut c = loaded(false);
    assert_eq!(drive(&mut c), vec![1]);
    call(&mut c, json!({ "cmd": "invalidate", "times": [200 * 60] }));
    assert!(!missing(&c, 300).is_empty());
    demand(&mut c, 1, 1, &bars(300)); // same revision resent
    assert_eq!(drive(&mut c), vec![1], "withdrawn values are recomputed");
    assert_eq!(missing(&c, 300), Vec::<i64>::new());
}

#[test]
fn stale_live_completion_coverage_reflects_admitted_outputs_only() {
    let mut c = loaded(true);
    drive(&mut c);
    tick(&mut c, 2, 301, 310);
    let u = next(&mut c);
    assert_eq!(u["op"], 3);
    // replace 310 + append 311 while the update is in flight
    let r = call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 3, "history_revision": 1,
        "tail": [bar(310 * 60, 4.0), bar(311 * 60, 0.0)], "len": 311, "want_from_index": 0, "want_to_index": 311 }));
    assert_eq!(r["need_full"], false);
    let body: Value = serde_json::from_str(u["body"].as_str().unwrap()).unwrap();
    let r = done_out(&mut c, &u["token"], sim_output(3, &body));
    assert_eq!(evs(&r, "result")[0]["stale_from"], 310 * 60);
    let u2 = next(&mut c);
    assert_eq!(u2["op"], 3, "corrective update");
    done(&mut c, &u2["token"], Some("sequence_gap"), None);
    drive(&mut c);
    assert_eq!(missing(&c, 311), Vec::<i64>::new(), "bar 310 recovered");
}

// ---- review a75abf4 (2): expanded bounded non-live demand, stale live overlay ----

/// Content-dependent plugin: value = the bar's `price_close` (detects stale inputs).
fn sim_px(op: u64, body: &Value) -> Value {
    let bs: Vec<Value> = match op {
        1 => body["bars"].as_array().unwrap()[body["output_from"].as_u64().unwrap() as usize..].to_vec(),
        2 => vec![body["bars"].as_array().unwrap().last().unwrap().clone()],
        3 => body["ops"].as_array().unwrap().iter().map(|o| o["bar"].clone()).collect(),
        _ => unreachable!(),
    };
    let times: Vec<i64> = bs.iter().map(|b| b["time"].as_i64().unwrap()).collect();
    line(&times, bs.iter().map(|b| b["price_close"].clone()).collect())
}
fn drive_px(c: &mut Coordinator) -> Vec<u64> {
    let mut ops = Vec::new();
    for _ in 0..64 {
        let n = next(c);
        match n["act"].as_str().unwrap() {
            "idle" => return ops,
            "again" => continue,
            "compute" => {
                let op = n["op"].as_u64().unwrap();
                ops.push(op);
                let body: Value = serde_json::from_str(n["body"].as_str().unwrap()).unwrap();
                done_out(c, &n["token"], sim_px(op, &body));
            }
            a => panic!("unexpected act {a}: {n}"),
        }
    }
    panic!("no quiescence: {ops:?}")
}
fn tick_k(c: &mut Coordinator, rev: u64, i: i64, k: f64) {
    let r = call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev, "history_revision": 1,
        "tail": [bar(i * 60, k)], "len": i, "want_from_index": 0, "want_to_index": i }));
    assert_eq!(r["need_full"], false, "{r}");
}

#[test]
fn non_live_reuse_still_covers_expanded_bounded_demand() {
    let mut c = Coordinator::new();
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 1, "history_revision": 1, "bars": bars(500),
        "want_from_index": 0, "want_to_index": 300 }));
    let l = next(&mut c);
    done(&mut c, &l["token"], None, Some(json!({ "live": false, "context": { "bars": 2 } })));
    assert_eq!(drive(&mut c), vec![1]);
    // unchanged canonical inputs + history basis, newer revision, wider range
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1, "bars": bars(500),
        "want_from_index": 0, "want_to_index": 500 }));
    assert_eq!(call(&mut c, json!({ "cmd": "pending", "plugin": "a" })), true, "expanded range is not up to date");
    assert_eq!(drive(&mut c), vec![1]);
    assert_eq!(missing(&c, 500), Vec::<i64>::new());
    assert_eq!(c.sched_values_json("a"), full_values(false, 500, &[]));
    // narrowing back within coverage under the same inputs still reuses
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 3, "history_revision": 1, "bars": bars(500),
        "want_from_index": 0, "want_to_index": 400 }));
    assert_eq!(drive(&mut c), Vec::<u64>::new());
}

#[test]
fn stale_live_completion_evicts_obsolete_overlay_before_catch_up_history() {
    let mut c = loaded(true);
    assert_eq!(drive_px(&mut c), vec![1, 2]);
    // replacement update of 300 in flight
    tick_k(&mut c, 2, 300, 1.0);
    let u = next(&mut c);
    assert_eq!(u["op"], 3);
    // replace 300 again + append beyond the live window while in flight
    let mut tail = vec![bar(300 * 60, 2.0)];
    tail.extend((301..=500).map(|i| bar(i * 60, 0.0)));
    let r = call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 3, "history_revision": 1,
        "tail": tail, "len": 500, "want_from_index": 0, "want_to_index": 500 }));
    assert_eq!(r["need_full"], false);
    let body: Value = serde_json::from_str(u["body"].as_str().unwrap()).unwrap();
    let r = done_out(&mut c, &u["token"], sim_px(3, &body));
    assert_eq!(evs(&r, "result")[0]["stale_from"], 300 * 60);
    assert_eq!(drive_px(&mut c), vec![1, 2], "catch-up History then reinit");
    let v = c.sched_values_json("a");
    assert_eq!(v["a/x|source"][(300 * 60).to_string()], bar(300 * 60, 2.0)["price_close"], "corrected bar 300, not the obsolete overlay");
    assert_eq!(missing(&c, 500), Vec::<i64>::new());
}

// ---- regression: internal insertion / stale coverage on the actual paths ----

fn finish_all(c: &mut Coordinator) -> Vec<Value> {
    let mut ops = vec![];
    for _ in 0..50 {
        let a = next(c);
        match a["act"].as_str().unwrap() {
            "again" => continue,
            "compute" => { ops.push(a.clone()); done(c, &a["token"], None, None); }
            _ => return ops,
        }
    }
    panic!("no progress")
}

#[test]
fn sched_live_internal_insertion_reinits() {
    let mut c = loaded(true);
    finish_all(&mut c);
    let mut b = bars(300);
    b.insert(280, bar(280 * 60 + 30, 0.0)); // inside the live window
    demand(&mut c, 2, 1, &b);
    // The reinit only emits the newest bar: the inserted bar and everything
    // after it are first caught up by History, then the session reinits.
    let u = next(&mut c);
    assert_eq!(evs(&u, "log")[0]["from"], 280 * 60 + 30, "{u}");
    let ops: Vec<Value> = finish_all(&mut c).iter().map(|a| a["op"].clone()).collect();
    assert_eq!(ops, vec![json!(1), json!(2)]);
}

fn older_demand(c: &mut Coordinator, rev: u64, inv: &[i64]) {
    call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev, "history_revision": 1, "bars": bars(300),
        "want_from_index": 200, "want_to_index": 300, "invalid_times": inv,
        "older_ranges": [{ "from_index": 100, "to_index": 200, "from": 101 * 60, "to": 200 * 60 }] }));
}
fn older_cov(c: &mut Coordinator) -> Vec<String> {
    let i = call(c, json!({ "cmd": "inspect", "plugin": "a" }));
    i["olderCov"].as_object().unwrap().values().map(|v| v["coverage"].as_str().unwrap().to_string()).collect()
}

#[test]
fn older_coverage_recomputed_when_invalid_set_clears() {
    let mut c = loaded(false);
    older_demand(&mut c, 2, &[150 * 60]);
    finish_all(&mut c);
    assert_eq!(older_cov(&mut c), vec!["unavailable"]);
    older_demand(&mut c, 3, &[]); // valid replacement cleared the bucket
    let ops = finish_all(&mut c);
    assert!(ops.len() >= 2, "tail and older page recomputed: {ops:?}");
    assert_eq!(older_cov(&mut c), vec!["ready"], "no stale unavailable coverage");
}

#[test]
fn older_coverage_recomputed_after_invalidation_inside_it() {
    let mut c = loaded(false);
    older_demand(&mut c, 2, &[]);
    finish_all(&mut c);
    assert_eq!(older_cov(&mut c), vec!["ready"]);
    call(&mut c, json!({ "cmd": "invalidate", "times": [150 * 60] }));
    older_demand(&mut c, 3, &[150 * 60]);
    finish_all(&mut c);
    assert_eq!(older_cov(&mut c), vec!["unavailable"], "computed coverage on replaced inputs not kept");
}

#[test]
fn live_blocked_history_recomputed_when_invalid_set_clears() {
    let mut c = loaded(true);
    call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 2, "history_revision": 1, "bars": bars(300),
        "want_from_index": 0, "want_to_index": 300, "invalid_times": [150 * 60] }));
    finish_all(&mut c);
    assert_eq!(call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }))["blocked"], true);
    demand(&mut c, 3, 1, &bars(300));
    let ops = finish_all(&mut c);
    assert_eq!(ops.first().map(|o| o["op"].clone()), Some(json!(1)), "History recomputed: {ops:?}");
    let i = call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }));
    assert_eq!(i["blocked"], false);
    assert_ne!(i["state"], "unavailable");
}

// ---- regression: late insertion values, stale older completion, correction during History ----

/// Context-dependent plugin: value = price_close + (time - previous bar time).
/// LiveUpdate ops assume the regular 60s spacing before an appended bar.
fn sim_gap(op: u64, body: &Value) -> Value {
    let px = |b: &Value| b["price_close"].as_f64().unwrap();
    let tm = |b: &Value| b["time"].as_i64().unwrap();
    let (times, vals): (Vec<i64>, Vec<Value>) = match op {
        1 | 2 => {
            let bs = body["bars"].as_array().unwrap();
            let from = if op == 2 { bs.len() - 1 } else { body["output_from"].as_u64().unwrap() as usize };
            (from..bs.len()).filter(|&i| i > 0).map(|i| (tm(&bs[i]), json!(px(&bs[i]) + (tm(&bs[i]) - tm(&bs[i - 1])) as f64))).unzip()
        }
        3 => body["ops"].as_array().unwrap().iter().map(|o| (tm(&o["bar"]), json!(px(&o["bar"]) + 60.0))).unzip(),
        _ => unreachable!(),
    };
    line(&times, vals)
}
fn drive_gap(c: &mut Coordinator) -> Vec<u64> {
    let mut ops = Vec::new();
    for _ in 0..64 {
        let n = next(c);
        match n["act"].as_str().unwrap() {
            "idle" => return ops,
            "again" => continue,
            "compute" => {
                let op = n["op"].as_u64().unwrap();
                ops.push(op);
                let body: Value = serde_json::from_str(n["body"].as_str().unwrap()).unwrap();
                done_out(c, &n["token"], sim_gap(op, &body));
            }
            a => panic!("unexpected act {a}: {n}"),
        }
    }
    panic!("no quiescence: {ops:?}")
}
/// Every mirror bar from index `from` has exactly its expected sim_gap value
/// and no other time carries a value.
fn assert_gap_values(c: &Coordinator, b: &[Value], from: usize) {
    let v = c.sched_values_json("a");
    let col = v["a/x|source"].as_object().unwrap();
    for i in from..b.len() {
        let t = b[i]["time"].as_i64().unwrap();
        let want = b[i]["price_close"].as_f64().unwrap() + (t - b[i - 1]["time"].as_i64().unwrap()) as f64;
        assert_eq!(col.get(&t.to_string()), Some(&json!(want)), "value at {t}");
    }
    let times: std::collections::BTreeSet<String> = b.iter().map(|x| x["time"].to_string()).collect();
    assert!(col.keys().all(|k| times.contains(k)), "no value at a non-canonical time");
}

#[test]
fn late_insertion_recomputes_inserted_and_downstream_without_stale_overlay() {
    let mut c = loaded(true);
    assert_eq!(drive_gap(&mut c), vec![1, 2]);
    let mut b = bars(300);
    for i in 301..=305 {
        b.push(bar(i * 60, 0.0));
        tick(&mut c, i as u64, i, i);
        assert_eq!(drive_gap(&mut c), vec![3]);
    }
    assert_gap_values(&c, &b, 2);
    // A missing bucket is backfilled inside the live window: the bar after it
    // (303, an overlay value) and the inserted bar itself must be recomputed.
    let ins = bar(302 * 60 + 30, 0.0);
    b.insert(302, ins.clone());
    assert_eq!(b[302]["time"], 302 * 60 + 30);
    demand(&mut c, 10, 1, &b);
    assert_eq!(drive_gap(&mut c), vec![1, 2], "catch-up History over the insertion, then reinit");
    assert_gap_values(&c, &b, 2);
    let v = c.sched_values_json("a");
    assert_eq!(v["a/x|source"][(303 * 60).to_string()], json!(bar(303 * 60, 0.0)["price_close"].as_f64().unwrap() + 30.0), "stale overlay gone");
    // the reinitialised session keeps appending correctly
    b.push(bar(306 * 60, 0.0));
    let r = call(&mut c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": 11, "history_revision": 1,
        "tail": [bar(306 * 60, 0.0)], "len": b.len(), "want_from_index": 0, "want_to_index": b.len() }));
    assert_eq!(r["need_full"], false, "{r}");
    assert_eq!(drive_gap(&mut c), vec![3]);
    assert_gap_values(&c, &b, 2);
    assert_eq!(drive_gap(&mut c), Vec::<u64>::new(), "quiescent");
}

#[test]
fn older_completion_after_inflight_invalidation_does_not_restore_coverage() {
    let mut c = loaded(false);
    let od = |c: &mut Coordinator, rev: u64, b: &[Value]| call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev,
        "history_revision": 1, "bars": b, "want_from_index": 200, "want_to_index": 300, "invalid_times": [],
        "older_ranges": [{ "from_index": 100, "to_index": 200, "from": 101 * 60, "to": 200 * 60 }] }));
    let mut b = bars(300);
    od(&mut c, 2, &b);
    let h = next(&mut c);
    assert_eq!(h["op"], 1);
    let body: Value = serde_json::from_str(h["body"].as_str().unwrap()).unwrap();
    done_out(&mut c, &h["token"], sim_gap(1, &body));
    let o = next(&mut c);
    assert_eq!(o["op"], 1, "older page in flight: {o}");
    let obody: Value = serde_json::from_str(o["body"].as_str().unwrap()).unwrap();
    // bar 150 (inside the in-flight page) is corrected while it computes
    call(&mut c, json!({ "cmd": "invalidate", "times": [150 * 60] }));
    b[149] = bar(150 * 60, 9.0);
    od(&mut c, 3, &b);
    done_out(&mut c, &o["token"], sim_gap(1, &obody));
    let i = call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }));
    assert_eq!(i["olderDone"].as_array().unwrap().len(), 0, "invalidated page not restored: {i}");
    drive_gap(&mut c);
    let i = call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }));
    assert_eq!(i["olderDone"].as_array().unwrap().len(), 1, "page recomputed: {i}");
    assert_eq!(older_cov(&mut c), vec!["ready"]);
    assert_gap_values(&c, &b, 100);
    assert_eq!(c.sched_values_json("a")["a/x|source"][(150 * 60).to_string()], json!(b[149]["price_close"].as_f64().unwrap() + 60.0));
}

#[test]
fn last_bar_correction_during_history_then_append_is_exact() {
    let mut c = loaded(true);
    let h = next(&mut c);
    assert_eq!(h["op"], 1);
    let body: Value = serde_json::from_str(h["body"].as_str().unwrap()).unwrap();
    let mut b = bars(300);
    b[299] = bar(300 * 60, 5.0);
    tick_k(&mut c, 2, 300, 5.0);
    let r = done_out(&mut c, &h["token"], sim_gap(1, &body));
    assert_eq!(evs(&r, "result")[0]["stale_from"], 300 * 60);
    drive_gap(&mut c);
    assert_gap_values(&c, &b, 2);
    b.push(bar(301 * 60, 0.0));
    tick(&mut c, 3, 301, 301);
    assert_eq!(drive_gap(&mut c), vec![3]);
    assert_gap_values(&c, &b, 2);
    assert_eq!(c.sched_values_json("a")["a/x|source"][(300 * 60).to_string()], json!(b[299]["price_close"].as_f64().unwrap() + 60.0), "corrected, not stale");
}

// ---- regression: unrelated live ticks never starve older History; sparse corrections never leave holes ----

#[test]
fn unrelated_live_tick_does_not_discard_inflight_older_chunk() {
    let mut c = loaded(true);
    let od = |c: &mut Coordinator, rev: u64, b: &[Value]| call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev,
        "history_revision": 1, "bars": b, "want_from_index": 200, "want_to_index": 300, "invalid_times": [],
        "older_ranges": [{ "from_index": 100, "to_index": 200, "from": 101 * 60, "to": 200 * 60 }] }));
    let mut b = bars(300);
    od(&mut c, 2, &b);
    let h = next(&mut c);
    assert_eq!(h["op"], 1);
    let body: Value = serde_json::from_str(h["body"].as_str().unwrap()).unwrap();
    done_out(&mut c, &h["token"], sim_gap(1, &body));
    let o = next(&mut c);
    assert_eq!(o["op"], 1, "older page in flight: {o}");
    let obody: Value = serde_json::from_str(o["body"].as_str().unwrap()).unwrap();
    // the newest live candle (after the older page) is replaced meanwhile
    call(&mut c, json!({ "cmd": "invalidate", "times": [300 * 60] }));
    b[299] = bar(300 * 60, 4.0);
    od(&mut c, 3, &b);
    done_out(&mut c, &o["token"], sim_gap(1, &obody));
    let i = call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }));
    assert_eq!(i["olderDone"].as_array().unwrap().len(), 1, "unaffected older chunk kept: {i}");
    let n = next(&mut c);
    assert_ne!(n["body"].as_str().map(|s| s.contains(&format!("\"time\":{}", 101 * 60))), Some(true), "older page not recomputed: {n}");
}

fn loaded_ctx0() -> Coordinator {
    let mut c = Coordinator::new();
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    demand(&mut c, 1, 1, &bars(300));
    let l = next(&mut c);
    done(&mut c, &l["token"], None, Some(json!({ "live": true, "context": { "bars": 0 } })));
    c
}

#[test]
fn sparse_correction_outside_live_window_after_suspend_repairs_history() {
    let mut c = loaded_ctx0();
    assert_eq!(drive_gap(&mut c), vec![1, 2]);
    let mut b = bars(300);
    // suspended while idle: the 65th-newest bar is corrected, one bar appended
    call(&mut c, json!({ "cmd": "invalidate", "times": [236 * 60] }));
    b[235] = bar(236 * 60, 7.0);
    b.push(bar(301 * 60, 0.0));
    demand(&mut c, 2, 1, &b);
    let ops = drive_gap(&mut c);
    assert_eq!(ops.first(), Some(&1), "History repair of the withdrawn suffix: {ops:?}");
    assert_gap_values(&c, &b, 2);
    assert_eq!(drive_gap(&mut c), Vec::<u64>::new(), "quiescent");
}

#[test]
fn invalidation_without_value_change_leaves_no_hole() {
    let mut c = loaded_ctx0();
    assert_eq!(drive_gap(&mut c), vec![1, 2]);
    let b = bars(300);
    call(&mut c, json!({ "cmd": "invalidate", "times": [250 * 60] }));
    demand(&mut c, 2, 1, &b);
    drive_gap(&mut c);
    assert_gap_values(&c, &b, 2);
}

#[test]
fn newest_and_penultimate_corrections_stay_live_replace() {
    let mut c = loaded(true);
    assert_eq!(drive_gap(&mut c), vec![1, 2]);
    let mut b = bars(300);
    call(&mut c, json!({ "cmd": "invalidate", "times": [300 * 60] }));
    b[299] = bar(300 * 60, 3.0);
    demand(&mut c, 2, 1, &b);
    assert_eq!(drive_gap(&mut c), vec![3], "newest replace");
    assert_gap_values(&c, &b, 2);
    call(&mut c, json!({ "cmd": "invalidate", "times": [299 * 60, 300 * 60] }));
    b[298] = bar(299 * 60, 2.0);
    b[299] = bar(300 * 60, 1.0);
    b.push(bar(301 * 60, 0.0));
    demand(&mut c, 3, 1, &b);
    assert_eq!(drive_gap(&mut c), vec![3], "penultimate+newest replace, append");
    assert_gap_values(&c, &b, 2);
}

// ---- regression: live hole before the tail's requested start (bounded repair) ----

#[test]
fn live_hole_before_tail_inside_older_is_repaired_and_quiesces() {
    let mut c = loaded_ctx0();
    let od = |c: &mut Coordinator, rev: u64, b: &[Value]| call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev,
        "history_revision": 1, "bars": b, "want_from_index": 200, "want_to_index": b.len(), "invalid_times": [],
        "older_ranges": [{ "from_index": 100, "to_index": 200, "from": 101 * 60, "to": 200 * 60 }] }));
    let mut b = bars(300);
    od(&mut c, 2, &b);
    drive_gap(&mut c);
    call(&mut c, json!({ "cmd": "invalidate", "times": [150 * 60] }));
    b[149] = bar(150 * 60, 6.0);
    od(&mut c, 3, &b);
    drive_gap(&mut c); // panics on an unbounded repair loop
    assert_eq!(drive_gap(&mut c), Vec::<u64>::new(), "quiescent");
    { let v = c.sched_values_json("a"); // ctx 0: the sim cannot value a body's first bar (101, 201)
    for i in (101..b.len()).filter(|&i| i != 200) { let t = b[i]["time"].as_i64().unwrap();
        assert_eq!(v["a/x|source"][t.to_string()], json!(b[i]["price_close"].as_f64().unwrap() + (t - b[i - 1]["time"].as_i64().unwrap()) as f64), "value at {t}") } }
    assert_eq!(c.sched_values_json("a")["a/x|source"][(150 * 60).to_string()], json!(b[149]["price_close"].as_f64().unwrap() + 60.0), "correction kept");
}

#[test]
fn live_hole_before_tail_outside_any_older_page_quiesces() {
    let mut c = loaded_ctx0();
    let td = |c: &mut Coordinator, rev: u64, b: &[Value]| call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev,
        "history_revision": 1, "bars": b, "want_from_index": 200, "want_to_index": b.len(), "invalid_times": [] }));
    let mut b = bars(300);
    td(&mut c, 2, &b);
    drive_gap(&mut c);
    call(&mut c, json!({ "cmd": "invalidate", "times": [50 * 60] }));
    b[49] = bar(50 * 60, 6.0);
    td(&mut c, 3, &b);
    drive_gap(&mut c);
    assert_eq!(drive_gap(&mut c), Vec::<u64>::new(), "quiescent");
    { let v = c.sched_values_json("a"); // ctx 0: the sim cannot value a body's first bar (101, 201)
    for i in (201..b.len()).filter(|&i| i != 200) { let t = b[i]["time"].as_i64().unwrap();
        assert_eq!(v["a/x|source"][t.to_string()], json!(b[i]["price_close"].as_f64().unwrap() + (t - b[i - 1]["time"].as_i64().unwrap()) as f64), "value at {t}") } }
}

#[test]
fn live_holes_in_older_and_tail_chunks_are_both_repaired() {
    let mut c = loaded_ctx0();
    let od = |c: &mut Coordinator, rev: u64, b: &[Value]| call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev,
        "history_revision": 1, "bars": b, "want_from_index": 200, "want_to_index": b.len(), "invalid_times": [],
        "older_ranges": [{ "from_index": 100, "to_index": 200, "from": 101 * 60, "to": 200 * 60 }] }));
    let mut b = bars(300);
    od(&mut c, 2, &b);
    drive_gap(&mut c);
    call(&mut c, json!({ "cmd": "invalidate", "times": [150 * 60, 250 * 60] }));
    b[149] = bar(150 * 60, 6.0);
    b[249] = bar(250 * 60, 8.0);
    od(&mut c, 3, &b);
    drive_gap(&mut c);
    assert_eq!(drive_gap(&mut c), Vec::<u64>::new(), "quiescent");
    { let v = c.sched_values_json("a"); // ctx 0: the sim cannot value a body's first bar (101, 201)
    for i in (101..b.len()).filter(|&i| i != 200) { let t = b[i]["time"].as_i64().unwrap();
        assert_eq!(v["a/x|source"][t.to_string()], json!(b[i]["price_close"].as_f64().unwrap() + (t - b[i - 1]["time"].as_i64().unwrap()) as f64), "value at {t}") } }
    let v = c.sched_values_json("a");
    assert_eq!(v["a/x|source"][(150 * 60).to_string()], json!(b[149]["price_close"].as_f64().unwrap() + 60.0));
    assert_eq!(v["a/x|source"][(250 * 60).to_string()], json!(b[249]["price_close"].as_f64().unwrap() + 60.0));
}

#[test]
fn live_hole_before_tail_repair_survives_newest_tick_during_history() {
    let mut c = loaded_ctx0();
    let od = |c: &mut Coordinator, rev: u64, b: &[Value]| call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev,
        "history_revision": 1, "bars": b, "want_from_index": 200, "want_to_index": b.len(), "invalid_times": [],
        "older_ranges": [{ "from_index": 100, "to_index": 200, "from": 101 * 60, "to": 200 * 60 }] }));
    let mut b = bars(300);
    od(&mut c, 2, &b);
    drive_gap(&mut c);
    call(&mut c, json!({ "cmd": "invalidate", "times": [150 * 60] }));
    b[149] = bar(150 * 60, 6.0);
    od(&mut c, 3, &b);
    // the repair History is in flight while the newest bar advances, repeatedly
    for k in 0..3i64 {
        let mut n = next(&mut c);
        while n["act"] == "again" { n = next(&mut c) }
        if n["act"] != "compute" { break }
        let body: Value = serde_json::from_str(n["body"].as_str().unwrap()).unwrap();
        b.push(bar((301 + k) * 60, 0.0));
        od(&mut c, 4 + k as u64, &b);
        done_out(&mut c, &n["token"], sim_gap(n["op"].as_u64().unwrap(), &body));
    }
    drive_gap(&mut c);
    assert_eq!(drive_gap(&mut c), Vec::<u64>::new(), "quiescent");
    { let v = c.sched_values_json("a"); // ctx 0: the sim cannot value a body's first bar (101, 201)
    for i in (101..b.len()).filter(|&i| i != 200) { let t = b[i]["time"].as_i64().unwrap();
        assert_eq!(v["a/x|source"][t.to_string()], json!(b[i]["price_close"].as_f64().unwrap() + (t - b[i - 1]["time"].as_i64().unwrap()) as f64), "value at {t}") } }
    assert_eq!(c.sched_values_json("a")["a/x|source"][(150 * 60).to_string()], json!(b[149]["price_close"].as_f64().unwrap() + 60.0), "correction not lost");
}

// ---- regression: the newest bar is live-owned on every history basis ----

/// Phase-distinct plugin: History = `price_close`, live = `price_close + 0.5`,
/// so the accepted value tells which phase produced it.
fn drive_phase(c: &mut Coordinator) -> Vec<u64> {
    let mut ops = Vec::new();
    for _ in 0..64 {
        let n = next(c);
        match n["act"].as_str().unwrap() {
            "idle" => return ops,
            "again" => continue,
            "compute" => { ops.push(n["op"].as_u64().unwrap()); done_phase(c, &n); }
            a => panic!("unexpected act {a}: {n}"),
        }
    }
    panic!("no quiescence: {ops:?}")
}
fn done_phase(c: &mut Coordinator, n: &Value) -> Value {
    let op = n["op"].as_u64().unwrap();
    let body: Value = serde_json::from_str(n["body"].as_str().unwrap()).unwrap();
    let mut out = sim_px(op, &body);
    if op > 1 { for v in out["series"]["x"]["values"].as_array_mut().unwrap() { *v = json!(v.as_f64().unwrap() + 0.5) } }
    done_out(c, &n["token"], out)
}
fn enable(c: &mut Coordinator, ctx: usize) {
    call(c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    let l = next(c);
    assert_eq!(l["act"], "load");
    done(c, &l["token"], None, Some(json!({ "live": true, "context": { "bars": ctx } })));
}
fn page_demand(c: &mut Coordinator, rev: u64, hrev: u64, b: &[Value], from: usize) {
    let r = call(c, json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev, "history_revision": hrev, "bars": b,
        "want_from_index": from, "want_to_index": b.len() }));
    assert_eq!(r["need_full"], false);
}
/// Settled values equal those of a disable + enable on the same cache, and the
/// newest bar holds the live value.
fn assert_same_after_reenable(c: &mut Coordinator, ctx: usize, b: &[Value]) {
    let kept = c.sched_values_json("a");
    call(c, json!({ "cmd": "plugins", "list": [] }));
    enable(c, ctx);
    assert_eq!(drive_phase(c), vec![1, 2]);
    assert_eq!(kept, c.sched_values_json("a"), "context {ctx}: kept session == fresh enable");
    let last = b.last().unwrap();
    assert_eq!(kept["a/x|source"][last["time"].to_string()], json!(last["price_close"].as_f64().unwrap() + 0.5), "newest bar is live-owned");
}

#[test]
fn warm_up_after_the_live_session_keeps_the_tail_of_a_fresh_enable() {
    let b = bars(400);
    // The first session window is already full (2) or shorter than the warmed one (250).
    for ctx in [2, 250] {
        let mut c = Coordinator::new();
        page_demand(&mut c, 1, 1, &b[100..], 0);
        enable(&mut c, ctx);
        assert_eq!(drive_phase(&mut c), vec![1, 2]);
        page_demand(&mut c, 2, 2, &b, 100);
        assert_eq!(drive_phase(&mut c), vec![1, 2], "context {ctx}");
        assert_eq!(drive_phase(&mut c), Vec::<u64>::new(), "quiescent");
        assert_same_after_reenable(&mut c, ctx, &b);
    }
}

#[test]
fn live_result_discarded_by_a_new_history_basis_is_recomputed() {
    let b = bars(400);
    let mut c = Coordinator::new();
    page_demand(&mut c, 1, 1, &b[100..], 0);
    enable(&mut c, 2);
    let h = next(&mut c);
    done_phase(&mut c, &h);
    let i = next(&mut c);
    assert_eq!(i["op"], 2);
    page_demand(&mut c, 2, 2, &b, 100);
    assert!(evs(&done_phase(&mut c, &i), "result").is_empty(), "obsolete basis stays fenced");
    assert_eq!(drive_phase(&mut c), vec![1, 2]);
    assert_same_after_reenable(&mut c, 2, &b);
}

#[test]
fn unchanged_invalidated_tail_is_live_again() {
    let b = bars(300);
    for t in [250 * 60, 300 * 60] {
        let mut c = Coordinator::new();
        page_demand(&mut c, 1, 1, &b, 0);
        enable(&mut c, 2);
        drive_phase(&mut c);
        call(&mut c, json!({ "cmd": "invalidate", "times": [t] }));
        page_demand(&mut c, 2, 1, &b, 0);
        assert_eq!(drive_phase(&mut c).last(), Some(&2), "invalidated {t}");
        assert_same_after_reenable(&mut c, 2, &b);
    }
}

#[test]
fn live_owned_tail_costs_no_extra_reinit() {
    let mut b = bars(400);
    let mut c = Coordinator::new();
    page_demand(&mut c, 1, 1, &b[100..], 50);
    enable(&mut c, 2);
    assert_eq!(drive_phase(&mut c), vec![1, 2]);
    // Same basis: unchanged data is free, a wider page is History only.
    page_demand(&mut c, 2, 1, &b[100..], 50);
    assert_eq!(drive_phase(&mut c), Vec::<u64>::new());
    page_demand(&mut c, 3, 1, &b[100..], 0);
    assert_eq!(drive_phase(&mut c), vec![1]);
    assert_same_after_reenable(&mut c, 2, &b);
    // New basis together with a new bar: the bounded update already owns the tail.
    b.push(bar(401 * 60, 0.0));
    page_demand(&mut c, 4, 2, &b, 100);
    assert_eq!(drive_phase(&mut c), vec![1, 3]);
    assert_same_after_reenable(&mut c, 2, &b);
}

#[test]
fn live_plugin_without_outputs_settles_on_a_new_history_basis() {
    let mut c = loaded(true);
    finish_all(&mut c);
    demand(&mut c, 2, 2, &bars(300));
    let ops: Vec<Value> = finish_all(&mut c).iter().map(|a| a["op"].clone()).collect();
    assert_eq!(ops, vec![json!(1), json!(2)]);
    assert_eq!(next(&mut c)["act"], "idle");
}
