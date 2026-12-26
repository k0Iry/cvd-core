// The coordinator is its own failure domain (static/wasm-host/host-bridge.js).
// A trap inside it must never reach the app as a thrown error: the driver
// answers "no indicators right now", withdraws every value, restarts the
// coordinator once and replays plugins and demand; a repeat inside the window
// leaves the runtime stopped until a person retries. The REAL Rust coordinator
// is used; the trap is injected at the WASM call boundary.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createLocalCompute, createCoordinator, isCoordinatorDown, importMessage } from '../static/wasm-host/host-bridge.js'

const INPUT_FIELDS = ['po', 'ph', 'pl', 'price_close', 'apo', 'aph', 'apl', 'apc', 'cvd_usdt', 'ac', 'delta_usdt', 'ad', 'bvb', 'abvb', 'svb', 'asvb', 'buy_volume_usdt', 'agb', 'sell_volume_usdt', 'ags']
const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL('../static/wasm-host/cvd_browser_coordinator.wasm', import.meta.url))
const wire = t => Object.fromEntries([['time', t], ...INPUT_FIELDS.map((f, i) => [f, i + t / 60]), ['trades', 3]])
const scope = { exchange: 'binance', market: 'usdm', symbol: 'BTCUSDT', tf: '1m', mode: 'source' }
const bars = n => Array.from({ length: n }, (_, i) => wire((i + 1) * 60 - 1))
const tick = (n = 8) => new Promise(r => { let i = 0; const f = () => ++i >= n ? r() : setTimeout(f, 0); f() })
const err = c => Object.assign(new Error(c), { code: c })
const DESCRIPTOR = { id: 'p', version: '1', name: 'P', description: '', abi: 1, context: { bars: 0 }, params: [], inputs: ['price'], live: true,
  outputs: [{ key: 'v', label: 'V', pane: 'separate', pane_group: null, colors: [], type: 'line' }] }
const output = p => { const times = p.op === 1 ? p.body.bars.slice(p.body.output_from).map(b => b.time) : p.op === 2 ? [p.body.bars.at(-1).time] : p.body.ops.map(o => o.bar.time)
  return JSON.stringify({ times, series: { v: { type: 'line', values: times.map(t => t / 60) } } }) }

// Real coordinator instances whose next call can be made to trap.
function trappable(t) {
  const real = WebAssembly.instantiate.bind(WebAssembly)
  const ctl = { trap: false, starts: 0, failStart: false }
  t.mock.method(WebAssembly, 'instantiate', async (source, imports) => {
    if (ctl.failStart) throw new WebAssembly.LinkError('injected start failure')
    const r = await real(source, imports)
    const x = (r.instance ?? r).exports
    ctl.starts += 1
    const exports = { memory: x.memory, coord_alloc: x.coord_alloc, coord_free: x.coord_free, coord_result_len: x.coord_result_len, coord_result_ptr: x.coord_result_ptr,
      coord_call: (p, n) => { if (ctl.trap) { ctl.trap = false; throw new WebAssembly.RuntimeError('unreachable') } return x.coord_call(p, n) } }
    return r.instance ? { module: r.module, instance: { exports } } : { exports }
  })
  return ctl
}

function host() {
  const calls = [], pending = []
  return { calls, pending,
    load: inst => { calls.push(['load', inst]); return Promise.resolve({ descriptor: DESCRIPTOR }) },
    compute: (inst, scopeKey, rev, op, body) => new Promise((resolve, reject) => { calls.push(['compute', inst, op]); pending.push({ resolve, reject, inst, op, body: JSON.parse(body) }) }),
    supersede: () => 0,
    disable: inst => { calls.push(['disable', inst]); for (const p of pending.filter(p => p.inst === inst)) { pending.splice(pending.indexOf(p), 1); p.reject(err('disabled')) } } }
}

async function setup(t) {
  const ctl = trappable(t)
  const h = host(), views = [], statuses = [], healths = [], logs = [], timers = [], results = []
  const coord = await createCoordinator(COORD)
  let demand = null
  const c = createLocalCompute({ host: h, coord,
    onResult: (id, mode, view, want, meta) => results.push({ id, kind: meta.kind }), onStatus: (id, s) => statuses.push([id, s.state, s.code]),
    onView: (id, view) => views.push([id, view]), onRuntime: s => healths.push(s.state), onRecovered: () => { if (demand) c.setDemand(demand) },
    log: (...a) => logs.push(a.map(String)), later: f => timers.push(f), recovery: { delayMs: 0, windowMs: 60000, maxAuto: 1 } })
  const publish = (n, revision = 1) => { demand = { scope, scopeKey: 's', revision, historyRevision: 1, bars: bars(n), stablePrefix: true }; c.setDemand(demand) }
  const answerAll = async () => { for (let i = 0; i < 6 && h.pending.length; i++) { const p = h.pending.shift(); p.resolve(output(p)); await tick() } }
  return { ctl, h, c, coord, views, statuses, healths, logs, timers, results, publish, answerAll }
}

