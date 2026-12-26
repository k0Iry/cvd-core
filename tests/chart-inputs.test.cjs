// Time / price / color / anchor_point parameter controls: the real menu form
// and app controller on the harness DOM. Chart clicks are an onPick stub here.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { harness, bar, entry, out } = require('./app-harness.cjs')

const plain = value => JSON.parse(JSON.stringify(value))
const all = (node, match, found = []) => {
    if (!node || typeof node !== 'object') return found
    if (match(node)) found.push(node)
    for (const child of node.children ?? []) all(child, match, found)
    return found
}
const deepText = el => typeof el === 'string' ? el : (el.textContent || '') + (el.children ?? []).map(deepText).join(' ')
const click = el => el.onclick({ target: el, preventDefault() {} })
const type = (el, value) => { el.value = value; el.oninput?.() }
const field = (root, key, part) => {
    const found = all(root, n => n.tagName === 'input' && n.dataset.param === key && n.dataset.part === part)
    assert.equal(found.length, 1, `one input for ${key} ${part ?? ''}`)
    return found[0]
}
const button = (root, action, key) => all(root, n => n.tagName === 'button' && n.dataset.action === action && (key === undefined || n.dataset.param === key))[0]

const PARAMS = [
    { key: 'length', label: 'Length', type: 'int', min: 1, max: 99, default: 14, value: 14 },
    { key: 'start', label: 'Start', type: 'time', default: 0, value: 0 },
    { key: 'level', label: 'Level', type: 'price', default: 1, value: 100.5 },
    { key: 'tint', label: 'Tint', type: 'color', default: '#56ccf2', value: '#56ccf2' },
    { key: 'anchor', label: 'Anchor', type: 'anchor_point', default: { time: 0, price: 1 }, value: { time: 0, price: 1.5 } },
]
const COMMITTED = { length: 14, start: 0, level: 100.5, tint: '#56ccf2', anchor: { time: 0, price: 1.5 } }

// One open parameter form with recording callbacks.
function form() {
    const h = harness({}, { descriptors: null })
    const popup = h.document.createElement('div'), container = h.document.createElement('div')
    const f = { popup, applied: [], picks: [], reject: '', params: plain(PARAMS) }
    f.menu = h.run('createIndicatorMenu')({
        container, popup, onToggle() {}, onUninstall() {}, parseParam: h.run('parseParamInput'), formatPrice: h.run('formatParamPrice'),
        onParams(id, values) { if (f.reject) throw new Error(f.reject); f.applied.push(plain({ id, values })) },
        onPick(id, spec, done) { f.picks.push({ id, key: spec.key, open: f.menu.isOpen(), done }) },
    })
    f.render = () => f.menu.render([{ id: 'p2', name: 'P2', meta: '', title: 'P2', checked: true, disabled: false, params: f.params }], 1)
    f.input = (key, part) => field(popup, key, part)
    f.pick = key => { click(button(popup, 'pick', key)); return f.picks.at(-1) }
    f.apply = () => click(button(popup, 'apply'))
    f.render()
    f.menu.trigger.onclick()
    click(button(popup, 'params'))
    return f
}

test('parseParamInput: zero is a value, blank is null, colors stay text', () => {
    const parse = harness({}, { descriptors: null }).run('parseParamInput')
    for (const kind of ['time', 'price']) {
        assert.equal(parse({ type: kind }, '0'), 0)
        for (const blank of ['', '   ', 'abc']) assert.equal(parse({ type: kind }, blank), null, `${kind} ${JSON.stringify(blank)}`)
    }
    assert.equal(parse({ type: 'time' }, '253402300799'), 253402300799)
    assert.equal(parse({ type: 'price' }, '0.00001234'), 0.00001234)
    assert.equal(parse({ type: 'color' }, '#56ccf2'), '#56ccf2')
    assert.equal(parse({ type: 'color' }, '#000000'), '#000000')
})

test('form: input types, committed values, and Pick only where the chart can answer', () => {
    const f = form()
    assert.deepEqual([f.input('start'), f.input('level'), f.input('tint'), f.input('anchor', 'time'), f.input('anchor', 'price')].map(i => [i.type, i.value]),
        [['number', '0'], ['number', '100.5'], ['color', '#56ccf2'], ['number', '0'], ['number', '1.5']])
    assert.deepEqual(all(f.popup, n => n.dataset?.action === 'pick').map(b => b.dataset.param), ['start', 'level', 'anchor'])
    f.apply()
    assert.deepEqual(f.applied, [{ id: 'p2', values: COMMITTED }])
})

test('time 0 previews and applies as 1970; blank applies as null and a rejection keeps the draft', () => {
    const f = form()
    assert.match(deepText(f.popup), /1970-01-01/)
    type(f.input('start'), ''); type(f.input('anchor', 'time'), '')
    assert.doesNotMatch(deepText(f.popup), /1970-01-01/)
    f.apply()
    assert.deepEqual(f.applied[0].values, { ...COMMITTED, start: null, anchor: { time: null, price: 1.5 } })

    f.reject = 'start: expected a time'
    f.apply()
    assert.equal(f.applied.length, 1)
    assert.match(deepText(f.popup), /start: expected a time/)
    assert.deepEqual([f.menu.isOpen(), f.input('start').value, f.input('anchor', 'price').value], [true, '', '1.5'])
})

