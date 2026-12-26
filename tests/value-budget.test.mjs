// Value budget through the Worker driver (static/wasm-host/host-bridge.js) with
// the REAL Rust coordinator: the cache size of a demand can pause or resume an
// indicator, and that must reach the app as ordinary events of that demand.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createLocalCompute, createCoordinator } from '../static/wasm-host/host-bridge.js'

const INPUT_FIELDS = ['po', 'ph', 'pl', 'price_close', 'apo', 'aph', 'apl', 'apc', 'cvd_usdt', 'ac', 'delta_usdt', 'ad', 'bvb', 'abvb', 'svb', 'asvb', 'buy_volume_usdt', 'agb', 'sell_volume_usdt', 'ags']
const COORD = fs.readFileSync(process.env.CVD_COORDINATOR_WASM || new URL('../static/wasm-host/cvd_browser_coordinator.wasm', import.meta.url))
const wire = t => Object.fromEntries([['time', t], ...INPUT_FIELDS.map((f, i) => [f, i + t / 60]), ['trades', 3]])
const scope = { exchange: 'binance', market: 'usdm', symbol: 'BTCUSDT', tf: '1m', mode: 'source' }
const bars = n => Array.from({ length: n }, (_, i) => wire((i + 1) * 60 - 1))
const tick = (n = 8) => new Promise(r => { let i = 0; const f = () => ++i >= n ? r() : setTimeout(f, 0); f() })
// 62 outputs of 32 layers and 8 bands: 2000 numbers per bar, 1,500,000 at 750 bars (the limit).
const HEAVY = { id: 'heavy', version: '1', name: 'Heavy', description: '', abi: 1, context: { bars: 0 }, params: [], inputs: ['price'], live: false,
  outputs: [...Array.from({ length: 62 }, (_, i) => ({ key: `s${i}`, label: '', pane: 'price', pane_group: null, colors: [], type: 'segmented_lines', layers: 32, tail_marker: false })),
    ...Array.from({ length: 8 }, (_, i) => ({ key: `b${i}`, label: '', pane: 'price', pane_group: null, colors: [], type: 'band', fill_opacity: 0 }))] }
const LIGHT = { ...HEAVY, id: 'light', name: 'Light', outputs: [{ key: 'v', label: '', pane: 'separate', pane_group: null, colors: [], type: 'line' }] }

async function setup() {
  const calls = [], pending = [], statuses = [], views = [], logs = []
  const host = {
    load: (inst, bytes) => { calls.push(['load', inst]); return Promise.resolve({ descriptor: new Uint8Array(bytes)[0] === 1 ? HEAVY : LIGHT }) },
    compute: (inst, scopeKey, rev, op, body) => new Promise((resolve, reject) => { calls.push(['compute', inst]); pending.push({ resolve, reject, inst, body: JSON.parse(body) }) }),
    supersede: () => 0,
    disable: inst => { calls.push(['disable', inst]); for (const p of pending.filter(p => p.inst === inst)) { pending.splice(pending.indexOf(p), 1); p.reject(Object.assign(new Error('disabled'), { code: 'disabled' })) } },
  }
  const coord = await createCoordinator(COORD)
  const c = createLocalCompute({ host, coord, onResult: () => {}, onStatus: (id, s) => statuses.push([id, s.state, s.code]), onView: (id, v) => views.push([id, v]), log: (...a) => logs.push(a.map(String)) })
  const demand = (n, revision) => c.setDemand({ scope, scopeKey: 's', revision, historyRevision: revision, bars: bars(n) })
  return { c, calls, pending, statuses, views, logs, demand }
}
const plugin = (id, heavy) => ({ id, bytes: new Uint8Array([heavy ? 1 : 0]).buffer, params: {}, loadKey: id })

test('a demand that grows the cache past the budget pauses that indicator only, and a smaller one resumes it', async () => {
  const { c, calls, pending, statuses, demand } = await setup()
  c.setPlugins([plugin('heavy', true), plugin('light', false)])
  demand(750, 1); await tick()
  assert.equal(c.runtime('heavy').budget, null, 'exactly at the limit it runs')
  assert.equal(pending.length, 2, 'both compute')
  const heavyInst = calls.find(x => x[0] === 'load')[1]
  // One more bar: the demand itself carries the pause.
  statuses.length = 0
  demand(751, 2); await tick()
  assert.deepEqual(statuses.filter(s => s[0] === 'heavy'), [['heavy', 'paused', 'value_budget']])
  assert.deepEqual(c.runtime('heavy').budget, { need: 1502000, limit: 1500000, scope: 'indicator', bars: 751 })
  assert.equal(c.fault('heavy'), null, 'paused is not a fault')
  assert.ok(calls.some(x => x[0] === 'disable' && x[1] === heavyInst), 'its Worker is released')
  assert.deepEqual(c.running(), ['light'])
  assert.equal(c.runtime('light').budget, null)
  assert.deepEqual(pending.map(p => p.inst === heavyInst), [false], 'the other indicator keeps its Worker call; the paused one is cancelled')
  // Under the limit is not enough (it would flap); with an eighth to spare (656 bars) it starts by itself.
  demand(700, 3); await tick()
  assert.equal(c.runtime('heavy').budget?.need, 1400000)
  statuses.length = 0
  const loads = calls.filter(x => x[0] === 'load').length
  demand(656, 4); await tick()
  assert.deepEqual(statuses.filter(s => s[0] === 'heavy')[0], ['heavy', 'starting', ''])
  assert.equal(c.runtime('heavy').budget, null)
  assert.equal(calls.filter(x => x[0] === 'load').length, loads + 1, 'loaded again')
})
