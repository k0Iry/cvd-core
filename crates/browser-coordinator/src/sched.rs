//! Rust-owned local-plugin scheduling and result authority.
//!
//! The browser JS is a thin async I/O driver: it asks `next(plugin)` for the
//! next unit of work, performs exactly that Worker call (load / compute), and
//! reports the outcome with `done(plugin, token, ...)`. Every decision lives
//! here: readiness / up-to-date, history-vs-live, bounded older user pages,
//! aggregate warm-up coverage, invalid-window fail-closed, bounded live
//! reinit -> `stalled`, reload vs fault, retire/epoch fencing of BOTH success
//! and failure, and result admission (scope / history-basis fence plus the
//! stale-presentation boundary `stale_from` for an older data revision).
//!
//! The canonical bar cache is mirrored once per history basis (`bars`) and
//! patched with a bounded tail on ordinary live ticks, so no full-history
//! serialization happens per tick. A tail that cannot be applied exactly
//! (gap, length mismatch) returns `need_full` and the driver resends bars.
//!
//! Accepted values are owned here too: a successful compute's output frame
//! crosses ONCE per completion (raw JSON appended to `done`, parsed once) and
//! is merged into `vals` (history/live precedence, bounded partial-range
//! preservation, changed times, invalidation/withdraw/drop). Every change is
//! returned as a batched `view` diff; the JS projection only applies it.

use super::*;
use serde::ser::{SerializeMap, SerializeSeq, Serializer};
use serde_json::json;
use std::collections::{BTreeSet, VecDeque};
use cvd_indicator_sdk::{bar_period_start, tf_seconds, Mode, PeriodBaseline, PeriodKind, MAX_PERIODS};
use cvd_indicator_sdk::live_window::{live_window_cap, LIVE_REPLACE_DEPTH};

/// Bounded cache of broker-fetched period boundary references.
const PERIOD_CACHE_CAP: usize = 512;
/// `(scope_key, history_revision, kind, start)`.
type PKey = (String, u64, PeriodKind, i64);

const RELOAD_CODES: [&str; 5] = ["superseded", "stale", "replaced", "disabled", "terminated"];
const NONFATAL_LIVE: [&str; 3] = ["sequence_gap", "stale_revision", "invalid_input"];
/// Attempts per (scope, data revision) before a live basis is `stalled`.
const MAX_LIVE_RETRIES: u32 = 2;
/// Value budget. Accepted values are numbers kept per output and cached bar,
/// here and again in the page (its projection and the chart series), so their
/// count must be bounded by something a plugin does not control. The measure is
/// deterministic and known before any work: the numbers one bar can hold
/// across the indicator's declared outputs, times the bars cached right now.
/// It is checked whenever either changes (load, every demand, membership), not
/// once at import: history grows as the user scrolls back.
///
/// Over the limit, only that indicator is paused: its Worker is released and
/// its values withdrawn; installation, parameters and the enabled choice stay.
/// The page limit admits indicators in the order the page lists them, so the
/// same set always yields the same result. A paused indicator resumes by
/// itself once it fits again with an eighth to spare (a cache that hovers at
/// the limit cannot make it flap).
///
/// The limits are sized from the coordinator's own 512 MiB. Measured with the
/// page at its limit as single numbers (the densest storage) over 31,250
/// cached bars, and the largest admissible result merged last in one frame:
/// 366 MiB at the peak (the frame, its parsed form, the column, the diff and
/// the reply exist together for a moment), 71% of the cap.
pub const PLUGIN_VALUE_BUDGET: usize = 1_500_000;
pub const PAGE_VALUE_BUDGET: usize = 2_500_000;

/// Why an indicator is paused: its `own` numbers alone, or (`page`) on top of
/// the indicators admitted before it, come to `need` against `limit`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Over { own: usize, need: usize, limit: usize, page: bool }

/// Numbers one bar can hold across the declared outputs of a descriptor
/// (`dual_range`/`band` two, `segmented_lines` one per layer, every other bar
/// output one, including the ones that are only read out). 0 = not declared.
fn output_slots(descriptor: &Value) -> usize {
    descriptor.get("outputs").and_then(Value::as_array).map_or(0, |outputs| outputs.iter().map(|o| match o.get("type").and_then(Value::as_str) {
        Some("dual_range") | Some("band") => 2,
        Some("segmented_lines") => o.get("layers").and_then(Value::as_u64).map_or(1, |n| n.clamp(1, 1 << 16) as usize),
        Some("price_levels") => 0,
        _ => 1,
    }).sum())
}

/// Bars kept per compute token for the stale-presentation diff: as deep as the
/// page patches corrections in place, else a corrected bar would be admitted
/// from an in-flight result as current. The page's depth is app.js
/// `LIVE_REPLACE_DEPTH`; `tests/page_constants.rs` holds it to this one.
const SNAP: usize = LIVE_REPLACE_DEPTH;

#[derive(Debug, Clone, Default)]
pub struct OlderRange { pub from_index: usize, pub to_index: usize, pub from: i64, pub to: i64 }

#[derive(Debug, Clone)]
pub struct Demand {
    pub scope: Scope,
    pub scope_key: String,
    pub revision: u64,
    pub history_revision: u64,
    pub exhausted: bool,
    pub want_from_index: usize,
    pub want_to_index: Option<usize>,
    pub older: Vec<OlderRange>,
    pub invalid_times: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq)]
struct Hist {
    scope_key: String,
    history_revision: u64,
    keep_time: Option<i64>,
    to_time: Option<i64>,
    blocked: bool,
    /// Lowest output time admitted so far on this History. A History whose
    /// outputs span more than `MAX_PERIODS` periods runs as bounded chunks,
    /// newest first; it is complete once `low` reaches `keep_time`.
    low: Option<i64>,
    /// Non-live reuse fence: the canonical inputs this History was computed
    /// on (history basis, mirror edit generation, invalid set, exhaustion).
    /// A data-revision bump that changed none of them needs no recompute.
    basis: u64,
    edit: u64,
    invalid: Vec<i64>,
    exhausted: bool,
}

#[derive(Debug, Clone)]
enum Kind {
    Load,
    History { keep_time: Option<i64>, cont: bool, plan: Value, coverage: String, need_before: usize, range: (Option<i64>, Option<i64>) },
    Older { key: String, gen: u64, last: bool, plan: Value, coverage: String, need_before: usize, range: (Option<i64>, Option<i64>) },
    Live { op: u32, touched: Vec<i64> },
    /// Broker lookup of the exact canonical bar at `start - 1`.
    Period { key: PKey, gen: u64 },
}

#[derive(Debug, Clone)]
struct Token { id: u64, epoch: u64, scope_key: String, revision: u64, history_revision: u64, edit: u64, invalid: Vec<i64>, exhausted: bool, mode: String, snap: Vec<Value>, kind: Kind }

#[derive(Debug, Default)]
struct Rt {
    instance: u64,
    epoch: u64,
    load_key: String,
    retry: bool,
    loaded: bool,
    live: bool,
    ctx_bars: usize,
    ctx_per_tf: BTreeMap<String, usize>,
    /// Declared opt-in periodic reference inputs (descriptor `context.periods`).
    periods: Vec<PeriodKind>,
    hist: Option<Hist>,
    live_basis: Option<(String, u64)>,
    /// History basis on which the live session's value of the newest bar was
    /// admitted; `None` once invalidated. On any other basis the bar holds a
    /// History value (or none), although the session input may be unchanged.
    live_tail: Option<u64>,
    /// Newest canonical time whose output was admitted on the current basis
    /// (History range end before any stale cutoff, or a live touched time).
    /// A live (re)init only outputs its newest bar, so bars after this time
    /// and before the tail are caught up by History before such an init.
    out_to: Option<i64>,
    /// A live catch-up History is owed: plan it through the newest cached
    /// bar (beyond a bounded `want_to_index`), else the reinit gap persists.
    catch_up: bool,
    older_done: BTreeSet<String>,
    older_cov: BTreeMap<String, (String, usize)>,
    /// Lowest output time of a partially (chunk-)computed older page.
    older_low: BTreeMap<String, i64>,
    tail_cov: Option<(String, usize)>,
    coverage: Option<String>,
    state: String,
    code: String,
    fault: Option<String>,
    live_reject: Option<(String, u32)>,
    reinits: u64,
    ops: [u64; 2],
    plans: VecDeque<Value>,
    last_plan: Option<Value>,
    inflight: Option<Token>,
    /// Demand sequence at which this plugin parked on an UNAVAILABLE period
    /// lookup: not pending again until a newer demand (no tight retry loop).
    pwait: Option<u64>,
    /// Bumped whenever older-page progress is forgotten: an older chunk
    /// computed before that never restores its done/low/coverage marks.
    older_gen: u64,
    /// Recent `(older_gen, from)` invalidations: an in-flight older chunk is
    /// only discarded when one of them reaches its page (bounded log; an
    /// overflowed log conservatively discards).
    older_inv: VecDeque<(u64, i64)>,
    /// Live: earliest canonical time whose outputs `sched_invalidate`
    /// withdrew and no admitted output has restored yet. A live step that
    /// cannot re-emit it (out of the window / unchanged) repairs via History.
    hole: Option<i64>,
    /// Numbers per bar of the loaded descriptor's outputs (see `output_slots`).
    slots: usize,
    /// Paused by the value budget (not a fault: nothing is wrong with the plugin).
    budget: Option<Over>,
}

/// One accepted value of one output at one bar time.
///
/// Accepted values are kept by the hundred thousand, so they are plain numbers
/// here and never JSON trees: a `dual_range` point as `serde_json::Value` is an
/// object with two heap-allocated keys, several hundred bytes, and a page of
/// them used to be cloned three more times on its way to the page. The JSON
/// shape of a cell (what the page receives, and what [`series_value_at`]
/// defines) is produced only while a diff is serialised:
/// `number`, `null`, `{"lower", "upper"}`, or `[number | null, ...]`.
///
/// Three states stay distinct: no entry in a column = no result yet,
/// [`Cell::Null`] = an explicit gap, anything else = a value.
#[derive(Debug, Clone)]
pub enum Cell {
    Null,
    Num(f64),
    /// `dual_range`: upper, lower. A missing edge makes the whole point `Null`.
    Pair(f64, f64),
    /// `segmented_lines`: one entry per layer, NaN = that layer is null.
    Layers(Box<[f64]>),
}

impl PartialEq for Cell {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Cell::Null, Cell::Null) => true,
            (Cell::Num(a), Cell::Num(b)) => a == b,
            (Cell::Pair(a, b), Cell::Pair(c, d)) => a == c && b == d,
            (Cell::Layers(a), Cell::Layers(b)) => a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| x == y || (x.is_nan() && y.is_nan())),
            _ => false,
        }
    }
}

