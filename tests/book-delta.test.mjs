// Revisioned snapshot+delta /book wire for book-panel.js (fake WS/host/timers,
// real coordinator wasm). Plugins must receive exactly the body the snapshots
// alone would produce; gaps, mismatches and unrevisioned snapshots resync.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { createBookPanel, applyLevels, BOOK_RESYNC_MS, HIDDEN_WIRE_MS } from "../static/js/book-panel.js"
import { createCoordinator } from "../static/wasm-host/host-bridge.js"
const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL("../static/wasm-host/cvd_browser_coordinator.wasm", import.meta.url))

async function harness() {
  const coord = await createCoordinator(COORD)
  const sockets = []
  class FakeWS { constructor(url) { this.url = String(url); this.closed = false; this.sent = []; sockets.push(this) } send(m) { this.sent.push(m) } close() { this.closed = true } }
  let t = 0; const due = []
  const timers = { setTimeout: (f, ms) => { const h = { at: t + ms, f, live: true }; due.push(h); return h }, clearTimeout: h => { if (h) h.live = false } }
  const advance = ms => { const end = t + ms; for (;;) { const h = due.filter(x => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0]; if (!h) break; t = Math.max(t, h.at); h.live = false; h.f() } t = end }
  const bodies = []
  const host = {
    async load() {},
    compute(inst, k, r, op, body) { bodies.push(body); const b = JSON.parse(body); return Promise.resolve(JSON.stringify({ unit: b.base, best_bid: b.bids[0][0], best_ask: b.asks[0][0], rows: [{ price: b.asks[0][0], bid: 0, ask: b.asks[0][1] }, { price: b.bids[0][0], bid: b.bids[0][1], ask: 0 }] })) },
    disable() {}, supersede() { return 0 },
  }
  const panel = createBookPanel({ host, coord, container: null, bookSupported: () => true, wsUrl: s => `ws://x/book?symbol=${s.symbol}`, WebSocketImpl: FakeWS, timers, now: () => t })
  return { panel, sockets, bodies, advance }
}
const flush = () => new Promise(r => setImmediate(r))
const BTC = { exchange: "binance", market: "usdm", symbol: "BTC" }
const plugin = { id: "orderbook", name: "Order Book", bytes: new ArrayBuffer(8), params: {}, loadKey: "a" }
// Server-equivalent full frame (callers add `rev`) with deep sparse sides.
function full(generation, seq, bids, asks, extra = {}) {
  return { type: "book", status: "live", reason: null, source: BTC, native_symbol: "BTCUSDT", base: "BTC", quote: "USDT", generation, seq, exchange_time_ms: 1000 + seq,
    depth_limit: 1000, publish_limit: 1000, bids, asks, coverage: { bid_floor: bids.at(-1)[0], ask_ceiling: asks.at(-1)[0] }, tick_size_state: "loading", ...extra }
}
const diff = (o, n) => { const om = new Map(o.map(l => [l[0], l[1]])), nm = new Set(n.map(l => l[0])); return [...n.filter(([p, q]) => om.get(p) !== q), ...o.filter(([p]) => !nm.has(p)).map(([p]) => [p, 0])] }
function delta(prev, next, rev, base_rev) {
  return { ...next, type: "book_delta", rev, base_rev, levels: [next.bids.length, next.asks.length], bids: diff(prev.bids, next.bids), asks: diff(prev.asks, next.asks) }
}
const side = (from, n, step, q = 1) => Array.from({ length: n }, (_, i) => [Math.round((from + i * step) * 100) / 100, q])
const send = (s, f) => s.onmessage({ data: JSON.stringify(f) })
// Sequence of full frames: sparse edits incl. best removed (tail enters).
function frames() {
  const deep = side(50000, 1500, -0.01), askDeep = side(50000.01, 1500, 0.01, 2)
  const top = (b, a) => [b.slice(0, 1000), a.slice(0, 1000)]
  const out = []
  let b = deep.slice(), a = askDeep.slice()
  out.push(full(1, 10, ...top(b, a)))
  b = b.slice(1); out.push(full(1, 11, ...top(b, a)))                       // best bid removed
  a = a.map((l, i) => i === 3 ? [l[0], 3.5] : l); out.push(full(1, 12, ...top(b, a))) // one change
  out.push(full(1, 13, ...top(b, a)))                                         // idle (no level change)
  b = [[50000.5, 0.25], ...b].sort((x, y) => y[0] - x[0]); out.push(full(1, 14, ...top(b, a)))
  return out
}

test("the socket URL is the page's own (nothing negotiated); applyLevels edge cases", async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  assert.deepEqual(h.sockets.map(s => s.url), ["ws://x/book?symbol=BTC"])
  assert.deepEqual(applyLevels([[2, 1], [1, 1]], [[2, 0], [3, 5]], true), [[3, 5], [1, 1]])
  assert.equal(applyLevels([], [[NaN, 1]], true), null)
})

