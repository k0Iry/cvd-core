// Startup order: market history and live run as soon as /meta and preferences
// are applied; the trusted WASM runtime and the plugin restore load beside them
// and may be slow, fail or never finish. Real app (tests/app-harness.cjs) + REAL
// Rust coordinator; fetch, the plugin host and IndexedDB are scripted.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { harness } = require('./app-harness.cjs')

const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || path.join(__dirname, '../static/wasm-host/cvd_browser_coordinator.wasm'))
const STATIC = path.join(__dirname, '../static')
const INSTRUMENTS = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/usdc-producer-instruments.json'), 'utf8'))
const VERSION = 'local-wasm-27'
const T0 = 1_700_000_040, STEP = 60
const FIELDS = ['po', 'ph', 'pl', 'price_close', 'apo', 'aph', 'apl', 'apc', 'cvd_usdt', 'ac', 'delta_usdt', 'ad', 'bvb', 'abvb', 'svb', 'asvb', 'buy_volume_usdt', 'agb', 'sell_volume_usdt', 'ags']
const bar = (time, price = 100) => ({ time, ...Object.fromEntries(FIELDS.map(f => [f, price])), trades: 3 })
const bars = (n, price = 100) => Array.from({ length: n }, (_, i) => bar(T0 + i * STEP, price))
const deferred = () => { const d = {}; d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject }); return d }
const tick = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }
const output = (key, pane_group = null) => ({ key, label: key, pane: 'separate', pane_group, colors: ['#fff', '#000'], widths: [], readout_only: false, type: pane_group ? 'histogram' : 'line' })
const record = (id, enabled, outputs) => ({ id, version: '1.0.0', name: id, enabled, params: {}, bytes: new Uint8Array([1]).buffer, sha256: 'a'.repeat(64), size: 1, fileName: 'p.wasm', importedAt: 1,
    descriptor: { abi: 1, id, version: '1.0.0', name: id, context: { bars: 0 }, params: [], inputs: [], live: true, outputs } })

// Every response is held until the test settles it: gates.meta / coordinator / host / db.
function start({ prefs = null, records = [record('on', true, [output('v')]), record('off', false, [output('v')])] } = {}) {
    const h = harness({}, { descriptors: null, projection: false })
    const g = h.run('globalThis')
    const gates = { meta: deferred(), coordinator: deferred(), host: deferred(), db: deferred() }
    const log = { fetches: [], history: [], computes: [], bookSources: [], saved: null }
    const datasets = {}
    g.__fetch = async (raw, options) => {
        const u = new URL(String(raw), 'https://example.test')
        log.fetches.push(u.pathname + u.search)
        if (u.pathname === '/meta') { await gates.meta.promise; return { ok: true, json: async () => ({ spot_series: 'spot-v1', contract_series: 'contracts-drb-v1', instruments: INSTRUMENTS, exchanges: [{ exchange: 'binance', markets: ['spot'], symbols: ['BTC', 'ETH'] }] }) } }
        if (u.pathname === '/health') return { ok: false, status: 503 }
        if (u.pathname === '/history') {
            log.history.push(u.search)
            const rows = datasets[u.searchParams.get('symbol')] ?? bars(50)
            return { ok: true, status: 200, json: async () => ({ series: u.searchParams.get('series'), epoch: 1, bars: structuredClone(rows), has_more_before: false, has_more_after: false }) }
        }
        const gate = u.pathname.includes('coordinator') ? gates.coordinator : gates.host
        assert.equal(options?.cache, undefined, 'versioned static files use the normal HTTP cache')
        await gate.promise
        return { ok: true, arrayBuffer: async () => new Uint8Array(COORD).buffer }
    }
    Object.assign(g, { __prefs: prefs && JSON.stringify(prefs), __records: records, __computes: log.computes, __gates: gates, __log: log, __save: v => { log.saved = JSON.parse(v) } })
    h.run(`
        localStorage.getItem = () => __prefs
        localStorage.setItem = (k, v) => __save(v)
        document.getElementById = () => null
        document.body = { dataset: {} }
        fetch = (...a) => __fetch(...a)
        WasmPluginHost = { create: async () => ({
            load: async () => ({ descriptor: { live: true, context: { bars: 0 } } }),
            compute: async (inst, scopeKey, rev, op, body) => {
                const b = JSON.parse(body)
                const times = op === 1 ? b.bars.slice(b.output_from).map(x => x.time) : op === 2 ? [b.bars.at(-1).time] : b.ops.map(o => o.bar.time)
                __computes.push({ op, scope: JSON.parse(scopeKey), len: times.length })
                return JSON.stringify({ times, series: { v: { type: 'line', values: times.map(() => 7) } } })
            },
            supersede: () => 0, disable: () => {}, stats: () => ({}),
        }) }
        openPluginDb = async () => { await __gates.db.promise; return { all: async () => __records.map(r => ({ ...r })), put: async () => {}, delete: async () => {} } }
        createBookPanel = () => ({ setSource(s) { __log.bookSources.push({ ...s }) }, setPlugins() {}, state: () => ({ plugins: [] }), suspend() {}, resume() {} })
        validRecord = () => true
        approveMeta = (descriptor, params) => ({ descriptor, params: params ?? {} })
    `)
    h.run('init()').catch(() => {})
    const settle = async () => { for (let i = 0; i < 5; i++) { await tick(); for (const [id, cb] of [...h.timers]) if (h.kinds.get(id) === 'timeout' && !(h.delays.get(id) > 0)) { h.timers.delete(id); cb() } h.flushFrames() } }
    // WASM instantiation takes real time, not just event-loop turns.
    const ready = async () => { for (let i = 0; i < 500 && !(h.run('localCompute') && h.run('localCompute.idle()')); i++) { await new Promise(r => setTimeout(r, 10)); await settle() } await settle(); assert.ok(h.run('localCompute')) }
    const candles = () => h.series.find(s => s.type === 'Candlestick').data
    const initial = () => log.history.filter(q => !/before=|after=/.test(q))
    return { h, gates, log, datasets, settle, ready, candles, initial, run: h.run }
}

