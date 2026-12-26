// Hidden-tab wire/processing contract for book-panel.js (fake WS/host/timers,
// real coordinator wasm like book-panel.test.mjs). While hidden the panel does
// not parse or admit /book frames (only the latest raw text is kept); after
// HIDDEN_WIRE_MS hidden the socket is closed (server demand released) and the
// return resyncs over a fresh socket. Identical frame bodies are serialized
// once per frame, not once per plugin.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { createBookPanel, BOOK_STALE_MS, HIDDEN_WIRE_MS } from "../static/js/book-panel.js"
import { createCoordinator } from "../static/wasm-host/host-bridge.js"
const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL("../static/wasm-host/cvd_browser_coordinator.wasm", import.meta.url))

async function harness() {
  const coord = await createCoordinator(COORD)
  const sockets = []
  class FakeWS { constructor(url) { this.url = String(url); this.closed = false; sockets.push(this) } close() { this.closed = true } }
  let t = 0; const due = []
  const timers = { setTimeout: (f, ms) => { const h = { at: t + ms, f, live: true }; due.push(h); return h }, clearTimeout: h => { if (h) h.live = false } }
  const advance = ms => { const end = t + ms; for (;;) { const h = due.filter(x => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0]; if (!h) break; t = Math.max(t, h.at); h.live = false; h.f() } t = end }
  const calls = { load: [], compute: [], disable: [] }
  const host = {
    async load(inst) { calls.load.push(inst) },
    compute(inst, k, r, op, body) { calls.compute.push({ inst, body: JSON.parse(body), raw: body }); return Promise.resolve(JSON.stringify(rowsFor(JSON.parse(body)))) },
    disable(inst) { calls.disable.push(inst) },
    supersede() { return 0 },
  }
  const panel = createBookPanel({ host, coord, container: null, bookSupported: () => true, wsUrl: s => `ws://x/book?symbol=${s.symbol}`, WebSocketImpl: FakeWS, timers, now: () => t })
  return { panel, sockets, calls, advance, now: () => t }
}
function rowsFor(b) { return { unit: b.base, best_bid: b.bids[0][0], best_ask: b.asks[0][0], rows: [{ price: b.asks[0][0], bid: 0, ask: b.asks[0][1] }, { price: b.bids[0][0], bid: b.bids[0][1], ask: 0 }] } }
let wireRev = 0 // server publish revision: every snapshot carries one
const frame = (symbol, generation, seq) => ({ data: JSON.stringify({ type: "book", status: "live", source: { exchange: "binance", market: "usdm", symbol }, base: symbol, quote: "USDT", generation, seq, rev: ++wireRev, exchange_time_ms: 1,
  bids: [[100, 1]], asks: [[101, 2]], coverage: { bid_floor: 99, ask_ceiling: 102 } }) })
const flush = () => new Promise(r => setImmediate(r))
const BTC = { exchange: "binance", market: "usdm", symbol: "BTC" }
const plugin = { id: "orderbook", name: "Order Book", bytes: new ArrayBuffer(8), params: {}, loadKey: "a" }

test("hidden frames are neither parsed nor admitted; only the latest is processed on return", async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame("BTC", 1, 10)); await flush()
  const frames = h.panel.state().counters.frames
  h.panel.suspend(); await flush()
  // A body that would throw if parsed proves no parse happens while hidden.
  h.sockets[0].onmessage({ get data() { return "{not json" } })
  for (let s = 11; s <= 20; s++) h.sockets[0].onmessage(frame("BTC", 1, s))
  assert.equal(h.panel.state().counters.frames, frames, "nothing parsed/admitted while hidden")
  assert.equal(h.panel.state().seq, 10)
  assert.equal(h.panel.state().counters.hidden, 11)
  h.panel.resume(); await flush(); await flush()
  assert.equal(h.panel.state().counters.frames, frames + 1, "only the latest hidden frame processed")
  assert.equal(h.panel.state().seq, 20)
  assert.equal(h.calls.compute.at(-1).body.seq, 20)
  assert.equal(h.panel.state().status.state, "live")
})

