// Readable chart presentation with ordinary data, on the assembled app with
// the real chart library: long file names in the import notice, several
// indicator panes, and the price scale when an overlay is far from the candles.
// External suite of tests/local-wasm-browser.mjs:
//
//   CVD_LOCAL_SUITE=external CVD_EXTERNAL_SUITE=$PWD/tests/display-budget.browser.mjs \
//   CVD_WASM_DIR=<dir> node tests/local-wasm-browser.mjs
//
// Overlays come from the public sample indicator (SMA, high/low band, rolling
// extremes; length 20). A 10x split in the bars leaves its first 19 values
// after the split at the old price, as a real split does. Never touches the
// clipboard or downloads. Writes screenshots and display-budget.json to
// CVD_LOCAL_OUT.
import fs from 'node:fs'
import path from 'node:path'

const VIEWS = [
  { name: 'narrow-390x844', width: 390, height: 844, mobile: true },
  { name: 'desktop-1440x900', width: 1440, height: 900, mobile: false },
]
const SAMPLE = 'sample.channel', LENGTH = 20
// Scale policy: an overlay may widen each side by about one visible candle
// span, so candles keep about a third of the height they have on their own.
const MAX_PAD = 1.1, MIN_SHARE = 0.95 / 3
const PRICES = ['price_close', 'po', 'ph', 'pl', 'apc', 'apo', 'aph', 'apl']
const LONG_NAME = 'cumulative-volume-delta-and-flow-for-binance-and-coinbase-spot-markets-'.repeat(3).slice(0, 200)
const j = JSON.stringify

// Prices are a tenth of the original between the two splits.
function applySplits(rows) {
  const down = rows.length - 700, up = rows.length - 350
  for (let i = down; i < up; i++) rows[i] = { ...rows[i], ...Object.fromEntries(PRICES.map(k => [k, rows[i][k] / 10])) }
  return { down, up }
}
// First 30-bar window before the splits where the 20-bar band leaves the
// candles by about half their span on one side.
function nearWindow(rows, side) {
  const max = (from, to, key) => Math.max(...rows.slice(from, to + 1).map(b => side * b[key]))
  const [outer, inner] = side > 0 ? ['ph', 'pl'] : ['pl', 'ph']
  for (let from = rows.length - 1400; from < rows.length - 800; from++) {
    const to = from + 29, edge = max(from, to, outer)
    const span = edge + Math.max(...rows.slice(from, to + 1).map(b => -side * b[inner]))
    const ratio = (max(from - LENGTH + 1, to, outer) - edge) / span
    if (ratio > 0.4 && ratio < 0.6) return { from, to }
  }
  throw new Error('fixture has no near-level window')
}

// Before any interaction: record and refuse clipboard writes and downloads,
// and record the layout of every import notice, including the short busy one.
const GUARD = `(() => {
  window.__blocked = []
  const refuse = name => () => { window.__blocked.push(name); return Promise.reject(new DOMException('blocked by test', 'NotAllowedError')) }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: refuse('write'), writeText: refuse('writeText') } })
  document.addEventListener('click', e => { if (e.target.closest?.('a[download]')) { window.__blocked.push('download'); e.preventDefault() } }, true)
  window.__noticeLayout = () => {
    const menu = document.getElementById('plugin-menu'), note = menu.querySelector('.plugin-menu-notice'), btn = menu.querySelector('.plugin-import-btn')
    if (!note?.textContent || !btn) return null
    const m = menu.getBoundingClientRect(), n = note.getBoundingClientRect(), b = btn.getBoundingClientRect()
    const inside = (a, o) => a.left >= o.left - 0.5 && a.right <= o.right + 0.5 && a.top >= o.top - 0.5 && a.bottom <= o.bottom + 0.5
    return { text: note.textContent, notice: [n.width, n.height], menu: [m.width, m.height],
      fits: inside(n, m) && inside(b, m) && inside(m, { left: 0, top: 0, right: innerWidth, bottom: innerHeight }) &&
        note.scrollWidth <= note.clientWidth && menu.scrollWidth <= menu.clientWidth,
      hit: btn.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) }
  }
  document.addEventListener('DOMContentLoaded', () => {
    window.__notices = []
    new MutationObserver(() => { const n = window.__noticeLayout(); if (n) window.__notices.push(n) })
      .observe(document.getElementById('plugin-menu'), { childList: true, characterData: true, subtree: true })
  })
})()`

