#!/usr/bin/env node
// Opt-in real-Chrome runtime replay QA harness (not part of the default suite).
//
//   CVD_STATIC_ROOT=<assembled static root (with wasm-host/*.wasm)> \
//   CVD_PLUGIN_DIR=<dir with the 5 public cvd_indicator_*.wasm> \
//   node tests/runtime-replay-browser.mjs
//
// Env: CVD_CHROMIUM (default: macOS Google Chrome, else /usr/bin/chromium),
// CVD_REPLAY_OUT (results.json + screenshots; default $TMPDIR/cvd-runtime-replay),
// CVD_REPLAY_MOBILE=1 (extra 390x844 mobile viewport pass),
// CVD_REPLAY_SOAK=1 (extra ~150 s paced live soak: numeric updates of the
// latest bucket with a quality-only frame every 8th; no new buckets),
// CVD_REPLAY_EXPORT=1 (extra desktop + narrow HiDPI light passes over the PNGs
// the app exports: written to CVD_REPLAY_OUT, then checked on their pixels).
//
// Worker requests are counted per op (m.type 'compute' + m.op: 1 history,
// 2 live_init, 3 live_update, 4 book, 5 book_update) with exact UTF-8 body bytes. Bar-frame
// assertions use ops 1-3 only (the order book has its own /book stream).
// History "reloads" are page loads (initial + before); periodic `after`
// reconciliation and 1-row boundary probes are reported, not failed.
//
// Loopback only: synthetic Binance BTC spot 1m (/meta, /history, /ws, /book, /health)
// plus the served static root. Instrumentation (Worker.postMessage counts and
// approximate bytes, long tasks, synthetic document.hidden) is installed with
// Page.addScriptToEvaluateOnNewDocument; static files are served unmodified.
// Plugins are imported through the real <input type=file> and toggled with
// real CDP mouse input. Flow output is verified on actual screenshot pixels
// (histogram colours in the Flow pane + price-axis ink), not readouts.
// Prints every metric even when checks fail; exits non-zero on any FAIL.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { launchChromium } from './chromium-launch.mjs'
import { teardown } from './harness-teardown.mjs'
import { makeBars, qualityFor, qualityOnly, numericUpdate, historyPage, bookFrame, wsTextFrame, decodePng, parseColor, pixelCensus, diffCounters, cloneBytes, postKey, bodyBytes, opTotals, opBreakdown, historyKind, historyCounts, pageLoads, splitOlderPages, soakFrameKind, numericCheck, freshBar, applyBar, continuityErrors, makeMarket, historyComputePosts, BOOK_OPS, seriesFor, metaPayload, wireViolations, SERIES, SOURCE, EPOCH } from './runtime-replay-lib.mjs'
import { exportLayout, frameInk, depthBars, neutralInk } from './screenshot-export-lib.mjs'

const STATIC = process.env.CVD_STATIC_ROOT && path.resolve(process.env.CVD_STATIC_ROOT)
const PLUGINS = process.env.CVD_PLUGIN_DIR && path.resolve(process.env.CVD_PLUGIN_DIR)
if (!STATIC || !PLUGINS) { console.error('CVD_STATIC_ROOT and CVD_PLUGIN_DIR are required'); process.exit(2) }
const CHROME = process.env.CVD_CHROMIUM || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium')
const OUT = path.resolve(process.env.CVD_REPLAY_OUT || path.join(os.tmpdir(), 'cvd-runtime-replay'))
const MOBILE = process.env.CVD_REPLAY_MOBILE === '1'
const SOAK = process.env.CVD_REPLAY_SOAK === '1'
const EXPORT = process.env.CVD_REPLAY_EXPORT === '1'
fs.mkdirSync(OUT, { recursive: true })
const WASM = Object.fromEntries(['cvd', 'cvd_anchored', 'flow', 'example_range', 'orderbook'].map(n => [n, path.join(PLUGINS, `cvd_indicator_${n}.wasm`)]))
for (const f of [...Object.values(WASM), path.join(STATIC, 'index.html'), path.join(STATIC, 'wasm-host/cvd_browser_host.wasm')]) if (!fs.existsSync(f)) { console.error('missing ' + f); process.exit(2) }

const sleep = ms => new Promise(r => setTimeout(r, ms))
const checks = [], metrics = {}
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail: ok ? '' : String(detail).slice(0, 600) }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' :: ' + String(detail).slice(0, 600)}`) }
const metric = (name, v) => { metrics[name] = v; console.log(`METRIC ${name} ${JSON.stringify(v)}`) }

// ------------------------------------------------------------ synthetic market
const NOW = () => Date.now()
const END = Math.floor(Date.now() / 60000) * 60 - 60
// Each independent session gets its own fresh fixture (see freshMarket):
// soak mutations must not leak into later sessions' scaling.
let bars = makeMarket(END, NOW())
const freshMarket = () => { bars = makeMarket(END, NOW()) }
let rev = 0, bookSeq = 0, bookTimer = null, histStage = 'init'
const log = { wire: [], history: [], other404: [], wsUpgrades: 0, bookUpgrades: 0, bookFrames: 0, liveFrames: 0 }
// Export passes: quantities fixed and growing with distance from the spread, so
// bar widths are stable between frames and identify the scrolled rows.
let bookSteady = false
const nextBook = () => {
  const f = bookFrame(++bookSeq, Math.round(bars.at(-1).price_close))
  if (bookSteady) for (const side of [f.bids, f.asks]) side.forEach((l, i) => { l[1] = +(0.5 + i * 0.1).toFixed(3) })
  return f
}
const wsClients = new Set(), bookClients = new Set(), allSockets = new Set()
const send = (s, obj) => { try { s.write(wsTextFrame(JSON.stringify(obj))) } catch (_) {} }
function pushBar(bar) {
  applyBar(bars, bar)
  rev++; log.liveFrames++
  for (const s of wsClients) send(s, { series: SERIES, action: 'append', rev, bar, epoch: EPOCH })
}
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' }
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)) }
  if (url.pathname === '/meta') return json(metaPayload(['spot', 'usdm']))
  if (url.pathname === '/health') return json({ healthy: true, ready: true, pending_bars: 0, sources: [{ ...SOURCE, last_trade_ms: NOW(), recovery: { state: 'live' } }] })
  if (url.pathname === '/history') {
    log.wire.push(req.url)
    log.history.push({ at: Date.now(), stage: histStage, q: url.search, tf: url.searchParams.get('tf'), before: url.searchParams.get('before'), after: url.searchParams.get('after'), limit: url.searchParams.get('limit'), market: url.searchParams.get('market') })
    const mine = ['exchange', 'market', 'symbol'].every(k => url.searchParams.get(k) === SOURCE[k])
    const page = historyPage(mine ? bars : [], url.searchParams)
    page.series = seriesFor(url.searchParams.get('market'))
    return json(page)
  }
  let file = path.resolve(STATIC, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname))
  if (!file.startsWith(STATIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { log.other404.push(url.pathname); res.writeHead(404); return res.end() }
  const data = fs.readFileSync(file)
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(data)
})
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  log.wire.push(req.url)
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  allSockets.add(socket)
  const set = url.pathname === '/book' ? bookClients : wsClients
  if (url.pathname === '/book') log.bookUpgrades++; else log.wsUpgrades++
  set.add(socket)
  socket.on('data', () => {}); const drop = () => { set.delete(socket); allSockets.delete(socket) }
  socket.on('close', drop); socket.on('error', drop)
  if (url.pathname === '/book') { const f = nextBook(); log.bookFrames++; send(socket, f) }
})
bookTimer = setInterval(() => { if (!bookClients.size) return; const f = nextBook(); for (const s of bookClients) { log.bookFrames++; send(s, f) } }, 500)
const heartbeat = setInterval(() => { for (const s of wsClients) send(s, { type: 'heartbeat' }) }, 5000)
await new Promise(r => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port, BASE = `http://127.0.0.1:${PORT}`

