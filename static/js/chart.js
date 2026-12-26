// Chart and readout presentation (no DOM, no network, no plugin policy).
// Values arrive as the app's read-only projection of the Rust coordinator's
// accepted results; this module only turns descriptors and values into
// panes, LWC series writes, readout text and display-only time labels.
// LightweightCharts and the dual-range plugin are injected by the app
// (`deps`), so this file stays importable by Node tests.

// ------------------------------------------------------------ Descriptor registry
// Generic, descriptor-driven indicator registry. Descriptors arrive already
// APPROVED by the Rust coordinator (`approve`: SDK Descriptor::validate) at
// restore/import; this projection adds no schema/type/range policy of its own,
// only display sanitising (text length, CSS colour/width, label fallbacks).
// No plugin ID is special here: panes, controls, exclusive modes, styles and
// readouts all derive from the descriptor.
//
// UI policies (generic, documented in docs/frontend-plugins.md):
//  * pane "price" overlays the host Price pane; pane "separate" gets one pane
//    per (plugin, pane_group ?? output key).
//  * In a separate pane, bar-type outputs (histogram, dual_range) are
//    alternatives: if there are two or more, the pane label shows a mode
//    select and only the selected one is drawn (overlapping bar series are
//    unreadable). Line outputs always draw.
//  * colors: line [stroke]; histogram [up, down]; dual_range [upper, lower];
//    segmented_lines one colour per layer (cycled).
//  * widths (SDK OutputSpec.widths): empty = renderer default (native LWC
//    line width for lines, 1 for segmented layers); one value = whole output;
//    one per layer for segmented_lines.
//  * readout_only line outputs are never drawn: they only appear in their
//    pane's readout (e.g. a Total next to whichever visual mode is active).
//    readout outputs are the same with a fixed number of decimals.
//  * styled_line [stroke], marker [fill], band [upper, lower, fill]; a missing
//    band colour falls back to the first. widths[0] is the stroke width
//    (default 1), or the marker radius in CSS px (default 4, clamped 2..8).

const COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\([0-9., ]+\))$/
const DEFAULT_COLORS = ["#56ccf2", "#f2994a", "#bb6bd9", "#27ae60", "#eb5757", "#f2c94c"]
const STROKES = ["solid", "dotted", "dashed"]   // index = LWC LineStyle
const MARKER_SHAPES = ["circle", "square", "diamond", "arrow_up", "arrow_down"]
const intIn = (value, min, max, fallback) => Number.isInteger(value) && value >= min && value <= max ? value : fallback

function text(value, fallback, max = 80) {
    return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : fallback
}
function widthAt(widths, index, fallback) {
    const value = Array.isArray(widths) && widths.length ? widths[widths.length === 1 ? 0 : index] : undefined
    return Number.isInteger(value) && value >= 1 && value <= 16 ? value : fallback
}
function colorAt(colors, index, fallback) {
    const value = Array.isArray(colors) && colors.length ? colors[index % colors.length] : undefined
    return typeof value === "string" && COLOR_RE.test(value) ? value : fallback
}

export function normalizeOutput(plugin, raw, order) {
    const group = raw.pane_group == null ? null : String(raw.pane_group)
    const colors = raw.colors
    const readoutOnly = raw.readout_only === true || raw.type === "readout"
    const output = {
        key: `${plugin.id}/${raw.key}`,
        pluginId: plugin.id,
        id: raw.key,
        order,
        kind: raw.type,
        label: text(raw.label, raw.key),
        paneId: raw.pane === "price" ? "price" : `${plugin.id}:${group ?? raw.key}`,
        paneGroup: group,
        style: {
            color: colorAt(colors, 0, DEFAULT_COLORS[order % DEFAULT_COLORS.length]),
            upColor: colorAt(colors, 0, "#27ae60"),
            downColor: colorAt(colors, 1, "#eb5757"),
            lineWidth: widthAt(raw.widths, 0, undefined),
        },
        readoutOnly,
        layers: null,
        tailMarker: false,
        // Full re-render cadence for outputs that cannot be patched per tick.
        throttled: raw.type === "segmented_lines",
    }
    if (raw.type === "segmented_lines") {
        output.tailMarker = raw.tail_marker === true
        output.layers = Array.from({ length: raw.layers }, (_, index) => ({
            index, color: colorAt(colors, index, DEFAULT_COLORS[index % DEFAULT_COLORS.length]), lineWidth: widthAt(raw.widths, index, 1),
        }))
    }
    const style = output.style
    if (raw.type === "styled_line" || raw.type === "band") {
        style.lineWidth = widthAt(raw.widths, 0, 1)
        style.stroke = STROKES.includes(raw.style) ? raw.style : "solid"
    }
    if (raw.type === "band") {
        style.upColor = style.color
        style.downColor = colorAt(colors, 1, style.color)
        style.fillColor = colorAt(colors, 2, style.color)
        style.fillOpacity = intIn(raw.fill_opacity, 0, 100, 0)
    }
    if (raw.type === "marker") {
        style.shape = MARKER_SHAPES.includes(raw.shape) ? raw.shape : "circle"
        style.radius = Math.min(8, Math.max(2, widthAt(raw.widths, 0, 4)))
    }
    if (raw.type === "readout") output.precision = intIn(raw.precision, 0, 8, 2)
    return output
}

// Display identity of a descriptor, also for indicators outside the registry.
export function describePlugin(raw) {
    return {
        id: raw.id,
        version: text(raw.version, "", 40),
        label: text(raw.name, raw.id, 60),
        description: text(raw.description, "", 240),
    }
}

export function normalizeDescriptor(raw) {
    const plugin = { ...describePlugin(raw), defaultEnabled: true, outputs: [] }
    plugin.outputs = raw.outputs.map((output, index) => normalizeOutput(plugin, output, index))
    return plugin
}

const isBarKind = output => !output.readoutOnly && (output.kind === "histogram" || output.kind === "dual_range")

// `descriptors` are approved local plugin descriptors (record ids already
// validated against descriptor ids on import/restore).
// Returns { plugins, rejected, panes, signature }:
//  * plugins: valid descriptors;
//  * rejected: duplicate or invalid descriptors (never half-registered).
export function buildRegistry(descriptors) {
    const plugins = []
    const rejected = []
    const seen = new Set()
    for (const descriptor of Array.isArray(descriptors) ? descriptors : []) {
        if (!descriptor) continue
        const id = descriptor.id
        if (seen.has(id)) { rejected.push({ id, message: `duplicate indicator id ${id}` }); continue }
        seen.add(id)
        try {
            plugins.push(normalizeDescriptor(descriptor))
        } catch (error) {
            rejected.push({ id, message: String(error?.message ?? error) })
        }
    }
    const panes = [{ id: "price", label: "Price", outputs: [], groups: new Map() }]
    const paneById = new Map([["price", panes[0]]])
    for (const plugin of plugins) {
        const separate = new Set(plugin.outputs.filter(o => o.paneId !== "price").map(o => o.paneId))
        for (const output of plugin.outputs) {
            let pane = paneById.get(output.paneId)
            if (!pane) {
                const label = separate.size > 1 && output.paneGroup ? `${plugin.label} · ${output.paneGroup}` : plugin.label
                pane = { id: output.paneId, label, outputs: [], groups: new Map() }
                panes.push(pane); paneById.set(pane.id, pane)
            }
            pane.outputs.push(output)
        }
    }
    for (const pane of panes) {
        if (pane.id === "price") continue
        const alternatives = pane.outputs.filter(isBarKind)
        if (alternatives.length > 1) {
            const key = pane.id
            pane.groups.set(key, { key, label: pane.label, outputs: alternatives })
            for (const output of alternatives) output.groupKey = key
        }
    }
    panes.forEach((pane, index) => { pane.index = index })
    const signature = JSON.stringify(plugins.map(p => [p.id, p.version, p.outputs.map(o => [o.id, o.kind, o.label, o.paneId, o.readoutOnly, o.precision, o.layers, o.style])]))
    return { plugins, rejected, panes, signature }
}