// The price pane as drawn. \`frac\` holds the heights at which candles alone
// touch the autoscaled range, so \`reach\` is the range the scale covers now.
const measure = frac => `(() => {
  const chart = __cvd.chart, pane = chart.panes()[0], height = pane.getHeight(), r = chart.timeScale().getVisibleLogicalRange()
  const price = pane.getSeries().find(s => s.seriesType() === 'Candlestick'), frac = ${j(frac)}
  const values = key => __cvd.values().get('${SAMPLE}/' + key + '|source')
  let hi = -Infinity, lo = Infinity, count = 0, up = -Infinity, down = Infinity
  for (let i = Math.floor(r.from); i <= Math.ceil(r.to); i++) {
    const c = price.dataByIndex(i); if (!c) continue
    hi = Math.max(hi, c.high); lo = Math.min(lo, c.low); count++
    const band = values('channel')?.get(c.time)
    for (const v of [values('sma')?.get(c.time), band?.upper, band?.lower, ...(values('extremes')?.get(c.time) ?? [])])
      if (Number.isFinite(v)) { up = Math.max(up, v); down = Math.min(down, v) }
  }
  const y = v => price.priceToCoordinate(v), span = hi - lo, top = y(hi), bottom = y(lo)
  return { from: r.from, to: r.to, count, hi, lo, span, height, top, bottom, share: (bottom - top) / height,
    levels: Number.isFinite(up) ? { up: (up - hi) / span, down: (lo - down) / span, top: y(up), bottom: y(down) } : null,
    reach: frac && { up: (price.coordinateToPrice(frac.top * height) - hi) / span, down: (lo - price.coordinateToPrice(frac.bottom * height)) / span },
    sameAxis: pane.getSeries().every(s => s.priceToCoordinate(lo) === null || Math.abs(s.priceToCoordinate(lo) - bottom) < 0.01) }
})()`

