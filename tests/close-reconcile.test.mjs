// Close + reconcile regression through the REAL chain: app.js (shared vm
// harness: applyRealtimeBase -> catchUpHistory -> mergeHistoryBars ->
// setMergedBars) -> createLocalCompute (host-bridge.js) -> the compiled Rust
// coordinator wasm (CVD_COORDINATOR_WASM). Inputs are the repository fixture
// tests/fixtures/plugin-web.json (Flow descriptor, /history page, live append).
// The plugin host is scripted JS implementing the Flow descriptor's documented
// semantics (delta = delta_usdt | ad per scope mode) over the ACTUAL SDK
// request bodies Rust builds; every body is recorded, so the Rust mirror is
// observed exactly as the plugin sees it (no copied delta model).
//
// Scenario: forming bar T (ad 200) closes as the live append of T+1 opens the
// next forming bar; catch-up /history then confirms T with ONLY ad 200 -> 300
// (penultimate historical bar). Contract under test:
//   - no full setBars, no historyRevision++, no chart reset (setData/clear);
//   - Agg off: ad is not a source-mode input -> no recompute, values unchanged;
//   - Agg on: downstream (Rust mirror, plugin output, rendered Flow delta) = 300;
//   - toggling back and forth keeps both modes exact.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { createLocalCompute, createCoordinator } from '../static/wasm-host/host-bridge.js'
import { compactHistory } from './runtime-replay-lib.mjs'

const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL('../static/wasm-host/cvd_browser_coordinator.wasm', import.meta.url))
const FX = JSON.parse(fs.readFileSync(new URL('./fixtures/plugin-web.json', import.meta.url)))
const { harness } = createRequire(import.meta.url)('./app-harness.cjs')
const FLOW = FX.descriptors.find(d => d.id === 'flow')
const F = ['po', 'ph', 'pl', 'price_close', 'apo', 'aph', 'apl', 'apc', 'cvd_usdt', 'ac', 'delta_usdt', 'ad', 'bvb', 'abvb', 'svb', 'asvb', 'buy_volume_usdt', 'agb', 'sell_volume_usdt', 'ags']
const KEYS = ['time', ...F, 'trades']
const norm = b => Object.fromEntries(KEYS.map(k => [k, b[k]]))
const tick = (n = 30) => new Promise(r => { let i = 0; const f = () => ++i >= n ? r() : setTimeout(f, 0); f() })
const clone = v => JSON.parse(JSON.stringify(v))

const HIST = clone(FX.history.bars)
const T = HIST.at(-1).time                                   // forming bar that will close
const forming = { ...HIST.at(-1), ad: 200 }                  // live forming frame: ad 200
const next = clone(FX.live.append_bar.bar)                   // new forming bar (T+1)
const closed = { ...forming, ad: 300 }                       // confirmed history: ONLY ad 200 -> 300
const { series: SERIES, epoch: EPOCH } = FX.live.append_bar

// Flow per the fixture descriptor: per-bar, mode selects source/aggregate inputs.
function flowOut(bars, mode) {
  const agg = mode === 'aggregate'
  const buy = b => agg ? b.agb : b.buy_volume_usdt, sell = b => agg ? b.ags : b.sell_volume_usdt
  return { times: bars.map(b => b.time), series: {
    delta: { type: 'histogram', values: bars.map(b => agg ? b.ad : b.delta_usdt) },
    buy_sell: { type: 'dual_range', upper: bars.map(buy), lower: bars.map(b => -sell(b)) },
    total: { type: 'line', values: bars.map(b => buy(b) + sell(b)) } } }
}

