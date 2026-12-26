//! Worker-side contract enforcement for one plugin instance: checked memory
//! regions, descriptor acceptance, request bookkeeping and output validation.

use crate::HostError;
use cvd_indicator_sdk::abi::{
    OP_BOOK, OP_BOOK_UPDATE, OP_HISTORY, OP_LIVE_INIT, OP_LIVE_UPDATE, STATUS_ERROR, STATUS_OK,
};
use cvd_indicator_sdk::author::{check_bars, LIVE_REPLACE_SLACK};
use cvd_indicator_sdk::book::{
    check_book_meta, decode_full_book, BookDelta, BookSnapshot, PriceLevels, MAX_PRICE_LEVEL_ROWS,
};
use cvd_indicator_sdk::wasm::{
    MAX_DESCRIPTOR_BYTES, MAX_INPUT_BYTES, MAX_MEMORY_BYTES, MAX_OUTPUT_BYTES, WASM_ABI_VERSION,
};
use cvd_indicator_sdk::{
    check_periods, codes, Descriptor, HistoryRequest, LiveInit, LiveOp, LiveUpdate, Output, OutputKind, PluginError,
};

// ---- how much a result may hold, checked before it is built ----------------
//
// A result may be up to `MAX_OUTPUT_BYTES` (32 MiB) of JSON, and parsing it
// builds it: sixteen million `0,` become a vector of sixteen million numbers
// before any check can say that six were asked for. The request fixes how many
// values a valid result holds, so the document is first walked without building
// anything, and refused once it holds more.

/// Array elements and object entries a valid result for `bars` bars can hold:
/// the time axis and every declared output's columns, plus the fixed structure
/// around them.
pub fn output_budget(desc: &Descriptor, bars: usize) -> usize {
    let columns: usize = desc
        .outputs
        .iter()
        .map(|output| match output.kind {
            OutputKind::DualRange | OutputKind::Band { .. } => 2,
            OutputKind::SegmentedLines { layers, .. } => layers as usize,
            OutputKind::PriceLevels => 0,
            _ => 1,
        })
        .sum();
    // An array is charged one more than its elements, and a `layers` array
    // holds one entry per column: two more than the bars per column covers
    // both. The rest is the objects around them (a few entries per output).
    (bars + 2).saturating_mul(1 + columns).saturating_add(16 + 8 * desc.outputs.len())
}

/// The same for a price-level result: at most `MAX_PRICE_LEVEL_ROWS` rows of a
/// few fields each.
pub fn book_output_budget() -> usize {
    16 + MAX_PRICE_LEVEL_ROWS * 8
}

/// Walks a JSON document without building it and counts array elements and
/// object entries against a budget.
struct Counted<'a> {
    left: &'a std::cell::Cell<usize>,
    exceeded: &'a std::cell::Cell<bool>,
}

impl Counted<'_> {
    fn take<E: serde::de::Error>(&self) -> Result<(), E> {
        match self.left.get().checked_sub(1) {
            Some(left) => {
                self.left.set(left);
                Ok(())
            }
            None => {
                self.exceeded.set(true);
                Err(E::custom("more values than the request allows"))
            }
        }
    }
    fn again(&self) -> Counted<'_> {
        Counted { left: self.left, exceeded: self.exceeded }
    }
}

impl<'de> serde::de::DeserializeSeed<'de> for Counted<'_> {
    type Value = ();
    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> serde::de::Visitor<'de> for Counted<'_> {
    type Value = ();
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }
    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }
    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }
    fn visit_str<E>(self, _: &str) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        loop {
            self.take()?;
            if seq.next_element_seed(self.again())?.is_none() {
                return Ok(());
            }
        }
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        while map.next_key::<serde::de::IgnoredAny>()?.is_some() {
            self.take()?;
            map.next_value_seed(self.again())?;
        }
        Ok(())
    }
}

