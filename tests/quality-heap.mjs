// Opt-in benchmark, never run by CI or the gates (not a *.test.mjs file):
//   node tests/quality-heap.mjs /tmp/p1/p1-legacy.json /tmp/p1/p1-compact.json
// Both arguments are Rust-emitted JSON for the SAME 1600 bars: the canonical
// page with inline quality (a baseline, never served) and the /history response.
// Generate them with CVD_P1_OUT, a directory that must not exist yet:
//   CVD_P1_OUT=/tmp/p1 cargo test -p cvd-server write_p1_history_measurement -- --ignored
// It receives p1-{legacy,compact}.json and p1-enriched-{legacy,compact}.json.
// Real Chromium loads the shipped static/js/chart.js. The response goes through
// JSON.parse + decodeHistoryQuality(page, { owned: true }) as in the app; the
// baseline is only parsed.
// Env: CHROME_BIN, CVD_STATIC_ROOT, CVD_HEAP_REPS (5), CVD_CPU_ITERS (200).
// Exits non-zero on field mismatch or missing evidence, never on slow numbers.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchChromium } from './chromium-launch.mjs'
import { terminateChild } from './harness-teardown.mjs'

const BARS = 1600
const FORMS = ['canonical', 'compact']
const count = (name, fallback) => {
  const n = Number(process.env[name] ?? fallback)
  assert.ok(Number.isSafeInteger(n) && n > 0, `${name} must be a positive integer`)
  return n
}
const REPS = count('CVD_HEAP_REPS', 5), ITERS = count('CVD_CPU_ITERS', 200)
assert.equal(process.argv.length, 4, 'usage: node tests/quality-heap.mjs <canonical.json> <compact.json>')
const wire = Object.fromEntries(FORMS.map((f, i) => [f, fs.readFileSync(process.argv[2 + i])]))
const root = path.resolve(process.env.CVD_STATIC_ROOT ?? fileURLToPath(new URL('../static', import.meta.url)))

// Runs in the page only; Node never imports chart.js.
async function setup() {
  const { decodeHistoryQuality } = await import('/js/chart.js')
  if (typeof decodeHistoryQuality !== 'function') throw Error('chart.js does not export decodeHistoryQuality')
  const decode = (form, page) => form === 'compact' ? decodeHistoryQuality(page, { owned: true }) : page // same call as fetchHistory
  const barsOf = page => Array.isArray(page) ? page : page.bars
  const load = async form => (await fetch(`/${form}.json`)).text()
  const evidence = page => {
    const bars = barsOf(page), withQ = bars.filter(b => b.quality?.sources?.length)
    return { bars: bars.length, quality_bars: withQ.length, sources: withQ.reduce((n, b) => n + b.quality.sources.length, 0) }
  }
  // First differing path, or null. Own keys compared as sets, values by Object.is.
  const diff = (a, b, at = '$') => {
    if (Object.is(a, b)) return null
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
      return `${at}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!Object.hasOwn(a, k) || !Object.hasOwn(b, k)) return `${at}.${k}: only in ${Object.hasOwn(a, k) ? 'canonical' : 'compact'}`
      const d = diff(a[k], b[k], `${at}.${k}`)
      if (d) return d
    }
    return null
  }
  globalThis.bench = {
    async retain(form) { this.kept = decode(form, JSON.parse(await load(form))) },
    keptEvidence() { return evidence(this.kept) },
    release() { this.kept = null },
    async parity() {
      const [l, c] = await Promise.all(['canonical', 'compact'].map(load))
      const canonical = JSON.parse(l), raw = JSON.parse(c), compact = decode('compact', JSON.parse(c))
      return { mismatch: diff(canonical, compact), raw_wire_differs: diff(JSON.parse(l), raw) !== null,
        canonical: evidence(canonical), compact: evidence(compact) }
    },
    async cpu(iters) {
      const texts = { canonical: await load('canonical'), compact: await load('compact') }
      const out = { canonical: [], compact: [] }
      const warmup = 20
      for (let i = 0; i < warmup + iters; i++) {
        for (const form of i % 2 ? ['compact', 'canonical'] : ['canonical', 'compact']) {
          const t0 = performance.now()
          const page = JSON.parse(texts[form])
          const t1 = performance.now()
          this.sink = decode(form, page)
          const t2 = performance.now()
          if (i >= warmup) out[form].push([t2 - t0, t1 - t0, t2 - t1])
        }
      }
      this.sink = null
      return out
    },
  }
  // Compile and warm both paths so code and shapes land in the baseline.
  for (const form of ['canonical', 'compact']) await bench.retain(form)
  bench.release()
}

function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x').pathname
    // Cross-origin isolation gives performance.now() its finest resolution.
    const send = (code, type, body) => res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store',
      'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' }).end(body)
    const form = FORMS.find(f => url === `/${f}.json`)
    if (form) return send(200, 'application/json', wire[form])
    if (url === '/') return send(200, 'text/html', '<!doctype html><title>quality-heap</title>')
    const file = path.join(root, url)
    if (!url.endsWith('.js') || !file.startsWith(root + path.sep)) return send(404, 'text/plain', 'not found')
    fs.readFile(file, (e, body) => e ? send(404, 'text/plain', 'not found') : send(200, 'text/javascript', body))
  })
  return new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', () => resolve(server)))
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl), pending = new Map()
  let id = 0
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(Error('CDP connect failed')) })
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data), p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result)
  }
  ws.onclose = () => { for (const p of pending.values()) p.reject(Error('CDP connection closed')); pending.clear() }
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params, sessionId }))
  })
  return { send, close: () => ws.close() }
}

// Fresh page per sample, so no form inherits another's heap.
async function withPage(cdp, url, fn) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  try {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    const send = (method, params) => cdp.send(method, params, sessionId)
    const run = async expression => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result.value
    }
    await send('Page.navigate', { url })
    for (let i = 0; !await run(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`).catch(() => false); i++) {
      assert.ok(i < 100, 'page did not load')
      await new Promise(r => setTimeout(r, 50))
    }
    await run(`(${setup})()`)
    const heap = async () => {
      for (let i = 0; i < 3; i++) await send('HeapProfiler.collectGarbage')
      return (await send('Runtime.getHeapUsage')).usedSize
    }
    return await fn({ run, heap })
  } finally { await cdp.send('Target.closeTarget', { targetId }).catch(() => {}) }
}

