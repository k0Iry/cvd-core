// Paint cost of the assembled app while a user drags and zooms the chart.
// External suite of tests/local-wasm-browser.mjs; run it once per build and
// compare the PAINT_RESULT lines (one per range):
//
//   CVD_LOCAL_SUITE=external CVD_EXTERNAL_SUITE=$PWD/tests/paint-load.browser.mjs \
//   CVD_WASM_DIR=<dir> [CVD_PAINT_WASM=<plugin.wasm>] [CVD_PEERS=1] \
//   [CVD_PAINT_CASE=<label>] [CVD_PAINT_MS=2000] [CVD_PAINT_WIDE=1] \
//   [CVD_PAINT_CROSS=1 [CVD_PAINT_EXPECT_CACHED=1]] [CVD_PAINT_THROTTLE=4] \
//   node tests/local-wasm-browser.mjs
//
// CVD_PAINT_WASM: one bar indicator to draw; without it the bare chart is
// measured. CVD_PEERS=1 adds the public CVD and Flow indicators.
//
// CVD_PAINT_WIDE=1 measures 1200 and 1800 bars instead of 60 and 400, after
// dragging the chart until all synthetic history is loaded. A wide pan can move
// the app's render window, which rewrites every series; seriesWrites and
// windowMoves in the result show when that happened and what it cost.
// CVD_PAINT_CROSS=1 (implies the wide prefill) measures 2400 bars only. Each of
// two cycles zooms out to 2600 bars, zooms in to 2200, then drags right, left and
// back. Every cycle must show bars beyond both ends of a centred 3200-bar render
// window. Whether the app moves its window or keeps more bars is its own choice:
// crossings in the result reports what the moves cost. Each drag starts with two
// small moves that fix where the chart pans from; timings include them.
// CVD_PAINT_EXPECT_CACHED=1 (CROSS only) also fails if any series is rewritten
// with setData during the gestures.
// CVD_PAINT_THROTTLE=4 slows the page's main thread by that factor, in the timed
// pass only. The result carries it as cpuThrottle (1 = off).
//
// The checks cover function only (drawn, enabled, no fault, chart moved);
// timings are reported, never judged. Input is a fixed schedule of real CDP
// mouse events, so two builds get the same load. Canvas calls are counted in a
// second pass because counting them slows drawing down. A plugin the app does
// not admit is reported as PAINT_ADMISSION and nothing is measured. Never
// touches the clipboard or downloads.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const CROSS = process.env.CVD_PAINT_CROSS === '1' ? { cycles: 2, out: 2600, in: 2200, pan: 600, window: 3200 } : null // bars
const EXPECT_CACHED = process.env.CVD_PAINT_EXPECT_CACHED === '1'
const PRIME = 6 // px per primer move; the chart ignores a drag shorter than 5
const WIDE = !!CROSS || process.env.CVD_PAINT_WIDE === '1'
const RANGES = CROSS ? [2400] : WIDE ? [1200, 1800] : [60, 400]
const THROTTLE = Number(process.env.CVD_PAINT_THROTTLE || 1)
const VIEW = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }
const TICK = 16 // ms between input events
const CASE = process.env.CVD_PAINT_CASE || 'unnamed'
const PLUGIN = process.env.CVD_PAINT_WASM ? path.resolve(process.env.CVD_PAINT_WASM) : null
const PEERS = process.env.CVD_PEERS === '1'
const MS = Number(process.env.CVD_PAINT_MS || 2000)
const j = JSON.stringify

