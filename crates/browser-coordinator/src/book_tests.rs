//! Book admission policy through the real FFI dispatcher.
use crate::ffi::dispatch;
use crate::Coordinator;
use serde_json::{json, Value};

fn call(c: &mut Coordinator, v: Value) -> Value {
    dispatch(c, &v).unwrap()
}
fn setup() -> Coordinator {
    let mut c = Coordinator::new();
    call(&mut c, json!({"cmd":"book_plugins","list":[{"id":"ob","load_key":"k1"}]}));
    call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/BTC"}));
    let r = call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k1"}));
    assert_eq!(r["actions"], json!([]), "no frame yet: no work");
    c
}
fn frame(c: &mut Coordinator, generation: u64, seq: u64, t: i64) -> Value {
    call(c, json!({"cmd":"book_frame","source":"binance/usdm/BTC","generation":generation,"seq":seq,"received_ms":t}))
}
fn done(c: &mut Coordinator, token: &Value, error: Option<&str>) -> Value {
    call(c, json!({"cmd":"book_done","plugin":"ob","token":token,"error":error}))
}
fn view(c: &mut Coordinator, now: i64) -> Value {
    call(c, json!({"cmd":"book_view","now_ms":now}))["plugins"][0].clone()
}

/// Feed faster than compute: output keeps advancing with bounded lag; each
/// accepted result carries the seq it was computed from; seq never regresses.
#[test]
fn faster_feed_does_not_starve_and_basis_is_truthful() {
    let mut c = setup();
    let mut tok = frame(&mut c, 1, 10, 1_000)["actions"][0]["token"].clone();
    let mut accepted = Vec::new();
    for k in 1..=20u64 {
        // Two frames arrive during each compute.
        assert_eq!(frame(&mut c, 1, 10 + 2 * k - 1, 1_000 + 100 * k as i64)["actions"], json!([]));
        assert_eq!(frame(&mut c, 1, 10 + 2 * k, 1_050 + 100 * k as i64)["actions"], json!([]));
        let r = done(&mut c, &tok, None);
        assert_eq!(r["admit"], true);
        let v = view(&mut c, 1_060 + 100 * k as i64);
        accepted.push(v["seq"].as_u64().unwrap());
        assert_eq!(v["state"], "updating", "a newer frame is being computed");
        tok = r["actions"][0]["token"].clone();
        assert_eq!(r["actions"][0]["seq"], 10 + 2 * k, "next compute uses the latest frame");
    }
    assert_eq!(accepted.len(), 20);
    assert!(accepted.windows(2).all(|w| w[0] < w[1]), "{accepted:?}");
    assert_eq!(accepted[0], 10);
    assert_eq!(*accepted.last().unwrap(), 10 + 2 * 19, "lag bounded to one compute");
}

/// Raw frames do not refresh an old result: age follows the computed basis.
#[test]
fn expired_result_is_not_refreshed_by_raw_frames() {
    let mut c = setup();
    let tok = frame(&mut c, 1, 10, 1_000)["actions"][0]["token"].clone();
    // Compute hangs; raw frames keep arriving.
    for k in 1..50 {
        frame(&mut c, 1, 10 + k, 1_000 + 100 * k as i64);
    }
    assert_eq!(view(&mut c, 6_500)["state"], "waiting");
    let r = done(&mut c, &tok, None);
    assert_eq!(view(&mut c, 6_000)["state"], "updating", "at the bound: not yet stale");
    let v = view(&mut c, 6_500);
    assert_eq!((v["state"].as_str(), v["seq"].as_u64(), v["age_ms"].as_i64()), (Some("stale"), Some(10), Some(5_500)));
    // More raw frames still do not refresh it.
    frame(&mut c, 1, 100, 6_500);
    assert_eq!(view(&mut c, 6_500)["seq"], 10);
    // The already-planned next compute uses the latest frame seen at completion.
    assert_eq!(r["actions"][0]["seq"], 59);
    let r = done(&mut c, &r["actions"][0]["token"].clone(), None);
    let v = view(&mut c, 6_000);
    assert_eq!((v["state"].as_str(), v["seq"].as_u64()), (Some("updating"), Some(59)));
    done(&mut c, &r["actions"][0]["token"].clone(), None);
    let v = view(&mut c, 6_100);
    assert_eq!((v["state"].as_str(), v["seq"].as_u64()), (Some("live"), Some(100)));
}

