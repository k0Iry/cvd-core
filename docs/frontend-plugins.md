# Frontend indicator host

Indicators run locally as imported `.wasm` files, one Worker per enabled
plugin. Bar plugins draw on the chart; `order_book` plugins draw in the Book
panel. Files stay in the browser; there are no plugin accounts or special
indicator ids. The server serves base market data, not indicator results.
See the [WASM contract](plugin-wasm-v1.md) for plugin authoring and ABI limits.

## Responsibilities

| Component | Responsibility |
|---|---|
| `cvd-server` | Ingestion, recovery, persistence and canonical bars, including cumulative CVD. |
| `crates/browser-host` | Module admission, ABI validation, limits and result fencing. |
| `crates/browser-coordinator/src/sched.rs` | Bars: scheduling, history/live precedence, warm-up, readiness, scope/revision checks and accepted values. |
| `crates/browser-coordinator/src/book.rs` | Book: one compute in flight per plugin, latest-frame planning, result fencing and staleness. |
| `static/wasm-host/host-bridge.js` | Worker calls (op 1–3 bars, op 4/5 book), coordinator binding and IndexedDB storage; descriptor/parameter approval is delegated to Rust. |
| `static/wasm-host/plugin-worker.js` | Validate before compile, instantiate and execute one request at a time. |
| `static/js/app.js` | Controls, parameter forms, chart picking, preferences, base-data transport and application of coordinator view diffs. |
| `static/js/chart.js` | Generic bar rendering by output kind, panes, readouts and display-only time labels. |
| `static/js/book-panel.js` | Moves `/book` frames to the coordinator, runs planned computes and draws admitted `price_levels` rows. |

No indicator algorithm or indicator-id dispatch lives in the chart. The public
CVD plugin projects the server's cumulative CVD; it does not re-accumulate it.

## Lifecycle

- **Import:** check file/name/size, hash and validate in a bounded Worker.
  A new plugin starts disabled. Identical bytes are a no-op; replacing a plugin
  is atomic and keeps enable intent and compatible parameters.
- **Enable / disable / remove:** enable adds the indicator's panes and series and
  starts computation; disable terminates the Worker and releases results, panes and
  series but retains the file and settings; remove also deletes the stored package.
  No server restart is needed.
- **Bar data:** the Rust coordinator selects stateless History or bounded
  LiveInit/LiveUpdate work and accepts only current results. Source/timeframe/mode
  changes withdraw old-scope values. Missing warm-up uses the shared history path.
- **Book data:** `/book` frames (exchange/market/symbol, no timeframe) are
  planned one at a time, newest first. Results are fenced on source switch,
  reconnect or resync; non-live, silent or expired books withdraw rows.
- **Faults:** stop only the affected plugin and show its status. No server/native
  fallback or automatic restart hides failures.
- **Bar lifecycle:** hidden pages cancel in-flight bar-plugin calls and pause
  computation/painting; returning resumes from the latest demand. This does not
  apply to the Book path. Unchanged bar values cause no chart writes; tail-only
  updates use the incremental path.

The indicator popup uses native checkboxes, preserves focus during updates and
stays inside the viewport. Tab/Shift+Tab navigate it; Escape closes it and returns
focus to the trigger. Toggling an indicator does not reload market data or move
the viewport. Pane proportions are kept unless the set of separate panes changes.

## Parameters and chart picking

**Params** opens a form generated from the descriptor. Edits are a draft: nothing
is computed, drawn or saved until **Apply**, which validates and commits all
fields together. Closing and reopening the form with **Params** discards the draft.

A `color` field is a swatch that opens the browser color picker. `time`, `price`
and `anchor_point` fields have a **Pick** button:

1. The menu closes and a prompt with **Cancel** appears on the chart.
2. Click or tap a candle in the price pane. Dragging still pans.
3. The menu reopens with the picked fields filled in and other edits kept.
4. Press **Apply**.

Cancel, Escape, the Indicators button, a source/timeframe/mode change or leaving
the page ends the pick without changing the draft. The menu stays closed unless
the Indicators button was used; reopening it shows the draft.

