// Pure helpers for tests/runtime-replay-browser.mjs (opt-in real-Chrome QA
// replay). No I/O, no network: synthetic Binance BTC spot market data, loopback
// WebSocket framing, a minimal PNG decoder for CDP screenshots, pixel
// census and phase-diff accounting. Unit-tested by runtime-replay-lib.test.mjs.
import zlib from 'node:zlib'

// Replayed source: Binance BTC/USDT spot (legacy USDT spot => series 'spot-v1').
export const SERIES = 'spot-v1'
export const CONTRACT_SERIES = 'contracts-drb-v1'
export const SOURCE = { exchange: 'binance', market: 'spot', symbol: 'BTC' }
export const seriesFor = market => /^spot/.test(market ?? '') ? SERIES : CONTRACT_SERIES

// /meta for the given Binance BTC markets, with the producer's descriptors.
const INSTRUMENTS = [
  { ...SOURCE, native_symbol: 'BTCUSDT', category: 'spot', contract_kind: null, quote_asset: 'USDT', settlement_asset: null },
  { ...SOURCE, market: 'usdm', native_symbol: 'BTCUSDT', category: 'contract', contract_kind: 'linear', quote_asset: 'USDT', settlement_asset: 'USDT' },
]
export function metaPayload(markets) {
  return { exchanges: [{ exchange: SOURCE.exchange, markets, symbols: [SOURCE.symbol] }], instruments: INSTRUMENTS.filter(i => markets.includes(i.market)), contract_series: CONTRACT_SERIES, spot_series: SERIES }
}

// Deterministic synthetic 1m bars ending at `endTime` (aligned bucket start).
// buy - sell = delta (both signs), cvd accumulates delta.
export function makeBars(total, endTime, step = 60) {
  const t0 = endTime - (total - 1) * step
  const bars = []
  let cvd = 250000
  for (let i = 0; i < total; i++) {
    const price = 30000 + 200 * Math.sin(i / 300) + 50 * Math.sin(i / 37)
    const prev = 30000 + 200 * Math.sin((i - 1) / 300) + 50 * Math.sin((i - 1) / 37)
    const sell = 5000 + 800 * Math.cos(i / 11)
    const delta = Math.round(1500 * Math.sin(i / 5) + 300 * Math.sin(i / 23))
    const buy = sell + delta
    cvd += delta
    bars.push({ time: t0 + i * step, po: prev, ph: Math.max(price, prev) + 5, pl: Math.min(price, prev) - 5, price_close: price,
      apo: prev + 10, aph: Math.max(price, prev) + 15, apl: Math.min(price, prev) + 5, apc: price + 10,
      cvd_usdt: cvd, ac: 2 * cvd, delta_usdt: delta, ad: 2 * delta, buy_volume_usdt: buy, agb: 2 * buy, sell_volume_usdt: sell, ags: 2 * sell,
      bvb: buy / price, abvb: 2 * buy / price, svb: sell / price, asvb: 2 * sell / price, trades: 10 + (i % 7) })
  }
  return bars
}

// Source-observation (quality) object for a bar, observed at `nowMs`.
export function qualityFor(bar, nowMs) {
  return { observed_at_ms: nowMs, status_observed_at_ms: nowMs, coverage: 'unverified', bar_state: 'forming', expected_sources: 1, present_sources: 1,
    sources: [{ exchange: SOURCE.exchange, market: SOURCE.market, contribution: 'same_bucket', recovery: 'live', bar_time: bar.time, last_trade_ms: nowMs }] }
}

// Quality-only re-send: identical numeric inputs, only `quality` differs.
export function qualityOnly(bar, nowMs) { return { ...bar, quality: qualityFor(bar, nowMs) } }

// Numeric update of the same bucket: price/flow inputs move, identities hold.
export function numericUpdate(bar, k, nowMs) {
  const dp = ((k % 5) - 2) * 3.5, dd = (k % 2 ? 1 : -1) * (120 + 15 * k)
  const price = bar.price_close + dp, buy = bar.buy_volume_usdt + Math.max(0, dd), sell = bar.sell_volume_usdt + Math.max(0, -dd)
  const delta = buy - sell, cvd = bar.cvd_usdt - bar.delta_usdt + delta
  return { ...bar, price_close: price, ph: Math.max(bar.ph, price), pl: Math.min(bar.pl, price), apc: price + 10, aph: Math.max(bar.aph, price + 10), apl: Math.min(bar.apl, price + 10),
    buy_volume_usdt: buy, sell_volume_usdt: sell, delta_usdt: delta, cvd_usdt: cvd, agb: 2 * buy, ags: 2 * sell, ad: 2 * delta, ac: 2 * cvd,
    bvb: buy / price, svb: sell / price, abvb: 2 * buy / price, asvb: 2 * sell / price, trades: bar.trades + 1, quality: qualityFor(bar, nowMs) }
}

