// Only enabled indicators use the page layout: importing, enabling, disabling
// and restoring more panes than fit, on the assembled app with real modules.
// External suite of tests/local-wasm-browser.mjs:
//
//   CVD_LOCAL_SUITE=external CVD_EXTERNAL_SUITE=$PWD/tests/active-layout.browser.mjs \
//   CVD_PAINT_DIR=<dir> CVD_WASM_DIR=<dir> node tests/local-wasm-browser.mjs
//
// CVD_PAINT_DIR holds pane1a..pane1d (one pane each), pane3, pane4 (over the
// 3 panes an indicator may have) and marker9 (over 8 markers); ids are
// load_<name>. Never touches the clipboard or downloads. Screenshots go to
// CVD_LOCAL_OUT.
import fs from 'node:fs'
import path from 'node:path'

const [A, B, C, D] = ['a', 'b', 'c', 'd'].map(x => `load_pane1${x}`)
const SINGLES = [A, B, C, D], TRIPLE = 'load_pane3', SAMPLE = 'sample.channel'
const ORDER = [...SINGLES, TRIPLE, SAMPLE]
const PANES = { [A]: 1, [B]: 1, [C]: 1, [D]: 1, [TRIPLE]: 3, [SAMPLE]: 1 }
const j = JSON.stringify
const eq = (a, b) => j(a) === j(b)
const paneCount = ids => ids.reduce((n, id) => n + PANES[id], 1)

// Before any interaction: refuse clipboard writes and downloads, and count
// Workers and stored writes, so hidden work or an early write is visible.
const GUARD = `(() => {
  const spy = window.__spy = { blocked: [], made: 0, live: 0, puts: 0 }
  const refuse = name => () => { spy.blocked.push(name); return Promise.reject(new DOMException('blocked by test', 'NotAllowedError')) }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: refuse('write'), writeText: refuse('writeText') } })
  document.addEventListener('click', e => { if (e.target.closest?.('a[download]')) { spy.blocked.push('download'); e.preventDefault() } }, true)
  window.Worker = class extends Worker {
    constructor(...args) { super(...args); spy.made++; spy.live++ }
    terminate() { if (!this.ended) { this.ended = true; spy.live-- } super.terminate() }
  }
  const put = IDBObjectStore.prototype.put
  IDBObjectStore.prototype.put = function (...args) { spy.puts++; return put.apply(this, args) }
})()`

// Everything the page allocates for indicators. `drawn` counts series with
// data; `data` is a digest per output, so peers can be compared exactly.
// Segmented outputs have no single series handle but a list of entries; any
// other output without a handle is an error. `empty` lists shown single-series
// outputs without data (an unselected mode of a pane is hidden).
const STATE = `(async () => {
  const drawn = s => s.data().some(d => Object.keys(d).some(k => k !== 'time' && d[k] != null))
  const digest = s => { const t = JSON.stringify(s.data()); let h = 0; for (let i = 0; i < t.length; i++) h = Math.imul(h, 31) + t.charCodeAt(i) | 0; return t.length + ':' + h }
  const output = (key, r) => {
    if (typeof r.seriesHandle === 'function') return digest(r.seriesHandle())
    if (r.output.kind === 'segmented_lines') return r.entries().map(e => e.kind + '=' + digest(e.series)).join()
    throw new Error('no series for ' + key + ' (' + r.output.kind + ')')
  }
  const chart = __cvd.chart, panes = chart.panes(), records = [...__cvd.records().values()], plugin = key => key.slice(0, key.indexOf('/'))
  const saved = await __cvd.db().all(), t = chart.timeScale(), range = t.getVisibleRange()
  return {
    order: records.map(r => r.id), enabled: records.filter(r => r.enabled).map(r => r.id),
    saved: Object.fromEntries(saved.map(r => [r.id, { enabled: r.enabled, params: r.params, sha256: r.sha256 }])),
    panes: panes.map(p => ({ height: p.getHeight(), series: p.getSeries().length, drawn: p.getSeries().filter(drawn).length })),
    series: panes.reduce((n, p) => n + p.getSeries().length, 0),
    want: records.map(r => [r.id, [...new Set(r.descriptor.outputs.filter(o => o.pane !== 'price').map(o => r.id + ':' + (o.pane_group ?? o.key)))]]),
    labels: [...document.querySelectorAll('.pane-label')].map(e => e.dataset.pane),
    rendered: [...new Set([...__cvd.renderers().keys()].map(plugin))],
    computed: [...new Set([...__cvd.values()].filter(([, v]) => v.size).map(([k]) => plugin(k)))],
    data: Object.fromEntries([...__cvd.renderers()].map(([k, r]) => [k, output(k, r)])),
    empty: [...__cvd.renderers()].filter(([, r]) => r.seriesHandle?.().options().visible && !drawn(r.seriesHandle())).map(([k]) => k),
    ops: Object.fromEntries(records.map(r => [r.id, __cvd.compute().ops(r.id)])),
    running: __cvd.host().stats().running, made: __spy.made, live: __spy.live, puts: __spy.puts,
    view: { from: range.from, to: range.to }, issues: __cvd.pluginState() ?? '',
  }
})()`

