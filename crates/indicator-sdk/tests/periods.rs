//! Opt-in period boundary references: strict wire schema, capability
//! negotiation and old-descriptor / old-body compatibility.
use cvd_indicator_sdk::author::Instance;
use cvd_indicator_sdk::*;

const MON: i64 = 1_763_942_400; // Monday 00:00 UTC

struct P<const DECL: bool>;
impl<const DECL: bool> Indicator for P<DECL> {
    type Domain = Bars;
    fn descriptor() -> Descriptor {
        Descriptor {
            id: "p".into(),
            version: "1.0.0".into(),
            name: "P".into(),
            description: String::new(),
            abi: abi::ABI_VERSION,
            context: ContextSpec {
                bars: 0,
                per_tf: Default::default(),
                periods: if DECL { vec![PeriodKind::UtcWeek] } else { vec![] },
                ..Default::default()
            },
            params: vec![],
            inputs: vec![InputField::Cvd],
            outputs: vec![OutputSpec {
                key: "x".into(),
                label: "X".into(),
                pane: Pane::Separate,
                pane_group: None,
                colors: vec![],
                widths: vec![],
                readout_only: false,
                kind: OutputKind::Line,
            }],
            live: true,
        }
    }
    fn new(_: &ParamValues) -> Result<Self, PluginError> {
        Ok(P)
    }
    fn compute(&mut self, BarsInput { ctx, bars, output_from }: BarsInput<'_>) -> Result<SeriesSet, PluginError> {
        let v = bars[output_from..]
            .iter()
            .map(|b| {
                let s = bar_period_start(PeriodKind::UtcWeek, 60, b.time);
                ctx.periods.iter().find(|p| p.start == s).and_then(|p| p.value).map(|base| b.cvd_usdt - base)
            })
            .collect();
        Ok([("x".to_string(), SeriesValues::Line { values: v })].into())
    }
}

fn scope() -> Scope {
    Scope { exchange: "e".into(), market: "m".into(), symbol: "s".into(), tf: "1m".into(), mode: Mode::Source }
}
fn bar(t: i64, c: f64) -> InputBar {
    InputBar { time: t, cvd_usdt: c, ..Default::default() }
}
fn req(body: &str) -> Result<HistoryRequest, serde_json::Error> {
    serde_json::from_str(body)
}

#[test]
fn week_start_math_and_bar_period() {
    assert_eq!(PeriodKind::UtcWeek.start_of(MON + 6 * 86_400 + 86_399), MON);
    assert_eq!(PeriodKind::UtcWeek.start_of(MON - 1), MON - 7 * 86_400);
    // bar time is the LAST second of the bucket: the 1m bar ending at MON+59 is in the new week
    assert_eq!(bar_period_start(PeriodKind::UtcWeek, 60, MON + 59), MON);
    assert_eq!(bar_period_start(PeriodKind::UtcWeek, 60, MON - 1), MON - 7 * 86_400);
}

