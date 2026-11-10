#!/usr/bin/env node
// Real-Chromium CDP witness for the PUBLIC segmented_lines renderer
// (createOutputRenderer: one custom segmented-history series + one native tail
// LineSeries) on the shipped LWC vendor, with a chart configured like app.js
// mkChart (hoveredSeriesOnTop:false). PUBLIC SYNTHETIC data only: gaps and
// singletons. Real frames + trusted Input.dispatchMouseEvent pointer moves:
//   - exact history/tail series data (singletons dropped, gaps never bridged);
//   - visible draw: history pixels (custom renderer) and tail pixels (native)
//     present at their points; NOTHING drawn across gaps or at singletons;
//   - one shared price scale covering history + tail;
//   - a reference series in pane 1 supplies every bar time (as app candles do);
//   - hover over history, gap, singleton and tail: crosshair seriesData,
//     hoveredSeries on the tail; data, pane order and pixels unchanged after.
//   node tests/lwc-segmented-hover-browser.mjs
//   CVD_STATIC_ROOT=<dir>  serve an assembled static tree (default ../static)
//   CVD_CHROMIUM=<binary>  browser (default /usr/bin/chromium)
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChromium } from './chromium-launch.mjs'
import { teardown } from './harness-teardown.mjs'

const SRC = path.resolve(process.env.CVD_STATIC_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '../static'))
const CHECKS = ['data', 'scale', 'draw_history', 'draw_tail', 'no_draw_gaps_singletons', 'hover_history', 'hover_gap',
  'hover_singleton', 'hover_tail', 'after_hover_unchanged', 'no_page_errors']

const PAGE = `<!doctype html><html><body style="margin:0;background:#000">
<div id=c style="position:absolute;left:0;top:0;width:600px;height:400px"></div>
<script type=importmap>{"imports":{"lightweight-charts":"/vendor/lightweight-charts-5.3.0/lightweight-charts.standalone.production.mjs"}}</script>
<script type=module>
import * as LWC from "lightweight-charts"
import { createOutputRenderer } from "/js/chart.js"
const T = i => 1700000000 + i * 900
const chart = LWC.createChart(document.getElementById("c"), { width: 600, height: 400, hoveredSeriesOnTop: false,
  layout: { background: { color: "#000000" }, textColor: "#ddd" }, grid: { vertLines: { visible: false }, horzLines: { visible: false } },
  crosshair: { mode: LWC.CrosshairMode.Normal, vertLine: { color: "#2f80ed33" }, horzLine: { color: "#2f80ed33" } } })
const created = []
const proxy = new Proxy(chart, { get(t, k) {
  if (k === "addSeries" || k === "addCustomSeries") return (...a) => { const s = t[k](...a); created.push(s); return s }
  const v = t[k]; return typeof v === "function" ? v.bind(t) : v } })
// layer0: [1,2] gap singleton(5) gap [6,7,8] gap [9,10,11]; layer1: singleton only.
const l0 = [1, 2, null, 5, null, 6, 7, 8, null, 9, 10, 11]
const values = new Map(l0.map((v, i) => [T(i), [v, i === 3 ? 4 : null]]))
const deps = { LightweightCharts: LWC, outputValue: bar => values.get(bar.time) }
const output = { kind: "segmented_lines", paneId: "main", key: "s", tailMarker: true,
  layers: [{ index: 0, color: "#00ffff", lineWidth: 3 }, { index: 1, color: "#ffff00", lineWidth: 3 }] }
const bars = l0.map((_, i) => ({ time: T(i) }))
// Every bar time exists on the time scale, as candles provide in the app (separate pane).
const ref = chart.addSeries(LWC.LineSeries, { color: "#808080", lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, 1)
ref.setData(bars.map((b, i) => ({ time: b.time, value: i })))
const r = createOutputRenderer(proxy, deps, output, 0)
r.render(bars)
chart.timeScale().fitContent()
let last = null
chart.subscribeCrosshairMove(p => { last = p })
const [hist, tail] = created
const xy = (i, v) => ({ x: chart.timeScale().timeToCoordinate(T(i)), y: tail.priceToCoordinate(v) })
// Max match count of an exact RGB over all canvases in a 7x7 box at (x, y).
function pixels(x, y, rgb) {
  let best = 0
  for (const cv of document.querySelectorAll("#c canvas")) {
    const b = cv.getBoundingClientRect(); if (!b.width) continue
    const sx = cv.width / b.width, sy = cv.height / b.height
    const px = Math.round((x - b.left) * sx), py = Math.round((y - b.top) * sy)
    if (px < 3 || py < 3 || px > cv.width - 4 || py > cv.height - 4) continue
    const d = cv.getContext("2d").getImageData(px - 3, py - 3, 7, 7).data
    let n = 0; for (let k = 0; k < d.length; k += 4) if (Math.abs(d[k] - rgb[0]) < 8 && Math.abs(d[k + 1] - rgb[1]) < 8 && Math.abs(d[k + 2] - rgb[2]) < 8 && d[k + 3] > 200) n++
    best = Math.max(best, n)
  }
  return best
}
window.__seg = {
  T, xy, pixels, r,
  data: () => ({ count: r.seriesCount(), hist: hist.data().map(p => [p.time, p.value, !!p.start]), tail: tail.data().map(p => [p.time, p.value]),
    histOpts: hist.options().color, tailOpts: tail.options().color, order: chart.panes()[0].getSeries().map(s => created.indexOf(s)) }),
  scale: () => { const top = tail.coordinateToPrice(0), bottom = tail.coordinateToPrice(chart.panes()[0].getHeight());
    return { top, bottom, same: hist.priceToCoordinate(7) === tail.priceToCoordinate(7), histScale: hist.options().priceScaleId ?? null, tailScale: tail.options().priceScaleId ?? null } },
  hover: () => last && { time: last.time ?? null, hist: last.seriesData.get(hist)?.value ?? null, tail: last.seriesData.get(tail)?.value ?? null,
    hoveredTail: last.hoveredSeries === tail, hoveredHist: last.hoveredSeries === hist },
  reset: () => { last = null },
  frames: n => new Promise(res => { let k = n; const f = () => (--k <= 0 ? res(true) : requestAnimationFrame(f)); requestAnimationFrame(f) }),
}
window.__ready = true
</script></body></html>`

