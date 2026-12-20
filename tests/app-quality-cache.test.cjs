const test = require('node:test')
const assert = require('node:assert/strict')
const { harness, bar } = require('./app-harness.cjs')

// Regression: history/live quality divergence on the penultimate (just closed)
// bar must not force a full setBars reset; only true numeric changes do.
const Q = (ms, extra = {}) => ({ observed_at_ms: ms, status_observed_at_ms: ms, bar_state: 'closed', coverage: 'unverified',
    sources: [{ exchange: 'binance', market: 'spot', bar_time: 120, contribution: 'same_bucket', recovery: 'live' }], ...extra })
function setup(bars) {
    const h = harness()
    h.run('modeConnectionsReady = true')
    h.run(`setBars(${JSON.stringify(bars)})`)
    h.flushFrames()
    h.run('globalThis.__full = 0; { const real = setBars; setBars = (...a) => { __full++; return real(...a) } }')
    h.writes.length = 0
    return h
}
const withQ = (b, q) => ({ ...b, quality: q })

test('penultimate quality-only change skips setBars and chart setData', () => {
    const h = setup([withQ(bar(60), Q(1000)), withQ(bar(120), Q(2000)), withQ(bar(180), Q(3000))])
    const before = h.run('page.bars')
    h.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([withQ(bar(120), Q(2500, { coverage: 'complete' }))])}), currentChartRange())`)
    h.flushFrames()
    assert.equal(h.run('__full'), 0, 'no full reset')
    assert.ok(!h.writes.includes('setData'), 'no chart setData')
    assert.equal(h.run('page.bars.at(-2).quality.observed_at_ms'), 2500)
    assert.equal(h.run('page.bars.at(-2).quality.coverage'), 'complete')
    assert.equal(h.run('page.bars.length'), 3)
    assert.equal(h.run('page.bars'), before, 'canonical array identity kept (no history revision)')
})

test('explicit null quality withdrawal on penultimate bar applies without full reset', () => {
    const h = setup([withQ(bar(60), Q(1000)), withQ(bar(120), Q(2000)), withQ(bar(180), Q(3000))])
    const rev = h.run('historyRevision')
    h.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([withQ(bar(120), null)])}), currentChartRange())`)
    assert.equal(h.run('__full'), 0)
    assert.equal(h.run('page.bars.at(-2).quality'), null)
    assert.equal(h.run('historyRevision'), rev, 'quality is not compute input: no history recompute')
})

test('history without quality retains identical live observation; no reset', () => {
    const fields = ['po','ph','pl','price_close','cvd_usdt','delta_usdt','apo','aph','apl','apc','ac','ad','bvb','abvb','svb','asvb','buy_volume_usdt','agb','sell_volume_usdt','ags','trades']
    const full = t => { const b = { time: t }; fields.forEach((k, i) => { b[k] = i + 1 }); return b }
    const h = setup([withQ(full(60), Q(1000)), withQ(full(120), Q(2000)), withQ(full(180), Q(3000))])
    h.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([full(120)])}), currentChartRange())`)
    assert.equal(h.run('__full'), 0)
    assert.equal(h.run('page.bars.at(-2).quality.retained'), true)
    assert.equal(h.run('page.bars.at(-2).quality.observed_at_ms'), 2000)
})

test('true numeric change on penultimate bar still propagates through setBars', () => {
    const h = setup([withQ(bar(60), Q(1000)), withQ(bar(120), Q(2000)), withQ(bar(180), Q(3000))])
    h.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([withQ(bar(120, 150), Q(2000))])}), currentChartRange())`)
    h.flushFrames()
    assert.equal(h.run('__full'), 1)
    assert.equal(h.run('page.bars.at(-2).price_close'), 150)
    assert.equal(h.series[0].data.find(p => p.time === 120).close, 150)
})

