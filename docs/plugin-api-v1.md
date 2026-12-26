# CVD plugin JSON reference (v1)

Shared data types for SDK and browser-WASM indicators. For build/import steps,
use the [authoring guide](https://github.com/k0Iry/cvd-indicators/blob/master/docs/authoring.md);
for module exports, limits and isolation, use the [WASM contract](plugin-wasm-v1.md).
The server does not load plugins or ship a native runner.

Definitions: [`model.rs`](../crates/indicator-sdk/src/model.rs) and
[`author.rs`](../crates/indicator-sdk/src/author.rs). `ComputeContext.phase`
explicitly distinguishes `History`, `LiveInit` and `LiveUpdate`; do not infer
phase from call counts. It is an in-process SDK field, not a JSON field.
The SDK enables `serde_json/float_roundtrip` for bit-exact finite `f64` values.

## 4. Descriptor

```json
{ "id": "sample.channel", "version": "1.0.0", "name": "…", "description": "…", "abi": 1,
  "context": { "bars": 500, "per_tf": { "1h": 300 } },
  "params":  [ { "key": "length", "label": "Length", "type": "int", "default": 20, "min": 1, "max": 500 } ],
  "inputs":  [ "price", "aggregate_price", "delta", "aggregate_delta" ],
  "outputs": [ { "key": "sma", "label": "SMA", "pane": "price", "pane_group": null, "colors": ["#f5a623"], "type": "line" },
               { "key": "channel", "pane": "price", "type": "dual_range" },
               { "key": "delta", "pane": "separate", "pane_group": "flow", "type": "histogram" },
               { "key": "extremes", "pane": "price", "widths": [2, 1], "type": "segmented_lines", "layers": 2, "tail_marker": true },
               { "key": "total", "label": "Total (quote)", "pane": "separate", "pane_group": "flow", "readout_only": true, "type": "line" } ],
  "live": true }
```

* `id`: `[a-z0-9_.-]{1,64}`. Param types: `int | float | bool | choice`
  (`options`), plus `time | price | color | anchor_point` for bar descriptors
  ([chart vocabulary](#chart-vocabulary)). Unknown parameter keys are rejected.
* `context.bars` (optionally per timeframe `1m 5m 15m 30m 1h`) is the bounded
  warm-up the host supplies **before** the first requested output bar. Max 8192.
  Required context comes from this declaration, never from host constants.
* `context.book_delta: bool` (default `false`, omitted when false; book
  descriptors only) — opts in to
  [incremental book updates](plugin-wasm-v1.md#incremental-book-updates-op-5-optional).
* Output kinds: `line`, `histogram`, `dual_range` (upper/lower pair: a
  dual-range histogram in a separate pane, two unfilled edge lines on price),
  `segmented_lines` (`layers` 1..=32 independent horizontal step lines; `null`
  breaks a segment; `tail_marker` asks the renderer to label the last value),
  and `styled_line`, `band`, `marker`, `readout`
  ([chart vocabulary](#chart-vocabulary)).
  Renderers dispatch on kind, never on indicator id.
* Optional presentation metadata (omitted = default):
  * `widths: [u8]` — line widths in px, each 1..=16. `[]` = renderer default,
    one value = whole series, for `segmented_lines` exactly `layers` values =
    per-layer widths.
  * `readout_only: bool` (default `false`) — the output is an ordinary `line`
    column that is **not drawn**; it is shown only in readouts/legends with its
    label and pane (e.g. a quote-volume Total). Only valid with `type: line`.
  Invalid descriptors are rejected; browser-host errors are defined in the
  [WASM contract](plugin-wasm-v1.md#6-runtime-failures-and-isolation).
* The import notice starts with `invalid plugin descriptor`. For these limits it
  adds a fixed host text; only the first problem found is reported:

  | Field | Limit |
  |---|---|
  | `outputs` | 1..=64 |
  | `marker` outputs | at most 8 |
  | `widths` entries | 1..=16 |
  | `segmented_lines` `layers` | 1..=32 |
  | `band` `fill_opacity` | 0..=100 |
  | `readout` `precision` | 0..=8 |
  | `context.bars` | at most 8192 |

  Other faults keep the generic text. Plugin-supplied text is never shown there.
* A valid descriptor can still be refused by the
  [layout budget](frontend-plugins.md#layout-budget): 3 separate panes
  per indicator, 5 panes and 64 series for all enabled ones. One over a limit by itself
  cannot be imported; otherwise the page budget applies on enabling. Use `pane_group`
  to share a pane.
* A running indicator is paused (not faulted) while its declared outputs times the
  bars cached in the page exceed the
  [value budget](frontend-plugins.md#value-budget): 1,500,000 values per indicator,
  2,500,000 per page. It resumes by itself. An output costs 1 per bar, a
  `dual_range` or `band` 2, a `segmented_lines` one per layer; `readout` and
  `readout_only` outputs count too.

### Chart vocabulary

Bar descriptors only. Fragment (the other descriptor fields are unchanged):

```json
{ "params": [
    { "key": "anchor", "label": "Anchor", "type": "anchor_point", "default": { "time": 0, "price": 1.0 } },
    { "key": "since", "label": "Level since", "type": "time", "default": 0 },
    { "key": "level", "label": "Level", "type": "price", "default": 30000.0 },
    { "key": "ink", "label": "Ray color", "type": "color", "default": "#008b83" } ],
  "outputs": [
    { "key": "ray", "pane": "price", "colors": ["#008b83"], "widths": [2], "type": "styled_line", "style": "dashed", "color_param": "ink" },
    { "key": "channel", "pane": "price", "colors": ["#5b8def", "#9b6dd6", "#7a7fe0"], "widths": [1], "type": "band", "style": "solid", "fill_opacity": 12 },
    { "key": "pin", "pane": "price", "colors": ["#d81b60"], "type": "marker", "shape": "diamond" },
    { "key": "gap", "label": "Close - level", "pane": "price", "type": "readout", "precision": 2 } ] }
```

**Parameters.** `default` is mandatory and follows the same rules as a set value.

| `type` | Value | `ParamValues` getter |
|---|---|---|
| `time` | integer UTC epoch seconds, 0..=253402300799; fractions are rejected | `time` |
| `price` | finite number > 0, no currency attached; use `float` for offsets or spreads | `price` |
| `color` | `#RRGGBB`, either case; delivered in lowercase | `color` |
| `anchor_point` | object with exactly `time` and `price`, same rules; no array form | `anchor_point` |

**Outputs.** The descriptor `type` is not always the payload `type`:

| Descriptor `type` | Fields | Payload | Drawn as |
|---|---|---|---|
| `styled_line` | `style`, `color_param` | `line` | one line, no price line or last-value label; `widths[0]` = stroke |
| `band` | `style`, `fill_opacity` (required, integer 0..=100), `color_param` | `dual_range` | one filled band with both edges stroked; `widths[0]` = stroke, opacity 0 = outline only |
| `marker` | `shape` (required), `color_param` | `line` | one glyph per non-null bar, at its value; `widths[0]` = radius, default 4, drawn within 2..8 px |
| `readout` | `precision` (required, integer 0..=8 decimals) | `line` | text only, in either pane |

* `style`: `solid` (default), `dashed`, `dotted`. `shape`: `circle`, `square`,
  `diamond`, `arrow_up`, `arrow_down`. Markers carry no text.
* `null` is a gap; a `styled_line` never bridges it. For a `band`, `null` on either edge
  is a gap in the whole band.
* `band` colors are upper edge, lower edge, fill; a missing one uses the first.
* `color_param` (optional) names a declared `color` parameter. Its value replaces
  `colors[0]` when drawing; it does not change the descriptor or the results.
* At most 8 `marker` outputs per descriptor. Each draws up to its 256 most recent
  visible points.
* `precision` formats the readout text only; send the unrounded value.
* `pane: "price"` outputs do not control the scale. The viewer's
  [price scale](frontend-plugins.md#price-scale) mode decides how far they may extend
  it, so a distant level can be off-screen.
* `dual_range` is not a continuous band and keeps its old drawing. Use `band` for
  a fill. `readout_only` still applies to `line` only; `readout` is separate.

**Times and anchors.** A picked time is the exact `time` of the selected bar: the
last second of its bucket, not its open and not local time.

* That second may not exist on another timeframe. Use `bar.time >= anchor.time`
  for "from the anchor on"; `==` matches only a bar with that exact time.
* Reserve a default such as `time: 0` for "not picked yet" and output `null` for it.
* One value applies to every source, symbol, timeframe and mode. Nothing is
  converted: a price picked on one symbol or in USDT stays the same number on the
  next symbol or in USDC.
* The form may show a picked price shortened; the plugin receives the exact number.
  Time labels in the form are display only, too.
* A time parameter never requests history. The plugin sees only the requested bars
  and its declared `context`. If the anchor is older than that, a sum "since the
  anchor" is incomplete; output `null` rather than a partial total.

**Boundary.** These are declarations and plain values. A plugin cannot start a
pick, see pointer events, or reach the DOM, canvas, storage or network. The host
owns the form, picking and drawing.

**Compatibility.** The ABI number stays 1; old descriptors and payloads serialize
as before.

| Plugin | Host | Result |
|---|---|---|
| existing `.wasm` | current | works unchanged, no rebuild |
| new SDK, older types only | older | works |
| any type from this section | older | import rejected (unknown type) |
| any type from this section | current | works |

Rust code that matches `ParamKind` or `OutputKind` exhaustively needs new arms
after an SDK update.

A complete example is [Anchor Lab](../tests/fixtures/wasm/chart-vocab/src/lib.rs);
[build and try it](frontend-plugins.md#anchor-lab).

## 5. Canonical input (`InputBar`)

`time` is the canonical CVD bar time exactly as stored and charted: unix
**seconds of the last second of the bucket** (1m bucket starting 00:00 has
`time` = 00:00:59). Treat it as an opaque strictly increasing key. Names reuse
the established CVD bar wire names:

| field | meaning |
|---|---|
| `time` | canonical bar time (bucket-end second) |
| `po ph pl price_close` | source OHLC |
| `apo aph apl apc` | aggregate OHLC |
| `cvd_usdt` / `ac` | established cumulative CVD (source / aggregate) from persistence — plugins project it, never recompute it |
| `delta_usdt` / `ad` | per-bar delta (source / aggregate) |
| `bvb svb` / `abvb asvb` | base buy/sell volume (source / aggregate) |
| `buy_volume_usdt sell_volume_usdt` / `agb ags` | quote buy/sell volume |
| `trades` | trade count |

Indicator outputs (e.g. historical `lt/lb/alt/alb`) are **not** input. Source
quality observation stays in core and is not part of plugin input. Plugins
receive no credentials, SQL, browser or network authority.

`Scope = { exchange, market, symbol, tf, mode: "source" | "aggregate" }`.

## 6. Operations (bodies are JSON)

* `HISTORY` — `{scope, revision, output_from, bars}`: stateless. A fresh
  instance is created, invoked once and destroyed. `bars[..output_from]` are
  warm-up; output `times` must equal `bars[output_from..].time`.
* `LIVE_INIT` — `{scope, revision, bars}`: creates persistent live state with a
  bounded window (`context + 1 + 64` bars kept). Output: the last bar.
* `LIVE_UPDATE` — `{revision, seq, ops:[{op:"append"|"replace", bar}]}`.
  `seq` must be exactly previous + 1 (init = 0) else `sequence_gap`; revision
  mismatch → `stale_generation`. `append` must be strictly after the last bar;
  `replace` overwrites a bar in the window (never accumulates). A rejected
  delta leaves state unchanged. Output covers first touched bar → window end.

Output is `{times, series}`. `series` is keyed by descriptor output key; its
set of keys must match the descriptor exactly. Each entry has a `type` and:

| Descriptor type | Entry `type` | Value fields |
|---|---|---|
| `line`, `styled_line`, `marker`, `readout` | `line` | `values` |
| `histogram` | `histogram` | `values` |
| `dual_range`, `band` | `dual_range` | `upper`, `lower` |
| `segmented_lines` | `segmented_lines` | `layers` (one array per declared layer) |

For example, a `band` and a `marker` over two bars:

```json
{ "times": [1700000099, 1700000159],
  "series": { "channel": { "type": "dual_range", "upper": [30045.0, null], "lower": [29955.0, null] },
              "pin": { "type": "line", "values": [null, 30010.5] } } }
```

Every value array aligns one-for-one with `times`; values are finite numbers
or `null`, never NaN/Infinity. Errors use `PluginError {code, message}`; messages
are limited to 512 bytes and must not expose host diagnostics. Browser-host
revision guards and failures are specified in the
[WASM contract](plugin-wasm-v1.md#5-history-and-live-semantics).

## Authoring

Implement `cvd_indicator_sdk::Indicator` once, choosing the data domain, and
export it with `export_indicator!`:

```rust
impl Indicator for MyType {
    type Domain = Bars; // or Book
    fn descriptor() -> Descriptor { /* ... */ }
    fn new(params: &ParamValues) -> Result<Self, PluginError> { /* ... */ }
    fn compute(&mut self, i: BarsInput<'_>) -> Result<SeriesSet, PluginError> { /* ... */ }
}
export_indicator!(Bars: MyType);
```

A `Book` indicator's `compute` takes `&BookSnapshot` and returns `PriceLevels`
(see [Book indicators](#book-indicators)).
The macro emits the [WASM ABI](plugin-wasm-v1.md) exports on `wasm32` only;
there is no native C ABI. Native tests drive `author::Instance` or
`wasm::WasmGlue` directly. A module's descriptor must match its `Domain`
(a `Book` descriptor declares `order_book`; a `Bars` one must not): both
`cvd_describe` and `cvd_create` reject a mismatch as `incompatible`.

### Book indicators

A snapshot-only `Book` indicator needs only `compute`, which receives the full
book on every call:

```rust
use cvd_indicator_sdk::*;

const DEPTH: usize = 20;

/// Best `DEPTH` levels per side, highest price first.
fn top_rows(book: &BookSnapshot) -> Vec<PriceLevelRow> {
    let asks = book.asks.iter().take(DEPTH).rev().map(|l| PriceLevelRow { price: l[0], bid: 0.0, ask: l[1] });
    let bids = book.bids.iter().take(DEPTH).map(|l| PriceLevelRow { price: l[0], bid: l[1], ask: 0.0 });
    asks.chain(bids).collect()
}

fn levels(book: &BookSnapshot, rows: Vec<PriceLevelRow>) -> PriceLevels {
    PriceLevels { unit: book.base.clone(), best_bid: book.bids[0][0], best_ask: book.asks[0][0], rows }
}

struct TopBook;

impl Indicator for TopBook {
    type Domain = Book;
    fn descriptor() -> Descriptor { /* order_book input, one price_levels output */ }
    fn new(_: &ParamValues) -> Result<Self, PluginError> { Ok(TopBook) }
    fn compute(&mut self, book: &BookSnapshot) -> Result<PriceLevels, PluginError> {
        Ok(levels(book, top_rows(book)))
    }
}
export_indicator!(Book: TopBook);
```

To reuse work between calls, set `context.book_delta` and also implement
`book_update`. The same indicator, rebuilding rows only when a change can
affect them:

```rust
use cvd_indicator_sdk::{book::BookDelta, *};

struct TopBook { rows: Vec<PriceLevelRow> }

impl Indicator for TopBook {
    type Domain = Book;
    fn descriptor() -> Descriptor {
        // as before, plus:
        // context: ContextSpec { book_delta: true, ..Default::default() }
    }
    fn new(_: &ParamValues) -> Result<Self, PluginError> { Ok(TopBook { rows: Vec::new() }) }

    /// Full book: replace all cached state.
    fn compute(&mut self, book: &BookSnapshot) -> Result<PriceLevels, PluginError> {
        self.rows = top_rows(book);
        Ok(levels(book, self.rows.clone()))
    }

    /// `book` is the validated NEW full book, `delta` what changed.
    fn book_update(&mut self, book: &BookSnapshot, delta: &BookDelta) -> Result<PriceLevels, PluginError> {
        let visible = self.rows.len() < 2 * DEPTH
            || delta.asks.iter().any(|l| l[0] <= self.rows[0].price)
            || delta.bids.iter().any(|l| l[0] >= self.rows[self.rows.len() - 1].price);
        if visible {
            self.rows = top_rows(book);
        }
        Ok(levels(book, self.rows.clone()))
    }
}
export_indicator!(Book: TopBook);
```

* Always return the complete `PriceLevels`; for the same book, `compute` and
  `book_update` should return the same result.
* A delta does not carry the previous quantity. Running sums must keep the old
  value per level, or be recomputed from `book`.
* The default `book_update` returns an unsupported error, so opting in without
  implementing it fails on the first delta.
* Opt in only if it saves work. An indicator that rescans the whole book on
  every call gains nothing over plain `compute`.

Exact wire, validation and error
rules: [WASM contract §5a](plugin-wasm-v1.md#incremental-book-updates-op-5-optional).
