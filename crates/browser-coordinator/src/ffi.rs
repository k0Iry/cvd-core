//! wasm32 FFI: JSON command in, JSON result in a slot (status 0 ok / 1 err).
//! `coord_alloc(n)`, `coord_free(p,n)`, `coord_call(p,n) -> status`,
//! `coord_result_ptr()`, `coord_result_len()`. Commands:
//! {cmd:"plugins", list}  {cmd:"demand", ...}  {cmd:"next", plugin}
//! Optional `invalid_times: [i64]` on demand (fail-closed validity).
//! {cmd:"done", plugin, token, error?, descriptor?} + optional "\n" + raw output frame
//! {cmd:"invalidate", times}  {cmd:"presentation_fault", plugin}
//! {cmd:"approve", descriptor, params, strict} -> {descriptor, params}
//! {cmd:"book_*", ...} (book.rs)
use super::*;
use std::cell::RefCell;

thread_local! {
    static COORD: RefCell<Coordinator> = RefCell::new(Coordinator::new());
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn field<'a>(v: &'a Value, k: &str) -> Result<&'a Value, CoordError> {
    v.get(k).ok_or_else(|| CoordError { code: "bad_command", message: format!("missing {k}") })
}
fn scope_of(v: &Value) -> Result<Scope, CoordError> {
    serde_json::from_value(field(v, "scope")?.clone()).map_err(|e| invalid(format!("scope: {e}")))
}
fn usize_of(v: &Value, k: &str) -> Result<usize, CoordError> {
    field(v, k)?.as_u64().map(|x| x as usize).ok_or_else(|| invalid(format!("{k} not an integer")))
}
fn arr<'a>(v: &'a Value, k: &str) -> Result<&'a Vec<Value>, CoordError> {
    field(v, k)?.as_array().ok_or_else(|| invalid(format!("{k} not an array")))
}

fn invalid_of(v: &Value) -> Result<Vec<i64>, CoordError> {
    match v.get("invalid_times") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(a)) => a.iter().map(|t| t.as_i64().ok_or_else(|| invalid("invalid_times entry not an integer"))).collect(),
        Some(_) => Err(invalid("invalid_times not an array")),
    }
}

/// The bar arrays of a `demand`, apart from the command that carried them. They
/// are by far the largest part of any command (the whole cache, or its tail),
/// and the scheduler keeps them: they are handed over, not copied.
#[derive(Default)]
pub struct DemandBars { bars: Option<Vec<Value>>, tail: Option<Vec<Value>> }

impl DemandBars {
    fn is_demand(cmd: &Value) -> bool { cmd.get("cmd").and_then(Value::as_str) == Some("demand") }
    /// Copies them: for a caller that keeps its command.
    fn copied(cmd: &Value) -> Self {
        if !Self::is_demand(cmd) { return Self::default() }
        let array = |k: &str| match cmd.get(k) { Some(Value::Array(a)) => Some(a.clone()), _ => None };
        Self { bars: array("bars"), tail: array("tail") }
    }
    /// Moves them out, leaving empty arrays behind: for a caller that is done
    /// with its command, as the WASM boundary is.
    fn taken(cmd: &mut Value) -> Self {
        if !Self::is_demand(cmd) { return Self::default() }
        let mut array = |k: &str| match cmd.get_mut(k) { Some(Value::Array(a)) => Some(std::mem::take(a)), _ => None };
        Self { bars: array("bars"), tail: array("tail") }
    }
}

/// Pure dispatcher (also used by native tests). The command is left as it was.
pub fn dispatch(c: &mut Coordinator, cmd: &Value) -> Result<Value, CoordError> {
    dispatch_with(c, cmd, DemandBars::copied(cmd))
}

