// book-panel.js unit contracts with a fake WebSocket, fake host and fake
// timers (browser-free). Real Chromium/WASM coverage: tests/book-browser.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createBookPanel, isBookDescriptor, BOOK_STALE_MS, optionAvailability, frameMeta } from '../static/js/book-panel.js'
import { createCoordinator } from '../static/wasm-host/host-bridge.js'
// Real Rust coordinator (book admission authority) built by the gate.
const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL('../static/wasm-host/cvd_browser_coordinator.wasm', import.meta.url))

async function harness({ computeImpl, onChange, onRetry, container = null, catalog = true, bookSupported = s => s.exchange === 'binance' && ['BTC', 'ETH'].includes(s.symbol) } = {}) {
  const coord = await createCoordinator(COORD)
  const sockets = []
  class FakeWS { constructor(url) { this.url = String(url); this.closed = false; sockets.push(this) } close() { this.closed = true } }
  let t = 0; const due = []
  const timers = { setTimeout: (f, ms) => { const h = { at: t + ms, f, live: true }; due.push(h); return h }, clearTimeout: h => { if (h) h.live = false } }
  const advance = ms => { t += ms; for (;;) { const h = due.filter(x => x.live && x.at <= t).sort((a, b) => a.at - b.at)[0]; if (!h) break; h.live = false; h.f() } }
  const calls = { load: [], compute: [], disable: [], supersede: [] }
  const host = {
    async load(inst) { calls.load.push(inst) },
    compute(inst, scopeKey, revision, op, body) { calls.compute.push({ inst, scopeKey, revision, op, body: JSON.parse(body) }); return computeImpl ? computeImpl(inst, JSON.parse(body)) : Promise.resolve(JSON.stringify(rowsFor(JSON.parse(body)))) },
    disable(inst) { calls.disable.push(inst) },
    supersede(inst, k, r) { calls.supersede.push([inst, k, r]); return 0 },
  }
  const panel = createBookPanel({ host, coord, container, ...(catalog ? { bookSupported } : {}), wsUrl: s => `ws://x/book?symbol=${s.symbol}&market=${s.market}`, WebSocketImpl: FakeWS, timers, now: () => t, onChange, onRetry })
  return { panel, sockets, host, calls, advance, coord }
}
function rowsFor(b) { return { unit: b.base, best_bid: b.bids[0][0], best_ask: b.asks[0][0], rows: [{ price: b.asks[0][0], bid: 0, ask: b.asks[0][1] }, { price: b.bids[0][0], bid: b.bids[0][1], ask: 0 }] } }
let wireRev = 0 // server publish revision: every snapshot carries one
const frame = (symbol, generation, seq, extra = {}) => ({ data: JSON.stringify({ type: 'book', status: 'live', source: { exchange: 'binance', market: 'usdm', symbol }, base: symbol, quote: 'USDT', generation, seq, rev: ++wireRev, exchange_time_ms: 1, depth_limit: 1000,
  bids: [[100, 1]], asks: [[101, 2]], coverage: { bid_floor: 99, ask_ceiling: 102 }, ...extra }) })
const flush = () => new Promise(r => setImmediate(r))
const BTC = { exchange: 'binance', market: 'usdm', symbol: 'BTC' }
const plugin = { id: 'orderbook', name: 'Order Book', bytes: new ArrayBuffer(8), params: {}, loadKey: 'a' }

test('descriptor capability; Book capability comes from the page catalog and fails closed', async () => {
  assert.equal(isBookDescriptor({ inputs: ['order_book'] }), true)
  assert.equal(isBookDescriptor({ inputs: ['price'] }), false)
  // Default (no catalog predicate): no socket for any source.
  const d = await harness({ catalog: false })
  d.panel.setSource(BTC); d.panel.setPlugins([plugin]); await flush()
  assert.equal(d.sockets.length, 0)
  assert.equal(d.panel.state().status.state, 'unsupported')
  // The predicate gets the exact identity (a copy) and gates the socket.
  const seen = []
  const h = await harness({ bookSupported: s => { seen.push(s); s.symbol = 'X'; return true } })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  assert.deepEqual(seen.at(-1), { ...BTC, symbol: 'X' })
  assert.equal(h.panel.state().source.symbol, 'BTC', 'predicate cannot mutate panel source')
  assert.equal(h.sockets.length, 1)
  assert.match(h.sockets[0].url, /symbol=BTC/)
})

test('no plugin => no socket; unsupported source => no socket', async () => {
  const h = await harness()
  h.panel.setSource(BTC)
  assert.equal(h.sockets.length, 0)
  h.panel.setSource({ ...BTC, exchange: 'coinbase', market: 'usdm', symbol: 'ETH' })
  h.panel.setPlugins([plugin]); await flush()
  assert.equal(h.sockets.length, 0)
  assert.equal(h.panel.state().status.state, 'unsupported')
})

test('live frame computes via OP_BOOK; non-live frame withdraws rows', async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  assert.equal(h.sockets.length, 1)
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
  assert.equal(h.calls.compute.length, 1)
  assert.equal(h.calls.compute[0].op, 4)
  assert.equal(h.calls.compute[0].body.source.symbol, 'BTC')
  assert.deepEqual(h.panel.state().plugins[0], { id: 'orderbook', state: 'ready', fault: null, publicCode: null, hint: null, diag: null, missing: [], rows: 2, unit: 'BTC', view: 'live', seq: 10, generation: 1, bestBid: 100, ageMs: 0 })
  h.sockets[0].onmessage({ data: JSON.stringify({ type: 'book', status: 'stale', reason: 'sequencegap', source: BTC, rev: ++wireRev, bids: [], asks: [] }) })
  assert.equal(h.panel.state().status.state, 'stale')
  assert.equal(h.panel.state().plugins[0].rows, 0)
  // negative control: a live-status frame with empty sides is not drawn as live
  h.sockets[0].onmessage(frame('BTC', 2, 1, { bids: [] }))
  assert.equal(h.panel.state().status.state, 'syncing')
})

test('client stale timer withdraws a silent live book', async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
  h.advance(BOOK_STALE_MS - 1)
  assert.equal(h.panel.state().status.state, 'live')
  h.sockets[0].onmessage(frame('BTC', 1, 11)); await flush()
  h.advance(BOOK_STALE_MS - 1)
  assert.equal(h.panel.state().status.state, 'live', 'timer re-armed by fresh frame')
  h.advance(1)
  assert.deepEqual(h.panel.state().status, { state: 'stale', reason: 'no_update' })
  assert.equal(h.panel.state().plugins[0].rows, 0)
})