// Layout budget of the enabled bar indicators; a disabled one has no panes or
// series. Series are the most a renderer can
// create (a segmented layer has a history and a tail; a price dual_range two
// edges; band, marker and styled_line one each; readouts none). 64 fits one
// segmented output of 32 layers, the SDK maximum; it does not bound paint time.
const LAYOUT_LIMITS = { pluginPanes: 3, panes: 5, series: 64 }

function layoutCost(plugin) {
    const panes = new Set(plugin.outputs.map(o => o.paneId).filter(id => id !== "price"))
    const series = plugin.outputs.reduce((n, o) => n + (o.readoutOnly ? 0
        : o.kind === "segmented_lines" ? o.layers.length * 2
        : o.kind === "dual_range" && o.paneId === "price" ? 2 : 1), 0)
    return { panes: panes.size, series }
}

// Which of these descriptors (in import order) must stay out of the registry:
// id -> reason. One that can never fit is held alone. The first that overflows
// the page holds everything after it too, so taking an indicator away can only
// admit more and never stops a running one.
export function heldByLayout(descriptors) {
    const max = LAYOUT_LIMITS
    const held = new Map()
    let panes = 0, series = 0, blocker = ""
    for (const plugin of buildRegistry(descriptors).plugins) {
        const cost = layoutCost(plugin)
        if (cost.panes > max.pluginPanes) { held.set(plugin.id, `needs ${cost.panes} panes (limit ${max.pluginPanes} per indicator)`); continue }
        if (cost.series > max.series) { held.set(plugin.id, `needs ${cost.series} chart series (limit ${max.series})`); continue }
        const reason = blocker ? `waits behind ${blocker}, which is over the page limit`
            : panes + cost.panes > max.panes ? `page would need ${panes + cost.panes} indicator panes (limit ${max.panes})`
            : series + cost.series > max.series ? `page would need ${series + cost.series} chart series (limit ${max.series})` : ""
        if (reason) { held.set(plugin.id, reason); blocker ||= plugin.label; continue }
        panes += cost.panes
        series += cost.series
    }
    return held
}

// The active output of an exclusive group: persisted choice, else first declared.
export function activeGroupOutput(group, choice) {
    return group.outputs.find(o => o.key === choice) ?? group.outputs[0]
}

function formatCompact(value) {
    if (!Number.isFinite(value)) return "unavailable"
    const absolute = Math.abs(value)
    if (absolute >= 1e9) return `${(value / 1e9).toFixed(2)}B`
    if (absolute >= 1e6) return `${(value / 1e6).toFixed(2)}M`
    if (absolute >= 1e3) return `${(value / 1e3).toFixed(2)}K`
    return value.toLocaleString(undefined, { maximumFractionDigits: 2 })
}

// Readout of one output value for the hovered/latest bar, by kind only.
// segmented_lines has no compact readout (native tails carry last values).
export function readoutText(output, value) {
    const num = v => formatCompact(typeof v === "number" ? v : NaN)
    if (output.kind === "segmented_lines") return ""
    if (output.kind === "readout") return `${output.label} ${scalarOf(value) === null ? "unavailable" : value.toFixed(output.precision)}`
    // No marker on this bar is a normal answer, not missing data.
    if (output.kind === "marker" && scalarOf(value) === null) return `${output.label} —`
    if (output.kind === "dual_range" || output.kind === "band") {
        const ok = value && typeof value === "object"
        return `${output.label} ${num(ok ? value.upper : NaN)} / ${num(ok ? value.lower : NaN)}`
    }
    return `${output.label} ${num(value)}`
}

// ------------------------------------------------------------ Renderers
// Generic renderer adapters, one per declarative output kind. A renderer owns
// a bounded set of chart series for exactly one output:
//   line            -> 1 native LineSeries
//   histogram       -> 1 native HistogramSeries (+ optional zero price line)
//   dual_range      -> separate pane: 1 dual-range histogram custom series
//                      around base 0 (+ zero line); price pane: 2 native
//                      lines (upper/lower band edges)
//   segmented_lines -> per layer at most 2 series: one custom series for all
//                      earlier segments + one native tail series that alone
//                      carries the last-value label / crosshair marker when
//                      the descriptor sets tail_marker.
//   styled_line, band, marker -> 1 custom series each (a native line would
//                      join its neighbours across whitespace)
// Missing values (absent key, null, non-finite) are whitespace, never zero.
// Gaps are never bridged. No per-gap series fan-out.

// Price-pane autoscale: candles own the range. An overlay may extend it by at
// most `reach` visible high-low spans per side, so candles keep at least
// 1 / (1 + 2 * reach) of the raw linear price range (balanced 1/3, fit 1/17),
// before LWC adds visual margins; this is not a share of pane pixels. A series
// wholly beyond that reach does not move the scale, and in price mode none does;
// its data, readout and drawing are untouched.
// Ordering assumption of the pinned Lightweight Charts (recheck on upgrade):
// each autoscale pass calls one provider per series, in insertion order,
// and the host adds candles first: overlays always read this pass's range.
const OVERLAY_REACH = new Map([["balanced", 1], ["fit", 8], ["price", null]])

export function createPriceAutoscale(initialMode = "balanced") {
    let candles = null, mode
    // Unknown modes fall back to balanced; returns the mode in effect.
    const setMode = next => mode = OVERLAY_REACH.has(next) ? next : "balanced"
    setMode(initialMode)
    return {
        setMode,
        candles(base) {
            const info = base()
            candles = info?.priceRange ?? null
            return info
        },
        overlay(base) {
            if (mode === "price") return null
            const info = base(), range = info?.priceRange
            if (!candles || !range) return info
            const reach = OVERLAY_REACH.get(mode) * (candles.maxValue - candles.minValue)
            const minValue = Math.max(range.minValue, candles.minValue - reach)
            const maxValue = Math.min(range.maxValue, candles.maxValue + reach)
            return minValue <= maxValue ? { ...info, priceRange: { minValue, maxValue } } : null
        },
    }
}

// Separate panes keep LWC's own autoscale.
const autoscaleOptions = (deps, output) => output.paneId === "price" ? { autoscaleInfoProvider: deps.overlayAutoscale } : {}