const types = { '.mjs': 'text/javascript', '.js': 'text/javascript' }
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  if (p === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(PAGE) }
  const f = path.join(SRC, path.normalize(p))
  if (!f.startsWith(SRC + path.sep) || !fs.existsSync(f)) { res.writeHead(404); return res.end() }
  res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' }); fs.createReadStream(f).pipe(res)
})
const sockets = new Set()
server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
await new Promise(r => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const profile = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'lwc-seg-'))
const { child: chrome, promise: started } = launchChromium({ bin: process.env.CVD_CHROMIUM || '/usr/bin/chromium', profile, extraArgs: ['--window-size=800,600', '--force-device-scale-factor=1'] })
const bounded = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms) })]).finally(() => clearTimeout(t)) }
const results = {}, errors = []
const check = (name, ok, detail) => { results[name] = { ok: !!ok, detail }; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`) }
let ws, code = 1
try {
  const st = await started
  const targets = await bounded(fetch(`http://${new URL(st.wsUrl).host}/json/list`).then(r => r.json()), 10000, 'CDP /json/list')
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
  await bounded(new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', () => j(new Error('CDP ws error')), { once: true }) }), 10000, 'CDP open')
  let seq = 0; const pend = new Map()
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data)
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 500))
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value ?? a.description).join(' '))
  })
  const cdp = async (method, params = {}) => { const id = ++seq; const m = await bounded(new Promise(r => { pend.set(id, r); ws.send(JSON.stringify({ id, method, params })) }), 15000, `CDP ${method}`).finally(() => pend.delete(id)); if (m.error) throw new Error(method + ' ' + JSON.stringify(m.error)); return m.result }
  const ev = async expression => { const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 800)); return r.result.value }
  await cdp('Runtime.enable')
  await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/` })
  const deadline = Date.now() + 20000
  while (!(await ev('window.__ready === true').catch(() => false))) { if (Date.now() > deadline) throw new Error('page not ready in 20s: ' + errors.join(' | ')); await new Promise(r => setTimeout(r, 50)) }
  await ev('__seg.frames(3)')
  const T = i => 1700000000 + i * 900
  const CYAN = [0, 255, 255], TAILC = [0, 255, 255]
  const d0 = await ev('__seg.data()')
  const wantHist = [[T(0), 1, true], [T(1), 2, false], [T(5), 6, true], [T(6), 7, false], [T(7), 8, false]]
  const wantTail = [[T(9), 9], [T(10), 10], [T(11), 11]]
  check('data', d0.count === 2 && JSON.stringify(d0.hist) === JSON.stringify(wantHist) && JSON.stringify(d0.tail) === JSON.stringify(wantTail) && JSON.stringify(d0.order) === '[0,1]', d0)
  const sc = await ev('__seg.scale()')
  check('scale', sc.same && sc.histScale === sc.tailScale && sc.bottom <= 1 && sc.top >= 11, sc)
  const px = (i, v) => ev(`(() => { const p = __seg.xy(${i}, ${v}); return __seg.pixels(p.x, p.y, ${JSON.stringify(CYAN)}) })()`)
  // History pixels at interior history points (custom renderer).
  const hp = { t0_5: await ev(`(() => { const a = __seg.xy(0, 1), b = __seg.xy(1, 2); return __seg.pixels((a.x + b.x) / 2, (a.y + b.y) / 2, ${JSON.stringify(CYAN)}) })()`), t6: await px(6, 7) }
  check('draw_history', hp.t0_5 > 0 && hp.t6 > 0, hp)
  const tp = { t10: await px(10, 10), t9_5: await ev(`(() => { const a = __seg.xy(9, 9), b = __seg.xy(10, 10); return __seg.pixels((a.x + b.x) / 2, (a.y + b.y) / 2, ${JSON.stringify(TAILC)}) })()`) }
  check('draw_tail', tp.t10 > 0 && tp.t9_5 > 0, tp)
  // Would-be bridges across gaps and singleton points must stay empty (no layer colour at all).
  const blank = async (i, v) => (await ev(`(() => { const p = __seg.xy(${i}, ${v}); return __seg.pixels(p.x, p.y, ${JSON.stringify(CYAN)}) + __seg.pixels(p.x, p.y, [255, 255, 0]) })()`))
  const gaps = { bridge_t3_v4: await blank(3, 4), singleton_t3_v5: await blank(3, 5), bridge_t8_v8_5: await blank(8, 8.5), layer1_singleton_t3_v4: await blank(3, 4) }
  check('no_draw_gaps_singletons', Object.values(gaps).every(n => n === 0), gaps)
  // Trusted pointer movement through CDP.
  const move = async (i, v) => {
    const p = await ev(`__seg.xy(${i}, ${v})`)
    await ev('__seg.reset()')
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y })
    const until = Date.now() + 5000
    let h = null
    while (!(h = await ev('__seg.hover()'))) { if (Date.now() > until) throw new Error(`no crosshair after pointer move at ${i}`); await ev('__seg.frames(1)') }
    await ev('__seg.frames(2)')
    return h
  }
  let h = await move(6, 7); check('hover_history', h.time === T(6) && h.hist === 7 && h.tail === null, h)
  h = await move(4, 5); check('hover_gap', h.time === T(4) && h.hist === null && h.tail === null, h)
  h = await move(3, 5); check('hover_singleton', h.time === T(3) && h.hist === null && h.tail === null, h)
  h = await move(10, 10); check('hover_tail', h.time === T(10) && h.tail === 10 && h.hist === null && h.hoveredTail, h)
  const d1 = await ev('__seg.data()')
  const after = { hist6: await px(6, 7), tail10: await px(10, 10), gaps: await blank(3, 4) + await blank(8, 8.5) }
  check('after_hover_unchanged', JSON.stringify(d1) === JSON.stringify(d0) && after.hist6 > 0 && after.tail10 > 0 && after.gaps === 0, { after, order: d1.order })
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 590 })
  check('no_page_errors', errors.length === 0, errors)
  const names = Object.keys(results)
  code = JSON.stringify(names) === JSON.stringify(CHECKS) && names.every(n => results[n].ok) ? 0 : 1
} catch (e) {
  console.log('FAIL harness ' + String(e?.stack ?? e).slice(0, 1500))
} finally {
  try { ws?.close() } catch (_) {}
  const td = await teardown({ child: chrome, server, sockets, profileDir: profile })
  if (!td.ok) { console.log('TEARDOWN FAIL ' + JSON.stringify(td)); code = code || 2 } else console.log('teardown ok')
}
console.log(code ? 'RED' : `${CHECKS.length}/${CHECKS.length} segmented draw+hover checks GREEN`)
process.exit(code)
