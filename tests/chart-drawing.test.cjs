// Declarative drawing outputs: styled_line, band, marker and readout.
// Runs the real chart.js draw functions, normalization and renderer adapters.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')

const context = vm.createContext({})
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'static', 'js', 'chart.js'), 'utf8').replace(/^export /gm, ''), context)
const call = (name, ...args) => context[name](...args)
const plain = value => JSON.parse(JSON.stringify(value))

const out = (type, extra = {}) => ({ key: type, label: type, pane: 'price', pane_group: null, colors: [], type, ...extra })
const entry = (outputs, id = 'p', version = '1.0.0') => ({ id, version, name: id.toUpperCase(), outputs })
const normalize = raw => call('normalizeOutput', { id: 'p' }, raw, 0)

// Canvas stand-in with a real state stack: every fill/stroke is recorded with
// the path and the state it was painted with.
function canvas() {
    const initial = { globalAlpha: 1, fillStyle: 'none', strokeStyle: 'none', lineWidth: 1, lineCap: 'butt', lineJoin: 'miter', dash: [] }
    const stack = [], fills = [], strokes = []
    let subpaths = []
    const ctx = {
        ...initial,
        save() { stack.push(Object.fromEntries(Object.keys(initial).map(k => [k, ctx[k]]))) },
        restore() { assert.ok(stack.length, 'restore without save'); Object.assign(ctx, stack.pop()) },
        setLineDash(dash) { ctx.dash = [...dash] },
        beginPath() { subpaths = [] },
        moveTo(x, y) { subpaths.push({ points: [[x, y]], closed: false }) },
        lineTo(x, y) { subpaths.at(-1).points.push([x, y]) },
        arc(x, y, r) { subpaths.at(-1).arc = [x, y, r] },
        closePath() { subpaths.at(-1).closed = true },
        fill() { fills.push({ alpha: ctx.globalAlpha, color: ctx.fillStyle, subpaths }) },
        stroke() { strokes.push({ alpha: ctx.globalAlpha, color: ctx.strokeStyle, width: ctx.lineWidth, dash: ctx.dash, subpaths }) },
    }
    return {
        fills, strokes, scope: { context: ctx, horizontalPixelRatio: 2, verticalPixelRatio: 3 },
        assertBalanced() {
            assert.equal(stack.length, 0, 'every save is restored')
            assert.deepEqual(Object.fromEntries(Object.keys(initial).map(k => [k, ctx[k]])), initial, 'no state leaks')
        },
    }
}

// LWC custom pane data: whitespace items are dropped, `time` is the bar index
// and x is only valid inside visibleRange. Bar i sits at x = 100 + 10 i.
function frame(items, from = 0, to = items.length) {
    return { barSpacing: 10, visibleRange: { from, to },
        bars: items.map((item, i) => ({ time: item.index, x: i >= from && i < to ? 100 + item.index * 10 : NaN, originalData: item })) }
}
const y = value => 1000 - value
const X = index => (100 + index * 10) * 2      // bitmap px
const Y = value => (1000 - value) * 3
const edge = (index, upper, lower) => ({ index, upper, lower })
const mark = (index, value) => ({ index, value })

const bandOptions = (extra = {}) => normalize(out('band', { colors: ['#111111', '#222222', '#333333'], widths: [2], fill_opacity: 40, ...extra })).style
function band(items, { options, range = [], toY = y } = {}) {
    const c = canvas()
    call('drawBand', c.scope, frame(items, ...range), bandOptions(options), toY)
    c.assertBalanced()
    return c
}
function markers(items, { options, range = [], toY = y, bitmapSize } = {}) {
    const c = canvas()
    if (bitmapSize) c.scope.bitmapSize = bitmapSize
    call('drawMarkers', c.scope, frame(items, ...range), normalize(out('marker', { colors: ['#111111'], ...options })).style, toY)
    c.assertBalanced()
    return c
}
function styled(items, { options, range = [], toY = y } = {}) {
    const c = canvas()
    call('drawStyledLine', c.scope, frame(items, ...range), normalize(out('styled_line', { colors: ['#111111'], ...options })).style, toY)
    c.assertBalanced()
    assert.equal(c.strokes.length, 1)
    // A one-point subpath paints nothing.
    return { runs: lines(c.strokes[0]).filter(run => run.length > 1), dots: c.fills.flatMap(f => f.subpaths.map(p => p.arc)), fills: c.fills }
}
const lines = stroke => stroke.subpaths.map(s => s.points)
// Centre of a marker outline (they are all symmetric around x).
const centreX = s => s.arc ? s.arc[0] : (Math.min(...s.points.map(p => p[0])) + Math.max(...s.points.map(p => p[0]))) / 2