// Genuine NEW bucket at `time` following `prev`: OHLC opens at prev close,
// volume/trades reset, cvd/ac continue from prev (prior + delta).
export function freshBar(prev, time, k, nowMs) {
  const open = prev.price_close, aopen = prev.apc, price = open + ((k % 5) - 2) * 3.5, apc = price + 10
  const sell = 4000 + 37 * (k % 9), delta = (k % 2 ? 1 : -1) * (200 + 25 * (k % 11)), buy = sell + delta, ad = 2 * delta
  const bar = { time, po: open, ph: Math.max(open, price) + 2, pl: Math.min(open, price) - 2, price_close: price,
    apo: aopen, aph: Math.max(aopen, apc) + 2, apl: Math.min(aopen, apc) - 2, apc,
    cvd_usdt: prev.cvd_usdt + delta, ac: prev.ac + ad, delta_usdt: delta, ad, buy_volume_usdt: buy, agb: 2 * buy, sell_volume_usdt: sell, ags: 2 * sell,
    bvb: buy / price, abvb: 2 * buy / price, svb: sell / price, asvb: 2 * sell / price, trades: 1 }
  return { ...bar, quality: qualityFor(bar, nowMs) }
}

// Server-side store: replace same bucket, append newer; older unknown => throw.
export function applyBar(bars, bar) {
  const i = bars.findIndex(b => b.time === bar.time)
  if (i >= 0) { bars[i] = bar; return 'replace' }
  if (bars.length && bar.time <= bars.at(-1).time) throw new Error(`out-of-order bar ${bar.time}`)
  bars.push(bar); return 'append'
}

// Continuity violations: cvd/ac must step by delta/ad, buy - sell = delta.
export function continuityErrors(bars, tol = 1e-6) {
  const out = [], bad = (x, e) => !(Math.abs(x - e) <= tol * Math.max(1, Math.abs(e)))
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1]
    if (bad(b.buy_volume_usdt - b.sell_volume_usdt, b.delta_usdt)) out.push({ i, field: 'delta_usdt' })
    if (bad(b.agb - b.ags, b.ad)) out.push({ i, field: 'ad' })
    if (!p) continue
    if (!(b.time > p.time)) out.push({ i, field: 'time' })
    if (bad(b.cvd_usdt - p.cvd_usdt, b.delta_usdt)) out.push({ i, field: 'cvd_usdt' })
    if (bad(b.ac - p.ac, b.ad)) out.push({ i, field: 'ac' })
  }
  return out
}

// Fresh, unshared market fixture for one independent browser session.
export function makeMarket(endTime, nowMs, total = 3000) {
  const bars = makeBars(total, endTime)
  return bars.map((b, i) => i >= bars.length - 5 ? qualityOnly(b, nowMs) : b)
}

export const numericKeysChanged = (a, b) => Object.keys({ ...a, ...b }).filter(k => k !== 'quality' && JSON.stringify(a[k]) !== JSON.stringify(b[k]))

// /history page with producer-like paging (before/after/limit).
export const EPOCH = 1
export function historyPage(bars, params) {
  const limit = Math.max(1, Math.min(5000, Number(params.get('limit') || 1600)))
  const before = params.has('before') ? Number(params.get('before')) : null
  const after = params.has('after') ? Number(params.get('after')) : null
  let rows, moreBefore, moreAfter
  if (after != null) {
    const s = bars.findIndex(b => b.time > after)
    rows = s < 0 ? [] : bars.slice(s, s + limit); moreBefore = s > 0; moreAfter = s >= 0 && s + limit < bars.length
  } else {
    let end = bars.length
    if (before != null) { end = bars.findIndex(b => b.time >= before); if (end < 0) end = bars.length }
    const s = Math.max(0, end - limit); rows = bars.slice(s, end); moreBefore = s > 0; moreAfter = end < bars.length
  }
  return compactHistory({ series: SERIES, bars: rows, invalid_times: [], epoch: EPOCH, has_more_before: moreBefore, has_more_after: moreAfter,
    oldest_time: rows[0]?.time ?? null, newest_time: rows.at(-1)?.time ?? null, realtime_enabled: true })
}

