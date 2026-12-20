//! Opt-in period boundary references through the actual scheduler planning
//! path (`next` -> `period` broker action -> `period_done` -> compute body).
use cvd_browser_coordinator::*;
use serde_json::{json, Value};

const F: [&str; 20] = ["po", "ph", "pl", "price_close", "apo", "aph", "apl", "apc", "cvd_usdt", "ac", "delta_usdt", "ad",
    "bvb", "abvb", "svb", "asvb", "buy_volume_usdt", "agb", "sell_volume_usdt", "ags"];
const MON: i64 = 1_763_942_400; // 2025-11-24 00:00 UTC, Monday
fn bar(t: i64) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("time".into(), json!(t));
    for f in F { m.insert(f.into(), json!(1.0)); }
    m.insert("cvd_usdt".into(), json!(t as f64));
    m.insert("ac".into(), json!(-(t as f64)));
    m.insert("trades".into(), json!(1));
    Value::Object(m)
}
fn scope(tf: &str, mode: &str) -> Value { json!({ "exchange": "binance", "market": "spot", "symbol": "BTCUSDT", "tf": tf, "mode": mode }) }
fn call(c: &mut Coordinator, v: Value) -> Value { ffi::dispatch(c, &v).unwrap() }
fn demand(c: &mut Coordinator, sc: Value, key: &str, rev: u64, hrev: u64, b: &[Value], inv: &[i64]) -> Value {
    call(c, json!({ "cmd": "demand", "scope": sc, "scope_key": key, "revision": rev, "history_revision": hrev, "bars": b,
        "want_from_index": 0, "want_to_index": b.len(), "invalid_times": inv }))
}
fn next(c: &mut Coordinator) -> Value { call(c, json!({ "cmd": "next", "plugin": "a" })) }
fn setup(periods: Value, live: bool, sc: Value, b: &[Value], inv: &[i64]) -> Coordinator {
    let mut c = Coordinator::new();
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    demand(&mut c, sc, "s", 1, 1, b, inv);
    let l = next(&mut c);
    assert_eq!(l["act"], "load");
    let mut ctx = json!({ "bars": 0 });
    if !periods.is_null() { ctx["periods"] = periods }
    call(&mut c, json!({ "cmd": "done", "plugin": "a", "token": l["token"], "descriptor": { "live": live, "context": ctx } }));
    c
}
/// Real `/history` HistoryPayload shape (admitted by the app as current epoch).
fn pg(bars: Vec<Value>, inv: &[i64]) -> Value {
    json!({ "series": "usdt", "bars": bars, "has_more_before": true, "has_more_after": true, "oldest_time": null, "newest_time": null,
        "realtime_enabled": true, "invalid_times": inv, "coverage_from": null, "coverage_to": null, "epoch": 7, "validity": [] })
}
fn body(a: &Value) -> Value { serde_json::from_str(a["body"].as_str().unwrap()).unwrap() }
fn pdone(c: &mut Coordinator, a: &Value, page: Value) -> Value { call(c, json!({ "cmd": "period_done", "plugin": "a", "token": a["token"], "page": page })) }
/// Drive every broker lookup with `serve(time)` until a compute; returns (compute, lookups).
fn drive(c: &mut Coordinator, serve: &dyn Fn(i64) -> Value) -> (Value, Vec<i64>) {
    let mut seen = vec![];
    loop {
        let a = next(c);
        match a["act"].as_str().unwrap() {
            "period" => { let t = a["time"].as_i64().unwrap(); seen.push(t); pdone(c, &a, serve(t)); }
            "again" => continue,
            _ => return (a, seen),
        }
    }
}
fn finish(c: &mut Coordinator, a: &Value) {
    let b = body(a);
    let times: Vec<i64> = match b.get("bars") { Some(bs) => bs.as_array().unwrap()[b["output_from"].as_u64().unwrap_or(0) as usize..].iter().map(|x| x["time"].as_i64().unwrap()).collect(), None => vec![] };
    let times = if a["op"] == 2 { vec![*times.last().unwrap()] } else { times };
    let vals: Vec<Value> = times.iter().map(|_| json!(0.0)).collect();
    call(c, json!({ "cmd": "done", "plugin": "a", "token": a["token"], "output": { "times": times, "series": { "x": { "type": "line", "values": vals } } } }));
}

