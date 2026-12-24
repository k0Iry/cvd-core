-- Disposable regression + EXPLAIN ANALYZE for the aggregate history/boot SQL.
--
-- Runs the baseline (a75abf4) and the shipped crates/cvd-server/src/main.rs queries,
-- both verbatim (Rust test `regression_script_runs_the_shipped_sql_verbatim` pins the
-- new text), on generated data in a throwaway schema, and fails (ON_ERROR_STOP) unless
-- every case returns identical rows in identical order.
--
-- Usage (disposable database only; creates schema cvd_sql_regression, refusing to run if it already exists, and drops only that schema on success):
--   psql "$DATABASE_URL" -X -f crates/cvd-server/scripts/aggregate_sql_regression.sql
--   psql "$DATABASE_URL" -X -v days=180 -f crates/cvd-server/scripts/aggregate_sql_regression.sql
-- days must be >= 8 (fixed cases reach minute 10020). Default days=60: 14 live + 6 decoy sources of 1m bars (~1.7M rows) plus 1h bars.
-- Generated values are dyadic, so float SUM/AVG are exact and order-independent:
-- results must match bit-for-bit regardless of plan or scan order.

\set ON_ERROR_STOP on
\if :{?days}
\else
\set days 60
\endif
\set base 1700006400
\set keys '{binance:spot,binance:spot_usdc,binance:usdm,binance:usdm_usdc,binance:coinm,coinbase:spot,coinbase:usdc}'
\set pair_ex '{binance,binance,binance,binance,binance,coinbase,coinbase}'
\set pair_mk '{spot,spot_usdc,usdm,usdm_usdc,coinm,spot,usdc}'
\set boot_ex '{binance,binance,binance,binance,binance,binance,binance,binance,binance,binance,coinbase,coinbase,coinbase,coinbase}'
\set boot_mk '{coinm,coinm,spot,spot,spot_usdc,spot_usdc,usdm,usdm,usdm_usdc,usdm_usdc,spot,spot,usdc,usdc}'
\set boot_sy '{BTC,ETH,BTC,ETH,BTC,ETH,BTC,ETH,BTC,ETH,BTC,ETH,BTC,ETH}'
\set spot_names '{spot,spot_usdc}'
\set contract_names '{usdm,usdm_usdc,coinm,usdc}'

SET client_min_messages = warning;
-- Never drop a preexisting schema: CREATE fails (ON_ERROR_STOP) if the name is taken.
CREATE SCHEMA cvd_sql_regression;
SET search_path = cvd_sql_regression;
SET jit = off;

-- Final shape of the production table (init_db in main.rs), including idx_bars_query.
CREATE TABLE bars (
    exchange TEXT NOT NULL,
    market TEXT NOT NULL,
    symbol TEXT NOT NULL,
    tf TEXT NOT NULL,
    time BIGINT NOT NULL,
    price_open DOUBLE PRECISION NOT NULL,
    price_high DOUBLE PRECISION NOT NULL,
    price_low DOUBLE PRECISION NOT NULL,
    price_close DOUBLE PRECISION NOT NULL,
    delta_usdt DOUBLE PRECISION NOT NULL,
    cvd_usdt DOUBLE PRECISION NOT NULL,
    buy_volume_base DOUBLE PRECISION NOT NULL DEFAULT 0,
    sell_volume_base DOUBLE PRECISION NOT NULL DEFAULT 0,
    buy_volume_usdt DOUBLE PRECISION NOT NULL DEFAULT 0,
    sell_volume_usdt DOUBLE PRECISION NOT NULL DEFAULT 0,
    trades BIGINT NOT NULL,
    PRIMARY KEY (exchange, market, symbol, tf, time)
);
CREATE INDEX idx_bars_query ON bars(exchange, market, symbol, tf, time DESC);

