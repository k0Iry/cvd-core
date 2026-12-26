// Browser application: configuration, DOM controls, preferences, the
// indicator menu, history/WebSocket data flow and chart orchestration.
// Plugin scheduling and accepted indicator values are owned by the Rust
// coordinator (via ../wasm-host/host-bridge.js); this file applies its read-only
// view. Descriptor/renderer/readout presentation lives in ./chart.js.
import * as LightweightCharts from "lightweight-charts"
import { createDualRangeHistogramSeries } from "@tradingview/lwc-plugin-dual-range-histogram-series"
import { activeGroupOutput, buildRegistry, describePlugin, heldByLayout, readoutText, createOutputRenderer, createPriceAutoscale, createTimeLabelFormatters, createDisplayTimes, displayTimeZone, decodeHistoryQuality, mergeHistoryQuality, qualityDisplay, sourceStatusDisplay, PRICE_UP_COLOR, PRICE_DOWN_COLOR, CURRENT_PRICE_COLOR, barClose, candlePoint, barOpenTime, TF_SECONDS } from "./chart.js?v=local-wasm-27"
import { createBookPanel, isBookDescriptor, optionAvailability } from "./book-panel.js?v=local-wasm-27"
import { composeScreenshot } from "./screenshot.js?v=local-wasm-27"
import { WasmPluginHost, createCoordinator, createLocalCompute, openPluginDb, checkImportFile, classifyImport, sha256Hex, sameBytes, importMessage, validRecord, parseParamInput, diagText } from "/wasm-host/host-bridge.js?v=local-wasm-27"

// ============================================================ configuration
const CONFIG = {
    RENDER_WINDOW_SIZE: 3200,
    RENDER_WINDOW_BUFFER: 512,
    // Display page size only. Indicator warm-up is declared by each local
    // plugin (descriptor context) and satisfied by the browser from the shared
    // canonical cache, prepending older pages when needed (maybeWarmup).
    HISTORY_PAGE_SIZE: 1600,
    // Rebuilding every segmented-lines output touches a lot of chart state.
    // Keep realtime candles/line/histogram outputs instant, but throttle full
    // segmented refreshes.
    SEGMENTED_REALTIME_REFRESH_MS: 2000,
    EDGE_TRIGGER: 30,
    FETCH_COOLDOWN: 300,
    // Periodic live catch-up: reconciles the open socket against stored history.
    LIVE_RECONCILE_MS: 30000,
    // Bounded canonical cache for long sessions: once it exceeds the cap, the
    // oldest side (never the viewport, its render buffer or declared warm-up
    // context) is dropped down to cap - trim, so full resets stay rare.
    CACHE_MAX_BARS: 9600,
    CACHE_TRIM_BARS: 1600,
    // Bounds one /history request including its response body.
    HISTORY_TIMEOUT_MS: 15000,
    // First-load retry backoff (doubles per failure, capped).
    INITIAL_RETRY_MS: 1000,
    INITIAL_RETRY_MAX_MS: 30000,
    // Half-open socket detection. The server sends {type:"heartbeat"} every
    // 15 s. The silent-socket watchdog is armed from onopen and any frame
    // restarts the window, so an opened socket that never speaks (and one that
    // never opens) cannot stay "syncing".
    WS_HEARTBEAT_STALE_MS: 45000,
    WS_LIVENESS_CHECK_MS: 5000,
    WS_CONNECT_TIMEOUT_MS: 20000,
}

const THEMES = {
    day: {
        bg: "#f6f8fb",
        panel: "#ffffff",
        border: "rgba(0,0,0,0.08)",
        text: "#1d2430",
        muted: "#6b768a",
        accent: "#2f80ed",
        accent2: "#f2994a",
        chartBg: "#f8f9fc",
        grid: "#e4e8ee",
    },
    night: {
        bg: "#0f1115",
        panel: "rgba(255,255,255,0.04)",
        border: "rgba(255,255,255,0.08)",
        text: "#e8ecf2",
        muted: "#8b94a7",
        accent: "#56ccf2",
        accent2: "#f2c94c",
        chartBg: "#11161f",
        grid: "#1f2530",
    },
}

const FALLBACK_EXCHANGE_META = {
    binance: {
        markets: ["spot", "usdm", "coinm"],
        symbols: ["BTC", "ETH"],
    },
    coinbase: {
        markets: ["spot", "usdc"],
        symbols: ["BTC", "ETH"],
    },
}

// Stable source identities. Metadata must match the complete descriptor before
// a market is offered; the offline fallback deliberately excludes Binance USDC.
const source = (exchange, market, symbol) => {
    const category = market === "spot" || market === "spot_usdc" ? "spot" : "contract"
    const quote_asset = exchange === "coinbase" ? (market === "spot" ? "USD" : "USDC")
        : market === "coinm" ? "USD" : market.endsWith("_usdc") ? "USDC" : "USDT"
    return { exchange, market, symbol,
        native_symbol: exchange === "coinbase" ? (market === "spot" ? `${symbol}-USD` : `${symbol}_USDC-PERPETUAL`)
            : market === "coinm" ? `${symbol}USD_PERP` : `${symbol}${quote_asset}`,
        category, contract_kind: category === "spot" ? null : market === "coinm" ? "inverse" : "linear",
        quote_asset, settlement_asset: category === "spot" ? null : market === "coinm" ? symbol : quote_asset }
}
// Catalog: [exchange, [[market, book]]]. `book` is the explicit page-owned
// Book capability (a chart market may be chart-only with book=false).
const SOURCE_CATALOG = [
    ["binance", [["spot", true], ["spot_usdc", true], ["usdm", true], ["usdm_usdc", true], ["coinm", true]]],
    ["coinbase", [["spot", true], ["usdc", true]]],
]
const SOURCE_INSTRUMENTS = {}
// Kept beside (not inside) the descriptors so `/meta` validation still compares
// only wire fields and metadata can never grant Book capability.
const SOURCE_BOOK = {}
for (const [exchange, markets] of SOURCE_CATALOG) for (const [market, book] of markets) for (const symbol of ["BTC", "ETH"]) {
    const key = `${exchange}:${market}:${symbol}`
    SOURCE_INSTRUMENTS[key] = source(exchange, market, symbol)
    SOURCE_BOOK[key] = book === true
}
const sourceKey = (exchange, market, symbol) => `${exchange}:${market}:${symbol}`
// Fails closed: unknown, chart-only (book=false) or missing capability.
const bookCapable = src => {
    if (!src) return false
    const key = sourceKey(src.exchange, src.market, src.symbol)
    return !!SOURCE_INSTRUMENTS[key] && SOURCE_BOOK[key] === true
}
const sourceSeries = market => market === "spot" || market === "spot_usdc" ? "spot-v1" : "contracts-drb-v1"
const fallbackSource = descriptor => descriptor.market !== "spot_usdc" && descriptor.market !== "usdm_usdc"
function validInstrument(item) {
    if (!item || typeof item !== "object") return false
    const expected = SOURCE_INSTRUMENTS[sourceKey(item.exchange, item.market, item.symbol)]
    return !!expected && Object.keys(expected).every(field => item[field] === expected[field])
}
const STORAGE_KEY = "cvd_prefs_v1"
const DEFAULT_TITLE = "CVD"

// ============================================================ DOM controls
const elements = Object.fromEntries(Object.entries({ exchangeSel: "exchange", symbolSel: "symbol", marketSel: "market", tfSel: "tf", displayTzSel: "display-tz", aggToggle: "toggle-agg", pluginControlsEl: "plugin-controls", pluginMenuEl: "plugin-menu", pluginStateEl: "plugin-state", screenshotBtn: "screenshot-btn", screenshotToggle: "screenshot-toggle", screenshotMenuEl: "screenshot-menu", screenshotCopy: "screenshot-copy", screenshotDownload: "screenshot-download", screenshotNoticeEl: "screenshot-notice", screenshotSuccessEl: "screenshot-success", screenshotErrorEl: "screenshot-error", screenshotFallback: "screenshot-fallback", screenshotDismiss: "screenshot-dismiss", bookPanelEl: "book-panel", statusEl: "status", qualityStateEl: "quality-state", sourceStateEl: "source-state", sourceSeriesEl: "source-series", chartEl: "chart", paneLabels: "pane-labels" }).map(([key, id]) => [key, document.getElementById(id)]))
const { exchangeSel, symbolSel, marketSel, tfSel, displayTzSel, aggToggle, pluginControlsEl, pluginMenuEl, pluginStateEl, screenshotBtn, screenshotToggle, screenshotMenuEl, screenshotCopy, screenshotDownload, screenshotNoticeEl, screenshotSuccessEl, screenshotErrorEl, screenshotFallback, screenshotDismiss, bookPanelEl, statusEl, qualityStateEl, sourceStateEl, sourceSeriesEl, chartEl, paneLabels } = elements

// ============================================================ indicator menu
// Compact indicator multiselect: one trigger button in the toolbar and one
// popup of native checkbox rows. The popup lives OUTSIDE the toolbar (which
// is overflow:auto for short viewports and would clip an absolute child) and
// is placed with position:fixed from the trigger's rect, clamped to the
// viewport. Rows are keyed by id and updated in place so ordinary rerenders
// keep the popup open and focus where it is. Knows nothing about specific
// plugin ids; callers pass generic row items.
//
// items: [{ id, name, meta, title, checked, disabled, fault?, params? }]
// Local packages: an always-present "Import .wasm…" control (trusted native
// file input, nothing uploaded), a status notice, and per-row Params/Remove.
function createIndicatorMenu({ container, popup, onToggle, onImport = null, onUninstall = null, onParams = null, parseParam = null, onPick = null, candleLabel = null, formatPrice = String, label = "Indicators" }) {
    const doc = globalThis.document
    const win = globalThis.window ?? {}
    const make = (tag, className) => { const el = doc.createElement(tag); if (className) el.className = className; return el }

    const trigger = make("button", "toolbar-btn plugin-menu-trigger")
    trigger.type = "button"
    // Disclosure button (aria-expanded/controls) for a labelled checkbox
    // group; deliberately no aria-haspopup/menu roles, whose arrow-key menu
    // interaction model this popup does not implement.
    trigger.setAttribute("aria-expanded", "false")
    trigger.setAttribute("aria-controls", popup.id || "plugin-menu")
    const triggerText = make("span", "plugin-menu-count")
    const caret = make("span", "plugin-menu-caret")
    caret.setAttribute("aria-hidden", "true")
    caret.textContent = "▾"
    trigger.append(triggerText, caret)
    container.replaceChildren(trigger)

    const heading = make("div", "plugin-menu-heading")
    heading.id = (popup.id || "plugin-menu") + "-heading"
    heading.textContent = label
    const list = make("div", "plugin-menu-list")
    list.setAttribute("role", "group")
    list.setAttribute("aria-labelledby", heading.id)
    const empty = make("p", "plugin-menu-empty")
    empty.dataset.empty = ""
    empty.textContent = onImport ? "No local indicators imported" : "No indicators available"
    popup.hidden = true
    const footer = make("div", "plugin-menu-footer")
    const notice = make("p", "plugin-menu-notice")
    notice.setAttribute("role", "status")
    notice.setAttribute("aria-live", "polite")
    let fileInput = null
    if (onImport) {
        fileInput = make("input")
        fileInput.type = "file"
        // No `accept` filter: iOS Files greys out unknown types like .wasm.
        // checkImportFile + module validation run after selection instead.
        fileInput.className = "plugin-import-input"
        fileInput.setAttribute("aria-label", "Import local .wasm indicator")
        fileInput.onchange = () => { const f = fileInput.files?.[0]; fileInput.value = ""; if (f) onImport(f) }
        const importBtn = make("button", "toolbar-btn plugin-import-btn")
        importBtn.type = "button"
        importBtn.textContent = "Import .wasm…"
        importBtn.title = "Import a cvd-wasm v1 indicator from this computer. It stays in this browser; nothing is uploaded."
        importBtn.onclick = () => fileInput.click()
        footer.append(importBtn, fileInput)
    }
    footer.append(notice)
    popup.replaceChildren(heading, list, footer)

    const rows = new Map()
    let order = []
    let open = false

    function row(item) {
        let r = rows.get(item.id)
        if (!r) {
            const el = make("label", "plugin-menu-row")
            el.dataset.plugin = item.id
            const input = make("input")
            input.type = "checkbox"
            const name = make("span", "plugin-menu-name")
            const meta = make("span", "plugin-menu-meta")
            // Visible (not title-only) shared diagnostic line; touch users can read it.
            const diag = make("span", "plugin-menu-diag")
            diag.hidden = true
            el.append(input, name, meta, diag)
            r = { el, input, name, meta, diag }
            input.onchange = () => r.onchange?.(input.checked)
            if (onUninstall) {
                const actions = make("span", "plugin-menu-actions")
                const paramsBtn = make("button", "plugin-menu-action")
                paramsBtn.type = "button"; paramsBtn.textContent = "Params"; paramsBtn.dataset.action = "params"
                const removeBtn = make("button", "plugin-menu-action")
                removeBtn.type = "button"; removeBtn.textContent = "Remove"; removeBtn.dataset.action = "remove"
                const panel = make("span", "plugin-menu-params")
                panel.hidden = true
                paramsBtn.onclick = ev => { ev.preventDefault?.(); panel.hidden = !panel.hidden; if (!panel.hidden) fillParams(r) }
                removeBtn.onclick = ev => { ev.preventDefault?.(); onUninstall(r.id) }
                actions.append(paramsBtn, removeBtn)
                el.append(actions, panel)
                Object.assign(r, { paramsBtn, removeBtn, panel })
            }
            rows.set(item.id, r)
        }
        r.id = item.id
        r.item = item
        // A replacement package with a different parameter schema invalidates the
        // draft. Rows without a params list keep theirs.
        if (r.fields && item.params && r.schema !== paramSchema(item.params)) {
            if (!r.panel.hidden && item.params.length) {
                const focused = r.panel.contains?.(doc.activeElement)
                fillParams(r, "Parameters changed with the new version; unsaved edits were discarded.")
                if (focused) r.paramsBtn.focus?.()
            } else { r.panel.hidden = true; r.panel.replaceChildren(); r.fields = null }
        }
        if (r.panel && !r.panel.hidden) refreshOptions(r)
        if (r.paramsBtn) r.paramsBtn.hidden = !(item.params?.length)
        if (r.removeBtn) r.removeBtn.setAttribute("aria-label", `Remove ${item.name} from this browser`)
        if (r.el.dataset.fault !== String(!!item.fault)) r.el.dataset.fault = String(!!item.fault)
        // Write only on change: avoids churn and keeps focus stable.
        if (r.el.title !== item.title) r.el.title = item.title
        if (r.name.textContent !== item.name) r.name.textContent = item.name
        if (r.meta.textContent !== (item.meta ?? "")) r.meta.textContent = item.meta ?? ""
        const diagLine = item.fault && item.diag ? `diagnostic: ${item.diag}` : ""
        if (r.diag.textContent !== diagLine) r.diag.textContent = diagLine
        if (r.diag.hidden !== !diagLine) r.diag.hidden = !diagLine
        if (r.input.checked !== item.checked) r.input.checked = item.checked
        if (r.input.disabled !== item.disabled) r.input.disabled = item.disabled
        r.el.dataset.state = item.disabled ? "unavailable" : "ready"
        r.onchange = item.disabled ? null : checked => onToggle(item.id, checked)
        return r.el
    }

    const paramSchema = specs => JSON.stringify(specs.map(s => [s.key, s.type, s.label, s.min, s.max, s.options, s.default]))

    // Inline feedback only; Rust stays the validator on Apply.
    function timeNote(text) {
        const t = String(text).trim() === "" ? NaN : Number(text)
        if (!Number.isFinite(t)) return { error: "Enter UTC seconds" }
        if (!Number.isInteger(t)) return { error: "Time must be whole seconds" }
        if (t < 0 || t > 253402300799) return { error: "Time must be within 1970–9999 UTC" }
        const utc = `${new Date(t * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`
        return { text: [candleLabel?.(t), utc].filter(Boolean).join(" · ") }
    }
    function priceNote(text) {
        const v = String(text).trim() === "" ? NaN : Number(text)
        if (!Number.isFinite(v)) return { error: "Enter a price" }
        return v > 0 ? { text: "" } : { error: "Price must be above 0" }
    }

    // time / price / color / anchor_point: labelled inputs, a live note (the
    // chart candle at that time, if any, and exact UTC, or the reason a value
    // is invalid) and one Pick button.
    // A price may be shown shortened. dataset.raw then holds the exact number,
    // which is what Apply reads until the user edits the field.
    function chartField(r, spec) {
        const name = spec.label || spec.key
        const anchor = spec.type === "anchor_point"
        const wrap = make("span", "plugin-param plugin-param-chart")
        // The row is a <label> for the enable checkbox: clicks on plain text
        // or gaps in here must not toggle the indicator.
        wrap.onclick = ev => { if (!ev.target?.closest?.(".plugin-param-part, button")) ev.preventDefault?.() }
        const note = make("span", "plugin-param-note")
        note.id = `${popup.id || "plugin-menu"}-${r.id}-${spec.key}-note`
        const parts = []
        const show = (type, input, value) => {
            const raw = String(value ?? "")
            input.value = type === "price" && Number.isFinite(value) ? formatPrice(value) : raw
            const short = input.value !== raw && type === "price"
            if (short) input.dataset.raw = raw; else delete input.dataset.raw
            input.title = short ? `Exact price: ${raw}` : ""
        }
        const exact = input => input.dataset.raw ?? input.value
        const part = (type, text, value) => {
            const box = make("label", "plugin-param-part")
            const caption = make("span"); caption.textContent = text
            const input = make("input")
            input.type = type === "color" ? "color" : "number"
            if (type !== "color") { input.min = "0"; input.step = type === "time" ? "1" : "any"; input.setAttribute("aria-describedby", note.id) }
            if (type === "time") input.max = "253402300799"
            show(type, input, value)
            input.dataset.param = spec.key
            if (anchor) { input.dataset.part = type; input.setAttribute("aria-label", `${name} ${type === "time" ? "time (UTC seconds)" : "price"}`) }
            input.oninput = () => { delete input.dataset.raw; input.title = ""; sync() }
            box.append(caption, input)
            wrap.append(box)
            parts.push({ type, input })
            return input
        }
        function sync() {
            const notes = parts.filter(p => p.type !== "color").map(p => {
                const n = p.type === "time" ? timeNote(p.input.value) : priceNote(exact(p.input))
                p.input.setAttribute("aria-invalid", String(!!n.error))
                return n
            })
            const text = notes.map(n => n.error ?? n.text).filter(Boolean).join(" · ")
            if (note.textContent !== text) note.textContent = text
            note.dataset.invalid = String(notes.some(n => n.error))
            note.hidden = !note.textContent
        }
        if (anchor) {
            wrap.setAttribute("role", "group")
            wrap.setAttribute("aria-label", name)
            const title = make("span", "plugin-param-title"); title.textContent = name
            wrap.append(title)
            part("time", "Time", spec.value?.time)
            part("price", "Price", spec.value?.price)
        } else part(spec.type, name, spec.value)
        const field = { spec, input: parts[0].input, wrap }
        if (onPick && spec.type !== "color") {
            const pick = make("button", "plugin-menu-action plugin-param-pick")
            pick.type = "button"; pick.textContent = "Pick"
            pick.title = "Pick on the chart"
            pick.setAttribute("aria-label", `Pick ${name} on the chart`)
            pick.dataset.action = "pick"; pick.dataset.param = spec.key
            pick.onclick = ev => { ev.preventDefault?.(); startPick(r, spec) }
            wrap.append(pick)
            field.pick = pick
        }
        wrap.append(note)
        const read = p => parseParam({ ...spec, type: p.type }, exact(p.input))
        field.read = () => anchor ? Object.fromEntries(parts.map(p => [p.type, read(p)])) : read(parts[0])
        field.set = point => { for (const p of parts) show(p.type, p.input, point[p.type]); sync() }
        field.sync = sync
        sync()
        return field
    }

    // Close, let the controller pick one point, then reopen the same draft.
    // Only the draft changes; Apply commits. A cancelled pick, or one whose
    // indicator was removed or got another schema meanwhile, changes nothing.
    function startPick(r, spec) {
        const schema = r.schema
        let settled = false
        const done = point => {
            if (settled) return
            settled = true
            if (!point) {
                const at = doc.activeElement
                if (!open && (!at || at === doc.body || at.closest?.(".chart-pick-hint"))) trigger.focus?.()
                return
            }
            const field = rows.get(r.id) === r && r.schema === schema ? r.fields?.find(f => f.spec.key === spec.key) : null
            if (!field) return
            field.set(point)
            r.panel.hidden = false
            setOpen(true)
            field.pick?.focus?.()   // not the input: no touch keyboard
        }
        setOpen(false)
        try { onPick(r.id, spec, done) } catch (e) {
            settled = true
            r.err.textContent = String(e?.message ?? e)
            setOpen(true)
        }
    }

    // Generic parameter form from descriptor ParamSpec.
    function fillParams(r, message = "") {
        const specs = r.item?.params ?? []
        const fields = specs.map(spec => {
            if (["time", "price", "color", "anchor_point"].includes(spec.type)) return chartField(r, spec)
            const wrap = make("label", "plugin-param")
            const caption = make("span"); caption.textContent = spec.label || spec.key
            let input
            if (spec.type === "choice") {
                input = make("select")
                // Descriptor-driven availability: an option whose required
                // instrument metadata the current source lacks is shown
                // disabled with the reason; the configured value is kept
                // selected (never silently rewritten to another option).
                for (const option of spec.options ?? []) {
                    const o = make("option"); o.value = option
                    const why = spec.unavailable?.[option]
                    o.textContent = why ? `${option} — ${why}` : option
                    if (why) { o.disabled = true; o.title = why; o.dataset.unavailable = why }
                    input.append(o)
                }
                input.value = spec.value
            } else {
                input = make("input")
                if (spec.type === "bool") { input.type = "checkbox"; input.checked = spec.value === true }
                else { input.type = "number"; input.min = spec.min; input.max = spec.max; input.step = spec.type === "int" ? "1" : "any"; input.value = String(spec.value) }
            }
            input.dataset.param = spec.key
            wrap.append(caption, input)
            return { spec, input, wrap }
        })
        const apply = make("button", "plugin-menu-action"); apply.type = "button"; apply.textContent = "Apply"; apply.dataset.action = "apply"
        const err = make("span", "plugin-param-error"); err.setAttribute("role", "alert"); err.textContent = message
        apply.onclick = ev => {
            ev.preventDefault?.()
            const values = {}
            for (const { spec, input, read } of fields) values[spec.key] = read ? read() : parseParam(spec, spec.type === "bool" ? input.checked : input.value)
            // onParams approves synchronously (Rust, strict) and throws on rejection.
            try { onParams?.(r.id, values) } catch (e) { err.textContent = String(e?.message ?? e); return }
            err.textContent = ""
        }
        r.panel.replaceChildren(...fields.map(f => f.wrap), apply, err)
        Object.assign(r, { fields, err, schema: paramSchema(specs) })
    }

    // In-place availability refresh of an OPEN form's choice options (metadata
    // state changed): only the option disabled flag/reason is written, and only
    // on change. Values, unsaved edits and focus are untouched; no rebuild.
    function refreshOptions(r) {
        for (const { spec, input } of r.fields ?? []) {
            if (spec.type !== "choice") continue
            const why = (r.item?.params ?? []).find(s => s.key === spec.key)?.unavailable ?? {}
            for (const o of input.options ?? input.children ?? []) {
                const w = why[o.value] ?? ""
                if ((o.dataset.unavailable ?? "") === w) continue
                const text = w ? `${o.value} — ${w}` : o.value
                o.disabled = !!w; o.title = w; o.textContent = text
                if (w) o.dataset.unavailable = w; else delete o.dataset.unavailable
            }
        }
    }

    // Candle labels follow the loaded bars, timeframe and display zone. Notes
    // only: values and unsaved edits are untouched.
    function refreshNotes() {
        for (const r of rows.values()) if (open && r.panel && !r.panel.hidden) for (const f of r.fields ?? []) f.sync?.()
    }

    function render(items, selected, status = null) {
        if (status && notice.textContent !== (status.text ?? "")) { notice.textContent = status.text ?? ""; notice.dataset.kind = status.kind ?? "" }
        const ids = items.map(item => item.id)
        const els = items.map(row)
        for (const id of [...rows.keys()]) if (!ids.includes(id)) rows.delete(id)
        const next = els.length ? els : [empty]
        if (next.length !== order.length || next.some((el, i) => el !== order[i])) {
            // Move only out-of-place nodes: re-inserting a focused row would
            // blur it, so unchanged rows stay put across discovery updates.
            if (typeof list.insertBefore === "function") {
                next.forEach((el, i) => { if (list.children[i] !== el) list.insertBefore(el, list.children[i] ?? null) })
                while (list.children.length > next.length) list.lastChild.remove()
            } else list.replaceChildren(...next)
            order = next
        }
        const text = `${label} · ${selected}`
        if (triggerText.textContent !== text) triggerText.textContent = text
        trigger.title = `${selected} of ${items.filter(item => !item.disabled).length} indicators selected`
        refreshNotes()
        if (open) position()
    }

    // Fixed placement from the trigger rect, clamped to the VISIBLE region:
    // visualViewport origin (offsetLeft/Top, non-zero under pinch-zoom/pan)
    // and extent. Falls back to the layout viewport when unsupported.
    function position() {
        const vv = win.visualViewport
        const view = vv ? { x: vv.offsetLeft ?? 0, y: vv.offsetTop ?? 0, width: vv.width, height: vv.height }
            : { x: 0, y: 0, width: win.innerWidth ?? 0, height: win.innerHeight ?? 0 }
        const layoutH = win.innerHeight ?? view.height
        if (!view.width || !view.height || typeof trigger.getBoundingClientRect !== "function") return
        const p = placeIndicatorMenu(trigger.getBoundingClientRect(), view, layoutH)
        Object.assign(popup.style, {
            width: `${p.width}px`, maxHeight: `${p.maxHeight}px`, left: `${p.left}px`,
            top: p.up ? "auto" : `${p.top}px`, bottom: p.up ? `${p.bottomPx}px` : "auto",
        })
    }

    function setOpen(next, { focusTrigger = false } = {}) {
        if (open === next) return
        open = next
        popup.hidden = !open
        trigger.setAttribute("aria-expanded", String(open))
        trigger.classList.toggle?.("active", open)
        refreshNotes()
        if (open) position()
        if (!open && focusTrigger) trigger.focus?.()
    }

    const inside = node => popup.contains?.(node) || trigger.contains?.(node)
    function handlePointer(event) { if (open && !inside(event.target)) setOpen(false) }
    function handleKeydown(event) {
        if (!open) return
        if (event.key === "Escape") { event.preventDefault?.(); setOpen(false, { focusTrigger: true }); return }
        if (event.key !== "Tab") return
        // First/last come from the CURRENT rendered order (not Map order).
        const enabled = order.map(rowInput).filter(input => input && !input.disabled)
        // With local-package controls, every visible focusable control in the
        // popup participates (rows, Params/Remove, Import).
        if (onImport && typeof popup.querySelectorAll === "function") {
            enabled.splice(0, enabled.length, ...[...popup.querySelectorAll("input:not([type=file]), button, select")]
                .filter(el => !el.disabled && !el.hidden && !el.closest?.("[hidden]")))
        }
        const first = enabled[0], last = enabled.at(-1)
        if (event.target === trigger) {
            // The popup sits after the toolbar in the DOM: Tab from the
            // trigger enters it; Shift+Tab, or nothing enabled, leaves
            // natively and closes.
            if (!event.shiftKey && first) { event.preventDefault?.(); first.focus(); return }
            setOpen(false)
        } else if (event.shiftKey && event.target === first) {
            event.preventDefault?.(); trigger.focus()
        } else if (!event.shiftKey && event.target === last) {
            // Continue with the toolbar control after the trigger (e.g. Agg).
            const next = nextFocusable(trigger)
            setOpen(false)
            if (next) { event.preventDefault?.(); next.focus() }
        }
    }
    const rowInput = el => [...rows.values()].find(r => r.el === el)?.input
    function nextFocusable(from) {
        if (typeof doc.querySelectorAll !== "function") return null
        const all = [...doc.querySelectorAll("button, input, select, textarea, a[href], [tabindex]")].filter(el =>
            el === from || (!el.disabled && el.tabIndex >= 0 && !popup.contains(el) && el.getClientRects().length > 0))
        const i = all.indexOf(from)
        return i >= 0 ? all[i + 1] ?? null : null
    }
    function handleFocusOut(event) { if (open && event.relatedTarget && !inside(event.relatedTarget)) setOpen(false) }

    trigger.onclick = () => setOpen(!open)
    // Document-level so Escape still closes after a discovery update removed
    // the focused row (focus falls back to <body>).
    doc.addEventListener?.("keydown", handleKeydown)
    popup.addEventListener?.("focusout", handleFocusOut)
    doc.addEventListener?.("pointerdown", handlePointer, true)
    const reposition = () => { if (open) position() }
    win.addEventListener?.("resize", reposition)
    win.visualViewport?.addEventListener?.("resize", reposition)
    win.visualViewport?.addEventListener?.("scroll", reposition) // pinch-zoom pan
    doc.addEventListener?.("scroll", reposition, true) // includes toolbar scroll

    return { render, refreshNotes, trigger, handleKeydown, handlePointer, isOpen: () => open, close: () => setOpen(false) }
}

