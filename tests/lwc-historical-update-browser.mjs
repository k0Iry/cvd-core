#!/usr/bin/env node
// Real-Chromium regression at the DIRECT Lightweight Charts boundary for
// upstream #2194 (fixed in 5.3.0): `series.update(point, true)` (historical
// update) at a timestamp the series has no row for — the time exists only as
// whitespace or only on another series — must INSERT, never overwrite the next
// row; a whitespace historical update must never remove the next row.
// Deliberately calls series.update() directly with NO suffix replay, so the
// app's tailUpdate replay (covered by lwc-tail-update-browser.mjs) cannot mask
// a library defect. Exact time keys/values of the series are asserted.
//   node tests/lwc-historical-update-browser.mjs
//   CVD_STATIC_ROOT=<dir>   serve an assembled static tree (core-app-gate)
//   CVD_LWC_MODULE=<file>   load another LWC build, e.g. old 5.1.0 (RED control)
//   CVD_CHROMIUM=<binary>   browser (default /usr/bin/chromium)
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { teardown } from './harness-teardown.mjs'

const SRC = path.resolve(process.env.CVD_STATIC_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '../static'))
const LWC = process.env.CVD_LWC_MODULE ? path.resolve(process.env.CVD_LWC_MODULE)
  : path.join(SRC, 'vendor/lightweight-charts-5.3.0/lightweight-charts.standalone.production.mjs')
const CASES = ['insert-other-series-only', 'insert-into-whitespace', 'whitespace-absent-keeps-next',
  'whitespace-existing-keeps-next', 'insert-after-data-reset', 'insert-late-added-series']
const SERIES = ['Line', 'Histogram']
const WANT = CASES.length * SERIES.length, DEADLINE_MS = 60000, MAX_STDOUT = 1 << 20

const PAGE = `<!doctype html><html><body><div id=c style="width:600px;height:400px"></div>
<script type=importmap>{"imports":{"lightweight-charts":"/lwc-under-test.mjs"}}</script>
<script type=module>
import * as LWC from "lightweight-charts"
const out = ["VERSION " + LWC.version()]
const T = i => 1700000000 + i * 900
const snap = s => JSON.stringify(s.data().map(p => [p.time, p.value ?? null]))
const rows = pairs => JSON.stringify(pairs.map(([i, v]) => [T(i), v]))
const pts = pairs => pairs.map(([i, v]) => (v === null ? { time: T(i) } : { time: T(i), value: v }))
const cases = {
  // T2 exists on the time scale only through another series.
  "insert-other-series-only": (chart, kind) => {
    const other = chart.addSeries(LWC.LineSeries); other.setData(pts([[0, 1], [1, 1], [2, 1], [3, 1], [4, 1]]))
    const s = chart.addSeries(LWC[kind + "Series"]); s.setData(pts([[0, 10], [1, 11], [3, 13], [4, 14]]))
    s.update({ time: T(2), value: 12 }, true)
    return [s, rows([[0, 10], [1, 11], [2, 12], [3, 13], [4, 14]])]
  },
  // T2 is a whitespace row of the series itself.
  "insert-into-whitespace": (chart, kind) => {
    const s = chart.addSeries(LWC[kind + "Series"]); s.setData(pts([[0, 10], [1, 11], [2, null], [3, 13], [4, 14]]))
    s.update({ time: T(2), value: 12 }, true)
    return [s, rows([[0, 10], [1, 11], [2, 12], [3, 13], [4, 14]])]
  },
  // Whitespace update at a time the series has no row for: next row survives.
  "whitespace-absent-keeps-next": (chart, kind) => {
    const other = chart.addSeries(LWC.LineSeries); other.setData(pts([[0, 1], [1, 1], [2, 1], [3, 1], [4, 1]]))
    const s = chart.addSeries(LWC[kind + "Series"]); s.setData(pts([[0, 10], [1, 11], [3, 13], [4, 14]]))
    s.update({ time: T(2) }, true)
    return [s, rows([[0, 10], [1, 11], [3, 13], [4, 14]])]
  },
  // Whitespace update replacing an existing value: only that row clears.
  "whitespace-existing-keeps-next": (chart, kind) => {
    const s = chart.addSeries(LWC[kind + "Series"]); s.setData(pts([[0, 10], [1, 11], [2, 12], [3, 13], [4, 14]]))
    s.update({ time: T(2) }, true)
    return [s, rows([[0, 10], [1, 11], [3, 13], [4, 14]])]
  },
  // Repeated setData (app data reset) followed by a historical insert.
  "insert-after-data-reset": (chart, kind) => {
    const other = chart.addSeries(LWC.LineSeries); other.setData(pts([[0, 1], [1, 1], [2, 1], [3, 1], [4, 1]]))
    const s = chart.addSeries(LWC[kind + "Series"]); s.setData(pts([[0, 9], [1, 9], [2, 9], [3, 9], [4, 9]]))
    s.setData(pts([[0, 10], [1, 11], [3, 13], [4, 14]]))
    s.update({ time: T(2), value: 12 }, true)
    return [s, rows([[0, 10], [1, 11], [2, 12], [3, 13], [4, 14]])]
  },
  // Series added after the time scale already holds denser points (dynamic panes).
  "insert-late-added-series": (chart, kind) => {
    const other = chart.addSeries(LWC.LineSeries); other.setData(pts([[0, 1], [1, 1], [2, 1], [3, 1], [4, 1]]))
    const s = chart.addSeries(LWC[kind + "Series"], {}, 1); s.setData(pts([[0, 10], [3, 13], [4, 14]]))
    s.update({ time: T(1), value: 11 }, true); s.update({ time: T(2), value: 12 }, true)
    return [s, rows([[0, 10], [1, 11], [2, 12], [3, 13], [4, 14]])]
  },
}
for (const kind of ${JSON.stringify(SERIES)}) for (const name of ${JSON.stringify(CASES)}) {
  const el = document.createElement("div"); el.style.cssText = "width:600px;height:400px"; document.body.appendChild(el)
  const chart = LWC.createChart(el, { width: 600, height: 400 })
  try {
    const [s, want] = cases[name](chart, kind)
    const got = snap(s)
    out.push((got === want ? "PASS " : "FAIL ") + kind + "/" + name + (got === want ? "" : " got " + got + " want " + want))
  } catch (e) { out.push("FAIL " + kind + "/" + name + " threw " + String(e?.message ?? e).slice(0, 300)) }
  chart.remove(); el.remove()
}
document.body.dataset.result = JSON.stringify(out)
</script></body></html>`