test('disconnect withdraws then reconnects with backoff', async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
  h.sockets[0].onclose()
  assert.equal(h.panel.state().status.state, 'disconnected')
  assert.equal(h.panel.state().plugins[0].rows, 0)
  h.advance(499); assert.equal(h.sockets.length, 1)
  h.advance(1); assert.equal(h.sockets.length, 2)
  h.sockets[1].onmessage(frame('BTC', 1, 12)); await flush()
  assert.equal(h.panel.state().status.state, 'live')
})

test('source switch fences delayed frames and results from the old source', async () => {
  let release
  const h = await harness({ computeImpl: (inst, b) => new Promise(r => { release = () => r(JSON.stringify(rowsFor(b))) }) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
  const old = h.sockets[0]
  h.panel.setSource({ ...BTC, symbol: 'ETH' })
  assert.equal(old.closed, true)
  assert.match(h.sockets[1].url, /symbol=ETH/)
  release(); await flush()
  assert.equal(h.panel.state().plugins[0].rows, 0, 'old BTC result not drawn')
  old.onmessage?.(frame('BTC', 1, 11))
  const fenced = h.panel.state().counters.fenced
  h.sockets[1].onmessage(frame('BTC', 1, 12)) // wrong source on new socket
  assert.equal(h.panel.state().counters.fenced, fenced + 1)
  assert.notEqual(h.panel.state().status.state, 'live')
  assert.ok(h.calls.supersede.some(([, k]) => k === 'book:binance/usdm/ETH'))
})

test('coalesces: one compute in flight, latest frame next', async () => {
  const pend = []
  const h = await harness({ computeImpl: (inst, b) => new Promise(r => pend.push(() => r(JSON.stringify(rowsFor(b))))) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  for (let s = 1; s <= 5; s++) h.sockets[0].onmessage(frame('BTC', 1, s))
  assert.equal(h.calls.compute.length, 1)
  pend.shift()(); await flush(); await flush()
  assert.equal(h.calls.compute.length, 2)
  assert.equal(h.calls.compute[1].body.seq, 5)
})

test('plugin fault is isolated and disable releases instance and socket', async () => {
  const h = await harness({ computeImpl: inst => inst === 2 ** 29 ? Promise.reject(Object.assign(new Error('x'), { code: 'trap' })) : Promise.resolve(null) })
  const h2 = { ...plugin, id: 'other', loadKey: 'b' }
  h.host.compute = (inst, k, r, op, body) => inst === 2 ** 29 ? Promise.reject(Object.assign(new Error('x'), { code: 'trap' })) : Promise.resolve(JSON.stringify(rowsFor(JSON.parse(body))))
  h.panel.setSource(BTC); h.panel.setPlugins([plugin, h2]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush(); await flush()
  const st = h.panel.state().plugins
  assert.deepEqual(st.map(p => [p.id, p.state, p.fault, p.rows]), [['orderbook', 'fault', 'trap', 0], ['other', 'ready', null, 2]])
  h.panel.setPlugins([]); await flush()
  assert.deepEqual(h.calls.disable.sort(), [2 ** 29, 2 ** 29 + 1])
  assert.equal(h.sockets[0].closed, true)
  assert.equal(h.panel.state().status.state, 'off')
})

// ---------------------------------------------------------- correction A
// Admission/freshness policy lives in the Rust coordinator; these drive the
// real adapter (book-panel.js) against the real coordinator wasm.
const view = h => h.panel.state().plugins[0]

test('A: feed faster than compute keeps output advancing; basis is the computed frame', async () => {
  const pend = []
  const h = await harness({ computeImpl: (inst, b) => new Promise(r => pend.push(() => r(JSON.stringify(rowsFor(b))))) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  let seq = 0
  const shown = []
  for (let k = 0; k < 10; k++) {
    for (let j = 0; j < 3; j++) { seq++; h.sockets[0].onmessage(frame('BTC', 1, seq, { bids: [[100 + seq, 1]], coverage: { bid_floor: 99, ask_ceiling: 102 } })); h.advance(50) }
    pend.shift()(); await flush(); await flush()
    shown.push(view(h).seq)
    assert.equal(view(h).bestBid, 100 + view(h).seq, 'BBO/seq from the same computed input')
  }
  assert.ok(shown.every((s, i) => i === 0 || s > shown[i - 1]), `monotonic ${shown}`)
  assert.ok(seq - shown.at(-1) <= 3, `bounded lag ${seq} vs ${shown.at(-1)}`)
  assert.ok(['live', 'updating'].includes(view(h).view))
})

test('A: an expired result is not refreshed by new raw frames', async () => {
  const pend = []
  const h = await harness({ computeImpl: (inst, b) => b.seq === 1 ? Promise.resolve(JSON.stringify(rowsFor(b))) : new Promise(r => pend.push(r)) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 1)); await flush(); await flush()
  assert.equal(view(h).seq, 1)
  for (let s = 2; s < 40; s++) { h.sockets[0].onmessage(frame('BTC', 1, s)); h.advance(200) }
  assert.equal(h.panel.state().status.state, 'live', 'raw feed itself is live')
  assert.equal(view(h).view, 'stale', 'old computed result is not labelled fresh')
  assert.equal(view(h).rows, 0, 'stale result withdrawn')
})

test('A (DOM): rendered rows withdraw at MAX_RESULT_AGE_MS while raw frames keep the feed live', async () => {
  const pend = []
  const { root } = fakeDom()
  const h = await harness({ container: root, computeImpl: (inst, b) => b.seq === 1 ? Promise.resolve(JSON.stringify(rowsFor(b))) : new Promise(r => pend.push(r)) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 1)); await flush(); await flush()
  const box = root.kids[1]
  const rowCount = () => box.querySelectorAll('[data-scroll]').reduce((n, s) => n + s.kids.length, 0)
  assert.equal(rowCount(), 2, 'nonempty admitted rows rendered')
  // Raw frames every 200 ms; compute for seq>=2 stays pending. Admitted at t=0.
  let s = 2
  for (; s <= 26; s++) { h.advance(200); h.sockets[0].onmessage(frame('BTC', 1, s)) } // t = 5000
  assert.ok(pend.length >= 1, 'compute pending')
  assert.equal(h.panel.state().status.state, 'live')
  assert.equal(box.dataset.view, 'updating', 'age 5000 ms: still within limit')
  assert.equal(rowCount(), 2, 'rows kept at exact limit')
  h.advance(1); h.sockets[0].onmessage(frame('BTC', 1, s)) // t = 5001
  assert.equal(h.panel.state().status.state, 'live', 'raw feed itself is live')
  assert.equal(box.dataset.view, 'stale')
  assert.equal(box.querySelectorAll('[data-scroll]').length, 0, 'row sections withdrawn from DOM')
  assert.match(box.firstChild.textContent, /result stale — withdrawn/)
})

test('A: late success and late error during source switch / resync are fenced', async () => {
  for (const kind of ['switch', 'resync']) {
    for (const fail of [false, true]) {
      let settle
      const h = await harness({ computeImpl: (inst, b) => new Promise((ok, no) => { settle = () => fail ? no(Object.assign(new Error('x'), { code: 'plugin_error' })) : ok(JSON.stringify(rowsFor(b))) }) })
      h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
      h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
      if (kind === 'switch') h.panel.setSource({ ...BTC, symbol: 'ETH' })
      else h.sockets[0].onmessage(frame('BTC', 2, 1))
      const s = settle; s(); await flush(); await flush()
      const v = view(h)
      assert.equal(v.fault, null, `${kind}/${fail}: no stale fault`)
      assert.ok(v.seq == null || (kind === 'resync' && v.generation === 2), `${kind}/${fail}: old result not shown ${JSON.stringify(v)}`)
    }
  }
})

test('A: params edit recovers a recoverable fault; menu notified asynchronously; no host internals', async () => {
  let changes = 0
  const h = await harness({ onChange: () => changes++, computeImpl: (inst, b) => inst === 2 ** 29 ? Promise.reject(Object.assign(new Error('bad group'), { code: 'plugin_error' })) : Promise.resolve(JSON.stringify(rowsFor(b))) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); const c0 = changes; await flush(); await flush()
  assert.equal(view(h).fault, 'plugin_error')
  assert.ok(changes > c0, 'async fault change notifies the menu')
  h.panel.setPlugins([{ ...plugin, loadKey: 'b', params: { group: 1 } }]); await flush(); await flush()
  assert.equal(view(h).fault, null)
  assert.equal(view(h).seq, 10, 'recomputed latest frame with new params')
  // Supersede that killed a Worker is detected from the public return value.
  h.host.supersede = (inst, k, r) => { h.calls.supersede.push([inst, k, r]); return 1 }
  const loads = h.calls.load.length
  h.panel.setSource({ ...BTC, symbol: 'ETH' }); await flush()
  assert.equal(h.calls.load.length, loads + 1, 'terminated Worker restarted')
})

test('closure §2: safe invalid_params hint via real coordinator; arbitrary text dropped; preaccepted fault cleared on source switch; fatal stays', async () => {
  let msg = 'invalid_params: indicator rejected the parameters'
  const h = await harness({ computeImpl: () => Promise.reject(Object.assign(new Error(msg), { code: 'plugin_error' })) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush(); await flush()
  let v = view(h)
  assert.deepEqual([v.state, v.fault, v.publicCode, v.hint], ['ready', 'plugin_error', 'invalid_params', 'parameters rejected — edit parameters'])
  // Pre-accepted recoverable fault -> source switch -> no new result yet: not labelled on the new basis.
  h.panel.setSource({ ...BTC, symbol: 'ETH' }); await flush()
  v = view(h)
  assert.deepEqual([v.fault, v.hint, v.state], [null, null, 'ready'])
  // Arbitrary plugin/host text never becomes a public classification.
  msg = '/home/u/.secret/plugin.rs:42 panicked'
  h.sockets.at(-1).onmessage(frame('ETH', 1, 5)); await flush(); await flush()
  v = view(h)
  assert.deepEqual([v.fault, v.publicCode, v.hint], ['plugin_error', null, 'plugin_error'])
  // Fatal Worker failure stays visible across withdrawal (never "starting").
  const f = await harness({ computeImpl: () => Promise.reject(Object.assign(new Error('gone'), { code: 'worker_crashed' })) })
  f.panel.setSource(BTC); f.panel.setPlugins([plugin]); await flush()
  f.sockets[0].onmessage(frame('BTC', 1, 10)); await flush(); await flush()
  f.panel.setSource({ ...BTC, symbol: 'ETH' }); await flush()
  v = view(f)
  assert.deepEqual([v.state, v.fault], ['fault', 'worker_crashed'])
})

// ---------------------------------------------------------- DOM reuse
// Minimal element stand-in: enough tree/text/scroll surface for render().
function fakeDom() {
  const made = { created: 0 }
  const doc = { createElement: tag => { made.created++; return node(tag) } }
  function node(tag) {
    const n = { tag, className: '', dataset: {}, style: { setProperty() {} }, attrs: {}, kids: [], parent: null, listeners: 0, scrollTop: 0, scrollHeight: 100, clientHeight: 10, ownerDocument: doc, _text: '',
      get textContent() { return this.kids.length ? this.kids.map(k => k.textContent).join('') : this._text }, set textContent(v) { this._text = String(v); this.kids = [] },
      get firstChild() { return this.kids[0] ?? null }, get lastChild() { return this.kids.at(-1) ?? null }, get children() { return this.kids },
      get isConnected() { let p = this; while (p.parent) p = p.parent; return p === root },
      setAttribute(k, v) { this.attrs[k] = v }, addEventListener(t, f) { this.listeners++; (this.on ??= {})[t] = f },
      append(...c) { for (const k of c) { if (k.parent) k.parent.kids = k.parent.kids.filter(x => x !== k); k.parent = this; this.kids.push(k) } },
      replaceChildren(...c) { made.replaced = (made.replaced ?? 0) + (this === root ? 1 : 0); for (const k of this.kids) k.parent = null; this.kids = []; this.append(...c) },
      querySelectorAll(sel) { const out = []; const walk = n => { for (const k of n.kids) { if (sel === '[data-scroll]' && k.dataset.scroll) out.push(k); walk(k) } }; walk(this); return out } }
    return n
  }
  const root = node('div'); made.created = 0
  return { root, made }
}

test('unchanged admitted result reuses row DOM; age/status advance; new result rebuilds; stale withdraws', async () => {
  const pend = []
  const { root, made } = fakeDom()
  const h = await harness({ container: root, computeImpl: (inst, b) => new Promise(r => pend.push(() => r(JSON.stringify(rowsFor(b))))) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); pend.shift()(); await flush(); await flush()
  const box = root.kids[1], rows0 = box.querySelectorAll('[data-scroll]')
  assert.equal(rows0.length, 2)
  const title0 = box.firstChild.textContent, b0 = h.panel.state().counters.rowBuilds, c0 = made.created, rep0 = made.replaced
  assert.match(title0, /live 0\.0s/)
  // Raw frames while the next compute is in flight + clock ticks: same admitted result.
  h.sockets[0].onmessage(frame('BTC', 1, 11)); h.advance(1000)
  assert.equal(h.panel.state().counters.rowBuilds, b0, 'no row rebuild for the same result')
  assert.equal(made.created, c0, 'no element creation')
  assert.equal(made.replaced, rep0, 'container children not replaced')
  assert.equal(root.kids[1], box); assert.deepEqual(box.querySelectorAll('[data-scroll]'), rows0)
  assert.notEqual(box.firstChild.textContent, title0, 'age/status still advance')
  // Admitted new result (seq 11) rebuilds rows.
  pend.shift()(); await flush(); await flush()
  assert.equal(h.panel.state().counters.rowBuilds, b0 + 1)
  assert.notEqual(box.querySelectorAll('[data-scroll]')[0], rows0[0])
  assert.equal(h.panel.state().plugins[0].seq, 11)
  // Silent feed: stale withdraws rows immediately.
  h.advance(BOOK_STALE_MS)
  assert.equal(h.panel.state().status.state, 'stale')
  assert.equal(box.querySelectorAll('[data-scroll]').length, 0)
  assert.match(root.kids[0].textContent, /levels withdrawn/)
  // Disable removes the panel content.
  h.panel.setPlugins([]); await flush()
  assert.equal(root.kids.length, 0)
})

for (const side of ['asks', 'bids']) for (const [kind, ch] of [['large', 70], ['one-pixel', 51]]) {
  test(`layout clamp keeps the saved manual offset (${side}, ${kind}); genuine user scroll after the clamp replaces it`, async () => {
    const pend = []
    const { root } = fakeDom()
    const h = await harness({ container: root, computeImpl: (inst, b) => new Promise(r => pend.push(() => r(JSON.stringify(rowsFor(b))))) })
    h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
    let seq = 10
    const next = async () => { h.sockets[0].onmessage(frame('BTC', 1, ++seq)); pend.shift()(); await flush(); await flush() }
    const sec = () => root.kids[1].querySelectorAll('[data-scroll]').find(e => e.dataset.scroll.endsWith(`:${side}`))
    const scroll = (e, top) => { e.scrollTop = top; e.on.scroll() }
    await next()
    scroll(sec(), 50)                                    // genuine user offset, max 90
    const e = sec(); e.clientHeight = ch; const max = e.scrollHeight - e.clientHeight
    scroll(e, max)                                       // layout shrink: browser clamps to new max
    assert.ok(max < 50 && (kind === 'large' ? max <= 30 : 50 - max === 1), `witness: new max ${max} below saved offset`)
    e.clientHeight = 10
    await next()                                         // rebuild re-pins from saved state
    assert.equal(sec().scrollTop, 50, 'saved offset restored after geometry returns')
    const f = sec(); f.clientHeight = ch; scroll(f, max) // clamp again
    scroll(f, 12)                                        // genuine user move after the clamp
    f.clientHeight = 10
    await next()
    assert.equal(sec().scrollTop, 12, 'user intent after clamp replaces the old offset')
  })
}

test('row partition keeps the original ask predicate and descending order (grouped both-sided bucket)', async () => {
  const { root } = fakeDom()
  const out = { unit: 'BTC', best_bid: 100.05, best_ask: 100.15, rows: [{ price: 102, bid: 0, ask: 1 }, { price: 101, bid: 0, ask: 2 }, { price: 100, bid: 1, ask: 3 }, { price: 99, bid: 4, ask: 0 }, { price: 98, bid: 5, ask: 0 }] }
  const h = await harness({ container: root, computeImpl: () => Promise.resolve(JSON.stringify(out)) })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush(); await flush()
  const [asks, bids] = root.kids[1].querySelectorAll('[data-scroll]')
  const prices = s => s.kids.map(r => r.kids[1].textContent)
  assert.deepEqual(prices(asks), ['102', '101'])
  assert.deepEqual(prices(bids), ['100', '99', '98'])
  assert.equal(bids.kids[0].dataset.side, 'both')
  assert.match(root.kids[1].kids[2].textContent, /bid 100\.05 · spread 0\.10 · ask 100\.15/)
})

// Page lifecycle (U): Safari suspends a hidden page's Workers while the host
// deadline timer keeps wall time. The Book panel is its own host driver, so it
// must stop dispatching and physically cancel its own Worker work while
// hidden, then recover from the latest valid frame on return (fake host/WS,
// injected suspend/resume; real Chromium coverage in tests/book-browser.mjs).
async function lifecycleHarness() {
  // compute never answers by itself; disable() settles the exact instance
  // like host-bridge `_kill` (reject `disabled`); kill(.., 'deadline') models
  // the foreground watchdog.
  const live = new Map()
  const kill = (inst, code) => { const w = live.get(inst); if (w) { live.delete(inst); w.reject(Object.assign(new Error(code), { code })) } }
  const h = await harness({ computeImpl: inst => new Promise((resolve, reject) => { live.set(inst, { resolve, reject }) }) })
  const disable = h.host.disable
  h.host.disable = inst => { disable(inst); kill(inst, 'disabled') }
  const answer = () => { for (const [inst, w] of live) { live.delete(inst); w.resolve(JSON.stringify(rowsFor(h.calls.compute.at(-1).body))) } }
  return { ...h, live, kill, answer }
}

test('U: hide cancels the in-flight Book compute without a fault; nothing dispatched hidden; quiet return recomputes the latest frame', async () => {
  const h = await lifecycleHarness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
  assert.equal(h.calls.compute.length, 1)
  const inst = h.calls.compute[0].inst
  assert.equal(h.live.size, 1, 'compute in flight')
  h.panel.suspend(); await flush()
  assert.deepEqual(h.calls.disable, [inst], 'exact Worker terminated')
  assert.equal(h.live.size, 0, 'no live unbounded compute after hide')
  assert.equal(h.panel.state().plugins[0].fault, null, 'planned interruption is not a fault')
  // Hidden: newer frames are admitted (socket kept) but no Worker work.
  h.sockets[0].onmessage(frame('BTC', 1, 11)); h.advance(2000); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 12)); await flush()
  assert.equal(h.calls.compute.length, 1, 'no hidden compute')
  assert.equal(h.calls.load.length, 1, 'no hidden load')
  assert.equal(h.sockets.length, 1); assert.equal(h.sockets[0].closed, false)
  // Return on a quiet source: reload once, recompute from the latest frame.
  h.panel.resume(); await flush()
  assert.equal(h.calls.load.length, 2, 'cancelled Worker reloaded once')
  assert.equal(h.calls.compute.length, 2, 'no new tick needed')
  assert.equal(h.calls.compute[1].body.seq, 12)
  h.answer(); await flush()
  const s = h.panel.state()
  assert.equal(s.status.state, 'live'); assert.equal(s.plugins[0].fault, null)
  assert.equal(s.plugins[0].seq, 12); assert.equal(s.plugins[0].rows, 2)
  assert.equal(h.sockets.length, 1, 'no duplicate socket')
})

test('U: away beyond the deadline: an expired frame is withdrawn, not relabelled fresh', async () => {
  const h = await lifecycleHarness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
  h.panel.suspend(); await flush()
  h.advance(6000)   // > 5000 ms compute deadline and > BOOK_STALE_MS
  h.panel.resume(); await flush()
  const s = h.panel.state()
  assert.equal(s.status.state, 'stale'); assert.equal(s.plugins[0].rows, 0)
  assert.equal(s.plugins[0].fault, null, 'no deadline fault after return')
  assert.equal(h.calls.compute.length, 1, 'stale frame not recomputed')
  h.sockets[0].onmessage(frame('BTC', 1, 20)); await flush()
  assert.equal(h.calls.compute.at(-1).body.seq, 20)
  h.answer(); await flush()
  assert.equal(h.panel.state().status.state, 'live'); assert.equal(h.panel.state().plugins[0].seq, 20)
})

test('U: hidden before first Book work (async init); load starts only on return', async () => {
  const h = await lifecycleHarness()
  h.panel.suspend()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0]?.onmessage(frame('BTC', 1, 5)); await flush()
  assert.equal(h.calls.load.length, 0, 'no hidden load')
  assert.equal(h.calls.compute.length, 0, 'no hidden compute')
  assert.equal(h.panel.state().plugins[0].state, 'starting')
  h.panel.resume(); await flush()
  assert.equal(h.calls.load.length, 1)
  assert.equal(h.calls.compute.length, 1, 'latest frame computed after load')
})

test('U: in-flight load cancelled on hide is reloaded on return, not reported as a load fault', async () => {
  const h = await lifecycleHarness()
  let rejectLoad
  h.host.load = inst => { h.calls.load.push(inst); return h.calls.load.length === 1 ? new Promise((_, rej) => { rejectLoad = rej }) : Promise.resolve() }
  const disable = h.host.disable
  h.host.disable = inst => { disable(inst); rejectLoad?.(Object.assign(new Error('disabled'), { code: 'disabled' })) }
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.panel.suspend(); await flush()
  assert.equal(h.calls.disable.length, 1, 'loading Worker terminated')
  assert.equal(h.panel.state().plugins[0].fault, null)
  assert.equal(h.panel.state().plugins[0].state, 'starting')
  h.panel.resume(); await flush()
  assert.equal(h.calls.load.length, 2)
  h.sockets.at(-1).onmessage(frame('BTC', 1, 3)); await flush()
  assert.equal(h.calls.compute.length, 1)
  assert.equal(h.panel.state().plugins[0].fault, null)
})

test('U: source/params/disable changes while hidden; old completion cannot affect replacements; foreground deadline still faults', async () => {
  const h = await lifecycleHarness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
  h.panel.suspend(); await flush()
  h.panel.setSource({ ...BTC, symbol: 'ETH' })
  h.panel.setPlugins([{ ...plugin, loadKey: 'b' }])
  h.panel.setPlugins([])
  assert.equal(h.panel.state().status.state, 'off')
  h.panel.setPlugins([{ ...plugin, loadKey: 'c' }]); await flush()
  h.sockets.at(-1).onmessage(frame('ETH', 1, 1)); await flush()
  assert.equal(h.calls.compute.length, 1, 'no hidden compute')
  assert.equal(h.calls.load.length, 1, 'no hidden load')
  h.panel.resume(); await flush()
  assert.equal(h.sockets.filter(s => !s.closed).length, 1)
  assert.match(h.sockets.at(-1).url, /symbol=ETH/)
  const c = h.calls.compute.at(-1)
  assert.equal(c.body.source.symbol, 'ETH')
  // Genuine FOREGROUND deadline still faults (watchdog unchanged) ...
  h.kill(c.inst, 'deadline'); await flush()
  assert.equal(h.panel.state().plugins[0].fault, 'deadline')
  // ... and a later hide/return does not silently restart it.
  const loads = h.calls.load.length
  h.panel.suspend(); h.panel.resume(); await flush()
  assert.equal(h.panel.state().plugins[0].fault, 'deadline')
  assert.equal(h.calls.load.length, loads)
})

test('U: repeated hide/return transitions stay bounded (one socket, one Worker per plugin, no orphan compute)', async () => {
  const h = await lifecycleHarness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  for (let i = 0; i < 20; i++) {
    h.sockets[0].onmessage(frame('BTC', 1, 100 + i)); await flush()
    h.panel.suspend(); h.panel.suspend(); h.panel.resume(); h.panel.resume(); await flush()
  }
  assert.equal(h.sockets.length, 1)
  assert.equal(h.live.size, 1, 'exactly the current compute in flight')
  assert.equal(h.calls.compute.at(-1).body.seq, 119)
  assert.equal(h.calls.load.length, 21, 'one reload per transition')
  h.answer(); await flush()
  assert.equal(h.panel.state().plugins[0].fault, null); assert.equal(h.panel.state().plugins[0].seq, 119)
})

test('U: recoverable fault before hide + newer frame while hidden + quiet return recomputes the newer frame; fatal stays', async () => {
  const h = await lifecycleHarness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 10)); await flush()
  h.kill(h.calls.compute[0].inst, 'plugin_error'); await flush()
  assert.equal(h.panel.state().plugins[0].fault, 'plugin_error')
  h.panel.suspend(); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 11)); await flush()
  assert.equal(h.calls.compute.length, 1, 'no hidden compute')
  h.panel.resume(); await flush()
  assert.equal(h.calls.compute.length, 2, 'newer frame recomputed without a new tick')
  assert.equal(h.calls.compute[1].body.seq, 11)
  h.answer(); await flush()
  assert.equal(h.panel.state().plugins[0].fault, null); assert.equal(h.panel.state().plugins[0].seq, 11)
})

// ---------------------------------------------------------- tick metadata
// Generic opt-in contract (no plugin-ID cases): `bookMeta` from the
// descriptor's context.book, `requires` from approved book_requires.
const tickPlugin = { ...plugin, id: 'grouped', loadKey: 'g5', bookMeta: ['tick_size'], requires: ['tick_size'] }
const COINM = { exchange: 'binance', market: 'coinm', symbol: 'BTC' }
const cframe = (src, generation, seq, extra = {}) => ({ data: JSON.stringify({ type: 'book', status: 'live', source: src, base: 'BTC', quote: 'USD', generation, seq, rev: ++wireRev, exchange_time_ms: 1,
  bids: [[100, 1]], asks: [[101, 2]], coverage: { bid_floor: 99, ask_ceiling: 102 }, ...extra }) })

test('tick: projected only to opted-in plugins; old plugins get the exact old body', async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin, { ...tickPlugin, requires: [] }]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 1, { tick_size: '0.1', tick_size_state: 'available' })); await flush()
  const byInst = Object.groupBy(h.calls.compute, c => c.inst)
  const bodies = Object.values(byInst).map(c => c[0].body)
  assert.equal(bodies.length, 2)
  const old = bodies.find(b => !('tick_size' in b)), opted = bodies.find(b => 'tick_size' in b)
  assert.deepEqual(Object.keys(old).sort(), ['asks', 'base', 'bids', 'coverage', 'exchange_time_ms', 'generation', 'quote', 'seq', 'source'])
  assert.equal(opted.tick_size, '0.1')
  assert.equal(h.panel.state().tickSize, '0.1')
})

