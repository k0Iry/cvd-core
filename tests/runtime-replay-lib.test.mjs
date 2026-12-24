// Unit tests for the runtime-replay QA harness helpers (no browser).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import zlib from 'node:zlib'
import { decodeHistoryQuality } from '../static/js/chart.js'
import { makeBars, qualityOnly, numericUpdate, numericKeysChanged, historyPage, bookFrame, wsTextFrame, decodePng, parseColor, pixelCensus, diffCounters, cloneBytes, SERIES, CONTRACT_SERIES, SOURCE, qualityFor, postKey, bodyBytes, opTotals, opBreakdown, BAR_OPS, BOOK_OPS, historyKind, historyCounts, pageLoads, splitOlderPages, soakFrameKind, scalarOf, numericCheck, freshBar, applyBar, continuityErrors, makeMarket, historyComputePosts, EPOCH, compactHistory, historyPageErrors, metaPayload, wireViolations } from './runtime-replay-lib.mjs'

function encodePng(w, h, rgba, filter) {
  const bpp = 4, stride = w * 4, rows = []
  for (let y = 0; y < h; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride), prev = y ? rgba.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride)
    const line = Buffer.alloc(stride + 1); line[0] = filter
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0
      let p = 0
      if (filter === 1) p = a
      else if (filter === 2) p = b
      else if (filter === 3) p = (a + b) >> 1
      else if (filter === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      line[x + 1] = (cur[x] - p) & 255
    }
    rows.push(line)
  }
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); return Buffer.concat([l, Buffer.from(t, 'latin1'), d, Buffer.alloc(4)]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

test('spot source identity: Binance BTC spot uses spot-v1 everywhere', () => {
  assert.deepEqual(SOURCE, { exchange: 'binance', market: 'spot', symbol: 'BTC' })
  assert.equal(SERIES, 'spot-v1'); assert.equal(CONTRACT_SERIES, 'contracts-drb-v1')
  const [b] = makeBars(1, 1_800_000_000)
  const q = qualityFor(b, 5)
  assert.deepEqual(q.sources.map(s => [s.exchange, s.market]), [['binance', 'spot']])
  const f = bookFrame(1, 30000)
  assert.deepEqual(f.source, SOURCE); assert.notEqual(f.source, SOURCE); assert.equal(f.quote, 'USDT')
  assert.equal(historyPage(makeBars(3, 1_800_000_000), new URLSearchParams('limit=2')).series, 'spot-v1')
})

test('synthetic bars: identities hold, delta has both signs, aligned grid', () => {
  const bars = makeBars(500, 1_800_000_000)
  assert.equal(bars.length, 500); assert.equal(bars.at(-1).time, 1_800_000_000)
  for (let i = 1; i < bars.length; i++) {
    assert.equal(bars[i].time - bars[i - 1].time, 60)
    assert.ok(Math.abs(bars[i].buy_volume_usdt - bars[i].sell_volume_usdt - bars[i].delta_usdt) < 1e-9)
    assert.ok(Math.abs(bars[i].cvd_usdt - bars[i - 1].cvd_usdt - bars[i].delta_usdt) < 1e-9)
  }
  assert.ok(bars.some(b => b.delta_usdt > 0) && bars.some(b => b.delta_usdt < 0))
})

test('quality-only frame changes nothing but quality; numeric update changes inputs', () => {
  const [b] = makeBars(1, 1_800_000_000)
  const q1 = qualityOnly(b, 1), q2 = qualityOnly(b, 2)
  assert.deepEqual(numericKeysChanged(q1, q2), [])
  assert.notDeepEqual(q1.quality, q2.quality)
  for (let k = 0; k < 6; k++) {
    const n = numericUpdate(q1, k, 3), changed = numericKeysChanged(q1, n)
    assert.ok(changed.includes('delta_usdt') && changed.includes('cvd_usdt') && changed.includes('trades'), `${k}: ${changed}`)
    assert.ok(Math.abs(n.buy_volume_usdt - n.sell_volume_usdt - n.delta_usdt) < 1e-9)
    assert.equal(n.time, b.time)
  }
})

test('history paging: initial, before, after', () => {
  const bars = makeBars(100, 1_800_000_000)
  const p = q => historyPage(bars, new URLSearchParams(q))
  const a = p('limit=30'); assert.equal(a.series, SERIES); assert.equal(a.bars.length, 30); assert.equal(a.newest_time, bars.at(-1).time); assert.equal(a.has_more_before, true)
  assert.deepEqual(a.invalid_times, []); assert.equal(a.epoch, 1) // period-boundary lookups require invalid_times
  const b = p(`limit=30&before=${a.oldest_time}`); assert.equal(b.newest_time, a.oldest_time - 60); assert.equal(b.bars.length, 30)
  const c = p(`limit=500&after=${bars[89].time}`); assert.equal(c.bars.length, 10); assert.equal(c.has_more_after, false)
})

test('history wire: per-bar evidence travels only as sparse quality_v1 rows the shipped decoder restores', () => {
  const market = makeMarket(1_800_000_000, 5, 10), before = JSON.parse(JSON.stringify(market))
  const page = JSON.parse(JSON.stringify(historyPage(market, new URLSearchParams('limit=8'))))
  assert.equal(page.series, SERIES); assert.equal(page.epoch, EPOCH)
  assert.ok(page.bars.every(b => !Object.hasOwn(b, 'quality')))
  assert.deepEqual(page.quality_v1.map(q => q.slice(0, 2)), [3, 4, 5, 6, 7].map(i => [i, page.bars[i].time]))
  assert.deepEqual(historyPageErrors(page), [])
  assert.deepEqual(decodeHistoryQuality(page).bars, before.slice(-8))
  assert.deepEqual(market, before, 'the store (and so /ws) keeps bar.quality')
  // No evidence in range: the key is absent, not an empty array.
  const bare = historyPage(market, new URLSearchParams(`limit=3&before=${market[4].time}`))
  assert.equal(bare.bars.length, 3); assert.equal(Object.hasOwn(bare, 'quality_v1'), false)
  assert.deepEqual(historyPageErrors(bare), [])
})

test('historyPageErrors rejects per-bar quality, empty or misaligned evidence, foreign series and missing epoch', () => {
  const good = () => historyPage(makeMarket(1_800_000_000, 5, 6), new URLSearchParams('limit=6'))
  assert.deepEqual(historyPageErrors(good()), [])
  for (const breakIt of [p => { p.bars[0].quality = null }, p => { p.quality_v1 = [] }, p => { p.quality_v1[0][1] += 60 }, p => { delete p.series }, p => { p.series = CONTRACT_SERIES }, p => { delete p.epoch }]) {
    const p = good(); breakIt(p); assert.equal(historyPageErrors(p).length, 1, breakIt.toString())
  }
  const already = compactHistory(good())
  assert.deepEqual(already, good(), 'encoding an encoded page keeps its evidence')
})

test('meta payload advertises the exact producer instruments and both series', () => {
  const producer = JSON.parse(fs.readFileSync(new URL('./fixtures/usdc-producer-instruments.json', import.meta.url), 'utf8'))
  const m = metaPayload(['spot', 'usdm'])
  assert.equal(m.spot_series, SERIES); assert.equal(m.contract_series, CONTRACT_SERIES)
  assert.deepEqual(m.exchanges, [{ exchange: 'binance', markets: ['spot', 'usdm'], symbols: ['BTC'] }])
  assert.deepEqual(m.instruments, producer.filter(i => i.exchange === 'binance' && i.symbol === 'BTC' && ['spot', 'usdm'].includes(i.market)))
  assert.deepEqual(metaPayload(['spot']).instruments.map(i => i.market), ['spot'])
})

test('wireViolations: retired opt-ins and missing or wrong series are caught, current requests are not', () => {
  const ok = ['/history?market=spot&series=spot-v1&limit=5', '/ws?market=spot&series=spot-v1', 'ws://127.0.0.1:1/ws?market=usdm&series=contracts-drb-v1', '/book?market=spot&symbol=BTC', '/js/app.js?v=1']
  const bad = ['/history?market=spot&limit=5', '/history?market=spot&series=spot-v1&quality=compact-v1', '/ws?market=spot', '/ws?market=spot&series=spot-v1&heartbeat=1', '/history?market=usdm&series=spot-v1', '/book?market=spot&delta=1']
  assert.deepEqual(wireViolations([...ok, ...bad]), bad)
})

test('book frame is live, sorted, inside coverage', () => {
  const f = bookFrame(7, 30000)
  assert.equal(f.type, 'book'); assert.equal(f.status, 'live'); assert.equal(f.seq, 7)
  assert.ok(f.bids.every((x, i) => !i || x[0] < f.bids[i - 1][0])); assert.ok(f.asks.every((x, i) => !i || x[0] > f.asks[i - 1][0]))
  assert.ok(Number.isSafeInteger(f.rev) && f.rev > 0); assert.ok(bookFrame(8, 30000).rev > f.rev) // every snapshot carries a rising rev
  assert.ok(f.bids[0][0] < f.asks[0][0]); assert.equal(f.coverage.bid_floor, f.bids.at(-1)[0])
})

test('ws text frame lengths (7-bit, 16-bit, 64-bit)', () => {
  for (const n of [5, 300, 70000]) { const f = wsTextFrame('x'.repeat(n)); assert.equal(f[0], 0x81); assert.equal(f.length - n, n < 126 ? 2 : n < 65536 ? 4 : 10) }
})

test('png decode round-trips every filter type', () => {
  const w = 7, h = 5, rgba = Buffer.alloc(w * h * 4)
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + (i >> 3) * 11) & 255
  for (const f of [0, 1, 2, 3, 4]) { const img = decodePng(encodePng(w, h, rgba, f)); assert.equal(img.width, w); assert.deepEqual(Buffer.from(img.data), rgba, `filter ${f}`) }
})