const sockets = new Set()
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  if (p === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(PAGE) }
  if (p === '/lwc-under-test.mjs' && fs.existsSync(LWC)) { res.writeHead(200, { 'content-type': 'text/javascript' }); return fs.createReadStream(LWC).pipe(res) }
  res.writeHead(404); res.end()
})
server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
await new Promise(r => server.listen(0, '127.0.0.1', r))
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwc-hist-'))
const child = spawn(process.env.CVD_CHROMIUM || '/usr/bin/chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  `--user-data-dir=${profileDir}`, '--virtual-time-budget=5000', '--dump-dom', `http://127.0.0.1:${server.address().port}/`], { stdio: ['ignore', 'pipe', 'ignore'] })
let code = 1
try {
  const run = await new Promise(resolve => {
    let s = '', done = false, overflow = false
    const finish = (status, extra = {}) => { if (!done) { done = true; clearTimeout(timer); resolve({ dom: s, status, overflow, ...extra }) } }
    const timer = setTimeout(() => finish('deadline'), DEADLINE_MS)
    child.stdout.on('data', d => { if (s.length + d.length > MAX_STDOUT) overflow = true; else s += d.toString() })
    child.on('close', (exit, signal) => finish(exit === 0 && !signal ? 'ok' : 'exit', { exit, signal }))
    child.on('error', e => finish('spawn', { error: String(e) }))
  })
  const m = run.dom.match(/data-result="([^"]*)"/)
  const lines = m ? JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')) : ['FAIL no result']
  if (run.status !== 'ok' || run.overflow) lines.push(`FAIL child ${run.status} exit=${run.exit} signal=${run.signal} overflow=${run.overflow}${run.error ? ' ' + run.error : ''}`)
  for (const l of lines) console.log(l)
  const results = lines.filter(l => !l.startsWith('VERSION '))
  code = results.length === WANT && run.status === 'ok' && !run.overflow && results.every(l => l.startsWith('PASS ')) ? 0 : 1
  console.log(code ? 'RED' : `${WANT}/${WANT} historical-update cases GREEN`)
} finally {
  const td = await teardown({ child, server, sockets, profileDir })
  if (!td.ok) { console.log('TEARDOWN FAIL ' + JSON.stringify(td)); code = code || 2 }
}
process.exit(code)
