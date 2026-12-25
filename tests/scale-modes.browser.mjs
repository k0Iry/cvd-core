// Price scale modes on the assembled app with the real chart library.
// External suite of tests/local-wasm-browser.mjs:
//
//   CVD_LOCAL_SUITE=external CVD_EXTERNAL_SUITE=$PWD/tests/scale-modes.browser.mjs \
//   CVD_DEMO_WASM=<chart_vocab_demo.wasm> CVD_WASM_DIR=<dir> node tests/local-wasm-browser.mjs
//
// Overlays come from the public sample indicator (length 20). A price jump in
// the bars leaves its first 19 values at the old level, about four candle spans
// away: past the balanced reach (1), inside the fit reach (8). A 10x split puts
// them past both. Never touches the clipboard or downloads. Writes screenshots
// and scale-modes.json to CVD_LOCAL_OUT.
import fs from 'node:fs'
import path from 'node:path'

const VIEWS = [
  { name: 'narrow-390x844', width: 390, height: 844, mobile: true },
  { name: 'desktop-1440x900', width: 1440, height: 900, mobile: false },
]
const SAMPLE = 'sample.channel', DEMO = 'anchor_demo', LENGTH = 20, DISTANCE = 4
const REACH = { balanced: 1, fit: 8, price: 0 }, MODES = Object.keys(REACH)
const PRICES = ['price_close', 'po', 'ph', 'pl', 'apc', 'apo', 'aph', 'apl']
const SELECT = '#price-scale-mode', EPS = 0.02
const j = JSON.stringify, near = (a, b, eps = EPS) => Math.abs(a - b) <= eps

// Moves prices down at `a` and up at `b` so old levels sit DISTANCE candle
// spans from the next 60 bars, then divides everything from `c` on by ten.
function applyJumps(rows) {
  const a = rows.length - 900, b = rows.length - 600, c = rows.length - 300
  const jump = (at, side) => { // side 1: old highs above, -1: old lows below
    const now = rows.slice(at + 1, at + 61), old = rows.slice(at + 2 - LENGTH, at)
    const hi = Math.max(...now.map(r => r.ph)), lo = Math.min(...now.map(r => r.pl)), span = hi - lo
    return side > 0 ? DISTANCE * span + hi - Math.max(...old.map(r => r.ph)) : DISTANCE * span - lo + Math.min(...old.map(r => r.pl))
  }
  const down = jump(a, 1), up = jump(b, -1)
  for (let i = a; i < rows.length; i++) {
    const move = v => (v - down + (i >= b ? up : 0)) / (i >= c ? 10 : 1)
    rows[i] = { ...rows[i], ...Object.fromEntries(PRICES.map(k => [k, move(rows[i][k])])) }
  }
  return Object.fromEntries([['above', a], ['below', b], ['far', c]].map(([k, at]) => [k, { from: rows[at + 1].time, to: rows[at + 60].time }]))
}

// Installed before any page script: record and refuse clipboard and downloads.
const GUARD = `(() => {
  window.__blocked = []
  const refuse = name => () => { window.__blocked.push(name); return Promise.reject(new DOMException('blocked by test', 'NotAllowedError')) }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: refuse('write'), writeText: refuse('writeText') } })
  document.addEventListener('click', e => { if (e.target.closest?.('a[download]')) { window.__blocked.push('download'); e.preventDefault() } }, true)
})()`