#[test]
fn normal_plugin_has_no_lookup_and_unchanged_body() {
    let b: Vec<Value> = (1..=50).map(|i| bar(MON - 3600 + i * 60 - 1)).collect();
    let mut c = setup(Value::Null, false, scope("1m", "source"), &b, &[]);
    let a = next(&mut c);
    assert_eq!(a["act"], "compute");
    assert!(body(&a).get("periods").is_none(), "old/normal plugin body is byte-compatible");
}

#[test]
fn late_week_1m_cold_open_fetches_exact_week_boundary_once() {
    // Cold history: only the newest 800 1m bars of Friday; the week boundary
    // bar (Sunday 23:59:59) is ~6600 bars older and NOT in the cache.
    let fri = MON + 4 * 86_400 + 12 * 3600;
    let b: Vec<Value> = (0..600).map(|i| bar(fri + i * 60 + 59)).collect();
    let mut c = setup(json!(["utc_week", "utc_day"]), false, scope("1m", "source"), &b, &[]);
    let (a, seen) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert_eq!(seen, vec![MON + 4 * 86_400 - 1, MON - 1], "day then week boundary, exact start-1 only");
    let p = &body(&a)["periods"];
    assert_eq!(p, &json!([
        { "kind": "utc_day", "start": MON + 4 * 86_400, "value": (MON + 4 * 86_400 - 1) as f64 },
        { "kind": "utc_week", "start": MON, "value": (MON - 1) as f64 },
    ]));
    assert!(body(&a)["bars"].as_array().unwrap().len() <= 600, "no 10080-bar warm-up");
}

#[test]
fn multiple_periods_aggregate_and_mirror_hit_without_request() {
    // 1m, crossing two midnights; the first boundary is inside the cache
    // (mirror hit, no request), the earliest is not (one lookup).
    let s = MON + 86_400 - 30 * 60; // Mon 23:30
    let b: Vec<Value> = (0..(24 * 60 + 60)).map(|i| bar(s + i * 60 + 59)).collect();
    let mut c = setup(json!(["utc_day"]), false, scope("1m", "aggregate"), &b, &[]);
    let (a, seen) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert_eq!(seen, vec![MON - 1], "only the Monday start (outside cache) is fetched");
    let p = body(&a)["periods"].as_array().unwrap().clone();
    assert_eq!(p.len(), 3);
    assert_eq!(p[1]["value"], json!(-((MON + 86_400 - 1) as f64)), "aggregate uses ac from the mirror");
    assert_eq!(p[2]["start"], json!(MON + 2 * 86_400));
}

#[test]
fn gap_invalid_and_inexact_responses_are_null_never_earlier_seed() {
    let s = MON + 600;
    let b: Vec<Value> = (0..20).map(|i| bar(s + i * 60 + 59)).collect();
    for page in [pg(vec![bar(MON + 59)], &[]), // later bar (gap at boundary)
                 pg(vec![bar(MON - 1)], &[MON - 1]), // invalid
                 pg(vec![], &[])] {                                           // empty (authoritative absence)
        let mut c = setup(json!(["utc_day"]), false, scope("1m", "source"), &b, &[]);
        let (a, _) = drive(&mut c, &|_| page.clone());
        assert_eq!(body(&a)["periods"][0]["value"], Value::Null, "{page}");
    }
    // Known-invalid boundary in demand: null without any lookup.
    let mut b2 = b.clone();
    b2.insert(0, bar(MON - 1));
    let mut c = setup(json!(["utc_day"]), false, scope("1m", "source"), &b2[1..], &[MON - 1]);
    let (a, seen) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert!(seen.is_empty());
    assert_eq!(body(&a)["periods"][0]["value"], Value::Null);
}

