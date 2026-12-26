// Layout budget of bar indicators: 3 panes per indicator, installed or running;
// 5 indicator panes and 64 chart series per page, for the enabled ones only. Runs the real chart.js/app.js; the plugin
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

test('series limit: 64 fits exactly for one indicator and for the page, 65 is held', () => {
    assert.deepEqual(held(plugin('a', [segments('s', 32)])), {})
    assert.deepEqual(held(plugin('a', [segments('s', 32), line('x')])), { a: 'needs 65 chart series (limit 64)' })
    const base = plugin('a', [segments('s', 31)])
    assert.deepEqual(held(base, plugin('b', [line('x'), line('y')])), {})
    assert.deepEqual(held(base, plugin('b', [line('x'), line('y'), line('z')])), { b: 'page would need 65 chart series (limit 64)' })
})

test('series cost: price band 2, separate band 1, readout-only 0 (its pane still counts)', () => {
    const base = plugin('a', [segments('s', 31), line('x')])   // 63
    const band = pane => plugin('b', [out('r', 'r', pane, null, [], 'dual_range')])
    assert.deepEqual(held(base, band('separate')), {})
    assert.deepEqual(held(base, band('price')), { b: 'page would need 65 chart series (limit 64)' })
    const readout = key => line(key, 'separate', { readout_only: true })
    assert.deepEqual(held(plugin('a', [segments('s', 32)]), plugin('b', [readout('t')])), {})
    assert.deepEqual(held(plugin('a', ['t', 'u', 'v', 'w'].map(readout))), { a: 'needs 4 panes (limit 3 per indicator)' })
})