// ------------------------------------------------------------ in-page instrumentation
const INSTRUMENT = `(() => {
  const cloneBytes = ${cloneBytes.toString()}
  const postKey = ${postKey.toString()}
  const bodyBytes = ${bodyBytes.toString()}
  const s = globalThis.__rr = { posts: 0, bytes: 0, body: 0, byType: {}, firstBarComputeAt: null, workers: 0, longTasks: 0, longMs: 0, longMax: 0, hiddenOverride: false }
  const RealWorker = globalThis.Worker
  globalThis.Worker = class extends RealWorker { constructor(...a) { super(...a); s.workers++ } }
  const post = RealWorker.prototype.postMessage
  RealWorker.prototype.postMessage = function (m, ...rest) {
    const n = cloneBytes(m), t = postKey(m), b = bodyBytes(m)
    s.posts++; s.bytes += n; s.body += b
    if (s.firstBarComputeAt == null && (t === 'op1' || t === 'op2' || t === 'op3')) s.firstBarComputeAt = Date.now()
    const e = s.byType[t] ??= { n: 0, bytes: 0, body: 0 }; e.n++; e.bytes += n; e.body += b
    return post.call(this, m, ...rest)
  }
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) { s.longTasks++; s.longMs += e.duration; s.longMax = Math.max(s.longMax, e.duration) } }).observe({ type: 'longtask', buffered: true }) } catch (_) {}
  // Synthetic visibility (headless has no real tab switch): NOT Safari evidence.
  let hid = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hid })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hid ? 'hidden' : 'visible' })
  s.setHidden = v => { hid = !!v; s.hiddenOverride = hid; document.dispatchEvent(new Event('visibilitychange')) }
})()`

// ------------------------------------------------------------ browser session
const external = []
async function openSession(tag, viewport = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, chromeArgs = []) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cvd-replay-'))
  const { child, promise } = launchChromium({ bin: CHROME, profile, budgetMs: 30000, extraArgs: ['--window-size=1440,900', '--disable-background-networking', '--hide-scrollbars', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', ...chromeArgs] })
  const S = { tag, child, profile, exceptions: [], console: [] }
  try {
    const info = await promise
    const targets = await (await fetch(info.httpBase + '/json/list')).json()
    const ws = S.ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
    await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }) })
    const pending = new Map(); let id = 0
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data)
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
      if (m.method === 'Runtime.exceptionThrown') S.exceptions.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300))
      if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) S.console.push(m.params.type + ' ' + JSON.stringify(m.params.args.map(a => a.value ?? a.description)).slice(0, 300))
      if (m.method === 'Network.requestWillBeSent') { try { const u = new URL(m.params.request.url); if (/^(https?|wss?):$/.test(u.protocol) && u.host !== `127.0.0.1:${PORT}`) external.push(u.href) } catch (_) {} }
    })
    S.call = (method, params = {}) => new Promise((res, rej) => {
      const i = ++id; const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' timeout')) }, 60000)
      pending.set(i, m => { clearTimeout(t); m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result) })
      ws.send(JSON.stringify({ id: i, method, params }))
    })
    S.evaluate = async expr => { const r = await S.call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value }
    S.waitFor = async (expr, ms = 30000) => { const end = Date.now() + ms; for (;;) { try { if (await S.evaluate(expr)) return true } catch (_) {} if (Date.now() > end) throw new Error(`timeout ${ms}ms: ${expr.slice(0, 200)}`); await sleep(50) } }
    for (const d of ['Runtime', 'Network', 'Page', 'DOM']) await S.call(d + '.enable')
    await S.call('Page.addScriptToEvaluateOnNewDocument', { source: INSTRUMENT })
    await S.call('Emulation.setDeviceMetricsOverride', viewport)
    return S
  } catch (e) { await closeSession(S); throw e }
}
async function closeSession(S) {
  try { S.ws?.close() } catch (_) {}
  const r = await teardown({ child: S.child, profileDir: S.profile })
  if (!r.ok) console.log('TEARDOWN', S.tag, JSON.stringify(r))
}

// ------------------------------------------------------------ page actions (real input)
const L = 'window.__cvdLocal'
const frames2 = 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))'
async function boot(S) {
  await S.call('Page.navigate', { url: BASE + '/' })
  await S.waitFor(`!!${L} && !!${L}.host()`, 30000)
  if (await S.evaluate(`document.getElementById('market').value`) !== SOURCE.market)
    await S.evaluate(`(() => { const m = document.getElementById('market'); m.value = ${JSON.stringify(SOURCE.market)}; m.dispatchEvent(new Event('change')); const s = document.getElementById('symbol'); s.value = ${JSON.stringify(SOURCE.symbol)}; s.dispatchEvent(new Event('change')); return true })()`)
  await S.waitFor(`document.getElementById('market').value === ${JSON.stringify(SOURCE.market)} && document.getElementById('symbol').value === ${JSON.stringify(SOURCE.symbol)} && /live/.test(document.getElementById('status').textContent)`, 30000)
}
async function mouseClick(S, x, y) {
  await S.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  await S.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await S.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}