/// `false` only when the document holds more than `budget` allows. A document
/// that is not JSON at all is left to the parser proper, which says so.
pub fn within_budget(bytes: &[u8], budget: usize) -> bool {
    use serde::de::DeserializeSeed;
    let (left, exceeded) = (std::cell::Cell::new(budget), std::cell::Cell::new(false));
    let mut document = serde_json::Deserializer::from_slice(bytes);
    let _ = Counted { left: &left, exceeded: &exceeded }.deserialize(&mut document);
    !exceeded.get()
}

fn too_large() -> HostError {
    HostError::new("invalid_output", "output holds more values than the request allows")
}

/// Host mirror of the SDK live window (author.rs `LiveState`): same cap
/// `context + 1 + LIVE_REPLACE_SLACK`, fixed revision, exact seq, replace
/// membership and touched-range output axis. Committed only after a
/// validated `STATUS_OK` result; any error leaves it unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveMirror {
    pub revision: u64,
    pub seq: u64,
    pub times: Vec<i64>,
    pub cap: usize,
    /// Session timeframe (period admission of live updates).
    pub tf: String,
}

#[derive(Debug)]
struct InFlight {
    expected: Vec<i64>,
    next_live: Option<LiveMirror>,
    /// Book operations: the full admitted (for `OP_BOOK_UPDATE`, patched) book
    /// the result is validated against.
    book: Option<BookSnapshot>,
}

fn admit<T>(r: Result<T, PluginError>) -> Result<T, HostError> {
    r.map_err(|e| HostError::new("invalid_input", e.message))
}

/// Closed reason for the chart limits an author can simply fix. The input is
/// the fixed text of the host's own [`Descriptor::validate`]; anything else has
/// no reason and stays a generic `bad_descriptor`.
fn descriptor_reason(message: &str) -> Option<&'static str> {
    Some(match message {
        "descriptor must declare 1..=64 outputs" => "output_count",
        "descriptor must declare at most 8 marker outputs" => "marker_outputs",
        "widths must be within 1..=16" => "line_width",
        "segmented_lines layers must be 1..=32" => "segmented_layers",
        "band fill_opacity must be 0..=100" => "fill_opacity",
        "readout precision must be 0..=8" => "readout_precision",
        "declared context exceeds host maximum" => "context_bars",
        _ => return None,
    })
}

/// Validate a plugin-reported `(ptr, len)` against the live memory size.
/// All arithmetic is u64 so wasm32 values cannot overflow.
pub fn check_region(mem_len: u64, ptr: u64, len: u64, max: u64) -> Result<(), HostError> {
    if mem_len > MAX_MEMORY_BYTES {
        return Err(HostError::new("memory_limit", "plugin memory exceeds 512 MiB"));
    }
    if len > max {
        return Err(HostError::new("invalid_output_region", "result exceeds size limit"));
    }
    if len > 0 && (ptr == 0 || ptr.checked_add(len).is_none_or(|end| end > mem_len)) {
        return Err(HostError::new("invalid_output_region", "result pointer/length outside plugin memory"));
    }
    Ok(())
}

