// OP_BOOK_UPDATE (5) for descriptors with `context.book_delta`: the panel sends
// a patch from the exact frame the Worker accepted to the latest one, else a
// full OP_BOOK. Fake WS/timers/host and a scripted coordinator (no wasm); the
// fake Worker applies patches strictly and keeps its own basis.
import test from "node:test"
import assert from "node:assert/strict"
import { createBookPanel, diffBook, BOOK_OP, BOOK_UPDATE_OP } from "../static/js/book-panel.js"

const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r)) }
const BTC = { exchange: "binance", market: "usdm", symbol: "BTC" }
const plugin = { id: "a", name: "A", bytes: new ArrayBuffer(8), params: {}, loadKey: "a" }
const BIDS = [[100, 1], [99, 2], [98, 3]], ASKS = [[101, 1], [102, 2], [103, 3]]
const frame = (seq, bids = BIDS, asks = ASKS, extra = {}) => ({ type: "book", status: "live", source: BTC, base: "BTC", quote: "USDT", generation: 1, seq,
  exchange_time_ms: 1000 + seq, bids, asks, coverage: { bid_floor: 90, ask_ceiling: 110 }, ...extra })

// One compute in flight per plugin, latest frame next, base_token = accepted.
function fakeCoord(h) {
  let latest = null, token = 0, ps = new Map()
  const plan = id => {
    const p = ps.get(id)
    if (!latest || !p?.ready) return []
    if (p.busy) { p.pending = true; return [] }
    if (p.acc?.seq === latest.seq && p.acc.generation === latest.generation) return []
    p.pending = false; p.busy = { token: ++token, ...latest }
    const a = { plugin: id, token, ...latest }
    const base = h.baseToken ? h.baseToken(p.acc?.token) : p.acc?.token
    if (base !== undefined) a.base_token = base
    return [a]
  }
  const drop = () => { latest = null; for (const p of ps.values()) { p.acc = null; p.pending = false; p.fault = null } }
  return { book(cmd, v = {}) {
    if (cmd === "plugins") {
      const start = v.list.filter(e => ps.get(e.id)?.key !== e.load_key).map(e => e.id)
      ps = new Map(v.list.map(e => [e.id, start.includes(e.id) ? { key: e.load_key } : ps.get(e.id)]))
      return { start }
    }
    if (cmd === "loaded") { Object.assign(ps.get(v.plugin), { ready: v.ok, busy: null, acc: h.keepAccepted ? ps.get(v.plugin).acc : null, fault: null }); return { admit: true, actions: plan(v.plugin) } }
    if (cmd === "source" || cmd === "withdraw") { drop(); return {} }
    if (cmd === "frame") {
      if (latest && v.generation !== latest.generation) for (const p of ps.values()) p.acc = null
      latest = { generation: v.generation, seq: v.seq }
      return { admit: true, actions: [...ps.keys()].flatMap(plan) }
    }
    if (cmd === "done") {
      const p = ps.get(v.plugin), b = p?.busy
      if (b?.token !== v.token) return { admit: false, actions: [] }
      p.busy = null
      const admit = b.generation === latest?.generation && v.error !== "superseded" && !h.fence
      if (admit) { p.fault = v.error ?? null; p.acc = v.error ? null : b }
      return { admit, actions: p.pending ? plan(v.plugin) : [] }
    }
    return { plugins: [...ps].map(([plugin, p]) => ({ plugin, state: p.fault ? "fault" : p.acc ? "live" : "waiting", token: p.acc?.token ?? null, fault: p.fault ?? null, age_ms: 0 })) }
  } }
}

// Strict reference: ordered unique patch, no deletion of a missing level.
function applyStrict(side, patch, desc) {
  const m = new Map(side), s = desc ? -1 : 1
  patch.forEach(([p, q], i) => {
    if (i) assert.ok(s * patch[i - 1][0] < s * p, "patch strictly best-first")
    if (q === 0) assert.ok(m.delete(p), `deleted level ${p} exists`); else m.set(p, q)
  })
  return [...m].sort((a, b) => s * (a[0] - b[0]))
}

