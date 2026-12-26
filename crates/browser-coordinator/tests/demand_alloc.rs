//! A demand's bars are handed to the scheduler, not copied on the way in.
//!
//! They are the largest thing the page ever sends: the whole cache on a full
//! demand, its newest part on a tail. Copying them held the cache three times
//! over for a moment (the parsed command, the copy, and the mirror being
//! replaced). The measurements use this test binary's own allocator.
use cvd_browser_coordinator::{ffi, Coordinator};
use serde_json::{json, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::Mutex;

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 { let live = LIVE.fetch_add(l.size(), Relaxed) + l.size(); PEAK.fetch_max(live, Relaxed); System.alloc(l) }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) { LIVE.fetch_sub(l.size(), Relaxed); System.dealloc(p, l) }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        if n > l.size() { let live = LIVE.fetch_add(n - l.size(), Relaxed) + n - l.size(); PEAK.fetch_max(live, Relaxed); } else { LIVE.fetch_sub(l.size() - n, Relaxed); }
        System.realloc(p, l, n)
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;
/// One process-wide counter: the tests of this file run one at a time.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
fn alone() -> std::sync::MutexGuard<'static, ()> { ONE_AT_A_TIME.lock().unwrap_or_else(|p| p.into_inner()) }
/// Most bytes allocated at once during `work`, above what was live before it.
fn peak_of<T>(work: impl FnOnce() -> T) -> (T, usize) {
    let before = LIVE.load(Relaxed);
    PEAK.store(before, Relaxed);
    let value = work();
    (value, PEAK.load(Relaxed) - before)
}

const F: [&str; 20] = ["po", "ph", "pl", "price_close", "apo", "aph", "apl", "apc", "cvd_usdt", "ac", "delta_usdt", "ad", "bvb", "abvb", "svb", "asvb", "buy_volume_usdt", "agb", "sell_volume_usdt", "ags"];
fn bar(t: i64, salt: f64) -> Value {
    let mut m = serde_json::Map::new();
    m.insert("time".into(), json!(t));
    for (i, f) in F.iter().enumerate() { m.insert((*f).into(), json!(i as f64 + salt + t as f64 / 60.0)); }
    m.insert("trades".into(), json!(3));
    Value::Object(m)
}
fn bars(from: i64, to: i64, salt: f64) -> Vec<Value> { (from..=to).map(|i| bar(i * 60, salt)).collect() }
fn scope() -> Value { json!({ "exchange": "binance", "market": "spot", "symbol": "BTCUSDT", "tf": "1m", "mode": "source" }) }
fn full(rev: u64, n: i64) -> Value {
    json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev, "history_revision": 1, "bars": bars(1, n, 0.0), "want_from_index": 0, "want_to_index": n })
}
/// The newest `k` bars again with other values, and `grow` new ones.
fn tail(rev: u64, n: i64, k: i64, grow: i64) -> Value {
    json!({ "cmd": "demand", "scope": scope(), "scope_key": "s", "revision": rev, "history_revision": 1, "tail": bars(n - k + 1, n + grow, 0.5), "len": n + grow, "want_from_index": 0, "want_to_index": n + grow })
}
/// The command as the page sends it, and the bytes its bar array takes once parsed.
fn wire(cmd: &Value, key: &str) -> (Vec<u8>, usize) {
    let before = LIVE.load(Relaxed);
    let tree: Value = serde_json::from_slice(&serde_json::to_vec(&cmd[key]).unwrap()).unwrap();
    let held = LIVE.load(Relaxed) - before;
    drop(tree);
    (serde_json::to_vec(cmd).unwrap(), held)
}
/// What the boundary did before: parse, give the scheduler a copy, drop the command.
fn by_copy(c: &mut Coordinator, input: &[u8]) -> Value {
    let cmd: Value = serde_json::from_slice(input).unwrap();
    ffi::dispatch(c, &cmd).unwrap()
}
fn ready(n: i64) -> Coordinator {
    let mut c = Coordinator::new();
    ffi::dispatch(&mut c, &json!({ "cmd": "plugins", "list": [{ "id": "p", "load_key": "k" }] })).unwrap();
    ffi::dispatch(&mut c, &full(1, n)).unwrap();
    c
}