test("a hidden frame older than the stale window is never relabelled fresh on return", async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame("BTC", 1, 10)); await flush()
  h.panel.suspend(); await flush()
  h.sockets[0].onmessage(frame("BTC", 1, 11))
  h.advance(BOOK_STALE_MS + 1)
  assert.ok(HIDDEN_WIRE_MS > BOOK_STALE_MS + 1)
  h.panel.resume(); await flush()
  assert.notEqual(h.panel.state().status.state, "live")
  assert.equal(h.calls.compute.length, 1, "old frame not recomputed")
  h.sockets[0].onmessage(frame("BTC", 1, 12)); await flush(); await flush()
  assert.equal(h.panel.state().status.state, "live")
})

test("a hidden frame retained before the socket closes is never resurrected on return", async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame("BTC", 1, 10)); await flush()
  const computes = h.calls.compute.length
  h.panel.suspend(); await flush()
  h.sockets[0].onmessage(frame("BTC", 1, 11))
  h.sockets[0].onclose()
  assert.equal(h.panel.state().status.state, "disconnected")
  // Resume before the reconnect timer fires: no current connected socket.
  h.panel.resume(); await flush(); await flush()
  assert.notEqual(h.panel.state().status.state, "live", "stale hidden frame not resurrected")
  assert.notEqual(h.panel.state().seq, 11, "retained seq never admitted")
  assert.equal(h.calls.compute.length, computes, "retained frame not computed")
  assert.equal(h.sockets.length, 1, "retry not yet fired")
  h.advance(10000)
  assert.equal(h.sockets.length, 2, "retry reconnects")
  h.sockets[1].onmessage(frame("BTC", 2, 1)); await flush(); await flush()
  assert.equal(h.panel.state().status.state, "live"); assert.equal(h.panel.state().generation, 2)
})

test("long hide closes the /book socket and the return resyncs on a fresh socket", async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.sockets[0].onmessage(frame("BTC", 3, 50)); await flush()
  h.panel.suspend(); await flush()
  h.advance(HIDDEN_WIRE_MS - 1)
  assert.equal(h.sockets[0].closed, false, "short hides keep the wire")
  h.advance(1)
  assert.equal(h.sockets[0].closed, true, "wire released while hidden")
  assert.equal(h.panel.state().connected, false)
  assert.equal(h.panel.state().status.state, "paused")
  assert.equal(h.panel.state().plugins[0].rows, 0, "rows withdrawn")
  h.sockets[0].onmessage?.(frame("BTC", 3, 51))
  h.advance(10 * HIDDEN_WIRE_MS)
  assert.equal(h.sockets.length, 1, "no reconnect while hidden")
  h.panel.resume(); await flush()
  assert.equal(h.sockets.length, 2, "fresh socket on return")
  assert.equal(h.panel.state().status.state, "connecting")
  // Server resync: a new generation (or any seq) is admitted after the withdrawal.
  h.sockets[1].onmessage(frame("BTC", 4, 1)); await flush(); await flush()
  const s = h.panel.state()
  assert.equal(s.status.state, "live"); assert.equal(s.generation, 4); assert.equal(s.plugins[0].seq, 1)
  // Repeated transitions stay bounded: one open socket.
  for (let i = 0; i < 5; i++) { h.panel.suspend(); h.advance(HIDDEN_WIRE_MS); h.panel.resume(); await flush() }
  assert.equal(h.sockets.filter(x => !x.closed).length, 1)
})

test("source switch while parked reopens, and the hidden wire is parked again", async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin]); await flush()
  h.panel.suspend(); h.advance(HIDDEN_WIRE_MS)
  h.panel.setSource({ ...BTC, symbol: "ETH" })
  const s = h.sockets.at(-1)
  assert.match(s.url, /ETH/)
  h.advance(HIDDEN_WIRE_MS)
  assert.equal(s.closed, true)
  h.panel.resume(); await flush()
  assert.match(h.sockets.at(-1).url, /ETH/); assert.equal(h.sockets.at(-1).closed, false)
})

test("one serialization per frame body shared by plugins with the same projection", async () => {
  const h = await harness()
  h.panel.setSource(BTC); h.panel.setPlugins([plugin, { ...plugin, id: "two", loadKey: "b" }]); await flush()
  h.sockets[0].onmessage(frame("BTC", 1, 10)); await flush(); await flush()
  assert.equal(h.calls.compute.length, 2)
  assert.equal(h.calls.compute[0].raw, h.calls.compute[1].raw)
  assert.equal(h.panel.state().counters.bodies, 1)
})