#[test]
fn late_response_after_invalidation_or_scope_or_revision_is_discarded() {
    let s = MON + 600;
    let b: Vec<Value> = (0..20).map(|i| bar(s + i * 60 + 59)).collect();
    // invalidation of the boundary while in flight
    let mut c = setup(json!(["utc_day"]), false, scope("1m", "source"), &b, &[]);
    let a = next(&mut c);
    assert_eq!(a["act"], "period");
    call(&mut c, json!({ "cmd": "invalidate", "times": [MON - 1] }));
    pdone(&mut c, &a, pg(vec![bar(MON - 1)], &[]));
    let (a2, seen) = drive(&mut c, &|t| { let _ = t; pg(vec![], &[]) });
    assert_eq!(seen, vec![MON - 1], "refetched after invalidation");
    assert_eq!(body(&a2)["periods"][0]["value"], Value::Null, "late stale value not used");
    // history revision (reseed) while in flight
    let mut c = setup(json!(["utc_day"]), false, scope("1m", "source"), &b, &[]);
    let a = next(&mut c);
    demand(&mut c, scope("1m", "source"), "s", 2, 2, &b, &[]);
    pdone(&mut c, &a, pg(vec![bar(MON - 1)], &[]));
    let (a2, seen) = drive(&mut c, &|t| { let mut x = bar(t); x["cvd_usdt"] = json!(7.0); pg(vec![x], &[]) });
    assert_eq!(seen, vec![MON - 1]);
    assert_eq!(body(&a2)["periods"][0]["value"], json!(7.0));
    // scope switch (selection revision) while in flight
    let mut c = setup(json!(["utc_day"]), false, scope("1m", "source"), &b, &[]);
    let a = next(&mut c);
    demand(&mut c, scope("1m", "aggregate"), "s2", 2, 2, &b, &[]);
    pdone(&mut c, &a, pg(vec![bar(MON - 1)], &[]));
    let mut seen = vec![];
    let fin = loop {
        let a = next(&mut c);
        match a["act"].as_str().unwrap() {
            "load" => { call(&mut c, json!({ "cmd": "done", "plugin": "a", "token": a["token"], "descriptor": { "live": false, "context": { "bars": 0, "periods": ["utc_day"] } } })); }
            "period" => { seen.push(a["time"].as_i64().unwrap()); pdone(&mut c, &a, pg(vec![bar(MON - 1)], &[])); }
            "again" => {}
            _ => break a,
        }
    };
    assert_eq!(seen, vec![MON - 1]);
    assert_eq!(body(&fin)["periods"][0]["value"], json!(-((MON - 1) as f64)), "aggregate field of the new scope");
}

#[test]
fn live_rollover_carries_next_period_from_mirror() {
    // 5m live across midnight: history then LiveInit, then append crossing.
    let s = MON + 86_400 - 20 * 300;
    let b: Vec<Value> = (0..19).map(|i| bar(s + i * 300 + 299)).collect();
    let mut c = setup(json!(["utc_day"]), true, scope("5m", "source"), &b, &[]);
    let (h, seen) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert_eq!(seen, vec![MON - 1]);
    finish(&mut c, &h);
    let (i, seen) = drive(&mut c, &|_| panic!("cached"));
    assert!(seen.is_empty());
    assert_eq!(i["op"], 2);
    assert_eq!(body(&i)["periods"], json!([{ "kind": "utc_day", "start": MON, "value": (MON - 1) as f64 }]));
    finish(&mut c, &i);
    let mut b2 = b.clone();
    b2.push(bar(s + 19 * 300 + 299)); // 23:59:59 boundary bar
    b2.push(bar(s + 20 * 300 + 299)); // first bar of Tuesday
    demand(&mut c, scope("5m", "source"), "s", 2, 1, &b2, &[]);
    let (u, seen) = drive(&mut c, &|_| panic!("boundary bar is in the mirror"));
    assert!(seen.is_empty());
    assert_eq!(u["op"], 3);
    let p = body(&u)["periods"].clone();
    assert_eq!(p, json!([
        { "kind": "utc_day", "start": MON, "value": (MON - 1) as f64 },
        { "kind": "utc_day", "start": MON + 86_400, "value": (MON + 86_400 - 1) as f64 },
    ]));
}

