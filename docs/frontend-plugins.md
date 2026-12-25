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
| `static/js/app.js` | Controls, preferences, base-data transport and application of coordinator view diffs. |
| `static/js/chart.js` | Generic bar rendering by output kind, panes, readouts and display-only time labels. |
| `static/js/book-panel.js` | Moves `/book` frames to the coordinator, runs planned computes and draws admitted `price_levels` rows. |

No indicator algorithm or indicator-id dispatch lives in the chart. The public
CVD plugin projects the server's cumulative CVD; it does not re-accumulate it.

## Lifecycle

- **Import:** check file/name/size, hash and validate in a bounded Worker.
  A new plugin starts disabled. Identical bytes are a no-op; replacing a plugin
  is atomic and keeps enable intent and compatible parameters.
- **Enable / disable / remove:** enable starts computation; disable terminates
  the Worker and clears results but retains the file and settings; remove also
  deletes the stored package. No server restart is needed.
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
the viewport.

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
* Two or more bar-type outputs (histogram/dual_range) in one separate pane are
  alternatives → generated mode `<select>`; lines always draw.
* `readout_only` lines are never drawn; they appear in the pane readout (Flow
  `Total` in both modes).
* `colors`: line [stroke]; histogram [up, down]; dual_range [upper, lower];
  segmented one per layer. `widths`: empty = native default (segmented 1),
  one value = whole output, one per layer for segmented.
* Missing value (absent, `null`, non-finite) = whitespace; true zero stays
  zero. Faulted/unavailable/disabled outputs are cleared and labelled.

### Layout budget and price scale

* Limits: 3 separate panes per bar indicator, 5 for all installed ones, 96 chart
  series. Disabled indicators count (their panes and series exist); host series and
  order-book plugins do not. The 3 is a ceiling, not a reservation.
* Pane cost = distinct separate panes, including `readout_only` ones; outputs of
  one indicator with the same `pane_group` share a pane. Series cost = 2 per
  `segmented_lines` layer, 2 per price-pane `dual_range`, 0 for `readout_only`, else 1.
* An import that does not fit is not stored; a rejected replacement keeps the
  previous version, an accepted one keeps its place in import order.
* Stored indicators are admitted in import order. One that can never fit is skipped;
  the first to overflow the page also holds all later ones. Held rows show why, keep
  file and settings, and can only be removed. Each removal re-checks the rest.
* This bounds chart layout, not whole-browser memory or CPU.
* Price overlays extend autoscale by at most one visible candle high-low span per
  side. Levels beyond it may be off-screen; their data and drawing are not deleted.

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

The order-book gate also needs PostgreSQL binaries and an order-book module:

```sh
CVD_BOOK_WASM=/path/to/orderbook.wasm CVD_PG_BIN=/path/to/postgres/bin \
  bash scripts/book-gate.sh ../cvd-book-check replay
```

`replay` uses a synthetic feed and fails without evidence of op 5 updates, so the
module must declare `context.book_delta`. `real` uses public Binance data instead.
`CVD_BAR_WASM_DIR` optionally names a directory with `cvd_indicator_cvd.wasm` and
`cvd_indicator_flow.wasm` to include in the run.

Push/PR CI is browser-free. Real-browser checks remain available locally and on
manual `workflow_dispatch`; these commands are not needed to deploy or use CVD.
