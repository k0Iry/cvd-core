// Privacy-safe local Book fault diagnostics: capture at the Worker bridge
// (fake host exports + fake Worker, browser-free), sanitization by exact
// enums, per-instance binding in book-panel.js (real coordinator) and
// visibility in the panel fault UI. No raw error text / loadKey / params.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { WasmPluginHost, sanitizeDiag, buildIdOf, HOST_BUILD } from '../static/wasm-host/host-bridge.js'
import { createBookPanel, bookDiag } from '../static/js/book-panel.js'
import { shortDigest, diagText, faultDiag, currentDiag, createLocalCompute } from '../static/wasm-host/host-bridge.js'
import { createCoordinator } from '../static/wasm-host/host-bridge.js'
const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL('../static/wasm-host/cvd_browser_coordinator.wasm', import.meta.url))
// Two assembled builds: the current one and a stale cached one.
const BUILD = 'local-wasm-' + '20'.repeat(32), STALE = 'local-wasm-' + '19'.repeat(32)
const flush = () => new Promise(r => setImmediate(r))

// ------------------------------------------------ fake trusted host exports
function fakeHostExports() {
  const memory = new WebAssembly.Memory({ initial: 1 })
  let res = { ptr: 0, len: 0 }, nextId = 1
  const write = obj => { const b = new TextEncoder().encode(JSON.stringify(obj)); new Uint8Array(memory.buffer).set(b, 32768); res = { ptr: 32768, len: b.length }; return 0 }
  return {
    memory, host_alloc: () => 1024, host_free() {}, host_result_ptr: () => res.ptr, host_result_len: () => res.len,
    host_limits: () => write({ compile_ms: 1000, instantiate_ms: 1000, compute_ms: 1000 }),
    host_fence(p, n) {
      const c = JSON.parse(new TextDecoder().decode(new Uint8Array(memory.buffer).slice(p, p + n)))
      if (c.cmd === 'start') return write({ generation: 1 })
      if (c.cmd === 'issue') return write({ id: nextId++, generation: 1 })
      if (c.cmd === 'accept') return write({ verdict: 'accepted' })
      if (c.cmd === 'supersede') return write({ dropped: [] })
      return write({})
    },
  }
}
function setup() {
  const workers = []
  globalThis.Worker = class { constructor(url) { this.url = String(url); this.sent = []; workers.push(this) } postMessage(m) { this.sent.push(m) } terminate() { this.dead = true } }
  globalThis.document = { hidden: false }
  const host = new WasmPluginHost(new ArrayBuffer(8), fakeHostExports(), { workerUrl: new URL('http://x/wasm-host/plugin-worker.js?v=' + BUILD), limits: { compute_ms: 50 } })
  host.build = BUILD // HOST_BUILD is null when imported from file: (unversioned)
  return { host, workers }
}
const mod = () => new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
async function loaded(h) {
  const p = h.host.load(7, mod(), '{"secret":1}')
  const w = h.workers.at(-1), m = w.sent[0]
  w.onmessage({ data: { type: 'loaded', id: m.id, instance: 7, generation: 1, scopeKey: m.scopeKey, revision: 0, descriptor: {} } })
  await p
  return w
}
const reason = p => p.then(() => assert.fail('expected rejection'), e => e)

