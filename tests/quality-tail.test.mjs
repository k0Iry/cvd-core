// Quality-only / mode-irrelevant correction of the NEWEST (same-time) bar,
// through the REAL chain (app.js vm harness -> host-bridge.js -> compiled Rust
// coordinator wasm, CVD_COORDINATOR_WASM), close-reconcile style. Contract:
// such a frame (live WS or /history latest row) updates canonical cache,
// rendered window, hover and quality readouts but never notes a data change,
// never invalidates, never reaches the worker/plugin, never resets the price
// series or history basis; validity epochs/poison are preserved. Relevant
// numeric changes (source fields, aggregate fields with Agg on) still do.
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
const tick = (n = 30) => new Promise(r => { let i = 0; const f = () => ++i >= n ? r() : setTimeout(f, 0); f() })
const clone = v => JSON.parse(JSON.stringify(v))
const HIST = clone(FX.history.bars)
const { series: SERIES, epoch: EPOCH } = FX.live.append_bar
const next = clone(FX.live.append_bar.bar)                   // newest forming bar after setup
const T = next.time

function flowOut(bars, mode) {
  const agg = mode === 'aggregate'
  const buy = b => agg ? b.agb : b.buy_volume_usdt, sell = b => agg ? b.ags : b.sell_volume_usdt
  return { times: bars.map(b => b.time), series: {
    delta: { type: 'histogram', values: bars.map(b => agg ? b.ad : b.delta_usdt) },
    buy_sell: { type: 'dual_range', upper: bars.map(buy), lower: bars.map(b => -sell(b)) },
    total: { type: 'line', values: bars.map(b => buy(b) + sell(b)) } } }
}
// SDK Instance rules (see close-reconcile.test.mjs).
const SLACK = 64
const cap = tf => ((FLOW.context?.per_tf ?? {})[tf] ?? FLOW.context?.bars ?? 0) + 1 + SLACK
function sdkRows(sessions, key, op, b) {
  if (op === 1) return b.bars.slice(b.output_from)
  if (op === 2) {
    const c = cap(b.scope?.tf), window = b.bars.slice(Math.max(0, b.bars.length - c))
    sessions.set(key, { revision: b.revision, seq: 0, window, cap: c })
    return window.slice(-1)
  }
  const st = sessions.get(key)
  if (!st) throw new Error('live session not initialised')
  if (b.revision !== st.revision) throw new Error('revision mismatch')
  if (b.seq !== st.seq + 1) throw new Error(`expected seq ${st.seq + 1}, got ${b.seq}`)
  const window = st.window.slice(), touched = []
  for (const o of b.ops) {
    if (o.op === 'append') window.push(o.bar)
    else { const i = window.findLastIndex(w => w.time === o.bar.time); if (i < 0) throw new Error('replace target'); window[i] = o.bar }
    touched.push(o.bar.time)
  }
  if (window.length > st.cap) window.splice(0, window.length - st.cap)
  const from = touched.length ? window.findIndex(w => w.time === Math.min(...touched)) : window.length
  st.window = window; st.seq = b.seq
  return window.slice(from)
}