export async function runExternalCases({ call, check, evaluate, waitFor, sleep, click, openMenu, importFile, toggle, settled, control, ds, FILES, reopen, external, consoleErrors, shot, OUT }) {
  const metrics = {}
  const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
  const closeMenu = async () => {
    if (await evaluate(`!document.getElementById('plugin-menu').hidden`)) await click('.plugin-menu-trigger')
    await waitFor(`document.getElementById('plugin-menu').hidden`)
  }
  // Warm-up pages shift logical indices, so wait until paging has stopped.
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
  async function enable(id, on) {
    if (await evaluate(`__cvd.records().get(${j(id)}).enabled`) !== on) await toggle(id)
    await closeMenu()
    if (on) await waitFor(`[...__cvd.values()].some(([k, v]) => k.startsWith(${j(id + '/')}) && v.size > 0)`, 30000)
    await quiet()
  }
  async function checkOverflow(name) {
    const o = await evaluate(`(() => { const chart = document.getElementById('chart').getBoundingClientRect()
      return { inner: innerWidth, wide: [document.documentElement, document.body, document.getElementById('wrap')].filter(e => e.scrollWidth > e.clientWidth).map(e => e.id || e.tagName),
        out: [...document.querySelectorAll('#chart, #chart canvas, .pane-label')].filter(e => { const b = e.getBoundingClientRect(); return b.left < chart.left - 0.5 || b.right > Math.min(innerWidth, chart.right) + 0.5 }).map(e => e.className || e.tagName) } })()`)
    check(name, !o.wide.length && !o.out.length, j(o))
  }

  // ---------------------------------------------------------- long file names
  const alias = path.join(OUT, LONG_NAME + '.wasm'), notes = path.join(OUT, LONG_NAME + '.txt')
  fs.copyFileSync(FILES.cvd, alias); fs.writeFileSync(notes, 'release notes')
  async function noticeCase(v, m, first) {
    await evaluate('window.__notices = []')
    let n = await importFile(notes)
    check(`${v.name}_wrong_file_explained`, n.kind === 'error' && /only \.wasm/.test(n.text), j(n))
    await frames()
    // The reason must be readable next to a long name, not cut off by it.
    const reason = await evaluate(`(() => { const note = document.querySelector('.plugin-menu-notice'), walk = document.createTreeWalker(note, NodeFilter.SHOW_TEXT)
      for (let t; (t = walk.nextNode());) { const i = t.data.indexOf('only .wasm'); if (i < 0) continue
        const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + 10); const b = r.getBoundingClientRect()
        return note.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) }
      return false })()`)
    check(`${v.name}_reason_visible_after_long_name`, reason)
    await shot(`notice-${v.name}`)
    n = await importFile(alias)
    check(`${v.name}_long_name_imports`, n.kind === (first ? 'ok' : 'info'), j(n))
    await frames()
    const seen = [...await evaluate('window.__notices'), await evaluate('window.__noticeLayout()')]
    const head = LONG_NAME.slice(0, 24)
    check(`${v.name}_long_name_shown`, ['.txt', '.wasm'].every((_, i) => seen.some(s => s.text.includes(head) && /^Checking/.test(s.text) === !!i)), j(seen.map(s => s.text.slice(0, 60))))
    check(`${v.name}_notices_fit_menu`, seen.every(s => s.fits && s.hit), j(seen.filter(s => !s.fits || !s.hit)))
    m.notice = seen.reduce((a, s) => s.notice[1] > a.notice[1] ? s : a)
    await closeMenu()
  }

  // ---------------------------------------------------------- several panes
  async function paneCase(v, m) {
    const p = await evaluate(`(() => { const chart = document.getElementById('chart').getBoundingClientRect(); let top = chart.top
      const panes = __cvd.chart.panes().map(x => { const h = x.getHeight(), at = top; top += h; return { top: at, height: h, series: x.getSeries().length } })
      return { panes, labels: [...document.querySelectorAll('.pane-label')].map(e => { const b = e.getBoundingClientRect(); return { text: e.textContent, top: b.top, bottom: b.bottom } }) } })()`)
    m.panes = p.panes.map(x => x.height)
    check(`${v.name}_one_label_per_pane`, p.panes.length >= 4 && p.labels.length === p.panes.length && p.panes.every(x => x.series > 0), j(p))
    check(`${v.name}_labels_stay_in_their_pane`, p.labels.every((l, i) => l.top >= p.panes[i].top - 1 && l.top < p.panes[i].top + p.panes[i].height && (i === 0 || l.top >= p.labels[i - 1].bottom)), j(p))
    check(`${v.name}_price_pane_is_largest`, p.panes.every((x, i) => i === 0 || (x.height >= 29 && x.height < p.panes[0].height)), j(m.panes))
    await checkOverflow(`${v.name}_panes_no_horizontal_overflow`)

    // A grouped pane draws one bar output at a time; its select switches them.
    const group = await evaluate(`(() => { const s = document.querySelector('.plugin-pane-label select'); if (!s) return null
      const b = s.getBoundingClientRect(), hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === s
      const shown = () => [...s.options].filter(o => __cvd.renderers().get(o.value).seriesHandle().options().visible).map(o => o.value)
      const old = s.value, next = [...s.options].find(o => o.value !== old).value, before = shown()
      s.value = next; s.dispatchEvent(new Event('change')); const after = shown()
      s.value = old; s.dispatchEvent(new Event('change')); return { hit, old, next, before, after, back: shown() } })()`)
    check(`${v.name}_grouped_pane_switches_output`, !!group && group.hit && j([group.before, group.after, group.back]) === j([[group.old], [group.next], [group.old]]), j(group))
    await shot(`panes-${v.name}`)
  }

  // ---------------------------------------------------------- price scale
  const rows = ds(), { down, up } = applySplits(rows)
  const WINDOWS = {
    far_above: { from: down + 1, to: down + 60 },
    far_below: { from: up + 1, to: up + 60 },
    near_above: nearWindow(rows, 1),
    near_below: nearWindow(rows, -1),
    across_split: { from: down - 30, to: down + 29 },
  }
  // Applied twice: the first paint may change the price axis width.
  async function show({ from, to }) {
    for (let i = 0; i < 2; i++) {
      await evaluate(`(() => { const at = t => __cvd.page.bars.findIndex(b => b.time === t); __cvd.chart.timeScale().setVisibleLogicalRange({ from: at(${rows[from].time}), to: at(${rows[to].time}) }) })()`)
      await frames()
    }
  }
  const pricePane = () => evaluate(`__cvd.chart.panes()[0].getSeries().filter(s => s.options().visible).map(s => ({ type: s.seriesType(), last: s.options().lastValueVisible, data: JSON.stringify(s.data()) }))`)
  const candles = series => series.find(s => s.type === 'Candlestick').data
  const readable = (got, share) => got.share >= share * MIN_SHARE && got.top >= 0 && got.bottom <= got.height &&
    [got.reach.up, got.reach.down].every(pad => pad >= -0.02 && pad <= MAX_PAD)

  async function scaleCase(v, m) {
    await enable(SAMPLE, false)
    const alone = {}
    for (const [name, w] of Object.entries(WINDOWS)) { await show(w); alone[name] = await evaluate(measure(null)) }
    const base = alone.far_above, frac = { top: base.top / base.height, bottom: base.bottom / base.height }
    check(`${v.name}_candles_alone_fill_pane`, Object.values(alone).every(a => a.count >= 30 && a.levels === null && a.share > 0.5 && Math.abs(a.share - base.share) < 0.02), j(alone))
    const before = await pricePane()

    await enable(SAMPLE, true)
    const drawn = await pricePane()
    const got = {}
    for (const [name, w] of Object.entries(WINDOWS)) {
      await show(w); got[name] = await evaluate(measure(frac))
      await shot(`scale-${v.name}-${name}`)
    }
    m.scale = Object.fromEntries(Object.entries(got).map(([k, g]) => [k, { alone: alone[k].share, share: g.share, pad: g.reach, levels: g.levels }]))
    for (const [name, side] of [['far_above', 'up'], ['far_below', 'down']]) {
      const g = got[name]
      check(`${v.name}_${name}_levels_are_far`, g.levels[side] > 5, j(g))
      check(`${v.name}_${name}_candles_stay_readable`, readable(g, alone[name].share), j({ alone: alone[name].share, ...g }))
    }
    for (const [name, side, edge] of [['near_above', 'up', 'top'], ['near_below', 'down', 'bottom']]) {
      const g = got[name]
      check(`${v.name}_${name}_levels_widen_scale`, g.levels[side] > 0.3 && g.levels[side] < 0.7 && g.reach[side] >= g.levels[side] - 0.05 &&
        g.levels[edge] >= 0 && g.levels[edge] <= g.height && readable(g, alone[name].share), j({ alone: alone[name].share, ...g }))
    }
    check(`${v.name}_across_split_shows_all_candles`, got.across_split.hi > 5 * got.across_split.lo && readable(got.across_split, alone.across_split.share), j(got.across_split))
    check(`${v.name}_overlays_share_price_axis`, Object.values(got).every(g => g.sameAxis))

    // Drag back in time with far levels in view: readable at every step.
    await show({ from: down + 8, to: down + 67 })
    const start = await evaluate(measure(frac)), steps = []
    const at = await evaluate(`(() => { const b = document.getElementById('chart').getBoundingClientRect(), t = __cvd.chart.timeScale(); return { x: b.left + t.width() / 3, y: b.top + __cvd.chart.panes()[0].getHeight() / 2, bar: t.width() / 60 } })()`)
    const mouse = (type, x, buttons) => call('Input.dispatchMouseEvent', { type, x, y: at.y, buttons, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) })
    await mouse('mouseMoved', at.x, 0); await mouse('mousePressed', at.x, 1)
    for (let i = 1; i <= 6; i++) { await mouse('mouseMoved', at.x + i * at.bar, 1); await frames(); steps.push(await evaluate(measure(frac))) }
    await mouse('mouseReleased', at.x + 6 * at.bar, 0); await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }); await frames()
    steps.push(await evaluate(measure(frac)))
    check(`${v.name}_drag_moves_chart`, start.from - steps.at(-1).from > 3, j([start.from, ...steps.map(s => s.from)]))
    check(`${v.name}_drag_keeps_candles_readable`, steps.every(s => s.levels.up > 5 && readable(s, base.share)), j(steps.map(s => [s.share, s.reach])))
    m.pan = steps.map(s => s.share)

    // Scaling must not drop or alter anything that is drawn.
    const after = await pricePane()
    const sma = JSON.parse(await evaluate(`JSON.stringify({ drawn: __cvd.renderers().get('${SAMPLE}/sma').seriesHandle().data().filter(p => p.value !== undefined).map(p => [p.time, p.value]), values: __cvd.page.bars.map(b => [b.time, __cvd.values().get('${SAMPLE}/sma|source').get(b.time)]).filter(p => typeof p[1] === 'number') })`))
    check(`${v.name}_series_data_unchanged`, candles(drawn) === candles(before) && j(after) === j(drawn), j(after.map(s => [s.type, s.data.length])))
    check(`${v.name}_far_values_kept_exactly`, sma.drawn.length > 1000 && j(sma.drawn) === j(sma.values), `${sma.drawn.length}/${sma.values.length}`)
    check(`${v.name}_last_value_markers_kept`, after.filter(s => s.last && s.type !== 'Candlestick').length === 3, j(after.map(s => [s.type, s.last]))) // SMA and two extremes
    await checkOverflow(`${v.name}_scale_no_horizontal_overflow`)

    await enable(SAMPLE, false); await show(WINDOWS.far_above)
    const again = await evaluate(measure(frac))
    check(`${v.name}_disable_restores_candle_scale`, Math.abs(again.share - base.share) < 0.01 && candles(await pricePane()) === candles(before), j({ base, again }))
    await enable(SAMPLE, true)
  }

  let guard
  try {
    guard = (await call('Page.addScriptToEvaluateOnNewDocument', { source: GUARD })).identifier
    await call('Page.setDownloadBehavior', { behavior: 'deny' })
    for (const [i, v] of VIEWS.entries()) {
      const m = metrics[v.name] = {}
      await call('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: 1, mobile: v.mobile })
      await reopen()
      await noticeCase(v, m, i === 0)
      if (i === 0) for (const file of [FILES.flow, FILES.sample]) { const n = await importFile(file); check(`${path.basename(file, '.wasm')}_imported`, n.kind === 'ok', j(n)) }
      for (const id of await evaluate('[...__cvd.records().keys()]')) await enable(id, true)
      await paneCase(v, m)
      await scaleCase(v, m)
      check(`${v.name}_no_clipboard_or_download`, (await evaluate('window.__blocked.length')) === 0)
    }
    check('no_upload_requests', control.uploads.length === 0, control.uploads.join(','))
    check('no_external_network', external.length === 0, external.join(','))
    check('no_page_exceptions', consoleErrors.length === 0, consoleErrors.join('\n'))
  } finally {
    fs.writeFileSync(path.join(OUT, 'display-budget.json'), JSON.stringify(metrics, null, 2))
    if (guard) await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: guard }).catch(() => {})
  }
}