* The time is the candle's canonical time, the **last second** of its bucket. The
  field holds UTC epoch seconds with a UTC preview, while the chart labels candles
  by **open** time in the display time zone. A 1m candle labelled 12:00 in UTC
  gives 12:00:59.
* If a loaded candle ends at exactly that second, the preview also shows
  `Candle <open>–<end>` in the display time zone. The label follows timeframe and
  zone; the value does not change. No label means no such candle is loaded.
* The price is the one under the pointer, unrounded, not the candle's close. It is
  a plain number in the charted quote: no currency is stored and USD, USDT and USDC
  are not converted.
* The form shortens a price of more than ten significant digits to two decimals, or
  to five significant digits if that shows more. This is display only, not a tick
  size: the exact number is in the tooltip and is what **Apply** saves. Editing the
  field replaces it with the typed number.
* Applied values are stored in this browser, once per indicator, and shared by all
  sources, symbols, timeframes and modes. Pick again after changing symbol.
* Replacing a plugin keeps values that are still valid; others return to defaults.
  Removing it deletes them.
* Picking or applying an old time does not load more history.

## Rendering rules

* Price pane is host-owned (candles + hidden whitespace **backbone** series
  holding every cached timestamp). Backbone never belongs to a plugin; plugin
  data can never extend the time axis.
* `pane: "price"` overlays price; `pane: "separate"` → one pane per
  (indicator, `pane_group` ?? output key), in discovery order.
* Kinds: `line` → 1 native line; `histogram` → 1 native histogram + zero
  line; `dual_range` → separate pane: dual-range histogram around 0 (`upper`,
  `lower` signed); price pane: two band-edge lines; `segmented_lines` → per
  layer ≤ 2 series (one custom history series + one native tail carrying the
  last-value label when `tail_marker`). No per-gap series.