// Installed before the app loads. Refuses clipboard writes and downloads, and
// times animation-frame callbacks (the chart library paints in them).
const PROBE = `(() => {
  window.__blocked = []
  const refuse = name => () => { window.__blocked.push(name); return Promise.reject(new DOMException('blocked by test', 'NotAllowedError')) }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: refuse('write'), writeText: refuse('writeText') } })
  document.addEventListener('click', e => { if (e.target.closest?.('a[download]')) { window.__blocked.push('download'); e.preventDefault() } }, true)

  const raf = window.requestAnimationFrame.bind(window), proto = CanvasRenderingContext2D.prototype
  let rec = null, frame = null
  window.requestAnimationFrame = cb => raf(ts => {
    const start = performance.now()
    frame = ts
    try { cb(ts) } finally { frame = null; if (rec) rec.work.set(ts, (rec.work.get(ts) ?? 0) + performance.now() - start) }
  })
  window.__paint = {
    setDataCalls: 0, // since watch(), recording or not
    frames: () => new Promise(r => raf(() => raf(() => r(true)))), // not counted as work
    // Times the data writes of every series, and the draw calls of every custom
    // series added from now on.
    watch(chart) {
      for (const api of new Set(chart.panes().flatMap(p => p.getSeries()).map(s => Object.getPrototypeOf(s)))) for (const op of ['setData', 'update']) {
        const run = api[op]
        api[op] = function (...args) {
          const start = performance.now()
          if (op === 'setData') window.__paint.setDataCalls++
          try { return run.apply(this, args) } finally { rec?.writes.push({ op, frame, at: start - rec.t0, ms: performance.now() - start, points: op === 'setData' ? args[0].length : 1, from: __cvd.window()[0]?.time }) }
        }
      }
      const add = chart.addCustomSeries.bind(chart), seen = new WeakSet()
      chart.addCustomSeries = (view, ...rest) => {
        const make = view.renderer.bind(view)
        view.renderer = () => {
          const r = make()
          if (!seen.has(r)) {
            seen.add(r)
            const draw = r.draw
            r.draw = function (...args) { const start = performance.now(); try { return draw.apply(this, args) } finally { rec?.draws.push(performance.now() - start) } }
          }
          return r
        }
        return add(view, ...rest)
      }
    },
    start(countCalls) {
      const mine = rec = { t0: performance.now(), frames: [], work: new Map(), draws: [], writes: [], from: __cvd.window()[0]?.time, long: [], calls: {}, restore: [] }
      const note = list => { for (const e of list) if (e.startTime + e.duration > mine.t0) mine.long.push(e.duration) }
      mine.observer = new PerformanceObserver(list => note(list.getEntries())); mine.note = note
      mine.observer.observe({ type: 'longtask' })
      if (countCalls) for (const name of Object.getOwnPropertyNames(proto)) {
        const desc = Object.getOwnPropertyDescriptor(proto, name)
        if (name === 'constructor' || typeof desc.value !== 'function') continue
        mine.restore.push([name, desc])
        Object.defineProperty(proto, name, { ...desc, value(...args) { mine.calls[name] = (mine.calls[name] ?? 0) + 1; return desc.value.apply(this, args) } })
      }
      const tick = ts => { if (rec !== mine) return; mine.frames.push(ts); raf(tick) }
      raf(tick)
    },
    async stop() {
      const mine = rec, wall = performance.now() - mine.t0
      await this.frames() // include the last pending paint
      rec = null
      for (const [name, desc] of mine.restore) Object.defineProperty(proto, name, desc)
      await new Promise(r => setTimeout(r, 100)) // long tasks are reported late
      mine.note(mine.observer.takeRecords()); mine.observer.disconnect()
      // A move is the first write after the render window's first bar changed;
      // the other writes of that frame belong to it.
      const moves = []
      let from = mine.from
      for (const w of mine.writes) {
        if (w.from !== from) { from = w.from; moves.push({ frame: w.frame, atMs: w.at, firstBar: __cvd.page.bars.findIndex(b => b.time === from), setData: 0, setDataMs: 0, frameWorkMs: mine.work.get(w.frame) ?? null }) }
        const move = moves.at(-1)
        if (move && w.op === 'setData' && w.frame === move.frame) { move.setData++; move.setDataMs += w.ms }
      }
      return { wall, writes: mine.writes, moves, frames: mine.frames, work: [...mine.work.values()], draws: mine.draws, long: mine.long, calls: mine.calls }
    },
  }
})()`