// /history wire form: bar.quality moves into sparse top-level positional rows,
// absent when no bar has evidence. /ws bars keep `quality`.
export function compactHistory(page) {
  const rows = []
  const bars = page.bars.map(({ quality: q, ...bar }, i) => {
    if (q) rows.push([i, bar.time, q.observed_at_ms, q.status_observed_at_ms, q.bar_state, q.coverage, q.expected_sources, q.present_sources,
      q.sources.map(s => [s.exchange, s.market, s.bar_time, s.contribution, s.recovery, s.last_trade_ms])])
    return bar
  })
  return { ...page, bars, ...(rows.length ? { quality_v1: rows } : {}) }
}

// Deviations of a /history body from the current wire (empty = conforming).
export function historyPageErrors(page, series = SERIES) {
  const out = []
  if (page.series !== series) out.push(`series ${page.series}`)
  if (!Number.isSafeInteger(page.epoch) || page.epoch <= 0) out.push(`epoch ${page.epoch}`)
  if (page.bars.some(b => Object.hasOwn(b, 'quality'))) out.push('per-bar quality')
  if (Object.hasOwn(page, 'quality_v1') && !(page.quality_v1?.length > 0 && page.quality_v1.every(q => page.bars[q[0]]?.time === q[1]))) out.push('quality_v1 rows')
  return out
}

// Requests that use a retired opt-in or omit/misstate `series`.
export function wireViolations(urls) {
  return urls.filter(u => {
    const { pathname, searchParams: q } = new URL(u, 'http://127.0.0.1')
    if (!['/history', '/ws', '/book'].includes(pathname)) return false
    return ['quality', 'heartbeat', 'delta'].some(k => q.has(k)) || (pathname !== '/book' && q.get('series') !== seriesFor(q.get('market')))
  })
}

// Synthetic live order book around `mid` (always a full snapshot, so it carries `rev`).
export function bookFrame(seq, mid, levels = 40, tick = 0.1) {
  const r = v => +v.toFixed(1)
  const bids = [], asks = []
  for (let i = 0; i < levels; i++) {
    bids.push([r(mid - tick * (i + 1)), +(0.5 + ((i + seq) % 7) * 0.25).toFixed(3)])
    asks.push([r(mid + tick * (i + 1)), +(0.25 + ((i + 2 * seq) % 5) * 0.5).toFixed(3)])
  }
  return { type: 'book', status: 'live', source: { ...SOURCE }, base: 'BTC', quote: 'USDT', generation: 1, seq, rev: seq, exchange_time_ms: Date.now(), depth_limit: 1000,
    tick_size: '0.10', tick_size_state: 'available', bids, asks, coverage: { bid_floor: bids.at(-1)[0], ask_ceiling: asks.at(-1)[0] } }
}

// Server->client unmasked text frame.
export function wsTextFrame(text) {
  const p = Buffer.from(text); let h
  if (p.length < 126) h = Buffer.from([0x81, p.length])
  else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(p.length, 2) }
  else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2) }
  return Buffer.concat([h, p])
}

// Minimal PNG decoder (8-bit RGB/RGBA, non-interlaced: what CDP emits).
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png')
  let o = 8, w, h, ct
  const idat = []
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('latin1', o + 4, o + 8), d = buf.subarray(o + 8, o + 8 + len)
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); if (d[8] !== 8 || d[12] !== 0 || ![2, 6].includes(d[9])) throw new Error('unsupported png'); ct = d[9] }
    else if (type === 'IDAT') idat.push(d)
    else if (type === 'IEND') break
    o += 12 + len
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), bpp = ct === 6 ? 4 : 3, stride = w * bpp
  const out = Buffer.alloc(w * h * 4), cur = Buffer.alloc(stride), prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0
      let v = line[x]
      if (f === 1) v += a
      else if (f === 2) v += b
      else if (f === 3) v += (a + b) >> 1
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      cur[x] = v & 255
    }
    for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; out[i] = cur[x * bpp]; out[i + 1] = cur[x * bpp + 1]; out[i + 2] = cur[x * bpp + 2]; out[i + 3] = bpp === 4 ? cur[x * bpp + 3] : 255 }
    cur.copy(prev)
  }
  return { width: w, height: h, data: out }
}