// Pure placement math (unit-tested with synthetic viewports). rect: trigger
// client rect; view: visible region {x, y, width, height} in layout-viewport
// coordinates; layoutH: layout viewport height (for CSS `bottom`).
function placeIndicatorMenu(rect, view, layoutH, maxWidth = 340, minBelow = 180) {
    const gap = 4, margin = 8
    const vLeft = view.x, vTop = view.y, vRight = view.x + view.width, vBottom = view.y + view.height
    const width = Math.min(maxWidth, view.width - margin * 2)
    const below = vBottom - Math.max(rect.bottom, vTop) - gap - margin
    const above = Math.min(rect.top, vBottom) - vTop - gap - margin
    const up = below < minBelow && above > below
    const maxHeight = Math.max(80, Math.min(420, up ? above : below, view.height - margin * 2))
    const left = Math.round(Math.min(Math.max(vLeft + margin, rect.left), vRight - width - margin))
    const top = Math.round(Math.max(vTop + margin, Math.min(rect.bottom + gap, vBottom - margin - maxHeight)))
    const anchor = Math.min(vBottom - margin, Math.max(vTop + margin + maxHeight, rect.top - gap))
    return { up, width, maxHeight, left, top, bottomPx: Math.round(layoutH - anchor) }
}

// ============================================================ application

const fallbackInstruments = Object.values(SOURCE_INSTRUMENTS).filter(fallbackSource)
let availableInstruments = fallbackInstruments
let exchangeMeta = { ...FALLBACK_EXCHANGE_META }
let prefsHydrated = false
const available = (exchange, market, symbol) => availableInstruments.some(item =>
    item.exchange === exchange && item.market === market && item.symbol === symbol)
function availableMarkets(exchange, symbol) {
    return (exchangeMeta[exchange]?.markets || []).filter(market => available(exchange, market, symbol))
}
function availableSymbols(exchange, market) {
    return (exchangeMeta[exchange]?.symbols || []).filter(symbol => available(exchange, market, symbol))
}

function savePrefs() {
    if (!prefsHydrated) return
    const prefs = {
        exchange: exchangeSel.value,
        symbol: symbolSel.value,
        market: marketSel.value,
        tf: tfSel.value,
        showAgg: aggToggle.checked,
        plugins: { enabled: { ...pluginPrefs.enabled }, modes: { ...pluginPrefs.modes } },
    }
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
    } catch (error) {
        console.warn("preferences could not be saved", error)
    }
}

function loadPrefs() {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    try {
        return JSON.parse(raw)
    } catch {
        return null
    }
}

function mkChart(el) {
    return LightweightCharts.createChart(el, {
        autoSize: true,
        // App choice (LWC >= 5.2 defaults true): keep insertion z-order so hover
        // never re-stacks a custom history overlay against its native tail.
        hoveredSeriesOnTop: false,
        layout: { background: { color: "#111" }, textColor: "#ddd" },
        grid: { vertLines: { color: "#222" }, horzLines: { color: "#222" } },
        timeScale: {
            borderColor: "#333",
            timeVisible: true,      // ✅ 显示分钟
            secondsVisible: false   // ✅ 不显示秒
        },
        rightPriceScale: { borderColor: "#333" },
        crosshair: {
            mode: LightweightCharts.CrosshairMode.Normal,
            vertLine: { color: "#2f80ed33", width: 1, labelBackgroundColor: "#2f80ed" },
            horzLine: { color: "#2f80ed33", width: 1, labelBackgroundColor: "#2f80ed" }
        }
    })
}

function marketLabel(exchange, market) {
    if (market === "spot_usdc") return "USDC spot"
    if (market === "usdm_usdc") return "USDC linear perpetual"
    if (market === "usdm") return "USDT linear perpetual"
    if (market === "coinm") return "USD inverse perpetual"
    if (market === "usdc" && exchange === "coinbase") return "USDC DRB perpetual"
    return market === "spot" ? `${exchange === "coinbase" ? "USD" : "USDT"} spot` : market
}
function setSelectOptions(sel, options, preferValue) {
    sel.innerHTML = options.map(v => `<option value="${v}">${sel === marketSel ? marketLabel(exchangeSel.value, v) : v}</option>`).join("")
    if (preferValue && options.includes(preferValue)) sel.value = preferValue
    else sel.value = options[0]
}

function updateSourceSeriesLabel() {
    const descriptor = SOURCE_INSTRUMENTS[sourceKey(exchangeSel.value, marketSel.value, symbolSel.value)]
    const market = marketSel.value
    const name = marketLabel(exchangeSel.value, market)
    sourceSeriesEl.textContent = `${name}${market === "usdc" && exchangeSel.value === "coinbase" ? " · independent series" : ""}`
    sourceSeriesEl.title = `${exchangeSel.value} ${descriptor?.native_symbol ?? "unsupported"}; source quote turnover ${descriptor?.quote_asset ?? "unknown"}. New USDC sources have independent history; missing history is not zero or complete. Aggregate is nominal USD/USDT/USDC quote turnover without FX conversion; Coinbase INTX history is retired.`
}

function assertSourceSeries(payload, market, exchange = exchangeSel.value, symbol = symbolSel.value) {
    const expected = sourceSeries(market)
    if (payload?.series !== expected) throw new Error(`Source series mismatch: expected ${expected}`)
    if (!Number.isSafeInteger(payload.epoch)) throw new Error("Source epoch missing or invalid")
    for (const [field, selected] of [["exchange", exchange], ["market", market], ["symbol", symbol]]) {
        if (Object.hasOwn(payload, field) && payload[field] !== selected) throw new Error(`Source identity mismatch: ${field}`)
    }
}

// Every realtime bar/invalidation frame: source identity plus an explicit rev.
function assertRealtimeFrame(payload, market, exchange, symbol) {
    assertSourceSeries(payload, market, exchange, symbol)
    if (!Number.isSafeInteger(payload.rev) || payload.rev < 0) throw new Error("Realtime rev missing or invalid")
}

function updateOptionsForExchange(preserveContract = false) {
    const ex = exchangeSel.value
    const cfg = exchangeMeta[ex] || Object.values(exchangeMeta)[0] || FALLBACK_EXCHANGE_META.binance
    const prevMarket = marketSel.value
    const prevSymbol = symbolSel.value
    const preferredMarket = preserveContract && ex === "binance" && prevMarket === "usdc" ? "usdm"
        : preserveContract && ex === "coinbase" && ["usdm", "usdm_usdc"].includes(prevMarket) ? "usdc" : prevMarket
    const markets = availableMarkets(ex, prevSymbol)
    setSelectOptions(marketSel, markets.length ? markets : cfg.markets, preferredMarket)
    setSelectOptions(symbolSel, cfg.symbols, prevSymbol)
    updateSourceSeriesLabel()
}
function updateOptionsForSymbol() {
    setSelectOptions(marketSel, availableMarkets(exchangeSel.value, symbolSel.value), marketSel.value)
    updateSourceSeriesLabel()
}
function updateOptionsForMarket() {
    const symbols = exchangeMeta[exchangeSel.value]?.symbols || []
    setSelectOptions(symbolSel, symbols, availableSymbols(exchangeSel.value, marketSel.value).includes(symbolSel.value) ? symbolSel.value : availableSymbols(exchangeSel.value, marketSel.value)[0])
    updateSourceSeriesLabel()
}

function applyPrefs(prefs) {
    if (!prefs) return
    const preferredExchange = Object.prototype.hasOwnProperty.call(exchangeMeta, prefs.exchange)
        ? prefs.exchange : "binance"
    setSelectOptions(exchangeSel, Object.keys(exchangeMeta), preferredExchange)
    updateOptionsForExchange()
    setSelectOptions(symbolSel, exchangeMeta[exchangeSel.value].symbols, prefs.symbol)
    // An unavailable saved market is never mapped to another contract.
    setSelectOptions(marketSel, availableMarkets(exchangeSel.value, symbolSel.value), prefs.market)
    updateOptionsForMarket()
    tfSel.value = ["1m", "5m", "15m", "30m", "1h"].includes(prefs.tf) ? prefs.tf : "1m"
    if (typeof prefs.showAgg === "boolean") aggToggle.checked = prefs.showAgg
    pluginPrefs = sanitizePluginPrefs(prefs.plugins)
    updateOptionsForExchange()
}

async function loadMeta() {
    try {
        const response = await fetch("/meta", { cache: "no-store" })
        if (!response.ok) throw new Error(`meta ${response.status}`)
        const payload = await response.json()
        if (payload.contract_series !== "contracts-drb-v1") throw new Error("stale meta contract series")
        if (payload.spot_series !== "spot-v1") throw new Error("stale meta spot series")
        if (!Array.isArray(payload.instruments)) throw new Error("meta instruments missing")
        const advertised = payload.instruments.filter(validInstrument)
        const nextMeta = {}
        const nextInstruments = []
        for (const item of payload.exchanges || []) {
            if (!Object.hasOwn(FALLBACK_EXCHANGE_META, item?.exchange)) continue
            const markets = Array.isArray(item.markets) ? item.markets : []
            const symbols = Array.isArray(item.symbols) ? item.symbols : []
            const pairs = advertised.filter(instrument => instrument.exchange === item.exchange &&
                markets.includes(instrument.market) && symbols.includes(instrument.symbol))
            if (pairs.length) {
                nextInstruments.push(...pairs)
                nextMeta[item.exchange] = {
                    markets: [...new Set(pairs.map(pair => pair.market))],
                    symbols: [...new Set(pairs.map(pair => pair.symbol))],
                }
            }
        }
        if (Object.keys(nextMeta).length) {
            exchangeMeta = nextMeta
            availableInstruments = nextInstruments
        }
    } catch (err) {
        console.warn("meta load failed, using fallback config", err)
    }

    setSelectOptions(exchangeSel, Object.keys(exchangeMeta), exchangeSel.value)
}

const chart = mkChart(chartEl)
let paneHeightsInitialized = false
let currentThemeName = "night"

function applyTheme(themeName) {
    currentThemeName = THEMES[themeName] ? themeName : "night"
    const t = THEMES[currentThemeName]
    const root = document.documentElement.style
    root.setProperty("--bg", t.bg)
    root.setProperty("--panel", t.panel)
    root.setProperty("--border", t.border)
    root.setProperty("--text", t.text)
    root.setProperty("--muted", t.muted)
    root.setProperty("--accent", t.accent)
    root.setProperty("--accent-2", t.accent2)

    const chartOpts = {
        layout: { background: { color: t.chartBg }, textColor: t.text },
        grid: { vertLines: { color: t.grid }, horzLines: { color: t.grid } },
        rightPriceScale: { borderColor: t.grid },
        timeScale: { borderColor: t.grid }
    }
    chart.applyOptions(chartOpts)
}


chart.timeScale().applyOptions({ rightOffset: 2, minBarSpacing: 0.5 })
// Bars carry the canonical inclusive bucket-end second; label them by bar
// open time (display only). labelTf is the tf the chart data was rendered
// with, falling back to the selector before the first render.
let labelTf = null
// Display zone: browser local (default) or UTC, kept under its own key because
// it never affects what is loaded.
const DISPLAY_TZ_KEY = "cvd_display_tz"
let displayTz = "local"
try {
    if (localStorage.getItem(DISPLAY_TZ_KEY) === "utc") displayTz = "utc"
} catch (error) {
    console.warn("display time zone could not be read", error)
}
let displayZone = displayTimeZone(displayTz)
const getLabelTf = () => labelTf ?? tfSel.value
const timeLabels = createTimeLabelFormatters(getLabelTf, () => displayZone)
const displayTimes = createDisplayTimes(getLabelTf, () => displayZone)
chart.applyOptions({ localization: { timeFormatter: timeLabels.timeFormatter } })
chart.timeScale().applyOptions({ tickMarkFormatter: timeLabels.tickMarkFormatter })

// Relabels only: no reload, series write or viewport change.
function setDisplayTz(value) {
    displayTz = value === "utc" ? "utc" : "local"
    displayZone = displayTimeZone(displayTz)
    try {
        localStorage.setItem(DISPLAY_TZ_KEY, displayTz)
    } catch (error) {
        console.warn("display time zone could not be saved", error)
    }
    // Re-applying the same formatters drops the library's cached labels.
    chart.applyOptions({ localization: { timeFormatter: timeLabels.timeFormatter }, timeScale: { tickMarkFormatter: timeLabels.tickMarkFormatter } })
    updateQualityReadout()
    indicatorMenu?.refreshNotes()
    if (sourceEvidence) renderSourceStatus(sourceStatusDisplay(...sourceEvidence, displayTimes))
}
if (displayTzSel) {
    displayTzSel.value = displayTz
    displayTzSel.onchange = () => setDisplayTz(displayTzSel.value)
}

function onMediaQueryChange(mq, handler) {
    if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", handler)
    } else if (typeof mq.addListener === "function") {
        // Safari < 14 exposes MediaQueryList.addListener instead of EventTarget.
        mq.addListener(handler)
    }
}

// init theme & follow system color scheme
const mq = window.matchMedia("(prefers-color-scheme: dark)")
applyTheme(mq.matches ? "night" : "day")
onMediaQueryChange(mq, e => applyTheme(e.matches ? "night" : "day"))


// Price-pane scale mode: a global view preference, like the display zone.
const PRICE_SCALE_KEY = "cvd_price_scale"
const PRICE_SCALE_MODES = [["balanced", "Balanced"], ["fit", "Fit Indicators"], ["price", "Price Only"]]
const priceAutoscale = createPriceAutoscale()
let priceScaleMode = "balanced"
let priceScaleToggle = null
try {
    priceScaleMode = priceAutoscale.setMode(localStorage.getItem(PRICE_SCALE_KEY))
} catch (error) {
    console.warn("price scale mode could not be read", error)
}
// Added before every overlay: see createPriceAutoscale.
const priceSeries = chart.addSeries(LightweightCharts.CandlestickSeries, {
    upColor: PRICE_UP_COLOR,
    downColor: PRICE_DOWN_COLOR,
    borderUpColor: PRICE_UP_COLOR,
    borderDownColor: PRICE_DOWN_COLOR,
    wickUpColor: PRICE_UP_COLOR,
    wickDownColor: PRICE_DOWN_COLOR,
    priceLineColor: CURRENT_PRICE_COLOR,
    priceLineWidth: 2,
    priceLineStyle: LightweightCharts.LineStyle.Dashed,
    priceLineVisible: true,
    lastValueVisible: true,
    autoscaleInfoProvider: priceAutoscale.candles,
}, 0)
// Host-owned stable timeline backbone: one hidden native series in the price
// pane holding a hidden numerical-zero point for EVERY cached timestamp.
// Whitespace-only points do NOT anchor LWC's base/fulfilled logical index when
// the rendered data window slides (viewport jumps); a hidden value:0 point
// does (same invariant as the old deltaZeroSeries). The zero is internal
// time-axis scaffolding only, never an indicator value: invisible, no
// label/marker, excluded from autoscale. It never belongs
// to a removable plugin, so chart logical indices stay cache indices whether or
// not any indicator is installed/visible.
const backboneSeries = chart.addSeries(LightweightCharts.LineSeries, {
    visible: false,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: false,
    autoscaleInfoProvider: () => null,
}, 0)

// ------------------------------------------------------------ indicator plugins
let registry = buildRegistry([])
let renderers = new Map()          // output key -> renderer
let reservedPanes = []             // native panes kept open while they hold no series
let pluginPrefs = { enabled: {}, modes: {} }
let indicatorsUnavailable = ""
let paneSummaryEls = []
let priceReadout = null // { button, panel } while the Price pane has readouts
let pluginLayoutGeneration = 0
let layoutPending = false // enabled set changed while hidden: registry rebuilt at the next paint
const currentMode = () => useAggregateMode() ? "aggregate" : "source"
// Renderers read results by canonical bar time; base bars are never modified.
// Browser-computed results ONLY (server indicator outputs are ignored).
// READ-ONLY projection of the Rust coordinator's accepted values
// (`${outputKey}|${mode}` -> Map(time -> value)) for synchronous LWC reads.
// Merge, history/live precedence, stale cutoff, changed times, invalidation
// and drop are decided in Rust (sched.rs); only applyLocalView writes here.
let localValues = new Map()
function applyLocalView(view) {
    if (!view) return
    if (view.clear) { localValues = new Map(); forEachRenderer(r => { r.dirty = true }) }
    for (const k of view.drop ?? []) localValues.delete(k)
    for (const [k, { set, del }] of Object.entries(view.cols ?? {})) {
        let col = localValues.get(k)
        if (!col) { if (!set.length) continue; localValues.set(k, col = new Map()) }
        for (const t of del) col.delete(t)
        for (const [t, v] of set) col.set(t, v)
    }
}
const storeValue = (bar, key, aggregate) => bar ? localValues.get(`${key}|${aggregate ? "aggregate" : "source"}`)?.get(bar.time) : undefined
// Newest live base WS `rev` per bar in this connection epoch (revs are per
// socket): a lower-rev frame for the same bar is stale. Pruned only with the
// canonical cache, cleared on reload; reconnect starts a new epoch.
const baseRevs = new Map()   // time -> { epoch, rev }
let baseEpoch = 0
function noteBaseRev(payload) {
    const time = payload?.bar?.time, rev = payload?.rev
    if (!Number.isSafeInteger(rev) || rev < 0 || !Number.isSafeInteger(time)) return
    const cur = baseRevs.get(time)
    if (!(cur?.epoch === baseEpoch && cur.rev >= rev)) baseRevs.set(time, { epoch: baseEpoch, rev })
}
function baseSuperseded(time, rev) {
    const b = baseRevs.get(time)
    return !!b && b.epoch === baseEpoch && Number.isSafeInteger(rev) && rev < b.rev
}
function pruneBaseRevs(time) {
    if (Number.isSafeInteger(time)) for (const t of [...baseRevs.keys()]) if (t < time) baseRevs.delete(t)
}
const renderDeps = { LightweightCharts, createDualRangeHistogramSeries, outputValue: storeValue, overlayAutoscale: priceAutoscale.overlay }