-- Sources 1-14 are the live instruments; 15-20 are decoys every query must ignore:
-- retired coinbase:usdm, Cartesian-only binance:usdc, case variants, unknown symbol.
-- Decoys run 30 minutes past the live sources so they would win any "latest" pick.
CREATE TABLE src (id int PRIMARY KEY, exchange text, market text, symbol text);
INSERT INTO src VALUES
  (1, 'binance', 'spot', 'BTC'),
  (2, 'binance', 'spot', 'ETH'),
  (3, 'binance', 'spot_usdc', 'BTC'),
  (4, 'binance', 'spot_usdc', 'ETH'),
  (5, 'binance', 'usdm', 'BTC'),
  (6, 'binance', 'usdm', 'ETH'),
  (7, 'binance', 'usdm_usdc', 'BTC'),
  (8, 'binance', 'usdm_usdc', 'ETH'),
  (9, 'binance', 'coinm', 'BTC'),
  (10, 'binance', 'coinm', 'ETH'),
  (11, 'coinbase', 'spot', 'BTC'),
  (12, 'coinbase', 'spot', 'ETH'),
  (13, 'coinbase', 'usdc', 'BTC'),
  (14, 'coinbase', 'usdc', 'ETH'),
  (15, 'coinbase', 'usdm', 'BTC'),
  (16, 'binance', 'usdc', 'BTC'),
  (17, 'Binance', 'spot', 'BTC'),
  (18, 'binance', 'spot', 'btc'),
  (19, 'binance', 'spot', 'XRP'),
  (20, 'coinbase', 'usdm', 'ETH');

CREATE FUNCTION gen_bars(tf text, step bigint, n bigint) RETURNS SETOF bars LANGUAGE sql AS $gen$
SELECT s.exchange, s.market, s.symbol, tf, 1700006400 + g * step,
       v.po, (v.po + ((g + s.id) % 40) / 4.0)::float8, (v.po - ((g * 5 + s.id) % 40) / 4.0)::float8,
       (v.po + (((g * 11 + s.id) % 81) - 40) / 4.0)::float8,
       v.bu - v.su,
       ((((g * 31 + s.id * 17) % 40001) - 20000) / 8.0)::float8,
       (CASE WHEN v.zero THEN 0 ELSE ((g * 17 + s.id * 3) % 97) / 8.0 END)::float8,
       (CASE WHEN v.zero THEN 0 ELSE ((g * 19 + s.id * 7) % 89) / 8.0 END)::float8,
       v.bu, v.su, ((g + s.id) % 50 + 1)::bigint
FROM src s
CROSS JOIN LATERAL generate_series(0, n - 1 + CASE WHEN s.id > 14 THEN 30 ELSE 0 END) AS g
CROSS JOIN LATERAL (SELECT
    (20000 + ((g * 3 + s.id * 5) % 800) / 4.0)::float8 AS po,
    (((g * 23 + s.id) % 1000) / 4.0)::float8 AS bu,
    (((g * 29 + s.id * 3) % 1000) / 4.0)::float8 AS su,
    (g % 10007 = 0 OR (g + s.id) % 53 = 0) AS zero) v
WHERE (g * 7 + s.id * 13) % 89 <> 0                    -- scattered missing bars
  AND NOT (s.id = 3 AND g BETWEEN 1000 AND 1500)       -- one long per-source gap
$gen$;

INSERT INTO bars SELECT * FROM gen_bars('1m', 60, :days * 1440);
INSERT INTO bars SELECT * FROM gen_bars('1h', 3600, :days * 24);
ANALYZE bars;
SELECT tf, count(*) AS rows FROM bars GROUP BY tf ORDER BY tf;

-- old seed: baseline a75abf4 SQL, verbatim
CREATE FUNCTION old_seed(text, text, text[], bigint, text[])
RETURNS TABLE ("exchange" text, "market" text, "cvd_usdt" double precision)
LANGUAGE sql STABLE
AS $sql$
        SELECT DISTINCT ON (exchange, market)
            exchange, market, cvd_usdt
        FROM bars
        WHERE symbol = $1 AND tf = $2
          AND market = ANY($3)
          AND time < $4 AND (exchange || ':' || market) = ANY($5)
        ORDER BY exchange, market, time DESC
        $sql$;

