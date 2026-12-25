// Layout budget of installed bar indicators: 3 panes per indicator, 5 indicator
// panes and 96 chart series per page. Runs the real chart.js/app.js; the plugin
// host, storage and compute driver are recording stubs.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { harness, bar, entry, out } = require('./app-harness.cjs')

const line = (key, pane = 'price', extra) => out(key, key, pane, null, [], 'line', extra)
const segments = (key, layers) => out(key, key, 'price', null, [], 'segmented_lines', { layers })
const plugin = (id, outputs, version = '1.0.0') => entry({ id, version, name: id.toUpperCase(), outputs })
const panes = (id, n, version) => plugin(id, Array.from({ length: n }, (_, i) => line(`p${i}`, 'separate')), version)
const plain = value => JSON.parse(JSON.stringify(value))

const bare = harness({}, { descriptors: null })
const held = (...descriptors) => Object.fromEntries(plain(bare.run(`[...heldByLayout(${JSON.stringify(descriptors)})]`)))

test('pane limits: 3 per indicator and 5 per page fit exactly, one more is held', () => {
    assert.deepEqual(held(panes('a', 3), panes('b', 2)), {})
    // Too big on its own: held alone, it does not block the ones after it.
    assert.deepEqual(held(panes('a', 4), panes('b', 3), panes('c', 2)), { a: 'needs 4 panes (limit 3 per indicator)' })
    // Page overflow holds everything after it, even what would still fit.
    assert.deepEqual(held(panes('a', 3), panes('b', 3), plugin('c', [line('x')])), {
        b: 'page would need 6 indicator panes (limit 5)',
        c: 'waits behind B, which is over the page limit',
    })
})

test('grouped outputs share one pane; price outputs use none', () => {
    const grouped = plugin('g', ['a', 'b', 'c', 'd'].map(key => out(key, key, 'separate', 'one', [], 'histogram')))
    assert.deepEqual(held(grouped, panes('a', 3), panes('b', 1), plugin('p', [line('x')])), {})
    assert.deepEqual(held(grouped, panes('a', 3), panes('b', 2)), { b: 'page would need 6 indicator panes (limit 5)' })
})

test('series limit: 96 fits exactly for one indicator and for the page, 97 is held', () => {
    assert.deepEqual(held(plugin('a', [segments('s', 48)])), {})
    assert.deepEqual(held(plugin('a', [segments('s', 48), line('x')])), { a: 'needs 97 chart series (limit 96)' })
    const base = plugin('a', [segments('s', 47)])
    assert.deepEqual(held(base, plugin('b', [line('x'), line('y')])), {})
    assert.deepEqual(held(base, plugin('b', [line('x'), line('y'), line('z')])), { b: 'page would need 97 chart series (limit 96)' })
})

test('series cost: price band 2, separate band 1, readout-only 0 (its pane still counts)', () => {
    const base = plugin('a', [segments('s', 47), line('x')])   // 95
    const band = pane => plugin('b', [out('r', 'r', pane, null, [], 'dual_range')])
    assert.deepEqual(held(base, band('separate')), {})
    assert.deepEqual(held(base, band('price')), { b: 'page would need 97 chart series (limit 96)' })
    const readout = key => line(key, 'separate', { readout_only: true })
    assert.deepEqual(held(plugin('a', [segments('s', 48)]), plugin('b', [readout('t')])), {})
    assert.deepEqual(held(plugin('a', ['t', 'u', 'v', 'w'].map(readout))), { a: 'needs 4 panes (limit 3 per indicator)' })
})