async function clickSel(S, sel) {
  const r = await S.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const b = e.getBoundingClientRect(); return b.width && b.height ? [b.left + b.width / 2, b.top + b.height / 2] : null })()`)
  if (!r) return false
  await mouseClick(S, r[0], r[1]); return true
}
const menuHidden = S => S.evaluate(`document.getElementById('plugin-menu').hidden`)
async function openMenu(S) { if (await menuHidden(S)) await clickSel(S, '.plugin-menu-trigger'); await S.waitFor(`!document.getElementById('plugin-menu').hidden`, 5000) }
async function closeMenu(S) { if (!(await menuHidden(S))) await clickSel(S, '.plugin-menu-trigger'); await S.waitFor(`document.getElementById('plugin-menu').hidden`, 5000).catch(() => {}); await S.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 }) }
async function importPlugin(S, file) {
  await openMenu(S)
  const before = await S.evaluate(`${L}.records().size`)
  const { root } = await S.call('DOM.getDocument', { depth: -1 })
  const { nodeId } = await S.call('DOM.querySelector', { nodeId: root.nodeId, selector: '.plugin-import-input' })
  await S.call('DOM.setFileInputFiles', { nodeId, files: [file] })
  await S.waitFor(`${L}.records().size > ${before}`, 30000)
}
const isOn = (S, id) => S.evaluate(`${L}.records().get(${JSON.stringify(id)})?.enabled === true`)
async function setEnabled(S, id, on) {
  if (await isOn(S, id) === on) return 0
  await openMenu(S)
  const row = `.plugin-menu-row[data-plugin="${id}"]`
  if (!(await clickSel(S, `${row} input[type=checkbox]`)) && !(await clickSel(S, row))) throw new Error('no menu row for ' + id)
  await S.waitFor(`${L}.records().get(${JSON.stringify(id)})?.enabled === ${on}`, 10000)
  return 1
}
async function settle(S, extra = 400) {
  await S.waitFor(`(() => { const c = ${L}.compute(); return !c || c.idle() })()`, 60000).catch(e => console.log('SETTLE', S.tag, e.message))
  await S.evaluate(frames2); await sleep(extra); await S.evaluate(frames2)
}
const snap = async S => ({ ...(await S.evaluate(`(({ posts, bytes, body, byType, workers, longTasks, longMs, longMax }) => ({ posts, bytes, body, byType, workers, longTasks, longMs: Math.round(longMs), longMax: Math.round(longMax) }))(globalThis.__rr)`)), history: log.history.length, hist: historyCounts(log.history), liveFrames: log.liveFrames, bookFrames: log.bookFrames, wsUpgrades: log.wsUpgrades, bookUpgrades: log.bookUpgrades })
const phase = (a, b) => { const d = diffCounters(a, b); d.longMax = b.longMax; d.ops = opBreakdown(d.byType); return d }
const firstBarCompute = S => S.evaluate('globalThis.__rr.firstBarComputeAt')
// History seen during a stage: kinds plus idle (pre-compute) vs warm-up older pages.
async function stageHistory(S, from) {
  const reqs = log.history.slice(from)
  return { ...historyCounts(reqs), older: splitOlderPages(reqs, await firstBarCompute(S)), limits: reqs.map(r => `${historyKind(r)[0]}${r.limit}`) }
}
// Latest-bucket numeric correctness from the stored plugin values.
async function numericValues(S) {
  const last = bars.at(-1), prev = bars[bars.length - 2]
  const vals = await S.evaluate(`(() => { const o = {}, g = (m, t) => m.get(t) ?? m.get(String(t)) ?? null; for (const [k, m] of ${L}.values()) if (/^(cvd|flow)\\//.test(k)) o[k] = [g(m, ${prev.time}), g(m, ${last.time})]; return o })()`)
  return numericCheck(vals, last)
}

// ------------------------------------------------------------ visual evidence
async function flowGeom(S) {
  return S.evaluate(`(() => {
    const lab = [...document.querySelectorAll('#pane-labels .plugin-pane-label')].find(e => /flow/i.test(e.dataset.pane || '') || /\\bFlow\\b/.test(e.querySelector('.pane-title')?.textContent || ''))
    if (!lab) return null
    const lr = lab.getBoundingClientRect(), mid = lr.top + lr.height / 2
    const cs = [...document.querySelectorAll('#chart canvas')].map(c => c.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0 && r.top <= mid && r.bottom >= mid)
    const plot = cs.reduce((a, b) => b.width > (a?.width ?? 0) ? b : a, null)
    const axis = plot ? cs.filter(r => r.left >= plot.right - 1 && r.width < plot.width).sort((a, b) => a.left - b.left)[0] ?? null : null
    const R = r => r && { x: r.left, y: r.top, w: r.width, h: r.height }
    const sel = lab.querySelector('select')
    const pl = document.querySelector('#pane-labels .pane-label[data-pane="price"]')?.getBoundingClientRect()
    const pc = pl ? [...document.querySelectorAll('#chart canvas')].map(c => c.getBoundingClientRect()).filter(r => r.width > 0 && r.top <= pl.top + pl.height / 2 && r.bottom >= pl.top + pl.height / 2).reduce((a, b) => b.width > (a?.width ?? 0) ? b : a, null) : null
    return { price: R(pc), pane: lab.dataset.pane, label: R(lr), plot: R(plot), axis: R(axis), modes: sel ? [...sel.options].map(o => o.value) : [], mode: sel ? sel.value : null, summary: lab.querySelector('.pane-summary')?.textContent ?? null, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight }
  })()`)
}
async function flowColors(S) {
  const raw = await S.evaluate(`(() => { const out = new Set(['#27ae60', '#eb5757']); JSON.stringify(${L}.records().get('flow')?.descriptor ?? {}, (k, v) => { if (typeof v === 'string' && /^(#[0-9a-f]{3}([0-9a-f]{3})?$|rgba?\\()/i.test(v)) out.add(v); return v }); return [...out] })()`)
  return raw.map(c => [c, parseColor(c)]).filter(([, p]) => p)
}
async function screenshot(S, name) {
  const { data } = await S.call('Page.captureScreenshot', { format: 'png' })
  const buf = Buffer.from(data, 'base64'); fs.writeFileSync(path.join(OUT, `${S.tag}-${name}.png`), buf)
  return decodePng(buf)
}
// Actual pixels of the Flow pane: histogram colours in the plot area (per
// colour px + distinct columns) and ink on the pane's price axis.
async function measureFlow(S, name) {
  await settle(S)
  const geom = await flowGeom(S), colors = await flowColors(S), img = await screenshot(S, name)
  if (!geom?.plot) return { name, present: false, geom }
  const k = img.width / geom.iw, sc = r => ({ x: (r.x + 1) * k, y: (r.y + 1) * k, w: (r.w - 2) * k, h: (r.h - 2) * k })
  const plot = pixelCensus(img, sc(geom.plot), colors.map(([, p]) => p))
  const price = geom.price ? pixelCensus(img, sc(geom.price), []) : null
  const axis = geom.axis ? pixelCensus(img, sc(geom.axis), []) : null
  const per = colors.map(([c], i) => ({ c, px: plot.targets[i].px, cols: plot.targets[i].cols, rows: plot.targets[i].rows }))
  const used = per.filter(p => p.px >= 30)
  return { name, present: true, mode: geom.mode, modes: geom.modes, summary: geom.summary, plotCss: geom.plot, plotImageHeight: sc(geom.plot).h, axisCss: geom.axis,
    top: plot.top, priceInk: price?.ink ?? null, histPx: used.reduce((a, p) => a + p.px, 0), histCols: Math.max(0, ...used.map(p => p.cols)), colours: used.length, per: used, plotInk: plot.ink, axisInk: axis?.ink ?? 0 }
}
const flowVisible = m => m.present && m.histPx >= 300 && m.histCols >= 30 && m.axisInk >= 40
async function bookVisible(S) {
  return S.evaluate(`(() => { const p = document.getElementById('book-panel'); if (!p || p.hidden) return { shown: false, rows: 0 }
    const rows = [...p.querySelectorAll('.book-row')].filter(r => { const b = r.querySelector('.book-price').getBoundingClientRect(); return b.height > 0 && b.bottom > 0 && b.top < innerHeight && b.left < innerWidth })
    const all = p.querySelectorAll('.book-row'), r0 = all[0]?.querySelector('.book-price')?.getBoundingClientRect(), pr = p.getBoundingClientRect()
    return { shown: true, rows: rows.length, total: all.length, panel: [pr.left, pr.top, pr.width, pr.height].map(Math.round), row0: r0 ? [r0.left, r0.top, r0.width, r0.height].map(Math.round) : null, titles: [...p.querySelectorAll('.book-title')].map(e => e.textContent), status: p.querySelector('.book-status')?.textContent ?? null, first: rows[0] ? [...rows[0].children].map(c => c.textContent) : null } })()`)
}

// ------------------------------------------------------------ scenarios
async function section(name, fn) {
  const t0 = Date.now()
  try { await fn() } catch (e) { check(`${name}_completed`, false, e.stack || e.message) }
  console.log(`SECTION ${name} ${Date.now() - t0}ms`)
}
const BAR_PLUGINS = ['cvd', 'cvd_anchored', 'flow', 'example.range']
const setMode = (S, value) => S.evaluate(`(() => { const v = ${JSON.stringify(value)}; const s = [...document.querySelectorAll('#pane-labels select')].find(x => [...x.options].some(o => o.value === v)); if (!s) return null; s.value = v; s.dispatchEvent(new Event('change')); return s.value })()`)
const waitBookRows = S => S.waitFor(`(() => { const p = document.getElementById('book-panel'); return p && !p.hidden && p.querySelectorAll('.book-row').length > 0 })()`, 20000)
const flowValueAt = (S, t) => S.evaluate(`(() => { for (const [k, m] of ${L}.values()) if (k.startsWith('flow/') && [...m.keys()].map(Number).includes(${t})) return true; return false })()`)
const pluginValues = S => S.evaluate(`(() => { const o = {}; for (const [k, m] of ${L}.values()) { const id = k.split('/')[0]; o[id] = Math.max(o[id] ?? 0, m.size) } return o })()`)

async function flowFirst() {
  const S = await openSession('flowfirst')
  try {
    const h0 = log.history.length
    histStage = 'A_boot'
    await section('A_boot', async () => {
      await boot(S)
      // No live frame has been sent yet: this evidence came from /history alone.
      const seen = await S.waitFor(`document.getElementById('quality-state').title.includes('binance spot: same_bucket')`, 10000).then(() => true, () => false)
      check('A_history_compact_quality_displayed', seen && log.liveFrames === 0, JSON.stringify({ liveFrames: log.liveFrames, title: await S.evaluate(`document.getElementById('quality-state').title`) }))
    })
    await section('A_idle', async () => {
      histStage = 'A_idle'; await sleep(2000)
      const h = await stageHistory(S, h0)
      metric('A_idle_history', h)
      check('A_idle_no_bar_compute_before_enabling', (await firstBarCompute(S)) == null)
    })
    await section('A_flow_import_visual', async () => {
      const s0 = await snap(S), h1 = log.history.length
      histStage = 'A_enable_flow'
      await importPlugin(S, WASM.flow); await setEnabled(S, 'flow', true); await closeMenu(S)
      const m = await measureFlow(S, 'flow-enabled')
      metric('A_flow_enable_worker', phase(s0, await snap(S)))
      metric('A_flow_enable_history', await stageHistory(S, h1))
      histStage = 'A_live'
      metric('A_flow_visual', m)
      check('A_flow_histogram_pixels_visible', flowVisible(m), JSON.stringify(m))
      check('A_flow_histogram_up_and_down_colours', m.colours >= 2, JSON.stringify(m.per))
      const sigs = {}, orig = m.mode
      for (const mode of m.modes) {
        await setMode(S, mode)
        const v = await measureFlow(S, 'mode-' + mode.replace(/\W+/g, '_'))
        sigs[mode] = { histPx: v.histPx, histCols: v.histCols, colours: v.colours, axisInk: v.axisInk, summary: v.summary, mode: v.mode }
        check(`A_flow_mode_${mode}_pixels_visible`, v.mode === mode && flowVisible(v), JSON.stringify(v))
      }
      metric('A_flow_modes', sigs)
      const keys = Object.keys(sigs)
      check('A_flow_modes_change_pixels', keys.length >= 2 && new Set(keys.map(k => `${sigs[k].histPx}|${sigs[k].axisInk}`)).size === keys.length, JSON.stringify(sigs))
      if (orig) {
        await setMode(S, orig)
        const back = await measureFlow(S, 'mode-restored')
        metric('A_flow_mode_restored', { mode: back.mode, histPx: back.histPx, histCols: back.histCols, colours: back.colours, axisInk: back.axisInk })
        check('A_flow_mode_restored_pixels_visible', back.mode === orig && flowVisible(back), JSON.stringify(back))
      }
    })
    await section('A_orderbook_after_flow', async () => {
      const k0 = await snap(S)
      await importPlugin(S, WASM.orderbook); await setEnabled(S, 'orderbook', true); await closeMenu(S)
      await waitBookRows(S)
      const b = await bookVisible(S), m = await measureFlow(S, 'flow+book')
      await sleep(3000)
      const late = await measureFlow(S, 'flow+book-3s')
      metric('A_book', b); metric('A_flow_with_book', m); metric('A_flow_with_book_after_3s', { histPx: late.histPx, histCols: late.histCols, axisInk: late.axisInk, priceInk: late.priceInk, plotCss: late.plotCss })
      check('A_book_rows_visible', b.shown && b.rows >= 6, JSON.stringify(b))
      check('A_flow_still_visible_with_book', flowVisible(m), JSON.stringify(m))
      // First compute is a full snapshot (op 4); later ones are patches (op 5)
      // exactly when the loaded module declares context.book_delta.
      const books = phase(k0, await snap(S)), full = opTotals(books.byType, [4]).posts, updates = opTotals(books.byType, [5]).posts
      const declared = await S.evaluate(`${L}.records().get('orderbook')?.descriptor?.context?.book_delta === true`)
      metric('A_book_ops', { declared, full, updates })
      check('A_book_ops_match_descriptor', full > 0 && (declared ? updates > 0 : updates === 0), JSON.stringify({ declared, ops: books.ops }))
    })
    await section('A_flow_toggle', async () => {
      const t0 = await snap(S)
      const clicks = await setEnabled(S, 'flow', false); await closeMenu(S)
      const off = await measureFlow(S, 'flow-off')
      const t1 = await snap(S)
      await setEnabled(S, 'flow', true); await closeMenu(S)
      const on = await measureFlow(S, 'flow-on-again')
      const t2 = await snap(S)
      metric('A_toggle', { off: { present: off.present, histPx: off.histPx ?? 0 }, on: { histPx: on.histPx, histCols: on.histCols }, offWorker: phase(t0, t1), onWorker: phase(t1, t2) })
      check('A_flow_toggle_off_removes_pixels', clicks === 1 && (!off.present || off.histPx < 50), JSON.stringify(off))
      check('A_flow_toggle_on_restores_pixels', flowVisible(on), JSON.stringify(on))
      check('A_flow_toggle_no_history_reload', pageLoads(t1.hist) === pageLoads(t0.hist) && pageLoads(t2.hist) === pageLoads(t1.hist), JSON.stringify([t0.hist, t1.hist, t2.hist]))
      check('A_book_survives_flow_toggle', (await bookVisible(S)).rows >= 6)
    })
    await section('A_four_chart_plugins', async () => {
      for (const n of ['cvd', 'cvd_anchored', 'example_range']) await importPlugin(S, WASM[n])
      for (const id of BAR_PLUGINS) await setEnabled(S, id, true)
      await closeMenu(S); await settle(S, 1000)
      const v = await pluginValues(S)
      metric('A_plugin_value_counts', v)
      metric('A_plugin_records', await S.evaluate(`({ records: [...${L}.records().values()].map(r => [r.id, r.enabled, r.descriptor?.id]), keys: [...${L}.values().keys()], faults: [...${L}.records().keys()].map(id => [id, ${L}.compute()?.fault?.(id) ?? null]).filter(x => x[1]), notice: document.querySelector('.plugin-menu-notice')?.textContent ?? null })`))
      check('A_four_chart_plugins_computed', BAR_PLUGINS.every(id => (v[id] ?? 0) > 100), JSON.stringify(v))
    })
    await section('A_quality_vs_numeric', () => qualityVsNumeric(S))
    await section('A_hidden_resume', () => hiddenResume(S))
    await section('A_startup_reload', () => startupReload(S))
    if (SOAK) await section('A_soak', () => soak(S))
  } finally { await closeSession(S) }
}

// Repeated quality-only frames (same numeric inputs, new `quality`) vs numeric
// updates of the same latest bucket: Worker requests/bytes, long tasks, /history.
async function qualityVsNumeric(S) {
  const N = 20
  await settle(S, 1000)
  const q0 = await snap(S), ro0 = await S.evaluate(`[...document.querySelectorAll('.pane-summary')].map(e => e.textContent)`)
  for (let k = 0; k < N; k++) { pushBar(qualityOnly(bars.at(-1), NOW() + k)); await sleep(150) }
  await settle(S, 800)
  const q1 = await snap(S), ro1 = await S.evaluate(`[...document.querySelectorAll('.pane-summary')].map(e => e.textContent)`)
  for (let k = 0; k < N; k++) { pushBar(numericUpdate(bars.at(-1), k, NOW())); await sleep(150) }
  await settle(S, 800)
  const n1 = await snap(S), ro2 = await S.evaluate(`[...document.querySelectorAll('.pane-summary')].map(e => e.textContent)`)
  const quality = phase(q0, q1), numeric = phase(q1, n1)
  const nv = await numericValues(S)
  const qBar = opTotals(quality.byType), nBar = opTotals(numeric.byType)
  const per = (d, t) => ({ barPosts: t.posts, barBodyBytes: t.body, barPostsPerFrame: +(t.posts / N).toFixed(2), barBodyBytesPerFrame: Math.round(t.body / N), bookPosts: opTotals(d.byType, BOOK_OPS).posts })
  metric('quality_only_frames', { frames: N, ...quality, ...per(quality, qBar), readoutChanged: JSON.stringify(ro0) !== JSON.stringify(ro1) })
  metric('numeric_update_frames', { frames: N, ...numeric, ...per(numeric, nBar), readoutChanged: JSON.stringify(ro1) !== JSON.stringify(ro2), values: nv })
  check('quality_only_frames_no_worker_requests', qBar.posts === 0, JSON.stringify(quality.ops))
  check('quality_only_frames_no_history_loads', pageLoads(quality.hist) === 0, JSON.stringify(quality.hist))
  check('quality_only_frames_readouts_unchanged', JSON.stringify(ro0) === JSON.stringify(ro1), JSON.stringify([ro0, ro1]))
  check('numeric_updates_reach_workers', opTotals(numeric.byType, [2, 3]).posts > 0, JSON.stringify(numeric.ops))
  check('numeric_updates_values_correct', nv.ok, JSON.stringify(nv))
  check('numeric_updates_change_readouts', JSON.stringify(ro1) !== JSON.stringify(ro2), JSON.stringify([ro1, ro2]))
  check('numeric_updates_no_history_worker_op1', historyComputePosts(numeric.byType) === 0, JSON.stringify(numeric.ops))
  check('numeric_updates_no_history_loads', pageLoads(numeric.hist) === 0, JSON.stringify(numeric.hist))
  check('flow_visible_after_live_updates', flowVisible(await measureFlow(S, 'after-live')))
}

async function hiddenResume(S) {
  await settle(S, 500)
  const h0 = await snap(S)
  await S.evaluate('__rr.setHidden(true), true'); await sleep(400)
  const h1 = await snap(S)
  for (let k = 0; k < 8; k++) { pushBar(numericUpdate(bars.at(-1), k + 50, NOW())); await sleep(200) }
  // Genuine new buckets (not clones of the prior bar): cvd/ac = prior + delta.
  const t1 = bars.at(-1).time + 60
  pushBar(freshBar(bars.at(-1), t1, 3, NOW())); await sleep(200)
  const t2 = t1 + 60
  pushBar(freshBar(bars.at(-1), t2, 4, NOW())); await sleep(1500)
  const cont = continuityErrors(bars.slice(-12))
  const h2 = await snap(S)
  const r0 = Date.now()
  await S.evaluate('__rr.setHidden(false), true')
  let caught = true
  await S.waitFor(`(() => { for (const [k, m] of ${L}.values()) if (k.startsWith('flow/') && [...m.keys()].map(Number).includes(${t2})) return true; return false })()`, 20000).catch(() => { caught = false })
  const resumeMs = Date.now() - r0
  await settle(S, 500)
  const h3 = await snap(S)
  const vis = await measureFlow(S, 'after-resume')
  metric('hidden_resume', { hide: phase(h0, h1), whileHidden: phase(h1, h2), resume: phase(h2, h3), resumeMsToNewestFlow: caught ? resumeMs : null, newestBar: t2, flowAfter: { histPx: vis.histPx, histCols: vis.histCols, axisInk: vis.axisInk } })
  check('hidden_resume_fixture_continuity', cont.length === 0, JSON.stringify(cont))
  check('hidden_resume_numeric_values_correct', (await numericValues(S)).ok, JSON.stringify(await numericValues(S)))
  check('hidden_no_worker_requests_while_hidden', phase(h1, h2).posts === 0, JSON.stringify(phase(h1, h2)))
  check('hidden_resume_computes_newest_bar', caught && await flowValueAt(S, t2), `t2=${t2}`)
  check('hidden_resume_flow_visible', flowVisible(vis), JSON.stringify(vis))
  check('hidden_resume_book_rows', (await bookVisible(S)).rows >= 6)
}

async function startupReload(S) {
  const h0 = log.history.length, t0 = Date.now()
  histStage = 'A_reload'
  await S.call('Page.reload', { ignoreCache: true })
  await boot(S)
  let ok = true
  await S.waitFor(`(() => { const ids = ${JSON.stringify(BAR_PLUGINS)}; const r = ${L}.records(); if (!ids.every(id => r.get(id)?.enabled)) return false; const seen = new Set([...${L}.values().keys()].map(k => k.split('/')[0])); const c = ${L}.compute(); return ids.every(id => seen.has(id)) && c && c.idle() })()`, 60000).catch(() => { ok = false })
  const readyMs = Date.now() - t0
  await settle(S, 1500)
  const s = await snap(S), reqs = log.history.slice(h0)
  const kinds = historyCounts(reqs), older = splitOlderPages(reqs, await firstBarCompute(S))
  histStage = 'A_live'
  metric('startup_4_chart_plugins', { historyLoads: reqs.length, kinds, older, ops: opBreakdown(s.byType), workerBodyBytes: s.body, limits: reqs.map(r => `${r.before ? 'b' : r.after ? 'a' : 'i'}${r.limit}`), markets: [...new Set(reqs.map(r => r.market))], readyMs: ok ? readyMs : null,
    workerPosts: s.posts, workerBytes: s.bytes, workers: s.workers, byType: s.byType, longTasks: s.longTasks, longMs: s.longMs, longMax: s.longMax })
  check('startup_restores_4_chart_plugins_and_values', ok, 'plugins/values not ready after reload')
  check('startup_flow_visible', flowVisible(await measureFlow(S, 'startup')))
  check('startup_book_rows', await waitBookRows(S).then(() => true, () => false))
}

// One further same-bucket trade print that brings the bucket's delta to `target`.
// Volumes only accumulate: a net-sold bucket is bought back, a net-bought one
// sold into. OHLC, base volumes, trades and cvd/ac follow from that print.
function counterTrade(bar, target, nowMs) {
  const qty = target - bar.delta_usdt, dp = Math.sign(qty) * 3.5
  const price = bar.price_close + dp, apc = bar.apc + dp
  const buy = bar.buy_volume_usdt + Math.max(0, qty), sell = bar.sell_volume_usdt + Math.max(0, -qty)
  const delta = buy - sell, agb = 2 * buy, ags = 2 * sell, ad = agb - ags
  return { ...bar, price_close: price, ph: Math.max(bar.ph, price), pl: Math.min(bar.pl, price), apc, aph: Math.max(bar.aph, apc), apl: Math.min(bar.apl, apc),
    buy_volume_usdt: buy, sell_volume_usdt: sell, delta_usdt: delta, cvd_usdt: bar.cvd_usdt - bar.delta_usdt + delta, agb, ags, ad, ac: bar.ac - bar.ad + ad,
    bvb: buy / price, svb: sell / price, abvb: agb / price, asvb: ags / price, trades: bar.trades + 1, quality: qualityFor(bar, nowMs) }
}
// Flow under one dominating latest bar: that bar spans the pane in the colour of
// its sign while history compresses to thin columns. Either colour may carry the
// history (the other can be absent), so the widest single colour is used.
function extremeFlow(m, delta) {
  if (!m.present) return { ok: false, present: false }
  const want = String(parseColor(delta < 0 ? '#eb5757' : '#27ae60')), scale = m.plotImageHeight
  const tallRows = Math.max(0, ...m.per.filter(p => String(parseColor(p.c)) === want).map(p => p.rows))
  const tall = tallRows >= 0.4 * scale, distributed = m.histCols >= 30, axis = m.axisInk >= 40
  return { ok: tall && distributed && axis, tall, distributed, axis, delta, tallRows, plotRows: Math.round(scale), histCols: m.histCols, axisInk: m.axisInk, per: m.per }
}

// Opt-in soak (CVD_REPLAY_SOAK=1): ~150 s paced stream on the latest bucket,
// numeric updates with every 8th frame quality-only. Each quality frame is
// sent after bar compute has quiesced so its window is attributable; numeric
// correctness is sampled at each of those quiescent points. The skipped frames
// bias the bucket's delta far beyond history, so the measured workload ends on an
// extreme scale (asserted as such); a separate countertrade then restores it.
async function soak(S) {
  const DURATION = 150000, PACE = 250, EVERY = 8
  histStage = 'A_soak'
  await settle(S, 1000)
  const s0 = await snap(S), up0 = log.wsUpgrades, t0 = Date.now()
  let i = 0, numeric = 0, quality = 0, qBarPosts = 0, qPageLoads = 0, samples = 0
  const wrong = [], qOps = {}
  while (Date.now() - t0 < DURATION) {
    if (soakFrameKind(i, EVERY) === 'quality') {
      await settle(S, 0); await sleep(300); await settle(S, 0)
      const nv = await numericValues(S); samples++
      if (!nv.ok) wrong.push({ i, cvdOk: nv.cvdOk, flowOk: nv.flowOk, expected: nv.expected, cvd: nv.cvd.slice(0, 3), flow: nv.flow.slice(0, 3) })
      const a = await snap(S)
      pushBar(qualityOnly(bars.at(-1), NOW())); quality++
      await sleep(PACE); await settle(S, 0)
      const d = phase(a, await snap(S))
      qBarPosts += opTotals(d.byType).posts; qPageLoads += pageLoads(d.hist)
      for (const [k, v] of Object.entries(d.ops)) { const e = qOps[k] ??= { n: 0, body: 0 }; e.n += v.n; e.body += v.body }
    } else { pushBar(numericUpdate(bars.at(-1), i, NOW())); numeric++; await sleep(PACE) }
    i++
  }
  await settle(S, 1000)
  const fin = await numericValues(S), s1 = await snap(S), d = phase(s0, s1)
  const bar = opTotals(d.byType), live = opTotals(d.byType, [2, 3])
  const extremeDelta = bars.at(-1).delta_usdt, histMax = Math.max(...bars.slice(-200, -1).map(b => Math.abs(b.delta_usdt)))
  const vis = await measureFlow(S, 'after-soak'), extreme = extremeFlow(vis, extremeDelta)
  metric('soak', { ms: Date.now() - t0, frames: i, numeric, quality, ops: d.ops, barPosts: bar.posts, barBodyBytes: bar.body, livePostsPerNumericFrame: +(live.posts / Math.max(1, numeric)).toFixed(2), liveBodyBytesPerNumericFrame: Math.round(live.body / Math.max(1, numeric)),
    qualityWindows: { frames: quality, barPosts: qBarPosts, pageLoads: qPageLoads, ops: qOps }, history: d.hist, wsReconnects: log.wsUpgrades - up0,
    longTasks: d.longTasks, longMs: d.longMs, longMax: s1.longMax, numericSamples: samples, numericWrong: wrong.length, wrongFirst: wrong.slice(0, 2), final: { ok: fin.ok, cvdOk: fin.cvdOk, flowOk: fin.flowOk }, flowAfter: { histPx: vis.histPx, histCols: vis.histCols } })
  check('soak_quality_only_frames_no_bar_worker_requests', qBarPosts === 0, JSON.stringify(qOps))
  check('soak_numeric_updates_reach_workers', live.posts > 0, JSON.stringify(d.ops))
  check('soak_no_history_worker_op1', historyComputePosts(d.byType) === 0, JSON.stringify(d.ops))
  check('soak_fixture_continuity', continuityErrors(bars).length === 0, JSON.stringify(continuityErrors(bars).slice(0, 3)))
  check('soak_numeric_values_correct', wrong.length === 0 && fin.ok, JSON.stringify({ wrong: wrong.slice(0, 2), fin }))
  check('soak_no_spurious_history_loads', pageLoads(d.hist) === 0, JSON.stringify(d.hist))
  check('soak_no_ws_reconnect', log.wsUpgrades === up0, log.wsUpgrades - up0)
  check('soak_extreme_delta_dominates_history', Math.abs(extremeDelta) >= 10 * histMax, JSON.stringify({ extremeDelta, histMax }))
  check('soak_extreme_flow_tall_bar_history_and_axis', extreme.ok, JSON.stringify(extreme))
  // Recovery, outside the measured workload: one countertrade in the same bucket.
  const r0 = await snap(S), before = bars.at(-1), n0 = bars.length
  pushBar(counterTrade(before, 300, NOW())); await sleep(PACE)
  await settle(S, 1000)
  const after = bars.at(-1), rv = await numericValues(S), r1 = await snap(S), rd = phase(r0, r1)
  const back = await measureFlow(S, 'after-soak-recovered')
  metric('soak_recovery', { from: before.delta_usdt, to: after.delta_usdt, histMax, ops: rd.ops, history: rd.hist, extreme, flow: { histPx: back.histPx, histCols: back.histCols, axisInk: back.axisInk, per: back.per } })
  check('soak_recovery_same_bucket_accumulates', bars.length === n0 && after.time === before.time && after.trades === before.trades + 1 && after.buy_volume_usdt >= before.buy_volume_usdt && after.sell_volume_usdt >= before.sell_volume_usdt && Math.abs(after.delta_usdt - 300) < 1e-3, JSON.stringify({ before, after }))
  check('soak_recovery_fixture_continuity', continuityErrors(bars).length === 0, JSON.stringify(continuityErrors(bars).slice(0, 3)))
  check('soak_recovery_numeric_values_correct', rv.ok, JSON.stringify(rv))
  check('soak_recovery_reaches_workers', opTotals(rd.byType, [2, 3]).posts > 0, JSON.stringify(rd.ops))
  check('soak_recovery_no_history_worker_op1', historyComputePosts(rd.byType) === 0, JSON.stringify(rd.ops))
  check('soak_recovery_no_history_loads', pageLoads(rd.hist) === 0, JSON.stringify(rd.hist))
  check('soak_flow_visible', flowVisible(back), JSON.stringify(back))
  check('soak_book_rows', (await bookVisible(S)).rows >= 6)
  histStage = 'A_live'
}

// Reverse order: Order Book first, then Flow (fresh profile).
async function bookFirst() {
  freshMarket()
  const S = await openSession('bookfirst')
  try {
    const h0 = log.history.length
    histStage = 'B_boot'
    await section('B_boot', () => boot(S))
    histStage = 'B_idle'; await sleep(1000)
    metric('B_idle_history', await stageHistory(S, h0))
    histStage = 'B_enable'
    await section('B_book_then_flow', async () => {
      const s0 = await snap(S)
      await importPlugin(S, WASM.orderbook); await setEnabled(S, 'orderbook', true); await closeMenu(S)
      await waitBookRows(S)
      const b0 = await bookVisible(S), s1 = await snap(S)
      check('B_book_rows_visible_before_flow', b0.rows >= 6, JSON.stringify(b0))
      check('B_book_alone_no_flow_pane', !(await flowGeom(S)))
      await importPlugin(S, WASM.flow); await setEnabled(S, 'flow', true); await closeMenu(S)
      const m = await measureFlow(S, 'book+flow'), b1 = await bookVisible(S), s2 = await snap(S)
      check('B_book_only_no_bar_compute', opTotals(phase(s0, s1).byType).posts === 0, JSON.stringify(phase(s0, s1).ops))
      metric('B_book_worker', phase(s0, s1)); metric('B_flow_worker', phase(s1, s2)); metric('B_enable_history', await stageHistory(S, h0)); metric('B_flow_visual', m); metric('B_book', b1)
      check('B_flow_histogram_pixels_visible', flowVisible(m), JSON.stringify(m))
      check('B_flow_histogram_up_and_down_colours', m.colours >= 2, JSON.stringify(m.per))
      check('B_book_rows_still_visible', b1.rows >= 6, JSON.stringify(b1))
    })
  } finally { await closeSession(S) }
}

// Independent mobile session (own browser profile + fresh market fixture).
async function mobileSession() {
  freshMarket()
  const S = await openSession('mobile', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  try {
    histStage = 'M_boot'
    await section('M_boot', () => boot(S))
    histStage = 'M_enable'
    await section('B_mobile', async () => {
      await importPlugin(S, WASM.orderbook); await setEnabled(S, 'orderbook', true); await closeMenu(S)
      await waitBookRows(S)
      await importPlugin(S, WASM.flow); await setEnabled(S, 'flow', true); await closeMenu(S)
      await sleep(800)
      const m = await measureFlow(S, 'mobile'), b = await bookVisible(S), s = await snap(S)
      const overflow = await S.evaluate(`document.documentElement.scrollWidth - innerWidth`)
      metric('mobile', { flow: { present: m.present, histPx: m.histPx, histCols: m.histCols, axisInk: m.axisInk, plotCss: m.plotCss }, book: b, horizontalOverflowPx: overflow, longTasks: s.longTasks })
      check('mobile_flow_visible', m.present && m.histPx >= 100 && m.histCols >= 10, JSON.stringify(m))
    })
  } finally { await closeSession(S) }
}

// ------------------------------------------------------------ exported PNG (opt-in)
// Captures what the app hands to its download anchor / clipboard.write. The
// clipboard is stubbed at navigator.clipboard.write (real ClipboardItem) so a
// run never overwrites the operator's system clipboard.
const EXPORT_HOOK = `(() => {
  const st = globalThis.__shot = { anchors: [], clips: [], reject: false }
  const b64 = async blob => { const u = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s) }
  const take = a => { const e = { scheme: a.href.slice(0, 22), name: a.download, data: null, error: null }; st.anchors.push(e); fetch(a.href).then(r => r.blob()).then(b64).then(d => { e.data = d }, x => { e.error = String(x) }) }
  const click = HTMLAnchorElement.prototype.click, dispatch = EventTarget.prototype.dispatchEvent
  HTMLAnchorElement.prototype.click = function () { return this.hasAttribute('download') ? take(this) : click.call(this) }
  EventTarget.prototype.dispatchEvent = function (ev) { if (this instanceof HTMLAnchorElement && this.hasAttribute('download') && ev.type === 'click') { take(this); return true } return dispatch.call(this, ev) }
  Object.defineProperty(navigator.clipboard, 'write', { configurable: true, value: async items => {
    const e = { types: [...items].flatMap(i => [...i.types]), rejected: st.reject, data: null, error: null }; st.clips.push(e)
    if (st.reject) { e.data = ''; throw new DOMException('Write permission denied (replay)', 'NotAllowedError') }
    try { e.data = await b64(await items[0].getType('image/png')) } catch (x) { e.error = String(x); throw x }
  } })
  return true
})()`
// Client geometry of what the app captures: chart and book clipped to the
// workspace scrollport, relative to the top left of their union.
const exportGeom = S => S.evaluate(`(() => {
  const c = document.getElementById('chart'), b = document.getElementById('book-panel'), wrap = c.parentElement, wr = wrap.getBoundingClientRect()
  const px = wr.left + wrap.clientLeft, py = wr.top + wrap.clientTop
  const view = e => { const r = e.getBoundingClientRect(), x = Math.max(r.left, px), y = Math.max(r.top, py); return { x, y, w: Math.min(r.right, px + wrap.clientWidth) - x, h: Math.min(r.bottom, py + wrap.clientHeight) - y } }
  const shown = !!b && !b.hidden, cv = view(c), bv = shown ? view(b) : null
  const x0 = Math.min(cv.x, bv?.x ?? cv.x), y0 = Math.min(cv.y, bv?.y ?? cv.y), rel = r => r && { x: r.x - x0, y: r.y - y0, w: r.w, h: r.h }
  const labels = [...document.querySelectorAll('#pane-labels .pane-label')].map(e => { const r = (e.querySelector('.pane-title') ?? e).getBoundingClientRect(); return { pane: e.dataset.pane, ...rel({ x: r.left, y: r.top, w: r.width, h: r.height }) } })
  const asks = shown ? b.querySelector('.book-asks') : null, ar = asks?.getBoundingClientRect()
  const w = asks ? [...asks.querySelectorAll('.book-ask')].filter(e => { const r = e.getBoundingClientRect(); return r.top >= ar.top - 1 && r.bottom <= ar.bottom + 1 }).map(e => parseFloat(e.style.getPropertyValue('--w'))).sort((x, y) => x - y) : []
  const plot = [...c.querySelectorAll('canvas')].reduce((a, e) => e.clientWidth > (a?.clientWidth ?? 0) ? e : a, null)
  return { dpr: devicePixelRatio, bitmap: plot ? plot.width / plot.clientWidth : null, chart: rel(cv), book: rel(bv), labels, bookState: shown ? b.querySelector('.book-head')?.dataset.state ?? null : null, bookRows: shown ? ['asks', 'bids'].map(x => b.querySelectorAll('.book-' + x + ' .book-row').length) : null, askW: w.length ? w[w.length >> 1] : null, askTop: asks?.scrollTop ?? null, askMax: asks ? asks.scrollHeight - asks.clientHeight : null }
})()`)
// Visible = laid out and actually hit at its centre (not clipped or covered).
const hittable = (S, sel) => S.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) })()`)
async function openShotMenu(S) {
  if (await hittable(S, '#screenshot-copy') && await hittable(S, '#screenshot-download')) return true
  if (!(await clickSel(S, '#screenshot-toggle'))) return false
  await S.evaluate(frames2)
  return await hittable(S, '#screenshot-copy') && await hittable(S, '#screenshot-download')
}
// Clicks `sel` and returns the captured PNG, written to OUT before any check.
async function captureExport(S, sel, name, list = 'anchors') {
  const n = await S.evaluate(`__shot.${list}.length`)
  if (!(await clickSel(S, sel))) return { error: `${sel} absent` }
  try { await S.waitFor(`__shot.${list}.length > ${n} && (__shot.${list}[${n}].data != null || __shot.${list}[${n}].error)`, 10000) } catch (_) { return { error: `${sel}: no ${list} capture` } }
  const e = await S.evaluate(`__shot.${list}[${n}]`)
  if (!e.data) return { ...e, error: e.error ?? (e.rejected ? null : 'empty') }
  const buf = Buffer.from(e.data, 'base64'), file = path.join(OUT, `${S.tag}-${name}.png`)
  delete e.data; fs.writeFileSync(file, buf)
  try { return { ...e, file, img: decodePng(buf) } } catch (x) { return { ...e, file, error: x.message } }
}
// Shared assertions on one exported PNG. `kinds` = accepted layouts.
function verifyExport(name, shot, geom, kinds) {
  const { img } = shot, k = geom.dpr
  const L = img ? exportLayout(img, geom) : null
  const size = { error: shot.error ?? null, file: shot.file ?? null, export: img ? [img.width, img.height] : null, layout: L?.kind ?? null, headerLines: L?.lines ?? null, geom: { dpr: k, chart: geom.chart, book: geom.book } }
  check(`${name}_exported_dimensions`, kinds.includes(L?.kind), JSON.stringify(size))
  const frame = L ? frameInk(img, L, k) : null
  check(`${name}_exported_header_ink`, frame && frame.lines.every(n => n >= 100 * k), JSON.stringify(frame ?? size))
  check(`${name}_exported_padding_clean`, frame && frame.padding.every(n => n === 0), JSON.stringify(frame ?? size))
  const labels = L ? geom.labels.map(l => ({ pane: l.pane, ...neutralInk(img, L.at({ x: l.x - 3, y: l.y - 3, w: l.w + 6, h: l.h + 6 })) })) : []
  check(`${name}_exported_pane_labels`, labels.length >= 2 && labels.every(l => l.ink >= 30 * k && l.cols >= l.width * 0.35), JSON.stringify(labels))
  if (!geom.book) { metric(name, { ...size, frame, labels }); return null }
  const r = L?.book, bars = r ? depthBars(img, r) : null
  const head = r ? neutralInk(img, { x: r.x + 4 * k, y: r.y + 4 * k, w: r.w - 8 * k, h: 22 * k }) : null
  const price = r ? neutralInk(img, { x: r.x + r.w * 0.38, y: r.y + r.h * 0.2, w: r.w * 0.24, h: r.h * 0.55 }) : null
  metric(name, { ...size, frame, labels, bars, head, price })
  check(`${name}_exported_book_depth_colours`, bars && bars.ask.px >= 1500 * k && bars.bid.px >= 1500 * k && bars.ask.widths >= 4 && bars.bid.widths >= 4 && bars.ask.midY < bars.bid.midY, JSON.stringify(bars ?? size))
  check(`${name}_exported_book_header_ink`, head && head.ink >= 100 * k && head.cols >= 50 * k, JSON.stringify(head ?? size))
  check(`${name}_exported_book_price_ink`, price && price.ink >= 300 * k && price.rows >= 60 * k, JSON.stringify(price ?? size))
  return bars
}
// The bar-width change in the PNG must equal the scrolled DOM's own change.
async function scrolledExport(S, name, base, g0, kinds) {
  const at = await S.evaluate(`(() => { const e = document.querySelector('.book-asks'); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })()`)
  await S.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at[0], y: at[1], deltaX: 0, deltaY: -4000 })
  await sleep(1200)   // at least two later book frames: manual scroll must hold
  const g = await exportGeom(S), bars = verifyExport(name, await captureExport(S, '#screenshot-btn', 'scrolled'), g, kinds)
  const want = g.askW / g0.askW, got = bars && base?.ask.span ? bars.ask.span / base.ask.span : null
  metric(`${name}_witness`, { from: g0.askTop, to: g.askTop, max: g.askMax, want, got })
  check(`${name}_fixture_scrolled`, g0.askTop - g.askTop >= 40 && want > 1.2, JSON.stringify([g0, g]))
  check(`${name}_exports_scrolled_rows`, got != null && Math.abs(got / want - 1) <= 0.15, JSON.stringify({ want, got }))
}

async function exportSession(tag, viewport, light, kinds) {
  freshMarket(); bookSteady = true
  // Device metrics emulation alone leaves canvas backing stores (sized from
  // devicePixelContentBoxSize) at 1x, unlike a real HiDPI display.
  const S = await openSession(tag, viewport, [`--force-device-scale-factor=${viewport.deviceScaleFactor}`]), P = `export_${tag}`
  try {
    histStage = P
    await S.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: light ? 'light' : 'dark' }] })
    await section(`${P}_setup`, async () => {
      await boot(S); await S.evaluate(EXPORT_HOOK)
      for (const n of ['cvd', 'flow', 'orderbook']) { await importPlugin(S, WASM[n]); await setEnabled(S, n, true) }
      await closeMenu(S); await waitBookRows(S); await settle(S, 1000)
    })
    const s0 = await snap(S)
    let main, bars, geom
    await section(`${P}_main`, async () => {
      geom = await exportGeom(S)
      check(`${P}_fixture_device_pixels`, geom.dpr === viewport.deviceScaleFactor && Math.abs(geom.bitmap - geom.dpr) < 0.02, JSON.stringify([geom.dpr, geom.bitmap]))
      check(`${P}_fixture_book_active_scrollable`, geom.bookState === 'live' && geom.bookRows.every(n => n >= 6) && geom.askMax >= 40 && geom.askTop >= geom.askMax - 2, JSON.stringify(geom))
      main = await captureExport(S, '#screenshot-btn', 'main')
      bars = verifyExport(`${P}_main`, main, geom, kinds)
      check(`${P}_main_png_filename`, /\.png$/.test(main.name ?? ''), main.name ?? main.error)
      // JS click(): no microtask can run before the expression returns.
      const sync = await S.evaluate(`(() => { const n = __shot.anchors.length; document.getElementById('screenshot-btn').click(); return { n: __shot.anchors.length - n, scheme: __shot.anchors.at(-1)?.scheme } })()`)
      check(`${P}_main_is_sync_data_url`, sync.n === 1 && sync.scheme === 'data:image/png;base64,', JSON.stringify(sync))
      if (light) { const lum = main.img ? neutralInk(main.img, exportLayout(main.img, geom)?.chart ?? { x: 0, y: 0, w: 0, h: 0 }).bgLum : null; check(`${P}_main_light_background`, lum > 200, lum) }
    })
    await section(`${P}_menu`, async () => {
      const early = await hittable(S, '#screenshot-copy') || await hittable(S, '#screenshot-download')
      check(`${P}_toggle_opens_menu`, !early && await openShotMenu(S), JSON.stringify({ early, present: await S.evaluate(`['toggle', 'copy', 'download'].filter(x => document.getElementById('screenshot-' + x))`) }))
      const same = s => !!s.img && !!main?.img && s.img.width === main.img.width && s.img.height === main.img.height
      const dl = await captureExport(S, '#screenshot-download', 'download')
      verifyExport(`${P}_download`, dl, geom, kinds)
      await openShotMenu(S)
      const cp = await captureExport(S, '#screenshot-copy', 'clipboard', 'clips')
      check(`${P}_clipboard_png_written`, same(cp) && cp.types.includes('image/png') && !cp.rejected, JSON.stringify({ error: cp.error, types: cp.types }))
      verifyExport(`${P}_clipboard`, cp, geom, kinds)
      await S.evaluate('__shot.reject = true, true'); await openShotMenu(S)
      const rj = await captureExport(S, '#screenshot-copy', 'rejected', 'clips'); await sleep(300)
      const notice = await S.evaluate(`({ kind: document.getElementById('screenshot-notice').dataset.kind ?? null, error: document.getElementById('screenshot-error').textContent, success: document.getElementById('screenshot-success').textContent })`)
      check(`${P}_clipboard_refusal_notice`, notice.kind === 'error' && /denied clipboard access/.test(notice.error) && notice.success === '' && await hittable(S, '#screenshot-error') && await hittable(S, '#screenshot-fallback'), JSON.stringify(notice))
      const fb = await captureExport(S, '#screenshot-fallback', 'fallback')
      check(`${P}_refusal_fallback_downloads`, same(fb) && await S.evaluate(`document.getElementById('screenshot-error').textContent === '' && document.getElementById('screenshot-fallback').hidden`), JSON.stringify({ error: fb.error }))
      const open = await openShotMenu(S), after = await captureExport(S, '#screenshot-download', 'download-after-reject')
      check(`${P}_clipboard_rejection_keeps_download`, rj.rejected === true && open && same(after), JSON.stringify({ rejected: rj.rejected, error: rj.error, open, after: after.error }))
      await S.evaluate('__shot.reject = false, true')
      if (await hittable(S, '#screenshot-copy')) await clickSel(S, '#screenshot-toggle')
    })
    await section(`${P}_scrolled`, () => scrolledExport(S, `${P}_scrolled`, bars, geom, kinds))
    const s1 = await snap(S), d = phase(s0, s1)
    check(`${P}_no_history_or_workers`, pageLoads(d.hist) === 0 && d.workers === 0 && opTotals(d.byType).posts === 0 && d.bookUpgrades === 0, JSON.stringify(d))
    await section(`${P}_hidden_book`, async () => {
      await setEnabled(S, 'orderbook', false); await closeMenu(S)
      await S.waitFor(`document.getElementById('book-panel').hidden`, 5000); await settle(S)
      const g = await exportGeom(S)
      verifyExport(`${P}_hidden_book`, await captureExport(S, '#screenshot-btn', 'hidden-book'), g, ['chart'])
    })
    check(`${P}_no_page_exceptions`, S.exceptions.length === 0, S.exceptions.join(' '))
    // The one deliberate clipboard refusal is the only console error/warning.
    const refusals = S.console.filter(m => m.includes('screenshot copy failed'))
    check(`${P}_no_console_errors`, refusals.length === 1 && S.console.length === 1, S.console.join(' '))
  } finally { bookSteady = false; await closeSession(S) }
}

let exitCode = 1
try {
  console.log(`STATIC ${STATIC}\nPLUGINS ${PLUGINS}\nCHROME ${CHROME}\nOUT ${OUT}\nBASE ${BASE}`)
  await flowFirst()
  await bookFirst()
  if (MOBILE) await mobileSession()
  if (EXPORT) {
    // Short enough that the ask rows overflow their section and can scroll.
    await exportSession('desktop', { width: 1440, height: 640, deviceScaleFactor: 1, mobile: false }, false, ['side'])
    await exportSession('narrow2x', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, true, ['side', 'stack'])
  }
  check('no_external_requests', external.length === 0, external.slice(0, 5).join(' '))
  const legacyWire = wireViolations(log.wire)
  check('requests_use_current_wire', ['/history?', '/ws?', '/book?'].every(p => log.wire.some(u => u.startsWith(p))) && legacyWire.length === 0, legacyWire.slice(0, 3).join(' '))
  metric('server', { historyTotal: log.history.length, historyKinds: historyCounts(log.history), historyByStage: Object.fromEntries([...new Set(log.history.map(r => r.stage))].map(st => [st, historyCounts(log.history.filter(r => r.stage === st))])), wsUpgrades: log.wsUpgrades, bookUpgrades: log.bookUpgrades, bookFrames: log.bookFrames, liveFrames: log.liveFrames, missing: [...new Set(log.other404)] })
  exitCode = checks.every(c => c.ok) ? 0 : 1
} catch (e) {
  check('harness_completed', false, e.stack || e.message)
} finally {
  clearInterval(bookTimer); clearInterval(heartbeat)
  for (const s of allSockets) s.destroy()
  server.closeAllConnections?.(); await new Promise(r => server.close(() => r()))
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ static: STATIC, checks, metrics }, null, 2))
  const failed = checks.filter(c => !c.ok)
  console.log(`SUMMARY ${checks.length - failed.length}/${checks.length} passed${failed.length ? ' · FAILED: ' + failed.map(c => c.name).join(', ') : ''}`)
  console.log(`RESULTS ${path.join(OUT, 'results.json')}`)
  process.exit(exitCode)
}