test("snapshot+sparse/idle deltas hand plugins the exact full-depth body of the snapshots", async () => {
  const fs_ = frames()
  const snaps = await harness(), d = await harness()
  for (const h of [snaps, d]) { h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush() }
  for (let i = 0; i < fs_.length; i++) {
    send(snaps.sockets[0], { ...fs_[i], rev: i + 1 })
    send(d.sockets[0], i === 0 ? { ...fs_[0], rev: 1 } : delta(fs_[i - 1], fs_[i], i + 1, i))
    await flush(); await flush()
  }
  assert.equal(d.panel.state().counters.deltas, fs_.length - 1)
  assert.equal(d.panel.state().counters.resyncs, 0)
  assert.equal(snaps.panel.state().counters.resyncs, 0, "consecutive snapshots need no base")
  assert.equal(snaps.panel.state().seq, 14)
  assert.ok(snaps.bodies.length >= 2)
  assert.deepEqual(d.bodies, snaps.bodies, "byte-identical plugin input")
  assert.equal(JSON.parse(d.bodies.at(-1)).bids.length, 1000)
  assert.equal(d.panel.state().seq, 14)
})

test("gap (base_rev mismatch) requests resync, fences deltas until a full frame, then resumes", async () => {
  const fs_ = frames(), h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  const s = h.sockets[0]
  send(s, { ...fs_[0], rev: 1 }); await flush()
  send(s, delta(fs_[1], fs_[2], 3, 2)); await flush()   // rev 2 never seen
  assert.deepEqual(s.sent.map(JSON.parse), [{ type: "resync" }])
  assert.equal(h.panel.state().seq, null, "gap delta not admitted; current frame withdrawn")
  send(s, delta(fs_[2], fs_[3], 4, 3)); await flush()
  assert.equal(s.sent.length, 1, "one resync while pending"); assert.equal(h.panel.state().seq, null)
  send(s, { ...fs_[3], rev: 4 }); await flush(); await flush()
  send(s, delta(fs_[3], fs_[4], 5, 4)); await flush(); await flush()
  assert.equal(h.panel.state().seq, 14); assert.equal(h.sockets.length, 1)
  assert.deepEqual(JSON.parse(h.bodies.at(-1)).bids, fs_[4].bids)
})

test("level-count mismatch or generation change resyncs; no full frame in time reconnects", async () => {
  const fs_ = frames(), h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  send(h.sockets[0], { ...fs_[0], rev: 1 }); await flush()
  send(h.sockets[0], { ...delta(fs_[0], fs_[1], 2, 1), levels: [999, 1000] }); await flush()
  assert.equal(h.panel.state().counters.resyncs, 1); assert.equal(h.panel.state().seq, null)
  h.advance(BOOK_RESYNC_MS)
  assert.equal(h.sockets.length, 2, "fresh socket resnapshots"); assert.equal(h.sockets[0].closed, true)
  send(h.sockets[1], { ...fs_[0], generation: 2, rev: 9 }); await flush()
  send(h.sockets[1], { ...delta(fs_[0], fs_[1], 10, 9), generation: 1 }); await flush()
  assert.equal(h.panel.state().counters.resyncs, 2, "cross-generation delta is a gap")
})

test("hidden deltas: only the latest is kept; a broken chain resyncs on return", async () => {
  const fs_ = frames(), h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  const s = h.sockets[0]
  send(s, { ...fs_[0], rev: 1 }); await flush()
  h.panel.suspend()
  for (let i = 1; i < fs_.length; i++) send(s, delta(fs_[i - 1], fs_[i], i + 1, i))
  assert.equal(h.panel.state().counters.deltas, 0, "nothing parsed while hidden")
  h.panel.resume(); await flush()
  assert.deepEqual(s.sent.map(JSON.parse), [{ type: "resync" }])
  send(s, { ...fs_[4], rev: 5 }); await flush(); await flush()
  assert.equal(h.panel.state().seq, 14); assert.equal(h.panel.state().status.state, "live")
  // Long hide parks the socket; return opens a fresh socket.
  h.panel.suspend(); h.advance(HIDDEN_WIRE_MS); h.panel.resume(); await flush()
  assert.equal(h.sockets.length, 2); assert.equal(h.sockets[1].url, h.sockets[0].url)
})

test("hidden newer-generation delta: resume withdraws the old generation and syncs before plugins restart", async () => {
  const fs_ = frames(), h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  const s = h.sockets[0]
  send(s, { ...fs_[0], rev: 1 }); await flush(); await flush()
  assert.equal(h.panel.state().status.state, "live"); assert.equal(h.panel.state().generation, 1)
  const before = h.bodies.length
  h.panel.suspend()
  // Generation 2 snapshot was skipped while hidden; only its delta is kept.
  send(s, { ...delta(fs_[0], fs_[1], 8, 7), generation: 2 })
  h.panel.resume()
  // Synchronously on resume: old generation withdrawn, status syncing.
  assert.deepEqual(s.sent.map(JSON.parse), [{ type: "resync" }])
  assert.equal(h.panel.state().status.state, "syncing")
  assert.equal(h.panel.state().generation, null); assert.equal(h.panel.state().seq, null)
  await flush(); await flush(); await flush()
  assert.equal(h.bodies.length, before, "restarted plugins never recompute the invalidated generation")
  h.advance(BOOK_RESYNC_MS - 1); await flush()
  assert.equal(h.panel.state().status.state, "syncing"); assert.equal(h.bodies.length, before)
  // Recovery: the full generation-2 frame is admitted and computed.
  send(s, { ...fs_[1], generation: 2, rev: 8 }); await flush(); await flush()
  assert.equal(h.panel.state().status.state, "live"); assert.equal(h.panel.state().generation, 2)
  assert.equal(JSON.parse(h.bodies.at(-1)).generation, 2)
})