#[test]
fn a_demand_costs_one_copy_of_its_bars_less_than_copying_them() {
    let _one = alone();
    const N: i64 = 5_000;
    for (name, key, cmd, start) in [
        ("first full demand", "bars", full(1, N), 0),
        ("full demand over a cache", "bars", full(2, N), N),
        ("tail of 2,000 changed and 500 new bars", "tail", tail(2, N, 2_000, 500), N),
    ] {
        let (input, tree) = wire(&cmd, key);
        let prepare = || if start == 0 { Coordinator::new() } else { ready(start) };
        let (mut copied, mut moved) = (prepare(), prepare());
        let (reply, copy_peak) = peak_of(|| by_copy(&mut copied, &input));
        let ((status, out), move_peak) = peak_of(|| ffi::call_bytes(&mut moved, &input));
        println!("{name}: bars {} KiB once parsed; peak by copy {} KiB, handed over {} KiB", tree / 1024, copy_peak / 1024, move_peak / 1024);
        assert_eq!((status, &reply["need_full"]), (0, &json!(false)), "{name}: applied");
        assert_eq!(serde_json::from_slice::<Value>(&out).unwrap(), reply, "{name}: the same reply");
        // One whole copy of the array is gone from the peak (and the reply
        // buffer of the measured path is included in it, to its disadvantage).
        assert!(tree > 1 << 20, "{name}: a large array: {tree}");
        assert!(copy_peak >= move_peak + tree * 9 / 10, "{name}: copy {copy_peak}, handed over {move_peak}, array {tree}");
        // And the two coordinators hold the same cache: every later reply is equal.
        for probe in [json!({ "cmd": "next", "plugin": "p" }), json!({ "cmd": "inspect", "plugin": "p" }), json!({ "cmd": "idle" })] {
            let bytes = serde_json::to_vec(&probe).unwrap();
            assert_eq!(ffi::call_bytes(&mut copied, &bytes), ffi::call_bytes(&mut moved, &bytes), "{name}: {probe}");
        }
    }
}

#[test]
fn a_caller_that_keeps_its_command_finds_it_unchanged_and_other_commands_keep_their_arrays() {
    let _one = alone();
    // `dispatch` is used with a command the caller still owns: nothing is taken from it.
    let mut c = ready(300);
    for cmd in [full(2, 300), tail(3, 300, 10, 2)] {
        let kept = cmd.clone();
        assert_eq!(ffi::dispatch(&mut c, &cmd).unwrap()["need_full"], json!(false));
        assert_eq!(cmd, kept);
    }
    // Only a demand's arrays are handed over. A tail without its length is
    // refused as before, by either path, and so is a command that is not a
    // demand but carries arrays under the same names.
    let mut no_len = tail(4, 302, 5, 1);
    no_len.as_object_mut().unwrap().remove("len");
    let other = json!({ "cmd": "live", "plugin": "p", "bars": bars(1, 3, 0.0), "tail": bars(1, 3, 0.0) });
    for cmd in [no_len, other] {
        let (mut a, mut b) = (ready(302), ready(302));
        let refused = ffi::dispatch(&mut a, &cmd).unwrap_err();
        let (status, out) = ffi::call_bytes(&mut b, &serde_json::to_vec(&cmd).unwrap());
        assert_eq!(status, 1);
        assert_eq!(serde_json::from_slice::<Value>(&out).unwrap(), serde_json::to_value(&refused).unwrap());
        let probe = serde_json::to_vec(&json!({ "cmd": "next", "plugin": "p" })).unwrap();
        assert_eq!(ffi::call_bytes(&mut a, &probe), ffi::call_bytes(&mut b, &probe), "the cache is as it was");
    }
}