impl Cell {
    /// Value of one output series at `i`; the typed twin of [`series_value_at`]
    /// (`None` = undefined, `Null` = explicit gap, finite numbers kept).
    pub fn at(s: &Value, i: usize) -> Option<Cell> {
        let num = |v: Option<&Value>| match v { Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()), _ => None };
        match s.get("type").and_then(Value::as_str) {
            Some("line") | Some("histogram") => Some(num(s.get("values").and_then(|a| a.get(i))).map_or(Cell::Null, Cell::Num)),
            Some("dual_range") => Some(match (num(s.get("upper").and_then(|a| a.get(i))), num(s.get("lower").and_then(|a| a.get(i)))) {
                (Some(u), Some(l)) => Cell::Pair(u, l),
                _ => Cell::Null,
            }),
            Some("segmented_lines") => Some(match s.get("layers") {
                Some(Value::Array(ls)) => Cell::Layers(ls.iter().map(|l| num(l.get(i)).unwrap_or(f64::NAN)).collect()),
                _ => Cell::Null,
            }),
            _ => None,
        }
    }
    /// The cell as the JSON value the page receives (tests, diagnostics).
    pub fn to_value(&self) -> Value {
        let n = |x: f64| serde_json::Number::from_f64(x).map_or(Value::Null, Value::Number);
        match self {
            Cell::Null => Value::Null,
            Cell::Num(x) => n(*x),
            Cell::Pair(u, l) => json!({ "upper": n(*u), "lower": n(*l) }),
            Cell::Layers(v) => Value::Array(v.iter().map(|x| n(*x)).collect()),
        }
    }
    /// Numbers this cell holds (the unit of the value budget).
    pub fn slots(&self) -> usize {
        match self { Cell::Null | Cell::Num(_) => 1, Cell::Pair(..) => 2, Cell::Layers(v) => v.len().max(1) }
    }
}

/// Same bytes as `to_value()` serialised (object keys in sorted order, as
/// `serde_json::Value` writes them), without building the value.
impl Serialize for Cell {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Cell::Null => s.serialize_unit(),
            Cell::Num(x) => s.serialize_f64(*x),
            Cell::Pair(u, l) => {
                let mut m = s.serialize_map(Some(2))?;
                m.serialize_entry("lower", l)?;
                m.serialize_entry("upper", u)?;
                m.end()
            }
            Cell::Layers(v) => {
                let mut q = s.serialize_seq(Some(v.len()))?;
                for x in v.iter() { if x.is_nan() { q.serialize_element(&())? } else { q.serialize_element(x)? } }
                q.end()
            }
        }
    }
}

/// One accepted output column: History/merged values plus the persistent
/// live-session overlay (authoritative only on the history basis it was built on).
#[derive(Debug, Default)]
struct Col { v: BTreeMap<i64, Cell>, ov: Option<(u64, BTreeMap<i64, Cell>)> }
/// Live overlay bound (oldest times evicted first).
const OVERLAY_CAP: usize = 1024;

/// One column's part of a diff: values set (ascending by time) and times deleted.
type ColDiff = (Vec<(i64, Cell)>, Vec<i64>);

/// Batched view diff for the JS read-only projection.
#[derive(Debug, Default)]
pub struct View { clear: bool, drop: Vec<String>, cols: BTreeMap<String, ColDiff>, changed: BTreeSet<i64>, shape: bool }
impl View {
    fn set(&mut self, k: &str, t: i64, v: Cell) { self.cols.entry(k.to_string()).or_default().0.push((t, v)) }
    fn del(&mut self, k: &str, t: i64) { self.cols.entry(k.to_string()).or_default().1.push(t) }
    /// The diff as a JSON value. Replies to the page do not use it: they are
    /// written straight from the typed diff (see [`Reply`]), byte for byte the same.
    pub fn json(&self) -> Value {
        let cols: serde_json::Map<String, Value> = self.cols.iter().map(|(k, (s, d))|
            (k.clone(), json!({ "set": s.iter().map(|(t, v)| json!([t, v.to_value()])).collect::<Vec<_>>(), "del": d }))).collect();
        json!({ "clear": self.clear, "drop": self.drop, "cols": cols, "changed": self.changed, "shape": self.shape })
    }
}

impl View {
    /// About how many bytes the diff takes in a reply (to size its buffer once).
    pub fn weight(&self) -> usize {
        self.cols.iter().map(|(k, (s, d))| k.len() + 32 + s.iter().map(|(_, v)| 20 + 14 * v.slots()).sum::<usize>() + d.len() * 12).sum::<usize>()
            + self.changed.len() * 12 + 64
    }
}

impl Serialize for View {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        struct Sets<'a>(&'a [(i64, Cell)]);
        impl Serialize for Sets<'_> {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                let mut q = s.serialize_seq(Some(self.0.len()))?;
                for (t, v) in self.0 { q.serialize_element(&(t, v))? }
                q.end()
            }
        }
        struct Diff<'a>(&'a ColDiff);
        impl Serialize for Diff<'_> {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                let mut m = s.serialize_map(Some(2))?;
                m.serialize_entry("del", &self.0 .1)?;
                m.serialize_entry("set", &Sets(&self.0 .0))?;
                m.end()
            }
        }
        struct Cols<'a>(&'a BTreeMap<String, ColDiff>);
        impl Serialize for Cols<'_> {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                let mut m = s.serialize_map(Some(self.0.len()))?;
                for (k, d) in self.0 { m.serialize_entry(k, &Diff(d))? }
                m.end()
            }
        }
        let mut m = s.serialize_map(Some(5))?;
        m.serialize_entry("changed", &self.changed)?;
        m.serialize_entry("clear", &self.clear)?;
        m.serialize_entry("cols", &Cols(&self.cols))?;
        m.serialize_entry("drop", &self.drop)?;
        m.serialize_entry("shape", &self.shape)?;
        m.end()
    }
}

/// Key of the stand-in object a streamed reply carries where a diff belongs.
const VIEW_REF: &str = "\u{1}view";

/// A reply to the page: `value` with every `{VIEW_REF: n}` stand-in written as
/// `views[n]`. A large diff is therefore serialised once, from numbers, and is
/// never held as a JSON tree.
pub struct Reply<'a> { pub value: &'a Value, pub views: &'a [View] }
impl Serialize for Reply<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let sub = |value| Reply { value, views: self.views };
        match self.value {
            Value::Object(m) => {
                if m.len() == 1 {
                    if let Some(view) = m.get(VIEW_REF).and_then(Value::as_u64).and_then(|n| self.views.get(n as usize)) { return view.serialize(s) }
                }
                let mut out = s.serialize_map(Some(m.len()))?;
                for (k, v) in m { out.serialize_entry(k, &sub(v))? }
                out.end()
            }
            Value::Array(a) => {
                let mut out = s.serialize_seq(Some(a.len()))?;
                for v in a { out.serialize_element(&sub(v))? }
                out.end()
            }
            other => other.serialize(s),
        }
    }
}

/// Attach `periods` to a request body (only for periods-declaring plugins).
fn with_periods(body: String, periods: Option<Vec<PeriodBaseline>>) -> String {
    let Some(p) = periods else { return body };
    let mut v: Value = serde_json::from_str(&body).expect("planned body is JSON");
    v["periods"] = json!(p);
    v.to_string()
}

/// Value of one output series at `i` (JS `seriesValueAt` semantics):
/// `None` = undefined (absent), `Null` = explicit gap, finite numbers kept.
/// The JSON reference for [`Cell::at`], which is what the scheduler stores.
pub fn series_value_at(s: &Value, i: usize) -> Option<Value> {
    let num = |v: Option<&Value>| match v { Some(n @ Value::Number(_)) => n.clone(), _ => Value::Null };
    match s.get("type").and_then(Value::as_str) {
        Some("line") | Some("histogram") => Some(num(s.get("values").and_then(|a| a.get(i)))),
        Some("dual_range") => {
            let (u, l) = (num(s.get("upper").and_then(|a| a.get(i))), num(s.get("lower").and_then(|a| a.get(i))));
            Some(if u.is_null() || l.is_null() { Value::Null } else { json!({ "upper": u, "lower": l }) })
        }
        Some("segmented_lines") => Some(match s.get("layers") {
            Some(Value::Array(ls)) => Value::Array(ls.iter().map(|l| num(l.get(i))).collect()),
            _ => Value::Null,
        }),
        _ => None,
    }
}

#[derive(Default)]
pub struct Scheduler {
    vals: BTreeMap<String, Col>,
    runtimes: BTreeMap<String, Rt>,
    next_instance: u64,
    next_token: u64,
    demand: Option<Demand>,
    bars: Vec<Value>,
    /// Fetched boundary references (`None` = authoritative absence/invalid).
    pcache: BTreeMap<PKey, Option<f64>>,
    /// Fence generation for in-flight period lookups. A scope change raises
    /// `pfloor` (every older lookup is obsolete); a canonical invalidation
    /// only fences the lookups of the invalidated times (`pinv`).
    pgen: u64,
    pfloor: u64,
    pinv: BTreeMap<i64, u64>,
    /// Retryable (unavailable) lookups -> demand sequence of the failure.
    /// Never a value: the key is retried on the next accepted demand.
    pfail: BTreeMap<PKey, u64>,
    /// Accepted-demand sequence.
    dseq: u64,
    /// Mirror edit generation: bumped only when the canonical content of the
    /// mirror (or the validity of its buckets) actually changes.
    edit: u64,
    /// Streamed replies (the WASM boundary): diffs are parked here and the
    /// reply carries a stand-in for each; see [`Reply`]. Off for direct callers.
    stream: bool,
    views: Vec<View>,
    /// Plugins in the order the page lists them (value-budget admission order).
    order: Vec<String>,
}

/// Outcome of resolving the periods for a plan.
enum PNeed { Fetch(PKey), Wait }

fn older_key(d: &Demand, r: &OlderRange) -> String {
    format!("{}|{}|{}|{}|{}", d.scope_key, d.history_revision, r.from, r.to, d.exhausted as u8)
}
fn rt_mut<'a>(c: &'a mut Coordinator, id: &str) -> &'a mut Rt { c.sched.runtimes.get_mut(id).unwrap() }
fn cov_str(c: Coverage) -> String { serde_json::to_value(c).unwrap().as_str().unwrap().to_string() }