test('tick: required option never computes without metadata (no fallback rows); configured option kept', async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([tickPlugin]); await flush()
  assert.deepEqual(h.panel.metaAvailability(), { tick_size: 'loading' }, 'before any frame: loading')
  h.sockets[0].onmessage(frame('BTC', 1, 1, { tick_size_state: 'loading' })); await flush()
  assert.equal(h.calls.compute.length, 0, 'loading: no compute')
  assert.equal(view(h).view, 'unavailable'); assert.deepEqual(view(h).missing, ['tick_size']); assert.equal(view(h).rows, 0)
  h.sockets[0].onmessage(frame('BTC', 1, 2, { tick_size_state: 'unavailable' })); await flush()
  assert.equal(h.calls.compute.length, 0, 'unavailable: no compute')
  assert.deepEqual(h.panel.metaAvailability(), { tick_size: 'unavailable' })
  // A malformed (non-string) tick is not metadata.
  h.sockets[0].onmessage(frame('BTC', 1, 3, { tick_size: 0.1, tick_size_state: 'available' })); await flush()
  assert.equal(h.calls.compute.length, 0, 'numeric tick is not admitted as metadata')
  h.sockets[0].onmessage(frame('BTC', 1, 4, { tick_size: '0.1', tick_size_state: 'available' })); await flush(); await flush()
  assert.equal(h.calls.compute.length, 1)
  assert.equal(view(h).view, 'live'); assert.equal(view(h).rows, 2)
  // Metadata lost (e.g. tier change judged non-uniform): rows withdrawn.
  h.sockets[0].onmessage(frame('BTC', 1, 5, { tick_size_state: 'unavailable' })); await flush()
  assert.equal(view(h).view, 'unavailable'); assert.equal(view(h).rows, 0)
})

