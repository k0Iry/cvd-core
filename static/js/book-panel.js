// Generic live price-level panel for `order_book` plugins (OP_BOOK = 4;
// OP_BOOK_UPDATE = 5 for modules declaring `context.book_delta`).
//
// Thin adapter: the Rust server owns the exchange book (/book WebSocket,
// identity = exchange/market/symbol, no timeframe); the Rust browser host
// (cvd_browser_host.wasm via WasmPluginHost) validates every book input and
// every plugin result structurally; plugins run in their own Workers. Book
// planning, completion admission and result freshness are decided by the
// existing Rust coordinator (crates/browser-coordinator/src/book.rs); this file
// only moves frames to it, runs the computes it plans, and draws the views it
// admits. Rows are the plugin's derived view of the supplied depth. Non-live
// frames, disconnects, a silent feed and expired results withdraw rows.

import { faultDiag, shortDigest, diagText, currentDiag } from "../wasm-host/host-bridge.js?v=local-wasm-27"

export const BOOK_OP = 4
export const BOOK_UPDATE_OP = 5
// SDK MAX_BOOK_LEVELS: a deeper side goes out in full so the host rejects it.
const MAX_BOOK_LEVELS = 5000
export const BOOK_STALE_MS = 5000
// Hidden longer than this: the /book socket is closed (server-side demand is
// released, no wire) and the return resyncs over a fresh socket. Shorter hides
// keep the socket (no snapshot churn) but frames are not parsed or admitted.
export const HIDDEN_WIRE_MS = 15000
const VIEW_TICK_MS = 500
// Wire: full `book` snapshots and `book_delta` frames, both carrying `rev`. A
// delta applies only on top of exactly the rev it names; a gap, a level-count
// mismatch or a frame without a valid rev asks the server for a snapshot
// (`{"type":"resync"}`) and reconnects if none arrives in time.
export const BOOK_RESYNC_MS = 3000
const isRev = v => Number.isSafeInteger(v) && v >= 0
// Rebuilds full sides from the previous full sides and a delta's changes
// ([price, qty], qty 0 = removed); bids price-descending, asks ascending.
// Normal chains merge in linear time; anything irregular takes the rebuild.
export function applyLevels(prev, changes, desc) {
    return mergeLevels(prev, changes, desc) ?? rebuildLevels(prev, changes, desc)
}
// One pass over a strictly ordered `prev`, or null when either input is not
// the canonical shape (rebuildLevels then decides: result, null or throw).
// Keys are signed prices, so both sides merge ascending.
function mergeLevels(prev, changes, desc) {
    if (!Array.isArray(prev) || !Array.isArray(changes)) return null
    const s = desc ? -1 : 1, n = changes.length
    let ordered = true
    for (let j = 0, k = -Infinity; j < n; j++) {
        const c = changes[j]
        if (!Array.isArray(c) || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) return null
        if (s * c[0] < k) ordered = false
        k = s * c[0]
    }
    // Stable sort: equal prices keep wire order, so the last write is last.
    const cs = ordered ? changes : changes.slice().sort((a, b) => s * (a[0] - b[0]))
    const out = []
    let j = 0, next = n ? s * cs[0][0] : Infinity
    // Emits the change run at `next` (last write wins, qty 0 = removed).
    const take = () => {
        while (j + 1 < n && s * cs[j + 1][0] === next) j++
        const c = cs[j++]
        if (c[1] !== 0) out.push([c[0], c[1]])
        next = j < n ? s * cs[j][0] : Infinity
    }
    let last = -Infinity
    for (let i = 0; i < prev.length; i++) {
        const l = prev[i]
        if (!Array.isArray(l) || !Number.isFinite(l[0])) return null
        const k = s * l[0]
        if (k <= last) return null
        last = k
        while (next < k) take()
        if (next === k) take(); else out.push(l)
    }
    while (j < n) take()
    return out
}
function rebuildLevels(prev, changes, desc) {
    if (!Array.isArray(changes)) return null
    const m = new Map()
    for (const l of prev) m.set(l[0], l)
    for (const c of changes) {
        if (!Array.isArray(c) || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) return null
        if (c[1] === 0) m.delete(c[0]); else m.set(c[0], [c[0], c[1]])
    }
    return [...m.values()].sort(desc ? (a, b) => b[0] - a[0] : (a, b) => a[0] - b[0])
}
// Absolute changes turning accepted side `prev` into `next`, best first (qty 0 =
// removed), or null when over `budget` or when `next` is not canonical. Every
// `next` level is checked, changed or not: a patch hides unchanged ones from the
// host, so irregular input must go out in full for the host to reject.
function diffSide(prev, next, desc, budget) {
    const s = desc ? -1 : 1, out = []
    let i = 0, last = -Infinity
    for (const l of next) {
        if (!Array.isArray(l) || l.length !== 2) return null
        const [price, qty] = l, k = s * price
        if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(qty) || qty <= 0 || k <= last) return null
        last = k
        while (i < prev.length && s * prev[i][0] < k) out.push([prev[i++][0], 0])
        if (i < prev.length && prev[i][0] === price) { if (prev[i++][1] !== qty) out.push(l) }
        else out.push(l)
        if (out.length > budget) return null
    }
    while (i < prev.length) out.push([prev[i++][0], 0])
    return out.length > budget ? null : out
}
// `{ bids, asks }` patch from the frame a plugin last accepted to `next`, or
// null = send the full snapshot (other identity/generation, seq not newer,
// irregular levels, or a patch with more levels than the snapshot).
export function diffBook(prev, next) {
    const a = prev?.source, b = next?.source
    if (!a || !b || a.exchange !== b.exchange || a.market !== b.market || a.symbol !== b.symbol) return null
    if (prev.base !== next.base || prev.quote !== next.quote || prev.generation !== next.generation) return null
    if (!Number.isSafeInteger(prev.seq) || !Number.isSafeInteger(next.seq) || next.seq <= prev.seq) return null
    if (![prev.bids, prev.asks, next.bids, next.asks].every(x => Array.isArray(x) && x.length <= MAX_BOOK_LEVELS)) return null
    const budget = next.bids.length + next.asks.length
    const bids = diffSide(prev.bids, next.bids, true, budget)
    const asks = bids && diffSide(prev.asks, next.asks, false, budget - bids.length)
    return asks && { bids, asks }
}
const INSTANCE_BASE = 2 ** 29

