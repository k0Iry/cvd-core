// Price-pane autoscale: overlays may stretch the candle range only a little.
// Provider rules run directly; bindings run through the real app and renderers.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { harness, bar, entry, out } = require('./app-harness.cjs')

const plain = value => JSON.parse(JSON.stringify(value))
const info = (minValue, maxValue) => ({ priceRange: { minValue, maxValue } })
const h = harness({}, { descriptors: [
    entry({ id: 'bands', version: '1.0.0', name: 'Bands', outputs: [out('bands', 'Bands', 'price', null, ['#eb5757', '#27ae60'], 'segmented_lines', { layers: 6, tail_marker: true, widths: [2, 2, 2, 2, 2, 2] })] }),
    entry({ id: 'zone', version: '1.0.0', name: 'Zone', outputs: [out('zone', 'Zone', 'price', null, ['#2d9cdb', '#f2994a'], 'dual_range')] }),
    entry({ id: 'avg', version: '1.0.0', name: 'Average', outputs: [out('avg', 'Average', 'price', null, ['#56ccf2'], 'line')] }),
    entry({ id: 'cvd', version: '1.0.0', name: 'CVD', outputs: [out('cvd', 'CVD', 'separate', null, ['#56ccf2'], 'line')] }),
    entry({ id: 'flow', version: '1.0.0', name: 'Flow', outputs: [
        out('delta', 'Delta', 'separate', 'flow', ['#27ae60', '#eb5757'], 'histogram'),
        out('buy_sell', 'Buy/Sell', 'separate', 'flow', ['#27ae60', '#eb5757'], 'dual_range')] }),
] })

// Candles span 99..101 (bars 60-240), then 199..201 (300-480). The gap at 300
// splits bands into a history series (first half) and a tail (second half).
const times = [60, 120, 180, 240, 300, 360, 420, 480]
const halves = (first, second) => times.map(t => t <= 240 ? first : second)
const bars = times.map(t => {
    const base = t <= 240 ? 100 : 200, level = offset => t === 300 ? null : base + offset
    return { ...bar(t, base), lt: [null, level(1.5), null, null], lb: [null, level(-10), null, null] }
})
h.run('modeConnectionsReady = true')
h.run(`__applyLocal('zone', 'source', ${JSON.stringify({ times, series: { zone: { type: 'dual_range', upper: halves(100.5, 260), lower: halves(60, 199.5) } } })})`)
h.run(`__applyLocal('avg', 'source', ${JSON.stringify({ times, series: { avg: { type: 'line', values: [95, 97, 99, 100, 200, 200, 203, 205] } } })})`)
h.run(`setBars(${JSON.stringify(bars)})`)
h.flushFrames()

// One LWC autoscale pass over the visible times: one provider call per series,
// in insertion order, each given that series' native range.
function autoscale(from, to) {
    const ranges = new Map()
    for (const series of h.series.filter(s => !s.removed && s.pane === 0)) {
        const values = series.data.filter(p => p.time >= from && p.time <= to).flatMap(p => [p.low ?? p.value, p.high ?? p.value]).filter(Number.isFinite)
        const range = series.options.autoscaleInfoProvider(() => values.length ? info(Math.min(...values), Math.max(...values)) : null)?.priceRange
        ranges.set(series, range ? [range.minValue, range.maxValue] : null)
    }
    const shown = [...ranges.values()].filter(Boolean)
    return { of: series => ranges.get(series), total: [Math.min(...shown.map(r => r[0])), Math.max(...shown.map(r => r[1]))] }
}
const segment = (layer, kind) => h.run(`renderers.get('bands/bands').slots()[${layer}].${kind}.series`)

test('overlays extend candles by at most one high-low span per side; those wholly beyond contribute nothing', () => {
    const scale = h.run('createPriceAutoscale()')
    const overlay = (min, max) => plain(scale.overlay(() => info(min, max)))
    const candles = info(100, 110)
    assert.equal(scale.candles(() => candles), candles, 'candle range is never changed')
    assert.deepEqual(overlay(98, 112), info(98, 112), 'near')
    assert.deepEqual(overlay(92, 94), info(92, 94), 'below the candles, within one span')
    assert.deepEqual(overlay(116, 118), info(116, 118), 'above the candles, within one span')
    assert.deepEqual(overlay(90, 120), info(90, 120), 'exactly at the reach')
    assert.deepEqual(overlay(50, 105), info(90, 105), 'clamped below')
    assert.deepEqual(overlay(105, 500), info(105, 120), 'clamped above')
    assert.equal(overlay(50, 89), null, 'wholly below')
    assert.equal(overlay(121, 500), null, 'wholly above')
    assert.deepEqual(plain(scale.overlay(() => ({ ...info(0, 200), margins: { above: 4, below: 2 } }))),
        { ...info(90, 120), margins: { above: 4, below: 2 } }, 'other autoscale fields survive')
})

test('flat candles give overlays no reach', () => {
    const scale = h.run('createPriceAutoscale()')
    scale.candles(() => info(100, 100))
    assert.deepEqual(plain(scale.overlay(() => info(90, 110))), info(100, 100))
    assert.equal(scale.overlay(() => info(101, 102)), null)
})

test('missing overlay data stays missing; without visible candles overlays scale natively', () => {
    const scale = h.run('createPriceAutoscale()'), far = info(5, 900)
    assert.equal(scale.overlay(() => far), far, 'before any candles')
    scale.candles(() => info(100, 110))
    assert.equal(scale.overlay(() => null), null)
    assert.equal(scale.candles(() => null), null)
    assert.equal(scale.overlay(() => far), far, 'an earlier candle range is not reused')
})

test('panning re-anchors every price overlay to the visible candles', () => {
    assert.equal(h.series[0], h.run('priceSeries'), 'candles are first in the autoscale pass')
    const [upper, lower] = ['#2d9cdb', '#f2994a'].map(color => h.series.find(s => s.options.color === color))
    const avg = h.run(`renderers.get('avg/avg').seriesHandle()`)

    const early = autoscale(60, 240)
    assert.deepEqual(early.of(segment(0, 'history')), [101.5, 101.5])
    assert.equal(early.of(segment(1, 'history')), null, 'distant history segment')
    assert.equal(early.of(segment(0, 'tail')), null, 'tail is off screen')
    assert.deepEqual([early.of(upper), early.of(lower)], [[100.5, 100.5], null], 'dual edges are judged separately')
    assert.deepEqual(early.of(avg), [97, 100])
    assert.deepEqual(early.total, [97, 101.5])

    const late = autoscale(360, 480)
    assert.deepEqual(late.of(segment(0, 'tail')), [201.5, 201.5])
    assert.equal(late.of(segment(1, 'tail')), null, 'distant tail')
    assert.equal(late.of(segment(0, 'history')), null, 'history is off screen')
    assert.deepEqual([late.of(upper), late.of(lower)], [null, [199.5, 199.5]])
    assert.deepEqual(late.of(avg), [200, 203])
    assert.deepEqual(late.total, [199, 203])

    assert.deepEqual(autoscale(60, 240).total, early.total, 'panning back restores the range')
})

test('separate panes keep native autoscale, dual range included', () => {
    const separate = h.series.filter(s => s.pane > 0)
    assert.deepEqual(separate.map(s => s.type).sort(), ['DualRange', 'Histogram', 'Line'])
    for (const series of separate) assert.equal('autoscaleInfoProvider' in series.options, false, series.type)
})