// What the chart shows now: visible series with a finite value in range.
const SHOWN = `(() => {
  const chart = __cvd.chart, r = chart.timeScale().getVisibleLogicalRange(), panes = chart.panes()
  const finite = v => typeof v === 'number' ? Number.isFinite(v) : !!v && typeof v === 'object' && Object.values(v).some(finite)
  const from = Math.max(0, Math.ceil(r.from)), to = Math.min(__cvd.page.bars.length - 1, Math.floor(r.to)), kinds = {}
  let series = 0, points = 0, candles = 0
  for (const s of panes.flatMap(p => p.getSeries())) {
    if (!s.options().visible) continue
    let n = 0
    for (let i = from; i <= to; i++) { const { time, customValues, ...rest } = s.dataByIndex(i) ?? {}; if (finite(rest)) n++ }
    if (!n) continue
    if (s.seriesType() === 'Candlestick') candles += n
    kinds[s.seriesType()] = (kinds[s.seriesType()] ?? 0) + 1; series++; points += n
  }
  const times = __cvd.page.bars.slice(from, to + 1).map(b => b.time), values = {}
  for (const [key, map] of __cvd.values()) {
    const id = key.slice(0, key.indexOf('/'))
    if (key.endsWith('|source')) values[id] = (values[id] ?? 0) + times.filter(t => finite(map.get(t))).length
  }
  const shot = chart.takeScreenshot(), px = shot.getContext('2d').getImageData(0, 0, shot.width, shot.height).data
  let coloured = 0
  for (let i = 0; i < px.length; i += 4) if (Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) > 40) coloured++
  return { panes: panes.length, series, allSeries: panes.flatMap(p => p.getSeries()).length, kinds, points, candles, coloured, values }
})()`

const round = v => Math.round(v * 100) / 100
function stats(list) {
  const s = [...list].sort((a, b) => a - b), at = q => s.length ? round(s[Math.min(s.length - 1, Math.floor(q * s.length))]) : 0
  return { n: s.length, median: at(0.5), p95: at(0.95), max: at(1), total: round(s.reduce((a, b) => a + b, 0)) }
}