export function isBookDescriptor(d) {
    return Array.isArray(d?.inputs) && d.inputs.includes("order_book")
}

// Instrument metadata carried by a /book frame (server `tick_size_state`).
// Only an exact string tick on a live frame counts as available.
export function frameMeta(f) {
    return typeof f?.tick_size === "string" && f.tick_size ? ["tick_size"] : []
}

// Generic, descriptor-driven option availability: for each choice option the
// descriptor maps to required book metadata (`context.book_requires`), a
// human reason when the current source lacks it. `meta` = { tick_size:
// "loading" | "available" | "unavailable" | "off" }.
export function metaReason(fields, meta) {
    const missing = (fields ?? []).filter(x => meta?.[x] !== "available")
    if (!missing.length) return null
    const st = x => meta?.[x] === "loading" ? "loading…" : meta?.[x] === "unavailable" ? "unavailable for this source" : "not known yet (no live book)"
    return missing.map(x => `${String(x).replace("_", " ")} ${st(x)}`).join(", ")
}
export function optionAvailability(descriptor, meta) {
    const out = {}
    for (const [key, byOpt] of Object.entries(descriptor?.context?.book_requires ?? {})) {
        for (const [opt, fields] of Object.entries(byOpt ?? {})) {
            const why = metaReason(fields, meta)
            if (why) (out[key] ??= {})[opt] = why
        }
    }
    return out
}

// Privacy-safe fault diagnostic: the ONE shared sanitizer/formatter/digest in
// host-bridge (same code path as bar plugins; it re-validates any host's
// `err.diag`). Kept per plugin INSTANCE, bound to the fault code it
// accompanied; shown only while the coordinator's current fault has that same
// code. No raw error text / loadKey / params. Relative + versioned so the
// served page resolves the SAME module instance as app.js, and file: tests work.
export const bookDiag = faultDiag

const fmt = (v, d) => Number.isFinite(v) ? v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) : "–"
const qtyFmt = v => v === 0 ? "" : v >= 1000 ? fmt(v, 0) : v >= 1 ? fmt(v, 3) : fmt(v, 4)
function priceDigits(rows) {
    let d = 0
    for (const r of rows) { const s = String(r.price); const i = s.indexOf("."); if (i >= 0) d = Math.max(d, Math.min(8, s.length - i - 1)) }
    return d
}