-- new seed: shipped main.rs AGGREGATE_SEED_SQL, verbatim
CREATE FUNCTION new_seed(text, text, text[], bigint, text[], text[])
RETURNS TABLE ("exchange" text, "market" text, "cvd_usdt" double precision)
LANGUAGE sql STABLE
AS $sql$
SELECT k.exchange, k.market, s.cvd_usdt
FROM unnest($5::text[], $6::text[]) AS k(exchange, market)
CROSS JOIN LATERAL (
    SELECT b.cvd_usdt
    FROM bars AS b
    WHERE b.exchange = k.exchange AND b.market = k.market
      AND b.symbol = $1 AND b.tf = $2 AND b.time < $4
    ORDER BY b.time DESC
    LIMIT 1
) AS s
WHERE k.market = ANY($3)
ORDER BY k.exchange, k.market
$sql$;

-- old interval: baseline a75abf4 SQL, verbatim
CREATE FUNCTION old_interval(text, text, text[], bigint, bigint, text[])
RETURNS TABLE ("exchange" text, "market" text, "time" bigint, "cvd_usdt" double precision)
LANGUAGE sql STABLE
AS $sql$
        SELECT exchange, market, time, cvd_usdt
        FROM bars
        WHERE symbol = $1 AND tf = $2
          AND market = ANY($3)
          AND time >= $4 AND time <= $5
          AND (exchange || ':' || market) = ANY($6)
        ORDER BY time ASC, exchange ASC, market ASC
        $sql$;

-- new interval: shipped main.rs AGGREGATE_CVD_INTERVAL_SQL, verbatim
CREATE FUNCTION new_interval(text, text, text[], bigint, bigint, text[], text[])
RETURNS TABLE ("exchange" text, "market" text, "time" bigint, "cvd_usdt" double precision)
LANGUAGE sql STABLE
AS $sql$
SELECT b.exchange, b.market, b.time, b.cvd_usdt
FROM unnest($6::text[], $7::text[]) AS k(exchange, market)
JOIN bars AS b ON b.exchange = k.exchange AND b.market = k.market
WHERE k.market = ANY($3)
  AND b.symbol = $1 AND b.tf = $2
  AND b.time >= $4 AND b.time <= $5
ORDER BY b.time ASC, b.exchange ASC, b.market ASC
$sql$;

-- old flow: baseline a75abf4 SQL, verbatim
CREATE FUNCTION old_flow(text, text, text[], bigint, bigint, text[])
RETURNS TABLE ("time" bigint, "price_open" double precision, "price_high" double precision, "price_low" double precision, "price_close" double precision, "delta_usdt" double precision, "buy_volume_base" double precision, "sell_volume_base" double precision, "buy_volume_usdt" double precision, "sell_volume_usdt" double precision)
LANGUAGE sql STABLE
AS $sql$
        SELECT
            time,
            COALESCE(
                SUM(price_open * (buy_volume_base + sell_volume_base)) /
                    NULLIF(SUM(buy_volume_base + sell_volume_base), 0),
                AVG(price_open)
            ) AS price_open,
            MAX(price_high) AS price_high,
            MIN(price_low) AS price_low,
            COALESCE(
                SUM(price_close * (buy_volume_base + sell_volume_base)) /
                    NULLIF(SUM(buy_volume_base + sell_volume_base), 0),
                AVG(price_close)
            ) AS price_close,
            SUM(delta_usdt) AS delta_usdt,
            SUM(buy_volume_base) AS buy_volume_base,
            SUM(sell_volume_base) AS sell_volume_base,
            SUM(buy_volume_usdt) AS buy_volume_usdt,
            SUM(sell_volume_usdt) AS sell_volume_usdt
        FROM bars
        WHERE symbol = $1 AND tf = $2
          AND market = ANY($3)
          AND time >= $4 AND time <= $5
          AND (exchange || ':' || market) = ANY($6)
        GROUP BY time
        ORDER BY time ASC
        $sql$;

