// Plugin enable/init demand lifecycle: warm-up context pages fetched only to
// satisfy declared plugin context must not each restart a full History compute
// of every enabled plugin (4 plugins x 6 pages = 24 History calls, ~20 MB of
// bodies). Real app (tests/app-harness.cjs) + REAL Rust coordinator; the plugin
// host and /history are scripted. Needed warm-up, exhaustion, user-requested
// older pages and failure fallback keep publishing demand.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { harness } = require('./app-harness.cjs')

const COORD_PATH = [process.env.CVD_COORDINATOR_WASM, path.join(__dirname, '../static/wasm-host/cvd_browser_coordinator.wasm'),
    path.join(__dirname, '../../target/wasm32-unknown-unknown/release/cvd_browser_coordinator.wasm')].find(p => p && fs.existsSync(p))
const COORD = fs.readFileSync(COORD_PATH)
const FIELDS = ['po', 'ph', 'pl', 'price_close', 'apo', 'aph', 'apl', 'apc', 'cvd_usdt', 'ac', 'delta_usdt', 'ad', 'bvb', 'abvb', 'svb', 'asvb', 'buy_volume_usdt', 'agb', 'sell_volume_usdt', 'ags']
const row = t => Object.fromEntries([['time', t], ...FIELDS.map((f, i) => [f, i + (t % 977)]), ['trades', 3]])
const T0 = 1e9, STEP = 1800

async function setup({ n = 40000, ctx = [8000, 8000, 8000, 8000], fail = () => false, restore = false } = {}) {
    const h = harness({}, { descriptors: null, projection: false })
    const g = h.run('globalThis')
    const data = Array.from({ length: n }, (_, i) => row(T0 + i * STEP))
    const requests = [], computes = [], demands = []
    let clock = 1e12
    g.__now = () => clock
    g.__fetch = async raw => {
        const u = new URL(String(raw), 'https://example.test'), p = u.searchParams
        if (u.pathname !== '/history') return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) }
        requests.push(u.search)
        if (fail(requests.length)) return { ok: false, status: 503 }
        const limit = +p.get('limit'), before = p.get('before')
        let rows
        if (before != null) { const e = data.findIndex(r => r.time >= +before); const end = e < 0 ? n : e; rows = data.slice(Math.max(0, end - limit), end) }
        else rows = data.slice(Math.max(0, n - limit))
        const body = { series: p.get('series'), epoch: 1, bars: rows, has_more_before: rows.length ? rows[0].time > data[0].time : false, has_more_after: false }
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) }
    }
    g.__coordBytes = new Uint8Array(COORD)
    g.__ctx = ctx
    g.__computes = computes
    g.__demands = demands
    g.__records = ctx.map((bars, i) => ({ id: 'p' + i, version: '1.0.0', name: 'p' + i, enabled: restore, params: {}, bytes: new Uint8Array([i]).buffer,
        sha256: 'a'.repeat(63) + i, size: 1, fileName: 'p.wasm', importedAt: 1,
        descriptor: { abi: 1, id: 'p' + i, version: '1.0.0', name: 'p' + i, context: { bars }, params: [], inputs: [], live: true,
            outputs: [{ key: 'v', label: 'V', pane: 'separate', pane_group: null, colors: ['#fff'], widths: [], readout_only: false, type: 'line' }] } }))
    h.run(`
        Date.now = () => __now()
        document.getElementById = () => null
        document.body = { dataset: {} }
        fetch = (...a) => __fetch(...a)
        createCoordinator = (real => async () => {
            const c = await real(__coordBytes)
            const demand = c.demand
            c.demand = d => { __demands.push({ len: d.bars?.length ?? d.len, hrev: d.history_revision }); return demand(d) }
            return c
        })(createCoordinator)
        WasmPluginHost = { create: async () => ({
            load: async (inst, bytes) => ({ descriptor: { live: true, context: { bars: __ctx[new Uint8Array(bytes)[0]] } } }),
            compute: async (inst, scopeKey, rev, op, body) => {
                const b = JSON.parse(body)
                __computes.push({ op, len: b.bars?.length, from: b.output_from, size: body.length })
                const times = op === 1 ? b.bars.slice(b.output_from).map(x => x.time) : op === 2 ? [b.bars.at(-1).time] : b.ops.map(o => o.bar.time)
                return JSON.stringify({ times, series: {} })
            },
            supersede: () => 0, disable: () => {}, stats: () => ({}),
        }) }
        openPluginDb = async () => ({ all: async () => __records.map(r => ({ ...r })), put: async () => {}, delete: async () => {} })
        createBookPanel = () => ({ setSource() {}, setPlugins() {}, suspend() {}, resume() {} })
        // Descriptor approval is not under test here (synthetic records).
        validRecord = () => true
        approveMeta = (descriptor, params) => ({ descriptor, params: params ?? {} })
        modeConnectionsReady = true
    `)
    const due = new Map()   // timer id -> virtual due time (honours delays)
    const pump = async (rounds = 400) => {
        for (let i = 0; i < rounds; i++) {
            for (let k = 0; k < 5; k++) await new Promise(r => setImmediate(r))
            clock += 400
            for (const [id, cb] of [...h.timers]) {
                if (h.kinds.get(id) !== 'timeout') continue
                if (!due.has(id)) due.set(id, clock + (h.delays.get(id) ?? 0))
                if (due.get(id) <= clock) { h.timers.delete(id); cb() }
            }
            h.flushFrames()
        }
    }
    await h.run('loadIndicators()')
    await h.run('loadInitial()')
    await pump(20)
    const enableAll = () => { for (let i = 0; i < ctx.length; i++) h.run(`setPluginEnabled('p${i}', true)`) }
    const history = () => computes.filter(c => c.op === 1)
    const coverage = () => JSON.parse(h.run('JSON.stringify([...localCoverage.values()].map(c => c.coverage))'))
    return { h, requests, computes, demands, pump, enableAll, history, coverage, data }
}

