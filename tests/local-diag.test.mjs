// Privacy-safe fault diagnostics for REGULAR bar indicators (CVD Flow etc.):
// the shared host-bridge sanitizer/digest/ownership (faultDiag / currentDiag /
// diagText) bound by the coordinator-driven createLocalCompute driver (REAL
// Rust coordinator, scripted host) and shown in the real generic indicators
// menu / state UI (app.js in the vm harness). Also checks the shared module
// resolves identically from every entrypoint (served page, file: tests).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { createLocalCompute, createCoordinator, faultDiag, currentDiag, diagText, shortDigest, sanitizeDiag } from '../static/wasm-host/host-bridge.js'
import * as panelMod from '../static/js/book-panel.js'

const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL('../static/wasm-host/cvd_browser_coordinator.wasm', import.meta.url))
const { harness } = createRequire(import.meta.url)('./app-harness.cjs')
// The exact versioned host-bridge specifier book-panel.js imports (no hardcoded build tag).
const PANEL_SRC = fs.readFileSync(new URL('../static/js/book-panel.js', import.meta.url), 'utf8')
const BRIDGE_VERSION = PANEL_SRC.match(/from "\.\.\/wasm-host\/host-bridge\.js\?v=([\w.-]+)"/)?.[1]
const importVersionedBridge = () => { assert.ok(BRIDGE_VERSION, 'book-panel imports a versioned host-bridge'); return import(`../static/wasm-host/host-bridge.js?v=${BRIDGE_VERSION}`) }
const INPUT_FIELDS = ['po', 'ph', 'pl', 'price_close', 'apo', 'aph', 'apl', 'apc', 'cvd_usdt', 'ac', 'delta_usdt', 'ad', 'bvb', 'abvb', 'svb', 'asvb', 'buy_volume_usdt', 'agb', 'sell_volume_usdt', 'ags']
const wire = t => Object.fromEntries([['time', t], ...INPUT_FIELDS.map((f, i) => [f, i + t / 60]), ['trades', 3]])
const bars = n => Array.from({ length: n }, (_, i) => wire((i + 1) * 60))
const scope = { exchange: 'binance', market: 'usdm', symbol: 'BTCUSDT', tf: '30m', mode: 'aggregate' }
const tick = (n = 8) => new Promise(r => { let i = 0; const f = () => ++i >= n ? r() : setTimeout(f, 0); f() })
const out = times => JSON.stringify({ times, series: {} })
const SHA = 'c0ffee' + 'b'.repeat(58)
const SECRET = 'raw /home/u/secret.rs BTC 101.5'
const err = (code, diag) => Object.assign(new Error(SECRET), { code, diag })
const BUILD = 'local-wasm-' + '21'.repeat(32)
const DIAG = { origin: 'worker', bucket: 'wasm_runtime', phase: 'compute', hidden: false, build: BUILD, workerBuild: BUILD }
const plugin = (over = {}) => ({ id: 'flow', bytes: new ArrayBuffer(1), params: { secret: 4242 }, loadKey: `${SHA}|{"secret":4242}`, digest: SHA, ...over })

