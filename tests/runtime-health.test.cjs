// Indicator runtime health in the real application module (tests/app-harness.cjs).
// A coordinator failure is an indicator problem, never a market-data problem:
// values are withdrawn, the badge says what happened, a stopped runtime offers
// a retry, and the price path keeps accepting realtime bars throughout.
const test = require('node:test')
const assert = require('node:assert/strict')
const { harness, bar, seed } = require('./app-harness.cjs')

// The driver as the app sees it while the coordinator is down: every method
// answers (static/wasm-host/host-bridge.js), none throws.
const DOWN_DRIVER = `localCompute = { recover: () => { globalThis.__recovered = (globalThis.__recovered ?? 0) + 1 },
    setDemand: () => { globalThis.__demands = (globalThis.__demands ?? 0) + 1 }, setPlugins() {}, clearFault() {},
    invalidate: () => null, dropValues: () => null, fault: () => null, diag: () => null, runtime: () => undefined,
    running: () => [], idle: () => true, suspend() {}, resume() {}, health: () => localRuntime }`
const badge = h => { const e = h.run('pluginStateEl'); return { text: e.textContent, title: e.title, state: e.dataset.state, action: e.dataset.action, role: e.attributes.role, tab: e.tabIndex } }

test('a runtime failure withdraws indicator values and is reported as an indicator state', () => {
    const h = harness(); seed(h)
    h.run(DOWN_DRIVER)
    assert.ok(h.run('localValues.size') > 0, 'fixture has indicator values')
    assert.equal(badge(h).text, '')
    // The driver's order: clear every value, then report the health change.
    h.run('onLocalView(null, { clear: true }); onLocalRuntime({ state: "recovering", failures: 1, reason: "RuntimeError" })')
    assert.equal(h.run('localValues.size'), 0, 'nothing computed before the failure stays current')
    const b = badge(h)
    assert.equal(b.text, 'Indicators restarting…')
    assert.match(b.title, /price data is not affected/)
    assert.deepEqual([b.state, b.action, b.role, b.tab], ['attention', '', 'status', -1])
    assert.notEqual(h.run('statusEl.textContent'), 'reconnecting', 'not a connection state')
})

test('realtime bars keep updating the price series while the runtime is down', () => {
    const h = harness(); seed(h)
    h.run(DOWN_DRIVER)
    h.run('onLocalView(null, { clear: true }); onLocalRuntime({ state: "stopped", failures: 2, reason: "RuntimeError" })')
    const price = h.series.find(s => s.type === 'Candlestick')
    const before = price.data.length
    assert.doesNotThrow(() => {
        h.run(`applyRealtimePayload({ series: 'spot-v1', epoch: 1, rev: 0, bar: ${JSON.stringify(bar(180, 105))} })`)
        h.run(`applyRealtimePayload({ series: 'spot-v1', epoch: 1, rev: 1, bar: ${JSON.stringify(bar(180, 106))} })`)
        h.flushFrames()
    })
    assert.equal(price.data.length, before + 1, 'the new candle is drawn')
    assert.equal(price.data.at(-1).close, 106, 'and updated in place')
    assert.equal(h.run('page.bars.at(-1).time'), 180)
})

test('a stopped runtime turns the badge into its retry control; recovery restores it and republishes demand', () => {
    const h = harness(); seed(h)
    h.run(DOWN_DRIVER)
    h.run('onLocalRuntime({ state: "stopped", failures: 2, reason: "RuntimeError" })')
    let b = badge(h)
    assert.equal(b.text, 'Indicators stopped · Retry')
    assert.match(b.title, /click here to retry/)
    assert.deepEqual([b.action, b.role, b.tab], ['recover', 'button', 0])
    assert.equal(h.run('document.body?.dataset?.localRuntime ?? "stopped"'), 'stopped')
    // Keys other than Enter/Space do nothing; click and Enter ask once each.
    h.run('recoverLocalRuntime({ type: "keydown", key: "a", preventDefault() {} })')
    assert.equal(h.run('globalThis.__recovered ?? 0'), 0)
    h.run('recoverLocalRuntime({ type: "click", preventDefault() {} }); recoverLocalRuntime({ type: "keydown", key: "Enter", preventDefault() {} })')
    assert.equal(h.run('globalThis.__recovered'), 2)
    // Back: the driver replayed the plugins; the app publishes the current bars in full.
    const demands = h.run('globalThis.__demands ?? 0')
    h.run('onLocalRuntime({ state: "ok", failures: 0, reason: null }); onLocalRecovered()')
    b = badge(h)
    assert.deepEqual([b.text, b.action, b.role, b.tab], ['', '', 'status', -1])
    assert.equal(h.run('globalThis.__demands'), demands + 1)
    // Not stopped: the badge is not a button.
    h.run('recoverLocalRuntime({ type: "click", preventDefault() {} })')
    assert.equal(h.run('globalThis.__recovered'), 2)
})