#[test]
fn old_descriptor_and_body_roundtrip_unchanged() {
    let d: Descriptor = serde_json::from_str(r#"{"id":"o","version":"1","name":"o","abi":1,"context":{"bars":2},"outputs":[{"key":"x","label":"x","pane":"separate","type":"line"}]}"#).unwrap();
    assert!(d.context.periods.is_empty());
    assert!(!serde_json::to_string(&d).unwrap().contains("periods"), "old descriptor re-serialises byte-compatible");
    let h = HistoryRequest { scope: scope(), revision: 1, output_from: 0, bars: vec![bar(60, 1.0)], periods: None };
    assert!(!serde_json::to_string(&h).unwrap().contains("periods"));
    let mut a = Instance::<P<false>>::create(b"{}").unwrap();
    a.history(&h).unwrap();
    // supplying periods to a non-declaring plugin is a strict error
    let e = a.history(&HistoryRequest { periods: Some(vec![]), ..h }).unwrap_err();
    assert_eq!(e.code, codes::INVALID_INPUT);
}

#[test]
fn declaring_plugin_needs_capability_and_full_coverage() {
    let mut a = Instance::<P<true>>::create(b"{}").unwrap();
    let bars = vec![bar(MON + 4 * 86_400 + 59, 105.0), bar(MON + 4 * 86_400 + 119, 106.0)];
    let base = HistoryRequest { scope: scope(), revision: 1, output_from: 0, bars: bars.clone(), periods: None };
    assert_eq!(
        a.history(&base).unwrap_err().message,
        "host lacks period baselines",
        "old host: rejected, never null-as-zero"
    );
    let missing = HistoryRequest { periods: Some(vec![]), ..base.clone() };
    assert_eq!(a.history(&missing).unwrap_err().message, "missing period baseline for an output bar");
    let ok = HistoryRequest {
        periods: Some(vec![PeriodBaseline { kind: PeriodKind::UtcWeek, start: MON, value: Some(100.0) }]),
        ..base.clone()
    };
    let out = a.history(&ok).unwrap();
    assert_eq!(
        out.series["x"],
        SeriesValues::Line { values: vec![Some(5.0), Some(6.0)] },
        "1m late week, no 10080-bar warm-up"
    );
    let null = HistoryRequest {
        periods: Some(vec![PeriodBaseline { kind: PeriodKind::UtcWeek, start: MON, value: None }]),
        ..base.clone()
    };
    assert_eq!(a.history(&null).unwrap().series["x"], SeriesValues::Line { values: vec![None, None] });
    let mis = HistoryRequest {
        periods: Some(vec![PeriodBaseline { kind: PeriodKind::UtcWeek, start: MON + 60, value: Some(1.0) }]),
        ..base.clone()
    };
    assert!(a.history(&mis).is_err(), "misaligned start");
    let undeclared = HistoryRequest {
        periods: Some(vec![
            PeriodBaseline { kind: PeriodKind::UtcDay, start: MON, value: Some(1.0) },
            PeriodBaseline { kind: PeriodKind::UtcWeek, start: MON, value: Some(1.0) },
        ]),
        ..base
    };
    assert!(a.history(&undeclared).is_err(), "undeclared kind");
}

#[test]
fn strict_wire_schema() {
    let b = r#"{"scope":{"exchange":"e","market":"m","symbol":"s","tf":"1m","mode":"source"},"revision":1,"output_from":0,"bars":[],"periods":[{"kind":"utc_week","start":1763942400,"value":null"#;
    assert!(req(&format!("{b}}}]}}")).is_ok());
    assert!(req(&format!("{b},\"extra\":1}}]}}")).is_err(), "unknown period field rejected");
    assert!(req(&b.replace("utc_week", "utc_month").replace("null", "null}]}")).is_err(), "unknown kind rejected");
    assert!(
        req(&b.replace(",\"value\":null", "").to_string().replace("1763942400", "1763942400}]}")).is_err(),
        "value is required (explicit null)"
    );
    let d = r#"{"id":"o","version":"1","name":"o","abi":1,"context":{"bars":0,"periods":["utc_week","utc_week"]},"outputs":[{"key":"x","label":"x","pane":"separate","type":"line"}]}"#;
    assert!(serde_json::from_str::<Descriptor>(d).unwrap().validate().is_err(), "duplicate period kinds");
}

#[test]
fn live_update_requires_periods_for_touched_bars() {
    let mut a = Instance::<P<true>>::create(b"{}").unwrap();
    let p = |s| Some(vec![PeriodBaseline { kind: PeriodKind::UtcWeek, start: s, value: Some(0.0) }]);
    a.live_init(LiveInit { scope: scope(), revision: 1, bars: vec![bar(MON - 1, 3.0)], periods: p(MON - 7 * 86_400) })
        .unwrap();
    let up =
        |periods| LiveUpdate { revision: 1, seq: 1, ops: vec![LiveOp::Append { bar: bar(MON + 59, 4.0) }], periods };
    assert!(a.live_update(up(p(MON - 7 * 86_400))).is_err(), "rollover needs the new week's baseline");
    let out = a
        .live_update(up(Some(vec![PeriodBaseline { kind: PeriodKind::UtcWeek, start: MON, value: Some(3.0) }])))
        .unwrap();
    assert_eq!(out.series["x"], SeriesValues::Line { values: vec![Some(1.0)] });
}