// Scripted host: loads per `loadImpl`; computes stay pending for the test.
async function setup(loadImpl = () => Promise.resolve({ descriptor: { live: true, context: { bars: 2 } } })) {
  const pending = [], statuses = [], logs = []
  const host = { load: (inst, b, params) => loadImpl(inst, params), compute: (inst, sk, rev, op, body) => new Promise((resolve, reject) => pending.push({ resolve, reject, inst, op, body: JSON.parse(body) })),
    supersede: () => 0, disable() {} }
  const coord = await createCoordinator(COORD)
  const c = createLocalCompute({ host, coord, onResult() {}, onStatus: (id, s) => statuses.push([id, s.state, s.code]), log: (...a) => logs.push(a) })
  return { c, pending, statuses, logs }
}
const answer = p => p.resolve(out(p.op === 1 ? p.body.bars.slice(p.body.output_from).map(b => b.time) : p.op === 2 ? [p.body.bars.at(-1).time] : p.body.ops.map(o => o.bar.time)))
const demand = (c, rev = 1, n = 20) => c.setDemand({ scope, scopeKey: 's', revision: rev, historyRevision: 1, bars: bars(n) })
const noLeak = (x, ctx = '') => assert.doesNotMatch(JSON.stringify(x) ?? '', /secret|4242|home|101\.5|\|\{|c0ffeebbbbbbb/, ctx)

test('shared helpers: one sanitizer for book + bars, unknown metadata dropped, digest prefix only', async () => {
  // file: tests import the unversioned URL; the panel imports the versioned
  // one (same URL as app.js in the served page) -> the SAME shared function.
  const versioned = await importVersionedBridge()
  assert.equal(panelMod.bookDiag, versioned.faultDiag, 'book panel uses the shared function')
  assert.equal(versioned.faultDiag.toString(), faultDiag.toString())
  const g = faultDiag({ ...DIAG, message: SECRET, path: '/x', params: { a: 1 }, loadKey: 'k' }, 'trap', shortDigest(SHA))
  assert.deepEqual(Object.keys(g), ['code', 'origin', 'bucket', 'phase', 'hidden', 'build', 'workerBuild', 'digest'])
  assert.equal(g.digest, 'c0ffeebbbbbb'); noLeak(g)
  assert.equal(faultDiag({ origin: 'bogus' }, 'trap'), null)
  assert.equal(faultDiag(DIAG, 'Trap; rm'), null)
  assert.equal(faultDiag(DIAG, 'trap', SHA).digest, null)
  assert.deepEqual({ ...faultDiag({ origin: 'deadline', bucket: 'JS', build: '../x', hidden: 'yes' }, 'deadline') },
    { code: 'deadline', origin: 'deadline', bucket: null, phase: null, hidden: null, build: null, workerBuild: null, digest: null })
  assert.equal(currentDiag(g, 'trap'), g); assert.equal(currentDiag(g, 'deadline'), null); assert.equal(currentDiag(g, undefined), null)
  assert.equal(diagText(null), ''); assert.equal(diagText({ origin: 7 }), '')
  assert.equal(diagText(g), `worker · wasm runtime · compute · visible · host ${BUILD} · wasm c0ffeebbbbbb`)
  assert.deepEqual(sanitizeDiag(g) && Object.keys(sanitizeDiag(g)), ['origin', 'bucket', 'phase', 'hidden', 'build', 'workerBuild'])
})

test('driver: admitted compute fault keeps the exact err.diag (+digest prefix); recovery clears it', async () => {
  const { c, pending, logs } = await setup()
  c.setPlugins([plugin()]); demand(c); await tick()
  pending.shift().reject(err('trap', DIAG)); await tick()
  assert.equal(c.fault('flow')?.code, 'trap')
  assert.deepEqual({ ...c.diag('flow') }, { code: 'trap', ...DIAG, digest: 'c0ffeebbbbbb' })
  noLeak(c.diag('flow')); noLeak(logs.map(l => l.filter(x => typeof x !== 'object')), 'diag never logged')
  assert.ok(!JSON.stringify(logs).includes('wasm_runtime'), 'metadata not logged')
  // Explicit retry (same loadKey): cleared at once, and recovery stays clear.
  c.clearFault('flow'); assert.equal(c.diag('flow'), null)
  c.setPlugins([plugin()]); await tick()
  for (let i = 0; i < 4 && pending.length; i++) { answer(pending.shift()); await tick() }
  assert.equal(c.fault('flow'), null); assert.equal(c.diag('flow'), null)
})

test('driver: load fault diag (compile bucket); unknown metadata => fault unchanged, no diag', async () => {
  let mode = 'compile'
  const { c } = await setup(() => Promise.reject(mode === 'compile' ? err('malformed_module', { origin: 'worker', bucket: 'wasm_compile', phase: 'load', build: BUILD })
    : err('trap', { origin: 'evil', bucket: 'js', note: SECRET })))
  c.setPlugins([plugin()]); demand(c); await tick()
  assert.equal(c.fault('flow')?.code, 'malformed_module', 'load failure faults with its code')
  const g = c.diag('flow')
  assert.deepEqual([g.code, g.origin, g.bucket, g.phase, g.build, g.digest], ['malformed_module', 'worker', 'wasm_compile', 'load', BUILD, 'c0ffeebbbbbb'])
  mode = 'unknown'; c.clearFault('flow'); c.setPlugins([plugin()]); await tick()
  assert.ok(c.fault('flow'), 'still faulted (algorithm unchanged)')
  assert.equal(c.diag('flow'), null, 'unknown origin: no diag, and the previous one is gone')
})

test('driver: same-code refault without metadata never shows the old diag', async () => {
  const { c, pending } = await setup()
  c.setPlugins([plugin()]); demand(c); await tick()
  pending.shift().reject(err('trap', DIAG)); await tick()
  assert.ok(c.diag('flow'))
  c.clearFault('flow'); c.setPlugins([plugin()]); await tick()
  pending.shift().reject(err('trap', undefined)); await tick()
  assert.equal(c.fault('flow')?.code, 'trap'); assert.equal(c.diag('flow'), null)
})

test('driver: stale completion of a replaced (params/reload) instance never attaches; no cross-instance leakage', async () => {
  const { c, pending } = await setup()
  c.setPlugins([plugin(), plugin({ id: 'cvd', loadKey: 'k2', digest: 'fnv64:0123456789abcdef:9' })]); demand(c); await tick()
  const flowInst = c.runtime('flow').instance
  const flowOld = pending.find(p => p.inst === flowInst)
  assert.ok(flowOld, 'flow call in flight')
  // Params change => new loadKey => instance replaced while its call is in flight.
  c.setPlugins([plugin({ params: {}, loadKey: `${SHA}|{}` }), plugin({ id: 'cvd', loadKey: 'k2', digest: 'fnv64:0123456789abcdef:9' })]); await tick()
  flowOld.reject(err('trap', DIAG)); pending.splice(pending.indexOf(flowOld), 1); await tick()
  assert.equal(c.diag('flow'), null, 'stale failure fenced: no diag')
  // Fault only `cvd`: its digest is the fnv prefix; `flow` stays clean.
  assert.equal(c.diag('flow'), null, 'stale failure fenced: no diag')
  // Fault only `cvd` (its own digest = fnv prefix); `flow` (new instance) stays clean.
  const cvdInst = c.runtime('cvd').instance
  pending.splice(0).filter(p => p.inst === cvdInst).forEach(p => p.reject(err('trap', DIAG))); await tick()
  assert.equal(c.fault('cvd')?.code, 'trap'); assert.equal(c.diag('cvd').digest, '0123456789ab')
  assert.equal(c.fault('flow'), null); assert.equal(c.diag('flow'), null, 'no cross-instance leakage')
  // Membership removal drops the diagnostic with the instance.
  c.setPlugins([]); assert.equal(c.diag('flow'), null); assert.equal(c.diag('cvd'), null)
})

test('UI: generic indicators menu + state show the shared diagnostic only while faulted', async () => {
  const h = harness()
  const { c, pending } = await setup()
  h.run('globalThis').__lc = c
  h.run('localCompute = __lc')
  c.setPlugins([plugin()]); demand(c); await tick()
  pending.shift().reject(err('trap', DIAG)); await tick()
  h.run('renderPluginControls()')
  const title = h.run('__pluginRows().find(r => r.dataset.plugin === "flow").title')
  assert.match(title, new RegExp(`fault trap\\) · diagnostic: worker · wasm runtime · compute · visible · host ${BUILD} · wasm c0ffeebbbbbb$`))
  const state = h.run('pluginStateEl.title')
  assert.match(state, /trap · diagnostic: worker · wasm runtime/)
  noLeak(title + state)
  c.clearFault('flow'); h.run('renderPluginControls()')
  assert.doesNotMatch(h.run('__pluginRows().find(r => r.dataset.plugin === "flow").title') + h.run('pluginStateEl.title'), /diagnostic/)
})

test('entrypoints: book-panel resolves the SAME versioned host-bridge URL as app.js; versions coherent', () => {
  const read = f => fs.readFileSync(new URL(f, import.meta.url), 'utf8')
  const app = read('../static/js/app.js'), panel = read('../static/js/book-panel.js'), html = read('../static/index.html')
  const v = /app\.js\?v=([\w-]+)/.exec(html)[1]
  const fromApp = new URL(/from "(\/wasm-host\/host-bridge\.js\?v=[\w-]+)"/.exec(app)[1], 'https://h/').href
  const panelUrl = new URL(/from "(\.\/book-panel\.js\?v=[\w-]+)"/.exec(app)[1], `https://h/js/app.js?v=${v}`).href
  const fromPanel = new URL(/from "(\.\.\/wasm-host\/host-bridge\.js\?v=[\w-]+)"/.exec(panel)[1], panelUrl).href
  assert.equal(fromPanel, fromApp, 'one module instance in the served page')
  assert.equal(fromApp, `https://h/wasm-host/host-bridge.js?v=${v}`)
  for (const s of [app, panel]) for (const m of s.matchAll(/\?v=([\w-]+)/g)) assert.equal(m[1], v)
  assert.equal(typeof panelMod.createBookPanel, 'function', 'file: import resolves')
})