test('descriptor limit reason: host result -> shipped worker -> bridge -> fixed import text', async () => {
  const { importMessage } = await import('../static/wasm-host/host-bridge.js')
  const vm = await import('node:vm')
  const src = fs.readFileSync(new URL('../static/wasm-host/plugin-worker.js', import.meta.url), 'utf8')
  const RAW = 'raw <b>secret</b>'
  const run = async hostError => {
    const memory = new WebAssembly.Memory({ initial: 1 })
    let len = 0
    const result = (obj, st) => { const b = new TextEncoder().encode(JSON.stringify(obj)); new Uint8Array(memory.buffer).set(b, 32768); len = b.length; return st }
    const ok = () => result({}, 0)
    const hostExports = {
      memory, host_alloc: () => 1024, host_free() {}, host_result_ptr: () => 32768, host_result_len: () => len,
      host_validate_module: ok, host_accept_abi: ok, host_check_region: ok,
      host_accept_descriptor: () => result(hostError, 1), host_poison: () => result({ code: 'trap', message: '' }, 1),
    }
    const pluginExports = { memory, cvd_wasm_abi_version: () => 1, cvd_describe: () => 0, cvd_result_ptr: () => 64, cvd_result_len: () => 2 }
    const wasm = { CompileError: WebAssembly.CompileError, RuntimeError: WebAssembly.RuntimeError, LinkError: WebAssembly.LinkError, compile: async () => ({}),
      instantiate: async x => x instanceof Uint8Array ? { instance: { exports: hostExports } } : { exports: pluginExports } }
    const h = setup()
    const rejected = reason(h.host.load(7, mod(), '{}'))
    const w = h.workers.at(-1), sent = w.sent[0], posted = []
    const self = { location: { href: String(w.url) }, postMessage: x => posted.push(x), close() {} }
    vm.runInNewContext(src, { self, WebAssembly: wasm, TextEncoder, TextDecoder, URL, Uint8Array, ArrayBuffer, JSON, Object, String })
    await self.onmessage({ data: { ...sent, hostWasm: new Uint8Array(4), pluginWasm: new ArrayBuffer(8) } })
    assert.equal(posted.length, 1)
    w.onmessage({ data: posted[0] })
    return rejected
  }
  const e = await run({ code: 'bad_descriptor', message: RAW, reason: 'marker_outputs' })
  assert.equal(e.code, 'bad_descriptor')
  assert.deepEqual(importMessage(e), { code: 'bad_descriptor', text: 'invalid plugin descriptor: must declare at most 8 marker outputs' })
  // Missing, unknown, inherited or non-string reasons stay generic; no raw text.
  for (const r of [undefined, RAW, 'constructor', '__proto__', 1, ['marker_outputs']]) {
    const g = await run({ code: 'bad_descriptor', message: RAW, reason: r })
    assert.equal(g.reason, undefined)
    assert.equal(importMessage(g).text, 'invalid plugin descriptor')
    assert.equal(importMessage({ code: 'bad_descriptor', reason: r }).text, 'invalid plugin descriptor')
  }
  // The reason only refines bad_descriptor.
  const other = await run({ code: 'abi_mismatch', message: RAW, reason: 'marker_outputs' })
  assert.equal(other.reason, undefined)
  assert.equal(importMessage(other).text, 'incompatible plugin ABI version')
})

