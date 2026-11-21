//! Opt-in instrument tick metadata for book plugins: exact decimal admission,
//! descriptor opt-in/requirements, and wire compatibility with pre-tick
//! (possibly strict) decoders.
use cvd_indicator_sdk::book::*;
use cvd_indicator_sdk::*;
use serde::Deserialize;

#[path = "book.rs"]
#[allow(dead_code)]
mod base;

fn tick_desc() -> Descriptor {
    let mut d = base::book_desc();
    d.params = vec![ParamSpec {
        key: "group".into(),
        label: String::new(),
        kind: ParamKind::Choice {
            default: "5_ticks".into(),
            options: vec!["raw".into(), "5_ticks".into(), "10_ticks".into()],
        },
    }];
    d.context.book = vec![BookMetaField::TickSize];
    d.context.book_requires = [(
        "group".to_string(),
        [
            ("5_ticks".to_string(), vec![BookMetaField::TickSize]),
            ("10_ticks".to_string(), vec![BookMetaField::TickSize]),
        ]
        .into(),
    )]
    .into();
    d
}

#[test]
fn tick_size_is_exact_positive_decimal() {
    for ok in ["0.1", "0.01", "1", "10", "0.00000001", "0.50"] {
        assert!(valid_tick_size(ok), "{ok}");
    }
    for bad in ["", "0", "0.0", "-0.1", "+1", "1e-2", "0.1.1", ".1", "1.", " 0.1", "NaN", "inf", "0x1", &"1".repeat(33)]
    {
        assert!(!valid_tick_size(bad), "{bad:?}");
    }
    let mut s = base::snapshot();
    s.tick_size = Some("0.1".into());
    s.check().unwrap();
    assert_eq!(s.tick_size_f64(), Some(0.1));
    s.tick_size = Some("1e-1".into());
    assert_eq!(s.check().unwrap_err().code, codes::INVALID_INPUT);
}

#[test]
fn descriptor_opt_in_and_requirements() {
    let d = tick_desc();
    d.validate().unwrap();
    let p = resolve_params(&d, b"{}").unwrap();
    assert_eq!(d.book_requirements(&p), vec![BookMetaField::TickSize], "default 5_ticks needs tick_size");
    let raw = resolve_params(&d, br#"{"group":"raw"}"#).unwrap();
    assert!(d.book_requirements(&raw).is_empty());
    // JSON shape (frozen contract).
    let v = serde_json::to_value(&d).unwrap();
    assert_eq!(v["context"]["book"], serde_json::json!(["tick_size"]));
    assert_eq!(v["context"]["book_requires"]["group"]["10_ticks"], serde_json::json!(["tick_size"]));
    // Old descriptors serialize without the new keys.
    let old = serde_json::to_value(base::book_desc()).unwrap();
    assert!(old["context"].get("book").is_none() && old["context"].get("book_requires").is_none());

    let mut x = tick_desc();
    x.context.book.clear();
    assert!(x.validate().is_err(), "requires undeclared metadata");
    let mut x = tick_desc();
    x.context.book_requires.get_mut("group").unwrap().insert("nope".into(), vec![BookMetaField::TickSize]);
    assert!(x.validate().is_err(), "unknown option");
    let mut x = tick_desc();
    x.context.book_requires.insert("missing".into(), Default::default());
    assert!(x.validate().is_err(), "unknown param");
    let mut x = tick_desc();
    x.context.book.push(BookMetaField::TickSize);
    assert!(x.validate().is_err(), "duplicate");
    let mut x = tick_desc();
    x.inputs = vec![InputField::Price];
    x.outputs[0].kind = OutputKind::Line;
    x.live = true;
    x.context.book_requires.clear();
    assert!(x.validate().is_err(), "bar descriptor cannot declare book metadata");
}

#[test]
fn undeclared_tick_size_is_refused() {
    let mut s = base::snapshot();
    check_book_meta(&[], &s).unwrap();
    s.tick_size = Some("0.1".into());
    assert_eq!(check_book_meta(&[], &s).unwrap_err().code, codes::INVALID_INPUT);
    check_book_meta(&[BookMetaField::TickSize], &s).unwrap();
}

/// Exact pre-tick BookSnapshot shape, decoded STRICTLY (worst-case old module).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[allow(dead_code)]
struct OldStrict {
    source: BookSource,
    base: String,
    quote: String,
    generation: u64,
    seq: u64,
    exchange_time_ms: i64,
    bids: Vec<[f64; 2]>,
    asks: Vec<[f64; 2]>,
    coverage: BookCoverage,
}

#[test]
fn old_strict_decoder_compatibility() {
    let mut s = base::snapshot();
    let body = serde_json::to_vec(&s).unwrap();
    assert!(!String::from_utf8_lossy(&body).contains("tick_size"), "absent field is omitted");
    serde_json::from_slice::<OldStrict>(&body).expect("old strict decoder accepts non-opted body");
    s.tick_size = Some("0.1".into());
    let with = serde_json::to_vec(&s).unwrap();
    assert!(serde_json::from_slice::<OldStrict>(&with).is_err(), "why projection must be opt-in");
    // Old (pre-tick) body decodes in the new SDK as tick_size None.
    let new: BookSnapshot = serde_json::from_slice(&body).unwrap();
    assert_eq!(new.tick_size, None);
}