// `bookSupported(source)` is the page catalog's explicit Book capability
// (app.js owns the source list); the default fails closed. The server's
// /book admission remains final.
export function createBookPanel({ host, coord, container, wsUrl, bookSupported = () => false, WebSocketImpl = globalThis.WebSocket, now = () => Date.now(), timers = globalThis, onChange = null, onRetry = null }) {
    const plugins = new Map() // id -> { id, name, loadKey, spec, instance, inflight: Map(token -> frame), shown: { token, frame, out } | null,
    //   delta: loaded descriptor declares context.book_delta, held: token of the book its Worker holds | null }
    let source = null
    let epoch = 0
    let ws = null
    let reconnectTimer = null
    let staleTimer = null
    let viewTimer = null
    let attempt = 0
    let status = { state: "off", reason: null }
    let lastFrame = null
    // Current source's instrument-metadata state from the latest frame of
    // THIS source (reset on source switch; never carried across sources).
    let tickState = null
    // Last metadata availability reported via onChange. Any change (source
    // switch, frame state, plugin set) notifies the page at once so an open
    // parameter form updates option state without waiting for a frame.
    let metaSig = null
    function metaNotify() {
        const sig = JSON.stringify(metaAvailability())
        if (sig === metaSig) return
        metaSig = sig
        if (onChange) onChange()
    }
    let nextInstance = INSTANCE_BASE
    let views = new Map()
    const counters = { frames: 0, computes: 0, fenced: 0, renders: 0, rowBuilds: 0, hidden: 0, bodies: 0, deltas: 0, resyncs: 0 }
    let lastInput = null
    // Page lifecycle (tab hidden/pagehide). Safari suspends the page and its
    // Workers while the host deadline timer keeps wall time, so a call in
    // flight across a tab-away would be reported `deadline` on return although
    // nothing hung. While suspended this driver issues no load/compute: its
    // own healthy Workers are terminated (host.disable) and any in-flight
    // token is retired in the coordinator first, so the late rejection is
    // fenced (never a fault). The /book socket stays (network, like bars), so
    // the coordinator keeps the latest admitted frame and its receipt age.
    // resume() reloads those Workers; `loaded` replans from that latest frame
    // (no new tick needed); an expired frame is withdrawn by the existing stale
    // rules, never relabelled fresh. Foreground deadlines and faults unchanged.
    let suspended = false
    // Hidden wire: only the latest raw frame text (and its receipt time) of the
    // current socket epoch is kept, unparsed; `parked` = socket closed by the
    // hidden timer, reopened on resume.
    let hiddenRaw = null
    // Delta chain of the CURRENT socket: { rev, generation, bids, asks } of
    // the last full-depth frame; `resyncTimer` = a requested full frame is due.
    let chain = null
    let resyncTimer = null
    let parked = false
    let parkTimer = null
    // The coordinator can be down for a moment (see host-bridge.js): the panel
    // then admits nothing and shows nothing, and `restart()` re-registers it.
    const DOWN = Object.freeze({ actions: Object.freeze([]), start: Object.freeze([]), plugins: Object.freeze([]) })
    const book = (cmd, args) => { try { return coord.book(cmd, args) } catch (error) { if (error?.code === "coordinator_down") return DOWN; throw error } }

    const active = () => plugins.size > 0
    // Health of the indicator runtime as the page reports it (host-bridge.js
    // `health`): ok | recovering | stopped, with the reason of the failure.
    let runtime = { state: "ok", reason: null }
    // What the page last asked for (see setPlugins).
    let wanted = []
    // The runtime is not running and the page wants order-book indicators:
    // nothing can be computed, and the panel says so where the levels were,
    // even when no indicator could be started at all.
    const runtimeDown = () => (runtime.state !== "ok" || status.state === "runtime") && (wanted.length > 0 || active())
    let runtimeNote = null
    const srcKey = s => s ? `${s.exchange}/${s.market}/${s.symbol}` : ""

    function withdraw() {
        book("withdraw")
        lastFrame = null
        for (const p of plugins.values()) p.shown = null
    }

    function setStatus(state, reason = null) {
        status = { state, reason }
        if (state !== "live") withdraw()
        render()
    }

    function clearTimers() {
        if (reconnectTimer) { timers.clearTimeout(reconnectTimer); reconnectTimer = null }
        if (staleTimer) { timers.clearTimeout(staleTimer); staleTimer = null }
        if (resyncTimer) { timers.clearTimeout(resyncTimer); resyncTimer = null }
    }

    function disconnect() {
        epoch++
        hiddenRaw = null
        chain = null
        clearTimers()
        if (ws) { const s = ws; ws = null; s.onopen = s.onmessage = s.onclose = s.onerror = null; try { s.close() } catch (_) {} }
    }

    function armStale() {
        if (staleTimer) timers.clearTimeout(staleTimer)
        const e = epoch
        staleTimer = timers.setTimeout(() => { if (e === epoch && status.state === "live") setStatus("stale", "no_update") }, BOOK_STALE_MS)
    }

    // Result age is re-evaluated by the coordinator on a clock, not by frames.
    function armView() {
        if (viewTimer || !active()) return
        viewTimer = timers.setTimeout(() => { viewTimer = null; render(); armView() }, VIEW_TICK_MS)
    }

    function armPark() {
        if (parkTimer) timers.clearTimeout(parkTimer)
        parkTimer = timers.setTimeout(() => {
            parkTimer = null
            if (!suspended || (!ws && !reconnectTimer)) return
            disconnect()
            parked = true
            setStatus("paused")
        }, HIDDEN_WIRE_MS)
    }
    function clearPark() { if (parkTimer) { timers.clearTimeout(parkTimer); parkTimer = null } }

    function connect() {
        disconnect()
        parked = false
        if (!active() || !source) { setStatus("off"); return }
        if (suspended) armPark()
        if (!bookSupported({ ...source })) { setStatus("unsupported"); return }
        const e = epoch
        const want = { ...source }
        setStatus("connecting")
        let s
        try { s = new WebSocketImpl(wsUrl(want)) } catch (_) { scheduleReconnect(e); return }
        ws = s
        s.onmessage = ev => {
            if (e !== epoch) { counters.fenced++; return }
            // Hidden: no parse/admission; the latest text is resolved on return.
            if (suspended) { counters.hidden++; hiddenRaw = { data: ev.data, rx: now(), ws: s }; return }
            handle(ev.data, want)
        }
        s.onclose = () => { if (e === epoch) { ws = null; hiddenRaw = null; setStatus("disconnected"); scheduleReconnect(e) } }
        s.onerror = () => {}
    }

    function handle(data, want, rx = now()) {
        {
            let f
            try { f = JSON.parse(data) } catch (_) { return }
            if (f?.type === "book_delta" && srcKey(f.source) === srcKey(want)) { f = fromDelta(f); if (!f) return }
            else if (f?.type !== "book" || srcKey(f.source) !== srcKey(want)) { counters.fenced++; return }
            else if (!track(f)) return
            counters.frames++
            attempt = 0
            const ts = ["loading", "available", "unavailable"].includes(f.tick_size_state) ? f.tick_size_state : null
            if (ts !== tickState) { tickState = ts; metaNotify() }
            onFrame(f, rx)
        }
    }

    // Snapshot: becomes the delta base. One without a valid rev is refused (false):
    // it resyncs, or is fenced while an answer is already due.
    function track(f) {
        if (!isRev(f.rev)) { if (resyncTimer) counters.fenced++; else resync(); return false }
        if (resyncTimer) { timers.clearTimeout(resyncTimer); resyncTimer = null }
        chain = { rev: f.rev, generation: f.generation, bids: Array.isArray(f.bids) ? f.bids : [], asks: Array.isArray(f.asks) ? f.asks : [] }
        return true
    }
    // Delta -> the exact full frame of the same publish, or null (gap).
    function fromDelta(d) {
        if (resyncTimer) { counters.fenced++; return null }   // awaiting a full frame
        const c = chain
        const bids = c && isRev(d.rev) && d.rev > c.rev && c.rev === d.base_rev && c.generation === d.generation ? applyLevels(c.bids, d.bids, true) : null
        const asks = bids && applyLevels(c.asks, d.asks, false)
        if (!asks || !Array.isArray(d.levels) || bids.length !== d.levels[0] || asks.length !== d.levels[1]) { resync(); return null }
        const f = { ...d, type: "book", bids, asks }
        delete f.base_rev; delete f.levels
        chain = { rev: d.rev, generation: d.generation, bids, asks }
        counters.deltas++
        return f
    }
    function resync() {
        counters.resyncs++
        chain = null
        const e = epoch, s = ws
        // The chain is broken: the current frame (possibly an invalidated
        // generation) is withdrawn now, not when the resync timer fires.
        setStatus("syncing")
        resyncTimer = timers.setTimeout(() => { resyncTimer = null; if (e === epoch) connect() }, BOOK_RESYNC_MS)
        try { s.send(JSON.stringify({ type: "resync" })) } catch (_) { if (e === epoch) connect() }
    }

    function scheduleReconnect(e) {
        if (e !== epoch || reconnectTimer) return
        const delay = Math.min(10000, 500 * 2 ** Math.min(attempt++, 5))
        reconnectTimer = timers.setTimeout(() => { reconnectTimer = null; if (e === epoch) connect() }, delay)
    }

    function onFrame(f, rx = now()) {
        if (f.status !== "live" || !Array.isArray(f.bids) || !f.bids.length || !f.asks?.length) {
            setStatus(f.status === "live" ? "syncing" : String(f.status), f.reason ?? null)
            return
        }
        const r = book("frame", { source: srcKey(f.source), generation: f.generation, seq: f.seq, received_ms: rx, meta: frameMeta(f) })
        // Not the feed's fault: the book is fine, nothing can plan a view of it.
        if (r === DOWN) { if (status.state !== "runtime") setStatus("runtime"); return }
        if (!r.admit) { counters.fenced++; return }
        f.received_ms = rx
        lastFrame = f
        if (status.state !== "live") status = { state: "live", reason: null }
        armStale()
        run(r.actions)
        render()
    }

    // Opt-in projection: `tick_size` only for plugins whose descriptor
    // declares `context.book: ["tick_size"]`; others get the exact old body.
    // Serialized once per frame and projection, shared by every plugin.
    const bodies = new WeakMap()
    const wantsTick = (f, p) => !!(p?.spec?.bookMeta?.includes("tick_size") && frameMeta(f).length)
    function bodyOf(f, p) {
        const tick = wantsTick(f, p)
        let c = bodies.get(f)
        if (!c) bodies.set(f, c = {})
        const k = tick ? "tick" : "plain"
        if (c[k] == null) { counters.bodies++; c[k] = bodyText(f, tick) }
        return c[k]
    }
    // OP_BOOK_UPDATE body from the exact frame this Worker last accepted (not the
    // latest wire delta: frames are coalesced while it computes), or null = full
    // snapshot. The base must be named by the coordinator, be the shown result
    // AND be the book the Worker holds. Shared per (frame, base, projection);
    // weak base keys, so cached patches never chain old frames together.
    const patches = new WeakMap()
    function patchOf(f, p, baseToken) {
        const base = p.shown
        if (!p.delta || !base || !Number.isSafeInteger(baseToken) || baseToken !== base.token || baseToken !== p.held) return null
        const tick = wantsTick(f, p)
        if (tick !== wantsTick(base.frame, p) || (tick && f.tick_size !== base.frame.tick_size)) return null
        let byBase = patches.get(f)
        if (!byBase) patches.set(f, byBase = new WeakMap())
        let c = byBase.get(base.frame)
        if (!c) byBase.set(base.frame, c = {})
        const k = tick ? "tick" : "plain"
        if (c[k] === undefined) {
            const d = diffBook(base.frame, f)
            if (d) counters.bodies++
            c[k] = d && bodyText({ ...f, ...d }, tick, base.frame.seq)
        }
        return c[k]
    }
    function bodyText(f, tick, baseSeq = null) {
        const b = { source: f.source, base: f.base, quote: f.quote, generation: f.generation, seq: f.seq,
            exchange_time_ms: f.exchange_time_ms, bids: f.bids, asks: f.asks, coverage: f.coverage }
        if (tick) b.tick_size = f.tick_size
        if (baseSeq != null) b.base_seq = baseSeq
        return JSON.stringify(b)
    }

    // Execute coordinator-planned computes; each is bound to the frame it was
    // planned from (always the latest admitted frame at planning time).
    function run(actions) {
        for (const a of actions ?? []) {
            const p = plugins.get(a.plugin)
            const f = lastFrame
            // Hidden, or the Worker is (re)loading: no compute; `loaded`
            // replans from the latest frame.
            if (!p || !f || suspended || p.reload || f.seq !== a.seq || f.generation !== a.generation) { complete(a.plugin, a.token, "superseded"); continue }
            p.inflight.set(a.token, f)
            counters.computes++
            // Bounded diagnostic: book depth, bytes handed to the Worker and
            // wall time of the last compute (no market values retained).
            const patch = patchOf(f, p, a.base_token), body = patch ?? bodyOf(f, p), t0 = performance.now()
            lastInput = { bids: f.bids.length, asks: f.asks.length, bytes: body.length, ms: null }
            const li = lastInput
            host.compute(p.instance, `book:${srcKey(f.source)}`, f.generation, patch == null ? BOOK_OP : BOOK_UPDATE_OP, body).then(
                text => { li.ms = Math.round(performance.now() - t0); complete(a.plugin, a.token, null, text, p) },
                err => complete(a.plugin, a.token, err?.code || "error", null, p, publicCode(err), err?.diag))
        }
    }

    // Candidate public classification (`code: fixed message` from the host);
    // the coordinator keeps it only if SDK-allowlisted.
    function publicCode(err) {
        const m = /^([a-z_]{1,32}):/.exec(String(err?.message ?? ""))
        return m ? m[1] : null
    }

    function complete(id, token, error, text = null, p = plugins.get(id), public_code = null, diag = null) {
        const f = p?.inflight.get(token)
        // Also for fenced completions: the Worker's own book moved (or was reset).
        if (f) p.held = error ? null : token
        p?.inflight.delete(token)
        let out = null
        if (!error) { try { out = JSON.parse(text) } catch (_) { error = "invalid_output" } }
        const r = book("done", { plugin: id, token, error, public_code })
        if (!r.admit || plugins.get(id) !== p) counters.fenced++   // stale: never touches this instance's diagnostic
        else if (!error) { p.shown = { token, frame: f, out }; p.diag = null }
        else { p.shown = null; p.diag = faultDiag(diag, error, p.digest) }
        run(r.actions)
        render()
    }

    async function start(p) {
        if (suspended) { p.reload = true; return }   // loaded by resume()
        const seq = p.loadSeq = (p.loadSeq ?? 0) + 1
        p.reload = true
        p.held = null
        let ok = true, code = null, pub = null, diag = null, loaded = null
        try { loaded = await host.load(p.instance, p.spec.bytes, JSON.stringify(p.spec.params ?? {})) } catch (err) { ok = false; code = err?.code || "load_failed"; pub = publicCode(err); diag = err?.diag }
        if (plugins.get(p.id) !== p) { host.disable(p.instance); return }
        if (p.loadSeq !== seq) return   // cancelled by suspend(); resume() reloads
        p.reload = false
        p.delta = loaded?.descriptor?.context?.book_delta === true
        const r = book("loaded", { plugin: p.id, load_key: p.loadKey, ok, error: code, public_code: pub })
        if (r.admit) { p.diag = ok ? null : faultDiag(diag, code, p.digest); run(r.actions) }
        render()
    }

    // What the page last asked for. Kept apart from `plugins` (the instances
    // actually started): while the runtime is down nothing starts, and a
    // restart must bring back the latest choice, not the last one that ran.
    function setPlugins(specs) {
        wanted = specs
        const r = book("plugins", { list: specs.map(s => ({ id: s.id, load_key: s.loadKey, requires: s.requires ?? [] })) })
        const want = new Map(specs.map(s => [s.id, s]))
        for (const [id, p] of plugins) {
            if (!want.has(id) || want.get(id).loadKey !== p.loadKey || JSON.stringify(want.get(id).requires ?? []) !== JSON.stringify(p.spec.requires ?? [])) { host.disable(p.instance); plugins.delete(id) }
        }
        for (const id of r.start ?? []) {
            const s = want.get(id)
            const p = { id, name: s.name || id, loadKey: s.loadKey, spec: s, instance: nextInstance++, inflight: new Map(), shown: null, delta: false, held: null, diag: null, digest: shortDigest(s.digest) }
            plugins.set(id, p)
            start(p)
        }
        if (r === DOWN && specs.length) { disconnect(); setStatus("runtime") }
        else if (!active()) { disconnect(); setStatus("off") }
        else {
            armView()
            if (!ws && !reconnectTimer && status.state !== "unsupported") connect()
            else render()
        }
        metaNotify()
    }

    function setSource(src) {
        const next = src ? { exchange: src.exchange, market: src.market, symbol: src.symbol } : null
        if (srcKey(next) === srcKey(source)) return
        source = next
        tickState = null
        metaNotify()
        book("source", { source: srcKey(next) })
        lastFrame = null
        // Cancel old-source work; a Worker the host terminated (public
        // supersede result > 0) is reloaded under the same identity.
        for (const p of plugins.values()) {
            p.shown = null
            if (host.supersede(p.instance, `book:${srcKey(next)}`, 0) > 0) start(p)
        }
        if (active()) connect(); else render()
    }

    function suspend() {
        if (suspended) return
        suspended = true
        for (const p of plugins.values()) {
            // A fatal fault is left as is (no silent restart on return). A
            // recoverable one keeps the coordinator's retry-on-newer-frame
            // policy: hidden frames are not computed, so its `loaded` replans.
            if (!p.reload && views.get(p.id)?.fatal) continue
            // Retire in-flight tokens now: the coordinator drops them, so the
            // `disabled` rejection below arrives as a fenced stale token.
            for (const token of [...p.inflight.keys()]) complete(p.id, token, "superseded", null, p)
            p.loadSeq = (p.loadSeq ?? 0) + 1
            p.reload = true
            try { host.disable(p.instance) } catch (_) {}
        }
        if (ws || reconnectTimer) armPark()
        render()
    }

    function resume() {
        if (!suspended) return
        suspended = false
        clearPark()
        if (parked) {
            // Resync: fresh socket; the server sends its current frame first.
            parked = false
            if (active() && source) connect()
        } else if (hiddenRaw) {
            const { data, rx, ws: from } = hiddenRaw
            hiddenRaw = null
            // Expired text is dropped (the stale rules already withdrew it);
            // so is text from a socket that is no longer the current one.
            if (from && from === ws && now() - rx < BOOK_STALE_MS && source) handle(data, { ...source }, rx)
        }
        // Plugins restart only after the hidden frame is resolved, so a
        // broken chain has already withdrawn the frame they would replan from.
        for (const p of plugins.values()) if (p.reload) start(p)
        render()
    }

    function venueLabel(f) {
        const src = f?.source || source
        if (!src) return ""
        if (src.exchange === "coinbase" && src.market === "usdc") return `Coinbase DRB USDC perpetual ${f?.native_symbol ?? `${src.symbol}_USDC-PERPETUAL`}`
        if (src.exchange === "coinbase") return `Coinbase Exchange spot ${f?.native_symbol ?? `${src.symbol}-USD`}`
        const m = ({ spot: "spot", spot_usdc: "spot", usdm: "USDⓈ-M perpetual", usdm_usdc: "USDⓈ-M perpetual", coinm: "COIN-M perpetual" })[src.market] ?? src.market
        return `${src.exchange === "binance" ? "Binance" : src.exchange} ${m} ${src.symbol}${f?.quote ?? (({ spot: "USDT", usdm: "USDT", spot_usdc: "USDC", usdm_usdc: "USDC", coinm: "USD" })[src.market] ?? "")}`
    }

    function statusText() {
        switch (status.state) {
            case "live": return "live"
            case "unsupported": return "unavailable for this source"
            case "connecting": return "connecting…"
            case "syncing": return "syncing…"
            case "stale": return `stale${status.reason ? ` (${status.reason})` : ""} — levels withdrawn`
            case "disconnected": return "disconnected — reconnecting"
            case "paused": return "paused while hidden"
            case "runtime": return "indicator runtime not running — levels withdrawn"
            default: return status.state
        }
    }

    // Diagnostic of the CURRENT fault only: bound to its code; a stale one
    // (other code, fault cleared) is never shown.
    function shownDiag(p, v) { return currentDiag(p.diag, v?.fault) }

    // Admitted, fresh view for a plugin (coordinator decides; token must match).
    function current(p) {
        const v = views.get(p.id)
        if (!v || status.state !== "live" || !p.shown || v.token !== p.shown.token) return null
        return ["live", "updating"].includes(v.state) ? p.shown : null
    }

    const scrolls = new Map()
    const restored = new WeakMap()
    let faultSig = ""
    // DOM projection handles live on the plugin entry (p.dom). The admitted
    // result object (p.shown, replaced only by an admitted completion) is the
    // row identity: head/title/age/status refresh on every render, row
    // sections are rebuilt only when the displayed result changes and are
    // removed as soon as current() stops admitting it.
    let head = null
    function render() {
        counters.renders++
        views = new Map((book("view", { now_ms: now() }).plugins ?? []).map(v => [v.plugin, v]))
        // Notify (e.g. indicator menu) only when fault status actually changes.
        const sig = JSON.stringify([...views.values()].map(v => [v.plugin, v.fault, v.hint]))
        if (sig !== faultSig) { faultSig = sig; if (onChange) onChange() }
        if (!container || typeof container.replaceChildren !== "function") return
        const down = runtimeDown()
        container.hidden = !active() && !down
        if (container.hidden) { if (container.firstChild) container.replaceChildren(); head = null; return }
        const doc = container.ownerDocument
        const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e }
        const setText = (e, t) => { if (e.textContent !== t) e.textContent = t }
        if (!head) { head = el("div", "book-head"); head.append(el("span", "book-venue"), el("span")) }
        setText(head.firstChild, venueLabel(lastFrame))
        head.lastChild.className = `book-status book-${status.state}`
        setText(head.lastChild, statusText())
        head.dataset.state = status.state
        const blocks = [head]
        if (down) {
            // Where the levels were: what happened, why, and how to try again.
            // (Not `book-runtime`: that is the head's status class in this state.)
            const stopped = runtime.state === "stopped"
            if (!runtimeNote) {
                const retry = el("button", "book-retry", "Retry")
                retry.type = "button"
                retry.addEventListener("click", () => { if (runtime.state === "stopped") onRetry?.() })
                runtimeNote = el("div", "book-outage")
                runtimeNote.setAttribute("role", "status")
                runtimeNote.append(el("div", "book-outage-title"), el("div", "book-outage-reason"), retry)
            }
            const [title, reason, retry] = runtimeNote.children
            setText(title, stopped ? "Runtime stopped" : "Runtime restarting…")
            setText(reason, stopped
                ? `The indicator runtime stopped after repeated failures${runtime.reason ? ` (${runtime.reason})` : ""}. Order-book levels are withdrawn; price data is not affected.`
                : "The indicator runtime failed and is restarting. Order-book levels are withdrawn until it is back.")
            retry.hidden = !stopped || !onRetry
            runtimeNote.dataset.state = stopped ? "stopped" : "recovering"
            blocks.push(runtimeNote)
        }
        for (const p of plugins.values()) {
            if (!p.dom) { const b = el("div", "book-plugin"); b.dataset.plugin = p.id; b.append(el("div", "book-title")); p.dom = { box: b, shown: null } }
            const box = p.dom.box
            const v = views.get(p.id)
            const shown = current(p)
            const r = shown?.out
            const f = shown?.frame
            const age = v?.age_ms != null ? `${(v.age_ms / 1000).toFixed(1)}s` : ""
            const diag = shownDiag(p, v)
            const meta = v?.fault ? `fault ${v.hint ?? v.fault}` : v?.state === "starting" ? "starting…" : v?.state === "stale" ? "result stale — withdrawn"
                : v?.state === "unavailable" ? `not computed — ${metaReason(v.missing, metaAvailability()) ?? "metadata missing"}`
                : r ? `qty ${r.unit} · ${v.state === "updating" ? "updating" : "live"} ${age}` : ""
            box.dataset.view = v?.state ?? "none"
            setText(box.firstChild, `${p.name}${meta ? " · " + meta : ""}`)
            // Readable fault diagnostic (current instance + current fault only).
            const dt = diagText(diag)
            if (dt) {
                if (!p.dom.diag) { p.dom.diag = el("div", "book-diag"); p.dom.diag.setAttribute("role", "note") }
                setText(p.dom.diag, `diagnostic: ${dt}`)
            }
            // Presence change re-lays the box (rare: fault set/cleared).
            if (!!dt !== !!p.dom.hasDiag) { p.dom.hasDiag = !!dt; p.dom.shown = undefined }
            blocks.push(box)
            if (p.dom.shown === shown) continue
            p.dom.shown = shown
            box.replaceChildren(...[box.firstChild, dt ? p.dom.diag : null].filter(Boolean))
            if (r) {
                counters.rowBuilds++
                const d = priceDigits(r.rows)
                const max = Math.max(...r.rows.map(x => Math.max(x.bid, x.ask)), 1e-300)
                const row = x => {
                    const e = el("div", "book-row")
                    e.dataset.side = x.ask > 0 && x.bid > 0 ? "both" : x.ask > 0 ? "ask" : "bid"
                    const bid = el("span", "book-bid", qtyFmt(x.bid)); bid.style.setProperty("--w", `${(100 * x.bid / max).toFixed(1)}%`)
                    const ask = el("span", "book-ask", qtyFmt(x.ask)); ask.style.setProperty("--w", `${(100 * x.ask / max).toFixed(1)}%`)
                    e.append(bid, el("span", "book-price", fmt(x.price, d)), ask)
                    return e
                }
                // Asks above (nearest at the bottom, scrolled to the spread),
                // bids below (nearest at the top): both sides visible at once.
                const asks = el("div", "book-rows book-asks"); asks.dataset.scroll = `${p.id}:asks`
                const bids = el("div", "book-rows book-bids"); bids.dataset.scroll = `${p.id}:bids`
                asks.setAttribute("role", "table"); bids.setAttribute("role", "table")
                asks.setAttribute("aria-label", `asks, quantities in ${r.unit}`); bids.setAttribute("aria-label", `bids, quantities in ${r.unit}`)
                // Rows arrive strictly price-descending (SDK/host-enforced): one
                // pass with the original ask predicate keeps each side's order.
                for (const x of r.rows) (x.price >= r.best_ask || (x.ask > 0 && x.bid === 0) ? asks : bids).append(row(x))
                // Raw BBO/spread keep the supplied price precision even when
                // grouped rows are shown with fewer digits.
                const dec = x => (String(x).split(".")[1] ?? "").length
                const rd = Math.max(d, dec(r.best_bid), dec(r.best_ask))
                const spread = el("div", "book-spread", `bid ${fmt(r.best_bid, rd)} · spread ${fmt(r.best_ask - r.best_bid, rd)} · ask ${fmt(r.best_ask, rd)}`)
                box.append(asks, spread, bids)
                const cov = f?.coverage
                if (cov) box.append(el("div", "book-note", `Plugin view of supplied depth (resting, single source; ${f.seq_kind === "internal_revision" ? "internal rev" : "seq"} ${f.seq}). Supplied range ${fmt(cov.bid_floor, d)}–${fmt(cov.ask_ceiling, d)}; outside is unknown. Depth ${f.bids.length}/${f.asks.length} levels per side${f.bids.length >= 5000 ? " (deep)" : ""}; a grouped edge bucket sums only supplied levels.`))
                // Manual scroll is recorded from scroll events (not re-derived
                // from geometry at render/resize time); a section left at its
                // spread edge stays pinned there.
                for (const e of [asks, bids]) e.addEventListener("scroll", () => {
                    // Scroll events are delivered a frame later; one that only
                    // reports pin()'s own restoration (possibly read against
                    // newer geometry) or a detached section is not user intent.
                    // The marker is consumed so a later return to it counts.
                    const r = restored.get(e); restored.delete(e)
                    if (!e.isConnected || e.scrollTop === r) return
                    // A shrinking layout clamps scrollTop to the new maximum;
                    // that is not user intent, so keep the larger saved offset.
                    const max = e.scrollHeight - e.clientHeight, saved = scrolls.get(e.dataset.scroll)
                    if (saved != null && saved > max && e.scrollTop >= max - 1) return
                    const atEdge = e.dataset.scroll.endsWith(":asks") ? e.scrollHeight - e.clientHeight - e.scrollTop <= 2 : e.scrollTop <= 2
                    scrolls.set(e.dataset.scroll, atEdge ? null : e.scrollTop)
                }, { passive: true })
            }
        }
        // The container's children change only when the box set changes.
        const kids = container.children
        if (kids.length !== blocks.length || blocks.some((b, i) => kids[i] !== b)) container.replaceChildren(...blocks)
        pin()
    }

    // Default places the spread in view on both sides; keeps manual scroll.
    // Always marks the restored offset, including a browser-clamped one, so the
    // queued layout scroll event is not mistaken for user intent.
    function pin() {
        for (const e of container?.querySelectorAll?.("[data-scroll]") ?? []) {
            const saved = scrolls.get(e.dataset.scroll)
            e.scrollTop = saved != null ? saved : e.dataset.scroll.endsWith(":asks") ? e.scrollHeight : 0
            restored.set(e, e.scrollTop)
        }
    }
    // Layout changes (viewport/panel resize) keep pinned sections at the spread.
    if (container && typeof globalThis.ResizeObserver === "function") new globalThis.ResizeObserver(() => pin()).observe(container)

    // Metadata availability for the CURRENT source (option-availability UI).
    function metaAvailability() {
        if (!active() || !source) return { tick_size: "off" }
        return { tick_size: tickState ?? "loading" }
    }

    return {
        setPlugins,
        setSource,
        // The page's report of the indicator runtime's health. The panel also
        // notices a lost runtime by itself, at its next call; this tells it at
        // once, with the reason, and tells it when the runtime gave up.
        setRuntime(health) {
            runtime = { state: String(health?.state ?? "ok"), reason: health?.reason ?? null }
            // Withdraw the levels now, not at the next frame: nothing shown may
            // pass for current once the runtime that admitted it is gone.
            if (runtime.state !== "ok" && status.state !== "runtime" && (wanted.length > 0 || active())) setStatus("runtime")
            else render()
        },
        suspend,
        resume,
        metaAvailability,
        // The coordinator was restarted and knows nothing of this panel: stop the
        // Workers it planned for, then register the source and the plugins the
        // page wants now. `specs`: the page's current list when it can give one
        // (what was resolved while the runtime was down is not authoritative),
        // else the last list it asked for.
        restart(specs = wanted) {
            clearPark(); disconnect()
            for (const p of plugins.values()) host.disable(p.instance)
            plugins.clear()
            lastFrame = null
            book("source", { source: srcKey(source) })
            setPlugins(specs)
        },
        destroy() { clearPark(); disconnect(); if (viewTimer) { timers.clearTimeout(viewTimer); viewTimer = null } for (const p of plugins.values()) host.disable(p.instance); plugins.clear(); book("plugins", { list: [] }); render() },
        state: () => ({ status: { ...status }, runtime: { ...runtime }, source: source && { ...source }, epoch, connected: !!ws, generation: lastFrame?.generation ?? null, seq: lastFrame?.seq ?? null,
            tickSize: lastFrame && frameMeta(lastFrame).length ? lastFrame.tick_size : null, meta: metaAvailability(),
            plugins: [...plugins.values()].map(p => {
                const v = views.get(p.id), s = current(p)
                return { id: p.id, state: v?.fault ? (v.fatal ? "fault" : "ready") : v?.state === "starting" ? "starting" : "ready",
                    fault: v?.fault ?? null, publicCode: v?.public_code ?? null, hint: v?.hint ?? null, diag: shownDiag(p, v), missing: v?.missing ?? [], rows: s?.out?.rows?.length ?? 0, unit: s?.out?.unit ?? null,
                    view: v?.state ?? null, seq: s?.frame.seq ?? null, generation: s?.frame.generation ?? null, bestBid: s?.out?.best_bid ?? null, ageMs: v?.age_ms ?? null }
            }), counters: { ...counters }, lastInput: lastInput && { ...lastInput } }),
    }
}
