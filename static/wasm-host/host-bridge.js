// Trusted browser runtime for local cvd-wasm v1 indicator plugins: the
// Worker bridge (WasmPluginHost), the binding to the Rust coordinator, the
// per-plugin async driver, and the IndexedDB package store.
//
// Decisions are Rust's: untrusted-module policy and response fencing live in
// cvd_browser_host.wasm (`host_fence`); scheduling, readiness, coverage,
// retry/stall, admission and the accepted values (merge, precedence,
// invalidation, drop) live in cvd_browser_coordinator.wasm (sched.rs). This
// file moves bytes, owns Workers/timers/IndexedDB and forwards Rust events.
// Untrusted module parsing never runs on this thread. API: CONTRACT.md §6/§7.

// ------------------------------------------------------------ Worker bridge
export function codeError(code, message) { return Object.assign(new Error(message || code), { code }) }

const enc = new TextEncoder()
const dec = new TextDecoder()

// Host-enforced caps (mirror cvd_indicator_sdk::wasm constants; CONTRACT §3).
export const CAPS = Object.freeze({
    MAX_MODULE_BYTES: 16 << 20,
    MAX_PARAMS_BYTES: 64 << 10,
    MAX_INPUT_BYTES: 32 << 20,
    MAX_DEADLINE_MS: 60000,
    MAX_INSTANCE_ID: 2 ** 52 - 1
})
const LOAD_SCOPE = "__load"

// ------------------------------------------------------------ Fault diagnostics
// Privacy-safe, bounded fault metadata carried BESIDE the existing error code
// (`err.diag`); it never changes fault codes, timeouts or recovery. Only exact
// enums / the fixed build-ID scheme survive; no error text, file, parameter or
// market content. Untrusted (Worker-reported) fields are re-validated here.
// Build IDs: the source placeholder or an assembled 64-digit fingerprint.
const BUILD_RE = /^local-wasm-(?:27|\d{64})$/
const DIAG_ORIGINS = ["worker", "worker_error", "message_error", "deadline", "post_failed"]
const DIAG_BUCKETS = ["wasm_runtime", "wasm_compile", "wasm_link", "js"]
const DIAG_PHASES = ["load", "compute"]
const pick = (v, allowed) => allowed.includes(v) ? v : null
export function buildIdOf(url) {
    try { const v = new URL(String(url)).searchParams.get("v"); return BUILD_RE.test(v ?? "") ? v : null } catch (_) { return null }
}
/** Trusted build ID of this host-bridge module (its versioned import URL). */
export const HOST_BUILD = buildIdOf(import.meta.url)
export function sanitizeDiag(d) {
    if (!d || typeof d !== "object") return null
    const origin = pick(d.origin, DIAG_ORIGINS)
    if (!origin) return null
    return Object.freeze({
        origin, bucket: pick(d.bucket, DIAG_BUCKETS), phase: pick(d.phase, DIAG_PHASES),
        hidden: typeof d.hidden === "boolean" ? d.hidden : null,
        build: typeof d.build === "string" && BUILD_RE.test(d.build) ? d.build : null,
        workerBuild: typeof d.workerBuild === "string" && BUILD_RE.test(d.workerBuild) ? d.workerBuild : null,
    })
}
// Shared by every browser-hosted indicator (book panel + bar plugins): bind a
// host diag to the exact fault code it accompanied (re-validated, so any host
// may be passed in), plus a 12-hex content-digest PREFIX only. No loadKey,
// params, message text, paths or values ever enter the result.
export function faultDiag(d, code, digest = null) {
    const x = sanitizeDiag(d)
    if (!x || typeof code !== "string" || !/^[a-z_]{1,32}$/.test(code)) return null
    return Object.freeze({ code, ...x, digest: typeof digest === "string" && /^[0-9a-f]{12}$/.test(digest) ? digest : null })
}
/** 12-hex prefix of a known content-hash format (sha256 hex / `fnv64:<16 hex>:<len>`). */
export function shortDigest(hash) {
    const m = /^(?:([0-9a-f]{64})|fnv64:([0-9a-f]{16}):\d+)$/.exec(typeof hash === "string" ? hash : "")
    return m ? (m[1] ?? m[2]).slice(0, 12) : null
}
/** The stored diagnostic only while the CURRENT fault has its code. */
export function currentDiag(g, faultCode) {
    return g && typeof faultCode === "string" && g.code === faultCode ? g : null
}
/** Fixed-vocabulary readable text (enum words, build IDs, digest prefix). */
export function diagText(g) {
    if (!g || typeof g.origin !== "string") return ""
    const parts = [g.origin === "worker" ? "worker" : g.origin.replace("_", " "), g.bucket && g.bucket.replace("_", " "), g.phase,
        g.hidden == null ? null : g.hidden ? "hidden" : "visible", g.build && `host ${g.build}`,
        g.workerBuild && g.workerBuild !== g.build ? `worker ${g.workerBuild}` : null, g.digest && `wasm ${g.digest}`]
    return parts.filter(Boolean).join(" · ")
}
const pageHidden = () => { const h = globalThis.document?.hidden; return typeof h === "boolean" ? h : null }
const phaseOf = op => op === 0 ? "load" : "compute"
const withDiag = (err, d) => { const x = sanitizeDiag(d); if (x) err.diag = x; return err }
const withReason = (err, r) => { if (err.code === "bad_descriptor" && DESCRIPTOR_REASONS.has(r)) err.reason = r; return err }
const VALIDATE_SCOPE = "__validate"

function checkLimits(base, over) {
    const out = { ...base }
    for (const [k, v] of Object.entries(over)) {
        if (!["compile_ms", "instantiate_ms", "compute_ms"].includes(k)) throw codeError("bad_limits", `unknown limit ${k}`)
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > CAPS.MAX_DEADLINE_MS) throw codeError("bad_limits", `${k} must be a finite number in (0, ${CAPS.MAX_DEADLINE_MS}]`)
        out[k] = Math.floor(v)
    }
    return out
}

function moduleBytes(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null)
    if (!b) throw codeError("bad_module", "module must be an ArrayBuffer or Uint8Array")
    if (b.length === 0) throw codeError("bad_magic", "empty module")
    if (b.length > CAPS.MAX_MODULE_BYTES) throw codeError("module_too_large", "module exceeds 16 MiB")
    return b.slice().buffer // fresh transferable copy; caller buffer untouched
}