function compactPriceFormat() {
    return {
        type: "custom",
        formatter: p => {
            const a = Math.abs(p)
            if (a >= 1e9) return (p / 1e9).toFixed(2) + "B"
            if (a >= 1e6) return (p / 1e6).toFixed(2) + "M"
            if (a >= 1e3) return (p / 1e3).toFixed(2) + "K"
            return p.toFixed(0)
        },
    }
}

function scalarOf(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null
}

export function linePoint(time, value) {
    const v = scalarOf(value)
    return v === null ? { time } : { time, value: v }
}

export function histogramPoint(time, value, style) {
    const v = scalarOf(value)
    return v === null ? { time } : { time, value: v, color: v >= 0 ? style.upColor : style.downColor }
}

// dual_range value { upper, lower } (signed, relative to base 0) maps to the
// official dual-range slots [upOuter, upInner, downOuter, downInner]. A true
// zero stays zero (never negative zero, never a gap).
export function dualRangePoint(time, value) {
    const upper = scalarOf(value?.upper), lower = scalarOf(value?.lower)
    if (upper === null || lower === null) return { time }
    return { time, values: [upper === 0 ? 0 : upper, 0, lower === 0 ? 0 : lower, 0] }
}

// band value { upper, lower }: either edge missing makes the whole bar a gap.
export function bandPoint(time, value) {
    const upper = scalarOf(value?.upper), lower = scalarOf(value?.lower)
    return upper === null || lower === null ? { time } : { time, upper, lower }
}

function bandPoints(time, value) {
    const upper = scalarOf(value?.upper), lower = scalarOf(value?.lower)
    return [upper === null ? { time } : { time, value: upper }, lower === null ? { time } : { time, value: lower }]
}

// One occupancy state per renderer: `last` = newest written time, null = empty.
// LWC's plain series.update() only appends or replaces the LAST point; an
// existing older point (penultimate re-close, tail catch-up) must be written
// with historicalUpdate=true or LWC throws "Cannot update oldest data".
// Measured (N-simplify-review.md): full-window setData p95 15-25 ms at
// 1600-3200 bars vs <0.5 ms for this path, so older-point patches stay here.
function tailUpdate(series, point, last) {
    series.update(point, last !== null && point.time < last)
    return last === null || point.time > last ? point.time : last
}

function zeroLine(series) {
    series.createPriceLine({ price: 0, color: "rgba(107, 118, 138, 0.7)", lineWidth: 1, lineStyle: 0, axisLabelVisible: false, title: "" })
}

function seriesRenderer(chart, deps, output, paneIndex) {
    const { LightweightCharts: LWC, createDualRangeHistogramSeries, outputValue } = deps
    const style = output.style
    // Lines keep LWC's native last-value label + price line (as the original
    // CVD pane did); bar-type outputs suppress both.
    // A styled_line suppresses both too: its tail can be null, and LWC would
    // keep a stale axis label and price line at the last non-null value.
    const common = { priceLineVisible: output.kind === "line", lastValueVisible: output.kind === "line", visible: false, ...autoscaleOptions(deps, output) }
    let series
    let toPoint
    if (output.kind === "line") {
        series = chart.addSeries(LWC.LineSeries, { ...common, color: style.color, ...(style.lineWidth ? { lineWidth: style.lineWidth } : {}),
            priceFormat: style.format === "volume" ? { type: "volume" } : compactPriceFormat() }, paneIndex)
        toPoint = (bar, aggregate) => linePoint(bar.time, outputValue(bar, output.key, aggregate))
    } else if (output.kind === "histogram") {
        series = chart.addSeries(LWC.HistogramSeries, { ...common, priceFormat: { type: "volume" } }, paneIndex)
        toPoint = (bar, aggregate) => histogramPoint(bar.time, outputValue(bar, output.key, aggregate), style)
    } else if (output.kind === "styled_line") {
        const view = createCustomView(drawStyledLine, item => [item?.value], LWC.customSeriesDefaultOptions)
        series = chart.addCustomSeries(view, { ...common, color: style.color, lineWidth: style.lineWidth,
            stroke: style.stroke, lineStyle: STROKES.indexOf(style.stroke), priceFormat: { type: "volume" } }, paneIndex)
        toPoint = (bar, aggregate) => linePoint(bar.time, outputValue(bar, output.key, aggregate))
    } else if (output.kind === "band" || output.kind === "marker") {
        const band = output.kind === "band"
        const view = band ? createCustomView(drawBand, item => [item?.upper, item?.lower], LWC.customSeriesDefaultOptions)
            : createCustomView(drawMarkers, item => [item?.value], LWC.customSeriesDefaultOptions)
        series = chart.addCustomSeries(view, { ...common, ...style, priceFormat: { type: "volume" } }, paneIndex)
        const point = band ? bandPoint : linePoint
        toPoint = (bar, aggregate) => point(bar.time, outputValue(bar, output.key, aggregate))
    } else {
        series = createDualRangeHistogramSeries(chart, { ...common, scaleMode: "price", baseValue: 0,
            colors: { upOuter: style.upColor, upInner: style.upColor, downOuter: style.downColor, downInner: style.downColor },
            borderColor: null, highlightHovered: false, priceFormat: { type: "volume" } }, paneIndex)
        toPoint = (bar, aggregate) => dualRangePoint(bar.time, outputValue(bar, output.key, aggregate))
    }
    if (output.kind === "histogram" || output.kind === "dual_range") zeroLine(series)
    let shown = false
    let last = null
    return {
        output,
        dirty: true,
        render(bars, aggregate) { series.setData(bars.map(bar => toPoint(bar, aggregate))); last = bars.at(-1)?.time ?? null; this.dirty = false },
        update(bar, aggregate) { last = tailUpdate(series, toPoint(bar, aggregate), last) },
        clear() { if (last !== null) series.setData([]); last = null; this.dirty = true },
        setVisible(visible) { if (shown !== visible) { shown = visible; series.applyOptions({ visible }) } },
        priceScales: () => [series.priceScale()],
        seriesCount: () => 1,
        seriesHandle: () => series,
        destroy() { chart.removeSeries(series) },
    }
}

function bandRenderer(chart, deps, output, paneIndex) {
    const { LightweightCharts: LWC, outputValue } = deps
    const options = { color: output.style.upColor, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, visible: false, ...autoscaleOptions(deps, output) }
    const edges = [chart.addSeries(LWC.LineSeries, options, paneIndex), chart.addSeries(LWC.LineSeries, { ...options, color: output.style.downColor }, paneIndex)]
    let shown = false
    let last = null
    const split = (bars, aggregate) => {
        const columns = [[], []]
        for (const bar of bars) bandPoints(bar.time, outputValue(bar, output.key, aggregate)).forEach((point, i) => columns[i].push(point))
        return columns
    }
    return {
        output,
        dirty: true,
        render(bars, aggregate) { split(bars, aggregate).forEach((data, i) => edges[i].setData(data)); last = bars.at(-1)?.time ?? null; this.dirty = false },
        update(bar, aggregate) { const prev = last; bandPoints(bar.time, outputValue(bar, output.key, aggregate)).forEach((point, i) => { last = tailUpdate(edges[i], point, prev) }) },
        clear() { if (last !== null) edges.forEach(edge => edge.setData([])); last = null; this.dirty = true },
        setVisible(visible) { if (shown !== visible) { shown = visible; edges.forEach(edge => edge.applyOptions({ visible })) } },
        priceScales: () => [],
        seriesCount: () => 2,
        seriesHandle: () => edges[0],
        destroy() { edges.forEach(edge => chart.removeSeries(edge)) },
    }
}

