// Opt-in period boundary lookups through the REAL chain: the app's
// fetchPeriodBar (static/js/app.js, run by the app harness with a scripted
// `fetch` returning the real /history HistoryPayload shape) -> the Worker
// driver createLocalCompute (host-bridge.js) -> the compiled Rust coordinator
// wasm. Covers B1 (retryable vs authoritative absence, same-basis recovery,
// no tight loop / stampede), B2 (bounded fetch incl. body, abort of obsolete
// requests, held request not starved) and B3 (real epoch/validity admission,
// read-only against page authority).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { createLocalCompute, createCoordinator } from '../static/wasm-host/host-bridge.js'
const require = createRequire(import.meta.url)
const { harness } = require('./app-harness.cjs')

const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL('../static/wasm-host/cvd_browser_coordinator.wasm', import.meta.url))
const FIELDS = ['po', 'ph', 'pl', 'price_close', 'apo', 'aph', 'apl', 'apc', 'cvd_usdt', 'ac', 'delta_usdt', 'ad', 'bvb', 'abvb', 'svb', 'asvb', 'buy_volume_usdt', 'agb', 'sell_volume_usdt', 'ags']
const MON = 1_763_942_400 // Monday 2025-11-24 00:00 UTC
const B = MON - 1         // day boundary row time
const bar = (t, cvd = t) => ({ ...Object.fromEntries(FIELDS.map(f => [f, 1])), time: t, cvd_usdt: cvd, ac: -cvd, trades: 1 })
const scope = { exchange: 'binance', market: 'spot', symbol: 'BTCUSDT', tf: '1m', mode: 'source' }
const scope2 = { ...scope, symbol: 'ETHUSDT' }
const tick = (n = 6) => new Promise(r => { let i = 0; const f = () => ++i >= n ? r() : setTimeout(f, 0); f() })
// Real HistoryPayload (crates/cvd-server/src/models.rs) for after=B-1, limit=1.
const payload = (bars, { epoch = 7, invalid = [], validity = [] } = {}) => ({ series: 'spot-v1', bars, has_more_before: true, has_more_after: true,
  oldest_time: bars[0]?.time ?? null, newest_time: bars.at(-1)?.time ?? null, realtime_enabled: true, invalid_times: invalid,
  coverage_from: B, coverage_to: bars.at(-1)?.time ?? null, epoch, validity })
const cache = n => Array.from({ length: n }, (_, i) => bar(MON + 600 + i * 60 + 59))

function app() {
  const h = harness({}, { descriptors: [] })
  h.run('producerEpoch = 7')
  const requests = []
  let respond = () => { throw new Error('no fetch expected') }
  h.run('globalThis.__setFetch = f => { globalThis.fetch = f }')((u, o) => {
    const url = new URL(u); const req = { url, signal: o.signal }
    requests.push(req)
    return respond(req)
  })
  const fetchPeriodBar = h.run('fetchPeriodBar')
  return { h, requests, fetchPeriodBar, serve: f => { respond = f } }
}
const ok = body => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(body))) })
// A request held until released or aborted (abort rejects like real fetch).
function held(req) {
  return new Promise((resolve, reject) => {
    req.release = v => resolve(v)
    req.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
  })
}

async function setup(fetchPeriod, { ids = ['a'], clock } = {}) {
  const pending = [], statuses = []
  const host = {
    load: async () => ({ descriptor: { live: false, context: { bars: 0, periods: ['utc_day'] } } }),
    compute: (inst, sk, rev, op, body) => new Promise(resolve => pending.push({ resolve, op, body: JSON.parse(body) })),
    supersede: () => 0, disable: () => {},
  }
  const coord = await createCoordinator(COORD)
  const c = createLocalCompute({ host, coord, fetchPeriod, onResult: () => {}, onStatus: (id, s) => statuses.push([id, s.state, s.code]), now: clock ?? (() => 0) })
  c.setPlugins(ids.map(id => ({ id, bytes: new ArrayBuffer(1), params: {}, loadKey: 'k' })))
  return { c, pending, statuses }
}
const demand = (c, rev, hrev, bars, sc = scope, sk = 's') => c.setDemand({ scope: sc, scopeKey: sk, revision: rev, historyRevision: hrev, bars })
const value = p => p.body.periods[0].value
// Complete a compute with a well-formed output frame (frees the plugin's token).
const answer = p => p.resolve(JSON.stringify({ times: p.body.bars.slice(p.body.output_from).map(b => b.time), series: {} }))
const take = (pending) => { const p = pending.shift(); answer(p); return p }