// Cap BEFORE encoding/structured clone. UTF-16 length <= UTF-8 byte length.
function boundedText(s, max, what) {
    if (typeof s !== "string") throw codeError("invalid_input", `${what} must be a string`)
    if (s.length > max) throw codeError("input_too_large", `${what} exceeds limit`)
    if (s.length * 3 > max && enc.encode(s).length > max) throw codeError("input_too_large", `${what} exceeds limit`)
}

export class WasmPluginHost {
    static async create(hostWasmBytes, opts = {}) {
        const { instance } = await WebAssembly.instantiate(hostWasmBytes, {})
        return new WasmPluginHost(hostWasmBytes, instance.exports, opts)
    }

    constructor(hostWasmBytes, exports, opts) {
        this.hostWasm = hostWasmBytes
        this.h = exports
        this.workerUrl = opts.workerUrl || new URL(`./plugin-worker.js${HOST_BUILD ? `?v=${HOST_BUILD}` : ""}`, import.meta.url)
        this.build = HOST_BUILD
        this.limits = checkLimits(this._call("host_limits"), opts.limits || {})
        this.instances = new Map() // instance -> rec { worker, generation, busy }
        this.waiters = new Map() // request id -> { resolve, reject, timer, rec, instance, op }
        this.dropped = 0
        this._validators = 0
    }

    _result() {
        const p = this.h.host_result_ptr(); const n = this.h.host_result_len()
        return JSON.parse(dec.decode(new Uint8Array(this.h.memory.buffer).slice(p, p + n)))
    }

    _call(fn, ...a) { const st = this.h[fn](...a); const r = this._result(); if (st !== 0) throw codeError(r.code, r.message); return r }

    // Trusted, small, host-built JSON commands only.
    _fence(cmd) {
        const b = enc.encode(JSON.stringify(cmd))
        const p = this.h.host_alloc(b.length)
        if (!p) throw codeError("bad_command", "fence command too large")
        new Uint8Array(this.h.memory.buffer).set(b, p)
        try { return this._call("host_fence", p, b.length) } finally { this.h.host_free(p, b.length) }
    }

    _settle(id, fn) {
        const w = this.waiters.get(id)
        if (!w) return
        this.waiters.delete(id); clearTimeout(w.timer)
        if (w.rec) w.rec.busy = false
        fn(w)
    }

    _send(rec, instance, msg, scopeKey, revision, op, ms, transfer) {
        if (this.instances.get(instance) !== rec) return Promise.reject(codeError("stale", "instance is not running"))
        if (rec.busy) return Promise.reject(codeError("busy", "a request is already in flight for this instance"))
        let issued
        try { issued = this._fence({ cmd: "issue", instance, scope_key: scopeKey, revision, op }) } catch (e) { return Promise.reject(e) }
        const { id, generation } = issued
        return new Promise((resolve, reject) => {
            const t0 = Date.now()
            const timer = setTimeout(() => {
                // Bound to this exact request AND worker incarnation.
                if (!this.waiters.has(id) || this.instances.get(instance) !== rec) return
                // Privacy-safe lifecycle diagnostic (no plugin/market content):
                // `lateMs` = how late this timer callback ran. Alone it does NOT
                // prove Safari suspension (queue load or clock changes also delay it).
                const elapsedMs = Date.now() - t0
                this.lastDeadline = { op, limitMs: ms, elapsedMs, lateMs: elapsedMs - ms, hidden: globalThis.document?.hidden ?? null }
                this._kill(instance, rec, "deadline", { origin: "deadline", phase: phaseOf(op) })
            }, ms)
            rec.busy = true
            this.waiters.set(id, { resolve, reject, timer, rec, instance, op })
            try {
                rec.worker.postMessage({ ...msg, id, instance, generation, scopeKey, revision, op }, transfer || [])
            } catch (e) {
                this._kill(instance, rec, "post_failed", { origin: "post_failed", phase: phaseOf(op) }) // rejects this waiter with `post_failed`
            }
        })
    }

    _onMessage(rec, instance, m) {
        try {
            if (!m || typeof m !== "object" || !Number.isSafeInteger(m.id)) { this.dropped++; return }
            const w = this.waiters.get(m.id)
            // Originating worker incarnation is checked BEFORE the Rust fence consumes anything.
            if (!w || w.rec !== rec || this.instances.get(instance) !== rec || m.instance !== instance) { this.dropped++; return }
            if (typeof m.type !== "string" || typeof m.scopeKey !== "string" || !Number.isSafeInteger(m.revision) || !Number.isSafeInteger(m.generation)) { this.dropped++; return }
            const v = this._fence({ cmd: "accept", response: { id: m.id, instance, generation: m.generation, kind: m.type, scope_key: m.scopeKey, revision: m.revision } })
            if (v.verdict !== "accepted") { this.dropped++; return }
            if (m.type === "error") {
                const fatal = m.fatal !== false || w.op === 0 // a failed load/validate leaves no instance behind
                const wd = m.diag && typeof m.diag === "object" ? m.diag : {}
                const diag = { origin: "worker", bucket: wd.bucket, phase: phaseOf(w.op), hidden: pageHidden(), build: this.build, workerBuild: wd.build }
                this._settle(m.id, (x) => x.reject(withReason(withDiag(codeError(String(m.code), String(m.message)), diag), m.reason)))
                if (fatal) this._kill(instance, rec, null)
            } else this._settle(m.id, (x) => x.resolve(m))
        } catch (_) { this.dropped++ }
    }

    // Terminate exactly `rec` (no-op if already replaced) and settle its waiters.
    _kill(instance, rec, code, diag = null) {
        if (this.instances.get(instance) !== rec) return
        try { rec.worker.terminate() } catch (_) {}
        this.instances.delete(instance)
        try { this._fence({ cmd: "retire", instance }) } catch (_) {}
        for (const [id, w] of [...this.waiters]) {
            if (w.rec === rec) this._settle(id, (x) => x.reject(diag
                ? withDiag(codeError(code || "terminated"), { ...diag, phase: diag.phase ?? phaseOf(x.op), hidden: pageHidden(), build: this.build })
                : codeError(code || "terminated")))
        }
    }