test('build ID follows the repository version scheme exactly', async () => {
  assert.equal(buildIdOf('http://x/a.js?v=' + BUILD), BUILD)
  for (const u of ['http://x/a.js', 'http://x/a.js?v=' + BUILD + 'x', 'http://x/a.js?v=../etc', 'not a url']) assert.equal(buildIdOf(u), null, u)
  assert.equal(HOST_BUILD, null, 'unversioned import => no build claimed')
  // Only the source placeholder and assembled 64-digit tokens; no other short version.
  const vm = await import('node:vm')
  const src = fs.readFileSync(new URL('../static/wasm-host/plugin-worker.js', import.meta.url), 'utf8')
  const digits = n => '1234567890'.repeat(7).slice(0, n)
  // Shipped worker script at a given URL; malformed host WASM makes load report a diag.
  const shippedWorker = (href, post) => {
    const self = { location: { href }, postMessage: post, close () {} }
    vm.runInNewContext(src, { self, WebAssembly, TextEncoder, TextDecoder, URL, Uint8Array, ArrayBuffer, JSON, Object, String })
    return self
  }
  const workerBuildOf = async v => {
    const posted = []
    await shippedWorker('https://x/plugin-worker.js?v=' + v, x => posted.push(x)).onmessage({ data: { type: 'load', id: 1, instance: 1, generation: 1, hostWasm: new Uint8Array([1, 2, 3, 4]), pluginWasm: new ArrayBuffer(8) } })
    assert.equal(posted.length, 1); return posted[0].diag.build
  }
  for (const [v, ok] of [['local-wasm-27', true], ['local-wasm-' + digits(64), true],
    ...['2', '7', '26', '28', '027', '270', '27x'].map(n => ['local-wasm-' + n, false]),
    ...[0, 1, 2, 6, 7, 63, 65].map(n => ['local-wasm-' + digits(n), false]), ['local-wasm-' + digits(63) + 'a', false], ['local-wasm-' + digits(64) + 'x', false], ['x-local-wasm-' + digits(64), false]]) {
    const want = ok ? v : null
    assert.equal(buildIdOf('http://x/a.js?v=' + v), want, 'host ' + v)
    assert.equal(await workerBuildOf(v), want, 'worker ' + v)
    const s = sanitizeDiag({ origin: 'worker', build: v, workerBuild: v })
    assert.deepEqual([s.build, s.workerBuild], [want, want], 'diag ' + v)
  }
  // A real versioned import carries the token to the default worker URL and both diag fields.
  const token = 'local-wasm-' + digits(64)
  const bridge = await import('../static/wasm-host/host-bridge.js?v=' + token)
  assert.equal(bridge.HOST_BUILD, token)
  const urls = []
  globalThis.document = { hidden: false }
  globalThis.Worker = class {
    constructor (url) { urls.push(String(url)); this.self = shippedWorker(String(url), data => this.onmessage({ data })) }
    postMessage (data) { this.self.onmessage({ data }) }
    terminate () {}
  }
  const host = new bridge.WasmPluginHost(new ArrayBuffer(8), fakeHostExports(), {})
  const e = await reason(host.load(7, mod(), '{}'))
  assert.deepEqual(urls, [new URL('../static/wasm-host/plugin-worker.js?v=' + token, import.meta.url).href])
  assert.deepEqual({ ...e.diag }, { origin: 'worker', bucket: 'wasm_compile', phase: 'load', hidden: false, build: token, workerBuild: token })
})

test('worker-reported error: exact-enum bucket + phase + hidden + builds; raw text never in diag; code unchanged', async () => {
  const h = setup(); const w = await loaded(h)
  globalThis.document.hidden = true
  const p = h.host.compute(7, 'book:binance/usdm/BTC', 1, 4, '{}')
  const m = w.sent.at(-1)
  w.onmessage({ data: { type: 'error', id: m.id, instance: 7, generation: 1, scopeKey: m.scopeKey, revision: 1, code: 'trap', message: '/home/u/secret.rs panicked BTC 101.5', fatal: true,
    diag: { bucket: 'wasm_runtime', phase: 'load', build: STALE, extra: 'x' } } })
  const e = await reason(p)
  assert.equal(e.code, 'trap')
  assert.deepEqual({ ...e.diag }, { origin: 'worker', bucket: 'wasm_runtime', phase: 'compute', hidden: true, build: BUILD, workerBuild: STALE })
  assert.doesNotMatch(JSON.stringify(e.diag), /secret|panicked|101|extra/)
  assert.equal(h.host.instances.has(7), false, 'fatal semantics unchanged')
})

test('wrong worker metadata is dropped field by field', async () => {
  const h = setup(); const w = await loaded(h)
  const p = h.host.compute(7, 'k', 1, 4, '{}'); const m = w.sent.at(-1)
  w.onmessage({ data: { type: 'error', id: m.id, instance: 7, generation: 1, scopeKey: 'k', revision: 1, code: 'plugin_error', message: 'm', fatal: false,
    diag: { bucket: 'WASM_RUNTIME', build: BUILD + '; rm -rf', origin: 'deadline' } } })
  const e = await reason(p)
  assert.deepEqual({ ...e.diag }, { origin: 'worker', bucket: null, phase: 'compute', hidden: false, build: BUILD, workerBuild: null })
  assert.equal(h.host.instances.has(7), true, 'nonfatal error keeps the instance')
  // Non-object diag: still sanitized, no throw.
  const p2 = h.host.compute(7, 'k', 2, 4, '{}'); const m2 = w.sent.at(-1)
  w.onmessage({ data: { type: 'error', id: m2.id, instance: 7, generation: 1, scopeKey: 'k', revision: 2, code: 'plugin_error', message: 'm', fatal: false, diag: 'boom' } })
  assert.equal((await reason(p2)).diag.bucket, null)
  assert.equal(sanitizeDiag({ origin: 'evil' }), null)
  assert.equal(sanitizeDiag(null), null)
})