/// Earliest bar time whose canonical input differs between a snapshot of an
/// older demand's newest bars and the current cache (appends, replacements,
/// removals); `None` = identical (nothing stale).
pub fn changed_from_time(old: &[Value], bars: &[Value]) -> Option<i64> {
    let t = |v: &Value| v.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
    let (mut i, mut j) = (old.len() as isize - 1, bars.len() as isize - 1);
    let mut from: Option<i64> = None;
    let min = |x: i64, f: &mut Option<i64>| *f = Some(f.map_or(x, |y| y.min(x)));
    while i >= 0 && j >= 0 {
        let (a, b) = (&old[i as usize], &bars[j as usize]);
        let (ta, tb) = (t(a), t(b));
        if ta > tb { min(ta, &mut from); i -= 1; continue }
        if tb > ta { min(tb, &mut from); j -= 1; continue }
        if a != b { from = Some(ta) }
        i -= 1; j -= 1;
    }
    from
}

impl Hist {
    /// Chunked History whose admitted outputs do not yet reach `keep_time`.
    fn partial(&self) -> bool { !self.blocked && matches!((self.low, self.keep_time), (Some(l), Some(k)) if l > k) }
}

impl Rt {
    fn ctx(&self, tf: &str) -> usize { self.ctx_per_tf.get(tf).copied().unwrap_or(self.ctx_bars) }
    fn status(&mut self, ev: &mut Vec<Value>, id: &str, state: &str, code: &str, extra: Value) {
        self.state = state.into();
        self.code = code.into();
        let mut e = json!({ "ev": "status", "id": id, "state": state, "code": code });
        if let Value::Object(m) = extra { for (k, v) in m { e[k] = v } }
        ev.push(e);
    }
    fn aggregate(&mut self) -> (String, usize) {
        let (mut c, mut nb) = self.tail_cov.clone().unwrap_or(("ready".into(), 0));
        for (oc, onb) in self.older_cov.values() {
            if oc != "ready" {
                if c == "ready" || oc == "unavailable" { c = oc.clone() }
                nb = nb.max(*onb);
            }
        }
        if c == "ready" { nb = 0 }
        self.coverage = Some(c.clone());
        (c, nb)
    }
    fn prune_older(&mut self, d: &Demand) {
        let keep: BTreeSet<String> = d.older.iter().map(|r| older_key(d, r)).collect();
        self.older_done.retain(|k| keep.contains(k));
        self.older_cov.retain(|k, _| keep.contains(k));
        self.older_low.retain(|k, _| keep.contains(k));
    }
    /// Forget older pages whose planned input (warm-up prefix included) may
    /// reach a canonical time `>= from` whose validity/content changed: their
    /// computed coverage and done marks describe replaced inputs.
    fn forget_older_from(&mut self, from: i64) {
        let hit = |k: &String| k.rsplit('|').nth(1).and_then(|x| x.parse::<i64>().ok()).is_none_or(|to| to >= from);
        self.older_done.retain(|k| !hit(k));
        self.older_cov.retain(|k, _| !hit(k));
        self.older_low.retain(|k, _| !hit(k));
        self.older_gen += 1;
        if self.older_inv.len() >= 32 { self.older_inv.pop_front(); }
        self.older_inv.push_back((self.older_gen, from));
        if self.live && self.loaded { self.hole = Some(self.hole.map_or(from, |h| h.min(from))) }
        self.aggregate();
    }
    /// Status of a non-live plugin after any History step (tail or older page,
    /// computed or blocked). Live plugins report on their next live step.
    fn history_status(&mut self, ev: &mut Vec<Value>, id: &str, c: &str, nb: usize) {
        if self.live { return }
        let code = if self.hist.as_ref().is_some_and(|h| h.blocked) { "invalid_input_window" } else { "" };
        self.status(ev, id, c, code, json!({ "coverage": c, "needBefore": nb }));
    }
    fn ready_label(&self) -> String {
        match self.coverage.as_deref() { None | Some("ready") => "ready".into(), Some(c) => c.into() }
    }
    fn push_plan(&mut self, kind: &str, plan: &Value) {
        let mut p = plan.clone();
        p["kind"] = json!(kind);
        if self.plans.len() >= 16 { self.plans.pop_front(); }
        self.plans.push_back(p);
        if kind == "tail" { self.last_plan = Some(plan.clone()) }
    }
}

impl Coordinator {
    /// Stream the diffs of the following replies (see [`Reply`]): each call
    /// must then be serialised with the diffs of [`Coordinator::take_views`].
    pub fn stream_replies(&mut self, on: bool) { self.sched.stream = on; self.sched.views.clear() }
    /// The diffs parked by the reply just produced.
    pub fn take_views(&mut self) -> Vec<View> { std::mem::take(&mut self.sched.views) }
    /// A diff for a reply: inline for direct callers, a stand-in when streamed.
    fn emit_view(&mut self, view: View) -> Value {
        if !self.sched.stream { return view.json() }
        self.sched.views.push(view);
        Value::Object([(VIEW_REF.to_string(), Value::from(self.sched.views.len() - 1))].into_iter().collect())
    }

    fn sched_retire(&mut self, id: &str, ev: &mut Vec<Value>) {
        let s = &mut self.sched;
        if let Some(rt) = s.runtimes.get_mut(id) {
            rt.epoch += 1;
            ev.push(json!({ "ev": "disable", "id": id, "inst": rt.instance }));
            rt.loaded = false;
            rt.hist = None;
            rt.live_basis = None;
            rt.out_to = None;
            rt.hole = None;
            rt.catch_up = false;
            rt.older_done.clear();
            rt.older_cov.clear();
            rt.older_low.clear();
            rt.tail_cov = None;
            rt.inflight = None;
        }
        self.reset(id);
    }

    /// Membership: `[{id, load_key}]` of enabled plugins (with optional
    /// `retry`). Returns lifecycle events (`disable`, `off`).
    pub fn sched_plugins(&mut self, list: &[(String, String)]) -> Vec<Value> {
        let mut ev = Vec::new();
        let wanted: BTreeSet<&String> = list.iter().map(|(i, _)| i).collect();
        let gone: Vec<String> = self.sched.runtimes.keys().filter(|k| !wanted.contains(k)).cloned().collect();
        for id in gone {
            self.sched_retire(&id, &mut ev);
            self.drop_values(&id, &mut ev);
            self.sched.runtimes.remove(&id);
            ev.push(json!({ "ev": "status", "id": id, "state": "off", "code": "" }));
        }
        for (id, key) in list {
            let replace = self.sched.runtimes.get(id).is_some_and(|rt| &rt.load_key != key || rt.retry);
            if replace {
                self.sched_retire(id, &mut ev);
                let rt = self.sched.runtimes.get_mut(id).unwrap();
                rt.fault = None;
                rt.retry = false;
                // Another package or parameters: its outputs are learned again at load.
                rt.slots = 0;
                rt.budget = None;
            }
            if !self.sched.runtimes.contains_key(id) {
                self.sched.next_instance += 1;
                let inst = self.sched.next_instance;
                self.sched.runtimes.insert(id.clone(), Rt { instance: inst, state: "starting".into(), ..Default::default() });
            }
            self.sched.runtimes.get_mut(id).unwrap().load_key = key.clone();
        }
        self.sched.order = list.iter().map(|(id, _)| id.clone()).collect();
        self.enforce_budget(&mut ev);
        ev
    }

    /// Apply the value budget to the current cache and membership (see
    /// `PLUGIN_VALUE_BUDGET`). Emits events only when an indicator is paused or
    /// resumed.
    fn enforce_budget(&mut self, ev: &mut Vec<Value>) {
        let bars = self.sched.bars.len();
        let order: Vec<String> = self.sched.order.iter().filter(|id| self.sched.runtimes.contains_key(*id)).cloned().collect();
        let mut page = 0usize;
        for id in order {
            let rt = &self.sched.runtimes[&id];
            if rt.fault.is_some() { continue }
            let need = rt.slots.saturating_mul(bars);
            let was = rt.budget.is_some();
            let (plugin_limit, page_limit) = if was { (PLUGIN_VALUE_BUDGET / 8 * 7, PAGE_VALUE_BUDGET / 8 * 7) } else { (PLUGIN_VALUE_BUDGET, PAGE_VALUE_BUDGET) };
            let over = if need > plugin_limit { Some(Over { own: need, need, limit: PLUGIN_VALUE_BUDGET, page: false }) }
                else if page.saturating_add(need) > page_limit { Some(Over { own: need, need: page.saturating_add(need), limit: PAGE_VALUE_BUDGET, page: true }) }
                else { None };
            match over {
                Some(o) => {
                    if !was {
                        self.sched_retire(&id, ev);
                        self.drop_values(&id, ev);
                        ev.push(json!({ "ev": "log", "msg": "local plugin paused", "id": id, "code": "value_budget" }));
                    }
                    let rt = self.sched.runtimes.get_mut(&id).unwrap();
                    rt.budget = Some(o);
                    if !was { rt.status(ev, &id, "paused", "value_budget", json!({})) }
                }
                None => {
                    if was {
                        let rt = self.sched.runtimes.get_mut(&id).unwrap();
                        rt.budget = None;
                        rt.status(ev, &id, "starting", "", json!({}));
                    }
                    page = page.saturating_add(need);
                }
            }
        }
    }

    /// Retry intent after a fault; the following membership call reloads.
    pub fn sched_clear_fault(&mut self, id: &str) {
        if let Some(rt) = self.sched.runtimes.get_mut(id) { rt.retry = true }
    }