export function parseColor(s) {
  if (typeof s !== 'string') return null
  let m = s.trim().match(/^#([0-9a-f]{6})$/i)
  if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16))
  m = s.trim().match(/^#([0-9a-f]{3})$/i)
  if (m) return [...m[1]].map(c => parseInt(c + c, 16))
  m = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
  return m ? [+m[1], +m[2], +m[3]] : null
}

// Pixel census of `rect` ({x,y,w,h} image px): per target colour the matching
// pixel count and distinct columns/rows; `ink` = pixels far from the dominant
// (background) colour.
export function pixelCensus(img, rect, targets, tol = 28) {
  const x0 = Math.max(0, Math.floor(rect.x)), y0 = Math.max(0, Math.floor(rect.y))
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.w)), y1 = Math.min(img.height, Math.ceil(rect.y + rect.h))
  const hist = new Map(), res = targets.map(() => ({ px: 0, cols: new Set(), rows: new Set() }))
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * img.width + x) * 4, r = img.data[i], g = img.data[i + 1], b = img.data[i + 2]
    const k = (r << 16) | (g << 8) | b
    hist.set(k, (hist.get(k) || 0) + 1)
    targets.forEach((t, j) => { if (t && Math.abs(r - t[0]) <= tol && Math.abs(g - t[1]) <= tol && Math.abs(b - t[2]) <= tol) { res[j].px++; res[j].cols.add(x); res[j].rows.add(y) } })
  }
  let bg = 0, bgN = -1
  for (const [k, n] of hist) if (n > bgN) { bg = k; bgN = n }
  const bgc = [bg >> 16, (bg >> 8) & 255, bg & 255]
  let ink = 0
  for (const [k, n] of hist) { const c = [k >> 16, (k >> 8) & 255, k & 255]; if (Math.abs(c[0] - bgc[0]) + Math.abs(c[1] - bgc[1]) + Math.abs(c[2] - bgc[2]) > 60) ink += n }
  const top = [...hist].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => ['#' + k.toString(16).padStart(6, '0'), n])
  return { area: Math.max(0, (x1 - x0) * (y1 - y0)), background: bgc, ink, top, targets: res.map(r => ({ px: r.px, cols: r.cols.size, rows: r.rows.size })) }
}

// Phase accounting: numeric counters after - before (missing => 0), recursive.
export function diffCounters(before, after) {
  const out = {}
  for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const a = before?.[k], b = after?.[k]
    if (typeof b === 'number' || typeof a === 'number') out[k] = (b ?? 0) - (a ?? 0)
    else if (b && typeof b === 'object') out[k] = diffCounters(a ?? {}, b)
  }
  return out
}

// Stringified into the page: approximate structured-clone payload bytes of one
// Worker.postMessage argument (strings as UTF-16, buffers by byteLength).
export function cloneBytes(v, seen = new Set()) {
  if (v == null) return 0
  const t = typeof v
  if (t === 'string') return v.length * 2
  if (t === 'number' || t === 'bigint') return 8
  if (t === 'boolean') return 1
  if (t !== 'object' || seen.has(v)) return 0
  seen.add(v)
  if (v instanceof ArrayBuffer) return v.byteLength
  if (ArrayBuffer.isView(v)) return v.byteLength
  let n = 0
  if (Array.isArray(v)) { for (const x of v) n += cloneBytes(x, seen); return n }
  if (v instanceof Map) { for (const [k, x] of v) n += cloneBytes(k, seen) + cloneBytes(x, seen); return n }
  for (const k of Object.keys(v)) n += k.length * 2 + cloneBytes(v[k], seen)
  return n
}


// ------------------------------------------------------------ request accounting
// host-bridge compute ops: 1 history, 2 live_init, 3 live_update, 4 book,
// 5 book_update (patch, only for modules declaring context.book_delta).
export const OPS = Object.freeze({ 1: 'history', 2: 'live_init', 3: 'live_update', 4: 'book', 5: 'book_update' })
// Bar-driven ops. The order-book ops follow their own /book stream and are
// excluded from bar-frame (quality-only / numeric) assertions.
export const BAR_OPS = Object.freeze([1, 2, 3])
export const BOOK_OPS = Object.freeze([4, 5])

// Stringified into the page: accounting key of one Worker.postMessage
// argument (compute requests by op, everything else by type).
export function postKey(m) {
  if (!m || typeof m !== 'object') return typeof m
  if (m.type === 'compute') return 'op' + (Number.isInteger(m.op) ? m.op : '?')
  return String(m.type ?? m.cmd ?? 'object')
}

