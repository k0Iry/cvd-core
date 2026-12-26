// Chart vocabulary and chart picking on the assembled app: a plugin with an
// anchor point, time, price and color parameter, drawn as styled lines, a
// filled band, a marker and a readout. External suite of
// tests/local-wasm-browser.mjs:
//
//   CVD_LOCAL_SUITE=external CVD_EXTERNAL_SUITE=$PWD/tests/chart-vocab.browser.mjs \
//   CVD_DEMO_WASM=<chart_vocab_demo.wasm> CVD_WASM_DIR=<dir> node tests/local-wasm-browser.mjs
//
// Points are picked with real mouse and touch input. Never touches the
// clipboard or downloads. Screenshots go to CVD_LOCAL_OUT.
const ID = 'anchor_demo', INK = '#ff00ff'
const DEFAULTS = { anchor: { time: 0, price: 1 }, since: 0, level: 30000, ink: '#008b83' }
const DOTTED = 1, DASHED = 2 // LightweightCharts.LineStyle
const j = JSON.stringify
const same = (a, b) => ['since', 'level', 'ink'].every(k => a?.[k] === b[k]) && a.anchor?.time === b.anchor.time && a.anchor?.price === b.anchor.price
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b))

// Before any interaction: record and refuse clipboard writes and downloads.
const GUARD = `(() => {
  window.__blocked = []
  const refuse = name => () => { window.__blocked.push(name); return Promise.reject(new DOMException('blocked by test', 'NotAllowedError')) }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: refuse('write'), writeText: refuse('writeText') } })
  document.addEventListener('click', e => { if (e.target.closest?.('a[download]')) { window.__blocked.push('download'); e.preventDefault() } }, true)
})()`

const CANDLES = `__cvd.chart.panes()[0].getSeries().find(s => s.seriesType() === 'Candlestick')`
const HINT = `[...document.querySelectorAll('.chart-pick-hint')].find(e => e.getClientRects().length > 0)`
const MENU_OPEN = `!document.getElementById('plugin-menu').hidden`
const SERIES = `__cvd.chart.panes().reduce((n, p) => n + p.getSeries().length, 0)`