test('tick: source switch with distinct ticks and a delayed old-source frame/compute', async () => {
  const pend = []
  const h = await harness({ bookSupported: () => true, computeImpl: (inst, b) => new Promise(r => pend.push(() => r(JSON.stringify(rowsFor(b))))) })
  h.panel.setSource(BTC); h.panel.setPlugins([tickPlugin]); await flush()
  const oldWs = h.sockets[0]
  oldWs.onmessage(frame('BTC', 1, 1, { tick_size: '0.1', tick_size_state: 'available' })); await flush()
  assert.equal(h.calls.compute.length, 1)
  h.panel.setSource(COINM); await flush()
  assert.deepEqual(h.panel.metaAvailability(), { tick_size: 'loading' }, 'old source metadata not carried over')
  const ws = h.sockets.at(-1)
  assert.notEqual(ws, oldWs)
  // Delayed old-source frame on the old socket and the old compute finishing: fenced.
  oldWs.onmessage?.(frame('BTC', 1, 2, { tick_size: '0.1', tick_size_state: 'available' }))
  pend.shift()(); await flush(); await flush()
  assert.equal(view(h).rows, 0)
  assert.equal(h.panel.state().tickSize, null)
  ws.onmessage(cframe(COINM, 1, 1, { tick_size_state: 'loading' })); await flush()
  assert.equal(h.calls.compute.length, 1, 'new source without metadata: no compute')
  ws.onmessage(cframe(COINM, 1, 2, { tick_size: '0.5', tick_size_state: 'available' })); await flush()
  assert.equal(h.calls.compute.at(-1).body.tick_size, '0.5', 'new source computes with its own tick')
  pend.shift()(); await flush(); await flush()
  assert.equal(view(h).rows, 2)
})