// SDK Instance rules (crates/indicator-sdk/src/author.rs): History outputs
// bars[output_from..]; LiveInit keeps the window truncated to
// context + 1 + LIVE_REPLACE_SLACK and outputs the last bar; LiveUpdate checks
// revision/seq, applies append/replace to that window, re-caps it, and outputs
// the full window suffix from the earliest touched bar onward.
const CR_SDK_SLACK = 64
const crSdkCap = tf => ((FLOW.context?.per_tf ?? {})[tf] ?? FLOW.context?.bars ?? 0) + 1 + CR_SDK_SLACK
function crSdkRows(sessions, key, op, b) {
  if (op === 1) return b.bars.slice(b.output_from)
  if (op === 2) {
    const cap = crSdkCap(b.scope?.tf), window = b.bars.slice(Math.max(0, b.bars.length - cap))
    sessions.set(key, { revision: b.revision, seq: 0, window, cap })
    return window.slice(-1)
  }
  const st = sessions.get(key)
  if (!st) throw new Error('live session not initialised')
  if (b.revision !== st.revision) throw new Error('revision mismatch')
  if (b.seq !== st.seq + 1) throw new Error(`expected seq ${st.seq + 1}, got ${b.seq}`)
  const window = st.window.slice(), touched = []
  for (const o of b.ops) {
    if (o.op === 'append') {
      if (window.length && window.at(-1).time >= o.bar.time) throw new Error('append must be after last bar')
      window.push(o.bar)
    } else if (o.op === 'replace') {
      const i = window.findLastIndex(w => w.time === o.bar.time)
      if (i < 0) throw new Error('replace target not in live window')
      window[i] = o.bar
    } else throw new Error(`unknown live op ${o.op}`)
    touched.push(o.bar.time)
  }
  if (window.length > st.cap) window.splice(0, window.length - st.cap)
  const first = touched.length ? Math.min(...touched) : null
  const from = first === null ? window.length : window.findIndex(w => w.time === first)
  if (from < 0) throw new Error('delta exceeds live window')
  st.window = window; st.seq = b.seq
  return window.slice(from)
}

async function setup({ agg = false, hold = false } = {}) {
  const h = harness({ aggToggle: agg }, { descriptors: [FLOW], projection: false })
  const g = h.run('globalThis')
  const calls = [], held = [], crSdkLive = new Map()
  const host = {
    load: async () => ({ descriptor: FLOW }),
    compute: (inst, sk, rev, op, body) => {
      const b = JSON.parse(body), mode = JSON.parse(sk).mode
      calls.push({ op, rev, mode, body: b })
      let out
      try { out = JSON.stringify(flowOut(crSdkRows(crSdkLive, `${inst}|${sk}`, op, b), mode)) } catch (e) { return Promise.reject(e) }
      if (!hold) return Promise.resolve(out)
      return new Promise(r => held.push(() => r(out)))
    },
    supersede: () => 0, disable: () => {},
  }
  const coord = await createCoordinator(COORD)
  const c = createLocalCompute({ host, coord,
    onResult: (...a) => g.onLocalResult(...a), onView: (...a) => g.onLocalView(...a),
    onStatus: (...a) => g.onLocalStatus(...a), onInvalid: (...a) => g.onLocalInvalid(...a) })
  g.__lc = c
  h.run(`
    globalThis.__fetchQ = []
    fetch = url => new Promise((resolve, reject) => __fetchQ.push({ url: String(url), resolve, reject }))
    globalThis.__setBars = 0
    { const real = setBars; setBars = (...a) => { __setBars += 1; return real(...a) } }
    globalThis.__priceSetData = 0
    { const real = priceSeries.setData.bind(priceSeries); priceSeries.setData = (...a) => { __priceSetData += 1; return real(...a) } }
    localCompute = __lc; modeConnectionsReady = true; syncLocalCompute()`)
  h.run(`applyHistoryPage(${JSON.stringify(clone(FX.history))})`); h.flushFrames()
  const settle = async () => { for (let i = 0; i < 6; i++) { while (held.length) held.shift()(); await tick(); h.flushFrames() } }
  await settle()
  // Close: the forming bar's last live frame, then the next bar's append.
  h.run(`applyRealtimeBase(${JSON.stringify({ bar: forming, rev: 1, series: SERIES, epoch: EPOCH })})`)
  h.run(`applyRealtimeBase(${JSON.stringify({ bar: next, rev: 1, series: SERIES, epoch: EPOCH })})`)
  h.flushFrames(); await settle()
  assert.equal(h.run('page.bars.length'), HIST.length + 1)
  assert.equal(h.run('page.bars.at(-2).ad'), 200)
  return { h, g, c, calls, held, settle }
}

// Real catch-up path (/history after the confirmed cursor), answered with the
// closed bar and the forming bar exactly as the producer serves them.
async function catchUp(s, forming = next, rev = 1, row = closed) {
  const done = s.h.run('catchUpHistory(wsGeneration, new Map())')
  await tick(5)
  const req = s.h.run('__fetchQ.at(-1)')
  assert.match(req.url, /\/history/)
  const body = clone(compactHistory({ ...FX.history, bars: [row, forming], has_more_before: true, has_more_after: false, oldest_time: T, newest_time: forming.time,
    validity: [{ time: T, rev: 1, valid: true }, { time: forming.time, rev, valid: true }] }))   // producer row authority (>= cached live rev)
  req.resolve({ ok: true, status: 200, json: async () => body })
  assert.equal(await done, true)
}

