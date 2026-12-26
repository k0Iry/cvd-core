//! The live window: which bars a live session holds, and where its output
//! starts after an update.
//!
//! Three parties must agree on this bar for bar: the plugin runtime
//! ([`crate::author`]) that holds the window, the host that checks the time
//! axis of every result against it, and the coordinator that plans the updates
//! and must know what the plugin will hold afterwards. The rule is here once
//! and all three call it.

use crate::model::InputBar;

/// Extra bars retained in a live window beyond the declared context so that
/// recent corrections (`Replace`) can still be applied.
pub const LIVE_REPLACE_SLACK: usize = 64;

/// Bars a live window holds for an indicator that declares `context` bars.
pub const fn live_window_cap(context: usize) -> usize {
    context + 1 + LIVE_REPLACE_SLACK
}

/// The newest bars every live window holds, whatever its context. A correction
/// no deeper than this can be applied to a live session in place; a deeper one
/// may not be, and is recomputed as history.
pub const LIVE_REPLACE_DEPTH: usize = live_window_cap(0);

/// Something in a live window: a bar, or just its time.
pub trait Timed {
    fn time(&self) -> i64;
}

impl Timed for i64 {
    fn time(&self) -> i64 {
        *self
    }
}

impl Timed for InputBar {
    fn time(&self) -> i64 {
        self.time
    }
}

/// Start a window from the bars of a live init: the newest `cap` are kept.
/// Returns where the output starts, which is the last bar.
pub fn start<T>(window: &mut Vec<T>, cap: usize) -> usize {
    if window.len() > cap {
        window.drain(..window.len() - cap);
    }
    window.len().saturating_sub(1)
}

/// Why an update cannot be applied to a window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejected {
    AppendNotAfterLast,
    ReplaceNotInWindow,
    DeltaExceedsWindow,
}

impl Rejected {
    pub fn message(self) -> &'static str {
        match self {
            Rejected::AppendNotAfterLast => "append must be after last bar",
            Rejected::ReplaceNotInWindow => "replace target not in live window",
            Rejected::DeltaExceedsWindow => "delta exceeds live window",
        }
    }
}

/// One live update applied to a window, operation by operation. The window is
/// strictly increasing in time before and after (bars are checked for that
/// when a session starts, and an append must be newer than the last bar).
///
/// Work on a copy: a rejected update must leave the session's window as it was.
pub struct Update<'a, T> {
    window: &'a mut Vec<T>,
    first_touched: Option<i64>,
}

impl<'a, T: Timed> Update<'a, T> {
    pub fn of(window: &'a mut Vec<T>) -> Self {
        Update { window, first_touched: None }
    }

    fn touch(&mut self, time: i64) {
        self.first_touched = Some(self.first_touched.map_or(time, |first| first.min(time)));
    }

    pub fn append(&mut self, item: T) -> Result<(), Rejected> {
        if self.window.last().is_some_and(|last| last.time() >= item.time()) {
            return Err(Rejected::AppendNotAfterLast);
        }
        self.touch(item.time());
        self.window.push(item);
        Ok(())
    }

    pub fn replace(&mut self, item: T) -> Result<(), Rejected> {
        let at =
            self.window.binary_search_by_key(&item.time(), Timed::time).map_err(|_| Rejected::ReplaceNotInWindow)?;
        self.touch(item.time());
        self.window[at] = item;
        Ok(())
    }