test('B1: non-OK, network, malformed and foreign epoch are retryable (no null, no cache); same-basis demand recovers', async () => {
  for (const fail of [
    () => Promise.resolve({ ok: false, status: 503, json: () => Promise.reject(new Error('no body')) }),
    () => Promise.reject(new TypeError('Failed to fetch')),
    () => ok({ bars: 'nope' }),
    () => ok(payload([bar(B)], { epoch: 8 })),           // another producer incarnation
    () => ok({ ...payload([bar(B)]), series: undefined }),
    () => ok({ ...payload([bar(B)]), series: 'contracts-drb-v1' }),
    () => ok({ ...payload([bar(B)]), epoch: undefined }),
  ]) {
    const a = app(); let t = 0
    a.serve(fail)
    const { c, pending, statuses } = await setup(a.fetchPeriodBar, { clock: () => t })
    let bars = cache(20)
    demand(c, 1, 1, bars); await tick(10)
    assert.equal(a.requests.length, 1)
    assert.equal(pending.length, 0, 'no compute with a fabricated null')
    assert.deepEqual(statuses.at(-1), ['a', 'waiting', 'period_unavailable'])
    await tick(20)
    assert.equal(a.requests.length, 1, 'parked: no tight retry loop')
    // fast same-basis ticks inside the backoff window: no network at all
    for (let k = 0; k < 4; k++) { bars = [...bars, bar(bars.at(-1).time + 60)]; demand(c, 2 + k, 1, bars); await tick() }
    assert.equal(a.requests.length, 1, 'bounded backoff')
    assert.equal(pending.length, 0)
    // after the backoff, the next ordinary same-basis demand refetches and recovers
    t = 1000; a.serve(() => ok(payload([bar(B)])))
    bars = [...bars, bar(bars.at(-1).time + 60)]; demand(c, 9, 1, bars); await tick(10)
    assert.equal(a.requests.length, 2)
    assert.equal(a.requests[1].url.searchParams.get('after'), String(B - 1))
    assert.equal(a.requests[1].url.searchParams.get('series'), 'spot-v1')
    assert.equal(pending.length, 1)
    assert.equal(value(pending[0]), B, 'real value after recovery')
    assert.equal(a.h.run('producerEpoch'), 7, 'side lookup never adopts an epoch')
  }
})

test('B1: authoritative absence (current epoch, no exact row) is null and cached for the basis', async () => {
  const a = app(); a.serve(() => ok(payload([bar(MON + 59)])))
  const { c, pending } = await setup(a.fetchPeriodBar)
  let bars = cache(20)
  demand(c, 1, 1, bars); await tick(10)
  assert.equal(value(take(pending)), null)
  await tick()
  demand(c, 2, 1, bars); await tick(10)      // identical non-live resend: history reused, no recomputation
  assert.equal(a.requests.length, 1)
  assert.equal(pending.length, 0, 'no recomputation for unchanged data')
  bars = bars.map((b, i) => i === bars.length - 1 ? { ...b, price_close: (b.price_close ?? 0) + 1 } : b)
  demand(c, 3, 1, bars); await tick(10)      // real numeric change, same basis: cached absence, no request
  assert.equal(a.requests.length, 1)
  assert.equal(value(take(pending)), null)
  await tick()
  demand(c, 4, 2, bars); await tick(10)      // new history basis (reseed): refetched
  assert.equal(a.requests.length, 2)
})

test('B2: timeout bounds the BODY read; held request survives ordinary ticks, one shared request for two plugins', async () => {
  const a = app()
  a.serve(req => Promise.resolve({ ok: true, status: 200, json: () => held(req) }))  // headers ok, body stalls
  let t = 0
  const { c, pending, statuses } = await setup(a.fetchPeriodBar, { ids: ['a', 'b'], clock: () => t })
  const timersBefore = new Set(a.h.timers.keys())
  let bars = cache(20)
  demand(c, 1, 1, bars); await tick(10)
  assert.equal(a.requests.length, 1, 'two plugins, one shared in-flight request')
  for (let k = 0; k < 3; k++) { bars = [...bars, bar(bars.at(-1).time + 60)]; demand(c, 2 + k, 1, bars); await tick() }
  assert.equal(a.requests.length, 1, 'same-basis ticks neither abort nor duplicate')
  assert.equal(a.requests[0].signal.aborted, false)
  // fire the period timeout (the harness owns setTimeout)
  const timeouts = [...a.h.timers.entries()].filter(([id]) => !timersBefore.has(id))
  assert.ok(timeouts.length >= 1)
  for (const [id, f] of timeouts) { a.h.timers.delete(id); f() }
  await tick(10)
  assert.equal(a.requests[0].signal.aborted, true, 'body read aborted by the timeout')
  assert.equal(pending.length, 0)
  assert.ok(statuses.some(s => s[1] === 'waiting'))
  const n = a.requests.length
  await tick(20); assert.equal(a.requests.length, n, 'no loop after timeout')
  // recovery: after the backoff, the next same-basis demand refetches once for both plugins
  t = 1000; a.serve(() => ok(payload([bar(B, 3)])))
  bars = [...bars, bar(bars.at(-1).time + 60)]; demand(c, 9, 1, bars); await tick(12)
  assert.equal(a.requests.length, n + 1)
  assert.deepEqual(pending.map(value), [3, 3], 'both plugins recover from one request')
})