test('tick: descriptor-driven option availability reasons', () => {
  const d = { context: { book: ['tick_size'], book_requires: { group: { '5_ticks': ['tick_size'], '10_ticks': ['tick_size'] } } } }
  assert.deepEqual(optionAvailability(d, { tick_size: 'available' }), {})
  assert.deepEqual(optionAvailability(d, { tick_size: 'loading' }), { group: { '5_ticks': 'tick size loading…', '10_ticks': 'tick size loading…' } })
  assert.equal(optionAvailability(d, { tick_size: 'unavailable' }).group['5_ticks'], 'tick size unavailable for this source')
  assert.deepEqual(optionAvailability({ context: {} }, { tick_size: 'unavailable' }), {}, 'old descriptors unaffected')
  assert.deepEqual(frameMeta({ tick_size: '0.1' }), ['tick_size'])
  assert.deepEqual(frameMeta({ tick_size: 0.1 }), [])
})

test('tick: metadata availability change notifies synchronously on source switch (before any new frame) and on recovery', async () => {
  const seen = []
  let h
  h = await harness({ onChange: () => seen.push(h ? h.panel.metaAvailability().tick_size : 'init') })
  h.panel.setSource(BTC); h.panel.setPlugins([tickPlugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 1, { tick_size: '0.1', tick_size_state: 'available' })); await flush()
  assert.equal(seen.at(-1), 'available')
  const n = seen.length, frames = h.panel.state().counters.frames
  h.panel.setSource({ ...BTC, symbol: 'ETH' })
  // Synchronous: no flush, no frame of the new source yet.
  assert.equal(h.panel.state().counters.frames, frames, 'no new-source frame')
  assert.equal(seen.length, n + 1, 'one notification on switch'); assert.equal(seen.at(-1), 'loading')
  await flush()
  const ws = h.sockets.at(-1)
  ws.onmessage(frame('ETH', 1, 1, { tick_size_state: 'loading' })); await flush()
  assert.equal(seen.length, n + 1, 'same state on first frame: no extra notification (no per-frame churn)')
  ws.onmessage(frame('ETH', 1, 2, { tick_size_state: 'loading' })); await flush()
  assert.equal(seen.length, n + 1)
  assert.equal(h.calls.compute.length, 1, 'no compute while loading')
  // Recovery: metadata arrives; the configured option computes WITHOUT re-selecting.
  ws.onmessage(frame('ETH', 1, 3, { tick_size: '0.01', tick_size_state: 'available' })); await flush(); await flush()
  assert.equal(seen.at(-1), 'available'); assert.equal(seen.length, n + 2)
  assert.equal(h.calls.compute.at(-1).body.tick_size, '0.01')
  assert.equal(view(h).view, 'live'); assert.ok(view(h).rows > 0)
})