    _spawn(instance) {
        const { generation } = this._fence({ cmd: "start", instance })
        let worker
        try { worker = new Worker(this.workerUrl) } catch (e) { this._fence({ cmd: "retire", instance }); throw codeError("worker_failed", String(e && e.message)) }
        const rec = { worker, generation, busy: false }
        this.instances.set(instance, rec)
        worker.onmessage = (ev) => this._onMessage(rec, instance, ev.data)
        worker.onmessageerror = () => this._kill(instance, rec, "trap", { origin: "message_error" })
        worker.onerror = (ev) => { if (ev && ev.preventDefault) ev.preventDefault(); this._kill(instance, rec, "trap", { origin: "worker_error" }) }
        return rec
    }

    /** Bounded policy validation of an untrusted module in a one-shot terminable Worker. Resolves to the ModuleReport. */
    async validateModule(bytes) {
        const buf = moduleBytes(bytes)
        const instance = CAPS.MAX_INSTANCE_ID + 1 + (this._validators++) // private id space
        const rec = this._spawn(instance)
        try {
            const m = await this._send(rec, instance, { type: "validate", hostWasm: this.hostWasm, pluginWasm: buf }, VALIDATE_SCOPE, 0, 0, this.limits.compile_ms, [buf])
            return m.report
        } finally { this._kill(instance, rec, "done") }
    }

    /** Start a Worker which validates (Rust, before compile), instantiates, describes and creates. Replaces any previous incarnation. */
    async load(instance, pluginBytes, params = "{}") {
        if (!Number.isSafeInteger(instance) || instance < 0 || instance > CAPS.MAX_INSTANCE_ID) throw codeError("invalid_input", "bad instance id")
        const buf = moduleBytes(pluginBytes)
        boundedText(params, CAPS.MAX_PARAMS_BYTES, "params")
        const old = this.instances.get(instance)
        if (old) this._kill(instance, old, "replaced")
        const rec = this._spawn(instance)
        let m
        try {
            m = await this._send(rec, instance, { type: "load", hostWasm: this.hostWasm, pluginWasm: buf, params }, LOAD_SCOPE, 0, 0,
                this.limits.compile_ms + this.limits.instantiate_ms, [buf])
        } catch (e) {
            // ANY failure after spawn (admission/quota, postMessage, worker error,
            // deadline) retires exactly this incarnation; no-op if already replaced.
            this._kill(instance, rec, (e && e.code) || "load_failed")
            throw e
        }
        return { generation: rec.generation, descriptor: m.descriptor }
    }

    /** op: 1 history, 2 live_init, 3 live_update, 4 book (order_book plugins only), 5 book_update (order_book plugins with context.book_delta, after a successful 4/5); body: request JSON string. One request in flight per instance (else `busy`). Resolves to validated Output JSON text. */
    async compute(instance, scopeKey, revision, op, body) {
        const rec = this.instances.get(instance)
        if (!rec) throw codeError("stale", "instance is not running")
        if (typeof scopeKey !== "string" || scopeKey.startsWith("__") || !Number.isSafeInteger(revision) || revision < 0) throw codeError("invalid_input", "bad scope/revision")
        if (![1, 2, 3, 4, 5].includes(op)) throw codeError("invalid_input", "unknown operation")
        boundedText(body, CAPS.MAX_INPUT_BYTES, "body")
        const m = await this._send(rec, instance, { type: "compute", body }, scopeKey, revision, op, this.limits.compute_ms)
        return m.output
    }

    /**
      * Scope/revision changed. Every outstanding compute of `instance` for another
      * scope/revision is rejected NOW with `superseded`. Because a dropped request
      * is by construction the one executing (or queued) in that Worker, the
      * concrete Worker incarnation is TERMINATED at once (physical cancellation:
      * no untrusted code keeps running, no later request is needed as a watchdog)
      * and the instance is retired: its live state is gone. The caller MUST
      * `load()` again (and re-send LiveInit) before computing on `instance`.
      * Idle supersede (nothing dropped) only advances the fence; the instance is
      * kept. Returns the number of cancelled requests.
      */
    supersede(instance, scopeKey, revision) {
        const { dropped } = this._fence({ cmd: "supersede", instance, scope_key: scopeKey, revision })
        const recs = new Set()
        for (const id of dropped) { const w = this.waiters.get(id); if (w) recs.add(w.rec) }
        for (const id of dropped) this._settle(id, (w) => w.reject(codeError("superseded")))
        for (const rec of recs) this._kill(instance, rec, "superseded")
        return dropped.length
    }

    /** Disable: terminate the Worker, reject pending work; late results are rejected by the fence. */
    disable(instance) { const rec = this.instances.get(instance); if (rec) this._kill(instance, rec, "disabled") }

    stats() {
        let timers = 0; for (const w of this.waiters.values()) if (w.timer) timers++
        return Object.assign(this._fence({ cmd: "stats" }), { dropped: this.dropped, running: this.instances.size, waiters: this.waiters.size, timers, lastDeadline: this.lastDeadline ?? null })
    }
}

// ------------------------------------------------------------ Rust coordinator binding
// `bar.quality` is display-only metadata the coordinator never reads. Drop just
// that key from the wire copy; the caller's (possibly frozen) bars are untouched.
const wireBars = bars => Array.isArray(bars) ? bars.map(bar => {
    if (!bar || typeof bar !== "object" || !Object.hasOwn(bar, "quality")) return bar
    const { quality: _, ...rest } = bar
    return rest
}) : bars
// Same object with `keys` holding wire bars (key order and absent keys kept).
const withWireBars = (o, ...keys) => {
    const out = { ...o }
    for (const k of keys) if (Object.hasOwn(out, k)) out[k] = wireBars(out[k])
    return out
}

// The coordinator is one failure domain of its own. A trap (out of memory,
// `unreachable`, a bad memory access) or an unreadable reply means this instance
// can no longer be trusted: it is dropped at once and never called again. Callers
// then get `coordinator_down`, never the raw trap, so indicator trouble cannot be
// mistaken for a network or history error. `restart()` starts a new, empty
// instance; whoever drives the coordinator replays its plugins and demand.
export const COORDINATOR_DOWN = "coordinator_down"
export const isCoordinatorDown = error => error?.code === COORDINATOR_DOWN
const coordinatorDown = cause => Object.assign(new Error("indicator runtime is not running"), { code: COORDINATOR_DOWN, cause })

