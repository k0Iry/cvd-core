//! `load_<case>`: synthetic drawing load for renderer tests, not a signal.
//!
//! The build variable `PAINT_CASE` (default `mixed49`) selects one output mix,
//! so each case is its own WASM file with its own indicator id. Every output
//! has a value on every bar with a valid price; the only warm-up is that of the
//! rolling mean in the first pane of the `pane*` cases.
//!
//! `marker9` is deliberately one marker over the descriptor limit: the module
//! is valid WASM, but the host must reject its descriptor.
//!
//! The `pane4` module holds its id as the literal `load_pane4`, because the
//! same-length id-swap test finds and overwrites those bytes in the binary.

use cvd_indicator_sdk::*;

const CASE: &str = match option_env!("PAINT_CASE") {
    Some(case) => case,
    None => "mixed49",
};
const MIX: Mix = mix(CASE);

const MAX_LENGTH: i64 = 50;
const COLORS: [&str; 8] = ["#008b83", "#e69f00", "#5b8def", "#d81b60", "#9b6dd6", "#2e9e4f", "#c8553d", "#7a7fe0"];
const SHAPES: [MarkerShape; 5] =
    [MarkerShape::Circle, MarkerShape::Square, MarkerShape::Diamond, MarkerShape::ArrowUp, MarkerShape::ArrowDown];

/// Number of outputs of each kind.
struct Mix {
    styled: usize,
    line: usize,
    band: usize,
    marker: usize,
    pane: usize,
}

/// An unknown case fails the build.
const fn mix(case: &str) -> Mix {
    let none = Mix { styled: 0, line: 0, band: 0, marker: 0, pane: 0 };
    match case.as_bytes() {
        b"mixed49" => Mix { styled: 40, band: 1, marker: 8, ..none },
        b"mix32" => Mix { styled: 23, band: 1, marker: 8, ..none },
        b"styled8" => Mix { styled: 8, ..none },
        b"styled32" => Mix { styled: 32, ..none },
        b"styled40" => Mix { styled: 40, ..none },
        b"styled48" => Mix { styled: 48, ..none },
        b"styled64" => Mix { styled: 64, ..none },
        b"line40" => Mix { line: 40, ..none },
        b"band8" => Mix { band: 8, ..none },
        b"marker8" => Mix { marker: 8, ..none },
        b"marker9" => Mix { marker: 9, ..none },
        b"pane1a" | b"pane1b" | b"pane1c" | b"pane1d" => Mix { pane: 1, ..none },
        b"pane3" => Mix { pane: 3, ..none },
        b"pane4" => Mix { pane: 4, ..none },
        _ => panic!("unknown PAINT_CASE"),
    }
}

/// Alternates dashed and solid.
fn style(i: usize) -> StrokeStyle {
    [StrokeStyle::Dashed, StrokeStyle::Solid][i % 2]
}

fn output(name: &str, i: usize, pane: Pane, kind: OutputKind) -> OutputSpec {
    OutputSpec {
        key: format!("{name}_{i:02}"),
        label: format!("{name} {}", i + 1),
        pane,
        // No group: every `Pane::Separate` output gets a pane of its own.
        pane_group: None,
        colors: vec![COLORS[i % COLORS.len()].into()],
        widths: if name == "marker" { vec![] } else { vec![1] },
        readout_only: false,
        kind,
    }
}

fn outputs() -> Vec<OutputSpec> {
    let Mix { styled, line, band, marker, pane } = MIX;
    let mut out = Vec::new();
    for i in 0..styled {
        let kind = OutputKind::StyledLine { style: style(i), color_param: None };
        out.push(output("styled", i, Pane::Price, kind));
    }
    for i in 0..line {
        out.push(output("line", i, Pane::Price, OutputKind::Line));
    }
    for i in 0..band {
        let kind = OutputKind::Band { style: style(i), fill_opacity: 10, color_param: None };
        out.push(output("band", i, Pane::Price, kind));
    }
    for i in 0..marker {
        let kind = OutputKind::Marker { shape: SHAPES[i % SHAPES.len()], color_param: None };
        out.push(output("marker", i, Pane::Price, kind));
    }
    for i in 0..pane {
        out.push(output("pane", i, Pane::Separate, OutputKind::Line));
    }
    out
}

/// Low, high and close of the active price source.
struct Candle {
    low: f64,
    high: f64,
    close: f64,
}