// ---------------------------------------------------------------- round 4
fn pending(c: &mut Coordinator) -> bool { call(c, json!({ "cmd": "pending", "plugin": "a" })) == json!(true) }
fn day_setup() -> (Coordinator, Vec<Value>) {
    let s = MON + 600;
    let b: Vec<Value> = (0..20).map(|i| bar(s + i * 60 + 59)).collect();
    (setup(json!(["utc_day"]), false, scope("1m", "source"), &b, &[]), b)
}

/// B1: every retryable failure (transport, timeout/unavailable, non-OK,
/// foreign epoch, malformed page, malformed exact row) is never cached and
/// never a null value; the plugin parks (`waiting`, not pending, no further
/// lookups however often it is polled) and the SAME key is refetched on the
/// next same-basis demand, then recovers the real value.
#[test]
fn retryable_failures_park_then_recover_on_next_same_basis_demand() {
    let mut bad_row = bar(MON - 1); bad_row.as_object_mut().unwrap().remove("po");
    for failure in [Value::Null, json!({ "unavailable": "timeout" }), json!({ "unavailable": "http 503" }),
                    json!({ "unavailable": "foreign_epoch" }), json!({ "bars": "x" }), json!({ "bars": [] }),
                    pg(vec![bad_row.clone()], &[]), json!(42)] {
        let (mut c, b) = day_setup();
        let a = next(&mut c);
        assert_eq!(a["act"], "period");
        let r = pdone(&mut c, &a, failure.clone());
        assert_eq!(r["more"], true);
        let w = next(&mut c);
        assert_eq!(w["act"], "idle", "{failure}: no compute with a fabricated null");
        assert!(w["events"].as_array().unwrap().iter().any(|e| e["state"] == "waiting" && e["code"] == "period_unavailable"), "{failure}");
        assert!(!pending(&mut c), "{failure}: parked => driver does not reschedule (no tight loop)");
        for _ in 0..5 { assert_eq!(next(&mut c)["act"], "idle", "{failure}: no retry storm on the same demand") }
        // ordinary same-basis tick (revision 2, history_revision 1, same scope)
        let mut b2 = b.clone(); b2.push(bar(MON + 600 + 20 * 60 + 59));
        demand(&mut c, scope("1m", "source"), "s", 2, 1, &b2, &[]);
        assert!(pending(&mut c));
        let (a2, seen) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
        assert_eq!(seen, vec![MON - 1], "{failure}: same key refetched after recovery");
        assert_eq!(body(&a2)["periods"][0]["value"], json!((MON - 1) as f64), "{failure}");
    }
}

/// A's RED case verbatim semantics (transport null then same-basis demand).
#[test]
fn a_r4_transport_failure_is_not_cached_as_authoritative_null() {
    let (mut c, b) = day_setup();
    let (a, seen) = drive(&mut c, &|_| Value::Null);
    assert_eq!(seen, vec![MON - 1]);
    assert_eq!(a["act"], "idle", "no compute with a fabricated null");
    let mut b2 = b.clone(); b2.push(bar(MON + 600 + 20 * 60 + 59));
    demand(&mut c, scope("1m", "source"), "s", 2, 1, &b2, &[]);
    let (a2, seen2) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert_eq!(seen2, vec![MON - 1], "transport failure must be retried, not cached as authoritative null");
    assert_eq!(body(&a2)["periods"][0]["value"], json!((MON - 1) as f64));
}