test("foreground gap withdraws the current frame and shows syncing until the full frame", async () => {
  const fs_ = frames(), h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  const s = h.sockets[0]
  send(s, { ...fs_[0], rev: 1 }); await flush(); await flush()
  send(s, delta(fs_[1], fs_[2], 3, 2)); await flush()
  assert.equal(h.panel.state().status.state, "syncing"); assert.equal(h.panel.state().seq, null)
  send(s, { ...fs_[2], rev: 3 }); await flush(); await flush()
  assert.equal(h.panel.state().status.state, "live"); assert.equal(h.panel.state().seq, 12)
})

const BAD_REVS = [undefined, null, "1", 1.5, -1, 2 ** 53]

test("a snapshot without a valid rev is refused: one resync, nothing computed, a revisioned one recovers", async () => {
  const fs_ = frames()
  for (const rev of BAD_REVS) {
    const h = await harness(), label = String(rev)
    h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
    const s = h.sockets[0]
    send(s, { ...fs_[0], rev }); await flush(); await flush()
    assert.deepEqual(s.sent.map(JSON.parse), [{ type: "resync" }], label)
    assert.equal(h.panel.state().status.state, "syncing", label); assert.equal(h.panel.state().seq, null, label)
    // Still invalid while the resync is pending: fenced, no request storm; a delta cannot use it as a base.
    const { fenced } = h.panel.state().counters
    send(s, { ...fs_[1], rev }); send(s, delta(fs_[1], fs_[2], 3, 2)); await flush(); await flush()
    assert.equal(h.panel.state().counters.fenced, fenced + 2, label)
    assert.equal(s.sent.length, 1, label); assert.equal(h.bodies.length, 0, label)
    send(s, { ...fs_[2], rev: 3 }); await flush(); await flush()
    send(s, delta(fs_[2], fs_[3], 4, 3)); await flush(); await flush()
    assert.equal(h.panel.state().status.state, "live", label); assert.equal(h.panel.state().seq, 13, label)
    assert.equal(h.panel.state().counters.deltas, 1, label); assert.equal(h.sockets.length, 1, label)
  }
})

test("an unrevisioned snapshot after a live chain withdraws it; no valid one in time reconnects", async () => {
  const fs_ = frames(), h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  send(h.sockets[0], { ...fs_[0], rev: 1 }); await flush(); await flush()
  assert.equal(h.panel.state().status.state, "live")
  send(h.sockets[0], fs_[1]); await flush()
  assert.equal(h.panel.state().status.state, "syncing"); assert.equal(h.panel.state().seq, null)
  h.advance(BOOK_RESYNC_MS - 1); send(h.sockets[0], fs_[2])
  assert.equal(h.sockets.length, 1)
  h.advance(1)
  assert.equal(h.sockets.length, 2, "an invalid answer does not postpone the reconnect"); assert.equal(h.sockets[0].closed, true)
  send(h.sockets[1], { ...fs_[2], rev: 3 }); await flush(); await flush()
  assert.equal(h.panel.state().status.state, "live"); assert.equal(h.panel.state().seq, 12)
})

test("a delta without a base, or with an invalid or non-advancing rev, resyncs and is never applied", async () => {
  const fs_ = frames()
  const first = await harness()
  first.panel.setSource(BTC); first.panel.setPlugins([plugin]); await flush()
  send(first.sockets[0], delta(fs_[0], fs_[1], 2, 1)); await flush()
  assert.deepEqual(first.sockets[0].sent.map(JSON.parse), [{ type: "resync" }])
  assert.equal(first.panel.state().counters.deltas, 0); assert.equal(first.panel.state().seq, null)
  for (const rev of [...BAD_REVS, 4, 5]) {
    const h = await harness(), label = String(rev)
    h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
    send(h.sockets[0], { ...fs_[0], rev: 5 }); await flush(); await flush()
    const computed = h.bodies.length
    send(h.sockets[0], delta(fs_[0], fs_[1], rev, 5)); await flush(); await flush()
    assert.equal(h.panel.state().counters.resyncs, 1, label); assert.equal(h.panel.state().counters.deltas, 0, label)
    assert.equal(h.panel.state().seq, null, label); assert.equal(h.bodies.length, computed, label)
  }
})