test('enabling four plugins: warm-up pages do not restart History per page (24 -> 8 calls)', async () => {
    const s = await setup()
    const r0 = s.requests.length
    s.enableAll()
    await s.pump()
    const hist = s.history()
    const warm = s.requests.slice(r0)
    assert.equal(warm.length, 5, `exactly the needed warm-up pages: ${warm}`)
    assert.ok(warm.every(q => /before=/.test(q)))
    assert.equal(s.h.run('page.bars.length'), 9600)
    assert.deepEqual(s.coverage(), ['ready', 'ready', 'ready', 'ready'])
    // One initial History per plugin (reports the needed context) + one on the
    // complete warm-up; no intermediate partial-context recomputes.
    assert.equal(hist.length, 8, JSON.stringify(hist.map(c => [c.len, c.from])))
    assert.deepEqual(hist.slice(4).map(c => [c.len, c.from]), Array(4).fill([9600, 8000]))
    const mb = hist.reduce((a, c) => a + c.size, 0) / 1e6
    assert.ok(mb < 20, `History bodies ${mb.toFixed(1)} MB`)
    assert.equal(s.h.run('localWarmupPages.length'), 5, 'warm-up pages stay context-only')
    assert.equal(s.h.run('localOlderPages.length'), 0)
})

test('restore of enabled plugins at init dedups the same way', async () => {
    const s = await setup({ restore: true })
    await s.pump()
    assert.equal(s.h.run('page.bars.length'), 9600)
    assert.deepEqual(s.coverage(), ['ready', 'ready', 'ready', 'ready'])
    assert.equal(s.history().length, 8)
})