    /// Apply a new demand. `bars` = full canonical cache (history basis change)
    /// or `tail` + `len` (ordinary tick, patched into the mirror). Returns
    /// `need_full` when the tail cannot be applied exactly (demand NOT applied),
    /// and the loaded plugins to physically supersede on a scope change.
    pub fn sched_demand(&mut self, d: Demand, bars: Option<Vec<Value>>, tail: Option<(Vec<Value>, usize)>) -> Value {
        let t = |v: &Value| v.get("time").and_then(Value::as_i64);
        let scope_changed = self.sched.demand.as_ref().is_some_and(|o| o.scope_key != d.scope_key);
        match (bars, tail) {
            (Some(b), _) => {
                if b != self.sched.bars { self.sched.edit += 1 }
                self.sched.bars = b
            }
            (None, Some((tail, len))) => {
                if scope_changed || self.sched.demand.is_none() { return json!({ "need_full": true }) }
                let mut m = std::mem::take(&mut self.sched.bars);
                if let Some(t0) = tail.first().and_then(t) {
                    // Contiguous: the tail must start at/before mirror end + one bar.
                    let cut = m.partition_point(|b| t(b).unwrap_or(i64::MIN) < t0);
                    if cut == m.len() && !m.is_empty() && cut + tail.len() != len {
                        self.sched.bars = m;
                        return json!({ "need_full": true });
                    }
                    let same = cut + tail.len() == m.len() && m[cut..] == tail[..];
                    if !same {
                        let old = m.split_off(cut);
                        m.extend(tail);
                        if m.len() != len {
                            // Not applied: restore the mirror unchanged.
                            m.truncate(cut);
                            m.extend(old);
                            self.sched.bars = m;
                            return json!({ "need_full": true });
                        }
                        self.sched.edit += 1;
                    }
                }
                if m.len() != len {
                    self.sched.bars = m;
                    return json!({ "need_full": true });
                }
                self.sched.bars = m;
            }
            (None, None) => return json!({ "need_full": true }),
        }
        if !scope_changed {
            let old: BTreeSet<i64> = self.sched.demand.as_ref().map(|o| o.invalid_times.iter().copied().collect()).unwrap_or_default();
            let new: BTreeSet<i64> = d.invalid_times.iter().copied().collect();
            if let Some(&from) = old.symmetric_difference(&new).min() {
                for rt in self.sched.runtimes.values_mut() { rt.forget_older_from(from) }
            }
        }
        let mut supersede = Vec::new();
        if scope_changed {
            let ids: Vec<String> = self.sched.runtimes.keys().cloned().collect();
            for id in ids {
                self.reset(&id);
                let rt = self.sched.runtimes.get_mut(&id).unwrap();
                rt.hist = None;
                rt.live_basis = None;
                rt.out_to = None;
                rt.hole = None;
                rt.catch_up = false;
                if rt.loaded { supersede.push(json!({ "id": id, "inst": rt.instance })) }
            }
        }
        if scope_changed {
            let s = &mut self.sched;
            s.pcache.clear(); s.pfail.clear(); s.pinv.clear(); s.pgen += 1; s.pfloor = s.pgen;
            s.edit += 1;
        }
        self.sched.dseq += 1;
        let mut view = View::default();
        if scope_changed && !self.sched.vals.is_empty() { self.sched.vals.clear(); view.clear = true }
        self.sched.demand = Some(d);
        // The cache may have grown or shrunk: pause or resume by the value budget.
        let mut ev = Vec::new();
        self.enforce_budget(&mut ev);
        let view_json = self.emit_view(view);
        json!({ "need_full": false, "supersede": supersede, "view": view_json, "events": ev })
    }

    /// The driver's physical supersede cancelled an in-flight compute (or failed).
    pub fn sched_superseded(&mut self, id: &str) {
        if let Some(rt) = self.sched.runtimes.get_mut(id) { rt.epoch += 1; rt.loaded = false; rt.inflight = None }
    }

    fn keep_time(&self, d: &Demand) -> Option<i64> {
        let n = self.sched.bars.len();
        self.sched.bars.get(d.want_from_index.min(n)).and_then(|b| b.get("time")).and_then(Value::as_i64)
    }

    fn pending_older(&self, rt: &Rt, d: &Demand) -> Option<OlderRange> {
        d.older.iter().find(|r| !rt.older_done.contains(&older_key(d, r))).cloned()
    }

    fn up_to_date(&self, rt: &Rt) -> bool {
        let Some(d) = &self.sched.demand else { return true };
        if self.sched.bars.is_empty() { return true }
        let hist_ok = rt.hist.as_ref().is_some_and(|h| self.hist_current(h, rt.live, d) && h.keep_time == self.keep_time(d)
            && (rt.live || self.covers_to(h, d)) && !h.partial());
        if rt.pwait.is_some_and(|q| q == self.sched.dseq) { return true }
        let live_ok = !rt.live || rt.live_basis.as_ref().is_some_and(|(k, r)| *k == d.scope_key && *r == d.revision);
        hist_ok && live_ok && self.pending_older(rt, d).is_none()
    }

    /// Non-live range coverage: `h` reaches the demanded bounded end. Reuse
    /// on unchanged inputs never skips an expanded `want_to_index`.
    fn covers_to(&self, h: &Hist, d: &Demand) -> bool {
        let n = self.sched.bars.len();
        let from_idx = d.want_from_index.min(n);
        let to_idx = d.want_to_index.unwrap_or(n).min(n).max(from_idx);
        let want = if to_idx > 0 { self.sched.bars.get(to_idx - 1).and_then(|b| b.get("time")).and_then(Value::as_i64) } else { None };
        match (h.to_time, want) { (_, None) => true, (None, Some(_)) => false, (Some(a), Some(b)) => a >= b }
    }

    /// Whether `h` was computed on the current basis. Live plugins: the
    /// history basis. Non-live: the data revision, or (safe reuse) unchanged
    /// canonical inputs under the same history basis.
    fn hist_current(&self, h: &Hist, live: bool, d: &Demand) -> bool {
        if h.scope_key != d.scope_key { return false }
        // A fail-closed (blocked) History is only current for the invalid set
        // it was blocked on: once that set changes it is recomputed.
        if live { return h.history_revision == d.history_revision && !(h.blocked && h.invalid != d.invalid_times) }
        // Every non-live acceptance requires unchanged canonical inputs (an
        // invalidation withdraws values and bumps `edit` even on the same
        // data revision); a different revision additionally needs the same
        // history basis and an unblocked result.
        h.edit == self.sched.edit && h.exhausted == d.exhausted && h.invalid == d.invalid_times
            && (h.history_revision == d.revision || (!h.blocked && h.basis == d.history_revision))
    }

    pub fn sched_pending(&self, id: &str) -> bool {
        self.sched.runtimes.get(id).is_some_and(|rt| rt.fault.is_none() && rt.budget.is_none() && !self.up_to_date(rt))
    }
    pub fn sched_idle(&self) -> bool {
        self.sched.runtimes.values().all(|rt| rt.fault.is_some() || rt.budget.is_some() || (rt.inflight.is_none() && self.up_to_date(rt)))
    }

    fn token(&mut self, id: &str, kind: Kind) -> Token {
        let d = self.sched.demand.clone().expect("demand");
        self.sched.next_token += 1;
        let n = self.sched.bars.len();
        let tok = Token {
            id: self.sched.next_token,
            epoch: self.sched.runtimes[id].epoch,
            scope_key: d.scope_key.clone(),
            revision: d.revision,
            history_revision: d.history_revision,
            edit: self.sched.edit,
            invalid: d.invalid_times.clone(),
            exhausted: d.exhausted,
            mode: serde_json::to_value(d.scope.mode).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default(),
            snap: self.sched.bars[n.saturating_sub(SNAP)..].to_vec(),
            kind,
        };
        self.sched.runtimes.get_mut(id).unwrap().inflight = Some(tok.clone());
        tok
    }

    fn want_json(d: &Demand) -> Value {
        json!({ "scope_key": d.scope_key, "revision": d.revision, "history_revision": d.history_revision, "mode": d.scope.mode })
    }

    /// Next unit of work for one plugin:
    /// `{act:"idle"|"again"|"load"|"compute", events, ...}`.
    /// A planning failure (e.g. a malformed canonical bar) faults the plugin:
    /// stop/release, no autorestart, no fallback.
    pub fn sched_next(&mut self, id: &str) -> Value {
        match self.sched_next_inner(id) {
            Ok(v) => v,
            Err(e) => {
                let mut ev = Vec::new();
                if self.sched.runtimes.contains_key(id) { self.fault(id, e.code, &mut ev) }
                json!({ "act": "idle", "events": ev })
            }
        }
    }

