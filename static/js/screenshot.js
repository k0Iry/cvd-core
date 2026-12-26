// Click-time PNG composition of the visible workspace: the native chart bitmap
// plus pane labels and (when shown) the order-book panel, painted from their
// current DOM text, geometry and computed styles. Synchronous and read-only:
// nothing here mutates the page, loads resources or runs per tick. Content
// scrolled or clipped out of view stays out.

const PAD = 8
const SKIP = "label, button, input, [hidden]"
const px = v => parseFloat(v) || 0
const visible = r => r.right - r.left > 0 && r.bottom - r.top > 0
const intersect = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) })
const fontOf = s => `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`

// Padding box without scrollbars: what an overflow container really shows.
function scrollport(el) {
    const r = el.getBoundingClientRect(), left = r.left + el.clientLeft, top = r.top + el.clientTop
    return { left, top, right: left + el.clientWidth, bottom: top + el.clientHeight }
}

function boxPath(ctx, r, radius) {
    const w = r.right - r.left, h = r.bottom - r.top
    ctx.beginPath()
    ctx.roundRect(r.left, r.top, w, h, Math.max(0, Math.min(radius, w / 2, h / 2)))
}

function paintBox(ctx, r, s) {
    boxPath(ctx, r, px(s.borderTopLeftRadius))
    ctx.fillStyle = s.backgroundColor
    ctx.fill()
    // Depth bar: a hard-stop gradient, `to left|right, <color> <width>%, …`.
    const bar = /to (left|right), (rgba?\([^)]*\)) ([\d.]+)%/.exec(s.backgroundImage)
    if (bar) {
        const w = (r.right - r.left) * Math.min(100, Number(bar[3])) / 100
        ctx.fillStyle = bar[2]
        ctx.fillRect(bar[1] === "left" ? r.right - w : r.left, r.top, w, r.bottom - r.top)
    }
    const top = px(s.borderTopWidth), bottom = px(s.borderBottomWidth), left = px(s.borderLeftWidth)
    if (top && left) {
        const i = top / 2
        boxPath(ctx, { left: r.left + i, top: r.top + i, right: r.right - i, bottom: r.bottom - i }, px(s.borderTopLeftRadius) - i)
        ctx.lineWidth = top
        ctx.strokeStyle = s.borderTopColor
        ctx.stroke()
    } else {
        ctx.fillStyle = s.borderTopColor
        ctx.fillRect(r.left, r.top, r.right - r.left, top)
        ctx.fillStyle = s.borderBottomColor
        ctx.fillRect(r.left, r.bottom - bottom, r.right - r.left, bottom)
    }
}

// Glyphs go where the browser laid them out, so wrapping, alignment, letter
// spacing and tabular digits (which canvas cannot request) all carry over.
function paintText(ctx, node, el, s, maxRight) {
    const range = document.createRange(), glyphs = []
    let at = 0
    for (const ch of node.data) {
        range.setStart(node, at)
        range.setEnd(node, at += ch.length)
        const r = range.getBoundingClientRect()
        if (r.width && ch.trim()) glyphs.push({ ch: s.textTransform === "uppercase" ? ch.toUpperCase() : ch, r })
    }
    if (!glyphs.length) return
    ctx.font = fontOf(s)
    ctx.fillStyle = s.color
    const ascent = ctx.measureText("x").fontBoundingBoxAscent
    const tabular = s.fontVariantNumeric.includes("tabular-nums")
    const own = s.textOverflow === "ellipsis" ? scrollport(el).right - px(s.paddingRight) : Infinity
    const edge = Math.min(own, maxRight)
    const cut = glyphs.at(-1).r.right > edge + 1
    const limit = cut ? edge - ctx.measureText("…").width : Infinity
    let end = glyphs[0].r.left
    for (const { ch, r } of glyphs) {
        if (r.right > limit) break
        const inset = tabular && ch >= "0" && ch <= "9" ? (r.width - ctx.measureText(ch).width) / 2 : 0
        ctx.fillText(ch, r.left + inset, r.top + ascent)
        end = r.right
    }
    if (cut && end <= limit) ctx.fillText("…", end, glyphs[0].r.top + ascent)
}

// A mode <select> contributes its chosen text, not its control chrome.
function paintSelected(ctx, el, r, s) {
    ctx.font = fontOf(s)
    ctx.fillStyle = s.color
    const m = ctx.measureText("x")
    ctx.fillText(el.selectedOptions[0]?.textContent ?? "", r.left + px(s.borderLeftWidth) + px(s.paddingLeft),
        (r.top + r.bottom + m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2)
}

// `maxRight` shortens boxes and ellipsizes text that would run past it.
function paintElement(ctx, el, clip, maxRight = Infinity) {
    if (el.matches(SKIP)) return
    const box = el.getBoundingClientRect()
    const r = { left: box.left, top: box.top, right: Math.min(box.right, maxRight), bottom: box.bottom }
    if (visible(box) && !visible(r)) return
    if (visible(r) && !visible(intersect(r, clip))) return
    const s = getComputedStyle(el)
    if (s.display === "none" || s.visibility !== "visible" || (!visible(r) && s.display !== "contents")) return
    ctx.save()
    ctx.globalAlpha *= Number(s.opacity)
    if (el.tagName === "SELECT") paintSelected(ctx, el, r, s)
    else {
        if (s.display !== "contents") paintBox(ctx, r, s)
        if (s.overflowX !== "visible") {
            const port = scrollport(el)
            clip = intersect(clip, port)
            boxPath(ctx, port, px(s.borderTopLeftRadius) - px(s.borderTopWidth))
            ctx.clip()
        }
        for (const child of el.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) paintText(ctx, child, el, s, maxRight - px(s.paddingRight))
            else if (child.nodeType === Node.ELEMENT_NODE) paintElement(ctx, child, clip, maxRight - px(s.paddingRight))
        }
    }
    ctx.restore()
}