export async function createCoordinator(bytes) {
    // Only the compiled module is kept for restarts, never the first
    // instantiation result: that would keep the first instance and its memory
    // reachable for as long as the page lives, failed or not.
    let x, module
    { const first = await WebAssembly.instantiate(bytes, {}); x = first.instance.exports; module = first.module ?? bytes }
    const start = async () => { const r = await WebAssembly.instantiate(module, {}); return (r.instance ?? r).exports }
    let generation = 1            // bumped by every restart: fences replies and tokens of older instances
    let restarting = null
    const downListeners = new Set()
    const enc = new TextEncoder(), dec = new TextDecoder()
    // Boundary accounting (calls, JS->Rust and Rust->JS bytes) for measurement.
    const stats = { calls: 0, bytesIn: 0, bytesOut: 0 }
    // `raw` (a Worker's JSON output frame) is appended after one newline and
    // parsed once in Rust: never re-encoded as a string inside the command.
    function call(cmd, raw = null) {
        if (!x) throw coordinatorDown()
        let status, out
        try {
            const input = enc.encode(raw == null ? JSON.stringify(cmd) : `${JSON.stringify(cmd)}\n${raw}`)
            const p = x.coord_alloc(input.length)
            new Uint8Array(x.memory.buffer, p, input.length).set(input)
            status = x.coord_call(p, input.length)
            x.coord_free(p, input.length)
            const len = x.coord_result_len()
            stats.calls++; stats.bytesIn += input.length; stats.bytesOut += len
            out = JSON.parse(dec.decode(new Uint8Array(x.memory.buffer, x.coord_result_ptr(), len)))
        } catch (error) {
            x = null
            for (const listener of [...downListeners]) { try { listener(error) } catch (_) {} }
            throw coordinatorDown(error)
        }
        if (status !== 0) throw Object.assign(new Error(out.message || out.code), { code: out.code })
        return out
    }
    // Idempotent while running; concurrent callers share one start.
    function restart() {
        if (x) return Promise.resolve(generation)
        restarting ??= (async () => {
            try { x = await start(); generation += 1; return generation }
            finally { restarting = null }
        })()
        return restarting
    }
    return {
        // Rust-owned scheduling/result authority (crates/browser-coordinator/src/sched.rs).
        plugins: list => call({ cmd: "plugins", list }),
        // Order-book planning/admission (crates/browser-coordinator/src/book.rs).
        book: (cmd, args = {}) => call({ ...args, cmd: `book_${cmd}` }),
        clearFault: plugin => call({ cmd: "clear_fault", plugin }),
        demand: d => call({ cmd: "demand", ...withWireBars(d, "bars", "tail") }),
        superseded: plugin => call({ cmd: "superseded", plugin }),
        // Broker response for an opt-in period boundary lookup (page or null).
        periodDone: (plugin, token, page) => call({ cmd: "period_done", plugin, token, page: page ? withWireBars(page, "bars") : null }),
        next: plugin => call({ cmd: "next", plugin }),
        done: (plugin, token, error = null, descriptor = undefined) => call({ cmd: "done", plugin, token, ...(error ? { error } : {}), ...(descriptor !== undefined ? { descriptor } : {}) }),
        // Successful compute: the output frame crosses once, merged in Rust.
        doneOutput: (plugin, token, raw) => call({ cmd: "done", plugin, token }, String(raw)),
        invalidate: times => call({ cmd: "invalidate", times }),
        dropValues: plugin => call({ cmd: "drop_values", plugin }),
        presentationFault: plugin => call({ cmd: "presentation_fault", plugin }),
        stats: () => ({ ...stats }),
        pending: plugin => call({ cmd: "pending", plugin }),
        idle: () => call({ cmd: "idle" }),
        inspect: plugin => call({ cmd: "inspect", plugin }),
        running: () => call({ cmd: "running" }),
        // Descriptor/params approval (SDK Descriptor::validate + resolve_params)
        // at restore/import/replace (lenient) and form edit (strict) boundaries.
        approve: (descriptor, params, strict = false) => call({ cmd: "approve", descriptor, params: params ?? null, strict: !!strict }),
        // Failure domain (see above).
        down: () => !x,
        generation: () => generation,
        restart,
        onDown: listener => { downListeners.add(listener); return () => downListeners.delete(listener) },
    }
}

// ------------------------------------------------------------ Worker driver
// Thin async Worker I/O driver for local indicator plugins.
//
// Every scheduling and result-authority decision lives in the trusted Rust
// coordinator (crates/browser-coordinator/src/sched.rs): readiness, history
// vs live, bounded older pages, warm-up coverage, invalid-window fail-closed,
// bounded live reinit -> stalled, reload vs fault, retire/epoch fencing of
// success AND failure, admission (scope/basis fence + stale_from) and the
// accepted values themselves (merge/precedence/invalidation; each event
// carries a batched `view` diff for the app's read-only projection).
// This file only asks `next`, performs that one Worker call, reports `done`
// (with the raw output frame, once), and forwards the coordinator's events
// to the app callbacks. Each plugin has its own loop, bounded per slice with
// a scheduled continuation. A throwing app callback is a presentation
// failure (NOT a WASM trap): the coordinator faults that plugin truthfully.
//
// Coordinator failure (`coordinator_down`) is contained here. No method of the
// returned driver throws it: each answers as "no indicators right now", so the
// price chart, history and realtime paths of the app carry on. The driver stops
// every Worker of the lost instance, withdraws all values (a stale indicator is
// worse than none), then restarts the coordinator and replays plugins and demand.
// A failure that comes back within RECOVERY.windowMs is not retried again: the
// page stays price-only until `recover()` (a person asked). An unknown runtime
// failure is never blamed on whichever plugin happened to be running, and the
// installed set, parameters and enabled choices are left exactly as they were.

const SLICE = 8

// Period lookup retry backoff (per key): an unavailable lookup is answered
// locally (no network) until the cooldown passes, even if demands arrive fast.
const PERIOD_BACKOFF_MS = [1000, 2000, 5000, 15000, 30000]
// Automatic restarts allowed per window before the runtime stays stopped.
const RECOVERY = Object.freeze({ delayMs: 250, windowMs: 120000, maxAuto: 1 })

