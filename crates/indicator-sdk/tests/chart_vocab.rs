//! Chart vocabulary: styled outputs, typed chart parameters and their strict
//! declaration, value and result validation.
use cvd_indicator_sdk::*;
use serde_json::{json, Value};

const MAX_TIME: i64 = 253_402_300_799;

fn params() -> Value {
    json!([
        {"key": "t", "type": "time", "default": 1_700_000_039},
        {"key": "p", "type": "price", "default": 100.5},
        {"key": "c", "type": "color", "default": "#AaBbCc"},
        {"key": "a", "type": "anchor_point", "default": {"time": 1_700_000_099, "price": 0.1}},
        {"key": "m", "type": "choice", "default": "#FF0000", "options": ["#FF0000", "b"]},
    ])
}

fn outputs() -> Value {
    json!([
        {"key": "line", "pane": "price", "type": "styled_line", "style": "dashed", "color_param": "c"},
        {"key": "band", "pane": "price", "type": "band", "style": "dotted", "fill_opacity": 20, "color_param": "c"},
        {"key": "mark", "pane": "price", "type": "marker", "shape": "arrow_up", "color_param": "c"},
        {"key": "read", "pane": "separate", "type": "readout", "precision": 2},
    ])
}

fn doc(params: Value, outputs: Value) -> Value {
    json!({
        "id": "t.chart", "version": "1.0.0", "name": "x", "abi": abi::ABI_VERSION,
        "context": {"bars": 0}, "inputs": ["price"], "params": params, "outputs": outputs,
    })
}

/// Host load path: strict decode, then structural validation.
fn load(v: Value) -> Result<Descriptor, String> {
    let d: Descriptor = serde_json::from_value(v).map_err(|e| e.to_string())?;
    d.validate().map_err(|e| e.message)?;
    Ok(d)
}

fn desc() -> Descriptor {
    load(doc(params(), outputs())).unwrap()
}

fn with_output(o: Value) -> Result<Descriptor, String> {
    load(doc(params(), json!([o])))
}

fn with_param(p: Value) -> Result<Descriptor, String> {
    load(doc(json!([p]), json!([{"key": "l", "pane": "price", "type": "line"}])))
}

fn resolve(d: &Descriptor, v: &Value) -> Result<ParamValues, PluginError> {
    resolve_params(d, v.to_string().as_bytes())
}

#[test]
fn output_tags_map_to_public_variants_and_round_trip() {
    let d = desc();
    let c = Some("c".to_string());
    let want = [
        OutputKind::StyledLine { style: StrokeStyle::Dashed, color_param: c.clone() },
        OutputKind::Band { style: StrokeStyle::Dotted, fill_opacity: 20, color_param: c.clone() },
        OutputKind::Marker { shape: MarkerShape::ArrowUp, color_param: c },
        OutputKind::Readout { precision: 2 },
    ];
    assert!(d.outputs.iter().map(|o| &o.kind).eq(want.iter()));
    let v = serde_json::to_value(&d).unwrap();
    for (i, tag) in ["styled_line", "band", "marker", "readout"].into_iter().enumerate() {
        assert_eq!(v["outputs"][i]["type"], tag);
    }
    for (i, tag) in ["time", "price", "color", "anchor_point"].into_iter().enumerate() {
        assert_eq!(v["params"][i]["type"], tag);
    }
    assert_eq!(load(v).unwrap(), d);
}

#[test]
fn style_defaults_to_solid_and_color_binding_is_optional() {
    let d = with_output(json!({"key": "o", "pane": "price", "type": "styled_line"})).unwrap();
    assert_eq!(d.outputs[0].kind, OutputKind::StyledLine { style: StrokeStyle::Solid, color_param: None });
    let d = with_output(json!({"key": "o", "pane": "price", "type": "band", "fill_opacity": 0})).unwrap();
    let want = OutputKind::Band { style: StrokeStyle::Solid, fill_opacity: 0, color_param: None };
    assert_eq!(d.outputs[0].kind, want);
    for shape in ["circle", "square", "diamond", "arrow_up", "arrow_down"] {
        with_output(json!({"key": "o", "pane": "price", "type": "marker", "shape": shape})).unwrap();
    }
}