function segmentedRenderer(chart, deps, output, paneIndex) {
    const { LightweightCharts: LWC, outputValue } = deps
    let slots = []

    function syncEntry(slot, kind, data, line) {
        let entry = slot[kind]
        if (!data || !data.length) {
            if (entry) chart.removeSeries(entry.series)
            slot[kind] = null
            return
        }
        if (!entry) {
            const marker = kind === "tail" && output.tailMarker
            const options = { color: line.color, lineWidth: line.lineWidth, priceLineVisible: false, lastValueVisible: marker, ...autoscaleOptions(deps, output) }
            const series = kind === "tail"
                ? chart.addSeries(LWC.LineSeries, { ...options, crosshairMarkerVisible: marker }, paneIndex)
                : chart.addCustomSeries(createSegmentHistoryView(LWC.customSeriesDefaultOptions), options, paneIndex)
            entry = slot[kind] = { series, data: [], kind, marker, color: line.color, lineWidth: line.lineWidth }
        }
        if (!sameSegmentData(entry.data, data)) {
            entry.series.setData(data)
            entry.data = data
        }
    }

    function clearAll() {
        for (const slot of slots) for (const kind of ["history", "tail"]) if (slot?.[kind]) chart.removeSeries(slot[kind].series)
        slots = []
    }

    return {
        output,
        dirty: true,
        render(bars, aggregate) {
            for (const line of output.layers) {
                const values = bars.map(bar => {
                    const value = outputValue(bar, output.key, aggregate)
                    const v = Array.isArray(value) ? value[line.index] : null
                    return typeof v === "number" && Number.isFinite(v) ? v : null
                })
                const { history, tail } = segmentSlotData(segmentData(bars, values))
                const slot = slots[line.index] ??= { history: null, tail: null }
                syncEntry(slot, "history", history, line)
                syncEntry(slot, "tail", tail, line)
            }
            this.dirty = false
        },
        update() { this.dirty = true },
        clear() { clearAll(); this.dirty = true },
        setVisible(visible) { if (!visible) clearAll() },
        priceScales: () => [],
        seriesCount: () => slots.reduce((n, slot) => n + (slot?.history ? 1 : 0) + (slot?.tail ? 1 : 0), 0),
        slots: () => slots,
        entries: () => slots.flatMap(slot => slot ? [slot.history, slot.tail].filter(Boolean) : []),
        destroy() { clearAll() },
    }
}

export function createOutputRenderer(chart, deps, output, paneIndex) {
    if (output.kind === "segmented_lines") return segmentedRenderer(chart, deps, output, paneIndex)
    if (output.kind === "dual_range" && output.paneId === "price") return bandRenderer(chart, deps, output, paneIndex)
    return seriesRenderer(chart, deps, output, paneIndex)
}

// ------------------------------------------------------------ Segmented-line geometry
// Generic geometry for `segmented-lines` plugin outputs. No indicator
// formula lives here: values come from the plugin output as delivered by the
// host. See docs/frontend-plugins.md.
//
// Per declared line the drawable segments (>= 2 consecutive finite points) are
// split into:
//   - tail: the final segment, drawn by a native LineSeries that alone carries
//     the last-value label and crosshair marker (unchanged native semantics);
//   - history: every earlier segment, flattened into ONE custom series whose
//     items carry an explicit `start` flag at the first point of each segment.
// Gaps are never bridged and no values are invented: a history item exists
// only for a real finite point, and a new path starts at every `start`.

export function segmentData(bars, values, include = () => true) {
    const segments = []
    let segment = []
    for (let i = 0; i < bars.length; i++) {
        const value = values[i]
        if (Number.isFinite(value) && include(i)) {
            segment.push({ time: bars[i].time, value })
        } else if (segment.length) {
            if (segment.length > 1) segments.push(segment)
            segment = []
        }
    }
    if (segment.length > 1) segments.push(segment)
    return segments
}

export function segmentSlotData(segments) {
    const history = []
    for (let s = 0; s < segments.length - 1; s++) {
        segments[s].forEach((point, index) => history.push({ time: point.time, value: point.value, start: index === 0 }))
    }
    return { history, tail: segments.length ? segments[segments.length - 1] : null }
}

export function sameSegmentData(a, b) {
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        if (a[i].time !== b[i].time || a[i].value !== b[i].value || Boolean(a[i].start) !== Boolean(b[i].start)) return false
    }
    return true
}

// Mirrors LWC 5.3.0 native line drawing (unchanged since 5.1.0) (simple line type, solid style):
// lineCap butt, lineJoin round, width = lineWidth * verticalPixelRatio,
// coordinates scaled to bitmap space. Custom series only get x for the exact
// visible range, so one neighbour on each side is positioned from the visible
// reference bar (x is linear in the time-point index) to clip at the edges.
// All segments are batched into one stroke (segments have >= 2 points).
export function drawSegmentHistory(scope, frame, options, priceToCoordinate) {
    const { bars, visibleRange, barSpacing } = frame
    if (!bars.length || !visibleRange || visibleRange.from >= visibleRange.to) return
    const { context: ctx, horizontalPixelRatio: h, verticalPixelRatio: v } = scope
    const ref = bars[visibleRange.from]
    const lo = Math.max(0, visibleRange.from - 1)
    const hi = Math.min(bars.length, visibleRange.to + 1)
    ctx.lineCap = 'butt'
    ctx.lineJoin = 'round'
    ctx.lineWidth = options.lineWidth * v
    ctx.strokeStyle = options.color
    ctx.setLineDash([])
    ctx.beginPath()
    let open = false
    for (let j = lo; j < hi; j++) {
        const bar = bars[j]
        const item = bar.originalData
        const y = Number.isFinite(item?.value) ? priceToCoordinate(item.value) : null
        if (y === null || !Number.isFinite(y)) { open = false; continue }
        const x = j >= visibleRange.from && j < visibleRange.to ? bar.x : ref.x + (bar.time - ref.time) * barSpacing
        if (!open || item.start) ctx.moveTo(x * h, y * v)
        else ctx.lineTo(x * h, y * v)
        open = true
    }
    ctx.stroke()
}

// Same patterns as native LWC lines; `width` is in bitmap pixels.
function strokeDash(stroke, width) {
    return stroke === "dashed" ? [2 * width, 2 * width] : stroke === "dotted" ? [width, width] : []
}