export function createLocalCompute({ host, coord, onResult, onStatus, onInvalid, onView, onRuntime = null, onRecovered = null, fetchPeriod = null, log = () => {}, schedule = f => setTimeout(f, 0), now = () => Date.now(),
    recovery = RECOVERY, later = (f, ms) => setTimeout(f, ms) }) {
    const io = new Map()          // id -> { bytes, params, loadKey, digest } (Worker inputs + diag identity)
    // Coordinator failure domain. `health.state`: ok | recovering | stopped.
    const down = () => coord.down?.() === true
    const generation = () => coord.generation?.() ?? 0
    // A coordinator call that may find it down (or bring it down): `fallback` then.
    const safe = (f, fallback) => { if (down()) return fallback; try { return f() } catch (error) { if (isCoordinatorDown(error)) return fallback; throw error } }
    let health = { state: "ok", failures: 0, reason: null }
    const failedAt = []           // times of recent failures (within recovery.windowMs)
    const instances = new Set()   // Worker instances issued by the current coordinator
    function setHealth(state, reason = health.reason) {
        health = { state, failures: failedAt.length, reason }
        try { onRuntime?.({ ...health }) } catch (error) { log("indicator runtime callback failed", null, error) }
    }
    // Per-plugin fault diagnostic (shared faultDiag). Bound ONLY when the
    // coordinator admits a fault from that very completion (its status event
    // with the same code); dropped on any other status (recovery/reload),
    // clearFault, membership/loadKey/content change, and read back only while
    // the current fault has its code. Never logged.
    const diags = new Map()       // id -> frozen faultDiag
    const running = new Set()
    const busy = new Map()        // id -> instance with a Worker call in flight (this driver only)
    // Page lifecycle (tab hidden/pagehide): Safari suspends the page/Worker but
    // the controlling-thread deadline timer keeps wall time, so an in-flight
    // call can be reported `deadline` on return although nothing hung. While
    // suspended no Worker work is issued; in-flight work is physically
    // cancelled (`host.disable` terminates that exact incarnation -> `disabled`,
    // an existing Rust RELOAD code, never a fault). resume() rebuilds from the
    // latest demand. Active-page deadlines are unchanged.
    let suspended = false
    let sent = null               // {scopeKey, historyRevision, len} of the last accepted demand
    // Opt-in period lookups (see coordinator `period` act). One shared request
    // per (scope, history basis, time) across plugins (no stampede); aborted
    // when that basis becomes obsolete (scope/history change, suspend, no
    // plugins). `fetchPeriod(scope, time, signal)` resolves an admitted page
    // or `{unavailable}` and is itself time-bounded (body read included).
    const periodFlights = new Map()   // key -> { basis, ctl, promise }
    const periodCool = new Map()      // key -> { until, n }
    const periodBasis = (scopeKey, hrev) => `${scopeKey}\u0000${hrev}`
    function abortPeriods(keep = null) {
        for (const [k, f] of periodFlights) if (f.basis !== keep) { f.ctl.abort(); periodFlights.delete(k) }
        for (const k of periodCool.keys()) if (keep === null || !k.startsWith(keep + "\u0000")) periodCool.delete(k)
    }
    function periodLookup(a) {
        const basis = periodBasis(a.scope_key, a.history_revision)
        const key = `${basis}\u0000${a.time}`
        const cool = periodCool.get(key)
        if (cool && now() < cool.until) return Promise.resolve({ unavailable: "backoff" })
        let f = periodFlights.get(key)
        if (!f) {
            const ctl = new AbortController()
            const promise = (async () => {
                let page
                try { page = await fetchPeriod(a.scope, a.time, ctl.signal) }
                catch (_) { page = ctl.signal.aborted ? { aborted: true } : { unavailable: "error" } }
                if (ctl.signal.aborted) page = { aborted: true }
                if (periodFlights.get(key)?.ctl === ctl) periodFlights.delete(key)
                if (page?.aborted) return page
                if (!page || page.unavailable !== undefined) {
                    const n = Math.min((periodCool.get(key)?.n ?? -1) + 1, PERIOD_BACKOFF_MS.length - 1)
                    periodCool.set(key, { until: now() + PERIOD_BACKOFF_MS[n], n })
                } else periodCool.delete(key)
                return page ?? { unavailable: "empty" }
            })()
            f = { basis, ctl, promise }
            periodFlights.set(key, f)
        }
        return f.promise
    }

    const wantOf = w => ({ scopeKey: w.scope_key, revision: w.revision, historyRevision: w.history_revision, mode: w.mode })
    // Deliver every event; a callback exception never interrupts the rest
    // (the coordinator already committed them). Returns the first error.
    function emit(events, cand = null) {
        let failed = null
        for (const e of events ?? []) {
            if (e.ev === "status") {
                const g = e.state === "fault" && cand && cand.id === e.id ? faultDiag(cand.diag, e.code, io.get(e.id)?.digest) : null
                if (g && cand.code === e.code) diags.set(e.id, g); else diags.delete(e.id)
            }
            try {
                if (e.ev === "status") onStatus?.(e.id, { state: e.state, code: e.code, ...(e.coverage !== undefined ? { coverage: e.coverage } : {}), ...(e.needBefore !== undefined ? { needBefore: e.needBefore } : {}) })
                else if (e.ev === "disable") { try { host.disable(e.inst) } catch (_) {} }
                else if (e.ev === "view") onView?.(e.id, e.view)
                else if (e.ev === "invalid") onInvalid?.(e.id, e.want.mode, wantOf(e.want), { from: e.from ?? -Infinity, to: e.to ?? Infinity, reason: e.reason }, e.view)
                else if (e.ev === "result") onResult(e.id, e.want.mode, e.view, wantOf(e.want), {
                    kind: e.kind, op: e.op, touched: e.touched, older: e.older, coverage: e.coverage, needBefore: e.need_before,
                    rangeFrom: e.range_from, rangeTo: e.range_to, staleFrom: e.stale_from ?? Infinity,
                })
                else if (e.ev === "log") log(e.msg, e.id, e.code)
            } catch (error) { failed ??= { id: e.id, error } }
        }
        return failed
    }
    // Bounded presentation failure: fault the affected plugin (values dropped,
    // Worker released, no autorestart); a second callback failure is only logged.
    function presentationFailed(f) {
        log("local plugin presentation error", f.id, f.error)
        if (f.id == null) return
        const again = safe(() => emit(coord.presentationFault(f.id).events), null)
        if (again) log("local plugin presentation error", again.id, again.error)
    }
    const code = error => String(error?.code ?? "trap")

    // The coordinator instance is gone (it reported this from inside a call).
    // Runs synchronously, before that call returns to its caller.
    function coordinatorLost(error) {
        log("indicator runtime failed", null, String(error?.message ?? error))
        sent = null
        abortPeriods()
        diags.clear()
        for (const inst of instances) { try { host.disable(inst) } catch (_) {} }
        instances.clear()
        const t = now()
        failedAt.push(t)
        while (failedAt.length && t - failedAt[0] > recovery.windowMs) failedAt.shift()
        const reason = String(error?.name ?? "runtime failure")
        // Nothing computed by the lost instance may stay on screen as current.
        try { onView?.(null, { clear: true }) } catch (e) { log("local plugin presentation error", null, e) }
        if (failedAt.length > recovery.maxAuto) { setHealth("stopped", reason); return }
        setHealth("recovering", reason)
        later(() => restart(), recovery.delayMs)
    }
    coord.onDown?.(coordinatorLost)

    // Start a fresh coordinator and replay what the app last asked for.
    let restarting = false
    async function restart() {
        if (restarting || health.state === "ok") return
        restarting = true
        try {
            await coord.restart()
            // Recent failures stay counted for recovery.windowMs: a repeat stops the runtime.
            setHealth("ok", null)
            const f = safe(() => emit(coord.plugins([...io].map(([id, p]) => ({ id, load_key: p.loadKey }))).events), null)
            if (f) presentationFailed(f)
            if (!down()) { try { onRecovered?.() } catch (error) { log("indicator runtime callback failed", null, error) } }
            kickAll()
        } catch (error) {
            if (!isCoordinatorDown(error)) { log("indicator runtime restart failed", null, error); failedAt.push(now()); setHealth("stopped", String(error?.name ?? "restart failed")) }
        } finally { restarting = false }
    }
    // A person asked for another try: the automatic limit starts over.
    function recover() {
        if (health.state === "ok" || restarting) return
        failedAt.length = 0
        setHealth("recovering")
        return restart()
    }

    async function run(id) {
        if (running.has(id) || down()) return
        running.add(id)
        // Completions of an older coordinator instance are never reported to a newer one.
        const gen = generation()
        const current = () => generation() === gen && !down()
        try {
            for (let i = 0; i < SLICE && io.has(id) && !suspended; i++) {
                const a = coord.next(id)
                const fa = emit(a.events)
                if (fa) { presentationFailed(fa); break }   // fault also clears any installed inflight token
                if (a.act === "idle") break
                if (a.act === "again") continue
                let r
                if (a.act === "period") {
                    // Exact scoped canonical bar at period start - 1 (Rust validates).
                    const page = fetchPeriod ? await periodLookup(a) : { unavailable: "no_fetch" }
                    if (!current()) break
                    r = coord.periodDone(id, a.token, page)
                    const fp = emit(r.events)
                    if (fp) { presentationFailed(fp); break }
                    if (!r.more) break
                    continue
                }
                busy.set(id, a.inst)
                instances.add(a.inst)
                let cand = null
                if (a.act === "load") {
                    const p = io.get(id)
                    let descriptor = null, failure = null
                    try { ({ descriptor } = await host.load(a.inst, p.bytes, JSON.stringify(p.params ?? {}))) } catch (error) { failure = code(error); cand = { id, code: failure, diag: error?.diag } }
                    if (!current()) break
                    r = failure ? coord.done(id, a.token, failure) : coord.done(id, a.token, null, descriptor)
                } else {
                    let raw = null, failure = null
                    try { raw = await host.compute(a.inst, a.scope_key, a.revision, a.op, a.body) } catch (error) { failure = code(error); cand = { id, code: failure, diag: error?.diag } }
                    if (!current()) break
                    r = failure ? coord.done(id, a.token, failure) : coord.doneOutput(id, a.token, raw)
                }
                busy.delete(id)
                const fr = emit(r.events, cand)
                if (fr) { presentationFailed(fr); break }
                if (!r.more) break
            }
        } catch (error) { if (!isCoordinatorDown(error)) log("local plugin driver error", id, error) }
        finally { running.delete(id); busy.delete(id) }
        if (!suspended && io.has(id) && safe(() => coord.pending(id), false)) schedule(() => run(id))
    }
    function kickAll() { if (!suspended && !down()) for (const id of io.keys()) run(id) }

    function suspend() {
        if (suspended) return
        suspended = true
        abortPeriods()
        for (const [id, inst] of [...busy]) {
            log("local plugin in-flight call cancelled (page hidden)", id, "suspended")
            try { host.disable(inst) } catch (_) {}
        }
    }
    function resume() {
        if (!suspended) return
        suspended = false
        kickAll()
    }

    function setPlugins(list) {
        for (const id of [...io.keys()]) if (!list.some(p => p.id === id)) { io.delete(id); diags.delete(id) }
        if (!list.length) abortPeriods()
        for (const p of list) {
            const prev = io.get(p.id), digest = shortDigest(p.digest)
            if (!prev || prev.loadKey !== p.loadKey || prev.digest !== digest) diags.delete(p.id)
            // Re-inserted, so `io` is always in the page's latest order: a restart
            // replays it, and that order is the value budget's admission priority.
            io.delete(p.id)
            io.set(p.id, { bytes: p.bytes, params: p.params, loadKey: p.loadKey, digest })
        }
        // While the runtime is down the set is only remembered; restart replays it.
        const f = safe(() => emit(coord.plugins(list.map(p => ({ id: p.id, load_key: p.loadKey }))).events), null)
        if (f) presentationFailed(f)
        kickAll()
    }

    // Bars transport. `stablePrefix: true` is the caller's contract that, for
    // the same scope + history basis, rows before the previously ACCEPTED last
    // row are unchanged and the array never shrinks (only the last row may be
    // replaced and rows appended). Then only the suffix from that last row is
    // sent (conservative: it may repeat one unchanged row); Rust patches its
    // mirror by time, or asks for the full cache. An optional `changedFrom`
    // index widens that suffix to earlier rows the caller replaced in place
    // at the same times (sparse interior correction, same history basis).
    // Anything else (no opt-in,
    // new basis, shrink, uncertain prior demand) sends the full cache. Only
    // scalars of the last accepted demand are kept (no bar snapshot).
    function setDemand(next) {
        const base = { scope: next.scope, scope_key: next.scopeKey, revision: next.revision, history_revision: next.historyRevision,
            exhausted: !!next.exhausted, want_from_index: next.wantFromIndex ?? 0, want_to_index: next.wantToIndex ?? next.bars.length,
            older_ranges: (next.olderRanges ?? []).map(r => ({ from_index: r.fromIndex, to_index: r.toIndex, from: r.from, to: r.to })),
            invalid_times: next.invalidTimes ?? [] }
        const prior = sent, bars = next.bars
        // A lookup of another scope/history basis is obsolete: abort it so the
        // plugin's driver is not held behind it (same-basis ticks keep it).
        abortPeriods(periodBasis(next.scopeKey, next.historyRevision))
        sent = null   // uncertain until a demand is accepted: a throw below forces full next time
        if (down()) return   // replayed in full by the app once the runtime is back
        try { publishDemand(next, base, prior, bars) } catch (error) { if (!isCoordinatorDown(error)) throw error }
    }
    function publishDemand(next, base, prior, bars) {
        let r = null
        if (next.stablePrefix === true && prior && prior.scopeKey === next.scopeKey &&
            prior.historyRevision === next.historyRevision && bars.length >= prior.len) {
            const from = Number.isSafeInteger(next.changedFrom) && next.changedFrom >= 0 ? next.changedFrom : Infinity
            r = coord.demand({ ...base, tail: bars.slice(Math.max(0, Math.min(prior.len - 1, from))), len: bars.length })
        }
        if (!r || r.need_full) r = coord.demand({ ...base, bars })
        // Only an accepted reply is a checkpoint (a full demand can still answer need_full).
        if (!r.need_full) sent = { scopeKey: next.scopeKey, historyRevision: next.historyRevision, len: bars.length }
        if (r.view?.clear) onView?.(null, r.view)
        // The cache size decides the value budget: indicators paused or resumed by this demand.
        const f = emit(r.events)
        if (f) presentationFailed(f)
        for (const s of r.supersede ?? []) {
            try { if (host.supersede(s.inst, next.scopeKey, next.revision) > 0) coord.superseded(s.id) } catch (_) { coord.superseded(s.id) }
        }
        kickAll()
    }

    const inspect = id => safe(() => coord.inspect(id), null)
    return {
        setPlugins, setDemand, suspend, resume,
        suspended: () => suspended,
        // Coordinator failure domain: `{ state: ok | recovering | stopped, failures, reason }`.
        health: () => ({ ...health }),
        recover,
        clearFault: id => { diags.delete(id); return safe(() => coord.clearFault(id), undefined) },
        // Diagnostic of the CURRENT fault only (same code), else null.
        diag: id => { const g = currentDiag(diags.get(id), inspect(id)?.fault?.code); if (!g) diags.delete(id); return g },
        // Synchronous invalidation before a canonical bar changes: returns the
        // view diff the caller must apply before any stale write/readout.
        // With the runtime down every value is already withdrawn: nothing to do.
        invalidate: times => safe(() => coord.invalidate(times), null),
        dropValues: id => safe(() => coord.dropValues(id).view, null),
        stats: () => coord.stats(),
        runtime: id => { const r = inspect(id); if (!r) return undefined; r.olderCov = new Map(Object.entries(r.olderCov ?? {})); return r },
        fault: id => inspect(id)?.fault ?? null,
        running: () => safe(() => coord.running(), []),
        idle: () => running.size === 0 && (health.state !== "ok" || safe(() => coord.idle(), true)),
        ops: id => ({ ...(inspect(id)?.ops ?? { 2: 0, 3: 0 }) }),
    }
}