test('pixel census counts target colour columns and ink, rejects absent colour', () => {
  const w = 20, h = 10, d = Buffer.alloc(w * h * 4, 255)
  for (const x of [3, 4, 9]) for (let y = 5; y < 10; y++) { const i = (y * w + x) * 4; d[i] = 0x27; d[i + 1] = 0xae; d[i + 2] = 0x60 }
  const img = { width: w, height: h, data: d }
  const c = pixelCensus(img, { x: 0, y: 0, w, h }, [parseColor('#27ae60'), parseColor('rgb(235, 87, 87)')])
  assert.deepEqual(c.targets[0], { px: 15, cols: 3, rows: 5 }); assert.equal(c.targets[1].px, 0)
  assert.deepEqual(c.background, [255, 255, 255]); assert.equal(c.ink, 15)
  assert.equal(pixelCensus(img, { x: 10, y: 0, w: 10, h }, [parseColor('#27ae60')]).targets[0].px, 0)
})

test('diffCounters and cloneBytes', () => {
  assert.deepEqual(diffCounters({ a: 1, n: { x: 2 } }, { a: 4, b: 2, n: { x: 5, y: 1 } }), { a: 3, b: 2, n: { x: 3, y: 1 } })
  assert.equal(cloneBytes({ ab: new Uint8Array(100), s: 'xy' }), 4 + 100 + 2 + 4)
  const loop = { a: 1 }; loop.self = loop
  assert.equal(cloneBytes(loop), 2 + 8 + 8)
})