#[test]
fn output_bounds_are_enforced() {
    for n in [0, 100] {
        with_output(json!({"key": "o", "pane": "price", "type": "band", "fill_opacity": n})).unwrap();
    }
    for n in [json!(-1), json!(101), json!(256), json!(0.5), json!("20"), Value::Null] {
        let o = json!({"key": "o", "pane": "price", "type": "band", "fill_opacity": n});
        assert!(with_output(o.clone()).is_err(), "{o}");
    }
    for pane in ["price", "separate"] {
        for n in [0, 8] {
            with_output(json!({"key": "o", "pane": pane, "type": "readout", "precision": n})).unwrap();
        }
    }
    for n in [json!(-1), json!(9), json!(1.5), Value::Null] {
        let o = json!({"key": "o", "pane": "price", "type": "readout", "precision": n});
        assert!(with_output(o.clone()).is_err(), "{o}");
    }
    for o in [
        json!({"key": "o", "pane": "price", "type": "styled_line", "style": "wavy"}),
        json!({"key": "o", "pane": "price", "type": "styled_line", "style": "Dashed"}),
        json!({"key": "o", "pane": "price", "type": "marker", "shape": "star"}),
        json!({"key": "o", "pane": "price", "type": "marker"}),
        json!({"key": "o", "pane": "price", "type": "readout"}),
        json!({"key": "o", "pane": "price", "type": "styled_line", "widths": [1, 2]}),
        json!({"key": "o", "pane": "price", "type": "styled_line", "readout_only": true}),
        json!({"key": "o", "pane": "price", "type": "unknown_kind"}),
    ] {
        assert!(with_output(o.clone()).is_err(), "{o}");
    }
}

#[test]
fn marker_outputs_are_capped_at_eight() {
    let marks = |n: usize| {
        let o = |i: usize| json!({"key": format!("m{i}"), "pane": "price", "type": "marker", "shape": "circle"});
        load(doc(json!([]), (0..n).map(o).collect()))
    };
    marks(8).unwrap();
    assert!(marks(9).is_err());
}

#[test]
fn color_param_must_reference_a_declared_color() {
    for base in [
        json!({"key": "o", "pane": "price", "type": "styled_line"}),
        json!({"key": "o", "pane": "price", "type": "band", "fill_opacity": 10}),
        json!({"key": "o", "pane": "price", "type": "marker", "shape": "square"}),
    ] {
        let bind = |k: &str| {
            let mut o = base.clone();
            o["color_param"] = json!(k);
            with_output(o)
        };
        bind("c").unwrap();
        // Undeclared, empty, and declared with other kinds (including a
        // legacy choice whose options happen to look like colours).
        for k in ["missing", "", "C", "t", "p", "a", "m"] {
            assert!(bind(k).is_err(), "{base} -> `{k}`");
        }
    }
}

#[test]
fn param_defaults_are_mandatory_and_validated() {
    for p in [
        json!({"key": "x", "type": "time", "default": 0}),
        json!({"key": "x", "type": "time", "default": MAX_TIME}),
        json!({"key": "x", "type": "price", "default": 1e-9}),
        json!({"key": "x", "type": "color", "default": "#00ff7F"}),
        json!({"key": "x", "type": "anchor_point", "default": {"time": 0, "price": 1}}),
    ] {
        with_param(p).unwrap();
    }
    for p in [
        json!({"key": "x", "type": "time"}),
        json!({"key": "x", "type": "price"}),
        json!({"key": "x", "type": "color"}),
        json!({"key": "x", "type": "anchor_point"}),
        json!({"key": "x", "type": "time", "default": -1}),
        json!({"key": "x", "type": "time", "default": MAX_TIME + 1}),
        json!({"key": "x", "type": "price", "default": 0}),
        json!({"key": "x", "type": "price", "default": -1.0}),
        json!({"key": "x", "type": "color", "default": "red"}),
        json!({"key": "x", "type": "color", "default": "#abc"}),
        json!({"key": "x", "type": "anchor_point", "default": {"time": -1, "price": 1.0}}),
        json!({"key": "x", "type": "anchor_point", "default": {"time": 1, "price": 0.0}}),
        json!({"key": "x", "type": "anchor_point", "default": {"time": 1}}),
    ] {
        assert!(with_param(p.clone()).is_err(), "{p}");
    }
    // Non-finite defaults cannot come from JSON but can from Rust authors.
    for x in [f64::NAN, f64::INFINITY] {
        let mut d = desc();
        d.params[1].kind = ParamKind::Price { default: x };
        assert!(d.validate().is_err());
        let mut d = desc();
        d.params[3].kind = ParamKind::AnchorPoint { default: AnchorPoint { time: 1, price: x } };
        assert!(d.validate().is_err());
    }
}