test('both runtime modules and /meta are requested at once; nothing market-side before /meta', async () => {
    const s = start()
    await tick()
    assert.deepEqual([...s.log.fetches].sort(), ['/meta', `/wasm-host/cvd_browser_coordinator.wasm?v=${VERSION}`, `/wasm-host/cvd_browser_host.wasm?v=${VERSION}`])
    // A runtime that wins the race still waits for the selected source.
    for (const k of ['coordinator', 'host', 'db']) s.gates[k].resolve()
    await s.settle()
    assert.equal(s.log.history.length, 0)
    assert.equal(s.run('localRecords.size'), 0)
    assert.equal(s.log.bookSources.length, 0, 'the book never sees the unconfigured source')
    s.gates.meta.resolve()
    await s.ready()
    assert.equal(s.initial().length, 1)
    assert.equal(s.run('localRecords.size'), 2)
})

for (const hung of ['coordinator', 'host', 'db']) {
    test(`hung ${hung}: history, live ticks and preferences work without it`, async () => {
        const s = start({ prefs: { exchange: 'binance', market: 'spot', symbol: 'ETH', tf: '5m', plugins: { enabled: {}, modes: { 'on:g': 'on/b' } } } })
        for (const [k, gate] of Object.entries(s.gates)) if (k !== hung) gate.resolve()
        await s.settle()
        assert.equal(s.candles().length, 50)
        assert.equal(s.run('statusEl.textContent'), 'live')
        assert.match(s.log.history[0], /symbol=ETH.*tf=5m/)
        assert.equal(s.log.saved.symbol, 'ETH')
        assert.deepEqual(s.log.saved.plugins.modes, { 'on:g': 'on/b' }, 'preferences saved before the restore keep the plugin block')
        s.run(`applyRealtimePayload({ series: 'spot-v1', epoch: 1, rev: 0, bar: ${JSON.stringify(bar(T0 + 50 * STEP, 123))} })`)
        await s.settle()
        assert.equal(s.candles().at(-1).close, 123)
        assert.equal(s.run('localCompute'), null)
        assert.equal(s.run('pluginStateEl.textContent'), 'Indicators loading…')
        s.run('aggToggle.checked = true; aggToggle.onchange()')
        assert.equal(s.run('indicatorMenu'), null, 'no empty menu that claims nothing is imported')
        assert.equal(s.initial().length, 1)
    })
}

test('late runtime: restored indicators warm from the bars already there, once, without a refetch', async () => {
    const records = [record('on', true, [output('v')]), record('off', false, [output('v')]), record('modes', true, [output('a', 'g'), output('b', 'g')])]
    const s = start({ records, prefs: { exchange: 'binance', market: 'spot', symbol: 'BTC', tf: '1m', plugins: { enabled: {}, modes: { 'modes:g': 'modes/b' } } } })
    s.gates.meta.resolve(); s.gates.db.resolve(); s.gates.host.resolve()
    await s.settle()
    s.run(`applyRealtimePayload({ series: 'spot-v1', epoch: 1, rev: 0, bar: ${JSON.stringify(bar(T0 + 50 * STEP))} })`)
    await s.settle()
    const requests = s.log.history.length
    s.gates.coordinator.resolve()
    await s.ready()
    assert.equal(s.log.history.length, requests, 'no reload or second history request')
    assert.deepEqual(s.log.computes.filter(c => c.op === 1).map(c => c.len), [51, 51], 'one History per enabled plugin over every cached bar, live one included')
    assert.equal(s.run(`localValues.get('on/v|source').size`), 51)
    assert.equal(s.run(`renderers.get('on/v').seriesHandle().data.filter(p => p.value === 7).length`), 51)
    assert.equal(s.run(`localRecords.get('off').enabled`), false)
    assert.equal(s.run(`localValues.has('off/v|source')`), false)
    assert.equal(s.run(`[...renderers.keys()].some(key => key.startsWith('off/'))`), false, 'a disabled indicator has no renderer')
    assert.equal(s.run('registry.panes.length'), 3, 'price plus one pane per enabled indicator')
    assert.equal(s.run(`outputActive(renderers.get('modes/b').output) && !outputActive(renderers.get('modes/a').output)`), true, 'saved pane mode')
    assert.equal(s.run('pluginStateEl.textContent'), '')
    assert.ok(s.run('indicatorMenu'))
})