/// Region limit kinds used by the FFI.
pub fn region_limit(kind: u32) -> u64 {
    match kind {
        0 => MAX_DESCRIPTOR_BYTES as u64,
        _ => MAX_OUTPUT_BYTES as u64,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    Fresh,
    AbiOk,
    Described,
    Created,
    Poisoned,
}

/// One plugin instance's host-side state machine (lives in its Worker).
#[derive(Debug)]
pub struct PluginSession {
    stage: Stage,
    desc: Option<Descriptor>,
    pending: Option<InFlight>,
    live: Option<LiveMirror>,
    /// Last book the plugin computed successfully: the only legal base of an
    /// `OP_BOOK_UPDATE`. Kept only for descriptors with `context.book_delta`;
    /// absent while a book call is in flight and after any failed one.
    basis: Option<BookSnapshot>,
}

impl Default for PluginSession {
    fn default() -> Self {
        Self::new()
    }
}

impl PluginSession {
    pub const fn new() -> Self {
        Self { stage: Stage::Fresh, desc: None, pending: None, live: None, basis: None }
    }

    pub fn descriptor(&self) -> Option<&Descriptor> {
        self.desc.as_ref()
    }

    /// Committed live mirror (for tests/diagnostics).
    pub fn live(&self) -> Option<&LiveMirror> {
        self.live.as_ref()
    }

    /// Retained delta basis (for tests/diagnostics).
    pub fn book_basis(&self) -> Option<&BookSnapshot> {
        self.basis.as_ref()
    }

    pub fn is_poisoned(&self) -> bool {
        self.stage == Stage::Poisoned
    }

    fn fail(&mut self, e: HostError) -> HostError {
        self.stage = Stage::Poisoned;
        self.pending = None;
        self.basis = None;
        e
    }

    fn require(&self, s: Stage) -> Result<(), HostError> {
        if self.stage == Stage::Poisoned {
            return Err(HostError::new("poisoned", "plugin instance is no longer usable"));
        }
        if self.stage != s {
            return Err(HostError::new("lifecycle", format!("expected stage {s:?}, at {:?}", self.stage)));
        }
        Ok(())
    }

    /// A trap/abort or deadline happened: no further calls are allowed.
    pub fn poison(&mut self, code: &str) -> HostError {
        self.fail(HostError::new(code, "plugin instance terminated"))
    }

    pub fn accept_abi(&mut self, v: u32) -> Result<(), HostError> {
        self.require(Stage::Fresh)?;
        if v != WASM_ABI_VERSION {
            return Err(
                self.fail(HostError::new("abi_mismatch", format!("module ABI {v}, host expects {WASM_ABI_VERSION}")))
            );
        }
        self.stage = Stage::AbiOk;
        Ok(())
    }

    pub fn accept_descriptor(&mut self, status: i32, bytes: &[u8]) -> Result<&Descriptor, HostError> {
        self.require(Stage::AbiOk)?;
        if status != STATUS_OK || bytes.len() > MAX_DESCRIPTOR_BYTES {
            return Err(self.fail(HostError::new("bad_descriptor", "describe failed")));
        }
        let d: Descriptor = match serde_json::from_slice(bytes) {
            Ok(d) => d,
            Err(_) => return Err(self.fail(HostError::new("bad_descriptor", "descriptor is not valid JSON"))),
        };
        if let Err(e) = d.validate() {
            let reason = descriptor_reason(&e.message);
            return Err(self.fail(HostError::new("bad_descriptor", e.message).with_reason(reason)));
        }
        self.desc = Some(d);
        self.stage = Stage::Described;
        Ok(self.desc.as_ref().expect("set"))
    }

    pub fn accept_create(&mut self, status: i32, bytes: &[u8]) -> Result<(), HostError> {
        self.require(Stage::Described)?;
        match status {
            STATUS_OK => {
                self.stage = Stage::Created;
                Ok(())
            }
            // Parameter rejection is a normal, non-fatal outcome: instance can be retried.
            STATUS_ERROR => Err(plugin_error(bytes)),
            _ => Err(self.fail(HostError::new("abi_violation", format!("create returned status {status}")))),
        }
    }

    /// Record the expected output axis for a request about to be sent.
    pub fn begin(&mut self, op: u32, body: &[u8]) -> Result<(), HostError> {
        self.require(Stage::Created)?;
        if self.pending.is_some() {
            return Err(HostError::new("lifecycle", "a call is already in flight"));
        }
        if body.len() > MAX_INPUT_BYTES {
            return Err(HostError::new("input_too_large", "request body exceeds 32 MiB"));
        }
        let bad = |w: &str| HostError::new("invalid_input", format!("malformed {w} body"));
        let desc = self.desc.as_ref().expect("described");
        // Capability negotiation: book plugins accept only book operations and
        // bar plugins never receive them; OP_BOOK_UPDATE additionally needs the
        // descriptor opt-in (old modules keep their exact contract).
        let book_op = op == OP_BOOK || op == OP_BOOK_UPDATE;
        if desc.is_book() != book_op || (op == OP_BOOK_UPDATE && !desc.context.book_delta) {
            return Err(HostError::new("invalid_input", "operation not supported by this indicator"));
        }
        if book_op {
            let b = if op == OP_BOOK {
                let b = admit(decode_full_book(body))?;
                admit(b.check())?;
                b
            } else {
                let d: BookDelta = serde_json::from_slice(body).map_err(|_| bad("book update"))?;
                let prev = self
                    .basis
                    .as_ref()
                    .ok_or_else(|| HostError::new("invalid_input", "book update needs a successful full book first"))?;
                admit(d.apply(prev))?
            };
            admit(check_book_meta(&desc.context.book, &b))?;
            // The plugin is about to see this call: its previous basis is spent
            // and only a validated success establishes the next one. A rejection
            // above never reaches the plugin and leaves the basis usable.
            self.basis = None;
            self.pending = Some(InFlight { expected: Vec::new(), next_live: None, book: Some(b) });
            return Ok(());
        }
        let (expected, next_live) = match op {
            OP_HISTORY => {
                let r: HistoryRequest = serde_json::from_slice(body).map_err(|_| bad("history"))?;
                if r.output_from > r.bars.len() {
                    return Err(HostError::new("invalid_input", "output_from beyond bars"));
                }
                admit(check_bars(&r.bars))?;
                let out: Vec<i64> = r.bars[r.output_from..].iter().map(|b| b.time).collect();
                admit(check_periods(&desc.context.periods, &r.scope.tf, r.periods.as_deref(), &out))?;
                (out, None)
            }
            OP_LIVE_INIT => {
                let r: LiveInit = serde_json::from_slice(body).map_err(|_| bad("live init"))?;
                if !desc.live {
                    return Err(HostError::new("invalid_input", "indicator does not support live sessions"));
                }
                admit(check_bars(&r.bars))?;
                let cap = desc.context.bars_for(&r.scope.tf) as usize + 1 + LIVE_REPLACE_SLACK;
                let all: Vec<i64> = r.bars.iter().map(|b| b.time).collect();
                let times = all[all.len().saturating_sub(cap)..].to_vec();
                let from = times.len().saturating_sub(1);
                admit(check_periods(&desc.context.periods, &r.scope.tf, r.periods.as_deref(), &times[from..]))?;
                (
                    times[from..].to_vec(),
                    Some(LiveMirror { revision: r.revision, seq: 0, times, cap, tf: r.scope.tf.clone() }),
                )
            }
            OP_LIVE_UPDATE => {
                let r: LiveUpdate = serde_json::from_slice(body).map_err(|_| bad("live update"))?;
                let st =
                    self.live.as_ref().ok_or_else(|| HostError::new("lifecycle", "live session not initialised"))?;
                if r.revision != st.revision {
                    return Err(HostError::new("stale_revision", "live update revision differs from live init"));
                }
                if r.seq != st.seq + 1 {
                    return Err(HostError::new("sequence_gap", format!("expected seq {}, got {}", st.seq + 1, r.seq)));
                }
                let mut times = st.times.clone();
                let mut touched: Vec<i64> = Vec::new();
                for op in &r.ops {
                    match op {
                        LiveOp::Append { bar } => {
                            admit(check_bars(std::slice::from_ref(bar)))?;
                            if times.last().is_some_and(|l| *l >= bar.time) {
                                return Err(HostError::new("invalid_input", "append must be after last bar"));
                            }
                            times.push(bar.time);
                            touched.push(bar.time);
                        }
                        LiveOp::Replace { bar } => {
                            admit(check_bars(std::slice::from_ref(bar)))?;
                            if !times.contains(&bar.time) {
                                return Err(HostError::new("invalid_input", "replace target not in live window"));
                            }
                            touched.push(bar.time);
                        }
                    }
                }
                if times.len() > st.cap {
                    times.drain(..times.len() - st.cap);
                }
                touched.sort_unstable();
                let from = match touched.first() {
                    None => times.len(),
                    Some(t) => times
                        .iter()
                        .position(|x| x == t)
                        .ok_or_else(|| HostError::new("invalid_input", "delta exceeds live window"))?,
                };
                admit(check_periods(&desc.context.periods, &st.tf, r.periods.as_deref(), &times[from..]))?;
                let next = LiveMirror { revision: st.revision, seq: r.seq, times, cap: st.cap, tf: st.tf.clone() };
                (next.times[from..].to_vec(), Some(next))
            }
            _ => return Err(HostError::new("invalid_input", "unknown operation")),
        };
        self.pending = Some(InFlight { expected, next_live, book: None });
        Ok(())
    }

    /// Validate the plugin result for the in-flight call. Returns canonical
    /// validated `Output` JSON.
    pub fn accept_result(&mut self, status: i32, bytes: &[u8]) -> Result<String, HostError> {
        self.require(Stage::Created)?;
        let Some(InFlight { expected, next_live, book }) = self.pending.take() else {
            return Err(HostError::new("lifecycle", "no call in flight"));
        };
        if let Some(book) = book {
            return match status {
                STATUS_OK => {
                    if !within_budget(bytes, book_output_budget()) {
                        return Err(self.fail(too_large()));
                    }
                    let out: PriceLevels = match serde_json::from_slice(bytes) {
                        Ok(o) => o,
                        Err(_) => return Err(self.fail(HostError::new("invalid_output", "output is not valid JSON"))),
                    };
                    if let Err(e) = out.validate(&book) {
                        return Err(self.fail(HostError::new("invalid_output", e.message)));
                    }
                    let json = serde_json::to_string(&out)
                        .map_err(|_| HostError::new("invalid_output", "serialisation failed"))?;
                    if self.desc.as_ref().is_some_and(|d| d.context.book_delta) {
                        self.basis = Some(book);
                    }
                    Ok(json)
                }
                STATUS_ERROR => Err(plugin_error(bytes)),
                _ => Err(self.fail(HostError::new("abi_violation", format!("invoke returned status {status}")))),
            };
        }
        match status {
            STATUS_OK => {
                let budget = output_budget(self.desc.as_ref().expect("described"), expected.len());
                if !within_budget(bytes, budget) {
                    return Err(self.fail(too_large()));
                }
                let out: Output = match serde_json::from_slice(bytes) {
                    Ok(o) => o,
                    Err(_) => return Err(self.fail(HostError::new("invalid_output", "output is not valid JSON"))),
                };
                let desc = self.desc.as_ref().expect("described");
                if let Err(e) = out.validate(desc, Some(&expected)) {
                    return Err(self.fail(HostError::new("invalid_output", e.message)));
                }
                if next_live.is_some() {
                    self.live = next_live;
                }
                serde_json::to_string(&out).map_err(|_| HostError::new("invalid_output", "serialisation failed"))
            }
            STATUS_ERROR => Err(plugin_error(bytes)),
            _ => Err(self.fail(HostError::new("abi_violation", format!("invoke returned status {status}")))),
        }
    }
}

fn plugin_error(bytes: &[u8]) -> HostError {
    match serde_json::from_slice::<PluginError>(bytes) {
        Ok(e) => {
            let code = codes::library_allowed(&e.code).unwrap_or(codes::COMPUTE_FAILED);
            HostError::new("plugin_error", format!("{code}: {}", codes::public_message(code)))
        }
        Err(_) => HostError::new("plugin_error", "compute_failed: malformed plugin error"),
    }
}
