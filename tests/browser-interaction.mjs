#!/usr/bin/env node
// Actual-input interaction harness for the default chart (static/).
//
//   node tests/browser-interaction.mjs
//
// Environment:
//   CVD_STATIC_ROOT   static/ directory to serve (default: this repo's static/)
//   CVD_INTERACTION_OUT  output directory for results JSON (default: ./artifacts/interaction-results)
//   CVD_CHROMIUM      Chromium binary (default /usr/bin/chromium)
//   CVD_REPS          repetitions per scenario (default 5)
//   CVD_PROFILE       synthetic data profile: fragmented | continuous (default fragmented)
//   CVD_SCENARIOS     comma-separated subset (default: all)
//
//   CVD_LOCAL_WASM        comma-separated public plugin .wasm paths (required)
//
// Everything is loopback: a synthetic /meta, /history and /ws fixture plus the
// served static files and the pinned vendored Lightweight Charts. Indicator
// results are REAL: the browser computes them from the imported public .wasm.
// The harness loads the same .wasm through tests/wasm-oracle-client.mjs in
// Node ONLY to obtain host-validated descriptors (expected plugin ids/panes);
// it does not generate indicator envelopes and is not an independent numerical
// golden (same module, same shipped host). The fixture serves base bars only:
// no server-format indicator history or WS frames. No production
// host, database or market feed is contacted. Input is real CDP pointer/wheel
// input (trusted DOM events), not programmatic range setters; setup-only
// positioning uses the chart API and is excluded from measurements.
//
// RAF intervals are a main-thread frame-cadence PROXY in headless Chromium.
// They are not input-to-photon latency, FPS certification or Safari evidence.
// A failed check makes the process exit non-zero; scenarios are never skipped.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WasmOracleClient } from './wasm-oracle-client.mjs'
import { teardown } from './harness-teardown.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(process.env.CVD_STATIC_ROOT || path.join(HERE, '../static'))
const OUT = path.resolve(process.env.CVD_INTERACTION_OUT || 'artifacts/interaction-results')
const CHROMIUM = process.env.CVD_CHROMIUM || '/usr/bin/chromium'
const REPS = Number(process.env.CVD_REPS || 5)
if (!Number.isInteger(REPS) || REPS < 1) throw new Error(`invalid CVD_REPS: ${process.env.CVD_REPS}`)
const PROFILE = process.env.CVD_PROFILE || 'fragmented'
if (!['fragmented', 'continuous'].includes(PROFILE)) throw new Error(`unknown CVD_PROFILE: ${PROFILE}`)
const ONLY = process.env.CVD_SCENARIOS ? new Set(process.env.CVD_SCENARIOS.split(',')) : null
const VIEW = { width: 1440, height: 900, deviceScaleFactor: 2 }
fs.mkdirSync(OUT, { recursive: true })

// ---------------------------------------------------------------- fixture data
const STEP = 60
const T0 = 1_700_000_040
const TOTAL = 40_000
function makeBar(i) {
    const fragmented = PROFILE === 'fragmented'
    const price = 30000 + 200 * Math.sin(i / 300) + 50 * Math.sin(i / 37)
    const prev = 30000 + 200 * Math.sin((i - 1) / 300) + 50 * Math.sin((i - 1) / 37)
    // Fragmented: Buy/Sell does not reconcile at i%80 === 0, so the real Flow
    // library emits gaps there (exercises the gap path of a real plugin).
    const flowGap = fragmented && i % 80 === 0
    const cvd = 1e6 * Math.sin(i / 500) + i * 10
    const buy = 5000 + 1000 * Math.sin(i / 7), sell = 5000
    return {
        time: T0 + i * STEP, price_close: price, po: prev, ph: Math.max(price, prev) + 5, pl: Math.min(price, prev) - 5,
        apc: price + 10, apo: prev + 10, aph: Math.max(price, prev) + 15, apl: Math.min(price, prev) + 5,
        cvd_usdt: cvd, delta_usdt: buy - sell + (flowGap ? 17 : 0), buy_volume_usdt: buy, sell_volume_usdt: sell, // delta = buy - sell
        ac: 2 * cvd, ad: 2 * (buy - sell), agb: 2 * buy, ags: 2 * sell, // aggregate tuple, same identity
        bvb: buy / price, svb: sell / price, abvb: 2 * buy / price, asvb: 2 * sell / price,
        trades: 10,
    }
}
let dataset = []
function resetDataset() { dataset = Array.from({ length: TOTAL }, (_, i) => makeBar(i)) }
globalThis.__dataset = () => dataset
// assetFault: test-only fault on ONE served static asset (indicator_menu reload
// controls): { path, delayMs } delays it, { path, status } fails it, { path, hold }
// keeps it pending until the promise settles. `path` may be a list.
// assets: URLs of all served static files except the page itself.
// health: selected-source status fixture (source_status scenario); null => 404.
// { rows: () => [...], status?: 503, delayNextMs?: n } ; healthLog records every GET /health.
const control = { assets: [], tfGrid: false, beforeDelayMs: 0, requests: [], wsUpgrades: 0, assetFault: null, livePushes: 0, health: null, healthLog: [], metaSymbols: ['BTC'], holdInitial: null, ethScale: false }

// ------------------------------------------------------------ real indicators
const ORACLE_WASM = (process.env.CVD_LOCAL_WASM || '').split(',').filter(Boolean)
if (!ORACLE_WASM.length) throw new Error('CVD_LOCAL_WASM is required (comma-separated public plugin .wasm paths)')
const runners = []
for (const lib of ORACLE_WASM) runners.push(await WasmOracleClient.spawn(lib))
const discovery = { api_version: 1, indicators: runners.map(r => ({ id: r.descriptor.id, status: 'ready', modes: ['source', 'aggregate'],
    version: r.descriptor.version, descriptor: JSON.parse(r.descriptorJson), error: null, restarts: 0 })) }
// Base-bar revisions per time (host shard rev semantics: increments on each
// base frame for this source).
let baseRev = 0

async function historyPage(params) {
    const limit = Math.min(5000, Number(params.get('limit') || 1600))
    const before = params.has('before') ? Number(params.get('before')) : null
    const after = params.has('after') ? Number(params.get('after')) : null
    // Coverage runs serve an aligned per-tf grid (never shared mutable state).
    const dataset = control.tfGrid ? gridDataset(params.get('tf') || '1m') : globalThis.__dataset()
    let rows, moreBefore, moreAfter
    if (after != null) {
        const start = dataset.findIndex(b => b.time > after)
        rows = start < 0 ? [] : dataset.slice(start, start + limit)
        moreBefore = start > 0
        moreAfter = start >= 0 && start + limit < dataset.length
    } else {
        let end = dataset.length
        if (before != null) { end = dataset.findIndex(b => b.time >= before); if (end < 0) end = dataset.length }
        const start = Math.max(0, end - limit)
        rows = dataset.slice(start, end)
        moreBefore = start > 0
        moreAfter = end < dataset.length
    }
    // ethScale: a distinct synthetic ETH source (public fixture data only).
    if (control.ethScale && params.get('symbol') === 'ETH') rows = rows.map(b => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, k === 'time' || k === 'trades' || typeof v !== 'number' ? v : v * 0.05])))
    return { series: 'spot-v1', epoch: 1, bars: rows, has_more_before: moreBefore, has_more_after: moreAfter,
        oldest_time: rows[0]?.time ?? null, newest_time: rows.at(-1)?.time ?? null, realtime_enabled: true
    }
}

// ------------------------------------------------------------ test bridge
// Injected only into the served response, never into the repo assets.
const BRIDGE_CHART = `
const __calls = {}
const __series = new Set()
function __count(name) { __calls[name] = (__calls[name] || 0) + 1 }
function __wrapSeries(s) { __series.add(s); for (const n of ['setData', 'update', 'applyOptions']) { const real = s[n].bind(s); s[n] = (...a) => { __count(n); return real(...a) } } return s }
for (const n of ['addSeries', 'addCustomSeries']) { const real = chart[n].bind(chart); chart[n] = (...a) => { __count(n); return __wrapSeries(real(...a)) } }
{ const real = chart.removeSeries.bind(chart); chart.removeSeries = s => { __count('removeSeries'); __series.delete(s); return real(s) } }
{ const ts = chart.timeScale(); const real = ts.setVisibleLogicalRange.bind(ts); ts.setVisibleLogicalRange = r => { __count('setVisibleLogicalRange'); return real(r) } }
`
const BRIDGE_EXPOSE = `
{
const __setBars = setBars
const __setBarsMs = []
setBars = (...a) => { const t = performance.now(); try { return __setBars(...a) } finally { __setBarsMs.push(performance.now() - t) } }
const __longTasks = []
try { new PerformanceObserver(list => { for (const e of list.getEntries()) __longTasks.push({ start: e.startTime, duration: e.duration }) }).observe({ type: 'longtask' }) } catch {}
const __input = { mousedown: 0, mousemove: 0, wheel: 0, trusted: 0 }
for (const type of ['mousedown', 'mousemove', 'wheel']) chartEl.addEventListener(type, e => { __input[type]++; if (e.isTrusted) __input.trusted++ }, { capture: true, passive: true })
let __rec = null
function __frame(now) {
    if (!__rec) return
    if (__rec.last != null) __rec.intervals.push(now - __rec.last)
    __rec.last = now
    const range = currentChartRange()
    const vis = chart.timeScale().getVisibleRange()
    const n = page.bars.length
    if (range && n) {
        const from = Math.max(0, Math.ceil(range.from)), to = Math.min(n - 1, Math.floor(range.to))
        const covered = renderedWindow.start <= from && renderedWindow.start + renderedWindow.bars.length - 1 >= to
        if (!covered && !chartNeedsRender) __rec.coverageMisses++
        __rec.samples.push({ t: now, from: range.from, to: range.to, timeFrom: vis?.from ?? null, timeTo: vis?.to ?? null, start: renderedWindow.start, len: renderedWindow.bars.length, cached: n })
    }
    requestAnimationFrame(__frame)
}
let __hidden = null
Object.defineProperty(document, 'hidden', { configurable: true, get: () => __hidden ?? false })
globalThis.__cvd = {
    page, chart, elements,
    get window() { return { start: renderedWindow.start, length: renderedWindow.bars.length } },
    range: () => currentChartRange(),
    timeRange: () => chart.timeScale().getVisibleRange(),
    seriesCount: () => __series.size,
    loadMoreBefore: () => loadMoreBefore(),
    setRange: r => chart.timeScale().setVisibleLogicalRange(r),
    snapshot: () => ({ calls: { ...__calls }, setBarsMs: __setBarsMs.slice(), longTasks: __longTasks.slice(), input: { ...__input } }),
    reset() { for (const k of Object.keys(__calls)) delete __calls[k]; __setBarsMs.length = 0; __longTasks.length = 0; for (const k of Object.keys(__input)) __input[k] = 0 },
    startRecording() { __rec = { intervals: [], samples: [], coverageMisses: 0, last: null }; requestAnimationFrame(__frame) },
    stopRecording() { const r = __rec; __rec = null; return r },
    setHidden(value) { __hidden = value; document.dispatchEvent(new Event('visibilitychange')) },
    seriesData: () => [...__series].map(s => ({ type: s.seriesType(), visible: s.options().visible !== false, data: s.data() })),
    title: () => document.title,
    hovered: () => hoveredFlowTime,
    // Expected readouts for the CURRENT latest bar, via the app's own formatters.
    latestReadout: (bar = page.bars.at(-1)) => ({ time: bar?.time ?? null,
        panes: paneSummaryEls.map(el => paneSummaryText(registry.panes.find(p => p.id === el.dataset.paneSummary), bar)),
        quality: qualityDisplay(bar, useAggregateMode(), Date.now(), true, { exchange: exchangeSel.value, market: marketSel.value }).label }),
    hoveredReadout: () => hoveredFlowTime === null ? null : globalThis.__cvd.latestReadout(page.bars[barIndexByTime(page.bars, hoveredFlowTime)]),
    readout: () => ({ panes: paneSummaryEls.map(el => el.textContent), quality: qualityStateEl.textContent }),
    // Native crosshair witness: opaque crosshair label pixels (#2f80ed) on LWC's canvases.
    crosshairPixels: () => { let n = 0; for (const c of chartEl.querySelectorAll('canvas')) { if (!c.width || !c.height) continue
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
        for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && Math.abs(d[i] - 47) < 10 && Math.abs(d[i + 1] - 128) < 10 && Math.abs(d[i + 2] - 237) < 10) n++ } return n },
    // Registry change (pane removal/re-creation) through the app's own path.
    applyLocalSubset: keep => applyPluginDescriptors([...localRecords.values()].filter(r => !isBookRecord(r) && keep.includes(r.id)).map(r => r.descriptor)),
    pluginIds: () => [...localRecords.values()].filter(r => !isBookRecord(r)).map(r => r.id),
    seriesHandle: key => renderers.get(key)?.seriesHandle?.(),
    segmentedInfo: () => [...renderers.values()].filter(r => r.output.kind === "segmented_lines").map(r => ({ key: r.output.key, count: r.seriesCount(), entries: r.entries().map(e => ({ kind: e.kind, marker: e.marker, width: e.lineWidth, color: e.color, points: e.series.data().length })) })),
    value: (key, mode, time) => localValues.get(key + "|" + mode)?.get(time),
    settle: () => new Promise(r => { const t = () => localCompute && localCompute.idle() ? requestAnimationFrame(() => requestAnimationFrame(r)) : setTimeout(t, 20); t() }),
    localHost: () => localHost, localRecords: () => localRecords, localValues: () => localValues, localCompute: () => localCompute,
    faults: () => Object.fromEntries([...localRecords.keys()].map(id => [id, localCompute?.fault(id)]).filter(([, f]) => f)),
    registry: () => ({ plugins: registry.plugins.map(p => p.id), rejected: registry.rejected.map(p => ({ id: p.id, message: p.message })) }),
    epoch: () => baseEpoch,
    // Actual LWC series state per plugin (not app-level prefs).
    pluginSeries: id => [...renderers.values()].filter(r => r.output.pluginId === id).map(r => { const s = r.seriesHandle?.(); return { key: r.output.key, visible: !!s && s.options().visible !== false, points: s ? s.data().length : 0 } }),
}
}
`

function loadApp() {
    const source = fs.readFileSync(path.join(SRC, 'js/app.js'), 'utf8')
    const marker = 'const chart = mkChart(chartEl)'
    if (!source.includes(marker) || !/\ninit\(\)\s*$/.test(source)) throw new Error('app.js bridge anchors not found')
    return source.replace(marker, marker + '\n' + BRIDGE_CHART).replace(/\ninit\(\)\s*$/, '\n' + BRIDGE_EXPOSE + '\ninit()\n')
}

// ------------------------------------------------------------ loopback server
const sockets = new Set()
function wsSend(socket, text) {
    const payload = Buffer.from(text)
    let header
    if (payload.length < 126) header = Buffer.from([0x81, payload.length])
    else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2) }
    else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2) }
    socket.write(Buffer.concat([header, payload]))
}
function pushLive(bar) {
    control.livePushes++ // quiescence witness for indicator_menu reload controls
    const index = dataset.findIndex(b => b.time === bar.time)
    if (index >= 0) dataset[index] = bar
    else dataset.push(bar)
    const rev = ++baseRev
    for (const socket of sockets) wsSend(socket, JSON.stringify({ series: 'spot-v1', epoch: 1, action: 'append', rev, bar }))
}

const html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8')
const appSource = loadApp()
const INSTRUMENTS = JSON.parse(fs.readFileSync(new URL('./fixtures/usdc-producer-instruments.json', import.meta.url), 'utf8'))
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/meta') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ spot_series: 'spot-v1', contract_series: 'contracts-drb-v1', instruments: INSTRUMENTS, exchanges: [{ exchange: 'binance', markets: ['spot'], symbols: control.metaSymbols }] }))
        return
    }
    if (url.pathname === '/health') {
        const h = control.health, entry = { at: Date.now(), answeredAt: null }
        control.healthLog.push(entry)
        // Client-side disconnect (e.g. an AbortController timeout) is recorded
        // separately from the server finishing its own (leftover) processing.
        res.on('close', () => { if (!res.writableFinished) entry.clientClosedAt = Date.now() })
        // holdRows: rows frozen at HOLD start (a late answer carries stale state on purpose).
        const held = h?.holdRows
        if (h?.delayNextMs) { const d = h.delayNextMs; h.delayNextMs = 0; h.holdRows = undefined; entry.delayed = d; await new Promise(r => setTimeout(r, d)) }
        // Rows are captured at ANSWER time (a delayed answer carries the state of its own instant).
        const rows = held ?? h?.rows?.()
        entry.answeredAt = Date.now(); entry.rows = rows
        if (!h || h.status) { res.writeHead(h?.status || 404, { 'Cache-Control': 'no-store' }); res.end(); return }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ healthy: false, ready: true, pending_bars: 0, sources: rows }))
        return
    }
    if (url.pathname === '/history') {
        const entry = { at: Date.now(), before: url.searchParams.get('before'), after: url.searchParams.get('after'), limit: url.searchParams.get('limit'), tf: url.searchParams.get('tf') }
        control.requests.push(entry)
        if (entry.before && control.beforeDelayMs) await new Promise(r => setTimeout(r, control.beforeDelayMs))
        // holdInitial: a held INITIAL page keeps the app in its empty post-reset interval.
        if (!entry.before && !entry.after && control.holdInitial) { const h = control.holdInitial; h.held++; await h.promise }
        entry.answeredAt = Date.now()
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(await historyPage(url.searchParams)))
        return
    }
    const fault = control.assetFault
    if (url.pathname !== '/' && url.pathname !== '/favicon.ico') control.assets.push(req.url)
    if (fault && [].concat(fault.path).includes(url.pathname)) {
        if (fault.hold) await fault.hold
        if (fault.status) { res.writeHead(fault.status); res.end(); return }
        if (fault.delayMs) await new Promise(r => setTimeout(r, fault.delayMs))
    }
    let data, mime
    if (url.pathname === '/') { data = html; mime = 'text/html' }
    else if (url.pathname === '/js/app.js') { data = appSource; mime = 'text/javascript' }
    else {
        const file = path.resolve(SRC, '.' + decodeURIComponent(url.pathname))
        if (!file.startsWith(SRC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return }
        data = fs.readFileSync(file)
        mime = file.endsWith('.css') ? 'text/css' : /\.m?js$/.test(file) ? 'text/javascript' : 'application/octet-stream'
    }
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' })
    res.end(data)
})
server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    control.wsUpgrades++
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sockets.add(socket)
    socket.on('data', () => {}) // client pings are ignored
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => sockets.delete(socket))
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port