// Page restored from `saved` [descriptor, enabled] records, in import order.
function app(...saved) {
    const h = harness({}, { descriptors: null })
    h.run(`
        globalThis.__log = { puts: [], deletes: [], runs: [] }
        const __put = (d, enabled) => localRecords.set(d.id, { id: d.id, name: d.name, version: d.version, sha256: 'saved-' + d.id,
            fileName: d.id + '.wasm', bytes: new ArrayBuffer(1), params: { n: 7 }, enabled, descriptor: d })
        for (const [d, enabled] of ${JSON.stringify(saved)}) __put(d, enabled)
        localDb = { put: async r => { __log.puts.push(r.id) }, delete: async id => { __log.deletes.push(id) } }
        localCoord = { approve: (descriptor, params) => ({ descriptor, params: params ?? {} }) }
        localHost = { load: async (_, bytes) => ({ descriptor: new TextDecoder().decode(bytes) }), disable() {} }
        checkImportFile = () => {}; sha256Hex = async bytes => 'file-' + new TextDecoder().decode(bytes)
        localCompute = { setPlugins: list => __log.runs.push(list.map(p => p.id)), dropValues: () => ({}), runtime: () => null, diag: () => null,
            fault: () => null, running: () => [], clearFault() {}, setDemand() {}, dataChanged() {} }
        modeConnectionsReady = true; page.bars = ${JSON.stringify([bar(60), bar(120)])}
        registryFromRecords(); syncLocalCompute()`)
    h.flushFrames()
    const get = code => plain(h.run(code))
    return { h, get,
        held: () => get('[...heldBars.keys()]'), drawn: () => get('[...new Set([...renderers.keys()].map(k => k.split("/")[0]))]'),
        running: () => get('__log.runs.at(-1)'), notice: () => get('importNotice'),
        row: id => h.run(`__pluginRows().find(r => r.dataset.plugin === ${JSON.stringify(id)})`),
        async import(descriptor) {
            h.run(`globalThis.__file = { name: 'new.wasm', arrayBuffer: async () => new TextEncoder().encode(${JSON.stringify(JSON.stringify(descriptor))}).buffer }`)
            await h.run('importLocalFile(__file)'); h.flushFrames()
        } }
}

test('disabled indicators use the budget too', () => {
    const a = app([panes('a', 3), false], [panes('b', 3), true])
    assert.deepEqual([a.held(), a.drawn(), a.running()], [['b'], ['a'], []])
})

test('replacement is budgeted without its previous version; a refusal keeps that version', async () => {
    const a = app([panes('a', 2), true], [panes('b', 3), true])
    await a.import(panes('a', 2, '2.0.0'))   // 2 + 3 = 5; counting both versions would be 7
    assert.equal(a.notice().kind, 'ok', a.notice().text)
    assert.deepEqual([a.get('localRecords.get("a").version'), a.held(), a.running()], ['2.0.0', [], ['a', 'b']])

    await a.import(panes('a', 3, '3.0.0'))   // fits itself, but would push out the running b
    assert.equal(a.notice().text, 'new.wasm: page would need 6 indicator panes (limit 5) — previous version kept')
    assert.deepEqual([a.get('localRecords.get("a").version'), a.get('__log.puts'), a.held(), a.running()], ['2.0.0', ['a'], [], ['a', 'b']])

    await a.import(panes('c', 1))
    assert.equal(a.notice().text, 'new.wasm: page would need 6 indicator panes (limit 5) — not imported')
    assert.deepEqual([a.get('[...localRecords.keys()]'), a.get('__log.puts')], [['a', 'b'], ['a']])
})

test('saved over-budget record: listed and removable, never drawn or computed, untouched in storage', async () => {
    const a = app([panes('a', 3), true], [panes('b', 3), true])
    assert.deepEqual([a.held(), a.drawn(), a.running()], [['b'], ['a'], ['a']])
    assert.match(a.h.run('pluginStateEl.title'), /B not running: page would need 6 indicator panes \(limit 5\)/)
    const box = a.row('b').children[0]
    assert.deepEqual([box.checked, box.disabled], [false, true])
    assert.deepEqual(a.get('[localRecords.get("b").enabled, localRecords.get("b").params, __log.puts]'), [true, { n: 7 }, []])

    await a.h.run('uninstallLocalPlugin("b")'); a.h.flushFrames()
    assert.deepEqual([a.get('__log.deletes'), a.held(), a.row('b'), a.running()], [['b'], [], undefined, ['a']])
    assert.equal(a.h.run('pluginStateEl.title'), '')
})

test('held indicators start with their saved settings once space is freed', async () => {
    const a = app([panes('a', 3), true], [panes('b', 3), true], [panes('c', 1), false])
    assert.deepEqual([a.held(), a.running()], [['b', 'c'], ['a']])
    await a.h.run('uninstallLocalPlugin("a")'); a.h.flushFrames()
    assert.deepEqual([a.held(), a.drawn(), a.running()], [[], ['b', 'c'], ['b']])
    assert.deepEqual(a.get('localRecords.get("b").params'), { n: 7 })
    assert.deepEqual(['b', 'c'].map(id => { const box = a.row(id).children[0]; return [box.checked, box.disabled] }), [[true, false], [false, false]])
})