/// Late success AND late error during source switch / resync / reconnect are fenced.
#[test]
fn late_completions_fenced_by_basis() {
    for kind in ["source", "withdraw", "resync"] {
        for err in [None, Some("plugin_error"), Some("worker_crashed")] {
            let mut c = setup();
            let tok = frame(&mut c, 1, 10, 1_000)["actions"][0]["token"].clone();
            match kind {
                "source" => {
                    call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/ETH"}));
                }
                "withdraw" => {
                    call(&mut c, json!({"cmd":"book_withdraw"}));
                }
                _ => {
                    frame(&mut c, 2, 5, 1_100);
                }
            }
            let r = done(&mut c, &tok, err);
            assert_eq!(r["admit"], false, "{kind} {err:?}");
            let v = view(&mut c, 1_200);
            assert!(v["fault"].is_null() && v["seq"].is_null(), "{kind} {err:?}: {v}");
            if kind == "resync" {
                // Pending new-generation frame is computed next.
                assert_eq!(r["actions"][0]["seq"], 5, "{kind} {err:?}");
            }
        }
    }
}

/// Disabled / replaced / reloaded identities fence old completions; stale
/// tokens never admit; params edit (reload) recovers a recoverable fault.
#[test]
fn identity_lifecycle_and_param_recovery() {
    let mut c = setup();
    let tok = frame(&mut c, 1, 10, 1_000)["actions"][0]["token"].clone();
    // Params edit => new load_key: old in-flight fenced.
    let r = call(&mut c, json!({"cmd":"book_plugins","list":[{"id":"ob","load_key":"k2"}]}));
    assert_eq!(r["start"], json!(["ob"]));
    assert_eq!(done(&mut c, &tok, None)["admit"], false);
    let a = call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k2"}));
    let t2 = a["actions"][0]["token"].clone();
    // Invalid group: recoverable fault, visible; retries on newer frames.
    assert_eq!(done(&mut c, &t2, Some("plugin_error"))["admit"], true);
    assert_eq!(view(&mut c, 1_100)["state"], "fault");
    let t3 = frame(&mut c, 1, 11, 1_100)["actions"][0]["token"].clone();
    assert!(t3.is_u64(), "recoverable fault still plans newer frames");
    // Edit params again: old token fenced, new load succeeds.
    call(&mut c, json!({"cmd":"book_plugins","list":[{"id":"ob","load_key":"k3"}]}));
    assert_eq!(done(&mut c, &t3, Some("plugin_error"))["admit"], false);
    let t4 = call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k3"}))["actions"][0]["token"].clone();
    assert_eq!(done(&mut c, &t4, None)["admit"], true);
    assert_eq!(view(&mut c, 1_200)["state"], "live");
    // Stale load ack of an old key is ignored.
    assert_eq!(call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k2"}))["admit"], false);
    // Fatal error: not ready until reload.
    let t5 = frame(&mut c, 1, 12, 1_200)["actions"][0]["token"].clone();
    done(&mut c, &t5, Some("worker_crashed"));
    assert_eq!(frame(&mut c, 1, 13, 1_300)["actions"], json!([]));
    // Disable: identity removed, completions fenced, view empty.
    call(&mut c, json!({"cmd":"book_plugins","list":[]}));
    assert_eq!(done(&mut c, &t5, None)["admit"], false);
    assert_eq!(call(&mut c, json!({"cmd":"book_view","now_ms":0}))["plugins"], json!([]));
}

/// Frames for another source or regressing seq are not admitted.
#[test]
fn foreign_and_regressing_frames_rejected() {
    let mut c = setup();
    let r = call(&mut c, json!({"cmd":"book_frame","source":"binance/usdm/ETH","generation":1,"seq":1,"received_ms":1}));
    assert_eq!(r["admit"], false);
    frame(&mut c, 1, 10, 1_000);
    assert_eq!(frame(&mut c, 1, 9, 1_001)["admit"], false);
    assert_eq!(frame(&mut c, 1, 10, 1_001)["admit"], false);
}

fn done_pub(c: &mut Coordinator, token: &Value, error: &str, public: &str) -> Value {
    call(c, json!({"cmd":"book_done","plugin":"ob","token":token,"error":error,"public_code":public}))
}

/// Closure §2 C2-NEW-01: the plugin's allowlisted public classification
/// survives as a fixed actionable hint; arbitrary text never does; the outer
/// transport code still decides recoverability.
#[test]
fn safe_public_classification_and_fixed_hint() {
    let mut c = setup();
    let tok = frame(&mut c, 1, 10, 1_000)["actions"][0]["token"].clone();
    assert_eq!(done_pub(&mut c, &tok, "plugin_error", "invalid_params")["admit"], true);
    let v = view(&mut c, 1_010);
    assert_eq!((v["state"].clone(), v["fault"].clone(), v["public_code"].clone()), (json!("fault"), json!("plugin_error"), json!("invalid_params")));
    assert_eq!(v["hint"], "parameters rejected — edit parameters");
    assert_eq!(v["fatal"], false, "invalid_params stays recoverable");
    // Recoverable: the next frame is still planned for the same Worker.
    let tok = frame(&mut c, 1, 11, 1_100)["actions"][0]["token"].clone();
    assert!(tok.is_u64());
    // Non-allowlisted / arbitrary plugin text is dropped, never displayed.
    done_pub(&mut c, &tok, "plugin_error", "/home/x/secret: stack trace");
    let v = view(&mut c, 1_110);
    assert_eq!((v["public_code"].clone(), v["hint"].clone()), (Value::Null, json!("plugin_error")));
}

/// Closure §2 C2-NEW-02: a previously ACCEPTED recoverable fault is withdrawn
/// with its basis (source switch, non-live withdrawal, new generation) before
/// any new result; a fatal Worker/load fault stays visible; a parameter edit
/// (new load_key) recovers.
#[test]
fn accepted_recoverable_fault_is_basis_bound_and_fatal_stays() {
    for withdraw in ["source", "withdraw", "generation"] {
        let mut c = setup();
        let tok = frame(&mut c, 1, 10, 1_000)["actions"][0]["token"].clone();
        done_pub(&mut c, &tok, "plugin_error", "invalid_params");
        assert_eq!(view(&mut c, 1_010)["state"], "fault");
        match withdraw {
            "source" => {
                call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/ETH"}));
            }
            "withdraw" => {
                call(&mut c, json!({"cmd":"book_withdraw"}));
            }
            _ => {
                // New exchange generation; its compute is still in flight.
                assert!(frame(&mut c, 2, 1, 1_200)["actions"][0]["token"].is_u64());
            }
        }
        let v = view(&mut c, 1_300);
        assert_eq!(v["fault"], Value::Null, "{withdraw}: old-basis fault must not label the new basis");
        assert_eq!(v["hint"], Value::Null, "{withdraw}");
        assert_eq!(v["state"], "waiting", "{withdraw}: awaiting new data, not starting/fault");
    }
    // Fatal Worker fault survives every withdrawal and is never shown as starting.
    let mut c = setup();
    let tok = frame(&mut c, 1, 10, 1_000)["actions"][0]["token"].clone();
    done(&mut c, &tok, Some("worker_crashed"));
    call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/ETH"}));
    call(&mut c, json!({"cmd":"book_withdraw"}));
    let v = view(&mut c, 1_100);
    assert_eq!((v["state"].clone(), v["fault"].clone(), v["fatal"].clone()), (json!("fault"), json!("worker_crashed"), json!(true)));
    // Fatal load failure likewise.
    call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k1","ok":false,"error":"load_failed"}));
    call(&mut c, json!({"cmd":"book_withdraw"}));
    assert_eq!(view(&mut c, 1_200)["fatal"], true);
    // Parameter edit = new load_key identity: fault gone, recovers on load.
    call(&mut c, json!({"cmd":"book_plugins","list":[{"id":"ob","load_key":"k2"}]}));
    call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k2"}));
    call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/BTC"}));
    let tok = frame(&mut c, 1, 20, 2_000)["actions"][0]["token"].clone();
    assert_eq!(done(&mut c, &tok, None)["admit"], true);
    let v = view(&mut c, 2_010);
    assert_eq!((v["state"].clone(), v["fault"].clone()), (json!("live"), Value::Null));
}

// ---------------------------------------------------------------- tick metadata

fn tick_setup() -> Coordinator {
    let mut c = Coordinator::new();
    call(&mut c, json!({"cmd":"book_plugins","list":[{"id":"ob","load_key":"k1","requires":["tick_size"]}]}));
    call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/BTC"}));
    call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k1"}));
    c
}
fn mframe(c: &mut Coordinator, src: &str, seq: u64, t: i64, meta: Value) -> Value {
    call(c, json!({"cmd":"book_frame","source":src,"generation":1,"seq":seq,"received_ms":t,"meta":meta}))
}

/// A plugin whose selected option needs tick metadata is never computed on a
/// frame lacking it (no fallback result under that option's label); it shows
/// `unavailable` with the missing field, then computes once metadata arrives.
#[test]
fn unmet_tick_requirement_withholds_compute_without_fallback() {
    let mut c = tick_setup();
    let r = mframe(&mut c, "binance/usdm/BTC", 10, 1_000, json!([]));
    assert_eq!(r["admit"], true);
    assert_eq!(r["actions"], json!([]), "no compute without tick_size");
    let v = view(&mut c, 1_000);
    assert_eq!(v["state"], "unavailable");
    assert_eq!(v["missing"], json!(["tick_size"]));
    assert_eq!(v["token"], Value::Null);
    // Old frames without the `meta` key (old JS) are treated as no metadata.
    let r = call(&mut c, json!({"cmd":"book_frame","source":"binance/usdm/BTC","generation":1,"seq":11,"received_ms":1_050}));
    assert_eq!(r["actions"], json!([]));
    let r = mframe(&mut c, "binance/usdm/BTC", 12, 1_100, json!(["tick_size"]));
    let tok = r["actions"][0]["token"].clone();
    assert!(tok.is_u64(), "metadata present: compute planned");
    assert_eq!(done(&mut c, &tok, None)["admit"], true);
    assert_eq!(view(&mut c, 1_150)["state"], "live");
    // Metadata withdrawn (tier change judged non-uniform / refresh expired):
    // the result computed with a tick is withdrawn, not kept as a fallback.
    mframe(&mut c, "binance/usdm/BTC", 13, 1_200, json!([]));
    let v = view(&mut c, 1_200);
    assert_eq!(v["state"], "unavailable");
    assert_eq!(v["token"], Value::Null);
}

/// In-flight compute planned with metadata completes after metadata vanished:
/// fenced, nothing shown.
#[test]
fn completion_after_metadata_loss_is_not_shown() {
    let mut c = tick_setup();
    let tok = mframe(&mut c, "binance/usdm/BTC", 10, 1_000, json!(["tick_size"]))["actions"][0]["token"].clone();
    mframe(&mut c, "binance/usdm/BTC", 11, 1_050, json!([]));
    let r = done(&mut c, &tok, None);
    assert_eq!(r["admit"], false, "result for a tick the current frame no longer has is not shown");
    assert_eq!(view(&mut c, 1_060)["state"], "unavailable");
}

/// Source switch: old-source metadata/frames never satisfy the new source.
#[test]
fn source_switch_does_not_reuse_old_metadata() {
    let mut c = tick_setup();
    let tok = mframe(&mut c, "binance/usdm/BTC", 10, 1_000, json!(["tick_size"]))["actions"][0]["token"].clone();
    call(&mut c, json!({"cmd":"book_source","source":"coinbase/spot/BTC"}));
    // Delayed old-source frame with metadata: fenced by source.
    assert_eq!(mframe(&mut c, "binance/usdm/BTC", 11, 1_100, json!(["tick_size"]))["admit"], false);
    assert_eq!(done(&mut c, &tok, None)["admit"], false, "old-source completion fenced");
    let r = mframe(&mut c, "coinbase/spot/BTC", 1, 1_200, json!([]));
    assert_eq!(r["actions"], json!([]));
    assert_eq!(view(&mut c, 1_200)["state"], "unavailable");
}

/// Plugins with no requirement (old modules / raw option) are unaffected.
#[test]
fn no_requirement_is_unaffected_by_missing_metadata() {
    let mut c = setup();
    let r = mframe(&mut c, "binance/usdm/BTC", 10, 1_000, json!([]));
    assert!(r["actions"][0]["token"].is_u64());
}

#[test]
fn malformed_requirement_lists_are_rejected() {
    let mut c = Coordinator::new();
    assert!(dispatch(&mut c, &json!({"cmd":"book_plugins","list":[{"id":"ob","load_key":"k","requires":"tick_size"}]})).is_err());
    call(&mut c, json!({"cmd":"book_plugins","list":[{"id":"ob","load_key":"k"}]}));
    call(&mut c, json!({"cmd":"book_source","source":"s"}));
    assert!(dispatch(&mut c, &json!({"cmd":"book_frame","source":"s","generation":1,"seq":1,"received_ms":1,"meta":[1]})).is_err());
}

/// `approve` derives the requirement from descriptor + approved params.
#[test]
fn approve_reports_book_requirements() {
    let d = json!({"id":"t","version":"1","name":"t","abi":1,
        "context":{"bars":0,"book":["tick_size"],"book_requires":{"group":{"5_ticks":["tick_size"]}}},
        "params":[{"key":"group","type":"choice","default":"5_ticks","options":["raw","5_ticks"]}],
        "inputs":["order_book"],"outputs":[{"key":"o","pane":"separate","type":"price_levels"}],"live":false});
    assert_eq!(crate::approve(&d, &json!({}), false).unwrap()["book_requires"], json!(["tick_size"]));
    assert_eq!(crate::approve(&d, &json!({"group":"raw"}), true).unwrap()["book_requires"], json!([]));
    // Lenient restore keeps a configured 5_ticks (never rewritten to a fallback).
    let a = crate::approve(&d, &json!({"group":"5_ticks"}), false).unwrap();
    assert_eq!(a["params"]["group"], "5_ticks");
}

// ---------------------------------------------------------------- delta base

fn done_for(c: &mut Coordinator, plugin: &str, token: &Value, error: Option<&str>) -> Value {
    call(c, json!({"cmd":"book_done","plugin":plugin,"token":token,"error":error}))
}
/// The single planned action of a response.
fn only(r: &Value) -> Value {
    assert_eq!(r["actions"].as_array().map(Vec::len), Some(1), "{r}");
    r["actions"][0].clone()
}
/// The key is omitted (not null) when there is no eligible base.
fn assert_no_base(a: &Value, why: &str) {
    assert!(a["token"].is_u64(), "{why}: {a}");
    assert!(a.get("base_token").is_none(), "{why}: {a}");
}
/// Plugin with seq 10 accepted; returns its token.
fn accepted_at_10(c: &mut Coordinator) -> Value {
    let a = only(&frame(c, 1, 10, 1_000));
    assert_no_base(&a, "first compute");
    assert_eq!(done(c, &a["token"], None)["admit"], true);
    a["token"].clone()
}

/// Frames skipped while busy never become a base: the next action names the
/// accepted compute and targets the latest frame.
#[test]
fn base_token_is_last_accepted_across_busy_skips() {
    let mut c = setup();
    let mut base = accepted_at_10(&mut c);
    let mut act = only(&frame(&mut c, 1, 11, 1_100));
    for k in 0..5u64 {
        assert_eq!(act["base_token"], base);
        assert_eq!(frame(&mut c, 1, 12 + 3 * k, 1_200)["actions"], json!([]));
        assert_eq!(frame(&mut c, 1, 13 + 3 * k, 1_200)["actions"], json!([]));
        assert_eq!(frame(&mut c, 1, 14 + 3 * k, 1_200)["actions"], json!([]));
        let r = done(&mut c, &act["token"], None);
        assert_eq!(r["admit"], true);
        base = act["token"].clone();
        act = only(&r);
        assert_eq!(act["seq"], 14 + 3 * k);
    }
    // A wrong-token completion changes neither the in-flight compute nor its base.
    assert_eq!(done(&mut c, &base, Some("plugin_error"))["admit"], false);
    assert_eq!(done(&mut c, &act["token"], None)["admit"], true);
    assert_eq!(only(&frame(&mut c, 1, 99, 1_300))["base_token"], act["token"]);
}

/// Reload, withdrawal, source switch and new generation all require a full
/// compute, after which bases resume.
#[test]
fn base_token_absent_after_reset_until_next_accept() {
    for kind in ["reload", "params", "withdraw", "source", "generation"] {
        let mut c = setup();
        accepted_at_10(&mut c);
        let mut generation = 1;
        match kind {
            "reload" => {
                let r = call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k1"}));
                assert_eq!(r["actions"], json!([]), "latest frame already accepted");
                assert_eq!(view(&mut c, 1_050)["seq"], 10, "display is unaffected by the lost base");
            }
            "params" => {
                call(&mut c, json!({"cmd":"book_plugins","list":[{"id":"ob","load_key":"k2"}]}));
                let r = call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k2"}));
                let a = only(&r);
                assert_no_base(&a, "new identity");
                assert_eq!(done(&mut c, &a["token"], Some("superseded"))["admit"], false);
            }
            "withdraw" => {
                call(&mut c, json!({"cmd":"book_withdraw"}));
            }
            "source" => {
                call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/ETH"}));
                call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/BTC"}));
            }
            _ => generation = 2,
        }
        let a = only(&frame(&mut c, generation, 11, 1_100));
        assert_no_base(&a, kind);
        assert_eq!(done(&mut c, &a["token"], None)["admit"], true, "{kind}");
        assert_eq!(only(&frame(&mut c, generation, 12, 1_200))["base_token"], a["token"], "{kind}");
    }
}

/// Reload while a compute is in flight: the replacement Worker has no book.
#[test]
fn base_token_absent_when_reloaded_mid_compute() {
    let mut c = setup();
    accepted_at_10(&mut c);
    let old = only(&frame(&mut c, 1, 11, 1_100));
    let a = only(&call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k1"})));
    assert_no_base(&a, "replacement Worker");
    assert_eq!(done(&mut c, &old["token"], None)["admit"], false);
    assert_eq!(done(&mut c, &a["token"], None)["admit"], true);
    assert_eq!(only(&frame(&mut c, 1, 12, 1_200))["base_token"], a["token"]);
}

/// Any error, and a superseded compute whose Worker state is unknown, drops
/// the base; superseding keeps the earlier result displayed as before.
#[test]
fn base_token_absent_after_fault_or_supersede() {
    for err in ["plugin_error", "invalid_input", "busy", "superseded", "worker_crashed"] {
        let mut c = setup();
        let first = accepted_at_10(&mut c);
        let a = only(&frame(&mut c, 1, 11, 1_100));
        assert_eq!(a["base_token"], first);
        assert_eq!(frame(&mut c, 1, 12, 1_200)["actions"], json!([]));
        let r = done(&mut c, &a["token"], Some(err));
        let next = if err == "worker_crashed" {
            assert_eq!(r["actions"], json!([]));
            only(&call(&mut c, json!({"cmd":"book_loaded","plugin":"ob","load_key":"k1"})))
        } else {
            only(&r)
        };
        assert_no_base(&next, err);
        if err == "superseded" {
            assert_eq!(view(&mut c, 1_250)["token"], first, "earlier result stays displayed");
        }
        assert_eq!(done(&mut c, &next["token"], None)["admit"], true);
        assert_eq!(only(&frame(&mut c, 1, 13, 1_300))["base_token"], next["token"], "{err}");
    }
}

/// A fenced success may have advanced the Worker: neither it nor the older
/// accepted result is a base afterwards.
#[test]
fn base_token_absent_after_stale_completion() {
    for kind in ["withdraw", "generation"] {
        let mut c = setup();
        accepted_at_10(&mut c);
        let a = only(&frame(&mut c, 1, 11, 1_100));
        let generation = if kind == "withdraw" {
            call(&mut c, json!({"cmd":"book_withdraw"}));
            1
        } else {
            2
        };
        assert_eq!(frame(&mut c, generation, 12, 1_200)["actions"], json!([]));
        let r = done(&mut c, &a["token"], None);
        assert_eq!(r["admit"], false, "{kind}");
        assert_no_base(&only(&r), kind);
    }
}

/// Required metadata lost, both while idle and during a compute.
#[test]
fn base_token_absent_after_missing_required_metadata() {
    const SRC: &str = "binance/usdm/BTC";
    for busy in [false, true] {
        let mut c = tick_setup();
        let a = only(&mframe(&mut c, SRC, 10, 1_000, json!(["tick_size"])));
        assert_eq!(done(&mut c, &a["token"], None)["admit"], true);
        if busy {
            let b = only(&mframe(&mut c, SRC, 11, 1_100, json!(["tick_size"])));
            assert_eq!(b["base_token"], a["token"]);
            assert_eq!(mframe(&mut c, SRC, 12, 1_200, json!([]))["actions"], json!([]));
            let r = done(&mut c, &b["token"], None);
            assert_eq!((r["admit"].clone(), r["actions"].clone()), (json!(false), json!([])));
        } else {
            assert_eq!(mframe(&mut c, SRC, 12, 1_200, json!([]))["actions"], json!([]));
        }
        let n = only(&mframe(&mut c, SRC, 13, 1_300, json!(["tick_size"])));
        assert_no_base(&n, "metadata returned");
        assert_eq!(done(&mut c, &n["token"], None)["admit"], true);
        assert_eq!(only(&mframe(&mut c, SRC, 14, 1_400, json!(["tick_size"])))["base_token"], n["token"]);
    }
}

/// Bases are per plugin: a slow plugin keeps its older base, and one plugin's
/// fault or reload never affects the other's.
#[test]
fn base_tokens_are_independent_per_plugin() {
    let mut c = Coordinator::new();
    call(&mut c, json!({"cmd":"book_plugins","list":[{"id":"a","load_key":"k"},{"id":"b","load_key":"k"}]}));
    call(&mut c, json!({"cmd":"book_source","source":"binance/usdm/BTC"}));
    call(&mut c, json!({"cmd":"book_loaded","plugin":"a","load_key":"k"}));
    call(&mut c, json!({"cmd":"book_loaded","plugin":"b","load_key":"k"}));
    let r = frame(&mut c, 1, 10, 1_000);
    let (a1, b1) = (r["actions"][0].clone(), r["actions"][1].clone());
    assert_eq!((a1["plugin"].clone(), b1["plugin"].clone()), (json!("a"), json!("b")));
    assert_no_base(&a1, "a first");
    assert_no_base(&b1, "b first");
    done_for(&mut c, "a", &a1["token"], None);
    // b still busy on 10: only a is planned, on its own base.
    let a2 = only(&frame(&mut c, 1, 11, 1_100));
    assert_eq!((a2["plugin"].clone(), a2["base_token"].clone()), (json!("a"), a1["token"].clone()));
    done_for(&mut c, "a", &a2["token"], None);
    let b2 = only(&done_for(&mut c, "b", &b1["token"], None));
    assert_eq!((b2["seq"].clone(), b2["base_token"].clone()), (json!(11), b1["token"].clone()));
    // b faults: b restarts from a full book, a keeps its base.
    done_for(&mut c, "b", &b2["token"], Some("plugin_error"));
    let r = frame(&mut c, 1, 12, 1_200);
    let (a3, b3) = (r["actions"][0].clone(), r["actions"][1].clone());
    assert_eq!(a3["base_token"], a2["token"]);
    assert_no_base(&b3, "b after fault");
    done_for(&mut c, "a", &a3["token"], None);
    done_for(&mut c, "b", &b3["token"], None);
    // a reloads: only a loses its base.
    call(&mut c, json!({"cmd":"book_loaded","plugin":"a","load_key":"k"}));
    let r = frame(&mut c, 1, 13, 1_300);
    assert_no_base(&r["actions"][0], "a after reload");
    assert_eq!(r["actions"][1]["base_token"], b3["token"]);
}