function sanitizePluginPrefs(raw) {
    const clean = { enabled: {}, modes: {} }
    for (const kind of ["enabled", "modes"]) {
        const source = raw?.[kind]
        if (!source || typeof source !== "object" || Array.isArray(source)) continue
        for (const [key, value] of Object.entries(source).slice(0, 64)) {
            if (kind === "enabled" && typeof value === "boolean") clean.enabled[key] = value
            if (kind === "modes" && typeof value === "string" && value.length <= 140) clean.modes[key] = value
        }
    }
    return clean
}

function pluginEnabled(plugin) {
    return localRecords.get(plugin.id)?.enabled === true
}

// Latest result status for the current mode (history page or live frame).
// Any fault clears and labels the outputs; nothing stale stays drawn.
function pluginFault(plugin) {
    const fault = localCompute?.fault(plugin.id)
    return fault ? { state: "fault", code: fault.code } : null
}

function faultText(fault) {
    return `${fault.state ?? "unavailable"}${fault.code ? " " + fault.code : ""}`
}
// Shared privacy-safe diagnostic of a bar plugin's CURRENT fault ("" if none).
function pluginDiagText(plugin) {
    return diagText(localCompute?.diag?.(plugin.id))
}

// Active = enabled, healthy, drawable, and selected in its exclusive group.
function outputActive(output) {
    if (output.readoutOnly) return false
    const plugin = registry.plugins.find(p => p.id === output.pluginId)
    if (!plugin || !pluginEnabled(plugin) || pluginFault(plugin)) return false
    if (!output.groupKey) return true
    const group = registry.panes[paneIndexFor(output)].groups.get(output.groupKey)
    // Compare by key: a same-signature registry swap keeps the old renderers
    // (and their output objects), so identity would never match again.
    return activeGroupOutput(group, pluginPrefs.modes[group.key])?.key === output.key
}

function paneIndexFor(output) {
    return registry.panes.find(p => p.id === output.paneId).index
}

function forEachRenderer(callback) {
    for (const renderer of renderers.values()) callback(renderer)
}

// Replace the whole registry only when the descriptor signature changes;
// renderers for removed/changed plugins are destroyed so nothing stale stays.
// readout_only outputs get no renderer (never drawn, no native series).
// LWC only keeps panes that hold a series, so a pane whose outputs may have none
// (readouts, segmented lines) is reserved; panes are created in registry order.
// With the same panes as before (a price overlay came or went) their
// proportions stay, including ones the user dragged.
function applyPluginDescriptors(descriptors, error = "") {
    layoutPending = false
    indicatorsUnavailable = error
    const next = buildRegistry(descriptors)
    if (next.signature === registry.signature) {
        registry = next
        renderPluginControls()
        return false
    }
    const samePanes = paneHeightsInitialized && next.panes.map(p => p.id).join() === registry.panes.map(p => p.id).join()
    const stretch = samePanes ? chart.panes().map(p => p.getStretchFactor?.()) : []
    forEachRenderer(renderer => renderer.destroy())
    renderers = new Map()
    for (const pane of reservedPanes) chart.removePane(pane.paneIndex())
    reservedPanes = []
    registry = next
    for (const pane of registry.panes) {
        if (pane.index > 0 && pane.outputs.every(o => o.readoutOnly || o.kind === "segmented_lines")) reservedPanes.push(chart.addPane(true))
        for (const output of pane.outputs) {
            if (!output.readoutOnly) renderers.set(output.key, createOutputRenderer(chart, renderDeps, output, pane.index))
        }
    }
    pluginLayoutGeneration += 1
    paneHeightsInitialized = stretch.length > 0 && stretch.every(Number.isFinite)
    if (paneHeightsInitialized) chart.panes().forEach((pane, index) => pane.setStretchFactor(stretch[index]))
    renderedMode = null
    renderPluginControls()
    syncPaneLayout()
    if (page.bars.length) queueChartRender(currentChartRange())
    return true
}

// ------------------------------------------------- local WASM plugin packages
// Only locally imported, validated packages (IndexedDB, this browser only)
// have rows. Nothing is uploaded; there is no server discovery or fallback.
let localDb = null
let localHost = null
let localCoord = null
let localCompute = null
// Indicator runtime (coordinator) health: ok | recovering | stopped. Never a
// market-data state: prices, history and the realtime feed do not depend on it.
let localRuntime = { state: "ok", failures: 0, reason: null }
const localRecords = new Map()     // id -> persisted record
let importNotice = { kind: "", text: "", seq: 0, op: null }
// Registry operations (import / uninstall / params) are serialized: each runs
// to completion (storage included) before the next starts, so a late removal
// can never interleave with, or be mistaken for, a later import.
let registryQueue = Promise.resolve()
let registryOpSeq = 0
let currentOp = null
function registryOp(op, fn) {
    const run = registryQueue.then(() => { currentOp = { ...op, seq: ++registryOpSeq }; return fn() }).finally(() => { currentOp = null })
    registryQueue = run.catch(() => {})
    return run
}
let dataRevision = 0
let probeInstance = 1 << 30

// Opt-in period boundary reference: the scoped canonical /history row at
// exactly `time` (after = time - 1, limit = 1). Bounded end to end (headers
// AND body) by PERIOD_TIMEOUT_MS; `signal` aborts an obsolete request (the
// rejection then reaches the driver as `aborted`). Resolves:
//   {bars, invalid_times}  admitted current-epoch page (Rust takes only the
//                          exact renderable row; invalid -> absence)
//   {unavailable: reason}  retryable: timeout/network/non-OK/malformed/
//                          foreign or unestablished epoch/stale row
// A side lookup is READ-ONLY against page authority: it never adopts an
// epoch, poisons, repairs or merges rows (absorbHistoryValidity is for pages).
const PERIOD_TIMEOUT_MS = 8000
async function fetchPeriodBar(scope, time, signal) {
    const u = new URL("/history", location.origin)
    u.searchParams.set("exchange", scope.exchange)
    u.searchParams.set("symbol", scope.symbol)
    u.searchParams.set("market", scope.market)
    u.searchParams.set("tf", scope.tf)
    u.searchParams.set("limit", 1)
    u.searchParams.set("series", sourceSeries(scope.market))
    u.searchParams.set("after", time - 1)
    const ctl = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; ctl.abort() }, PERIOD_TIMEOUT_MS)
    const onAbort = () => ctl.abort()
    if (signal?.aborted) ctl.abort(); else signal?.addEventListener?.("abort", onAbort, { once: true })
    try {
        const r = await fetch(u, { cache: "no-store", signal: ctl.signal })
        if (!r.ok) return { unavailable: `http ${r.status}` }
        const data = await r.json()
        if (ctl.signal.aborted) throw new DOMException("aborted", "AbortError")
        return admitPeriodPage(data, time, scope.market)
    } catch (error) {
        if (signal?.aborted) throw error
        return { unavailable: timedOut ? "timeout" : "network" }
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.("abort", onAbort)
    }
}
function admitPeriodPage(data, time, market) {
    if (!data || typeof data !== "object" || !Array.isArray(data.bars) || !Array.isArray(data.invalid_times)
        || data.series !== sourceSeries(market) || !Number.isSafeInteger(data.epoch)) return { unavailable: "malformed" }
    // Validation only: the coordinator never reads quality, so the row stays plain.
    try { decodeHistoryQuality(data) } catch { return { unavailable: "malformed" } }
    // Only the established current producer incarnation is authority.
    const epoch = data.epoch
    if (epoch !== producerEpoch) return { unavailable: "foreign_epoch" }
    const mark = (Array.isArray(data.validity) ? data.validity : []).find(m => m?.time === time && Number.isSafeInteger(m?.rev))
    const invalid = { bars: [], invalid_times: [time] }
    if (mark && !mark.valid) return invalid
    if (data.invalid_times.includes(time)) return invalid
    const row = data.bars[0]
    if (row?.time !== time) return { bars: [], invalid_times: [] }      // authoritative absence of the exact row
    // Known local authority: a poisoned bucket stays invalid unless this mark
    // is a strictly newer same-epoch repair (decided read-only); an older row
    // than the newest proven valid revision is stale -> retry later.
    const p = invalidPoison.get(time)
    const rev = mark?.valid ? mark.rev : 0
    if (p && !(p.epoch === epoch ? rev > p.rev : rev > 0)) return invalid
    const va = validAuth.get(time)
    if (va && va.epoch === epoch && rev < va.rev) return { unavailable: "stale_row" }
    return { bars: [row], invalid_times: [] }
}
function scopeNow() {
    return { exchange: exchangeSel.value, market: marketSel.value, symbol: symbolSel.value, tf: tfSel.value, mode: currentMode() }
}
// Shared canonical cache changed (or scope/mode): one demand for all plugins.
// kind "tail" = ordinary live tick (append/replace of the newest bars, served
// by LiveUpdate); anything else changes the history basis (load/prepend).
let historyRevision = 0
let lastDemandBasis = null
function noteDataChanged(kind = "history", changedFrom = null) {
    // Metadata-only notifications (labels/health relabel, same scope, same
    // canonical array and exhaustion) are not a data change: no revision bump,
    // no History recompute, live overlay stays authoritative.
    const basis = { bars: page.bars, len: page.bars.length, exhausted: !!page.reachedStart, scopeKey: JSON.stringify(scopeNow()) }
    if (kind === "meta" && lastDemandBasis && lastDemandBasis.bars === basis.bars && lastDemandBasis.len === basis.len &&
        lastDemandBasis.exhausted === basis.exhausted && lastDemandBasis.scopeKey === basis.scopeKey) return
    const prior = lastDemandBasis
    lastDemandBasis = basis
    dataRevision += 1
    // "patch" = same-time in-place correction of existing bars from index
    // `changedFrom` on (patchInteriorBars): same history basis, sparse tail.
    if (kind !== "tail" && kind !== "patch") historyRevision += 1   // "meta" reaching here = real scope/mode/cache change
    const scope = scopeNow()
    const scopeKey = JSON.stringify(scope)
    // Pure warm-up prepend while declared context is still missing: the
    // History it would start is superseded by the next warm-up page, so only
    // continue the warm-up (see deferWarmupDemand).
    if (kind === "history" && deferWarmupDemand(prior, basis)) return
    // A scope change clears the accepted values in Rust (view.clear via onView).
    publishLocalDemand(scope, scopeKey, kind === "patch" ? changedFrom : null)
}
// Oldest cached bar time of each published history basis (historyRevision),
// so a reported `needBefore` can be reduced by the context prepended since.
const demandOldest = new Map()
let warmupFlushTimer = null
function publishLocalDemand(scope = scopeNow(), scopeKey = JSON.stringify(scope), changedFrom = null) {
    clearTimeout(warmupFlushTimer); warmupFlushTimer = null
    if (!localCompute) return
    demandOldest.set(historyRevision, page.bars[0]?.time ?? null)
    if (demandOldest.size > 16) demandOldest.delete(demandOldest.keys().next().value)
    // stablePrefix: within one historyRevision page.bars changes only via
    // applyTailBars (replace newest / append) or patchInteriorBars (same-time
    // replacement of existing rows, announced with `changedFrom`); every other
    // mutation (insertion, prepend, removal, reset, deep correction) bumps
    // historyRevision.
    localCompute.setDemand({ scope, scopeKey, revision: dataRevision, historyRevision, bars: page.bars, stablePrefix: true,
        ...(changedFrom != null ? { changedFrom } : {}),
        invalidTimes: [...invalidPoison.keys()].sort((a, b) => a - b),
        exhausted: !!page.reachedStart, ...canonicalRequestedRange(page.bars) })
}
// Canonical requested History range for local plugins (old PUBLIC server
// page basis): the start is the oldest bar of the pages the app requested for
// DISPLAY (initial page + user-driven older pages); warm-up pages are context only.
// It never follows a moving viewport/cache index, so window-origin-sensitive
// computations keep their origin. The explicit end is the cache end. Context
// comes from the ACTUAL cached prefix before the start (Rust planner).
let localRequestedFrom = null
// User-driven older pages, each its OWN producer request basis: [from, to]
// times (to = the bar before the newer page it was requested before). A
// bounded older page is computed with its own origin + actual prefix and
// right end; previously computed newer pages are never re-anchored.
let localOlderPages = []
let warmupPrepending = false
// Warm-up pages ([from, to] times) fetched as context only. Once the user's
// view exposes one, it becomes a requested older page with its own producer
// basis (exactly what a user-driven fetch of it would have been), so valid
// cached candles never stay blank merely because they arrived as warm-up.
let localWarmupPages = []
// Context still missing for one reported coverage: its `needBefore` minus the
// bars prepended before that basis's oldest bar since (unknown basis: as
// reported). Never below what was reported when nothing was prepended.
function warmupRemaining(c) {
    const need = c.needBefore || 1
    return c.oldest == null ? need : need - lowerBoundByTime(page.bars, c.oldest)
}
// Warm-up coalescing: a merge that ONLY prepended a warm-up (context-only)
// page in front of the unchanged previous cache, same scope, not exhausted,
// while some enabled plugin's reported context is still not covered, is not
// published; the warm-up continues and the demand is published once the
// context is complete, exhaustion is reached, or any other change happens
// (every other notification publishes the full current cache). A bounded
// fallback publishes it if the warm-up chain stops (request failure).
function deferWarmupDemand(prior, basis) {
    if (!localCompute || !prior || page.reachedStart || prior.scopeKey !== basis.scopeKey || prior.exhausted !== basis.exhausted) return false
    const k = basis.len - prior.len
    if (k <= 0 || prior.bars === basis.bars) return false
    for (let i = 0; i < prior.len; i++) if (basis.bars[k + i] !== prior.bars[i]) return false
    const first = basis.bars[0].time, last = basis.bars[k - 1].time
    if (!localWarmupPages.some(p => p.from <= first && p.to >= last)) return false
    let missing = false
    for (const [id, c] of localCoverage) {
        const r = localRecords.get(id)
        if (r?.enabled && !isBookRecord(r) && c.coverage !== "ready" && c.oldest != null && warmupRemaining(c) > 0) missing = true
    }
    if (!missing) return false
    clearTimeout(warmupFlushTimer)
    warmupFlushTimer = setTimeout(() => { warmupFlushTimer = null; publishLocalDemand() }, CONFIG.HISTORY_TIMEOUT_MS + CONFIG.FETCH_COOLDOWN + 100)
    maybeWarmup()
    return true
}
function promoteExposedWarmup(fromIndex) {
    if (!localWarmupPages.length || !page.bars.length) return
    const t = page.bars[Math.max(0, Math.min(page.bars.length - 1, Math.floor(fromIndex)))].time
    const exposed = localWarmupPages.filter(p => p.to >= t)
    if (!exposed.length) return
    localWarmupPages = localWarmupPages.filter(p => p.to < t)
    localOlderPages.push(...exposed)
    publishLocalDemand()
}
function canonicalRequestedRange(bars) {
    const n = bars.length
    if (!n) return { wantFromIndex: 0, wantToIndex: 0, olderRanges: [] }
    if (localRequestedFrom == null) localRequestedFrom = bars[0].time
    const olderRanges = localOlderPages.map(({ from, to }) => ({ fromIndex: lowerBoundByTime(bars, from), toIndex: lowerBoundByTime(bars, to + 1), from, to }))
        .filter(r => r.toIndex > r.fromIndex)
    return { wantFromIndex: lowerBoundByTime(bars, localRequestedFrom), wantToIndex: n, olderRanges }
}


// Invalidate derived values at bar times whose canonical input is about to
// change, so the new base is never painted with an old derived value. The
// withdrawal policy (bucket + every enabled plugin at/after the earliest
// bucket) is Rust's; the diff is applied synchronously, before the write.
function invalidateLocalAt(times) {
    if (times.length && localCompute) applyLocalView(localCompute.invalidate(times))
}

// Order-book plugins run only through the generic price-level panel; bar
// plugins only through the coordinator. Neither path ever sees the other kind.
let bookPanel = null
const isBookRecord = r => isBookDescriptor(r?.descriptor)
// Enabled bar plugins over the layout budget (id -> reason): kept as stored,
// but not registered, drawn or run until there is space. Records are in import
// order, in this session and after a reload.
let heldBars = new Map()
// A toggle that is not stored yet may still be reverted, so its indicator keeps
// its share of the budget (not its panes or Worker) until the write settles.
const usesBudget = r => !isBookRecord(r) && (r.enabled || pendingToggles.has(incarnations.get(r.id)))
const heldAmong = records => heldByLayout([...records.values()].filter(usesBudget).map(r => r.descriptor))
const barRuns = r => !!r?.enabled && !isBookRecord(r) && !heldBars.has(r.id)
const laidOut = () => [...localRecords.values()].filter(barRuns).map(descriptorView)
// Why these records (new or changed) cannot be laid out: one would be held
// itself, or push out an indicator that is laid out now. "" = fits.
function layoutIssue(...changed) {
    const next = new Map(localRecords)
    for (const r of changed) next.set(r.id, r)
    return [...heldAmong(next)].find(([id]) => changed.some(r => r.id === id) || !heldBars.has(id))?.[1] ?? ""
}
// An import must fit on its own even when disabled; the page budget only
// matters for replacing an enabled indicator.
function importLayoutIssue(descriptor) {
    const { id } = descriptor
    const alone = isBookDescriptor(descriptor) ? "" : heldByLayout([descriptor]).get(id)
    return alone || layoutIssue({ ...localRecords.get(id), id, descriptor })
}
// Replacement already checked but not swapped in yet: whatever is enabled
// meanwhile must fit beside both versions.
let pendingSwap = null
function enableLayoutIssue(record) {
    const on = { ...record, enabled: true }
    const swap = pendingSwap && { ...(pendingSwap.id === record.id ? on : localRecords.get(pendingSwap.id)), ...pendingSwap }
    return layoutIssue(on) || (swap ? layoutIssue(on, swap) : "")
}
function bookSource() { return { exchange: exchangeSel.value, market: marketSel.value, symbol: symbolSel.value } }
// The enabled order-book indicators as the panel takes them, from the records as they are now.
function bookSpecs() {
    return [...localRecords.values()].filter(r => r.enabled && isBookRecord(r)).map(r => ({
        id: r.id, name: r.descriptor?.name || r.id, bytes: r.bytes, params: r.params, loadKey: `${r.sha256}|${JSON.stringify(r.params)}`,
        // Content hash only (panel keeps a 12-hex prefix for fault diagnostics; never the loadKey/params).
        digest: r.sha256,
        // Generic opt-in metadata contract (no plugin-ID cases): projection
        // per `context.book`, compute gating per approved `book_requires`.
        bookMeta: r.descriptor?.context?.book ?? [], requires: bookRequires(r),
    }))
}
function syncBookPanel() {
    if (!bookPanel) return
    bookPanel.setSource(bookSource())
    bookPanel.setPlugins(bookSpecs())
}
// Approval runs in the coordinator. While it is down this answers "none", which
// is not authoritative: recovery asks again (see onLocalRecovered).
function bookRequires(r) {
    try { return approveMeta(r.descriptor, r.params).book_requires ?? [] } catch (_) { return [] }
}
function syncLocalCompute() {
    syncBookPanel()
    if (!localCompute) return
    localCompute.setPlugins([...localRecords.values()].filter(barRuns).map(r => ({
        id: r.id, bytes: r.bytes, params: r.params, loadKey: `${r.sha256}|${JSON.stringify(r.params)}`,
        // Content hash only (the driver keeps a 12-hex prefix for fault diagnostics).
        digest: r.sha256,
    })))
}

const localCoverage = new Map()
// Package replace / params change / disable: Rust drops the accepted values.
function dropLocalValues(id) {
    localCoverage.delete(id)
    if (localCompute) applyLocalView(localCompute.dropValues(id))
}

// Rust-approved batch for one accepted compute: apply to the projection,
// then paint (rendering scope only: shape change = rebuild, else the changed
// times inside the rendered window).
function onLocalResult(id, mode, view, want, meta = {}) {
    if (meta.coverage) localCoverage.set(id, { coverage: meta.coverage, needBefore: meta.needBefore ?? 0, oldest: demandOldest.get(want?.historyRevision) })
    applyLocalView(view)
    if (view.shape || view.drop?.length) {
        forEachRenderer(renderer => { if (renderer.output.pluginId === id) renderer.dirty = true })
        refreshPluginOutputs(new Set([id]), true)
    } else {
        const lo = renderedWindow.bars[0]?.time, hi = renderedWindow.bars.at(-1)?.time
        const visible = visualWorkSuspended() || lo === undefined ? view.changed : view.changed.filter(t => t >= lo && t <= hi)
        if (visible.length) refreshPluginOutputs(new Set([id]), false, visible)
        else updateFlowReadout()
    }
    maybeWarmup()
}
// Standalone Rust view changes (fault/membership drop, scope clear).
function onLocalView(id, view) {
    applyLocalView(view)
    if (id != null) refreshPluginOutputs(new Set([id]), true)
}

// The indicator runtime failed or came back. While it is not `ok` every value
// has been withdrawn (the driver sent a clearing view first), so nothing
// computed before the failure is drawn or read out as current.
function onLocalRuntime(health) {
    localRuntime = health
    if (health.state !== "ok") {
        localCoverage.clear()
        refreshPluginOutputs(new Set(registry.plugins.map(p => p.id)), true)
    }
    if (typeof document !== "undefined" && document.body) document.body.dataset.localRuntime = health.state
    // The order-book panel says it where its levels were, with the same Retry.
    bookPanel?.setRuntime(health)
    renderPluginState()
    renderIndicatorMenu()
}
// A fresh runtime knows the plugins again (replayed by the driver) but no bars
// and no order book: publish the current demand in full and re-register the panel.
function onLocalRecovered() {
    // From the records as they are now: what was enabled or disabled while the
    // runtime was down counts, and requirements are resolved again.
    if (bookPanel) { bookPanel.setSource(bookSource()); bookPanel.restart(bookSpecs()) }
    if (page.bars.length) publishLocalDemand()
}

function onLocalStatus(id, st) {
    if (st.state === "fault") { localCoverage.delete(id); refreshPluginOutputs(new Set([id]), true) }
    else { renderPluginState(); renderIndicatorMenu() }
    if (typeof document !== "undefined" && document.body) document.body.dataset.localPlugins = JSON.stringify(localCompute?.running() ?? [])
}

// Warm-up beyond the visible page: when an enabled plugin declares more
// context than the cache holds before the oldest bar, prepend older history
// through the ONE shared history path (never a per-plugin feed).
let warmupTimer = null
function maybeWarmup() {
    if (page.reachedStart || !page.bars.length) return
    let need = 0
    for (const [id, c] of localCoverage) if (localRecords.get(id)?.enabled && c.coverage !== "ready") need = Math.max(need, warmupRemaining(c))
    if (need <= 0) return
    if (page.loadingOlder || Date.now() - lastBeforeFetchAt < CONFIG.FETCH_COOLDOWN) {
        // Bounded continuation: a quiet feed must not strand warm-up.
        if (!warmupTimer) warmupTimer = setTimeout(() => { warmupTimer = null; maybeWarmup() }, CONFIG.FETCH_COOLDOWN + 50)
        return
    }
    warmupPrepending = true
    loadMoreBefore()
}

// The ONE descriptor/params authority: the Rust coordinator (SDK
// Descriptor::validate + resolve_params), called only at restore, import/
// replace and form-edit boundaries. Lenient = restore/migration (unknown keys
// dropped, invalid fields defaulted); strict = form edit (throws). Without a
// coordinator nothing is approved (fail closed).
function approveMeta(descriptor, params, strict = false) {
    if (!localCoord) throw Object.assign(new Error("local plugin coordinator unavailable"), { code: "invalid_descriptor" })
    return localCoord.approve(descriptor, params, strict)
}