export async function runExternalCases({ call, check, evaluate, waitFor, sleep, click, openMenu, rowSel, importFile, toggle, settled, control, ds, makeBar, pushLive, reopen, external, consoleErrors, shot, FILES, OUT }) {
  const dir = process.env.CVD_PAINT_DIR
  if (!dir) throw new Error('CVD_PAINT_DIR is required')
  const fixture = name => path.join(dir, `${name}.wasm`)
  const box = id => `${rowSel(id)} input[type=checkbox]`
  const state = () => evaluate(STATE)
  const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
  const viewport = (width, height, mobile) => call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
  const mouse = (type, x, y, buttons = 0) => call('Input.dispatchMouseEvent', { type, x, y, buttons, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) })
  async function closeMenu() {
    if (await evaluate(`!document.getElementById('plugin-menu').hidden`)) await click('.plugin-menu-trigger')
    await waitFor(`document.getElementById('plugin-menu').hidden`)
  }
  // Paging shifts the visible range, so wait until it has stopped.
  async function quiet() {
    const deadline = Date.now() + 30000
    for (let since = Date.now(), pages = -1; Date.now() - since < 500; await sleep(50)) {
      if (Date.now() > deadline) throw new Error('chart did not settle')
      const idle = await evaluate(`!!(!__cvd.page.loadingOlder && !__cvd.page.loadingNewer && ${settled})`)
      if (!idle || control.history.length !== pages) { pages = control.history.length; since = Date.now() }
    }
    await frames()
  }
  const saved = (id, on) => waitFor(`__cvd.db().all().then(all => all.find(r => r.id === ${j(id)})?.enabled === ${on})`)
  const computed = id => waitFor(`[...__cvd.values()].some(([k, v]) => k.startsWith(${j(id + '/')}) && v.size > 0)`, 30000)
  async function set(id, on) {
    await toggle(id); await saved(id, on)
    if (on) await computed(id)
    await quiet()
    return state()
  }
  async function reload(ids) {
    await reopen()
    await waitFor(`__cvd.records().size === ${ORDER.length}`)
    for (const id of ids) await computed(id)
    await quiet()
    return state()
  }

  // Native panes, series, labels, results and Workers belong to exactly the
  // indicators that run, in import order.
  let base = 0
  const cost = {}
  function layout(name, s, ids) {
    const labels = ['price', ...s.want.filter(([id]) => ids.includes(id)).flatMap(([, panes]) => panes)]
    check(`${name}_native_panes`, s.panes.length === paneCount(ids) && eq(s.labels, labels), j({ panes: s.panes, labels: s.labels, want: labels }))
    check(`${name}_no_blank_pane`, s.panes.every(p => p.series > 0 && p.drawn > 0 && p.height >= 29), j(s.panes))
    check(`${name}_no_empty_series`, !s.empty.some(k => ids.some(id => k.startsWith(id + '/'))), j(s.empty))
    check(`${name}_native_series`, s.series === ids.reduce((n, id) => n + cost[id], base), j({ series: s.series, base, cost, ids }))
    check(`${name}_only_running_use_resources`, [s.rendered, s.computed].every(got => eq([...got].sort(), [...ids].sort())) && s.running === ids.length && s.live === ids.length,
      j({ rendered: s.rendered, computed: s.computed, running: s.running, live: s.live, ids }))
    check(`${name}_import_order_kept`, eq(s.order, ORDER.slice(0, s.order.length)), j(s.order))
  }
  // Within a bar on the right; a wider price axis may hide a few on the left.
  function sameView(name, before, after) {
    const at = t => ds().findIndex(b => b.time === t), [f0, t0, f1, t1] = [before.view.from, before.view.to, after.view.from, after.view.to].map(at)
    check(`${name}_viewport_stable`, Math.min(f0, t0, f1, t1) >= 0 && Math.abs(t1 - t0) <= 1 && Math.abs(f1 - f0) <= Math.max(2, 0.08 * (t0 - f0)), j([f0, t0, f1, t1]))
  }
  function samePeers(name, before, after, ids) {
    const mine = s => [Object.entries(s.data).filter(([k]) => ids.some(id => k.startsWith(id + '/'))).sort(), ids.map(id => s.ops[id])]
    check(`${name}_peers_untouched`, mine(before)[0].length >= ids.length && eq(mine(before), mine(after)), j({ before: mine(before), after: mine(after) }))
  }
  const showWindow = async bars => {
    const to = ds().length - 300
    await evaluate(`(() => { const at = t => __cvd.page.bars.findIndex(b => b.time === t); __cvd.chart.timeScale().setVisibleLogicalRange({ from: at(${ds()[to - bars].time}), to: at(${ds()[to].time}) }) })()`)
    await quiet()
  }

  // Enabling past the page limit: explained, and nothing at all changes.
  async function refuse(name, id, ids) {
    await openMenu()
    const before = await state(), seq = await evaluate('__cvd.notice().seq')
    await click(box(id))
    await waitFor(`__cvd.notice().seq > ${seq} && __cvd.notice().kind !== 'busy' && !document.querySelector(${j(box(id))}).checked`)
    await quiet()
    const note = await evaluate(`(() => { const e = document.querySelector('.plugin-menu-notice'), b = e.getBoundingClientRect()
      return { kind: __cvd.notice().kind, text: e.textContent, visible: b.height > 0 && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight && e.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) } })()`)
    check(`${name}_explained`, note.kind === 'error' && /pane/i.test(note.text) && /\b5\b/.test(note.text) && note.visible, j(note))
    const after = await state()
    check(`${name}_never_written`, after.puts === before.puts && eq(after.saved, before.saved) && !after.enabled.includes(id), j({ puts: [before.puts, after.puts], enabled: after.enabled }))
    check(`${name}_starts_no_worker`, after.made === before.made, j([before.made, after.made]))
    layout(name, after, ids); samePeers(name, before, after, ids); sameView(name, before, after)
    check(`${name}_can_be_retried`, await evaluate(`!document.querySelector(${j(box(id))}).disabled`))
    await shot(name)
  }

  async function imports() {
    let s = await state()
    base = s.series
    for (const name of ['pane1a', 'pane1b', 'pane1c', 'pane1d', 'pane3']) {
      const n = await importFile(fixture(name))
      check(`${name}_imports_disabled`, n.kind === 'ok', j(n))
    }
    const n = await importFile(FILES.sample)
    check('sample_imports_disabled', n.kind === 'ok', j(n))
    await quiet(); s = await state()
    check('fixtures_have_expected_panes', s.want.every(([id, panes]) => panes.length === PANES[id]), j(s.want))
    layout('all_disabled', s, [])
    for (const [name, reason] of [['pane4', /4 panes.*3/i], ['marker9', /marker outputs?\b.*\b8\b|\b8 marker/i]]) {
      const bad = await importFile(fixture(name)), now = await state()
      check(`${name}_rejected_with_reason`, bad.kind === 'error' && reason.test(bad.text), j(bad))
      check(`${name}_leaves_nothing`, now.puts === s.puts && eq(now.saved, s.saved) && eq(now.order, ORDER) && now.live === 0, j({ order: now.order, live: now.live }))
    }
  }

  async function overLimit() {
    await showWindow(120)
    let s = await state()
    for (const [i, id] of SINGLES.entries()) {
      const next = await set(id, true)
      cost[id] = next.series - s.series
      check(`${id}_adds_series`, cost[id] >= 1, String(cost[id]))
      layout(`enable_${id}`, next, SINGLES.slice(0, i + 1)); sameView(`enable_${id}`, s, next)
      s = next
    }
    await refuse('enable_over_limit', TRIPLE, SINGLES)

    // A disabled indicator is still editable, and an edit runs nothing.
    const row = rowSel(SAMPLE), before = await state()
    check('disabled_sample_uses_default', before.saved[SAMPLE].params.length !== 7, j(before.saved[SAMPLE].params))
    await openMenu(); await click(`${row} [data-action=params]`)
    await evaluate(`(() => { const i = document.querySelector('${row} [data-param=length]'); i.value = '7'; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await click(`${row} [data-action=apply]`)
    await waitFor(`__cvd.db().all().then(all => all.find(r => r.id === '${SAMPLE}').params.length === 7)`)
    await quiet()
    const after = await state()
    check('disabled_edit_is_saved_only', after.saved[SAMPLE].enabled === false && after.made === before.made, j({ saved: after.saved[SAMPLE], made: [before.made, after.made] }))
    layout('disabled_edit', after, SINGLES); samePeers('disabled_edit', before, after, SINGLES)
  }

  async function swap() {
    let s = await state()
    for (const [id, ids] of [[A, [B, C, D]], [B, [C, D]]]) {
      const next = await set(id, false)
      layout(`disable_${id}`, next, ids); samePeers(`disable_${id}`, s, next, ids); sameView(`disable_${id}`, s, next)
      check(`disable_${id}_starts_no_worker`, next.made === s.made, j([s.made, next.made]))
      s = next
    }
    const next = await set(TRIPLE, true)
    cost[TRIPLE] = next.series - s.series
    check('triple_adds_series', cost[TRIPLE] >= 3, String(cost[TRIPLE]))
    layout('page_full', next, [C, D, TRIPLE]); sameView('page_full', s, next)
    await closeMenu(); await shot('page-full')
  }

  // Same id, but four panes: the installed package must keep running.
  async function replacement() {
    const bytes = fs.readFileSync(fixture('pane4')), from = Buffer.from('load_pane4')
    let ids = 0
    for (let at = bytes.indexOf(from); at >= 0; at = bytes.indexOf(from, at + 1)) { bytes.write(TRIPLE, at); ids++ }
    if (!ids) throw new Error('pane4.wasm does not contain its id as text')
    const file = path.join(OUT, 'pane3-replacement.wasm'); fs.writeFileSync(file, bytes)
    const before = await state(), n = await importFile(file)
    await quiet()
    const after = await state()
    check('replacement_rejected_with_reason', n.kind === 'error' && /4 panes.*3/i.test(n.text) && /previous version kept/i.test(n.text), j(n))
    check('replacement_never_written', after.puts === before.puts && eq(after.saved, before.saved))
    layout('replacement', after, [C, D, TRIPLE]); samePeers('replacement', before, after, [C, D, TRIPLE]); sameView('replacement', before, after)
  }

  async function chartWorks() {
    await closeMenu()
    const before = await state()
    const at = await evaluate(`(() => { const b = document.getElementById('chart').getBoundingClientRect(), t = __cvd.chart.timeScale(), r = t.getVisibleLogicalRange(); return { x: b.left + t.width() / 3, y: b.top + __cvd.chart.panes()[0].getHeight() / 2, bar: t.width() / (r.to - r.from) } })()`)
    await mouse('mouseMoved', at.x, at.y); await mouse('mousePressed', at.x, at.y, 1)
    for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', at.x + i * at.bar, at.y, 1); await frames() }
    await mouse('mouseReleased', at.x + 8 * at.bar, at.y); await mouse('mouseMoved', 1, 1); await quiet()
    const after = await state()
    check('chart_still_pans', before.view.to - after.view.to >= 5 * 60, j([before.view, after.view]))

    // A new bar reaches running indicators only.
    const bar = makeBar(ds().length)
    pushLive(bar)
    await waitFor(`[${[C, D, TRIPLE].map(j)}].every(id => [...__cvd.values()].some(([k, v]) => k.startsWith(id + '/') && v.has(${bar.time})))`)
    await quiet()
    const live = await state()
    check('live_bar_starts_no_worker', live.made === after.made && [A, B, SAMPLE].every(id => eq(live.ops[id], after.ops[id])), j({ before: after.ops, after: live.ops }))
    layout('live_bar', live, [C, D, TRIPLE])
  }

  async function restored() {
    const before = await state(), s = await reload([C, D, TRIPLE])
    check('reload_keeps_saved_state', eq(s.saved, before.saved) && eq(s.enabled, [C, D, TRIPLE]) && s.puts === 0, j({ saved: s.saved, puts: s.puts }))
    check('reload_starts_only_enabled', s.made === 3, String(s.made))
    layout('reload', s, [C, D, TRIPLE])
  }

  // Older versions could save more enabled indicators than fit.
  const seed = ids => evaluate(`(async () => { for (const r of await __cvd.db().all()) await __cvd.db().put({ ...r, enabled: ${j(ids)}.includes(r.id) }) })()`)
  const heldRow = () => evaluate(`(() => { const r = document.querySelector('${rowSel(TRIPLE)}'), i = r.querySelector('input[type=checkbox]'); return { text: r.textContent, checked: i.checked, disabled: i.disabled } })()`)
  async function savedOverLimit(name) {
    await seed([...SINGLES, TRIPLE])
    const s = await reload(SINGLES)
    layout(name, s, SINGLES)
    check(`${name}_saved_choice_kept`, s.puts === 0 && s.saved[TRIPLE].enabled && s.made === SINGLES.length, j({ puts: s.puts, made: s.made, saved: s.saved[TRIPLE] }))
    await openMenu()
    const row = await heldRow()
    check(`${name}_shown_and_can_be_disabled`, row.checked && !row.disabled && /not running/i.test(row.text) && /not running/i.test(s.issues), j({ row, issues: s.issues }))
    await shot(name)
    return s
  }
  async function suspended() {
    let s = await savedOverLimit('held_disable')
    let next = await set(TRIPLE, false)
    layout('held_disabled', next, SINGLES); samePeers('held_disabled', s, next, SINGLES)
    const row = await heldRow()
    check('held_disabled_is_ordinary_row', !row.checked && !row.disabled && !/not running/i.test(row.text) && !/not running/i.test(next.issues) && next.made === s.made, j({ row, issues: next.issues }))

    s = await savedOverLimit('held_release')
    await showWindow(120); s = await state()
    next = await set(A, false)
    layout('held_still_too_big', next, [B, C, D]); samePeers('held_still_too_big', s, next, [B, C, D])
    await toggle(B); await saved(B, false); await computed(TRIPLE); await quiet()
    const freed = await state()
    layout('held_released', freed, [C, D, TRIPLE]); samePeers('held_released', next, freed, [C, D]); sameView('held_released', next, freed)
    check('held_released_was_not_rewritten', freed.puts === next.puts + 1 && eq(freed.saved[TRIPLE], s.saved[TRIPLE]), j({ puts: [next.puts, freed.puts], saved: freed.saved[TRIPLE] }))
  }

  async function narrow() {
    await viewport(390, 844, true)
    const s = await reload([C, D, TRIPLE])
    layout('narrow', s, [C, D, TRIPLE])
    await showWindow(60)
    const fit = await evaluate(`(() => { const chart = document.getElementById('chart').getBoundingClientRect(); let top = chart.top
      const panes = __cvd.chart.panes().map(p => { const at = top; top += p.getHeight(); return { top: at, bottom: top } })
      return { wide: document.documentElement.scrollWidth > innerWidth, panes, labels: [...document.querySelectorAll('.pane-label')].map(e => { const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top } }) } })()`)
    check('narrow_labels_fit_their_panes', !fit.wide && fit.labels.length === fit.panes.length && fit.labels.every((l, i) => l.left >= 0 && l.right <= 390.5 && l.top >= fit.panes[i].top - 1 && l.top < fit.panes[i].bottom), j(fit))
    await shot('narrow-page-full')
    await refuse('narrow_enable_over_limit', A, [C, D, TRIPLE])
    const before = await state(), next = await set(TRIPLE, false)
    layout('narrow_disable', next, [C, D]); samePeers('narrow_disable', before, next, [C, D]); sameView('narrow_disable', before, next)
    await closeMenu(); await shot('narrow-disabled')
  }

  let guard
  try {
    guard = (await call('Page.addScriptToEvaluateOnNewDocument', { source: GUARD })).identifier
    await call('Page.setDownloadBehavior', { behavior: 'deny' })
    await viewport(1440, 900, false)
    await reopen(); await quiet()
    for (const step of [imports, overLimit, swap, replacement, chartWorks, restored, suspended, narrow]) {
      await step()
      check(`${step.name}_no_clipboard_or_download`, await evaluate('__spy.blocked.length === 0'))
    }
    check('no_upload_requests', control.uploads.length === 0, control.uploads.join(','))
    check('no_external_network', external.length === 0, external.join(','))
    check('no_page_exceptions', consoleErrors.length === 0, consoleErrors.join('\n'))
  } finally {
    if (guard) await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: guard }).catch(() => {})
  }
}