// ------------------------------------------------------------ Local plugin packages
// Local (browser-only) indicator plugin packages: pure helpers + IndexedDB
// persistence. Every visitor imports their own .wasm; nothing is uploaded and
// no plugin id/author is special. The module bytes are untrusted and are only
// ever handed to the trusted Worker bridge (WasmPluginHost above),
// which validates them in Rust BEFORE compile (CONTRACT.md §2/§6).
//
// Record (one per descriptor id):
//   { id, version, name, sha256, size, fileName, bytes: ArrayBuffer,
//     descriptor, params: {key: value}, enabled: bool, importedAt }

const DB_NAME = "cvd-local-plugins"
const DB_STORE = "plugins"
const MAX_LOCAL_PLUGINS = 32

// DOM-to-value coercion only (checkbox -> boolean, select -> string, number
// field -> number; blank/non-numeric -> null). Kind/range/option/safe-integer
// approval is the coordinator's `approve` (SDK resolve_params), never here.
export function parseParamInput(spec, text) {
    if (spec.type === "bool") return text === true || text === "true"
    if (spec.type === "choice" || spec.type === "color") return String(text)
    const v = String(text).trim() === "" ? NaN : Number(text)
    return Number.isFinite(v) ? v : null
}

// Pre-read file checks (name/size). Bytes are checked again by the bridge.
export function checkImportFile(file) {
    if (!file || typeof file.name !== "string") throw codeError("bad_module", "no file selected")
    if (!/\.wasm$/i.test(file.name)) throw codeError("bad_file_type", "only .wasm files can be imported")
    if (!(file.size > 0)) throw codeError("bad_magic", "empty file")
    if (file.size > CAPS.MAX_MODULE_BYTES) throw codeError("module_too_large", "module exceeds 16 MiB")
}