test('source and mode changed while the runtime loads: only the current scope is computed', async () => {
    const s = start()
    s.gates.meta.resolve(); s.gates.db.resolve()
    await s.settle()
    s.datasets.ETH = bars(30, 5)
    s.run(`symbolSel.value = 'ETH'; symbolSel.onchange(); aggToggle.checked = true; aggToggle.onchange()`)
    await s.settle()
    assert.equal(s.candles().length, 30)
    s.gates.coordinator.resolve(); s.gates.host.resolve()
    await s.ready()
    assert.deepEqual(s.log.computes.map(c => [c.op, c.scope.symbol, c.scope.mode, c.len]), [[1, 'ETH', 'aggregate', 30], [2, 'ETH', 'aggregate', 1]])
    assert.deepEqual({ ...s.log.bookSources.at(-1) }, { exchange: 'binance', market: 'spot', symbol: 'ETH' })
})

test('restore during a history request: the page that lands later still warms the plugins', async () => {
    const s = start()
    const page = deferred()
    s.run('globalThis.__realFetch = fetch'); s.h.run('globalThis').__page = page.promise
    s.run(`fetch = async (...a) => { const r = await __realFetch(...a); if (String(a[0]).includes('/history')) await __page; return r }`)
    for (const k of ['meta', 'coordinator', 'host', 'db']) s.gates[k].resolve()
    await s.ready()
    assert.equal(s.run('localRecords.size'), 2)
    assert.equal(s.log.computes.length, 0)
    page.resolve()
    await s.settle()
    assert.deepEqual(s.log.computes.map(c => [c.op, c.len]), [[1, 50], [2, 1]], 'one History, then the live session')
    assert.equal(s.initial().length, 1)
})

for (const failed of ['coordinator', 'host']) {
    test(`failed ${failed}: price stays live and the failure is reported`, async () => {
        const s = start()
        s.run('console = { ...console, warn() {} }')
        s.gates.meta.resolve(); s.gates.db.resolve()
        s.gates[failed].reject(new Error('offline'))
        if (failed === 'host') s.gates.coordinator.resolve()
        for (let i = 0; i < 500 && !s.run('indicatorMenu'); i++) { await new Promise(r => setTimeout(r, 10)); await s.settle() }
        assert.equal(s.candles().length, 50)
        assert.equal(s.run('statusEl.textContent'), 'live')
        assert.match(s.run('pluginStateEl.title'), /Indicators unavailable: local plugin host unavailable/)
        assert.ok(s.run('indicatorMenu'))
        assert.equal(s.initial().length, 1)
    })
}

// ------------------------------------------------------------ static contract
const html = fs.readFileSync(path.join(STATIC, 'index.html'), 'utf8')
const importMap = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)[1]).imports
const file = url => fs.readFileSync(path.join(STATIC, url.split('?')[0]), 'utf8')

test('modulepreload lists exactly the static import graph, after the import map', () => {
    const graph = new Set()
    const visit = url => {
        if (graph.has(url)) return
        graph.add(url)
        for (const [, spec] of file(url).matchAll(/^import [^"\n]*"([^"]+)"/gm))
            visit(importMap[spec] ?? new URL(spec, 'https://x' + url).href.slice('https://x'.length))
    }
    visit(/<script type="module" src="([^"]+)"/.exec(html)[1])
    const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map(m => m[1])
    assert.deepEqual([...preloads].sort(), [...graph].sort())
    assert.equal(graph.size, 7)
    assert.ok(html.indexOf('type="importmap"') < html.indexOf('rel="modulepreload"'))
})

test('every local runtime URL carries the one asset version; no external resources', () => {
    const code = ['/js/app.js', '/js/chart.js', '/js/book-panel.js', '/js/screenshot.js', '/wasm-host/host-bridge.js'].map(file).join('\n')
    const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1]).concat(Object.values(importMap),
        [...code.matchAll(/^import [^"\n]*"(\.[^"]+|\/[^"]+)"/gm)].map(m => m[1]), [...code.matchAll(/new URL\("(\/wasm-host\/[^"]+)"/g)].map(m => m[1]))
    assert.ok(urls.length >= 17, urls.join())
    for (const url of urls) assert.match(url, new RegExp(`^[./][^?]*\\?v=${VERSION}$`))
    assert.match(code, new RegExp('`/wasm-host/\\$\\{file\\}\\?v=' + VERSION + '`'))
    assert.doesNotMatch(html + file('/css/app.css'), /https?:\/\/|@import|@font-face/)
    assert.doesNotMatch(code, /cache: "(no-cache|reload)"/)
})