async function harness({ delta = true, specs = [plugin], ...h } = {}) {
  const sockets = [], calls = [], held = new Map(), pend = []
  class FakeWS { constructor() { sockets.push(this) } send() {} close() {} }
  Object.assign(h, { calls, sockets, pend, manual: false, reject: null })
  const host = {
    async load(inst) { held.delete(inst); return delta === null ? undefined : { descriptor: { context: { book_delta: delta } } } },
    compute(inst, scope, rev, op, text) {
      const body = JSON.parse(text)
      calls.push({ inst, op, body, text })
      const work = () => {
        if (h.reject) { held.delete(inst); throw Object.assign(new Error("x"), { code: h.reject }) }
        let full = body
        if (op === BOOK_UPDATE_OP) {
          const b = held.get(inst), { base_seq, ...rest } = body
          assert.ok(b, "update needs a held book")
          assert.equal(base_seq, b.seq, "base_seq is the held book")
          assert.equal(body.generation, b.generation); assert.equal(body.tick_size, b.tick_size)
          full = { ...rest, bids: applyStrict(b.bids, body.bids, true), asks: applyStrict(b.asks, body.asks, false) }
        }
        held.set(inst, full)
        return JSON.stringify({ unit: "BTC", best_bid: full.bids[0][0], best_ask: full.asks[0][0], rows: [{ price: full.asks[0][0], bid: 0, ask: 1 }] })
      }
      return h.manual ? new Promise((ok, no) => pend.push(() => { try { ok(work()) } catch (e) { no(e) } })) : Promise.resolve().then(work)
    },
    disable(inst) { held.delete(inst) }, supersede() { return 0 },
  }
  const timers = { setTimeout: () => ({}), clearTimeout() {} }
  const panel = h.panel = createBookPanel({ host, coord: fakeCoord(h), container: null, bookSupported: () => true, wsUrl: () => "ws://x/book", WebSocketImpl: FakeWS, timers, now: () => 0 })
  h.raw = f => sockets.at(-1).onmessage({ data: JSON.stringify(f) })
  h.send = async f => { h.raw(f); await flush() }
  h.held = (i = 0) => held.get(2 ** 29 + i)
  h.ops = () => calls.map(c => c.op)
  h.settle = async () => { pend.shift()(); await flush() }
  h.view = () => panel.state().plugins[0]
  panel.setSource(BTC); panel.setPlugins(specs); await flush()
  return h
}
// Every compute left the Worker holding exactly the latest full frame.
const holds = (h, f) => { assert.deepEqual(h.held().bids, f.bids); assert.deepEqual(h.held().asks, f.asks); assert.equal(h.view().seq, f.seq); assert.equal(h.view().fault, null) }

test("first compute is a full snapshot, then exact ordered patches (change, delete, insert, empty)", async () => {
  assert.deepEqual([BOOK_OP, BOOK_UPDATE_OP], [4, 5])
  const h = await harness()
  await h.send(frame(1))
  const f2 = frame(2, [[100.5, 4], [100, 1], [98, 7]], [[102, 2], [102.5, 1], [103, 3]])
  await h.send(f2)
  assert.deepEqual(h.calls[1].body, { source: BTC, base: "BTC", quote: "USDT", generation: 1, seq: 2, exchange_time_ms: 1002, coverage: { bid_floor: 90, ask_ceiling: 110 }, base_seq: 1,
    bids: [[100.5, 4], [99, 0], [98, 7]], asks: [[101, 0], [102.5, 1]] })
  holds(h, f2)
  await h.send({ ...f2, seq: 3 })
  assert.deepEqual([h.calls[2].body.base_seq, h.calls[2].body.bids, h.calls[2].body.asks], [2, [], []])
  const f4 = frame(4, f2.bids.slice(0, 2), f2.asks.slice(0, 1))   // worst levels removed
  await h.send(f4)
  assert.deepEqual([h.calls[3].body.bids, h.calls[3].body.asks], [[[98, 0]], [[102.5, 0], [103, 0]]])
  holds(h, f4)
  assert.deepEqual(h.ops(), [4, 5, 5, 5])
  assert.deepEqual([h.panel.state().lastInput.bids, h.panel.state().lastInput.bytes], [2, h.calls[3].text.length])
})