test('browser worker_error / message_error / deadline / load phase are captured at source', async () => {
  for (const [fire, origin] of [[w => w.onerror({ preventDefault() {}, message: 'secret at file:///x' }), 'worker_error'], [w => w.onmessageerror(), 'message_error']]) {
    const h = setup(); const w = await loaded(h)
    const p = h.host.compute(7, 'k', 1, 4, '{}'); fire(w)
    const e = await reason(p)
    assert.equal(e.code, 'trap')
    assert.deepEqual({ ...e.diag }, { origin, bucket: null, phase: 'compute', hidden: false, build: BUILD, workerBuild: null })
  }
  const h = setup()
  const lp = h.host.load(7, mod(), '{}'); h.workers.at(-1).onerror({})
  const le = await reason(lp)
  assert.deepEqual([le.code, le.diag.origin, le.diag.phase], ['trap', 'worker_error', 'load'])
  const d = setup(); const dw = await loaded(d)
  const dp = d.host.compute(7, 'k', 1, 4, '{}')
  const de = await reason(dp) // 50 ms deadline unchanged
  assert.equal(de.code, 'deadline'); assert.equal(de.diag.origin, 'deadline'); assert.equal(de.diag.phase, 'compute')
  assert.ok(dw.dead)
})

test('worker load failure diag has phase load', async () => {
  const h = setup()
  const p = h.host.load(7, mod(), '{}'); const w = h.workers.at(-1); const m = w.sent[0]
  w.onmessage({ data: { type: 'error', id: m.id, instance: 7, generation: 1, scopeKey: m.scopeKey, revision: 0, code: 'trap', message: 'x', fatal: true, diag: { bucket: 'js', build: BUILD } } })
  const e = await reason(p)
  assert.deepEqual([e.diag.phase, e.diag.bucket, e.diag.workerBuild], ['load', 'js', BUILD])
})

test('worker URL is versioned and the worker classifies by fixed bucket only', () => {
  const app = fs.readFileSync(new URL('../static/js/app.js', import.meta.url), 'utf8')
  assert.match(app, /plugin-worker\.js\?v=local-wasm-27"/)
  const worker = fs.readFileSync(new URL('../static/wasm-host/plugin-worker.js', import.meta.url), 'utf8')
  assert.match(worker, /'wasm_runtime'/); assert.match(worker, /'js'/); assert.match(worker, /'wasm_compile'/); assert.match(worker, /'wasm_link'/)
  assert.match(worker, /diag = \{ bucket: [^}]*phase: [^}]*build: BUILD \}/)
})

// ------------------------------------------------ book panel wiring
test('bookDiag / shortDigest validate exactly', () => {
  assert.equal(shortDigest('a'.repeat(64)), 'aaaaaaaaaaaa')
  assert.equal(shortDigest('fnv64:0123456789abcdef:10'), '0123456789ab')
  for (const x of ['A'.repeat(64), 'abc|{"p":1}', null, 'fnv64:xyz:1']) assert.equal(shortDigest(x), null)
  assert.equal(bookDiag({ origin: 'worker' }, 'Trap msg'), null, 'bad code => no diag')
  assert.equal(bookDiag({ origin: 'worker', hidden: 'yes' }, 'trap', 'zz').hidden, null)
  assert.equal(diagText(bookDiag({ origin: 'worker_error', phase: 'compute', hidden: false, build: BUILD, workerBuild: STALE }, 'trap', 'abcdefabcdef')),
    `worker error · compute · visible · host ${BUILD} · worker ${STALE} · wasm abcdefabcdef`)
})