/// B2: a held request survives ordinary same-basis ticks (not starved, no
/// duplicate lookup while in flight) and its reply serves the LATEST demand.
#[test]
fn held_request_survives_ordinary_ticks_and_serves_latest_demand() {
    let (mut c, b) = day_setup();
    let a = next(&mut c);
    assert_eq!(a["act"], "period");
    let mut cur = b.clone();
    for k in 0..5 {
        cur.push(bar(MON + 600 + (20 + k) * 60 + 59));
        demand(&mut c, scope("1m", "source"), "s", 2 + k as u64, 1, &cur, &[]);
        assert_eq!(next(&mut c)["act"], "idle", "single in-flight lookup, no parallel duplicate");
    }
    // An unrelated canonical invalidation does not fence this boundary lookup.
    call(&mut c, json!({ "cmd": "invalidate", "times": [MON + 600 + 59] }));
    pdone(&mut c, &a, pg(vec![bar(MON - 1)], &[]));
    let (cmp, seen) = drive(&mut c, &|_| panic!("served by the held reply"));
    assert!(seen.is_empty());
    assert_eq!(body(&cmp)["periods"][0]["value"], json!((MON - 1) as f64));
    assert_eq!(body(&cmp)["bars"].as_array().unwrap().last().unwrap()["time"], json!(MON + 600 + 24 * 60 + 59), "latest demand");
}

/// B2: scope change while held: the late (or driver-aborted) reply is
/// discarded and the new scope proceeds; an `aborted` reply records nothing.
#[test]
fn obsolete_reply_after_scope_change_is_discarded_and_abort_records_nothing() {
    let (mut c, b) = day_setup();
    let a = next(&mut c);
    demand(&mut c, scope("1m", "source"), "s2", 2, 2, &b, &[]);
    pdone(&mut c, &a, json!({ "aborted": true }));
    let mut seen = vec![];
    let fin = loop {
        let a = next(&mut c);
        match a["act"].as_str().unwrap() {
            "load" => { call(&mut c, json!({ "cmd": "done", "plugin": "a", "token": a["token"], "descriptor": { "live": false, "context": { "bars": 0, "periods": ["utc_day"] } } })); }
            "period" => { assert_eq!(a["scope_key"], "s2"); seen.push(a["time"].as_i64().unwrap()); let mut x = bar(MON - 1); x["cvd_usdt"] = json!(5.0); pdone(&mut c, &a, pg(vec![x], &[])); }
            "again" => {}
            _ => break a,
        }
    };
    assert_eq!(seen, vec![MON - 1]);
    assert_eq!(body(&fin)["periods"][0]["value"], json!(5.0));
    // same basis: an aborted reply (e.g. lifecycle) re-plans with no park
    let (mut c, _) = day_setup();
    let a = next(&mut c);
    pdone(&mut c, &a, json!({ "aborted": true }));
    let (a2, seen) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert_eq!(seen, vec![MON - 1], "re-planned immediately, not parked");
    assert_eq!(body(&a2)["periods"][0]["value"], json!((MON - 1) as f64));
}