#[test]
fn typed_params_are_for_bar_descriptors_only() {
    for p in params().as_array().unwrap() {
        let mut v = doc(json!([p]), json!([{"key": "o", "pane": "separate", "type": "price_levels"}]));
        v["inputs"] = json!(["order_book"]);
        v["live"] = json!(false);
        assert_eq!(load(v).is_ok(), p["type"] == "choice", "{p}");
    }
}

#[test]
fn typed_getters_return_defaults_and_exact_values() {
    let d = desc();
    let p = resolve_params(&d, b"").unwrap();
    assert_eq!(p.time("t").unwrap(), 1_700_000_039);
    assert_eq!(p.price("p").unwrap(), 100.5);
    assert_eq!(p.color("c").unwrap(), "#aabbcc", "defaults are canonical too");
    let a = p.anchor_point("a").unwrap();
    assert_eq!((a.time, a.price), (1_700_000_099, 0.1));

    let price: f64 = 64_123.456_789_012_3;
    let raw = json!({"t": 0, "p": price, "c": "#00FF7f", "a": {"time": MAX_TIME, "price": price}});
    let p = resolve(&d, &raw).unwrap();
    assert_eq!(p.time("t").unwrap(), 0);
    assert_eq!(p.price("p").unwrap().to_bits(), price.to_bits());
    assert_eq!(p.color("c").unwrap(), "#00ff7f");
    assert_eq!(p.anchor_point("a").unwrap().time, MAX_TIME);
    assert_eq!(p.anchor_point("a").unwrap().price.to_bits(), price.to_bits());
    assert_eq!(resolve(&d, &json!({"p": 7})).unwrap().price("p").unwrap(), 7.0);
    // Resolution is idempotent, so host and plugin agree on one form.
    assert_eq!(resolve(&d, &Value::Object(p.0.clone())).unwrap(), p);

    assert!(p.time("nope").is_none() && p.price("nope").is_none());
    assert!(p.color("nope").is_none() && p.anchor_point("nope").is_none());
}