// ------------------------------------------------------------ CDP
const profileDir = fs.mkdtempSync(path.join(process.env.TMPDIR || (() => { throw new Error('TMPDIR must be set') })(), 'cvd-interaction-'))
const chrome = spawn(CHROMIUM, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run',
    '--disable-background-networking', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--window-size=${VIEW.width},${VIEW.height}`, '--remote-debugging-port=0', '--user-data-dir=' + profileDir, 'about:blank'],
{ stdio: ['ignore', 'ignore', 'pipe'] })
let socket
const errors = []
const sleep = ms => new Promise(r => setTimeout(r, ms))
let seq = 0
const pending = new Map()
let fileChooserHook = null // indicator_menu import-picker check (Page.fileChooserOpened)
function call(method, params = {}) {
    return new Promise((resolve, reject) => {
        const id = ++seq
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timeout')) }, 60000)
        pending.set(id, { resolve, reject, timer })
        socket.send(JSON.stringify({ id, method, params }))
    })
}
async function evaluate(expression) {
    const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 2000))
    return r.result.value
}
const frames = n => evaluate(`new Promise(r => { let k = ${n}; const f = () => --k <= 0 ? r(true) : requestAnimationFrame(f); requestAnimationFrame(f) })`)
async function waitFor(expression, timeout = 15000) {
    const deadline = Date.now() + timeout
    while (!(await evaluate(expression))) {
        if (Date.now() > deadline) throw new Error('timeout waiting for ' + expression)
        await sleep(25)
    }
}

// ------------------------------------------------------------ input helpers
let paneBox = null
async function drag(dx, steps = 30, stepMs = 16, between = null) {
    const y = paneBox.y + paneBox.height * 0.25
    let x = paneBox.x + paneBox.width / 2 - dx / 2
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    for (let i = 1; i <= steps; i++) {
        x += dx / steps
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 })
        if (between) await between(i)
        await sleep(stepMs)
    }
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}
async function wheel(deltaY, count, stepMs = 16) {
    const x = paneBox.x + paneBox.width * 0.6, y = paneBox.y + paneBox.height * 0.25
    for (let i = 0; i < count; i++) {
        await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
        await sleep(stepMs)
    }
}

// ------------------------------------------------------------ scenario setup
// Browser-local WASM (lane B): the app computes indicators itself from
// locally imported modules; the Node-side client above only supplies validated
// descriptors (expected ids/panes) and never produces displayed values. The REAL public
// CVD/Flow .wasm are imported once per profile through the trusted file input
// (DOM.setFileInputFiles) and enabled with trusted clicks; IndexedDB keeps
// them across navigations exactly like a user's browser.
const LOCAL_WASM = (process.env.CVD_LOCAL_WASM || '').split(',').filter(Boolean)
if (!LOCAL_WASM.length) throw new Error('CVD_LOCAL_WASM is required (comma-separated public cvd/flow .wasm paths)')
async function ensureLocalPlugins() {
    await waitFor(`!!__cvd.localCompute()`) // set together with the restored records and the menu
    const ids = runners.map(r => r.descriptor.id)
    if (!(await evaluate(`${JSON.stringify(ids)}.every(id => __cvd.localRecords().has(id))`))) {
        const { root } = await call('DOM.getDocument', { depth: -1 })
        for (const file of LOCAL_WASM) {
            const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId, selector: '.plugin-import-input' })
            const before = await evaluate('__cvd.localRecords().size')
            await call('DOM.setFileInputFiles', { nodeId, files: [file] })
            await waitFor(`__cvd.localRecords().size > ${before} || /already/.test(document.querySelector('.plugin-menu-notice')?.textContent ?? '')`)
        }
    }
    for (const id of ids) {
        if (await evaluate(`__cvd.localRecords().get(${JSON.stringify(id)}).enabled`)) continue
        if (await evaluate(`document.getElementById('plugin-menu').hidden`)) await evaluate(`document.querySelector('.plugin-menu-trigger').click()`)
        const p = await evaluate(`(() => { const b = document.querySelector('.plugin-menu-row[data-plugin=${JSON.stringify(id)}] input').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 } })()`)
        await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...p, button: 'left', buttons: 1, clickCount: 1 })
        await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...p, button: 'left', buttons: 0, clickCount: 1 })
    }
    if (!(await evaluate(`document.getElementById('plugin-menu').hidden`))) await evaluate(`document.querySelector('.plugin-menu-trigger').click()`)
    await waitFor(`${JSON.stringify(ids)}.every(id => [...__cvd.localValues().keys()].some(k => k.startsWith(id + '/'))) && __cvd.localCompute().idle()`, 30000)
}
const CACHE_TARGET = 16000
// Price + one pane per separate (indicator, pane_group) from real descriptors.
const EXPECTED_PANES = 1 + new Set(runners.flatMap(r => r.descriptor.outputs.filter(o => o.pane === 'separate' && !o.readout_only).map(o => `${r.descriptor.id}:${o.pane_group ?? o.key}`))).size
async function openPage() {
    resetDataset()
    control.health = null; control.healthLog.length = 0; control.metaSymbols = ['BTC']
    control.beforeDelayMs = 0
    control.holdInitial = null; control.ethScale = false
    control.assetFault = null
    control.requests.length = 0
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
    await waitFor(`!!globalThis.__cvd && __cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live'`)
    await ensureLocalPlugins()
    // Setup only: grow the cache through the real older-page path.
    for (let i = 0; i < 40 && (await evaluate('__cvd.page.bars.length')) < CACHE_TARGET; i++) {
        await sleep(320)
        await evaluate('__cvd.loadMoreBefore()')
    }
    await evaluate("__cvd.settle()") // setup: let browser-local recomputes of the grown cache land before measuring
    await frames(3)
    paneBox = await evaluate(`(() => { const r = __cvd.elements.chartEl.getBoundingClientRect(); const h = __cvd.chart.panes()[0].getHeight(); return { x: r.left, y: r.top, width: r.width - 70, height: h } })()`)
}
async function position(from, width = 180) {
    // Setup only. A far jump is clamped by LWC to the rendered window, so
    // repeat until the window has moved and the range is exact.
    for (let i = 0; i < 16; i++) {
        await evaluate(`__cvd.setRange({ from: ${from}, to: ${from + width} })`)
        await frames(4)
        await sleep(50)
        const range = await evaluate('__cvd.range()')
        if (Math.abs(range.from - from) < 0.5 && Math.abs(range.to - from - width) < 0.5) return
    }
    throw new Error(`could not position view at ${from}`)
}
async function measure(body) {
    await evaluate('__cvd.reset(); __cvd.startRecording()')
    const requestsBefore = control.requests.length
    const t = Date.now()
    const extra = await body()
    await frames(6)
    const rec = await evaluate('__cvd.stopRecording()')
    const snap = await evaluate('__cvd.snapshot()')
    return { wallMs: Date.now() - t, requests: control.requests.slice(requestsBefore), ...snap, frames: rec.intervals,
        coverageMisses: rec.coverageMisses, samples: rec.samples, extra }
}
const setDataCount = m => (m.calls.setData || 0)
const writeCount = m => ['setData', 'update', 'addSeries', 'addCustomSeries', 'removeSeries'].reduce((n, k) => n + (m.calls[k] || 0), 0)