test('binding: a trap takes the instance down once; later calls never reach it; restart gives a new generation', async t => {
  const ctl = trappable(t)
  const coord = await createCoordinator(COORD)
  const seen = []
  coord.onDown(e => seen.push(e.name))
  assert.equal(coord.down(), false)
  assert.equal(coord.generation(), 1)
  assert.deepEqual(coord.running(), [])
  // A normal error reply is not a failure of the instance.
  assert.throws(() => coord.book('no_such_command'), e => !isCoordinatorDown(e))
  assert.equal(coord.down(), false)
  ctl.trap = true
  assert.throws(() => coord.idle(), isCoordinatorDown)
  assert.deepEqual(seen, ['RuntimeError'])
  assert.equal(coord.down(), true)
  assert.throws(() => coord.idle(), isCoordinatorDown)
  assert.deepEqual(seen, ['RuntimeError'], 'reported once')
  const [a, b] = await Promise.all([coord.restart(), coord.restart()])
  assert.deepEqual([a, b, coord.generation(), ctl.starts], [2, 2, 2, 2], 'concurrent restarts share one start')
  assert.equal(coord.down(), false)
  assert.equal(coord.idle(), true)
  assert.equal(await coord.restart(), 2, 'restart of a running instance is a no-op')
  assert.match(importMessage({ code: 'coordinator_down' }).text, /restarting/)
})

test('driver: a coordinator trap is contained, values are withdrawn, and one restart replays plugins and demand', async t => {
  const { ctl, h, c, views, statuses, healths, timers, results, publish, answerAll } = await setup(t)
  c.setPlugins([{ id: 'p', bytes: new ArrayBuffer(1), params: {}, loadKey: 'k' }])
  publish(50); await tick(); await answerAll()
  assert.equal(c.runtime('p').state, 'ready')
  assert.ok(results.length > 0)
  const before = h.calls.filter(x => x[0] === 'load').length
  views.length = 0
  // The next coordinator call (the tail of a realtime tick) traps.
  ctl.trap = true
  assert.doesNotThrow(() => publish(51, 2))
  assert.deepEqual(healths, ['recovering'])
  assert.deepEqual(views, [[null, { clear: true }]], 'everything is withdrawn before anything else')
  assert.ok(h.calls.some(x => x[0] === 'disable'), 'Workers of the lost instance are stopped')
  // Down: every driver method answers without throwing.
  assert.equal(c.health().state, 'recovering')
  assert.equal(c.invalidate([59]), null)
  assert.equal(c.dropValues('p'), null)
  assert.deepEqual(c.running(), [])
  assert.equal(c.runtime('p'), undefined)
  assert.equal(c.fault('p'), null)
  assert.equal(c.idle(), true)
  assert.doesNotThrow(() => publish(52, 3))
  assert.doesNotThrow(() => c.setPlugins([{ id: 'p', bytes: new ArrayBuffer(1), params: {}, loadKey: 'k' }]))
  assert.equal(timers.length, 1, 'one restart is scheduled')
  timers.shift()(); await tick(); await answerAll()
  assert.deepEqual(healths, ['recovering', 'ok'])
  assert.equal(h.calls.filter(x => x[0] === 'load').length, before + 1, 'the plugin is loaded again on the new instance')
  assert.equal(c.runtime('p').state, 'ready')
  assert.equal(c.fault('p'), null, 'an unknown runtime failure is never blamed on a plugin')
  assert.ok(!statuses.some(s => s[1] === 'fault'))
})

test('driver: a completion of the lost instance is not reported to the new one', async t => {
  const { ctl, h, c, coord, timers, publish, statuses } = await setup(t)
  c.setPlugins([{ id: 'p', bytes: new ArrayBuffer(1), params: {}, loadKey: 'k' }])
  publish(50); await tick()
  const inflight = h.pending[0]
  assert.equal(inflight.op, 1, 'a History call is in flight')
  ctl.trap = true
  c.invalidate([59])                 // any call: the instance is lost while the Worker is busy
  assert.equal(coord.down(), true)
  timers.shift()(); await tick()
  assert.equal(coord.generation(), 2)
  // The old Worker call settles only now (it was rejected `disabled` by the driver).
  await tick()
  assert.equal(c.fault('p'), null)
  assert.ok(!statuses.some(s => s[1] === 'fault' || s[1] === 'stalled'), JSON.stringify(statuses))
})