test('an indicator paused by the value budget says why, on its row and in the badge', () => {
    const h = harness(); seed(h)
    const id = h.run('registry.plugins[0].id'), label = h.run('registry.plugins[0].label')
    h.run(`localCompute = { fault: () => null, diag: () => null, running: () => [], idle: () => true, health: () => localRuntime, setDemand() {}, setPlugins() {}, invalidate: () => null,
        runtime: x => x === ${JSON.stringify(id)} ? { state: "paused", code: "value_budget", budget: { own: 2402000, need: 2402000, limit: 1500000, resume: 1312500, scope: "indicator", bars: 1201 } }
            : { state: "paused", code: "value_budget", budget: { own: 717568, need: 2791788, limit: 2500000, resume: 2187500, scope: "page", bars: 11212 } } }`)
    const notes = h.run('pluginStateSummary()')
    // Its own cost against its own limit, with the threshold at which it comes back.
    // The notes are read as a tooltip: exact numbers ("2.2M" does not say
    // whether 2,187,500 has been reached).
    assert.ok(notes.includes(`${label} not running: needs 2,402,000 values for 1,201 cached bars (limit 1,500,000 per indicator, resumes at 1,312,500 or fewer). It resumes by itself when fewer bars are cached or other indicators are disabled`), JSON.stringify(notes))
    // Page limit: the indicator's own cost is told apart from the page total it would make.
    assert.ok(notes.some(n => n.includes('not running: its 717,568 values would bring the page to 2,791,788 for 11,212 cached bars (limit 2,500,000 per page, resumes at 2,187,500 or fewer)')), JSON.stringify(notes))
    h.run('onLocalStatus("x", { state: "paused", code: "value_budget" })')
    assert.match(h.run('pluginStateEl.textContent'), /indicator issue/)
    assert.match(h.run('pluginStateEl.title'), /not running: needs 2,402,000 values/)
    // The row of the menu stays short, and carries the exact numbers in its tooltip.
    h.run('indicatorMenu = { render: items => { globalThis.__rows = items } }; renderIndicatorMenu()')
    const row = JSON.parse(h.run(`JSON.stringify(globalThis.__rows.find(r => r.id === ${JSON.stringify(id)}))`))
    assert.match(row.meta, / · not running: needs 2\.4M values for 1201 cached bars \(limit 1\.5M per indicator, resumes at 1\.3M or fewer\)$/)
    assert.match(row.title, / · not running: needs 2,402,000 values for 1,201 cached bars \(limit 1,500,000 per indicator, resumes at 1,312,500 or fewer\)$/)
    const paged = JSON.parse(h.run(`JSON.stringify(globalThis.__rows.find(r => r.id !== ${JSON.stringify(id)} && / not running/.test(r.meta)))`))
    assert.match(paged.meta, /resumes at 2\.2M or fewer\)$/)
    assert.match(paged.title, /limit 2,500,000 per page, resumes at 2,187,500 or fewer\)$/)
})

test('recovery hands the order-book panel the records as they are now, with requirements resolved again', () => {
    const h = harness(); seed(h)
    h.run(DOWN_DRIVER)
    h.run(`globalThis.__up = false; globalThis.__restarts = []
        localCoord = { approve: () => { if (!globalThis.__up) throw Object.assign(new Error("down"), { code: "coordinator_down" }); return { book_requires: ["depth_meta"] } } }
        bookPanel = { setSource() {}, setPlugins() {}, state: () => ({ status: { state: "off" }, plugins: [] }), metaAvailability: () => ({}), restart: specs => globalThis.__restarts.push(specs),
            setRuntime: health => (globalThis.__told ??= []).push(health.state + ":" + health.reason) }
        localRecords.set("ob", { id: "ob", enabled: false, descriptor: { name: "OB", inputs: ["order_book"], context: { book: [] } }, params: {}, sha256: "ab".repeat(32), bytes: null })`)
    h.run('onLocalView(null, { clear: true }); onLocalRuntime({ state: "stopped", failures: 2, reason: "RuntimeError" })')
    // Enabled while the runtime is down: approval cannot answer, so the requirements read as none.
    h.run('localRecords.get("ob").enabled = true')
    assert.deepEqual(JSON.parse(JSON.stringify(h.run('bookSpecs()'))).map(s => [s.id, s.requires]), [['ob', []]])
    // Retry succeeded: the panel is restarted from the records as they are now.
    h.run('globalThis.__up = true; onLocalRuntime({ state: "ok", failures: 2, reason: null }); onLocalRecovered()')
    const restarts = JSON.parse(JSON.stringify(h.run('globalThis.__restarts')))
    assert.equal(restarts.length, 1)
    assert.deepEqual(restarts[0].map(s => [s.id, s.requires]), [['ob', ['depth_meta']]], 'enabled during the outage, and its requirements asked again')
    // The panel was told each change of the runtime's health, with the reason.
    assert.deepEqual(JSON.parse(JSON.stringify(h.run('globalThis.__told'))), ['stopped:RuntimeError', 'ok:null'])
})