// ---------------------------------------------------------------- band

test('band: one filled polygon and two edge strokes over a continuous run', () => {
    const c = band([edge(0, 20, 10), edge(1, 30, 0), edge(2, 25, -5)])
    assert.deepEqual(c.fills, [{ alpha: 0.4, color: '#333333', subpaths: [{ closed: true,
        points: [[X(0), Y(20)], [X(1), Y(30)], [X(2), Y(25)], [X(2), Y(-5)], [X(1), Y(0)], [X(0), Y(10)]] }] }])
    assert.deepEqual(c.strokes.map(s => [s.color, s.alpha, s.width]), [['#111111', 1, 6], ['#222222', 1, 6]])
    assert.deepEqual(c.strokes.map(lines), [
        [[[X(0), Y(20)], [X(1), Y(30)], [X(2), Y(25)]]],
        [[[X(0), Y(10)], [X(1), Y(0)], [X(2), Y(-5)]]]])
})

test('band: a null bar splits fill and edges; nothing bridges the gap', () => {
    const c = band([edge(0, 20, 10), edge(1, 21, 11), edge(3, 23, 13), edge(4, 24, 14)])   // bar 2 is whitespace
    assert.equal(c.fills.length, 1)
    for (const { subpaths } of [...c.fills, ...c.strokes]) {
        const spans = subpaths.map(s => [Math.min(...s.points.map(p => p[0])), Math.max(...s.points.map(p => p[0]))])
        assert.deepEqual(spans, [[X(0), X(1)], [X(3), X(4)]])
    }
})

test('band: a lone bar is drawn one bar wide', () => {
    const c = band([edge(0, 20, 10), edge(2, 22, 12), edge(3, 23, 13)])
    assert.deepEqual(c.fills[0].subpaths[0].points, [[X(-0.5), Y(20)], [X(0.5), Y(20)], [X(0.5), Y(10)], [X(-0.5), Y(10)]])
    assert.deepEqual(lines(c.strokes[0]), [[[X(-0.5), Y(20)], [X(0.5), Y(20)]], [[X(2), Y(22)], [X(3), Y(23)]]])
})

test('band: exactly one neighbour each side is drawn, placed from its bar index', () => {
    const items = Array.from({ length: 8 }, (_, i) => edge(i, 20 + i, 10 + i))
    const xs = range => lines(band(items, { range }).strokes[0]).map(run => run.map(p => p[0]))
    assert.deepEqual(xs([3, 5]), [[X(2), X(3), X(4), X(5)]])
    assert.deepEqual(xs([0, 2]), [[X(0), X(1), X(2)]])
    assert.deepEqual(xs([6, 8]), [[X(5), X(6), X(7)]])
    // A neighbour across a gap is its own run, not a line into the viewport.
    const c = band([edge(0, 20, 10), edge(3, 23, 13), edge(4, 24, 14)], { range: [1, 3] })
    assert.deepEqual(lines(c.strokes[0]).map(run => run.map(p => p[0])), [[X(-0.5), X(0.5)], [X(3), X(4)]])
})

