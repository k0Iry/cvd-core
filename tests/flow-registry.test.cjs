// Regression: re-applying descriptors with an unchanged signature swaps the
// registry but keeps the existing renderers. Grouped (exclusive) outputs must
// still resolve as active, otherwise e.g. Flow goes invisible after an
// unrelated import (Order Book) re-applies the same plugin descriptors.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { harness, seed, TEST_DESCRIPTORS } = require('./app-harness.cjs')

const D = JSON.stringify(TEST_DESCRIPTORS)
const active = h => JSON.parse(h.run(`JSON.stringify([...renderers.values()].filter(r => r.output.groupKey && outputActive(r.output)).map(r => r.output.key))`))
const groupKey = h => h.run(`registry.plugins.find(p => p.id === 'flow').outputs.find(o => o.groupKey).groupKey`)
const setMode = (h, key) => h.run(`pluginPrefs.modes[${JSON.stringify(groupKey(h))}] = ${JSON.stringify(key)}`)
const reapply = (h, d = D) => h.run(`applyPluginDescriptors(${d})`)

function check(h, label) {
    for (const mode of ['delta', 'buy_sell']) {
        setMode(h, 'flow/' + mode)
        assert.deepEqual(active(h), ['flow/' + mode], `${label}: mode ${mode}`)
    }
}

test('same-signature re-apply keeps grouped Flow output active in every mode', () => {
    const h = harness(); seed(h)
    check(h, 'initial')
    assert.equal(reapply(h), false, 'signature unchanged: renderers kept')
    check(h, 'after same-signature re-apply')
    reapply(h); reapply(h)
    check(h, 'after repeated re-apply')
})

test('disable/re-enable and same-signature re-apply keep exactly one Flow output active', () => {
    const h = harness(); seed(h)
    h.run(`localRecords.get('flow').enabled = false`)
    reapply(h)
    assert.deepEqual(active(h), [], 'disabled: nothing active')
    h.run(`localRecords.get('flow').enabled = true`)
    reapply(h)
    check(h, 're-enabled')
})

test('removing and re-importing another descriptor keeps Flow output active', () => {
    const h = harness(); seed(h)
    const without = JSON.stringify(TEST_DESCRIPTORS.filter(d => d.id !== 'cvd'))
    assert.equal(reapply(h, without), true)
    check(h, 'other removed')
    assert.equal(reapply(h), true)
    check(h, 'other re-imported')
    assert.equal(reapply(h), false)
    check(h, 'then same signature')
})