// LWC drops whitespace items before a custom renderer sees them, but bar.time
// is the time-scale index: consecutive items whose index jumps have a gap.
// One neighbour per side is included so lines are clipped at the pane edges.
export function drawStyledLine(scope, frame, options, priceToCoordinate) {
    const { bars, visibleRange, barSpacing } = frame
    if (!bars.length || !visibleRange || visibleRange.from >= visibleRange.to) return
    const { context: ctx, horizontalPixelRatio: h, verticalPixelRatio: v } = scope
    const ref = bars[visibleRange.from]
    const hi = Math.min(bars.length, visibleRange.to + 1)
    const width = options.lineWidth * v
    const dots = []   // x, y of visible bars with a gap on both sides
    let count = 0, previous = null, lastX = 0, lastY = 0, lastVisible = false
    const endRun = () => { if (count === 1 && lastVisible) dots.push(lastX, lastY); count = 0 }
    ctx.save()
    ctx.lineCap = "butt"
    ctx.lineJoin = "round"
    ctx.lineWidth = width
    ctx.strokeStyle = options.color
    ctx.setLineDash(strokeDash(options.stroke, width))
    ctx.beginPath()
    for (let j = Math.max(0, visibleRange.from - 1); j < hi; j++) {
        const { time, originalData: item } = bars[j]
        const x = (ref.x + (time - ref.time) * barSpacing) * h
        const y = coordinate(priceToCoordinate, item?.value) * v
        if (!Number.isFinite(x + y)) { endRun(); continue }
        if (count && time !== previous + 1) endRun()
        if (count) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
        count += 1
        previous = time
        lastX = x
        lastY = y
        lastVisible = j >= visibleRange.from && j < visibleRange.to
    }
    endRun()
    ctx.stroke()
    // A lone bar has no line to stroke; a dot shows it without widening it.
    if (dots.length) {
        const radius = (options.lineWidth / 2 + 1) * v
        ctx.fillStyle = options.color
        ctx.beginPath()
        for (let i = 0; i < dots.length; i += 2) {
            ctx.moveTo(dots[i] + radius, dots[i + 1])
            ctx.arc(dots[i], dots[i + 1], radius, 0, 2 * Math.PI)
        }
        ctx.fill()
    }
    ctx.restore()
}

// Gaps as in drawStyledLine.
export function drawBand(scope, frame, options, priceToCoordinate) {
    const { bars, visibleRange, barSpacing } = frame
    if (!bars.length || !visibleRange || visibleRange.from >= visibleRange.to) return
    const { context: ctx, horizontalPixelRatio: h, verticalPixelRatio: v } = scope
    const ref = bars[visibleRange.from]
    const runs = []
    let run = null, previous = null
    for (let j = Math.max(0, visibleRange.from - 1); j < Math.min(bars.length, visibleRange.to + 1); j++) {
        const { time, originalData: item } = bars[j]
        const x = (ref.x + (time - ref.time) * barSpacing) * h
        const upper = coordinate(priceToCoordinate, item?.upper) * v, lower = coordinate(priceToCoordinate, item?.lower) * v
        if (!Number.isFinite(x + upper + lower)) { run = null; continue }
        if (!run || time !== previous + 1) runs.push(run = [])
        run.push([x, upper, lower])
        previous = time
    }
    if (!runs.length) return
    // A lone bar between gaps is drawn one bar wide instead of vanishing.
    const half = barSpacing * h / 2
    for (const points of runs) if (points.length === 1) {
        const [x, upper, lower] = points[0]
        points.splice(0, 1, [x - half, upper, lower], [x + half, upper, lower])
    }
    ctx.save()
    if (options.fillOpacity > 0) {
        ctx.globalAlpha = options.fillOpacity / 100
        ctx.fillStyle = options.fillColor
        ctx.beginPath()
        for (const points of runs) {
            points.forEach(([x, upper], i) => i ? ctx.lineTo(x, upper) : ctx.moveTo(x, upper))
            for (let i = points.length - 1; i >= 0; i--) ctx.lineTo(points[i][0], points[i][2])
            ctx.closePath()
        }
        ctx.fill()
        ctx.globalAlpha = 1
    }
    const width = options.lineWidth * v
    ctx.lineCap = "butt"
    ctx.lineJoin = "round"
    ctx.lineWidth = width
    ctx.setLineDash(strokeDash(options.stroke, width))
    for (const [edge, color] of [[1, options.upColor], [2, options.downColor]]) {
        ctx.strokeStyle = color
        ctx.beginPath()
        for (const points of runs) points.forEach((p, i) => i ? ctx.lineTo(p[0], p[edge]) : ctx.moveTo(p[0], p[edge]))
        ctx.stroke()
    }
    ctx.restore()
}

// NaN for a missing price or one the scale cannot place.
function coordinate(priceToCoordinate, price) {
    return Number.isFinite(price) ? priceToCoordinate(price) ?? NaN : NaN
}

const MAX_MARKERS = 256
// Unit outlines (y down), scaled by the radius and centred on the value.
const MARKER_OUTLINES = {
    square: [[-1, -1], [1, -1], [1, 1], [-1, 1]],
    diamond: [[0, -1], [1, 0], [0, 1], [-1, 0]],
    arrow_up: [[0, -1], [1, 0.1], [0.4, 0.1], [0.4, 1], [-0.4, 1], [-0.4, 0.1], [-1, 0.1]],
    arrow_down: [[0, 1], [1, -0.1], [0.4, -0.1], [0.4, -1], [-0.4, -1], [-0.4, -0.1], [-1, -0.1]],
}

export function drawMarkers(scope, frame, options, priceToCoordinate) {
    const { bars, visibleRange } = frame
    if (!bars.length || !visibleRange || visibleRange.from >= visibleRange.to) return
    const { context: ctx, horizontalPixelRatio: h, verticalPixelRatio: v, bitmapSize } = scope
    const r = options.radius * v
    const maxX = (bitmapSize?.width ?? Infinity) + r, maxY = (bitmapSize?.height ?? Infinity) + r
    const outline = MARKER_OUTLINES[options.shape]
    ctx.save()
    ctx.fillStyle = options.color
    ctx.beginPath()
    let drawn = 0
    for (let j = visibleRange.to - 1; j >= visibleRange.from && drawn < MAX_MARKERS; j--) {
        const x = bars[j].x * h, y = coordinate(priceToCoordinate, bars[j].originalData?.value) * v
        if (!Number.isFinite(x + y)) continue
        // Only markers that reach into the pane count towards MAX_MARKERS.
        if (bitmapSize && (x <= -r || x >= maxX || y <= -r || y >= maxY)) continue
        if (outline) outline.forEach(([dx, dy], i) => i ? ctx.lineTo(x + dx * r, y + dy * r) : ctx.moveTo(x + dx * r, y + dy * r))
        else { ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 2 * Math.PI) }
        ctx.closePath()
        drawn += 1
    }
    if (drawn) ctx.fill()
    ctx.restore()
}

export function createSegmentHistoryView(defaultOptions = {}) {
    return createCustomView(drawSegmentHistory, item => [item?.value], { ...defaultOptions, color: "#eb5757", lineWidth: 1 })
}