// Stringified into the page: exact UTF-8 bytes of the request body (compute
// Input JSON text), or byteLength for binary bodies.
export function bodyBytes(m) {
  const b = m && typeof m === 'object' ? m.body : null
  if (typeof b === 'string') return new TextEncoder().encode(b).length
  return b && (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) ? b.byteLength : 0
}

// Sum { posts, bytes, body } of the given compute ops from a byType table.
export function opTotals(byType, ops = BAR_OPS) {
  const t = { posts: 0, bytes: 0, body: 0 }
  for (const o of ops) { const e = byType?.['op' + o]; if (e) { t.posts += e.n ?? 0; t.bytes += e.bytes ?? 0; t.body += e.body ?? 0 } }
  return t
}

// Named per-op breakdown (non-zero ops only) for metrics.
export function opBreakdown(byType) {
  const out = {}
  for (const [o, name] of Object.entries(OPS)) { const e = byType?.['op' + o]; if (e && e.n) out[name] = { n: e.n, bytes: e.bytes ?? 0, body: e.body ?? 0 } }
  return out
}

// /history request kind: page loads ('initial' newest page, 'before' older
// page) vs periodic 'after' reconciliation catch-up and 1-row 'after' probes.
export function historyKind(r) {
  if (r.before != null) return 'before'
  if (r.after != null) return Number(r.limit) === 1 ? 'probe' : 'after'
  return 'initial'
}
export function historyCounts(reqs) {
  const c = { initial: 0, before: 0, after: 0, probe: 0 }
  for (const r of reqs) c[historyKind(r)]++
  return c
}
// Page loads only: reconciliation/probe traffic is not a reload.
export const pageLoads = c => (c?.initial ?? 0) + (c?.before ?? 0)
// History-compute Worker requests (op1) in a byType table.
export const historyComputePosts = byType => byType?.op1?.n ?? 0

// Older pages requested before the first bar compute (idle/viewport) vs after
// it (plugin warm-up context).
export function splitOlderPages(reqs, firstComputeAt) {
  const before = reqs.filter(r => historyKind(r) === 'before')
  const idle = before.filter(r => firstComputeAt == null || r.at < firstComputeAt)
  return { idle: idle.length, warmup: before.length - idle.length }
}

// Soak stream: every `every`-th frame is quality-only, the rest numeric.
export const soakFrameKind = (i, every = 8) => every > 0 && (i + 1) % every === 0 ? 'quality' : 'numeric'

// Scalar of a stored plugin value (number, or {value|close|y}).
export function scalarOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (v && typeof v === 'object') for (const k of ['value', 'close', 'y']) if (typeof v[k] === 'number' && Number.isFinite(v[k])) return v[k]
  return null
}

// Numeric correctness of the latest bucket: some cvd/ series steps by the
// bar's delta (source or aggregate) from the previous bar, and some flow/
// series holds that delta. `vals`: { key: [valueAtPrev, valueAtLast] }.
// Both must agree on ONE oracle: source (delta_usdt) or aggregate (ad); keys
// tagged |source / |aggregate only count for their own mode.
export function numericCheck(vals, last, tol = 1e-6) {
  const oracle = { source: last.delta_usdt, aggregate: last.ad }, expected = [oracle.source, oracle.aggregate]
  const near = (x, e) => x != null && Math.abs(x - e) <= tol * Math.max(1, Math.abs(e))
  const modeOf = k => /aggregate/.test(k) ? 'aggregate' : /source/.test(k) ? 'source' : null
  const fits = (k, m) => { const t = modeOf(k); return t == null || t === m }
  const cvd = [], flow = []
  for (const [k, [a, b]] of Object.entries(vals ?? {})) {
    const x = scalarOf(a), y = scalarOf(b)
    if (k.startsWith('cvd/')) cvd.push({ k, step: x != null && y != null ? y - x : null })
    else if (k.startsWith('flow/')) flow.push({ k, v: y })
  }
  const cvdIn = m => cvd.some(c => fits(c.k, m) && near(c.step, oracle[m])), flowIn = m => flow.some(f => fits(f.k, m) && near(f.v, oracle[m]))
  const mode = ['source', 'aggregate'].find(m => cvdIn(m) && flowIn(m)) ?? null
  const cvdOk = mode ? true : cvdIn('source') || cvdIn('aggregate'), flowOk = mode ? true : flowIn('source') || flowIn('aggregate')
  return { ok: mode != null, mode, cvdOk, flowOk, expected, cvd, flow }
}