    fn sched_next_inner(&mut self, id: &str) -> Result<Value, CoordError> {
        let mut ev = Vec::new();
        let Some(rt) = self.sched.runtimes.get(id) else { return Ok(json!({ "act": "idle", "events": ev })) };
        if rt.fault.is_some() || rt.budget.is_some() || self.up_to_date(rt) { return Ok(json!({ "act": "idle", "events": ev })) }
        if rt.inflight.is_some() { return Ok(json!({ "act": "idle", "events": ev })) }
        let d = self.sched.demand.clone().expect("demand when not up to date");
        if !rt.loaded {
            let inst = rt.instance;
            self.sched.runtimes.get_mut(id).unwrap().status(&mut ev, id, "starting", "", json!({}));
            let tok = self.token(id, Kind::Load);
            return Ok(json!({ "act": "load", "inst": inst, "token": tok.id, "events": ev }));
        }
        let live = rt.live;
        let ctx = rt.ctx(&d.scope.tf);
        let inst = rt.instance;
        let n = self.sched.bars.len();
        let hrev = if live { d.history_revision } else { d.revision };
        let from_idx = d.want_from_index.min(n);
        let to_idx = if live && rt.catch_up { n } else { d.want_to_index.unwrap_or(n).min(n) }.max(from_idx);
        let keep_time = self.keep_time(&d);
        let want_to_time = if to_idx > 0 { self.sched.bars.get(to_idx - 1).and_then(|b| b.get("time")).and_then(Value::as_i64) } else { None };
        let current = rt.hist.as_ref().filter(|h| self.hist_current(h, live, &d) && h.keep_time == keep_time
            && (live || self.covers_to(h, &d)));
        // A current but partial (chunked) History continues strictly below
        // its lowest admitted output; anything else restarts at the newest.
        let cont = current.and_then(|h| h.partial().then_some(h.low).flatten());
        let covered = current.is_some() && cont.is_none();
        let want = Self::want_json(&d);
        if !covered {
            let bt = |b: &Value| b.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
            let to_idx = cont.map_or(to_idx, |l| self.sched.bars.partition_point(|b| bt(b) < l).max(from_idx));
            let from_idx = self.period_chunk(id, &d, from_idx, to_idx);
            let times = self.times_of(from_idx, to_idx);
            let periods = match self.periods_for(id, &d, &times) { Ok(p) => p, Err(n) => return Ok(self.period_need(id, &d, n, ev)) };
            match plan_history_checked(&d.scope, d.revision, &self.sched.bars, ctx, from_idx, to_idx, d.exhausted, &d.invalid_times) {
                Err(e) if e.code == "invalid_window" => {
                    self.reset(id);
                    let rt = self.sched.runtimes.get_mut(id).unwrap();
                    rt.hist = Some(Hist { scope_key: d.scope_key.clone(), history_revision: hrev, keep_time, to_time: want_to_time, blocked: true, low: None,
                        basis: d.history_revision, edit: self.sched.edit, invalid: d.invalid_times.clone(), exhausted: d.exhausted });
                    rt.out_to = want_to_time;
                    // Fail-closed: the withdrawn range is explicitly unavailable.
                    rt.hole = None;
                    rt.tail_cov = Some(("unavailable".into(), 0));
                    rt.live_basis = None;
                    rt.prune_older(&d);
                    rt.aggregate();
                    // Only the blocked range: computed older pages below it keep
                    // their done marks and are not recomputed.
                    let view = self.withdraw(id, &d, keep_time, None);
                    let rt = self.sched.runtimes.get_mut(id).unwrap();
                    ev.push(json!({ "ev": "invalid", "id": id, "want": want, "from": null, "to": null, "reason": e.message, "view": view }));
                    rt.status(&mut ev, id, "unavailable", "invalid_input_window", json!({ "coverage": "unavailable" }));
                    return Ok(json!({ "act": if live { "again" } else { "idle" }, "events": ev }));
                }
                Err(e) => return Err(e),
                Ok(plan) => {
                    let cov = cov_str(plan.coverage);
                    let meta = json!({ "trimmed_from": plan.trimmed_from, "input_to": plan.input_to, "output_from": plan.output_from,
                        "range_from_time": plan.range_from_time, "range_to_time": plan.range_to_time, "coverage": cov });
                    self.sched.runtimes.get_mut(id).unwrap().status(&mut ev, id, "computing", "", json!({ "coverage": cov }));
                    let tok = self.token(id, Kind::History { keep_time, cont: cont.is_some(), plan: meta, coverage: cov, need_before: plan.need_before, range: (plan.range_from_time, plan.range_to_time) });
                    return Ok(json!({ "act": "compute", "inst": inst, "token": tok.id, "op": OP_HISTORY, "body": with_periods(plan.body, periods), "scope_key": d.scope_key, "revision": d.revision, "events": ev }));
                }
            }
        }
        self.sched.runtimes.get_mut(id).unwrap().prune_older(&d);
        if let Some(older) = self.pending_older(&self.sched.runtimes[id], &d) {
            let key = older_key(&d, &older);
            // Bounded chunks (newest first) for a page spanning > MAX_PERIODS.
            let bt = |b: &Value| b.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
            let to = self.sched.runtimes[id].older_low.get(&key).map_or(older.to_index, |&l| self.sched.bars.partition_point(|b| bt(b) < l))
                .min(older.to_index).max(older.from_index);
            let lo = self.period_chunk(id, &d, older.from_index, to);
            let times = self.times_of(lo, to);
            let periods = match self.periods_for(id, &d, &times) { Ok(p) => p, Err(n) => return Ok(self.period_need(id, &d, n, ev)) };
            match plan_history_checked(&d.scope, d.revision, &self.sched.bars, ctx, lo, to, d.exhausted, &d.invalid_times) {
                Err(e) if e.code == "invalid_window" => {
                    let view = self.withdraw(id, &d, Some(older.from), Some(older.to));
                    let rt = self.sched.runtimes.get_mut(id).unwrap();
                    rt.older_done.insert(key.clone());
                    rt.older_low.remove(&key);
                    rt.older_cov.insert(key, ("unavailable".into(), 0));
                    let (c, nb) = rt.aggregate();
                    ev.push(json!({ "ev": "invalid", "id": id, "want": want, "from": older.from, "to": older.to, "reason": e.message, "view": view }));
                    rt.history_status(&mut ev, id, &c, nb);
                    return Ok(json!({ "act": "again", "events": ev }));
                }
                Err(e) => return Err(e),
                Ok(plan) => {
                    let cov = cov_str(plan.coverage);
                    let meta = json!({ "trimmed_from": plan.trimmed_from, "input_to": plan.input_to, "output_from": plan.output_from,
                        "range_from_time": plan.range_from_time, "range_to_time": plan.range_to_time, "coverage": cov });
                    let tok = self.token(id, Kind::Older { key, gen: self.sched.runtimes[id].older_gen, last: lo <= older.from_index, plan: meta, coverage: cov, need_before: plan.need_before, range: (plan.range_from_time, plan.range_to_time) });
                    return Ok(json!({ "act": "compute", "inst": inst, "token": tok.id, "op": OP_HISTORY, "body": with_periods(plan.body, periods), "scope_key": d.scope_key, "revision": d.revision, "events": ev }));
                }
            }
        }
        // Live tick: LiveInit or bounded LiveUpdate from the mirrored tail.
        // One bar beyond the window shows whether older canonical bars exist.
        let cap = live_window_cap(ctx) + 1;
        // Borrow the mirror tail in place (no per-tick clone of the window).
        let bars = std::mem::take(&mut self.sched.bars);
        let plan = self.plan_live_checked(id, &d.scope_key, &d.scope, ctx, &bars[n.saturating_sub(cap)..], &d.invalid_times);
        self.sched.bars = bars;
        let plan = plan?;
        // Nothing to update, but this basis has no live value for the newest
        // bar (dropped with the old basis, discarded in flight or withdrawn):
        // reinit, so the tail never depends on when the session was started.
        if plan.reason == "unchanged" && self.sched.runtimes[id].live_tail != Some(d.history_revision) {
            self.reset(id);
            return Ok(json!({ "act": "again", "events": ev }));
        }
        // A bar backfilled strictly inside the session span (or touched where
        // the session lacks its context) changes the inputs of itself and
        // every later output, but the reinit only emits
        // the newest bar: evict the overlay from it on and pull admitted
        // coverage back before it, so History recomputes the affected range.
        if plan.op == OP_LIVE_INIT && plan.reason == "rewrite" {
            if let Some(ti) = self.inserted.take() {
                let bt = |b: &Value| b.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
                let k = self.sched.bars.partition_point(|b| bt(b) < ti);
                let prev = k.checked_sub(1).map(|i| bt(&self.sched.bars[i]));
                let pre = format!("{id}/");
                for (key, col) in self.sched.vals.iter_mut() {
                    if !key.starts_with(&pre) { continue }
                    if let Some((_, ov)) = &mut col.ov { let _ = ov.split_off(&ti); }
                }
                let rt = self.sched.runtimes.get_mut(id).unwrap();
                rt.out_to = match (rt.out_to, prev) { (Some(o), Some(p)) => Some(o.min(p)), (_, p) => p };
            }
        }
        // Withdrawn (invalidated) outputs are restored by this live step only
        // if it re-emits them: a delta whose earliest touched bar is at/before
        // the hole and still inside the post-update window, or an init of the
        // hole bar itself. Otherwise (corrected bar left the window, or the
        // invalidation changed nothing) repair through History.
        if let Some(h) = self.sched.runtimes[id].hole.filter(|_| plan.reason != "invalid" && plan.reason != "invalid_window") {
            let first = plan.touched.iter().min().copied();
            let win0 = self.pending.get(id).and_then(|s| s.window.first()).map(|b| b.time);
            let ok = match plan.op {
                OP_LIVE_UPDATE => first.is_some_and(|f| f <= h) && win0.is_some_and(|w| w <= first.unwrap()),
                OP_LIVE_INIT => first.is_some_and(|f| f <= h),
                _ => false,
            };
            if !ok {
                self.pending.remove(id);
                let rt = self.sched.runtimes.get_mut(id).unwrap();
                rt.hist = None;
                rt.catch_up = true;
                ev.push(json!({ "ev": "log", "msg": "local plugin live repair via history", "id": id, "from": h }));
                return Ok(json!({ "act": "again", "events": ev }));
            }
        }
        // A (re)init outputs only its newest bar. If admitted outputs stop
        // before the bar preceding it (long hidden/asleep catch-up beyond the
        // window, failed session, ...), catch the missed bars up with the
        // canonical History first. Past an invalid boundary that History is
        // blocked: the missed bars are then explicitly unavailable.
        if plan.op == OP_LIVE_INIT {
            let o = self.sched.runtimes[id].out_to;
            let bt = |b: &Value| b.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
            let k = o.map_or(n, |o| self.sched.bars.partition_point(|b| bt(b) <= o));
            if k + 1 < n {
                self.pending.remove(id);
                let from = self.sched.bars.get(k).map(bt);
                let rt = self.sched.runtimes.get_mut(id).unwrap();
                rt.hist = None;
                rt.catch_up = true;
                ev.push(json!({ "ev": "log", "msg": "local plugin live catch-up via history", "id": id, "from": from }));
                return Ok(json!({ "act": "again", "events": ev }));
            }
        }
        if plan.op == 0 && plan.reason == "invalid_window" {
            let view = self.withdraw(id, &d, plan.touched.first().copied(), None);
            let rt = self.sched.runtimes.get_mut(id).unwrap();
            rt.live_basis = Some((d.scope_key.clone(), d.revision));
            ev.push(json!({ "ev": "invalid", "id": id, "want": want, "from": plan.touched.first(), "to": null, "reason": "live window spans invalid bucket", "view": view }));
            rt.status(&mut ev, id, "unavailable", "invalid_input_window", json!({ "coverage": "unavailable" }));
            return Ok(json!({ "act": "idle", "events": ev }));
        }
        let rt = self.sched.runtimes.get_mut(id).unwrap();
        if plan.op == 0 {
            rt.live_basis = Some((d.scope_key.clone(), d.revision));
            let blocked = rt.hist.as_ref().is_some_and(|h| h.blocked);
            if rt.state == "computing" || rt.state == "starting" || (rt.code == "invalid_input_window" && !blocked) {
                let l = rt.ready_label();
                let c = rt.coverage.clone();
                rt.status(&mut ev, id, &l, "", json!({ "coverage": c }));
            }
            return Ok(json!({ "act": "again", "events": ev }));
        }
        // Period baselines cover the OUTPUT bars only (LiveInit: newest bar;
        // LiveUpdate: first touched bar .. newest), never the whole warm-up
        // window, which for a large legal context spans more than MAX_PERIODS.
        let periods = if self.sched.runtimes[id].periods.is_empty() { None } else {
            let first = if plan.op == OP_LIVE_INIT { plan.touched.last().copied() } else { plan.touched.iter().min().copied() }.unwrap_or(i64::MAX);
            let bt = |b: &Value| b.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
            let k = self.sched.bars.partition_point(|b| bt(b) < first);
            let times = self.times_of(k, n);
            match self.periods_for(id, &d, &times) {
                Ok(p) => p,
                Err(need) => { self.pending.remove(id); return Ok(self.period_need(id, &d, need, ev)) }
            }
        };
        if plan.op == OP_LIVE_UPDATE && periods.as_ref().is_some_and(|p| p.len() > MAX_PERIODS) {
            // An update whose outputs alone exceed the host limit: drop the
            // session; the reinit catches the touched bars up via History.
            self.reset(id);
            let first = plan.touched.iter().min().copied().unwrap_or(i64::MAX);
            let bt = |b: &Value| b.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
            let k = self.sched.bars.partition_point(|b| bt(b) < first);
            let prev = k.checked_sub(1).map(|i| bt(&self.sched.bars[i]));
            let rt = self.sched.runtimes.get_mut(id).unwrap();
            rt.out_to = match (rt.out_to, prev) { (Some(o), Some(p)) => Some(o.min(p)), (_, p) => p };
            return Ok(json!({ "act": "again", "events": ev }));
        }
        let tok = self.token(id, Kind::Live { op: plan.op, touched: plan.touched.clone() });
        Ok(json!({ "act": "compute", "inst": inst, "token": tok.id, "op": plan.op, "body": with_periods(plan.body, periods), "scope_key": d.scope_key, "revision": d.revision, "events": ev }))
    }

