// bar.quality never crosses the JS->Rust coordinator boundary; everything else
// does, unchanged. The WASM exports are mocked over real linear memory, so the
// assertions read the exact bytes passed to coord_call.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoordinator } from '../static/wasm-host/host-bridge.js'

async function mockCoordinator(t) {
  const memory = new WebAssembly.Memory({ initial: 64 })
  const inputs = [], RESULT = 8, INPUT = 1024
  const reply = new TextEncoder().encode('{"need_full":false}')
  const exports = {
    memory,
    coord_alloc: () => INPUT,
    coord_free: () => {},
    coord_call: (p, len) => {
      inputs.push(new TextDecoder().decode(new Uint8Array(memory.buffer, p, len)))
      new Uint8Array(memory.buffer, RESULT, reply.length).set(reply)
      return 0
    },
    coord_result_len: () => reply.length,
    coord_result_ptr: () => RESULT,
  }
  t.mock.method(WebAssembly, 'instantiate', async () => ({ instance: { exports } }))
  return { coord: await createCoordinator(new Uint8Array()), inputs }
}

const deepFreeze = v => { if (v && typeof v === 'object') { Object.values(v).forEach(deepFreeze); Object.freeze(v) } return v }
const quality = i => ({
  coverage: 'unverified', present_sources: 3, status_observed_at_ms: 1790000000000 + i,
  sources: ['binance', 'coinbase', 'binance_perp'].map(exchange => ({ exchange, market: 'spot_usdc', state: 'live', contribution: 'present', recovery: 'live', bar_time: 59 + i * 60 })),
})
const bar = i => ({
  time: 59 + i * 60, po: 60000.1 + i, ph: 60010.123456789, pl: -0.5, price_close: 1e-7, apo: 0, aph: 1e21, apl: 0.1 + 0.2, apc: 3,
  cvd_usdt: -123456789.123, ac: Number.MAX_SAFE_INTEGER, delta_usdt: 0, ad: -7.25, bvb: 1, abvb: 2, svb: 3, asvb: 4,
  buy_volume_usdt: 5, agb: 6, sell_volume_usdt: 7, ags: 8, trades: 42, iv: null, extra: { quality: 'nested stays' }, quality: quality(i),
})
const strip = bars => bars.map(b => { const c = { ...b }; delete c.quality; return c })
const base = { scope: { tf: '1m', quality: 'scope stays' }, scope_key: 'k', revision: 1, quality: 'top-level stays', invalid_times: [] }

// `expected` is compared as text: same keys, order and number spelling.
function check(input, before, expected) {
  assert.equal(input, JSON.stringify(expected))
  assert.ok(input.length < before.length * 0.7, `${input.length} vs ${before.length} bytes`)
}

for (const [key, rest] of [['bars', {}], ['tail', { len: 50 }]]) {
  test(`demand ${key}: only bar.quality is omitted, canonical data untouched`, async t => {
    const { coord, inputs } = await mockCoordinator(t)
    const d = deepFreeze({ ...base, [key]: Array.from({ length: 50 }, (_, i) => bar(i)), ...rest })
    const canonical = JSON.stringify(d), last = d[key][49]
    const before = JSON.stringify({ cmd: 'demand', ...d })
    coord.demand(d)
    check(inputs[0], before, { cmd: 'demand', ...d, [key]: strip(d[key]) })
    assert.equal(coord.stats().bytesIn, new TextEncoder().encode(inputs[0]).length)
    assert.equal(JSON.stringify(d), canonical)
    assert.equal(d[key][49], last)
    assert.deepEqual(last.quality, quality(49))
    t.diagnostic(`${key}: ${before.length} -> ${inputs[0].length} bytes`)
  })
}

test('periodDone: page bars drop quality; other page shapes pass through', async t => {
  const { coord, inputs } = await mockCoordinator(t)
  const page = deepFreeze({ bars: [bar(0)], invalid_times: [7], quality: 'page stays' })
  const canonical = JSON.stringify(page), cmd = { cmd: 'period_done', plugin: 'p', token: 3 }
  coord.periodDone('p', 3, page)
  check(inputs[0], JSON.stringify({ ...cmd, page }), { ...cmd, page: { ...page, bars: strip(page.bars) } })
  assert.equal(JSON.stringify(page), canonical)
  for (const p of [null, undefined, { unavailable: 'no_fetch' }, { aborted: true }]) {
    coord.periodDone('p', 3, p)
    assert.equal(inputs.at(-1), JSON.stringify({ ...cmd, page: p ?? null }))
  }
})

test('quality-free demands and other commands are byte-identical', async t => {
  const { coord, inputs } = await mockCoordinator(t)
  const d = { ...base, bars: strip([bar(0), bar(1)]) }
  coord.demand(d)
  assert.equal(inputs[0], JSON.stringify({ cmd: 'demand', ...d }))
  const args = { bars: [{ quality: 1 }] }
  coord.book('plan', args)
  assert.equal(inputs[1], JSON.stringify({ ...args, cmd: 'book_plan' }))
})