test('driver: a repeat inside the window stops the runtime; only recover() starts it again', async t => {
  const { ctl, h, c, healths, timers, publish, answerAll, views } = await setup(t)
  c.setPlugins([{ id: 'p', bytes: new ArrayBuffer(1), params: {}, loadKey: 'k' }])
  publish(50); await tick(); await answerAll()
  ctl.trap = true; publish(51, 2)
  timers.shift()(); await tick(); await answerAll()
  assert.equal(c.health().state, 'ok')
  ctl.trap = true; publish(52, 3)
  assert.deepEqual(healths, ['recovering', 'ok', 'stopped'])
  assert.equal(timers.length, 0, 'no automatic restart after a repeat')
  assert.deepEqual(views.filter(v => v[1].clear).length, 2)
  await tick(20)
  assert.equal(c.health().state, 'stopped')
  assert.equal(c.health().failures, 2)
  assert.doesNotThrow(() => publish(53, 4))
  const loads = h.calls.filter(x => x[0] === 'load').length
  await c.recover(); await tick(); await answerAll()
  assert.equal(c.health().state, 'ok')
  assert.equal(c.health().failures, 0, 'a manual retry starts the automatic limit over')
  assert.equal(h.calls.filter(x => x[0] === 'load').length, loads + 1)
  assert.equal(c.runtime('p').state, 'ready')
})

test('driver: a restart that cannot start leaves the runtime stopped, and the page price-only', async t => {
  const { ctl, c, healths, timers, publish, answerAll, logs } = await setup(t)
  c.setPlugins([{ id: 'p', bytes: new ArrayBuffer(1), params: {}, loadKey: 'k' }])
  publish(50); await tick(); await answerAll()
  ctl.trap = true; ctl.failStart = true; publish(51, 2)
  timers.shift()(); await tick()
  assert.deepEqual(healths, ['recovering', 'stopped'])
  assert.ok(logs.some(l => l[0] === 'indicator runtime restart failed'))
  assert.doesNotThrow(() => { publish(52, 3); c.invalidate([59]) })
  ctl.failStart = false
  await c.recover(); await tick(); await answerAll()
  assert.equal(c.health().state, 'ok')
})

// Only the compiled module may outlive a failed instance. Kept reachable, the
// first instance's memory (up to the 512 MiB cap) would stay for the life of
// the page while its replacement runs beside it.
test('a failed instance and its memory are collectable while the replacement runs', async t => {
  const v8 = await import('node:v8'), vm = await import('node:vm')
  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc')
  const real = WebAssembly.instantiate.bind(WebAssembly)
  const made = []                 // [WeakRef(instance), WeakRef(memory)] per start, oldest first
  let trap = false
  // Patched by hand: a test-runner mock records every result it returned, which
  // would itself keep each instance alive.
  const original = WebAssembly.instantiate
  t.after(() => { WebAssembly.instantiate = original })
  WebAssembly.instantiate = async (source, imports) => {
    const r = await real(source, imports)
    const instance = r.instance ?? r, x = instance.exports
    made.push([new WeakRef(instance), new WeakRef(x.memory)])
    const exports = { memory: x.memory, coord_alloc: x.coord_alloc, coord_free: x.coord_free, coord_result_len: x.coord_result_len, coord_result_ptr: x.coord_result_ptr,
      coord_call: (p, n) => { if (trap) { trap = false; throw new WebAssembly.RuntimeError('unreachable') } return x.coord_call(p, n) } }
    return r.instance ? { module: r.module, instance: { exports } } : { exports }
  }
  const collect = async () => { for (let i = 0; i < 6; i++) { await tick(); gc() } }
  const alive = () => made.map(([i, m]) => !!(i.deref() || m.deref()))
  const coord = await createCoordinator(COORD)
  coord.plugins([{ id: 'p', load_key: 'k' }])
  await collect()
  assert.deepEqual(alive(), [true], 'control: the running instance is held')
  // First failure and restart: generation 1 goes, generation 2 runs.
  trap = true
  assert.throws(() => coord.idle(), isCoordinatorDown)
  await coord.restart()
  assert.equal(coord.idle(), true)
  await collect()
  assert.deepEqual(alive(), [false, true], 'the first instance is released while its replacement runs')
  // And again: nothing accumulates per restart either.
  trap = true
  assert.throws(() => coord.idle(), isCoordinatorDown)
  await coord.restart()
  await collect()
  assert.deepEqual(alive(), [false, false, true])
  assert.equal(coord.generation(), 3)
})
