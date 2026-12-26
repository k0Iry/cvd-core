//! Compact accepted values (`sched::Cell`) and streamed replies (`sched::Reply`).
//!
//! The page must not be able to tell the difference: a cell has the JSON shape
//! `series_value_at` defines, and a reply written from typed diffs is byte for
//! byte the reply that used to be built as one JSON tree.
use cvd_browser_coordinator::sched::{series_value_at, Cell};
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
fn bars(n: i64) -> Vec<Value> { (1..=n).map(|i| bar(i * 60)).collect() }

#[test]
fn a_cell_has_the_json_shape_of_series_value_at() {
    // Float literals only: a stored number is a number, so an integer literal
    // would come back as the same number written as a float.
    let series = [
        json!({ "type": "line", "values": [0.0, null, 3.5, -0.0, "x", 1e300, -1e-300] }),
        json!({ "type": "histogram", "values": [1.25, null] }),
        json!({ "type": "dual_range", "upper": [0.0, 2.5, null, 4.0], "lower": [0.0, null, 1.0, -4.0] }),
        json!({ "type": "segmented_lines", "layers": [[0.5, 1.5, null], [null, 2.5], "x", []] }),
        json!({ "type": "segmented_lines", "layers": [] }),
        json!({ "type": "segmented_lines", "layers": null }),
        json!({ "type": "nope", "values": [1.0] }),
        Value::Null,
    ];
    for s in &series {
        for i in 0..9 {
            assert_eq!(Cell::at(s, i).map(|c| c.to_value()), series_value_at(s, i), "{s} at {i}");
            // The streamed form is the same bytes as the value form.
            if let Some(c) = Cell::at(s, i) { assert_eq!(serde_json::to_string(&c).unwrap(), serde_json::to_string(&c.to_value()).unwrap(), "{s} at {i}") }
        }
    }
    // Integer literals are the same numbers.
    assert_eq!(Cell::at(&json!({ "type": "line", "values": [7] }), 0), Some(Cell::Num(7.0)));
    assert_eq!(Cell::at(&json!({ "type": "dual_range", "upper": [2], "lower": [1] }), 0), Some(Cell::Pair(2.0, 1.0)));
    // -0 is kept, and equal to 0 as before.
    let Some(Cell::Num(z)) = Cell::at(&json!({ "type": "line", "values": [-0.0] }), 0) else { panic!("number") };
    assert_eq!(z.to_bits(), (-0.0f64).to_bits());
    assert_eq!(Cell::Num(-0.0), Cell::Num(0.0));
}

#[test]
fn absent_null_and_number_stay_three_different_things() {
    let s = json!({ "type": "line", "values": [1.0, null] });
    assert_eq!(Cell::at(&s, 0), Some(Cell::Num(1.0)));
    assert_eq!(Cell::at(&s, 1), Some(Cell::Null), "an explicit gap is a value");
    assert_eq!(Cell::at(&json!({ "type": "nope" }), 0), None, "no result at all");
    assert_ne!(Cell::Null, Cell::Num(0.0));
    // A layer that is null is not a layer that is zero, and null layers compare equal.
    let l = |v: Value| Cell::at(&json!({ "type": "segmented_lines", "layers": v }), 0).unwrap();
    assert_eq!(l(json!([[null], [1.0]])), l(json!([[null], [1.0]])));
    assert_ne!(l(json!([[null], [1.0]])), l(json!([[0.0], [1.0]])));
    assert_ne!(l(json!([[1.0]])), l(json!([[1.0], [null]])), "layer count is part of the value");
    assert_eq!(l(json!([[null], [1.0]])).to_value(), json!([null, 1.0]));
}

#[test]
fn a_cell_is_small() {
    // 24 bytes on 64-bit hosts and on wasm32: tag + two f64, or tag + boxed slice.
    assert!(std::mem::size_of::<Cell>() <= 24, "{}", std::mem::size_of::<Cell>());
    assert_eq!([Cell::Null.slots(), Cell::Num(1.0).slots(), Cell::Pair(1.0, 2.0).slots(), Cell::Layers(vec![1.0, f64::NAN, 3.0].into()).slots()], [1, 1, 2, 3]);
}