function snapshot(s) {
  return { setBars: s.h.run('__setBars'), historyRevision: s.h.run('historyRevision'), writes: s.h.writes.length, calls: s.calls.length,
    last: s.h.run('page.bars.at(-1)'), prefix: s.h.run('page.bars.slice(0, -2)') }
}
function assertNoReset(s, before, label) {
  const writes = s.h.writes.slice(before.writes)
  assert.equal(s.h.run('__setBars'), before.setBars, `${label}: no full setBars`)
  assert.equal(s.h.run('historyRevision'), before.historyRevision, `${label}: no historyRevision++`)
  assert.ok(!writes.includes('setData') && !writes.includes('clearCrosshair') && !writes.includes('removeSeries'), `${label}: no chart reset ${JSON.stringify(writes)}`)
  assert.equal(s.h.run('page.bars.at(-1)'), before.last, `${label}: forming bar untouched (identity)`)
  const prefix = s.h.run('page.bars.slice(0, -2)')
  assert.ok(prefix.every((b, i) => b === before.prefix[i]), `${label}: older prefix untouched (identity)`)
}
function assertCache(s) {
  assert.deepEqual(norm(s.h.run('page.bars.at(-2)')), norm(closed), 'cache: penultimate = confirmed bar (only ad changed)')
  assert.deepEqual(norm(s.h.run('page.bars.at(-1)')), norm(next))
}
const value = (s, mode, t = T) => s.h.run(`localValues.get('flow/delta|${mode}')?.get(${t})`)
const rendered = (s, t = T) => s.h.run(`renderers.get('flow/delta').seriesHandle().data.find(p => p.time === ${t})?.value`)
const rowsOf = c => c.op === 3 ? c.body.ops.map(o => o.bar) : c.body.bars
// Exact mirror: the newest body Rust sent the plugin in `mode` equals the cache rows it covers.
function assertMirror(s, mode, label) {
  const last = [...s.calls].reverse().find(c => c.mode === mode)
  assert.ok(last, `${label}: a ${mode} compute`)
  const cache = s.h.run('page.bars').map(norm), byTime = new Map(cache.map(b => [b.time, b]))
  for (const r of rowsOf(last)) assert.deepEqual(r, byTime.get(r.time), `${label}: Rust mirror row ${r.time} (op ${last.op})`)
  if (last.op === 1) assert.deepEqual(last.body.bars, cache.slice(cache.length - last.body.bars.length), `${label}: History body = cache suffix`)
  if (mode === 'aggregate') assert.ok(s.calls.some(c => c.mode === mode && rowsOf(c).some(b => b.time === T && b.ad === 300)), `${label}: Rust delivered ad 300 to the plugin`)
}
async function toggle(s, on) { s.h.run(`elements.aggToggle.checked = ${on}; aggToggle.onchange()`); s.h.flushFrames(); await s.settle() }

test('Agg off: close + history ad-only correction of the penultimate bar patches in place, no recompute; toggles stay exact', async () => {
  const s = await setup({ agg: false })
  const src = HIST.at(-1).delta_usdt
  assert.equal(value(s, 'source'), src)
  const before = snapshot(s)
  await catchUp(s); s.h.flushFrames(); await s.settle()
  assertCache(s)
  assertNoReset(s, before, 'agg off reconcile')
  assert.deepEqual(s.calls.slice(before.calls).map(c => c.op), [], 'agg off: ad is not a source input, no plugin recompute')
  assert.equal(value(s, 'source'), src, 'source-mode output unchanged'); assert.equal(rendered(s), src)
  await toggle(s, true)                                        // Agg on: downstream sees the corrected aggregate delta
  assertMirror(s, 'aggregate', 'agg on')
  assert.equal(value(s, 'aggregate'), 300, 'aggregate plugin output = 300'); assert.equal(rendered(s), 300, 'rendered Flow delta = 300')
  await toggle(s, false)                                       // toggle back
  assertMirror(s, 'source', 'agg off again')
  assert.equal(value(s, 'source'), src); assert.equal(rendered(s), src)
  await toggle(s, true)
  assert.equal(value(s, 'aggregate'), 300, 'aggregate output = 300'); assert.equal(rendered(s), 300, 'rendered Flow delta = 300')
})