test('worker accounting: compute by op with UTF-8 body bytes; book and book_update ops stay distinct and out of bar ops', () => {
  assert.equal(postKey({ type: 'compute', op: 3, body: '{}' }), 'op3')
  assert.equal(postKey({ type: 'load', bytes: new Uint8Array(4) }), 'load')
  assert.equal(postKey({ cmd: 'x' }), 'x'); assert.equal(postKey('s'), 'string')
  assert.equal(bodyBytes({ type: 'compute', body: 'a\u00e9\u20ac\u{1F600}' }), 1 + 2 + 3 + 4)
  assert.equal(bodyBytes({ type: 'load' }), 0); assert.equal(bodyBytes({ body: new Uint8Array(9) }), 9)
  const byType = { load: { n: 1, bytes: 100, body: 0 }, op1: { n: 2, bytes: 50, body: 20 }, op3: { n: 5, bytes: 30, body: 10 }, op4: { n: 8, bytes: 900, body: 400 }, op5: { n: 3, bytes: 60, body: 25 } }
  assert.deepEqual(opTotals(byType), { posts: 7, bytes: 80, body: 30 })
  assert.deepEqual(opTotals(byType, [4]), { posts: 8, bytes: 900, body: 400 })
  assert.deepEqual(opTotals(byType, [5]), { posts: 3, bytes: 60, body: 25 })
  assert.deepEqual(opTotals(byType, BOOK_OPS), { posts: 11, bytes: 960, body: 425 })
  assert.deepEqual(opTotals({}), { posts: 0, bytes: 0, body: 0 })
  assert.deepEqual(Object.keys(opBreakdown(byType)), ['history', 'live_update', 'book', 'book_update'])
  assert.deepEqual(opBreakdown(byType).book_update, { n: 3, bytes: 60, body: 25 }); assert.equal(opBreakdown(byType).book.n, 8)
  assert.deepEqual(BAR_OPS, [1, 2, 3]); assert.deepEqual(BOOK_OPS, [4, 5])
  // Regression: book frames during a quality-only window are not bar work.
  const q = diffCounters({ byType: { op4: { n: 1, bytes: 9, body: 4 } } }, { byType: { op4: { n: 9, bytes: 81, body: 36 }, op5: { n: 5, bytes: 40, body: 20 } } })
  assert.equal(opTotals(q.byType).posts, 0); assert.equal(opTotals(q.byType, [4]).posts, 8); assert.equal(opTotals(q.byType, [5]).posts, 5)
})