// Decide what an import does relative to existing records (pure).
//   -> { action: "add" | "replace" | "same", previous? }
export function classifyImport(records, candidate) {
    const previous = records.find(r => r.id === candidate.id)
    if (!previous) {
        if (records.length >= MAX_LOCAL_PLUGINS) throw codeError("resource_limit", `at most ${MAX_LOCAL_PLUGINS} local plugins`)
        return { action: "add" }
    }
    if (previous.sha256 === candidate.sha256) return { action: "same", previous }
    return { action: "replace", previous }
}

// Content identity for duplicate/replace decisions (not a security control).
// crypto.subtle exists only in secure contexts (https/localhost); a plain
// http LAN deployment falls back to a 64-bit FNV-1a digest, and callers
// confirm "same" by full byte comparison.
export async function sha256Hex(bytes) {
    if (globalThis.crypto?.subtle) {
        const digest = await crypto.subtle.digest("SHA-256", bytes)
        return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("")
    }
    return fnv64Hex(bytes)
}

// Plain-HTTP fallback: 64-bit FNV-1a on two 32-bit halves (no BigInt per
// byte), yielding to the event loop every `chunk` bytes so a 16 MiB module
// never blocks the UI thread for one long task.
export async function fnv64Hex(bytes, { chunk = 1 << 20, yieldFn = () => new Promise(r => setTimeout(r, 0)) } = {}) {
    const view = new Uint8Array(bytes)
    let hi = 0xcbf29ce4, lo = 0x84222325
    for (let start = 0; start < view.length; start += chunk) {
        const end = Math.min(view.length, start + chunk)
        for (let i = start; i < end; i++) {
            lo = (lo ^ view[i]) >>> 0
            // (hi,lo) * 0x100000001b3 mod 2^64 = (hi,lo)*0x1b3 + (lo<<40)
            const p = lo * 0x1b3 // < 2^41: exact in a double
            hi = (Math.imul(hi, 0x1b3) + Math.floor(p / 0x100000000) + (lo << 8)) >>> 0
            lo = p % 0x100000000
        }
        if (end < view.length) await yieldFn()
    }
    return `fnv64:${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}:${view.length}`
}