test('Agg on: the same reconcile updates only the corrected bar downstream (300), no reset; toggle off/on exact', async () => {
  const s = await setup({ agg: true })
  assert.equal(value(s, 'aggregate'), 200)
  const before = snapshot(s)
  await catchUp(s); s.h.flushFrames(); await s.settle()
  assertCache(s)
  assertNoReset(s, before, 'agg on reconcile')
  assert.ok(!s.calls.slice(before.calls).some(c => c.op === 1), 'no full History recompute for one corrected bar')
  assertMirror(s, 'aggregate', 'agg on reconcile')
  assert.equal(value(s, 'aggregate'), 300, 'aggregate output = 300'); assert.equal(rendered(s), 300, 'rendered Flow delta = 300')
  assert.equal(value(s, 'aggregate', next.time), next.ad, 'forming bar output intact')
  await toggle(s, false)
  assert.equal(value(s, 'source'), HIST.at(-1).delta_usdt); assert.equal(rendered(s), HIST.at(-1).delta_usdt)
  await toggle(s, true)
  assertMirror(s, 'aggregate', 'agg on again')
  assert.equal(value(s, 'aggregate'), 300, 'aggregate output = 300'); assert.equal(rendered(s), 300, 'rendered Flow delta = 300')
})

// Adjacent double (one ULP away from zero): the smallest possible correction.
function oneUlp(x) {
  const f = new Float64Array([x]), bits = new BigInt64Array(f.buffer)
  bits[0] += 1n
  return f[0]
}

// Producer determinism contract, browser side: an identical canonical aggregate
// row costs nothing downstream, while any real f64 change (no epsilon) does.
test('Agg on: identical closed-bar reconciles do no compute/render work; a 1 ULP ac-only correction recomputes exactly once', async () => {
  const s = await setup({ agg: true })
  const points = () => s.h.series.map(x => [...x.data])
  const columns = () => s.h.run('[...localValues].map(([k, col]) => [k, col, [...col]])')
  const state = () => ({ ...snapshot(s), bars: s.h.run('page.bars'), rows: [...s.h.run('page.bars')], dataRevision: s.h.run('dataRevision'),
    coord: s.c.stats().calls, fetches: s.h.run('__fetchQ.length'), points: points(), columns: columns() })
  const before = state()
  assert.ok(before.points.some(d => d.length) && before.columns.length, 'precondition: rendered points and computed values exist')

  for (let round = 1; round <= 3; round++) {
    const label = `identical reconcile ${round}`
    await catchUp(s, next, 1, forming)                         // fresh JSON objects, same canonical values
    assert.equal(s.h.frames.size, 0, `${label}: no frame queued`)
    await s.settle()
    const now = state()
    assert.equal(now.fetches, before.fetches + round, `${label}: went through /history`)
    assert.equal(now.bars, before.bars, `${label}: same canonical array`)
    assert.ok(now.rows.length === before.rows.length && now.rows.every((b, i) => b === before.rows[i]), `${label}: same row objects`)
    assert.equal(now.dataRevision, before.dataRevision, `${label}: no data revision`)
    assert.equal(now.historyRevision, before.historyRevision, `${label}: no history revision`)
    assert.equal(now.coord, before.coord, `${label}: Rust coordinator not entered`)
    assert.equal(now.calls, before.calls, `${label}: no Worker compute`)
    assert.equal(now.setBars, before.setBars, `${label}: no setBars`)
    assert.deepEqual(s.h.writes.slice(before.writes), [], `${label}: no chart write`)
    assert.ok(now.points.length === before.points.length && now.points.every((d, i) =>
      d.length === before.points[i].length && d.every((p, j) => p === before.points[i][j])), `${label}: same rendered point objects`)
    assert.ok(now.columns.length === before.columns.length && now.columns.every(([k, col, entries], i) => {
      const [k0, col0, entries0] = before.columns[i]
      return k === k0 && col === col0 && entries.length === entries0.length && entries.every(([t, v], j) => t === entries0[j][0] && Object.is(v, entries0[j][1]))
    }), `${label}: same computed values`)
  }

  // Positive control on the same session and entry point.
  const ac = oneUlp(forming.ac), corrected = { ...forming, ac }
  assert.notEqual(ac, forming.ac)
  assert.equal(oneUlp(-1), -1 - Number.EPSILON, 'oneUlp is the adjacent double')
  await catchUp(s, next, 1, corrected); s.h.flushFrames(); await s.settle()
  assertNoReset(s, before, '1 ULP reconcile')
  assert.equal(s.h.run('dataRevision'), before.dataRevision + 1, '1 ULP: exactly one data revision')
  assert.deepEqual(norm(s.h.run('page.bars.at(-2)')), norm(corrected), 'cache: only ac changed, exact')
  const work = s.calls.slice(before.calls)
  assert.deepEqual(work.map(c => [c.op, c.mode]), [[3, 'aggregate']], '1 ULP: exactly one incremental aggregate compute')
  assert.deepEqual(work[0].body.ops, [{ op: 'replace', bar: norm(corrected) }], '1 ULP: Rust delivers only the exact corrected row')
  assert.equal(value(s, 'aggregate'), 200, 'Flow does not read ac: value recomputed, not withdrawn'); assert.equal(rendered(s), 200)
})