// Native panes as in LWC 5.3: a series past the end opens a pane, and removing
// the last series drops its pane unless it was added as preserved.
function nativePanes(chart) {
    const panes = [], log = { added: 0, removed: 0 }
    const open = (series, preserve) => {
        const pane = { series, preserve, height: 0, setHeight(h) { this.height = h }, getHeight() { return this.height }, paneIndex: () => panes.indexOf(pane) }
        panes.push(pane)
        return pane
    }
    open(['candles', 'backbone'], false)
    const { addSeries, removeSeries } = chart
    Object.assign(chart, {
        panes: () => [...panes],
        addPane(preserve) { log.added++; return open([], preserve) },
        removePane(index) { assert.ok(index > 0 && panes[index].series.length === 0); log.removed++; panes.splice(index, 1) },
        addSeries(type, options, index = 0) {
            const item = addSeries(type, options, index)
            ;(panes[index] ?? open([], false)).series.push(item)
            return item
        },
        removeSeries(item) {
            removeSeries(item)
            const pane = panes.find(p => p.series.includes(item))
            pane.series.splice(pane.series.indexOf(item), 1)
            if (!pane.series.length && !pane.preserve) panes.splice(panes.indexOf(pane), 1)
        },
    })
    return { log, counts: () => panes.map(p => p.series.length), indexOf: item => panes.findIndex(p => p.series.includes(item)), heights: () => panes.map(p => p.height) }
}

test('readout-only and segmented panes keep their native slot, and leave none behind', () => {
    const h = harness({}, { descriptors: null })
    const native = nativePanes(h.run('chart'))
    const apply = (...descriptors) => { const changed = h.run("applyPluginDescriptors(" + JSON.stringify(descriptors) + ")"); h.flushFrames(); return changed }
    const lineIndex = () => native.indexOf(h.run('renderers.get("c/x").seriesHandle()'))
    const rows = () => h.run('paneLabels.style.gridTemplateRows')
    const readout = plugin('a', [line('t', 'separate', { readout_only: true })])
    const lazy = plugin('b', [out('s', 's', 'separate', null, [], 'segmented_lines', { layers: 1 })])
    const drawn = plugin('c', [line('x', 'separate')])
    const mixed = plugin('d', [out('x', 'x', 'separate', 'one', [], 'line'), out('t', 't', 'separate', 'one', [], 'line', { readout_only: true })])

    apply(readout, lazy, drawn)
    assert.deepEqual([native.counts(), lineIndex(), native.log], [[2, 0, 0, 1], 3, { added: 2, removed: 0 }])
    assert.ok(native.heights().every(height => height > 0))
    assert.equal(rows(), native.heights().map(height => height + 'px').join(' '))

    // The last segment comes and goes without moving the panes below it.
    h.run('localValues.set("b/s|source", new Map([[60, [1]], [120, [2]]])); renderers.get("b/s").render([{ time: 60 }, { time: 120 }], false)')
    assert.ok(native.counts()[2] > 0)
    h.run('renderers.get("b/s").clear()')
    assert.deepEqual([native.counts(), lineIndex()], [[2, 0, 0, 1], 3])

    // Same layout: nothing reallocated. Rebuild while segments are drawn, lazy pane last.
    assert.equal(apply(readout, lazy, drawn), false)
    assert.deepEqual(native.log, { added: 2, removed: 0 })
    h.run('renderers.get("b/s").render([{ time: 60 }, { time: 120 }], false)')
    apply(drawn, mixed, lazy)
    assert.deepEqual([native.counts(), lineIndex(), native.log], [[2, 1, 1, 0], 1, { added: 3, removed: 2 }])
    assert.equal(rows(), native.heights().map(height => height + 'px').join(' '))

    apply(readout)
    assert.deepEqual([native.counts(), native.log], [[2, 0], { added: 4, removed: 3 }])
    apply()
    assert.deepEqual([native.counts(), native.log], [[2], { added: 4, removed: 4 }])
    apply(drawn, mixed)   // ordinary panes never reserve
    assert.deepEqual([native.counts(), native.log], [[2, 1, 1], { added: 4, removed: 4 }])
})
