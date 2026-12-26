//! Deterministic randomized model test of the Rust scheduler (sched.rs).
//!
//! The REAL [`Coordinator`] is driven through its JSON dispatcher by a small
//! model of the two JS layers around it, following their actual contracts:
//! * page (app.js): canonical cache edits, `invalidate` before an in-place
//!   change, which edits move the history basis, and quality-only changes that
//!   never reach the coordinator at all (that filter is owned by JS and tested
//!   there: tests/quality-tail.test.mjs, tests/app-quality-cache.test.cjs);
//! * driver (host-bridge.js): tail/full transport, one Worker call per plugin,
//!   supersede on scope change, and a projection built ONLY from view diffs.
//!
//! The Worker is the real SDK `Instance`, so every planned body must be
//! accepted by the actual live-session bookkeeping. Every write gets a fresh
//! price, so a value computed on replaced input can never pass by accident.
//!
//! Always (after every step): accepted values equal the driver's projection,
//! exist only at canonical times, and are exact for the current cache unless a
//! structural edit is still being recomputed. After settling: every requested
//! bar has a value, or the plugin says explicitly why not.
//!
//! Replay one seed: `CVD_SCHED_SEEDS=17..18 cargo test --test sched_model random`.
use cvd_browser_coordinator::{ffi, Coordinator};
use cvd_indicator_sdk::author::Instance;
use cvd_indicator_sdk::*;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

type Res<T = ()> = Result<T, String>;
macro_rules! ensure { ($c:expr, $($m:tt)+) => { if !$c { return Err(format!($($m)+)) } } }

/// splitmix64: fixed, dependency-free, identical on every platform.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize { (self.next() % n.max(1) as u64) as usize }
    fn one_in(&mut self, n: usize) -> bool { self.below(n) == 0 }
    fn pick<T: Copy>(&mut self, v: &[T]) -> T { v[self.below(v.len())] }
}

// ---------------------------------------------------------------- the plugin

/// Value of bar `i`: depends on its price, its `ctx` predecessors and their
/// spacing. `None` (explicit gap) without full context. Integer-exact.
fn roll(ctx: usize, i: usize, at: impl Fn(usize) -> (i64, f64)) -> Option<f64> {
    (i >= ctx).then(|| (0..=ctx).map(|j| (2 * j + 1) as f64 * at(i - j).1).sum::<f64>() + (at(i).0 - at(i - ctx).0) as f64)
}

/// `C` context bars on 1m (one more on 5m), `L` = supports live sessions.
struct Roll<const C: u32, const L: bool>;
impl<const C: u32, const L: bool> Indicator for Roll<C, L> {
    type Domain = Bars;
    fn descriptor() -> Descriptor {
        Descriptor {
            id: "roll".into(), version: "1.0.0".into(), name: "Roll".into(), description: String::new(), abi: abi::ABI_VERSION,
            context: ContextSpec { bars: C, per_tf: [("5m".to_string(), C + 1)].into(), ..Default::default() },
            params: vec![], inputs: vec![InputField::Price],
            outputs: vec![OutputSpec { key: "x".into(), label: String::new(), pane: Pane::Price, pane_group: None, colors: vec![], widths: vec![],
                readout_only: false, kind: OutputKind::Line }],
            live: L,
        }
    }
    fn new(_: &ParamValues) -> Result<Self, PluginError> { Ok(Roll) }
    fn compute(&mut self, i: BarsInput<'_>) -> Result<author::SeriesSet, PluginError> {
        let values = (i.output_from..i.bars.len()).map(|k| roll(i.ctx.context_bars, k, |x| (i.bars[x].time, i.bars[x].price_close))).collect();
        Ok([("x".to_string(), SeriesValues::Line { values })].into())
    }
}
trait Worker { fn invoke(&mut self, op: u32, body: &str) -> Result<Output, PluginError>; }
impl<P: Indicator<Domain = Bars>> Worker for Instance<P> {
    fn invoke(&mut self, op: u32, body: &str) -> Result<Output, PluginError> { Instance::invoke(self, op, body.as_bytes()) }
}
fn boot<P: Indicator<Domain = Bars>>() -> (Box<dyn Worker>, Value) {
    (Box::new(Instance::<P>::create(b"{}").unwrap()), serde_json::to_value(P::descriptor()).unwrap())
}

const PLUGS: [(&str, usize, bool); 4] = [("live0", 0, true), ("live3", 3, true), ("hist0", 0, false), ("hist3", 3, false)];
fn load(id: &str) -> (Box<dyn Worker>, Value) {
    match id { "live0" => boot::<Roll<0, true>>(), "live3" => boot::<Roll<3, true>>(), "hist0" => boot::<Roll<0, false>>(), _ => boot::<Roll<3, false>>() }
}

// ----------------------------------------------------------------- the model

#[derive(Clone)]
struct Call { token: u64, load: bool, op: u32, body: String, key: String, rev: u64, hrev: u64, cov: &'static str }

struct Plug {
    id: &'static str, base_ctx: usize, live: bool, on: bool, key: u32,
    worker: Option<Box<dyn Worker>>,
    call: Option<Call>,
    /// Tokens whose call was cancelled or already answered.
    ghosts: Vec<u64>,
    /// Times a structural edit changed without an `invalidate`: the old value
    /// may stay visible until this plugin settles.
    stale_ok: BTreeSet<i64>,
    fault: bool,
    rejects: (String, u32),
    ops: Vec<u32>,
    /// Coverage judged when the last admitted tail History was planned.
    tail_cov: &'static str,
}

/// Deliberate defects that prove the checker is not vacuous.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Plant { None, WrongValue, MissingBar, NoInvalidate, LostView }

#[derive(Clone, Copy, PartialEq)]
enum Pub { Same, Tail, Hist }

type Stats = BTreeMap<&'static str, u64>;

struct World {
    c: Coordinator,
    plugs: Vec<Plug>,
    proj: BTreeMap<String, BTreeMap<i64, Value>>,
    scope: usize,
    bars: BTreeMap<i64, (f64, u64)>,
    poison: BTreeSet<i64>,
    rev: u64, hrev: u64,
    want: Option<i64>,
    older: Vec<(i64, i64)>,
    exhausted: bool,
    sent: Option<(String, u64, usize)>,
    /// Bars whose newest quality never crossed (JS does not publish it).
    unsent_quality: BTreeSet<i64>,
    serial: u64,
    stats: Stats,
    plant: Plant,
}

const RELOADS: [&str; 5] = ["superseded", "stale", "replaced", "disabled", "terminated"];
const FATAL: [&str; 3] = ["trap", "timeout", "invalid_output"];
const NONFATAL: [&str; 3] = ["sequence_gap", "stale_revision", "invalid_input"];
/// app.js LIVE_REPLACE_DEPTH: deeper same-time corrections move the history basis.
const REPLACE_DEPTH: usize = cvd_indicator_sdk::live_window::LIVE_REPLACE_DEPTH;

fn events<'a>(r: &'a Value, kind: &str) -> Vec<&'a Value> { r["events"].as_array().map(|a| a.iter().filter(|e| e["ev"] == kind).collect()).unwrap_or_default() }