// Page restored from `saved` [descriptor, enabled] records, in import order.
function app(...saved) {
    const h = harness({}, { descriptors: null })
    h.run(`
        globalThis.__log = { puts: [], saved: [], deletes: [], runs: [] }
        const __put = (d, enabled) => localRecords.set(d.id, { id: d.id, name: d.name, version: d.version, sha256: 'saved-' + d.id,
            fileName: d.id + '.wasm', bytes: new ArrayBuffer(1), params: { n: 7 }, enabled, descriptor: d })
        for (const [d, enabled] of ${JSON.stringify(saved)}) __put(d, enabled)
        localDb = { put: async r => { __log.puts.push(r.id); __log.saved.push([r.id, r.enabled]) }, delete: async id => { __log.deletes.push(id) } }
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
        box(id) { const { checked, disabled } = this.row(id).children[0]; return [checked, disabled] },
        panes: () => get('registry.panes.slice(1).map(p => p.id)'),
        // A click on the row's checkbox, up to the end of its queued save.
        async toggle(id) {
            const box = this.row(id).children[0]
            assert.equal(box.disabled, false, `${id} can be toggled`)
            box.checked = !box.checked; box.onchange()
            await h.run('registryQueue'); h.flushFrames()
        },
        async import(descriptor) {
            h.run(`globalThis.__file = { name: 'new.wasm', arrayBuffer: async () => new TextEncoder().encode(${JSON.stringify(JSON.stringify(descriptor))}).buffer }`)
            await h.run('importLocalFile(__file)'); h.flushFrames()
        } }
}

test('disabled indicators use no panes, series, compute, warm-up or page space', () => {
    const a = app([{ ...panes('a', 3), context: { bars: 5000 } }, false], [panes('b', 3), true])
    assert.deepEqual([a.held(), a.drawn(), a.running()], [[], ['b'], ['b']])
    assert.deepEqual(a.panes(), ['b:p0', 'b:p1', 'b:p2'])
    assert.equal(a.h.series.filter(item => !item.removed && item.pane > 0).length, 3)
    assert.equal(a.h.run('maxWarmupContext()'), 0)
    assert.deepEqual([a.box('a'), a.box('b')], [[false, false], [true, false]])
    assert.equal(a.h.run('pluginStateEl.title'), '', 'disabled is not an issue')
})

test('a full page still imports, disabled; enabling there is refused before any write', async () => {
    const a = app([panes('a', 3), true], [panes('b', 2), true])
    await a.import(panes('c', 1))
    assert.equal(a.notice().kind, 'ok', a.notice().text)
    assert.deepEqual([a.get('localRecords.get("c").enabled'), a.get('__log.saved'), a.held()], [false, [['c', false]], []])

    a.h.writes.length = 0
    await a.toggle('c')
    assert.equal(a.notice().kind, 'error')
    assert.match(a.notice().text, /\bC\b.*page would need 6 indicator panes \(limit 5\)/)
    assert.deepEqual([a.get('localRecords.get("c").enabled'), a.box('c'), a.get('__log.puts'), a.held()], [false, [false, false], ['c'], []])
    assert.deepEqual(a.drawn(), ['a', 'b'])
    assert.ok(a.get('__log.runs').every(ids => ids.join() === 'a,b'), 'c never ran and no peer stopped')
    assert.ok(!a.h.writes.includes('removeSeries'), 'peers are not rebuilt')

    await a.toggle('b')
    await a.toggle('c')
    assert.deepEqual([a.drawn(), a.running(), a.get('__log.saved').slice(1)], [['a', 'c'], ['a', 'c'], [['b', false], ['c', true]]])
})

test('enabling an indicator imported earlier never pushes out the running ones after it', async () => {
    const a = app([panes('a', 3), false], [panes('b', 3), true], [panes('c', 2), true])
    await a.toggle('a')
    assert.equal(a.notice().kind, 'error')
    assert.match(a.notice().text, /page would need \d+ indicator panes \(limit 5\)/)
    assert.deepEqual([a.box('a'), a.held(), a.drawn(), a.get('__log.puts')], [[false, false], [], ['b', 'c'], []])
    assert.ok(a.get('__log.runs').every(ids => ids.join() === 'b,c'))
})

test('per-indicator limits hold at import and enable, enabled or not', async () => {
    const a = app([panes('a', 1), false], [panes('b', 3), true], [panes('c', 2), true], [panes('x', 4), false])
    await a.import(panes('d', 4))
    assert.equal(a.notice().text, 'new.wasm: needs 4 panes (limit 3 per indicator) — not imported')
    await a.import(plugin('d', [segments('s', 32), line('x')]))
    assert.equal(a.notice().text, 'new.wasm: needs 65 chart series (limit 64) — not imported')
    await a.import(panes('a', 4, '2.0.0'))
    assert.equal(a.notice().text, 'new.wasm: needs 4 panes (limit 3 per indicator) — previous version kept')
    // Saved before the limit existed: listed, but it cannot be turned on.
    await a.h.run('setPluginEnabled("x", true)'); a.h.flushFrames()
    assert.match(a.notice().text, /needs 4 panes \(limit 3 per indicator\)/)
    assert.deepEqual([a.get('localRecords.get("x").enabled'), a.get('localRecords.get("a").version'), a.get('localRecords.has("d")'), a.get('__log.puts')], [false, '1.0.0', false, []])

    await a.import(panes('a', 3, '3.0.0'))   // disabled: its size does not count against the full page
    assert.equal(a.notice().kind, 'ok', a.notice().text)
    assert.deepEqual([a.get('localRecords.get("a").version'), a.get('__log.saved'), a.held(), a.drawn(), a.running()], ['3.0.0', [['a', false]], [], ['b', 'c'], ['b', 'c']])
})

test('disable releases only its own layout; re-enable restores import order, peers keep data and viewport', async () => {
    const a = app([panes('a', 1), true], [panes('b', 2), true], [panes('c', 1), true])
    a.h.run(`__applyLocal('c', 'source', { times: [60, 120], series: { p0: { type: 'line', values: [3, 4] } } }); refreshPluginOutputs(new Set(['c']), true)`)
    a.h.flushFrames()
    a.h.run('chart.timeScale().setVisibleLogicalRange({ from: 0.25, to: 1.25 })')
    const peer = () => a.get(`(s => ({ pane: s.pane, data: s.data }))(renderers.get('c/p0').seriesHandle())`)
    const range = () => a.get('chart.timeScale().getVisibleLogicalRange()')
    const data = [{ time: 60, value: 3 }, { time: 120, value: 4 }]
    assert.deepEqual([a.panes(), peer()], [['a:p0', 'b:p0', 'b:p1', 'c:p0'], { pane: 4, data }])

    await a.toggle('b')
    assert.deepEqual([a.panes(), peer(), range(), a.running()], [['a:p0', 'c:p0'], { pane: 2, data }, { from: 0.25, to: 1.25 }, ['a', 'c']])
    assert.deepEqual([a.box('b'), a.get('localRecords.get("b").params')], [[false, false], { n: 7 }])

    await a.toggle('b')
    assert.deepEqual([a.panes(), peer(), range(), a.running()], [['a:p0', 'b:p0', 'b:p1', 'c:p0'], { pane: 4, data }, { from: 0.25, to: 1.25 }, ['a', 'b', 'c']])
    assert.deepEqual(a.get('__log.saved'), [['b', false], ['b', true]])
})

test('an enable that cannot be saved gives its layout back', async () => {
    const a = app([panes('a', 2), true], [panes('c', 1), false])
    a.h.run('localDb.put = async () => { throw new Error("disk full") }')
    await a.toggle('c')
    assert.match(a.notice().text, /enable not saved .*reverted/)
    assert.deepEqual([a.box('c'), a.panes(), a.running()], [[false, false], ['a:p0', 'a:p1'], ['a']])
})

// Every save waits until the test settles it, in queue order.
function heldSaves(a) {
    a.h.run("globalThis.__saves = []; localDb.put = r => new Promise((resolve, reject) => __saves.push({ id: r.id, enabled: r.enabled, resolve, reject }))")
    return async (id, enabled, ok = true) => {
        for (let i = 0; i < 20 && !a.get("__saves.length"); i++) await new Promise(setImmediate)
        assert.deepEqual(a.get("__saves.map(s => [s.id, s.enabled])"), [[id, enabled]])
        a.h.run(ok ? "__saves.shift().resolve()" : "__saves.shift().reject(new Error(\"disk full\"))")
        await new Promise(setImmediate); a.h.flushFrames()
    }
}

test('an unsaved disable keeps its page space however many toggles follow it', async () => {
    const a = app([panes('b', 1), false], [panes('c', 1), true], [panes('d', 1), true], [panes('triple', 3), true])
    const settle = heldSaves(a)
    const set = (id, on) => { a.h.run("setPluginEnabled(" + JSON.stringify(id) + ", " + on + ")"); a.h.flushFrames() }
    set('c', false)
    for (let i = 0; i < 200; i++) set('d', i % 2 === 1)
    assert.deepEqual(a.get("[toggleReceipts.length, toggleReceipts.some(t => t.id === \"c\")]"), [200, false], 'receipts stay capped')
    set('b', true)
    assert.match(a.notice().text, /B: page would need 6 indicator panes \(limit 5\) — not enabled/)
    assert.deepEqual(a.box('b'), [false, false])

    await settle('c', false, false)
    assert.match(a.notice().text, /C: disable not saved .*reverted/)
    assert.deepEqual([a.box('c'), a.held(), a.drawn(), a.running()], [[true, false], [], ['c', 'd', 'triple'], ['c', 'd', 'triple']])
    for (let i = 0; i < 200; i++) await settle('d', i % 2 === 1)

    // The failed save gave its claim back: a saved disable now frees the space.
    set('c', false)
    await settle('c', false)
    set('b', true)
    await settle('b', true)
    assert.deepEqual([a.held(), a.running()], [[], ['b', 'd', 'triple']])
})

test('superseded and dropped toggles release their page space once, when the last one settles', async () => {
    const a = app([panes('b', 1), false], [panes('c', 2), true], [panes('triple', 3), true])
    const settle = heldSaves(a)
    const set = (id, on) => { a.h.run("setPluginEnabled(" + JSON.stringify(id) + ", " + on + ")"); a.h.flushFrames() }
    set('c', false); set('c', true); set('c', false)
    await settle('c', false, false)   // superseded
    await settle('c', true)
    set('b', true)
    assert.deepEqual(a.box('b'), [false, false], 'the last disable is still unsaved')
    await settle('c', false)
    set('b', true)
    await settle('b', true)
    assert.deepEqual([a.held(), a.running()], [[], ['b', 'triple']])

    set('b', false)
    await settle('b', false)
    set('c', true)
    const removed = a.h.run("uninstallLocalPlugin(\"c\")")   // queued behind the enable
    set('c', false)                                            // and this one behind the removal
    await settle('c', true)
    await removed; await a.h.run("registryQueue"); a.h.flushFrames()
    assert.deepEqual(a.get("[localRecords.has(\"c\"), toggleReceipts.at(-1).state, pendingToggles.size]"), [false, 'dropped', 0])
    set('b', true)
    await settle('b', true)
    assert.deepEqual([a.held(), a.running()], [[], ['b', 'triple']])
})

test('a disabled indicator stays editable without being drawn or computed', async () => {
    const spec = { key: 'n', label: 'N', type: 'int', min: 1, max: 9, default: 7 }
    const a = app([panes('a', 3), true], [{ ...panes('b', 3), params: [spec] }, false])
    const find = (node, match) => match(node) ? node : (node.children ?? []).map(child => find(child, match)).find(Boolean)
    const button = action => find(a.row('b'), n => n.dataset?.action === action)
    assert.equal(button('params').hidden, false)
    button('params').onclick({})
    find(a.row('b'), n => n.dataset?.param === 'n').value = '9'
    button('apply').onclick({})
    await a.h.run('registryQueue'); a.h.flushFrames()
    assert.equal(a.notice().kind, 'ok', a.notice().text)
    assert.deepEqual([a.get('localRecords.get("b").params'), a.get('__log.saved')], [{ n: 9 }, [['b', false]]])
    assert.deepEqual(a.drawn(), ['a'])
    assert.ok(a.get('__log.runs').every(ids => ids.join() === 'a'))
})

test('replacement is budgeted without its previous version; a refusal keeps that version', async () => {
    const a = app([panes('a', 2), true], [panes('b', 3), true])
    await a.import(panes('a', 2, '2.0.0'))   // 2 + 3 = 5; counting both versions would be 7
    assert.equal(a.notice().kind, 'ok', a.notice().text)
    assert.deepEqual([a.get('localRecords.get("a").version'), a.held(), a.running()], ['2.0.0', [], ['a', 'b']])

    await a.import(panes('a', 3, '3.0.0'))   // fits itself, but would push out the running b
    assert.equal(a.notice().text, 'new.wasm: page would need 6 indicator panes (limit 5) — previous version kept')
    assert.deepEqual([a.get('localRecords.get("a").version'), a.get('__log.puts'), a.held(), a.running()], ['2.0.0', ['a'], [], ['a', 'b']])
    assert.deepEqual([a.box('a'), a.drawn(), a.get('localRecords.get("a").params')], [[true, false], ['a', 'b'], { n: 7 }])
})

test('saved over-budget record: listed and removable, never drawn or computed, untouched in storage', async () => {
    const a = app([panes('a', 3), true], [{ ...panes('b', 3), context: { bars: 5000 } }, true])
    assert.deepEqual([a.held(), a.drawn(), a.running(), a.h.run('maxWarmupContext()')], [['b'], ['a'], ['a'], 0])
    assert.match(a.h.run('pluginStateEl.title'), /B not running: page would need 6 indicator panes \(limit 5\)/)
    assert.deepEqual(a.box('b'), [true, false], 'still enabled in storage, so it can be turned off')
    assert.deepEqual(a.get('[localRecords.get("b").enabled, localRecords.get("b").params, __log.puts]'), [true, { n: 7 }, []])

    await a.h.run('uninstallLocalPlugin("b")'); a.h.flushFrames()
    assert.deepEqual([a.get('__log.deletes'), a.held(), a.row('b'), a.running()], [['b'], [], undefined, ['a']])
    assert.equal(a.h.run('pluginStateEl.title'), '')
})

// Enabled together under the former page limit of 96 series.
test('saved set from the higher series limit: one too big alone is held, its peer runs', async () => {
    const spec = { key: 'n', label: 'N', type: 'int', min: 1, max: 9, default: 7 }
    const big = { ...plugin('big', [segments('s', 32), line('x'), line('y')]), params: [spec] }   // 66
    const a = app([big, true], [plugin('peer', [segments('s', 15)]), true])                       // + 30 = 96
    assert.deepEqual([a.held(), a.drawn(), a.running(), a.box('big')], [['big'], ['peer'], ['peer'], [true, false]])
    assert.match(a.h.run('pluginStateEl.title'), /BIG not running: needs 66 chart series \(limit 64\)/)
    assert.deepEqual(a.get('[localRecords.get("big").enabled, localRecords.get("big").params, __log.puts]'), [true, { n: 7 }, []])

    // Its settings stay editable; saving them does not start it.
    const find = (node, match) => match(node) ? node : (node.children ?? []).map(child => find(child, match)).find(Boolean)
    const button = action => find(a.row('big'), n => n.dataset?.action === action)
    button('params').onclick({})
    find(a.row('big'), n => n.dataset?.param === 'n').value = '9'
    button('apply').onclick({})
    await a.h.run('registryQueue'); a.h.flushFrames()
    assert.deepEqual([a.get('localRecords.get("big").params'), a.get('__log.saved'), a.held()], [{ n: 9 }, [['big', true]], ['big']])

    await a.toggle('big')
    assert.deepEqual([a.held(), a.box('big'), a.h.run('pluginStateEl.title')], [[], [false, false], ''])
    await a.toggle('big')
    assert.match(a.notice().text, /needs 66 chart series \(limit 64\)/)
    assert.deepEqual([a.box('big'), a.get('__log.saved')], [[false, false], [['big', true], ['big', false]]])
    await a.h.run('uninstallLocalPlugin("big")'); a.h.flushFrames()
    assert.deepEqual([a.get('__log.deletes'), a.row('big'), a.drawn()], [['big'], undefined, ['peer']])
    assert.ok(a.get('__log.runs').every(ids => ids.join() === 'peer'), 'big never ran and its peer never stopped')
})

test('saved set from the higher series limit: page overflow is held until series are freed', async () => {
    const saved = () => app([plugin('a', [segments('s', 20)]), true], [plugin('b', [segments('s', 20)]), true], [plugin('c', [segments('s', 8)]), true])   // 40 + 40 + 16 = 96
    let a = saved()
    assert.deepEqual([a.held(), a.drawn(), a.running(), a.get('__log.puts')], [['b', 'c'], ['a'], ['a'], []])
    assert.deepEqual(a.get('[...heldBars.values()]'), ['page would need 80 chart series (limit 64)', 'waits behind B, which is over the page limit'])

    // Turning the held one off lets the next one in; it cannot come back until there is room.
    await a.toggle('b')
    assert.deepEqual([a.held(), a.drawn(), a.running()], [[], ['a', 'c'], ['a', 'c']])
    await a.toggle('b')
    assert.match(a.notice().text, /page would need \d+ chart series \(limit 64\)/)
    assert.deepEqual([a.box('b'), a.running(), a.get('__log.saved')], [[false, false], ['a', 'c'], [['b', false]]])

    // Turning the running one off starts both, with their saved settings.
    a = saved()
    await a.toggle('a')
    assert.deepEqual([a.held(), a.drawn(), a.running(), a.get('__log.saved')], [[], ['b', 'c'], ['b', 'c'], [['a', false]]])
    assert.deepEqual(a.get('["b", "c"].map(id => localRecords.get(id).params)'), [{ n: 7 }, { n: 7 }])
})

test('a held indicator can be turned off; its peer keeps running and it cannot come back over the limit', async () => {
    const a = app([panes('a', 3), true], [panes('b', 3), true])
    await a.toggle('b')
    assert.deepEqual([a.held(), a.box('b'), a.get('__log.saved'), a.get('localRecords.get("b").params')], [[], [false, false], [['b', false]], { n: 7 }])
    assert.equal(a.h.run('pluginStateEl.title'), '')
    await a.toggle('b')
    assert.match(a.notice().text, /page would need 6 indicator panes \(limit 5\)/)
    assert.deepEqual([a.held(), a.box('b'), a.drawn(), a.get('__log.puts')], [[], [false, false], ['a'], ['b']])
    assert.ok(a.get('__log.runs').every(ids => ids.join() === 'a'))
})

test('turning a running indicator off starts the held ones, which are then protected like any peer', async () => {
    const a = app([panes('a', 3), true], [panes('b', 3), true], [panes('c', 1), true])
    assert.deepEqual([a.held(), a.running()], [['b', 'c'], ['a']])
    await a.toggle('a')
    assert.deepEqual([a.held(), a.drawn(), a.running(), a.get('__log.saved')], [[], ['b', 'c'], ['b', 'c'], [['a', false]]])
    await a.toggle('a')
    assert.equal(a.notice().kind, 'error')
    assert.deepEqual([a.held(), a.drawn(), a.running(), a.get('__log.saved')], [[], ['b', 'c'], ['b', 'c'], [['a', false]]])
})

test('held indicators start with their saved settings once space is freed', async () => {
    const a = app([panes('a', 3), true], [panes('b', 3), true], [panes('c', 1), false])
    assert.deepEqual([a.held(), a.running()], [['b'], ['a']])
    await a.h.run('uninstallLocalPlugin("a")'); a.h.flushFrames()
    assert.deepEqual([a.held(), a.drawn(), a.running()], [[], ['b'], ['b']])
    assert.deepEqual(a.get('localRecords.get("b").params'), { n: 7 })
    assert.deepEqual(['b', 'c'].map(id => a.box(id)), [[true, false], [false, false]])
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