// Price pane now: `range` is the scale's own range and `reach` how far it goes
// past the visible candles, in candle spans. `levels` is the same for overlays.
const MEASURE = `(() => {
  const chart = __cvd.chart, pane = chart.panes()[0], ts = chart.timeScale(), r = ts.getVisibleLogicalRange()
  const price = pane.getSeries().find(s => s.seriesType() === 'Candlestick'), scale = price.priceScale(), range = scale.getVisibleRange()
  const values = key => __cvd.values().get('${SAMPLE}/' + key + '|source')
  let hi = -Infinity, lo = Infinity, up = -Infinity, down = Infinity, count = 0
  for (let i = Math.floor(r.from); i <= Math.ceil(r.to); i++) {
    const c = price.dataByIndex(i); if (!c) continue
    hi = Math.max(hi, c.high); lo = Math.min(lo, c.low); count++
    const band = values('channel')?.get(c.time)
    for (const v of [values('sma')?.get(c.time), band?.upper, band?.lower, ...(values('extremes')?.get(c.time) ?? [])])
      if (Number.isFinite(v)) { up = Math.max(up, v); down = Math.min(down, v) }
  }
  const y = v => price.priceToCoordinate(v), span = hi - lo, height = pane.getHeight()
  return { count, height, range, auto: scale.options().autoScale, top: y(hi), bottom: y(lo), share: (y(lo) - y(hi)) / height,
    reach: { up: (range.to - hi) / span, down: (lo - range.from) / span },
    levels: Number.isFinite(up) ? { up: (up - hi) / span, down: (lo - down) / span, top: y(up), bottom: y(down) } : null,
    x: { from: r.from, to: r.to, scroll: ts.scrollPosition(), bar: ts.logicalToCoordinate(1) - ts.logicalToCoordinate(0) } }
})()`