async function setup({ agg = false } = {}) {
  const h = harness({ aggToggle: agg }, { descriptors: [FLOW], projection: false })
  const g = h.run('globalThis')
  const calls = [], live = new Map()
  const host = {
    load: async () => ({ descriptor: FLOW }),
    compute: (inst, sk, rev, op, body) => {
      const b = JSON.parse(body), mode = JSON.parse(sk).mode
      calls.push({ op, mode, body: b })
      try { return Promise.resolve(JSON.stringify(flowOut(sdkRows(live, `${inst}|${sk}`, op, b), mode))) } catch (e) { return Promise.reject(e) }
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
    globalThis.__n = { setBars: 0, priceSetData: 0, note: 0, invalidateAt: 0, invalidate: 0, demand: 0 }
    { const real = setBars; setBars = (...a) => { __n.setBars += 1; return real(...a) } }
    { const real = noteDataChanged; noteDataChanged = (...a) => { __n.note += 1; return real(...a) } }
    { const real = invalidateLocalAt; invalidateLocalAt = t => { if (t.length) __n.invalidateAt += 1; return real(t) } }
    { const real = priceSeries.setData.bind(priceSeries); priceSeries.setData = (...a) => { __n.priceSetData += 1; return real(...a) } }
    { const inv = __lc.invalidate.bind(__lc); __lc.invalidate = t => { __n.invalidate += 1; return inv(t) }
      const sd = __lc.setDemand.bind(__lc); __lc.setDemand = d => { __n.demand += 1; return sd(d) } }
    localCompute = __lc; modeConnectionsReady = true; syncLocalCompute()`)
  h.run(`applyHistoryPage(${JSON.stringify(clone(FX.history))})`); h.flushFrames()
  const settle = async () => { for (let i = 0; i < 6; i++) { await tick(); h.flushFrames() } }
  await settle()
  h.run(`applyRealtimeBase(${JSON.stringify({ bar: next, rev: 1, series: SERIES, epoch: EPOCH })})`)
  h.flushFrames(); await settle()
  assert.equal(h.run('page.bars.at(-1).time'), T)
  // Producer evidence for the selected source, in decoded field order: a missing source has no bar.
  const quality = (contribution = 'missing') => {
    const now = Date.now(), present = contribution === 'same_bucket'
    return { observed_at_ms: now, status_observed_at_ms: now, bar_state: 'forming', coverage: 'unverified', expected_sources: 1, present_sources: present ? 1 : 0,
      sources: [{ exchange: h.run('exchangeSel.value'), market: h.run('marketSel.value'), bar_time: present ? T : null, contribution, recovery: 'live', last_trade_ms: present ? now : null }] }
  }
  return { h, c, calls, settle, quality }
}

const state = s => ({ ...s.h.run('({ ...__n })'), calls: s.calls.length, dataRevision: s.h.run('dataRevision'), historyRevision: s.h.run('historyRevision'),
  invalid: s.h.run('JSON.stringify([...invalidPoison])'), valid: s.h.run('JSON.stringify([...validAuth].map(([t, v]) => [t, v.epoch]))'),
  prefix: s.h.run('page.bars.slice(0, -1)'), resets: s.h.writes.filter(w => ['setData', 'clearCrosshair', 'removeSeries'].includes(w)).length })
function assertQuiet(s, before, label, skip = []) {
  const now = state(s)
  for (const k of ['setBars', 'priceSetData', 'note', 'invalidateAt', 'invalidate', 'demand', 'calls', 'dataRevision', 'historyRevision', 'invalid', 'valid', 'resets'].filter(k => !skip.includes(k)))
    assert.deepEqual(now[k], before[k], `${label}: ${k} unchanged`)
  assert.ok(now.prefix.every((b, i) => b === before.prefix[i]), `${label}: older prefix identity`)
}
const value = (s, mode, t = T) => s.h.run(`localValues.get('flow/delta|${mode}')?.get(${t})`)
const rendered = (s, t = T) => s.h.run(`renderers.get('flow/delta').seriesHandle().data.find(p => p.time === ${t})?.value`)
const ws = (s, bar, rev) => { s.h.run(`applyRealtimeBase(${JSON.stringify({ bar, rev, series: SERIES, epoch: EPOCH })})`); s.h.flushFrames() }
const badge = s => s.h.run('qualityStateEl.textContent')
function assertCanonical(s, bar, label) {
  assert.equal(s.h.run('JSON.stringify(page.bars.at(-1))'), JSON.stringify(bar), `${label}: canonical newest`)
  assert.equal(s.h.run('JSON.stringify(renderedWindow.bars.at(-1))'), JSON.stringify(bar), `${label}: rendered newest`)
  assert.equal(s.h.run('hoveredBar()'), s.h.run('page.bars.at(-1)'), `${label}: hover reads the new bar`)
}
async function toggle(s, on) { s.h.run(`elements.aggToggle.checked = ${on}; aggToggle.onchange()`); s.h.flushFrames(); await s.settle() }

for (const agg of [false, true]) test(`Agg ${agg ? 'on' : 'off'}: quality-only latest WS frame (set, changed, null, removed) is display-only`, async () => {
  const s = await setup({ agg })
  const mode = agg ? 'aggregate' : 'source', v0 = value(s, mode)
  assert.equal(v0, agg ? next.ad : next.delta_usdt)
  const before = state(s)
  const unknown = badge(s)
  const steps = [{ ...next, quality: s.quality('missing') }, { ...next, quality: s.quality('same_bucket') }, { ...next, quality: null }, (({ quality, ...b }) => b)(next)]
  let rev = 1
  for (const [i, bar] of steps.entries()) {
    ws(s, bar, ++rev); await s.settle()
    assertCanonical(s, bar, `step ${i}`)
    assertQuiet(s, before, `step ${i}`)
    assert.equal(value(s, mode), v0); assert.equal(rendered(s), v0)
    if (i === 0) assert.notEqual(badge(s), unknown, 'quality badge reflects the new evidence')
    if (i >= 2) assert.equal(badge(s), 'Quality unknown', 'null/removed quality clears the badge')
  }
  // True numerical control: a relevant field change still recomputes.
  const key = agg ? 'ad' : 'delta_usdt'
  ws(s, { ...next, [key]: 777 }, ++rev); await s.settle()
  const after = state(s)
  assert.ok(after.invalidate > before.invalidate, 'control: invalidated'); assert.ok(after.calls > before.calls, 'control: recomputed')
  assert.equal(after.historyRevision, before.historyRevision, 'control: tail, not history')
  assert.equal(value(s, mode), 777); assert.equal(rendered(s), 777)
})

test('Agg off: aggregate-only latest change is canonical-only; toggling Agg on computes it exactly', async () => {
  const s = await setup({ agg: false })
  const before = state(s)
  const bar = { ...next, ad: 300, agb: next.agb + 1, quality: s.quality() }
  ws(s, bar, 2); await s.settle()
  assertCanonical(s, bar, 'agg-only')
  assertQuiet(s, before, 'agg-only')
  assert.equal(value(s, 'source'), next.delta_usdt)
  await toggle(s, true)
  assert.equal(value(s, 'aggregate'), 300); assert.equal(rendered(s), 300)
  await toggle(s, false)
  assert.equal(value(s, 'source'), next.delta_usdt); assert.equal(rendered(s), next.delta_usdt)
})

test('hidden: quality-only latest frame while hidden stays display-only after resume', async () => {
  const s = await setup({ agg: true })
  s.h.run('document.hidden = true'); s.h.emit('document', 'visibilitychange'); await s.settle()
  const before = state(s)
  const bar = { ...next, quality: s.quality() }
  ws(s, bar, 2); await s.settle()
  assertQuiet(s, before, 'hidden')
  assert.equal(s.h.run('JSON.stringify(page.bars.at(-1))'), JSON.stringify(bar))
  s.h.run('document.hidden = false'); s.h.emit('document', 'visibilitychange'); s.h.flushFrames(); await s.settle()
  const after = state(s)
  for (const k of ['invalidate', 'historyRevision', 'invalid', 'valid']) assert.deepEqual(after[k], before[k], `resume: ${k}`)
  assert.ok(!s.calls.slice(before.calls).some(c => c.op === 1), 'resume: no History recompute')
  assertCanonical(s, bar, 'resume')
  assert.equal(value(s, 'aggregate'), next.ad); assert.equal(rendered(s), next.ad)
})

test('/history latest row differing only in quality is display-only; numeric control still recomputes', async () => {
  const s = await setup({ agg: false })
  const catchUp = async row => {
    const done = s.h.run('catchUpHistory(wsGeneration, new Map())'); await tick(5)
    const req = s.h.run('__fetchQ.at(-1)'); assert.match(req.url, /\/history/)
    const prev = s.h.run('page.bars.at(-2)')
    req.resolve({ ok: true, status: 200, json: async () => clone(compactHistory({ ...FX.history, bars: [prev, row], has_more_before: true, has_more_after: false,
      oldest_time: prev.time, newest_time: T, validity: [{ time: prev.time, rev: 1, valid: true }, { time: T, rev: 5, valid: true }] })) })
    assert.equal(await done, true); s.h.flushFrames(); await s.settle()
  }
  const before = state(s)
  const bar = { ...next, quality: s.quality() }
  await catchUp(bar)
  assert.equal(s.h.run('JSON.stringify(page.bars.at(-1).quality)'), JSON.stringify(bar.quality), 'history quality applied')
  assertQuiet(s, before, 'history quality', ['valid'])   // the page's validity marks legitimately add row authority
  const epochs = new Map(JSON.parse(state(s).valid))
  for (const [t, e] of JSON.parse(before.valid)) assert.equal(epochs.get(t), e, `history quality: epoch of ${t} preserved`)
  assert.equal(value(s, 'source'), next.delta_usdt)
  await catchUp({ ...bar, delta_usdt: 555 })
  assert.ok(state(s).invalidate > before.invalidate, 'history control invalidates')
  assert.equal(value(s, 'source'), 555); assert.equal(rendered(s), 555)
})
