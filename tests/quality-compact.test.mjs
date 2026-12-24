// /history quality (sparse quality_v1 rows, the only format): the exported
// decoder, and the real app.js fetch paths (vm harness) that decode before
// admission. In-memory and /ws bars keep inline `quality`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as chart from '../static/js/chart.js'

const { harness, rawBar } = createRequire(import.meta.url)('./app-harness.cjs')
const decode = data => chart.decodeHistoryQuality(data)
const clone = value => JSON.parse(JSON.stringify(value))
const MS = 1_700_000_000_000

const quality = (time, status = MS + 5) => ({
    observed_at_ms: MS, status_observed_at_ms: status, bar_state: 'elapsed', coverage: 'unverified',
    expected_sources: 3, present_sources: 1,
    sources: [
        { exchange: 'binance', market: 'spot', bar_time: time, contribution: 'same_bucket', recovery: 'live', last_trade_ms: MS - 7 },
        { exchange: 'binance', market: 'usdm', bar_time: time - 60, contribution: 'carried', recovery: 'needs_backfill', last_trade_ms: null },
        { exchange: 'coinbase', market: 'spot_usdc', bar_time: null, contribution: 'missing', recovery: 'unknown', last_trade_ms: null },
    ],
})
const canonical = () => ({ series: 'spot-v1', bars: [rawBar(60), { ...rawBar(120), quality: quality(120) }, rawBar(180), { ...rawBar(240), quality: quality(240, null) }],
    has_more_before: false, has_more_after: false, oldest_time: 60, newest_time: 240, realtime_enabled: true,
    invalid_times: [], coverage_from: 60, coverage_to: 240, epoch: 1, validity: [{ time: 120, rev: 2, valid: true }] })
// Independent test encoder of the documented wire layout.
function compact(page) {
    const rows = []
    const bars = page.bars.map((bar, index) => {
        const { quality: q, ...rest } = bar
        if (q) rows.push([index, bar.time, q.observed_at_ms, q.status_observed_at_ms, q.bar_state, q.coverage, q.expected_sources, q.present_sources,
            q.sources.map(s => [s.exchange, s.market, s.bar_time, s.contribution, s.recovery, s.last_trade_ms])])
        return rest
    })
    return { ...page, bars, ...(rows.length ? { quality_v1: rows } : {}) }
}

test('compact page restores the exact canonical page, including nulls, without mutating its input', () => {
    const page = clone(compact(canonical())), before = clone(page)
    const decoded = decode(page)
    assert.deepStrictEqual(decoded, canonical())
    assert.deepStrictEqual(page, before)
    assert.equal(Object.hasOwn(decoded.bars[0], 'quality'), false, 'no evidence stays absent, not null')
    assert.equal(decoded.bars[3].quality.status_observed_at_ms, null)
    assert.equal(decoded.bars[3].quality.sources[2].recovery, 'unknown')
    // Owned input: same exact values, but the parsed rows are reused.
    const { bars } = page, rows = [...bars]
    const owned = chart.decodeHistoryQuality(page, { owned: true })
    assert.deepStrictEqual(owned, canonical())
    assert.strictEqual(owned.bars, bars)
    rows.forEach((bar, i) => assert.strictEqual(owned.bars[i], bar))
})

test('pages without evidence pass through untouched', () => {
    for (const page of [{ bars: [rawBar(60)] }, { bars: [] }, {}, null]) {
        const before = clone(page)
        assert.strictEqual(decode(page), page)
        assert.deepStrictEqual(page, before)
    }
})

// Per-bar `quality` without quality_v1: the retired /history format.
const INLINE = {
    'inline quality': () => canonical(),
    'inline null quality': () => ({ ...canonical(), bars: [rawBar(60), { ...rawBar(120), quality: null }] }),
    'inline unknown quality': () => ({ ...canonical(), bars: [{ ...rawBar(60), quality: { coverage: 'future' } }] }),
}
test('per-bar quality without quality_v1 is rejected, input untouched', () => {
    for (const [name, make] of Object.entries(INLINE)) for (const owned of [false, true]) {
        const page = make(), before = clone(page)
        assert.throws(() => chart.decodeHistoryQuality(page, { owned }), /compact history quality/i, name)
        assert.deepStrictEqual(page, before, name)
    }
})

test('zero expected sources is valid evidence, not health', () => {
    const page = compact(canonical())
    page.quality_v1 = [[0, 60, MS, null, 'forming', 'unverified', 0, 0, []]]
    const [bar] = decode(page).bars
    assert.deepStrictEqual(bar.quality.sources, [])
    assert.match(chart.qualityDisplay(bar, true, MS).label, /unknown/i)
})