test('mixed batch: quality-only interior plus numeric tail append uses tail path', () => {
    const h = setup([withQ(bar(60), Q(1000)), withQ(bar(120), Q(2000)), withQ(bar(180), Q(3000))])
    h.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([withQ(bar(60), null), withQ(bar(120), Q(2100)), bar(240, 120)])}), currentChartRange())`)
    h.flushFrames()
    assert.equal(h.run('__full'), 0)
    assert.equal(h.run('page.bars.length'), 4)
    assert.equal(h.run('page.bars[0].quality'), null)
    assert.equal(h.run('page.bars[1].quality.observed_at_ms'), 2100)
    assert.equal(h.series[0].data.at(-1).close, 120)
})

test('quality-only change refreshes hovered and latest evidence badges', () => {
    const h = setup([withQ(bar(60), Q(1000)), withQ(bar(120), Q(2000)), withQ(bar(180), Q(3000))])
    h.run('hoveredFlowTime = 120; updateFlowReadout()')
    const label = () => h.run('qualityStateEl.textContent')
    const expect = () => h.run('qualityDisplay(hoveredBar(), useAggregateMode(), Date.now(), hoveredFlowTime === null || hoveredBar() === page.bars.at(-1), { exchange: exchangeSel.value, market: marketSel.value }).label')
    h.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([withQ(bar(120), null)])}), currentChartRange())`)
    assert.equal(label(), expect())
    assert.equal(h.run('hoveredBar().quality'), null)
    h.run('hoveredFlowTime = null; updateFlowReadout()')
    // latest bar withdrawal keeps the existing tail contract and refreshes latest badge
    h.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([withQ(bar(180), null)])}), currentChartRange())`)
    assert.equal(h.run('page.bars.at(-1).quality'), null)
    assert.equal(label(), expect())
})

test('quality-only change while hidden defers nothing and stays consistent', () => {
    const h = setup([withQ(bar(60), Q(1000)), withQ(bar(120), Q(2000)), withQ(bar(180), Q(3000))])
    h.document.hidden = true; h.emit('document', 'visibilitychange'); h.writes.length = 0
    h.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([withQ(bar(120), Q(2600))])}), currentChartRange())`)
    assert.equal(h.run('__full'), 0)
    assert.equal(h.writes.length, 0)
    assert.equal(h.run('page.bars.at(-2).quality.observed_at_ms'), 2600)
    h.document.hidden = false; h.emit('document', 'visibilitychange'); h.flushFrames()
    assert.equal(h.run('renderedWindow.bars.at(-2).quality.observed_at_ms'), 2600)
})

// ---- Bounded browser cache ----
function longSetup(n, { gapEvery = 0 } = {}) {
    let t = 0
    const bars = Array.from({ length: n }, (_, i) => { t += (gapEvery && i % gapEvery === 0) ? 180 : 60; return bar(t, 100 + (i % 7)) })
    const h = setup(bars)
    return { h, bars }
}

test('long live session trims oldest cache side, preserving viewport timestamps and gaps', () => {
    const { h, bars } = longSetup(0)
    const cap = h.run('CONFIG.CACHE_MAX_BARS'), trim = h.run('CONFIG.CACHE_TRIM_BARS')
    assert.ok(Number.isInteger(cap) && cap > 0 && Number.isInteger(trim) && trim > 0 && trim < cap)
    const { h: g, bars: all } = longSetup(cap, { gapEvery: 97 })
    g.run('localRecords.clear()') // no origin-dependent bar plugins enabled
    g.run('page.reachedStart = true; localRequestedFrom = page.bars[0].time')
    g.run(`chart.timeScale().setVisibleLogicalRange({ from: ${cap - 100}, to: ${cap - 1} })`)
    const viewTime = g.run(`page.bars[${cap - 100}].time`)
    const next = all.at(-1).time + 60
    g.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([bar(next, 99)])}), currentChartRange())`)
    g.flushFrames()
    const len = g.run('page.bars.length')
    assert.ok(len <= cap - trim + 1, `trimmed to ${len}`)
    const r = g.run('chart.timeScale().getVisibleLogicalRange()')
    assert.equal(g.run(`page.bars[${Math.floor(r.from)}].time`), viewTime, 'viewport anchored by timestamp')
    const times = g.run('page.bars.map(b => b.time)')
    const expected = all.map(b => b.time).concat(next).slice(-len)
    assert.deepEqual([...times], expected, 'suffix preserved exactly (gaps intact)')
    assert.equal(g.run('page.reachedStart'), false, 'trimmed start is no longer exhausted')
    assert.equal(g.run('page.oldestTime'), expected[0])
    assert.ok(g.run('localRequestedFrom') >= expected[0])
})

test('cache never trims the region in view; origin-dependent plugins keep their full requested origin', () => {
    const { h } = longSetup(0)
    const cap = h.run('CONFIG.CACHE_MAX_BARS')
    const { h: g, bars: all } = longSetup(cap + 500)
    g.run(`localRecords.set('ctx', { id: 'ctx', enabled: true, descriptor: { context: { bars: 700 } }, params: {} })`)
    g.run('localRequestedFrom = page.bars[0].time')
    g.run('chart.timeScale().setVisibleLogicalRange({ from: 10, to: 110 })')
    const next = all.at(-1).time + 60
    g.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([bar(next)])}), currentChartRange())`)
    assert.equal(g.run('page.bars.length'), cap + 501, 'viewing old history: nothing trimmed')
    g.run(`chart.timeScale().setVisibleLogicalRange({ from: ${cap - 50}, to: ${cap + 450} })`)
    g.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([bar(next + 60)])}), currentChartRange())`)
    assert.equal(g.run('page.bars.length'), cap + 502, 'origin at cache start: origin-dependent results need the full context, no trim')
    assert.equal(g.run('localRequestedFrom'), all[0].time, 'requested origin never advanced')
})

function originSetup(extra, { plugin = true, warmup = 1000 } = {}) {
    const { h } = longSetup(0)
    const cap = h.run('CONFIG.CACHE_MAX_BARS')
    const { h: g, bars: all } = longSetup(cap + extra)
    g.run('localRecords.clear()')
    if (plugin) g.run(`localRecords.set('ctx', { id: 'ctx', enabled: true, descriptor: { context: { bars: 700 } }, params: {} })`)
    g.run(`localRequestedFrom = page.bars[${warmup}].time; localWarmupPages = [{ from: page.bars[0].time, to: page.bars[${warmup - 1}].time }]; localOlderPages = []`)
    g.run(`chart.timeScale().setVisibleLogicalRange({ from: ${cap + extra - 100}, to: ${cap + extra - 1} })`)
    return { g, all, cap }
}

test('trim keeps origin-dependent origin and context; retained warm-up stays promotable', () => {
    const { g, all } = originSetup(500)
    g.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([bar(all.at(-1).time + 60)])}), currentChartRange())`)
    g.flushFrames()
    const origin = all[1000].time
    assert.equal(g.run('localRequestedFrom'), origin, 'origin unchanged')
    const first = g.run('page.bars[0].time')
    assert.equal(first, all[300].time, 'cut only the warm-up older than origin - context')
    assert.equal(g.run('lowerBoundByTime(page.bars, localRequestedFrom)'), 700, 'full declared context kept before origin')
    const pages = JSON.parse(g.run('JSON.stringify(localWarmupPages)'))
    assert.deepEqual(pages, [{ from: first, to: all[999].time }], 'retained warm-up bars stay covered by a warm-up page')
    g.run('promoteExposedWarmup(0)')
    assert.equal(g.run('localWarmupPages.length'), 0)
    assert.ok(g.run(`localOlderPages.some(p => p.from <= ${first} && p.to >= ${all[999].time})`), 'scrolling back promotes them')
})

