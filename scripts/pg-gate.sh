#!/usr/bin/env bash
# PostgreSQL gate: the opt-in database tests of cvd-server against a disposable,
# run-owned cluster. One command:
#   scripts/pg-gate.sh <OUT_DIR>
# It creates a Unix-socket-only cluster in a temporary directory, runs the three
# test groups below and removes the cluster again. Nothing outside OUT_DIR and
# that temporary directory is written; no existing database is contacted.
#
#   CVD_PG_BIN       directory with initdb, postgres, pg_ctl (default: `pg_config
#                    --bindir`, else the newest /usr/lib/postgresql/*/bin)
#   CVD_TARGET_DIR   cargo target directory to reuse (default: OUT_DIR/target)
#   TMPDIR           where the cluster is created (default /tmp). It must be a
#                    short plain path: the socket path is passed to PostgreSQL
#                    as an option string and in connection URLs, and a Unix
#                    socket path holds about 100 bytes.
#
# PostgreSQL refuses to run as root: run this as an ordinary user.
#
# Not covered here (they need more than a database): the served-chain tests
# driven by tests/served-chain-browser.mjs and scripts/book-gate.sh, and the
# tests that contact public exchanges.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/scripts/out-guard.sh"
fail() { echo "FAIL $*" >&2; exit 1; }
OUT=$(out_guard "$ROOT" "${1:?usage: pg-gate.sh <OUT_DIR>}") || exit 1
PB=${CVD_PG_BIN:-}
[ -n "$PB" ] || PB=$(pg_config --bindir 2>/dev/null || true)
[ -n "$PB" ] && [ -x "$PB/initdb" ] || PB=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1 || true)
for b in initdb postgres pg_ctl; do [ -x "$PB/$b" ] || fail "missing $b (set CVD_PG_BIN to the PostgreSQL bin directory)"; done
TMPROOT=${TMPDIR:-/tmp}
case "$TMPROOT" in *[!A-Za-z0-9_./-]*) fail "TMPDIR '$TMPROOT' has characters a socket path cannot carry here (space, quote, ...): rerun with TMPDIR=/tmp or another short plain path";; esac
[ "${#TMPROOT}" -le 60 ] || fail "TMPDIR '$TMPROOT' is too long for a Unix socket path: rerun with TMPDIR=/tmp or another short plain path"
[ -d "$TMPROOT" ] && [ -w "$TMPROOT" ] || fail "TMPDIR '$TMPROOT' is not a writable directory"
TARGET=${CVD_TARGET_DIR:-}
# Drop ambient overrides: only this run's cluster may be reached.
for v in $(env | sed -n 's/^\(CVD_[A-Z_]*\)=.*/\1/p'); do unset "$v"; done
unset DATABASE_URL TEST_DATABASE_URL CARGO_TARGET_DIR PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD
mkdir -p "$OUT"; cd "$ROOT"
T=${TARGET:-$OUT/target}

S=$(mktemp -d "$TMPROOT/pg-gate.XXXXXX"); mkdir -p "$S/sock"
cleanup() { rc=$?; set +e
  # The cluster directory goes away below: keep the server log of a failed run.
  if [ "$rc" -ne 0 ] && [ -s "$S/log" ]; then cp "$S/log" "$OUT/postgres.log" && echo "PostgreSQL server log kept: $OUT/postgres.log" >&2; fi
  if [ -f "$S/data/postmaster.pid" ]; then "$PB"/pg_ctl -D "$S/data" stop -m fast -w >/dev/null 2>&1 || { echo "FAIL pg_ctl stop"; rc=1; }; fi
  [ ! -f "$S/data/postmaster.pid" ] || { echo "FAIL postmaster still present; keeping $S"; exit 1; }
  rm -rf "$S"; [ ! -e "$S" ] || { echo "FAIL $S not removed"; rc=1; }
  echo "PG_GATE_CLEANUP rc=$rc"; exit $rc; }
trap cleanup EXIT

echo "== stage pg: disposable unix-socket cluster ($("$PB"/postgres --version))"
"$PB"/initdb -D "$S/data" -A trust -U cvdtest >/dev/null || fail initdb
for db in cvd_gate_test cvd_retirement_test cvd_drb_durability_admin; do
  echo "CREATE DATABASE $db;" | "$PB"/postgres --single -D "$S/data" postgres >/dev/null || fail "createdb $db"
done
"$PB"/pg_ctl -D "$S/data" -o "-k $S/sock -c listen_addresses=''" -l "$S/log" -w start >/dev/null 2>"$OUT/pg_ctl.log" \
  || { cat "$OUT/pg_ctl.log" >&2; fail "pg start (server log: $OUT/postgres.log)"; }
url() { echo "postgres:///$1?host=$S/sock&user=cvdtest"; }

echo "== stage build"
cargo test --locked --target-dir "$T" -p cvd-server --no-run > "$OUT/build.log" 2>&1 || { tail -n 40 "$OUT/build.log"; fail "build (see build.log)"; }

# group <name> <expected passed> <test name filters...>: runs exactly those
# ignored tests, one at a time, and fails unless the pinned number passed (a
# filter that stops matching must not pass as "0 tests").
group() { name=$1 want=$2; shift 2
  echo "== stage tests: $name"
  cargo test --locked --target-dir "$T" -p cvd-server -- --ignored --test-threads=1 "$@" > "$OUT/$name.log" 2>&1 \
    || { tail -n 60 "$OUT/$name.log"; fail "$name (see $name.log)"; }
  got=$(sed -n 's/^test result: ok\. \([0-9]*\) passed; 0 failed.*/\1/p' "$OUT/$name.log" | awk '{s+=$1} END {print s+0}')
  [ "$got" = "$want" ] || { grep -E '^test ' "$OUT/$name.log"; fail "$name ran $got tests, expected $want"; }
  echo "   $got passed"; }

# Schema start-up and migration, validity, aggregates, large pages, restart past
# outbox rows that cannot be read: private schemas or session-private temporary
# tables in a database named "...test".
TEST_DATABASE_URL=$(url cvd_gate_test) group schema-and-history 21 \
  init_db_migration_tests:: validity_regression:: aggregate_determinism_tests::postgres_ large_history_page_is_gzipped_and_negotiated \
  outbox_isolation_tests::postgres_

# Source isolation, retirement and anonymous access: the dedicated database name
# on a Unix socket, connection-local temporary tables only.
CVD_RETIREMENT_TEST_URL=$(url cvd_retirement_test) group sources 5 \
  postgres_usdc_rows_have_independent_seeds_history_and_outbox_delivery postgres_router_http_ws_isolate_usdt_usdc_sources_across_timeframes \
  postgres_router_validity_authority_and_page_seams postgres_retirement_preserves_sources_and_excludes_legacy_rows \
  postgres_anonymous_history_is_uncapped_and_key_independent

# Restart at each commit boundary and after SIGKILL: scenario databases created
# from the run-owned admin database, files under the run-owned directory.
CVD_DURABILITY_PG_URL=$(url cvd_drb_durability_admin) CVD_DURABILITY_DIR=$S group durability 2 \
  persisted_restart_at_three_commit_boundaries_matches_uninterrupted_reference sigkill_restart_matches_uninterrupted_reference_and_continues

echo "PG GATE PASS"