// LWC custom-series view around one draw function. `valuesOf(item)` lists the
// prices of an item; any non-finite one makes the item whitespace.
function createCustomView(draw, valuesOf, defaultOptions = {}) {
    let frame = null
    let seriesOptions = null
    const renderer = {
        draw(target, priceToCoordinate) {
            if (!frame || !seriesOptions) return
            target.useBitmapCoordinateSpace(scope => draw(scope, frame, seriesOptions, priceToCoordinate))
        },
    }
    return {
        renderer: () => renderer,
        update(data, options) { frame = data; seriesOptions = options },
        priceValueBuilder: valuesOf,
        isWhitespace: item => !valuesOf(item).every(Number.isFinite),
        defaultOptions: () => ({ ...defaultOptions }),
        destroy() { frame = null; seriesOptions = null },
    }
}

// ------------------------------------------------------------ Candles
export const PRICE_UP_COLOR = "#27ae60"
export const PRICE_DOWN_COLOR = "#eb5757"
export const PRICE_FLAT_COLOR = "#8b94a7"
export const CURRENT_PRICE_COLOR = "#f2994a"

// A non-positive or non-finite price field falls back (never drawn as 0).
const positivePrice = (value, fallback) => { const price = Number(value); return Number.isFinite(price) && price > 0 ? price : fallback }

export function barClose(bar, aggregate) {
    const close = Number(bar.price_close)
    return aggregate ? positivePrice(bar.apc, close) : close
}

// One candle for the source or aggregate price fields. Colour is direction
// versus the previous candle's close (LWC colours by close-vs-open, which
// reads as random on tiny intraday candles); the first bar uses open/close.
export function candlePoint(bar, previousBar, aggregate) {
    const close = barClose(bar, aggregate)
    const open = positivePrice(aggregate ? bar.apo : bar.po, close)
    const extreme = (raw, pick) => {
        const candidates = [positivePrice(raw, close), open, close].filter(price => Number.isFinite(price) && price > 0)
        return candidates.length ? pick(...candidates) : NaN
    }
    const high = extreme(aggregate ? bar.aph : bar.ph, Math.max)
    const low = extreme(aggregate ? bar.apl : bar.pl, Math.min)
    const previousClose = previousBar ? barClose(previousBar, aggregate) : NaN
    const color = Number.isFinite(previousClose)
        ? (close > previousClose ? PRICE_UP_COLOR : close < previousClose ? PRICE_DOWN_COLOR : PRICE_FLAT_COLOR)
        : Number.isFinite(open) && Number.isFinite(close) && close !== open ? (close > open ? PRICE_UP_COLOR : PRICE_DOWN_COLOR) : PRICE_FLAT_COLOR
    return {
        time: bar.time,
        open: Number.isFinite(open) ? open : close,
        high: Number.isFinite(high) ? high : close,
        low: Number.isFinite(low) ? low : close,
        close, color, borderColor: color, wickColor: color,
    }
}