test('older requested page origins are never advanced by trimming', () => {
    const { g, all } = originSetup(500)
    g.run(`localOlderPages = [{ from: page.bars[900].time, to: page.bars[999].time }]; localWarmupPages = [{ from: page.bars[0].time, to: page.bars[899].time }]`)
    g.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([bar(all.at(-1).time + 60)])}), currentChartRange())`)
    assert.equal(g.run('page.bars[0].time'), all[200].time)
    assert.deepEqual(JSON.parse(g.run('JSON.stringify(localOlderPages)')), [{ from: all[900].time, to: all[999].time }])
    assert.equal(g.run('localRequestedFrom'), all[1000].time)
})

test('direct WS appends respect the cap (no origin-dependent plugins)', () => {
    const { g, all, cap } = originSetup(0, { plugin: false })
    let t = all.at(-1).time
    for (let i = 0; i < 3; i++) { t += 60; g.run(`chart.timeScale().setVisibleLogicalRange({ from: page.bars.length - 100, to: page.bars.length - 1 }); applyRealtimePayload({ bar: ${JSON.stringify(bar(t, 101))} })`) }
    g.flushFrames()
    const len = g.run('page.bars.length')
    assert.ok(len <= cap, `bounded: ${len}`)
    assert.equal(g.run('page.bars.at(-1).time'), t)
    assert.equal(g.run('localRequestedFrom'), g.run('page.bars[0].time'), 'no unreachable bars before origin')
    assert.equal(g.run('localWarmupPages.length + localOlderPages.length'), 0)
})

test('direct WS appends respect safe trim for origin-dependent plugins', () => {
    const { g, all } = originSetup(0)
    g.run(`chart.timeScale().setVisibleLogicalRange({ from: page.bars.length - 100, to: page.bars.length - 1 })`)
    g.run(`applyRealtimePayload({ bar: ${JSON.stringify(bar(all.at(-1).time + 60, 101))} })`)
    assert.equal(g.run('page.bars[0].time'), all[300].time)
    assert.equal(g.run('localRequestedFrom'), all[1000].time)
})

test('unchanged history reconciliation still clips an over-cap cache', () => {
    const { g, all, cap } = originSetup(500, { plugin: false })
    g.run(`setMergedBars(mergeHistoryBars(${JSON.stringify([all.at(-1)])}), currentChartRange())`)
    assert.ok(g.run('page.bars.length') <= cap)
    assert.equal(g.run('page.bars.at(-1).time'), all.at(-1).time)
})