#[test]
fn typed_values_are_strict() {
    let d = desc();
    let bad = [
        ("t", json!([-1, MAX_TIME + 1, 1.5, "1", true, null, {}])),
        ("p", json!([0, -0.0, -1, "1", true, null, [1]])),
        ("c", json!(["", "red", "#abc", "aabbcc", "#aabbccdd", "#gg0000", " #aabbcc", "#aabbcc ", "#aaaaé", 1, null])),
        (
            "a",
            json!([
                null,
                1,
                "x",
                [1, 2.0],
                {},
                {"time": 1},
                {"price": 1.0},
                {"time": -1, "price": 1.0},
                {"time": MAX_TIME + 1, "price": 1.0},
                {"time": 1.5, "price": 1.0},
                {"time": "1", "price": 1.0},
                {"time": 1, "price": 0},
                {"time": 1, "price": -1.0},
                {"time": 1, "price": null},
            ]),
        ),
    ];
    for (key, values) in &bad {
        for v in values.as_array().unwrap() {
            let e = resolve(&d, &json!({*key: v})).expect_err(&format!("{key} = {v}"));
            assert_eq!(e.code, codes::INVALID_PARAMS, "{key} = {v}");
        }
    }
    assert!(resolve_params(&d, br#"{"p":1e999}"#).is_err(), "overflow is not a price");
}

#[test]
fn choice_params_keep_legacy_behavior() {
    let d = desc();
    assert_eq!(
        serde_json::to_value(&d.params[4]).unwrap(),
        json!({"key": "m", "label": "", "type": "choice", "default": "#FF0000", "options": ["#FF0000", "b"]})
    );
    // Colour-like options stay verbatim: no case folding, exact membership.
    assert_eq!(resolve_params(&d, b"").unwrap().choice("m"), Some("#FF0000"));
    assert_eq!(resolve(&d, &json!({"m": "b"})).unwrap().choice("m"), Some("b"));
    for v in [json!("#ff0000"), json!("z"), json!(1)] {
        assert_eq!(resolve(&d, &json!({"m": v})).unwrap_err().code, codes::INVALID_PARAMS);
    }
}

fn line(values: &[Option<f64>]) -> SeriesValues {
    SeriesValues::Line { values: values.to_vec() }
}

fn range(upper: &[Option<f64>], lower: &[Option<f64>]) -> SeriesValues {
    SeriesValues::DualRange { upper: upper.to_vec(), lower: lower.to_vec() }
}

fn result() -> Output {
    let col = [Some(1.0), None];
    Output {
        times: vec![59, 119],
        series: [
            ("line".to_string(), line(&col)),
            ("band".to_string(), range(&[Some(2.0), Some(3.0)], &[None, Some(1.0)])),
            ("mark".to_string(), line(&col)),
            ("read".to_string(), line(&col)),
        ]
        .into(),
    }
}

#[test]
fn results_reuse_line_and_dual_range_payloads() {
    let (d, o) = (desc(), result());
    o.validate(&d, Some(&[59, 119])).unwrap();
    let v = serde_json::to_value(&o).unwrap();
    for (key, tag) in [("line", "line"), ("band", "dual_range"), ("mark", "line"), ("read", "line")] {
        assert_eq!(v["series"][key]["type"], tag);
    }
    assert!(v["series"]["band"]["lower"][0].is_null(), "a null edge is a gap");
    assert_eq!(serde_json::from_value::<Output>(v).unwrap(), o);
    // All-null columns are valid: nothing to draw.
    let mut o = o;
    for key in ["line", "mark", "read"] {
        o.series.insert(key.into(), line(&[None, None]));
    }
    o.series.insert("band".into(), range(&[None, None], &[None, None]));
    o.validate(&d, None).unwrap();
}

#[test]
fn results_reject_wrong_shapes_lengths_and_non_finite() {
    let d = desc();
    let reject = |key: &str, v: SeriesValues| {
        let mut o = result();
        o.series.insert(key.into(), v.clone());
        assert_eq!(o.validate(&d, None).expect_err(key).code, codes::INVALID_OUTPUT, "{key}: {v:?}");
    };
    let ok = [Some(1.0), Some(2.0)];
    for key in ["line", "mark", "read"] {
        reject(key, range(&ok, &ok));
        reject(key, SeriesValues::Histogram { values: ok.to_vec() });
        reject(key, SeriesValues::SegmentedLines { layers: vec![ok.to_vec()] });
        reject(key, line(&ok[..1]));
        reject(key, line(&[]));
        reject(key, line(&[Some(f64::NAN), None]));
        reject(key, line(&[None, Some(f64::INFINITY)]));
    }
    reject("band", line(&ok));
    reject("band", SeriesValues::SegmentedLines { layers: vec![ok.to_vec(), ok.to_vec()] });
    reject("band", range(&ok[..1], &ok));
    reject("band", range(&ok, &ok[..1]));
    reject("band", range(&[Some(f64::NAN), None], &ok));
    reject("band", range(&ok, &[None, Some(f64::NEG_INFINITY)]));

    let mut o = result();
    o.series.remove("read");
    assert!(o.validate(&d, None).is_err(), "readouts are still required columns");
}
