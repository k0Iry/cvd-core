# bars index assessment (no action taken)

`bars` has `PRIMARY KEY (exchange, market, symbol, tf, time)` (unique btree) and
`idx_bars_query ON bars(exchange, market, symbol, tf, time DESC)` created by
`init_db`.

Assessment: `idx_bars_query` is very likely redundant. It has the same key
columns in the same order as the primary key; Postgres btrees scan backwards,
so `ORDER BY time DESC` with equality on the first four columns is served by
the primary key. The extra index costs write amplification on every bar
upsert, WAL volume, and disk/cache space.

Not changed: `init_db` still creates it and nothing drops it. Before any
removal, separately and outside startup:

1. Confirm on production-like data with `EXPLAIN (ANALYZE, BUFFERS)` for the
   `/history`, boot-seed and aggregate queries that plans use the PK.
2. Check `pg_stat_user_indexes.idx_scan` for `idx_bars_query` over a
   representative window.
3. If redundant, stop creating it in `init_db` and drop with
   `DROP INDEX CONCURRENTLY` in an operator-run, reviewed change.