    /// Keep the newest `cap` bars. Returns where the output starts: the
    /// earliest bar the update touched, or the end of the window when it
    /// touched none. An update whose earliest touched bar no longer fits in
    /// the window is rejected.
    pub fn finish(self, cap: usize) -> Result<usize, Rejected> {
        if self.window.len() > cap {
            self.window.drain(..self.window.len() - cap);
        }
        match self.first_touched {
            None => Ok(self.window.len()),
            Some(first) => {
                self.window.binary_search_by_key(&first, Timed::time).map_err(|_| Rejected::DeltaExceedsWindow)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Clone, Copy)]
    enum Op {
        Append(i64),
        Replace(i64),
    }

    /// The rule as the plugin runtime, the host and the coordinator each wrote
    /// it out before it was shared: linear searches, a list of touched times.
    fn reference(window: &[i64], cap: usize, ops: &[Op]) -> Result<(Vec<i64>, usize), &'static str> {
        let mut window = window.to_vec();
        let mut touched = Vec::new();
        for op in ops {
            match *op {
                Op::Append(time) => {
                    if window.last().is_some_and(|last| *last >= time) {
                        return Err("append must be after last bar");
                    }
                    touched.push(time);
                    window.push(time);
                }
                Op::Replace(time) => {
                    if !window.contains(&time) {
                        return Err("replace target not in live window");
                    }
                    touched.push(time);
                }
            }
        }
        if window.len() > cap {
            window.drain(..window.len() - cap);
        }
        touched.sort_unstable();
        touched.dedup();
        let from = match touched.first() {
            None => window.len(),
            Some(first) => window.iter().position(|time| time == first).ok_or("delta exceeds live window")?,
        };
        Ok((window, from))
    }

    fn shared(window: &[i64], cap: usize, ops: &[Op]) -> Result<(Vec<i64>, usize), &'static str> {
        let mut window = window.to_vec();
        let mut update = Update::of(&mut window);
        for op in ops {
            match *op {
                Op::Append(time) => update.append(time),
                Op::Replace(time) => update.replace(time),
            }
            .map_err(Rejected::message)?;
        }
        let from = update.finish(cap).map_err(Rejected::message)?;
        Ok((window, from))
    }

    #[test]
    fn the_shared_rule_is_the_rule_each_party_had() {
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut next = |bound: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % bound
        };
        let (mut accepted, mut rejected) = (0, [0usize; 3]);
        for _ in 0..200_000 {
            let cap = 1 + next(12) as usize;
            let length = next(cap as u64 + 1) as usize;
            let window: Vec<i64> = (0..length as i64).map(|i| 100 + i * 10).collect();
            let newest = window.last().copied().unwrap_or(90);
            let mut appended = newest;
            let ops: Vec<Op> = (0..next(2 * cap as u64 + 3))
                .map(|_| match next(10) {
                    // Mostly valid appends and replaces, some of neither.
                    0..=3 => {
                        appended += 10;
                        Op::Append(appended)
                    }
                    4 => Op::Append(newest - 10 * next(3) as i64),
                    5..=8 => Op::Replace(100 + 10 * next(length as u64 + 3) as i64),
                    _ => Op::Replace(95 + 10 * next(length as u64 + 1) as i64),
                })
                .collect();
            let (was, is) = (reference(&window, cap, &ops), shared(&window, cap, &ops));
            assert_eq!(was, is, "window {window:?} cap {cap} ops {ops:?}");
            match is {
                Ok((window, from)) => {
                    accepted += 1;
                    assert!(window.len() <= cap.max(length) && from <= window.len());
                    assert!(window.windows(2).all(|pair| pair[0] < pair[1]));
                }
                Err("append must be after last bar") => rejected[0] += 1,
                Err("replace target not in live window") => rejected[1] += 1,
                Err(_) => rejected[2] += 1,
            }
        }
        // Every outcome was exercised, many times.
        assert!(accepted > 10_000 && rejected.iter().all(|&count| count > 1_000), "{accepted} {rejected:?}");
    }

    #[test]
    fn start_keeps_the_newest_bars_and_outputs_the_last() {
        for (length, cap, kept, from) in [(0, 5, 0, 0), (1, 5, 1, 0), (5, 5, 5, 4), (9, 5, 5, 4), (200, 65, 65, 64)] {
            let mut window: Vec<i64> = (1..=length).collect();
            assert_eq!(start(&mut window, cap), from);
            assert_eq!(window.len(), kept);
            assert_eq!(window.last().copied(), (length > 0).then_some(length));
        }
    }

    #[test]
    fn the_depth_every_window_has_follows_from_the_slack() {
        assert_eq!(live_window_cap(0), LIVE_REPLACE_DEPTH);
        assert_eq!(LIVE_REPLACE_DEPTH, LIVE_REPLACE_SLACK + 1);
        assert_eq!(live_window_cap(200), 200 + LIVE_REPLACE_DEPTH);
    }
}