test('B2: held request, then selection change: obsolete request aborted, new scope proceeds, late reply ignored', async () => {
  const a = app()
  a.serve(req => held(req))
  const { c, pending } = await setup(a.fetchPeriodBar)
  const bars = cache(20)
  demand(c, 1, 1, bars); await tick(10)
  const old = a.requests[0]
  assert.equal(old.url.searchParams.get('symbol'), 'BTCUSDT')
  a.serve(req => ok(payload([bar(B, 42)])))
  demand(c, 2, 2, bars, scope2, 's2'); await tick(12)
  assert.equal(old.signal.aborted, true, 'obsolete request aborted on scope change')
  assert.equal(a.requests.length, 2)
  assert.equal(a.requests[1].url.searchParams.get('symbol'), 'ETHUSDT')
  assert.equal(pending.length, 1)
  assert.equal(value(pending[0]), 42, 'new scope value, not blocked behind the old fetch')
  old.release?.(await ok(payload([bar(B, -1)])))   // late obsolete reply: no effect
  await tick(6)
  assert.equal(pending.length, 1)
  take(pending); await tick()
  // suspend aborts too; resume re-plans without parking
  a.serve(req => held(req))
  demand(c, 3, 3, bars, scope2, 's2'); await tick(10)
  const h3 = a.requests.at(-1)
  c.suspend(); await tick(6)
  assert.equal(h3.signal.aborted, true, 'lifecycle suspend aborts')
  a.serve(req => ok(payload([bar(B, 5)])))
  c.resume(); await tick(12)
  assert.equal(value(pending[0]), 5, 'resume re-plans immediately (aborted is not unavailable)')
})

test('B3: known-poisoned/invalid-marked exact row never populates; stale row retried; fresh valid repair recovers; page authority untouched', async () => {
  const a = app()
  a.h.run(`invalidPoison.set(${B}, { rev: 5, epoch: 7 })`)
  a.serve(() => ok(payload([bar(B, -999)])))                // unmarked DB row (rev 0) for a poisoned bucket
  const { c, pending, statuses } = await setup(a.fetchPeriodBar)
  const bars = cache(20)
  demand(c, 1, 1, bars); await tick(10)
  assert.equal(value(take(pending)), null, 'poisoned boundary: row not used'); await tick()
  assert.equal(a.h.run(`invalidPoison.get(${B}).rev`), 5, 'side lookup never repairs poison')
  // invalid validity mark on an otherwise present row
  a.h.run(`invalidPoison.clear()`)
  a.serve(() => ok(payload([bar(B, -999)], { validity: [{ time: B, rev: 9, valid: false }] })))
  c.invalidate([B]); demand(c, 2, 2, bars); await tick(10)
  assert.equal(value(take(pending)), null, 'invalid mark wins over the row'); await tick()
  assert.equal(a.h.run('invalidPoison.size'), 0, 'side lookup never poisons the page')
  // stale row older than the newest proven valid revision => retryable, not a value
  a.h.run(`validAuth.set(${B}, { rev: 12, epoch: 7 })`)
  a.serve(() => ok(payload([bar(B, -999)], { validity: [{ time: B, rev: 10, valid: true }] })))
  c.invalidate([B]); demand(c, 3, 3, bars); await tick(10)
  assert.equal(pending.length, 0, 'stale row: no compute')
  assert.deepEqual(statuses.at(-1), ['a', 'waiting', 'period_unavailable'])
  // fresh valid repair (rev 13) on the next demand recovers
  a.serve(() => ok(payload([bar(B, 77)], { validity: [{ time: B, rev: 13, valid: true }] })))
  demand(c, 4, 3, bars); await tick(10)
  assert.equal(pending.length, 0, 'still inside backoff window: no network')
  assert.equal(a.requests.length, 3)
})

test('B3+B1: fresh valid lookup recovers after backoff with injected clock', async () => {
  const a = app(); let t = 0
  a.h.run(`validAuth.set(${B}, { rev: 12, epoch: 7 })`)
  a.serve(() => ok(payload([bar(B, -999)], { validity: [{ time: B, rev: 10, valid: true }] })))
  const { c, pending } = await setup(a.fetchPeriodBar, { clock: () => t })
  const bars = cache(20)
  demand(c, 1, 1, bars); await tick(10)
  assert.equal(pending.length, 0)
  t = 5000
  a.serve(() => ok(payload([bar(B, 77)], { validity: [{ time: B, rev: 13, valid: true }] })))
  demand(c, 2, 1, bars); await tick(10)
  assert.equal(value(pending[0]), 77)
  assert.equal(a.h.run(`validAuth.get(${B}).rev`), 12, 'page authority untouched')
})

test('normal (non-period) plugin: zero period requests', async () => {
  const a = app()
  const pending = []
  const host = { load: async () => ({ descriptor: { live: false, context: { bars: 0 } } }), compute: (i, s, r, op, body) => new Promise(res => pending.push(JSON.parse(body))), supersede: () => 0, disable: () => {} }
  const c = createLocalCompute({ host, coord: await createCoordinator(COORD), fetchPeriod: a.fetchPeriodBar, onResult: () => {} })
  c.setPlugins([{ id: 'n', bytes: new ArrayBuffer(1), params: {}, loadKey: 'k' }])
  demand(c, 1, 1, cache(20)); await tick(10)
  assert.equal(a.requests.length, 0)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].periods, undefined)
})
