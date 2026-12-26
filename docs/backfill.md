# Long-gap recovery and `needs_backfill`

What the server does on its own after a long outage, and what an operator can
do when a source reaches `needs_backfill`. No new services are used. Progress
is persisted only as closed one-minute bars through the existing durable outbox
(SQLite, delivered to PostgreSQL). Source identities and continuity rules are
unchanged.

## Two kinds of progress

- In-memory trade cursor: the last ingested trade ID. Every replayed trade
  advances it at once. It survives reconnects and re-arms, but not a restart.
- Durable boundary: the start of the minute after the last closed `1m` bar in
  PostgreSQL. After a restart, recovery starts here, so trades after the last
  closed minute that never reached PostgreSQL are fetched again.

## What is and is not guaranteed

- A cursor is never reset, moved backwards or invented. Every replayed trade
  must have the next consecutive ID. Without a cursor, the first replayed trade
  must be shown to follow a trade older than the durable boundary.
- No trade is skipped silently. A gap either stops progress with the cursor
  just before it, or puts the source in `needs_backfill` (see below for which).
- Work is bounded per attempt, not per gap. A gap larger than one attempt's
  budget is replayed over several attempts, each resuming from the cursor.
- Recovery depends on the exchange's public history. Nothing here guarantees
  that history is available, and nothing repairs trades that are missing from
  it.

## Automatic recovery

### Binance (all markets)

Binance rejects `aggTrades` time windows of one hour or more. When a source has
no trade cursor (after a restart), the next live trade starts a replay:

1. Sub-hour `startTime`/`endTime` windows are read in order from the durable
   boundary until the first aggregate trade is found.
2. Its predecessor (`fromId = first - 1`) must exist and be older than the
   boundary; otherwise the call fails with a trade ID gap.
3. Trades are replayed with consecutive `fromId` pages up to the live trade.

Each call (one attempt) makes at most 100 requests. Scan progress is kept as an
in-memory hint for the same boundary: the next attempt continues from the next
unscanned window, or reuses the located first trade, instead of rescanning
quiet hours. The hint is cleared on a contiguity failure, on re-arm and on
restart.

Any failure (page budget, history not yet published, transport error or an ID
gap) is returned as an error that keeps the cursor or boundary, and the stream
reconnects. The next live trade retries. These failures do not by themselves
set `needs_backfill`, so a real gap in Binance history shows as a source that
keeps reconnecting with the same error, not as a terminal state.

### Coinbase spot

The normal path reads newest-first history pages (up to 100 per attempt) until
it reaches the cursor. When there is a chronological pager, it is used instead,
right away, if the source has no numeric cursor (after a restart) or the gap is
more than one page (1,000 IDs) past the cursor. A newest-first scan that runs
out of pages also hands off to it.

- With a cursor, each request is `after = cursor + 1 + page`, the next page in
  ID order. If the server returns smaller pages, the missing `cursor + 1` is
  checked on its own and the smaller page size is used from then on.
- Without a cursor, the last trade ID before the durable boundary is found by
  probing IDs back from the known live frontier, then bisecting.
- A pass replays up to the highest execution seen (trades and heartbeats).
  Live input is still read while it runs.

Budgets:

- Per pass (attempt): at most 100 history requests.
- Per episode: at most 20 attempts and 30 seconds. The deadline or a socket
  close stops a pass between pages; a page already admitted is fully ingested.
- A pass that committed progress starts a fresh episode from the new cursor.
  An episode that ends without progress for transient reasons backs off
  (2 s doubling to 60 s) and retries from the same cursor; the source stays
  `recovering`.
- An ID shown missing from authoritative history, an invalid response, or a
  non-transient failure at the end of an episode sets `needs_backfill`.

Coinbase USDC (perpetual) fills long gaps through its archive bridge, which is
unchanged.

## When a source shows `needs_backfill`

`/health` reports, per source under `recovery`, `state`, `durable_cursor`,
`durable_from_ms` and `detail`. In `needs_backfill` the server drops input for
that source until an operator acts.

1. Read `detail`.
   - A trade ID missing from authoritative history: re-arming replays to the
     same point and fails again. That range needs an external backfill, which
     these tools do not provide.
   - Queue overflow (`recovery input queue exhausted`), a stopped worker, or an
     outage that ended an episode: re-arming can fix it.
   - `closed bar(s) ... had a non-finite value`: the source's running totals
     can no longer be vouched for. Re-arming stops again at once; restart, which
     seeds the source from its last stored bar.
   - `outbox row N was set aside at start-up and cannot be attributed to a
     source`: this source has no stored bar, and a row of unknown origin may
     hold its first ones. Re-arming is refused (there is no boundary to resume
     from) and a restart reaches the same state. That state is the honest one;
     removing the row makes it go away, and with it the only evidence that a
     first minute may be missing: the source would then start at its next live
     trade as if it had no past. So, in this order:
     1. Keep the evidence: the backup pair (database and outbox together) and
        a copy of the row's bytes and reason from `set_aside_pending_bars`.
     2. Establish which source and time the row belonged to (its bytes, the
        ids and reasons of the rows set aside with it, the log of the run that
        queued it) and so where this source's history must begin.
     3. Make that source's stored history complete from there, and check it:
        the database must hold its bars from that point without a gap.
     4. Only then remove the row and restart.

     If any of that cannot be established, leave the row quarantined and the
     source out of service. See `set_aside_pending_bars` under
     [Health checks](deployment.md#health-checks).
2. Check `pending_bars` in `/health`. Only closed minutes that have left the
   outbox are durable. If `outbox_delivery_blocked` is set, nothing is leaving
   it (see [Health checks](deployment.md#health-checks)).
3. Re-arm, by the CLI or by restart.

### Re-arm with the CLI (Binance and Coinbase spot)

    docker compose exec cvd cvd backfill retry EXCHANGE MARKET SYMBOL

See [backfill-cli.md](backfill-cli.md). It moves one source from
`needs_backfill` to `recovering` without touching the cursor or boundary.

- Binance resumes on its next live trade, from the in-memory cursor or, if
  there is none, from the durable boundary.
- A Coinbase spot worker resumes on its next message from the in-memory cursor
  (or bootstrap origin or durable boundary) and recovers the IDs it dropped
  while terminal from history.

### Re-arm by restart (all sources)

`needs_backfill` is held only in memory. A restart drains the outbox, sets each
source's durable boundary from the last closed `1m` bar, and recovers as above.
The in-memory cursor is lost, so recovery restarts from the durable boundary.
This is the only re-arm for Coinbase USDC.