    /// Mode label of the current demand (`source` / `aggregate`).
    fn mode_of(d: &Demand) -> String {
        serde_json::to_value(d.scope.mode).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default()
    }

    /// Withdraw `id`'s accepted values (History + overlay) in `[from, to]`
    /// (`None` = unbounded) for the demand's mode. Returns the view diff.
    fn withdraw(&mut self, id: &str, d: &Demand, from: Option<i64>, to: Option<i64>) -> Value {
        let (pre, suf) = (format!("{id}/"), format!("|{}", Self::mode_of(d)));
        let inside = |t: i64| from.is_none_or(|f| t >= f) && to.is_none_or(|x| t <= x);
        let mut view = View::default();
        for (k, col) in self.sched.vals.iter_mut().filter(|(k, _)| k.starts_with(&pre) && k.ends_with(&suf)) {
            for t in col.v.keys().copied().filter(|&t| inside(t)).collect::<Vec<_>>() { col.v.remove(&t); view.del(k, t) }
            if let Some((_, ov)) = &mut col.ov { ov.retain(|&t, _| !inside(t)) }
        }
        self.emit_view(view)
    }

    /// Drop every accepted value of `id` (fault / membership removal).
    fn drop_values(&mut self, id: &str, ev: &mut Vec<Value>) {
        let pre = format!("{id}/");
        let keys: Vec<String> = self.sched.vals.keys().filter(|k| k.starts_with(&pre)).cloned().collect();
        if keys.is_empty() { return }
        for k in &keys { self.sched.vals.remove(k); }
        let view = View { drop: keys, ..Default::default() };
        let view_json = self.emit_view(view);
        ev.push(json!({ "ev": "view", "id": id, "view": view_json }));
    }

    /// Explicit drop (package replace / params change): `{view}`.
    pub fn sched_drop(&mut self, id: &str) -> Value {
        let mut ev = Vec::new();
        self.drop_values(id, &mut ev);
        json!({ "view": ev.first().map(|e| e["view"].clone()) })
    }

    /// Synchronous invalidation before a canonical bar changes/is removed:
    /// the bucket itself is withdrawn from every column, and every enabled
    /// plugin conservatively withholds outputs at/after the earliest bucket
    /// (context is warm-up, not a finite influence bound).
    pub fn sched_invalidate(&mut self, times: &[i64]) -> Value {
        let mut view = View::default();
        let Some(&from) = times.iter().min() else { return self.emit_view(view) };
        {
            // Scoped: only lookups of the invalidated times are fenced/evicted.
            let s = &mut self.sched;
            s.pgen += 1;
            s.edit += 1;
            for &t in times {
                s.pinv.insert(t, s.pgen);
                if s.pinv.len() > PERIOD_CACHE_CAP * 8 { if let Some((_, g)) = s.pinv.pop_first() { s.pfloor = s.pfloor.max(g) } }
            }
            s.pcache.retain(|k, _| !times.contains(&(k.3 - 1)));
            s.pfail.retain(|k, _| !times.contains(&(k.3 - 1)));
            for rt in s.runtimes.values_mut() { rt.forget_older_from(from); rt.live_tail = None }
        }
        let enabled: Vec<String> = self.sched.runtimes.keys().map(|id| format!("{id}/")).collect();
        for (k, col) in self.sched.vals.iter_mut() {
            let all = enabled.iter().any(|p| k.starts_with(p));
            let hit = |t: i64| times.contains(&t) || (all && t >= from);
            for t in col.v.keys().copied().filter(|&t| hit(t)).collect::<Vec<_>>() { col.v.remove(&t); view.del(k, t) }
            if let Some((_, ov)) = &mut col.ov { ov.retain(|&t, _| !hit(t)) }
        }
        self.emit_view(view)
    }

    /// Merge one admitted output frame (`{times, series}`) into the accepted
    /// values: history/live precedence, bounded partial-range preservation,
    /// stale cutoff and changed-time calculation. Returns the view diff.
    fn merge(&mut self, id: &str, mode: &str, live: bool, out: &Value, stale_from: Option<i64>, range: (Option<i64>, Option<i64>), hrev: u64) -> View {
        let mut view = View::default();
        let fresh = |t: i64| stale_from.is_none_or(|s| t < s);
        let times: Vec<(usize, i64)> = out.get("times").and_then(Value::as_array).map(|a| a.iter().enumerate()
            .filter_map(|(i, t)| t.as_i64().map(|t| (i, t))).collect()).unwrap_or_default();
        let empty = serde_json::Map::new();
        let series = out.get("series").and_then(Value::as_object).unwrap_or(&empty);
        let (pre, suf) = (format!("{id}/"), format!("|{mode}"));
        let mut seen = BTreeSet::new();
        for (name, s) in series {
            let k = format!("{id}/{name}|{mode}");
            seen.insert(k.clone());
            let existed = self.sched.vals.contains_key(&k);
            let col = self.sched.vals.entry(k.clone()).or_default();
            if col.ov.as_ref().is_some_and(|(b, _)| *b != hrev) { col.ov = None }
            if live && col.ov.is_none() { col.ov = Some((hrev, BTreeMap::new())) }
            if live && existed {
                // Bounded delta: only the touched times of the live column.
                let ov = &mut col.ov.as_mut().unwrap().1;
                for &(i, t) in &times {
                    if !fresh(t) { continue }
                    let v = Cell::at(s, i);
                    if !(v.is_some() && col.v.get(&t) == v.as_ref()) { view.changed.insert(t); }
                    match v {
                        None => { if col.v.remove(&t).is_some() { view.del(&k, t) } ov.remove(&t); }
                        Some(v) => { if col.v.get(&t) != Some(&v) { view.set(&k, t, v.clone()) } col.v.insert(t, v.clone()); ov.insert(t, v); }
                    }
                }
                while ov.len() > OVERLAY_CAP { ov.pop_first(); }
                continue
            }
            // What this frame establishes: its fresh outputs and, for a
            // stateless History, the live session's values on top (History
            // never overwrites them).
            let mut fin: BTreeMap<i64, Cell> = BTreeMap::new();
            for &(i, t) in &times {
                if !fresh(t) { continue }
                if let Some(v) = Cell::at(s, i) {
                    if live { col.ov.as_mut().unwrap().1.insert(t, v.clone()); }
                    fin.insert(t, v);
                }
            }
            if !live { if let Some((_, ov)) = &col.ov { for (t, v) in ov { fin.insert(*t, v.clone()); } } }
            if !existed { view.shape = true }
            if col.v.is_empty() {
                // First result of the column: every value is new, and the
                // frame's map becomes the column as it is.
                if !fin.is_empty() {
                    view.changed.extend(fin.keys().copied());
                    view.cols.insert(k, (fin.iter().map(|(t, v)| (*t, v.clone())).collect(), Vec::new()));
                }
                col.v = fin;
                continue
            }
            let sets: Vec<(i64, Cell)> = fin.iter().filter(|(t, v)| col.v.get(t) != Some(v)).map(|(t, v)| (*t, v.clone())).collect();
            // Partial-range merge: cached values outside the recomputed
            // canonical range are preserved (never blanked by a bounded page),
            // so only that range is examined, not the whole column. Without a
            // range the frame replaces the column.
            let gone: Vec<i64> = match range.0 {
                Some(rf) if !live && existed => {
                    let rt = range.1.unwrap_or(0);
                    if rf > rt { Vec::new() } else { col.v.range(rf..=rt).map(|(t, _)| *t).filter(|t| !fin.contains_key(t)).collect() }
                }
                _ => col.v.keys().copied().filter(|t| !fin.contains_key(t)).collect(),
            };
            view.changed.extend(sets.iter().map(|(t, _)| *t).chain(gone.iter().copied()));
            for t in &gone { col.v.remove(t); }
            col.v.extend(fin);
            if !sets.is_empty() || !gone.is_empty() { view.cols.insert(k, (sets, gone)); }
        }
        if !live {
            let gone: Vec<String> = self.sched.vals.keys().filter(|k| k.starts_with(&pre) && k.ends_with(&suf) && !seen.contains(*k)).cloned().collect();
            for k in gone { self.sched.vals.remove(&k); view.drop.push(k); view.shape = true }
        }
        view
    }

    /// Fault `id` (stop/release, values dropped, no autorestart).
    fn fault(&mut self, id: &str, code: &str, ev: &mut Vec<Value>) {
        self.sched_retire(id, ev);
        self.drop_values(id, ev);
        let Some(rt) = self.sched.runtimes.get_mut(id) else { return };
        rt.fault = Some(code.to_string());
        rt.budget = None;
        ev.push(json!({ "ev": "log", "msg": "local plugin fault", "id": id, "code": code }));
        rt.status(ev, id, "fault", code, json!({}));
    }

    /// The driver could not publish an approved change (application/chart
    /// callback threw): the projection may no longer equal the accepted
    /// values, so fail the plugin truthfully as `presentation_error`.
    pub fn sched_presentation_fault(&mut self, id: &str) -> Value {
        let mut ev = Vec::new();
        if self.sched.runtimes.contains_key(id) { self.fault(id, "presentation_error", &mut ev) }
        json!({ "events": ev })
    }