* `styled_line` → 1 custom line (solid, dashed or dotted), no price line or
  last-value label; `null` breaks it and a lone value draws as a dot. `band` → 1
  custom series, continuous fill + both edges, in either pane; `marker` → 1 custom
  series with up to 256 most recent visible glyphs; `readout` → text only, no series.
  Fields and limits: [chart vocabulary](plugin-api-v1.md#chart-vocabulary).
* Two or more bar-type outputs (histogram/dual_range) in one separate pane are
  alternatives → generated mode `<select>`; the other drawn kinds always draw.
* `readout_only` lines are never drawn; they appear in the pane readout (Flow
  `Total` in both modes).
* The **Price** label expands to list every enabled `readout` and `readout_only`
  value of the price pane, separated by ` · `. Drawn price outputs are not listed.
* `colors`: line [stroke]; histogram [up, down]; dual_range [upper, lower];
  segmented one per layer; styled_line [stroke]; marker [fill]; band [upper,
  lower, fill], missing ones use the first. A `color_param` replaces the first
  color with the applied parameter value, for drawing only.
* `widths`: empty = native default (segmented, styled_line and band 1), one value =
  whole output, one per layer for segmented. For a marker it is the radius (default
  4, drawn within 2..8 px).
* Missing value (absent, `null`, non-finite) = whitespace; true zero stays
  zero. A `band` bar missing either edge is a gap. Faulted/unavailable/disabled
  outputs are cleared and labelled.

### Layout budget

* Limits: 3 separate panes per bar indicator; 5 separate panes and 64 chart series
  for all **enabled** bar indicators together. Disabled ones have no panes or series
  and do not count, nor do host series and order-book plugins. An indicator whose
  toggle is still being saved keeps its share until the write settles.
* Pane cost = distinct separate panes, including those with only `readout_only` or
  `readout` outputs; outputs of one indicator with the same `pane_group` share a
  pane. Series cost = 2 per `segmented_lines` layer, 2 per price-pane `dual_range`,
  0 for `readout_only` and `readout`, else 1 (`styled_line`, `band`, `marker`).
* 64 series fit one `segmented_lines` output of 32 layers, the SDK maximum. The limit
  is structural: it does not bound paint latency, browser memory or CPU. What the
  page stores is bounded separately, by the [value budget](#value-budget).

The budget applies at different moments:

| When | Result |
|---|---|
| Import of an indicator over a limit by itself | Refused, although a new import starts disabled. Nothing is stored. |
| Import of any other new indicator | Stored disabled, even if the page is full. |
| Replacing an enabled indicator | The new version must also fit the page; otherwise the previous version is kept. |
| Enabling one that does not fit | Refused with `<reason> — not enabled`. Nothing is saved and running indicators are unaffected. Disable another one first. |
| Stored enabled set that does not fit, e.g. saved under a higher limit | Admitted in import order. One that can never fit is skipped; the first to overflow the page also holds all later ones. |

A held row stays ticked and shows `not running: <reason>`. It can be unticked, edited
or removed, and starts by itself once disabling or removing others makes room.

Suspension is separate: a hidden page pauses bar computation and painting, but
enabled indicators keep their share. Layout changes made meanwhile are applied at
the next visible paint.

### Value budget

The layout budget bounds what is drawn. What is *stored* is a different quantity:
a `readout` draws nothing and still has a value per bar, a band is one series and
two numbers, a `segmented_lines` layer is two series and one number. The trusted
coordinator therefore bounds stored values separately:

* An indicator's size is the numbers one bar can hold across its declared outputs
  (`dual_range`/`band` 2, `segmented_lines` one per layer, every other bar output
  1) times the bars cached **right now**. It is known before any work is done.
* Limits: 1,500,000 values per indicator and 2,500,000 for all running indicators
  together. The public CVD, CVD (UTC reset) and Flow use 6 per bar between them; a
  four-output indicator with four layers each uses 16.
* The cache grows as you scroll back, so the budget is checked on every data
  update, on load and whenever the running set changes, not once at import.
* The limits come from the coordinator's own memory cap (512 MiB). With the page
  at its limit, 31,250 bars cached and the largest admissible result arriving in
  one frame, the coordinator peaks at 366 MiB.
* Over a limit, only that indicator is paused: its Worker is released and its
  values are withdrawn. The row and the status badge say why, with the threshold at
  which it comes back: `needs … values for … cached bars (limit … per indicator,
  resumes at … or fewer)`, or for the page limit `its … values would bring the page
  to …`. Nothing about its installation, parameters or enabled state changes, and
  it is not a fault.
* The page limit admits indicators in menu order, so the same set always gives the
  same result.
* A paused indicator resumes by itself once it fits with an eighth to spare, for
  example after the cache is trimmed or another indicator is disabled.

The cache target of 9,600 bars is not a hard cap (bars in view, warm-up history
and the range being loaded are kept), which is why the budget uses the real count.

### Indicator runtime failures

Prices, history and the realtime feed do not depend on the indicator runtime (the
trusted coordinator on the main thread). If it fails with a WebAssembly trap or an
unreadable reply:

* Every indicator value is withdrawn at once; nothing computed before the failure
  stays on screen as current. The order-book panel withdraws its levels at the
  same moment and says, where they were, **Runtime restarting…** or **Runtime
  stopped** with the reason.
* The status badge shows **Indicators restarting…**. The connection status is
  unchanged: this is not a reconnect, and no history is requested again.
* The runtime is restarted once and the enabled indicators recompute from the bars
  already cached.
* A second failure within two minutes is not retried. The badge becomes
  **Indicators stopped · Retry**; clicking it (or Enter/Space) starts the runtime
  again. Until then the page is price-only. If an order-book indicator is
  enabled, its panel shows the same **Retry** under **Runtime stopped**; the
  panel is shown for as long as one is enabled, also when none could be started.
* Installed indicators, their parameters and which ones are enabled are never
  changed by a runtime failure, and no indicator is marked faulty for it: the
  indicator that happened to be running is not necessarily the cause.

An indicator's own failures (trap, timeout, invalid output, over a budget) are
separate and still stop only that indicator.

### Price scale

The **↕** button beside the **Price** label sets how far price overlays may extend
the automatic scale beyond the visible candles, on each side:

| Mode | Reach, in visible candle high-low spans | Candles keep at least |
|---|---|---|
| **Balanced** (default) | 1 | 1/3 of the range |
| **Fit Indicators** | 8 | 1/17 of the range |
| **Price Only** | none, overlays are ignored | all of it |

* The shares are of the raw price range, before chart margins, not of pane pixels.
* An overlay wholly beyond the reach does not move the scale, so **Fit Indicators**
  does not guarantee that every level is visible. Off-screen overlays keep their
  data, readouts and drawing.
* The span is that of the visible candles; panning or zooming changes the reach.
* Changing the mode returns a manually dragged price scale to automatic. It does not
  move the time range or affect separate panes.
* The mode is one browser-wide preference for all sources, symbols and timeframes.

## Lightweight Charts integration (pinned 5.3.0)

Application invariants (not workarounds; keep on upgrade): stable backbone
timeline, render window + timestamp reanchor, programmatic-range suppression
(LWC fires range events lazily at its next paint), `historicalUpdate` for
older-point writes, custom segmented history + native tail, hover = latest bar
until a real pointer event after a dataset reset, `hoveredSeriesOnTop: false`
(5.2+ default would re-stack history over the tail), and no chart mutation
while hidden/pagehidden (one coalesced paint on return).

Remaining library-dependent assumptions, each with its retirement check:

| Assumption | Why | Retire / re-verify when |
|---|---|---|
| Pane labels are laid out synchronously in our `ResizeObserver` | 5.3 autoSize RO (created first by `createChart`) repaints synchronously | Upgrade changes autosize: `pane_label_resize` scenario must stay green |
| Steady state: one post-paint frame after programmatic pane changes; first layout: a second frame after the initial `setHeight` shares | Pane heights update only at LWC's next paint | A synchronous pane-size API/event lands |
| `drawSegmentHistory` mirrors native line stroke (butt cap, round join) | Pixel parity with the native tail | `lwc-segmented-hover-browser.mjs` 11/11 |
| Each autoscale pass calls the series providers in insertion order; the host adds candles first | Overlay limits need the candle range of the same pass | Any upgrade: the display regression below must stay green |

Removed on 5.3 (do not reintroduce): manual `chart.resize()` under autoSize
(ignored by LWC), the extra frame before steady-state label layout and on
container resize, and feature-detection guards for
`takeScreenshot`/`createPriceLine`. Witness: `pane_label_resize`.

Kept as UI behaviour (not a crash workaround): `clearCrosshairPosition()`
before a dataset reset. LWC 5.2.1 (PR #2110) fixed the old "Value is null"
throw, but without the clear the 5.3 native crosshair stays painted over the
empty chart while a new source/timeframe loads (`hover_reload_latest`).

## Base-data wire

Each endpoint has one format, with no version or option negotiation.

`/history` and `/ws` requests must name the source's `series`: `spot-v1` for all
spot markets, including Binance spot, or `contracts-drb-v1` for contracts.
Missing or wrong is HTTP 409. Example:
`/history?exchange=binance&market=spot&symbol=BTC&tf=1m&series=spot-v1`.

- **`/history`:** bars carry no `quality` field. Quality evidence is in the
  top-level `quality_v1` array of positional tuples, in bar order. Bars without
  evidence have no entry; the array is absent if no bar has any. The response
  must carry the exact `series` and an integer producer `epoch`. Schema:
  [`history_quality.rs`](../crates/cvd-server/src/history_quality.rs).
- **`/ws`:** chart data and invalidation frames must carry `series`, `epoch` and
  an explicit `rev` (nonnegative safe integer). `{"type":"heartbeat"}` is sent
  every 15 s to every client, with no opt-in. It carries no market data and only
  shows that the connection is alive.
- **`/book`:** starts with a full `book` frame with `rev`, then sends `book_delta`
  frames: all fields except levels, plus `rev`, `base_rev`, `levels` (full bid
  and ask counts) and the changed `[price, qty]` (qty 0 = removed). A delta
  applies only when `base_rev` is the last `rev` received. The server may send a
  full frame at any time. On a gap or count mismatch the panel sends
  `{"type":"resync"}` and gets a full frame, or reconnects after 3 s.

The panel rebuilds the exact full depth from `/book`. Plugins get their own
input: op 4 snapshots, plus op 5 updates if they declare `context.book_delta`
([WASM contract §5a](plugin-wasm-v1.md#5a-live-order-book-plugins-op-4)).

## Base-data fencing

Book frames are fenced by the Book
coordinator (above). Base-bar `rev` values are fenced within a
WebSocket connection epoch; reconnect starts a new epoch and reload clears the
fence. These transport epochs are separate from plugin request revision/sequence
rules. See [source identities and units](instruments.md) and
[source selection](usdc-ui.md).

## Local checks

Run from the repository root with Rust and Node 22. The browser check also needs
Chromium (`CVD_CHROMIUM` can select its path):

```sh
bash scripts/node-unit-gate.sh ../cvd-node-check
bash scripts/core-app-gate.sh ../cvd-browser-check 1
```

The first builds the coordinator and runs browser-free unit contracts. The second
builds the host/coordinator and core-owned **TEST-ONLY** plugins, then exercises the
real app and Worker through the file input. It does not validate an author's own
plugin; use the [authoring guide](https://github.com/k0Iry/cvd-indicators/blob/master/docs/authoring.md#4-test)
for that.

Optional display regression. `CVD_WASM_DIR` needs the `FILES` modules of the harness;
`static/wasm-host/` needs the built `cvd_browser_coordinator.wasm`:

```sh
CVD_LOCAL_SUITE=external CVD_EXTERNAL_SUITE="$PWD/tests/display-budget.browser.mjs" \
  CVD_WASM_DIR=/path/to/wasm CVD_LOCAL_OUT=../cvd-display-check node tests/local-wasm-browser.mjs
```

### Anchor Lab

[Anchor Lab](../tests/fixtures/wasm/chart-vocab/src/lib.rs) is a public teaching
example of the [chart vocabulary](plugin-api-v1.md#chart-vocabulary), not a trading
signal. Build it from the repository root (Rust with the `wasm32-unknown-unknown`
target):

```sh
cargo build --locked --manifest-path tests/fixtures/wasm/chart-vocab/Cargo.toml \
  --target wasm32-unknown-unknown --release --target-dir ../anchor-lab
```

Cargo reads the required memory limit from the root `.cargo/config.toml`. Building
from outside the repository, or with `RUSTFLAGS` set, drops it and the import fails.

Then, in a current CVD page:

1. **Indicators → Import .wasm…** and choose
   `../anchor-lab/wasm32-unknown-unknown/release/chart_vocab_demo.wasm`.
2. Enable **Anchor Lab**. The channel appears around price; the ray and diamond stay
   hidden until an anchor is set.
3. Open **Params**, press **Pick** beside **Anchor** and click a candle. The form
   reopens with its time and the clicked price.
4. Press **Pick** beside **Level** and click a price near the candles; the default
   30000 may be off-screen. Optionally pick **Level since** and change **Ray color**.
5. Press **Apply**. The dashed ray and the diamond start at the anchor, the dotted
   level at **Level since**, and the price readout shows close minus level.
6. Change timeframe. The values stay; the diamond shows only where a bar has exactly
   the anchor time.

To review the controls: **Level since** (time), **Level** (price) and **Anchor**
(both) each have their own **Pick**; **Ray color** is a swatch without one. Check
that a pick fills only its own field and nothing redraws before **Apply**.

Optional browser check of the same flow:

```sh
CVD_LOCAL_SUITE=external CVD_EXTERNAL_SUITE="$PWD/tests/chart-vocab.browser.mjs" \
  CVD_DEMO_WASM="$PWD/../anchor-lab/wasm32-unknown-unknown/release/chart_vocab_demo.wasm" \
  CVD_WASM_DIR=/path/to/wasm CVD_LOCAL_OUT=../cvd-chart-check node tests/local-wasm-browser.mjs
```

It has the same prerequisites as the display regression above: Node 22, Chromium
(`CVD_CHROMIUM` if not `/usr/bin/chromium`), all `FILES` modules in `CVD_WASM_DIR`,
and the built `cvd_browser_coordinator.wasm` in `static/wasm-host/`.

### Layout, scale and paint checks

These suites run the real app in Chromium. Build every module from the **same
checkout**: the harness serves `static/` from the checkout but takes
`cvd_browser_host.wasm` from `CVD_WASM_DIR`, so an older host there gives false
results (for example, no descriptor reasons). It also requires all six modules
below, even those a suite does not use. From the repository root, in bash, with the
`wasm32-unknown-unknown` target installed and `RUSTFLAGS` unset:

```sh
W=$(cd .. && pwd)/cvd-layout-check T=wasm32-unknown-unknown
mkdir -p "$W/modules" "$W/paint"

cargo build --locked --profile wasm-release --target $T --target-dir "$W/host" \
  -p cvd-browser-host -p sample-indicator -p stateful-indicator -p hostile-wasm-plugin
cp "$W/host/$T/wasm-release/"{cvd_browser_host,sample_indicator,stateful_indicator,hostile_wasm_plugin}.wasm "$W/modules/"

cargo build --locked --release --target $T --target-dir "$W/coordinator" \
  --manifest-path crates/browser-coordinator/Cargo.toml
cp "$W/coordinator/$T/release/cvd_browser_coordinator.wasm" static/wasm-host/

# TEST-ONLY stand-ins; the public CVD and Flow modules work too.
for f in cvd flow; do
  cargo build --locked --release --target $T --target-dir "$W/$f" --features $f \
    --manifest-path tests/fixtures/wasm/interaction-plugin/Cargo.toml
  cp "$W/$f/$T/release/interaction_fixture.wasm" "$W/modules/cvd_indicator_$f.wasm"
done

# One module per PAINT_CASE, a build-time variable.
for c in pane1a pane1b pane1c pane1d pane3 pane4 marker9 mixed49; do
  PAINT_CASE=$c cargo build --locked --release --target $T --target-dir "$W/paint-build" \
    --manifest-path tests/fixtures/wasm/paint-load/Cargo.toml
  cp "$W/paint-build/$T/release/paint_load.wasm" "$W/paint/$c.wasm"
done
```

`pane4` and `marker9` are deliberately over a limit. All cases are listed in the
[fixture](../tests/fixtures/wasm/paint-load/src/lib.rs); an unknown one fails the
build. The scale suite also needs the [Anchor Lab](#anchor-lab) module. Then, with
Node 22 and Chromium (`CVD_CHROMIUM` if not `/usr/bin/chromium`):

```sh
export CVD_LOCAL_SUITE=external CVD_WASM_DIR="$W/modules"

CVD_EXTERNAL_SUITE="$PWD/tests/active-layout.browser.mjs" CVD_PAINT_DIR="$W/paint" \
  CVD_LOCAL_OUT="$W/out-layout" node tests/local-wasm-browser.mjs

CVD_EXTERNAL_SUITE="$PWD/tests/scale-modes.browser.mjs" \
  CVD_DEMO_WASM="$PWD/../anchor-lab/wasm32-unknown-unknown/release/chart_vocab_demo.wasm" \
  CVD_LOCAL_OUT="$W/out-scale" node tests/local-wasm-browser.mjs

CVD_EXTERNAL_SUITE="$PWD/tests/paint-load.browser.mjs" CVD_PAINT_CASE=mixed49 \
  CVD_PAINT_WASM="$W/paint/mixed49.wasm" CVD_LOCAL_OUT="$W/out-paint" \
  node tests/local-wasm-browser.mjs
```

The paint suite checks function only and prints timings as `PAINT_RESULT` lines; it
never judges them. Compare builds on the same machine with the same settings.
`CVD_PAINT_CASE` is only the label in the result; `CVD_PAINT_WASM` selects the module,
and without it the bare chart is measured. Further options are in the file header.

### Order-book gate

The order-book gate also needs PostgreSQL binaries, an order-book module and, for
`replay`, the two public bar indicators:

```sh
CVD_BOOK_WASM=/path/to/orderbook.wasm CVD_PG_BIN=/path/to/postgres/bin \
  CVD_BAR_WASM_DIR=/path/to/bar-indicators \
  bash scripts/book-gate.sh ../cvd-book-check replay
```

`replay` uses a synthetic feed and fails without evidence of op 5 updates, so the
module must declare `context.book_delta`. It also checks the CVD and Flow values
beside the book, so `CVD_BAR_WASM_DIR` must name a directory with
`cvd_indicator_cvd.wasm` and `cvd_indicator_flow.wasm`; the gate refuses to start
without it. `real` uses public Binance data instead, and there the directory is
optional.

Push/PR CI is browser-free. Real-browser checks remain available locally and on
manual `workflow_dispatch`; these commands are not needed to deploy or use CVD.