const median = xs => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const round = x => Math.round(x * 1000) / 1000

// True if p settles within ms.
const within = (p, ms) => {
  let timer
  return Promise.race([p.then(() => true), new Promise(r => { timer = setTimeout(r, ms, false) })]).finally(() => clearTimeout(timer))
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cvd-quality-heap-'))
const errors = []
let server, chrome, closed, cdp
try {
  server = await serve()
  chrome = launchChromium({ bin: process.env.CHROME_BIN || 'chromium', profile })
  // 'close', unlike 'exit', also waits for helpers holding the inherited stderr.
  closed = new Promise(r => chrome.child.once('close', r))
  const { wsUrl, browser } = await chrome.promise
  cdp = await connect(wsUrl)
  const url = `http://127.0.0.1:${server.address().port}/`

  const parity = await withPage(cdp, url, ({ run }) => run('bench.parity()'))
  assert.equal(parity.mismatch, null, `field parity: ${parity.mismatch}`)
  assert.ok(parity.raw_wire_differs, 'fixtures are the same form; nothing was decoded')
  assert.equal(parity.canonical.bars, BARS)
  assert.ok(parity.canonical.quality_bars > 0 && parity.canonical.sources > 0, 'fixture carries no quality evidence')
  assert.deepEqual(parity.compact, parity.canonical)

  const heap = { canonical: [], compact: [] }, residual = { canonical: [], compact: [] }
  for (let rep = 0; rep < REPS; rep++) {
    for (const form of rep % 2 ? [...FORMS].reverse() : FORMS) {
      await withPage(cdp, url, async ({ run, heap: used }) => {
        const before = await used()
        await run(`bench.retain('${form}')`)
        const after = await used()
        // Asked after measuring: the page really was still reachable, evidence intact.
        assert.deepEqual(await run('bench.keptEvidence()'), parity.canonical)
        await run('bench.release()')
        heap[form].push(after - before)
        residual[form].push(await used() - before)
      })
    }
  }
  const cpu = await withPage(cdp, url, ({ run }) => run(`bench.cpu(${ITERS})`))

  const summary = Object.fromEntries(FORMS.map(f => [f, {
    wire_bytes: wire[f].length,
    retained_heap_bytes: median(heap[f]), retained_samples: heap[f],
    residual_after_release_bytes: median(residual[f]),
    parse_decode_ms: round(median(cpu[f].map(x => x[0]))),
    parse_ms: round(median(cpu[f].map(x => x[1]))),
    decode_ms: round(median(cpu[f].map(x => x[2]))),
  }]))
  const ratio = k => round(summary.compact[k] / summary.canonical[k])
  console.log(JSON.stringify({ browser, heap_reps: REPS, cpu_iters: ITERS, parity: 'exact', evidence: parity.canonical, ...summary,
    compact_over_canonical: { wire: ratio('wire_bytes'), retained_heap: ratio('retained_heap_bytes'), parse_decode: ratio('parse_decode_ms') } }, null, 2))
} catch (e) { errors.push(e) }

// Quit cleanly so nothing still writes to the profile when it is removed.
let gone = !chrome
if (chrome && cdp) {
  cdp.send('Browser.close').catch(() => {}) // the socket may drop before the reply
  gone = await within(closed, 10000)
}
if (!gone) {
  await terminateChild(chrome.child)
  gone = await within(closed, 5000)
}
cdp?.close()
server?.closeAllConnections(); server?.close()
if (gone) await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(e => errors.push(e))
else errors.push(Error(`teardown: chromium pid ${chrome.child.pid} or its helpers still running; kept ${profile}`))
// Throwing also ends the process if a stuck browser still holds handles.
if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'benchmark and teardown failed')