export async function runExternalCases({ call, check, evaluate, waitFor, sleep, click, openMenu, rowSel, importFile, toggle, settled, control, ds, FILES, reopen, external, consoleErrors, shot, OUT }) {
  const demo = process.env.CVD_DEMO_WASM
  if (!demo) throw new Error('CVD_DEMO_WASM is required')
  const metrics = {}, inputs = new Set()
  const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
  const measure = () => evaluate(MEASURE)
  const mouse = (type, x, y, buttons = 0) => call('Input.dispatchMouseEvent', { type, x, y, buttons, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) })
  async function quiet() { // paging shifts logical indices: wait until it stops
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
  const computed = async () => { await waitFor(`__cvd.values().get('${SAMPLE}/sma|source')?.size > 0`, 30000); await quiet() }
  async function closeMenu() {
    if (await evaluate(`!document.getElementById('plugin-menu').hidden`)) await click('.plugin-menu-trigger')
    await waitFor(`document.getElementById('plugin-menu').hidden`)
  }
  async function enable(on) {
    if (await evaluate(`__cvd.records().get('${SAMPLE}').enabled`) !== on) await toggle(SAMPLE)
    await closeMenu()
    await (on ? computed() : quiet())
  }
  async function show({ from, to }) { // twice: the first paint may change the axis width
    for (let i = 0; i < 2; i++) {
      await evaluate(`(() => { const at = t => __cvd.page.bars.findIndex(b => b.time === t); __cvd.chart.timeScale().setVisibleLogicalRange({ from: at(${from}), to: at(${to}) }) })()`)
      await frames()
    }
  }

  // ------------------------------------------------------------ the control
  const modeNow = () => evaluate(`document.querySelector('${SELECT}')?.value ?? null`)
  const reachable = () => evaluate(`(() => { const s = document.querySelector('${SELECT}'); if (!s?.checkVisibility({ visibilityProperty: true })) return false
    const b = s.getBoundingClientRect(); return b.width > 0 && b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight && document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === s })()`)
  // Clicks the visible button that names the scale; it opens and closes the panel.
  async function clickOpener() {
    const p = await evaluate(`(() => { for (const e of document.querySelectorAll('button, summary, [role=button]')) {
      const name = [e.getAttribute('aria-label'), e.title, e.textContent].filter(Boolean).join(' '), b = e.getBoundingClientRect(), x = b.x + b.width / 2, y = b.y + b.height / 2
      if (/scale/i.test(name) && b.width > 0 && e.contains(document.elementFromPoint(x, y))) return { x, y, name } } return null })()`)
    if (!p) throw new Error('no reachable button named for the price scale')
    await mouse('mouseMoved', p.x, p.y); await mouse('mousePressed', p.x, p.y, 1); await mouse('mouseReleased', p.x, p.y)
    await frames()
    return p.name
  }
  async function openControls() {
    if (await reachable()) return
    await clickOpener()
    for (let i = 0; i < 25 && !(await reachable()); i++) await sleep(40)
    if (!(await reachable())) throw new Error(`${SELECT} is not reachable after opening the scale controls`)
  }
  // Picks by arrow keys; platforms where arrows open the list use its change event.
  async function pick(mode) {
    const folded = !(await reachable())
    for (let i = 0; i < MODES.length && await modeNow() !== mode; i++) {
      await openControls()
      const step = await evaluate(`(() => { const s = document.querySelector('${SELECT}'); s.focus(); return [...s.options].findIndex(o => o.value === '${mode}') - s.selectedIndex })()`)
      const before = await modeNow(), [k, code] = step > 0 ? ['ArrowDown', 40] : ['ArrowUp', 38]
      for (const type of ['rawKeyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: code })
      await frames()
      if (await modeNow() !== before) { inputs.add('keyboard'); continue }
      inputs.add('change-event')
      await evaluate(`(() => { const s = document.querySelector('${SELECT}'); s.blur(); s.value = '${mode}'; for (const t of ['input', 'change']) s.dispatchEvent(new Event(t, { bubbles: true })) })()`)
    }
    if (folded && await reachable()) await clickOpener()
    await frames()
    if (await modeNow() !== mode) throw new Error(`could not select ${mode}`)
  }

  // ------------------------------------------------------------ expectations
  const clamp = (v, max) => Math.min(Math.max(v, 0), max)
  const follows = (g, mode) => g.auto && ['up', 'down'].every(side => near(g.reach[side], clamp(g.levels[side], REACH[mode])))
  const inPane = g => g.top >= 0 && g.bottom <= g.height
  const sameX = (a, b) => (near(a.scroll, b.scroll, 1e-6) && near(a.bar, b.bar, 1e-6)) || (near(a.from, b.from, 1e-6) && near(a.to, b.to, 1e-6))
  // Drawn price series, computed values, parameters and all data/worker activity.
  const work = async () => j([control.history.length, control.wsUpgrades, await evaluate(`JSON.stringify([
    __cvd.chart.panes()[0].getSeries().map(s => [s.seriesType(), s.options().visible, s.data().map(p => Object.entries(p).sort())]),
    [...__cvd.values()].map(([k, m]) => [k, [...m]]), __cvd.records().get('${SAMPLE}').params, __cvd.compute().ops('${SAMPLE}'), __cvd.host().stats().running, __cvd.revision()])`)])
  const otherPanes = () => evaluate(`__cvd.chart.panes().slice(1).map(p => ({ height: p.getHeight(), scales: p.getSeries().map(s => ({ auto: s.priceScale().options().autoScale, range: s.priceScale().getVisibleRange() })) }))`)
  const pixels = () => evaluate('__cvd.chart.takeScreenshot().toDataURL()')

  async function controlCase(v, m) {
    check(`${v.name}_default_is_balanced`, await modeNow() === 'balanced', await modeNow())
    check(`${v.name}_not_in_main_toolbar`, !(await reachable() && await evaluate(`!!document.querySelector('${SELECT}').closest('.bar')`)))
    const folded = !(await reachable())
    await openControls()
    const options = await evaluate(`[...document.querySelector('${SELECT}').options].map(o => [o.value, o.textContent.trim()])`)
    check(`${v.name}_offers_three_modes`, options.length === 3 && [['balanced', /balanced/i], ['fit', /fit indicators/i], ['price', /price only/i]].every(([value, label]) => options.some(o => o[0] === value && label.test(o[1]))), j(options))
    const { result } = await call('Runtime.evaluate', { expression: `document.querySelector('${SELECT}')` })
    const { nodes: [ax] } = await call('Accessibility.getPartialAXTree', { objectId: result.objectId, fetchRelatives: false })
    check(`${v.name}_select_has_accessible_name`, /scale/i.test(ax.name?.value ?? '') && result.className === 'HTMLSelectElement', j([ax.role, ax.name]))
    const wide = await evaluate(`[document.documentElement, document.body, document.getElementById('wrap')].filter(e => e.scrollWidth > e.clientWidth).map(e => e.id || e.tagName)`)
    check(`${v.name}_controls_fit_screen`, await reachable() && !wide.length, j(wide))
    await shot(`scale-modes-${v.name}-controls`)
    if (folded) { await clickOpener(); check(`${v.name}_controls_close`, !(await reachable())) }
    m.folded = folded
  }

  async function modesCase(v, m, windows, alone) {
    for (const [name, w] of Object.entries(windows)) {
      await show(w); await quiet()
      const start = await measure(), before = await work(), got = {}, drawn = {}
      check(`${v.name}_${name}_levels_as_built`, start.count >= 60 && (name === 'far' ? start.levels.up > 20 : near(start.levels[name === 'above' ? 'up' : 'down'], DISTANCE, 0.3)), j(start))
      for (const mode of ['price', 'fit', 'balanced']) { // measured with no other action after the pick
        await pick(mode); got[mode] = await measure(); drawn[mode] = await pixels()
        check(`${v.name}_${name}_${mode}_range`, follows(got[mode], mode) && inPane(got[mode]), j(got[mode]))
        check(`${v.name}_${name}_${mode}_keeps_x_range`, sameX(start.x, got[mode].x), j([start.x, got[mode].x]))
        await shot(`scale-modes-${v.name}-${name}-${mode}`)
      }
      check(`${v.name}_${name}_modes_change_no_data_or_work`, await work() === before)
      m[name] = Object.fromEntries(MODES.map(k => [k, { share: got[k].share, reach: got[k].reach }]))
      check(`${v.name}_${name}_default_equals_balanced`, follows(start, 'balanced') && near(start.share, got.balanced.share), j([start, got.balanced]))
      check(`${v.name}_${name}_price_only_matches_candles_alone`, near(got.price.share, alone[name].share), j([got.price.share, alone[name].share]))
      check(`${v.name}_${name}_modes_draw_differently`, got.price.share > 1.5 * got.balanced.share && got.balanced.share > 1.5 * got.fit.share && new Set(Object.values(drawn)).size === 3, j(m[name]))
      if (name === 'far') continue
      const edge = name === 'above' ? 'top' : 'bottom', seen = g => g.levels[edge] >= 0 && g.levels[edge] <= g.height
      check(`${v.name}_${name}_only_fit_shows_distant_level`, seen(got.fit) && !seen(got.balanced) && !seen(got.price), j(MODES.map(k => [k, got[k].levels])))
    }
  }

  // Values as a faulty indicator could emit them, written the way the host
  // writes a changed older point, then put back.
  async function outlierCase(v, m, windows) {
    await show(windows.above)
    const before = await work()
    const poke = expr => evaluate(`(() => { const s = __cvd.renderers().get('${SAMPLE}/sma').seriesHandle(), bars = __cvd.page.bars, at = t => bars.findIndex(b => b.time === t)
      const from = at(${windows.above.from}) - 2, to = at(${windows.above.to}) + 2, values = __cvd.values().get('${SAMPLE}/sma|source')
      for (let i = from; i <= to; i++) s.update({ time: bars[i].time, value: (${expr})(i - from, values.get(bars[i].time)) }, true) })()`)
    await poke('(i, v) => i === 30 ? 1e300 : i === 40 ? -1e300 : v'); await frames()
    m.outlier = {}
    for (const mode of ['price', 'fit', 'balanced']) {
      await pick(mode); const g = await measure()
      m.outlier[mode] = { share: g.share, reach: g.reach }
      check(`${v.name}_${mode}_spikes_do_not_flatten_candles`, inPane(g) && ['up', 'down'].every(s => g.reach[s] >= -EPS && g.reach[s] <= REACH[mode] + EPS) &&
        g.share >= 0.95 * m.above.price.share / (1 + 2 * REACH[mode]), j(g))
      if (mode === 'fit') await shot(`scale-modes-${v.name}-spikes-fit`)
    }
    await poke('(i, v) => v'); await pick('fit')
    const clean = await measure()
    for (const value of ['1e300', '-1e300']) {
      await poke(`() => ${value}`); await frames()
      const g = await measure()
      check(`${v.name}_fit_ignores_series_wholly_at_${value}`, near(g.reach.up, clean.reach.up) && near(g.reach.down, clean.reach.down), j([clean, g]))
    }
    await poke('(i, v) => v'); await pick('balanced'); await frames()
    check(`${v.name}_recovers_after_outliers`, follows(await measure(), 'balanced') && await work() === before, j(await measure()))
  }

  async function dragAxis(pane) {
    const p = await evaluate(`(() => { const c = __cvd.chart, b = document.getElementById('chart').getBoundingClientRect(), r = c.panes()[${pane}].getHTMLElement().getBoundingClientRect()
      return { x: b.left + c.timeScale().width() + c.priceScale('right', ${pane}).width() / 2, y: r.top + r.height / 2, by: r.height / 4 } })()`)
    await mouse('mouseMoved', p.x, p.y); await mouse('mousePressed', p.x, p.y, 1)
    for (let i = 1; i <= 4; i++) await mouse('mouseMoved', p.x, p.y + p.by * i / 4, 1)
    await mouse('mouseReleased', p.x, p.y + p.by); await mouse('mouseMoved', 1, 1); await frames()
  }
  async function manualCase(v, windows) {
    await show(windows.above)
    await dragAxis(1)
    const panes = await otherPanes()
    check(`${v.name}_other_pane_is_manual`, panes[0].scales.some(s => !s.auto), j(panes))
    const automatic = await measure()
    await dragAxis(0)
    const manual = await measure()
    check(`${v.name}_axis_drag_sets_manual_range`, !manual.auto && j(manual.range) !== j(automatic.range), j([automatic.range, manual.range]))
    await show(windows.below); const moved = await measure()
    await show(windows.above); const back = await measure()
    check(`${v.name}_manual_range_kept_until_a_choice`, [moved, back].every(g => !g.auto && j(g.range) === j(manual.range)), j([manual.range, moved.range, back.range]))
    for (const mode of ['fit', 'balanced']) {
      await pick(mode); const g = await measure()
      check(`${v.name}_${mode}_leaves_manual_range`, follows(g, mode) && sameX(back.x, g.x), j(g))
    }
    const after = await otherPanes()
    check(`${v.name}_other_panes_untouched`, j(after[0]) === j(panes[0]) && j(after.map(p => [p.height, p.scales.map(s => s.auto)])) === j(panes.map(p => [p.height, p.scales.map(s => s.auto)])), j([panes, after]))
  }

  // The sample draws lines only; Anchor Lab has a price readout. It is removed
  // again so the other cases see the sample alone.
  async function readoutCase(v) {
    const open = `!!document.querySelector('.price-readout-panel')?.matches(':popover-open')`
    const n = await importFile(demo)
    check(`${v.name}_readout_plugin_imported`, n.kind === 'ok', j(n))
    await toggle(DEMO); await closeMenu()
    await waitFor(`(__cvd.values().get('${DEMO}/gap|source')?.size ?? 0) > 0`, 30000); await quiet()
    await waitFor(`document.querySelector('.price-readout-toggle')?.hidden === false`)
    await click('.price-readout-toggle'); await waitFor(open)
    const text = await evaluate(`document.querySelector('.price-readout-panel').textContent`)
    check(`${v.name}_price_readout_still_opens`, /Close - level\D*\d/.test(text), text)
    await click('.price-readout-toggle'); await waitFor(`!(${open})`)
    await openMenu(); await click(`${rowSel(DEMO)} [data-action=remove]`)
    await waitFor(`!__cvd.records().has('${DEMO}') && ![...__cvd.renderers().keys()].some(k => k.startsWith('${DEMO}/'))`)
    await closeMenu(); await computed()
  }

  async function storageCase(v, windows) {
    const stored = async () => JSON.parse(await evaluate('JSON.stringify({ ...localStorage })'))
    const restart = async () => { await reopen(); await computed(); await show(windows.above) }
    const old = await stored()
    await pick('fit')
    const now = await stored(), keys = Object.keys(now).filter(k => now[k] !== old[k])
    check(`${v.name}_choice_is_stored`, keys.length === 1 && now[keys[0]].includes('fit'), j(keys))
    for (const mode of ['fit', 'price']) {
      await pick(mode); await restart()
      const g = await measure()
      check(`${v.name}_${mode}_survives_reload`, await modeNow() === mode && follows(g, mode), j([await modeNow(), g]))
    }
    if (keys.length !== 1) return
    const key = j(keys[0])
    await evaluate(`localStorage.setItem(${key}, localStorage.getItem(${key}).replaceAll('price', 'sideways'))`)
    await restart()
    check(`${v.name}_unknown_stored_mode_is_balanced`, await modeNow() === 'balanced' && follows(await measure(), 'balanced'), await modeNow())
    const { identifier } = await call('Page.addScriptToEvaluateOnNewDocument', { source: `for (const name of ['getItem', 'setItem']) { const real = Storage.prototype[name]
      Storage.prototype[name] = function (k, ...rest) { if (k === ${key}) throw new DOMException('blocked by test', 'SecurityError'); return real.call(this, k, ...rest) } }` })
    try {
      await restart()
      const first = await modeNow()
      await pick('fit')
      check(`${v.name}_works_without_storage`, first === 'balanced' && follows(await measure(), 'fit'), first)
    } finally { await call('Page.removeScriptToEvaluateOnNewDocument', { identifier }) }
    await restart(); await pick('price'); await pick('balanced')
    check(`${v.name}_back_to_balanced`, follows(await measure(), 'balanced'))
  }

  let guard
  try {
    guard = (await call('Page.addScriptToEvaluateOnNewDocument', { source: GUARD })).identifier
    await call('Page.setDownloadBehavior', { behavior: 'deny' })
    const windows = applyJumps(ds())
    for (const [i, v] of VIEWS.entries()) {
      const m = metrics[v.name] = {}, alone = {}
      await call('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: 1, mobile: v.mobile })
      await reopen()
      if (i === 0) { const n = await importFile(FILES.sample); check('sample_imported', n.kind === 'ok', j(n)) }
      await enable(false)
      for (const [name, w] of Object.entries(windows)) { await show(w); alone[name] = await measure() }
      check(`${v.name}_candles_alone_fill_pane`, Object.values(alone).every(g => g.levels === null && near(g.reach.up, 0) && near(g.reach.down, 0) && g.share > 0.5), j(alone))
      await enable(true)
      await controlCase(v, m)
      await modesCase(v, m, windows, alone)
      await outlierCase(v, m, windows)
      await manualCase(v, windows)
      await readoutCase(v)
      await storageCase(v, windows)
      check(`${v.name}_no_clipboard_or_download`, (await evaluate('window.__blocked.length')) === 0)
    }
    // Arrow keys change a closed select on Linux, where this gate runs.
    check('modes_picked_with_real_keys', process.platform !== 'linux' || j([...inputs]) === j(['keyboard']), j([...inputs]))
    check('no_upload_requests', control.uploads.length === 0, control.uploads.join(','))
    check('no_external_network', external.length === 0, external.join(','))
    check('no_page_exceptions', consoleErrors.length === 0, consoleErrors.join('\n'))
  } finally {
    fs.writeFileSync(path.join(OUT, 'scale-modes.json'), JSON.stringify({ inputs: [...inputs], ...metrics }, null, 2))
    if (guard) await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: guard }).catch(() => {})
  }
}
