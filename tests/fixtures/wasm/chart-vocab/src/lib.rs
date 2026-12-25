//! `anchor_demo` (Anchor Lab): public, instructional tour of the chart
//! vocabulary. It draws what the user picked and is not a trading signal.
//!
//! * `ray` (dashed): the anchor price, from the anchor bar onward.
//! * `level` (dotted): a fixed price, from `since` onward (inclusive).
//! * `channel` (band): close +/- 0.15 %.
//! * `pin` (diamond): the anchor itself, only on the bar with that exact time.
//! * `gap` (readout): close minus `level`; never drawn.
//!
//! Every value depends only on its own bar and the parameters, so there is no
//! lookahead, no warm-up, and history and live results always agree.

use cvd_indicator_sdk::*;
use std::collections::BTreeMap;

const CHANNEL: f64 = 0.0015;

pub struct AnchorLab {
    /// `(time, price)`; `None` while the anchor is unset (`time == 0`).
    anchor: Option<(i64, f64)>,
    since: i64,
    level: f64,
}

fn param(key: &str, label: &str, kind: ParamKind) -> ParamSpec {
    ParamSpec { key: key.into(), label: label.into(), kind }
}

fn output(key: &str, label: &str, colors: &[&str], widths: &[u8], kind: OutputKind) -> OutputSpec {
    OutputSpec {
        key: key.into(),
        label: label.into(),
        pane: Pane::Price,
        pane_group: None,
        colors: colors.iter().map(|c| c.to_string()).collect(),
        widths: widths.to_vec(),
        readout_only: false,
        kind,
    }
}

impl Indicator for AnchorLab {
    type Domain = Bars;

    fn descriptor() -> Descriptor {
        Descriptor {
            id: "anchor_demo".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            name: "Anchor Lab".into(),
            description: "Instructional demo: pick an anchor, a start time, a price level and a color".into(),
            abi: abi::ABI_VERSION,
            context: ContextSpec::default(),
            params: vec![
                // time = 0 means "not picked yet": ray and pin stay hidden.
                param("anchor", "Anchor", ParamKind::AnchorPoint { default: AnchorPoint { time: 0, price: 1.0 } }),
                param("since", "Level since", ParamKind::Time { default: 0 }),
                param("level", "Level", ParamKind::Price { default: 30_000.0 }),
                param("ink", "Ray color", ParamKind::Color { default: "#008b83".into() }),
            ],
            inputs: vec![InputField::Price, InputField::AggregatePrice],
            outputs: vec![
                output(
                    "ray",
                    "Anchor ray",
                    &["#008b83"],
                    &[2],
                    // The host replaces the first color with the `ink` parameter.
                    OutputKind::StyledLine { style: StrokeStyle::Dashed, color_param: Some("ink".into()) },
                ),
                output(
                    "level",
                    "Level",
                    &["#e69f00"],
                    &[1],
                    OutputKind::StyledLine { style: StrokeStyle::Dotted, color_param: None },
                ),
                output(
                    "channel",
                    "Channel",
                    // Upper edge, lower edge, fill.
                    &["#5b8def", "#9b6dd6", "#7a7fe0"],
                    &[1],
                    OutputKind::Band { style: StrokeStyle::Solid, fill_opacity: 12, color_param: None },
                ),
                output(
                    "pin",
                    "Anchor",
                    &["#d81b60"],
                    &[],
                    OutputKind::Marker { shape: MarkerShape::Diamond, color_param: None },
                ),
                output("gap", "Close - level", &["#8a8f98"], &[], OutputKind::Readout { precision: 2 }),
            ],
            live: true,
        }
    }

    fn new(params: &ParamValues) -> Result<Self, PluginError> {
        let missing = |key: &str| PluginError::invalid_params(format!("`{key}` is missing"));
        let anchor = params.anchor_point("anchor").ok_or_else(|| missing("anchor"))?;
        Ok(Self {
            anchor: (anchor.time > 0).then_some((anchor.time, anchor.price)),
            since: params.time("since").ok_or_else(|| missing("since"))?,
            level: params.price("level").ok_or_else(|| missing("level"))?,
        })
    }

    fn compute(&mut self, BarsInput { ctx, bars, output_from }: BarsInput<'_>) -> Result<SeriesSet, PluginError> {
        let aggregate = ctx.scope.mode == Mode::Aggregate;
        let bars = &bars[output_from..];
        // One value per output bar; `None` is a gap.
        let column = |f: &dyn Fn(&InputBar) -> Option<f64>| -> Vec<Option<f64>> { bars.iter().map(f).collect() };
        let close = |b: &InputBar| Some(if aggregate { b.apc } else { b.price_close }).filter(|c| *c > 0.0);

        let ray = column(&|b| self.anchor.filter(|(time, _)| b.time >= *time).map(|(_, price)| price));
        let pin = column(&|b| self.anchor.filter(|(time, _)| b.time == *time).map(|(_, price)| price));
        let level = column(&|b| (b.time >= self.since).then_some(self.level));
        let upper = column(&|b| close(b).map(|c| c * (1.0 + CHANNEL)));
        let lower = column(&|b| close(b).map(|c| c * (1.0 - CHANNEL)));
        let gap = column(&|b| close(b).map(|c| c - self.level));

        Ok(BTreeMap::from([
            ("ray".to_string(), SeriesValues::Line { values: ray }),
            ("level".to_string(), SeriesValues::Line { values: level }),
            ("channel".to_string(), SeriesValues::DualRange { upper, lower }),
            ("pin".to_string(), SeriesValues::Line { values: pin }),
            ("gap".to_string(), SeriesValues::Line { values: gap }),
        ]))
    }
}

export_indicator!(Bars: AnchorLab);