// Word-wrapped header; `draw` false only measures. Returns the used height.
function header(ctx, items, family, width, draw) {
    const line = 18
    let x = PAD, y = PAD
    for (const { text, color, weight = 500 } of items) {
        ctx.font = `${weight} 13px ${family}`
        ctx.fillStyle = color
        const space = ctx.measureText(" ").width
        for (const word of text.split(/\s+/)) {
            const w = ctx.measureText(word).width
            if (x > PAD && x + w > width - PAD) { x = PAD; y += line }
            if (draw) ctx.fillText(word, x, y + 13)
            x += w + space
        }
        x += 12
    }
    return y + line
}

export function composeScreenshot({ canvas, priceAxisWidth = 0, readoutLabel = null, timeZone = "UTC", chartEl, bookEl, labelsEl, symbol, exchange, market, timeframe, aggregate, now, grouping }) {
    const port = scrollport(chartEl.parentElement)
    const chartRect = chartEl.getBoundingClientRect()
    const chartView = intersect(chartRect, port)
    const bookView = bookEl && !bookEl.hidden ? intersect(bookEl.getBoundingClientRect(), port) : null
    const showBook = !!bookView && visible(bookView)
    const views = [chartView, showBook && bookView].filter(v => v && visible(v))
    if (!views.length) throw new Error("Nothing visible to capture")
    const left = Math.min(...views.map(v => v.left)) - PAD, top = Math.min(...views.map(v => v.top))
    const width = Math.max(...views.map(v => v.right)) + PAD - left, height = Math.max(...views.map(v => v.bottom)) + PAD - top

    // Everything painted here is native at the display ratio. The chart bitmap
    // normally is too: takeScreenshot() copies the library's own backing
    // canvases 1:1. Those follow device-pixel-content-box, which can disagree
    // with devicePixelRatio (e.g. emulated mobile viewports), so a bitmap made
    // at another ratio is resampled to its CSS size instead.
    const scale = globalThis.devicePixelRatio || 1
    // The library floors its size to even CSS pixels.
    const even = v => Math.floor(v) - Math.floor(v) % 2
    const chartWidth = even(chartEl.clientWidth), chartHeight = even(chartEl.clientHeight)
    const native = Math.abs(canvas.width - chartWidth * scale) <= 3 * scale

    const page = getComputedStyle(document.body)
    const text = page.color, muted = page.getPropertyValue("--muted").trim() || text
    const items = [
        { text: symbol, color: text, weight: 600 },
        { text: `${exchange} · ${market}`, color: text },
        { text: timeframe, color: text },
        { text: aggregate ? "Agg on · chart aggregates sources" : "Agg off", color: text },
        { text: `Chart times: ${timeZone}`, color: text },
        { text: `Captured ${now.toISOString().slice(0, 19).replace("T", " ")} UTC`, color: muted },
    ]
    if (readoutLabel !== null) items.push({ text: `Indicator readouts: historical bar ${readoutLabel}`, color: text })
    if (showBook) {
        items.push({ text: `Book: single source${aggregate ? " (not aggregated)" : ""}`, color: muted })
        const boxes = [...bookEl.querySelectorAll("[data-plugin]")].filter(b => visible(intersect(b.getBoundingClientRect(), bookView)))
        for (const box of boxes) {
            const group = grouping?.get(box.dataset.plugin)
            if (!group) continue
            const name = boxes.length > 1 ? `${box.firstElementChild?.textContent.split(" · ")[0]} ` : ""
            items.push({ text: `${name}grouping ${group}`, color: muted })
        }
    }

    const out = document.createElement("canvas")
    const ctx = out.getContext("2d")
    const headerHeight = Math.ceil(header(ctx, items, page.fontFamily, width, false)) + 4
    out.width = Math.ceil(width * scale)
    out.height = Math.ceil((headerHeight + height) * scale)
    ctx.fillStyle = page.backgroundColor
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.scale(scale, scale)
    header(ctx, items, page.fontFamily, width, true)

    // From here on, coordinates are the page's own client coordinates.
    ctx.translate(-left, headerHeight - top)
    ctx.beginPath()
    ctx.rect(port.left, port.top, port.right - port.left, port.bottom - port.top)
    ctx.clip()
    if (visible(chartView)) {
        const s = getComputedStyle(chartEl), inner = scrollport(chartEl)
        ctx.save()
        paintBox(ctx, chartRect, s)
        boxPath(ctx, inner, px(s.borderTopLeftRadius) - px(s.borderTopWidth))
        ctx.clip()
        // On whole device pixels, so a native bitmap is never resampled.
        ctx.save()
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.imageSmoothingQuality = "high"
        ctx.drawImage(canvas, Math.round((inner.left - left) * scale), Math.round((inner.top - top + headerHeight) * scale),
            native ? canvas.width : Math.round(chartWidth * scale), native ? canvas.height : Math.round(chartHeight * scale))
        ctx.restore()
        if (labelsEl) paintElement(ctx, labelsEl, intersect(inner, port), inner.left + chartWidth - priceAxisWidth - 4)
        ctx.restore()
    }
    if (showBook) paintElement(ctx, bookEl, bookView)
    return out
}