// Coordinator recovery (static/wasm-host/host-bridge.js): while the runtime is
// down the panel starts nothing, so a restart must bring back what the page
// asked for last, not what happened to be running when the runtime failed.
async function downable(t, opts) {
  const real = WebAssembly.instantiate.bind(WebAssembly)
  const ctl = { trap: false }
  t.mock.method(WebAssembly, 'instantiate', async (source, imports) => {
    const r = await real(source, imports), x = (r.instance ?? r).exports
    const exports = { memory: x.memory, coord_alloc: x.coord_alloc, coord_free: x.coord_free, coord_result_len: x.coord_result_len, coord_result_ptr: x.coord_result_ptr,
      coord_call: (p, n) => { if (ctl.trap) { ctl.trap = false; throw new WebAssembly.RuntimeError('unreachable') } return x.coord_call(p, n) } }
    return r.instance ? { module: r.module, instance: { exports } } : { exports }
  })
  const h = await harness(opts)
  // The next coordinator call traps; the panel sees "runtime not running".
  const fail = () => { ctl.trap = true; assert.throws(() => h.coord.idle(), e => e.code === 'coordinator_down'); assert.equal(h.coord.down(), true) }
  const open = () => h.sockets.filter(s => !s.closed).length
  return { ...h, fail, open }
}

