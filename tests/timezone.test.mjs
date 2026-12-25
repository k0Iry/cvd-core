// Display-only time zone: labels change, canonical times and data never do.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { createDisplayTimes, createTimeLabelFormatters, displayTimeZone, qualityDisplay, sourceStatusDisplay, TF_SECONDS } from '../static/js/chart.js'
import { composeScreenshot } from '../static/js/screenshot.js'

const { harness, bar, seed } = createRequire(import.meta.url)('./app-harness.cjs')
const APP = fs.readFileSync(new URL('../static/js/app.js', import.meta.url), 'utf8')
const YEAR = 0, MONTH = 1, DAY = 2, TIME = 3, TIME_SEC = 4
// Canonical bar time (inclusive bucket end) of the bar opening at `iso`.
const end = (iso, tf = '1h') => Date.parse(iso) / 1000 + TF_SECONDS[tf] - 1
const labels = (zone, tf = '1h') => createTimeLabelFormatters(() => tf, () => zone)

test('preference resolves to UTC or the browser zone', () => {
    const browser = new Intl.DateTimeFormat().resolvedOptions().timeZone
    assert.equal(displayTimeZone('utc'), 'UTC')
    assert.equal(displayTimeZone('local'), /^(Etc\/)?(UTC|UCT|GMT|Universal|Zulu)$/.test(browser) ? 'UTC' : browser)
})