// ------------------------------------------------------------ scenarios
// Warm-up coverage witnesses (core-app-gate COVERAGE inventory: run with the
// PUBLIC context-demanding fixture `ctxdemo` imported next to cvd/flow; never
// LEVELS). The served dataset is a per-tf grid (control.tfGrid) so 30m and
// 5m are real, aligned, time-spaced grids. The witness is FIXED by time: the
// initial page's oldest bar B (from the request log); everything older than B
// in the cache arrived only as the app's own warm-up pages.
const HAS_CTX = runners.some(r => r.descriptor.id === 'ctxdemo')
const COVERAGE = ['warmup_exposed_drag', 'tf_roundtrip_pending']
const TF_STEP = { '1m': 60, '5m': 300, '30m': 1800 }
const GRID_T0 = 1_699_999_200 // aligned to 1800 s
const gridCache = new Map()
function gridDataset(tf) {
    if (!gridCache.has(tf)) gridCache.set(tf, Array.from({ length: 12_000 }, (_, i) => ({ ...makeBar(i), time: GRID_T0 + i * TF_STEP[tf] })))
    return gridCache.get(tf)
}
async function openFresh() {
    resetDataset(); control.beforeDelayMs = 0; control.requests.length = 0; control.tfGrid = true
    await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
    await waitFor(`!!globalThis.__cvd && __cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live'`)
    await ensureLocalPlugins()
    await quiet()
    paneBox = await evaluate(`(() => { const r = __cvd.elements.chartEl.getBoundingClientRect(); const h = __cvd.chart.panes()[0].getHeight(); return { x: r.left, y: r.top, width: r.width - 70, height: h } })()`)
}
// Bounded semantic settlement: no history in flight, compute idle, cache stable.
// After a navigation live/bars can precede localCompute: absent counts as BUSY,
// so settlement still requires a published, idle compute (or fails at 30 s).
async function quiet(ms = 1500) {
    let last = -1, stableSince = Date.now()
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
        const s = await evaluate(`({ n: __cvd.page.bars.length, busy: __cvd.page.loadingOlder || __cvd.page.loadingNewer || !__cvd.localCompute()?.idle() })`)
        if (s.busy || s.n !== last) { last = s.n; stableSince = Date.now() }
        else if (Date.now() - stableSince > ms) { await evaluate('__cvd.settle()'); return }
        await sleep(50)
    }
    throw new Error('no semantic settlement in 30s')
}
async function setTf(tf) {
    await evaluate(`__cvd.elements.tfSel.value = '${tf}'; __cvd.elements.tfSel.onchange()`)
    // Exact new-tf stride (a 5m grid also passes a 1m modulo test).
    await waitFor(`__cvd.page.bars.length > 1 && __cvd.page.bars.every((b, i, a) => b.time % ${TF_STEP[tf]} === 0 && (i === 0 || b.time - a[i - 1].time === ${TF_STEP[tf]}))`, 30000)
}
// Semantic pending witness: an older/warm-up request of `tf` is in flight.
async function waitPending(tf, timeout = 15000) {
    const end = Date.now() + timeout
    for (;;) {
        const r = control.requests.find(q => q.before && q.tf === tf && q.answeredAt === undefined)
        if (r) return { ...r }
        if (Date.now() > end) throw new Error(`no pending ${tf} older request`)
        await sleep(20)
    }
}
// Boundary B: oldest bar of the latest initial (non-`before`) page of this tf.
function initialBoundary(tf) {
    const init = control.requests.filter(r => !r.before && !r.after && r.tf === tf).at(-1)
    if (!init) throw new Error(`no initial ${tf} request`)
    const ds = gridDataset(tf)
    return ds[Math.max(0, ds.length - Number(init.limit || 1600))].time
}
// Actual plotted points (series.data()) for one output key, by time.
const plotted = key => evaluate(`Object.fromEntries((__cvd.seriesHandle(${JSON.stringify(key)})?.data() ?? []).filter(p => Number.isFinite(p.value)).map(p => [p.time, p.value]))`)
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b))
// Trusted drag exposing warm-up rows left of B; asserts on the RENDERED
// series, store and DOM readout. Positioning failures throw (never swallowed).
async function exposeWarmup(tf) {
    const step = TF_STEP[tf], ds = gridDataset(tf), byTime = new Map(ds.map((b, i) => [b.time, { b, i }]))
    const B = initialBoundary(tf)
    const iB = await evaluate(`__cvd.page.bars.findIndex(b => b.time === ${B})`)
    const cached0 = await evaluate('__cvd.page.bars.length')
    if (!(iB > 400)) throw new Error(`warm-up not cached before boundary: iB=${iB} cached=${cached0}`)
    await position(iB + 10, 300)                      // setup: requested rows only, B just offscreen left
    const newer = await evaluate(`(() => { const out = {}; for (const b of __cvd.page.bars.slice(${iB}, ${iB + 180})) out[b.time] = ['cvd/cvd', 'flow/delta', 'ctxdemo/delta'].map(k => __cvd.value(k, 'source', b.time) ?? null); return out })()`)
    const reqBefore = control.requests.length
    await drag(1100, 16)                              // trusted input: expose warm-up rows (>=80 rows)
    await quiet()
    const r = await evaluate('__cvd.range()')
    const bars = await evaluate(`__cvd.page.bars.map(b => b.time)`)
    const lo = Math.max(0, Math.ceil(r.from)), hi = Math.min(bars.length - 1, Math.floor(r.to))
    const witness = bars.slice(lo, hi + 1).filter(t => t < B)
    const plot = { cvd: await plotted('cvd/cvd'), delta: await plotted('flow/delta') }
    const store = await evaluate(`(() => { const o = {}; for (const t of ${JSON.stringify(witness)}) o[t] = { cvd: __cvd.value('cvd/cvd', 'source', t) ?? null, delta: __cvd.value('flow/delta', 'source', t) ?? null, total: __cvd.value('flow/total', 'source', t) ?? null, buy_sell: __cvd.value('flow/buy_sell', 'source', t) ?? null, ctx: __cvd.value('ctxdemo/delta', 'source', t) ?? null }; return o })()`)
    const missing = { cvd_plot: [], delta_plot: [], cvd_store: [], delta_store: [], wrong: [] }
    let fragmented = 0, fragmentedGapOk = true, validTotalOk = true
    for (const t of witness) {
        const { b, i } = byTime.get(t)
        if (!(t in plot.cvd)) missing.cvd_plot.push(t); else if (!near(plot.cvd[t], b.cvd_usdt)) missing.wrong.push(['cvd', t])
        if (!(t in plot.delta)) missing.delta_plot.push(t); else if (!near(plot.delta[t], b.delta_usdt)) missing.wrong.push(['delta', t])
        if (store[t].cvd == null) missing.cvd_store.push(t)
        if (store[t].delta == null) missing.delta_store.push(t)
        if (i % 80 === 0) { fragmented++; if (store[t].total != null || store[t].buy_sell != null) fragmentedGapOk = false }
        else if (store[t].delta != null && !near(store[t].total, b.buy_volume_usdt + b.sell_volume_usdt)) validTotalOk = false
    }
    const span = l => l.length ? { count: l.length, from: l[0], to: l.at(-1) } : null
    // DOM readout of a hovered witness bar (actual pane-summary text).
    let readout = null
    if (witness.length) {
        const t = witness[Math.floor(witness.length / 2)], { b } = byTime.get(t)
        const x = await evaluate(`__cvd.chart.timeScale().timeToCoordinate(${t})`)
        if (x == null) throw new Error('witness bar has no coordinate')
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: paneBox.x + x, y: paneBox.y + paneBox.height / 2 })
        await frames(3)
        readout = await evaluate(`(async () => {
            const v = new URL(document.querySelector('script[type=module][src*="app.js"]').src).search
            const { readoutText } = await import('/js/chart.js' + v)
            const texts = [...document.querySelectorAll('[data-pane-summary]')].map(e => e.textContent)
            const want = { cvd: readoutText({ kind: 'line', label: 'CVD' }, ${b.cvd_usdt}), delta: readoutText({ kind: 'histogram', label: 'Delta' }, ${b.delta_usdt}),
                total: ${(witness.length && byTime.get(t).i % 80 !== 0) ? `readoutText({ kind: 'line', label: 'Total' }, ${b.buy_volume_usdt + b.sell_volume_usdt})` : 'null'}, missing: readoutText({ kind: 'line', label: 'CVD' }, undefined) }
            const all = texts.join(' | ')
            return { time: ${t}, texts, want, cvd_ok: all.includes(want.cvd), delta_ok: all.includes(want.delta), total_ok: !all.includes('Total') || want.total === null || all.includes(want.total), shows_missing: all.includes(want.missing) }
        })()`)
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
    }
    // Scope / leakage: every stored value is on a cached bar of THIS grid.
    const leak = await evaluate(`(() => { const ts = new Set(__cvd.page.bars.map(b => b.time)); let foreign = 0, offGrid = 0; for (const [, col] of __cvd.localValues()) for (const t of col.keys()) { if (!ts.has(t)) foreign++; if (t % ${step}) offGrid++ } return { foreign, offGrid } })()`)
    const newerAfter = await evaluate(`(() => { const out = {}; for (const t of ${JSON.stringify(Object.keys(newer).map(Number))}) out[t] = ['cvd/cvd', 'flow/delta', 'ctxdemo/delta'].map(k => __cvd.value(k, 'source', t) ?? null); return out })()`)
    const newerUnchanged = Object.keys(newer).length >= 150 && JSON.stringify(newer) === JSON.stringify(newerAfter) && Object.values(newer).every(v => v[0] != null && v[1] != null)
    // Bounded requests: settle again; offscreen warm-up must not request itself.
    const reqAfterDrag = control.requests.length
    await sleep(2500); await quiet()
    const extraIdle = control.requests.length - reqAfterDrag
    // Return right: the previously visible requested rows stay rendered.
    for (let k = 0; k < 2; k++) await drag(-700, 12)
    await quiet()
    const back = await evaluate('__cvd.range()')
    const plotBack = await plotted('cvd/cvd')
    const backTimes = bars.slice(Math.max(0, Math.ceil(back.from)), Math.min(bars.length, Math.floor(back.to) + 1))
    const backMissing = backTimes.filter(t => t >= B && !(t in plotBack)).length
    return { tf, B, iB, cached0, cachedAfter: bars.length, range: r, witnessCount: witness.length, witnessSpan: span(witness),
        missing: Object.fromEntries(Object.entries(missing).map(([k, v]) => [k, k === 'wrong' ? v.slice(0, 5) : span(v)])), wrongCount: missing.wrong.length,
        fragmented, fragmentedGapOk, validTotalOk, readout, leak, newerUnchanged, dragRequests: reqAfterDrag - reqBefore, extraIdle, backMissing,
        ctxPresent: witness.filter(t => store[t].ctx != null).length }
}
const coverageChecks = x => ({
    witness_nonempty: x.witnessCount >= 20,
    plotted_cvd_complete: x.missing.cvd_plot === null && x.wrongCount === 0,
    plotted_flow_delta_complete: x.missing.delta_plot === null,
    store_complete: x.missing.cvd_store === null && x.missing.delta_store === null,
    readout_cvd_delta: !!x.readout && x.readout.cvd_ok && x.readout.delta_ok && x.readout.total_ok && !x.readout.shows_missing,
    fragmented_gaps_kept: x.fragmented > 0 && x.fragmentedGapOk,
    valid_total_correct: x.validTotalOk,
    no_foreign_or_offgrid: x.leak.foreign === 0 && x.leak.offGrid === 0,
    newer_values_unchanged: x.newerUnchanged,
    bounded_requests: x.dragRequests <= 4 && x.extraIdle === 0,
    return_right_rendered: x.backMissing === 0,
})
const scenarios = {
    ...(HAS_CTX ? {
    async warmup_exposed_drag() {
        // User's case: 30m chart, drag left into rows that arrived as warm-up.
        const m = await measure(async () => { await setTf('30m'); await quiet(); return await exposeWarmup('30m') })
        return { m, checks: coverageChecks(m.extra) }
    },
    async tf_roundtrip_pending() {
        // Same-fix regression: 30m -> 5m (older/warm-up request held pending)
        // -> back to 30m, then the same 30m drag witness.
        const m = await measure(async () => {
            await setTf('30m'); await quiet()
            control.beforeDelayMs = 3000
            await setTf('5m')
            const pending = await waitPending('5m')       // 5m warm-up witnessed in flight
            await setTf('30m')
            const stillPending = control.requests.some(q => q.at === pending.at && q.tf === '5m' && q.answeredAt === undefined)
            control.beforeDelayMs = 0
            await quiet()
            await sleep(3200); await quiet()              // the held 5m answer lands after the switch
            const lateAnswered = control.requests.some(q => q.at === pending.at && q.tf === '5m' && q.answeredAt !== undefined)
            return { pending, stillPending, lateAnswered, ...(await exposeWarmup('30m')) }
        })
        const x = m.extra
        return { m, checks: { pending_5m_witnessed: !!x.pending && x.stillPending, stale_answer_landed: x.lateAnswered, ...coverageChecks(x) } }
    },
    } : {}),
    async source_reset_new_grid() {
        // Hidden series participate in LWC's unified time axis. Exercise real
        // reloads onto different synthetic grids, not only mock series arrays.
        const m = await measure(async () => {
            const flow = async mode => {
                await evaluate(`(() => { const e = document.querySelector('select[data-group="flow:flow"]'); e.value = '${mode}'; e.dispatchEvent(new Event('change')) })()`)
                await frames(3)
            }
            await flow('flow/buy_sell')
            await flow('flow/delta') // both representations have held the old grid
            const resets = []
            for (const [hidden, tf, step, mode] of [[false, '5m', 300, 'flow/delta'], [true, '15m', 900, 'flow/buy_sell']]) {
                await flow(mode)
                dataset = dataset.filter(b => b.time % step === 0)
                if (hidden) await evaluate('__cvd.setHidden(true)')
                const before = await evaluate('__cvd.snapshot().calls')
                await evaluate(`__cvd.elements.tfSel.value = '${tf}'; __cvd.elements.tfSel.onchange()`)
                const after = await evaluate('__cvd.snapshot().calls')
                if (hidden) await evaluate('__cvd.setHidden(false)')
                await frames(8)
                const state = await evaluate(`(() => {
                    const cache = new Set(__cvd.page.bars.map(b => b.time))
                    const all = __cvd.chart.panes().flatMap(p => p.getSeries())
                    const flow = __cvd.chart.panes().map(p => p.getSeries()).find(ss => ss.includes(__cvd.seriesHandle('flow/buy_sell')))
                    const inactive = flow.find(s => s.seriesType() === '${mode === 'flow/delta' ? 'Custom' : 'Histogram'}')
                    const last = __cvd.page.bars.at(-1)
                    const x = __cvd.chart.timeScale().timeToCoordinate(last.time)
                    return { panes: __cvd.chart.panes().length, cached: cache.size,
                        wrongGrid: [...cache].filter(t => t % ${step} !== 0),
                        foreignTimes: [...new Set(all.flatMap(s => s.data().map(p => p.time)).filter(t => !cache.has(t)))],
                        inactiveRows: inactive.data().length,
                        logicalLast: __cvd.chart.timeScale().coordinateToLogical(x), expectedLast: cache.size - 1 }
                })()`)
                resets.push({ hidden, tf, state, hiddenCallsUnchanged: !hidden || JSON.stringify(before) === JSON.stringify(after) })
            }
            return resets
        })
        return { m, checks: {
            different_grids: m.extra.every(x => x.state.cached > 0 && x.state.wrongGrid.length === 0),
            no_hidden_old_source_points: m.extra.every(x => x.state.foreignTimes.length === 0 && x.state.inactiveRows === 0),
            native_axis_matches_cache: m.extra.every(x => Number.isFinite(x.state.logicalLast) && Math.abs(x.state.logicalLast - x.state.expectedLast) < 1e-6),
            hidden_zero_chart_calls: m.extra.every(x => x.hiddenCallsUnchanged),
            panes_retained: m.extra.every(x => x.state.panes === EXPECTED_PANES),
        } }
    },
    async pane_contract() {
        // Stored plugin prefs are retained and saved in the current shape only;
        // no Strength pane exists.
        const m = await measure(async () => {
            const layout = await evaluate(`(() => ({
                panes: __cvd.chart.panes().length,
                strengthDom: document.querySelectorAll('#toggle-rd,#toggle-kd,#toggle-fd,#toggle-hd,#signal-state').length,
                labels: [...document.querySelectorAll('.pane-label')].length,
                bandSeries: __cvd.chart.panes()[0].getSeries().length,
                paneTypes: __cvd.chart.panes().map(p => p.getSeries().map(s => s.seriesType())),
                prefs: JSON.parse(localStorage.getItem('cvd_prefs_v1')),
                quality: document.getElementById('quality-state').textContent,
            }))()`)
            const flowSelect = value => evaluate(`(() => { const e = document.querySelector('select[data-group="flow:flow"]'); e.value = '${value}'; e.dispatchEvent(new Event('change')); return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))) })()`)
            const flowState = () => evaluate(`(() => { const s = __cvd.chart.panes().find(p => p.getSeries().includes(__cvd.seriesHandle('flow/buy_sell'))).getSeries(); const custom = s.find(x => x.seriesType() === 'Custom'); const hist = s.find(x => x.seriesType() === 'Histogram'); return { custom: custom?.options().visible, hist: hist?.options().visible, last: custom?.data().at(-1)?.values ?? null, delta: hist?.data().at(-1)?.value ?? null, summary: document.querySelector('[data-pane-summary="flow:flow"]').textContent } })()`)
            await flowSelect('flow/buy_sell')
            const buySell = await flowState()
            // Real toolbar export: the production handler's anchor (click intercepted
            // once) carries a PNG of the real LWC canvas whose Flow pane shows both colours.
            const exported = await evaluate(`(() => { let a = null; const orig = HTMLAnchorElement.prototype.click
                HTMLAnchorElement.prototype.click = function () { a = this }
                try { __cvd.elements.screenshotBtn.click() } finally { HTMLAnchorElement.prototype.click = orig }
                const c = __cvd.chart.takeScreenshot(), g = c.getContext('2d'), panes = __cvd.chart.panes()
                const i = panes.findIndex(p => p.getSeries().includes(__cvd.seriesHandle('flow/buy_sell')))
                const k = c.height / panes.reduce((n, p) => n + p.getHeight(), 0), y0 = Math.ceil((panes.slice(0, i).reduce((n, p) => n + p.getHeight(), 0) + 12) * k)
                const d = g.getImageData(0, y0, Math.max(1, c.width - Math.ceil(100 * k)), Math.max(1, Math.floor(panes[i].getHeight() * k) - 12)).data
                let green = 0, red = 0
                for (let j = 0; j < d.length; j += 4) { const r = d[j], gg = d[j + 1], b = d[j + 2]
                    if (gg > r * 1.25 && gg > b * 1.1 && gg > 90) green++; if (r > gg * 1.4 && r > b * 1.15 && r > 130) red++ }
                return { href: a ? a.href.slice(0, 40) : null, download: a?.download ?? null, green, red }
            })()`)
            await evaluate(`(() => { const e = __cvd.elements.aggToggle; e.checked = true; e.onchange(); return __cvd.settle() })()`)
            const agg = { ...(await flowState()), cvd: await evaluate(`__cvd.chart.panes()[1].getSeries()[0].data().at(-1).value`) }
            await evaluate(`(() => { const e = __cvd.elements.aggToggle; e.checked = false; e.onchange(); return __cvd.settle() })()`)
            await flowSelect('flow/delta')
            const delta = await flowState()
            const labelGeometry = await evaluate(`(() => { const top = document.querySelector('.plugin-pane-label[data-pane="flow:flow"]').getBoundingClientRect().top - __cvd.elements.chartEl.getBoundingClientRect().top; const panes = __cvd.chart.panes(); const i = panes.findIndex(p => p.getSeries().includes(__cvd.seriesHandle('flow/buy_sell'))); return { top, expected: panes.slice(0, i).reduce((a, p) => a + p.getHeight(), 0) + i } })()`)
            const savedPrefs = await evaluate(`JSON.parse(localStorage.getItem('cvd_prefs_v1'))`)
            return { layout, buySell, exported, agg, delta, labelGeometry, savedPrefs }
        })
        const x = m.extra
        const last = dataset.at(-1)
        return { m, checks: {
            panes_from_descriptors: x.layout.panes === EXPECTED_PANES && x.layout.labels === EXPECTED_PANES,
            no_strength_dom: x.layout.strengthDom === 0,
            prefs_retained: Object.keys(x.layout.prefs).sort().join() === 'exchange,market,plugins,showAgg,symbol,tf' && x.layout.prefs.plugins?.enabled?.levels === true && x.layout.prefs.plugins?.modes?.['flow:flow'] === 'flow/delta' && x.layout.prefs.tf === '1m',
            total_readout_both_modes: /· Total \d/.test(x.buySell.summary) && /· Total \d/.test(x.delta.summary),
            quality_badge: typeof x.layout.quality === 'string' && x.layout.quality.length > 0,
            buy_sell_visible: x.buySell.custom === true && x.buySell.hist === false && JSON.stringify(x.buySell.last) === JSON.stringify([last.buy_volume_usdt, 0, -last.sell_volume_usdt, 0]),
            screenshot_png_export: /^data:image\/png;base64,iVBORw0KGgo/.test(x.exported.href) && /^cvd-.+\.png$/.test(x.exported.download),
            buy_sell_rendered_colors: x.exported.green > 30 && x.exported.red > 30,
            agg_flow_and_cvd: JSON.stringify(x.agg.last) === JSON.stringify([last.agb, 0, -last.ags, 0]) && x.agg.cvd === last.ac,
            delta_restored: x.delta.hist === true && x.delta.custom === false && Math.abs(x.delta.delta - last.delta_usdt) < 1e-9,
            flow_label_on_third_pane: Math.abs(x.labelGeometry.top - x.labelGeometry.expected) < 16,
            prefs_saved_current_shape: Object.keys(x.savedPrefs).sort().join() === 'exchange,market,plugins,showAgg,symbol,tf' && x.savedPrefs.plugins.modes['flow:flow'] === 'flow/delta',
        } }
    },
    async cached_drag() {
        const cached = await evaluate('__cvd.page.bars.length')
        await position(cached - 2000)
        const before = await evaluate('__cvd.window')
        const m = await measure(() => drag(600))
        const after = await evaluate('__cvd.window')
        return { m, checks: {
            trusted_input: m.input.trusted > 20,
            moved: Math.abs(m.samples.at(-1).from - m.samples[0].from) > 50,
            no_setData: setDataCount(m) === 0,
            no_request: m.requests.length === 0,
            window_unchanged: before.start === after.start && before.length === after.length,
            coverage: m.coverageMisses === 0,
        } }
    },
    async cached_zoom() {
        const cached = await evaluate('__cvd.page.bars.length')
        await position(cached - 2000, 300)
        const before = await evaluate('__cvd.window')
        const m = await measure(async () => { await wheel(-100, 8); await wheel(100, 8) })
        const after = await evaluate('__cvd.window')
        const widths = m.samples.map(s => s.to - s.from)
        return { m, checks: {
            trusted_input: m.input.wheel >= 16 && m.input.trusted >= 16,
            zoomed: Math.max(...widths) - Math.min(...widths) > 30,
            no_setData: setDataCount(m) === 0,
            no_request: m.requests.length === 0,
            window_unchanged: before.start === after.start && before.length === after.length,
            coverage: m.coverageMisses === 0,
        } }
    },
    async crossing_buffer() {
        const cached = await evaluate('__cvd.page.bars.length')
        await position(cached - 2000)
        const w = await evaluate('__cvd.window')
        // Start just inside the render window's left margin, then drag older
        // far enough for one boundary crossing (not to the cache start).
        await position(w.start + 300)
        const before = await evaluate('({ window: __cvd.window, range: __cvd.range(), spacing: __cvd.chart.timeScale().width() / (__cvd.range().to - __cvd.range().from) })')
        const dx = 420
        if (process.env.CVD_CPU_PROFILE) { await call('Profiler.enable'); await call('Profiler.setSamplingInterval', { interval: 500 }); await call('Profiler.start') }
        const m = await measure(() => drag(dx, 20))
        if (process.env.CVD_CPU_PROFILE) { const { profile } = await call('Profiler.stop'); fs.writeFileSync(path.join(OUT, `crossing_buffer-${Date.now()}.cpuprofile`), JSON.stringify(profile)) }
        const after = await evaluate('({ window: __cvd.window, range: __cvd.range() })')
        let maxJump = 0
        for (let i = 1; i < m.samples.length; i++) maxJump = Math.max(maxJump, Math.abs(m.samples[i].from - m.samples[i - 1].from))
        // Dragging right by dx pixels moves the view dx / barSpacing bars older;
        // a re-render that lost the anchor would show up as extra shift.
        const expectedShift = -dx / before.spacing
        const actualShift = after.range.from - before.range.from
        m.extra = { maxPerFrameShiftBars: maxJump, expectedShift, actualShift, windowBefore: before.window, windowAfter: after.window }
        return { m, checks: {
            trusted_input: m.input.trusted > 15,
            window_changed: before.window.start !== after.window.start,
            no_request: m.requests.length === 0,
            coverage: m.coverageMisses === 0,
            // LWC starts a drag on the first pressed move (and may need a
            // small threshold), so up to two of the 20 steps are not scrolled.
            anchor_kept: Math.abs(actualShift - expectedShift) <= 2 * (dx / 20) / before.spacing + 1,
        } }
    },
    async crossing_newer() {
        // Mirror of crossing_buffer: start near the render window's right
        // margin and drag newer (left) across the boundary.
        const cached = await evaluate('__cvd.page.bars.length')
        await position(cached - 6000)
        const w = await evaluate('__cvd.window')
        await position(w.start + w.length - 480)
        const before = await evaluate('({ window: __cvd.window, range: __cvd.range(), spacing: __cvd.chart.timeScale().width() / (__cvd.range().to - __cvd.range().from) })')
        const dx = -420
        const m = await measure(() => drag(dx, 20))
        const after = await evaluate('({ window: __cvd.window, range: __cvd.range() })')
        const expectedShift = -dx / before.spacing
        const actualShift = after.range.from - before.range.from
        m.extra = { expectedShift, actualShift, windowBefore: before.window, windowAfter: after.window }
        return { m, checks: {
            trusted_input: m.input.trusted > 15,
            window_changed: before.window.start !== after.window.start,
            no_request: m.requests.length === 0,
            coverage: m.coverageMisses === 0,
            anchor_kept: Math.abs(actualShift - expectedShift) <= 2 * (Math.abs(dx) / 20) / before.spacing + 1,
        } }
    },
    async long_drag() {
        // Several consecutive older drags crossing multiple windows; each
        // gesture's displacement must match its pixel distance and the
        // visible time range must stay consistent with cache indices.
        const cached = await evaluate('__cvd.page.bars.length')
        await position(cached - 2000)
        const spacing = await evaluate('__cvd.chart.timeScale().width() / (__cvd.range().to - __cvd.range().from)')
        const dx = 1000, reps = 12
        const startWindow = await evaluate('__cvd.window')
        const shifts = []
        const m = await measure(async () => {
            for (let i = 0; i < reps; i++) {
                const r0 = await evaluate('__cvd.range().from')
                await drag(dx, 20)
                await frames(2)
                shifts.push((await evaluate('__cvd.range().from')) - r0)
            }
        })
        const endWindow = await evaluate('__cvd.window')
        // Visible time range must map to the same cache bars as the logical
        // range (global cache indices); bracket fractional edges by floor/ceil.
        const timeCheck = await evaluate(`(() => { const r = __cvd.range(), t = __cvd.timeRange(), b = __cvd.page.bars, n = b.length - 1; const at = i => b[Math.max(0, Math.min(n, i))].time; return { r, t, ok: !!t && t.from >= at(Math.floor(r.from)) && t.from <= at(Math.ceil(r.from)) && t.to >= at(Math.floor(r.to)) && t.to <= at(Math.ceil(r.to)) } })()`)
        const timeOk = timeCheck.ok
        const expected = -dx / spacing, tol = 2 * (dx / 20) / spacing + 1
        m.extra = { shifts, expected, startWindow, endWindow, timeCheck }
        return { m, checks: {
            trusted_input: m.input.trusted > 15 * reps,
            windows_moved: startWindow.start !== endWindow.start,
            no_request: m.requests.length === 0,
            coverage: m.coverageMisses === 0,
            anchor_kept_each: shifts.every(s => Math.abs(s - expected) <= tol),
            time_consistent: timeOk,
        } }
    },
    async wide_zoom_return() {
        const cached = await evaluate('__cvd.page.bars.length')
        await position(cached - 4000, 300)
        const before = await evaluate('__cvd.range()')
        const m = await measure(async () => { await wheel(300, 40); await frames(3); await wheel(-300, 40) })
        const widths = m.samples.map(s => s.to - s.from)
        m.extra = { maxWidth: Math.max(...widths), maxWindow: Math.max(...m.samples.map(s => s.len)) }
        return { m, checks: {
            trusted_input: m.input.wheel >= 80,
            window_enlarged: m.extra.maxWindow > 3200,
            coverage: m.coverageMisses === 0,
            // Zoom-out saturates at minBarSpacing, so the same number of
            // zoom-in events ends narrower than the start; require narrow again.
            zoomed_back_in: widths.at(-1) < 600,
        } }
    },
    async history_prepend_delayed() {
        // Not at reachedStart: the cache start is a real older-page boundary.
        await position(45, 180)
        control.beforeDelayMs = 1200
        const cachedBefore = await evaluate('__cvd.page.bars.length')
        let pendingDuringDrag = false
        const m = await measure(async () => {
            await drag(240, 15)
            // Keep dragging (cached) while the older page is delayed.
            await drag(-120, 15, 16, async () => { if (control.requests.some(r => r.before && !r.answeredAt)) pendingDuringDrag = true })
            await sleep(300)
            const settled = await evaluate('({ time: __cvd.timeRange(), length: __cvd.page.bars.length })')
            await waitFor(`__cvd.page.bars.length > ${cachedBefore}`, 6000)
            await frames(4)
            const afterPrepend = await evaluate('({ time: __cvd.timeRange(), length: __cvd.page.bars.length })')
            return { settled, afterPrepend }
        })
        control.beforeDelayMs = 0
        const { settled, afterPrepend } = m.extra
        return { m, checks: {
            trusted_input: m.input.trusted > 20,
            delayed_request: m.requests.some(r => r.before && r.answeredAt - r.at >= 1100),
            dragged_while_pending: pendingDuringDrag,
            not_loaded_before_answer: settled.length === cachedBefore,
            prepended: afterPrepend.length > cachedBefore,
            time_anchor_kept: settled.time.from === afterPrepend.time.from && settled.time.to === afterPrepend.time.to,
            coverage: m.coverageMisses === 0,
        } }
    },
    async realtime_while_history() {
        const cached = await evaluate('__cvd.page.bars.length')
        await position(cached - 3000)
        const range = await evaluate('__cvd.timeRange()')
        const last = dataset.at(-1)
        const pushed = []
        const m = await measure(async () => {
            await drag(200, 20, 16, async i => {
                if (i % 4) return
                const bar = { ...makeBar(TOTAL + pushed.length), time: last.time + STEP * (pushed.length + 1) }
                pushed.push(bar); pushLive(bar)
                pushLive({ ...bar, price_close: bar.price_close + 1 }) // same-time correction
            })
            await sleep(200)
        })
        const after = await evaluate('({ time: __cvd.timeRange(), newest: __cvd.page.newestTime, last: __cvd.page.bars.at(-1).price_close })')
        // Then go to live (setup-style) and verify the tail was not lost.
        await position(cached + pushed.length - 150, 160)
        const tail = await evaluate(`__cvd.seriesData()[0].data.slice(-3).map(p => ({ time: p.time, close: p.close }))`)
        const expect = pushed.at(-1)
        return { m, checks: {
            trusted_input: m.input.trusted > 15,
            cache_updated: after.newest === expect.time && after.last === expect.price_close + 1,
            not_pulled_to_live: after.time.to < last.time - STEP * 1000 && after.time.from < range.from,
            no_request: m.requests.every(r => !r.before),
            coverage: m.coverageMisses === 0,
            tail_rendered: tail.at(-1).time === expect.time && tail.at(-1).close === expect.price_close + 1,
        } }
    },
    // Startup: market data must not wait for the trusted WASM or the restore.
    // Both runtime modules are HELD (as good as hung) while candles, a live
    // append, the Agg toggle and a screenshot are exercised, then released:
    // the persisted plugins must fill from the bars already on the page.
    async startup_wasm_delayed() {
        const ids = runners.map(r => r.descriptor.id)
        await evaluate(`sessionStorage.setItem('cvd_keep_prefs', '1')`)
        const mode = await evaluate(`(() => { const s = document.querySelector('#pane-labels select'); if (!s) return null; s.value = s.options[s.options.length - 1].value; s.dispatchEvent(new Event('change')); return s.value })()`)
        const other = await evaluate(`(() => { const s = document.querySelector('#pane-labels select'); return s.options[0].value })()`)
        // Trusted runtime ops per Worker post, and intercepted screenshot downloads.
        const probe = await call('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
            const ops = globalThis.__ops = []; const real = Worker.prototype.postMessage
            Worker.prototype.postMessage = function (m, ...a) { if (m?.op) ops.push(m.op); return real.call(this, m, ...a) }
            globalThis.__downloads = []; HTMLAnchorElement.prototype.click = function () { __downloads.push([this.download, this.href.slice(0, 22), this.href.length]) } })()` })
        let release; const hold = new Promise(r => { release = r })
        control.assetFault = { path: ['/wasm-host/cvd_browser_coordinator.wasm', '/wasm-host/cvd_browser_host.wasm'], hold }
        control.assets.length = 0; control.requests.length = 0
        const ws0 = control.wsUpgrades, live = { ...makeBar(TOTAL + 1), time: dataset.at(-1).time + STEP }
        const candleTail = `__cvd.seriesData()[0].data.at(-1)?.time`
        const requests = () => ({ initial: control.requests.filter(r => !r.before && !r.after).length, older: control.requests.filter(r => r.before).length, all: control.requests.length, ws: control.wsUpgrades - ws0 })
        let x
        try {
            await call('Page.reload', {})
            await waitFor(`!!globalThis.__cvd && __cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live'`)
            pushLive(live)
            await waitFor(`${candleTail} === ${live.time}`)
            await evaluate(`(() => { const a = __cvd.elements.aggToggle; a.click(); document.getElementById('screenshot-btn').click() })()`)
            await frames(4)
            const before = await evaluate(`({ compute: __cvd.localCompute(), records: __cvd.localRecords().size, bars: __cvd.page.bars.length, candles: __cvd.seriesData()[0].data.length,
                badge: document.getElementById('plugin-state').textContent, trigger: !!document.querySelector('.plugin-menu-trigger'), range: __cvd.range(), downloads: __downloads, agg: __cvd.elements.aggToggle.checked, ops: __ops.length, title: document.title })`)
            const reqBefore = requests()
            const wasmHeld = control.assets.filter(u => u.includes('.wasm'))
            release()
            let filled = true
            try { await waitFor(`!!__cvd.localCompute() && __cvd.localCompute().idle() && ${JSON.stringify(ids)}.every(id => __cvd.pluginSeries(id).some(s => s.visible && s.points > 0))`, 20000) } catch { filled = false }
            await evaluate('__cvd.settle()'); await frames(4)
            const reqAfter = requests()
            const after = await evaluate(`({ range: __cvd.range(), panes: __cvd.chart.panes().length, select: document.querySelector('#pane-labels select')?.value,
                active: __cvd.seriesHandle(${JSON.stringify(mode)}).options().visible, inactive: __cvd.seriesHandle(${JSON.stringify(other)}).options().visible,
                badge: document.getElementById('plugin-state').textContent, trigger: document.querySelector('.plugin-menu-trigger')?.textContent, ops: __ops.slice(), faults: __cvd.faults(),
                cvd: __cvd.seriesHandle('cvd/cvd').data().filter(p => p.value !== undefined).map(p => [p.time, p.value]), bars: __cvd.page.bars.map(b => [b.time, b.ac]) })`)
            // The restored session is live: the next tick reaches the plugin series.
            const next = { ...makeBar(TOTAL + 2), time: live.time + STEP }
            pushLive(next)
            let ticks = true
            try { await waitFor(`__cvd.seriesHandle('cvd/cvd').data().at(-1)?.time === ${next.time}`) } catch { ticks = false }
            x = { mode, other, before, after, filled, ticks, reqBefore, reqAfter, wasmHeld, assets: control.assets.slice() }
        } finally {
            release(); control.assetFault = null
            await evaluate(`sessionStorage.removeItem('cvd_keep_prefs')`).catch(() => {})
            await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: probe.identifier })
        }
        const byTime = new Map(x.after.bars)
        const checks = {
            live_before_runtime: x.before.compute === null && x.before.records === 0 && x.before.ops === 0 && x.before.bars > 1000 && x.before.candles === x.before.bars && /· live$/.test(x.before.title),
            loading_is_reported: x.before.badge === 'Indicators loading…' && x.before.trigger === false,
            screenshot_before_runtime: x.before.downloads.length === 1 && x.before.downloads[0][1] === 'data:image/png;base64,' && x.before.downloads[0][2] > 10000,
            restored_filled: x.filled && Object.keys(x.after.faults).length === 0 && x.after.badge === '' && x.after.trigger?.includes(`· ${ids.length}`),
            // Aggregate was switched on before the runtime existed.
            restored_values_cover_all_bars: x.before.agg === true && x.after.cvd.length === x.after.bars.length && x.after.cvd.every(([t, v]) => near(v, byTime.get(t))) && x.after.cvd.at(-1)[0] === live.time,
            one_history_per_plugin: x.after.ops.filter(op => op === 1).length === ids.length,
            panes_and_saved_mode: x.after.panes === EXPECTED_PANES && x.after.select === x.mode && x.mode !== x.other && x.after.active === true && x.after.inactive === false,
            viewport_kept: Math.abs(x.before.range.from - x.after.range.from) < 1 && Math.abs(x.before.range.to - x.after.range.to) < 1,
            no_refetch: x.reqBefore.initial === 1 && x.reqBefore.ws === 1 && x.reqBefore.older === 0 && x.reqAfter.all === x.reqBefore.all && x.reqAfter.ws === 1,
            live_after_restore: x.ticks,
            both_runtime_modules_requested_together: x.wasmHeld.length === 2,
            // Each static URL is fetched once (the preloads are used) and versioned.
            static_urls_versioned_once: x.assets.length >= 11 && new Set(x.assets).size === x.assets.length - (x.assets.filter(u => u.includes('plugin-worker.js')).length - 1) && x.assets.every(u => /\?v=local-wasm-\d+$/.test(u)) && new Set(x.assets.map(u => u.split('?')[1])).size === 1,
        }
        delete x.after.cvd; delete x.after.bars
        return { m: { calls: {}, requests: [], setBarsMs: [], longTasks: [], frames: [], coverageMisses: null, wallMs: null, input: {}, extra: x }, checks }
    },
    async startup_wasm_failed() {
        // Each runtime module missing in turn: price stays live, the failure is
        // named, the saved packages survive and the next healthy load restores them.
        const ids = runners.map(r => r.descriptor.id)
        const x = {}, checks = {}
        for (const name of ['coordinator', 'host']) {
            control.assetFault = { path: `/wasm-host/cvd_browser_${name}.wasm`, status: 503 }
            control.requests.length = 0
            await call('Page.reload', {})
            await waitFor(`!!globalThis.__cvd && __cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live' && /issue/.test(document.getElementById('plugin-state').textContent)`)
            const live = { ...makeBar(dataset.length), time: dataset.at(-1).time + STEP }
            pushLive(live)
            let ticked = true
            try { await waitFor(`__cvd.seriesData()[0].data.at(-1)?.time === ${live.time}`) } catch { ticked = false }
            x[name] = { ticked, title: await evaluate(`document.getElementById('plugin-state').title`), trigger: await evaluate(`!!document.querySelector('.plugin-menu-trigger')`), initial: control.requests.filter(r => !r.before && !r.after).length }
            checks[`${name}_failure_keeps_price_live`] = ticked && x[name].initial === 1
            checks[`${name}_failure_reported`] = /Indicators unavailable: local plugin host unavailable/.test(x[name].title) && x[name].trigger
        }
        control.assetFault = null
        await call('Page.reload', {})
        let restored = true
        try { await waitFor(`!!globalThis.__cvd && !!__cvd.localCompute() && __cvd.localCompute().idle() && ${JSON.stringify(ids)}.every(id => __cvd.localRecords().get(id)?.enabled && __cvd.pluginSeries(id).some(s => s.visible && s.points > 0))`, 20000) } catch { restored = false }
        checks.packages_survive_and_restore = restored
        return { m: { calls: {}, requests: [], setBarsMs: [], longTasks: [], frames: [], coverageMisses: null, wallMs: null, input: {}, extra: x }, checks }
    },
    // Page-lifecycle regressions (audit P). SYNTHETIC visibility injection
    // (__cvd.setHidden / overridden document.hidden) in headless Chromium: this
    // is NOT Safari emulation or Safari acceptance. Worker work is observed by
    // counting real Worker.postMessage calls in the served app.
    async lifecycle_hidden_async_init() {
        // P-1: hidden while the trusted host wasm (async init) is still held.
        const probe = await call('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
            const p = globalThis.__wpm = { n: 0 }; const real = Worker.prototype.postMessage
            Worker.prototype.postMessage = function (...a) { p.n++; return real.apply(this, a) } })()` })
        const ids = runners.map(r => r.descriptor.id)
        await evaluate(`sessionStorage.setItem('cvd_keep_prefs', '1')`)
        control.assetFault = { path: '/wasm-host/cvd_browser_host.wasm', delayMs: 2500 }
        await call('Page.reload', {})
        let x
        try {
            await waitFor(`!!globalThis.__cvd && !!globalThis.__wpm`)
            const computeAtHide = await evaluate(`(__cvd.setHidden(true), __cvd.localCompute() === null)`)
            const pushes0 = control.livePushes
            await waitFor(`!!__cvd.localCompute() && __cvd.localRecords().size >= ${ids.length} && __cvd.page.bars.length > 0`, 20000)
            await sleep(1500)
            const hidden = await evaluate(`({ posts: __wpm.n, suspended: __cvd.localCompute().suspended(), faults: __cvd.faults() })`)
            await evaluate('__cvd.setHidden(false)')
            let filled = true
            try { await waitFor(`__cvd.localCompute().idle() && ${JSON.stringify(ids)}.every(id => __cvd.pluginSeries(id).some(s => s.visible && s.points > 0))`, 30000) } catch { filled = false }
            const back = await evaluate(`({ posts: __wpm.n, suspended: __cvd.localCompute().suspended(), faults: __cvd.faults() })`)
            x = { computeAtHide, hidden, back, filled, livePushes: control.livePushes - pushes0 }
        } finally {
            control.assetFault = null
            await evaluate(`sessionStorage.removeItem('cvd_keep_prefs')`).catch(() => {})
            await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: probe.identifier })
        }
        return { m: { calls: {}, requests: [], setBarsMs: [], longTasks: [], frames: [], coverageMisses: null, wallMs: null, input: {}, extra: x }, checks: {
            hidden_before_driver_exists: x.computeAtHide === true,
            no_worker_work_hidden: x.hidden.posts === 0,
            driver_created_suspended: x.hidden.suspended === true,
            no_fault_hidden: Object.keys(x.hidden.faults).length === 0,
            return_fills_without_market_input: x.filled && x.back.posts > 0 && x.back.suspended === false && x.livePushes === 0,
            no_fault_after_return: Object.keys(x.back.faults).length === 0,
        } }
    },
    async lifecycle_away_inflight_return() {
        // Away while a Worker call is in flight, stay away past the 5000 ms
        // deadline, change scope while away, return on a quiet source.
        const probe = await evaluate(`(() => { const p = globalThis.__wpm = { n: 0 }; const real = Worker.prototype.postMessage
            Worker.prototype.__realPost ??= real; Worker.prototype.postMessage = function (...a) { p.n++; return Worker.prototype.__realPost.apply(this, a) }; return true })()`)
        const ids = runners.map(r => r.descriptor.id)
        const pushes0 = control.livePushes
        await evaluate(`(() => { const s = __cvd.elements.tfSel; s.value = '5m'; s.dispatchEvent(new Event('change')) })()`)
        const caught = await evaluate(`new Promise(r => { const t0 = performance.now(); const t = () => { const c = __cvd.localCompute()
            if (!c.idle()) { __cvd.setHidden(true); r(true) } else if (performance.now() - t0 > 10000) r(false); else setTimeout(t, 0) }; t() })`)
        const postsAtHide = await evaluate('__wpm.n')
        await sleep(6000) // > 5000 ms Worker deadline while away
        await evaluate(`(() => { const s = __cvd.elements.tfSel; s.value = '15m'; s.dispatchEvent(new Event('change')) })()`)
        await sleep(1500)
        const hidden = await evaluate(`({ posts: __wpm.n, suspended: __cvd.localCompute().suspended(), faults: __cvd.faults(), tf: __cvd.elements.tfSel.value })`)
        await evaluate('__cvd.setHidden(false)')
        let filled = true
        try { await waitFor(`__cvd.localCompute().idle() && ${JSON.stringify(ids)}.every(id => __cvd.pluginSeries(id).some(s => s.visible && s.points > 0))`, 30000) } catch { filled = false }
        await sleep(6000) // any stale deadline / late reply of the cancelled call would land here
        const back = await evaluate(`({ posts: __wpm.n, faults: __cvd.faults(), lastTime: __cvd.page.bars.at(-1).time,
            newest: [...__cvd.localValues().values()].filter(m => m.has(__cvd.page.bars.at(-1).time)).length })`)
        await evaluate(`(() => { const s = __cvd.elements.tfSel; s.value = '1m'; s.dispatchEvent(new Event('change')) })()`)
        await waitFor(`__cvd.localCompute().idle()`, 30000).catch(() => {})
        const x = { probe, caught, postsAtHide, hidden, back, filled, livePushes: control.livePushes - pushes0 }
        return { m: { calls: {}, requests: [], setBarsMs: [], longTasks: [], frames: [], coverageMisses: null, wallMs: null, input: {}, extra: x }, checks: {
            hidden_with_call_in_flight: x.caught === true,
            no_worker_work_while_away: x.hidden.posts === x.postsAtHide,
            no_deadline_fault_while_away: Object.keys(x.hidden.faults).length === 0 && x.hidden.suspended === true,
            newest_scope_on_quiet_return: x.filled && x.hidden.tf === '15m' && x.back.newest > 0 && x.livePushes === 0,
            no_late_fault_after_return: Object.keys(x.back.faults).length === 0,
        } }
    },
    async hidden_resize_resume() {
        const cached = await evaluate('__cvd.page.bars.length')
        await position(cached - 170, 160)
        const last = dataset.at(-1)
        const m = await measure(async () => {
            const anchor = await evaluate('__cvd.timeRange()')
            await evaluate('__cvd.setHidden(true)')
            const titleBefore = await evaluate('__cvd.title()')
            await evaluate('__cvd.reset()')
            for (let i = 1; i <= 5; i++) { pushLive({ ...makeBar(TOTAL + i), time: last.time + STEP * i }); await sleep(30) }
            await call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: VIEW.deviceScaleFactor, mobile: false })
            await sleep(200)
            await waitFor(`__cvd.page.newestTime === ${last.time + STEP * 5}`)
            const hiddenSnap = await evaluate('__cvd.snapshot()')
            const titleHidden = await evaluate('__cvd.title()')
            await evaluate('__cvd.reset(); __cvd.setHidden(false)')
            await frames(6)
            const resumeSnap = await evaluate('__cvd.snapshot()')
            await call('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.deviceScaleFactor, mobile: false })
            await frames(4)
            const tail = await evaluate(`__cvd.seriesData()[0].data.at(-1).time`)
            return { anchor, titleBefore, titleHidden, hiddenWrites: writeCount(hiddenSnap), resumeSetBars: resumeSnap.setBarsMs.length, resumeSetBarsMs: resumeSnap.setBarsMs, tail }
        })
        const x = m.extra
        return { m, checks: {
            no_chart_writes_hidden: x.hiddenWrites === 0,
            title_refreshed_hidden: x.titleHidden !== x.titleBefore,
            one_resume_render: x.resumeSetBars === 1,
            tail_rendered: x.tail === last.time + STEP * 5,
        } }
    },
    async pane_label_resize() {
        // Container resizes (incl. short/wrapping toolbar and fractional DPR):
        // every pane label must sit on its real LWC pane at the FIRST frame
        // after the resize, the canvas must track the container, and label
        // layout writes per resize are counted (duplicate-work witness).
        const sizes = [[1100, 800, 1.5], [720, 420, 1.25], [1280, 560, 1], [VIEW.width, VIEW.height, VIEW.deviceScaleFactor]]
        await evaluate(`(() => { const el = __cvd.elements.paneLabels; globalThis.__labelWrites = 0; let last = el.style.gridTemplateRows
            new MutationObserver(() => { if (el.style.gridTemplateRows !== last) { last = el.style.gridTemplateRows; globalThis.__labelWrites++ } }).observe(el, { attributes: true, attributeFilter: ['style'] }) })()`)
        const geometry = () => evaluate(`(() => { const chartTop = __cvd.elements.chartEl.getBoundingClientRect(); const panes = __cvd.chart.panes()
            // Label rows are sized from pane heights (the grid omits the 1px separators).
            const tops = [...document.querySelectorAll('#pane-labels > *')].slice(0, panes.length).map(e => e.getBoundingClientRect().top)
            const labels = tops.map(t => t - tops[0])
            const expected = panes.map((p, i) => panes.slice(0, i).reduce((a, q) => a + q.getHeight(), 0))
            const sum = panes.reduce((a, p) => a + p.getHeight(), 0) + panes.length - 1 + __cvd.chart.timeScale().height()
            return { labels, expected, heights: panes.map(p => p.getHeight()), sum, chartH: chartTop.height, writes: globalThis.__labelWrites } })()`)
        const initial = await geometry() // startup distribution, before any resize
        const m = await measure(async () => {
            const out = []
            for (const [width, height, dpr] of sizes) {
                const w0 = await evaluate('globalThis.__labelWrites')
                await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false })
                await frames(1)
                const first = await geometry()
                await frames(3)
                const settled = await geometry()
                out.push({ width, height, dpr, first, settled, writes: settled.writes - w0 })
            }
            // Zero-size -> visible container (startup-like): labels follow once visible.
            const z0 = await evaluate('globalThis.__labelWrites')
            await evaluate(`__cvd.elements.chartEl.style.display = 'none'`); await frames(2)
            const collapsed = await evaluate(`(() => { const r = __cvd.elements.chartEl.getBoundingClientRect(); return { w: r.width, h: r.height, rows: __cvd.elements.paneLabels.style.gridTemplateRows } })()`)
            await evaluate(`__cvd.elements.chartEl.style.display = ''`); await frames(1)
            const zeroFirst = await geometry(); await frames(3)
            const zeroSettled = await geometry()
            out.push({ zero: true, collapsed, first: zeroFirst, settled: zeroSettled, writes: zeroSettled.writes - z0 })
            // Pane removal and re-creation through the registry path.
            const ids = await evaluate('__cvd.pluginIds()')
            await evaluate(`__cvd.applyLocalSubset(${JSON.stringify(ids.slice(0, 1))})`); await evaluate('__cvd.settle()'); await frames(3)
            const removed = await geometry()
            await evaluate(`__cvd.applyLocalSubset(${JSON.stringify(ids)})`); await evaluate('__cvd.settle()'); await frames(3)
            const restored = await geometry()
            return { sizes: out, removed, restored }
        })
        m.extra = { initial, ...m.extra }
        const sizesOut = m.extra.sizes
        const alignedN = (g, n) => g.labels.length === n && g.labels.every((t, i) => Math.abs(t - g.expected[i]) < 1.5) && Math.abs(g.sum - g.chartH) <= 4
        const removedPanes = m.extra.removed.expected.length
        const aligned = g => alignedN(g, EXPECTED_PANES)
        return { m, checks: {
            all_panes_labelled: sizesOut.every(x => x.settled.labels.length === EXPECTED_PANES),
            aligned_first_frame: sizesOut.every(x => aligned(x.first)),
            aligned_settled: sizesOut.every(x => aligned(x.settled)),
            canvas_tracks_container: sizesOut.every(x => Math.abs(x.settled.sum - x.settled.chartH) <= 4),
            bounded_label_writes: sizesOut.every(x => x.zero || (x.writes >= 1 && x.writes <= 2)),
            // Collapsed container really reached 0x0 and labels were not rewritten for it.
            zero_size_collapsed_then_restored: sizesOut.filter(x => x.zero).every(x => x.collapsed.w === 0 && x.collapsed.h === 0 && x.writes === 0 && x.settled.chartH > 0),
            // Startup distribution (exact heights are compared baseline-vs-candidate in the audit).
            initial_panes_sized: initial.heights.length === EXPECTED_PANES && initial.heights.every(h => h > 40),
            pane_removed_aligned: removedPanes < EXPECTED_PANES && alignedN(m.extra.removed, removedPanes),
            pane_restored_aligned: alignedN(m.extra.restored, EXPECTED_PANES),
        } }
    },
    async hover_reload_latest() {
        // A hover belongs to its dataset. With a REAL pointer resting on the
        // chart: mode toggle keeps the hovered bar; a SOURCE switch and a TF
        // reload (initial page deliberately held -> empty-data interval) show
        // the newly selected latest bar in every pane/quality readout until a
        // NEW pointer move; ordinary live appends keep the hover. The native
        // crosshair is observed on LWC's canvases (opaque label pixels).
        control.metaSymbols = ['BTC', 'ETH']; control.ethScale = true
        await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
        await waitFor(`!!globalThis.__cvd && __cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live'`)
        await ensureLocalPlugins(); await quiet()
        paneBox = await evaluate(`(() => { const r = __cvd.elements.chartEl.getBoundingClientRect(); const h = __cvd.chart.panes()[0].getHeight(); return { x: r.left, y: r.top, width: r.width - 70, height: h } })()`)
        const point = { x: paneBox.x + paneBox.width * 0.4, y: paneBox.y + paneBox.height * 0.5 }
        const move = async dx => { await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x + dx, y: point.y }); await frames(3) }
        const state = () => evaluate(`({ hovered: __cvd.hovered(), latest: __cvd.latestReadout(), hoveredBar: __cvd.hoveredReadout(), shown: __cvd.readout(), pixels: __cvd.crosshairPixels(), n: __cvd.page.bars.length })`)
        const showsLatest = st => st.hovered === null && st.n > 0 && JSON.stringify(st.shown) === JSON.stringify({ panes: st.latest.panes, quality: st.latest.quality })
        const held = async (change, ready) => {
            let release; control.holdInitial = { held: 0, promise: new Promise(r => { release = r }) }
            const h = control.holdInitial
            await evaluate(change)
            await waitFor(`__cvd.page.bars.length === 0`); await frames(4)
            const deadline = Date.now() + 15000
            while (!h.held && Date.now() < deadline) await sleep(20)
            const empty = { ...(await state()), held: h.held }
            control.holdInitial = null; release()
            await waitFor(ready); await quiet(); await frames(4)
            return { empty, filled: await state() }
        }
        const m = await measure(async () => {
            const out = {}
            await move(0); out.hovered = await state()
            await evaluate(`(() => { const e = __cvd.elements.aggToggle; e.checked = !e.checked; e.onchange(); return __cvd.settle() })()`); await frames(3)
            out.afterMode = await state()
            await evaluate(`(() => { const e = __cvd.elements.aggToggle; e.checked = !e.checked; e.onchange(); return __cvd.settle() })()`); await frames(3)
            out.beforeSource = await state()
            out.source = await held(`__cvd.elements.symbolSel.value = 'ETH'; void __cvd.elements.symbolSel.onchange()`,
                `__cvd.elements.symbolSel.value === 'ETH' && __cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live'`)
            await move(7); out.repointed = await state()
            out.beforeTf = out.repointed
            out.tf = await held(`__cvd.elements.tfSel.value = '5m'; void __cvd.elements.tfSel.onchange()`,
                `__cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live'`)
            await move(-7); out.repointedTf = await state()
            const last = dataset.at(-1)
            pushLive({ ...makeBar(TOTAL + 1), time: last.time + STEP })
            await waitFor(`__cvd.page.newestTime === ${last.time + STEP}`); await frames(4)
            out.live = await state()
            return out
        })
        const x = m.extra
        const sameReadout = (shown, r) => !!r && JSON.stringify(shown) === JSON.stringify({ panes: r.panes, quality: r.quality })
        // Hovered: visible native crosshair and every readout shows the hovered bar, not the latest.
        const hoverShown = st => st.hovered !== null && st.hovered !== st.latest.time && st.pixels > 0 && sameReadout(st.shown, st.hoveredBar) && !sameReadout(st.shown, st.latest)
        return { m, checks: {
            pointer_hovers_visible_crosshair: hoverShown(x.hovered),
            mode_keeps_hover: x.afterMode.hovered === x.hovered.hovered && x.afterMode.pixels > 0,
            source_empty_interval_held: x.source.empty.held >= 1 && x.source.empty.n === 0,
            source_empty_no_native_crosshair: x.beforeSource.pixels > 0 && x.source.empty.pixels === 0,
            source_shows_new_latest: showsLatest(x.source.filled) && x.source.filled.pixels === 0 && JSON.stringify(x.source.filled.latest.panes) !== JSON.stringify(x.beforeSource.latest.panes),
            new_pointer_hovers_again: hoverShown(x.repointed),
            tf_empty_interval_held: x.tf.empty.held >= 1 && x.tf.empty.n === 0,
            tf_empty_no_native_crosshair: x.beforeTf.pixels > 0 && x.tf.empty.pixels === 0,
            tf_shows_new_latest: showsLatest(x.tf.filled) && x.tf.filled.pixels === 0,
            new_pointer_after_tf: hoverShown(x.repointedTf),
            // A live append may shift the bar under the resting pointer; the hover itself persists.
            live_append_keeps_hover: hoverShown(x.live) && x.live.latest.time > x.repointedTf.latest.time,
        } }
    },
    async source_status() {
        // C: selected-source ingestion status from /health, independent of
        // page socket, per-bar quality (fixture bars carry none), hover and bars.
        const shots = path.join(OUT, 'source-status'); fs.mkdirSync(shots, { recursive: true })
        const shot = async name => { const r = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from(r.data, 'base64')); return name + '.png' }
        const x = { checks: {}, details: {}, screenshots: [] }, failures = []
        const check = (name, ok, detail) => { x.checks[name] = !!ok; x.details[name] = detail ?? null; if (!ok) failures.push(name + ' ' + JSON.stringify(detail ?? null).slice(0, 600)) }
        const row = (symbol, state, extra = {}) => ({ exchange: 'binance', market: 'spot', symbol, error: null, last_trade_ms: Date.now() - 1000,
            recovery: { state, attempts: 2, buffered_trades: 7, durable_cursor: '24738167', durable_from_ms: Date.UTC(2026, 9, 29, 0, 0), detail: 'DRB archive bridge', ...(extra.recovery || {}) }, ...(extra.top || {}) })
        const ui = () => evaluate(`({ source: document.getElementById('source-state').textContent, sourceTitle: document.getElementById('source-state').title, sourceState: document.getElementById('source-state').dataset.state,
            page: document.getElementById('status').textContent, quality: document.getElementById('quality-state').textContent,
            symbol: __cvd.elements.symbolSel.value, book: document.getElementById('book-panel').hidden })`)
        const chartState = () => evaluate(`({ n: __cvd.page.bars.length, last: JSON.stringify(__cvd.page.bars.at(-1)), range: JSON.stringify(__cvd.range()), price: JSON.stringify(__cvd.seriesData().filter(s => s.type === 'Candlestick' || s.type === 'Line').map(s => s.data.at(-1))) })`)
        const waitLabel = async (re, timeout = 12000) => { const src = re.source.replace(/\\/g, '\\\\').replace(/'/g, "\\'"); await waitFor(`new RegExp('${src}').test(document.getElementById('source-state').textContent)`, timeout); return ui() }
        const health = { rows: () => [row('BTC', 'needs_backfill'), row('ETH', 'live')] }
        // Two selectable symbols for the selection-change case (setup only).
        control.metaSymbols = ['BTC', 'ETH']; control.health = null
        // Real-timer/fetch instrumentation (no fakes): log every client /health
        // fetch start/end/abort and every firing of the 5 s source-poll interval.
        const probe = await call('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
            const log = globalThis.__srcProbe = { fetches: [], ticks: [], peak: 0, pending: 0 }
            const f = globalThis.fetch.bind(globalThis)
            globalThis.fetch = (input, init) => {
                if (!String(input).endsWith('/health')) return f(input, init)
                const e = { start: Date.now(), end: null, outcome: null, pendingAtStart: log.pending }
                log.fetches.push(e); log.pending++; log.peak = Math.max(log.peak, log.pending)
                const done = outcome => { if (e.end === null) { e.end = Date.now(); e.outcome = outcome; log.pending-- } }
                init?.signal?.addEventListener('abort', () => done('abort'))
                return f(input, init).then(r => r.clone().text().then(() => { done('ok'); return r }, err => { done(err?.name === 'AbortError' ? 'abort' : 'error'); throw err }), err => { done(err?.name === 'AbortError' ? 'abort' : 'error'); throw err })
            }
            const si = globalThis.setInterval.bind(globalThis)
            globalThis.setInterval = (fn, ms, ...a) => ms === 5000 ? si((...b) => { log.ticks.push({ at: Date.now(), pendingAtTick: log.pending, fetchesBefore: log.fetches.length }); return fn(...b) }, ms, ...a) : si(fn, ms, ...a)
        })()` })
        await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
        await waitFor(`!!globalThis.__cvd && __cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live'`)
        await quiet()
        // 1. Health failure / unknown never reads live.
        let u = await waitLabel(/^Source status unknown$/)
        check('health_failure_unknown_not_live', u.page === 'live' && u.source === 'Source status unknown' && u.sourceState === 'attention' && /Not treated as live/.test(u.sourceTitle), u)
        control.health = { rows: () => [row('BTC', 'live')], status: 503 }
        const n503 = control.healthLog.length; await waitFor(`true`); while (control.healthLog.length <= n503) await sleep(50); await sleep(300)
        u = await ui(); check('health_503_unknown_not_live', u.source === 'Source status unknown' && /HTTP 503/.test(u.sourceTitle), u)
        control.health = { rows: () => [row('BTC', 'mystery')] }
        const nOdd = control.healthLog.length; while (control.healthLog.length <= nOdd) await sleep(50); await sleep(300)
        u = await ui(); check('health_unknown_state_not_live', u.source === 'Source status unknown' && /mystery/.test(u.sourceTitle), u)
        const before = await chartState()
        await evaluate('__cvd.reset()')
        // 2. Page live + selected source needs_backfill with no per-bar quality.
        control.health = health
        u = await waitLabel(/^Source stopped · needs backfill$/)
        await shot('needs-backfill-desktop'); x.screenshots.push('needs-backfill-desktop.png')
        check('page_live_source_needs_backfill_no_quality', u.page === 'live' && u.quality === 'Quality unknown' && !/recovering/i.test(u.source) && /Not recovering/.test(u.sourceTitle), u)
        // 3. Historical hover (trusted pointer) keeps the source state.
        const hx = paneBox.x + paneBox.width * 0.2, hy = paneBox.y + paneBox.height * 0.5
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hx, y: hy })
        const nHover = control.healthLog.length; while (control.healthLog.length <= nHover + 1) await sleep(50); await sleep(300)
        u = await ui()
        const hovered = await evaluate('__cvd.elements.qualityStateEl.textContent')
        check('history_hover_missing_quality_keeps_source_state', u.source === 'Source stopped · needs backfill' && hovered === 'Quality unknown', { u, hovered })
        await shot('hover-history-needs-backfill'); x.screenshots.push('hover-history-needs-backfill.png')
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
        // 4. Recovering detail progresses without new chart bars.
        const t1 = Date.UTC(2026, 9, 29, 14, 5), t2 = Date.UTC(2026, 9, 29, 14, 7)
        control.health = { rows: () => [row('BTC', 'recovering', { top: { last_trade_ms: t1 } }), row('ETH', 'live')] }
        const r1 = await waitLabel(/^Source recovering · 14:05Z$/)
        control.health = { rows: () => [row('BTC', 'recovering', { top: { last_trade_ms: t2 }, recovery: { attempts: 3 } }), row('ETH', 'live')] }
        const r2 = await waitLabel(/^Source recovering · 14:07Z$/)
        await shot('recovering-desktop'); x.screenshots.push('recovering-desktop.png')
        const mid = await chartState(), writes = await evaluate('__cvd.snapshot().calls')
        check('recovering_progresses_without_new_bars', r1.sourceTitle !== r2.sourceTitle && /Attempts 3/.test(r2.sourceTitle) && /not a restart checkpoint/.test(r2.sourceTitle) && /\(in memory\)/.test(r2.sourceTitle) && !/durable cursor/i.test(r2.sourceTitle)
            && mid.n === before.n && mid.last === before.last && mid.price === before.price && mid.range === before.range && writeCount({ calls: writes }) === 0, { r1, r2, writes, before, mid })
        // 5. Recovery -> live.
        control.health = { rows: () => [row('BTC', 'live'), row('ETH', 'live')] }
        u = await waitLabel(/^Source live$/)
        check('recovery_to_live', u.sourceState === 'quiet' && u.page === 'live', u)
        // 6. Selection change with a delayed old-scope response: BTC stopped, ETH live.
        control.health = { rows: () => [row('BTC', 'needs_backfill'), row('ETH', 'live')] }
        await waitLabel(/^Source stopped · needs backfill$/)
        await evaluate(`window.__srcSeen = []; new MutationObserver(() => __srcSeen.push(document.getElementById('source-state').textContent)).observe(document.getElementById('source-state'), { childList: true, characterData: true, subtree: true })`)
        control.health.delayNextMs = 2500
        const nDelay = control.healthLog.length
        while (!(control.healthLog.length > nDelay && control.healthLog.at(-1).delayed)) await sleep(20)
        const delayed = control.healthLog.at(-1)
        await evaluate(`__cvd.elements.symbolSel.value = 'ETH'; __cvd.elements.symbolSel.onchange(); __srcSeen.push('SWITCH')`)
        u = await waitLabel(/^Source live$/)
        while (delayed.answeredAt === null) await sleep(50)
        await sleep(600); u = await ui()
        const seen = await evaluate('__srcSeen')
        const afterSwitch = seen.slice(seen.indexOf('SWITCH') + 1)
        check('selection_change_delayed_old_response_ignored', u.symbol === 'ETH' && u.source === 'Source live' && delayed.answeredAt > 0 && afterSwitch.length > 0 && !afterSwitch.some(t => /stopped/.test(t)) && afterSwitch[0] === 'Source checking…', { u, seen, delayedMs: delayed.delayed })
        // 7. Lifecycle: pagehide stops the one updater; pageshow renews it.
        await evaluate(`window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))`)
        const nHide = control.healthLog.length; await sleep(6500)
        const duringHide = control.healthLog.length - nHide
        control.health = { rows: () => [row('BTC', 'needs_backfill'), row('ETH', 'recovering', { top: { last_trade_ms: t2 } })] }
        await evaluate(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`)
        u = await waitLabel(/^Source recovering · 14:07Z$/, 3000)
        const nShow = control.healthLog.length; await sleep(5600)
        const perTick = control.healthLog.length - nShow
        check('lifecycle_pagehide_stops_pageshow_resumes', duringHide === 0 && u.symbol === 'ETH' && perTick >= 1 && perTick <= 2, { duringHide, perTick, u })
        const conc = control.healthLog.filter(e => e.answeredAt === null).length
        check('bounded_single_inflight', conc <= 1, { conc })
        // 7b. NON-VACUOUS concurrency: hold one real response 7 s (> 5 s poll period,
        // < 8 s deadline). A later real timer tick fires while it is pending and must
        // not start a second fetch; release, then progress resumes.
        control.health = { rows: () => [row('BTC', 'needs_backfill'), row('ETH', 'live')], holdRows: [row('BTC', 'needs_backfill'), row('ETH', 'live')], delayNextMs: 7000 }
        const nHold = control.healthLog.length
        while (!(control.healthLog.length > nHold && control.healthLog.at(-1).delayed)) await sleep(20)
        const holdEntry = control.healthLog.at(-1)
        const p0 = await evaluate('({ f: __srcProbe.fetches.length, t: __srcProbe.ticks.length, peak: __srcProbe.peak })')
        const holdFetchIdx = p0.f - 1
        await evaluate(`__srcProbe.peak = __srcProbe.pending`)
        while (holdEntry.answeredAt === null) await sleep(50)
        u = await waitLabel(/^Source live$/, 4000)
        await sleep(300)
        const p1 = await evaluate(`({ fetches: __srcProbe.fetches.slice(${holdFetchIdx}), ticks: __srcProbe.ticks.slice(${p0.t}), peak: __srcProbe.peak, pending: __srcProbe.pending })`)
        const hf = p1.fetches[0], ticksDuring = p1.ticks.filter(t => t.at > hf.start && t.at < hf.end)
        const startsDuring = p1.fetches.slice(1).filter(e => e.start < hf.end).length
        check('held_inflight_across_tick_single', hf.outcome === 'ok' && hf.end - hf.start >= 6500 && hf.end - hf.start < 8000 && holdEntry.clientClosedAt === undefined
            && ticksDuring.length >= 1 && ticksDuring.every(t => t.pendingAtTick === 1) && startsDuring === 0 && p1.peak === 1 && u.source === 'Source live',
            { held: hf, ticksDuring, startsDuring, peak: p1.peak, server: holdEntry, u })
        // 7c. TRUE timeout: hold 9 s (> 8 s production deadline) with STALE live rows.
        // Client must abort at ~8 s -> unknown/timeout; the late server answer at ~9 s
        // must not restore live; the next real poll reports the current state.
        control.health = { rows: () => [row('BTC', 'needs_backfill'), row('ETH', 'needs_backfill')] }
        await waitLabel(/^Source stopped · needs backfill$/)
        await evaluate(`window.__srcSeen2 = []; new MutationObserver(() => __srcSeen2.push([Date.now(), document.getElementById('source-state').textContent, document.getElementById('source-state').title])).observe(document.getElementById('source-state'), { childList: true, characterData: true, subtree: true, attributes: true })`)
        control.health.holdRows = [row('BTC', 'live'), row('ETH', 'live')]; control.health.delayNextMs = 9000
        const nTo = control.healthLog.length
        while (!(control.healthLog.length > nTo && control.healthLog.at(-1).delayed)) await sleep(20)
        const toEntry = control.healthLog.at(-1)
        const toIdx = (await evaluate('__srcProbe.fetches.length')) - 1
        const uTimeout = await waitLabel(/^Source status unknown$/, 9500)
        while (toEntry.answeredAt === null) await sleep(50)
        await sleep(400)
        const uLate = await ui()
        const uNext = await waitLabel(/^Source stopped · needs backfill$/, 7000)
        const tf = (await evaluate(`__srcProbe.fetches[${toIdx}]`)), seen2 = await evaluate('__srcSeen2')
        check('timeout_unknown_late_response_ignored', tf.outcome === 'abort' && tf.end - tf.start >= 7900 && tf.end - tf.start < 8900
            && /timeout/.test(uTimeout.sourceTitle) && toEntry.clientClosedAt > 0 && toEntry.answeredAt > tf.end && toEntry.rows?.[1]?.recovery?.state === 'live'
            && uLate.source === 'Source status unknown' && !seen2.some(s => s[1] === 'Source live') && uNext.source === 'Source stopped · needs backfill',
            { fetch: tf, server: { at: toEntry.at, clientClosedAt: toEntry.clientClosedAt, answeredAt: toEntry.answeredAt }, uTimeout, uLate, uNext, seen2 })
        await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: probe.identifier })
        // 8. Chart and book unchanged by status ticks (ETH reload re-fetched history; compare after it).
        const after = await chartState(); await sleep(5500); const after2 = await chartState()
        check('chart_and_book_unchanged_by_status', after.n === after2.n && after.last === after2.last && after.price === after2.price && after.range === after2.range && u.book === true, { after, after2 })
        // 9. Desktop + narrow viewport: badge fully visible, not clipped.
        const fit = () => evaluate(`(() => { const e = document.getElementById('source-state'), b = document.querySelector('.bar'); e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(), br = b.getBoundingClientRect()
            return { r: [r.left, r.top, r.right, r.bottom], bar: [br.left, br.top, br.right, br.bottom], vw: innerWidth, sw: e.scrollWidth, cw: e.clientWidth, text: e.textContent } })()`)
        const ok = f => f.r[0] >= 0 && f.r[2] <= f.vw + 0.5 && f.r[1] >= f.bar[1] - 0.5 && f.r[3] <= f.bar[3] + 0.5 && f.sw <= f.cw + 1
        const desk = await fit(); await shot('status-desktop'); x.screenshots.push('status-desktop.png')
        await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await frames(4)
        const narrow = await fit(); await shot('status-narrow'); x.screenshots.push('status-narrow.png')
        await call('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.deviceScaleFactor, mobile: false }); await frames(4)
        check('badge_visible_desktop_and_narrow', ok(desk) && ok(narrow), { desk, narrow })
        x.failures = failures
        fs.writeFileSync(path.join(shots, 'source-status-results.json'), JSON.stringify({ label: 'Headless Chromium, loopback /health fixture, assembled static tree.', ...x }, null, 1))
        if (failures.length) console.log('source_status failures:\n  ' + failures.join('\n  '))
        return { m: { calls: {}, requests: [], setBarsMs: [], longTasks: [], frames: [], coverageMisses: null, wallMs: null, input: {}, extra: x.details }, checks: x.checks }
    },
    async indicator_menu() {
        // Compact indicator multiselect, driven ONLY by trusted CDP pointer
        // and key input. Rows come only from REAL public plugin .wasm imported
        // locally and validated by the shipped host (no server discovery).
        const shots = path.join(OUT, 'indicator-menu')
        fs.mkdirSync(shots, { recursive: true })
        const shot = async name => { const r = await call('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from(r.data, 'base64')); return name + '.png' }
        const failures = []
        const check = (name, ok, detail) => { x.checks[name] = !!ok; if (!ok) failures.push(name + ' ' + JSON.stringify(detail ?? null).slice(0, 400)) }
        const x = { checks: {}, screenshots: [], details: {} }
        const S = `document.querySelector('#plugin-controls > button')`
        const state = () => evaluate(`(() => { const t = ${S}, p = document.getElementById('plugin-menu'), r = p.getBoundingClientRect()
            return { label: t.textContent.trim(), expanded: t.getAttribute('aria-expanded'), controls: t.getAttribute('aria-controls'), type: t.type,
                open: !p.hidden, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
                vw: innerWidth, vh: innerHeight, active: document.activeElement === t ? 'trigger' : (document.activeElement?.closest?.('[data-plugin]')?.dataset.plugin ?? document.activeElement?.tagName),
                rows: [...p.querySelectorAll('[data-plugin]')].map(l => ({ id: l.dataset.plugin, checked: l.querySelector('input').checked, disabled: l.querySelector('input').disabled, name: l.querySelector('.plugin-menu-name').textContent, meta: l.querySelector('.plugin-menu-meta').textContent, title: l.title })),
                empty: p.querySelector('[data-empty]')?.textContent ?? null, inBar: !!t.closest('.bar'), popupInBar: !!p.closest('.bar') } })()`)
        const center = async selector => evaluate(`(() => { const e = ${selector}; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
        const click = async (selector) => {
            const { x: cx, y: cy } = await center(selector)
            const hit = await evaluate(`(() => { const e = ${selector}, h = document.elementFromPoint(${cx}, ${cy}); return !!h && (e === h || e.contains(h) || (e.labels && [...e.labels].some(l => l.contains(h)))) })()`)
            if (!hit) throw new Error('trusted click target obscured: ' + selector)
            await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy })
            await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 })
            await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1 })
            await frames(2)
        }
        const key = async (k, code, vk, text, modifiers = 0) => {
            await call('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) })
            await call('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers })
            await frames(2)
        }
        const row = id => `document.querySelector('#plugin-menu [data-plugin="${id}"] input')`
        const realIds = discovery.indicators.map(e => e.id)
        const trusted = await evaluate(`(() => { globalThis.__menuTrusted = { n: 0, untrusted: 0 }; for (const t of ['pointerdown', 'click', 'keydown', 'change']) document.addEventListener(t, e => { __menuTrusted.n++; if (!e.isTrusted) __menuTrusted.untrusted++ }, true); return true })()`)

        // 1. default closed + count of enabled REAL plugins
        let s0 = await state()
        const enabled0 = s0.rows.filter(r => r.checked && !r.disabled).length
        check('default_closed', !s0.open && s0.expanded === 'false', s0)
        check('trigger_semantics', s0.type === 'button' && s0.controls === 'plugin-menu' && s0.inBar && !s0.popupInBar, s0)
        check('default_count', s0.label.includes(`Indicators · ${enabled0}`) && enabled0 === realIds.length, { label: s0.label, enabled0, realIds })
        check('real_rows_are_real_plugins', JSON.stringify(s0.rows.map(r => r.id)) === JSON.stringify(realIds) && s0.rows.every(r => r.title.includes(discovery.indicators.find(e => e.id === r.id).descriptor.version)), s0.rows)
        // Disclosure semantics: no menu/haspopup claims; labelled checkbox group.
        const sem = await evaluate(`(() => { const t = ${S}, p = document.getElementById('plugin-menu'), g = p.querySelector('[role="group"]')
            return { haspopup: t.getAttribute('aria-haspopup'), title: t.title, menuRoles: p.querySelectorAll('[role^="menu"]').length + (t.getAttribute('role') ? 1 : 0),
                group: !!g, groupLabel: g && document.getElementById(g.getAttribute('aria-labelledby'))?.textContent, boxes: p.querySelectorAll('input[type=checkbox]').length } })()`)
        check('disclosure_semantics', sem.haspopup === null && sem.menuRoles === 0 && sem.group && sem.groupLabel === 'Indicators' && sem.boxes === realIds.length, sem)
        check('tooltip_says_selected', /indicators selected/.test(sem.title) && !/shown/.test(sem.title), sem.title)
        // Import picker DOM config in the real app: no accept filter (iOS greys out .wasm
        // for accept=".wasm,application/wasm"), single file; then a trusted click on the
        // visible import button must request a native chooser (intercepted, cancelled).
        const pick = await evaluate(`(() => { const i = document.querySelector('.plugin-import-input'), b = document.querySelector('.plugin-import-btn')
            return i && { type: i.type, acceptProp: i.accept, acceptAttr: i.getAttribute('accept'), multiple: i.multiple, label: i.getAttribute('aria-label'), btn: b && b.textContent } })()`)
        check('import_picker_no_accept_single', !!pick && pick.type === 'file' && pick.acceptProp === '' && pick.acceptAttr === null && pick.multiple === false && /\.wasm/.test(pick.label ?? '') && /\.wasm/.test(pick.btn ?? ''), pick)
        {
            if (!(await state()).open) await click(S)
            const chooser = new Promise(res => { const t = setTimeout(() => res(null), 3000); fileChooserHook = e => { clearTimeout(t); res(e) } })
            await call('Page.setInterceptFileChooserDialog', { enabled: true })
            let ev = null
            try { await click(`document.querySelector('.plugin-import-btn')`); ev = await chooser }
            finally { fileChooserHook = null; await call('Page.setInterceptFileChooserDialog', { enabled: false }) }
            check('import_click_requests_single_chooser', !!ev && ev.mode === 'selectSingle', ev && { mode: ev.mode })
            x.details.importPicker = { dom: pick, chooser: ev && { mode: ev.mode } }
            if ((await state()).open) await key('Escape', 'Escape', 27)
        }
        // NORMAL state with REAL ready plugin rows.
        for (const scheme of ['dark', 'light']) {
            await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] }); await frames(4)
            await shot(`normal-closed-${scheme}`); x.screenshots.push(`normal-closed-${scheme}.png`)
            await click(S); const no = await state()
            check(`normal_open_real_rows_${scheme}`, no.open && JSON.stringify(no.rows.map(r => r.id)) === JSON.stringify(realIds) && no.rows.every(r => !r.disabled && r.checked), no.rows)
            await shot(`normal-open-${scheme}`); x.screenshots.push(`normal-open-${scheme}.png`)
            await click(S)
        }
        await call('Emulation.setEmulatedMedia', { features: [] }); await frames(2)

        // 2. repeated open/close with trusted clicks
        let cycles = 0
        for (let i = 0; i < 3; i++) {
            await click(S); const a = await state()
            await click(S); const b = await state()
            if (a.open && a.expanded === 'true' && !b.open && b.expanded === 'false') cycles++
        }
        check('repeated_open_close', cycles === 3, cycles)

        // 3. multiple selections while open: no reload/WS/viewport change
        const m = await measure(async () => {
            await click(S)
            const before = { time: await evaluate('__cvd.timeRange()'), logical: await evaluate('__cvd.range()'), requests: control.requests.length, ws: control.wsUpgrades, sockets: sockets.size }
            const visBefore = Object.fromEntries(await Promise.all(realIds.map(async id => [id, await evaluate(`__cvd.pluginSeries(${JSON.stringify(id)})`)])))
            for (const id of realIds) await click(row(id))
            const mid = await state()
            const visOff = Object.fromEntries(await Promise.all(realIds.map(async id => [id, await evaluate(`__cvd.pluginSeries(${JSON.stringify(id)})`)])))
            const panesOff = await evaluate('__cvd.chart.panes().length')
            await click(row(realIds[0]))
            const after = await state()
            await evaluate('__cvd.settle()') // re-enable recomputes in the plugin Worker (async)
            const visOn = await evaluate(`__cvd.pluginSeries(${JSON.stringify(realIds[0])})`)
            await sleep(400); await frames(4)
            const end = { time: await evaluate('__cvd.timeRange()'), logical: await evaluate('__cvd.range()'), requests: control.requests.length, ws: control.wsUpgrades, sockets: sockets.size }
            return { before, end, mid, after, visBefore, visOff, panesOff, visOn }
        })
        const t = m.extra
        check('stays_open_multi_select', t.mid.open && t.after.open, { mid: t.mid.open, after: t.after.open })
        check('all_unchecked_count_zero', t.mid.rows.every(r => !r.checked) && t.mid.label.includes('Indicators · 0'), t.mid)
        check('recheck_count_one', t.after.label.includes('Indicators · 1') && t.after.rows.find(r => r.id === realIds[0]).checked, t.after.label)
        check('real_series_visible_before', realIds.every(id => t.visBefore[id].some(s => s.visible && s.points > 0)), t.visBefore)
        // Unchecked indicators release their series AND panes (only price is left), not merely hide them.
        check('real_series_hidden_after_uncheck', realIds.every(id => t.visOff[id].length === 0) && t.panesOff === 1, { series: t.visOff, panes: t.panesOff })
        check('real_series_visible_after_recheck', t.visOn.some(s => s.visible && s.points > 0), t.visOn)
        check('time_range_unchanged', JSON.stringify(t.before.time) === JSON.stringify(t.end.time) && JSON.stringify(t.before.logical) === JSON.stringify(t.end.logical) && !(m.calls.setVisibleLogicalRange > 0), { before: t.before, end: t.end, calls: m.calls })
        check('no_history_or_ws_activity', t.end.requests === t.before.requests && t.end.ws === t.before.ws && t.end.sockets === t.before.sockets && m.requests.length === 0, { before: t.before, end: t.end })

        // 4. outside click closes; Escape closes and returns focus
        await click(`document.getElementById('chart')`)
        const outside = await state()
        check('outside_click_closes', !outside.open && outside.expanded === 'false', outside)
        await click(S)
        await click(row(realIds[1] ?? realIds[0])) // focus inside popup (toggles that row; reverted below)
        await key('Escape', 'Escape', 27)
        const esc = await state()
        check('escape_closes_focus_trigger', !esc.open && esc.active === 'trigger', esc)
        // keyboard: Space on trigger opens, Tab enters rows, Space toggles, stays open
        await key(' ', 'Space', 32, ' ')
        const spaceOpen = await state()
        await key('Tab', 'Tab', 9)
        const tabbed = await state()
        await key(' ', 'Space', 32, ' ')
        const spaced = await state()
        check('keyboard_space_tab', spaceOpen.open && tabbed.active === realIds[0] && spaced.open && spaced.rows[0].checked !== tabbed.rows[0].checked, { spaceOpen: spaceOpen.open, tabbed: tabbed.active, spaced: spaced.rows[0], before: tabbed.rows[0] })
        await key(' ', 'Space', 32, ' ') // restore
        await key('Escape', 'Escape', 27)
        await click(S); await click(row(realIds[1] ?? realIds[0])); await key('Escape', 'Escape', 27) // revert focus-click toggle

        // 4b. Keyboard traversal with trusted Tab / Shift+Tab. Neighbours are
        // computed from the live DOM (normal tab sequence around the trigger).
        const ACTIVE = `(() => { const a = document.activeElement; return a === ${S} ? 'trigger' : a?.closest?.('#plugin-menu [data-plugin]')?.dataset.plugin ?? (a?.id || a?.tagName) })()`
        const nbr = await evaluate(`(() => { const all = [...document.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')].filter(e => !e.disabled && e.tabIndex >= 0 && !e.closest('#plugin-menu') && e.getClientRects().length); const i = all.indexOf(${S}); const id = e => e ? (e.id || e.tagName) : null; return { prev: id(all[i - 1]), next: id(all[i + 1]) } })()`)
        const tab = (shift = false) => key('Tab', 'Tab', 9, null, shift ? 8 : 0)
        const focusTrigger = () => evaluate(`${S}.focus()`) // focus only; open/close stays trusted
        const travel = async () => {
            const steps = []
            await focusTrigger(); await key(' ', 'Space', 32, ' ')
            steps.push({ open: (await state()).open, at: await evaluate(ACTIVE) })
            for (let i = 0; i < 12; i++) { await tab(); const st = await state(); steps.push({ open: st.open, at: await evaluate(ACTIVE) }); if (!st.open) break }
            return steps
        }
        const kbm = await measure(async () => {
            const before = { time: await evaluate('__cvd.timeRange()'), logical: await evaluate('__cvd.range()'), requests: control.requests.length, ws: control.wsUpgrades }
            const r = {}
            const enabledIds = (await state()).rows.filter(q => !q.disabled).map(q => q.id)
            r.forward = await travel()
            // backward: into first row, Shift+Tab -> trigger (open), Shift+Tab -> prev control (closed)
            await focusTrigger(); await key(' ', 'Space', 32, ' '); await tab()
            const b0 = await evaluate(ACTIVE); await tab(true)
            const b1 = { at: await evaluate(ACTIVE), open: (await state()).open }; await tab(true)
            const b2 = { at: await evaluate(ACTIVE), open: (await state()).open }
            r.backward = { b0, b1, b2 }
            // pure keyboard traversal ends here: no fetch/WS/range change allowed
            r.end = { time: await evaluate('__cvd.timeRange()'), logical: await evaluate('__cvd.range()'), requests: control.requests.length, ws: control.wsUpgrades }
            r.enabledIds = enabledIds
            r.before = before
            return r
        })
        const kb = kbm.extra
        x.details.keyboard = { neighbours: nbr, ...kb }
        const path_ = steps => steps.map(q => q.at)
        check('kb_neighbours_known', !!nbr.prev && !!nbr.next, nbr)
        check('kb_forward_rows_then_next_control', JSON.stringify(path_(kb.forward).filter((v, i, a) => v !== a[i - 1])) === JSON.stringify(['trigger', ...kb.enabledIds, 'BUTTON', nbr.next]) /* each row: checkbox + its Remove/Params actions (same row id), then Import .wasm, then next control */ && kb.forward[0].open && !kb.forward.at(-1).open && kb.forward.slice(0, -1).every(q => q.open), kb.forward)
        check('kb_backward_first_to_trigger_to_prev', kb.backward.b0 === kb.enabledIds[0] && kb.backward.b1.at === 'trigger' && kb.backward.b1.open && kb.backward.b2.at === nbr.prev && !kb.backward.b2.open, kb.backward)
        check('kb_no_reload_range_kept', JSON.stringify(kb.before.time) === JSON.stringify(kb.end.time) && JSON.stringify(kb.before.logical) === JSON.stringify(kb.end.logical) && kb.end.requests === kb.before.requests && kb.end.ws === kb.before.ws, { before: kb.before, end: kb.end })

        // 5. persistence across reload (prefs as left: only realIds[0] on)
        const expected = (await state()).rows.map(r => [r.id, r.checked])
        await evaluate(`sessionStorage.setItem('cvd_keep_prefs', '1')`)
        // Bars/live do NOT imply the asynchronous local WASM restore (host +
        // coordinator fetch, IndexedDB records, worker load, recompute) has
        // published. Wait semantically, BOUNDED, for genuine output of every
        // persisted-enabled plugin; never re-enable/click (prefs stay as left).
        const onIds = expected.filter(e => e[1]).map(e => e[0])
        const RESTORE_BOUND_MS = 20000
        const seriesNow = async () => Object.fromEntries(await Promise.all(expected.map(async ([id]) => [id, await evaluate(`__cvd.pluginSeries(${JSON.stringify(id)})`)])))
        const reloadKeepingPrefs = async assetFault => {
            control.assetFault = assetFault
            await call('Page.reload', {})
            await waitFor(`!!globalThis.__cvd && __cvd.page.bars.length > 0 && document.getElementById('status').textContent === 'live' && !!__cvd.localCompute()`)
            await frames(4)
            const early = await seriesNow()
            const pushes0 = control.livePushes, reqs0 = control.requests.length
            const t0 = Date.now()
            let restored = true
            try { await waitFor(`(() => { const c = __cvd.localCompute(); return !!c && c.idle() && ${JSON.stringify(onIds)}.every(id => __cvd.pluginSeries(id).some(s => s.visible && s.points > 0)) })()`, RESTORE_BOUND_MS) } catch { restored = false }
            const waitedMs = Date.now() - t0
            // No new market data (live push / history request) may rescue the fill.
            const quiet = { livePushes: control.livePushes - pushes0, requests: control.requests.slice(reqs0) }
            await frames(2)
            return { early, restored, waitedMs, quiet, noNewMarket: quiet.livePushes === 0 && quiet.requests.length === 0 }
        }
        const main = await reloadKeepingPrefs(null)
        const reloaded = await state()
        check('prefs_survive_reload', JSON.stringify(reloaded.rows.map(r => [r.id, r.checked])) === JSON.stringify(expected) && !reloaded.open && reloaded.label.includes(`Indicators · ${expected.filter(e => e[1]).length}`), { expected, got: reloaded.rows })
        // Actual series state follows the persisted checkbox state per plugin.
        const afterReload = await seriesNow()
        const seriesMatch = after => expected.every(([id, on]) => on ? after[id].some(s => s.visible && s.points > 0) : after[id].every(s => !s.visible))
        check('reload_series_match_prefs', main.restored && main.noNewMarket && expected.some(e => !e[1]) && expected.every(([id, on]) => on ? afterReload[id].some(s => s.visible && s.points > 0) : afterReload[id].every(s => !s.visible)), { expected, afterReload, restored: main.restored, waitedMs: main.waitedMs, quiet: main.quiet })
        // Regression control (CI run 41013584705): a deterministically DELAYED
        // plugin Worker script (fetched only after bars/live) reproduces the observed live-but-0-points snapshot;
        // the enabled plugin must then fill on the same page with no input.
        const WORKER = '/wasm-host/plugin-worker.js'
        const delayed = await reloadKeepingPrefs({ path: WORKER, delayMs: 2500 })
        const delayedAfter = await seriesNow()
        const delayedRows = (await state()).rows.map(r => [r.id, r.checked])
        check('reload_delayed_restore_fills', onIds.length > 0 && onIds.every(id => delayed.early[id].length > 0 && delayed.early[id].some(s => s.visible) && delayed.early[id].every(s => s.points === 0)) && delayed.restored && delayed.noNewMarket && JSON.stringify(delayedRows) === JSON.stringify(expected) && expected.every(([id, on]) => on ? delayedAfter[id].some(s => s.visible && s.points > 0) : delayedAfter[id].every(s => !s.visible)), { early: delayed.early, after: delayedAfter, restored: delayed.restored, waitedMs: delayed.waitedMs, quiet: delayed.quiet })
        // Negative control: a permanently failed restore must NOT pass the
        // bounded wait (no zero-point acceptance, no unbounded hang).
        const broken = await reloadKeepingPrefs({ path: WORKER, status: 404 })
        check('reload_failed_restore_bounded_red', !broken.restored && broken.waitedMs >= RESTORE_BOUND_MS && broken.waitedMs < RESTORE_BOUND_MS + 5000, { restored: broken.restored, waitedMs: broken.waitedMs, early: broken.early })
        // Healthy reload (same persisted prefs) for the steps below.
        const healed = await reloadKeepingPrefs(null)
        const healedAfter = await seriesNow()
        const healedRows = (await state()).rows.map(r => [r.id, r.checked])
        check('reload_healthy_after_controls', healed.restored && healed.noNewMarket && JSON.stringify(healedRows) === JSON.stringify(expected) && seriesMatch(healedAfter), { waitedMs: healed.waitedMs, rows: healedRows, after: healedAfter, quiet: healed.quiet })
        x.details.reload = { boundMs: RESTORE_BOUND_MS, main, delayed: { ...delayed, after: delayedAfter }, broken, healed: { ...healed, after: healedAfter } }
        await evaluate(`sessionStorage.removeItem('cvd_keep_prefs')`)
        await evaluate(`__menuTrusted = { n: 0, untrusted: 0 }; for (const t of ['pointerdown', 'click', 'keydown', 'change']) document.addEventListener(t, e => { __menuTrusted.n++; if (!e.isTrusted) __menuTrusted.untrusted++ }, true)`)

        // 6. focused real row: Escape still closes and returns focus to the trigger
        await click(S)
        await click(row(realIds[0])); await click(row(realIds[0])) // focus a real row, state unchanged
        await key('Escape', 'Escape', 27)
        const recClosed = await state()
        check('escape_closes_from_focused_row', !recClosed.open && recClosed.active === 'trigger', recClosed.active)

        // 7. real rows per viewport/theme: in viewport, on top, legible, toolbar overflow kept
        const views = [['desktop', 1440, 900], ['narrow', 390, 844], ['short', 900, 420]]
        for (const [vname, w, h] of views) {
            await call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false })
            await frames(4)
            for (const scheme of ['dark', 'light']) {
                await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] })
                await frames(4)
                await click(S)
                const st = await state()
                const geo = await evaluate(`(() => { const p = document.getElementById('plugin-menu'), l = p.querySelector('.plugin-menu-list'), r = p.getBoundingClientRect()
                    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height - 4, 30))
                    const lum = c => { const v = c.match(/[\\d.]+/g).slice(0, 3).map(Number).map(n => { n /= 255; return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4 }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2] }
                    const fg = getComputedStyle(p.querySelector('.plugin-menu-name')).color, bg = getComputedStyle(p).backgroundColor
                    const [a, b] = [lum(fg), lum(bg)].sort((m, n) => n - m)
                    return { scrollable: l.scrollHeight > l.clientHeight, onTop: p.contains(hit), contrast: (a + 0.05) / (b + 0.05), fg, bg,
                        barOverflow: getComputedStyle(document.querySelector('.bar')).overflow, barMax: getComputedStyle(document.querySelector('.bar')).maxHeight } })()`)
                const inView = st.rect.left >= 0 && st.rect.top >= 0 && st.rect.right <= st.vw && st.rect.bottom <= st.vh && st.rect.height > 60
                const name = `${vname}-${scheme}`
                x.details[name] = { rect: st.rect, vw: st.vw, vh: st.vh, ...geo, open: st.open }
                check(`${name}_open_in_viewport`, st.open && inView, x.details[name])
                check(`${name}_not_clipped_on_top`, geo.onTop, x.details[name])
                check(`${name}_legible_contrast`, geo.contrast >= 4.5, x.details[name])
                check(`${name}_toolbar_overflow_kept`, geo.barOverflow === 'auto' && geo.barMax !== 'none', x.details[name])
                await shot(name); x.screenshots.push(name + '.png')
                await key('Escape', 'Escape', 27)
                const closed = await state()
                check(`${name}_escape_closed`, !closed.open && closed.active === 'trigger', closed.active)
            }
        }
        // Disabled indicators own no pane: the layout guards below need every real
        // indicator on. Select through the menu at an ordinary size,
        // and wait for each one's real output and pane before shrinking the viewport.
        const selectRows = async ids => {
            await call('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false })
            await frames(4)
            await click(S)
            for (const r of (await state()).rows) if (r.checked !== ids.includes(r.id)) await click(row(r.id))
            await key('Escape', 'Escape', 27)
            await waitFor(`__cvd.localCompute().idle() && ${JSON.stringify(realIds)}.every(id => { const s = __cvd.pluginSeries(id); return ${JSON.stringify(ids)}.includes(id) ? s.some(q => q.visible && q.points > 0) : s.length === 0 })`)
            await frames(4)
            return (await state()).rows.filter(r => r.checked).map(r => r.id)
        }
        const layoutIds = await selectRows(realIds)
        const layoutPanes = await evaluate('__cvd.chart.panes().length')
        check('layout_all_indicators_enabled', JSON.stringify(layoutIds) === JSON.stringify(realIds) && layoutPanes === EXPECTED_PANES, { layoutIds, layoutPanes })
        // short viewport: toolbar scroll repositions the open popup
        await call('Emulation.setDeviceMetricsOverride', { width: 520, height: 360, deviceScaleFactor: 1, mobile: false })
        await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
        await frames(4)
        await click(S)
        const pre = await state()
        const scrollRes = await evaluate(`(() => { const b = document.querySelector('.bar'); const t = ${S}; const before = t.getBoundingClientRect().bottom; b.scrollTop = b.scrollHeight; return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r({ scrollable: b.scrollHeight > b.clientHeight, moved: t.getBoundingClientRect().bottom - before })))) })()`)
        const post = await state()
        x.details.toolbar_scroll = { pre: pre.rect, post: post.rect, ...scrollRes }
        check('toolbar_scroll_reposition_in_viewport', post.open && post.rect.top >= 0 && post.rect.bottom <= post.vh && (scrollRes.moved === 0 || Math.abs(post.rect.top - pre.rect.top) > 0 || Math.abs(post.rect.bottom - pre.rect.bottom) > 0), x.details.toolbar_scroll)
        await shot('short-toolbar-scrolled'); x.screenshots.push('short-toolbar-scrolled.png')
        await key('Escape', 'Escape', 27)
        // Current-layout guards (successor of tests/browser-toolbar-layout.py).
        // Old intent -> assertion here (see review mapping):
        //  root never scrolls/overflows (x,y,sw,sh)        -> short/tiny_document_never_scrolls
        //  toolbar top visible, chart below toolbar        -> short_toolbar_and_chart_order
        //  chart >= CSS min height (derived, not literal)  -> short/tiny_chart_min_height
        //  chart inside #wrap, canvases inside chart       -> short_chart_contained
        //  panes readable >= pane control height + 16      -> short_panes_readable (panes from descriptors)
        //  trusted wheel at toolbar/chart gutter           -> short_wheel_never_scrolls_root
        //  every toolbar control reachable/hit             -> short_toolbar_controls_reachable
        //  every pane control reachable/hit (via #wrap)    -> short/tiny_pane_controls_reachable
        //  below combined minimum only #wrap scrolls       -> tiny_wrap_scrolls_internally
        const geom = `(() => { const r = e => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height } }
            const de = document.documentElement, bar = document.querySelector('.bar'), wrap = document.getElementById('wrap'), chart = document.getElementById('chart')
            const paneCtl = [...document.querySelectorAll('#pane-labels select, #pane-labels button, #pane-labels input')].filter(e => e.getClientRects().length)
            return { doc: { x: scrollX, y: scrollY, sw: de.scrollWidth, sh: de.scrollHeight, vw: innerWidth, vh: innerHeight },
                bar: r(bar), wrap: { ...r(wrap), scrollTop: wrap.scrollTop, sh: wrap.scrollHeight, ch: wrap.clientHeight }, chart: r(chart),
                chartMin: parseFloat(getComputedStyle(chart).minHeight), cssVar: getComputedStyle(de).getPropertyValue('--chart-min-height').trim(),
                canvases: [...chart.querySelectorAll('canvas')].filter(c => c.width > 0 && c.height > 0).map(r),
                panes: __cvd.chart.panes().map(p => p.getHeight()),
                paneCtlMax: Math.max(0, ...paneCtl.map(e => e.getBoundingClientRect().height)), paneCtl: paneCtl.length } })()`
        const docStill = d => Math.abs(d.x) <= 1 && Math.abs(d.y) <= 1 && d.sw <= d.vw + 1 && d.sh <= d.vh + 1
        // Pane controls (rendered from descriptors) reachable by #wrap-internal scrolling only.
        const paneReach = `(() => { const bad = []; let rootMoved = false
            for (const c of document.querySelectorAll('#pane-labels select, #pane-labels button, #pane-labels input')) { if (!c.getClientRects().length) continue
                c.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const b = c.getBoundingClientRect(), h = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
                if (Math.abs(scrollX) > 1 || Math.abs(scrollY) > 1) rootMoved = true
                if (b.top < 0 || b.bottom > innerHeight || b.left < 0 || b.right > innerWidth || !(h && (h === c || c.contains(h)))) bad.push(c.dataset.group || c.id || c.tagName) }
            const wrapTop = document.getElementById('wrap').scrollTop; document.getElementById('wrap').scrollTop = 0
            return { bad, rootMoved, wrapTop } })()`
        const layout = await evaluate(`(() => { const b = document.querySelector('.bar'), out = { unreachable: [] }
            for (const c of b.querySelectorAll('button,select,input:not([type=file]),label.toggle')) { if (!c.offsetParent) continue
                c.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = c.getBoundingClientRect(), br = b.getBoundingClientRect()
                const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
                if (r.bottom > innerHeight || r.top < Math.max(0, br.top) - 1 || r.left < 0 || r.right > innerWidth + 1 || !(h && (c === h || c.contains(h) || h.contains(c) || c.closest('label')?.contains(h)))) out.unreachable.push(c.id || c.className || c.tagName) }
            out.rootAfterToolbar = { x: scrollX, y: scrollY }; b.scrollTop = 0
            return out })()`)
        await frames(2)
        const g = await evaluate(geom)
        const paneShort = await evaluate(paneReach)
        // Trusted wheel at the toolbar gutter and chart edge must not move the root (chart range restored after).
        const range0 = await evaluate(`__cvd.range()`)
        for (const [wx, wy] of [[g.doc.vw - 3, Math.min(g.doc.vh - 2, g.bar.top + 3)], [g.doc.vw - 3, Math.min(g.doc.vh - 2, g.chart.top + 10)]]) {
            await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: wx, y: wy })
            await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: wx, y: wy, deltaX: 0, deltaY: 600 }); await sleep(60) }
        const wheelRoot = await evaluate(`({ x: scrollX, y: scrollY, sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, vw: innerWidth, vh: innerHeight })`)
        await evaluate(`(() => { document.querySelector('.bar').scrollTop = 0; document.getElementById('wrap').scrollTop = 0; scrollTo(0, 0); __cvd.setRange(${JSON.stringify(range0)}) })()`)
        x.details.short_layout = { ...layout, geometry: g, paneReach: paneShort, wheelRoot }
        check('short_document_never_scrolls', docStill(g.doc) && Math.abs(layout.rootAfterToolbar.x) <= 1 && Math.abs(layout.rootAfterToolbar.y) <= 1, { doc: g.doc, after: layout.rootAfterToolbar })
        check('short_toolbar_controls_reachable', layout.unreachable.length === 0, layout.unreachable)
        check('short_toolbar_and_chart_order', g.bar.top >= -1 && g.chart.top >= g.bar.bottom - 1, { bar: g.bar, chart: g.chart })
        check('short_chart_min_height', g.chartMin > 0 && g.cssVar === `${g.chartMin}px` && g.chart.height >= g.chartMin - 1, { min: g.chartMin, cssVar: g.cssVar, h: g.chart.height })
        check('short_chart_contained', g.canvases.length > 0 && g.chart.left >= g.wrap.left - 1 && g.chart.right <= g.wrap.right + 1 && g.chart.right <= g.doc.vw + 1
            && g.canvases.every(c => c.left >= g.chart.left - 1 && c.right <= g.chart.right + 1 && c.top >= g.chart.top - 1 && c.bottom <= g.chart.bottom + 1), { chart: g.chart, wrap: g.wrap, canvases: g.canvases })
        check('short_panes_readable', g.panes.length === EXPECTED_PANES && g.paneCtl > 0 && g.panes.every(h => h >= g.paneCtlMax + 16), { panes: g.panes, ctl: g.paneCtlMax, n: g.paneCtl })
        check('short_pane_controls_reachable', paneShort.bad.length === 0 && !paneShort.rootMoved, paneShort)
        check('short_wheel_never_scrolls_root', docStill(wheelRoot), wheelRoot)
        // Below the combined minimum only #wrap may scroll (chart keeps its minimum).
        await call('Emulation.setDeviceMetricsOverride', { width: 520, height: 240, deviceScaleFactor: 1, mobile: false })
        await frames(4)
        const tg = await evaluate(geom)
        const paneTiny = await evaluate(paneReach)
        // Trusted vertical swipe over the price plot centre must scroll #wrap, while a
        // price-axis touch keeps LWC vertical drags (axis scaling).
        const touch = (type, points) => call('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y, id: 0 })) })
        let touchDrag
        await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
        try {
            await frames(4)
            touchDrag = await evaluate(`(() => { document.getElementById('wrap').scrollTop = 0; scrollTo(0, 0)
                addEventListener('touchstart', e => { window.__touchTrusted = e.isTrusted }, { capture: true, passive: true, once: true })
                const c = document.getElementById('chart').getBoundingClientRect(), w = __cvd.chart.timeScale().width()
                const x = c.left + w / 2, y = c.top + __cvd.chart.panes()[0].getHeight() / 2
                return { x, y, axisX: c.left + w + 20, hit: document.elementFromPoint(x, y)?.tagName } })()`)
            const { x: px, y: py, axisX } = touchDrag
            await touch('touchStart', [[px, py]])
            for (let i = 1; i <= 10; i++) { await touch('touchMove', [[px, py - i * 10]]); await frames(2) }
            await touch('touchEnd', [])
            await frames(4)
            Object.assign(touchDrag, await evaluate(`({ trusted: window.__touchTrusted, wrapTop: document.getElementById('wrap').scrollTop, docX: scrollX, docY: scrollY })`))
            await evaluate(`document.getElementById('wrap').scrollTop = 0`)
            await frames(2)
            await touch('touchStart', [[axisX, py]])
            touchDrag.axisDrag = await evaluate('__cvd.chart.options().handleScroll.vertTouchDrag')
            await touch('touchEnd', [])
        } finally {
            await evaluate('delete window.__touchTrusted').catch(() => {})
            await call('Emulation.setTouchEmulationEnabled', { enabled: false })
            await frames(4)
        }
        await evaluate(`(() => { document.querySelector('.bar').scrollTop = 0; document.getElementById('wrap').scrollTop = 0; scrollTo(0, 0) })()`)
        x.details.tiny_layout = { geometry: tg, paneReach: paneTiny, touchDrag }
        check('tiny_document_never_scrolls', docStill(tg.doc) && tg.bar.top >= -1, tg.doc)
        check('tiny_chart_min_height', tg.chart.height >= tg.chartMin - 1, { min: tg.chartMin, h: tg.chart.height })
        check('tiny_wrap_scrolls_internally', tg.wrap.sh > tg.wrap.ch + 1 && paneTiny.wrapTop > 0, { wrap: tg.wrap, wrapTop: paneTiny.wrapTop })
        check('tiny_touch_drag_scrolls_wrap', touchDrag.hit === 'CANVAS' && touchDrag.trusted === true && touchDrag.wrapTop > 0
            && Math.abs(touchDrag.docX) <= 1 && Math.abs(touchDrag.docY) <= 1 && touchDrag.axisDrag === true, touchDrag)
        check('tiny_pane_controls_reachable', paneTiny.bad.length === 0 && !paneTiny.rootMoved, paneTiny)
        await call('Emulation.setDeviceMetricsOverride', { width: 520, height: 360, deviceScaleFactor: 1, mobile: false })
        await frames(4)
        await selectRows(onIds) // back to the persisted selection from step 5
        // Visual viewport (Chromium pinch-zoom via trusted CDP gesture): the
        // open popup must lie inside the VISIBLE region incl. its offset.
        // Real browser coverage in headless Chromium only (not Safari/iOS).
        await call('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false })
        await frames(4)
        await click(S)
        const tr0 = await evaluate(`(() => { const r = ${S}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.bottom + 120 } })()`)
        // Zoom the visual viewport (page scale) and pan it with trusted wheel
        // input; headless Chromium ignores synthesized mouse pinch gestures.
        let pinch = null
        try { await call('Emulation.setPageScaleFactor', { pageScaleFactor: 2.2 }) } catch (e) { pinch = String(e) }
        await frames(4)
        for (let i = 0; i < 3; i++) await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 300, y: 600, deltaX: 120, deltaY: 120 })
        await sleep(300); await frames(4)
        const vvr = await evaluate(`(() => { const v = visualViewport, r = document.getElementById('plugin-menu').getBoundingClientRect(); return { scale: v.scale, ox: v.offsetLeft, oy: v.offsetTop, w: v.width, h: v.height, open: !document.getElementById('plugin-menu').hidden, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } } })()`)
        x.details.visual_viewport = { pinchError: pinch, ...vvr }
        const inVisible = q => q.rect.left >= q.ox - 0.5 && q.rect.top >= q.oy - 0.5 && q.rect.right <= q.ox + q.w + 0.5 && q.rect.bottom <= q.oy + q.h + 0.5
        check('vv_pinch_zoom_applied', !pinch && vvr.scale > 1.5 && (vvr.ox > 0 || vvr.oy > 0), x.details.visual_viewport)
        check('vv_popup_inside_visible_region', vvr.open && inVisible(vvr), x.details.visual_viewport)
        await shot('visual-viewport-zoomed'); x.screenshots.push('visual-viewport-zoomed.png')
        await key('Escape', 'Escape', 27)
        await call('Emulation.resetPageScaleFactor', {}).catch(() => {}); await frames(3)
        await call('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.deviceScaleFactor, mobile: false })
        await call('Emulation.setEmulatedMedia', { features: [] })
        const tr = await evaluate('__menuTrusted')
        check('all_menu_input_trusted', trusted && tr.n > 0 && tr.untrusted === 0, tr)
        x.failures = failures
        fs.writeFileSync(path.join(shots, 'indicator-menu-results.json'), JSON.stringify({ label: 'Headless Chromium (not Safari). Rows cvd/flow-style ids come from REAL public .wasm validated by the shipped host; no synthetic discovery rows.', real_ids: realIds, ...x, toggle_measure: { requests: m.requests.length, calls: m.calls, before: t.before, end: t.end } }, null, 1))
        if (failures.length) console.log('indicator_menu failures:\n  ' + failures.join('\n  '))
        return { m, checks: x.checks }
    },
}