test('recovery: an indicator toggled off and on while the runtime was down runs again after Retry, on a quiet feed', async t => {
  const h = await downable(t)
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  assert.deepEqual([h.calls.load.length, h.open()], [1, 1])
  h.fail()
  h.panel.setPlugins([]); await flush()                    // toggled off...
  h.panel.setPlugins([plugin]); await flush()              // ...and on again, runtime still down
  assert.equal(h.calls.load.length, 1, 'nothing can start while the runtime is down')
  assert.equal(h.panel.state().status.state, 'runtime', 'enabled but not running is not "off"')
  assert.equal(h.open(), 0)
  // Retry. No frame arrives and nobody toggles anything again.
  await h.coord.restart(); h.panel.restart(); await flush()
  assert.equal(h.calls.load.length, 2, 'loaded again')
  assert.deepEqual(h.panel.state().plugins.map(p => p.id), ['orderbook'])
  assert.notEqual(h.panel.state().status.state, 'off')
  assert.equal(h.open(), 1, 'the feed is connected again')
})

test('recovery: an indicator first enabled while the runtime was down starts after Retry; one disabled meanwhile stays off', async t => {
  const h = await downable(t)
  h.panel.setSource(BTC); h.panel.setPlugins([]); await flush()
  assert.equal(h.panel.state().status.state, 'off')
  h.fail()
  h.panel.setPlugins([plugin]); await flush()
  assert.deepEqual([h.calls.load.length, h.panel.state().status.state, h.open()], [0, 'runtime', 0])
  await h.coord.restart(); h.panel.restart(); await flush()
  assert.deepEqual([h.calls.load.length, h.open()], [1, 1])
  assert.deepEqual(h.panel.state().plugins.map(p => p.id), ['orderbook'])
  // The other way round: running, then disabled during the outage.
  h.fail()
  h.panel.setPlugins([]); await flush()
  await h.coord.restart(); h.panel.restart(); await flush()
  assert.deepEqual([h.calls.load.length, h.panel.state().status.state, h.open()], [1, 'off', 0])
  assert.deepEqual(h.panel.state().plugins, [])
})

test('recovery: the list the page gives at restart replaces what it resolved while the runtime was down', async t => {
  const h = await downable(t)
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.fail()
  // Resolved without the runtime (approval unavailable): not authoritative.
  h.panel.setPlugins([{ ...plugin, loadKey: 'stale' }]); await flush()
  await h.coord.restart()
  const other = { ...plugin, id: 'depth', name: 'Depth', loadKey: 'fresh' }
  h.panel.restart([other]); await flush()
  assert.deepEqual(h.panel.state().plugins.map(p => p.id), ['depth'])
  assert.equal(h.calls.load.length, 2)
  // And it is what a later restart without a list brings back.
  h.fail()
  await h.coord.restart(); h.panel.restart(); await flush()
  assert.deepEqual(h.panel.state().plugins.map(p => p.id), ['depth'])
})

