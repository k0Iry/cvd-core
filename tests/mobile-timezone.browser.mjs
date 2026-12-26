// Small-screen layout and display time zone, on the assembled app with the
// real chart library. External suite of tests/local-wasm-browser.mjs:
//
//   CVD_LOCAL_SUITE=external CVD_EXTERNAL_SUITE=tests/mobile-timezone.browser.mjs \
//   CVD_WASM_DIR=<dir> [CVD_BOOK_WASM=<order-book plugin .wasm>] node tests/local-wasm-browser.mjs
//
// Without CVD_BOOK_WASM the order-book fold is checked on the un-hidden empty
// panel (layout only, reported as such). Never touches the clipboard.
// Writes screenshots and mobile-timezone.json to CVD_LOCAL_OUT.
import fs from 'node:fs'
import path from 'node:path'

// maxBar: small = two 44px control rows plus one status row; desktop = two rows.
const VIEWS = [
  { name: 'narrow-390x844', width: 390, height: 844, small: true, maxBar: 136, zone: 'Asia/Shanghai' },
  { name: 'landscape-844x390', width: 844, height: 390, small: true, maxBar: 136, zone: 'Europe/Dublin' },
  { name: 'desktop-1440x900', width: 1440, height: 900, small: false, maxBar: 110, zone: 'Asia/Shanghai' },
]
// Expected offsets are written out, not derived with the Intl code under test.
const ZONES = {
  'Asia/Shanghai': { bars: [8, 'GMT+8'], cases: [
    ['2023-07-22T04:26:00Z', 8, 'GMT+8'], ['2023-11-15T16:00:00Z', 8, 'GMT+8']] },
  'Europe/Dublin': { bars: [0, 'GMT'], cases: [
    ['2023-07-22T04:26:00Z', 1, 'GMT+1'], ['2023-07-21T23:00:00Z', 1, 'GMT+1'],
    ['2023-10-29T00:30:00Z', 1, 'GMT+1'], ['2023-10-29T01:30:00Z', 0, 'GMT']] }, // repeated autumn hour
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = n => String(n).padStart(2, '0')
// Intl spells a zero offset "GMT" or "GMT+0" depending on the ICU version.
const clean = s => String(s).replace(/[\u200e\u200f\u202a-\u202e]/g, '').replace(/\s+/g, ' ').trim().replace(/ GMT\+0$/, ' GMT')
const shifted = (sec, hours) => new Date((Math.floor(sec / 60) * 60 + hours * 3600) * 1000) // bars are 1m
const hm = d => `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
function crosshairText(sec, hours, suffix) {
  const d = shifted(sec, hours)
  return `${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} '${pad(d.getUTCFullYear() % 100)} ${hm(d)}${suffix ? ' ' + suffix : ''}`
}
function tickText(sec, hours) {
  const d = shifted(sec, hours), text = hm(d)
  return text === '00:00' ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` : text
}

// Records what the chart paints; a time zone change starts a new recording.
const RECORDER = `(() => {
  window.__paint = []
  const p = CanvasRenderingContext2D.prototype, fillText = p.fillText
  p.fillText = function (text, ...rest) { if (window.__paint.length < 20000) window.__paint.push(String(text)); return fillText.call(this, text, ...rest) }
  document.addEventListener('change', e => { if (e.target.id === 'display-tz') window.__paint = [] }, true)
})()`

export async function runExternalCases({ call, check, evaluate, waitFor, sleep, click, openMenu, importFile, toggle, control, reopen, external, consoleErrors, shot, OUT }) {
  const metrics = { book: process.env.CVD_BOOK_WASM ? 'plugin' : 'layout-only', views: {} }
  const j = JSON.stringify
  const frames = () => evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
  const visible = sel => evaluate(`(() => { const e = document.querySelector(${j(sel)}); return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility === 'visible' })()`)
  const resize = v => call('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: 1, mobile: v.small })
  const moveMouse = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

  // Paged history and the /health badge must be done before a before/after comparison.
  async function quiet() {
    await waitFor(`!__cvd.page.loadingOlder && !__cvd.page.loadingNewer && !/checking/.test(document.getElementById('source-state').textContent)`)
    let last = -1, since = Date.now()
    const deadline = Date.now() + 20000
    while (Date.now() - since < 600) {
      if (Date.now() > deadline) throw new Error('history did not settle')
      if (control.history.length !== last) { last = control.history.length; since = Date.now() }
      await sleep(50)
    }
    await frames()
  }
  const chartState = async () => ({
    history: control.history.length, sockets: control.wsUpgrades,
    ...await evaluate(`(() => { const r = __cvd.chart.timeScale().getVisibleLogicalRange(), t = __cvd.chart.timeScale().getVisibleRange(), b = document.getElementById('chart').getBoundingClientRect()
      return { range: [r.from, r.to], times: [t.from, t.to], box: [b.x, b.y, b.width, b.height], revision: __cvd.revision(), bars: JSON.stringify(__cvd.page.bars),
        series: JSON.stringify(__cvd.chart.panes().map(p => p.getSeries().map(s => s.data()))) } })()`),
  })
  const brief = s => j({ ...s, bars: s.bars.length, series: s.series.length })

  // Size, position and hit target of controls, as a user would reach them.
  const reach = sels => evaluate(`${j(sels)}.map(sel => {
    const e = document.querySelector(sel); if (!e || !e.getClientRects().length) return { sel, missing: true }
    const t = e.type === 'checkbox' ? e.closest('label') : e, b = t.getBoundingClientRect(), hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
    return { sel, w: b.width, h: b.height, inside: b.left >= -0.5 && b.top >= -0.5 && b.right <= innerWidth + 0.5 && b.bottom <= innerHeight + 0.5, hit: !!hit && t.contains(hit) } })`)
  async function checkReach(name, sels, touch) {
    const got = await reach(sels)
    check(name, got.every(c => !c.missing && c.inside && c.hit && (!touch || (c.w >= 39.5 && c.h >= 43.5))), j(got))
    return got
  }
  async function checkOverflow(name, v) {
    const o = await evaluate(`(() => { const s = e => ({ sw: e.scrollWidth, cw: e.clientWidth }), bar = document.querySelector('.bar'), limit = ${v.width}
      const out = [...document.querySelectorAll('.bar, .bar *, #wrap, #chart, #book-panel, #book-toggle')].filter(e => e.getClientRects().length && getComputedStyle(e).position !== 'absolute')
        .filter(e => { const b = e.getBoundingClientRect(); return b.left < -0.5 || b.right > limit + 0.5 }).map(e => e.id || e.className || e.tagName)
      return { inner: innerWidth, html: s(document.documentElement), body: s(document.body), bar: s(bar), wrap: s(document.getElementById('wrap')), out } })()`)
    check(name, o.inner === v.width && !o.out.length && [o.html, o.body, o.bar, o.wrap].every(s => s.sw <= s.cw), j(o))
  }

  // Picks a zone in the real select, by keyboard where the platform changes a
  // closed select with arrow keys, otherwise through its change event.
  async function pickZone(value) {
    const folded = await visible('#bar-more-btn')
    if (folded) { await click('#bar-more-btn'); await waitFor(`document.getElementById('bar-more').matches(':popover-open')`) }
    await evaluate(`document.getElementById('display-tz').focus()`)
    const [k, code] = value === 'utc' ? ['ArrowDown', 40] : ['ArrowUp', 38]
    for (const type of ['rawKeyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: code })
    await sleep(100)
    let input = 'keyboard'
    if (await evaluate(`document.getElementById('display-tz').value !== ${j(value)}`)) {
      input = 'change-event'
      await evaluate(`(() => { const s = document.getElementById('display-tz'); s.blur(); s.value = ${j(value)}; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    }
    if (folded) { await click('#bar-more-btn'); await waitFor(`!document.getElementById('bar-more').matches(':popover-open')`) }
    await frames()
    const ticks = await evaluate(`[...new Set(window.__paint)]`)
    return { input, ticks: ticks.map(clean).filter(t => /^\d\d:\d\d$/.test(t)).sort() }
  }
  // Hovers the chart; returns the painted crosshair label and its bar time.
  async function crosshair() {
    const p = await evaluate(`(() => { window.__hover = null; window.__paint = []
      if (!window.__hooked) { window.__hooked = true; __cvd.chart.subscribeCrosshairMove(e => { window.__hover = e.time ?? null }) }
      const b = document.getElementById('chart').getBoundingClientRect(); return { x: b.x + b.width * 0.4, y: b.y + Math.min(b.height, innerHeight - b.y) * 0.5 } })()`)
    await moveMouse(p.x, p.y); await waitFor('window.__hover !== null'); await frames()
    const got = await evaluate(`({ time: window.__hover, paint: window.__paint })`)
    await moveMouse(1, 1); await waitFor('window.__hover === null'); await frames()
    return { time: got.time, text: got.paint.map(clean).filter(t => /^\d\d [A-Z][a-z]{2} '\d\d /.test(t)).at(-1) ?? null }
  }
  // Runs the callbacks installed on the chart, not copies of them.
  const callbacks = times => evaluate(`(() => { const o = __cvd.chart.options(); return ${j(times)}.map(t => ({ cross: o.localization.timeFormatter(t), tick: o.timeScale.tickMarkFormatter(t, 3, 'en'), day: o.timeScale.tickMarkFormatter(t, 2, 'en') })) })()`)

  async function timezoneCase(v, m) {
    const zone = ZONES[v.zone], [hours, suffix] = zone.bars, tag = `${v.name}_tz`
    await evaluate(`(() => { const mid = Math.floor(__cvd.page.bars.length / 2); __cvd.chart.timeScale().setVisibleLogicalRange({ from: mid - 45, to: mid + 45 }) })()`)
    await quiet()
    const before = await chartState()
    const localHover = await crosshair()
    check(`${tag}_local_crosshair_painted`, localHover.text === crosshairText(localHover.time, hours, suffix), j(localHover))

    const times = zone.cases.map(([iso]) => Date.parse(iso) / 1000)
    let got = await callbacks(times)
    check(`${tag}_local_callbacks_follow_dst`, got.every((g, i) => { const [, h, s] = zone.cases[i]
      return clean(g.cross) === crosshairText(times[i], h, s) && g.tick === tickText(times[i], h) && typeof g.day === 'string' }), j(got))

    const utc = await pickZone('utc')
    const utcHover = await crosshair()
    check(`${tag}_utc_crosshair_painted`, utcHover.time === localHover.time && utcHover.text === crosshairText(utcHover.time, 0, ''), j(utcHover))
    got = await callbacks(times)
    check(`${tag}_utc_callbacks`, got.every((g, i) => clean(g.cross) === crosshairText(times[i], 0, '') && g.tick === hm(shifted(times[i], 0)) && g.day === null), j(got))
    await quiet()
    const inUtc = await chartState()
    check(`${tag}_to_utc_keeps_data_and_viewport`, j(inUtc) === j(before), `${brief(before)} -> ${brief(inUtc)}`)
    await shot(`tz-${v.name}-utc`)

    const local = await pickZone('local')
    // Same tick marks, moved by the offset; local midnight is painted as a date.
    const want = utc.ticks.map(t => { const [h, min] = t.split(':').map(Number); return `${pad((h + hours + 24) % 24)}:${pad(min)}` }).filter(t => t !== '00:00').sort()
    check(`${tag}_painted_ticks_move_by_offset`, utc.ticks.length >= 2 && want.length > 0 && j(local.ticks.filter(t => t !== '00:00')) === j(want), j({ utc: utc.ticks, local: local.ticks, want }))
    await quiet()
    const back = await chartState()
    check(`${tag}_to_local_keeps_data_and_viewport`, j(back) === j(before), `${brief(before)} -> ${brief(back)}`)
    Object.assign(m, { zone: v.zone, tz_input: utc.input, crosshair: { local: localHover.text, utc: utcHover.text }, ticks: { local: local.ticks, utc: utc.ticks } })

    for (const value of ['utc', 'local']) {
      await pickZone(value)
      await reopen()
      const kept = await evaluate(`({ stored: localStorage.getItem('cvd_display_tz'), shown: document.getElementById('display-tz').value })`)
      const [label] = await callbacks([times[0]]), [, h, s] = zone.cases[0]
      check(`${tag}_${value}_survives_reload`, kept.stored === value && kept.shown === value && clean(label.cross) === (value === 'utc' ? crosshairText(times[0], 0, '') : crosshairText(times[0], h, s)), j({ kept, label }))
    }
  }

  async function layoutCase(v, m) {
    await quiet()
    const bar = await evaluate(`(() => { const e = document.querySelector('.bar'), c = document.getElementById('chart').getBoundingClientRect(); return { height: e.getBoundingClientRect().height, scroll: e.scrollHeight, client: e.clientHeight, chart: [c.width, c.height] } })()`)
    Object.assign(m, { toolbar_height: bar.height, chart: bar.chart })
    check(`${v.name}_toolbar_height`, bar.height <= v.maxBar && bar.scroll <= bar.client + 1, j(bar))
    await checkOverflow(`${v.name}_no_horizontal_overflow`, v)
    const always = ['#exchange', '#symbol', '#market', '#tf', '.plugin-menu-trigger', '#screenshot-btn', '#screenshot-toggle']
    const settings = ['#toggle-agg', '#display-tz']
    m.controls = (await checkReach(`${v.name}_toolbar_controls_reachable`, [...always, ...(v.small ? ['#bar-more-btn'] : settings)], v.small)).map(c => [c.sel, Math.round(c.w), Math.round(c.h)])
    check(`${v.name}_settings_folded_only_when_small`, (await visible('#bar-more-btn')) === v.small && (await visible('#display-tz')) === !v.small)
    await shot(`layout-${v.name}`)

    await openMenu()
    await checkReach(`${v.name}_indicator_menu_reachable`, ['#plugin-menu', '.plugin-import-btn'], false)
    await click('.plugin-menu-trigger'); await waitFor(`document.getElementById('plugin-menu').hidden`)
    await click('#screenshot-toggle'); await waitFor(`!document.getElementById('screenshot-menu').hidden`)
    await checkReach(`${v.name}_screenshot_menu_reachable`, ['#screenshot-copy', '#screenshot-download'], false) // located, never pressed
    await click('#screenshot-toggle'); await waitFor(`document.getElementById('screenshot-menu').hidden`)

    if (!v.small) return
    await click('#bar-more-btn'); await waitFor(`document.getElementById('bar-more').matches(':popover-open')`); await frames()
    await checkReach(`${v.name}_more_panel_reachable`, ['#bar-more', ...settings], true)
    check(`${v.name}_more_panel_lists_statuses`, await evaluate(`document.querySelectorAll('#bar-details dt').length >= 3`))
    await shot(`more-${v.name}`)
    await click('#bar-more-btn'); await waitFor(`!document.getElementById('bar-more').matches(':popover-open')`)
  }

  async function bookCase(v, m) {
    if (metrics.book === 'layout-only') await evaluate(`document.getElementById('book-panel').hidden = false`)
    await waitFor(`!document.getElementById('book-panel').hidden`); await sleep(200); await frames()
    const size = () => evaluate(`(() => { const c = document.getElementById('chart').getBoundingClientRect(), p = document.getElementById('book-panel'), b = p.getBoundingClientRect()
      return { chart: [c.width, c.height], book: [b.width, b.height], hidden: p.hidden, expanded: document.getElementById('book-toggle').getAttribute('aria-expanded') } })()`)
    const open = await size()
    await checkOverflow(`${v.name}_book_no_horizontal_overflow`, v)
    if (!v.small) {
      check(`${v.name}_book_beside_chart_without_fold`, !(await visible('#book-toggle')) && open.book[0] > 200 && open.chart[0] > 600, j(open))
      m.book = { open }
      return shot(`book-${v.name}`)
    }
    const axis = v.width > v.height ? 0 : 1 // landscape gains width, portrait gains height
    await checkReach(`${v.name}_book_fold_reachable`, ['#book-toggle'], true)
    await shot(`book-${v.name}-open`)
    await click('#book-toggle'); await sleep(200); await frames()
    const folded = await size()
    check(`${v.name}_book_folds_and_chart_grows`, open.expanded === 'true' && folded.expanded === 'false' && !folded.hidden && folded.book[axis] <= 60 && folded.chart[axis] - open.chart[axis] >= 100, j({ open, folded }))
    await checkReach(`${v.name}_book_unfold_reachable`, ['#book-toggle'], true)
    await shot(`book-${v.name}-folded`)
    await click('#book-toggle'); await sleep(200); await frames()
    const again = await size()
    check(`${v.name}_book_unfolds_to_same_layout`, j(again) === j(open), j({ open, again }))
    m.book = { open, folded }
  }

  let recorder
  try {
    recorder = (await call('Page.addScriptToEvaluateOnNewDocument', { source: RECORDER })).identifier
    for (const [i, v] of VIEWS.entries()) {
      const m = metrics.views[v.name] = {}
      await call('Emulation.setTimezoneOverride', { timezoneId: v.zone })
      await resize(v); await reopen()
      if (i === 0) check('tz_defaults_to_browser_local', await evaluate(`localStorage.getItem('cvd_display_tz') === null && document.getElementById('display-tz').value === 'local'`))
      await layoutCase(v, m)
      await timezoneCase(v, m)
    }
    if (process.env.CVD_BOOK_WASM) { // still on the desktop view
      const known = await evaluate('[...__cvd.records().keys()]')
      const notice = await importFile(path.resolve(process.env.CVD_BOOK_WASM))
      check('book_plugin_imported', notice.kind === 'ok', j(notice))
      await toggle(await evaluate(`[...__cvd.records().keys()].find(k => !${j(known)}.includes(k))`))
      await waitFor(`!document.getElementById('book-panel').hidden`)
    }
    for (const v of VIEWS) { await resize(v); await reopen(); await bookCase(v, metrics.views[v.name]) }

    check('no_upload_requests', control.uploads.length === 0, control.uploads.join(','))
    check('no_external_network', external.length === 0, external.join(','))
    check('no_page_exceptions', consoleErrors.length === 0, consoleErrors.join('\n'))
  } finally {
    fs.writeFileSync(path.join(OUT, 'mobile-timezone.json'), JSON.stringify(metrics, null, 2))
    for (const [name, m] of Object.entries(metrics.views)) console.log(`METRIC ${name} toolbar=${m.toolbar_height} chart=${m.chart} zone=${m.zone} input=${m.tz_input} book=${metrics.book}`)
    if (recorder) await call('Page.removeScriptToEvaluateOnNewDocument', { identifier: recorder }).catch(() => {})
    await call('Emulation.setTimezoneOverride', { timezoneId: '' }).catch(() => {})
  }
}