/// B3: a known-invalid boundary overrides a cached value; a stale exact row
/// arriving after that boundary was invalidated is discarded; after a repair
/// (invalidate + demand without the poison) a fresh valid lookup recovers.
#[test]
fn known_invalid_overrides_cache_stale_row_discarded_fresh_lookup_recovers() {
    let (mut c, b) = day_setup();
    let (a, _) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    finish(&mut c, &a);
    // invalidation of the boundary: in-flight-free path, demand carries poison
    call(&mut c, json!({ "cmd": "invalidate", "times": [MON - 1] }));
    demand(&mut c, scope("1m", "source"), "s", 2, 2, &b, &[MON - 1]);
    let (a, seen) = drive(&mut c, &|_| panic!("known invalid: no lookup"));
    assert!(seen.is_empty());
    assert_eq!(body(&a)["periods"][0]["value"], Value::Null, "known invalid wins");
    finish(&mut c, &a);
    // repair in progress: lookup issued; the boundary is invalidated again
    // while it is in flight => the old (stale) exact row is discarded.
    call(&mut c, json!({ "cmd": "invalidate", "times": [MON - 1] }));
    demand(&mut c, scope("1m", "source"), "s", 3, 3, &b, &[]);
    let a = next(&mut c);
    assert_eq!(a["act"], "period");
    call(&mut c, json!({ "cmd": "invalidate", "times": [MON - 1] }));
    let mut stale = bar(MON - 1); stale["cvd_usdt"] = json!(-999.0);
    pdone(&mut c, &a, pg(vec![stale], &[]));
    let (a2, seen) = drive(&mut c, &|t| { let mut x = bar(t); x["cvd_usdt"] = json!(11.0); pg(vec![x], &[]) });
    assert_eq!(seen, vec![MON - 1], "stale row discarded, fresh lookup");
    assert_eq!(body(&a2)["periods"][0]["value"], json!(11.0), "fresh valid lookup recovers");
    // A page that itself reports the boundary invalid caches absence, never the row.
    let (mut c, _) = day_setup();
    let (a, _) = drive(&mut c, &|t| pg(vec![bar(t)], &[t]));
    assert_eq!(body(&a)["periods"][0]["value"], Value::Null);
}

#[test]
fn large_legal_live_window_sends_only_output_periods() {
    // 1h, context 7000 (legal <= 8192): the live window spans ~294 UTC days,
    // more than MAX_PERIODS. Only output bars need baselines.
    let n = 7100i64;
    let b: Vec<Value> = (0..n).map(|i| bar(MON + i * 3600 + 3599)).collect();
    let mut c = Coordinator::new();
    call(&mut c, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }));
    let dm = |c: &mut Coordinator, rev: u64, b: &[Value]| call(c, json!({ "cmd": "demand", "scope": scope("1h", "source"), "scope_key": "s",
        "revision": rev, "history_revision": 1, "bars": b, "want_from_index": n as usize - 10, "want_to_index": b.len() }));
    dm(&mut c, 1, &b);
    let l = next(&mut c);
    call(&mut c, json!({ "cmd": "done", "plugin": "a", "token": l["token"], "descriptor": { "live": true, "context": { "bars": 7000, "periods": ["utc_day"] } } }));
    let (h, _) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert_eq!(h["op"], 1);
    finish(&mut c, &h);
    let (i, _) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert_eq!(i["op"], 2, "{i}");
    let p = body(&i)["periods"].as_array().unwrap().len();
    assert!(p <= cvd_indicator_sdk::MAX_PERIODS && p == 1, "LiveInit outputs one bar: {p} periods");
    finish(&mut c, &i);
    let mut b2 = b.clone();
    b2.push(bar(MON + n * 3600 + 3599));
    dm(&mut c, 2, &b2);
    let (u, _) = drive(&mut c, &|t| pg(vec![bar(t)], &[]));
    assert_eq!(u["op"], 3, "{u}");
    assert!(body(&u)["periods"].as_array().unwrap().len() <= 2);
}

/// Drive computes until idle; returns every compute's output times (in order).
fn run_all(c: &mut Coordinator) -> Vec<(Value, Vec<i64>)> {
    let mut outs = vec![];
    for _ in 0..64 {
        let (a, _) = drive(c, &|t| pg(vec![bar(t)], &[]));
        if a["act"] != "compute" { return outs }
        let b = body(&a);
        let p = b["periods"].as_array().map_or(0, |p| p.len());
        assert!(p <= cvd_indicator_sdk::MAX_PERIODS, "op {} carries {p} periods", a["op"]);
        let times: Vec<i64> = match b.get("bars") { Some(bs) => bs.as_array().unwrap()[b["output_from"].as_u64().unwrap_or(0) as usize..].iter().map(|x| x["time"].as_i64().unwrap()).collect(), None => vec![] };
        // Every output bar's day period is present (SDK admission).
        for t in if a["op"] == 2 { vec![*times.last().unwrap()] } else { times.clone() } {
            let s = t - (t.rem_euclid(86_400));
            assert!(b["periods"].as_array().unwrap().iter().any(|x| x["start"] == s), "missing period for {t}");
        }
        finish(c, &a);
        outs.push((a, times));
    }
    panic!("no quiescence (loop)");
}
fn days_1h(n: i64) -> Vec<Value> { (0..n).map(|i| bar(MON + i * 3600 + 3599)).collect() }