/// The same commands on two coordinators: one answered as a JSON tree (direct
/// callers), one through the WASM entry with streamed diffs.
fn both(a: &mut Coordinator, b: &mut Coordinator, cmd: Value, raw: Option<&Value>) -> Value {
    let mut tree_cmd = cmd.clone();
    if let Some(raw) = raw { tree_cmd["output"] = raw.clone() }
    let tree = ffi::dispatch(a, &tree_cmd).unwrap();
    let mut input = serde_json::to_vec(&cmd).unwrap();
    if let Some(raw) = raw { input.push(b'\n'); input.extend(serde_json::to_vec(raw).unwrap()) }
    let (status, bytes) = ffi::call_bytes(b, &input);
    assert_eq!(status, 0);
    assert_eq!(String::from_utf8(bytes).unwrap(), serde_json::to_string(&tree).unwrap(), "command {}", cmd["cmd"]);
    tree
}

#[test]
fn streamed_replies_are_byte_identical_to_the_json_tree() {
    let (mut a, mut b) = (Coordinator::new(), Coordinator::new());
    let scope = json!({ "exchange": "binance", "market": "spot", "symbol": "BTCUSDT", "tf": "1m", "mode": "source" });
    let demand = |rev: u64, hrev: u64, key: &str, n: i64| json!({ "cmd": "demand", "scope": scope, "scope_key": key, "revision": rev, "history_revision": hrev, "bars": bars(n), "want_from_index": 0, "want_to_index": n });
    both(&mut a, &mut b, json!({ "cmd": "plugins", "list": [{ "id": "a", "load_key": "k" }] }), None);
    both(&mut a, &mut b, demand(1, 1, "s", 120), None);
    let load = both(&mut a, &mut b, json!({ "cmd": "next", "plugin": "a" }), None);
    assert_eq!(load["act"], "load");
    both(&mut a, &mut b, json!({ "cmd": "done", "plugin": "a", "token": load["token"], "descriptor": { "live": false, "context": { "bars": 0 } } }), None);
    let h = both(&mut a, &mut b, json!({ "cmd": "next", "plugin": "a" }), None);
    let times: Vec<i64> = (1..=120).map(|i| i * 60).collect();
    let col = |k: f64| -> Vec<Value> { times.iter().enumerate().map(|(i, t)| if i % 7 == 3 { Value::Null } else { json!(*t as f64 * k + 0.25) }).collect() };
    // Every stored shape, with gaps, a zero, a negative zero and an integer literal.
    let mut line = col(1.0); line[0] = json!(0.0); line[1] = json!(-0.0); line[2] = json!(5);
    let frame = json!({ "times": times, "series": {
        "line": { "type": "line", "values": line }, "hist": { "type": "histogram", "values": col(-2.0) },
        "band": { "type": "dual_range", "upper": col(3.0), "lower": col(2.0) },
        "seg": { "type": "segmented_lines", "layers": [col(1.0), col(4.0), vec![Value::Null; 120]] } } });
    let r = both(&mut a, &mut b, json!({ "cmd": "done", "plugin": "a", "token": h["token"] }), Some(&frame));
    let view = r["events"].as_array().unwrap().iter().find(|e| e["ev"] == "result").expect("result")["view"].clone();
    assert_eq!(view["cols"].as_object().unwrap().len(), 4);
    assert_eq!(view["cols"]["a/band|source"]["set"].as_array().unwrap().len(), 120);
    assert_eq!(view["cols"]["a/band|source"]["set"][3][1], Value::Null, "a gap on either edge is one null");
    assert_eq!(view["cols"]["a/band|source"]["set"][0][1], json!({ "upper": 180.25, "lower": 120.25 }));
    assert_eq!(view["cols"]["a/seg|source"]["set"][0][1], json!([60.25, 240.25, null]));
    // A diff as the whole reply, a drop, and a scope change that clears everything.
    both(&mut a, &mut b, json!({ "cmd": "invalidate", "times": [3000, 3060] }), None);
    both(&mut a, &mut b, json!({ "cmd": "invalidate", "times": [] }), None);
    both(&mut a, &mut b, json!({ "cmd": "drop_values", "plugin": "a" }), None);
    both(&mut a, &mut b, demand(2, 2, "other", 60), None);
    // An unreadable output frame is the plugin's error, not a broken reply.
    let (status, bytes) = ffi::call_bytes(&mut b, b"{\"cmd\":\"running\"}\nnot json");
    assert_eq!((status, String::from_utf8(bytes).unwrap()), (0, "[\"a\"]".to_string()));
    let (status, bytes) = ffi::call_bytes(&mut b, b"not json");
    assert_eq!(status, 1);
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap()["code"], "bad_command");
}