const row = (i, value) => p => { p.quality_v1[0][i] = value }
const source = (n, i, value) => p => { p.quality_v1[0][8][n][i] = value }
const CORRUPT = {
    'null container': p => { p.quality_v1 = null },
    'object container': p => { p.quality_v1 = {} },
    'empty container': p => { p.quality_v1 = [] },
    'missing bars': p => { delete p.bars },
    'non-object bar': p => { p.bars[2] = null },
    'mixed bar quality': p => { p.bars[1].quality = quality(120) },
    'mixed null bar quality': p => { p.bars[0].quality = null },
    'row not a tuple': p => { p.quality_v1[0] = { 0: 1 } },
    'short row': p => { p.quality_v1[0].pop() },
    'long row': p => { p.quality_v1[0].push(1) },
    'duplicate index': p => { p.quality_v1[1] = clone(p.quality_v1[0]) },
    'unordered indices': p => { p.quality_v1.reverse() },
    'negative index': row(0, -1),
    'index out of range': row(0, 99),
    'fractional index': row(0, 1.5),
    'string index': row(0, '1'),
    'time mismatch': row(1, 180),
    'string time': row(1, '120'),
    'zero observation clock': row(2, 0),
    'null observation clock': row(2, null),
    'fractional observation clock': row(2, MS + .5),
    'observation clock out of Date range': row(2, 8.64e15 + 1),
    'string status clock': row(3, String(MS)),
    'negative status clock': row(3, -1),
    'unknown bar state': row(4, 'closed'),
    'unknown coverage': row(5, 'complete'),
    'expected count mismatch': row(6, 2),
    'string count': row(6, '3'),
    'present count mismatch': row(7, 3),
    'sources not an array': row(8, null),
    'short source': p => { p.quality_v1[0][8][0].pop() },
    'null source': p => { p.quality_v1[0][8][0] = null },
    'empty exchange': source(0, 0, ''),
    'non-string market': source(0, 1, 1),
    'duplicate source': source(1, 1, 'spot'),
    'string bar time': source(0, 2, '120'),
    'same bucket at another time': source(0, 2, 60),
    'carried at the same bucket': source(1, 2, 120),
    'missing with a bar time': source(2, 2, 60),
    'unknown contribution': source(0, 3, 'ok'),
    'inherited contribution name': source(0, 3, 'toString'),
    'unknown recovery': source(0, 4, 'healthy'),
    'null recovery': source(0, 4, null),
    'string trade clock': source(0, 5, String(MS)),
}
test('mixed or corrupt compact evidence is rejected whole, input untouched', () => {
    for (const [name, corrupt] of Object.entries(CORRUPT)) {
        const page = clone(compact(canonical())); corrupt(page)
        const before = clone(page)
        assert.throws(() => decode(page), /compact history quality/i, name)
        assert.deepStrictEqual(page, before, name)
    }
})

const tick = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }
function app() {
    const h = harness()
    h.run(`globalThis.__req = []
        fetch = (url, options) => new Promise((resolve, reject) => __req.push({ url: String(url), options, resolve, reject }))
        globalThis.__state = () => JSON.stringify([page.bars, producerEpoch, [...validAuth], [...invalidPoison]])`)
    const respond = page => h.run(`__req.at(-1).resolve({ ok: true, status: 200, json: async () => (globalThis.__raw = ${JSON.stringify(page)}) })`)
    const json = code => JSON.parse(h.run(`JSON.stringify(${code})`))
    return { ...h, respond, json }
}
async function load(h, page) {
    const pending = h.run('fetchHistory(10).then(data => { page.bars = mergeHistoryBars(data.bars); return data })')
    h.respond(page)
    return pending
}

test('fetchHistory sends no quality parameter and yields canonical bars in one request', async () => {
    const bare = { ...canonical(), bars: canonical().bars.map(({ quality: _, ...bar }) => bar) }
    for (const expected of [canonical(), bare]) {
        const page = compact(expected)
        assert.equal(Object.hasOwn(page, 'quality_v1'), expected !== bare)
        const h = app()
        const data = await load(h, page)
        h.run('__raw.bars').forEach((bar, i) => assert.ok(data.bars[i] === bar, 'parsed rows are reused, not copied'))
        assert.equal(h.run('__req.length'), 1)
        assert.equal(new URL(h.run('__req[0].url')).searchParams.has('quality'), false)
        assert.deepStrictEqual(h.json('page.bars'), clone(expected.bars))
    }
})

test('fetchHistory rejects per-bar quality before rows, epoch, authority or poison change', async () => {
    for (const [name, make] of Object.entries(INLINE)) for (const seeded of [false, true]) {
        const h = app()
        if (seeded) await load(h, compact(canonical()))
        const before = h.run('__state()')
        const bad = { ...make(), validity: [{ time: 120, rev: 9, valid: true }, { time: 240, rev: 9, valid: false }], invalid_times: [60] }
        await assert.rejects(load(h, bad), /compact history quality/i, name)
        assert.equal(h.run('__state()'), before, `${name} seeded=${seeded}`)
        assert.equal(h.run('__req.length'), seeded ? 2 : 1, 'no fallback request')
    }
})