#[test]
fn history_over_max_periods_chunks_latest_first_with_exact_coverage() {
    // 1h, 300 UTC days requested: one History would carry 300 > MAX_PERIODS.
    let b = days_1h(300 * 24);
    let mut c = setup(json!(["utc_day"]), false, scope("1h", "source"), &b, &[]);
    let outs = run_all(&mut c);
    assert!(outs.len() >= 2, "bounded chunks");
    assert!(outs.iter().all(|(a, _)| a["op"] == 1));
    assert_eq!(*outs[0].1.last().unwrap(), b.last().unwrap()["time"].as_i64().unwrap(), "latest first");
    let mut all: Vec<i64> = outs.iter().flat_map(|(_, t)| t.clone()).collect();
    let k = all.len();
    all.sort(); all.dedup();
    assert_eq!(k, all.len(), "no overlapping chunks");
    let want: Vec<i64> = b.iter().map(|x| x["time"].as_i64().unwrap()).collect();
    assert_eq!(all, want, "exact coverage");
    assert_eq!(next(&mut c)["act"], "idle");
}

#[test]
fn older_page_over_max_periods_chunks_with_exact_coverage() {
    let b = days_1h(300 * 24 + 48);
    let mut c = setup(json!(["utc_day"]), false, scope("1h", "source"), &b, &[]);
    let t = |i: usize| b[i]["time"].as_i64().unwrap();
    call(&mut c, json!({ "cmd": "demand", "scope": scope("1h", "source"), "scope_key": "s", "revision": 1, "history_revision": 1, "bars": b,
        "want_from_index": b.len() - 48, "want_to_index": b.len(), "invalid_times": [],
        "older_ranges": [{ "from_index": 0, "to_index": b.len() - 48, "from": t(0), "to": t(b.len() - 49) }] }));
    let outs = run_all(&mut c);
    let mut all: Vec<i64> = outs.iter().flat_map(|(_, t)| t.clone()).collect();
    let k = all.len();
    all.sort(); all.dedup();
    assert_eq!(k, all.len(), "no overlap");
    assert_eq!(all, b.iter().map(|x| x["time"].as_i64().unwrap()).collect::<Vec<_>>(), "tail + chunked older page cover exactly");
    let i = call(&mut c, json!({ "cmd": "inspect", "plugin": "a" }));
    assert_eq!(i["olderDone"].as_array().unwrap().len(), 1, "{i}");
    assert_eq!(next(&mut c)["act"], "idle");
}

