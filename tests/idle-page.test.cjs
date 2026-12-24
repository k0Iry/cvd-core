const test = require('node:test')
const assert = require('node:assert/strict')
const { harness, bar } = require('./app-harness.cjs')

// Initial viewport paging: an idle chart (no pan/zoom) must not fetch an
// extra older /history page just because the fitted initial page puts the
// left edge inside EDGE_TRIGGER and LWC replays a range notification
// (repaint, autosize, price-scale width settle). Real pan/zoom, short pages
// that leave the viewport unfilled and plugin warm-up still page.
const tick = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)) }
function setup() {
    const h = harness()
    h.run(`
        globalThis.__now = 1000000; Date.now = () => __now
        globalThis.__req = []
        globalThis.__hist = () => __req.filter(r => r.url.includes('/history'))
        fetch = (url, options) => new Promise((resolve, reject) => __req.push({ url: String(url), options, resolve, reject }))
        globalThis.__vp = { width: 900, barSpacing: 6 }
        { const ts = chart.timeScale(); ts.width = () => __vp.width; ts.options = () => ({ barSpacing: __vp.barSpacing }) }
    `)
    const respond = (bars, extra = {}) => h.run(`__hist().at(-1).resolve({ ok: true, status: 200, json: async () => (${JSON.stringify({ series: 'spot-v1', epoch: 1, bars, realtime_enabled: true, has_more_before: true, has_more_after: false, ...extra })}) })`)
    const requests = () => h.run('__hist().length')
    const older = () => h.run(`__hist().filter(r => new URL(r.url).searchParams.has('before')).length`)
    const range = r => h.emit('chart', 'range', r)
    const viewport = (width, barSpacing = 6) => h.run(`__vp = { width: ${width}, barSpacing: ${barSpacing} }`)
    return { ...h, respond, requests, older, range, viewport }
}
const bars = n => Array.from({ length: n }, (_, i) => bar(60 * (i + 1)))
async function opened(n = 100, extra) {
    const h = setup()
    const done = h.run('loadInitial()')
    h.respond(bars(n), extra)
    await done; await tick()
    h.flushFrames()
    h.run('__now += 60000')   // past FETCH_COOLDOWN: only the trigger decides
    return h
}

test('idle open: replayed initial range notification does not fetch an older page', async () => {
    const h = await opened()
    assert.equal(h.requests(), 1)
    h.range({ from: 0, to: 20 })            // same fitted viewport, no user motion
    h.range({ from: 0.25, to: 20 })         // autosize/scale-width settle shifts right
    await tick()
    assert.equal(h.older(), 0, 'no extra /history page without pan or zoom')
})

test('real pan left at the edge still loads an older page', async () => {
    const h = await opened()
    h.range({ from: 0, to: 20 })
    h.range({ from: -3, to: 17 })
    await tick()
    assert.equal(h.older(), 1)
})

test('real zoom out at the edge still loads an older page', async () => {
    const h = await opened()
    h.range({ from: -6, to: 20 })
    await tick()
    assert.equal(h.older(), 1)
})

test('pan inside EDGE_TRIGGER from further right still loads', async () => {
    const h = await opened()
    h.run('chart.timeScale().setVisibleLogicalRange({ from: 60, to: 80 })')
    h.range({ from: 60, to: 80 })
    h.range({ from: 25, to: 45 })
    await tick()
    assert.equal(h.older(), 1)
})

test('short page that leaves the viewport unfilled still pages older', async () => {
    const h = await opened(5)
    h.range({ from: -10, to: 20 })
    await tick()
    assert.equal(h.older(), 1)
})

test('exhausted start never pages and plugin warm-up path is untouched', async () => {
    const h = await opened(100, { has_more_before: false })
    h.range({ from: -3, to: 17 })
    await tick()
    assert.equal(h.older(), 0)
    const g = await opened()
    g.run('warmupPrepending = true; loadMoreBefore()')
    await tick()
    assert.equal(g.older(), 1, 'warm-up prepend still uses the shared history path')
})

test('fitted viewport + passive width expansion near the left edge: no older page', async () => {
    const h = await opened()
    h.range({ from: 2, to: 20 })
    h.viewport(1000)                        // container grew, barSpacing unchanged
    h.range({ from: 0.5, to: 20 })          // right edge fixed, left edge reflows
    h.viewport(1040)                        // price-scale width settle
    h.range({ from: 0.1, to: 20 })
    await tick()
    assert.equal(h.older(), 0)
})

