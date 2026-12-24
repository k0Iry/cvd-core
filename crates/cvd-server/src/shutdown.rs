//! Bounded graceful stop on SIGTERM/SIGINT.
//!
//! One monotonic stop flag lives in `AppState`. `ingest_trade` and the cold
//! sweeper check it under the shard's engine lock, so a mutation either never
//! starts or runs to completion including its SQLite commit; no producer is
//! ever aborted. Network waits are interrupted, every producer is joined, and
//! only then is the single outbox drainer sealed: it delivers what is left in
//! order and returns. Undelivered bars stay in SQLite for the next startup,
//! and trades that were refused are recovered from the durable boundary.
//!
//! Budgets run from the signal and end before Docker's default 10 s SIGKILL.
//! Exit code 0 means `outcome=clean`; every other outcome exits with 1.

use std::{fmt, future::Future};

use anyhow::{anyhow, Result};
use axum::extract::ws::{close_code, CloseFrame, Message, WebSocket};
use tokio::{
    sync::watch,
    task::{JoinError, JoinHandle, JoinSet},
    time::{timeout, timeout_at, Duration, Instant},
};

use crate::AppState;

/// Producers, HTTP requests and WebSockets must have finished by then.
const PRODUCER_BUDGET: Duration = Duration::from_secs(5);
/// The sealed outbox stops being delivered by then.
const DRAIN_BUDGET: Duration = Duration::from_secs(7);
/// The process exits by then.
const TOTAL_BUDGET: Duration = Duration::from_secs(8);
const SOCKET_CLOSE: Duration = Duration::from_secs(1);
const STORE_CLOSE: Duration = Duration::from_millis(500);

pub const STOPPING: &str = "stopped for shutdown";

pub struct Shutdown {
    started: watch::Sender<Option<Instant>>,
    sockets: watch::Sender<usize>,
}

impl Shutdown {
    pub fn new() -> Self {
        Self { started: watch::Sender::new(None), sockets: watch::Sender::new(0) }
    }

    /// Idempotent and irreversible; the first call starts the budgets.
    pub fn begin(&self) {
        self.started.send_if_modified(|started| {
            let first = started.is_none();
            started.get_or_insert_with(Instant::now);
            first
        });
    }

    pub fn is_stopping(&self) -> bool {
        self.started.borrow().is_some()
    }

    /// Resolves once `begin` was called (immediately if it already was).
    pub fn wait(&self) -> impl Future<Output = ()> + Send + 'static {
        let mut started = self.started.subscribe();
        async move {
            if started.wait_for(Option::is_some).await.is_err() {
                std::future::pending::<()>().await; // state dropped without a stop
            }
        }
    }

    /// Run cancel-safe work (connect, HTTP fetch, sleep) unless a stop begins
    /// first. Never wrap anything that ingests or writes the outbox.
    pub async fn interruptible<T, E: Into<anyhow::Error>>(
        &self,
        work: impl Future<Output = std::result::Result<T, E>>,
    ) -> Result<T> {
        tokio::select! {
            biased;
            () = self.wait() => Err(anyhow!(STOPPING)),
            result = work => result.map_err(Into::into),
        }
    }

    /// Sleep, or return early when a stop begins.
    pub async fn sleep(&self, duration: Duration) {
        let _ = timeout(duration, self.wait()).await;
    }

    /// Count one WebSocket from before its upgrade response until it is closed.
    pub fn track_socket(&self) -> SocketGuard {
        self.sockets.send_modify(|open| *open += 1);
        SocketGuard(self.sockets.clone())
    }

    async fn sockets_closed(&self) {
        let _ = self.sockets.subscribe().wait_for(|open| *open == 0).await;
    }

    fn deadline(&self, budget: Duration) -> Instant {
        self.started.borrow().unwrap_or_else(Instant::now) + budget
    }
}

pub struct SocketGuard(watch::Sender<usize>);

impl Drop for SocketGuard {
    fn drop(&mut self) {
        self.0.send_modify(|open| *open -= 1);
    }
}

/// Close handshake with 1001 (going away), bounded for stuck or gone clients.
pub async fn close_socket(socket: &mut WebSocket) {
    let _ = timeout(SOCKET_CLOSE, async {
        let frame = CloseFrame { code: close_code::AWAY, reason: "server shutting down".into() };
        if socket.send(Message::Close(Some(frame))).await.is_ok() {
            while let Some(Ok(_)) = socket.recv().await {}
        }
    })
    .await;
}