// What the chart draws: an output bound to a declared colour parameter takes the
// stored colour as its first one. A copy; the stored descriptor never changes.
function descriptorView({ descriptor, params }) {
    if (!descriptor?.outputs?.some(o => o.color_param)) return descriptor
    const chosen = key => {
        const spec = descriptor.params?.find(p => p.key === key && p.type === "color")
        return spec && [params?.[key], spec.default].find(v => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v))?.toLowerCase()
    }
    return { ...descriptor, outputs: descriptor.outputs.map(o => {
        const color = o.color_param ? chosen(o.color_param) : null
        return color ? { ...o, colors: [color, ...(o.colors ?? []).slice(1)] } : o
    }) }
}

function registryFromRecords() {
    heldBars = heldAmong(localRecords)
    applyPluginDescriptors(laidOut(), localUnavailable)
    // Uninstalled or replaced: the form that asked for the pick is gone.
    if (chartPick && localRecords.get(chartPick.id)?.descriptor !== chartPick.descriptor) cancelChartPick()
}

// The enabled set changed: only running indicators have panes, series and a
// Worker. While hidden the chart part waits for the next visible paint.
function relayout() {
    if (visualWorkSuspended()) { heldBars = heldAmong(localRecords); layoutPending = true }
    else registryFromRecords()
    syncLocalCompute()
    applyPluginVisibility()
}

// A saved parameter can only change bound colours: recolour that indicator's live
// series in place, so panes, heights, scales and the viewport stay as they are.
// A renderer keeps its own style object; the registry takes the new signature,
// so a later replacement still compares against what is drawn.
function recolorFromRecords(id) {
    const next = buildRegistry(laidOut())
    if (!layoutPending && next.signature !== registry.signature) {
        for (const { key, style } of next.plugins.find(p => p.id === id)?.outputs ?? []) {
            const renderer = renderers.get(key)
            if (!renderer || JSON.stringify(renderer.output.style) === JSON.stringify(style)) continue
            Object.assign(renderer.output.style, style)
            const { color, upColor, downColor, fillColor } = style
            renderer.seriesHandle().applyOptions(fillColor ? { color, upColor, downColor, fillColor } : { color })
        }
        registry = next
    }
    renderPluginControls()
}

// Notices are bounded to 160 code points; the middle goes, so both the subject
// and the trailing error/outcome stay readable.
function setImportNotice(kind, text, op = currentOp) {
    const chars = [...text]
    if (chars.length > 160) text = `${chars.slice(0, 80).join("")}…${chars.slice(-79).join("")}`
    importNotice = { kind, text, seq: importNotice.seq + 1, op }
    renderIndicatorMenu()
}

// Trusted runtime modules carry the shared frontend asset version in their URL
// (like every script/style); a rebuilt module needs a new version.
const fetchTrustedWasm = async file => (await fetch(`/wasm-host/${file}?v=local-wasm-27`)).arrayBuffer()

