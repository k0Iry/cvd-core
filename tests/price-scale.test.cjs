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

// Scale modes. pass() is one autoscale pass: candles first, then one overlay.
// With candles at 100..110, balanced reaches 90..120 and fit reaches 20..190.
const scaleIn = mode => h.run(`createPriceAutoscale(${mode === undefined ? '' : JSON.stringify(mode)})`)
const pass = (scale, overlay, candles = info(100, 110)) => {
    assert.equal(scale.candles(() => candles), candles, 'candle range is never changed')
    return plain(scale.overlay(() => overlay))
}

test('scale modes: balanced reaches one span per side, fit eight, price ignores overlays', () => {
    const cases = [
        // overlay, balanced, fit
        [[98, 112], [98, 112], [98, 112], 'near'],
        [[0, 500], [90, 120], [20, 190], 'crosses both limits'],
        [[0, 105], [90, 105], [20, 105], 'crosses below'],
        [[105, 500], [105, 120], [105, 190], 'crosses above'],
        [[20, 190], [90, 120], [20, 190], 'exactly at the fit reach'],
        [[0, 30], null, [20, 30], 'below the candles, crossing the fit limit'],
        [[180, 500], null, [180, 190], 'above the candles, crossing the fit limit'],
        [[0, 19], null, null, 'wholly below'],
        [[191, 500], null, null, 'wholly above'],
    ]
    const balanced = scaleIn('balanced'), fit = scaleIn('fit'), price = scaleIn('price')
    for (const [range, inBalanced, inFit, name] of cases) {
        assert.deepEqual(pass(balanced, info(...range)), inBalanced && info(...inBalanced), `balanced: ${name}`)
        assert.deepEqual(pass(fit, info(...range)), inFit && info(...inFit), `fit: ${name}`)
        assert.equal(pass(price, info(...range)), null, `price: ${name}`)
    }
    assert.deepEqual(pass(fit, { ...info(0, 500), margins: { above: 4, below: 2 } }),
        { ...info(20, 190), margins: { above: 4, below: 2 } }, 'other autoscale fields survive in fit')
})

test('setMode returns the effective mode; unknown names mean balanced', () => {
    const wide = info(0, 500), scale = scaleIn()
    assert.deepEqual(pass(scale, wide), info(90, 120), 'balanced by default')
    for (const [mode, expected] of [['fit', info(20, 190)], ['price', null], ['balanced', info(90, 120)]]) {
        assert.equal(scale.setMode(mode), mode)
        assert.deepEqual(pass(scale, wide), expected, mode)
    }
    // Inherited object keys must not pass for modes.
    for (const unknown of [undefined, null, '', 'FIT', 'nope', 8, 'toString', 'constructor', '__proto__']) {
        scale.setMode('fit')
        assert.equal(scale.setMode(unknown), 'balanced', `setMode ${String(unknown)}`)
        assert.deepEqual(pass(scale, wide), info(90, 120), `after setMode ${String(unknown)}`)
        assert.deepEqual(pass(scaleIn(unknown), wide), info(90, 120), `initial ${String(unknown)}`)
    }
})

test('each price scale keeps its own mode', () => {
    const fit = scaleIn('fit'), other = scaleIn()
    other.setMode('price')
    assert.deepEqual(pass(fit, info(0, 500)), info(20, 190))
    assert.equal(pass(other, info(0, 500)), null)
})

test('fit stays bounded for absurd overlay values and recovers on the next pass', () => {
    const scale = scaleIn('fit')
    assert.deepEqual(pass(scale, info(-1e300, 1e300)), info(20, 190))
    assert.deepEqual(pass(scale, info(-1e300, 105)), info(20, 105))
    assert.equal(pass(scale, info(1e300, 1e300)), null)
    assert.equal(pass(scale, info(-1e300, -1e300)), null)
    assert.deepEqual(pass(scale, info(98, 112)), info(98, 112), 'nothing absurd is remembered')
})

test('flat candles give no mode any reach, and reach returns with the candle span', () => {
    const flat = info(100, 100)
    for (const [mode, recovered] of [['balanced', info(90, 120)], ['fit', info(20, 190)]]) {
        const scale = scaleIn(mode)
        assert.deepEqual(pass(scale, info(90, 110), flat), flat, mode)
        assert.equal(pass(scale, info(101, 102), flat), null, mode)
        assert.deepEqual(pass(scale, info(0, 500)), recovered, `${mode} recovers`)
    }
    assert.equal(pass(scaleIn('price'), info(90, 110), flat), null)
})

test('the mode survives a pass without visible candles', () => {
    const scale = scaleIn('fit'), far = info(5, 900)
    assert.deepEqual(pass(scale, far), info(20, 190))
    assert.deepEqual(pass(scale, far, null), far, 'native scaling without candles')
    assert.equal(pass(scale, null), null, 'missing overlay data stays missing')
    assert.deepEqual(pass(scale, far), info(20, 190), 'still fit when candles return')
})