test('history kinds: reconciliation/probe requests are not page loads; idle vs warm-up older pages', () => {
  const R = (before, after, limit, at = 0) => ({ before, after, limit, at })
  const reqs = [R(null, null, '1600', 1), R('100', null, '1600', 2), R(null, '50', '1600', 3), R(null, '49', '1', 4), R('10', null, '1600', 9)]
  assert.deepEqual(reqs.map(historyKind), ['initial', 'before', 'after', 'probe', 'before'])
  const c = historyCounts(reqs)
  assert.deepEqual(c, { initial: 1, before: 2, after: 1, probe: 1 }); assert.equal(pageLoads(c), 3)
  assert.equal(pageLoads(historyCounts([R(null, '1', '1600'), R(null, '1', '1')])), 0)
  assert.deepEqual(splitOlderPages(reqs, 5), { idle: 1, warmup: 1 })
  assert.deepEqual(splitOlderPages(reqs, null), { idle: 2, warmup: 0 })
})

test('soak schedule: every 8th frame quality-only', () => {
  const k = Array.from({ length: 16 }, (_, i) => soakFrameKind(i))
  assert.equal(k.filter(x => x === 'quality').length, 2); assert.equal(k[7], 'quality'); assert.equal(k[15], 'quality'); assert.equal(k[0], 'numeric')
})

test('numericCheck: cvd step and flow value match the latest delta', () => {
  const bars = makeBars(3, 1_800_000_000), last = numericUpdate(bars[2], 3, 1)
  const prevCvd = 1000, good = { 'cvd/cvd|source': [prevCvd, { close: prevCvd + last.delta_usdt }], 'flow/delta|source': [0, last.delta_usdt], 'cvd_anchored/x|source': [1, 2] }
  assert.equal(numericCheck(good, last).ok, true)
  assert.equal(numericCheck({ ...good, 'cvd/cvd|source': [prevCvd, prevCvd + last.delta_usdt + 5] }, last).cvdOk, false)
  assert.equal(numericCheck({ ...good, 'flow/delta|source': [0, null] }, last).flowOk, false)
  assert.equal(numericCheck({ 'cvd/a|aggregate': [{ value: 0 }, { value: last.ad }], 'flow/d|aggregate': [null, last.ad] }, last).ok, true)
  assert.equal(numericCheck({}, last).ok, false)
  // Oracle consistency: source cvd step + aggregate flow value is not a pass.
  const mixed = { 'cvd/c|source': [0, last.delta_usdt], 'flow/d|aggregate': [null, last.ad] }
  assert.equal(numericCheck(mixed, last).ok, false)
  assert.equal(numericCheck({ 'cvd/c|aggregate': [0, last.ad], 'flow/d|source': [null, last.delta_usdt] }, last).ok, false)
  assert.equal(numericCheck({ ...mixed, 'flow/d|source': [null, last.delta_usdt] }, last).ok, true)
  assert.equal(numericCheck({ ...mixed, 'flow/d|source': [null, last.delta_usdt] }, last).mode, 'source')
  assert.equal(scalarOf(NaN), null); assert.equal(scalarOf({ y: 2 }), 2)
})