export async function runExternalCases({ call, check, evaluate, waitFor, sleep, click, openMenu, importFile, toggle, settled, control, ds, FILES, reopen, external, consoleErrors, shot }) {
  if (!(MS >= 500 && MS <= 10000)) throw new Error('CVD_PAINT_MS must be 500..10000')
  if (CROSS && MS < 1000) throw new Error('CVD_PAINT_CROSS needs CVD_PAINT_MS of at least 1000')
  if (EXPECT_CACHED && !CROSS) throw new Error('CVD_PAINT_EXPECT_CACHED needs CVD_PAINT_CROSS=1')
  if (!(THROTTLE >= 1 && THROTTLE <= 20)) throw new Error('CVD_PAINT_THROTTLE must be 1..20')
  if (PLUGIN && !fs.existsSync(PLUGIN)) throw new Error('CVD_PAINT_WASM does not exist')
  const frames = () => evaluate('__paint.frames()')
  // filled: every visible slot has a cached bar inside the render window.
  // candles: the candle series itself holds prices at 21 slots across the view.
  const range = () => evaluate(`((r, b, w) => ({ from: r.from, width: r.to - r.from, filled: w[0]?.time <= b[Math.ceil(r.from)]?.time && w.at(-1)?.time >= b[Math.floor(r.to)]?.time,
    candles: __cvd.chart.panes().flatMap(p => p.getSeries()).some(s => s.options().visible && s.seriesType() === 'Candlestick' && Array.from({ length: 21 }, (_, i) => Math.round(Math.ceil(r.from) + (Math.floor(r.to) - Math.ceil(r.from)) * i / 20)).every(i => Number.isFinite(s.dataByIndex(i)?.close))) }))(__cvd.chart.timeScale().getVisibleLogicalRange(), __cvd.page.bars, __cvd.window())`)
  const loaded = () => evaluate('__cvd.page.bars.length')
  const closeMenu = async () => {
    if (await evaluate(`!document.getElementById('plugin-menu').hidden`)) await click('.plugin-menu-trigger')
    await waitFor(`document.getElementById('plugin-menu').hidden`)
  }
  // Older pages shift logical indices, so wait until paging has stopped.
  async function quiet() {
    let last = -1, since = Date.now()
    const deadline = Date.now() + 30000
    while (Date.now() - since < 500) {
      if (Date.now() > deadline) throw new Error('chart did not settle')
      const busy = !(await evaluate(`!!(!__cvd.page.loadingOlder && !__cvd.page.loadingNewer && ${settled})`))
      if (busy || control.history.length !== last) { last = control.history.length; since = Date.now() }
      await sleep(50)
    }
    await frames()
  }

  // Import and enable; returns the plugin id, or null when not admitted.
  async function add(file) {
    const known = await evaluate('[...__cvd.records().keys()]')
    const n = await importFile(file)
    const id = (await evaluate('[...__cvd.records().keys()]')).find(k => !known.includes(k)) ?? null
    let reason = n.kind === 'ok' && id ? null : n.text
    if (!reason) {
      await toggle(id)
      await waitFor(`!!__cvd.compute().fault(${j(id)}) || [...__cvd.values()].some(([k, v]) => k.startsWith(${j(id + '/')}) && v.size > 0)`, 30000).catch(() => {})
      const s = await state(id)
      if (!s.enabled || s.fault || !s.values) reason = j({ ...s, note: await evaluate('__cvd.pluginState()') })
    }
    await closeMenu()
    check(`${path.basename(file, '.wasm')}_admitted`, !reason, reason)
    if (!reason) return id
    console.log('PAINT_ADMISSION ' + j({ case: CASE, file: path.basename(file).slice(0, 80), reason: String(reason).slice(0, 300) }))
    return null
  }
  const state = id => evaluate(`({ enabled: __cvd.records().get(${j(id)})?.enabled === true, fault: __cvd.compute().fault(${j(id)})?.code ?? null, values: [...__cvd.values()].some(([k, v]) => k.startsWith(${j(id + '/')}) && v.size > 0) })`)

  // Middle of the loaded bars, away from both paging edges. Applied twice: the
  // first paint may change the price axis width.
  async function show(bars) {
    for (let i = 0; i < 2; i++) {
      await evaluate(`(() => { const mid = Math.floor(__cvd.page.bars.length / 2); __cvd.chart.timeScale().setVisibleLogicalRange({ from: mid - ${bars / 2}, to: mid + ${bars / 2} }) })()`)
      await frames()
    }
    await quiet()
  }

  // One event per TICK whether or not the page keeps up, as with a real mouse.
  async function paced(count, send) {
    const start = Date.now(), sent = []
    for (let i = 0; i < count; i++) {
      const wait = start + i * TICK - Date.now()
      if (wait > 0) await sleep(wait)
      sent.push(send(i))
    }
    await Promise.all(sent)
  }
  // Same pace with one wheel event in flight: a slow page gets the owed delta
  // in one larger event, so no call depends on the reply to a merged event.
  // The chart ignores the part of one event's delta above 100; max avoids that.
  async function wheel(count, delta, send, max = Infinity) {
    let owed = 0, busy = null, events = 0
    const flush = () => { const d = Math.sign(owed) * Math.min(Math.abs(owed), max); owed -= d; events++; return send(d) }
    await paced(count, i => { owed += typeof delta === 'function' ? delta(i) : delta; if (!busy) busy = flush().finally(() => { busy = null }) })
    await busy
    while (owed) await flush()
    return events
  }

  async function chartCentre() {
    const at = await evaluate(`(() => { const b = document.getElementById('chart').getBoundingClientRect(), w = __cvd.chart.timeScale().width(), x = b.left + w / 2, y = b.top + __cvd.chart.panes()[0].getHeight() / 2
      return { x, y, w, hit: document.getElementById('chart').contains(document.elementFromPoint(x, y)) } })()`)
    if (!at.hit) throw new Error('chart is covered')
    return { ...at, mouse: (type, x, extra) => call('Input.dispatchMouseEvent', { type, x, y: at.y, ...extra }) }
  }
  async function drag({ x: mid, mouse }, dir, span, moves) {
    const x = mid - dir * span / 2
    await mouse('mouseMoved', x, { buttons: 0 })
    await mouse('mousePressed', x, { button: 'left', buttons: 1, clickCount: 1 })
    await paced(moves, i => mouse('mouseMoved', x + dir * span * (i + 1) / moves, { button: 'left', buttons: 1 }))
    await mouse('mouseReleased', x + dir * span, { button: 'left', buttons: 0, clickCount: 1 })
    await frames()
  }
  // CVD_PAINT_CROSS drag. The chart pans from the first move it receives, not
  // from the press, and a busy page merges queued moves into one: the distance
  // lost would depend on how slow the build is. So two small real moves come
  // first, each delivered before the next is sent: the first sets the origin,
  // the second starts the pan. The rest is paced and ends `span` past the origin.
  async function primedDrag({ x: mid, mouse }, dir, span, moves) {
    const origin = mid - dir * span / 2, held = { button: 'left', buttons: 1 }
    await mouse('mouseMoved', origin - dir * PRIME, { buttons: 0 })
    await mouse('mousePressed', origin - dir * PRIME, { ...held, clickCount: 1 })
    await mouse('mouseMoved', origin, held)
    await mouse('mouseMoved', origin + dir * PRIME, held)
    await frames()
    await paced(moves, i => mouse('mouseMoved', origin + dir * (PRIME + (span - PRIME) * (i + 1) / moves), held))
    await mouse('mouseReleased', origin + dir * span, { button: 'left', buttons: 0, clickCount: 1 })
    await frames()
  }
  // Drag right, as a user does, until the app has paged in all history. No older
  // page can then arrive during a measurement.
  async function prefill() {
    const total = ds().length
    for (let i = 0; i < 20 && await loaded() < total; i++) {
      const at = await chartCentre()
      await drag(at, 1, at.w * 0.8, 20)
      await quiet()
    }
    const bars = await loaded()
    check('paint_history_prefilled', bars >= total, `${bars}/${total}`)
  }

  // Drag right, drag back, zoom in, zoom out.
  async function interact() {
    const at = await chartCentre(), { mouse } = at
    const moves = Math.round(MS * 0.35 / TICK), wheels = Math.round(MS * 0.15 / TICK), span = at.w * 0.4
    const seen = [await range()]
    for (const dir of [1, -1]) { await drag(at, dir, span, moves); seen.push(await range()) }
    let wheelEvents = 0
    for (const delta of [-20, 20]) {
      wheelEvents += await wheel(wheels, delta, deltaY => mouse('mouseWheel', at.x, { deltaX: 0, deltaY }))
      await frames(); seen.push(await range())
    }
    return { seen, inputs: { drags: 2, moves: 2 * moves, wheelTicks: 2 * wheels, wheelEvents },
      moved: { dragRight: round(seen[0].from - seen[1].from), dragLeft: round(seen[2].from - seen[1].from), zoomIn: round(seen[2].width - seen[3].width), zoomOut: round(seen[4].width - seen[3].width) } }
  }
  // CVD_PAINT_CROSS: the same distances whatever CVD_PAINT_MS is.
  async function interactCross(bars) {
    const at = await chartCentre(), share = f => Math.max(2, Math.round(MS / CROSS.cycles * f / TICK))
    const wheels = share(0.15), seen = [await range()], moved = {}, inputs = { drags: 0, moves: 0, primerMoves: 0, wheelTicks: 0, wheelEvents: 0 }
    const note = async (name, distance) => {
      seen.push(await range())
      const d = round(distance(seen.at(-2), seen.at(-1)))
      moved[name] = Math.min(moved[name] ?? d, d) // the smallest of all cycles
    }
    let width = bars
    for (let cycle = 0; cycle < CROSS.cycles; cycle++) {
      for (const [name, to, sign] of [['zoomOut', CROSS.out, 1], ['zoomIn', CROSS.in, -1]]) {
        // A wheel delta of d changes the bar spacing by d / 1000. Whole deltas that
        // add up to the total, so rounding does not depend on the number of ticks.
        const total = 1000 * wheels * (1 - (width / to) ** (1 / wheels)), upTo = i => Math.round(total * i / wheels)
        const delta = i => upTo(i + 1) - upTo(i)
        inputs.wheelEvents += await wheel(wheels, delta, deltaY => at.mouse('mouseWheel', at.x, { deltaX: 0, deltaY }), 100)
        inputs.wheelTicks += wheels; width = to
        await frames(); await note(name, (a, b) => sign * (b.width - a.width))
      }
      for (const [name, dir, pans] of [['dragRight', 1, 1], ['dragLeft', -1, 2], ['dragRight', 1, 1]]) {
        const moves = share(0.175 * pans)
        await primedDrag(at, dir, pans * CROSS.pan * at.w / CROSS.in, moves)
        inputs.drags++; inputs.moves += moves; inputs.primerMoves += 2
        await note(name, (a, b) => dir * (a.from - b.from))
      }
    }
    return { seen, inputs, moved }
  }
  async function pass(bars, countCalls) {
    await show(bars)
    const pages = control.history.length, before = await loaded(), slow = !countCalls && THROTTLE > 1
    let input, raw
    try {
      if (slow) await call('Emulation.setCPUThrottlingRate', { rate: THROTTLE })
      await evaluate(`__paint.start(${countCalls})`)
      input = CROSS ? await interactCross(bars) : await interact()
      raw = await evaluate('__paint.stop()')
    } finally {
      if (slow) await call('Emulation.setCPUThrottlingRate', { rate: 1 })
    }
    return { ...input, raw, historyRequests: control.history.length - pages, loaded: [before, await loaded()] }
  }

  let probe
  try {
    probe = (await call('Page.addScriptToEvaluateOnNewDocument', { source: PROBE })).identifier
    await call('Page.setDownloadBehavior', { behavior: 'deny' })
    await call('Emulation.setDeviceMetricsOverride', VIEW)
    await call('Emulation.setFocusEmulationEnabled', { enabled: true })
    await call('Page.bringToFront')
    await reopen()
    await evaluate('__paint.watch(__cvd.chart)')
    await quiet()
    if (WIDE) await prefill()
    await show(RANGES[0])
    const bare = await evaluate(SHOWN)

    const ids = []
    for (const file of [...(PLUGIN ? [PLUGIN] : []), ...(PEERS ? [FILES.cvd, FILES.flow] : [])]) {
      const id = await add(file)
      if (!id) return
      ids.push(id)
    }
    const sha = PLUGIN && crypto.createHash('sha256').update(fs.readFileSync(PLUGIN)).digest('hex').slice(0, 12)

    for (const bars of RANGES) {
      const name = `paint_${bars}`
      await show(bars)
      const shown = await evaluate(SHOWN)
      check(`${name}_foreground`, await evaluate(`document.visibilityState === 'visible' && !document.hidden`))
      check(`${name}_rendered`, shown.candles >= bars * 0.9 && shown.coloured > 0 && ids.every(id => shown.values[id] > 0) && (!ids.length || shown.series > bare.series), j({ shown, bare: bare.series }))
      await shot(`${name}`)

      const timed = await pass(bars, false), counted = await pass(bars, true)
      for (const [label, p] of [['timed', timed], ['counted', counted]]) {
        check(`${name}_${label}_chart_moved`, Object.values(p.moved).every(v => v > bars * 0.05), j(p.moved))
        check(`${name}_${label}_frames_recorded`, p.raw.frames.length > 2 && p.raw.work.length > 0, j([p.raw.frames.length, p.raw.work.length]))
        if (!WIDE) continue
        check(`${name}_${label}_width_achieved`, Math.abs(p.seen[0].width - bars) <= 1, j({ requested: bars, achieved: p.seen[0].width }))
        check(`${name}_${label}_data_stable`, p.loaded[0] === p.loaded[1] && p.seen.every(r => r.filled), j({ loaded: p.loaded, seen: p.seen }))
      }
      if (CROSS) for (const [label, p] of [['timed', timed], ['counted', counted]]) {
        const widths = p.seen.slice(1).map(r => r.width), zooms = Array.from({ length: CROSS.cycles }, (_, c) => [widths[5 * c], widths[5 * c + 1]])
        check(`${name}_${label}_zoom_widths_achieved`, zooms.every(([out, into]) => Math.abs(out / CROSS.out - 1) <= 0.02 && Math.abs(into / CROSS.in - 1) <= 0.02), j(zooms))
        // Per cycle: the view after zooming in and after each drag (right, left, right).
        const mid = p.seen[0].from + p.seen[0].width / 2, half = CROSS.window / 2
        const cycles = Array.from({ length: CROSS.cycles }, (_, c) => {
          const views = p.seen.slice(5 * c + 2, 5 * c + 6)
          return { from: round(Math.min(...views.map(r => r.from)) - mid), to: round(Math.max(...views.map(r => r.from + r.width)) - mid),
            pans: views.slice(1).map((r, i) => round(views[i].from - r.from)), candles: views.every(r => r.filled && r.candles) }
        })
        check(`${name}_${label}_panned_past_window`, cycles.every(c => c.from < -half && c.to > half && c.candles &&
          c.pans.length === 3 && [1, -2, 1].every((n, i) => c.pans[i] / (n * CROSS.pan) >= 0.9)), j(cycles))
        if (EXPECT_CACHED) {
          const rewrites = p.raw.writes.filter(w => w.op === 'setData').length, hooked = await evaluate('__paint.setDataCalls')
          check(`${name}_${label}_no_setdata`, hooked > 0 && rewrites === 0, j({ rewrites, hooked, windowMoves: p.raw.moves.length }))
        }
      }
      const states = await Promise.all(ids.map(state)), after = await evaluate(SHOWN)
      check(`${name}_plugins_enabled_without_fault`, states.every(s => s.enabled && !s.fault && s.values), j(states))
      check(`${name}_still_rendered`, after.coloured > 0 && ids.every(id => after.values[id] > 0) && (!ids.length || after.series > bare.series), j(after))

      const gaps = timed.raw.frames.slice(1).map((t, i) => t - timed.raw.frames[i]), { n, ...gap } = stats(gaps)
      const { calls } = counted.raw, writes = op => timed.raw.writes.filter(w => w.op === op)
      console.log('PAINT_RESULT ' + j({
        case: CASE, bars, plugin: PLUGIN && path.basename(PLUGIN), sha256: sha, plugins: ids,
        cpuThrottle: THROTTLE, loadedBars: timed.loaded[1],
        logicalWidth: { requested: bars, achieved: round(timed.seen[0].width), afterEachGesture: timed.seen.slice(1).map(r => round(r.width)) },
        wallMs: round(timed.raw.wall), inputs: timed.inputs, moved: timed.moved, historyRequests: timed.historyRequests,
        rafGapMs: { frames: n, over50: gaps.filter(g => g > 50).length, ...gap },
        longTaskMs: stats(timed.raw.long), frameWorkMs: stats(timed.raw.work), customDrawMs: stats(timed.raw.draws),
        seriesWrites: { setDataMs: stats(writes('setData').map(w => w.ms)), setDataPoints: writes('setData').reduce((a, w) => a + w.points, 0), updateMs: stats(writes('update').map(w => w.ms)) },
        windowMoves: timed.raw.moves.map(({ frame, ...m }) => ({ ...m, atMs: round(m.atMs), setDataMs: round(m.setDataMs), frameWorkMs: m.frameWorkMs === null ? null : round(m.frameWorkMs) })),
        ...(CROSS && { crossings: { cycles: CROSS.cycles, windowMoves: timed.raw.moves.length, setData: timed.raw.moves.reduce((a, m) => a + m.setData, 0), setDataMs: round(timed.raw.moves.reduce((a, m) => a + m.setDataMs, 0)), frameWorkMs: stats(timed.raw.moves.map(m => m.frameWorkMs ?? 0)) } }),
        series: { panes: shown.panes, all: shown.allSeries, drawn: shown.series, kinds: shown.kinds, points: shown.points },
        canvas: { paints: counted.raw.work.length, calls: Object.values(calls).reduce((a, b) => a + b, 0), byMethod: Object.fromEntries(Object.entries(calls).sort((a, b) => b[1] - a[1])) },
        browser: await evaluate(`navigator.userAgent.match(/Chrom\\w*\\/[\\d.]+/)?.[0] ?? ''`),
      }))
    }
    check('no_clipboard_or_download', (await evaluate('window.__blocked.length')) === 0)
    check('no_upload_requests', control.uploads.length === 0, control.uploads.join(','))
    check('no_external_network', external.length === 0, external.join(','))
    check('no_page_exceptions', consoleErrors.length === 0, consoleErrors.join('\n'))
  } finally {
    if (probe) await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: probe }).catch(() => {})
  }
}