test('short source: warm-up runs to exhaustion and the terminal demand is published', async () => {
    const s = await setup({ n: 5000 })
    s.enableAll()
    await s.pump()
    assert.equal(s.h.run('page.reachedStart'), true)
    assert.equal(s.h.run('page.bars.length'), 5000)
    const last = s.history().slice(-4)
    assert.deepEqual(last.map(c => c.len), [5000, 5000, 5000, 5000], 'final History sees the whole exhausted cache')
    assert.deepEqual(s.coverage(), ['partial', 'partial', 'partial', 'partial'])
    assert.equal(s.demands.at(-1).len, 5000)
})

test('mixed contexts: each plugin still gets its full declared context', async () => {
    const s = await setup({ ctx: [2000, 500, 100, 5000] })
    s.enableAll()
    await s.pump()
    assert.equal(s.h.run('page.bars.length'), 8000)
    assert.deepEqual(s.coverage(), ['ready', 'ready', 'ready', 'ready'])
    // Final body = declared context + requested page (planner trims older rows).
    const final = s.history().slice(-4).map(c => [c.len, c.from]).sort((a, b) => a[1] - b[1])
    assert.deepEqual(final, [[1700, 100], [2100, 500], [3600, 2000], [6600, 5000]])
    assert.ok(s.history().length <= 8, `History calls ${s.history().length}`)
})

test('warm-up page failure: deferred demand is still published (no stranded cache)', async () => {
    const s = await setup({ fail: k => k === 4 })   // 3rd warm-up page fails
    s.enableAll()
    await s.pump(80)   // past HISTORY_TIMEOUT_MS fallback (virtual clock)
    const len = s.h.run('page.bars.length')
    assert.ok(len >= 4800, `warm-up progressed: ${len}`)
    // Coordinator saw the cache that was actually merged before the failure.
    assert.ok(s.demands.some(d => d.len === 4800), JSON.stringify(s.demands))
})

test('user-driven older page is published immediately (not deferred as warm-up)', async () => {
    const s = await setup({ ctx: [8000, 8000, 8000, 8000] })
    s.enableAll()
    await s.pump()
    const d0 = s.demands.length
    s.h.run('lastBeforeFetchAt = 0; warmupPrepending = false')
    await s.h.run('loadMoreBefore()')
    assert.equal(s.h.run('page.bars.length'), 11200)
    assert.ok(s.demands.length > d0 && s.demands.at(-1).len === 11200, JSON.stringify(s.demands.slice(d0)))
})

test('market switch drops pending warm-up and old coverage (no cross-market fetch)', async () => {
    const s = await setup()
    s.enableAll()
    await s.pump()
    // Market A: a plugin still lacks context and warm-up is deferred by cooldown.
    s.h.run(`localCoverage.set('p0', { coverage: 'partial', needBefore: 5000, oldest: null }); lastBeforeFetchAt = Date.now(); maybeWarmup()`)
    assert.notEqual(s.h.run('warmupTimer'), null)
    s.h.run(`globalThis.__covAt = []; fetch = (f => (...a) => { __covAt.push([String(a[0]), localCoverage.size]); return f(...a) })(fetch)`)
    const done = s.h.run('reload()')            // switch to market B
    assert.equal(s.h.run('warmupTimer'), null, 'A warm-up continuation cancelled')
    assert.equal(s.h.run('localCoverage.size'), 0, 'no stale coverage carried into B')
    for (const [id, cb] of [...s.h.timers]) if (s.h.kinds.get(id) === 'timeout') { s.h.timers.delete(id); cb() }
    await done
    await s.pump()
    const early = JSON.parse(s.h.run('JSON.stringify(__covAt)')).filter(([u, n]) => /before=/.test(u) && n === 0)
    assert.equal(early.length, 0, `no older fetch for B before B reports coverage: ${JSON.stringify(early)}`)
    await s.pump()
    assert.deepEqual(s.coverage(), ['ready', 'ready', 'ready', 'ready'], 'B still warms up from its own coverage')
    assert.equal(s.h.run('page.bars.length'), 9600)
})