export async function runExternalCases({ call, check, evaluate, waitFor, sleep, click, openMenu, rowSel, importFile, toggle, valuesOf, settled, control, ds, makeBar, pushLive, reopen, external, consoleErrors, shot }) {
  const file = process.env.CVD_DEMO_WASM
  if (!file) throw new Error('CVD_DEMO_WASM is required')
  const row = rowSel(ID), field = (key, part) => `${row} input[data-param="${key}"]${part ? `[data-part="${part}"]` : ''}`
  const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
  const viewport = (width, height, mobile) => call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
  const mouse = (type, x, y, buttons = 0) => call('Input.dispatchMouseEvent', { type, x, y, buttons, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) })
  const park = async () => { await mouse('mouseMoved', 1, 1); await frames() }
  const escape = async () => { for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }) }
  async function press({ x, y }, touch) {
    if (touch) {
      await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      return call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    await mouse('mouseMoved', x, y); await mouse('mousePressed', x, y, 1); await mouse('mouseReleased', x, y)
  }
  async function closeMenu() {
    if (await evaluate(MENU_OPEN)) await click('.plugin-menu-trigger')
    await waitFor(`!(${MENU_OPEN})`)
  }
  // Paging shifts the visible range, so wait until it has stopped.
  async function quiet() {
    const deadline = Date.now() + 30000
    for (let since = Date.now(), pages = -1; Date.now() - since < 400; await sleep(50)) {
      if (Date.now() > deadline) throw new Error('chart did not settle')
      const idle = await evaluate(`!!(!__cvd.page.loadingOlder && !__cvd.page.loadingNewer && ${settled})`)
      if (!idle || control.history.length !== pages) { pages = control.history.length; since = Date.now() }
    }
    await frames()
  }
  const ready = async () => { await waitFor(`(__cvd.values().get('${ID}/gap|source')?.size ?? 0) > 0 && ${settled}`, 30000); await quiet() }

  // Everything Apply may change: running and stored parameters, plugin runs.
  const state = () => evaluate(`(async () => ({ params: __cvd.records().get('${ID}').params, stored: (await __cvd.db().all()).find(r => r.id === '${ID}').params, ops: __cvd.compute().ops('${ID}') }))()`)

  // ------------------------------------------------------------ parameter form
  async function openForm() {
    await openMenu()
    if (await evaluate(`document.querySelector('${row} .plugin-menu-params').hidden`)) await click(`${row} [data-action=params]`)
    await waitFor(`!!document.querySelector('${field('anchor', 'time')}')`)
  }
  // What Apply would send: a picked price is shown short, its exact number is
  // in data-raw until the field is edited.
  const draft = () => evaluate(`(() => { const v = s => (e => e.dataset.raw ?? e.value)(document.querySelector(s))
    return { anchor: { time: Number(v('${field('anchor', 'time')}')), price: Number(v('${field('anchor', 'price')}')) }, since: Number(v('${field('since')}')), level: Number(v('${field('level')}')), ink: v('${field('ink')}') } })()`)
  async function type(selector, value) {
    await evaluate(`(() => { const e = document.querySelector(${j(selector)}); e.focus(); e.select() })()`)
    await call('Input.insertText', { text: String(value) })
  }
  // The native color dialog cannot be driven; send the events it produces.
  const setColor = value => evaluate(`(() => { const e = document.querySelector('${field('ink')}'); e.value = '${value}'; for (const t of ['input', 'change']) e.dispatchEvent(new Event(t, { bubbles: true })) })()`)
  async function apply(want) {
    await click(`${row} [data-action=apply]`)
    await waitFor(`(p => p.anchor.time === ${want.anchor.time} && p.level === ${want.level})(__cvd.records().get('${ID}').params)`)
    await ready()
  }

  // ------------------------------------------------------------------- picking
  // Few enough bars that whole-pixel input hits one bar and only that bar.
  async function zoom(bars) {
    await evaluate(`(t => { const r = t.getVisibleLogicalRange(); if (t.width() / (r.to - r.from) < 3) t.setVisibleLogicalRange({ from: r.to - ${bars}, to: r.to }) })(__cvd.chart.timeScale())`)
    await quiet()
    const spacing = await evaluate(`(t => { const r = t.getVisibleLogicalRange(); return t.width() / (r.to - r.from) })(__cvd.chart.timeScale())`)
    if (!(spacing >= 3)) throw new Error('bars are too narrow to pick: ' + spacing)
  }
  // A drawn bar and a height in the price pane, in page coordinates, with the
  // price the axis shows there. Measured from the plot canvas itself: the chart
  // container has a border and the pane row also holds the axis canvases.
  const spot = (across, down) => evaluate(`(() => {
    const s = ${CANDLES}, t = __cvd.chart.timeScale(), r = t.getVisibleLogicalRange(), pane = s.getPane(), seen = []
    const plot = [...pane.getHTMLElement().querySelectorAll('canvas')].map(e => e.getBoundingClientRect()).find(b => Math.abs(b.width - t.width()) < 1 && Math.abs(b.height - pane.getHeight()) < 1)
    if (!plot) throw new Error('price plot canvas not found')
    for (let i = Math.max(0, Math.ceil(r.from)); i <= r.to; i++) { const b = s.dataByIndex(i); if (b) seen.push(b) }
    const b = seen[Math.round((seen.length - 1) * ${across})], x = Math.round(plot.left + t.timeToCoordinate(b.time)), y = Math.round(plot.top + plot.height * ${down})
    const at = d => s.coordinateToPrice(y - plot.top + d), hit = document.elementFromPoint(x, y)
    return { x, y, time: b.time, price: at(0), pixel: Math.abs(at(1) - at(0)), onChart: hit?.tagName === 'CANVAS' && !!hit.closest('#chart'), onBar: t.coordinateToTime(x - plot.left) === b.time } })()`)
  async function startPick(key) {
    await openForm(); await click(`${row} [data-action="pick"][data-param="${key}"]`)
    await waitFor(`!(${MENU_OPEN}) && !!(${HINT})`)
  }
  async function pick(name, key, across, down, touch = false) {
    await openForm(); const before = await draft()
    await startPick(key); await frames()
    const at = await spot(across, down)
    check(`${name}_bar_is_reachable`, at.onChart && at.onBar, j(at))
    await press(at, touch)
    await waitFor(`${MENU_OPEN} && !document.querySelector('${row} .plugin-menu-params').hidden && !(${HINT})`)
    const got = await draft(), [time, price] = key === 'anchor' ? [got.anchor.time, got.anchor.price] : [got.since, got.level]
    // Exactly the bar's own time; the price under the pointer, not rounded.
    if (key !== 'level') check(`${name}_uses_bar_time`, time === at.time, j({ at, got }))
    if (key !== 'since') check(`${name}_uses_clicked_price`, price > 0 && Math.abs(price - at.price) <= at.pixel && price !== Number(price.toFixed(2)), j({ at, got }))
    const shown = await evaluate(`(e => ({ price: e.value, note: e.closest('.plugin-param-chart').querySelector('.plugin-param-note').textContent }))(document.querySelector('${key === 'anchor' ? field('anchor', 'price') : field(key)}'))`)
    if (key !== 'since') check(`${name}_shows_short_price`, shown.price === price.toFixed(2), j({ shown, got }))
    if (key !== 'level') check(`${name}_shows_candle_interval`, /^Candle \d{4}-\d\d-\d\d \d\d:\d\d:00.*–.*\d\d:59 .* · .* UTC$/.test(shown.note), j(shown))
    const want = key === 'anchor' ? { ...before, anchor: got.anchor } : { ...before, [key]: got[key] }
    check(`${name}_keeps_other_edits`, same(got, want), j({ before, got }))
    return got
  }
  // After a cancelled pick the chart is an ordinary chart again.
  async function cancelled(name, before) {
    await waitFor(`!(${HINT})`)
    const at = await spot(0.4, 0.5); await press(at); await park()
    check(name, !(await evaluate(MENU_OPEN)) && j(await state()) === j(before), j({ before, now: await state() }))
  }

  // ------------------------------------------------------------------- outputs
  const readout = () => evaluate(`document.querySelector('.pane-summary[data-pane-summary="price"]')?.textContent ?? ''`)
  const shows = (text, value) => new RegExp(`(^|[^\\d.-])${value.toFixed(2).replace('.', '\\.')}(?!\\d)`).test(text.replaceAll(',', '').replaceAll('\u2212', '-'))
  // Each output on every loaded bar, from the bars and the parameters alone.
  async function outputs(name, p) {
    const bars = await evaluate('__cvd.page.bars.map(b => [b.time, b.price_close])')
    const [ray, level, channel, pin, gap] = await Promise.all(['ray', 'level', 'channel', 'pin', 'gap'].map(k => valuesOf(`${ID}/${k}`)))
    const wrong = {}, expect = (key, t, ok, v) => { if (!ok) wrong[key] ??= [t, v] }
    for (const [t, close] of bars) {
      expect('ray', t, p.anchor.time > 0 && t >= p.anchor.time ? ray[t] === p.anchor.price : ray[t] == null, ray[t])
      expect('level', t, t >= p.since ? level[t] === p.level : level[t] == null, level[t])
      expect('channel', t, near(channel[t]?.upper, close * 1.0015) && near(channel[t]?.lower, close * 0.9985), channel[t])
      expect('pin', t, t === p.anchor.time ? pin[t] === p.anchor.price : pin[t] == null, pin[t])
      expect('gap', t, near(gap[t], close - p.level), gap[t])
    }
    check(`${name}_values_on_every_bar`, bars.length > 1000 && !Object.keys(wrong).length, j({ bars: bars.length, wrong }))
    if (p.since > 0) check(`${name}_level_starts_on_since_bar`, bars.some(b => b[0] === p.since) && level[p.since] === p.level, j({ since: p.since, level: level[p.since] }))
    const text = await readout(), last = bars.at(-1)
    check(`${name}_readout_shows_latest_gap`, shows(text, last[1] - p.level), j({ text, gap: last[1] - p.level }))
    const lines = await evaluate(`Object.fromEntries(['ray', 'level'].map(k => { const s = __cvd.renderers().get('${ID}/' + k).seriesHandle(), o = s.options()
      return [k, { style: o.lineStyle, color: o.color, visible: o.visible, n: s.data().filter(d => d.value !== undefined).length }] }))`)
    check(`${name}_lines_are_styled`, lines.ray.style === DASHED && lines.level.style === DOTTED && lines.ray.color?.toLowerCase() === p.ink && lines.ray.visible && lines.level.visible && (p.anchor.time > 0 ? lines.ray.n > 0 : lines.ray.n === 0) && lines.level.n > 0, j(lines))
  }

  // The marker is a #d81b60 diamond of radius 4. Its pixels, antialiased edges
  // included, are neither ray magenta nor candle red.
  const pink = b => b.filter(([r, g, b]) => r > 180 && g < 130 && b - g > 30 && r - b > 50).length
  // What the chart draws, read back from its own canvas. The anchor sits above
  // candles and band, so only the ray and the marker can color its surroundings.
  async function drawn(name, p) {
    await park()
    const got = await evaluate(`(() => {
      const s = ${CANDLES}, t = __cvd.chart.timeScale(), canvas = __cvd.chart.takeScreenshot(true, false), ctx = canvas.getContext('2d')
      const box = (x, y, w, h) => { const d = ctx.getImageData(Math.round(x), Math.round(y), w, h).data; return Array.from({ length: w * h }, (_, i) => [d[4 * i], d[4 * i + 1], d[4 * i + 2]]) }
      const around = x => [...box(x - 5, y - 6, 11, 5), ...box(x - 5, y + 2, 11, 5)] // at least 2px off the ray
      const x = t.timeToCoordinate(${p.anchor.time}), y = s.priceToCoordinate(${p.anchor.price}), r = t.getVisibleLogicalRange()
      const beside = s.dataByIndex(Math.round(r.from + (r.to - r.from) * 0.25)), bx = t.timeToCoordinate(beside.time), by = k => s.priceToCoordinate(beside.close * k)
      return { x, y, height: __cvd.chart.panes()[0].getHeight(), after: box(x + 20, y - 3, 60, 7), before: box(x - 80, y - 3, 60, 7),
        pin: around(x), clear: [...around(x + 32), ...around(x - 32)],
        inBand: box(bx - 2, by(1.001) - 2, 5, 5), outBand: box(bx - 2, by(1.002) - 2, 5, 5) } })()`)
    const inked = b => b.filter(([r, g, b]) => r > 180 && g < 80 && b > 180).length
    const median = b => [0, 1, 2].map(i => b.map(c => c[i]).sort((a, b) => a - b)[b.length >> 1])
    const m = { x: got.x, y: got.y, height: got.height, after: inked(got.after), before: inked(got.before), pin: pink(got.pin), clear: pink(got.clear), inBand: median(got.inBand), outBand: median(got.outBand) }
    check(`${name}_ray_starts_at_anchor`, m.y > 10 && m.y < m.height - 10 && m.after >= 10 && m.before === 0, j(m))
    check(`${name}_marker_at_anchor`, m.pin >= 4 && m.clear === 0, j(m))
    check(`${name}_band_is_filled`, m.inBand.some((c, i) => Math.abs(c - m.outBand[i]) > 3), j(m))
  }

  let guard
  try {
    guard = (await call('Page.addScriptToEvaluateOnNewDocument', { source: GUARD })).identifier
    await call('Page.setDownloadBehavior', { behavior: 'deny' })
    // The shared fixture stamps 1m bars at their open second; real bars carry the
    // inclusive end second, which the candle interval note requires.
    for (const b of ds()) b.time += 59
    await viewport(1440, 900, false); await reopen(); await quiet()
    const bare = await evaluate(SERIES)

    // ------------------------------------------------------- import and enable
    const n = await importFile(file)
    check('demo_imported', n.kind === 'ok' && await evaluate(`__cvd.records().get('${ID}')?.name === 'Anchor Lab' && !document.querySelector('${row} input[type=checkbox]').checked`), j(n))
    await toggle(ID); await ready(); await zoom(150)
    check('defaults_used', same((await state()).params, DEFAULTS), j(await state()))
    await closeMenu(); await park(); await outputs('defaults', DEFAULTS)
    await openForm()
    check('form_shows_defaults', same(await draft(), DEFAULTS), j(await draft()))
    const types = await evaluate(`[['anchor', 'time'], ['anchor', 'price'], ['since'], ['level'], ['ink']].map(([k, part]) => document.querySelector('${row} input[data-param="' + k + '"]' + (part ? '[data-part="' + part + '"]' : '')).type)`)
    check('form_input_types', j(types) === j(['number', 'number', 'number', 'number', 'color']), j(types))
    await shot('vocab-form')

    // ----------------------------------------------- pick, edit, then Apply
    const before = await state()
    await startPick('anchor')
    check('pick_hint_is_announced', await evaluate(`(h => h.getAttribute('role') === 'status' && h.textContent.trim() !== '' && !!document.querySelector('[data-action="cancel-pick"]')?.getClientRects().length)(${HINT})`))
    await shot('vocab-picking')
    await escape(); await cancelled('escape_cancels_pick', before)
    await pick('anchor_pick', 'anchor', 0.7, 0.45)
    await pick('time_pick', 'since', 0.3, 0.6)
    const picked = await pick('price_pick', 'level', 0.6, 0.7)
    check('picks_change_nothing_before_apply', j(await state()) === j(before), j(await state()))

    const target = await evaluate(`(() => { const s = ${CANDLES}, r = __cvd.chart.timeScale().getVisibleLogicalRange(), seen = []
      for (let i = Math.max(0, Math.ceil(r.from)); i <= r.to; i++) { const b = s.dataByIndex(i); if (b) seen.push(b) }
      const hi = Math.max(...seen.map(b => Math.max(b.high, b.close * 1.0015))), lo = Math.min(...seen.map(b => b.low))
      return { time: seen[seen.length >> 1].time, price: Math.round((hi + (hi - lo) * 0.15) * 100) / 100 } })()`)
    const want = { ...picked, anchor: target, ink: INK }
    await type(field('anchor', 'time'), target.time); await type(field('anchor', 'price'), 0); await setColor(INK)
    const [day, clock] = new Date(target.time * 1000).toISOString().split('T')
    const form = await evaluate(`document.querySelector('${row} .plugin-menu-params').textContent`)
    check('time_preview_is_utc', form.includes(day) && form.includes(clock.slice(0, 5)) && /UTC|Z\b/.test(form), form)
    await click(`${row} [data-action=apply]`); await sleep(200)
    check('zero_price_rejected', (await evaluate(`document.querySelector('${row} .plugin-param-error').textContent`)) !== '' && j(await state()) === j(before), j(await state()))
    await type(field('anchor', 'price'), target.price)
    check('edits_change_nothing_before_apply', same(await draft(), want) && j(await state()) === j(before), j({ want, draft: await draft(), state: await state() }))
    await apply(want)
    const saved = await state()
    check('apply_commits_all_fields', same(saved.params, want) && same(saved.stored, want), j({ want, saved }))
    // Rebuild the form from the record, then Apply without touching anything.
    await click(`${row} [data-action=params]`); await openForm()
    const level = await evaluate(`document.querySelector('${field('level')}').value`)
    check('reopened_form_keeps_exact_price', level === want.level.toFixed(2) && same(await draft(), want), j({ level, want, draft: await draft() }))
    await apply(want)
    const again = await state()
    check('untouched_reapply_is_exact', same(again.params, want) && same(again.stored, want), j({ want, again }))
    await closeMenu(); await park(); await outputs('applied', want); await drawn('applied', want); await shot('vocab-applied')

    const old = await spot(0.4, 0.5); check('hover_bar_is_reachable', old.onChart && old.onBar, j(old)); await mouse('mouseMoved', old.x, old.y); await frames()
    const close = await evaluate(`__cvd.page.bars.find(b => b.time === ${old.time}).price_close`), hovered = await readout()
    check('readout_follows_hovered_bar', shows(hovered, close - want.level), j({ hovered, gap: close - want.level }))
    await park()

    // --------------------------------------------- reload, live bar, disable
    await reopen(); await ready(); await zoom(150); await park()
    check('reload_keeps_parameters', same((await state()).params, want) && await evaluate(`__cvd.records().get('${ID}').enabled`), j(await state()))
    await outputs('reloaded', want); await drawn('reloaded', want)
    const next = makeBar(ds().length), live = { ...next, time: next.time + 59 }; pushLive(live)
    await waitFor(`__cvd.values().get('${ID}/gap|source')?.has(${live.time}) && ${settled}`); await frames()
    await outputs('live_bar', want)

    await toggle(ID); await waitFor(`!__cvd.compute().running().includes('${ID}') && ${settled}`); await closeMenu(); await park()
    check('disable_clears_outputs', await evaluate(`![...__cvd.values().keys()].some(k => k.startsWith('${ID}/'))`) && !/\d/.test(await readout()), await readout())
    await toggle(ID); await ready(); await closeMenu(); await park(); await outputs('enabled_again', want)

    // ------------------------------------------------------------------ mobile
    await viewport(390, 844, true); await reopen(); await ready(); await zoom(60)
    const phone = await state()
    await startPick('anchor')
    const fits = await evaluate(`[${HINT}, document.querySelector('[data-action="cancel-pick"]')].map(e => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom] })`)
    check('mobile_hint_fits', fits.every(([l, t, r, b]) => l >= 0 && t >= 0 && r <= 390.5 && b <= 844.5 && r > l), j(fits))
    await shot('vocab-mobile-picking')
    // Holding past the 240 ms crosshair delay inspects a bar; it is not a pick.
    const held = await state(), hold = await spot(0.5, 0.5)
    await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: hold.x, y: hold.y }] })
    await sleep(360)
    await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await frames()
    const after = { armed: await evaluate(`!!(${HINT})`), menu: await evaluate(MENU_OPEN), state: await state() }
    const inspected = hold.onChart && hold.onBar && after.armed && !after.menu && j(after.state) === j(held)
    check('mobile_long_press_keeps_pick_armed', inspected, j({ armed: after.armed, menu: after.menu, hold, held, now: after.state }))
    if (!inspected) throw new Error('long press must leave the pick armed, the menu closed and parameters unchanged')
    await click('[data-action="cancel-pick"]'); await cancelled('mobile_cancel_button', phone)
    const tapped = await pick('mobile_pick', 'anchor', 0.5, 0.5, true)
    check('mobile_pick_changes_nothing_before_apply', j(await state()) === j(phone), j(await state()))
    await shot('vocab-mobile-form')
    await apply(tapped); await closeMenu(); await park()
    check('mobile_apply_commits', same((await state()).stored, tapped), j({ tapped, state: await state() }))
    await outputs('mobile', tapped)
    const wide = await evaluate(`[document.documentElement, document.body].filter(e => e.scrollWidth > e.clientWidth).map(e => e.tagName)`)
    check('mobile_no_horizontal_overflow', wide.length === 0, j(wide))
    await shot('vocab-mobile-applied')

    // ------------------------------------------------------------------ remove
    await openMenu(); await click(`${row} [data-action=remove]`)
    await waitFor(`!__cvd.records().has('${ID}') && /Removed/.test(__cvd.notice().text) && ${settled}`); await frames()
    check('remove_leaves_no_series', await evaluate(`${SERIES} === ${bare} && ![...__cvd.renderers().keys()].some(k => k.startsWith('${ID}/'))`) && !/\d/.test(await readout()), await readout())

    check('no_clipboard_or_download', (await evaluate('window.__blocked.length')) === 0)
    check('no_upload_requests', control.uploads.length === 0, control.uploads.join(','))
    check('no_external_network', external.length === 0, external.join(','))
    check('no_page_exceptions', consoleErrors.length === 0, consoleErrors.join('\n'))
  } finally {
    await shot('vocab-last').catch(() => {})
    await viewport(1440, 900, false).catch(() => {})
    if (guard) await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: guard }).catch(() => {})
  }
}