test('band: a price the scale cannot place, on either edge, breaks the run', () => {
    const items = [0, 1, 2, 3, 4].map(i => edge(i, 20 + i, 10 + i))
    for (const bad of [22, 12]) for (const result of [null, NaN, Infinity]) {
        const c = band(items, { toY: price => price === bad ? result : y(price) })
        for (const { subpaths } of [...c.fills, ...c.strokes]) {
            assert.deepEqual(subpaths.map(s => [s.points[0][0], Math.max(...s.points.map(p => p[0]))]), [[X(0), X(1)], [X(3), X(4)]])
            assert.ok(subpaths.flatMap(s => s.points.flat()).every(Number.isFinite))
        }
    }
    const none = band(items, { toY: () => null })
    assert.deepEqual([none.fills, none.strokes], [[], []])
})

test('band: opacity 0 is outline only, 100 is solid; edges stay opaque', () => {
    const items = [edge(0, 20, 10), edge(1, 21, 11)]
    const at = fill_opacity => band(items, { options: { fill_opacity } })
    assert.deepEqual([at(0).fills.length, at(0).strokes.length], [0, 2])
    assert.deepEqual([at(1).fills[0].alpha, at(100).fills[0].alpha], [0.01, 1])
    assert.ok([0, 1, 100].every(opacity => at(opacity).strokes.every(s => s.alpha === 1)))
})

test('band: solid, dashed and dotted edges use the native line patterns', () => {
    const dash = style => band([edge(0, 20, 10), edge(1, 21, 11)], { options: { style } }).strokes.map(s => s.dash)
    assert.deepEqual(dash('solid'), [[], []])
    assert.deepEqual(dash('dashed'), [[12, 12], [12, 12]])
    assert.deepEqual(dash('dotted'), [[6, 6], [6, 6]])
})

// --------------------------------------------------------- styled_line

test('styled_line: gaps are never bridged; a lone visible bar is a dot', () => {
    const at = i => [X(i), Y(i)]
    const c = styled([0, 1, 3, 5, 6].map(i => mark(i, i)))   // bars 2 and 4 are whitespace
    assert.deepEqual(c.runs, [[at(0), at(1)], [at(5), at(6)]])
    assert.deepEqual([c.dots, c.fills.map(f => [f.color, f.alpha])], [[[...at(3), 4.5]], [['#111111', 1]]])
    for (const bad of [null, NaN, Infinity]) {
        const broken = styled([0, 1, 2, 3, 4].map(i => mark(i, i)), { toY: v => v === 2 ? bad : y(v) })
        assert.deepEqual([broken.runs, broken.dots], [[[at(0), at(1)], [at(3), at(4)]], []])
    }
})

test('styled_line: one neighbour each side joins the line but is never a dot itself', () => {
    const draw = (indexes, range) => { const c = styled(indexes.map(i => mark(i, i)), { range }); return [c.runs.map(run => run.map(p => p[0])), c.dots.map(d => d[0])] }
    assert.deepEqual(draw([0, 1, 2, 3, 4, 5, 6, 7], [3, 5]), [[[X(2), X(3), X(4), X(5)]], []])
    assert.deepEqual(draw([0, 1, 2], [1, 2]), [[[X(0), X(1), X(2)]], []])
    assert.deepEqual(draw([0, 2, 4], [1, 2]), [[], [X(2)]])
})

// -------------------------------------------------------------- markers