// Matched in-flight + hidden run; `row` is what /history serves for the closed bar.
// `atHidden` runs while still hidden. Returns per-phase deltas so the corrected
// run is compared with an uncorrected control: resumeUpdates() queues a chart
// render (setBars) on every return, correction or not.
async function hiddenInFlight(row, atHidden = () => {}) {
  const s = await setup({ agg: true, hold: true })
  const forming2 = { ...next, trades: next.trades + 1 }
  s.h.run(`applyRealtimeBase(${JSON.stringify({ bar: forming2, rev: 2, series: SERIES, epoch: EPOCH })})`)
  await tick(); assert.ok(s.held.length, 'a plugin compute is in flight')
  s.h.run('document.hidden = true'); s.h.emit('document', 'visibilitychange')
  const before = snapshot(s)
  await catchUp(s, forming2, 2, row)
  const mark = () => ({ ...snapshot(s), price: s.h.run('__priceSetData') })
  const start = mark()
  const phase = from => ({ setBars: s.h.run('__setBars') - from.setBars, historyRevision: s.h.run('historyRevision') - from.historyRevision,
    priceSetData: s.h.run('__priceSetData') - from.price, writes: s.h.writes.slice(from.writes) })
  const hidden = phase(start)
  atHidden(s, before)
  const mid = mark()
  s.h.run('document.hidden = false'); s.h.emit('document', 'visibilitychange'); s.h.flushFrames()
  await s.settle()
  return { s, before, hidden, visible: phase(mid) }
}
const count = (writes, w) => writes.filter(x => x === w).length

test('in-flight + hidden catch-up: reconcile while a compute is pending and the page is hidden converges to 300 without reset', async () => {
  const control = await hiddenInFlight(forming)                // same path, no ad correction (closed bar served as ad 200)
  assert.equal(control.hidden.setBars, 0, 'control hidden: no setBars'); assert.equal(control.hidden.historyRevision, 0)
  assert.equal(control.visible.historyRevision, 0, 'control visible: no historyRevision++')
  const { s, before, hidden, visible } = await hiddenInFlight(closed, (s, before) => assertNoReset(s, before, 'hidden reconcile'))
  assert.equal(hidden.setBars, 0, 'hidden reconcile: no full setBars')
  if (control.visible.setBars === 0) assert.equal(visible.setBars, 0, 'visible again: no full setBars')
  else assert.equal(visible.setBars, control.visible.setBars, 'visible again: no setBars beyond the uncorrected control repaint')
  assert.equal(s.h.run('__setBars') - before.setBars, control.hidden.setBars + control.visible.setBars, 'total setBars = control')
  assert.equal(s.h.run('historyRevision'), before.historyRevision, 'visible again: no historyRevision++')
  assert.equal(hidden.priceSetData, 0, 'hidden reconcile: no price setData')
  assert.ok(visible.priceSetData <= control.visible.priceSetData, `visible again: no price setData beyond control (${visible.priceSetData} > ${control.visible.priceSetData})`)
  for (const w of ['clearCrosshair', 'removeSeries'])
    assert.ok(count(visible.writes, w) <= count(control.visible.writes, w), `visible again: no extra ${w} vs control (${count(visible.writes, w)} > ${count(control.visible.writes, w)})`)
  assert.deepEqual(norm(s.h.run('page.bars.at(-2)')), norm(closed))
  assert.equal(control.s.h.run('page.bars.at(-2).ad'), 200, 'control: no correction applied')
  assertMirror(s, 'aggregate', 'after hidden catch-up')
  assert.equal(value(s, 'aggregate'), 300, 'aggregate output = 300'); assert.equal(rendered(s), 300, 'rendered Flow delta = 300')
  await toggle(s, false); await toggle(s, true)
  assert.equal(value(s, 'aggregate'), 300, 'aggregate output = 300'); assert.equal(rendered(s), 300, 'rendered Flow delta = 300')
})