// ---------------------------------------------------------- runtime notice
// What the panel shows where its levels were while the indicator runtime is
// not running: what happened, why, and a way to try again.
const noteOf = root => root.kids.find(k => k.className === 'book-outage') ?? null
const noteText = root => { const n = noteOf(root); return n && { state: n.dataset.state, title: n.kids[0].textContent, reason: n.kids[1].textContent, retry: n.kids[2].textContent, retryHidden: n.kids[2].hidden === true } }

test('runtime stopped: the panel says so in place, with the reason and a Retry that asks once', async t => {
  const { root } = fakeDom()
  let retries = 0
  const h = await downable(t, { container: root, onRetry: () => { retries++ } })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame('BTC', 1, 1)); await flush(); await flush()
  assert.equal(root.hidden, false)
  assert.equal(noteOf(root), null, 'no notice while the runtime is running')
  assert.match(root.textContent, /bid 100/)

  // The runtime fails and is restarting: levels go at once, not at the next frame.
  h.fail()
  h.panel.setRuntime({ state: 'recovering', failures: 1, reason: 'RuntimeError' })
  assert.equal(h.panel.state().status.state, 'runtime')
  assert.doesNotMatch(root.textContent, /bid 100/, 'levels withdrawn')
  assert.deepEqual(noteText(root), { state: 'recovering', title: 'Runtime restarting…',
    reason: 'The indicator runtime failed and is restarting. Order-book levels are withdrawn until it is back.', retry: 'Retry', retryHidden: true })
  noteOf(root).kids[2].on.click()
  assert.equal(retries, 0, 'nothing to retry while it is restarting by itself')

  // It gave up.
  h.panel.setRuntime({ state: 'stopped', failures: 4, reason: 'RuntimeError' })
  assert.equal(root.hidden, false)
  assert.equal(root.kids[0].className, 'book-head')
  assert.equal(root.kids[1], noteOf(root), 'directly under the head, where the levels were')
  // The head's status keeps its own class for this state; the notice must not share it.
  assert.equal(root.kids[0].kids[1].className, 'book-status book-runtime')
  assert.notEqual(noteOf(root).className, 'book-runtime')
  assert.deepEqual(noteText(root), { state: 'stopped', title: 'Runtime stopped',
    reason: 'The indicator runtime stopped after repeated failures (RuntimeError). Order-book levels are withdrawn; price data is not affected.', retry: 'Retry', retryHidden: false })
  assert.deepEqual(h.panel.state().runtime, { state: 'stopped', reason: 'RuntimeError' })
  noteOf(root).kids[2].on.click()
  assert.equal(retries, 1)

  // Retry worked: the notice goes and the indicator runs again.
  h.panel.setRuntime({ state: 'recovering', failures: 0, reason: 'RuntimeError' })
  assert.equal(noteText(root).title, 'Runtime restarting…')
  await h.coord.restart()
  h.panel.setRuntime({ state: 'ok', failures: 0, reason: null }); h.panel.restart(); await flush()
  assert.equal(noteOf(root), null)
  assert.equal(root.hidden, false)
  h.sockets.at(-1).onmessage(frame('BTC', 1, 2)); await flush(); await flush()
  assert.match(root.textContent, /bid 100/)
})

test('runtime stopped with nothing started: the panel is not left empty or hidden', async t => {
  const { root } = fakeDom()
  const h = await downable(t, { container: root, onRetry() {} })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  // A restart that found the runtime down again: no indicator is running.
  h.fail()
  h.panel.restart(); await flush()
  assert.deepEqual(h.panel.state().plugins, [])
  h.panel.setRuntime({ state: 'stopped', failures: 4, reason: null })
  assert.equal(root.hidden, false, 'wanted but not running is not "nothing to show"')
  assert.equal(noteText(root).title, 'Runtime stopped')
  assert.equal(noteText(root).reason, 'The indicator runtime stopped after repeated failures. Order-book levels are withdrawn; price data is not affected.')
  // Even before the page reports the health, a panel that found the runtime
  // down by itself says so.
  const other = fakeDom()
  const g = await downable(t, { container: other.root })
  g.panel.setSource(BTC); g.panel.setPlugins([plugin]); await flush()
  g.fail(); g.panel.restart(); await flush()
  assert.equal(other.root.hidden, false)
  assert.equal(noteText(other.root).title, 'Runtime restarting…')
  assert.equal(noteText(other.root).retryHidden, true, 'no Retry without a way to retry')
})

test('runtime stopped with no order-book indicator enabled: the panel stays hidden', async t => {
  const { root } = fakeDom()
  const h = await downable(t, { container: root, onRetry() {} })
  h.panel.setSource(BTC); h.panel.setPlugins([]); await flush()
  h.fail()
  h.panel.setRuntime({ state: 'stopped', failures: 4, reason: 'RuntimeError' })
  assert.equal(root.hidden, true)
  assert.equal(root.kids.length, 0)
  assert.equal(h.panel.state().status.state, 'off')
  // Enabled while it is stopped: now there is something to explain.
  h.panel.setPlugins([plugin]); await flush()
  assert.equal(root.hidden, false)
  assert.equal(noteText(root).title, 'Runtime stopped')
  // And disabled again.
  h.panel.setPlugins([]); await flush()
  assert.equal(root.hidden, true)
})

test('collapsed on a phone: every block under the head is hidden, the runtime notice included', async t => {
  // The collapse is CSS only (mobile.js sets data-collapsed). A block the rule
  // forgets stays visible in the collapsed bar, and in landscape is squeezed
  // into the 44px rail with its Retry still focusable off screen.
  const css = fs.readFileSync(new URL('../static/css/app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const hidden = new Set([...css.matchAll(/([^{}]+)\{\s*display:\s*none;\s*\}/g)].flatMap(m => m[1].split(',').map(s => s.trim())))
  const { root } = fakeDom()
  const h = await downable(t, { container: root, onRetry() {} })
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  const check = when => {
    const classes = root.kids.map(k => k.className)
    assert.equal(classes[0], 'book-head', when)
    for (const c of classes.slice(1)) assert.ok(hidden.has(`.book-panel[data-collapsed] > .${c}`), `${when}: .${c} is not hidden when the panel is collapsed`)
    return classes
  }
  assert.deepEqual(check('running'), ['book-head', 'book-plugin'])
  h.fail(); h.panel.setRuntime({ state: 'stopped', failures: 4, reason: 'RuntimeError' })
  assert.deepEqual(check('stopped'), ['book-head', 'book-outage', 'book-plugin'])
})
