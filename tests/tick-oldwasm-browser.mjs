// Real-browser compatibility check: the REAL pre-tick public order-book module
// (built from k0Iry/cvd-indicators HEAD against its pinned OLD SDK rev) runs in
// Chromium through THIS checkout's WasmPluginHost + cvd_browser_host.wasm +
// plugin Worker. Asserts: the exact old OP_BOOK body still computes; a body
// carrying `tick_size` is refused by the host before reaching the module that
// did not opt in (nonfatal); the module keeps working afterwards.
//   CVD_HOST_WASM   cvd_browser_host.wasm built from this checkout
//   CVD_OLD_BOOK_WASM  cvd_indicator_orderbook.wasm (old SDK)
//   CVD_CHROMIUM    default /usr/bin/chromium
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { launchChromium } from './chromium-launch.mjs'
import { teardown } from './harness-teardown.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const HOST = process.env.CVD_HOST_WASM, OLD = process.env.CVD_OLD_BOOK_WASM
assert.ok(HOST && OLD, 'CVD_HOST_WASM and CVD_OLD_BOOK_WASM are required')
const page = `<!doctype html><meta charset="utf-8"><script type="module">
import { WasmPluginHost } from '/static/wasm-host/host-bridge.js'
const get = async u => new Uint8Array(await (await fetch(u)).arrayBuffer())
const r = { steps: [] }; const step = (name, ok, detail) => r.steps.push({ name, ok: !!ok, detail })
const body = extra => JSON.stringify({ source: { exchange: 'binance', market: 'usdm', symbol: 'BTC' }, base: 'BTC', quote: 'USDT', generation: 1, seq: 7, exchange_time_ms: 1700000000000,
  bids: [[100.0, 1.5], [99.9, 2]], asks: [[100.1, 1], [100.2, 3]], coverage: { bid_floor: 99.9, ask_ceiling: 100.2 }, ...extra })
try {
  const host = await WasmPluginHost.create(await get('/a/host.wasm'), { workerUrl: new URL('/static/wasm-host/plugin-worker.js', location.origin) })
  await host.load(1, await get('/a/old.wasm'), '{}')
  step('old_module_loaded', true)
  const a = JSON.parse(await host.compute(1, 'book:binance/usdm/BTC', 1, 4, body({})))
  step('old_body_computes', a.rows?.length > 0 && a.best_bid === 100 && a.best_ask === 100.1, { rows: a.rows?.length, unit: a.unit })
  try { await host.compute(1, 'book:binance/usdm/BTC', 1, 4, body({ tick_size: '0.1' })); step('undeclared_tick_refused', false, 'resolved') }
  catch (e) { step('undeclared_tick_refused', e.code === 'invalid_input', e.code + ': ' + e.message) }
  const b = JSON.parse(await host.compute(1, 'book:binance/usdm/BTC', 1, 4, body({ seq: 8 })))
  step('module_still_healthy', b.rows?.length === a.rows.length, { rows: b.rows?.length })
} catch (e) { step('unexpected', false, String(e?.code) + ': ' + String(e?.message ?? e)) }
window.__r = r
</script>`
const files = { '/a/host.wasm': HOST, '/a/old.wasm': OLD }
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0]
  if (u === '/page.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page) }
  const f = files[u] ?? (u.startsWith('/static/wasm-host/') ? path.join(ROOT, 'static/wasm-host', path.basename(u)) : null)
  if (!f || !fs.existsSync(f)) { res.writeHead(404); return res.end() }
  res.writeHead(200, { 'content-type': f.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', 'cache-control': 'no-store' })
  fs.createReadStream(f).pipe(res)
})
const sockets = new Set(); server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
await new Promise(r => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const profile = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'cvd-tick-old-'))
const { child: chrome, promise: started } = launchChromium({ bin: process.env.CVD_CHROMIUM || '/usr/bin/chromium', profile })
let result, ws
try {
  const st = await started
  const targets = await fetch(`http://${new URL(st.wsUrl).host}/json/list`).then(r => r.json())
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }) })
  let seq = 0; const pend = new Map()
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } })
  const cdp = (method, params = {}) => new Promise(r => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
  await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/page.html` })
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    const v = await cdp('Runtime.evaluate', { expression: 'JSON.stringify(window.__r || null)', returnByValue: true })
    const s = v.result?.result?.value
    if (s && s !== 'null') { result = JSON.parse(s); break }
    await new Promise(r => setTimeout(r, 200))
  }
} finally {
  try { ws?.close() } catch (_) {}
  const td = await teardown({ child: chrome, server, sockets, profileDir: profile })
  if (!td.ok) { process.exitCode = 1; console.log('teardown failed', JSON.stringify(td)) }
}
assert.ok(result, 'page produced no result')
for (const s of result.steps) console.log(`${s.ok ? 'PASS' : 'FAIL'} ${s.name} — ${typeof s.detail === 'object' ? JSON.stringify(s.detail) : s.detail ?? ''}`)
assert.equal(result.steps.filter(s => !s.ok).length, 0)
assert.equal(result.steps.length, 4)
console.log('old book wasm compatibility: 4/4 PASS')