/// What a reconnect loop reports when it ends for a stop. The session error is
/// expected then, except a worker that panicked instead of finishing.
pub fn producer_result(session: Result<()>) -> Result<()> {
    match session {
        Err(error) if error.is::<JoinError>() => Err(error),
        _ => Ok(()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Producers {
    /// Stopped before startup recovery finished; nothing was spawned.
    NotStarted,
    Joined,
    TimedOut,
    Failed,
}

/// Owns ingestion after startup: waits for the stop, joins every producer,
/// then seals the only outbox drainer and waits for it.
pub async fn supervise(
    state: &AppState,
    mut producers: JoinSet<Result<()>>,
    seal: watch::Sender<bool>,
    mut drainer: JoinHandle<Result<()>>,
) -> Producers {
    state.stop.wait().await;
    let mut failed = false;
    let joined = timeout_at(state.stop.deadline(PRODUCER_BUDGET), async {
        while let Some(result) = producers.join_next().await {
            if let Err(error) = result.map_err(anyhow::Error::from).and_then(|result| result) {
                eprintln!("shutdown: producer failed: {error}");
                failed = true;
            }
        }
    })
    .await;
    if joined.is_err() {
        eprintln!("shutdown: {} producer task(s) still busy", producers.len());
        // Not aborted: a flush may be in progress. The process exits instead.
        producers.detach_all();
        return Producers::TimedOut;
    }
    seal.send_replace(true);
    match timeout_at(state.stop.deadline(DRAIN_BUDGET), &mut drainer).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(error))) => eprintln!("shutdown: outbox delivery stopped; bars retained for startup: {error}"),
        Ok(Err(error)) => {
            eprintln!("shutdown: outbox drainer failed: {error}");
            failed = true;
        }
        Err(_) => {
            drainer.abort(); // delivery is idempotent; the row is still queued
            eprintln!("shutdown: outbox drain budget exhausted; bars retained for startup");
        }
    }
    if failed {
        Producers::Failed
    } else {
        Producers::Joined
    }
}

#[derive(Debug)]
pub struct Report {
    pub producers: Producers,
    pub http_closed: bool,
    pub sockets_closed: bool,
    /// `None`: the outbox could not be read in time.
    pub pending_bars: Option<i64>,
    pub elapsed: Duration,
}

impl Report {
    pub fn outcome(&self) -> &'static str {
        match (self.producers, self.pending_bars) {
            (Producers::Failed, _) => "error",
            (Producers::TimedOut, _) | (_, None) => "timeout",
            _ if !self.http_closed || !self.sockets_closed => "timeout",
            (_, Some(0)) => "clean",
            // Every accepted bar is durable in SQLite, delivery is not complete.
            (_, Some(_)) => "retained",
        }
    }

    pub fn exit_code(&self) -> i32 {
        i32::from(self.outcome() != "clean")
    }
}

impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let producers = match self.producers {
            Producers::NotStarted => "not_started",
            Producers::Joined => "joined",
            Producers::TimedOut => "timeout",
            Producers::Failed => "failed",
        };
        let closed = |done: bool| if done { "closed" } else { "timeout" };
        write!(
            f,
            "shutdown: complete outcome={} producers={producers} http={} sockets={} pending_bars={} elapsed_ms={}",
            self.outcome(),
            closed(self.http_closed),
            closed(self.sockets_closed),
            self.pending_bars.map_or("unknown".into(), |count| count.to_string()),
            self.elapsed.as_millis()
        )
    }
}

/// Begin the stop and wait, within the budgets, for ingestion, HTTP and the
/// stores. The caller must exit the process afterwards.
pub async fn finish(
    state: &AppState,
    pipeline: JoinHandle<Producers>,
    server: impl Future<Output = std::io::Result<()>>,
) -> Report {
    state.stop.begin();
    state.ready.store(false, std::sync::atomic::Ordering::Release);
    let started = state.stop.deadline(Duration::ZERO);
    let ingestion = async {
        match timeout_at(state.stop.deadline(DRAIN_BUDGET) + STORE_CLOSE, pipeline).await {
            Ok(Ok(producers)) => producers,
            Ok(Err(error)) => {
                eprintln!("shutdown: data pipeline failed: {error}");
                Producers::Failed
            }
            Err(_) => Producers::TimedOut,
        }
    };
    let clients = async {
        let deadline = state.stop.deadline(PRODUCER_BUDGET);
        // Requests first: one of them may still be upgrading to a WebSocket.
        let http = matches!(timeout_at(deadline, server).await, Ok(Ok(())));
        (http, timeout_at(deadline, state.stop.sockets_closed()).await.is_ok())
    };
    let (producers, (http_closed, sockets_closed)) = tokio::join!(ingestion, clients);
    let end = state.stop.deadline(TOTAL_BUDGET);
    let pending_bars = match timeout_at(end, state.outbox.pending_count()).await {
        Ok(Ok(count)) => Some(count),
        _ => None,
    };
    let _ = timeout_at(end.min(Instant::now() + STORE_CLOSE), async {
        tokio::join!(state.outbox.pool.close(), state.db.close());
    })
    .await;
    Report { producers, http_closed, sockets_closed, pending_bars, elapsed: started.elapsed() }
}

/// SIGTERM and SIGINT. Installed handlers also make both work as PID 1, where
/// the kernel ignores signals left at their default action.
pub struct Signals {
    #[cfg(unix)]
    terminate: tokio::signal::unix::Signal,
    #[cfg(unix)]
    interrupt: tokio::signal::unix::Signal,
}

impl Signals {
    pub fn install() -> std::io::Result<Self> {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            Ok(Self { terminate: signal(SignalKind::terminate())?, interrupt: signal(SignalKind::interrupt())? })
        }
        #[cfg(not(unix))]
        Ok(Self {})
    }

    pub async fn recv(&mut self) -> &'static str {
        #[cfg(unix)]
        tokio::select! {
            _ = self.terminate.recv() => "SIGTERM",
            _ = self.interrupt.recv() => "SIGINT",
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
            "SIGINT"
        }
    }
}

#[cfg(test)]
#[path = "shutdown_tests.rs"]
mod tests;