// Restored IndexedDB record shape/identity check (fail closed: a corrupted or
// foreign record is skipped and reported, never half-loaded).
export function validRecord(r) {
    if (!r || typeof r !== "object") return false
    if (typeof r.id !== "string" || !r.id || r.id.length > 128) return false
    if (!(r.bytes instanceof ArrayBuffer) || r.bytes.byteLength === 0 || r.bytes.byteLength > CAPS.MAX_MODULE_BYTES) return false
    if (typeof r.size === "number" && r.size !== r.bytes.byteLength) return false
    if (!r.descriptor || typeof r.descriptor !== "object" || r.descriptor.id !== r.id) return false
    if (typeof r.sha256 !== "string" || !r.sha256) return false
    if (typeof r.enabled !== "boolean") return false
    if (!Number.isFinite(r.importedAt)) return false
    return true
}

export function sameBytes(a, b) {
    if (!(a instanceof ArrayBuffer) || !(b instanceof ArrayBuffer) || a.byteLength !== b.byteLength) return false
    const x = new Uint8Array(a), y = new Uint8Array(b)
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false
    return true
}

// Human-readable, fixed error texts (plugin-supplied messages are never shown
// verbatim; only the bridge/host public code).
const IMPORT_MESSAGES = {
    bad_file_type: "only .wasm files can be imported", bad_module: "not a WebAssembly module", bad_magic: "not a WebAssembly module", malformed_module: "malformed WebAssembly",
    module_too_large: "module exceeds 16 MiB", forbidden_import: "module imports host functions (not allowed)",
    forbidden_start: "module has a start function (not allowed)", bad_memory: "memory declaration not allowed",
    bad_table: "table declaration not allowed", resource_limit: "module exceeds resource limits",
    unsupported_feature: "unsupported WebAssembly feature", missing_export: "not a cvd-wasm v1 plugin (missing export)",
    bad_signature: "not a cvd-wasm v1 plugin (bad export signature)", unexpected_export: "module exports unexpected symbols",
    abi_mismatch: "incompatible plugin ABI version", bad_descriptor: "invalid plugin descriptor", deadline: "plugin timed out",
    trap: "plugin crashed", plugin_error: "plugin rejected its parameters", invalid_descriptor: "descriptor not displayable",
    coordinator_down: "indicator runtime is restarting; try again in a moment",
    storage: "browser storage unavailable", replace_params: "new version rejects your current parameters; previous version kept", invalid_params: "invalid parameter value",
}
// Closed host reasons (browser-host `descriptor_reason`) with fixed texts; an
// unknown or missing reason keeps the generic message.
const DESCRIPTOR_REASONS = new Map([
    ["output_count", "must declare 1 to 64 outputs"],
    ["marker_outputs", "must declare at most 8 marker outputs"],
    ["line_width", "line widths must be 1 to 16"],
    ["segmented_layers", "segmented line layers must be 1 to 32"],
    ["fill_opacity", "band fill opacity must be 0 to 100"],
    ["readout_precision", "readout precision must be 0 to 8"],
    ["context_bars", "too many context bars (max 8192)"],
])
export function importMessage(error) {
    const code = typeof error?.code === "string" ? error.code : "bad_module"
    const reason = code === "bad_descriptor" ? DESCRIPTOR_REASONS.get(error.reason) : undefined
    if (reason) return { code, text: `${IMPORT_MESSAGES.bad_descriptor}: ${reason}` }
    return { code, text: IMPORT_MESSAGES[code] ?? `import failed (${code})` }
}

// IndexedDB
export function openPluginDb(indexedDB = globalThis.indexedDB) {
    return new Promise((resolve, reject) => {
        if (!indexedDB) return reject(codeError("storage", "IndexedDB unavailable"))
        const req = indexedDB.open(DB_NAME, 1)
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE, { keyPath: "id" }) }
        req.onsuccess = () => resolve(createPluginDb(req.result))
        req.onerror = () => reject(codeError("storage", String(req.error?.message ?? "open failed")))
    })
}

function createPluginDb(db) {
    const tx = (mode, fn) => new Promise((resolve, reject) => {
        const t = db.transaction(DB_STORE, mode)
        const store = t.objectStore(DB_STORE)
        let result
        let r
        try { r = fn(store) } catch (error) {
            // Synchronous store failure (e.g. DataCloneError/quota): abort and
            // report a storage error, never a misleading module error.
            try { t.abort() } catch (_) {}
            return reject(codeError("storage", String(error?.message ?? "write failed")))
        }
        if (r) r.onsuccess = () => { result = r.result }
        t.oncomplete = () => resolve(result)
        t.onerror = t.onabort = () => reject(codeError("storage", String(t.error?.message ?? "transaction failed")))
    })
    return {
        all: () => tx("readonly", s => s.getAll()).then(list => (list || []).sort((a, b) => a.importedAt - b.importedAt || a.id.localeCompare(b.id))),
        put: record => tx("readwrite", s => s.put(record)),
        delete: id => tx("readwrite", s => s.delete(id)),
    }
}