// ------------------------------------------------------------ stats
function summary(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
    const n = sorted.length
    if (!n) return { n: 0 }
    const q = p => sorted[Math.min(n - 1, Math.floor(p * (n - 1)))]
    const out = { n, median: q(0.5), max: sorted[n - 1] }
    // Only report tail percentiles with enough samples to mean something.
    if (n >= 100) out.p95 = q(0.95)
    if (n >= 1000) out.p99 = q(0.99)
    return out
}

let failed = false
const results = { label: 'SYNTHETIC loopback fixture, headless Chromium, real pinned LWC 5.3.0. RAF intervals are a frame-cadence proxy, NOT input-to-photon latency, FPS certification or Safari evidence.',
    static_root: SRC, profile: PROFILE, reps: REPS, viewport: VIEW, scenarios: {} }
const hard = setTimeout(() => { console.error('hard timeout'); chrome.kill('SIGKILL'); process.exit(3) }, Number(process.env.CVD_HARD_TIMEOUT_MIN || 90) * 60 * 1000)
try {
    const endpoint = await new Promise((resolve, reject) => {
        let buf = ''
        const timer = setTimeout(() => reject(new Error('Chromium endpoint timeout')), 15000)
        chrome.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(timer); resolve(m[1]) } })
        chrome.on('exit', c => reject(new Error('Chromium exited ' + c)))
    })
    const targets = await (await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json/list`)).json()
    socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
    socket.addEventListener('message', event => {
        const msg = JSON.parse(event.data)
        if (msg.id) {
            const p = pending.get(msg.id)
            if (p) { clearTimeout(p.timer); pending.delete(msg.id); msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result) }
        } else if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails)
        else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map(a => a.value ?? a.description).join(' '))
        else if (msg.method === 'Page.fileChooserOpened' && fileChooserHook) fileChooserHook(msg.params)
    })
    await call('Page.enable'); await call('Runtime.enable')
    await call('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.deviceScaleFactor, mobile: false })
    await call('Page.addScriptToEvaluateOnNewDocument', { source: `if (!sessionStorage.getItem('cvd_keep_prefs')) localStorage.setItem('cvd_prefs_v1', JSON.stringify({ exchange: 'binance', symbol: 'BTC', market: 'spot', tf: '1m', showAgg: false, plugins: { enabled: { levels: true }, modes: { 'flow:flow': 'flow/delta' } } }))` })
    const unknown = [...(ONLY ?? [])].filter(name => !(name in scenarios))
    if (unknown.length) throw new Error(`unknown CVD_SCENARIOS: ${unknown.join(',')}`)
    // The former server-transport scenarios (lifecycle_fences, history_coherence,
    // discovery_states) were removed; their names are now unknown and fail above.
    // Browser-boundary fences are asserted by tests/local-plugins.test.mjs and
    // tests/local-wasm-browser.mjs.
    // A requested scenario that does not exist (e.g. coverage without the
    // ctxdemo fixture) is a failure, never a silent skip.
    for (const name of ONLY ?? []) if (!scenarios[name]) { failed = true; console.log(`${name}: MISSING (not defined in this run)`) }
    for (const [name, run] of Object.entries(scenarios)) {
        if (ONLY && !ONLY.has(name)) continue
        const reps = []
        for (let rep = 0; rep < REPS; rep++) {
            if (COVERAGE.includes(name)) await openFresh(); else { control.tfGrid = false; await openPage() }
            let m, checks
            try {
                ({ m, checks } = await run())
            } catch (error) {
                // A scenario that cannot run is a failure, never a skip.
                const state = await evaluate('({ range: __cvd.range(), window: __cvd.window, cached: __cvd.page.bars.length, reachedStart: __cvd.page.reachedStart, loadingOlder: __cvd.page.loadingOlder })').catch(e => String(e))
                m = { calls: {}, requests: control.requests.slice(), setBarsMs: [], longTasks: [], frames: [], coverageMisses: null, wallMs: null, input: {}, extra: { error: String(error), state } }
                checks = { ran: false }
                console.log(name, 'ERROR', String(error), JSON.stringify(state), JSON.stringify(control.requests.slice(-3)))
            }
            if (process.env.CVD_CAPTURE_SCENARIO === name && rep === 0) {
                const shot = await call('Page.captureScreenshot', { format: 'png' })
                fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(shot.data, 'base64'))
                const segmented = await evaluate('__cvd.segmentedInfo()')
                fs.writeFileSync(path.join(OUT, 'segmented-contract.json'), JSON.stringify(segmented, null, 2))
            }
            const ok = Object.values(checks).every(Boolean)
            if (!ok) failed = true
            reps.push({ checks, ok, calls: m.calls, requests: m.requests.length, setBarsMs: m.setBarsMs, longTasks: m.longTasks.map(t => t.duration),
                frames: m.frames, coverageMisses: m.coverageMisses, wallMs: m.wallMs, input: m.input, extra: m.extra })
            console.log(`${name} #${rep + 1}: ${ok ? 'ok' : 'FAIL ' + JSON.stringify(checks)} setData=${m.calls.setData || 0} setBars=${m.setBarsMs.length} longTasks=${m.longTasks.length} maxLong=${Math.max(0, ...m.longTasks.map(t => t.duration)).toFixed(1)}`)
        }
        results.scenarios[name] = {
            all_ok: reps.every(r => r.ok),
            frame_interval_ms: summary(reps.flatMap(r => r.frames)),
            long_task_ms: summary(reps.flatMap(r => r.longTasks)),
            long_tasks_per_rep: reps.map(r => r.longTasks.length),
            setBars_ms: summary(reps.flatMap(r => r.setBarsMs)),
            setData_per_rep: reps.map(r => r.calls.setData || 0),
            series_add_remove_per_rep: reps.map(r => (r.calls.addSeries || 0) + (r.calls.addCustomSeries || 0) + (r.calls.removeSeries || 0)),
            reps,
        }
        fs.writeFileSync(path.join(OUT, 'interaction-results.json'), JSON.stringify({ ...results, errors }, null, 1))
    }
    if (errors.length) { failed = true; console.log('browser errors:', JSON.stringify(errors).slice(0, 2000)) }
    for (const [name, s] of Object.entries(results.scenarios)) {
        console.log(`SUMMARY ${name}: ok=${s.all_ok} frame=${JSON.stringify(s.frame_interval_ms)} long=${JSON.stringify(s.long_task_ms)} setBars=${JSON.stringify(s.setBars_ms)} setData/rep=${s.setData_per_rep.join(',')}`)
    }
    console.log(failed ? 'FAILED' : 'COMPLETE', path.join(OUT, 'interaction-results.json'))
} finally {
    clearTimeout(hard)
    socket?.close()
    for (const r of runners) r.close()
    // Shared bounded teardown: browser + owned helpers -> server/sockets -> profile.
    const cleanup = await teardown({ child: chrome, server, sockets, profileDir })
    results.cleanup = cleanup
    fs.mkdirSync(OUT, { recursive: true })
    fs.writeFileSync(path.join(OUT, 'interaction-results.json'), JSON.stringify({ ...results, errors }, null, 1))
    console.log('cleanup:', JSON.stringify(cleanup))
    if (!cleanup.ok) { failed = true; console.log('FAILED cleanup', path.join(OUT, 'interaction-results.json')) }
}
process.exitCode = failed ? 1 : 0