test('marker: five shapes, centred on the bar and value, all inside the radius', () => {
    const shape = name => {
        const c = markers([mark(1, 50)], { options: { shape: name, widths: [4] } })
        assert.deepEqual([c.fills.length, c.fills[0].color, c.fills[0].alpha, c.strokes.length], [1, '#111111', 1, 0], name)
        assert.equal(c.fills[0].subpaths.length, 1, name)
        assert.ok(c.fills[0].subpaths[0].closed, name)
        return c.fills[0].subpaths[0]
    }
    const r = 12, cx = X(1), cy = Y(50)
    assert.deepEqual(shape('circle').arc, [cx, cy, r])
    const box = s => { const [xs, ys] = [0, 1].map(i => s.points.map(p => p[i])); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] }
    const outlines = ['square', 'diamond', 'arrow_up', 'arrow_down'].map(shape)
    for (const s of outlines) assert.deepEqual(box(s), [cx - r, cy - r, cx + r, cy + r])
    assert.equal(new Set(outlines.map(s => JSON.stringify(s.points))).size, 4, 'distinct shapes')
    // The arrow tip is the single point on its side: up = smaller y.
    const tips = (s, side) => s.points.filter(p => p[1] === side)
    assert.deepEqual(tips(outlines[2], cy - r), [[cx, cy - r]])
    assert.deepEqual(tips(outlines[3], cy + r), [[cx, cy + r]])
})

test('marker: draws the 256 most recent visible points, skipping unplaceable ones', () => {
    const items = Array.from({ length: 400 }, (_, i) => mark(i, i))
    const drawn = options => markers(items, options).fills.flatMap(f => f.subpaths.map(centreX)).sort((a, b) => a - b)
    const span = (from, to) => Array.from({ length: to - from }, (_, i) => X(from + i))
    assert.deepEqual(drawn({ range: [10, 350] }), span(94, 350))
    assert.deepEqual(drawn({ range: [10, 20] }), span(10, 20), 'no off-screen neighbours')
    // Unplaceable points do not use up the cap.
    assert.deepEqual(drawn({ range: [10, 350], toY: v => v === 349 ? null : v === 348 ? NaN : y(v) }), span(92, 348))
})

test('marker: points outside the pane do not use up the 256; partly visible ones are drawn', () => {
    const xs = c => c.fills.flatMap(f => f.subpaths.map(centreX)).sort((a, b) => a - b)
    const items = Array.from({ length: 400 }, (_, i) => mark(i, i))
    // The newest 100 are in the visible time range but above or below the pane.
    const c = markers(items, { bitmapSize: { width: 9000, height: 3000 }, toY: v => v < 300 ? 500 : v % 2 ? -500 : 5000 })
    assert.deepEqual(xs(c), Array.from({ length: 256 }, (_, i) => X(44 + i)))
    // Radius 12 bitmap px: a marker counts while any of it reaches into the pane.
    const inside = (index, bitmapY) => markers([mark(index, 1)], { bitmapSize: { width: 228, height: 600 }, toY: () => bitmapY / 3 }).fills.length
    assert.deepEqual([-12, -9, 609, 612].map(at => inside(0, at)), [0, 1, 1, 0])
    assert.deepEqual([-11, -10, 1, 2].map(index => inside(index, 300)), [0, 1, 1, 0])
})

test('marker: value 0 is a point; missing values and unplaceable prices are not', () => {
    const c = markers([mark(0, 0), mark(1, null), mark(2, NaN), mark(3, 5)])
    assert.deepEqual(c.fills[0].subpaths.map(s => s.arc.slice(0, 2)), [[X(3), Y(5)], [X(0), Y(0)]])
    assert.deepEqual(markers([mark(0, 1)], { toY: () => null }).fills, [])
})

test('empty data or an empty visible range draws nothing', () => {
    for (const draw of [band, markers]) for (const [items, range] of [[[], [0, 0]], [[{ index: 0, value: 1, upper: 2, lower: 1 }], [1, 1]]]) {
        const c = draw(items, { range })
        assert.deepEqual([c.fills, c.strokes], [[], []])
    }
})

// -------------------------------------------------------- normalization