test("patch spans every frame skipped while computing, not the latest wire delta", async () => {
  const h = await harness()
  await h.send({ ...frame(1), rev: 1 })
  h.manual = true
  const wire = (seq, rev, bids, asks) => h.raw({ ...frame(seq, bids, asks), type: "book_delta", rev, base_rev: rev - 1, levels: [3, 3] })
  wire(2, 2, [[100, 5]], [])
  wire(3, 3, [[99, 6]], [[101, 9]])
  wire(4, 4, [], [[101, 1]])            // reverts seq 3
  wire(5, 5, [[98, 8]], [])
  assert.deepEqual(h.ops(), [4, 5])
  await h.settle()
  assert.deepEqual(h.ops(), [4, 5, 5])
  assert.deepEqual([h.calls[2].body.base_seq, h.calls[2].body.seq, h.calls[2].body.bids, h.calls[2].body.asks], [2, 5, [[99, 6], [98, 8]], []])
  await h.settle()
  holds(h, frame(5, [[100, 5], [99, 6], [98, 8]]))
})

test("without the exact boolean opt-in every call is the unchanged legacy snapshot", async () => {
  for (const delta of [null, false, "true", 1]) {
    const h = await harness({ delta })
    for (let s = 1; s <= 3; s++) await h.send(frame(s))
    assert.deepEqual(h.ops(), [4, 4, 4], String(delta))
    const { type, status, ...f } = frame(3)
    assert.equal(h.calls[2].text, JSON.stringify({ source: f.source, base: f.base, quote: f.quote, generation: 1, seq: 3, exchange_time_ms: 1003, bids: f.bids, asks: f.asks, coverage: f.coverage }))
  }
})

test("missing, mismatched or non-integer base_token sends a snapshot", async () => {
  for (const baseToken of [() => undefined, () => null, t => t && t + 1, t => t && String(t)]) {
    const h = await harness({ baseToken })
    for (let s = 1; s <= 3; s++) await h.send(frame(s))
    assert.deepEqual(h.ops(), [4, 4, 4], String(baseToken)); holds(h, frame(3))
  }
})

test("generation change and withdrawal reinitialize, then patch again", async () => {
  // A coordinator that wrongly keeps naming the old base must not matter.
  for (const baseToken of [undefined, t => t ?? 1]) {
    const h = await harness({ baseToken })
    await h.send(frame(1)); await h.send(frame(2))
    await h.send(frame(3, BIDS, ASKS, { generation: 2 }))
    assert.deepEqual(h.ops(), [4, 5, 4])
    h.raw({ type: "book", status: "stale", source: BTC, bids: [], asks: [] })
    await h.send(frame(4, BIDS, ASKS, { generation: 2 }))
    assert.deepEqual(h.ops(), [4, 5, 4, 4])
  }
})

test("plugin error resets the basis: fault shown, next call is a full init, then patches", async () => {
  const h = await harness()
  await h.send(frame(1))
  h.reject = "plugin_error"; await h.send(frame(2))
  assert.deepEqual([h.view().fault, h.view().rows], ["plugin_error", 0])
  h.reject = null
  await h.send(frame(3)); await h.send(frame(4))
  assert.deepEqual(h.ops(), [4, 5, 4, 5]); holds(h, frame(4))
})

test("a fenced completion leaves the shown result behind the Worker: next call is a snapshot", async () => {
  // Success moved the Worker's book (token 2), an error dropped it. Neither the
  // shown token (1) nor the never-shown one (2) may then be used as a base.
  for (const reject of [null, "plugin_error"]) for (const named of [1, 2]) {
    let over = null
    const h = await harness({ baseToken: t => over ?? t })
    await h.send(frame(1))
    h.fence = true; h.reject = reject; await h.send(frame(2)); h.fence = false; h.reject = null
    assert.equal(h.view().seq, 1)
    over = named; await h.send(frame(3, [[100, 9], [99, 2]])); over = null
    await h.send(frame(4))
    assert.deepEqual(h.ops(), [4, 5, 4, 5], `${reject}/${named}`); holds(h, frame(4))
  }
})

test("a reloaded Worker holds no book, even if the coordinator still names the old base", async () => {
  const h = await harness({ keepAccepted: true })
  await h.send(frame(1))
  h.panel.suspend(); h.panel.resume(); await flush()
  await h.send(frame(2)); await h.send(frame(3))
  assert.deepEqual(h.ops(), [4, 4, 5]); holds(h, frame(3))
})