function fakeDom() {
  const doc = { createElement: tag => node(tag) }
  function node(tag) {
    return { tag, className: '', dataset: {}, style: { setProperty() {} }, kids: [], parent: null, ownerDocument: doc, _text: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0,
      get textContent() { return this.kids.length ? this.kids.map(k => k.textContent).join('') : this._text }, set textContent(v) { this._text = String(v); this.kids = [] },
      get firstChild() { return this.kids[0] ?? null }, get lastChild() { return this.kids.at(-1) ?? null }, get children() { return this.kids },
      setAttribute() {}, addEventListener() {},
      append(...c) { for (const k of c) { if (k.parent) k.parent.kids = k.parent.kids.filter(x => x !== k); k.parent = this; this.kids.push(k) } },
      replaceChildren(...c) { for (const k of this.kids) k.parent = null; this.kids = []; this.append(...c) },
      querySelectorAll() { return [] } }
  }
  return node('div')
}
const SHA = 'c0ffee' + 'a'.repeat(58)
const BTC = { exchange: 'binance', market: 'usdm', symbol: 'BTC' }
const frame = (seq) => ({ data: JSON.stringify({ type: 'book', status: 'live', source: BTC, base: 'BTC', quote: 'USDT', generation: 1, seq, rev: seq, bids: [[100, 1]], asks: [[101, 2]], coverage: { bid_floor: 99, ask_ceiling: 102 } }) })
const rows = { unit: 'BTC', best_bid: 100, best_ask: 101, rows: [{ price: 101, bid: 0, ask: 2 }, { price: 100, bid: 1, ask: 0 }] }
async function panel(computeImpl, loadImpl = async () => {}) {
  const coord = await createCoordinator(COORD)
  const sockets = []
  class WS { constructor() { sockets.push(this) } close() {} }
  const host = { load: loadImpl, compute: computeImpl, disable() {}, supersede: () => 0 }
  const root = fakeDom()
  const timers = { setTimeout: () => ({}), clearTimeout() {} }
  const p = createBookPanel({ host, coord, container: root, bookSupported: () => true, wsUrl: () => 'ws://x', WebSocketImpl: WS, timers, now: () => 0 })
  return { p, sockets, root }
}
const spec = (over = {}) => ({ id: 'ob', name: 'OB', bytes: new ArrayBuffer(8), params: { secret: 42 }, loadKey: `${SHA}|{"secret":42}`, digest: SHA, ...over })
const err = (code, diag, msg = 'raw /home/u/secret') => Object.assign(new Error(msg), { code, diag })
const DIAG = { origin: 'worker', bucket: 'wasm_runtime', phase: 'compute', hidden: false, build: BUILD, workerBuild: BUILD }