test('normalize: defaults and colour fallbacks', () => {
    const style = (type, extra) => plain(normalize(out(type, extra)).style)
    const line = style('styled_line', { colors: ['#010101'] })
    assert.deepEqual([line.color, line.stroke, line.lineWidth], ['#010101', 'solid', 1])
    const b = colors => { const s = style('band', { colors }); return [s.upColor, s.downColor, s.fillColor] }
    assert.deepEqual(b(['#010101']), ['#010101', '#010101', '#010101'])
    assert.deepEqual(b(['#010101', '#020202']), ['#010101', '#020202', '#010101'])
    assert.deepEqual(b(['#010101', '#020202', '#030303']), ['#010101', '#020202', '#030303'])
    const bare = style('band')
    assert.deepEqual([bare.stroke, bare.lineWidth, bare.fillOpacity, bare.upColor, bare.fillColor], ['solid', 1, 0, bare.color, bare.color])
    assert.deepEqual([undefined, [1], [5], [16]].map(widths => style('marker', { widths }).radius), [4, 2, 5, 8])
    assert.equal(style('marker').shape, 'circle')
})

test('normalize: every declared style, shape, opacity and precision is kept; others fall back', () => {
    const field = (type, input, pick) => value => pick(normalize(out(type, { [input]: value })))
    const stroke = field('styled_line', 'style', o => o.style.stroke), shape = field('marker', 'shape', o => o.style.shape)
    const opacity = field('band', 'fill_opacity', o => o.style.fillOpacity), precision = field('readout', 'precision', o => o.precision)
    assert.deepEqual(['solid', 'dashed', 'dotted', 'wavy'].map(stroke), ['solid', 'dashed', 'dotted', 'solid'])
    const shapes = ['circle', 'square', 'diamond', 'arrow_up', 'arrow_down']
    assert.deepEqual([...shapes, 'star'].map(shape), [...shapes, 'circle'])
    assert.deepEqual([0, 100, 101, -1, 2.5].map(opacity), [0, 100, 0, 0, 0])
    assert.deepEqual([0, 8, 9, -1, 1.5].map(precision), [0, 8, 2, 2, 2])
})

test('points: zero is a value; a missing edge or value is whitespace', () => {
    assert.deepEqual(plain(call('bandPoint', 60, { upper: 0, lower: 0 })), { time: 60, upper: 0, lower: 0 })
    for (const value of [undefined, null, { upper: 1, lower: null }, { upper: null, lower: 1 }, { upper: NaN, lower: 1 }]) {
        assert.deepEqual(plain(call('bandPoint', 60, value)), { time: 60 })
    }
    assert.deepEqual([0, null].map(v => plain(call('linePoint', 60, v))), [{ time: 60, value: 0 }, { time: 60 }])
})

test('readout text: fixed decimals, zero is not missing', () => {
    const readout = (precision, value) => call('readoutText', normalize(out('readout', { label: 'R', precision })), value)
    assert.deepEqual([readout(0, 0), readout(2, 0), readout(8, 0.5), readout(3, -1234.5)], ['R 0', 'R 0.00', 'R 0.50000000', 'R -1234.500'])
    assert.deepEqual([null, undefined, NaN, '1'].map(v => readout(2, v)), Array(4).fill('R unavailable'))
    const text = (type, value) => call('readoutText', normalize(out(type, { label: 'L' })), value)
    assert.deepEqual([text('marker', 0), text('marker', null), text('styled_line', 0), text('styled_line', null)], ['L 0', 'L —', 'L 0', 'L unavailable'])
    assert.deepEqual([text('band', { upper: 0, lower: -5 }), text('band', null)], ['L 0 / -5', 'L unavailable / unavailable'])
})

// ------------------------------------------------------ layout, signature

test('panes: a pane_group is shared, and drawings never become exclusive modes', () => {
    const kinds = ['band', 'marker', 'styled_line', 'readout']
    const grouped = kinds.map(type => out(type, { pane: 'separate', pane_group: 'g' }))
    const { panes } = call('buildRegistry', [entry([...grouped, out('band', { key: 'overlay' })])])
    assert.deepEqual(plain(panes.map(p => [p.id, p.outputs.map(o => o.id), p.groups.size])), [['price', ['overlay'], 0], ['p:g', kinds, 0]])
    const bars = ['a', 'b'].map(key => out('histogram', { key, pane: 'separate', pane_group: 'g' }))
    const mixed = call('buildRegistry', [entry([...grouped, ...bars])]).panes[1]
    assert.deepEqual(plain([...mixed.groups.values()].map(g => g.outputs.map(o => o.id))), [['a', 'b']])
})