test("tick is sent and compared only for plugins that opted into it; equal patches are shared", async () => {
  const tick = { ...plugin, bookMeta: ["tick_size"] }
  const h = await harness({ specs: [tick, { ...plugin, id: "b" }, { ...plugin, id: "c" }] })
  const t = v => v === null ? {} : { tick_size: v, tick_size_state: "available" }
  const per = [[], [], []]
  let n = 0
  for (const v of ["0.1", "0.1", "0.5", null, null]) {
    await h.send(frame(++n, BIDS, ASKS, t(v)))
    h.calls.splice(0).forEach(c => per[c.inst - 2 ** 29].push([c.op, c.body.tick_size ?? null]))
  }
  assert.deepEqual(per[0], [[4, "0.1"], [5, "0.1"], [4, "0.5"], [4, null], [5, null]])
  for (const p of per.slice(1)) assert.deepEqual(p, [[4, null], [5, null], [5, null], [5, null], [5, null]])
  // Per frame: tick + plain bodies while a tick exists. Then the first plugin
  // needs the plain snapshot beside the shared patch; last frame shares one.
  assert.equal(h.panel.state().counters.bodies, 2 + 2 + 2 + 2 + 1)
})

test("irregular levels are never hidden by a patch: the host gets the full raw frame", async () => {
  const bad = [[[100, 1], [99, 2], [99, 2]], [[99, 2], [100, 1], [98, 3]], [[100, 1], [99, 2], [98, 0]], [[100, 1], [99, 2], [98, -3]],
    [[100, 1], [99, 2], [98, "3"]], [[100, 1], [99, 2], [98, null]], [[100, 1], [99, 2], [98, 3, 7]], [[100, 1], [99, 2], null], [[100, 1], [99, 2], [-98, 3]]]
  for (const bids of bad) {
    const h = await harness()
    await h.send(frame(1)); await h.send(frame(2, bids))
    assert.deepEqual(h.ops(), [4, 4], JSON.stringify(bids)); assert.deepEqual(h.calls[1].body.bids, bids)
  }
  const h = await harness()
  await h.send(frame(1)); await h.send(frame(2, BIDS, [[101, 1], [101, 2]]))
  assert.deepEqual(h.ops(), [4, 4])
})

test("diffBook: size cutoff, depth limit and identity", () => {
  const f = frame(1, [[100, 1]], [[101, 1]])
  // 2 levels in the snapshot: 2 changes still patch, 3 do not.
  assert.deepEqual(diffBook(f, frame(2, [[99, 1]], [[101, 1]])), { bids: [[100, 0], [99, 1]], asks: [] })
  assert.equal(diffBook(f, frame(2, [[99, 1]], [[101, 2]])), null)
  assert.equal(diffBook(frame(1), frame(2, [[100, 1]], [[101, 1]])), null, "trailing deletions count too")
  const deep = n => Array.from({ length: n }, (_, i) => [20000 - i, 1]), a = [[30000, 1]]
  assert.deepEqual(diffBook(frame(1, deep(5000), a), frame(2, deep(5000), a)), { bids: [], asks: [] })
  assert.equal(diffBook(frame(1, deep(5000), a), frame(2, deep(5001), a)), null)
  const n = frame(2)
  assert.deepEqual(diffBook(frame(1), n), { bids: [], asks: [] })
  for (const x of [{ generation: 2 }, { base: "ETH" }, { quote: "USDC" }, { seq: 1 }, { seq: 0 }, { seq: 1.5 }, { source: { ...BTC, symbol: "ETH" } }, { source: { ...BTC, market: "spot" } }, { source: { ...BTC, exchange: "x" } }])
    assert.equal(diffBook(frame(1), { ...n, ...x }), null, JSON.stringify(x))
})

test("diffBook round-trips random books through the strict reference", () => {
  let r = 7
  const rnd = n => (r = (r * 48271) % 2147483647) % n
  const side = (from, step) => Array.from({ length: 40 }, (_, i) => [from + step * i, 1 + rnd(3)]).filter(() => rnd(4))
  let patched = 0
  for (let k = 0; k < 300; k++) {
    const p = frame(1, side(1000, -1), side(1001, 1)), n = frame(2, side(1000, -1), side(1001, 1)), d = diffBook(p, n)
    if (!d) continue
    patched++
    assert.deepEqual(applyStrict(p.bids, d.bids, true), n.bids); assert.deepEqual(applyStrict(p.asks, d.asks, false), n.asks)
    assert.ok(d.bids.length + d.asks.length <= n.bids.length + n.asks.length)
  }
  assert.ok(patched > 50, `witness: ${patched} patches`)
})