let localInit = null
let localStarting = false   // host start + restore pending: no menu yet, state badge says so
let localUnavailable = ""   // sticky: host/storage start failure (actionable, no server fallback)
function loadIndicators(configured) { return localInit ??= initLocalPlugins(configured) }
// Runs beside the market feed, which never waits for it. The runtime download
// starts at once; stored records are restored only after `configured` (source
// selection + preferences applied), then warm from the bars already cached.
async function initLocalPlugins(configured = null) {
    localStarting = true
    renderPluginState()
    let compute = null
    try {
        const coordBytes = fetchTrustedWasm("cvd_browser_coordinator.wasm")
        const hostBytes = fetchTrustedWasm("cvd_browser_host.wasm")
        hostBytes.catch(() => {})   // reported by the await below, unless the coordinator failed first
        localCoord = await createCoordinator(await coordBytes)
        localHost = await WasmPluginHost.create(await hostBytes, { workerUrl: new URL("/wasm-host/plugin-worker.js?v=local-wasm-27", location.origin) })
        bookPanel = createBookPanel({ host: localHost, coord: localCoord, container: document.getElementById("book-panel"), bookSupported: bookCapable,
            onChange: () => queueMicrotask(() => renderIndicatorMenu()),
            onRetry: () => localCompute?.recover(),
            wsUrl: src => { const u = new URL(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/book`); for (const [k, v] of Object.entries(src)) u.searchParams.set(k, v); return u } })
        compute = createLocalCompute({ host: localHost, coord: localCoord, onResult: onLocalResult, onStatus: onLocalStatus, onInvalid: onLocalInvalid, onView: onLocalView, onRuntime: onLocalRuntime, onRecovered: onLocalRecovered, fetchPeriod: fetchPeriodBar, log: (...a) => console.warn(...a) })
    } catch (error) {
        console.warn("local plugin host unavailable", error)
        localUnavailable = "local plugin host unavailable (unsupported or failed to load)"
    }
    await configured
    try {
        localDb = await openPluginDb()
        let invalidRestored = 0
        for (const r of await localDb.all()) {
            // Browser envelope/identity (validRecord), then Rust approval of the
            // stored descriptor + params. No Worker is started to inspect it.
            try {
                if (!validRecord(r)) throw new Error("invalid record")
                const approved = approveMeta(r.descriptor, r.params)
                if (approved.descriptor.id !== r.id) throw new Error("descriptor id mismatch")
                r.descriptor = approved.descriptor
                r.params = approved.params
            } catch (_) { invalidRestored++; continue }
            localRecords.set(r.id, r)
            committedEnabled.set(r.id, r.enabled === true)
        }
        if (invalidRestored) setImportNotice("error", `${invalidRestored} stored plugin record(s) were invalid and skipped`)
    } catch (error) {
        localUnavailable ||= `local plugins unavailable: ${importMessage(error).text}`
    }
    // Published together with the restored records (no await from here on), so
    // live ticks during startup cannot post a demand the restore supersedes.
    localCompute = compute
    localStarting = false
    // Adopt the CURRENT page lifecycle before any plugin/demand admission:
    // visibilitychange/pagehide may already have fired during the awaits above.
    syncLocalComputeLifecycle()
    window.__cvdLocal = { book: () => bookPanel, compute: () => localCompute, host: () => localHost, values: () => localValues, records: () => localRecords, revision: () => dataRevision }
    registryFromRecords()
    syncLocalCompute()
    // Seed demand from the bars that arrived first (also on a quiet feed).
    if (page.bars.length) noteDataChanged()
}

// Import pipeline: name/size -> bytes -> hash -> bounded Worker load (Rust
// policy check BEFORE compile, compile/instantiate/describe/create under the
// deadline) -> displayable descriptor -> duplicate/version decision -> store.
function importLocalFile(file) { return registryOp({ type: "import", file: String(file?.name ?? "") }, () => importLocalFileNow(file)) }
async function importLocalFileNow(file) {
    if (!localHost || !localDb) { setImportNotice("error", `Import unavailable: ${localUnavailable || "local plugin host or storage failed to start"} — price data still works; reload the page to retry (this browser may not support WebAssembly Workers or IndexedDB)`); return }
    setImportNotice("busy", `Checking ${file?.name ?? "file"}…`)
    const probe = probeInstance++
    try {
        checkImportFile(file)
        const bytes = await file.arrayBuffer()
        const sha256 = await sha256Hex(bytes)
        const { descriptor } = await localHost.load(probe, bytes, "{}")
        localHost.disable(probe)
        const desc = typeof descriptor === "string" ? JSON.parse(descriptor) : descriptor
        let approved = approveMeta(desc, null)
        const decision = classifyImport([...localRecords.values()], { id: approved.descriptor.id, sha256 })
        if (decision.action === "same" && sameBytes(decision.previous.bytes, bytes)) { setImportNotice("info", `${desc.name || desc.id} ${desc.version} is already imported`); return }
        const previous = decision.previous
        const issue = importLayoutIssue(approved.descriptor)
        if (issue) { setImportNotice("error", `${file.name}: ${issue} — ${previous ? "previous version kept" : "not imported"}`); return }
        if (previous) pendingSwap = { id: previous.id, descriptor: approved.descriptor }
        // Replacement: validate the ACTUAL migrated params against the new
        // package (plugin create) BEFORE the durable swap; on rejection the
        // previous package stays installed and running unchanged.
        if (previous) approved = approveMeta(desc, previous.params)
        const migrated = approved.params
        if (previous) {
            const check2 = probeInstance++
            try { await localHost.load(check2, bytes, JSON.stringify(migrated)) }
            catch (error) { throw Object.assign(new Error("replacement rejects current parameters"), { code: error?.code === "plugin_error" || error?.code === "invalid_params" ? "replace_params" : error?.code }) }
            finally { try { localHost.disable(check2) } catch (_) {} }
        }
        const record = {
            id: desc.id, version: String(desc.version), name: String(desc.name || desc.id), sha256, size: bytes.byteLength,
            fileName: file.name.slice(0, 120), bytes, descriptor: approved.descriptor,
            params: migrated, enabled: previous ? previous.enabled : false, importedAt: previous?.importedAt ?? Date.now(),
        }
        const writtenEnabled = record.enabled === true
        await localDb.put(record)
        // A toggle issued while this put was in flight changed the OLD
        // record's in-memory intent; carry it over (its own queued toggle op
        // persists it next). Durable state is what was just written.
        committedEnabled.set(record.id, writtenEnabled)
        const live = localRecords.get(record.id)
        if (previous && live) record.enabled = live.enabled
        if (!previous || !live) { incarnations.delete(record.id); incarnationOf(record.id) }
        // Replace atomically: old instance stopped/released before the new
        // package becomes visible; old results can never paint.
        dropLocalValues(record.id)
        localCompute?.clearFault(record.id)
        localRecords.set(record.id, record)
        registryFromRecords()
        syncLocalCompute()
        setImportNotice("ok", previous ? `Replaced ${record.name} ${previous.version} → ${record.version}` : `Imported ${record.name} ${record.version} (disabled — tick to enable)`)
    } catch (error) {
        try { localHost.disable(probe) } catch (_) {}
        const msg = importMessage(error)
        setImportNotice("error", `${file?.name ?? "file"}: ${msg.text}`)
    } finally {
        pendingSwap = null
    }
}

function uninstallLocalPlugin(id) { return registryOp({ type: "uninstall", id }, () => uninstallLocalPluginNow(id)) }
async function uninstallLocalPluginNow(id) {
    const record = localRecords.get(id)
    if (!record) return
    // Durable delete first: on storage failure the row stays (truthful state).
    try { await localDb.delete(id) } catch (error) { setImportNotice("error", `${record.name}: removal not saved (${importMessage(error).text})`); return }
    localRecords.delete(id)
    pendingToggles.delete(incarnations.get(id))
    incarnations.delete(id); latestToggle.delete(id); committedEnabled.delete(id)
    dropLocalValues(id)
    // Registry first: the freed space may admit held plugins, which then start.
    registryFromRecords()
    syncLocalCompute()
    setImportNotice("ok", `Removed ${record.name}`)
}

function setLocalParams(id, values) { return registryOp({ type: "params", id }, () => setLocalParamsNow(id, values)) }
async function setLocalParamsNow(id, values) {
    const record = localRecords.get(id)
    if (!record) return
    let params
    // Re-approved strictly against the CURRENT descriptor (a queued replacement
    // may have changed it); rejection writes nothing and changes nothing.
    try { params = approveMeta(record.descriptor, values, true).params } catch (error) {
        setImportNotice("error", `${record.name}: ${String(error?.message ?? error)} — previous parameters kept`)
        return
    }
    // Durable write FIRST: on storage failure the running generation, its
    // values and the stored params stay as they were (no false success).
    // Immutable write snapshot: a toggle may mutate `record` while this put is
    // pending; the durable cache must reflect what was actually written.
    const payload = { ...record, params }
    const writtenEnabled = payload.enabled === true
    try { await localDb.put(payload) } catch (error) {
        setImportNotice("error", `${record.name}: parameters not saved (${importMessage(error).text}) — previous parameters kept`)
        return
    }
    record.params = params
    committedEnabled.set(id, writtenEnabled)
    dropLocalValues(id)
    localCompute?.clearFault(id)
    recolorFromRecords(id)
    syncLocalCompute()
    refreshPluginOutputs(new Set([id]), true)
    setImportNotice("ok", `${record.name}: parameters saved`)
}

// An indicator paused by the coordinator's value budget (its declared outputs
// times the bars cached now): `{ need, limit, scope, bars }`, else null.
const pluginBudget = id => localCompute?.runtime(id)?.budget ?? null
const millions = n => `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`
const exactCount = n => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
// Rounded where it is read at a glance (a row of the menu). Exact in a tooltip:
// "resumes at 2.2M" does not say whether 2,187,500 has been reached.
const budgetText = (b, exact = false) => {
    const n = exact ? exactCount : millions, bars = exact ? exactCount(b.bars) : b.bars
    return b.scope === "page"
        ? `its ${n(b.own)} values would bring the page to ${n(b.need)} for ${bars} cached bars (limit ${n(b.limit)} per page, resumes at ${n(b.resume)} or fewer)`
        : `needs ${n(b.need)} values for ${bars} cached bars (limit ${n(b.limit)} per indicator, resumes at ${n(b.resume)} or fewer)`
}
const RUNTIME_NOTES = {
    recovering: "Indicator runtime restarting after a failure; price data is not affected",
    stopped: "Indicator runtime stopped after repeated failures; price data is not affected. Disable indicators you do not need, then click here to retry",
}
function pluginStateSummary() {
    const notes = []
    if (RUNTIME_NOTES[localRuntime.state]) notes.push(RUNTIME_NOTES[localRuntime.state])
    if (indicatorsUnavailable) notes.push(`Indicators unavailable: ${indicatorsUnavailable}`)
    for (const item of registry.rejected) notes.push(`${item.id} rejected: ${item.message}`)
    for (const [id, reason] of heldBars) if (localRecords.get(id)?.enabled) notes.push(`${localRecords.get(id).name ?? id} not running: ${reason}`)
    for (const plugin of registry.plugins) {
        const fault = pluginFault(plugin)
        if (fault && pluginEnabled(plugin)) { const dt = pluginDiagText(plugin); notes.push(`${plugin.label} ${faultText(fault)}${dt ? ` · diagnostic: ${dt}` : ""}`) }
        const budget = pluginEnabled(plugin) ? pluginBudget(plugin.id) : null
        // Read as a tooltip (the badge's title): exact numbers.
        if (budget) notes.push(`${plugin.label} not running: ${budgetText(budget, true)}. It resumes by itself when fewer bars are cached or other indicators are disabled`)
    }
    return notes
}

function renderPluginState() {
    if (!pluginStateEl) return
    const notes = pluginStateSummary()
    const loading = localStarting && !notes.length
    const stopped = localRuntime.state === "stopped"
    setText(pluginStateEl, "textContent", loading ? "Indicators loading…" : stopped ? "Indicators stopped · Retry"
        : localRuntime.state === "recovering" ? "Indicators restarting…" : notes.length ? `${notes.length} indicator issue${notes.length > 1 ? "s" : ""}` : "")
    setText(pluginStateEl, "title", loading ? "Loading the indicator runtime and saved indicators; price data does not wait for them." : notes.join("\n"))
    setText(pluginStateEl.dataset, "state", notes.length ? "attention" : "quiet")
    // Only a stopped runtime is actionable: the badge becomes its retry button.
    setText(pluginStateEl.dataset, "action", stopped ? "recover" : "")
    pluginStateEl.setAttribute?.("role", stopped ? "button" : "status")
    pluginStateEl.tabIndex = stopped ? 0 : -1
}
function recoverLocalRuntime(event) {
    if (localRuntime.state !== "stopped" || (event.type === "keydown" && event.key !== "Enter" && event.key !== " ")) return
    event.preventDefault?.()
    localCompute?.recover()
}
pluginStateEl?.addEventListener?.("click", recoverLocalRuntime)
pluginStateEl?.addEventListener?.("keydown", recoverLocalRuntime)

// Toolbar indicator multiselect: one trigger + popup of checkbox rows (one per
// imported local plugin), reconciled in place across rerenders.
let indicatorMenu = null
function renderPluginControls() {
    renderPluginState()
    renderIndicatorMenu()
    renderPaneLabels()
}

function renderIndicatorMenu() {
    // Before the restore an empty menu would claim that nothing is imported.
    if (localStarting) return
    if (!pluginControlsEl || !pluginMenuEl || typeof document.createElement !== "function") return
    indicatorMenu ??= createIndicatorMenu({ container: pluginControlsEl, popup: pluginMenuEl, onToggle: setPluginEnabled,
        onImport: file => importLocalFile(file), onUninstall: id => uninstallLocalPlugin(id),
        onParams: (id, values) => { const record = localRecords.get(id); if (record) setLocalParams(id, approveMeta(record.descriptor, values, true).params) },
        parseParam: parseParamInput, onPick: beginChartPick, candleLabel, formatPrice: formatParamPrice })
    const rejected = new Set(registry.rejected.map(r => r.id)), registered = new Set(registry.plugins.map(p => p.id))
    const items = [
        // Bar plugins in import order, laid out or not. One over the budget says
        // why it is not running; it can still be unticked, edited or removed.
        ...[...localRecords.values()].filter(r => !isBookRecord(r) && (registered.has(r.id) || !rejected.has(r.id))).map(record => {
            const plugin = describePlugin(record.descriptor)
            const fault = pluginFault(plugin)
            const held = record.enabled ? heldBars.get(record.id) : undefined
            const state = localCompute?.runtime(plugin.id)?.state
            // Shown on the row only when nothing above it explains the row already.
            const budget = record.enabled && !held && localRuntime.state === "ok" ? pluginBudget(plugin.id) : null
            const live = held ? ` · not running: ${held}` : record.enabled && localRuntime.state !== "ok" ? ` · runtime ${localRuntime.state}`
                : budget ? ` · not running: ${budgetText(budget)}`
                : record.enabled && !fault && state === "starting" ? " · starting" : ""
            const dt = fault ? pluginDiagText(plugin) : ""
            return { id: plugin.id, name: plugin.label, meta: fault ? `${plugin.version} · ${faultText(fault)}` : `${plugin.version}${live}`,
                title: `${plugin.label} ${plugin.version}${plugin.description ? " — " + plugin.description : ""} · local file ${record.fileName ?? ""}${fault ? ` (${faultText(fault)})` : ""}${dt ? ` · diagnostic: ${dt}` : ""}${held ? `${live}. File and settings are kept.` : ""}${budget ? ` · not running: ${budgetText(budget, true)}` : ""}`,
                checked: record.enabled === true, disabled: false, fault: !!fault, diag: dt,
                params: (record.descriptor.params ?? []).map(spec => ({ ...spec, value: record.params?.[spec.key] })) }
        }),
        // Order-book plugins: same import/enable/params/uninstall row, panel status as meta.
        ...[...localRecords.values()].filter(isBookRecord).map(record => {
            const st = bookPanel?.state().plugins.find(p => p.id === record.id)
            const fault = st?.fault ? ` · fault ${st.hint ?? st.fault}` : ""
            const dt = st?.fault ? diagText(st.diag) : ""
            const avail = optionAvailability(record.descriptor, bookPanel?.metaAvailability?.())
            return { id: record.id, name: record.descriptor.name || record.id, meta: `${record.descriptor.version} · order book${fault}`,
                title: `${record.descriptor.name} ${record.descriptor.version} — ${record.descriptor.description ?? ""} · local file ${record.fileName ?? ""}${dt ? ` · diagnostic: ${dt}` : ""}`,
                checked: record.enabled === true, disabled: false, fault: !!st?.fault, diag: dt,
                params: (record.descriptor.params ?? []).map(spec => ({ ...spec, value: record.params?.[spec.key], ...(avail[spec.key] ? { unavailable: avail[spec.key] } : {}) })) }
        }),
    ]
    indicatorMenu.render(items, items.filter(item => item.checked).length, importNotice)
}

// ------------------------------------------------- chart pick (form drafts)
// One pick at a time, for a parameter form that closed its menu. done(result)
// runs exactly once, after all cleanup: null on cancellation, otherwise the
// clicked candle canonical time and the unrounded price under the pointer.
// Listeners exist only while a pick is active and never prevent defaults, so
// the chart still pans and zooms. Pointer events, not LWC clicks: LWC 5.3 drops
// a second click elsewhere within 500 ms of the first.
let chartPick = null
function cancelChartPick() { chartPick?.finish(null) }

// The price pane's own canvas; null for axes, other panes and overlays.
function pricePaneCanvas(target) {
    const canvas = target?.closest?.("canvas")
    if (!canvas || !priceSeries.getPane().getHTMLElement()?.contains(canvas)) return null
    // Axis canvases share the row; only the plot is as wide as the time scale.
    return Math.abs(canvas.getBoundingClientRect().width - chart.timeScale().width()) <= 1 ? canvas : null
}

function pickedPoint(canvas, event) {
    const rect = canvas.getBoundingClientRect(), timeScale = chart.timeScale()
    const x = event.clientX - rect.left, y = event.clientY - rect.top
    if (!(x >= 0 && x < timeScale.width() && y >= 0 && y < priceSeries.getPane().getHeight())) return null
    const time = timeScale.coordinateToTime(x)
    if (time == null) return null
    // The slot may be whitespace or belong to an indicator: require a loaded
    // bar and a drawn candle at exactly this time.
    const bar = page.bars[barIndexByTime(page.bars, time)]
    const index = timeScale.timeToIndex(time, false)
    if (!bar || index === null || !Number.isFinite(priceSeries.dataByIndex(index)?.close)) return null
    const price = priceSeries.coordinateToPrice(y)
    return Number.isFinite(price) && price > 0 ? { time: bar.time, price } : null
}

// Open–end of the loaded candle at exactly this canonical end second, in the
// display zone. Null for any other instant: it is then only an absolute time.
function candleLabel(time) {
    const tf = tfSel.value, bar = page.bars[barIndexByTime(page.bars, time)]
    if (!bar || !(barClose(bar, useAggregateMode()) > 0)) return null
    const start = barOpenTime(time, tf)
    if (start + TF_SECONDS[tf] - 1 !== time) return null
    const from = displayTimes.stamp(start * 1000), to = displayTimes.stamp(time * 1000)
    const [day, clock, offset] = from.split(" "), [endDay, endClock, endOffset] = to.split(" ")
    return day === endDay && offset === endOffset ? `Candle ${day} ${clock}–${endClock} ${offset}` : `Candle ${from} – ${to}`
}

// Parameter price text. A pixel-derived price has some 16 digits: show the two
// decimals of the price axis, or five significant digits where two would lose
// a small price. This is not the market's tick size. Anything a person would
// type (up to ten significant digits) is shown whole.
function formatParamPrice(price) {
    if (!(price > 0) || Number(price.toPrecision(10)) === price) return String(price)
    return price.toFixed(Math.min(100, Math.max(2, 4 - Math.floor(Math.log10(price)))))
}

function beginChartPick(id, spec, done) {
    cancelChartPick()
    const record = localRecords.get(id)
    if (!record) { done(null); return }
    const hint = document.createElement("div")
    hint.className = "chart-pick-hint"
    hint.setAttribute("role", "status")
    const text = document.createElement("span")
    text.id = "chart-pick-text"
    const cancel = document.createElement("button")
    cancel.type = "button"
    cancel.className = "toolbar-btn"
    cancel.dataset.action = "cancel-pick"
    cancel.textContent = "Cancel"
    cancel.setAttribute("aria-describedby", text.id)
    cancel.onclick = cancelChartPick
    hint.append(text, cancel)

    // One primary press that stays put. LWC pans from 5 px (|dx| + |dy|), so a
    // press that ever got that far is a drag, even if it comes back.
    let press = null
    const onPointerDown = event => {
        const single = event.isPrimary && event.button === 0 && (!press || press.id === event.pointerId)
        const canvas = single ? pricePaneCanvas(event.target) : null
        press = canvas && { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, canvas }
    }
    const onPointerMove = event => {
        if (press?.id === event.pointerId && Math.abs(event.clientX - press.x) + Math.abs(event.clientY - press.y) >= 5) press = null
    }
    const onPointerCancel = event => { if (press?.id === event.pointerId) press = null }
    const onPointerUp = event => {
        onPointerMove(event)
        if (press?.id !== event.pointerId) return
        // LWC 5.3 turns a touch held for 240 ms into its tracking crosshair, not a tap.
        if (event.pointerType === "touch" && event.timeStamp - press.at >= 240) { press = null; return }
        const point = pickedPoint(press.canvas, event)
        press = null
        if (point) finish(point)
        else setText(text, "textContent", "No candle there. Select a candle in the price pane.")
    }
    // An open popup handles Escape first and marks the event as handled.
    const onKeydown = event => {
        if (event.key !== "Escape" || event.defaultPrevented) return
        event.preventDefault()
        cancelChartPick()
    }
    // On document: a second finger anywhere ends the press.
    const pointerListeners = [["pointerdown", onPointerDown], ["pointermove", onPointerMove], ["pointerup", onPointerUp], ["pointercancel", onPointerCancel]]
    function finish(point) {
        if (chartPick?.finish !== finish) return
        chartPick = null
        for (const [type, listener] of pointerListeners) document.removeEventListener(type, listener, true)
        document.removeEventListener("keydown", onKeydown)
        pluginControlsEl?.removeEventListener("click", cancelChartPick, true)
        const refocus = !point && (document.activeElement === document.body || hint.contains(document.activeElement))
        hint.remove()
        if (refocus) indicatorMenu?.trigger.focus({ preventScroll: true })
        done(point)
    }
    chartPick = { id, descriptor: record.descriptor, finish }
    for (const [type, listener] of pointerListeners) document.addEventListener(type, listener, true)
    document.addEventListener("keydown", onKeydown)
    // Capture: the pick ends before the trigger reopens the menu.
    pluginControlsEl?.addEventListener("click", cancelChartPick, true)
    chartEl.append(hint)
    // Written after insertion so the live region announces it.
    const what = spec.type === "time" ? "time" : spec.type === "price" ? "price" : "time and price"
    text.textContent = `Pick ${what} on a candle`
    cancel.focus({ preventScroll: true })
}

// Pane labels: one per pane; exclusive groups get a generic <select>.
function renderPaneLabels() {
    if (!paneLabels || typeof document.createElement !== "function") return
    paneSummaryEls = []
    priceReadout = null
    paneLabels.replaceChildren(...registry.panes.map(pane => {
        const el = document.createElement("div")
        el.className = "pane-label"
        el.dataset.pane = pane.id
        const price = pane.id === "price"
        if (price && !pane.outputs.some(isPriceReadout)) { el.textContent = "Price"; appendPriceScale(el); return el }
        el.classList.add(price ? "price-pane-label" : "plugin-pane-label")
        const title = document.createElement("span")
        title.className = "pane-title"
        title.textContent = pane.label
        el.append(title)
        if (price) appendPriceScale(el)
        for (const group of pane.groups.values()) {
            const select = document.createElement("select")
            select.setAttribute("aria-label", `${group.label} mode`)
            select.dataset.group = group.key
            for (const output of group.outputs) {
                const option = document.createElement("option")
                option.value = output.key
                option.textContent = output.label
                select.append(option)
            }
            select.value = activeGroupOutput(group, pluginPrefs.modes[group.key]).key
            select.onchange = () => setGroupMode(group.key, select.value)
            el.append(select)
        }
        const summary = document.createElement("span")
        summary.className = "pane-summary"
        summary.dataset.paneSummary = pane.id
        paneSummaryEls.push(summary)
        el.append(summary)
        if (price) appendPriceReadout(el)
        return el
    }))
    updateFlowReadout()
}

// An explicit choice returns the price pane to autoscale, even from a manual
// scale. LWC recalculates an already automatic scale only on a range write, so
// the current range is written back unchanged.
function setPriceScaleMode(value) {
    priceScaleMode = priceAutoscale.setMode(value)
    try {
        localStorage.setItem(PRICE_SCALE_KEY, priceScaleMode)
    } catch (error) {
        console.warn("price scale mode could not be saved", error)
    }
    priceSeries.priceScale().applyOptions({ autoScale: true })
    const range = chart.timeScale().getVisibleLogicalRange()
    if (!range) return
    programmaticRangeChange = true
    chart.timeScale().setVisibleLogicalRange(range)
    releaseProgrammaticRangeChange()
}

// One button and popover, reused by every label rebuild. The panel lives outside
// the labels, so a rebuild neither closes it nor adds a select to the pane.
function appendPriceScale(el) {
    if (!priceScaleToggle) {
        const button = document.createElement("button"), panel = document.createElement("div")
        if (!("popover" in panel)) return
        const label = document.createElement("label"), select = document.createElement("select")
        button.type = "button"
        button.className = "price-scale-toggle"
        button.title = "Price scale"
        button.setAttribute("aria-label", button.title)
        select.id = "price-scale-mode"
        for (const [value, text] of PRICE_SCALE_MODES) {
            const option = document.createElement("option")
            option.value = value
            option.textContent = text
            select.append(option)
        }
        select.value = priceScaleMode
        select.onchange = () => setPriceScaleMode(select.value)
        label.htmlFor = select.id
        label.textContent = "Price scale"
        panel.className = "price-scale-panel"
        panel.popover = "auto"
        panel.append(label, select)
        button.popoverTargetElement = panel
        panel.addEventListener("beforetoggle", event => {
            if (event.newState !== "open") return
            const box = button.getBoundingClientRect()
            panel.style.left = `${Math.max(8, Math.min(box.left, innerWidth - 248))}px`
            panel.style.top = `${Math.max(8, Math.min(box.bottom + 4, innerHeight - 72))}px`
        })
        document.body.append(panel)
        priceScaleToggle = button
    }
    el.classList.add("price-pane-label")
    el.append(priceScaleToggle)
}

// The Price summary may be ellipsized; this native popover shows it in full,
// one line per output. The browser owns Escape, outside dismissal and focus
// return, and every listener dies with its element on rebuild.
function appendPriceReadout(el) {
    const button = document.createElement("button"), panel = document.createElement("div")
    if (!("popover" in panel)) return
    button.type = "button"
    button.className = "price-readout-toggle"
    button.textContent = "⋯"
    button.title = "Show all Price readouts"
    button.setAttribute("aria-label", button.title)
    button.hidden = true
    panel.className = "price-readout-panel"
    panel.popover = "auto"
    panel.tabIndex = 0 // Keyboard scrolling.
    panel.setAttribute("role", "group")
    panel.setAttribute("aria-label", "Price readouts")
    button.popoverTargetElement = panel
    panel.addEventListener("beforetoggle", event => {
        if (event.newState !== "open") return
        const box = el.getBoundingClientRect()
        panel.style.setProperty("--readout-x", `${Math.max(8, box.left)}px`)
        panel.style.setProperty("--readout-y", `${Math.max(8, Math.min(box.bottom + 4, innerHeight - 160))}px`)
    })
    el.addEventListener("focusout", event => {
        if (event.relatedTarget && !el.contains(event.relatedTarget)) panel.hidePopover()
    })
    el.append(button, panel)
    priceReadout = { button, panel }
}

function updatePriceReadout(parts) {
    if (!priceReadout) return
    const { button, panel } = priceReadout
    const empty = !parts.some(Boolean)
    if (empty) panel.hidePopover()
    if (button.hidden !== empty) button.hidden = empty
    while (panel.children.length > parts.length) panel.lastElementChild.remove()
    while (panel.children.length < parts.length) panel.append(document.createElement("div"))
    parts.forEach((text, index) => setText(panel.children[index], "textContent", text))
}

// Toggle applies immediately (stop/release on disable is never delayed by
// storage) and the durable write is serialized through the registry queue.
// Each toggle is an explicit operation {seq, id, incarnation, requested}: the
// write persists THAT operation's requested value onto the CURRENT record of
// the same incarnation (so a replacement swapped in meanwhile keeps the
// user's latest intent and an uninstalled/reimported plugin is never
// resurrected). On storage failure the toggle is reverted only if it is still
// the latest intent for that incarnation (generation fence, not boolean
// equality); a superseded failure never overrides newer intent. Every op ends
// in a receipt: pending -> committed (IDB transaction complete) | failed |
// superseded | dropped. The UI never claims durable success before commit.
// Enabling over the layout budget is refused up front: no receipt, no write.
const toggleReceipts = []         // diagnostics only: the last 200
const pendingToggles = new Map()   // incarnation -> toggles not settled yet (absent = none)
const latestToggle = new Map()     // id -> seq of latest toggle intent
const committedEnabled = new Map() // id -> last durably stored enabled
const incarnations = new Map()     // id -> token (kept by replacement, new on import/uninstall)
let incarnationSeq = 0
function incarnationOf(id) { if (!incarnations.has(id)) incarnations.set(id, ++incarnationSeq); return incarnations.get(id) }
let toggleSeq = 0
function settleToggle(receipt, state) {
    if (receipt.state === "pending") {
        const left = (pendingToggles.get(receipt.inc) ?? 0) - 1   // uninstall already cleared it
        if (left > 0) pendingToggles.set(receipt.inc, left)
        else pendingToggles.delete(receipt.inc)
    }
    receipt.state = state
}
function setPluginEnabled(pluginId, enabled) {
    const record = localRecords.get(pluginId)
    if (!record || record.enabled === enabled) return
    const issue = enabled ? enableLayoutIssue(record) : ""
    if (issue) { setImportNotice("error", `${record.name}: ${issue} — not enabled`, { type: "toggle", id: pluginId }); return }
    const receipt = { seq: ++toggleSeq, id: pluginId, inc: incarnationOf(pluginId), requested: enabled, state: "pending" }
    toggleReceipts.push(receipt)
    if (toggleReceipts.length > 200) toggleReceipts.splice(0, toggleReceipts.length - 200)
    pendingToggles.set(receipt.inc, (pendingToggles.get(receipt.inc) ?? 0) + 1)
    latestToggle.set(pluginId, receipt.seq)
    applyEnabled(record, enabled)
    return registryOp({ type: "toggle", id: pluginId, seq: receipt.seq }, async () => {
        const current = () => incarnations.get(pluginId) === receipt.inc ? localRecords.get(pluginId) : undefined
        let target = current()
        if (!localDb || !target) { settleToggle(receipt, "dropped"); return }
        try {
            await localDb.put({ ...target, enabled })
            committedEnabled.set(pluginId, enabled)
            settleToggle(receipt, "committed")
            // Same-plugin stale toggle failure no longer describes the current
            // outcome once a later toggle commits; other receipts untouched.
            if (importNotice.kind === "error" && importNotice.op?.type === "toggle" && importNotice.op.id === pluginId && latestToggle.get(pluginId) === receipt.seq)
                setImportNotice("ok", `${record.name}: ${enabled ? "enabled" : "disabled"} (saved)`)
        } catch (error) {
            target = current()
            if (latestToggle.get(pluginId) === receipt.seq && target) {
                settleToggle(receipt, "failed")
                const stored = committedEnabled.get(pluginId) ?? !enabled
                if (target.enabled !== stored) applyEnabled(target, stored)
                setImportNotice("error", `${record.name}: ${enabled ? "enable" : "disable"} not saved (${importMessage(error).text}) — reverted`)
            } else {
                settleToggle(receipt, "superseded")
            }
        } finally {
            // This write settled, so its share may now go to a held indicator.
            if (heldBars.size) relayout()
        }
    })
}
function applyEnabled(record, enabled) {
    record.enabled = enabled
    // Disable = stop compute and release the Worker, panes and series now; row,
    // file and params stay. Re-enable after a fault is the explicit user retry.
    localCompute?.clearFault(record.id)
    if (!enabled) dropLocalValues(record.id)
    relayout()
}

function setGroupMode(groupKey, outputKey) {
    pluginPrefs.modes[groupKey] = outputKey
    applyPluginVisibility()
}

// Toggle/mode changes: no data reload. Hidden or page-leaving tabs defer the
// chart writes to the next visible paint.
function applyPluginVisibility() {
    updateFlowReadout()
    renderPluginState()
    renderIndicatorMenu()
    savePrefs()
    if (visualWorkSuspended()) {
        visualOptionsPending = true
        chartNeedsRender = true
        return
    }
    syncPluginSeries(renderedWindow.bars, false)
}

// Brings every renderer in line with its active state. Outputs that are
// disabled or faulted are cleared (never left showing stale lines) and hidden;
// an unselected exclusive-group output is only hidden and marked dirty, unless
// this is a dataset reset, where every inactive output is emptied because
// hidden native series still feed LWC's unified time axis. Active dirty
// outputs are filled from `bars`; `full` re-renders all active outputs.
function inactiveReason(output) {
    const plugin = registry.plugins.find(p => p.id === output.pluginId)
    if (!plugin || !pluginEnabled(plugin) || pluginFault(plugin)) return "off"
    return outputActive(output) ? null : "mode"
}

function syncPluginSeries(bars, full, reset = false) {
    const aggregate = useAggregateMode()
    forEachRenderer(renderer => {
        const reason = inactiveReason(renderer.output)
        if (reason) {
            renderer.setVisible(false)
            if (reason === "off" || reset) renderer.clear()
            else if (full) renderer.dirty = true   // window data changed while unselected
            return
        }
        if (full || renderer.dirty) renderer.render(bars, aggregate)
        renderer.setVisible(true)
    })
    lastSegmentedRefreshAt = performance.now()
}

// Incremental per-tick path for active patchable outputs; a dirty output is
// first filled from the rendered window. Segmented outputs refresh throttled.
function updatePluginPoint(bar) {
    const aggregate = useAggregateMode()
    forEachRenderer(renderer => {
        if (renderer.output.throttled || !outputActive(renderer.output)) { if (!renderer.output.throttled) renderer.dirty = true; return }
        if (renderer.dirty) { renderer.render(renderedWindow.bars, aggregate); renderer.setVisible(true) }
        else renderer.update(bar, aggregate)
    })
}

// Chart follow-up after indicator results/status changed for `ids`.
function refreshPluginOutputs(ids, statusChanged, touched = null) {
    if (statusChanged) renderPluginControls()
    else updateFlowReadout()
    if (visualWorkSuspended()) {
        // Mark affected renderers dirty so the resume repaint includes them.
        forEachRenderer(renderer => { if (ids.has(renderer.output.pluginId)) renderer.dirty = true })
        visualOptionsPending = true; chartNeedsRender = true; return
    }
    const aggregate = useAggregateMode()
    const window = renderedWindow.bars
    const firstTouched = touched?.length ? Math.min(...touched) : null
    // Incremental (per-point, historical updates) when the touched suffix of
    // the rendered window is short (newest bars, or a sparse interior
    // correction within the live replace depth); else re-render.
    const touchedFrom = firstTouched === null ? -1 : lowerBoundByTime(window, firstTouched)
    const incremental = !statusChanged && firstTouched !== null && window.length > 0 && firstTouched >= window[0].time &&
        window.length - touchedFrom <= Math.max(2, LIVE_REPLACE_DEPTH)
    forEachRenderer(renderer => {
        if (!ids.has(renderer.output.pluginId)) return
        // A dirty renderer is filled from the current window by syncPluginSeries
        // below; never attempt an incremental update on its stale contents.
        if (statusChanged || !incremental || renderer.output.throttled || renderer.dirty || !outputActive(renderer.output)) { renderer.dirty = true; return }
        for (const bar of window) if (bar.time >= firstTouched) renderer.update(bar, aggregate)
    })
    syncPluginSeries(window, false)
}

let segmentedRefreshTimer = null
let segmentedRefreshFrame = null
let lastSegmentedRefreshAt = 0
// Keep ingesting data/title updates in background tabs, not chart mutations.
// Safari may suspend painting/RAF while REST and websocket events continue.
let chartNeedsRender = false
let chartRenderFrame = null
let pendingChartRange = null
let paneLabelsFrame = null
let rangeReleaseFrame = null
let initialViewportPending = false
let pageAway = false
let visualOptionsPending = false
let renderedWindow = { start: 0, bars: [] }
let renderedMode = null
let renderedPreviousBar = null
// Times of rendered candles whose sparse correction (patchInteriorBars) was
// applied to the rendered snapshot while painting was suspended/deferred. The
// snapshot identities then already match the canonical bars, so setBars must
// repaint these explicitly unless it rebuilds the whole price series anyway.
const pendingCandleTimes = new Set()

function visualWorkSuspended() {
    return pageAway || document.hidden
}

function historyPageSize() {
    return tfSel.value === "1h" ? 480 : CONFIG.HISTORY_PAGE_SIZE
}

function applyInitialPaneHeights(totalHeight) {
    if (paneHeightsInitialized || totalHeight <= 0) return false
    const panes = chart.panes()
    const wanted = registry.panes.length
    if (panes.length < wanted) return false
    // Initial weighting request (price 0.58, indicator panes share 0.42); LWC
    // applies sequential setHeight calls to its native stretch factors, so the
    // resulting proportions are native-normalized, not these literal shares.
    if (wanted === 1) panes[0].setHeight(Math.round(totalHeight))
    else {
        panes[0].setHeight(Math.round(totalHeight * 0.58))
        const share = 0.42 / (wanted - 1)
        for (let index = 1; index < wanted; index++) panes[index].setHeight(Math.round(totalHeight * share))
    }
    paneHeightsInitialized = true
    return true
}

function layoutPaneLabels() {
    const panes = chart.panes()
    if (!paneLabels || panes.length < registry.panes.length) return

    const totalHeight = chartEl.getBoundingClientRect().height
    if (totalHeight <= 0) return

    const heights = panes.slice(0, registry.panes.length).map(p => p.getHeight())
    paneLabels.style.gridTemplateRows = heights.map(h => `${h}px`).join(" ")
}

// Container size is owned by LWC autoSize (chart.resize() is ignored while it
// is active). Programmatic pane changes (series added to new panes, setHeight)
// only get real heights at LWC's next paint, so the work runs in a frame
// queued after that paint; first-time height shares need one more paint
// before labels can be read.
function syncPaneLayout() {
    if (visualWorkSuspended() || paneLabelsFrame !== null) return
    paneLabelsFrame = requestAnimationFrame(() => {
        paneLabelsFrame = null
        if (visualWorkSuspended()) return
        if (paneHeightsInitialized || !applyInitialPaneHeights(chartEl.getBoundingClientRect().height)) layoutPaneLabels()
        else syncPaneLayout()
    })
}

syncPaneLayout()

// LWC 5.3's autoSize ResizeObserver (created earlier by createChart, so its
// callback runs first) repaints synchronously, so pane heights are already
// current here. Retire-check: browser-interaction scenario pane_label_resize.
new ResizeObserver(() => {
    if (!visualWorkSuspended()) layoutPaneLabels()
}).observe(chartEl)

// While #wrap overflows, vertical swipes over the plot must scroll it, not pan
// the price. LWC reads vertTouchDrag live on touchmove and shares it with the
// price axis, so decide per gesture: axis drags keep scaling, and content that
// grows without resizing the chart (book panel) is still seen.
chartEl.addEventListener("touchstart", event => {
    if (event.touches.length !== 1) return
    const wrap = chartEl.parentElement
    const onPlot = event.touches[0].clientX < chartEl.getBoundingClientRect().left + chartEl.clientLeft + chart.timeScale().width()
    const vertTouchDrag = !(onPlot && wrap.scrollHeight > wrap.clientHeight + 1)
    if (chart.options().handleScroll.vertTouchDrag !== vertTouchDrag) chart.applyOptions({ handleScroll: { vertTouchDrag } })
}, { capture: true, passive: true })

function releaseProgrammaticRangeChange() {
    if (rangeReleaseFrame !== null) cancelAnimationFrame(rangeReleaseFrame)
    rangeReleaseFrame = requestAnimationFrame(() => {
        rangeReleaseFrame = null
        programmaticRangeChange = false
    })
}

function currentChartRange() {
    // The hidden canvas still has its old indices after history is prepended.
    // Later REST/WS merges must preserve the already-adjusted pending viewport.
    // backboneSeries spans every cached timestamp (the stable timeline
    // backbone), so chart logical indices are cache indices directly.
    return pendingChartRange ?? chart.timeScale().getVisibleLogicalRange()
}

// Timestamp-only snapshot of the backbone membership; resynced only when any
// timestamp changes (full compare, no allocation when unchanged).
let timelineTimes = []
function syncTimeline(bars) {
    if (bars.length === timelineTimes.length) {
        let index = 0
        while (index < bars.length && bars[index].time === timelineTimes[index]) index++
        if (index === bars.length) return false
    }
    timelineTimes = bars.map(b => b.time)
    backboneSeries.setData(timelineTimes.map(time => ({ time, value: 0 })))
    return true
}

// Maps a logical range expressed against `previous` onto `next` by keeping
// the timestamp under range.from (plus its fractional/overscroll offset) and
// the existing span. Binary lookup only; no full scans.
function reanchorRange(previous, next, range) {
    if (!range || previous === next || !previous.length || !next.length) return range
    const anchor = Math.max(0, Math.min(previous.length - 1, Math.floor(range.from)))
    const index = lowerBoundByTime(next, previous[anchor].time)
    if (index === anchor) return range
    const from = index + (range.from - anchor)
    return { from, to: from + (range.to - range.from) }
}

// Every window change resubmits every series, so the current window is kept
// while it still covers the viewport:
//  - size: nominal for narrow views. A view over half of nominal gets 2.5 more
//    buffers, room to pan about half a screen each way; very wide views get one
//    buffer per side.
//  - floor: one buffer under the roomy size, or nominal for narrow views, or the
//    whole cache when that is shorter, so a short first page is replaced once
//    older history lands.
//  - guard: half a buffer beyond each visible edge. Real cache edges need none
//    (overscroll there is whitespace, not missing bars).
//  - ceiling: one buffer over size, rising with the span to three buffers for
//    very wide views. A whole cache already submitted for a wide view may stay up
//    to two buffers over nominal: trimming its ends costs more than keeping it.
// A roomy window stays roomy until the view falls below a third of nominal, so
// zoom jitter cannot alternate between the two sizes. A roomy replacement is the
// whole cache when it would leave out no more than two buffers in total.
function selectRenderWindow(range) {
    const count = page.bars.length
    const nominal = CONFIG.RENDER_WINDOW_SIZE
    const buffer = CONFIG.RENDER_WINDOW_BUFFER
    const width = Math.ceil(range ? Math.max(1, range.to - range.from + 1) : historyPageSize())
    const start = renderedWindow.bars.length ? barIndexByTime(page.bars, renderedWindow.bars[0].time) : -1
    const end = start < 0 ? start : Math.min(count, start + renderedWindow.bars.length)
    const kept = end - start
    const roomyFloor = Math.min(count, nominal + 1.5 * buffer)
    const roomy = !!range && width > nominal / (start >= 0 && kept >= roomyFloor ? 3 : 2)
    const size = Math.min(count, Math.max(roomy ? nominal + 2.5 * buffer : nominal, width + 2 * buffer))
    if (range && start >= 0) {
        const guard = buffer / 2
        const covered = (start === 0 || range.from >= start + guard) && (end === count || range.to <= end - 1 - guard)
        const floor = roomy ? roomyFloor : Math.min(count, nominal)
        const wholeLimit = renderedWindow.expanded && start === 0 && renderedWindow.bars.length === count ? nominal + 2 * buffer : 0
        const ceiling = Math.max(size + buffer, width + 5 * buffer, wholeLimit)
        if (covered && kept >= floor && kept <= ceiling) return { start, end }
    }
    if (roomy && count <= size + 2 * buffer) return { start: 0, end: count }
    const center = range ? (range.from + range.to) / 2 : count - size / 2
    const next = Math.max(0, Math.min(count - size, Math.floor(center - size / 2)))
    return { start: next, end: next + size }
}

function refreshRenderWindow(range) {
    const next = selectRenderWindow(range)
    if (!chartNeedsRender && next.start === renderedWindow.start && next.end - next.start === renderedWindow.bars.length) return
    queueChartRender(range)
}

function queueChartRender(keepRange = null) {
    chartNeedsRender = true
    if (keepRange) pendingChartRange = keepRange
    if (visualWorkSuspended() || chartRenderFrame !== null) return
    chartRenderFrame = requestAnimationFrame(() => {
        chartRenderFrame = null
        if (visualWorkSuspended()) return
        const range = currentChartRange()
        setBars(page.bars, range)
    })
}

function cancelVisualWork() {
    clearScheduledSegmentedRefresh()
    for (const frame of [chartRenderFrame, paneLabelsFrame, rangeReleaseFrame]) {
        if (frame !== null) cancelAnimationFrame(frame)
    }
    chartRenderFrame = paneLabelsFrame = rangeReleaseFrame = null
    programmaticRangeChange = false
}

function resetViewport() {
    chart.clearCrosshairPosition()
    chart.timeScale().fitContent()
    priceSeries.priceScale().applyOptions({
        autoScale: true,
        mode: LightweightCharts.PriceScaleMode.Normal,
    })
    forEachRenderer(renderer => renderer.priceScales().forEach(scale => scale.applyOptions({
        autoScale: true,
        mode: LightweightCharts.PriceScaleMode.Normal,
    })))
}

let programmaticRangeChange = false
// Last observed visible logical range (programmatic or native) plus the
// timeScale width/barSpacing at that moment, when LWC exposes them. The
// left-edge trigger pages older history only on real leftward motion: a pan
// (both edges move left) or a zoom out (span grows at an unchanged width).
// A passive reflow (resize, price-scale width settle, hidden->visible layout)
// changes the width at a constant barSpacing and never pages. An unfilled
// viewport (from < 0) pages once per oldest bar, so identical replays of a
// short page never repeat the request while each landed page re-checks.
let observedRange = null
let unfilledPagedFor = null
function viewportMetrics() {
    const ts = chart.timeScale()
    const width = typeof ts.width === 'function' ? ts.width() : null
    const barSpacing = typeof ts.options === 'function' ? ts.options()?.barSpacing : null
    return {
        width: Number.isFinite(width) ? width : null,
        barSpacing: Number.isFinite(barSpacing) ? barSpacing : null,
    }
}
function observeRange(r) {
    return r ? { from: r.from, to: r.to, ...viewportMetrics() } : null
}
function wantsOlderPage(r, previous) {
    if (r.from > CONFIG.EDGE_TRIGGER) return false
    if (r.width === 0) return false                          // hidden: no layout yet
    const eps = 1e-6
    const reflow = previous !== null && r.width !== null && previous.width !== null &&
        Math.abs(r.width - previous.width) > 0.5 &&
        !(r.barSpacing !== null && previous.barSpacing !== null && r.barSpacing < previous.barSpacing - eps)
    const movedLeft = previous !== null && !reflow && r.from < previous.from - eps &&
        (r.to < previous.to - eps || r.to - r.from > previous.to - previous.from + eps)
    if (movedLeft) return true
    // Fallback only for a genuinely unfilled viewport (short page): a full
    // page reflowing a hair past its first bar is not a request for history.
    const unfilled = r.from < 0 && page.bars.length < r.to - r.from
    return unfilled && unfilledPagedFor !== page.oldestTime
}
let lastBeforeFetchAt = 0
let lastAfterFetchAt = 0
let ws = null
let pingTimer = null
let wsGeneration = 0
let historyGeneration = 0
let historyController = new AbortController()
let updatesSuspended = false
let modeConnectionsReady = false
const page = {
    bars: [],
    oldestTime: null,
    newestTime: null,
    confirmedTime: null,
    loadingOlder: false,
    loadingNewer: false,
    reachedStart: false,
    reachedEnd: false
}

function useAggregateMode() {
    return aggToggle.checked
}

let hoveredFlowTime = null

function hoveredBar() {
    return hoveredFlowTime === null ? page.bars.at(-1) : page.bars[barIndexByTime(page.bars, hoveredFlowTime)]
}

function setText(element, key, value) {
    if (element[key] !== value) element[key] = value
}

function updateQualityReadout(bar = hoveredBar()) {
    const badge = qualityDisplay(bar, useAggregateMode(), Date.now(), hoveredFlowTime === null || bar === page.bars.at(-1), { exchange: exchangeSel.value, market: marketSel.value }, displayTimes)
    setText(qualityStateEl, "textContent", badge.label)
    setText(qualityStateEl, "title", badge.tooltip)
    setText(qualityStateEl.dataset, "state", ['Quality ·', 'Quality unknown', 'Source ·', 'Source unknown'].includes(badge.label) ? 'quiet' : 'attention')
}
// One page-level label timer, never chart redraw or a per-request timer.
let qualityTimer = null
function startQualityTimer() {
    if (!page.bars.at(-1)?.quality && qualityTimer) { clearInterval(qualityTimer); qualityTimer = null }
    if (!qualityTimer && page.bars.at(-1)?.quality) qualityTimer = setInterval(() => { if (!pageAway && !document.hidden) updateQualityReadout() }, 15000)
}

// Selected-source ingestion status: ONE page-level /health poll, at most one
// request in flight, keyed by an exact exchange/market/symbol generation.
// Independent of bars, per-bar quality, hover and the page WebSocket; never
// touches the chart. Failure/unknown evidence never reads as live.
const SOURCE_POLL_MS = 5000
const SOURCE_TIMEOUT_MS = 8000
let sourceTimer = null
let sourceController = null
let sourceGeneration = 0
let sourceEvidence = null // last rendered sourceStatusDisplay arguments
function renderSourceStatus(display) {
    setText(sourceStateEl, "textContent", display.label)
    setText(sourceStateEl, "title", display.tooltip)
    setText(sourceStateEl.dataset, "state", display.state)
}
async function pollSourceStatus() {
    if (sourceController) return
    const generation = sourceGeneration
    const scope = { exchange: exchangeSel.value, market: marketSel.value, symbol: symbolSel.value }
    const controller = sourceController = new AbortController()
    const timeout = setTimeout(() => controller.abort(), SOURCE_TIMEOUT_MS)
    let evidence, display
    try {
        const response = await fetch("/health", { cache: "no-store", signal: controller.signal })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        evidence = [await response.json(), scope, Date.now(), null]
        display = sourceStatusDisplay(...evidence, displayTimes)
    } catch (error) {
        evidence = [null, scope, Date.now(), error?.name === "AbortError" ? "timeout" : error?.message ?? error]
        display = sourceStatusDisplay(...evidence, displayTimes)
    } finally {
        clearTimeout(timeout)
        if (sourceController === controller) sourceController = null
    }
    if (generation !== sourceGeneration) return
    sourceEvidence = evidence
    renderSourceStatus(display)
}
function stopSourceStatus() {
    sourceGeneration++
    clearInterval(sourceTimer)
    sourceTimer = null
    sourceController?.abort()
    sourceController = null
}
function restartSourceStatus() {
    stopSourceStatus()
    sourceEvidence = null
    renderSourceStatus({ label: "Source checking…", state: "attention", tooltip: "Selected source ingestion state (from /health); not yet observed." })
    if (pageAway) return
    pollSourceStatus()
    sourceTimer = setInterval(() => { if (!pageAway && !document.hidden) pollSourceStatus() }, SOURCE_POLL_MS)
}

// The Price pane reads out only channels declared for it: its lines are drawn.
function isPriceReadout(output) { return output.kind === "readout" || output.readoutOnly }

// Per-pane readout of the hovered (or latest) bar for the pane's active
// outputs, from descriptor readout channels. Faulted outputs say so instead
// of showing stale or zero values.
function paneSummaryParts(pane, bar) {
    const parts = []
    const outputs = pane.id === "price" ? pane.outputs.filter(isPriceReadout) : pane.outputs
    for (const output of outputs) {
        const plugin = registry.plugins.find(p => p.id === output.pluginId)
        if (!plugin || !pluginEnabled(plugin) || output.kind === "segmented_lines") continue
        const fault = pluginFault(plugin)
        if (fault) { parts.push(`${output.label} unavailable (${fault.state})`); continue }
        parts.push(readoutText(output, bar ? storeValue(bar, output.key, useAggregateMode()) : undefined))
    }
    const quote = SOURCE_INSTRUMENTS[sourceKey(exchangeSel.value, marketSel.value, symbolSel.value)]?.quote_asset
    if (!parts.join(" · ") || !quote || !outputs.some(output => ["cvd", "flow"].includes(output.pluginId))) return parts
    parts.push(useAggregateMode() ? "nominal USD/USDT/USDC quote · no FX conversion" : `${quote} quote turnover`)
    return parts
}
function paneSummaryText(pane, bar) { return paneSummaryParts(pane, bar).join(" · ") }

function updateFlowReadout() {
    startQualityTimer()
    const bar = hoveredBar()
    for (const el of paneSummaryEls) {
        const pane = registry.panes.find(p => p.id === el.dataset.paneSummary)
        if (!pane) continue
        setText(el, "textContent", paneSummaryText(pane, bar))
        if (pane.id === "price") updatePriceReadout(paneSummaryParts(pane, bar))
    }
    updateQualityReadout(bar)
}

const closeForBar = bar => barClose(bar, useAggregateMode())
const pricePointForBar = (bar, previousBar = null) => candlePoint(bar, previousBar, useAggregateMode())
function pricePointsForBars(bars, previousBar = null) {
    return bars.map((bar, index) => pricePointForBar(bar, index > 0 ? bars[index - 1] : previousBar))
}

function clearScheduledSegmentedRefresh() {
    if (segmentedRefreshTimer) {
        clearTimeout(segmentedRefreshTimer)
        segmentedRefreshTimer = null
    }
    if (segmentedRefreshFrame !== null) {
        cancelAnimationFrame(segmentedRefreshFrame)
        segmentedRefreshFrame = null
    }
}

function refreshSegmentedNow() {
    clearScheduledSegmentedRefresh()
    if (visualWorkSuspended()) {
        visualOptionsPending = true
        chartNeedsRender = true
        return
    }
    const aggregate = useAggregateMode()
    forEachRenderer(renderer => {
        if (!renderer.output.throttled) return
        if (outputActive(renderer.output)) renderer.render(renderedWindow.bars, aggregate)
        else renderer.clear()
    })
    lastSegmentedRefreshAt = performance.now()
}

function anyThrottledActive() {
    for (const renderer of renderers.values()) if (renderer.output.throttled && outputActive(renderer.output)) return true
    return false
}

function scheduleSegmentedRefresh() {
    if (!page.bars.length || !anyThrottledActive()) return
    if (visualWorkSuspended()) {
        chartNeedsRender = true
        return
    }
    if (segmentedRefreshTimer || segmentedRefreshFrame !== null) return

    const elapsed = performance.now() - lastSegmentedRefreshAt
    const delay = Math.max(0, CONFIG.SEGMENTED_REALTIME_REFRESH_MS - elapsed)
    const queueFrame = () => {
        segmentedRefreshTimer = null
        if (visualWorkSuspended()) {
            chartNeedsRender = true
            return
        }
        segmentedRefreshFrame = requestAnimationFrame(() => {
            segmentedRefreshFrame = null
            refreshSegmentedNow()
        })
    }

    if (delay === 0) {
        queueFrame()
    } else {
        segmentedRefreshTimer = setTimeout(queueFrame, delay)
    }
}

function refreshModeData(keepRange = null) {
    cancelChartPick()
    // Indicator health is per mode (source/aggregate): relabel on mode change.
    renderPluginControls()
    noteDataChanged("meta")   // data basis bumps only if scope/mode/cache actually changed
    if (!page.bars.length) return
    const currentRange = keepRange ?? currentChartRange()
    setBars(page.bars, currentRange)
    savePrefs()
}

function updateDocumentTitle() {
    const last = page.bars[page.bars.length - 1]
    const lastClose = last ? closeForBar(last) : NaN
    if (!last || !Number.isFinite(lastClose)) {
        document.title = DEFAULT_TITLE
        return
    }

    const prev = page.bars.length > 1 ? page.bars[page.bars.length - 2] : null
    const prevClose = prev ? closeForBar(prev) : NaN
    const arrow = !Number.isFinite(prevClose)
        ? "•"
        : lastClose > prevClose
            ? "▲"
            : lastClose < prevClose
                ? "▼"
                : "•"
    document.title = `${symbolSel.value} ${arrow} ${lastClose.toFixed(2)} · ${tfSel.value} · live`
}

// Applied price grouping per enabled order-book plugin, read from its saved
// params through the descriptor (never from the open, unsaved params form).
// Tick options are those the descriptor ties to the exchange tick size; a
// selected one overrides a numeric group width.
function appliedBookGrouping() {
    const grouping = new Map()
    for (const record of localRecords.values()) {
        if (!record.enabled || !isBookRecord(record)) continue
        const specs = record.descriptor.params ?? [], requires = record.descriptor.context?.book_requires ?? {}
        const value = spec => record.params?.[spec.key] ?? spec.default
        const tick = specs.find(spec => spec.type === "choice" && requires[spec.key]?.[value(spec)]?.includes("tick_size"))
        if (tick) {
            const option = String(value(tick)), n = /^(\d+)(?:[_ ]ticks?)?$/.exec(option)?.[1]
            grouping.set(record.id, n ? `${n} exchange tick${n === "1" ? "" : "s"}` : option.replaceAll("_", " "))
            continue
        }
        const width = specs.find(spec => (spec.type === "float" || spec.type === "int") && /group/i.test(`${spec.key} ${spec.label ?? ""}`))
        const n = width ? Number(value(width)) : NaN
        if (Number.isFinite(n)) grouping.set(record.id, n > 0 ? `${n} (manual width)` : "Exact prices")
    }
    return grouping
}

// Bar time (Unix s) behind the pane readouts when it is not the latest bar.
function historicalReadoutTime() {
    const bar = hoveredBar()
    return bar && (bar !== page.bars.at(-1) || !page.reachedEnd) ? bar.time : null
}

function captureScreenshot(now = new Date()) {
    const exchange = exchangeSel.value, readoutTime = historicalReadoutTime()
    return composeScreenshot({
        canvas: chart.takeScreenshot(), priceAxisWidth: chart.priceScale("right").width(),
        readoutLabel: readoutTime === null ? null : displayTimes.barTime(readoutTime), timeZone: displayZone, chartEl, bookEl: bookPanelEl, labelsEl: paneLabels,
        symbol: symbolSel.value, exchange: exchange.charAt(0).toUpperCase() + exchange.slice(1),
        market: marketLabel(exchange, marketSel.value), timeframe: tfSel.value,
        aggregate: useAggregateMode(), now, grouping: appliedBookGrouping(),
    })
}

function downloadChartScreenshot() {
    const now = new Date()
    const canvas = captureScreenshot(now)
    // Over-limit canvases encode to "data:," without throwing.
    const url = canvas.toDataURL("image/png")
    if (!url.startsWith("data:image/png;base64,")) throw new Error("PNG encoding failed")
    const link = document.createElement("a")
    const stamp = now.toISOString().replace(/[:.]/g, "-")
    link.href = url
    link.download = `cvd-${exchangeSel.value}-${marketSel.value}-${symbolSel.value}-${tfSel.value}-${stamp}.png`
    link.click()
}

// Must be called directly from the click: Safari only accepts a clipboard
// write started in the user gesture, so the PNG is passed as a promise.
// Rejects with a user-facing message.
async function copyChartScreenshot() {
    const clipboard = globalThis.navigator?.clipboard
    if (typeof clipboard?.write !== "function" || typeof globalThis.ClipboardItem !== "function")
        throw new Error(globalThis.isSecureContext === false
            ? "Copying images needs HTTPS or localhost. Download the PNG instead."
            : "This browser cannot copy images. Download the PNG instead.")
    let encodeFailed = false
    try {
        const canvas = captureScreenshot()
        const png = new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG encoding failed")), "image/png"))
        png.catch(() => { encodeFailed = true })
        await clipboard.write([new ClipboardItem({ "image/png": png })])
    } catch (error) {
        console.warn("screenshot copy failed", error)
        throw new Error(!encodeFailed && error?.name === "NotAllowedError"
            ? "The browser denied clipboard access. Download the PNG instead."
            : "The screenshot could not be copied. Download the PNG instead.")
    }
}

// Screenshot options: a disclosure of two plain buttons (native Tab order),
// plus its own notice. Never writes the page/source status badges.
function setupScreenshotControls() {
    const items = [screenshotCopy, screenshotDownload]
    let open = false, attempt = 0, noticeTimer = null

    function notify(kind, text = "", canDownload = false) {
        clearTimeout(noticeTimer)
        if (kind) screenshotNoticeEl.dataset.kind = kind
        else delete screenshotNoticeEl.dataset.kind
        screenshotSuccessEl.textContent = kind === "success" ? text : ""
        screenshotErrorEl.textContent = kind === "error" ? text : ""
        screenshotFallback.hidden = !canDownload
        screenshotDismiss.hidden = kind !== "error"
        // Errors stay until dismissed or the next screenshot action.
        if (kind === "success") noticeTimer = setTimeout(() => notify(null), 4000)
    }
    function position() {
        const vv = window.visualViewport
        const view = vv ? { x: vv.offsetLeft, y: vv.offsetTop, width: vv.width, height: vv.height }
            : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
        if (!view.width || !view.height) return
        const p = placeIndicatorMenu(screenshotBtn.getBoundingClientRect(), view, window.innerHeight, 190, 110)
        Object.assign(screenshotMenuEl.style, {
            width: `${p.width}px`, maxHeight: `${p.maxHeight}px`, left: `${p.left}px`,
            top: p.up ? "auto" : `${p.top}px`, bottom: p.up ? `${p.bottomPx}px` : "auto",
        })
    }
    function setOpen(next, focusToggle = false) {
        if (open !== next) {
            open = next
            screenshotMenuEl.hidden = !open
            screenshotToggle.setAttribute("aria-expanded", String(open))
            screenshotToggle.classList.toggle("active", open)
            if (open) position()
        }
        if (focusToggle) screenshotToggle.focus()
    }
    function download() {
        attempt++ // a still-pending copy no longer reports
        notify(null)
        try { downloadChartScreenshot() } catch (error) {
            console.warn("screenshot download failed", error)
            notify("error", "The screenshot could not be created. Please try again.")
        }
    }
    function copy() {
        const id = ++attempt
        notify(null)
        copyChartScreenshot().then(
            () => { if (id === attempt) notify("success", "Screenshot copied to clipboard") },
            error => { if (id === attempt) notify("error", error.message, true) })
    }

    screenshotBtn.onclick = () => { setOpen(false); download() }
    screenshotToggle.onclick = () => setOpen(!open)
    screenshotCopy.onclick = () => { copy(); setOpen(false, true) }
    screenshotDownload.onclick = () => { download(); setOpen(false, true) }
    screenshotFallback.onclick = () => { download(); screenshotToggle.focus() }
    screenshotDismiss.onclick = () => { notify(null); screenshotToggle.focus() }

    const inside = node => screenshotMenuEl.contains(node) || screenshotToggle.contains(node)
    function handleArrows(event) {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
        event.preventDefault()
        setOpen(true)
        const i = items.indexOf(event.target), down = event.key === "ArrowDown"
        items[i < 0 ? (down ? 0 : items.length - 1) : (i + (down ? 1 : -1) + items.length) % items.length].focus()
    }
    const closeOnLeave = event => { if (open && event.relatedTarget && !inside(event.relatedTarget)) setOpen(false) }
    for (const el of [screenshotToggle, screenshotMenuEl]) {
        el.addEventListener("keydown", handleArrows)
        el.addEventListener("focusout", closeOnLeave)
    }
    document.addEventListener("keydown", event => { if (open && event.key === "Escape") { event.preventDefault(); setOpen(false, true) } })
    document.addEventListener("pointerdown", event => { if (open && !inside(event.target)) setOpen(false) }, true)
    const reposition = () => { if (open) position() }
    window.addEventListener("resize", reposition)
    window.visualViewport?.addEventListener("resize", reposition)
    window.visualViewport?.addEventListener("scroll", reposition)
    document.addEventListener("scroll", reposition, true) // includes toolbar scroll
}

function setBars(bars, keepRange = null, dataKind = null) {
    keepRange = keepRange ?? pendingChartRange ?? (initialViewportPending ? null : currentChartRange())
    // Re-render of the SAME canonical array (mode relabel/layout) is metadata-only.
    const sameArray = bars === page.bars
    page.bars = bars
    page.oldestTime = page.bars[0]?.time ?? null
    pruneBaseRevs(page.oldestTime)
    page.newestTime = page.bars[page.bars.length - 1]?.time ?? null
    noteDataChanged(dataKind ?? (sameArray ? "meta" : "history"))
    updateDocumentTitle()
    updateFlowReadout()
    if (visualWorkSuspended()) {
        queueChartRender(keepRange)
        return
    }
    if (layoutPending) registryFromRecords()
    // Dataset reset (reload/source/timeframe; deferred to first visible paint
    // when hidden): clear the old dataset's native crosshair BEFORE its data is
    // removed. UI semantics, not a crash guard: on 5.3 without this clear the
    // crosshair stays painted over the empty chart while the new page loads
    // (measured: hover_reload_latest *_empty_no_native_crosshair).
    // Inactive plugin outputs (unselected group mode, disabled, faulted) are
    // always emptied by syncPluginSeries: hidden native series still feed
    // LWC's unified time axis, so old-grid rows must not survive a reset.
    const datasetReset = !page.bars.length || initialViewportPending
    if (datasetReset) chart.clearCrosshairPosition()
    if (chartRenderFrame !== null) cancelAnimationFrame(chartRenderFrame)
    chartRenderFrame = null
    pendingChartRange = null
    chartNeedsRender = false
    programmaticRangeChange = true

    const next = selectRenderWindow(keepRange)
    const visibleBars = page.bars.slice(next.start, next.end)
    const previousBar = page.bars[next.start - 1] ?? null
    const mode = `${useAggregateMode()}:${tfSel.value}:${pluginLayoutGeneration}`
    const needsData = initialViewportPending || mode !== renderedMode || previousBar !== renderedPreviousBar ||
        visibleBars.length !== renderedWindow.bars.length || visibleBars.some((bar, index) => bar !== renderedWindow.bars[index])
    // Marks a whole cache submitted above the narrow-view ceiling, as opposed to
    // a default window that live bars grew; see selectRenderWindow.
    const expanded = visibleBars.length === page.bars.length && visibleBars.length > CONFIG.RENDER_WINDOW_SIZE + CONFIG.RENDER_WINDOW_BUFFER
    renderedWindow = { start: next.start, bars: visibleBars, expanded }
    renderedMode = mode
    labelTf = tfSel.value
    renderedPreviousBar = previousBar
    if (needsData) pendingCandleTimes.clear()
    else if (pendingCandleTimes.size) flushPendingCandles()
    if (needsData) {
        priceSeries.setData(pricePointsForBars(visibleBars, previousBar))
        clearScheduledSegmentedRefresh()
        syncPluginSeries(visibleBars, true, datasetReset)
        indicatorMenu?.refreshNotes()
    }
    const timelineChanged = syncTimeline(page.bars)
    if (visualOptionsPending) {
        // Toggles changed while hidden: apply once now that painting resumed.
        visualOptionsPending = false
        if (!needsData) syncPluginSeries(renderedWindow.bars, false)
    }

    // A pure data-window recenter leaves the timeline untouched; re-applying
    // the range there would fight the native drag gesture.
    // Apply the requested range only when it differs from the native one: an
    // explicit setBars(bars, range) still moves the viewport, while a native
    // drag recenter (requested == current) never fights the gesture.
    if (keepRange && (timelineChanged || !sameRange(keepRange, chart.timeScale().getVisibleLogicalRange()))) chart.timeScale().setVisibleLogicalRange(keepRange)
    if (initialViewportPending) {
        initialViewportPending = false
        resetViewport()
    }
    if (keepRange || datasetReset) observedRange = observeRange(chart.timeScale().getVisibleLogicalRange())
    releaseProgrammaticRangeChange()
    syncPaneLayout()
}

async function fetchHistory(limit, before = null, after = null) {
    const generation = historyGeneration
    const signal = historyController.signal
    const requestedExchange = exchangeSel.value
    const requestedSymbol = symbolSel.value
    const requestedMarket = marketSel.value
    if (!available(requestedExchange, requestedMarket, requestedSymbol)) throw new Error("Unsupported source selection")
    const u = new URL("/history", location.origin)
    u.searchParams.set("exchange", requestedExchange)
    u.searchParams.set("symbol", requestedSymbol)
    u.searchParams.set("market", requestedMarket)
    u.searchParams.set("tf", tfSel.value)
    u.searchParams.set("limit", limit)
    u.searchParams.set("series", sourceSeries(requestedMarket))
    if (before != null) u.searchParams.set("before", before)
    if (after != null) u.searchParams.set("after", after)
    // Per-request controller: aborted by a source reset (historyController)
    // or by the timeout, which bounds headers AND body. A timeout is a real
    // error (reported, never swallowed as a stale AbortError).
    const request = new AbortController()
    const forward = () => request.abort()
    if (signal.aborted) request.abort()
    else signal.addEventListener("abort", forward, { once: true })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; request.abort() }, CONFIG.HISTORY_TIMEOUT_MS)
    let data
    try {
        const r = await untilAborted(fetch(u, { signal: request.signal }), request.signal)
        if (!r.ok) throw new Error(`History HTTP ${r.status}`)
        data = await untilAborted(r.json(), request.signal)
    } catch (error) {
        if (timedOut && !signal.aborted) throw new Error(`History request timed out after ${CONFIG.HISTORY_TIMEOUT_MS} ms`)
        throw error
    } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", forward)
    }
    if (signal.aborted || generation !== historyGeneration) throw new DOMException("Stale history", "AbortError")
    assertSourceSeries(data, requestedMarket, requestedExchange, requestedSymbol)
    // Throws on corrupt evidence before any epoch, validity or row admission.
    // This freshly parsed JSON is ours alone, so its bars are reused, not copied.
    data = decodeHistoryQuality(data, { owned: true })
    absorbHistoryValidity(data)
    if (data.foreign_epoch) {
        // Rejected whole BEFORE any merge: rows, exhaustion flags and cursors
        // of another producer incarnation are not authority for this cache.
        const error = new DOMException("Foreign producer epoch", "AbortError")
        error.foreignEpoch = true
        throw error
    }
    return data
}

// Settles with `promise`, or rejects with AbortError once `signal` aborts
// (covers fetch implementations or bodies that ignore the signal).
function untilAborted(promise, signal) {
    if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"))
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"))
        signal.addEventListener("abort", onAbort, { once: true })
        promise.then(
            value => { signal.removeEventListener("abort", onAbort); resolve(value) },
            error => { signal.removeEventListener("abort", onAbort); reject(error) })
    })
}

// ---- Canonical validity (producer -> browser boundary) ----
// Authority is the producer's data revision, never request order or wall
// time. `rev` is comparable only inside one producer epoch (process).
// invalidPoison: time -> { rev, epoch } of the newest known invalidation
//   (`/history.validity` mark, WS `invalidate`, or rev 0 for a DB-only
//   invalid row). Poisoned buckets are removed from the shared cache (never
//   zero-filled) and passed to the Rust coordinator, which refuses History/
//   live windows spanning them.
// validAuth: time -> { rev, epoch } of the newest proven valid REPAIR, so an
//   older invalid observation (slow HTTP page, buffered frame) cannot
//   re-poison after the poison entry itself was deleted. Bounded.
//   Recorded for EVERY proven (rev > 0) valid observation of the current
//   epoch, not only repairs, so a delayed invalid rev10 cannot follow a
//   valid rev12 even when no poison existed.
// A valid observation clears poison only if it is a strictly newer revision
// of the same epoch, or a revision-bound (rev > 0) observation of a newer
// epoch. An unmarked DB row (rev 0) never clears poison: the DB/outbox can lag
// live invalidation. After a producer restart a poison from the old epoch is
// kept (fail closed) until a new-epoch revision repairs it or the page reloads.
// Epoch authority: the epoch is an opaque process identity (NOT sortable).
// The established incarnation changes only when a NEW WebSocket connection
// (a newer wsGeneration) delivers a different epoch, or on the first
// observation after resetValidity. Any other observation carrying a different
// epoch (delayed HTTP page, buffered frame) is FOREIGN: its rows are filtered
// fail-closed but it never mutates poison/validAuth or the incarnation.
let invalidPoison = new Map()
let validAuth = new Map()
let producerEpoch = null
let epochGeneration = null
const VALID_AUTH_CAP = 8192
function resetValidity() { invalidPoison = new Map(); validAuth = new Map(); producerEpoch = null; epochGeneration = null }
// Called by the CURRENT socket's onmessage only (generation already checked).
function adoptConnectionEpoch(payload, generation) {
    if (!Number.isSafeInteger(payload?.epoch)) return
    if (payload.epoch === producerEpoch) { epochGeneration = generation; return }
    if (producerEpoch == null || epochGeneration !== generation) { producerEpoch = payload.epoch; epochGeneration = generation }
}
// Authority epoch of an observation, or undefined when it is foreign or missing.
function frameEpoch(payload) {
    if (!Number.isSafeInteger(payload?.epoch)) return undefined
    if (producerEpoch == null) producerEpoch = payload.epoch
    return payload.epoch === producerEpoch ? producerEpoch : undefined
}
function noteValidAuth(t, rev, epoch) {
    if (!(rev > 0)) return
    const va = validAuth.get(t)
    if (va && va.epoch === epoch && va.rev >= rev) return
    validAuth.delete(t)
    validAuth.set(t, { rev, epoch })
    if (validAuth.size > VALID_AUTH_CAP) validAuth.delete(validAuth.keys().next().value)
}
// true when the invalid observation (rev, epoch) is authoritative now.
function acceptInvalid(t, rev, epoch) {
    if (epoch === undefined) return false                   // foreign: never poisons
    const va = validAuth.get(t)
    if (va && va.epoch === epoch && va.rev >= rev) return false
    if (va && va.epoch === epoch && rev === 0) return false  // same-epoch DB-only fact older than a live repair
    const p = invalidPoison.get(t)
    if (p && p.epoch === epoch && p.rev >= rev) return false
    invalidPoison.set(t, { rev, epoch })
    validAuth.delete(t)
    return true
}
// true when the valid observation (rev, epoch) repairs/keeps bucket t.
// Admission verdict, decided BEFORE any cache/value/series mutation: a
// rejected observation never overwrites, deletes, clears or un-poisons.
function acceptValid(t, rev, epoch) {
    if (epoch === undefined) return false                   // foreign: never mutates current rows
    const va = validAuth.get(t)
    if (va && va.epoch === epoch && rev < va.rev) return false   // older than the newest proven row
    const p = invalidPoison.get(t)
    if (p) {
        if (p.epoch === epoch ? rev <= p.rev : !(rev > 0)) return false
        invalidPoison.delete(t)
    }
    noteValidAuth(t, rev, epoch)
    return true
}
function removeCacheTimes(times) {
    const drop = new Set(times)
    invalidateLocalAt(times)
    const previous = page.bars
    const kept = previous.filter(b => !drop.has(b.time))
    if (kept.length !== previous.length) setBars(kept, reanchorRange(previous, kept, currentChartRange()), "history")
    else noteDataChanged("history")
}
// Applied to every /history response before any merge.
function absorbHistoryValidity(data) {
    const epoch = frameEpoch(data)
    let changed = false
    const drop = []
    const marks = new Map()
    for (const m of data.validity ?? []) if (Number.isInteger(m?.time) && Number.isSafeInteger(m?.rev)) marks.set(m.time, m)
    for (const [t, m] of marks) {
        if (m.valid) { const was = invalidPoison.has(t); if (acceptValid(t, m.rev, epoch) && was) changed = true }
        else if (acceptInvalid(t, m.rev, epoch)) { drop.push(t); changed = true }
    }
    for (const t of data.invalid_times ?? []) {
        if (!Number.isInteger(t)) continue
        if (marks.has(t)) continue
        if (acceptInvalid(t, 0, epoch)) { drop.push(t); changed = true }
    }
    // A row is kept only if its bucket is not poisoned (an unmarked row cannot
    // repair a known invalidation; a marked valid repair was accepted above).
    // A foreign-epoch page additionally never contributes rows it reports
    // invalid nor rows for currently poisoned buckets.
    // Row admission: a foreign-epoch page contributes NO rows (it can neither
    // overwrite nor fill current data) and its exhaustion flags are not
    // authority (no false exhaustion; the truthful coverage cursor is kept).
    // A current-epoch row is admitted only if its bucket is not poisoned and
    // it is not older than the newest proven row authority of this epoch (an
    // unmarked DB row is rev 0 and cannot overwrite a proven cached live row).
    if (epoch === undefined) {
        data.bars = []
        data.has_more_before = true
        data.has_more_after = true
        data.foreign_epoch = true
    } else {
        data.bars = (data.bars || []).filter(b => {
            if (invalidPoison.has(b.time)) return false
            const va = validAuth.get(b.time)
            if (!va || va.epoch !== epoch) return true
            const m = marks.get(b.time)
            return (m?.valid ? m.rev : 0) >= va.rev || barIndexByTime(page.bars, b.time) < 0
        })
    }
    if (drop.some(t => barIndexByTime(page.bars, t) >= 0)) removeCacheTimes(drop)
    else if (changed) noteDataChanged("history")
}
function applyRealtimeInvalidation(payload) {
    const t = payload.invalid_time
    if (!Number.isInteger(t) || t <= 0) throw new Error("invalid invalidate frame")
    const epoch = frameEpoch(payload)
    // Foreign-epoch invalidation is rejected: it records nothing and never
    // deletes a current row (a rejected observation cannot mutate).
    if (epoch === undefined) return
    if (!acceptInvalid(t, payload.rev, epoch)) return
    removeCacheTimes([t])
}
// Withdraw a plugin's values on a window the coordinator refused.
// The withdrawal itself was applied in Rust (synchronously against the current demand).
function onLocalInvalid(id, mode, want, range, view) {
    applyLocalView(view)
    refreshPluginOutputs(new Set([id]), true)
}

function reportHistoryError(error) {
    if (error.name === "AbortError") return
    statusEl.textContent = "history error"
    console.warn("history request failed", error)
}

function recordConfirmedHistory(bars) {
    if (!bars.length) return
    page.confirmedTime = Math.max(page.confirmedTime ?? -Infinity, bars[bars.length - 1].time)
}

function equalBarData(left, right) {
    if (left === right) return true
    if (left == null || right == null || typeof left !== "object" || typeof right !== "object") return false
    if (Array.isArray(left) !== Array.isArray(right)) return false
    const keys = Object.keys(left)
    return keys.length === Object.keys(right).length &&
        keys.every(key => Object.hasOwn(right, key) && equalBarData(left[key], right[key]))
}

function barIndexByTime(bars, time) {
    const index = lowerBoundByTime(bars, time)
    return bars[index]?.time === time ? index : -1
}

function lowerBoundByTime(bars, time) {
    let low = 0
    let high = bars.length
    while (low < high) {
        const middle = (low + high) >> 1
        if (bars[middle].time < time) low = middle + 1
        else high = middle
    }
    return low
}

// Returns page.bars itself when nothing changed, otherwise a new array: the
// untouched prefix is copied by reference and only the suffix starting at the
// earliest changed time is re-keyed and sorted (prepend falls back to whole).
function mergeHistoryBars(bars) {
    let changes = null
    let earliest = Infinity
    for (const bar of bars) {
        const existing = changes?.has(bar.time) ? changes.get(bar.time) : page.bars[barIndexByTime(page.bars, bar.time)]
        const incoming = mergeHistoryQuality(existing, bar)
        if (equalBarData(existing, incoming)) continue
        if (!changes) changes = new Map()
        changes.set(bar.time, incoming)
        if (bar.time < earliest) earliest = bar.time
    }
    if (!changes) return page.bars
    const start = lowerBoundByTime(page.bars, earliest)
    const suffix = new Map()
    for (let index = start; index < page.bars.length; index++) suffix.set(page.bars[index].time, page.bars[index])
    for (const [time, bar] of changes) suffix.set(time, bar)
    return page.bars.slice(0, start).concat([...suffix.values()].sort((left, right) => left.time - right.time))
}

// keepRange is in the CURRENT (pre-merge) cache basis, captured when the
// merge is applied; it is reanchored by timestamp onto the merged cache.
// (setBars(bars, range) instead takes a range already in the new basis.)
function setMergedBars(bars, keepRange = null) {
    const previous = page.bars
    keepRange = reanchorRange(previous, bars, keepRange)
    if (bars === previous && !initialViewportPending) { boundCache(keepRange); return }
    const patched = !initialViewportPending && applyInteriorPrefix(previous, bars)
    applyMergedBars(bars, keepRange, previous)
    if (patched) updateFlowReadout()
    boundCache(keepRange)
}

// Interior (non-newest) bars of the merged array at the SAME index and time
// as the current cache (no inserted/removed bucket, same newest time) are
// patched in place by patchInteriorBars: no setBars, no chart setData. Any
// structural difference leaves everything untouched for the full path. The
// newest bar keeps its tail contract (applyMergedBars).
function applyInteriorPrefix(previous, bars) {
    if (!previous.length || bars.length < previous.length || bars[previous.length - 1]?.time !== previous.at(-1).time) return false
    const patches = []
    for (let index = 0; index < previous.length - 1; index++) {
        const old = previous[index], next = bars[index]
        if (old === next) continue
        if (!old || !next || old.time !== next.time) return false
        patches.push({ index, bar: next })
    }
    if (!patches.length) return false
    patchInteriorBars(patches)
    return true
}

// Canonical fields that are compute/chart inputs only in Agg mode (source
// mode reads the source columns; a mode toggle re-sends the full cache).
const AGGREGATE_ONLY_FIELDS = new Set(["apo", "aph", "apl", "apc", "ac", "ad", "abvb", "asvb", "agb", "ags"])
// Newest bars a live plugin session can still Replace in place: its window is
// context + 1 + SDK LIVE_REPLACE_SLACK (64); context 0 is the lower bound.
// Older corrections take the history-basis fallback (full History recompute).
// This is the SDK's `LIVE_REPLACE_DEPTH`, which the coordinator also uses; the
// test crates/browser-coordinator/tests/page_constants.rs reads this line and
// fails if the two differ. Keep it a plain integer on one line.
const LIVE_REPLACE_DEPTH = 65
const changedInputKeys = (old, next) => [...new Set([...Object.keys(old), ...Object.keys(next)])]
    .filter(key => key !== "quality" && !equalBarData(old[key], next[key]))
// Shared classification for same-time corrections (interior and newest): a
// change is a compute/chart input only if it touches a non-quality field read
// in the current mode. Anything else (quality set/changed/null/removed,
// aggregate-only fields with Agg off) is display-only canonical state.
const inputChanged = (old, next, aggregate = useAggregateMode()) =>
    changedInputKeys(old, next).some(key => aggregate || !AGGREGATE_ONLY_FIELDS.has(key))

// Sparse same-time correction of existing non-newest canonical bars
// (`patches`: [{index, bar}], bar.time === page.bars[index].time). The
// canonical and rendered arrays are patched in place; only changed candles
// (and their successor, whose colour follows the previous close) are updated
// on the chart. Changes relevant to the current mode (`quality` never is;
// aggregate-only fields only with Agg on) first withdraw derived values from
// the earliest changed bucket on (Rust invalidate policy), then reach WASM
// as a sparse tail demand from that index under the same history basis
// (non-live: History recompute; live: in-window Replace, output from the
// earliest touched bar on, i.e. cumulative downstream). Irrelevant changes
// are canonical-only: no demand, no recompute.
function repaintRenderedCandles(indices) {
    const bars = renderedWindow.bars
    const lastTime = bars.at(-1)?.time
    for (const i of [...indices].sort((x, y) => x - y)) {
        const bar = bars[i]
        if (!bar) continue
        const point = pricePointForBar(bar, i > 0 ? bars[i - 1] : renderedPreviousBar)
        priceSeries.update(point, point.time < lastTime)
    }
}

function flushPendingCandles() {
    const indices = new Set()
    for (const time of pendingCandleTimes) {
        const i = barIndexByTime(renderedWindow.bars, time)
        if (i >= 0) indices.add(i)
    }
    pendingCandleTimes.clear()
    repaintRenderedCandles(indices)
}

function patchInteriorBars(patches) {
    if (!patches.length) return
    const aggregate = useAggregateMode()
    const relevant = patches.filter(({ index, bar }) => inputChanged(page.bars[index], bar, aggregate))
    const relevantIndices = new Set(relevant.map(p => p.index))
    invalidateLocalAt(relevant.map(p => p.bar.time))
    const suspended = visualWorkSuspended() || chartNeedsRender
    const repaint = new Set()
    for (const { index, bar } of patches) {
        const old = page.bars[index]
        page.bars[index] = bar
        const rendered = index - renderedWindow.start
        if (renderedWindow.bars[rendered] === old) {
            renderedWindow.bars[rendered] = bar
            if (relevantIndices.has(index)) { repaint.add(rendered); repaint.add(rendered + 1) }
        }
        if (renderedPreviousBar === old) {
            renderedPreviousBar = bar
            // The first rendered candle's colour follows this close.
            if (relevantIndices.has(index)) repaint.add(0)
        }
    }
    if (!relevant.length) return
    if (suspended) {
        for (const i of repaint) {
            const time = renderedWindow.bars[i]?.time
            if (time !== undefined) pendingCandleTimes.add(time)
        }
        queueChartRender()
    } else repaintRenderedCandles(repaint)
    const from = Math.min(...relevant.map(p => p.index))
    noteDataChanged(page.bars.length - from <= LIVE_REPLACE_DEPTH ? "patch" : "history", from)
    const ids = new Set()
    forEachRenderer(renderer => ids.add(renderer.output.pluginId))
    if (ids.size) refreshPluginOutputs(ids, false, [page.bars[from].time])
    updateFlowReadout()
}

function maxWarmupContext() {
    let need = 0
    for (const record of localRecords.values()) {
        const bars = Number(record?.enabled && !heldBars.has(record.id) ? record.descriptor?.context?.bars : 0)
        if (Number.isFinite(bars) && bars > need) need = Math.ceil(bars)
    }
    for (const [id, c] of localCoverage) if (localRecords.get(id)?.enabled && Number.isFinite(c.needBefore)) need = Math.max(need, Math.ceil(c.needBefore))
    return need
}

// Enabled bar (non-book) plugins compute from canonical requested origins
// (localRequestedFrom, user older pages); window-origin-sensitive results are
// only stable for the same origin, so those origins are never advanced.
const hasOriginDependentPlugins = () => [...localRecords.values()].some(barRuns)

// Long sessions: drop the oldest cached side once over the cap. Never while
// an older/warm-up page is being merged, never inside the viewport, its render
// buffer, the edge trigger or declared warm-up context. With origin-dependent
// plugins only bars older than every requested origin's full context go
// (origins untouched; retained warm-up stays a promotable warm-up page);
// without them the cache start simply becomes the requested origin, so no
// retained bar is ever unreachable. Timestamps reanchor the viewport.
function boundCache(keepRange = null) {
    const count = page.bars.length
    if (count <= CONFIG.CACHE_MAX_BARS || initialViewportPending || page.loadingOlder) return
    const range = keepRange ?? currentChartRange()
    if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to)) return
    const context = maxWarmupContext()
    const margin = context + CONFIG.RENDER_WINDOW_BUFFER + CONFIG.EDGE_TRIGGER
    let cut = Math.min(count - (CONFIG.CACHE_MAX_BARS - CONFIG.CACHE_TRIM_BARS), Math.floor(range.from) - margin)
    const dependent = hasOriginDependentPlugins()
    if (dependent) {
        const origins = [localRequestedFrom ?? page.bars[0].time, ...localOlderPages.map(p => p.from)]
        cut = Math.min(cut, lowerBoundByTime(page.bars, Math.min(...origins)) - context)
    }
    if (cut <= 0) return
    const bars = page.bars.slice(cut)
    const start = bars[0].time
    if (dependent) {
        localWarmupPages = localWarmupPages.filter(p => p.to >= start).map(p => p.from < start ? { from: start, to: p.to } : p)
    } else {
        localRequestedFrom = start
        localOlderPages = []
        localWarmupPages = []
    }
    page.reachedStart = false
    setBars(bars, { from: range.from - cut, to: range.to - cut })
}

function applyMergedBars(bars, keepRange, previous) {
    if (initialViewportPending || !previous.length || bars.length < previous.length ||
        previous.some((bar, index) => index < previous.length - 1 && bar !== bars[index]) ||
        bars[previous.length - 1]?.time !== previous.at(-1).time) {
        setBars(bars, keepRange)
        return
    }
    const tail = bars.slice(previous.length - 1)
    if (tail[0] === previous.at(-1)) tail.shift()
    if (!tail.length) return
    applyTailBars(tail, keepRange)
    if (keepRange && !visualWorkSuspended() && !chartNeedsRender) {
        programmaticRangeChange = true
        chart.timeScale().setVisibleLogicalRange(keepRange)
        releaseProgrammaticRangeChange()
    }
}

function applyHistoryPage(data, keepRange = null, confirmedBars = data.bars || []) {
    // Exhaustion flags first: the local-plugin demand published by the merge
    // must carry the page's truthful `exhausted` state (terminal coverage).
    page.reachedStart = !data.has_more_before
    page.reachedEnd = !data.has_more_after
    setMergedBars(data.bars || [], keepRange)
    recordConfirmedHistory(confirmedBars)
    statusEl.textContent = !page.bars.length && ["spot_usdc", "usdm_usdc"].includes(marketSel.value)
        ? "no stored history yet" : "live"
    updateDocumentTitle()
}

function applyRealtimePayload(payload) {
    if (payload?.action === "invalidate") { assertRealtimeFrame(payload, marketSel.value); applyRealtimeInvalidation(payload); return }
    applyRealtimeBase(payload)
}

function applyRealtimeBase(payload) {
    assertRealtimeFrame(payload, marketSel.value)
    const b = payload?.bar
    if (!b?.time) return
    // A live base frame predating an accepted historical replacement of this
    // bar is stale: displaying it would detach the bar from its results.
    if (baseSuperseded(b.time, payload.rev)) return
    // Validity: a frame older than an invalidation of this bucket is stale;
    // a newer one is the validated repair (re-inserted, History recomputed).
    const epoch = frameEpoch(payload)
    const wasPoisoned = invalidPoison.has(b.time)
    if (!acceptValid(b.time, payload.rev, epoch)) return
    if (wasPoisoned) {
        const lastTime = page.bars.at(-1)?.time
        if (lastTime != null && b.time < lastTime) {
            noteBaseRev(payload)
            setBars(mergeHistoryBars([b]), currentChartRange(), "history")
            return
        }
        noteBaseRev(payload)
        applyTailBars([b], null, true)
        noteDataChanged("history")
        boundCache()
        return
    }
    noteBaseRev(payload)

    const last = page.bars[page.bars.length - 1]
    const sameShown = (last?.time === b.time && equalBarData(last, b)) ||
        (last && b.time < last.time && equalBarData(page.bars[barIndexByTime(page.bars, b.time)], b))
    if (sameShown) return
    if (last && b.time < last.time) {
        const index = barIndexByTime(page.bars, b.time)
        // Same-time correction of an older canonical bar: sparse patch.
        if (index >= 0 && !equalBarData(page.bars[index], b)) patchInteriorBars([{ index, bar: b }])
        else if (index < 0) insertLateRealtimeBar(b)
        return
    }
    applyTailBars([b])
    if (statusEl.textContent === "no stored history yet") statusEl.textContent = "live · history starting"
    boundCache()
}

// Late realtime bucket strictly inside the cached span (absent, not poisoned):
// structural insert with History recompute. Bars at/before the cache start
// were evicted (or never paged) and are never resurrected here. The viewport
// stays on the same timestamps: logical indices at/after the insertion shift.
function insertLateRealtimeBar(b) {
    const first = page.bars[0]?.time
    if (first == null || !(b.time > first)) return
    const at = lowerBoundByTime(page.bars, b.time)
    const range = currentChartRange()
    const keep = range && Number.isFinite(range.from) && Number.isFinite(range.to)
        ? { from: range.from >= at ? range.from + 1 : range.from, to: range.to >= at ? range.to + 1 : range.to }
        : range
    setBars(mergeHistoryBars([b]), keep, "history")
}

// Same-time replacement of the newest bar with no input change for the
// current mode: canonical, rendered window, hover and quality readouts only.
// No data change, no invalidation, no demand, no price or history reset.
function replaceNewestDisplayOnly(b) {
    const old = page.bars.at(-1)
    page.bars[page.bars.length - 1] = b
    const last = renderedWindow.bars.length - 1
    if (last >= 0 && renderedWindow.bars[last] === old) renderedWindow.bars[last] = b
    if (renderedPreviousBar === old) renderedPreviousBar = b
    updateFlowReadout()
}

// `force`: an invalidation repair is always a data change (never display-only).
function applyTailBars(bars, keepRange = null, force = false) {
    const newest = page.bars.at(-1)
    if (!force && bars.length === 1 && newest && newest.time === bars[0].time && !inputChanged(newest, bars[0])) {
        replaceNewestDisplayOnly(bars[0])
        return
    }
    const suspended = visualWorkSuspended() || chartNeedsRender
    const paintsTail = renderedWindow.start + renderedWindow.bars.length === page.bars.length
    invalidateLocalAt(bars.filter(b => newest?.time === b.time && (force || inputChanged(newest, b))).map(b => b.time))
    for (const b of bars) {
        if (page.bars.at(-1)?.time === b.time) page.bars[page.bars.length - 1] = b
        else page.bars.push(b)
        if (suspended || !paintsTail) continue
        if (renderedWindow.bars.at(-1)?.time === b.time) renderedWindow.bars[renderedWindow.bars.length - 1] = b
        else renderedWindow.bars.push(b)
        const previousBar = page.bars.length > 1 ? page.bars[page.bars.length - 2] : null
        priceSeries.update(pricePointForBar(b, previousBar))
        updatePluginPoint(b)
    }
    if (!suspended) syncTimelineTail(bars)

    page.newestTime = page.bars[page.bars.length - 1]?.time ?? null
    page.oldestTime = page.bars[0]?.time ?? null
    pruneBaseRevs(page.oldestTime)
    noteDataChanged("tail")
    updateDocumentTitle()
    updateFlowReadout()
    if (suspended) {
        queueChartRender(keepRange)
        return
    }
    if (paintsTail) {
        scheduleSegmentedRefresh()
        refreshRenderWindow(keepRange ?? currentChartRange())
    }
}

async function loadInitial() {
    statusEl.textContent = "loading…"
    page.reachedStart = false
    page.reachedEnd = false
    const data = await fetchHistory(historyPageSize())
    initialViewportPending = true
    localRequestedFrom = (data.bars || [])[0]?.time ?? null
    localOlderPages = []
    localWarmupPages = []
    applyHistoryPage({ ...data, bars: mergeHistoryBars(data.bars || []) }, null, data.bars || [])
}

function syncTimelineTail(bars) {
    // Append-only membership change: extend the backbone without resubmitting
    // the full cache (realtime ticks while viewing history keep the viewport).
    for (const b of bars) {
        if (timelineTimes[timelineTimes.length - 1] === b.time) continue
        timelineTimes.push(b.time)
        backboneSeries.update({ time: b.time, value: 0 })
    }
}

function sameRange(a, b) {
    return !!a && !!b && Math.abs(a.from - b.from) < 1e-6 && Math.abs(a.to - b.to) < 1e-6
}

// Fetch a history page, stepping over ALL-INVALID pages by the producer's
// truthful raw scan coverage (coverage_from / coverage_to). Returns the first
// page with renderable rows, the exhausted page, or (bounded) a page marked
// `stalled` that must NOT be read as exhaustion. The persistent page cursor
// stays at the cached bar edge, so a later repair of a skipped invalid bucket
// is still fetched (its validity mark lies inside the next coverage).
const HISTORY_SKIP_PAGES = 64
async function fetchHistorySkippingInvalid(limit, before, after) {
    const older = after == null
    let cursor = older ? before : after
    for (let i = 0; ; i++) {
        const data = await fetchHistory(limit, older ? cursor : null, older ? null : cursor)
        if ((data.bars || []).length) return data
        if (!(older ? data.has_more_before : data.has_more_after)) return data
        const next = older ? data.coverage_from : data.coverage_to
        if (!Number.isInteger(next) || (cursor != null && (older ? next >= cursor : next <= cursor)))
            throw new Error("History cursor did not advance")
        if (i + 1 >= HISTORY_SKIP_PAGES) return { ...data, stalled: true }
        cursor = next
    }
}
let olderRetryTimer = null
function retryOlderSoon(forWarmup) {
    if (olderRetryTimer) return
    olderRetryTimer = setTimeout(() => { olderRetryTimer = null; if (forWarmup) warmupPrepending = true; loadMoreBefore() }, CONFIG.FETCH_COOLDOWN + 50)
}

// Delayed user paging (pan rejected by cooldown): one pending page at most,
// cancelled when the view leaves the edge or the dataset reloads.
let userOlderTimer = null
function cancelUserOlder() { clearTimeout(userOlderTimer); userOlderTimer = null }
function deferUserOlder(wait) {
    if (userOlderTimer) return
    userOlderTimer = setTimeout(() => {
        userOlderTimer = null
        if (observedRange && observedRange.from <= CONFIG.EDGE_TRIGGER) loadMoreBefore()
    }, wait + 50)
}

async function loadMoreBefore() {
    const forWarmup = warmupPrepending
    warmupPrepending = false
    if (page.loadingOlder || page.reachedStart) return
    if (!page.oldestTime) return
    const now = Date.now()
    if (now - lastBeforeFetchAt < CONFIG.FETCH_COOLDOWN) return
    lastBeforeFetchAt = now

    page.loadingOlder = true
    const generation = historyGeneration
    try {
        const data = await fetchHistorySkippingInvalid(historyPageSize(), page.oldestTime, null)
        const older = data.bars || []
        // A bounded run of all-invalid pages is NOT exhaustion: continue soon.
        if (data.stalled) { retryOlderSoon(forWarmup); return }
        // Quiet exhaustion: publish the terminal demand now (no later tick needed).
        if (!older.length) { page.reachedStart = true; noteDataChanged(); return }

        const newBars = older.filter(b => b.time < page.oldestTime)
        const merged = [...newBars, ...page.bars]
        // A user-driven older page extends the canonical requested range; a
        // warm-up page only supplies context (context rows are not part of the
        // requested page).
        if (newBars.length) (forWarmup ? localWarmupPages : localOlderPages).push({ from: newBars[0].time, to: newBars.at(-1).time })

        // setMergedBars reanchors the current range by timestamp (no pre-shift)
        const reachedEnd = page.reachedEnd
        applyHistoryPage({ ...data, bars: merged }, currentChartRange(), older)
        page.reachedEnd = reachedEnd
        if (forWarmup) { const r = chart.timeScale().getVisibleLogicalRange(); if (r) promoteExposedWarmup(r.from) }
    } catch (error) { reportHistoryError(error) }
    finally { if (generation === historyGeneration) page.loadingOlder = false }
}

async function loadMoreAfter() {
    if (page.loadingNewer || page.reachedEnd) return
    if (!page.newestTime) return
    const now = Date.now()
    if (now - lastAfterFetchAt < CONFIG.FETCH_COOLDOWN) return
    lastAfterFetchAt = now

    page.loadingNewer = true
    const generation = historyGeneration
    try {
        const data = await fetchHistorySkippingInvalid(historyPageSize(), null, page.confirmedTime ?? page.newestTime)
        const newer = data.bars || []
        if (data.stalled) return                    // not exhaustion; next edge/tick continues
        if (!newer.length) { page.reachedEnd = true; return }
        const merged = mergeHistoryBars(newer)

        // may insert missed interior buckets; setMergedBars reanchors by timestamp
        const reachedStart = page.reachedStart
        applyHistoryPage({ ...data, bars: merged }, currentChartRange(), newer)
        page.reachedStart = reachedStart
    } catch (error) { reportHistoryError(error) }
    finally { if (generation === historyGeneration) page.loadingNewer = false }
}

chart.timeScale().subscribeVisibleLogicalRangeChange(r => {
    const previousRange = observedRange
    if (r) observedRange = observeRange(r)
    if (programmaticRangeChange) return
    if (!r || !page.bars.length) return
    refreshRenderWindow(r)
    promoteExposedWarmup(r.from)

    if (r.from > CONFIG.EDGE_TRIGGER) cancelUserOlder()   // left the edge
    if (wantsOlderPage(observedRange, previousRange)) {
        const oldest = page.oldestTime
        // A pan rejected only by the fetch cooldown stays pending: a stationary
        // replay after cooldown no longer counts as movement.
        const wait = CONFIG.FETCH_COOLDOWN - (Date.now() - lastBeforeFetchAt)
        if (wait > 0 && !page.loadingOlder && !page.reachedStart && page.oldestTime) deferUserOlder(wait)
        loadMoreBefore()
        if (r.from < 0 && page.loadingOlder) unfilledPagedFor = oldest
    }

    const maxIndex = page.bars.length - 1
    const rightIndex = Math.min(r.to, maxIndex)
    const rightGap = maxIndex - rightIndex

    if (rightGap <= CONFIG.EDGE_TRIGGER) loadMoreAfter()
})

chart.subscribeCrosshairMove(param => {
    // setData/fitContent can replay an old cursor without a pointer event.
    // After a dataset reset, stay on the latest bar until the user moves again.
    if (param?.time == null) hoveredFlowTime = null
    else if (param.sourceEvent || hoveredFlowTime !== null) hoveredFlowTime = param.time
    updateFlowReadout()
})

function stopRealtimeSocket() {
    wsGeneration += 1
    if (wsReleaseTimers) {
        wsReleaseTimers()
        wsReleaseTimers = null
    }
    if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
    }
    if (ws) {
        const socket = ws
        ws = null
        socket.close()
    }
}

let wsReleaseTimers = null

async function catchUpHistory(generation, buffered) {
    let after = page.confirmedTime == null ? null : page.confirmedTime - 1
    let closedThrough = page.confirmedTime ?? -Infinity
    for (;;) {
        const data = await fetchHistory(historyPageSize(), null, after)
        if (generation !== wsGeneration) return false
        const bars = data.bars || []
        if (bars.length) {
            setMergedBars(mergeHistoryBars(bars), currentChartRange())
            recordConfirmedHistory(bars)
            closedThrough = Math.max(closedThrough, bars[bars.length - 1].time)
        }
        if (!data.has_more_after) break
        // An all-invalid page still advances by its truthful scan coverage.
        // (browser-side poison filtering can empty a page the producer filled).
        const next = Number.isInteger(data.coverage_to) ? Math.max(data.coverage_to, bars.at(-1)?.time ?? -Infinity) : bars.at(-1)?.time
        if (next == null || (after != null && next <= after)) throw new Error("History cursor did not advance")
        after = next
    }
    const frameTime = p => p.action === "invalidate" ? p.invalid_time : p.bar.time
    for (const payload of [...buffered.values()].sort((left, right) => frameTime(left) - frameTime(right))) {
        // Invalidations always apply (the catch-up page may predate them).
        // A valid frame at/below the cursor is applied only when it is a
        // candidate repair of a poisoned bucket; applyRealtimeBase then
        // accepts it only if its revision is newer than the invalidation.
        if (payload.action === "invalidate" || frameTime(payload) > closedThrough || invalidPoison.has(frameTime(payload))) applyRealtimePayload(payload)
    }
    page.reachedEnd = true
    return true
}

function ensureModeConnections() {
    if (updatesSuspended || !modeConnectionsReady) return

    if (!ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        connectWs()
    }
}

function connectWs() {
    stopRealtimeSocket()
    const requestedExchange = exchangeSel.value
    const requestedSymbol = symbolSel.value
    const requestedMarket = marketSel.value
    if (!available(requestedExchange, requestedMarket, requestedSymbol)) throw new Error("Unsupported source selection")
    const proto = location.protocol === "https:" ? "wss" : "ws"
    const url = new URL(`${proto}://${location.host}/ws`)
    url.searchParams.set("exchange", requestedExchange)
    url.searchParams.set("symbol", requestedSymbol)
    url.searchParams.set("market", requestedMarket)
    url.searchParams.set("tf", tfSel.value)
    url.searchParams.set("series", sourceSeries(requestedMarket))

    const generation = ++wsGeneration
    // Live fences are per connection; results already stored stay valid.
    baseEpoch++
    const socket = new WebSocket(url)
    ws = socket
    let syncing = true
    // One reconciler per connection: the foreign-epoch retry, the periodic
    // timer and onopen never run catch-up concurrently.
    let reconciling = false
    const buffered = new Map()
    let historySyncTimer = null
    let resyncTimer = null
    let livenessTimer = null
    let connectTimer = null
    let lastFrameAt = null
    const releaseTimers = () => {
        clearInterval(historySyncTimer)
        clearTimeout(resyncTimer)
        clearInterval(livenessTimer)
        clearTimeout(connectTimer)
        historySyncTimer = resyncTimer = livenessTimer = connectTimer = null
    }
    wsReleaseTimers = releaseTimers

    const syncHistory = async () => {
        if (reconciling || generation !== wsGeneration) return
        reconciling = true
        syncing = true
        try {
            if (!await catchUpHistory(generation, buffered)) return
            syncing = false
            buffered.clear()
            statusEl.textContent = !page.bars.length && ["spot_usdc", "usdm_usdc"].includes(requestedMarket)
                ? "no stored history yet" : "live"
        } catch (error) {
            if (generation !== wsGeneration) return
            // A foreign-epoch page (producer restarted; this connection has not
            // yet proven the new epoch with a frame) is rejected whole. Stay in
            // the truthful "resyncing" state: frames keep buffering and the
            // first one adopts the new epoch; retry catch-up on a bounded timer
            // tied to this connection instead of recycling the socket.
            if (error?.foreignEpoch) {
                statusEl.textContent = "resyncing"
                clearTimeout(resyncTimer)
                resyncTimer = setTimeout(() => {
                    resyncTimer = null
                    if (generation === wsGeneration && syncing) syncHistory()
                }, 1000)
                return
            }
            reportHistoryError(error)
            socket.close()
        } finally {
            reconciling = false
        }
    }

    const handleClose = () => {
        releaseTimers()
        if (generation !== wsGeneration) return
        wsGeneration += 1
        wsReleaseTimers = null
        const reconnectGeneration = wsGeneration
        statusEl.textContent = "reconnecting"
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
        ws = null
        setTimeout(() => {
            if (reconnectGeneration === wsGeneration && !updatesSuspended) connectWs()
        }, 3000)
    }

    // Half-open socket: no frame (heartbeat or data) within the stale window.
    // Reconnect now instead of waiting for the close handshake/TCP timeout of
    // a dead peer. The window runs from onopen, then from the latest frame.
    const checkLiveness = () => {
        if (generation !== wsGeneration) return
        if (Date.now() - lastFrameAt <= CONFIG.WS_HEARTBEAT_STALE_MS) return
        console.warn("realtime socket silent; reconnecting")
        try { socket.close() } catch { /* already closing */ }
        handleClose()
    }

    connectTimer = setTimeout(() => {
        connectTimer = null
        if (generation !== wsGeneration) return
        console.warn("realtime socket did not open; reconnecting")
        try { socket.close() } catch { /* already closing */ }
        handleClose()
    }, CONFIG.WS_CONNECT_TIMEOUT_MS)

    socket.onopen = async () => {
        clearTimeout(connectTimer)
        connectTimer = null
        if (generation !== wsGeneration) return
        statusEl.textContent = "syncing"
        if (pingTimer) clearInterval(pingTimer)
        pingTimer = setInterval(() => {
            if (ws?.readyState === WebSocket.OPEN) ws.send("ping")
        }, 15000)
        // Installed per connection regardless of how the first catch-up ends
        // (a foreign-epoch retry still gets periodic reconciliation).
        historySyncTimer = setInterval(() => {
            if (generation === wsGeneration && !syncing && !reconciling) syncHistory()
        }, CONFIG.LIVE_RECONCILE_MS)
        lastFrameAt = Date.now()
        livenessTimer = setInterval(checkLiveness, CONFIG.WS_LIVENESS_CHECK_MS)
        await syncHistory()
    }

    socket.onmessage = ev => {
        if (generation !== wsGeneration) return
        lastFrameAt = Date.now()
        try {
            const payload = JSON.parse(ev.data)
            // Server liveness heartbeat: not a source frame.
            if (payload?.type === "heartbeat") return
            assertRealtimeFrame(payload, requestedMarket, requestedExchange, requestedSymbol)
            const frameTime = payload?.action === "invalidate" ? payload.invalid_time : payload?.bar?.time
            if (!frameTime) return
            adoptConnectionEpoch(payload, generation)
            if (syncing) {
                // Keep the newest revision per bucket (an older frame never displaces it).
                const held = buffered.get(frameTime)
                if (!held || payload.rev >= held.rev) buffered.set(frameTime, payload)
                if (buffered.size > 10000) socket.close()
            } else applyRealtimePayload(payload)
        } catch (error) {
            console.warn("invalid realtime message", error)
            socket.close()
        }
    }

    socket.onclose = handleClose
}

let initialRetryTimer = null
// First page of a source/timeframe. A failure under the current generation
// retries with capped backoff; any reload (new generation) cancels it.
async function loadInitialFor(generation, attempt) {
    try {
        await loadInitial()
        if (generation === historyGeneration) {
            modeConnectionsReady = true
            ensureModeConnections()
        }
    } catch (error) {
        if (generation !== historyGeneration) return
        reportHistoryError(error)
        const delay = Math.min(CONFIG.INITIAL_RETRY_MS * 2 ** attempt, CONFIG.INITIAL_RETRY_MAX_MS)
        statusEl.textContent = "history error · retrying"
        clearTimeout(initialRetryTimer)
        initialRetryTimer = setTimeout(() => {
            initialRetryTimer = null
            if (generation === historyGeneration) loadInitialFor(generation, attempt + 1)
        }, delay)
    }
}

async function reload() {
    cancelChartPick()
    // A hover belongs to the old source/timeframe, not the new dataset. This
    // state reset is safe while hidden; the visual crosshair clears on paint.
    hoveredFlowTime = null
    // Plugin status/results belong to the old source/timeframe.
    baseRevs.clear()
    baseEpoch++
    resetValidity()
    modeConnectionsReady = false
    historyController.abort()
    historyController = new AbortController()
    const generation = ++historyGeneration
    clearTimeout(initialRetryTimer)
    initialRetryTimer = null
    // Paging/warm-up continuations and plugin coverage belong to the old
    // market; the new one warms up from its own reported coverage.
    cancelUserOlder()
    clearTimeout(olderRetryTimer); olderRetryTimer = null
    clearTimeout(warmupTimer); warmupTimer = null
    clearTimeout(warmupFlushTimer); warmupFlushTimer = null
    warmupPrepending = false
    localCoverage.clear()
    stopRealtimeSocket()
    restartSourceStatus()
    syncBookPanel()
    cancelVisualWork()
    pendingChartRange = null
    initialViewportPending = false
    page.bars = []
    // timelineTimes is NOT reset here: setBars([]) must see the old grid to
    // clear the backbone (an empty new source would otherwise keep it).
    page.oldestTime = null
    page.newestTime = null
    page.confirmedTime = null
    page.loadingOlder = false
    page.loadingNewer = false
    setBars([])
    // Paging-trigger state belongs to the old dataset; a new symbol can share
    // the same oldestTime, so clear it after setBars([]) re-observes.
    observedRange = null
    unfilledPagedFor = null
    lastAfterFetchAt = 0
    lastBeforeFetchAt = 0
    await loadInitialFor(generation, 0)
}

async function resumeUpdates() {
    if (visualWorkSuspended() || !modeConnectionsReady) return
    updatesSuspended = false
    ensureModeConnections()
    // All return events share one paint, including a BFCache restoration.
    queueChartRender()
}

function keepUpdatesActive() {
    updatesSuspended = false
    ensureModeConnections()
}

async function persistAndReload() {
    savePrefs()
    await reload()
}

exchangeSel.onchange = () => {
    updateOptionsForExchange(true)
    persistAndReload()
}
symbolSel.onchange = () => { updateOptionsForSymbol(); persistAndReload() }
marketSel.onchange = () => { updateOptionsForMarket(); persistAndReload() }
tfSel.onchange = () => persistAndReload()
aggToggle.onchange = () => {
    refreshModeData()
}
setupScreenshotControls()

// Local plugin Workers follow page visibility: hidden -> cancel in-flight
// calls and issue none (Safari suspends Workers while the deadline timer keeps
// wall time); visible -> rebuild from the latest demand without a new tick.
function syncLocalComputeLifecycle() {
    // The Book panel is a separate driver of the same host: same rule.
    for (const d of [bookPanel, localCompute]) {
        if (!d) continue
        if (visualWorkSuspended()) d.suspend()
        else d.resume()
    }
}

document.addEventListener("visibilitychange", () => {
    // Keep network + title live, but cancel visual work that Safari may defer.
    keepUpdatesActive()
    syncLocalComputeLifecycle()
    if (visualWorkSuspended()) {
        chartNeedsRender = true
        cancelVisualWork()
    } else {
        resumeUpdates().catch(err => console.warn("resume failed", err))
    }
})

window.addEventListener("focus", () => {
    keepUpdatesActive()
    syncLocalComputeLifecycle()
    resumeUpdates().catch(err => console.warn("focus resume failed", err))
})

window.addEventListener("pageshow", () => {
    pageAway = false
    syncLocalComputeLifecycle()
    if (prefsHydrated) restartSourceStatus()
    startQualityTimer()
    updateQualityReadout()
    keepUpdatesActive()
    resumeUpdates().catch(err => console.warn("pageshow resume failed", err))
})

window.addEventListener("pagehide", () => {
    pageAway = true
    cancelChartPick()
    syncLocalComputeLifecycle()
    stopSourceStatus()
    clearInterval(qualityTimer)
    qualityTimer = null
    chartNeedsRender = true
    cancelVisualWork()
})

async function configure() {
    const prefs = loadPrefs()
    await loadMeta()
    applyPrefs(prefs)
    if (!prefs) updateOptionsForExchange()
    prefsHydrated = true
    savePrefs()
}

// Market data needs only metadata + preferences. Indicators load in parallel
// and may be slow, fail or never finish without delaying it.
async function init() {
    const configured = configure()
    loadIndicators(configured).catch(error => console.warn("local plugin startup failed", error))
    await configured
    reload()
}

init()