test('Dublin DST: bar opens follow both transitions and the repeated hour stays distinct', () => {
    const f = labels('Europe/Dublin')
    assert.equal(f.timeFormatter(end('2026-10-25T00:00:00Z')), "25 Oct '26   01:00 GMT+1")
    // ICU versions spell the zero offset as either GMT or GMT+0.
    assert.match(f.timeFormatter(end('2026-10-25T01:00:00Z')), /^25 Oct '26   01:00 GMT(\+0)?$/)
    assert.match(f.timeFormatter(end('2026-03-29T00:00:00Z')), /^29 Mar '26   00:00 GMT(\+0)?$/)
    assert.equal(f.timeFormatter(end('2026-03-29T01:00:00Z')), "29 Mar '26   02:00 GMT+1")
    assert.equal(f.tickMarkFormatter(end('2026-10-25T01:00:00Z'), TIME), '01:00')
    // Summer: UTC midnight is 01:00, local midnight is 23:00Z the day before.
    assert.equal(f.tickMarkFormatter(end('2026-07-10T00:00:00Z'), DAY), '10 01:00')
    assert.equal(f.tickMarkFormatter(end('2026-07-09T23:00:00Z'), TIME), '10 Jul')
    assert.equal(f.tickMarkFormatter(end('2026-12-10T00:00:00Z'), DAY), '10 Dec')
})

test('Shanghai rollover: date, month and year ticks use the local date', () => {
    const f = labels('Asia/Shanghai')
    assert.equal(f.timeFormatter(end('2026-12-31T15:00:00Z')), "31 Dec '26   23:00 GMT+8")
    assert.equal(f.timeFormatter(end('2026-12-31T16:00:00Z')), "01 Jan '27   00:00 GMT+8")
    assert.equal(f.tickMarkFormatter(end('2026-12-31T16:00:00Z'), TIME), '1 Jan')
    assert.equal(f.tickMarkFormatter(end('2026-10-30T00:00:00Z'), DAY), '30 08:00')
    assert.equal(f.tickMarkFormatter(end('2026-11-01T00:00:00Z'), MONTH), '1 Nov')
    assert.equal(f.tickMarkFormatter(end('2027-01-01T00:00:00Z'), YEAR), '2027')
    assert.equal(labels('Asia/Shanghai', '15m').tickMarkFormatter(end('2026-10-30T09:15:00Z', '15m'), TIME_SEC), '17:15:00')
    // West of UTC the same boundary still belongs to the previous local date.
    const ny = labels('America/New_York')
    assert.equal(ny.tickMarkFormatter(end('2026-11-01T00:00:00Z'), MONTH), '31 Oct')
    assert.equal(ny.tickMarkFormatter(end('2027-01-01T00:00:00Z'), YEAR), '31 Dec')
})

test('zone is read live, UTC matches the default and Intl formatters are reused', () => {
    let zone = 'UTC'
    const f = createTimeLabelFormatters(() => '1h', () => zone), plain = createTimeLabelFormatters(() => '1h')
    const t = end('2026-10-30T00:00:00Z')
    for (const type of [YEAR, MONTH, DAY]) assert.equal(f.tickMarkFormatter(t, type), null)
    for (const type of [TIME, TIME_SEC]) assert.equal(f.tickMarkFormatter(t, type), plain.tickMarkFormatter(t, type))
    assert.equal(f.timeFormatter(t), plain.timeFormatter(t))
    zone = 'Pacific/Auckland'
    const Real = Intl.DateTimeFormat
    let built = 0
    Intl.DateTimeFormat = class extends Real { constructor(...args) { super(...args); built++ } }
    try { for (let i = 0; i < 50; i++) f.timeFormatter(t + i * 3600) } finally { Intl.DateTimeFormat = Real }
    assert.equal(built, 1)
    assert.equal(f.timeFormatter(t), "30 Oct '26   13:00 GMT+13")
})

test('quality and source status use the display zone and bar open', () => {
    const at = Date.parse('2026-07-10T09:22:05Z'), scope = { exchange: 'binance', market: 'spot', symbol: 'BTC' }
    const time = end('2026-07-10T09:15:00Z', '15m')
    const source = { exchange: 'binance', market: 'spot', bar_time: time, contribution: 'same_bucket', recovery: 'live', last_trade_ms: at }
    const b = { time, quality: { observed_at_ms: at, status_observed_at_ms: at, bar_state: 'forming', coverage: 'unverified', expected_sources: 1, present_sources: 1, sources: [source] } }
    const health = { sources: [{ ...scope, last_trade_ms: at, recovery: { state: 'recovering' } }] }
    const dublin = createDisplayTimes(() => '15m', () => 'Europe/Dublin'), utc = createDisplayTimes(() => '15m', () => 'UTC')
    for (const aggregate of [true, false]) {
        const text = qualityDisplay(b, aggregate, at, true, scope, dublin).tooltip
        assert.match(text, /bar 2026-07-10 10:15 GMT\+1, last trade 2026-07-10 10:22:05 GMT\+1/)
        assert.doesNotMatch(text, /\dZ|UTC/)
        assert.match(qualityDisplay(b, aggregate, at, true, scope, utc).tooltip, /bar 2026-07-10 09:15 UTC, last trade 2026-07-10 09:22:05 UTC/)
    }
    assert.equal(sourceStatusDisplay(health, scope, at, null, dublin).label, 'Source recovering · 10:22')
    assert.equal(sourceStatusDisplay(health, scope, at, null, utc).label, 'Source recovering · 09:22Z')
    for (const invalid of [null, undefined, NaN, 0]) {
        assert.equal(dublin.stamp(invalid), 'unknown'); assert.equal(dublin.barTime(invalid), 'unknown'); assert.equal(dublin.clock(invalid), null)
    }
})

// The real wiring block with a stub select and storage.
function wiring({ stored = null, broken = false, select = { value: '' } } = {}) {
    const saved = [], applied = [], notes = []
    const context = vm.createContext({
        console: { warn() {} }, tfSel: { value: '1h' }, displayTzSel: select, sourceEvidence: null,
        localStorage: { getItem() { if (broken) throw new Error('denied'); return stored }, setItem(...args) { if (broken) throw new Error('denied'); saved.push(args) } },
        displayTimeZone: value => value === 'utc' ? 'UTC' : 'Europe/Dublin', createTimeLabelFormatters, createDisplayTimes,
        chart: { applyOptions: o => applied.push(o), timeScale: () => ({ applyOptions: o => applied.push(o) }) }, updateQualityReadout() {},
        indicatorMenu: { refreshNotes: () => notes.push(vm.runInContext('displayZone', context)) },
    })
    const from = APP.indexOf('let labelTf = null'), to = APP.indexOf('function onMediaQueryChange')
    assert.ok(from > 0 && to > from)
    vm.runInContext(APP.slice(from, to), context)
    return { select, saved, applied, notes, zone: () => vm.runInContext('displayZone', context) }
}

test('select defaults to local, restores and persists UTC, and tolerates missing DOM or storage', () => {
    const w = wiring()
    assert.equal(w.select.value, 'local'); assert.equal(w.zone(), 'Europe/Dublin')
    w.applied.length = 0; w.notes.length = 0
    w.select.value = 'utc'; w.select.onchange()
    assert.equal(w.zone(), 'UTC')
    assert.deepEqual(w.saved, [['cvd_display_tz', 'utc']])
    assert.deepEqual(w.notes, ['UTC'], 'menu notes refresh once, in the new zone')
    assert.deepEqual(w.applied.map(o => Object.keys(o)), [['localization', 'timeScale']])
    assert.deepEqual(Object.keys(w.applied[0].timeScale), ['tickMarkFormatter'], 'no spacing, offset or range option')
    assert.equal(wiring({ stored: 'utc' }).select.value, 'utc')
    assert.equal(wiring({ stored: 'bogus' }).select.value, 'local')
    assert.equal(wiring({ select: null }).zone(), 'Europe/Dublin')
    const denied = wiring({ broken: true })
    denied.select.value = 'utc'; denied.select.onchange()
    assert.equal(denied.zone(), 'UTC')
})

test('switching zone relabels badges without fetching, rewriting data or moving the viewport', async () => {
    const h = harness()
    seed(h)
    const at = Date.parse('2026-07-10T09:22:05Z')
    h.run(`globalThis.__fetches = 0; fetch = async () => { __fetches++; return { ok: true, json: async () => ({ sources: [{ exchange: 'binance', market: 'spot', symbol: 'BTC', last_trade_ms: ${at}, recovery: { state: 'recovering' } }] }) } }`)
    await h.run('pollSourceStatus()')
    h.run(`displayTimeZone = value => value === 'utc' ? 'UTC' : 'Asia/Shanghai'`)
    const state = () => h.run('JSON.stringify([page.bars, chart.timeScale().getVisibleLogicalRange(), __fetches])')
    const before = state()
    h.writes.length = 0
    h.run(`setDisplayTz('utc')`)
    assert.equal(h.run('sourceStateEl.textContent'), 'Source recovering · 09:22Z')
    h.run(`setDisplayTz('local')`)
    assert.equal(h.run('sourceStateEl.textContent'), 'Source recovering · 17:22')
    h.flushFrames()
    assert.deepEqual(h.writes, [])
    assert.equal(state(), before)
})

test('screenshot passes the chart zone and the historical bar open to the composer', () => {
    const h = harness()
    seed(h)
    h.run(`setBars(${JSON.stringify([bar(end('2026-07-10T09:00:00Z', '30m')), bar(end('2026-07-10T09:30:00Z', '30m'))])}); displayZone = 'Europe/Dublin'
        chart.takeScreenshot = () => ({}); chart.priceScale = () => ({ width: () => 0 }); composeScreenshot = options => options`)
    h.run('page.reachedEnd = true; hoveredFlowTime = page.bars[0].time')
    const shot = h.run('captureScreenshot()')
    assert.equal(shot.timeZone, 'Europe/Dublin')
    assert.equal(shot.readoutLabel, '2026-07-10 10:00 GMT+1')
    h.run('hoveredFlowTime = null')
    assert.equal(h.run('captureScreenshot()').readoutLabel, null)
})

test('screenshot header names the chart zone and an explicit UTC capture instant', t => {
    const words = []
    const ctx = new Proxy({ fillText: word => words.push(word), measureText: () => ({ width: 1 }) }, { get: (o, key) => o[key] ?? (() => {}), set: () => true })
    const style = new Proxy({ getPropertyValue: () => '' }, { get: (o, key) => o[key] ?? '0' })
    const box = { clientLeft: 0, clientTop: 0, clientWidth: 900, clientHeight: 600, getBoundingClientRect: () => ({ left: 0, top: 0, right: 900, bottom: 600 }) }
    const old = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle }
    t.after(() => Object.assign(globalThis, old))
    Object.assign(globalThis, { document: { body: {}, createElement: () => ({ getContext: () => ctx }) }, getComputedStyle: () => style })
    composeScreenshot({ canvas: { width: 900, height: 600 }, chartEl: { ...box, parentElement: box }, symbol: 'BTC', exchange: 'Binance', market: 'spot', timeframe: '1h', aggregate: false,
        now: new Date('2026-07-10T09:22:05.123Z'), timeZone: 'Europe/Dublin', readoutLabel: '2026-07-10 10:00 GMT+1' })
    const text = words.join(' ')
    assert.match(text, /Chart times: Europe\/Dublin Captured 2026-07-10 09:22:05 UTC/)
    assert.match(text, /historical bar 2026-07-10 10:00 GMT\+1/)
})
