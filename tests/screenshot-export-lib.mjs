// Pure pixel/geometry helpers for the CVD_REPLAY_EXPORT=1 replay pass. They
// inspect the PNG the app actually exported (never a viewport capture).
const px = (img, x, y) => { const i = (y * img.width + x) * 4; return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]] }
// Depth bars are translucent green/red over either theme, so classify by hue.
export const isBid = ([r, g, b, a]) => a > 200 && g - r > 25 && g - b > 12
export const isAsk = ([r, g, b, a]) => a > 200 && r - g > 25 && r - b > 25
export const median = v => v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : 0
const clip = (img, r) => ({ x0: Math.max(0, Math.round(r.x)), y0: Math.max(0, Math.round(r.y)), x1: Math.min(img.width, Math.round(r.x + r.w)), y1: Math.min(img.height, Math.round(r.y + r.h)) })

// Export geometry of static/js/screenshot.js, CSS px: PAD around the captured
// union on the left/right/bottom, and a header of 30 px (one 18 px text line)
// plus 18 px per wrapped line on top.
export const PAD = 8, LINE = 18
export const headerHeight = lines => 12 + LINE * lines

// Classify the export from measured CSS rects (chart/book, relative to the
// captured union): 'chart' (no book, no gutter), 'side' or 'stack', with every
// region in image px, or null (wrong size: header, padding, book or DPR).
export function exportLayout(img, geom, { tol = 1.5, maxLines = 6 } = {}) {
  const k = geom.dpr, { chart: c, book: b } = geom, all = b ? [c, b] : [c]
  const w = Math.max(...all.map(r => r.x + r.w)), h = Math.max(...all.map(r => r.y + r.h))
  const top = img.height / k - h - PAD, lines = Math.round((top - 12) / LINE)
  if (Math.abs(img.width / k - (w + 2 * PAD)) > tol || lines < 1 || lines > maxLines || Math.abs(top - headerHeight(lines)) > tol) return null
  const kind = !b ? 'chart' : b.x >= c.x + c.w ? 'side' : b.y >= c.y + c.h ? 'stack' : null
  if (!kind) return null
  const header = headerHeight(lines), at = r => r && { x: (PAD + r.x) * k, y: (header + r.y) * k, w: r.w * k, h: r.h * k }
  return { kind, lines, header, at, chart: at(c), book: at(b) }
}

// Header text ink of each line, and any ink in the three outer padding strips
// (inset 1 CSS px for antialiasing), which must stay plain page background.
export function frameInk(img, L, k) {
  const W = img.width, y = L.header * k, m = (PAD - 2) * k
  const strips = [{ x: k, y, w: m, h: img.height - y }, { x: W - k - m, y, w: m, h: img.height - y }, { x: 0, y: img.height - k - m, w: W, h: m }]
  return {
    lines: Array.from({ length: L.lines }, (_, i) => neutralInk(img, { x: 0, y: (PAD + LINE * i) * k, w: W, h: LINE * k }).ink),
    padding: strips.map(r => { const d = depthBars(img, r); return neutralInk(img, r, 6).ink + d.bid.px + d.ask.px }),
  }
}

// Per side: coloured px, median y, and bar width (px span) of each image row.
export function depthBars(img, rect) {
  const { x0, y0, x1, y1 } = clip(img, rect), out = {}
  for (const [side, hit] of [['bid', isBid], ['ask', isAsk]]) {
    const ys = [], spans = []; let n = 0
    for (let y = y0; y < y1; y++) {
      let c = 0, lo = -1, hi = -1
      for (let x = x0; x < x1; x++) if (hit(px(img, x, y))) { c++; if (lo < 0) lo = x; hi = x }
      n += c
      if (c >= 4) { ys.push(y); spans.push(hi - lo + 1) }
    }
    out[side] = { px: n, rows: ys.length, midY: median(ys), span: median(spans), widths: new Set(spans.map(s => Math.round(s / 4))).size }
  }
  return out
}

// Neutral (text-like) ink: low saturation and far from the dominant colour.
// Candles, histogram and depth bars are saturated; grid lines are faint.
export function neutralInk(img, rect, contrast = 60) {
  const { x0, y0, x1, y1 } = clip(img, rect), hist = new Map(), cols = new Set(), rows = new Set()
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const [r, g, b] = px(img, x, y), k = (r << 16) | (g << 8) | b; hist.set(k, (hist.get(k) || 0) + 1) }
  let bg = 0, n = -1
  for (const [k, v] of hist) if (v > n) { bg = k; n = v }
  const lum = (r, g, b) => (r + g + b) / 3, bl = lum(bg >> 16, (bg >> 8) & 255, bg & 255)
  let ink = 0
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const [r, g, b] = px(img, x, y)
    if (Math.max(r, g, b) - Math.min(r, g, b) < 45 && Math.abs(lum(r, g, b) - bl) > contrast) { ink++; cols.add(x); rows.add(y) }
  }
  return { ink, cols: cols.size, rows: rows.size, width: Math.max(0, x1 - x0), bgLum: Math.round(bl) }
}