pub struct PaintLoad {
    /// Bars in the rolling mean of the first pane; unused by the other cases.
    length: usize,
}

/// `load_<case>`. `pane4` needs its id contiguous in the WASM data section:
/// `format!` stores the prefix and case apart, and `black_box` keeps the
/// optimizer from turning the short literal into immediate stores.
fn indicator_id() -> String {
    if CASE == "pane4" {
        std::hint::black_box("load_pane4").into()
    } else {
        format!("load_{CASE}")
    }
}

impl Indicator for PaintLoad {
    type Domain = Bars;

    fn descriptor() -> Descriptor {
        let panes = MIX.pane > 0;
        let length = ParamKind::Int { default: 5, min: 1, max: MAX_LENGTH };
        Descriptor {
            id: indicator_id(),
            version: env!("CARGO_PKG_VERSION").into(),
            name: format!("Paint load {CASE}"),
            description: "Synthetic drawing load for renderer tests".into(),
            abi: abi::ABI_VERSION,
            context: ContextSpec { bars: if panes { MAX_LENGTH as u32 } else { 0 }, ..Default::default() },
            params: if panes {
                vec![ParamSpec { key: "length".into(), label: "Length".into(), kind: length }]
            } else {
                vec![]
            },
            inputs: vec![InputField::Price, InputField::AggregatePrice],
            outputs: outputs(),
            live: true,
        }
    }

    fn new(params: &ParamValues) -> Result<Self, PluginError> {
        let length = if MIX.pane > 0 {
            params.int("length").ok_or_else(|| PluginError::invalid_params("`length` is missing"))?
        } else {
            1
        };
        Ok(Self { length: length as usize })
    }

    fn compute(&mut self, BarsInput { ctx, bars, output_from }: BarsInput<'_>) -> Result<SeriesSet, PluginError> {
        let aggregate = ctx.scope.mode == Mode::Aggregate;
        let candles: Vec<Option<Candle>> = bars
            .iter()
            .map(|b| {
                let (low, high, close) = if aggregate { (b.apl, b.aph, b.apc) } else { (b.pl, b.ph, b.price_close) };
                (low > 0.0 && high >= low && close > 0.0).then_some(Candle { low, high, close })
            })
            .collect();
        // One value per output bar; a bar without a valid price is a gap.
        let column = |f: &dyn Fn(&Candle) -> f64| -> Vec<Option<f64>> {
            candles[output_from..].iter().map(|c| c.as_ref().map(f)).collect()
        };

        let mut series = SeriesSet::new();
        for spec in outputs() {
            // Position within its kind, from the `<name>_<index>` key.
            let i = spec.key.rsplit('_').next().and_then(|n| n.parse::<usize>().ok()).unwrap_or(0);
            let step = (i + 1) as f64;
            let own_pane = spec.pane == Pane::Separate;
            let values = match spec.kind {
                OutputKind::Band { .. } => SeriesValues::DualRange {
                    upper: column(&|c| c.close * (1.0 + 0.001 * step)),
                    lower: column(&|c| c.close * (1.0 - 0.001 * step)),
                },
                // Evenly spaced from the low to the high of the candle.
                OutputKind::Marker { .. } => {
                    let share = i as f64 / MIX.marker.saturating_sub(1).max(1) as f64;
                    SeriesValues::Line { values: column(&|c| c.low + (c.high - c.low) * share) }
                }
                _ if own_pane && i == 0 => SeriesValues::Line {
                    values: (output_from..bars.len()).map(|at| self.mean_close(&candles[..=at])).collect(),
                },
                _ if own_pane => SeriesValues::Line { values: column(&|c| (c.high - c.low) * step) },
                // Parallel to the close, alternating above and below it.
                _ => {
                    let side = if i % 2 == 0 { 1.0 } else { -1.0 };
                    SeriesValues::Line { values: column(&|c| c.close * (1.0 + side * 0.0003 * step)) }
                }
            };
            series.insert(spec.key, values);
        }
        Ok(series)
    }
}

impl PaintLoad {
    /// Mean close of the last `length` candles; `None` until all are valid.
    fn mean_close(&self, candles: &[Option<Candle>]) -> Option<f64> {
        let window = &candles[candles.len().checked_sub(self.length)?..];
        let sum: Option<f64> = window.iter().map(|c| c.as_ref().map(|c| c.close)).sum();
        sum.map(|sum| sum / self.length as f64)
    }
}

export_indicator!(Bars: PaintLoad);