test('period lookup checks the same format, returns the plain row and stays read-only', async () => {
    const one = q => ({ ...canonical(), bars: [{ ...rawBar(120), ...(q === undefined ? {} : { quality: q }) }] })
    const malformed = { unavailable: 'malformed' }, admitted = { bars: [clone(rawBar(120))], invalid_times: [] }
    const corrupt = compact(one(quality(120))); corrupt.quality_v1[0][7] = 3
    for (const [name, page, expected] of [
        ['compact evidence', compact(one(quality(120))), admitted],
        ['no evidence', compact(one()), admitted],
        ['corrupt evidence', corrupt, malformed],
        ['null evidence', { ...one(), quality_v1: null }, malformed],
        ['inline quality', one(quality(120)), malformed],
        ['inline null quality', one(null), malformed],
    ]) {
        const h = app()
        h.run('producerEpoch = 1')
        const before = h.run('__state()')
        const pending = h.run(`fetchPeriodBar({ exchange: 'binance', symbol: 'BTC', market: 'spot', tf: '1m' }, 120)`)
        assert.equal(new URL(h.run('__req[0].url')).searchParams.has('quality'), false)
        h.respond(page)
        assert.deepStrictEqual(clone(await pending), expected, name)
        assert.equal(h.run('__state()'), before, name)
    }
})

test('corrupt page rejects before rows, epoch, authority or poison change', async () => {
    // Late row: earlier rows already carry decoded quality when it throws.
    for (const seeded of [false, true]) for (const late of [false, true]) {
        const h = app()
        if (seeded) await load(h, compact(canonical()))
        const before = h.run('__state()')
        const bad = compact(canonical())
        bad.quality_v1.at(late ? -1 : 0)[7] = 3
        bad.validity = [{ time: 120, rev: 9, valid: true }, { time: 240, rev: 9, valid: false }]
        bad.invalid_times = [60]
        await assert.rejects(load(h, bad), /compact history quality/i)
        assert.equal(h.run('__state()'), before, `seeded=${seeded} late=${late}`)
        assert.equal(h.run("Object.hasOwn(__raw.bars[1], 'quality')"), late, 'partial decode stays in the discarded page')
        assert.equal(h.run('__req.length'), seeded ? 2 : 1, 'no fallback request')
    }
})

test('abort and epoch fences still win', async () => {
    const h = app()
    await load(h, compact(canonical()))
    const before = h.run('__state()')
    await assert.rejects(load(h, { ...compact(canonical()), epoch: 2 }), error => error.name === 'AbortError' && error.foreignEpoch === true)
    assert.equal(h.run('__state()'), before)
    const corrupt = compact(canonical()); corrupt.quality_v1 = null
    const pending = h.run('fetchHistory(10)')
    h.run('historyController.abort()')
    h.respond(corrupt)
    await assert.rejects(pending, error => error.name === 'AbortError')
    await tick()
    assert.equal(h.run('__state()'), before)
})

test('display and retention match canonical evidence; absent evidence retains, new evidence replaces', () => {
    const [, bar] = decode(compact(canonical())).bars, [, old] = canonical().bars
    for (const aggregate of [true, false]) for (const now of [MS + 10, MS + 120_000]) for (const market of ['spot', 'usdm']) {
        const args = [aggregate, now, true, { exchange: 'binance', market }]
        assert.deepStrictEqual(chart.qualityDisplay(bar, ...args), chart.qualityDisplay(old, ...args))
    }
    const inputs = Object.fromEntries(['po', 'ph', 'pl', 'price_close', 'cvd_usdt', 'delta_usdt', 'apo', 'aph', 'apl', 'apc', 'ac', 'ad', 'bvb', 'abvb',
        'svb', 'asvb', 'buy_volume_usdt', 'agb', 'sell_volume_usdt', 'ags', 'trades'].map((key, i) => [key, i + 1]))
    const page = q => ({ bars: [{ time: 120, ...inputs, ...(q ? { quality: q } : {}) }] })
    const live = page(quality(120)).bars[0]
    const [absent] = decode(compact(page())).bars
    const retained = chart.mergeHistoryQuality(live, absent)
    assert.equal(retained.quality.retained, true)
    assert.deepStrictEqual(retained.quality.sources, live.quality.sources)
    const newer = { ...quality(120), observed_at_ms: MS + 1000 }
    const [fresh] = decode(compact(page(newer))).bars
    assert.deepStrictEqual(chart.mergeHistoryQuality(live, fresh).quality, newer)
})