test('freshBar: genuine new bucket continues cvd/ac, resets OHLC, volume, trades', () => {
  const bars = makeBars(4, 1_800_000_000), prev = numericUpdate(bars[3], 7, 1)
  for (let k = 0; k < 12; k++) {
    const f = freshBar(prev, prev.time + 60, k, 9)
    assert.equal(f.time, prev.time + 60)
    assert.equal(f.cvd_usdt, prev.cvd_usdt + f.delta_usdt)
    assert.equal(f.ac, prev.ac + f.ad); assert.equal(f.ad, 2 * f.delta_usdt)
    assert.ok(Math.abs(f.buy_volume_usdt - f.sell_volume_usdt - f.delta_usdt) < 1e-9)
    assert.ok(Math.abs(f.agb - f.ags - f.ad) < 1e-9)
    assert.equal(f.po, prev.price_close); assert.equal(f.apo, prev.apc)
    assert.ok(f.ph >= Math.max(f.po, f.price_close) && f.pl <= Math.min(f.po, f.price_close))
    assert.ok(f.aph >= Math.max(f.apo, f.apc) && f.apl <= Math.min(f.apo, f.apc))
    assert.equal(f.trades, 1)
    assert.ok(f.buy_volume_usdt < prev.buy_volume_usdt && f.sell_volume_usdt < prev.sell_volume_usdt + 1)
    assert.equal(f.quality.sources[0].bar_time, f.time)
  }
})

test('regression: cloning the prior bar into a new time then numericUpdate breaks cvd continuity', () => {
  const bars = makeBars(5, 1_800_000_000), prev = bars.at(-1)
  const bad = numericUpdate(qualityOnly({ ...prev, time: prev.time + 60 }, 1), 3, 1)
  assert.ok(continuityErrors([prev, bad]).length > 0)
  const good = freshBar(prev, prev.time + 60, 3, 1)
  assert.deepEqual(continuityErrors([prev, good]), [])
})

test('applyBar + continuity across append and replace', () => {
  const bars = makeBars(20, 1_800_000_000)
  assert.equal(applyBar(bars, numericUpdate(bars.at(-1), 1, 1)), 'replace'); assert.equal(bars.length, 20)
  assert.deepEqual(continuityErrors(bars), [])
  for (let k = 0; k < 5; k++) {
    assert.equal(applyBar(bars, freshBar(bars.at(-1), bars.at(-1).time + 60, k, 1)), 'append')
    assert.deepEqual(continuityErrors(bars), [])
    for (let j = 0; j < 3; j++) { assert.equal(applyBar(bars, numericUpdate(bars.at(-1), j + k, 1)), 'replace'); assert.deepEqual(continuityErrors(bars), []) }
  }
  assert.equal(bars.length, 25)
  const broken = bars.map(b => ({ ...b })); broken[10].ac += 1
  assert.deepEqual(continuityErrors(broken).map(e => [e.i, e.field]), [[10, 'ac'], [11, 'ac']])
  assert.throws(() => applyBar(bars, { ...bars[0], time: bars[0].time - 60 }))
})

test('makeMarket: independent fresh fixture per session', () => {
  const a = makeMarket(1_800_000_000, 1), b = makeMarket(1_800_000_000, 1)
  assert.notEqual(a, b); assert.deepEqual(a, b); assert.equal(a.length, 3000)
  assert.ok(a.slice(-5).every(x => x.quality) && !a[0].quality)
  for (let k = 0; k < 50; k++) applyBar(a, numericUpdate(a.at(-1), k, 2))
  assert.deepEqual(b, makeMarket(1_800_000_000, 1))
  assert.notEqual(a.at(-1).delta_usdt, b.at(-1).delta_usdt)
  assert.deepEqual(continuityErrors(a), []); assert.deepEqual(continuityErrors(b), [])
})

test('historyComputePosts counts op1 only', () => {
  assert.equal(historyComputePosts({ op1: { n: 2 }, op2: { n: 5 }, op3: { n: 7 } }), 2)
  assert.equal(historyComputePosts({ op3: { n: 7 }, op4: { n: 1 }, op5: { n: 2 } }), 0)
  assert.equal(historyComputePosts(undefined), 0)
})