/// [`dispatch`] for a command whose demand bars were taken out of it (`given`).
fn dispatch_with(c: &mut Coordinator, cmd: &Value, given: DemandBars) -> Result<Value, CoordError> {
    let s = |k| field(cmd, k).and_then(|v| v.as_str().ok_or_else(|| invalid(format!("{k} not a string"))));
    match s("cmd")? {
        c2 if c2.starts_with("book_") => c.book.dispatch(c2, cmd),
        "plugins" => {
            let list = arr(cmd, "list")?.iter().map(|p| {
                let id = p.get("id").and_then(Value::as_str).ok_or_else(|| invalid("plugin id"))?.to_string();
                let key = p.get("load_key").and_then(Value::as_str).unwrap_or("").to_string();
                Ok((id, key))
            }).collect::<Result<Vec<_>, CoordError>>()?;
            Ok(serde_json::json!({ "events": c.sched_plugins(&list) }))
        }
        "clear_fault" => { c.sched_clear_fault(s("plugin")?); Ok(Value::Null) }
        "demand" => {
            let older = match cmd.get("older_ranges") {
                Some(Value::Array(a)) => a.iter().map(|r| Ok(sched::OlderRange {
                    from_index: usize_of(r, "from_index")?, to_index: usize_of(r, "to_index")?,
                    from: field(r, "from")?.as_i64().ok_or_else(|| invalid("older from"))?,
                    to: field(r, "to")?.as_i64().ok_or_else(|| invalid("older to"))?,
                })).collect::<Result<Vec<_>, CoordError>>()?,
                _ => Vec::new(),
            };
            let d = sched::Demand {
                scope: scope_of(cmd)?, scope_key: s("scope_key")?.to_string(),
                revision: field(cmd, "revision")?.as_u64().unwrap_or(0),
                history_revision: field(cmd, "history_revision")?.as_u64().unwrap_or(0),
                exhausted: cmd.get("exhausted").and_then(Value::as_bool).unwrap_or(false),
                want_from_index: cmd.get("want_from_index").and_then(Value::as_u64).unwrap_or(0) as usize,
                want_to_index: cmd.get("want_to_index").and_then(Value::as_u64).map(|x| x as usize),
                older, invalid_times: invalid_of(cmd)?,
            };
            let tail = match given.tail { Some(a) => Some((a, usize_of(cmd, "len")?)), None => None };
            let bars = given.bars;
            Ok(c.sched_demand(d, bars, tail))
        }
        "period_done" => Ok(c.sched_period_done(s("plugin")?, usize_of(cmd, "token")? as u64, match cmd.get("page") { Some(Value::Null) | None => None, Some(p) => Some(p) })),
        "superseded" => { c.sched_superseded(s("plugin")?); Ok(Value::Null) }
        "next" => Ok(c.sched_next(s("plugin")?)),
        "done" => Ok(c.sched_done(s("plugin")?, usize_of(cmd, "token")? as u64, cmd.get("error").and_then(Value::as_str), cmd.get("descriptor"), cmd.get("output"))),
        "invalidate" => {
            let times = arr(cmd, "times")?.iter().map(|t| t.as_i64().ok_or_else(|| invalid("invalidate time not an integer"))).collect::<Result<Vec<_>, _>>()?;
            Ok(c.sched_invalidate(&times))
        }
        "drop_values" => Ok(c.sched_drop(s("plugin")?)),
        "presentation_fault" => Ok(c.sched_presentation_fault(s("plugin")?)),
        "pending" => Ok(Value::Bool(c.sched_pending(s("plugin")?))),
        "idle" => Ok(Value::Bool(c.sched_idle())),
        "inspect" => Ok(c.sched_inspect(s("plugin")?)),
        "running" => Ok(serde_json::json!(c.sched_running())),
        "approve" => approve(field(cmd, "descriptor")?, cmd.get("params").unwrap_or(&Value::Null), cmd.get("strict").and_then(Value::as_bool).unwrap_or(false)),
        _ => Err(CoordError { code: "bad_command", message: "unknown cmd".into() }),
    }
}

#[no_mangle]
pub extern "C" fn coord_alloc(n: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(n.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}
/// # Safety
/// `p`/`n` must come from `coord_alloc`.
#[no_mangle]
pub unsafe extern "C" fn coord_free(p: *mut u8, n: usize) { drop(Vec::from_raw_parts(p, 0, n.max(1))) }
/// One command as it crosses the WASM boundary: `(status, reply bytes)`.
/// `done` may append the Worker's raw output frame after one '\n'
/// (JSON.stringify never emits a raw newline): parsed exactly once here,
/// never re-encoded inside the command. Unparseable output = invalid_output.
///
/// Diffs are streamed: the scheduler parks each one and the reply is written
/// with them in place (`sched::Reply`), so a large diff is never a JSON tree.
pub fn call_bytes(c: &mut Coordinator, input: &[u8]) -> (u32, Vec<u8>) {
    let (head, extra) = match input.iter().position(|&b| b == b'\n') { Some(i) => (&input[..i], Some(&input[i + 1..])), None => (input, None) };
    let parsed = serde_json::from_slice::<Value>(head).map(|mut cmd| {
        if let Some(raw) = extra {
            match serde_json::from_slice::<Value>(raw) { Ok(o) => cmd["output"] = o, Err(_) => cmd["error"] = Value::from("invalid_output") }
        }
        cmd
    });
    let cmd = match parsed {
        Ok(cmd) => cmd,
        Err(_) => return (1, serde_json::to_vec(&serde_json::json!({ "code": "bad_command", "message": "malformed json" })).unwrap()),
    };
    // This is the last use of the command: its bars go to the scheduler as they are.
    let mut cmd = cmd;
    let given = DemandBars::taken(&mut cmd);
    c.stream_replies(true);
    let result = dispatch_with(c, &cmd, given);
    drop(cmd);   // the parsed output frame is not needed while the reply is written
    let views = c.take_views();
    c.stream_replies(false);
    match result {
        Ok(value) => {
            // Sized once for the diffs: a doubling buffer would hold a large reply twice.
            let mut out = Vec::with_capacity(256 + views.iter().map(sched::View::weight).sum::<usize>());
            serde_json::to_writer(&mut out, &sched::Reply { value: &value, views: &views }).unwrap();
            (0, out)
        }
        Err(e) => (1, serde_json::to_vec(&e).unwrap()),
    }
}

/// # Safety
/// `p` must point to `n` readable bytes (a `coord_alloc(n)` buffer).
#[no_mangle]
pub unsafe extern "C" fn coord_call(p: *const u8, n: usize) -> u32 {
    let input = std::slice::from_raw_parts(p, n);
    // The previous reply is not needed any more; free it before this one is built.
    RESULT.with(|r| *r.borrow_mut() = Vec::new());
    let (status, out) = COORD.with(|c| call_bytes(&mut c.borrow_mut(), input));
    RESULT.with(|r| *r.borrow_mut() = out);
    status
}
#[no_mangle]
pub extern "C" fn coord_result_ptr() -> *const u8 { RESULT.with(|r| r.borrow().as_ptr()) }
#[no_mangle]
pub extern "C" fn coord_result_len() -> usize { RESULT.with(|r| r.borrow().len()) }