test('panel: compute fault diag is visible in fault UI and state(); no loadKey/params/raw text', async () => {
  const h = await panel(() => Promise.reject(err('trap', DIAG)))
  h.p.setSource(BTC); h.p.setPlugins([spec()]); await flush()
  h.sockets[0].onmessage(frame(1)); await flush(); await flush()
  const s = h.p.state().plugins[0]
  assert.equal(s.fault, 'trap')
  assert.deepEqual({ ...s.diag }, { code: 'trap', ...DIAG, digest: 'c0ffeeaaaaaa' })
  const box = h.root.kids[1]
  assert.equal(box.kids[1].className, 'book-diag')
  assert.equal(box.kids[1].textContent, `diagnostic: worker · wasm runtime · compute · visible · host ${BUILD} · wasm c0ffeeaaaaaa`)
  const all = h.root.textContent + JSON.stringify(h.p.state())
  assert.doesNotMatch(all, /secret|42|\|\{|home/)
})

test('panel: load fault diag; success clears; stale (fenced) error never writes diag', async () => {
  let loadFail = true
  const h = await panel(() => Promise.resolve(JSON.stringify(rows)), async () => { if (loadFail) throw err('trap', { origin: 'worker_error', phase: 'load' }) })
  h.p.setSource(BTC); h.p.setPlugins([spec()]); await flush(); await flush()
  let s = h.p.state().plugins[0]
  assert.deepEqual([s.fault, s.diag?.origin, s.diag?.phase], ['trap', 'worker_error', 'load'])
  assert.match(h.root.kids[1].textContent, /diagnostic: worker error · load/)
  // Replacement instance (new loadKey) starts clean: no cross-instance leakage.
  loadFail = false
  h.p.setPlugins([spec({ loadKey: `${SHA}|{}`, params: {} })]); await flush(); await flush()
  s = h.p.state().plugins[0]
  assert.deepEqual([s.fault, s.diag], [null, null])
  assert.doesNotMatch(h.root.textContent, /diagnostic/)
})

test('panel: stale completion for a replaced instance cannot attach diag; unknown origin yields no diag, fault unchanged', async () => {
  const pend = []
  const h = await panel(() => new Promise((_, no) => pend.push(no)))
  h.p.setSource(BTC); h.p.setPlugins([spec()]); await flush()
  h.sockets[0].onmessage(frame(1)); await flush()
  h.p.setPlugins([spec({ loadKey: 'other' })]); await flush()      // old instance replaced
  pend.shift()(err('trap', DIAG)); await flush(); await flush()
  assert.equal(h.p.state().plugins[0].diag, null, 'stale fault never attaches')
  // Wrong metadata: unknown origin => no diag but fault semantics unchanged.
  h.sockets[0].onmessage(frame(2)); await flush()
  pend.shift()(err('plugin_error', { origin: 'bogus', bucket: 'js' })); await flush(); await flush()
  const s = h.p.state().plugins[0]
  assert.deepEqual([s.fault, s.diag], ['plugin_error', null])
})

test('worker bucket classifies by exception class dynamically (vm on shipped worker)', async () => {
  const vm = await import('node:vm')
  const src = fs.readFileSync(new URL('../static/wasm-host/plugin-worker.js', import.meta.url), 'utf8')
  const run = async (hostWasm, inject) => {
    const posted = []
    const WA = inject ? Object.assign(Object.create(WebAssembly), { instantiate: async () => { throw inject } }) : WebAssembly
    const self = { location: { href: 'https://x/plugin-worker.js?v=' + BUILD }, postMessage: x => posted.push(x), close () {} }
    vm.runInNewContext(src, { self, WebAssembly: WA, TextEncoder, TextDecoder, URL, Uint8Array, ArrayBuffer, JSON, Object, String })
    await self.onmessage({ data: { type: 'load', id: 1, instance: 1, generation: 1, hostWasm, pluginWasm: new ArrayBuffer(8) } })
    assert.equal(posted.length, 1); return posted[0]
  }
  const W = h => new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...h])
  const trapStart = [1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 8, 1, 0, 10, 5, 1, 3, 0, 0, 0x0b]
  const cases = [
    [new Uint8Array([1, 2, 3, 4]), null, 'wasm_compile', 'malformed_module'], // real CompileError
    [W(trapStart), null, 'wasm_runtime', 'trap'], // real RuntimeError (start traps)
    [W([]), null, 'js', 'trap'], // real TypeError (exports missing)
    [W([]), new WebAssembly.LinkError('secret-link'), 'wasm_link', 'trap'],
  ]
  for (const [hw, inj, b, code] of cases) {
    const r = await run(hw, inj)
    assert.equal(r.code, code); assert.equal(r.diag.bucket, b); assert.equal(r.fatal, true)
    assert.deepEqual(Object.keys(r.diag).sort(), ['bucket', 'build', 'phase'])
    assert.ok(!JSON.stringify(r.diag).includes('secret'))
    const s = sanitizeDiag({ origin: 'worker', ...r.diag }); assert.equal(s.bucket, b)
    const g = bookDiag({ origin: 'worker', ...r.diag }, code); assert.equal(g.bucket, b)
    assert.ok(!/[A-Z]|Error|secret/.test(diagText(g)))
  }
  const te = await run(W([]), null); assert.equal(te.diag.bucket, 'js')
  // DOMException with a numeric legacy code: fault semantics unchanged, number not added to diag.
  const d = await run(W([]), new DOMException('secret', 'DataCloneError'))
  assert.equal(d.code, 25); assert.equal(d.diag.bucket, null)
  assert.ok(!Object.values(d.diag).includes(25))
  assert.equal(bookDiag({ origin: 'worker', ...d.diag }, d.code), null)
})
