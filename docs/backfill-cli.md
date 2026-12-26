# Operator CLI: `cvd backfill retry`

Re-arms one source stuck in `needs_backfill` without a restart. Run it inside
the server container:

    docker compose exec cvd cvd backfill retry EXCHANGE MARKET SYMBOL
    docker compose exec cvd cvd backfill retry binance spot BTC

## Access

- Private Unix socket only. The server listens on `cvd-ops.sock` next to the
  outbox (`CVD_OUTBOX_PATH`; in the image `/app/data/cvd-ops.sock`). The CLI
  finds it through the same variable, which `exec` inherits.
- Mode 0600, and only peers with the server's user ID are served. There is no
  HTTP route; no credentials or database are needed.
- One command per connection: at most 256 bytes, 5 seconds per step. Only
  `retry EXCHANGE MARKET SYMBOL` is accepted.
- At startup a stale socket from a crashed server is replaced atomically. A
  live socket, one that cannot be probed, one owned by another user, or a
  non-socket (including a symlink) is left alone; the server then runs without
  the operator socket and logs why. Unix only.

## Arguments

Exact, case-sensitive names of a configured instrument (see `instruments.md`):
exchange `binance`/`coinbase`; market `spot`, `spot_usdc`, `usdm`,
`usdm_usdc`, `usdc`, `coinm`; symbol `BTC`, `ETH`, ... Unknown or unconfigured
sources are refused; nothing falls back to a default.

## Behaviour

`retry` validates the source, then calls
`recovery::backfill::rearm_needs_backfill`, which moves it from
`needs_backfill` to `recovering`. It never moves, clears or invents a cursor;
it clears only the in-memory Binance scan hint. Continuity checks still apply,
so a real gap fails again. Resume logic is described in
[backfill.md](backfill.md).

Accepted (source must be in `needs_backfill`):

- Binance, any market, with a numeric in-memory cursor or a durable boundary.
- Coinbase spot with a numeric in-memory cursor, a witnessed bootstrap origin
  or a durable boundary.

Refused, with the reason:

- Coinbase USDC (DRB): restart instead.
- No usable cursor or boundary, or a non-numeric cursor: re-arming could start
  after the gap.
- Sources not in `needs_backfill` (repeating a retry has no effect).

A successful retry does not mean the gap will close: that still depends on the
exchange's history.

## Reply

JSON: `{"ok": true, "report": {...}}` or `{"ok": false, "error": "..."}`. A
refusal exits non-zero. Report fields:

- `previous_detail`: the `needs_backfill` reason that was cleared.
- `processed_trade_cursor`: last ingested trade ID, or null. In memory only;
  lost on restart.
- `boundary_from_ms`: time of that trade, else the durable closed-minute
  boundary.
- `outbox_pending`: closed minutes not yet in PostgreSQL.