    /// Outcome of the driver's Worker call for `token`. `error` = code on
    /// failure; `descriptor` = loaded plugin descriptor (JSON) for a load;
    /// `output` = the compute's output frame (once per completion).
    /// Returns `{more, events}`; a `result` event carries the approved view diff.
    pub fn sched_done(&mut self, id: &str, token: u64, error: Option<&str>, descriptor: Option<&Value>, output: Option<&Value>) -> Value {
        let mut ev = Vec::new();
        let Some(rt) = self.sched.runtimes.get_mut(id) else { return json!({ "more": false, "events": ev }) };
        // Fence: only the CURRENT in-flight token of the CURRENT incarnation.
        let tok = match rt.inflight.take() {
            Some(t) if t.id == token => t,
            other => { rt.inflight = other; return json!({ "more": false, "events": ev }) }
        };
        if tok.epoch != rt.epoch { return json!({ "more": true, "events": ev }) }
        let d = self.sched.demand.clone().expect("demand");
        let is_load = matches!(tok.kind, Kind::Load);
        // A successful compute without a parseable output frame is a plugin failure.
        let error = match (error, output, is_load) {
            (Some(c), _, _) => Some(c),
            (None, Some(o), false) if !o.is_object() => Some("invalid_output"),
            (None, None, false) => Some("invalid_output"),
            _ => None,
        };
        if let Some(code) = error {
            if let Kind::Live { .. } = tok.kind {
                if NONFATAL_LIVE.contains(&code) {
                    self.commit(id, false);
                    let rt = self.sched.runtimes.get_mut(id).unwrap();
                    rt.reinits += 1;
                    let key = format!("{}|{}", tok.scope_key, tok.revision);
                    let n = match &rt.live_reject { Some((k, n)) if *k == key => n + 1, _ => 1 };
                    rt.live_reject = Some((key, n));
                    if n >= MAX_LIVE_RETRIES {
                        rt.live_basis = Some((tok.scope_key.clone(), tok.revision));
                        let c = rt.coverage.clone();
                        rt.status(&mut ev, id, "stalled", code, json!({ "coverage": c }));
                        return json!({ "more": false, "events": ev });
                    }
                    return json!({ "more": true, "events": ev });
                }
            }
            if RELOAD_CODES.contains(&code) {
                rt_mut(self, id).loaded = false;
                self.reset(id);
                return json!({ "more": true, "events": ev });
            }
            // A COMPUTE failure on an obsolete compute basis (scope or history
            // basis replaced while in flight) has no authority over the new
            // basis. The Worker may be dead: release it and reload on the
            // current demand. Load/ABI failures and a mere live data-revision
            // advance never take this path (they still fault).
            if !is_load && (d.scope_key != tok.scope_key || d.history_revision != tok.history_revision) {
                self.sched_retire(id, &mut ev);
                ev.push(json!({ "ev": "log", "msg": "local plugin stale-basis failure discarded; reloading", "id": id, "code": code }));
                return json!({ "more": true, "events": ev });
            }
            self.fault(id, code, &mut ev);
            return json!({ "more": false, "events": ev });
        }
        let stale_from = if tok.revision != d.revision { changed_from_time(&tok.snap, &self.sched.bars) } else { None };
        let want = json!({ "scope_key": tok.scope_key, "revision": tok.revision, "history_revision": tok.history_revision, "mode": tok.mode });
        // Newest current bar before the stale cutoff (outputs there were admitted).
        // None left: just before the cutoff, so that every bar is caught up.
        let before_stale = stale_from.map(|sf| {
            let bt = |b: &Value| b.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
            let i = self.sched.bars.partition_point(|b| bt(b) < sf);
            if i > 0 { bt(&self.sched.bars[i - 1]) } else { sf - 1 }
        });
        let rt = self.sched.runtimes.get_mut(id).unwrap();
        // Borrowed, never copied: a History frame can hold millions of numbers.
        let out = output.unwrap_or(&Value::Null);
        match tok.kind {
            Kind::Load => {
                let desc = descriptor.cloned().unwrap_or(Value::Null);
                let desc = match desc { Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::Null), v => v };
                rt.live = desc.get("live").and_then(Value::as_bool).unwrap_or(false);
                let ctx = desc.get("context");
                let ok = |v: Option<&Value>| v.and_then(Value::as_u64).filter(|&n| n <= (1u64 << 53)).map(|n| n as usize);
                rt.ctx_bars = ok(ctx.and_then(|c| c.get("bars"))).unwrap_or(0);
                rt.ctx_per_tf = ctx.and_then(|c| c.get("per_tf")).and_then(Value::as_object)
                    .map(|m| m.iter().filter_map(|(k, v)| ok(Some(v)).map(|n| (k.clone(), n))).collect()).unwrap_or_default();
                rt.periods = match ctx.and_then(|c| c.get("periods")) {
                    None | Some(Value::Null) => Vec::new(),
                    Some(v) => match serde_json::from_value(v.clone()) {
                        Ok(p) => p,
                        Err(_) => { self.fault(id, "bad_descriptor", &mut ev); return json!({ "more": false, "events": ev }) }
                    },
                };
                rt.slots = output_slots(&desc);
                rt.loaded = true;
                rt.hist = None;
                rt.live_basis = None;
                self.reset(id);
                // Its outputs are known now: it may not fit the bars already cached.
                self.enforce_budget(&mut ev);
                let more = self.sched.runtimes.get(id).is_some_and(|rt| rt.budget.is_none());
                json!({ "more": more, "events": ev })
            }
            Kind::History { keep_time, cont, plan, coverage, need_before, range } => {
                if d.scope_key != tok.scope_key || d.history_revision != tok.history_revision { return json!({ "more": true, "events": ev }) }
                let hrev = if rt.live { tok.history_revision } else { tok.revision };
                // A continuation chunk extends the History downwards: its end
                // and admitted-output boundary stay those of the newest chunk.
                let prev = if cont { rt.hist.as_ref().filter(|h| h.keep_time == keep_time).map(|h| h.to_time) } else { None };
                let to_time = prev.unwrap_or(range.1);
                let base = if prev.is_some() { rt.out_to } else { range.1 };
                rt.hist = Some(Hist { scope_key: tok.scope_key.clone(), history_revision: hrev, keep_time, to_time, blocked: false, low: range.0,
                    basis: tok.history_revision, edit: tok.edit, invalid: tok.invalid.clone(), exhausted: tok.exhausted });
                rt.catch_up = false;
                rt.out_to = match (base, stale_from) {
                    (Some(to), Some(sf)) if sf <= to => before_stale,
                    (to, _) => to,
                };
                rt.tail_cov = Some((coverage, need_before));
                // The tail History restores withdrawn outputs from its start on;
                // a hole before the tail's requested start belongs to Older pages
                // (forgotten by the invalidation, so they recompute) or to no
                // requested range. Newer bars past `to_time` are live catch-up.
                if let Some(h) = rt.hole {
                    if stale_from.is_none() && range.0.is_none_or(|f| f <= h.max(keep_time.unwrap_or(h))) && to_time.is_none_or(|t| t >= h) { rt.hole = None }
                }
                rt.prune_older(&d);
                let (c, nb) = rt.aggregate();
                rt.push_plan("tail", &plan);
                let view = self.merge(id, &tok.mode, false, out, stale_from, range, d.history_revision);
                let view_json = self.emit_view(view);
                ev.push(json!({ "ev": "result", "id": id, "want": want, "kind": "history", "coverage": c, "need_before": nb,
                    "range_from": range.0, "range_to": range.1, "stale_from": stale_from, "view": view_json }));
                rt_mut(self, id).history_status(&mut ev, id, &c, nb);
                json!({ "more": true, "events": ev })
            }
            Kind::Older { key, gen, last, plan, coverage, need_before, range } => {
                if d.scope_key != tok.scope_key || d.history_revision != tok.history_revision { return json!({ "more": true, "events": ev }) }
                // Page progress forgotten (invalidation / validity change)
                // while this chunk was in flight: its inputs were replaced.
                // Only invalidations reaching this page (warm-up included) count.
                let page_to = key.rsplit('|').nth(1).and_then(|x| x.parse::<i64>().ok());
                let lost = rt.older_inv.front().is_none_or(|&(g, _)| g > gen + 1);
                if gen != rt.older_gen && (lost || rt.older_inv.iter().any(|&(g, f)| g > gen && page_to.is_none_or(|to| to >= f))) {
                    return json!({ "more": true, "events": ev })
                }
                match range.0.filter(|_| !last) {
                    // More (older) chunks of this page remain.
                    Some(low) => { rt.older_low.insert(key, low); }
                    None => {
                        rt.older_low.remove(&key);
                        rt.older_done.insert(key.clone());
                        rt.older_cov.insert(key, (coverage, need_before));
                    }
                }
                let (c, nb) = rt.aggregate();
                rt.push_plan("older", &plan);
                let view = self.merge(id, &tok.mode, false, out, stale_from, range, d.history_revision);
                let view_json = self.emit_view(view);
                ev.push(json!({ "ev": "result", "id": id, "want": want, "kind": "history", "older": true, "coverage": c, "need_before": nb,
                    "range_from": range.0, "range_to": range.1, "stale_from": stale_from, "view": view_json }));
                rt_mut(self, id).history_status(&mut ev, id, &c, nb);
                json!({ "more": true, "events": ev })
            }
            Kind::Period { .. } => json!({ "more": true, "events": ev }),
            Kind::Live { op, touched } => {
                self.commit(id, true);
                let rt = self.sched.runtimes.get_mut(id).unwrap();
                rt.ops[(op - 2) as usize] += 1;
                if d.scope_key != tok.scope_key || d.history_revision != tok.history_revision { return json!({ "more": true, "events": ev }) }
                rt.live_basis = Some((tok.scope_key.clone(), tok.revision));
                // Every live output includes the newest bar of its input.
                rt.live_tail = stale_from.is_none().then_some(tok.history_revision);
                if let (Some(h), Some(&t)) = (rt.hole, touched.iter().min()) {
                    if t <= h && stale_from.is_none_or(|s| s > h) { rt.hole = None }
                }
                // Coverage follows ADMITTED outputs: touched times at/after the
                // stale cutoff were not merged, and older outputs there were
                // computed on replaced inputs, so coverage ends before it.
                if let Some(&t) = touched.iter().filter(|&&t| stale_from.is_none_or(|s| t < s)).max() {
                    rt.out_to = Some(rt.out_to.map_or(t, |o| o.max(t)))
                }
                if let Some(sf) = stale_from {
                    if rt.out_to.is_some_and(|o| o >= sf) { rt.out_to = before_stale }
                    // Overlay values at/after the cutoff were computed on
                    // replaced inputs: evict them so the catch-up History is
                    // not overwritten by them (LiveInit only re-emits the tail).
                    let pre = format!("{id}/");
                    for (k, col) in self.sched.vals.iter_mut() {
                        if !k.starts_with(&pre) { continue }
                        if let Some((_, ov)) = &mut col.ov { let _ = ov.split_off(&sf); }
                    }
                }
                let view = self.merge(id, &tok.mode, true, out, stale_from, (None, None), d.history_revision);
                let view_json = self.emit_view(view);
                ev.push(json!({ "ev": "result", "id": id, "want": want, "kind": "live", "op": op, "touched": touched, "stale_from": stale_from, "view": view_json }));
                let rt = rt_mut(self, id);
                if rt.hist.as_ref().is_some_and(|h| h.blocked) {
                    rt.status(&mut ev, id, "unavailable", "invalid_input_window", json!({ "coverage": "unavailable" }));
                } else {
                    let l = rt.ready_label();
                    let c = rt.coverage.clone();
                    rt.status(&mut ev, id, &l, "", json!({ "coverage": c }));
                }
                json!({ "more": true, "events": ev })
            }
        }
    }

    /// Lowest index `k >= from` such that the outputs `[k, to)` need at most
    /// `MAX_PERIODS` period baselines (newest-first chunking; at least one
    /// bar per chunk, so every chunk makes progress). `from` when the plugin
    /// declares no periods or the whole range fits.
    fn period_chunk(&self, id: &str, d: &Demand, from: usize, to: usize) -> usize {
        let kinds = &self.sched.runtimes[id].periods;
        let Some(tfs) = tf_seconds(&d.scope.tf) else { return from };
        if kinds.is_empty() { return from }
        let to = to.min(self.sched.bars.len());
        let mut last: Vec<Option<i64>> = vec![None; kinds.len()];
        let mut count = 0usize;
        for i in (from..to).rev() {
            let Some(t) = self.sched.bars[i].get("time").and_then(Value::as_i64) else { continue };
            let starts: Vec<i64> = kinds.iter().map(|k| bar_period_start(*k, tfs, t)).collect();
            let add = starts.iter().zip(&last).filter(|(s, l)| **l != Some(**s)).count();
            if count + add > MAX_PERIODS && i + 1 < to { return i + 1 }
            count += add;
            for (l, s) in last.iter_mut().zip(starts) { *l = Some(s) }
        }
        from
    }

    fn times_of(&self, from: usize, to: usize) -> Vec<i64> {
        let n = self.sched.bars.len();
        self.sched.bars[from.min(n)..to.min(n).max(from.min(n))].iter().filter_map(|b| b.get("time").and_then(Value::as_i64)).collect()
    }

    /// Boundary references covering every period touched by `times`, for a
    /// periods-declaring plugin (`Ok(None)` otherwise: body unchanged, no
    /// lookup). Resolution order: the exact canonical bar `start - 1` in the
    /// shared mirror (no request), else the fetched cache; else the first
    /// missing key is returned for a broker fetch. Never an earlier bar.
    fn periods_for(&self, id: &str, d: &Demand, times: &[i64]) -> Result<Option<Vec<PeriodBaseline>>, PNeed> {
        let kinds = &self.sched.runtimes[id].periods;
        if kinds.is_empty() { return Ok(None) }
        let Some(tfs) = tf_seconds(&d.scope.tf) else { return Ok(Some(Vec::new())) };
        let mut want: Vec<(PeriodKind, i64)> = kinds.iter().flat_map(|k| times.iter().map(move |&t| (*k, bar_period_start(*k, tfs, t)))).collect();
        want.sort();
        want.dedup();
        let field = if d.scope.mode == Mode::Aggregate { "ac" } else { "cvd_usdt" };
        let bt = |v: &Value| v.get("time").and_then(Value::as_i64).unwrap_or(i64::MIN);
        let mut out = Vec::with_capacity(want.len());
        for (kind, start) in want {
            let t = start - 1;
            let value = if d.invalid_times.contains(&t) { None } else {
                match self.sched.bars.binary_search_by(|b| bt(b).cmp(&t)) {
                    Ok(i) => Some(input_bar(&self.sched.bars[i]).ok().and_then(|_| self.sched.bars[i].get(field).and_then(Value::as_f64)).filter(|x| x.is_finite())),
                    Err(_) => None,
                }.flatten().map(Some).or_else(|| {
                    let k = (d.scope_key.clone(), d.history_revision, kind, start);
                    self.sched.pcache.get(&k).copied()
                }).ok_or_else(|| {
                    let k = (d.scope_key.clone(), d.history_revision, kind, start);
                    if self.sched.pfail.get(&k) == Some(&self.sched.dseq) { PNeed::Wait } else { PNeed::Fetch(k) }
                })?
            };
            out.push(PeriodBaseline { kind, start, value });
        }
        Ok(Some(out))
    }

    /// A lookup is missing: issue it, or (unavailable on this demand) park
    /// the plugin with status `waiting` until the next accepted demand. The
    /// previous accepted values stay; nothing is computed with a fabricated null.
    fn period_need(&mut self, id: &str, d: &Demand, need: PNeed, mut ev: Vec<Value>) -> Value {
        match need {
            PNeed::Fetch(k) => self.period_fetch(id, d, k, ev),
            PNeed::Wait => {
                let q = self.sched.dseq;
                let rt = self.sched.runtimes.get_mut(id).unwrap();
                rt.pwait = Some(q);
                rt.status(&mut ev, id, "waiting", "period_unavailable", json!({}));
                json!({ "act": "idle", "events": ev })
            }
        }
    }

    fn period_fetch(&mut self, id: &str, d: &Demand, key: PKey, ev: Vec<Value>) -> Value {
        let gen = self.sched.pgen;
        let (kind, start) = (key.2, key.3);
        let tok = self.token(id, Kind::Period { key, gen });
        json!({ "act": "period", "token": tok.id, "kind": kind, "start": start, "time": start - 1,
            "scope": d.scope, "scope_key": d.scope_key, "history_revision": d.history_revision, "events": ev })
    }

    /// Broker response for a `period` action. `page`:
    /// - `{bars, invalid_times}`: an admitted current-epoch scoped canonical
    ///   page (`after = time - 1, limit = 1`). Only the EXACT renderable bar at
    ///   `start - 1` gives a value; an invalid time or a different/no row is
    ///   authoritative absence (`null`, cached for this basis).
    /// - `{aborted: true}`: the driver cancelled an obsolete request: discarded,
    ///   nothing recorded (the next plan re-resolves against current state).
    /// - `null`, `{unavailable: ..}` or a malformed page (transport failure,
    ///   timeout, non-OK, foreign epoch, stale row): RETRYABLE. Never cached
    ///   and never a null value: the plugin waits and the same key is fetched
    ///   again on the next accepted demand (same basis, no scope change).
    ///
    /// Late responses (epoch/scope/basis fence, scope change, invalidation of
    /// that boundary time) are discarded and re-resolved.
    pub fn sched_period_done(&mut self, id: &str, token: u64, page: Option<&Value>) -> Value {
        let ev: Vec<Value> = Vec::new();
        let Some(rt) = self.sched.runtimes.get_mut(id) else { return json!({ "more": false, "events": ev }) };
        let tok = match rt.inflight.take() {
            Some(t) if t.id == token => t,
            other => { rt.inflight = other; return json!({ "more": false, "events": ev }) }
        };
        let Kind::Period { key, gen } = tok.kind else { return json!({ "more": true, "events": ev }) };
        let t = key.3 - 1;
        let stale_epoch = tok.epoch != rt.epoch;
        let s = &self.sched;
        if stale_epoch || gen < s.pfloor || s.pinv.get(&t).is_some_and(|g| *g > gen) { return json!({ "more": true, "events": ev }) }
        let Some(d) = s.demand.as_ref() else { return json!({ "more": false, "events": ev }) };
        if d.scope_key != key.0 || d.history_revision != key.1 { return json!({ "more": true, "events": ev }) }
        let field = if d.scope.mode == Mode::Aggregate { "ac" } else { "cvd_usdt" };
        let page = page.filter(|p| p.is_object());
        if page.is_some_and(|p| p.get("aborted").is_some()) { return json!({ "more": true, "events": ev }) }
        let parsed = page.filter(|p| p.get("unavailable").is_none()).and_then(|p| {
            let bars = p.get("bars")?.as_array()?;
            let inv = p.get("invalid_times")?.as_array()?;
            if inv.iter().any(|x| x.as_i64() == Some(t)) { return Some(None) }
            match bars.first() {
                Some(b) if b.get("time").and_then(Value::as_i64) == Some(t) => {
                    // An exact row that is not a renderable bar is malformed (the
                    // server lists non-renderable rows in invalid_times).
                    input_bar(b).ok()?;
                    b.get(field).and_then(Value::as_f64).filter(|x| x.is_finite()).map(Some)
                }
                Some(b) if b.get("time").and_then(Value::as_i64).is_none() => None,
                _ => Some(None),
            }
        });
        let q = s.dseq;
        match parsed {
            Some(value) => {
                self.sched.pfail.remove(&key);
                let c = &mut self.sched.pcache;
                c.insert(key, value);
                while c.len() > PERIOD_CACHE_CAP { c.pop_first(); }
            }
            None => {
                let f = &mut self.sched.pfail;
                f.insert(key, q);
                while f.len() > PERIOD_CACHE_CAP { f.pop_first(); }
            }
        }
        json!({ "more": true, "events": ev })
    }

    /// Driver-visible diagnostics (readonly).
    pub fn sched_inspect(&self, id: &str) -> Value {
        let Some(rt) = self.sched.runtimes.get(id) else { return Value::Null };
        json!({ "id": id, "instance": rt.instance, "epoch": rt.epoch, "loaded": rt.loaded, "live": rt.live, "state": rt.state, "code": rt.code,
            "coverage": rt.coverage, "fault": rt.fault.as_ref().map(|c| json!({ "code": c })), "reinits": rt.reinits,
            "ops": { "2": rt.ops[0], "3": rt.ops[1] }, "plans": rt.plans, "lastPlan": rt.last_plan, "inflight": rt.inflight.is_some(),
            "blocked": rt.hist.as_ref().is_some_and(|h| h.blocked),
            // `need` against `limit` is why it is paused (`own`: its part of a
            // page total); it resumes once `need` is at most `resume`.
            "budget": rt.budget.map(|o| json!({ "own": o.own, "need": o.need, "limit": o.limit, "resume": o.limit / 8 * 7,
                "scope": if o.page { "page" } else { "indicator" }, "bars": self.sched.bars.len() })),
            "olderDone": rt.older_done, "olderCov": rt.older_cov.iter().map(|(k, (c, n))| (k.clone(), json!({ "coverage": c, "needBefore": n }))).collect::<serde_json::Map<_, _>>() })
    }
    /// Accepted values of `id` (tests/diagnostics): `{key: {time: value}}`.
    pub fn sched_values_json(&self, id: &str) -> Value {
        let pre = format!("{id}/");
        Value::Object(self.sched.vals.iter().filter(|(k, _)| k.starts_with(&pre))
            .map(|(k, c)| (k.clone(), Value::Object(c.v.iter().map(|(t, v)| (t.to_string(), v.to_value())).collect()))).collect())
    }
    pub fn sched_running(&self) -> Vec<String> {
        self.sched.runtimes.iter().filter(|(_, rt)| rt.loaded).map(|(k, _)| k.clone()).collect()
    }
}