test('anchor pick: closes the menu, fills both parts, keeps unsaved siblings, commits only on Apply', () => {
    const f = form()
    type(f.input('length'), '21'); type(f.input('level'), '99.75'); type(f.input('tint'), '#00ff88')
    const picked = f.pick('anchor')
    assert.deepEqual([picked.id, picked.key, picked.open, f.popup.hidden], ['p2', 'anchor', false, true], 'closed before onPick runs')
    f.render()   // a live status update while the pick is active
    picked.done({ time: 1700000100, price: 101.123456789 })

    assert.deepEqual([f.menu.isOpen(), f.popup.hidden], [true, false], 'same form reopened')
    assert.deepEqual([f.input('anchor', 'time').value, f.input('anchor', 'price').value], ['1700000100', '101.12'], 'shown short; Apply below still gets the exact price')
    assert.match(deepText(f.popup), /2023-11-14/)
    assert.deepEqual([f.input('length').value, f.input('level').value, f.input('tint').value, f.input('start').value], ['21', '99.75', '#00ff88', '0'])
    assert.deepEqual(f.applied, [], 'a pick commits nothing')
    assert.deepEqual(f.params, PARAMS)

    f.apply()
    assert.deepEqual(f.applied, [{ id: 'p2', values: { length: 21, start: 0, level: 99.75, tint: '#00ff88', anchor: { time: 1700000100, price: 101.123456789 } } }])
})

test('plain time and price picks each take only their own part of the point', () => {
    const f = form()
    f.pick('start').done({ time: 1700000100, price: 7.25 })
    assert.deepEqual([f.input('start').value, f.input('level').value], ['1700000100', '100.5'])
    f.pick('level').done({ time: 1700009999, price: 7.25 })
    assert.deepEqual([f.input('start').value, f.input('level').value], ['1700000100', '7.25'])
    assert.deepEqual(f.applied, [])
    f.apply()
    assert.deepEqual(f.applied[0].values, { ...COMMITTED, start: 1700000100, level: 7.25 })
})

test('cancelled pick: menu stays closed, nothing is committed, the draft survives', () => {
    const f = form()
    type(f.input('length'), '21')
    f.pick('anchor').done(null)
    assert.deepEqual([f.menu.isOpen(), f.popup.hidden, f.applied], [false, true, []])
    assert.deepEqual(f.params, PARAMS)
    f.menu.trigger.onclick()
    assert.deepEqual([f.input('length').value, f.input('anchor', 'time').value, f.input('anchor', 'price').value], ['21', '0', '1.5'])
})

test('formatParamPrice: axis decimals for noise, small prices keep digits, typed numbers stay whole', () => {
    const format = harness({}, { descriptors: null }).run('formatParamPrice')
    for (const [price, text] of [[64123.45678901234, '64123.46'], [101.123456789, '101.12'], [7.123456789012, '7.1235'], [0.000012345678901234, '0.000012346'],
        [100.5, '100.5'], [64000.125, '64000.125'], [0.00001234, '0.00001234'], [30000, '30000'], [0, '0']]) assert.equal(format(price), text)
})

test('shortened price: exact through live renders and later picks; a manual edit replaces it, even with the same text', () => {
    const exact = 101.12345678901234, f = form()
    f.pick('level').done({ time: 1700000100, price: exact })
    f.render()
    f.pick('start').done({ time: 1700000100, price: 5 })
    assert.equal(f.input('level').value, '101.12')
    f.apply(); f.apply()
    assert.deepEqual(f.applied.map(a => a.values.level), [exact, exact])

    type(f.input('level'), '101.12'); f.apply()
    type(f.input('level'), '101.123456789012'); f.render(); f.apply()
    assert.equal(f.input('level').value, '101.123456789012', 'typed digits are not reformatted')
    assert.deepEqual(f.applied.slice(2).map(a => a.values.level), [101.12, 101.123456789012])
    type(f.input('level'), ''); f.apply()
    assert.equal(f.applied.at(-1).values.level, null, 'a cleared field does not fall back to the old price')
})

// The app itself with one enabled, stored indicator; storage and the Rust
// approver are recording stubs.
function app(descriptor, params = {}) {
    const h = harness({}, { descriptors: null })
    h.run(`
        globalThis.__puts = []
        localRecords.set('p2', { id: 'p2', name: 'P2', enabled: true, params: ${JSON.stringify(params)}, descriptor: ${JSON.stringify(descriptor)} })
        localDb = { put: async r => { __puts.push(JSON.parse(JSON.stringify(r))) } }
        localCoord = { approve: (descriptor, params) => ({ descriptor, params: { ...params } }) }
        modeConnectionsReady = true; page.bars = ${JSON.stringify([bar(60), bar(120)])}
        registryFromRecords()`)
    h.flushFrames()
    return h
}