test('series cost: band, marker and styled_line 1 each, readout 0', () => {
    const base = entry([out('segmented_lines', { layers: 31 })], 'base')   // 62 of 64
    const held = (...types) => [...call('heldByLayout', [base, entry(types.map((type, i) => out(type, { key: `k${i}` })))]).values()]
    for (const type of ['band', 'marker', 'styled_line']) {
        assert.deepEqual(held(type, type, 'readout', 'readout'), [], type)
        assert.deepEqual(held(type, type, type), ['page would need 65 chart series (limit 64)'], type)
    }
})

test('signature is stable and changes with every drawing property', () => {
    const signature = (type, extra) => call('buildRegistry', [entry([out(type, { key: 'k', ...extra })])]).signature
    const cases = [
        ['styled_line', { style: 'solid' }, { style: 'dashed' }], ['styled_line', { colors: ['#010101'] }, { colors: ['#020202'] }],
        ['band', { fill_opacity: 0 }, { fill_opacity: 1 }], ['band', { widths: [1] }, { widths: [2] }],
        ['band', { colors: ['#010101', '#020202', '#030303'] }, { colors: ['#010101', '#020202', '#040404'] }],
        ['marker', { shape: 'arrow_up' }, { shape: 'arrow_down' }], ['readout', { precision: 2 }, { precision: 3 }],
        ['readout', { label: 'A' }, { label: 'B' }],
    ]
    for (const [type, a, b] of cases) {
        assert.equal(signature(type, a), signature(type, { ...a }))
        assert.notEqual(signature(type, a), signature(type, b), `${type} ${JSON.stringify(b)}`)
    }
})

// ------------------------------------------------------ renderer adapters

function mount(type, extra, values = {}) {
    const added = []
    const overlayAutoscale = base => base()
    const add = (kind, view, options, pane) => {
        const series = { kind, view, options: { ...options }, pane, data: null, priceLines: 0, removed: false,
            setData(data) { this.data = plain(data) }, update(point) { this.data.push(plain(point)) },
            applyOptions(o) { Object.assign(this.options, o) }, createPriceLine() { this.priceLines++ } }
        added.push(series)
        return series
    }
    const chart = {
        addSeries: (kind, options, pane) => add(kind, null, options, pane),
        addCustomSeries: (view, options, pane) => add('custom', view, options, pane),
        removeSeries: series => { series.removed = true },
    }
    const LightweightCharts = { LineSeries: 'line', HistogramSeries: 'histogram', customSeriesDefaultOptions: { visible: true } }
    const deps = { LightweightCharts, overlayAutoscale, outputValue: bar => values[bar.time] }
    const output = normalize(out(type, extra))
    const renderer = call('createOutputRenderer', chart, deps, output, output.paneId === 'price' ? 0 : 1)
    assert.equal(added.length, 1)
    return { renderer, series: added[0], overlayAutoscale }
}
const bars = [{ time: 60 }, { time: 120 }, { time: 180 }]

