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
        runtime: x => x === ${JSON.stringify(id)} ? { state: "paused", code: "value_budget", budget: { need: 2402000, limit: 2000000, scope: "indicator", bars: 1201 } }
            : { state: "paused", code: "value_budget", budget: { need: 31000000, limit: 3000000, scope: "page", bars: 1201 } } }`)
    const notes = h.run('pluginStateSummary()')
    assert.ok(notes.includes(`${label} not running: needs 2.4M values for 1201 cached bars (limit 2.0M per indicator). It resumes by itself when fewer bars are cached or other indicators are disabled`), JSON.stringify(notes))
    assert.ok(notes.some(n => n.includes('needs 31M values for 1201 cached bars (limit 3.0M per page)')), JSON.stringify(notes))
    h.run('onLocalStatus("x", { state: "paused", code: "value_budget" })')
    assert.match(h.run('pluginStateEl.textContent'), /indicator issue/)
    assert.match(h.run('pluginStateEl.title'), /not running: needs 2\.4M values/)
})