impl World {
    fn new(plant: Plant) -> Self {
        let plugs = PLUGS.iter().map(|&(id, base_ctx, live)| Plug { id, base_ctx, live, on: true, key: 0, worker: None, call: None, ghosts: vec![],
            stale_ok: BTreeSet::new(), fault: false, rejects: Default::default(), ops: vec![], tail_cov: "none" }).collect();
        let mut w = World { c: Coordinator::new(), plugs, proj: BTreeMap::new(), scope: 0, bars: BTreeMap::new(), poison: BTreeSet::new(), rev: 0, hrev: 0,
            want: None, older: vec![], exhausted: false, sent: None, unsent_quality: BTreeSet::new(), serial: 0, stats: Stats::new(), plant };
        w.members().unwrap();
        w
    }
    fn hit(&mut self, k: &'static str) { *self.stats.entry(k).or_default() += 1 }
    fn cmd(&mut self, v: Value) -> Value { ffi::dispatch(&mut self.c, &v).unwrap_or_else(|e| panic!("{v}: {e:?}")) }
    fn step_secs(&self) -> i64 { if self.scope == 0 { 60 } else { 300 } }
    fn key(&self) -> String { format!("scope{}", self.scope) }
    fn ctx(&self, p: usize) -> usize { self.plugs[p].base_ctx + self.scope }
    fn price(&mut self) -> f64 { self.serial += 1; self.serial as f64 }
    fn rows(&self) -> Vec<(i64, f64)> { self.bars.iter().map(|(t, b)| (*t, b.0)).collect() }
    fn poisoned(&self, from: i64, to: i64) -> bool { from <= to && self.poison.range(from..=to).next().is_some() }

    /// Reference values of the current cache. `None` = explicit gap: warm-up,
    /// or the computation window would bridge an invalid bucket.
    fn expected(&self, ctx: usize) -> BTreeMap<i64, Option<f64>> {
        let r = self.rows();
        (0..r.len()).map(|i| (r[i].0, roll(ctx, i, |x| r[x]).filter(|_| !self.poisoned(r[i - ctx].0, r[i].0)))).collect()
    }
    fn keep(&self) -> usize { self.want.map_or(0, |w| self.bars.range(..w).count()) }
    /// One requested index range -> (blocked by an invalid bucket, coverage).
    fn judge(&self, ctx: usize, lo: usize, hi: usize) -> (bool, &'static str) {
        let r = self.rows();
        let from = lo.saturating_sub(ctx);
        let blocked = from < hi && self.poisoned(r[from].0, r[hi - 1].0);
        (blocked, if blocked { "unavailable" } else if lo == hi { if self.exhausted { "unavailable" } else { "warming" } }
            else if lo >= ctx { "ready" } else if hi - from <= ctx && !self.exhausted { "warming" } else { "partial" })
    }
    fn tail_judge(&self, p: usize) -> (bool, &'static str) { self.judge(self.ctx(p), self.keep(), self.bars.len()) }
    /// Edit the cache without an `invalidate`: remember what became outdated.
    fn structural(&mut self, f: impl FnOnce(&mut Self)) {
        let before: Vec<_> = (0..self.plugs.len()).map(|p| self.expected(self.ctx(p))).collect();
        f(self);
        for (p, old) in before.into_iter().enumerate() {
            let new = self.expected(self.ctx(p));
            self.plugs[p].stale_ok.extend(old.iter().filter(|(t, v)| new.get(t).is_some_and(|n| n != *v)).map(|(t, _)| *t));
        }
    }

    // ---- driver side

    fn view(&mut self, v: &Value) {
        if self.plant == Plant::LostView && self.stats.get("view").is_some_and(|n| n % 17 == 3) { self.hit("view"); return }
        self.hit("view");
        if v["clear"] == true { self.proj.clear() }
        for k in v["drop"].as_array().into_iter().flatten() { self.proj.remove(k.as_str().unwrap()); }
        for (k, d) in v["cols"].as_object().into_iter().flatten() {
            let col = self.proj.entry(k.clone()).or_default();
            for s in d["set"].as_array().unwrap() { col.insert(s[0].as_i64().unwrap(), s[1].clone()); }
            for t in d["del"].as_array().unwrap() { col.remove(&t.as_i64().unwrap()); }
        }
    }
    fn cancel(&mut self, p: usize) {
        let pl = &mut self.plugs[p];
        pl.worker = None;
        if let Some(c) = pl.call.take() { pl.ghosts.push(c.token) }
    }
    fn absorb(&mut self, r: &Value) {
        for e in r["events"].as_array().into_iter().flatten() {
            if e["view"].is_object() { self.view(&e["view"].clone()) }
            let p = self.plugs.iter().position(|p| e["id"] == p.id);
            match (e["ev"].as_str().unwrap(), p) {
                ("disable", Some(p)) => self.cancel(p),
                ("log", _) if e["msg"].as_str().unwrap().contains("catch-up") => self.hit("live catch-up"),
                ("log", _) if e["msg"].as_str().unwrap().contains("repair") => self.hit("live repair"),
                _ => {}
            }
        }
    }
    fn members(&mut self) -> Res {
        let list: Vec<Value> = self.plugs.iter().filter(|p| p.on).map(|p| json!({ "id": p.id, "load_key": format!("k{}", p.key) })).collect();
        let r = self.cmd(json!({ "cmd": "plugins", "list": list }));
        self.absorb(&r);
        Ok(())
    }
    fn invalidate(&mut self, times: &[i64]) {
        if self.plant == Plant::NoInvalidate { return }
        let v = self.cmd(json!({ "cmd": "invalidate", "times": times }));
        self.view(&v);
    }
    /// app.js publishLocalDemand + host-bridge setDemand.
    fn publish(&mut self, kind: Pub, changed_from: Option<usize>, cancel: bool) -> Res {
        if kind != Pub::Same { self.rev += 1 }
        if kind == Pub::Hist { self.hrev += 1 }
        let rows: Vec<Value> = self.bars.iter().map(|(t, (px, q))| {
            let mut b = json!({ "time": t, "trades": 1 });
            for f in ["po", "ph", "pl", "apo", "aph", "apl", "apc", "cvd_usdt", "ac", "delta_usdt", "ad", "bvb", "abvb", "svb", "asvb", "buy_volume_usdt",
                "agb", "sell_volume_usdt", "ags"] { b[f] = json!(1.0) }
            b["price_close"] = json!(px);
            if *q > 0 { b["quality"] = json!({ "observed": q }) }
            b
        }).collect();
        let idx = |t: i64| rows.partition_point(|b| b["time"].as_i64().unwrap() < t);
        let n = rows.len();
        let older: Vec<Value> = self.older.iter().map(|&(f, t)| (idx(f), idx(t + 1), f, t)).filter(|r| r.1 > r.0)
            .map(|(a, b, f, t)| json!({ "from_index": a, "to_index": b, "from": f, "to": t })).collect();
        let key = self.key();
        let mut d = json!({ "cmd": "demand", "scope_key": key, "revision": self.rev, "history_revision": self.hrev, "exhausted": self.exhausted,
            "scope": { "exchange": "e", "market": "spot", "symbol": "S", "tf": if self.scope == 0 { "1m" } else { "5m" }, "mode": "source" },
            "want_from_index": self.want.map_or(0, idx), "want_to_index": n, "older_ranges": older, "invalid_times": self.poison });
        let full = d.clone();
        let tail = self.sent.as_ref().filter(|(k, h, len)| *k == key && *h == self.hrev && n >= *len).map(|s| s.2.saturating_sub(1).min(changed_from.unwrap_or(usize::MAX)));
        let mut r = json!({ "need_full": true });
        if let Some(from) = tail {
            d["tail"] = json!(rows[from.min(n)..]);
            d["len"] = json!(n);
            r = self.cmd(d);
            ensure!(r["need_full"] == false, "a stable-prefix tail must apply: {r}");
            let first = self.bars.keys().nth(from).copied().unwrap_or(i64::MAX);
            self.unsent_quality.retain(|t| *t < first);
            self.hit("tail demand");
        }
        if r["need_full"] == true {
            let mut d = full;
            d["bars"] = json!(rows);
            r = self.cmd(d);
            ensure!(r["need_full"] == false, "full demand refused");
            self.unsent_quality.clear();
            self.hit("full demand");
        }
        self.sent = Some((key, self.hrev, n));
        self.view(&r["view"].clone());
        for s in r["supersede"].as_array().unwrap() {
            let p = self.plugs.iter().position(|p| s["id"] == p.id).unwrap();
            // The bridge only reports a supersede that really cancelled a call;
            // otherwise that call completes later against the new scope.
            if cancel && self.plugs[p].call.is_some() {
                self.cancel(p);
                self.cmd(json!({ "cmd": "superseded", "plugin": s["id"] }));
                self.hit("superseded call");
            }
        }
        Ok(())
    }
    fn pending(&mut self, p: usize) -> bool { let id = self.plugs[p].id; self.cmd(json!({ "cmd": "pending", "plugin": id })) == true }
    fn inspect(&mut self, p: usize) -> Value { let id = self.plugs[p].id; self.cmd(json!({ "cmd": "inspect", "plugin": id })) }

    /// One `next`; installs the Worker call it asks for.
    fn issue(&mut self, p: usize) -> Res {
        if !self.plugs[p].on || self.plugs[p].call.is_some() { return Ok(()) }
        let id = self.plugs[p].id;
        let a = self.cmd(json!({ "cmd": "next", "plugin": id }));
        self.absorb(&a);
        let load = a["act"] == "load";
        if !load && a["act"] != "compute" { return Ok(()) }
        let op = a["op"].as_u64().unwrap_or(0) as u32;
        if !load {
            ensure!(self.plugs[p].worker.is_some(), "{id}: op {op} planned for a released Worker");
            ensure!(a["scope_key"] == self.key() && a["revision"] == self.rev, "{id}: plan is not for the current demand");
            ensure!(self.plugs[p].live || op == 1, "{id}: live op {op} for a non-live plugin");
            self.plugs[p].ops.push(op);
            self.hit(["", "History issued", "LiveInit issued", "LiveUpdate issued"][op as usize]);
        }
        self.plugs[p].call = Some(Call { token: a["token"].as_u64().unwrap(), load, op, body: a["body"].as_str().unwrap_or("").into(), key: self.key(), rev: self.rev, hrev: self.hrev, cov: self.tail_judge(p).1 });
        Ok(())
    }
    /// Answer the plugin's in-flight call; `error` = injected failure code.
    fn complete(&mut self, p: usize, error: Option<&str>) -> Res {
        let Some(call) = self.plugs[p].call.take() else { return Ok(()) };
        let id = self.plugs[p].id;
        let obsolete = call.key != self.key() || call.hrev != self.hrev;
        let mut done = json!({ "cmd": "done", "plugin": id, "token": call.token });
        if let Some(code) = error { done["error"] = json!(code) }
        else if call.load {
            let (w, d) = load(id);
            self.plugs[p].worker = Some(w);
            done["descriptor"] = d;
        } else {
            let out = self.plugs[p].worker.as_mut().unwrap().invoke(call.op, &call.body).map_err(|e| format!("{id}: SDK refused planned op {}: {e}", call.op))?;
            let mut out = serde_json::to_value(out).unwrap();
            let n = out["times"].as_array().unwrap().len();
            if self.plant == Plant::WrongValue && n > 0 { out["series"]["x"]["values"][n - 1] = json!(-1.0) }
            if self.plant == Plant::MissingBar && n > 1 {
                out["times"].as_array_mut().unwrap().remove(n / 2);
                out["series"]["x"]["values"].as_array_mut().unwrap().remove(n / 2);
            }
            done["output"] = out;
        }
        self.plugs[p].ghosts.push(call.token);
        let r = self.cmd(done);
        self.absorb(&r);
        let fault = events(&r, "status").iter().any(|e| e["state"] == "fault");
        let results = events(&r, "result");
        match error {
            None if call.load => ensure!(!fault, "{id}: clean load faulted: {r}"),
            None if obsolete => {
                ensure!(results.is_empty() && !fault, "{id}: result of an obsolete basis admitted: {r}");
                self.hit("obsolete success discarded");
            }
            None => {
                // An older page may be withdrawn by an invalidation meanwhile.
                ensure!(results.len() == 1 || (call.op == 1 && call.rev != self.rev && results.is_empty()), "{id}: op {} not admitted: {r}", call.op);
                if let Some(e) = results.first() {
                    self.hit(["", "History admitted", "LiveInit admitted", "LiveUpdate admitted"][call.op as usize]);
                    if e["older"] == true { self.hit("older page admitted") } else if call.op == 1 { self.plugs[p].tail_cov = call.cov }
                    if e["stale_from"].is_i64() { self.hit("admitted with stale cutoff") }
                } else { self.hit("older chunk discarded") }
            }
            Some(code) if RELOADS.contains(&code) => {
                ensure!(!fault && results.is_empty(), "{id}: reload code {code} faulted");
                self.plugs[p].worker = None;
                self.hit("reload");
            }
            Some(code) if call.op > 1 && NONFATAL.contains(&code) => {
                let key = format!("{}|{}", call.key, call.rev);
                let rj = &mut self.plugs[p].rejects;
                *rj = (key.clone(), if rj.0 == key { rj.1 + 1 } else { 1 });
                let (n, stalled) = (rj.1, events(&r, "status").iter().any(|e| e["state"] == "stalled"));
                ensure!(!fault && stalled == (n >= 2), "{id}: live rejection {n} of one revision, stalled={stalled}");
                self.hit(if stalled { "stalled" } else { "live rejection retried" });
            }
            Some(code) => {
                // Only a failure on the current basis (or of the load) is the plugin's fault.
                ensure!(fault == (call.load || !obsolete), "{id}: {code} obsolete={obsolete} load={} fault={fault}", call.load);
                self.plugs[p].fault = fault;
                self.hit(if fault { "fault" } else { "obsolete failure discarded" });
            }
        }
        Ok(())
    }
    /// A late answer of a cancelled/answered call has no effect at all.
    fn ghost(&mut self, p: usize, e: &mut Rng) -> Res {
        if self.plugs[p].ghosts.is_empty() { return Ok(()) }
        let token = self.plugs[p].ghosts[e.below(self.plugs[p].ghosts.len())];
        let id = self.plugs[p].id;
        let before = (self.inspect(p), self.c.sched_values_json(id));
        let mut d = json!({ "cmd": "done", "plugin": id, "token": token });
        match e.below(4) {
            0 => d["error"] = json!("trap"),
            1 => d["error"] = json!("superseded"),
            2 => d["descriptor"] = json!({ "live": false, "context": { "bars": 99 } }),
            _ => { let t: Vec<i64> = self.bars.keys().copied().collect(); d["output"] = json!({ "series": { "x": { "type": "line", "values": vec![-7.0; t.len()] } }, "times": t }) }
        }
        let r = self.cmd(d);
        ensure!(r["more"] == false && r["events"] == json!([]), "{id}: ghost token {token} had authority: {r}");
        ensure!(before == (self.inspect(p), self.c.sched_values_json(id)), "{id}: ghost token {token} changed state");
        self.hit("ghost ignored");
        Ok(())
    }

    // ---- page side

    fn fill(&mut self, e: &mut Rng) -> Res {
        let n = e.pick(&[1, 2, 3, 4, 40, 66, 70, 90, 140, 200]);
        let mut i = 5000;
        for _ in 0..n {
            let px = self.price();
            self.bars.insert(i * self.step_secs(), (px, 0));
            i += if e.one_in(25) { 2 } else { 1 };
        }
        self.want = self.bars.keys().next().copied();
        self.exhausted = e.one_in(3);
        self.publish(Pub::Hist, None, false)
    }
    fn append(&mut self, k: usize, gap: bool) -> Res {
        let mut t = *self.bars.keys().next_back().unwrap();
        for j in 0..k {
            t += self.step_secs() * if gap && j == 0 { 2 } else { 1 };
            while self.poison.contains(&t) { t += self.step_secs() }
            let px = self.price();
            self.bars.insert(t, (px, 0));
        }
        self.publish(Pub::Tail, None, false)
    }
    /// Same-time correction of the `depth`-th newest bar (1 = newest).
    fn correct(&mut self, depth: usize) -> Res {
        let n = self.bars.len();
        let i = n - depth.clamp(1, n);
        let t = *self.bars.keys().nth(i).unwrap();
        self.invalidate(&[t]);
        self.bars.get_mut(&t).unwrap().0 = { self.serial += 1; self.serial as f64 };
        if i + 1 == n { self.publish(Pub::Tail, None, false) }
        else if n - i <= REPLACE_DEPTH { self.publish(Pub::Tail, Some(i), false) }
        else { self.publish(Pub::Hist, None, false) }
    }
    /// JS owns this filter: canonical state only, no invalidate, no demand.
    fn quality(&mut self, depth: usize) {
        let n = self.bars.len();
        let t = *self.bars.keys().nth(n - depth.clamp(1, n)).unwrap();
        self.serial += 1;
        self.bars.get_mut(&t).unwrap().1 = self.serial;
        self.unsent_quality.insert(t);
        self.hit("quality-only edit");
    }
    fn prepend(&mut self, k: usize, user_page: bool, exhausted: bool) -> Res {
        let first = *self.bars.keys().next().unwrap();
        let s = self.step_secs();
        self.structural(|w| for t in (1..=k as i64).map(|j| first - j * s) {
            if !w.poison.contains(&t) { let px = w.price(); w.bars.insert(t, (px, 0)); }
        });
        // Requested ranges are disjoint: bars refetched inside one belong to it.
        let to = self.older.iter().map(|o| o.0).chain(self.want).fold(first, i64::min) - s;
        let from = first - k as i64 * s;
        if user_page && from <= to { self.older.push((from, to)) }
        self.exhausted = exhausted;
        self.publish(Pub::Hist, None, false)
    }
    /// Late bar in a bucket that was missing, or the repair of an invalid one.
    fn insert(&mut self, t: i64) -> Res {
        let repair = self.poison.contains(&t);
        let newest = self.bars.keys().next_back().is_none_or(|l| *l < t);
        self.structural(|w| { let px = w.price(); w.poison.remove(&t); w.bars.insert(t, (px, 0)); });
        if repair { self.hit("invalid bucket repaired") } else { self.hit("late insertion") }
        if newest { self.publish(Pub::Tail, None, false)? }
        self.publish(Pub::Hist, None, false)
    }
    fn poison(&mut self, t: i64) -> Res {
        self.invalidate(&[t]);
        self.bars.remove(&t);
        self.unsent_quality.remove(&t);
        self.poison.insert(t);
        self.hit("bucket invalidated");
        self.publish(Pub::Hist, None, false)
    }

    // ---- properties

    /// Holds after every single step, settled or not.
    fn sound(&mut self) -> Res {
        for p in 0..self.plugs.len() {
            let (id, ctx) = (self.plugs[p].id, self.ctx(p));
            let vals = self.c.sched_values_json(id);
            let col: BTreeMap<i64, Value> = vals.get(format!("{id}/x|source")).and_then(Value::as_object).map(|m| m.iter().map(|(t, v)| (t.parse().unwrap(), v.clone())).collect()).unwrap_or_default();
            let proj = self.proj.get(&format!("{id}/x|source")).cloned().unwrap_or_default();
            ensure!(col == proj, "{id}: view diffs do not reproduce the accepted values");
            ensure!(col.is_empty() || (self.plugs[p].on && !self.plugs[p].fault), "{id}: withdrawn/faulted plugin keeps values");
            let want = self.expected(ctx);
            for (t, v) in &col {
                let Some(w) = want.get(t) else { return Err(format!("{id}: value at non-canonical time {t}")) };
                if self.plugs[p].stale_ok.contains(t) { continue }
                ensure!(v.as_f64() == *w, "{id}: value at {t} is {v}, current input gives {w:?}");
            }
            self.stats.entry("values checked").and_modify(|n| *n += col.len() as u64).or_default();
        }
        Ok(())
    }

    /// Drive one plugin, or all of them, to quiescence without failures.
    fn finish(&mut self, p: usize) -> Res {
        let mut turns = 0;
        while self.plugs[p].on && (self.plugs[p].call.is_some() || self.pending(p)) {
            turns += 1;
            ensure!(turns < 64, "{}: does not settle, ops {:?}", self.plugs[p].id, self.plugs[p].ops);
            self.issue(p)?;
            self.sound()?;
            self.complete(p, None)?;
            self.sound()?;
        }
        Ok(())
    }
    fn drain(&mut self) -> Res {
        for p in 0..self.plugs.len() { self.finish(p)? }
        ensure!(self.cmd(json!({ "cmd": "idle" })) == true, "settled plugins but scheduler not idle");
        Ok(())
    }

    /// Settled: every requested bar has its value, or the reason is explicit.
    fn settled(&mut self) -> Res {
        self.drain()?;
        let r = self.rows();
        let n = r.len();
        let at = |t: i64| r.partition_point(|b| b.0 < t);
        for p in 0..self.plugs.len() {
            // A structural edit is only settled inside the requested ranges.
            let keep = self.keep();
            let done = |t: &i64| at(*t) >= keep || self.older.iter().any(|(f, to)| (f..=to).contains(&t));
            self.plugs[p].stale_ok.retain(|t| !done(t));
            if !self.plugs[p].on { continue }
            let (id, ctx, live) = (self.plugs[p].id, self.ctx(p), self.plugs[p].live);
            let i = self.inspect(p);
            ensure!(i["fault"].is_null() != self.plugs[p].fault, "{id}: fault state {i}");
            if self.plugs[p].fault { ensure!(i["state"] == "fault", "{id}: silent fault"); self.hit("settled fault"); continue }
            if n == 0 { self.hit("settled empty"); continue }
            if i["state"] == "stalled" {
                ensure!(self.plugs[p].rejects == (format!("{}|{}", self.key(), self.rev), 2), "{id}: stalled without two rejections of this revision");
                self.hit("settled stalled");
                continue
            }
            let want = self.expected(ctx);
            let have = self.proj.get(&format!("{id}/x|source")).cloned().unwrap_or_default();
            // A live plugin keeps its unblocked History when an invalid bucket
            // becomes interior by appends only: it then resumes after it.
            let (blocked, planned) = (i["blocked"] == true, if live { self.plugs[p].tail_cov } else { "" });
            let now = self.judge(ctx, keep, n);
            ensure!(blocked == now.0 || (live && now.0), "{id}: blocked {blocked}, invalid {:?}: {i}", self.poison);
            // Coverage labels the warm-up of the last tail History: live ticks
            // add outputs but never re-label it (only a new History does).
            let tail = (blocked, if blocked || !live { now.1 } else { planned });
            ensure!(now.0 || (tail.1 == "ready") == (now.1 == "ready"), "{id}: tail warm-up {}, now {}", tail.1, now.1);
            let pages: Vec<_> = self.older.iter().map(|&(f, t)| (at(f), at(t + 1))).filter(|(a, b)| b > a).map(|(a, b)| (a, b, self.judge(ctx, a, b))).collect();
            let mut hits: Vec<&'static str> = vec![];
            // Live output paused at an invalid bucket says so. Bars that went
            // stale right before it may then wait too, but only as one suffix.
            let paused = !blocked && now.0 && i["state"] == "unavailable" && i["code"] == "invalid_input_window";
            let mut waiting = false;
            for &(lo, hi, (blocked, _)) in pages.iter().chain([&(keep, n, tail)]) {
                let is_tail = hi == n;
                for (k, (t, _)) in r.iter().enumerate().take(hi).skip(lo) {
                    if !blocked && is_tail && now.0 && want[t].is_none() {
                        ensure!(have.get(t).is_none_or(Value::is_null), "{id}: value at {t} bridges an invalid bucket");
                        hits.push("settled gap after invalid");
                    } else if !blocked && is_tail && paused && !have.contains_key(t) {
                        waiting = true;
                        hits.push("settled paused before invalid");
                    } else if !blocked {
                        ensure!(!waiting || !is_tail, "{id}: hole before {t} is not a paused suffix: {i}");
                        let v = have.get(t).ok_or_else(|| format!("{id}: SILENT HOLE at {t} (bar {k} of {n}, requested {lo}..{hi}, invalid {:?}): {i}", self.poison))?;
                        ensure!(v.as_f64() == want[t], "{id}: settled value at {t}");
                        hits.push(if want[t].is_some() { "settled exact" } else { "settled explicit null" });
                    } else if !live {
                        // A live session may still emit exact bars after the bucket (see `sound`).
                        ensure!(!have.contains_key(t), "{id}: value at {t} inside a range that spans an invalid bucket");
                    }
                }
                if blocked { hits.push(if is_tail { "settled blocked tail" } else { "settled blocked page" }) }
            }
            // A blocked live tail still resumes right after the invalid bucket.
            if now.0 && live && want[&r[n - 1].0].is_some() {
                ensure!(have.contains_key(&r[n - 1].0), "{id}: live output not resumed after the invalid bucket");
                hits.push("settled live past invalid");
            }
            let covs: BTreeSet<&str> = pages.iter().map(|x| x.2 .1).chain([tail.1]).filter(|c| *c != "ready").collect();
            let cov = i["coverage"].as_str().unwrap_or("none").to_string();
            ensure!(if covs.is_empty() { cov == "ready" } else if covs.contains("unavailable") { cov == "unavailable" } else { covs.contains(&*cov) },
                "{id}: coverage {cov}, expected {covs:?} or ready");
            ensure!(i["state"] == cov.as_str() || paused, "{id}: state does not tell coverage {cov}: {i}");
            if tail.0 { ensure!(i["code"] == "invalid_input_window", "{id}: blocked without a reason: {i}") }
            hits.push(match &*cov { "ready" => "settled ready", "warming" => "settled warming", "partial" => "settled partial", _ => "settled unavailable" });
            for h in hits { self.hit(h) }
        }
        Ok(())
    }

    /// From a settled state: which edits may cost a computation, and which must.
    fn probe(&mut self, e: &mut Rng) -> Res {
        self.settled()?;
        if self.bars.is_empty() { return Ok(()) }
        // Failures end explicitly and recover: a tick clears `stalled`, a retry a fault.
        let faulted: Vec<&str> = self.plugs.iter().filter(|p| p.fault).map(|p| p.id).collect();
        for id in &faulted { self.cmd(json!({ "cmd": "clear_fault", "plugin": id })); }
        for p in &mut self.plugs { p.fault = false }
        self.members()?;
        if !faulted.is_empty() || self.stats.contains_key("settled stalled") {
            self.correct(1)?;
            self.settled()?;
            for p in 0..self.plugs.len() { if self.plugs[p].on { let i = self.inspect(p); ensure!(i["state"] != "stalled" && i["state"] != "fault", "no recovery: {i}") } }
        }
        let n = self.bars.len();
        let kind = e.below(7);
        // The first tick after a backfill may re-init a short session once.
        if kind == 4 || kind == 5 { self.correct(1)?; self.settled()? }
        for p in &mut self.plugs { p.ops.clear() }
        let before = self.proj.clone();
        match kind {
            0 => self.publish(Pub::Same, None, false)?,
            1 => self.publish(Pub::Tail, None, false)?,
            2 => { self.sent = None; self.publish(Pub::Tail, None, false)? } // reconnect: identical full cache
            3 => { let d = e.pick(&[1, 1, 2, 30, 65, 100]); self.quality(d) }
            4 => self.correct(1)?,
            5 => self.append(1, false)?,
            _ => self.correct(n)?,
        }
        if kind == 3 { for p in 0..self.plugs.len() { ensure!(!self.pending(p), "quality-only edit made {} pending", self.plugs[p].id) } }
        let quality_crossed = kind < 3 && self.stats.contains_key("quality-only edit");
        self.settled()?;
        for p in 0..self.plugs.len() {
            if !self.plugs[p].on { continue }
            let (pl, blocked) = (&self.plugs[p], self.tail_judge(p).0);
            match kind {
                // Raw quality that rides along on a later demand is not filtered in
                // Rust: a non-live plugin may recompute then, with an empty diff.
                0..=3 => {
                    ensure!(pl.ops.is_empty() || (quality_crossed && !pl.live), "{}: spurious ops {:?} for unchanged input (probe {kind})", pl.id, pl.ops);
                    ensure!(before == self.proj, "{}: unchanged input changed values", pl.id);
                }
                4 | 5 if blocked => {}
                4 | 5 => ensure!(pl.ops == [if pl.live { 3 } else { 1 }], "{}: ordinary tick cost {:?}", pl.id, pl.ops),
                _ if blocked => {}
                _ => ensure!(!pl.ops.is_empty(), "{}: real change ignored", pl.id),
            }
        }
        self.hit(["probe same revision", "probe unchanged tail", "probe unchanged full", "probe quality-only", "probe newest replaced", "probe append", "probe oldest replaced"][kind]);
        Ok(())
    }

    // ---- one random step

    fn step(&mut self, (kind, entropy): (usize, u64)) -> Res {
        let e = &mut Rng(entropy);
        let p = e.below(self.plugs.len());
        if self.bars.is_empty() && (8..30).contains(&kind) { return self.fill(e) }
        let n = self.bars.len();
        match kind {
            0..=3 => self.issue(p)?,
            4..=6 => {
                let live = self.plugs[p].call.as_ref().is_some_and(|c| c.op > 1);
                let err = match e.below(12) { 0 => Some(e.pick(&RELOADS)), 1 => Some(e.pick(&FATAL)), 2..=4 if live => Some(e.pick(&NONFATAL)), _ => None };
                self.complete(p, err)?
            }
            7 => self.ghost(p, e)?,
            8 | 9 => { let k = e.pick(&[1, 1, 1, 1, 1, 2, 3, 4]); let gap = e.one_in(5); self.append(k, gap)? }
            10 if n < 400 => { let k = e.pick(&[30, 62, 64, 65, 66, 67, 68, 69, 70, 150]); self.append(k, false)? }
            11 | 12 => self.correct(1)?,
            13..=15 => { let d = e.pick(&[2, 3, 5, 30, 60, 62, 63, 64, 65, 66, 67, 70, 1 + n / 2, n]); self.correct(d)? }
            16 | 17 => { let d = e.pick(&[1, 1, 2, 10, 65, 80]); self.quality(d) }
            18 => { let k = e.pick(&[Pub::Same, Pub::Tail]); self.publish(k, None, false)? }
            19 | 20 if n < 400 && !self.exhausted => { let k = e.pick(&[1, 2, 3, 20, 50]); let (u, x) = (!e.one_in(3), e.one_in(4)); self.prepend(k, u, x)? }
            21 => {
                let s = self.step_secs();
                let gaps: Vec<i64> = self.bars.keys().map(|t| t + s).filter(|t| !self.bars.contains_key(t) && !self.poison.contains(t) && t < self.bars.keys().next_back().unwrap()).collect();
                if !gaps.is_empty() { self.insert(gaps[e.below(gaps.len())])? }
            }
            22 if n > 2 => { let d = e.pick(&[1, 2, 4, 10, 65, 70, n / 2, n]).clamp(1, n); let t = *self.bars.keys().nth(n - d).unwrap(); self.poison(t)? }
            23 | 24 => { let v: Vec<i64> = self.poison.iter().copied().collect(); if !v.is_empty() { self.insert(v[e.below(v.len())])? } }
            25 => { // unchanged content under an explicit invalidation (forced repair)
                let t = *self.bars.keys().nth(n - e.pick(&[1, 2, 40, 65]).clamp(1, n)).unwrap();
                self.invalidate(&[t]);
                self.publish(Pub::Tail, None, false)?
            }
            26 if e.one_in(2) => {
                self.scope ^= 1;
                self.bars.clear(); self.poison.clear(); self.older.clear(); self.unsent_quality.clear();
                self.want = None;
                for p in &mut self.plugs { p.stale_ok.clear() }
                let cancel = e.one_in(2);
                self.hit("scope change");
                // Either an empty page first, or the new page at once.
                if e.one_in(2) { self.exhausted = false; self.publish(Pub::Hist, None, cancel)? } else { self.fill(e)? }
            }
            27 => {
                let pl = &mut self.plugs[p];
                if e.one_in(3) && pl.on { pl.key += 1 } else { pl.on = !pl.on }
                if pl.on { self.hit("plugin replaced/enabled") } else { self.hit("plugin withdrawn") }
                // Any membership change of the plugin starts a clean incarnation.
                self.plugs[p].fault = false;
                self.members()?
            }
            28 => self.finish(p)?,
            29 => {
                // A settled session's next tick is rejected: once is retried,
                // twice on one revision stalls (checked as an end state).
                self.finish(p)?;
                self.correct(1)?;
                for _ in 0..1 + e.below(2) {
                    self.issue(p)?;
                    if self.plugs[p].call.as_ref().is_some_and(|c| c.op > 1) { self.complete(p, Some(e.pick(&NONFATAL)))? }
                }
                self.settled()?
            }
            30 => self.probe(e)?,
            _ => {}
        }
        self.sound()
    }
}

type Script = Vec<(usize, u64)>;
fn script(seed: u64) -> Script {
    let mut r = Rng(seed);
    (0..160).map(|i| (if i % 40 == 39 { 30 } else { r.below(30) }, r.next())).collect()
}
fn play(s: &Script, plant: Plant) -> Res<Stats> {
    let run = || {
        let mut w = World::new(plant);
        for (i, op) in s.iter().enumerate() { w.step(*op).map_err(|e| format!("step {i} {op:?}: {e}"))? }
        w.settled()?;
        w.sound()?;
        Ok(w.stats)
    };
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(run)).unwrap_or_else(|_| Err("panic (see above)".into()))
}
/// Greedy delta debugging: drop steps while the script still fails.
fn shrink(mut s: Script, plant: Plant) -> (Script, String) {
    let mut msg = play(&s, plant).unwrap_err();
    let mut size = s.len() / 2;
    while size > 0 {
        let mut i = 0;
        while i < s.len() {
            let mut t = s.clone();
            t.drain(i..(i + size).min(s.len()));
            match play(&t, plant) { Err(m) => { s = t; msg = m } Ok(_) => i += size }
        }
        size /= 2;
    }
    (s, msg)
}

const SEEDS: u64 = 40;
/// Every situation the properties talk about must really have happened.
const WITNESSES: &[&str] = &[
    "History admitted", "LiveInit admitted", "LiveUpdate admitted", "older page admitted", "admitted with stale cutoff",
    "obsolete success discarded", "obsolete failure discarded", "ghost ignored", "superseded call", "reload", "fault", "live rejection retried", "stalled",
    "live catch-up", "live repair", "tail demand", "full demand", "scope change", "plugin withdrawn", "plugin replaced/enabled",
    "late insertion", "bucket invalidated", "invalid bucket repaired", "quality-only edit",
    "settled exact", "settled explicit null", "settled live past invalid", "settled blocked tail", "settled blocked page",
    "settled ready", "settled warming", "settled partial", "settled unavailable", "settled fault", "settled stalled", "settled empty",
    "probe same revision", "probe unchanged tail", "probe unchanged full", "probe quality-only", "probe newest replaced", "probe append", "probe oldest replaced",
    "values checked", "view",
];

#[test]
fn random_interleavings_match_the_reference_model() {
    let seeds = std::env::var("CVD_SCHED_SEEDS").map_or(0..SEEDS, |s| { let (a, b) = s.split_once("..").expect("from..to"); a.parse().unwrap()..b.parse().unwrap() });
    let mut total = Stats::new();
    for seed in seeds {
        match play(&script(seed), Plant::None) {
            Ok(s) => for (k, n) in s { *total.entry(k).or_default() += n },
            Err(e) => { let (s, m) = shrink(script(seed), Plant::None); panic!("seed {seed}: {e}\nshrunk to {} steps: {s:?}\n{m}", s.len()) }
        }
    }
    eprintln!("{total:#?}");
    let absent: Vec<_> = WITNESSES.iter().filter(|k| !total.contains_key(*k)).collect();
    assert!(std::env::var_os("CVD_SCHED_SEEDS").is_some() || absent.is_empty(), "vacuous: never happened: {absent:?}");
}

/// The checker sees each planted defect, for its own reason.
#[test]
fn planted_defects_are_detected() {
    for (plant, why) in [(Plant::WrongValue, "current input gives"), (Plant::NoInvalidate, "current input gives"),
        (Plant::MissingBar, "SILENT HOLE"), (Plant::LostView, "view diffs do not reproduce")] {
        let found = (0..8).filter(|s| play(&script(*s), plant).is_err_and(|e| e.contains(why))).count();
        assert!(found > 0, "{plant:?} was never reported as `{why}`");
    }
}

/// Minimal reproducers of the live defect the random test found: a live
/// session holding less context than the cache recomputed a touched bar with
/// truncated context and overwrote its correct value with a gap.
fn filled(n: i64) -> World {
    let mut w = World::new(Plant::None);
    for i in 0..n { let px = w.price(); w.bars.insert((5000 + i) * 60, (px, 0)); }
    w.want = Some(5000 * 60);
    w.publish(Pub::Hist, None, false).unwrap();
    w
}
fn world(n: i64) -> World { let mut w = filled(n); w.settled().unwrap(); w }
/// Every plugin has its first History in flight.
fn in_flight(n: i64) -> World {
    let mut w = filled(n);
    for p in 0..PLUGS.len() { w.issue(p).unwrap(); w.complete(p, None).unwrap(); w.issue(p).unwrap() }
    w
}
fn check(w: &mut World) { w.settled().unwrap(); w.sound().unwrap() }

#[test]
fn append_to_a_session_shorter_than_the_backfilled_cache_has_full_context() {
    let mut w = world(2);
    w.prepend(50, false, false).unwrap();
    check(&mut w);
    w.append(1, false).unwrap();
    check(&mut w);
}

#[test]
fn correction_in_a_session_restarted_after_an_invalid_bucket_has_full_context() {
    let mut w = world(100);
    let t = 5095 * 60;
    w.poison(t).unwrap();
    check(&mut w);
    w.insert(t).unwrap();
    check(&mut w);
    w.correct(4).unwrap();
    check(&mut w);
}

#[test]
fn correction_in_the_warm_up_prefix_of_a_full_session_has_full_context() {
    for depth in 65..=69 {
        let mut w = world(200);
        w.correct(depth).unwrap();
        check(&mut w);
    }
}

/// The deepest correction the page still sends as a tail patch, made while the
/// first History is in flight: never shown stale, and never left stale.
#[test]
fn deepest_tail_correction_during_history_is_not_admitted_stale() {
    let mut w = in_flight(200);
    w.correct(REPLACE_DEPTH).unwrap();
    for p in 0..PLUGS.len() { w.complete(p, None).unwrap(); w.sound().unwrap() }
    check(&mut w);
}

#[test]
fn history_whose_every_bar_became_stale_is_caught_up() {
    let mut w = in_flight(1);
    w.quality(1);
    w.append(1, false).unwrap();
    check(&mut w);
}

/// 200 bars; a computed older page `[0, 20)` below the requested tail.
fn paged() -> World {
    let mut w = world(200);
    w.prepend(20, true, false).unwrap();
    check(&mut w);
    w
}

#[test]
fn tick_under_a_blocked_tail_keeps_the_computed_older_page() {
    let mut w = paged();
    w.poison(5100 * 60).unwrap();
    check(&mut w);
    w.append(1, false).unwrap();
    check(&mut w);
}

#[test]
fn older_page_spanning_an_invalid_bucket_is_told_by_the_state() {
    let mut w = paged();
    w.poison(4990 * 60).unwrap();
    check(&mut w);
}

#[test]
fn append_after_the_oldest_bar_became_invalid_does_not_use_it() {
    let mut w = world(3);
    w.poison(5000 * 60).unwrap();
    check(&mut w);
    w.append(1, false).unwrap();
    check(&mut w);
}

/// Bars appended across an invalid newest bucket, at once or one by one.
#[test]
fn live_resumes_after_an_invalid_bucket_without_a_silent_hole() {
    let mut gap = false;
    for burst in 1..=8 {
        let mut w = world(100);
        w.poison(5099 * 60).unwrap();
        check(&mut w);
        w.append(burst, false).unwrap();
        check(&mut w);
        w.append(1, false).unwrap();
        check(&mut w);
        gap |= w.stats.contains_key("settled gap after invalid");
    }
    assert!(gap);
}