test('styled_line is one custom series: declared style, no price line or last-value label', () => {
    const dashes = { solid: [], dotted: [9, 9], dashed: [18, 18] }
    Object.keys(dashes).forEach((style, lineStyle) => {
        const { series } = mount('styled_line', { style, colors: ['#010101'], widths: [3] }), o = series.options
        assert.deepEqual([series.kind, o.stroke, o.lineStyle, o.lineWidth, o.color], ['custom', style, lineStyle, 3, '#010101'])
        // With a null tail LWC would keep both at the last non-null value.
        assert.deepEqual([o.priceLineVisible, o.lastValueVisible, series.priceLines], [false, false, 0], style)
        // The options given to the series are the ones its view paints with.
        const c = canvas()
        series.view.update(frame([mark(0, 0), mark(1, 1)]), o)
        series.view.renderer().draw({ useBitmapCoordinateSpace: f => f(c.scope) }, y)
        c.assertBalanced()
        assert.deepEqual(c.strokes.map(s => [s.color, s.width, s.dash, lines(s)]), [['#010101', 9, dashes[style], [[[X(0), Y(0)], [X(1), Y(1)]]]]])
    })
    for (const type of ['band', 'marker']) {
        const { priceLineVisible, lastValueVisible } = mount(type).series.options
        assert.deepEqual([priceLineVisible, lastValueVisible], [false, false], type)
    }
    const { renderer, series } = mount('styled_line', {}, { 60: 0, 180: 2 })
    renderer.render(bars, false)
    renderer.update({ time: 240 }, false)
    assert.deepEqual(series.data, [{ time: 60, value: 0 }, { time: 120 }, { time: 180, value: 2 }, { time: 240 }])
})

test('drawings use the host price scale in the price pane and their own elsewhere', () => {
    for (const type of ['styled_line', 'band', 'marker']) {
        const price = mount(type), separate = mount(type, { pane: 'separate' })
        assert.deepEqual([price.series.pane, price.series.options.autoscaleInfoProvider], [0, price.overlayAutoscale], type)
        assert.deepEqual([separate.series.pane, 'autoscaleInfoProvider' in separate.series.options], [1, false], type)
        assert.equal(price.series.priceLines + separate.series.priceLines, 0, `${type}: no zero line`)
    }
    // Both band edges count for the scale; a half-missing bar is whitespace.
    const { view } = mount('band').series
    assert.deepEqual(plain(view.priceValueBuilder({ upper: 3, lower: 0 })), [3, 0])
    assert.deepEqual([{ upper: 3, lower: 0 }, { upper: 3 }, {}].map(view.isWhitespace), [false, true, true])
    assert.deepEqual(['marker', 'styled_line'].map(type => [{ value: 0 }, {}].map(mount(type).series.view.isWhitespace)), [[false, true], [false, true]])
})

test('drawings: hidden until shown, emptied by clear, reloaded, silent after destroy', () => {
    const values = { band: { 60: { upper: 2, lower: 0 }, 180: { upper: 3, lower: null } }, marker: { 60: 0 }, styled_line: { 60: 0 } }
    const first = { band: { time: 60, upper: 2, lower: 0 }, marker: { time: 60, value: 0 }, styled_line: { time: 60, value: 0 } }
    for (const type of ['band', 'marker', 'styled_line']) {
        const { renderer, series } = mount(type, { fill_opacity: 50 }, values[type])
        assert.equal(series.options.visible, false, type)
        renderer.setVisible(true)
        assert.equal(series.options.visible, true, type)
        renderer.setVisible(false)
        assert.equal(series.options.visible, false, type)
        renderer.render(bars, false)
        assert.deepEqual(series.data, [first[type], { time: 120 }, { time: 180 }], type)
        renderer.clear()
        assert.deepEqual([series.data, renderer.dirty], [[], true], type)
        renderer.render(bars.slice(0, 2), false)
        assert.deepEqual([series.data, renderer.dirty], [[first[type], { time: 120 }], false], `${type}: reloaded`)

        const paint = () => {
            const c = canvas()
            series.view.renderer().draw({ useBitmapCoordinateSpace: f => f(c.scope) }, y)
            c.assertBalanced()
            return c.fills.length
        }
        assert.equal(paint(), 0, `${type}: nothing before the first update`)
        series.view.update(frame([{ index: 0, ...first[type] }]), series.options)
        assert.equal(paint(), 1, type)
        series.view.update(frame([]), series.options)
        assert.equal(paint(), 0, `${type}: cleared`)
        series.view.update(frame([{ index: 0, ...first[type] }]), series.options)
        series.view.destroy()
        assert.equal(paint(), 0, `${type}: destroyed`)
        renderer.destroy()
        assert.ok(series.removed, type)
    }
})