// ------------------------------------------------------------ Time labels
// Display-only bar labels. Canonical Bar.time is the inclusive bucket END
// second ((id+1)*tf-1); charts label a bar by its interval START instead.
// Stored/series times are never changed: only LWC tick/crosshair text.
// Default zone: UTC, matching LWC's default for UTCTimestamp values.
export const TF_SECONDS = Object.freeze({ "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600 })

export function barOpenTime(time, tf) {
    const step = TF_SECONDS[tf]
    if (!step || typeof time !== "number" || !Number.isFinite(time)) return time
    return Math.floor(time / step) * step
}

const pad = n => String(n).padStart(2, "0")
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

// Wall-clock fields of a Unix second in an IANA zone, DST included. One
// cached Intl formatter per zone; UTC needs none.
const zoneFormats = new Map()
function zoned(sec, timeZone) {
    const date = new Date(sec * 1000)
    if (timeZone === "UTC") return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
        hour: date.getUTCHours(), minute: date.getUTCMinutes(), second: date.getUTCSeconds(), offset: "UTC" }
    let format = zoneFormats.get(timeZone)
    if (!format) zoneFormats.set(timeZone, format = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric",
        day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", timeZoneName: "shortOffset" }))
    const fields = {}
    for (const { type, value } of format.formatToParts(date)) fields[type === "timeZoneName" ? "offset" : type] = type === "timeZoneName" ? value : Number(value)
    return fields
}
const hm = z => `${pad(z.hour)}:${pad(z.minute)}`
const hms = z => `${hm(z)}:${pad(z.second)}`
const ymd = z => `${z.year}-${pad(z.month)}-${pad(z.day)}`
const dayMonth = z => `${z.day} ${MONTHS[z.month - 1]}`

// Display preference ("local" | "utc") -> IANA zone, with UTC aliases folded.
export function displayTimeZone(preference) {
    const zone = preference === "utc" ? "UTC" : new Intl.DateTimeFormat().resolvedOptions().timeZone
    return !zone || /^(?:Etc\/)?(?:UTC|UCT|GMT|Universal|Zulu)$/.test(zone) ? "UTC" : zone
}

// getTf() and getTimeZone() are read on every call, so switches never use a
// stale value. In UTC, date-level tick types (Year/Month/DayOfMonth) return
// null -> LWC default. LWC places those ticks at UTC midnight, so other zones
// label them with the bar's own local date, and mark local midnight as a date.
export function createTimeLabelFormatters(getTf, getTimeZone = () => "UTC") {
    return {
        tickMarkFormatter(time, tickMarkType) {
            if (typeof time !== "number") return null
            const timeZone = getTimeZone(), local = timeZone !== "UTC"
            const isTime = tickMarkType === 3 || tickMarkType === 4
            if (!isTime && !local) return null
            const z = zoned(barOpenTime(time, getTf()), timeZone)
            const midnight = z.hour === 0 && z.minute === 0 && z.second === 0
            if (isTime) return local && midnight ? dayMonth(z) : tickMarkType === 4 ? hms(z) : hm(z)
            if (tickMarkType === 0 && z.month === 1) return String(z.year)
            // At most 8 characters, the width LWC reserves per label.
            return tickMarkType === 2 && !midnight ? `${z.day} ${hm(z)}` : dayMonth(z)
        },
        timeFormatter(time) {
            if (typeof time !== "number") return String(time)
            const timeZone = getTimeZone(), z = zoned(barOpenTime(time, getTf()), timeZone)
            // The offset tells the repeated autumn DST hour apart.
            return `${pad(z.day)} ${MONTHS[z.month - 1]} '${pad(z.year % 100)}   ${hm(z)}${timeZone === "UTC" ? "" : ` ${z.offset}`}`
        },
    }
}

// Instants (ms) and bar times (canonical end second -> bar open) for the
// quality, source-status and screenshot text, in the chart's display zone.
export function createDisplayTimes(getTf, getTimeZone) {
    const valid = ms => Number.isFinite(ms) && ms > 0 && ms <= 8.64e15
    return {
        stamp(ms) {
            if (!valid(ms)) return "unknown"
            const z = zoned(ms / 1000, getTimeZone())
            return `${ymd(z)} ${hms(z)} ${z.offset}`
        },
        clock(ms) {
            if (!valid(ms)) return null
            const timeZone = getTimeZone()
            return hm(zoned(ms / 1000, timeZone)) + (timeZone === "UTC" ? "Z" : "")
        },
        barTime(time) {
            if (!valid(time * 1000)) return "unknown"
            const z = zoned(barOpenTime(time, getTf()), getTimeZone())
            return `${ymd(z)} ${hm(z)} ${z.offset}`
        },
    }
}

// ------------------------------------------------------------ Source-quality readout
// Presentation-only interpretation of the backend's source-observation (quality) contract.
const STALE_MS = 60_000;
const OBSERVED_INPUTS = ['po','ph','pl','price_close','cvd_usdt','delta_usdt',
    'apo','aph','apl','apc','ac','ad','bvb','abvb','svb','asvb',
    'buy_volume_usdt','agb','sell_volume_usdt','ags','trades'];
// /history quality_v1 (decoded once, before any admission): sparse top-level
// rows, absent when no bar has evidence. Field order is the wire contract.
// Row: [barIndex, barTime, observed_at_ms, status_observed_at_ms, bar_state,
//       coverage, expected_sources, present_sources, sources]
// Source: [exchange, market, bar_time, contribution, recovery, last_trade_ms]
const BAR_STATES = ['forming', 'elapsed'];
const RECOVERY_STATES = ['unknown', 'starting', 'live', 'recovering', 'needs_backfill', 'unavailable'];
const isTime = t => Number.isSafeInteger(t) && t > 0;
const isClock = ms => isTime(ms) && ms <= 8.64e15;
const isName = s => typeof s === 'string' && s.length > 0;
// Below this many sources a pairwise duplicate scan beats building a Set.
const SMALL_SOURCES = 16;
function checkQuality(ok, why) {
    if (!ok) throw new Error('Invalid compact history quality: ' + why);
}
// Returns the page with canonical per-bar `quality`. Without quality_v1 the page
// itself is returned untouched. Malformed evidence, or any `quality` already on
// a bar, throws; input is never mutated by default. { owned: true } attaches
// quality to the input's bars instead of copying them: only for freshly parsed
// data the caller discards if this throws.
// Runs per bar and source on every page: indexed loops, no per-row closures.
export function decodeHistoryQuality(data, { owned = false } = {}) {
    if (!data) return data;
    const hasRows = Object.hasOwn(data, 'quality_v1');
    if (!hasRows && !Array.isArray(data.bars)) return data;
    checkQuality(Array.isArray(data.bars), 'bars');
    for (let i = 0; i < data.bars.length; i++) {
        const bar = data.bars[i];
        checkQuality(bar && typeof bar === 'object' && !Object.hasOwn(bar, 'quality'), 'per-bar quality');
    }
    if (!hasRows) return data;
    const { quality_v1: rows, ...page } = data;
    checkQuality(Array.isArray(rows) && rows.length > 0, 'rows');
    const bars = owned ? page.bars : page.bars.slice();
    let previous = -1;
    for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        checkQuality(Array.isArray(row) && row.length === 9, 'row shape');
        const index = row[0], time = row[1], observed_at_ms = row[2], status_observed_at_ms = row[3];
        const bar_state = row[4], coverage = row[5], expected_sources = row[6], present_sources = row[7];
        checkQuality(Number.isSafeInteger(index) && index > previous && index < bars.length, 'bar index');
        previous = index;
        const bar = bars[index];
        checkQuality(isTime(time) && bar.time === time, 'bar time');
        checkQuality(isClock(observed_at_ms) && (status_observed_at_ms === null || isClock(status_observed_at_ms)), 'clock');
        checkQuality(BAR_STATES.includes(bar_state) && coverage === 'unverified', 'state');
        checkQuality(Array.isArray(row[8]), 'sources');
        const sources = decodeSources(row[8], time);
        let present = 0;
        for (let i = 0; i < sources.length; i++) if (sources[i].contribution === 'same_bucket') present++;
        checkQuality(expected_sources === sources.length && present_sources === present, 'counts');
        const quality = { observed_at_ms, status_observed_at_ms, bar_state, coverage, expected_sources, present_sources, sources };
        if (owned) bar.quality = quality;
        else bars[index] = { ...bar, quality };
    }
    page.bars = bars;
    return page;
}
function decodeSources(tuples, time) {
    const count = tuples.length;
    const sources = new Array(count);
    const seen = count > SMALL_SOURCES ? new Set() : null;
    for (let i = 0; i < count; i++) {
        const tuple = tuples[i];
        checkQuality(Array.isArray(tuple) && tuple.length === 6, 'source shape');
        const exchange = tuple[0], market = tuple[1], bar_time = tuple[2];
        const contribution = tuple[3], recovery = tuple[4], last_trade_ms = tuple[5];
        checkQuality(isName(exchange) && isName(market), 'source identity');
        if (seen) {
            const id = JSON.stringify([exchange, market]);
            checkQuality(!seen.has(id), 'duplicate source');
            seen.add(id);
        } else {
            for (let j = 0; j < i; j++) {
                checkQuality(sources[j].market !== market || sources[j].exchange !== exchange, 'duplicate source');
            }
        }
        checkQuality(bar_time === null || isTime(bar_time), 'source time');
        checkQuality(contribution === (bar_time === null ? 'missing' : bar_time === time ? 'same_bucket' : 'carried'), 'contribution');
        checkQuality(RECOVERY_STATES.includes(recovery), 'recovery');
        checkQuality(last_trade_ms === null || isClock(last_trade_ms), 'trade clock');
        sources[i] = { exchange, market, bar_time, contribution, recovery, last_trade_ms };
    }
    return sources;
}
export function mergeHistoryQuality(existing, incoming) {
    if (!existing || !incoming || Object.hasOwn(incoming, 'quality') ||
        !Number.isSafeInteger(existing.time) || existing.time <= 0 || existing.time !== incoming.time) return incoming;
    const q = existing.quality;
    if (!q || typeof q !== 'object' || Array.isArray(q) ||
        !Number.isFinite(q.observed_at_ms) || q.observed_at_ms <= 0 || q.observed_at_ms > 8.64e15 ||
        q.coverage !== 'unverified' || !Array.isArray(q.sources) || !q.sources.length) return incoming;
    if (!OBSERVED_INPUTS.every(key => {
        const a = existing[key], b = incoming[key];
        return typeof a === 'number' && typeof b === 'number' &&
            Number.isFinite(a) && Number.isFinite(b) &&
            Math.abs(a) <= Number.MAX_SAFE_INTEGER && Math.abs(b) <= Number.MAX_SAFE_INTEGER &&
            (key !== 'trades' || (Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b >= 0)) && a === b;
    })) return incoming;
    return {...incoming, quality: {...q, sources: q.sources.map(source => ({...source})), retained: true}};
}
const retainedNote = q => q.retained === true ? 'Original real-time observation retained across identical history inputs, not a new historical completeness audit; coverage remains unverified. ' : '';
const stamp = ms => Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : 'unknown';
// ------------------------------------------------------------ Selected-source status
// Presentation of the selected source's CURRENT ingestion state from /health,
// independent of bars, per-bar quality, hover and the page WebSocket. Exact
// exchange/market/symbol match only; missing/failed/odd evidence never reads live.
const SOURCE_LIVE_MS = 90_000;
const clock = ms => Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString().slice(11, 16) + 'Z' : null;
// Raw UTC/epoch text for callers without a display zone (see createDisplayTimes).
const RAW_TIMES = { stamp, clock, barTime: time => time ?? 'unknown' };
export function sourceStatusDisplay(health, scope, now = Date.now(), failure = null, { stamp, clock } = RAW_TIMES) {
    const unknown = why => ({ label: 'Source status unknown', state: 'attention', tooltip: `${why} Not treated as live.` });
    if (failure) return unknown(`Health check failed (${String(failure).slice(0, 120)}).`);
    if (!health || !Array.isArray(health.sources)) return unknown('No health evidence.');
    const source = health.sources.find(s => s && s.exchange === scope?.exchange && s.market === scope?.market && s.symbol === scope?.symbol);
    if (!source) return unknown(`No health row for ${scope?.exchange} ${scope?.market} ${scope?.symbol}.`);
    const r = source.recovery && typeof source.recovery === 'object' ? source.recovery : {};
    const name = `${source.exchange} ${source.market} ${source.symbol}`;
    const detail = typeof r.detail === 'string' && r.detail ? ` Detail: ${r.detail.slice(0, 300)}.` : '';
    const processed = Number.isFinite(source.last_trade_ms) ? source.last_trade_ms : null;
    if (r.state === 'needs_backfill') return { label: 'Source stopped · needs backfill', state: 'attention',
        tooltip: `${name}: ingestion stopped; historical backfill required. Not recovering automatically.${detail} Last processed trade ${stamp(processed)}.` };
    if (r.state === 'recovering') {
        const at = clock(processed);
        return { label: at ? `Source recovering · ${at}` : 'Source recovering', state: 'attention',
            tooltip: `${name}: recovering. Processed through ${stamp(processed)} (observed in-memory progress, not a restart checkpoint; a restart resumes from the last persisted closed minute).` +
                `${Number.isFinite(r.durable_from_ms) ? ` Recovery anchored at ${stamp(r.durable_from_ms)}.` : ''}` +
                `${r.durable_cursor != null ? ` Sequence cursor ${String(r.durable_cursor).slice(0, 40)} (in memory).` : ''}` +
                ` Attempts ${Number.isFinite(r.attempts) ? r.attempts : '?'}; buffered live trades ${Number.isFinite(r.buffered_trades) ? r.buffered_trades : '?'}.${detail}` };
    }
    if (r.state === 'starting') return { label: 'Source starting', state: 'attention', tooltip: `${name}: starting.${detail}` };
    if (r.state !== 'live') return unknown(`${name}: recovery state ${String(r.state ?? 'missing').slice(0, 40)}.`);
    if (source.error) return { label: 'Source error', state: 'attention', tooltip: `${name}: ${String(source.error).slice(0, 300)}` };
    if (processed === null || !Number.isFinite(now) || now - processed >= SOURCE_LIVE_MS) return { label: 'Source live · no recent trade', state: 'attention',
        tooltip: `${name}: live, but last trade ${stamp(processed)} is older than ${SOURCE_LIVE_MS / 1000}s.` };
    return { label: 'Source live', state: 'quiet', tooltip: `${name}: live; last trade ${stamp(processed)}.` };
}
export function qualityDisplay(bar, aggregate, now = Date.now(), latest = true, scope = null, { stamp, barTime } = RAW_TIMES) {
    // Only a matching source row may describe a selected venue. Aggregate
    // participation counts never attest selected-feed completeness.
    const q = bar?.quality;
    if (!q || !Number.isFinite(q.observed_at_ms) || q.observed_at_ms <= 0 || q.observed_at_ms > 8.64e15 || !Array.isArray(q.sources) || !q.sources.length || q.coverage !== 'unverified') {
        return { label: 'Quality unknown', tooltip: 'No retained source evidence for this bar; coverage unknown.' };
    }
    const entries = q.sources.filter(s => s && typeof s === 'object');
    const stale = (latest || q.retained === true) && (!Number.isFinite(now) || now - q.observed_at_ms > STALE_MS ||
        !Number.isFinite(q.status_observed_at_ms) || now - q.status_observed_at_ms > STALE_MS);
    const prefix = `${retainedNote(q)}${stale ? (q.retained === true ? 'Retained observation stale. ' : 'Latest snapshot stale. ') : ''}`;
    if (!aggregate) {
        const source = entries.find(s => s.exchange === scope?.exchange && s.market === scope?.market);
        if (!source) return { label: 'Quality unknown', tooltip: 'No matching source observation for this selection; coverage unknown.' };
        const missing = source.contribution === 'missing' || source.contribution === 'carried';
        const recovering = ['starting', 'recovering', 'needs_backfill', 'unavailable'].includes(source.recovery);
        const label = missing ? 'Source missing' : recovering ? 'Source recovering' : source.recovery !== 'live' ? 'Source unknown' : 'Source ·';
        return { label: stale ? (label === 'Source ·' ? 'Source stale' : `${label} · stale`) : label,
            tooltip: `${prefix}${source.exchange} ${source.market}: ${source.contribution || 'unknown'}, recovery ${source.recovery || 'unknown'}; bar ${barTime(source.bar_time)}, last trade ${stamp(source.last_trade_ms)}. Inputs observed ${stamp(q.observed_at_ms)}; status observed ${stamp(q.status_observed_at_ms)}. Aggregate delivery observation only, not proof of selected-feed completeness; ${q.bar_state === 'elapsed' ? 'elapsed is not final' : 'bar forming'}.` };
    }
    const sources = entries.map(s => `${s.exchange || '?'} ${s.market || '?'}: ${s.contribution || 'unknown'}, recovery ${s.recovery || 'unknown'} (bar ${barTime(s.bar_time)}, last trade ${stamp(s.last_trade_ms)})`);
    const missing = entries.some(s => s.contribution === 'missing' || s.contribution === 'carried');
    const recovery = entries.some(s => ['starting', 'recovering', 'needs_backfill', 'unavailable'].includes(s.recovery));
    const unknownRecovery = entries.length !== q.sources.length || entries.some(s => !['starting','live','recovering','needs_backfill','unavailable'].includes(s.recovery));
    const partial = missing || recovery || (Number.isFinite(q.expected_sources) && Number.isFinite(q.present_sources) && q.present_sources < q.expected_sources);
    const label = stale ? (missing ? 'Quality missing · stale' : recovery ? 'Quality recovering · stale' : 'Quality stale')
        : missing ? 'Quality missing' : recovery ? 'Quality recovering' : partial ? 'Quality partial' : unknownRecovery ? 'Quality unknown' : 'Quality ·';
    return { label, tooltip: `${prefix}${q.bar_state === 'elapsed' ? 'Elapsed, not final. ' : 'Forming. '}Coverage ${q.coverage || 'unverified'}; ${q.present_sources ?? '?'} / ${q.expected_sources ?? '?'} same-bucket participants, not completeness. Inputs observed ${stamp(q.observed_at_ms)}; recovery status observed ${stamp(q.status_observed_at_ms)}. ${sources.join('; ')}` };
}