-- new flow: shipped main.rs AGGREGATE_FLOW_SQL, verbatim
CREATE FUNCTION new_flow(text, text, text[], bigint, bigint, text[], text[])
RETURNS TABLE ("time" bigint, "price_open" double precision, "price_high" double precision, "price_low" double precision, "price_close" double precision, "delta_usdt" double precision, "buy_volume_base" double precision, "sell_volume_base" double precision, "buy_volume_usdt" double precision, "sell_volume_usdt" double precision)
LANGUAGE sql STABLE
AS $sql$
SELECT
    b.time,
    COALESCE(
        SUM(price_open * (buy_volume_base + sell_volume_base)
            ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") /
            NULLIF(SUM(buy_volume_base + sell_volume_base
                ORDER BY b.exchange COLLATE "C", b.market COLLATE "C"), 0),
        AVG(price_open ORDER BY b.exchange COLLATE "C", b.market COLLATE "C")
    ) AS price_open,
    MAX(price_high) AS price_high,
    MIN(price_low) AS price_low,
    COALESCE(
        SUM(price_close * (buy_volume_base + sell_volume_base)
            ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") /
            NULLIF(SUM(buy_volume_base + sell_volume_base
                ORDER BY b.exchange COLLATE "C", b.market COLLATE "C"), 0),
        AVG(price_close ORDER BY b.exchange COLLATE "C", b.market COLLATE "C")
    ) AS price_close,
    SUM(delta_usdt ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS delta_usdt,
    SUM(buy_volume_base ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS buy_volume_base,
    SUM(sell_volume_base ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS sell_volume_base,
    SUM(buy_volume_usdt ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS buy_volume_usdt,
    SUM(sell_volume_usdt ORDER BY b.exchange COLLATE "C", b.market COLLATE "C") AS sell_volume_usdt
FROM unnest($6::text[], $7::text[]) AS k(exchange, market)
JOIN bars AS b ON b.exchange = k.exchange AND b.market = k.market
WHERE k.market = ANY($3)
  AND b.symbol = $1 AND b.tf = $2
  AND b.time >= $4 AND b.time <= $5
GROUP BY b.time
ORDER BY b.time ASC
$sql$;

-- old boot: baseline a75abf4 SQL, verbatim
CREATE FUNCTION old_boot(text[])
RETURNS TABLE ("exchange" text, "market" text, "symbol" text, "time" bigint, "cvd_usdt" double precision)
LANGUAGE sql STABLE
AS $sql$
        SELECT DISTINCT ON (exchange, market, symbol)
            exchange, market, symbol, time, cvd_usdt
        FROM bars
        WHERE tf = '1m' AND (exchange || ':' || market) = ANY($1)
        ORDER BY exchange, market, symbol, time DESC
        $sql$;

-- new boot: shipped main.rs BOOT_CVD_SEED_SQL, verbatim
CREATE FUNCTION new_boot(text[], text[], text[])
RETURNS TABLE ("exchange" text, "market" text, "symbol" text, "time" bigint, "cvd_usdt" double precision)
LANGUAGE sql STABLE
AS $sql$
SELECT k.exchange, k.market, k.symbol, s.time, s.cvd_usdt
FROM unnest($1::text[], $2::text[], $3::text[]) AS k(exchange, market, symbol)
CROSS JOIN LATERAL (
    SELECT b.time, b.cvd_usdt
    FROM bars AS b
    WHERE b.exchange = k.exchange AND b.market = k.market
      AND b.symbol = k.symbol AND b.tf = '1m'
    ORDER BY b.time DESC
    LIMIT 1
) AS s
ORDER BY k.exchange, k.market, k.symbol
$sql$;

-- Cases: [start, end] windows exactly as apply_aggregate_* derive them from a page.
CREATE TABLE cases (name text PRIMARY KEY, symbol text, tf text, names text[], start_t bigint, end_t bigint, expect_rows bool);
INSERT INTO cases VALUES
  ('spot BTC 1m latest page',     'BTC', '1m', :'spot_names',     :base + (:days * 1440 - 1600) * 60, :base + (:days * 1440 - 1) * 60, true),
  ('contract BTC 1m latest page', 'BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :base + (:days * 1440 - 1) * 60, true),
  ('contract ETH 1m middle page', 'ETH', '1m', :'contract_names', :base + (:days * 720) * 60,         :base + (:days * 720 + 1599) * 60, true),
  ('spot ETH 1m oldest page',     'ETH', '1m', :'spot_names',     :base - 600,                         :base + 999 * 60, true),
  ('spot BTC 1m gap page',        'BTC', '1m', :'spot_names',     :base + 900 * 60,                    :base + 1600 * 60, true),
  ('spot BTC 1m all-zero volume', 'BTC', '1m', :'spot_names',     :base + 10000 * 60,                  :base + 10020 * 60, true),
  ('contract BTC 1h full range',  'BTC', '1h', :'contract_names', :base,                               :base + (:days * 24 - 1) * 3600, true),
  ('spot ETH 1h latest page',     'ETH', '1h', :'spot_names',     :base + (:days * 24 - 200) * 3600,   :base + (:days * 24 - 1) * 3600, true),
  ('spot XRP decoy symbol',       'XRP', '1m', :'spot_names',     :base + 5000 * 60,                   :base + 5100 * 60, true),
  ('contract BTC after data',     'BTC', '1m', :'contract_names', :base + (:days * 1440 + 100) * 60,   :base + (:days * 1440 + 200) * 60, false);

CREATE TABLE params AS SELECT :'keys'::text[] AS keys, :'pair_ex'::text[] AS pair_ex, :'pair_mk'::text[] AS pair_mk,
  :'boot_ex'::text[] AS boot_ex, :'boot_mk'::text[] AS boot_mk, :'boot_sy'::text[] AS boot_sy;

-- The data must contain rows that an exchange = ANY(...) AND market = ANY(...)
-- rewrite would wrongly admit (binance:usdc), proving the exact pair join matters.
DO $chk$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM bars b, params p, cases c
                  WHERE c.name = 'contract BTC 1m latest page' AND b.symbol = 'BTC' AND b.tf = '1m'
                    AND b.exchange = ANY(p.pair_ex) AND b.market = ANY(c.names)
                    AND (b.exchange || ':' || b.market) <> ALL(p.keys)
                    AND b.time BETWEEN c.start_t AND c.end_t) THEN
    RAISE EXCEPTION 'dataset lacks Cartesian decoy rows';
  END IF;
END $chk$;

-- Ordered, exact comparison: row N of old must equal row N of new (IS DISTINCT FROM).
CREATE TABLE results AS
SELECT c.name, q.query, q.old_rows, q.new_rows, q.mismatches, c.expect_rows
FROM cases c, params p,
LATERAL (
  SELECT 'seed' AS query,
    (SELECT count(*) FROM old_seed(c.symbol, c.tf, c.names, c.start_t, p.keys)) AS old_rows,
    (SELECT count(*) FROM new_seed(c.symbol, c.tf, c.names, c.start_t, p.pair_ex, p.pair_mk)) AS new_rows,
    (SELECT count(*) FROM old_seed(c.symbol, c.tf, c.names, c.start_t, p.keys) WITH ORDINALITY o
       FULL JOIN new_seed(c.symbol, c.tf, c.names, c.start_t, p.pair_ex, p.pair_mk) WITH ORDINALITY n
       ON o.ordinality = n.ordinality WHERE o IS DISTINCT FROM n) AS mismatches
  UNION ALL
  SELECT 'interval',
    (SELECT count(*) FROM old_interval(c.symbol, c.tf, c.names, c.start_t, c.end_t, p.keys)),
    (SELECT count(*) FROM new_interval(c.symbol, c.tf, c.names, c.start_t, c.end_t, p.pair_ex, p.pair_mk)),
    (SELECT count(*) FROM old_interval(c.symbol, c.tf, c.names, c.start_t, c.end_t, p.keys) WITH ORDINALITY o
       FULL JOIN new_interval(c.symbol, c.tf, c.names, c.start_t, c.end_t, p.pair_ex, p.pair_mk) WITH ORDINALITY n
       ON o.ordinality = n.ordinality WHERE o IS DISTINCT FROM n)
  UNION ALL
  SELECT 'flow',
    (SELECT count(*) FROM old_flow(c.symbol, c.tf, c.names, c.start_t, c.end_t, p.keys)),
    (SELECT count(*) FROM new_flow(c.symbol, c.tf, c.names, c.start_t, c.end_t, p.pair_ex, p.pair_mk)),
    (SELECT count(*) FROM old_flow(c.symbol, c.tf, c.names, c.start_t, c.end_t, p.keys) WITH ORDINALITY o
       FULL JOIN new_flow(c.symbol, c.tf, c.names, c.start_t, c.end_t, p.pair_ex, p.pair_mk) WITH ORDINALITY n
       ON o.ordinality = n.ordinality WHERE o IS DISTINCT FROM n)
) q;

-- Boot: the server keeps only rows whose (exchange, market, symbol) round-trips to a
-- shard (seed_cvd_closed_from_db), i.e. exactly the boot triples; order must match too.
INSERT INTO results
SELECT 'boot all sources', 'boot',
  (SELECT count(*) FROM old_boot(p.keys) o WHERE (o.exchange, o.market, o.symbol) IN
     (SELECT * FROM unnest(p.boot_ex, p.boot_mk, p.boot_sy))),
  (SELECT count(*) FROM new_boot(p.boot_ex, p.boot_mk, p.boot_sy)),
  (SELECT count(*) FROM
     (SELECT o.exchange, o.market, o.symbol, o.time, o.cvd_usdt, row_number() OVER (ORDER BY o.ordinality) AS rn
        FROM old_boot(p.keys) WITH ORDINALITY o
       WHERE (o.exchange, o.market, o.symbol) IN (SELECT * FROM unnest(p.boot_ex, p.boot_mk, p.boot_sy))) o
     FULL JOIN
     (SELECT n.exchange, n.market, n.symbol, n.time, n.cvd_usdt, n.ordinality AS rn
        FROM new_boot(p.boot_ex, p.boot_mk, p.boot_sy) WITH ORDINALITY n) n
     ON o.rn = n.rn WHERE o IS DISTINCT FROM n),
  true
FROM params p;

SELECT * FROM results ORDER BY name, query;

DO $chk$
DECLARE bad text;
BEGIN
  -- A seed is only expected when a bar can precede the window (start_t > first bar);
  -- with small days the 1h windows start at or before :base and must then be empty.
  -- (psql :vars are not expanded inside dollar quotes, so derive the bound from data.)
  SELECT string_agg(r.name || '/' || r.query, ', ') INTO bad FROM results r LEFT JOIN cases c USING (name)
   WHERE r.mismatches <> 0 OR r.old_rows <> r.new_rows
      OR (r.expect_rows AND r.old_rows = 0 AND NOT (r.query = 'seed' AND c.start_t <= (SELECT min(b.time) FROM bars b WHERE b.tf = c.tf)))
      OR (r.query = 'seed' AND c.start_t <= (SELECT min(b.time) FROM bars b WHERE b.tf = c.tf) AND r.new_rows <> 0);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'old/new aggregate SQL differ or are vacuous: %', bad; END IF;
  IF (SELECT new_rows FROM results WHERE query = 'boot') <> 14 THEN RAISE EXCEPTION 'boot seed must cover 14 sources'; END IF;
  IF (SELECT new_rows FROM results WHERE name = 'contract BTC 1m latest page' AND query = 'seed') <> 4 THEN
    RAISE EXCEPTION 'contract seed must find exactly the 4 live BTC contract pairs';
  END IF;
  IF (SELECT new_rows FROM results WHERE name = 'spot ETH 1m oldest page' AND query = 'seed') <> 0 THEN
    RAISE EXCEPTION 'seed before the first bar must be empty';
  END IF;
  RAISE NOTICE 'aggregate SQL regression: % comparisons identical', (SELECT count(*) FROM results);
END $chk$;

-- EXPLAIN below must show the inlined query plans, not opaque function scans.
DO $chk$
DECLARE p params; plan text; call text;
BEGIN
  SELECT * INTO p FROM params;
  FOREACH call IN ARRAY ARRAY[
    format('old_seed(%L, %L, %L, %s, %L)', 'BTC', '1m', '{usdm}', 1, p.keys),
    format('old_boot(%L)', p.keys),
    format('new_seed(%L, %L, %L, %s, %L, %L)', 'BTC', '1m', '{usdm}', 1, p.pair_ex, p.pair_mk),
    format('new_interval(%L, %L, %L, %s, %s, %L, %L)', 'BTC', '1m', '{usdm}', 1, 2, p.pair_ex, p.pair_mk),
    format('new_flow(%L, %L, %L, %s, %s, %L, %L)', 'BTC', '1m', '{usdm}', 1, 2, p.pair_ex, p.pair_mk),
    format('new_boot(%L, %L, %L)', p.boot_ex, p.boot_mk, p.boot_sy)]
  LOOP
    EXECUTE 'EXPLAIN (FORMAT JSON) SELECT * FROM ' || call INTO plan;
    IF plan ~ '"Function Name": "(old|new)_' THEN RAISE EXCEPTION 'not inlined: %', call; END IF;
  END LOOP;
END $chk$;

\echo '==== EXPLAIN ANALYZE: history seed (contract BTC 1m latest page) ===='
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM old_seed('BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :'keys');
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM new_seed('BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :'pair_ex', :'pair_mk');
\echo '==== EXPLAIN ANALYZE: history CVD interval ===='
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM old_interval('BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :base + (:days * 1440 - 1) * 60, :'keys');
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM new_interval('BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :base + (:days * 1440 - 1) * 60, :'pair_ex', :'pair_mk');
\echo '==== EXPLAIN ANALYZE: history flow ===='
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM old_flow('BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :base + (:days * 1440 - 1) * 60, :'keys');
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM new_flow('BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :base + (:days * 1440 - 1) * 60, :'pair_ex', :'pair_mk');
\echo '==== EXPLAIN ANALYZE: boot CVD seed ===='
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM old_boot(:'keys');
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM new_boot(:'boot_ex', :'boot_mk', :'boot_sy');

\echo '==== idx_bars_query redundancy (assessment only; production DDL unchanged) ===='
SELECT pg_size_pretty(pg_relation_size('bars_pkey')) AS pkey_size,
       pg_size_pretty(pg_relation_size('idx_bars_query')) AS idx_bars_query_size;
\echo 'load_history (main.rs SQL, literal parameters) with idx_bars_query present:'
EXPLAIN (ANALYZE, BUFFERS) SELECT time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades
        FROM bars
        WHERE exchange = 'binance' AND market = 'usdm' AND symbol = 'BTC' AND tf = '1m'
        ORDER BY time DESC
        LIMIT 1600;
BEGIN;
DROP INDEX idx_bars_query;
\echo 'idx_bars_query dropped inside a rolled-back transaction; primary key must serve these:'
EXPLAIN (ANALYZE, BUFFERS) SELECT time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades
        FROM bars
        WHERE exchange = 'binance' AND market = 'usdm' AND symbol = 'BTC' AND tf = '1m'
        ORDER BY time DESC
        LIMIT 1600;
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM new_seed('BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :'pair_ex', :'pair_mk');
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM new_interval('BTC', '1m', :'contract_names', :base + (:days * 1440 - 1600) * 60, :base + (:days * 1440 - 1) * 60, :'pair_ex', :'pair_mk');
EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM new_boot(:'boot_ex', :'boot_mk', :'boot_sy');
ROLLBACK;

RESET search_path;
DROP SCHEMA cvd_sql_regression CASCADE;