test('color Apply stores the parameter and recolors the bound output; the descriptor is untouched', async () => {
    const descriptor = entry({ id: 'p2', version: '1.0.0', name: 'P2',
        params: [{ key: 'tint', label: 'Tint', type: 'color', default: '#56ccf2' }],
        outputs: [out('edge', 'Edge', 'price', null, ['#eb5757'], 'styled_line', { style: 'dashed', color_param: 'tint' })] })
    const h = app(descriptor, { tint: '#56ccf2' })
    const popup = h.run('pluginMenuEl')
    const state = () => [h.run('localRecords.get("p2").params.tint'), h.run('renderers.get("p2/edge").seriesHandle().options.color')]
    assert.deepEqual(state(), ['#56ccf2', '#56ccf2'], 'the parameter overrides the declared output color')

    h.run('indicatorMenu.trigger').onclick()
    click(button(popup, 'params'))
    type(field(popup, 'tint'), '#00ff88')
    assert.deepEqual(state(), ['#56ccf2', '#56ccf2'], 'an edit is only a draft')

    click(button(popup, 'apply'))
    await h.run('registryQueue'); h.flushFrames()
    assert.deepEqual(state(), ['#00ff88', '#00ff88'])
    assert.deepEqual(plain(h.run('__puts')).map(r => [r.params, r.descriptor]), [[{ tint: '#00ff88' }, descriptor]])
    assert.deepEqual(plain(h.run('localRecords.get("p2").descriptor')), descriptor)
})

test('stored values: candle interval follows zone, timeframe and loaded bars; untouched Apply keeps the exact price', async () => {
    const end = 1700000999, exact = 101.12345678901234   // 22:29:59 UTC, the last second of a 30m candle
    const h = app(entry({ id: 'p2', version: '1.0.0', name: 'P2', outputs: [out('edge', 'Edge', 'price', null, ['#eb5757'], 'line')],
        params: [{ key: 'start', label: 'Start', type: 'time', default: 0 }, { key: 'level', label: 'Level', type: 'price', default: 1 }] }), { start: end, level: exact })
    const popup = h.run('pluginMenuEl'), utc = '2023-11-14 22:29:59 UTC'
    const note = () => all(popup, n => n.className === 'plugin-param-note')[0].textContent
    const bars = (...times) => { h.run(`page.bars = ${JSON.stringify(times.map(t => bar(t)))}; indicatorMenu.refreshNotes()`); return note() }
    h.run(`setDisplayTz('utc')`)
    h.run('indicatorMenu.trigger').onclick()
    click(button(popup, 'params'))
    assert.equal(note(), utc, 'no such candle loaded')
    assert.equal(bars(end), `Candle 2023-11-14 22:00:00–22:29:59 UTC · ${utc}`)
    h.run(`displayZone = 'Asia/Tokyo'; indicatorMenu.refreshNotes()`)
    assert.equal(note(), `Candle 2023-11-15 07:00:00–07:29:59 GMT+9 · ${utc}`)
    h.run(`displayZone = 'UTC'; tfSel.value = '5m'; indicatorMenu.refreshNotes()`)
    assert.equal(note(), `Candle 2023-11-14 22:25:00–22:29:59 UTC · ${utc}`)
    h.run(`tfSel.value = '30m'`)

    const start = field(popup, 'start')
    type(start, String(end - 1)); assert.equal(note(), '2023-11-14 22:29:58 UTC', 'inside a candle is not that candle')
    bars(end - 1); assert.equal(note(), '2023-11-14 22:29:58 UTC', 'not a canonical end second')
    type(start, String(end)); bars(end)

    assert.equal(field(popup, 'level').value, '101.12')
    click(button(popup, 'apply'))
    await h.run('registryQueue'); h.flushFrames()
    click(button(popup, 'params')); click(button(popup, 'params'))   // rebuilt from the record
    assert.equal(field(popup, 'level').value, '101.12')
    click(button(popup, 'apply'))
    await h.run('registryQueue')
    assert.deepEqual(plain(h.run('localRecords.get("p2").params')), { start: end, level: exact })
    for (const put of plain(h.run('__puts'))) assert.deepEqual(put.params, { start: end, level: exact })
})

test('price readout: shown in the Price pane summary with its declared decimals, never as a series', () => {
    const h = app(entry({ id: 'p2', version: '1.0.0', name: 'P2', outputs: [out('level', 'Level', 'price', null, [], 'readout', { precision: 3 })] }))
    h.run(`__applyLocal('p2', 'source', { times: [60, 120], series: { level: { type: 'line', values: [99, 101.25] } } }); updateFlowReadout()`)
    const badges = all(h.run('paneLabels'), n => n.dataset?.paneSummary === 'price')
    assert.equal(badges.length, 1)
    assert.equal(badges[0].className, 'pane-summary')
    assert.match(badges[0].textContent, /101\.250(?!\d)/)
    assert.equal(h.run('renderers.has("p2/level")'), false)
})