#[test]
fn live_catch_up_over_max_periods_chunks_then_inits() {
    let b = days_1h(300 * 24);
    let mut c = setup(json!(["utc_day"]), true, scope("1h", "source"), &b, &[]);
    let outs = run_all(&mut c);
    let ops: Vec<u64> = outs.iter().map(|(a, _)| a["op"].as_u64().unwrap()).collect();
    assert!(ops.len() >= 3 && ops[..ops.len() - 1].iter().all(|&o| o == 1) && *ops.last().unwrap() == 2, "{ops:?}");
    let mut all: Vec<i64> = outs[..outs.len() - 1].iter().flat_map(|(_, t)| t.clone()).collect();
    all.sort(); all.dedup();
    assert_eq!(all.len(), b.len(), "history chunks cover every bar before LiveInit");
    // A long hidden gap: > MAX_PERIODS days appended -> catch-up History is chunked too.
    let mut b2 = b.clone();
    b2.extend((300 * 24..600 * 24).map(|i| bar(MON + i * 3600 + 3599)));
    call(&mut c, json!({ "cmd": "demand", "scope": scope("1h", "source"), "scope_key": "s", "revision": 2, "history_revision": 1, "bars": b2,
        "want_from_index": 0, "want_to_index": b2.len(), "invalid_times": [] }));
    let outs = run_all(&mut c);
    let ops: Vec<u64> = outs.iter().map(|(a, _)| a["op"].as_u64().unwrap()).collect();
    assert_eq!(*ops.last().unwrap(), 2, "{ops:?}");
    let mut all: Vec<i64> = outs[..outs.len() - 1].iter().flat_map(|(_, t)| t.clone()).collect();
    all.sort(); all.dedup();
    let first_new = b2[300 * 24]["time"].as_i64().unwrap();
    assert!(all.iter().filter(|&&t| t >= first_new).count() >= 300 * 24 - 1, "catch-up covers the gap");
    assert_eq!(next(&mut c)["act"], "idle");
}


/// Content-valued chunk driver: value = the bar's `cvd_usdt`. `edit` runs
/// once, after the first completed chunk, with the next compute in flight.
fn run_cvd(c: &mut Coordinator, mut edit: Option<&mut dyn FnMut(&mut Coordinator)>) -> usize {
    let mut n = 0;
    for _ in 0..128 {
        let (a, _) = drive(c, &|t| pg(vec![bar(t)], &[]));
        if a["act"] != "compute" { return n }
        n += 1;
        if n == 2 { if let Some(f) = edit.take() { f(c) } }
        let b = body(&a);
        let p = b["periods"].as_array().map_or(0, |p| p.len());
        assert!(p <= cvd_indicator_sdk::MAX_PERIODS, "{p} periods");
        let bs = b["bars"].as_array().unwrap();
        let bs = if a["op"] == 2 { &bs[bs.len() - 1..] } else { &bs[b["output_from"].as_u64().unwrap_or(0) as usize..] };
        let times: Vec<i64> = bs.iter().map(|x| x["time"].as_i64().unwrap()).collect();
        let vals: Vec<Value> = bs.iter().map(|x| x["cvd_usdt"].clone()).collect();
        call(c, json!({ "cmd": "done", "plugin": "a", "token": a["token"], "output": { "times": times, "series": { "x": { "type": "line", "values": vals } } } }));
    }
    panic!("no quiescence");
}

#[test]
fn chunked_history_demand_change_between_chunks_is_exact() {
    let b = days_1h(300 * 24);
    let mut c = setup(json!(["utc_day"]), false, scope("1h", "source"), &b, &[]);
    // Second chunk in flight: an OLD bar (in a not-yet-computed chunk) and the
    // newest bar (in the completed first chunk) are both corrected.
    let mut b2 = b.clone();
    b2[10]["cvd_usdt"] = json!(-7.0);
    b2[300 * 24 - 1]["cvd_usdt"] = json!(-9.0);
    let bb = b2.clone();
    let mut f = move |c: &mut Coordinator| {
        call(c, json!({ "cmd": "invalidate", "times": [bb[10]["time"], bb[300 * 24 - 1]["time"]] }));
        demand(c, scope("1h", "source"), "s", 2, 1, &bb, &[]);
    };
    let n = run_cvd(&mut c, Some(&mut f));
    assert!(n >= 3, "restarted and chunked: {n}");
    let v = c.sched_values_json("a");
    let col = v["a/x|source"].as_object().unwrap();
    assert_eq!(col.len(), b2.len(), "exact coverage");
    for x in &b2 { assert_eq!(col.get(&x["time"].to_string()), Some(&x["cvd_usdt"]), "value at {}", x["time"]) }
    assert_eq!(next(&mut c)["act"], "idle");
}