test('repeated identical negative ranges do not page redundantly', async () => {
    const h = await opened(5)
    h.range({ from: -10, to: 20 })
    await tick()
    assert.equal(h.older(), 1, 'unfilled short page pages once')
    h.run(`__hist().at(-1).reject(new Error('offline'))`)
    await tick(); h.flushFrames()
    h.run('__now += 60000')
    h.range({ from: -10, to: 20 })
    h.range({ from: -10, to: 20 })
    await tick()
    assert.equal(h.older(), 1, 'identical replays of the same unfilled state never re-request')
})

test('genuine leftward pan and zoom out still page with viewport metrics available', async () => {
    const h = await opened()
    h.range({ from: 3, to: 23 })
    h.range({ from: 1, to: 21 })            // pan: both edges move left
    await tick()
    assert.equal(h.older(), 1)
    const g = await opened()
    g.range({ from: 3, to: 23 })
    g.viewport(900, 5)                      // zoom out: barSpacing shrinks at fixed width
    g.range({ from: 0, to: 23 })
    await tick()
    assert.equal(g.older(), 1)
})

test('hidden-to-visible layout settling does not page older', async () => {
    const h = await opened()
    h.viewport(0)
    h.range({ from: 15, to: 20 })           // hidden: zero-width layout
    h.viewport(900)
    h.range({ from: 1, to: 20 })            // shown: width settles, barSpacing unchanged
    h.viewport(860)
    h.range({ from: 1.5, to: 20 })
    await tick()
    assert.equal(h.older(), 0)
})

test('full initial page: passive width expansion from +0.1 to negative does not page older', async () => {
    const h = await opened()
    h.range({ from: 2, to: 20 })
    h.viewport(1000)
    h.range({ from: 0.1, to: 20 })          // reflow, barSpacing unchanged
    h.viewport(1100)
    h.range({ from: -0.4, to: 20 })         // reflow crosses into negative on a full page
    await tick()
    assert.equal(h.older(), 0, 'negative fallback is only for a genuinely unfilled viewport')
})

test('reload resets unfilled paging state across symbols with the same oldestTime', async () => {
    const h = await opened(5)
    h.range({ from: -10, to: 20 })
    await tick()
    assert.equal(h.older(), 1)
    h.run(`__hist().at(-1).reject(new Error('offline'))`)
    await tick(); h.flushFrames()
    const done = h.run('reload()')
    h.respond(bars(5))                       // new symbol, identical oldestTime
    await done; await tick(); h.flushFrames()
    h.run('__now += 60000')
    assert.equal(h.run('unfilledPagedFor'), null, 'unfilled paging marker does not bleed into the new symbol')
    assert.equal(h.run('observedRange === null || observedRange.from !== -10'), true, 'no observed range bleeds from the old symbol')
    h.range({ from: -10, to: 20 })
    await tick()
    assert.equal(h.older(), 2, 'the new dataset pages its own unfilled viewport')
})

test('pan during fetch cooldown is kept and pages once after cooldown', async () => {
    const h = await opened(200)
    const fire = () => { for (const [id, cb] of [...h.timers]) if (h.kinds.get(id) === 'timeout') { h.timers.delete(id); cb() } }
    h.range({ from: 35, to: 135 })
    h.run('lastBeforeFetchAt = __now')          // a fetch just ended: cooldown
    h.range({ from: 0, to: 100 })               // real pan into the edge
    await tick()
    assert.equal(h.older(), 0, 'cooldown still throttles')
    h.run('__now += 1000'); fire(); await tick()
    h.range({ from: 0, to: 100 })               // stationary replay
    h.range({ from: 0, to: 100 })
    await tick()
    assert.equal(h.older(), 1, 'the pan made during cooldown pages exactly once')
})

test('delayed user paging is cancelled on leaving the edge and on reload', async () => {
    const h = await opened(200)
    const fire = () => { for (const [id, cb] of [...h.timers]) if (h.kinds.get(id) === 'timeout') { h.timers.delete(id); cb() } }
    h.range({ from: 35, to: 135 })
    h.run('lastBeforeFetchAt = __now')
    h.range({ from: 0, to: 100 })
    h.range({ from: 60, to: 160 })              // user leaves the edge
    h.run('__now += 1000'); fire(); await tick()
    assert.equal(h.older(), 0, 'left edge: no delayed page')
    h.range({ from: 35, to: 135 })
    h.run('lastBeforeFetchAt = __now')
    h.range({ from: 0, to: 100 })
    const done = h.run('reload()')
    h.respond(bars(200))
    await done; await tick()
    h.run('__now += 1000'); fire(); await tick()
    assert.equal(h.older(), 0, 'reload: no delayed page from the old dataset')
})
